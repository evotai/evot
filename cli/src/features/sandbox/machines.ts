import type { CommandList } from '../../ui/notice-layout.js'
import type { BoxRequest } from './client.js'

export const validName = (name: unknown): name is string => typeof name === 'string' && /^[a-z0-9][a-z0-9._-]{0,47}$/i.test(name)
export interface SandboxMachine {
  name: string; state: string; id: string
  cpu?: number; memory?: number; disk?: number; source?: string; idleSeconds?: number; network?: string; internal?: string
}

function integer(value: unknown, min: number) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min ? value : undefined
}

function displayName(value: unknown) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) ? value : undefined
}

function memoryLabel(mib: number | undefined) {
  if (mib === undefined) return '—'
  const gib = mib / 1024
  return `${Number.isInteger(gib) ? gib : gib.toFixed(1)} GiB`
}

export function resources(m: Pick<SandboxMachine, 'cpu' | 'memory' | 'disk'>) {
  return `${m.cpu ?? '—'} vCPU · ${memoryLabel(m.memory)} RAM · ${m.disk === undefined ? '—' : `${m.disk} GiB`} disk`
}

export function machineSummary(m: SandboxMachine) {
  return [m.state, m.source, resources(m)].filter(Boolean).join(' · ')
}

export function machineUrl(m: Pick<SandboxMachine, 'id'>) {
  return `https://box.evot.ai/machines?open=${m.id}`
}

export function machineSettings(m: SandboxMachine) {
  const seconds = m.idleSeconds
  const idle = seconds === undefined ? '—' : seconds === 0 ? 'off' : seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`
  return `Network: ${m.network ?? '—'} · Internal network: ${m.internal ?? 'none'} · Auto-suspend: ${idle}`
}

export function machine(raw: unknown): SandboxMachine {
  const value = raw as Partial<SandboxMachine> | null
  if (!value || !validName(value.name) || typeof value.state !== 'string' || !/^[a-z]+$/.test(value.state) ||
    typeof value.id !== 'string' || !/^[0-9a-f]{16}$/.test(value.id)) throw Error('Invalid machine response from bendbox.')
  return { name: value.name, state: value.state, id: value.id, cpu: integer(value.cpu, 1),
    memory: integer(value.memory, 1), disk: integer(value.disk, 1), source: displayName(value.source),
    idleSeconds: integer(value.idleSeconds, 0), network: displayName(value.network), internal: displayName(value.internal) }
}

export async function listMachines(api: BoxRequest): Promise<SandboxMachine[]> {
  const machines = await api('ls', '--fresh')
  if (!Array.isArray(machines)) throw Error('Invalid machine list from bendbox.')
  return machines.map(machine)
}

export function sandboxListing(machines: SandboxMachine[], limit = machines.length): CommandList {
  const rows = machines.slice(0, limit).map(m => ({ name: m.name, badge: m.state,
    detail: [m.source, resources(m)].filter(Boolean).join(' · '), meta: machineSettings(m), url: machineUrl(m) }))
  const note = !rows.length ? 'No personal sandboxes. Describe what you need in the evot chat.'
    : rows.length < machines.length ? `Showing ${rows.length} of ${machines.length} sandboxes.` : undefined
  return { title: 'Personal sandboxes', rows, ...(note ? {note} : {}) }
}

export async function findMachine(api: BoxRequest, name: string): Promise<SandboxMachine> {
  const matches = (await listMachines(api)).filter(m => m.name === name)
  if (matches.length !== 1) throw Error(`Expected one sandbox named ${name}. Check /sandbox.`)
  return matches[0]!
}

export async function mutateMachine(api: BoxRequest, target: SandboxMachine, action: 'delete' | 'suspend') {
  // Bendbox accepts either name or ID; reject an ambiguous or replaced selection.
  const matches = (await listMachines(api)).filter(m => m.id === target.id || m.name === target.id)
  if (matches.length !== 1 || matches[0]?.id !== target.id || matches[0].name !== target.name) {
    throw Error('Sandbox changed. Reopen /sandbox.')
  }
  if (action === 'delete') await api('rm', target.id, '--yes')
  else await api('suspend', target.id)
}
