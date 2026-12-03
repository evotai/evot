import type { BoxRequest } from './client.js'

export const validName = (name: unknown): name is string => typeof name === 'string' && /^[a-z0-9][a-z0-9._-]{0,47}$/i.test(name)
export interface SandboxMachine { name: string; state: string; id: string }
export function machine(value: Partial<SandboxMachine> | null): SandboxMachine {
  if (!value || !validName(value.name) || typeof value.state !== 'string' || !/^[a-z]+$/.test(value.state) ||
    typeof value.id !== 'string' || !/^[0-9a-f]{16}$/.test(value.id)) throw Error('Invalid machine response from Box.')
  return { name: value.name, state: value.state, id: value.id }
}

export async function listMachines(api: BoxRequest): Promise<SandboxMachine[]> {
  const { machines } = await api('/api/machines')
  if (!Array.isArray(machines)) throw Error('Invalid machine list from Box.')
  return machines.map(machine)
}

export async function mutateMachine(api: BoxRequest, target: SandboxMachine, action: 'delete' | 'pause') {
  await api(`/api/machines/${target.id}/${action}`, action === 'delete' ? { confirm: target.name } : {})
}

export async function findMachine(api: BoxRequest, name: string): Promise<SandboxMachine> {
  const { machines } = await api(`/api/machines?name=${encodeURIComponent(name)}`)
  if (!Array.isArray(machines) || machines.length !== 1 || machines[0]?.name !== name) throw Error(`No unique personal sandbox named ${name}.`)
  return machine(machines[0])
}
