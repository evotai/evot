import type { KeyEvent } from './keys.js'
import { handleSplitPaneKey, resetPaneForSelection } from './split-pane.js'
import { selectorBackspace, selectorClearQuery, selectorDown, selectorFocusList, selectorSelect, selectorType, selectorUp, type SelectorState } from './selector.js'

export type BrowseListAction =
  | { kind: 'update'; state: SelectorState }
  | { kind: 'close' }
  | { kind: 'create' }
  | { kind: 'delete'; id: string; state: SelectorState }
  | { kind: 'none' }

/** Shared shell for task/session browsing, including composer previews. */
export function browseWindow(state: SelectorState, listFocused = false): SelectorState {
  return {
    ...state,
    presentation: 'browser',
    previewPane: { offset: 0, confirmDeleteKey: 'd' },
    listFocused,
  }
}

/** Search has one ownership contract: `/` enters, Esc clears and returns to
 * the list; action letters remain literal while the input owns the keyboard. */
export function browseSearchKey(state: SelectorState, event: KeyEvent): SelectorState | undefined {
  if (state.presentation !== 'browser' || state.noFilter) return undefined
  const disarmed = { ...state, pendingDeleteId: undefined, subtitle: state.pendingDeleteId ? undefined : state.subtitle }
  if (state.listFocused === true && event.type === 'char' && event.char === '/') return { ...disarmed, listFocused: false }
  if (state.listFocused !== false) return undefined
  if (event.type === 'char') return selectorType(disarmed, event.char)
  if (event.type === 'paste') return selectorType(disarmed, event.text.replace(/[\r\n]+/g, ' '))
  if (event.type === 'backspace') return selectorBackspace(disarmed)
  if (event.type === 'escape') return selectorFocusList(selectorClearQuery(disarmed))
  return undefined
}

/** Shared key dispatch for CRUD browse lists (Tasks, Sandboxes): split-pane
 * scrolling, `/` filtering, j/k/arrow navigation, `n` create, two-step `d`
 * delete, and `escape` close. Domain-specific item shortcuts go in `onItemKey`. */
export function handleBrowseListKey<TExtra>(
  state: SelectorState,
  event: KeyEvent,
  onItemKey: (id: string, event: KeyEvent) => TExtra | null,
  columns = 80,
  rows = 24,
): BrowseListAction | TExtra {
  const paneAction = handleSplitPaneKey(state, event, columns, rows)
  if (paneAction) return paneAction
  const disarmed = {
    ...state,
    pendingDeleteId: undefined,
    subtitle: state.pendingDeleteId ? undefined : state.subtitle,
  }
  const filtered = browseSearchKey(state, event)
  if (filtered) return { kind: 'update', state: resetPaneForSelection(state, filtered) }
  if (event.type === 'up' || (event.type === 'char' && event.char === 'k')) {
    return { kind: 'update', state: resetPaneForSelection(state, selectorUp(selectorFocusList(disarmed))) }
  }
  if (event.type === 'down' || (event.type === 'char' && event.char === 'j')) {
    return { kind: 'update', state: resetPaneForSelection(state, selectorDown(selectorFocusList(disarmed))) }
  }
  if (event.type === 'escape') return { kind: 'close' }
  if (event.type === 'char' && event.char === 'n') return { kind: 'create' }
  const selectedId = selectorSelect(state)?.id
  if (!selectedId) return { kind: 'none' }
  const extra = onItemKey(selectedId, event)
  if (extra !== null) return extra
  if (event.type !== 'char' || event.char !== 'd') return { kind: 'none' }
  if (state.pendingDeleteId === selectedId) {
    return { kind: 'delete', id: selectedId, state: { ...state, pendingDeleteId: undefined, subtitle: undefined } }
  }
  return {
    kind: 'update',
    state: { ...state, pendingDeleteId: selectedId, subtitle: 'Press d again to delete' },
  }
}
