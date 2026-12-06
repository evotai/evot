import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { BoxRequest } from './client.js'

const execute = promisify(execFile)

/** Run `command` on the machine over a one-off, machine-scoped SSH grant.
 *  Output streams straight to this process, so a Bash tool call shows it live
 *  and gets the remote exit status as its own. */
export async function sandboxSsh(api: BoxRequest, id: string, command: string, gateway = 'ssh.box.evot.ai'): Promise<number> {
  const dir = await mkdtemp(join(tmpdir(), 'evot-sandbox-'))
  const key = join(dir, 'identity'), hosts = join(dir, 'known_hosts')
  try {
    await execute('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'evot-sandbox', '-f', key], { timeout: 10_000 })
    await api(`/api/v1/machines/${id}/ssh-keys`, {
      name: 'evot-sandbox', publicKey: await readFile(key + '.pub', 'utf8'),
    })
    const { host, port, user, hostKey } = await api(`/api/v1/machines/${id}/ssh-keys`)
    if (host !== gateway || !Number.isInteger(port) || port < 1 || port > 65535 ||
      typeof user !== 'string' || !/^gh_\d{1,32}\.[0-9a-f]{16}$/.test(user) || !user.endsWith('.' + id) ||
      typeof hostKey !== 'string' || !/^ssh-ed25519 [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/.test(hostKey) || /[\r\n]/.test(hostKey)) {
      throw Error('Invalid SSH endpoint from Box.')
    }
    await writeFile(hosts, `${port === 22 ? host : `[${host}]:${port}`} ${hostKey}\n`, { mode: 0o600 })
    const args = ['-F', '/dev/null', '-T', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
      '-o', 'StrictHostKeyChecking=yes', '-o', 'GlobalKnownHostsFile=/dev/null', '-o', `UserKnownHostsFile=${hosts}`,
      '-o', 'ConnectTimeout=60', '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3', '-i', key, '-p', String(port), `${user}@${host}`, command]
    return await new Promise<number>((resolve, reject) => {
      const child = spawn('/usr/bin/ssh', args, { stdio: 'inherit' })
      child.on('error', reject)
      child.on('exit', (code, signal) => resolve(code ?? (signal ? 128 + 15 : 1)))
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
