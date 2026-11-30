import type { KeyEvent } from '../../ui/keys.js'
import { handleBrowseListKey, type BrowseListAction } from '../../ui/browse-window.js'
import type { SelectorState } from '../../ui/selector.js'

export type TaskAction =
  | BrowseListAction
  | { kind: 'detail'; id: string }
  | { kind: 'edit'; id: string }
  | { kind: 'toggle'; id: string }
  | { kind: 'run'; id: string }
  | { kind: 'history'; id: string }
  | { kind: 'share'; id: string }

export function handleTaskKey(state: SelectorState, event: KeyEvent, columns = 80, rows = 24): TaskAction {
  return handleBrowseListKey<TaskAction>(state, event, (id, key) => {
    if (key.type === 'enter') return { kind: 'detail', id }
    if (key.type !== 'char') return null
    if (key.char === 'e') return { kind: 'edit', id }
    if (key.char === ' ') return { kind: 'toggle', id }
    if (key.char === 'r') return { kind: 'run', id }
    if (key.char === 's') return { kind: 'share', id }
    if (key.char === 'h' || key.char === '\r') return { kind: 'history', id }
    return null
  }, columns, rows)
}
