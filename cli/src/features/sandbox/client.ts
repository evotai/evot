import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ACCOUNT = 'https://auto.evot.ai'
export const BOX = 'https://box.evot.ai'

async function json(url: string, bearer: string, body?: object, timeoutMs = 120_000) {
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) {
    const hint = res.status === 401 ? 'Sign in with /login or check the Box CLI deployment.'
      : res.status === 403 ? 'Check GitHub account access and Box permissions.'
      : res.status === 409 ? 'Check the machine state, name and quota.'
      : res.status === 404 ? 'Check the sandbox and server deployment.' : 'Check Box availability.'
    // Lifecycle errors are safe server-authored reasons (quota, name conflict,
    // pending outcome, etc.). Do not render an HTML error page from the edge.
    const detail = url.startsWith(BOX + '/') && res.headers.get('content-type')?.includes('application/json')
      ? (await res.json().catch(() => null))?.error : null
    const reason = typeof detail === 'string' ? detail.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 300) : ''
    throw Error(`Sandbox request refused (${res.status}). ${reason || hint}`)
  }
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
  return async (path: string, body?: object) => {
    const current = await account()
    if (current.id !== id) throw Error('Account changed. Reopen /sandbox.')
    const { access_token: ticket } = await json(`${ACCOUNT}/v1/box/cli-token`, current.token, {})
    if (typeof ticket !== 'string' || !ticket) throw Error('No personal Box ticket in issuer response.')
    const lifecycle = body && (path === '/api/machines' || /\/(pause|stop|resume|delete)$/.test(path))
    return json(BOX + path, `boxcli.${ticket}`, body, lifecycle ? 7 * 60_000 : 120_000)
  }
}

export type BoxRequest = Awaited<ReturnType<typeof personalBox>>
