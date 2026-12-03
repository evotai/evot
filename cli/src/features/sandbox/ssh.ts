import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { BoxRequest } from './client.js'

const execute = promisify(execFile)

export async function sandboxSsh(api: BoxRequest, id: string, command: string, gateway = 'ssh.box.evot.ai') {
  const dir = await mkdtemp(join(tmpdir(), 'evot-sandbox-'))
  const key = join(dir, 'identity'), hosts = join(dir, 'known_hosts')
  try {
    await execute('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'evot-sandbox', '-f', key], { timeout: 10_000 })
    const { host, port, user, hostKey } = await api(`/api/machines/${id}/ssh`, {
      name: 'evot-sandbox', publicKey: await readFile(key + '.pub', 'utf8'),
    })
    if (host !== gateway || !Number.isInteger(port) || port < 1 || port > 65535 ||
      typeof user !== 'string' || !/^gh_\d{1,32}\.[0-9a-f]{16}$/.test(user) || !user.endsWith('.' + id) ||
      typeof hostKey !== 'string' || !/^ssh-ed25519 [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/.test(hostKey) || /[\r\n]/.test(hostKey)) {
      throw Error('Invalid SSH endpoint from Box.')
    }
    await writeFile(hosts, `${port === 22 ? host : `[${host}]:${port}`} ${hostKey}\n`, { mode: 0o600 })
    const args = ['-F', '/dev/null', '-nT', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
      '-o', 'StrictHostKeyChecking=yes', '-o', 'GlobalKnownHostsFile=/dev/null', '-o', `UserKnownHostsFile=${hosts}`,
      '-o', 'ConnectTimeout=60', '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3', '-i', key, '-p', String(port), `${user}@${host}`, command]
    try {
      const { stdout, stderr } = await execute('/usr/bin/ssh', args, { timeout: 65 * 60_000, maxBuffer: 1024 * 1024 })
      return { output: stdout + stderr, code: 0 }
    } catch (err) {
      const e = err as { code?: number | string; stdout?: string; stderr?: string }
      if (typeof e.code === 'number' && e.code > 0 && e.code < 255) return { output: (e.stdout ?? '') + (e.stderr ?? ''), code: e.code }
      throw Error('SSH interrupted or refused. Remote result unknown; command was not retried.')
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
