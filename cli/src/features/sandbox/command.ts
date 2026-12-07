import { BOX, currentAccount, personalBox, type BoxRequest } from './client.js'
import {
  findMachine, listMachines, machineSettings, machineSummary, machineUrl, mutateMachine, PORT_LINKS, portDomains, portLines,
  publishPort, setAutoSuspend, setInternal, unpublishPort, validInternal, validName, validPort, workspaceInfo, type PortLink, type SandboxMachine,
} from './machines.js'
import { invalidateCachedMachineName, invalidateMachineSshCache, readCachedMachineId, sandboxSsh, writeCachedMachineNames } from './ssh.js'
import { SANDBOX_USAGE } from './usage.js'

type Ssh = typeof sandboxSsh

/** Minutes of idleness before auto-suspend, as Box accepts them. */
const AUTO_SUSPEND: Record<string, number> = { '5': 300, '10': 600, '30': 1800, off: 0 }

/** A change to one named machine: what it sends, then what it reports. */
type Change = (api: BoxRequest, target: SandboxMachine) => Promise<string>

/** Parses `ACTION NAME ...ARGS` into a change, or null when it is not one. */
function change(action: string, args: string[]): Change | null {
  const [value, extra] = args
  if ((action === 'suspend' || action === 'stop' || action === 'resume') && args.length === 0) {
    const done = { suspend: 'Suspended', stop: 'Stopped', resume: 'Resumed' }[action]
    return async (api, target) => { await mutateMachine(api, target, action); return `${done} ${target.name}.` }
  }
  if (action === 'auto-suspend' && args.length === 1 && Object.hasOwn(AUTO_SUSPEND, value!)) {
    const seconds = AUTO_SUSPEND[value!]!
    return async (api, target) => {
      await setAutoSuspend(api, target, seconds)
      return `${target.name} auto-suspend: ${seconds ? `after ${seconds / 60} min idle` : 'off'}.`
    }
  }
  if (action === 'internal' && args.length === 1 && validInternal(value)) {
    return async (api, target) => {
      await setInternal(api, target, value)
      return value === 'none' ? `${target.name} left the internal network; no other sandbox reaches it.`
        : `${target.name} joined internal network ${value}; other running sandboxes in it reach ${target.name}.internal on any TCP port.`
    }
  }
  const port = Number(value)
  if (action === 'publish' && (args.length === 1 || args.length === 2) && validPort(port) && (extra === undefined || PORT_LINKS.includes(extra as PortLink))) {
    const link = (extra ?? 'workspace') as PortLink
    return async (api, target) => {
      await publishPort(api, target, port, link)
      const [published, domains] = await Promise.all([findMachine(api, target.name), portDomains(api)])
      const line = portLines({ ...published, ports: [port] }, domains)[0]!
      return `Published ${target.name} port ${port}. ${line}` + (line.includes(' workspace preview: ') ? ' (opens for someone signed in to the Box console)' : '')
    }
  }
  if (action === 'unpublish' && args.length === 1 && validPort(port)) {
    return async (api, target) => { await unpublishPort(api, target, port); return `Unpublished ${target.name} port ${port}.` }
  }
  return null
}

/** Management plus SSH on an existing machine. Creation stays in the chat
 *  guide, where the user confirms the slot it takes. */
export async function sandboxCommand(argv: string[], show: (text: string) => void, confirmDelete: (name: string) => Promise<boolean>, connect = personalBox, ssh: Ssh = sandboxSsh): Promise<number> {
  const [action = 'list', name, ...args] = argv
  if (argv.length === 1 && (action === '--help' || action === 'help')) { show(SANDBOX_USAGE); return 0 }
  if (action === 'ssh') {
    const command = args[0] === '--' ? args.slice(1).join(' ') : ''
    if (!validName(name) || !command.trim()) { show(SANDBOX_USAGE); return 2 }
    const useCache = connect === personalBox && ssh === sandboxSsh
    try {
      if (useCache) {
        const { id: accountId } = await currentAccount()
        const cachedId = await readCachedMachineId(accountId, name)
        if (cachedId) {
          let lazyApi: BoxRequest | null = null
          const getApi = async () => (lazyApi ??= await connect())
          let firstCode: number | null = null
          let firstErr: unknown = null
          try {
            firstCode = await sandboxSsh(getApi, cachedId, command, undefined, { accountId, expectedName: name })
            if (firstCode !== 255) return firstCode
          } catch (err) {
            firstErr = err
          }
          // Machine may have been renamed or deleted/recreated under the same name; resolve fresh once.
          await invalidateCachedMachineName(name)
          const api = await getApi()
          const machines = await listMachines(api)
          await writeCachedMachineNames(accountId, machines)
          const matches = machines.filter(m => m.name === name)
          if (matches.length !== 1) throw Error(`No unique personal sandbox named ${name}.`)
          if (matches[0]!.id !== cachedId) {
            return await sandboxSsh(api, matches[0]!.id, command, undefined, { accountId, expectedName: name })
          }
          await invalidateMachineSshCache(cachedId)
          if (firstErr !== null) throw firstErr
          return firstCode ?? 255
        }
        const api = await connect()
        const machines = await listMachines(api)
        await writeCachedMachineNames(accountId, machines)
        const matches = machines.filter(m => m.name === name)
        if (matches.length !== 1) throw Error(`No unique personal sandbox named ${name}.`)
        return await sandboxSsh(api, matches[0]!.id, command, undefined, { accountId, expectedName: name })
      }
      const api = await connect()
      const target = await findMachine(api, name)
      return await ssh(api, target.id, command)
    } catch (error) {
      show(error instanceof Error ? error.message : 'Sandbox SSH failed.')
      return 255
    }
  }
  const list = action === 'list' && argv.length <= 1
  const remove = action === 'delete' && args.length === 0
  const edit = validName(name) ? change(action, args) : null
  if (!list && !(remove && validName(name)) && !edit) { show(SANDBOX_USAGE); return 2 }
  try {
    const api = await connect()
    if (list) {
      const [machines, info] = await Promise.all([
        listMachines(api),
        workspaceInfo(api).catch(() => ({ domains: {}, storage: undefined })),
      ])
      if (connect === personalBox) {
        const acct = await currentAccount().catch(() => null)
        if (acct) await writeCachedMachineNames(acct.id, machines)
      }
      const lines = machines.map(m => [`${m.name} · ${machineSummary(m)}`, machineSettings(m), ...portLines(m, info.domains).map(p => `Port ${p}`), machineUrl(m)].join('\n  '))
      if (info.storage) {
        lines.push(`Storage: ${info.storage.uri} (region: ${info.storage.region} · ${BOX}/storage)`)
      }
      show(lines.length ? lines.join('\n')
        : 'No personal sandboxes. Describe what you need in the evot chat.')
      return 0
    }
    const target = await findMachine(api, name!)
    if (edit) { show(await edit(api, target)); return 0 }
    if (!await confirmDelete(target.name)) { show('Deletion cancelled.'); return 1 }
    await mutateMachine(api, target, 'delete')
    if (connect === personalBox) {
      await invalidateCachedMachineName(target.name)
      await invalidateMachineSshCache(target.id)
    }
    show(`Deleted ${target.name}.`)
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
