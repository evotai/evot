import { createHash, randomBytes } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { BoxRequest } from './client.js'

const execute = promisify(execFile)

// Server SSH key grants live 60 minutes; reuse a per-machine keypair & grant for 45 minutes.
const GRANT_TTL_MS = 45 * 60_000
const NAME_TTL_MS = 10 * 60_000
const CONTROL_PERSIST_SEC = '300'

export interface SshEndpoint {
  host: string
  port: number
  user: string
  hostKey: string
}

interface CachedGrant extends SshEndpoint {
  accountId?: string
  expiresAt: number
}

interface CachedNames {
  accountId: string
  updatedAt: number
  byName: Record<string, string>
}

export interface SshRunResult {
  code: number
  stderr?: string
}

export interface SshCacheOptions {
  cacheDir?: string
  socketDir?: string
  accountId?: string
  expectedName?: string
  now?: () => number
  runSsh?: (args: string[], options?: { bufferPreExecStderr?: boolean; env?: Record<string, string> }) => Promise<number | SshRunResult>
  keygen?: (keyPath: string) => Promise<void>
}

function defaultCacheDir() {
  return join(homedir(), '.evotai', 'cache', 'sandbox-ssh')
}

function defaultSocketDir() {
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'u'
  return join(tmpdir(), `evot-ssh-${uid}`)
}

async function ensurePrivateDir(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700).catch(() => {})
}

async function exists(path: string) {
  try { await stat(path); return true } catch { return false }
}

async function writeFileAtomic(path: string, content: string, mode = 0o600): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  await writeFile(tmp, content, { mode })
  await chmod(tmp, mode).catch(() => {})
  try {
    await rename(tmp, path)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

async function ensureKeypair(keyPath: string, keygen: (path: string) => Promise<void>): Promise<void> {
  if (await exists(keyPath) && await exists(keyPath + '.pub')) return
  const lockDir = `${keyPath}.lock`
  const deadline = Date.now() + 5_000
  let locked = false
  while (!locked) {
    try {
      await mkdir(lockDir, { mode: 0o700 })
      locked = true
    } catch {
      if (await exists(keyPath) && await exists(keyPath + '.pub')) return
      const st = await stat(lockDir).catch(() => null)
      if (st && Date.now() - st.mtimeMs > 10_000) {
        await rm(lockDir, { recursive: true, force: true }).catch(() => {})
        continue
      }
      if (Date.now() >= deadline) break
      await new Promise(r => setTimeout(r, 50))
    }
  }
  try {
    if (await exists(keyPath) && await exists(keyPath + '.pub')) return
    await keygen(keyPath)
  } finally {
    if (locked) await rm(lockDir, { recursive: true, force: true }).catch(() => {})
  }
}

function validEndpoint(ep: Partial<SshEndpoint> | null | undefined, id: string, gateway: string): ep is SshEndpoint {
  if (!ep) return false
  const { host, port, user, hostKey } = ep
  return host === gateway && Number.isInteger(port) && port! >= 1 && port! <= 65535 &&
    typeof user === 'string' && /^(?:gh|gg)_\d{1,32}\.[0-9a-f]{16}$/.test(user) && user.endsWith('.' + id) &&
    typeof hostKey === 'string' && /^ssh-ed25519 [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/.test(hostKey) && !/[\r\n]/.test(hostKey)
}

function socketPathFor(socketDir: string, ep: SshEndpoint): string | null {
  const tag = createHash('sha256').update(`${ep.user}@${ep.host}:${ep.port}`).digest('hex').slice(0, 12)
  const path = join(socketDir, `${tag}.sock`)
  // Unix domain socket sun_path limit is 104 bytes on macOS, 108 on Linux.
  return Buffer.byteLength(path, 'utf8') < 96 ? path : null
}

const PRE_EXEC_STDERR_RE = /^(?:bendbox:|ssh:|mux_client|ControlSocket|kex_exchange|Connection (?:closed|reset)|Host key verification|[^\s@]+@[^\s:]+:\s*Permission denied)/im

function isNameMismatchStderr(stderr: string): boolean {
  return /bendbox:\s*Machine name no longer matches/i.test(stderr)
}

function isStaleSessionResult(code: number, stderr: string): boolean {
  if (code === 255) return true
  return code === 1 && /bendbox:\s*(?:SSH grant|Machine not found|Sandbox not found|Machine name no longer matches)/i.test(stderr)
}

function defaultRunSsh(args: string[], options?: { bufferPreExecStderr?: boolean; env?: Record<string, string> }): Promise<SshRunResult> {
  const env = options?.env ? { ...process.env, ...options.env } : undefined
  if (!options?.bufferPreExecStderr) {
    return new Promise<SshRunResult>((resolve, reject) => {
      const child = spawn('/usr/bin/ssh', args, { stdio: 'inherit', ...(env ? { env } : {}) })
      child.on('error', reject)
      child.on('exit', (code, signal) => resolve({ code: code ?? (signal ? 128 + 15 : 1) }))
    })
  }
  return new Promise<SshRunResult>((resolve, reject) => {
    const child = spawn('/usr/bin/ssh', args, { stdio: ['inherit', 'inherit', 'pipe'], ...(env ? { env } : {}) })
    let passthrough = false
    let held = ''
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      if (passthrough) {
        process.stderr.write(chunk)
        return
      }
      held += text
      if (held.length > 1024 || (!PRE_EXEC_STDERR_RE.test(held) && held.includes('\n'))) {
        passthrough = true
        process.stderr.write(held)
        held = ''
      }
    })
    child.on('error', reject)
    child.on('exit', (rawCode, signal) => {
      const code = rawCode ?? (signal ? 128 + 15 : 1)
      if (!passthrough && held && !isStaleSessionResult(code, held)) {
        process.stderr.write(held)
      }
      resolve({ code, stderr: held })
    })
  })
}

async function defaultKeygen(keyPath: string): Promise<void> {
  await rm(keyPath, { force: true })
  await rm(keyPath + '.pub', { force: true })
  await execute('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'evot-sandbox', '-f', keyPath], { timeout: 10_000 })
}

async function closeControlSocket(controlPath: string | null, ep: SshEndpoint) {
  if (!controlPath) return
  await execute('/usr/bin/ssh', ['-F', '/dev/null', '-S', controlPath, '-O', 'exit', `${ep.user}@${ep.host}`], { timeout: 2_000 }).catch(() => {})
  await rm(controlPath, { force: true }).catch(() => {})
}

function buildSshArgs(ep: SshEndpoint, key: string, hosts: string, controlPath: string | null, command: string, expectedName?: string): string[] {
  const mux = controlPath
    ? ['-o', 'ControlMaster=auto', '-o', `ControlPath=${controlPath}`, '-o', `ControlPersist=${CONTROL_PERSIST_SEC}`]
    : ['-o', 'ControlMaster=no']
  const sendEnv = expectedName ? ['-o', 'SendEnv=BENDBOX_EXPECTED_NAME'] : []
  return [
    '-F', '/dev/null', '-T', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'GlobalKnownHostsFile=/dev/null', '-o', `UserKnownHostsFile=${hosts}`,
    '-o', 'ConnectTimeout=60', '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3',
    ...sendEnv, ...mux, '-i', key, '-p', String(ep.port), `${ep.user}@${ep.host}`, command,
  ]
}

export async function readCachedMachineId(accountId: string, name: string, cacheDir = defaultCacheDir(), now = Date.now()): Promise<string | null> {
  try {
    const raw = await readFile(join(cacheDir, 'names.json'), 'utf8')
    const parsed = JSON.parse(raw) as Partial<CachedNames>
    if (parsed.accountId !== accountId || typeof parsed.updatedAt !== 'number' || now - parsed.updatedAt > NAME_TTL_MS) return null
    const id = parsed.byName?.[name]
    return typeof id === 'string' && /^[0-9a-f]{16}$/.test(id) ? id : null
  } catch {
    return null
  }
}

export async function writeCachedMachineNames(accountId: string, machines: Array<{ name: string; id: string }>, cacheDir = defaultCacheDir(), now = Date.now()): Promise<void> {
  try {
    await ensurePrivateDir(cacheDir)
    const counts = new Map<string, number>()
    for (const m of machines) counts.set(m.name, (counts.get(m.name) ?? 0) + 1)
    const byName: Record<string, string> = {}
    for (const m of machines) {
      if (counts.get(m.name) === 1) byName[m.name] = m.id
    }
    const payload: CachedNames = { accountId, updatedAt: now, byName }
    await writeFileAtomic(join(cacheDir, 'names.json'), JSON.stringify(payload) + '\n', 0o600)
  } catch { /* best-effort cache */ }
}

export async function invalidateCachedMachineName(name: string, cacheDir = defaultCacheDir()): Promise<void> {
  try {
    const path = join(cacheDir, 'names.json')
    const parsed = JSON.parse(await readFile(path, 'utf8')) as Partial<CachedNames>
    if (parsed.byName && name in parsed.byName) {
      delete parsed.byName[name]
      await writeFileAtomic(path, JSON.stringify(parsed) + '\n', 0o600)
    }
  } catch { /* ignore */ }
}

export async function invalidateMachineSshCache(id: string, cacheDir = defaultCacheDir()): Promise<void> {
  await rm(join(cacheDir, `${id}.json`), { force: true }).catch(() => {})
}

/** Run `command` on the machine over a machine-scoped SSH grant, reusing the
 *  cached Ed25519 grant and OpenSSH ControlMaster socket across calls.
 *  If a cached session fails with SSH transport error 255 (remote command never
 *  ran), tears down the stale state and retries once with a fresh grant. */
export async function sandboxSsh(
  api: BoxRequest | (() => Promise<BoxRequest>),
  id: string,
  command: string,
  gateway = 'ssh.box.evot.ai',
  options: SshCacheOptions = {},
): Promise<number> {
  const cacheDir = options.cacheDir ?? defaultCacheDir()
  const socketDir = options.socketDir ?? defaultSocketDir()
  const now = options.now ?? Date.now
  const runSsh = options.runSsh ?? defaultRunSsh
  const keygen = options.keygen ?? defaultKeygen
  const resolveApi = async () => (typeof api === 'function' && api.length === 0 ? await (api as () => Promise<BoxRequest>)() : (api as BoxRequest))

  await ensurePrivateDir(cacheDir)
  const key = join(cacheDir, `${id}.key`)
  const hosts = join(cacheDir, `${id}.hosts`)
  const metaPath = join(cacheDir, `${id}.json`)

  const readCachedGrant = async (): Promise<CachedGrant | null> => {
    try {
      const parsed = JSON.parse(await readFile(metaPath, 'utf8')) as Partial<CachedGrant>
      if (options.accountId && parsed.accountId && parsed.accountId !== options.accountId) return null
      if (typeof parsed.expiresAt !== 'number' || parsed.expiresAt <= now()) return null
      if (!validEndpoint(parsed, id, gateway)) return null
      if (!(await exists(key)) || !(await exists(hosts))) return null
      return parsed as CachedGrant
    } catch {
      return null
    }
  }

  const sshEnv = options.expectedName ? { BENDBOX_EXPECTED_NAME: options.expectedName } : undefined
  const execSsh = async (args: string[], bufferPreExecStderr: boolean): Promise<SshRunResult> => {
    const res = await runSsh(args, { bufferPreExecStderr, ...(sshEnv ? { env: sshEnv } : {}) })
    return typeof res === 'number' ? { code: res, stderr: '' } : { code: res.code, stderr: res.stderr ?? '' }
  }

  // 1. Warm path: reuse cached key + endpoint + ControlMaster (0 HTTP calls).
  const cached = await readCachedGrant()
  if (cached) {
    const controlPath = socketPathFor(socketDir, cached)
    if (controlPath) await ensurePrivateDir(socketDir)
    const { code, stderr } = await execSsh(buildSshArgs(cached, key, hosts, controlPath, command, options.expectedName), true)
    if (!isStaleSessionResult(code, stderr ?? '')) return code
    if (isNameMismatchStderr(stderr ?? '')) return 255
    // Pre-exec SSH/gateway rejection (exit 255 or revoked/deleted grant on live mux):
    // drop stale mux socket & cached grant, then fall through to a fresh grant once.
    await closeControlSocket(controlPath, cached)
    await rm(metaPath, { force: true }).catch(() => {})
  }

  // 2. Cold path: reuse per-machine keypair (avoids burning 50 grants/hr), refresh grant & connect.
  await ensureKeypair(key, keygen)
  const box = await resolveApi()
  await box(`/api/v1/machines/${id}/ssh-keys`, {
    name: 'evot-sandbox',
    publicKey: await readFile(key + '.pub', 'utf8'),
  })
  const endpoint = await box(`/api/v1/machines/${id}/ssh-keys`)
  if (!validEndpoint(endpoint, id, gateway)) {
    throw Error('Invalid SSH endpoint from Box.')
  }
  const hostLine = `${endpoint.port === 22 ? endpoint.host : `[${endpoint.host}]:${endpoint.port}`} ${endpoint.hostKey}\n`
  await writeFileAtomic(hosts, hostLine, 0o600)
  const grant: CachedGrant = {
    host: endpoint.host,
    port: endpoint.port,
    user: endpoint.user,
    hostKey: endpoint.hostKey,
    ...(options.accountId ? { accountId: options.accountId } : {}),
    expiresAt: now() + GRANT_TTL_MS,
  }
  await writeFileAtomic(metaPath, JSON.stringify(grant) + '\n', 0o600)
  const controlPath = socketPathFor(socketDir, grant)
  if (controlPath) await ensurePrivateDir(socketDir)
  return (await execSsh(buildSshArgs(grant, key, hosts, controlPath, command, options.expectedName), false)).code
}
