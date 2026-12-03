import { personalBox } from './client.js'
import { findMachine, listMachines, machineSettings, machineSummary, mutateMachine, validName } from './machines.js'
import { SANDBOX_USAGE } from './usage.js'

/** No agent, SSH, shell parser or creation path on the management surface. */
export async function sandboxCommand(argv: string[], show: (text: string) => void, confirmDelete: (name: string) => Promise<boolean>, connect = personalBox): Promise<number> {
  const [action = 'list', name] = argv
  if (argv.length === 1 && (action === '--help' || action === 'help')) { show(SANDBOX_USAGE); return 0 }
  const list = action === 'list' && argv.length <= 1
  if (!list && !((action === 'pause' || action === 'delete') && argv.length === 2 && validName(name))) {
    show(SANDBOX_USAGE); return 2
  }
  try {
    const api = await connect()
    if (list) {
      const machines = await listMachines(api)
      show(machines.length ? machines.map(m => `${m.name} · ${machineSummary(m)}\n  ${machineSettings(m)}`).join('\n') : 'No personal sandboxes. Describe what you need in the evot chat.')
    } else {
      const target = await findMachine(api, name!)
      if (action === 'delete' && !await confirmDelete(target.name)) { show('Deletion cancelled.'); return 1 }
      if (action !== 'delete' && action !== 'pause') return 2
      await mutateMachine(api, target, action)
      show(`${action === 'pause' ? 'Paused' : 'Deleted'} ${target.name}.`)
    }
    return 0
  } catch (error) {
    show(error instanceof Error ? error.message : 'Sandbox command failed.')
    return 1
  }
}

export async function confirmTerminalDelete(name: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return false
  const { createInterface } = await import('node:readline/promises')
  const terminal = createInterface({ input: process.stdin, output: process.stderr })
  try { return await terminal.question(`Delete ${name} and its files? Type ${name} to confirm: `) === name }
  finally { terminal.close() }
}
