import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const ACCOUNT = 'https://auto.evot.ai'
export const BOX = 'https://box.evot.ai'
const TICKET_CACHE_MAX_MS = 5 * 60_000
const TICKET_SAFETY_MARGIN_MS = 30_000

export type BoxMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

interface CachedTicket {
  accountId: string
  tokenHash: string
  ticket: string
  expiresAt: number
}

function ticketCachePath() {
  return join(homedir(), '.evotai', 'cache', 'box-cli-ticket.json')
}

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex').slice(0, 16)
}

function jwtExpiryMs(jwt: string): number | null {
  const parts = jwt.split('.')
  if (parts.length !== 3) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'))
    return typeof payload?.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null
  } catch {
    return null
  }
}

async function readTicketCache(accountId: string, tokenHash: string, now = Date.now()): Promise<CachedTicket | null> {
  try {
    const raw = await readFile(ticketCachePath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<CachedTicket>
    if (
      parsed.accountId === accountId &&
      parsed.tokenHash === tokenHash &&
      typeof parsed.ticket === 'string' &&
      parsed.ticket &&
      typeof parsed.expiresAt === 'number' &&
      parsed.expiresAt > now + TICKET_SAFETY_MARGIN_MS
    ) {
      return parsed as CachedTicket
    }
  } catch { /* cache miss */ }
  return null
}

async function writeTicketCache(entry: CachedTicket): Promise<void> {
  try {
    const path = ticketCachePath()
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, JSON.stringify(entry) + '\n', { mode: 0o600 })
  } catch { /* best-effort cache */ }
}

async function clearTicketCache(): Promise<void> {
  await rm(ticketCachePath(), { force: true }).catch(() => {})
}

function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return false
  return true
}

class BoxHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

async function fetchJson(
  url: string,
  bearer: string,
  body?: object,
  timeoutMs = 20_000,
  method?: BoxMethod,
  retryTransient = false,
) {
  const resolved = method ?? (body !== undefined ? 'POST' : 'GET')
  let res: Response | undefined
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(url, {
        method: resolved, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: `Bearer ${bearer}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      if (retryTransient && attempt === 0 && (res.status === 502 || res.status === 503 || res.status === 504)) {
        await res.body?.cancel().catch(() => {})
        await new Promise(resolve => setTimeout(resolve, 250))
        continue
      }
      break
    } catch (err) {
      if (retryTransient && attempt === 0 && isTransientNetworkError(err)) {
        await new Promise(resolve => setTimeout(resolve, 150))
        continue
      }
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw Error('Sandbox request timed out. Try again shortly.')
      }
      const raw = err instanceof Error ? err.message : String(err)
      const cleaned = raw.replace(/\s*For more information, pass `verbose: true`.*$/u, '').trim()
      throw Error(cleaned || 'Could not reach the sandbox service.')
    }
  }
  if (!res.ok) {
    const hint = res.status === 401 ? 'Sign in with /login or check the Box CLI deployment.'
      : res.status === 403 ? 'Check GitHub account access and Box permissions.'
      : res.status === 409 ? 'Check the machine state, name and quota.'
      : res.status === 404 ? 'Check the sandbox and server deployment.' : 'Check Box availability.'
    // Lifecycle errors are safe server-authored reasons (quota, name conflict,
    // pending outcome, etc.). Do not render an HTML error page from the edge.
    const err = url.startsWith(BOX + '/') && res.headers.get('content-type')?.includes('application/json')
      ? (await res.json().catch(() => null))?.error : null
    const detail = typeof err === 'string' ? err : typeof err?.message === 'string' ? err.message : null
    const reason = typeof detail === 'string' ? detail.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 300) : ''
    throw new BoxHttpError(res.status, `Sandbox request refused (${res.status}). ${reason || hint}`)
  }
  if (res.status === 204) return undefined
  return res.json().catch(() => { throw Error('Invalid JSON response from the sandbox service.') })
}

export async function currentAccount(): Promise<{ id: string; token: string }> {
  const raw = await readFile(join(homedir(), '.evotai', 'auth.json'), 'utf8').catch(() => '')
  if (!raw) throw Error('Sign in to evot with /login first.')
  let auth
  try { auth = JSON.parse(raw) } catch { throw Error('Invalid evot account state. Sign in again.') }
  if (auth?.server_base_url !== ACCOUNT || typeof auth.user?.id !== 'string' || !auth.user.id || typeof auth.cli_token !== 'string' || !auth.cli_token) {
    throw Error('Sandbox requires an evot.ai account. Sign in with /login.')
  }
  return { id: auth.user.id, token: auth.cli_token }
}

/** Bind the selection to one account; mint at dispatch, not before a human
 * confirmation or a slow create. Never replay a mutation to renew a ticket. */
export async function personalBox() {
  const { id } = await currentAccount()
  let memTicket: CachedTicket | null = null

  async function resolveTicket(current: { id: string; token: string }, forceFresh = false): Promise<{ ticket: string; fromCache: boolean }> {
    const tokenHash = hashToken(current.token)
    const now = Date.now()
    if (!forceFresh) {
      if (memTicket && memTicket.accountId === current.id && memTicket.tokenHash === tokenHash && memTicket.expiresAt > now + TICKET_SAFETY_MARGIN_MS) {
        return { ticket: memTicket.ticket, fromCache: true }
      }
      const disk = await readTicketCache(current.id, tokenHash, now)
      if (disk) {
        memTicket = disk
        return { ticket: disk.ticket, fromCache: true }
      }
    }
    const { access_token: ticket } = await fetchJson(`${ACCOUNT}/v1/box/cli-token`, current.token, {}, 20_000, 'POST', true)
    if (typeof ticket !== 'string' || !ticket) throw Error('No personal Box ticket in issuer response.')
    const exp = jwtExpiryMs(ticket)
    const expiresAt = Math.min(now + TICKET_CACHE_MAX_MS, exp ? exp - TICKET_SAFETY_MARGIN_MS : now + TICKET_CACHE_MAX_MS)
    const entry: CachedTicket = { accountId: current.id, tokenHash, ticket, expiresAt }
    memTicket = entry
    if (expiresAt > now + TICKET_SAFETY_MARGIN_MS) await writeTicketCache(entry)
    return { ticket, fromCache: false }
  }

  return async (path: string, body?: object, method?: BoxMethod) => {
    const current = await currentAccount()
    if (current.id !== id) throw Error('Account changed. Reopen /sandbox.')
    const resolved = method ?? (body !== undefined ? 'POST' : 'GET')
    const lifecycle = (resolved === 'DELETE' && /^\/api\/v1\/machines\/[^/]+$/.test(path))
      || (resolved === 'POST' && (path === '/api/v1/machines' || /\/(suspend|stop|resume)$/.test(path)))
    const timeout = lifecycle ? 7 * 60_000 : resolved === 'GET' ? 20_000 : 120_000
    const isRead = resolved === 'GET'
    const { ticket, fromCache } = await resolveTicket(current, false)
    try {
      return await fetchJson(BOX + path, `boxcli.${ticket}`, body, timeout, resolved, isRead)
    } catch (err) {
      if (fromCache && isRead && err instanceof BoxHttpError && err.status === 401) {
        memTicket = null
        await clearTicketCache()
        const fresh = await resolveTicket(current, true)
        return fetchJson(BOX + path, `boxcli.${fresh.ticket}`, body, timeout, resolved, true)
      }
      throw err
    }
  }
}

export type BoxRequest = Awaited<ReturnType<typeof personalBox>>
