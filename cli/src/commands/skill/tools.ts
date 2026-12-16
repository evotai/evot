import { resolveSkillBin, toolNames } from '../../features/skill-tools.js'
import { sandboxEnvironment } from '../../features/sandbox/client.js'

export async function runSkillTool([name, ...args]: string[]): Promise<number> {
  if (!name || name === '--help') {
    console.log(`Usage: evot tool <${toolNames.join('|')}> [args...]\nInstalls the selected CLI privately on first use.`)
    return 0
  }
  const env = name === 'bendbox' ? sandboxEnvironment(args) : process.env
  const bin = await resolveSkillBin(name)
  if (name === 'bendbox' && sandboxEnvironment(args).XDG_CACHE_HOME !== env.XDG_CACHE_HOME) {
    throw Error('Account changed while installing bendbox. Please retry.')
  }
  return Bun.spawn([bin, ...args], { env, stdio: ['inherit', 'inherit', 'inherit'] }).exited
}
