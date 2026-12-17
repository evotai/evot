/** Shared HTTP boundary for a local evot console. Credentials are entered in
 * the browser, never sent through this client's discovery requests. */
export async function consoleJson(address: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
  const url = new URL(path, address)
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.username || url.password) throw new Error('Settings must use a local evot console.')
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1'
  // Bun applies proxy environment settings even to loopback requests. Preserve
  // the user's exemptions and add only this console host; never disable proxies
  // globally (cloud/model traffic still needs them).
  for (const name of ['NO_PROXY', 'no_proxy'] as const) {
    const entries = (process.env[name] ?? '').split(',').filter(Boolean)
    if (!entries.includes(url.hostname)) entries.push(url.hostname)
    process.env[name] = entries.join(',')
  }
  const headers = new Headers()
  if (body !== undefined) headers.set('content-type', 'application/json')
  const response = await fetch(url, {
    headers,
    method: body === undefined ? 'GET' : 'POST',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(5000), redirect: 'error',
  })
  if (!response.ok) return { status: response.status, data: null }
  return { status: response.status, data: await response.json() }
}

export interface ConsoleSnapshot {
  env_file_path: string
}

export async function inspectConsole(address: string): Promise<ConsoleSnapshot> {
  const { status, data } = await consoleJson(address, '/api/models')
  if (status !== 200) throw new Error('The settings port is occupied but no evot console is available there.')
  const snapshot = data as { env_file_path?: unknown; providers?: unknown }
  if (typeof snapshot?.env_file_path !== 'string' || !Array.isArray(snapshot.providers)) {
    throw new Error('The settings port is occupied by a different service.')
  }
  return { env_file_path: snapshot.env_file_path }
}
