import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveSkillBin } from '../skill-tools.js'

export type BoxRequest = (...args: string[]) => Promise<unknown>

// Bendbox otherwise prefers its own login and caches tickets by server, not account.
function account() {
  try {
    const auth = JSON.parse(readFileSync(join(homedir(), '.evotai', 'auth.json'), 'utf8'))
    if (auth.server_base_url === 'https://auto.evot.ai' && auth.user?.id && auth.cli_token) {
      return createHash('sha256').update(JSON.stringify([auth.user.id, auth.cli_token])).digest('hex').slice(0, 24)
    }
  } catch { /* absent or incomplete login */ }
  throw Error('Sandbox requires an evot.ai account. Sign in with /login.')
}

function environment(id: string) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('BENDBOX_') || key === 'BOX_AUTH') delete env[key]
  const root = join(homedir(), '.evotai', 'cache', id)
  return { ...env, XDG_CACHE_HOME: root, XDG_CONFIG_HOME: root }
}

export function sandboxEnvironment(args: string[]) {
  // Global flags precede the command. Do not expose machine creation/deletion,
  // alternate logins or API origins through the agent-facing entry point.
  const action = args.find(arg => arg !== '--json')
  if (!action || ['--help', '-h', 'help', '--version', '-v', 'version'].includes(action)) return process.env
  if (['--url', 'create', 'new', 'rm', 'delete', 'mcp', 'login', 'logout'].includes(action)) {
    throw Error('Use /sandbox for machine creation and deletion, and /login for account changes.')
  }
  return environment(account())
}

export async function personalBox(install = true): Promise<BoxRequest> {
  const id = account()
  const bin = await resolveSkillBin('bendbox', { install })
  return async (...args) => {
    if (account() !== id) throw Error('Account changed. Reopen /sandbox.')
    const child = Bun.spawn([bin, '--json', ...args], { env: environment(id), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    if (code) throw Error(err.trim() || `bendbox exited with status ${code}`)
    try { return JSON.parse(out) } catch { throw Error('Invalid JSON from bendbox. Check /sandbox before retrying.') }
  }
}
