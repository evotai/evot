import type { CommandList } from '../../ui/notice-layout.js'
import { BOX, type BoxRequest } from './client.js'

export const validName = (name: unknown): name is string => typeof name === 'string' && /^[a-z0-9][a-z0-9._-]{0,47}$/i.test(name)
export interface SandboxMachine {
  name: string; state: string; id: string
  cpu?: number; memory?: number; disk?: number; source?: string; idleSeconds?: number; network?: string
  /** The internal network it joined; absent when no other machine reaches it. */
  internal?: string
  /** Published ports, and the routes of those on a public or private link. */
  ports?: number[]; publicPorts?: Record<number, string>; privatePorts?: Record<number, string>
}
export type Lifecycle = 'delete' | 'suspend' | 'stop' | 'resume'
export type PortLink = 'workspace' | 'public' | 'private'
export const PORT_LINKS: readonly PortLink[] = ['workspace', 'public', 'private']
export const validPort = (value: number) => Number.isSafeInteger(value) && value >= 1 && value <= 65535

function integer(value: unknown, min: number) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min ? value : undefined
}

function routes(value: unknown) {
  if (!value || typeof value !== 'object') return undefined
  const entries = Object.entries(value).filter(([port, route]) => validPort(Number(port)) && typeof route === 'string' && /^[0-9a-f]{8,64}$/.test(route))
  return entries.length ? Object.fromEntries(entries.map(([port, route]) => [Number(port), route as string])) : undefined
}

function displayName(value: unknown) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) ? value : undefined
}

/** Box reports memory in MiB; show it in GiB, as cloud instance types do. */
export function memoryLabel(mib: number | undefined) {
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

/** The machine's page in the Box console. The id is validated as 16 hex digits. */
export function machineUrl(m: Pick<SandboxMachine, 'id'>) {
  return `${BOX}/machines?open=${m.id}`
}

export function machineSettings(m: SandboxMachine) {
  const seconds = m.idleSeconds
  const idle = seconds === undefined ? '—' : seconds === 0 ? 'off' : seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`
  return `Network: ${m.network ?? '—'} · Internal network: ${m.internal ?? 'none'} · Auto-suspend: ${idle}`
}
export function machine(value: Partial<SandboxMachine> | null): SandboxMachine {
  if (!value || !validName(value.name) || typeof value.state !== 'string' || !/^[a-z]+$/.test(value.state) ||
    typeof value.id !== 'string' || !/^[0-9a-f]{16}$/.test(value.id)) throw Error('Invalid machine response from Box.')
  return { name: value.name, state: value.state, id: value.id, cpu: integer(value.cpu, 1),
    memory: integer(value.memory, 1), disk: integer(value.disk, 1), source: displayName(value.source),
    idleSeconds: integer(value.idleSeconds, 0), network: displayName(value.network),
    internal: displayName(value.internal),
    ports: Array.isArray(value.ports) ? value.ports.filter(validPort) : undefined,
    publicPorts: routes(value.publicPorts), privatePorts: routes(value.privatePorts) }
}

export async function listMachines(api: BoxRequest): Promise<SandboxMachine[]> {
  const { machines } = await api('/api/v1/machines')
  if (!Array.isArray(machines)) throw Error('Invalid machine list from Box.')
  return machines.map(machine)
}

export function sandboxListing(machines: SandboxMachine[], limit = machines.length): CommandList {
  const rows = machines.slice(0, limit).map(m => ({ name: m.name, badge: m.state,
    detail: [m.source, resources(m)].filter(Boolean).join(' · '), meta: machineSettings(m), url: machineUrl(m) }))
  const note = !rows.length ? 'No personal sandboxes. Describe what you need in the evot chat.'
    : rows.length < machines.length ? `Showing ${rows.length} of ${machines.length} sandboxes.` : undefined
  return { title: 'Personal sandboxes', rows, ...(note ? {note} : {}) }
}

export async function mutateMachine(api: BoxRequest, target: SandboxMachine, action: Lifecycle) {
  if (action === 'delete') {
    await api(`/api/v1/machines/${target.id}`, { confirm: target.name }, 'DELETE')
    return
  }
  await api(`/api/v1/machines/${target.id}/${action}`, {}, 'POST')
}

/** Box's internal networks; `none` leaves, so no other machine reaches it. */
export const INTERNAL_NETWORKS = ['default'] as const
export type InternalChoice = typeof INTERNAL_NETWORKS[number] | 'none'
export const validInternal = (value: unknown): value is InternalChoice =>
  value === 'none' || INTERNAL_NETWORKS.includes(value as typeof INTERNAL_NETWORKS[number])

export async function setInternal(api: BoxRequest, target: SandboxMachine, network: InternalChoice) {
  await api(`/api/v1/machines/${target.id}`, { internal: network === 'none' ? null : network }, 'PATCH')
}

export async function setAutoSuspend(api: BoxRequest, target: SandboxMachine, idleSeconds: number) {
  await api(`/api/v1/machines/${target.id}`, { idleSeconds }, 'PATCH')
}

export async function publishPort(api: BoxRequest, target: SandboxMachine, port: number, link: PortLink) {
  await api(`/api/v1/machines/${target.id}/ports/${port}`, { public: link === 'public', private: link === 'private' }, 'PUT')
}

export async function unpublishPort(api: BoxRequest, target: SandboxMachine, port: number) {
  await api(`/api/v1/machines/${target.id}/ports/${port}`, undefined, 'DELETE')
}

/** Domain suffixes of public and private-link addresses, when Box has them. */
export interface PortDomains { preview?: string; private?: string }
export interface WorkspaceStorage { uri: string; bucket: string; prefix: string; region: string }
export interface WorkspaceInfo { domains: PortDomains; storage?: WorkspaceStorage }

export async function workspaceInfo(api: BoxRequest): Promise<WorkspaceInfo> {
  const me = await api('/api/v1/me')
  const suffix = (value: unknown) => typeof value === 'string' && /^(\.[a-z0-9-]+)+$/.test(value) ? value : undefined
  const st = me?.storage
  const storage = st && typeof st === 'object'
    && typeof st.uri === 'string' && /^s3:\/\/[a-z0-9.-]+\/[A-Za-z0-9._/-]+$/.test(st.uri)
    && typeof st.bucket === 'string' && typeof st.prefix === 'string' && typeof st.region === 'string'
    ? { uri: st.uri, bucket: st.bucket, prefix: st.prefix, region: st.region }
    : undefined
  return { domains: { preview: suffix(me?.previewSuffix), private: suffix(me?.privateSuffix) }, storage }
}

export async function portDomains(api: BoxRequest): Promise<PortDomains> {
  return (await workspaceInfo(api)).domains
}

/** One line per published port, as the console's Ports tab names them. A
 *  workspace preview opens only for someone signed in to the Box console. */
export function portLines(m: SandboxMachine, domains: PortDomains): string[] {
  return (m.ports ?? []).map(port => {
    const pub = m.publicPorts?.[port], link = m.privatePorts?.[port]
    if (pub && domains.preview) return `${port} public: https://${port}-${pub}${domains.preview}`
    if (link && domains.private) return `${port} private link: https://${port}-${link}${domains.private}`
    return `${port} workspace preview: ${BOX}/port/${m.id}/${port}/`
  })
}

export async function findMachine(api: BoxRequest, name: string): Promise<SandboxMachine> {
  const matches = (await listMachines(api)).filter(m => m.name === name)
  if (matches.length !== 1) throw Error(`No unique personal sandbox named ${name}.`)
  return matches[0]!
}
