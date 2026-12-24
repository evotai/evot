import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Only this release-owned catalog can authorize installs. A downloaded SKILL.md
// may declare requires.bins, but cannot select a package or installation command.
const tools = new Map([
  ['bendbox', 'bendbox@0.2.6'],
  ['opencli', '@jackwener/opencli@2.1.0'],
  ['agent-browser', 'agent-browser@0.45.1'],
])

export function managedTool(name: string) { return tools.has(name) }

export async function resolveSkillBin(name: string, { install = true, root = join(homedir(), '.evotai', 'tools') } = {}) {
  const spec = tools.get(name)
  if (!spec) throw Error(`Unknown tool. Available: ${[...tools.keys()].join(', ')}`)
  const parent = join(root, name)
  const target = join(parent, spec.slice(spec.lastIndexOf('@') + 1))
  const bin = (dir: string) => join(dir, 'node_modules', '.bin', name)
  if (existsSync(bin(target))) return bin(target)
  if (!install) throw Error(`Press Enter to install ${spec}.`)
  const npm = Bun.which('npm')
  if (!npm || !Bun.which('node')) throw Error(`Install Node.js and npm to use ${name}.`)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const stage = await mkdtemp(join(parent, '.install-'))
  try {
    // Publish only a complete version, even across concurrent evot processes.
    const child = Bun.spawn([npm, 'install', '--prefix', stage, '--no-fund', '--no-audit', '--engine-strict', '--fetch-retries=1', spec], {
      cwd: stage, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe',
      // Lifecycle scripts need the runtime and network settings, not agent secrets.
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(HOME|PATH|TMPDIR|LANG|USER|SHELL|NODE_EXTRA_CA_CERTS|HTTPS?_PROXY|NO_PROXY)$/i.test(key))),
    })
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()])
    if (code || !existsSync(bin(stage))) throw Error(`Could not install ${spec}: ${err.trim().slice(-500) || 'missing executable'}`)
    try { await rename(stage, target) } catch (error) {
      if (!existsSync(bin(target))) throw error
    }
    return bin(target)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export const toolNames = [...tools.keys()]
