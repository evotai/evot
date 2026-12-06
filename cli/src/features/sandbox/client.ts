import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ACCOUNT = 'https://auto.evot.ai'
export const BOX = 'https://box.evot.ai'

export type BoxMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

async function json(url: string, bearer: string, body?: object, timeoutMs = 20_000, method?: BoxMethod) {
  let res: Response
  try {
    res = await fetch(url, {
      method: method ?? (body !== undefined ? 'POST' : 'GET'), redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${bearer}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw Error('Sandbox request timed out. Try again shortly.')
    }
    const raw = err instanceof Error ? err.message : String(err)
    const cleaned = raw.replace(/\s*For more information, pass `verbose: true`.*$/u, '').trim()
    throw Error(cleaned || 'Could not reach the sandbox service.')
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
    throw Error(`Sandbox request refused (${res.status}). ${reason || hint}`)
  }
  if (res.status === 204) return undefined
  return res.json().catch(() => { throw Error('Invalid JSON response from the sandbox service.') })
}

async function account(): Promise<{ id: string; token: string }> {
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
  const { id } = await account()
  return async (path: string, body?: object, method?: BoxMethod) => {
    const current = await account()
    if (current.id !== id) throw Error('Account changed. Reopen /sandbox.')
    const { access_token: ticket } = await json(`${ACCOUNT}/v1/box/cli-token`, current.token, {})
    if (typeof ticket !== 'string' || !ticket) throw Error('No personal Box ticket in issuer response.')
    const resolved = method ?? (body !== undefined ? 'POST' : 'GET')
    const lifecycle = (resolved === 'DELETE' && /^\/api\/v1\/machines\/[^/]+$/.test(path))
      || (resolved === 'POST' && (path === '/api/v1/machines' || /\/(suspend|stop|resume)$/.test(path)))
    const timeout = lifecycle ? 7 * 60_000 : resolved === 'GET' ? 20_000 : 120_000
    return json(BOX + path, `boxcli.${ticket}`, body, timeout, resolved)
  }
}

export type BoxRequest = Awaited<ReturnType<typeof personalBox>>
