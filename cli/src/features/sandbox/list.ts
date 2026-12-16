import { browseWindow, handleBrowseListKey } from '../../ui/browse-window.js'
import type { KeyEvent } from '../../ui/keys.js'
import { createAppSelectorState } from '../../ui/selector-identity.js'
import { wrapHyperlink } from '../../ui/hyperlink.js'
import type { CommandList } from '../../ui/notice-layout.js'
import type { SelectorState } from '../../ui/selector.js'
import { personalBox, type BoxRequest } from './client.js'
import { listMachines, machineSettings, machineSummary, machineUrl, mutateMachine, resources, sandboxListing, type SandboxMachine } from './machines.js'

const hints = [
  { keys: ['up', 'down'], action: 'select' }, { keys: '/', action: 'search' },
  { keys: 'n', action: 'guided creation' }, { keys: 's', action: 'suspend now' },
  { keys: 'd', action: 'delete' }, { keys: 'escape', action: 'close' },
]
/** Clickable where the terminal supports it; the full address is always shown. */
const link = (url: string) => wrapHyperlink(url, url)
function window(rows: SandboxMachine[], subtitle = '', focus?: string): SelectorState {
  const items = rows.map(m => ({ id: m.id, label: m.name, detail: machineSummary(m), preview: [m.name, m.state, '', resources(m), `Source: ${m.source ?? '—'}`, machineSettings(m), `ID: ${m.id}`, '', link(machineUrl(m))] }))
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
  #loading = false
  #error = ''
  /** Repaint callback of a mounted `/sandbox` composer preview, if any. */
  #listener: (() => void) | null = null
  constructor(private host: SandboxListHost, private connect = personalBox) {}

  reset() {
    this.#generation++
    this.#api = undefined
    this.#rows = []
    this.#pending = false
    this.#loading = false
    this.#error = ''
    this.#listener = null
    if (this.host.current()) this.host.close()
  }

  #state(focus?: string): SelectorState {
    return window(this.#rows, this.#error || (this.#api || this.#rows.length ? '' : 'Loading personal sandboxes…'), focus)
  }

  /** The list under the composer while `/sandbox` is typed. The composer keeps
   *  the keyboard; an arrow promotes it through {@link open}. */
  preview(onChange: () => void): { state: SelectorState; unmount: () => void } {
    this.#listener = onChange
    if (!this.#api) void this.#load(undefined, false)
    return { state: this.previewState(), unmount: () => { if (this.#listener === onChange) this.#listener = null } }
  }

  previewState(): SelectorState {
    return { ...this.#state(), listFocused: false }
  }

  /** `/sandbox` + Enter, or an arrow from the preview: the list owns the keys.
   *  Rows the preview just loaded are reused; closing the list drops them. */
  async open(focus?: string): Promise<void> {
    this.#listener = null
    if (this.#loading && !this.#api) this.reset()
    this.host.show(this.#state(focus))
    if (!this.#api) await this.#load(focus)
  }

  /** Text surface: fresh read, no keyboard selector. Never publish across an account reset. */
  async describe(): Promise<CommandList | null> {
    const generation = this.#generation
    let list: CommandList
    try { list = sandboxListing(await listMachines(await this.connect()), 12) }
    catch (error) { list = {title:'Personal sandboxes', rows:[], note:message(error), error:true} }
    return generation === this.#generation ? list : null
  }

  async #load(focus?: string, install = true) {
    if (this.#loading) return
    this.#loading = true
    const generation = this.#generation
    try {
      const api = await this.connect(install)
      const rows = await listMachines(api)
      if (generation !== this.#generation) return
      this.#api = api
      this.#rows = rows
      this.#error = ''
    } catch (error) {
      if (generation !== this.#generation) return
      this.#error = message(error)
    } finally {
      if (generation === this.#generation) this.#loading = false
    }
    const current = this.host.current()
    if (current) this.host.show(this.#state(current.items[current.focusIndex]?.id ?? focus))
    else this.#listener?.()
  }

  async key(event: KeyEvent) {
    const state = this.host.current()
    if (!state) return
    const { columns, rows } = this.host.dimensions()
    const action = handleBrowseListKey(state, event, (id, k) => k.type === 'char' && k.char === 's' ? { kind: 'suspend' as const, id } : null, columns, rows)
    if (action.kind === 'close') { this.reset(); return }
    if (this.#pending) return
    if (action.kind === 'update') { this.host.show(action.state); return }
    if (action.kind === 'create') { this.reset(); this.host.guide('/sandbox'); return }
    if (action.kind !== 'delete' && action.kind !== 'suspend') return
    const selected = this.#rows.find(m => m.id === action.id)
    const api = this.#api
    if (!api || !selected) return
    const generation = this.#generation
    this.#pending = true
    this.host.show({ ...state, pendingDeleteId: undefined, subtitle: `${action.kind === 'suspend' ? 'Suspending' : 'Deleting'} ${selected.name}…` })
    try {
      await mutateMachine(api, selected, action.kind)
      if (generation !== this.#generation || !this.host.current()) return
      this.#rows = action.kind === 'delete' ? this.#rows.filter(m => m.id !== selected.id)
        : this.#rows.map(m => m.id === selected.id ? { ...m, state: 'suspended' } : m)
      this.host.show(window(this.#rows, `${action.kind === 'suspend' ? 'Suspended' : 'Deleted'} ${selected.name}.`, selected.id))
    } catch (error) {
      if (generation === this.#generation && this.host.current()) this.host.show(window(this.#rows, `${message(error)} Reopen /sandbox to refresh.`, selected.id))
    } finally {
      if (generation === this.#generation) this.#pending = false
    }
  }
}
function message(error: unknown) { return error instanceof Error ? error.message : 'Sandbox request failed.' }
