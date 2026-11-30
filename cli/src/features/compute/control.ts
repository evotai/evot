import type { KeyEvent } from '../../ui/keys.js'
import { handleBrowseListKey, type BrowseListAction } from '../../ui/browse-window.js'
import type { SelectorState } from '../../ui/selector.js'

export type ComputeAction =
  | BrowseListAction
  | { kind: 'edit'; id: string }
  | { kind: 'toggle'; id: string }
  | { kind: 'check'; id: string }

/** Same gestures as the Task list; `r` checks the machine instead of running. */
export function handleComputeKey(state: SelectorState, event: KeyEvent, columns = 80, rows = 24): ComputeAction {
  return handleBrowseListKey<ComputeAction>(state, event, (id, key) => {
    if (key.type !== 'char') return null
    if (key.char === 'e') return { kind: 'edit', id }
    if (key.char === ' ') return { kind: 'toggle', id }
    if (key.char === 'r') return { kind: 'check', id }
    return null
  }, columns, rows)
}
