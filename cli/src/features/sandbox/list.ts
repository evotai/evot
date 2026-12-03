import { browseWindow, handleBrowseListKey } from '../../ui/browse-window.js'
import type { KeyEvent } from '../../ui/keys.js'
import { createAppSelectorState } from '../../ui/selector-identity.js'
import type { SelectorState } from '../../ui/selector.js'
import { personalBox, type BoxRequest } from './client.js'
import { listMachines, machineSettings, machineSummary, mutateMachine, resources, type SandboxMachine } from './machines.js'

const hints = [
  { keys: ['up', 'down'], action: 'select' }, { keys: '/', action: 'search' },
  { keys: 'n', action: 'guided creation' }, { keys: 'p', action: 'pause now' },
  { keys: 'd', action: 'delete' }, { keys: 'escape', action: 'close' },
]
function window(rows: SandboxMachine[], subtitle = '', focus?: string): SelectorState {
  const items = rows.map(m => ({ id: m.id, label: m.name, detail: machineSummary(m), preview: [m.name, m.state, '', resources(m), `Source: ${m.source ?? '—'}`, machineSettings(m), `ID: ${m.id}`] }))
  return { ...browseWindow(createAppSelectorState('sandbox', 'Personal sandboxes', items), true), hints, subtitle,
    focusIndex: Math.max(0, rows.findIndex(m => m.id === focus)), emptyMessage: subtitle || 'No personal sandboxes · n to create' }
}

export interface SandboxListHost {
  current(): SelectorState | null
  show(state: SelectorState): void
  close(): void
  guide(request: string): void
  dimensions(): { columns: number; rows: number }
}

export class SandboxList {
  #generation = 0
  #rows: SandboxMachine[] = []
  #api?: BoxRequest
  #pending = false
  constructor(private host: SandboxListHost, private connect = personalBox) {}

  reset() {
    this.#generation++
    this.#api = undefined
    this.#rows = []
    this.#pending = false
    if (this.host.current()) this.host.close()
  }

  async open() {
    this.reset()
    const generation = this.#generation
    this.host.show(window([], 'Loading personal sandboxes…'))
    try {
      const api = await this.connect()
      const rows = await listMachines(api)
      if (generation !== this.#generation || !this.host.current()) return
      this.#api = api
      this.#rows = rows
      this.host.show(window(rows))
    } catch (error) {
      if (generation === this.#generation && this.host.current()) this.host.show(window([], message(error)))
    }
  }

  async key(event: KeyEvent) {
    const state = this.host.current()
    if (!state) return
    const { columns, rows } = this.host.dimensions()
    const action = handleBrowseListKey(state, event, (id, k) => k.type === 'char' && k.char === 'p' ? { kind: 'pause' as const, id } : null, columns, rows)
    if (action.kind === 'close') { this.reset(); return }
    if (this.#pending) return
    if (action.kind === 'update') { this.host.show(action.state); return }
    if (action.kind === 'create') { this.reset(); this.host.guide('/sandbox'); return }
    if (action.kind !== 'delete' && action.kind !== 'pause') return
    const selected = this.#rows.find(m => m.id === action.id)
    const api = this.#api
    if (!api || !selected) return
    const generation = this.#generation
    this.#pending = true
    this.host.show({ ...state, pendingDeleteId: undefined, subtitle: `${action.kind === 'pause' ? 'Pausing' : 'Deleting'} ${selected.name}…` })
    try {
      await mutateMachine(api, selected, action.kind)
      if (generation !== this.#generation || !this.host.current()) return
      this.#rows = action.kind === 'delete' ? this.#rows.filter(m => m.id !== selected.id)
        : this.#rows.map(m => m.id === selected.id ? { ...m, state: 'paused' } : m)
      this.host.show(window(this.#rows, `${action.kind === 'pause' ? 'Paused' : 'Deleted'} ${selected.name}.`, selected.id))
    } catch (error) {
      if (generation === this.#generation && this.host.current()) this.host.show(window(this.#rows, `${message(error)} Reopen /sandbox to refresh.`, selected.id))
    } finally {
      if (generation === this.#generation) this.#pending = false
    }
  }
}
function message(error: unknown) { return error instanceof Error ? error.message : 'Sandbox request failed.' }
