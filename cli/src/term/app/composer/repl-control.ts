import { resolveRunInteraction, type RunInteractionState } from '../run/run-interaction.js'
import { composerEscape } from '../../../ui/composer-escape.js'
import type { KeyEvent } from '../../../ui/keys.js'
import type { OverlayState } from '../selector/overlay-state.js'
import type { EditorState } from '../../input/editor.js'
import { isEditorEmpty } from '../../input/editor.js'

export type ReplControlInput = {
  event: KeyEvent
  overlay: OverlayState
  isLoading: boolean
  hasStream: boolean
  editor: EditorState
  exitHint: boolean
  hasQueuedPrompt: boolean
  isCompacting?: boolean
  pendingAskCount?: number
  /**
   * Something is waiting on a background task that ctrl+b can release without
   * killing it: a shell watched in the foreground, or a blocking `task_output`
   * call holding the turn.
   */
  interaction?: RunInteractionState
  canReclaimTurn?: boolean
}

export type ReplControlAction =
  | { kind: 'restore-queued' }
  | { kind: 'reclaim-turn' }
  | { kind: 'interrupt' }
  | { kind: 'stop-background' }
  | { kind: 'exit' }
  | { kind: 'show-exit-hint' }
  | { kind: 'clear-editor' }
  | { kind: 'close-completion' }
  | { kind: 'clear-exit-hint' }
  | { kind: 'cancel-ask' }
  | { kind: 'minimize-ask' }
  | { kind: 'reopen-ask' }
  | { kind: 'clear-selector-query' }
  | { kind: 'close-overlay' }
  | { kind: 'help-page'; delta: -1 | 1 }
  | { kind: 'scroll-transcript'; move: number | 'page-up' | 'page-down' | 'half-up' | 'half-down' | 'top' | 'bottom' }
  | { kind: 'selector-key' }
  | { kind: 'ask-key' }
  | { kind: 'toggle-expanded' }
  | { kind: 'loading-enter' }
  | { kind: 'loading-char' }
  | { kind: 'loading-paste' }
  | { kind: 'normal-key' }

export function decideReplControl(input: ReplControlInput): ReplControlAction[] {
  const { event, overlay, isLoading, hasStream, editor, exitHint, hasQueuedPrompt, isCompacting, canReclaimTurn } = input
  const actions: ReplControlAction[] = []
  const interaction = input.interaction ?? resolveRunInteraction({
    active: isLoading || Boolean(isCompacting), owner: hasStream || isCompacting ? input : null,
    compacting: isCompacting, foregroundTasks: canReclaimTurn ? 1 : 0,
  })

  // Esc owns interrupt (confirmed by a second press in the REPL, opencode
  // style). Ctrl+C never interrupts: it clears the editor or exits the app.
  if (event.type === 'ctrl' && event.key === 'c') {
    if (overlay.kind === 'ask-user' && hasStream) return [{ kind: 'cancel-ask' }]
    if (isEditorEmpty(editor)) return [{ kind: exitHint ? 'exit' : 'show-exit-hint' }]
    return [{ kind: 'clear-editor' }]
  }

  if (event.type === 'ctrl' && event.key === 'b') {
    if (interaction.backgroundAction) return [{ kind: 'reclaim-turn' }]
    return [{ kind: 'normal-key' }]
  }

  if (exitHint) actions.push({ kind: 'clear-exit-hint' })

  // Ctrl+Q shows or hides the active waiting question without cancelling it.
  if (event.type === 'ctrl' && event.key === 'q' && (input.pendingAskCount ?? 0) > 0) {
    return actions.concat({ kind: overlay.kind === 'ask-user' ? 'minimize-ask' : 'reopen-ask' })
  }

  if (event.type === 'escape') {
    if (overlay.kind !== 'none') {
      if (overlay.kind === 'ask-user' && hasStream) return actions.concat({ kind: 'cancel-ask' })
      if (overlay.kind === 'selector' && !overlay.state.rename && overlay.state.previewPane
        && (overlay.state.previewPane.focused || overlay.state.pendingDeleteId)) return actions.concat({ kind: 'selector-key' })
      if (overlay.kind === 'selector' && overlay.state.query) return actions.concat({ kind: 'clear-selector-query' })
      return actions.concat({ kind: 'close-overlay' })
    }
    if (editor.completion) return actions.concat({ kind: 'close-completion' })
    const kind = composerEscape({pending:hasQueuedPrompt, running:isLoading, draft:!isEditorEmpty(editor),
      interrupt:interaction.interruptTarget, stopping:interaction.backgroundStopping})
    if (kind) return actions.concat({ kind })
    return actions
  }

  if (overlay.kind === 'help') {
    if (event.type === 'up' || event.type === 'page-up' || event.type === 'scroll-up') return actions.concat({ kind: 'help-page', delta: -1 })
    if (event.type === 'down' || event.type === 'page-down' || event.type === 'scroll-down') return actions.concat({ kind: 'help-page', delta: 1 })
    return actions.concat({ kind: 'close-overlay' })
  }
  if (overlay.kind === 'transcript-scroll') {
    if (event.type === 'ctrl' && event.key === 'o') return actions.concat({ kind: 'toggle-expanded' })
    if (event.type === 'char' && event.char === 'q') return actions.concat({ kind: 'close-overlay' })
    if (event.type === 'up' || (event.type === 'char' && event.char === 'k')) return actions.concat({ kind: 'scroll-transcript', move: -1 })
    if (event.type === 'down' || (event.type === 'char' && event.char === 'j')) return actions.concat({ kind: 'scroll-transcript', move: 1 })
    if (event.type === 'scroll-up') return actions.concat({ kind: 'scroll-transcript', move: -event.lines })
    if (event.type === 'scroll-down') return actions.concat({ kind: 'scroll-transcript', move: event.lines })
    if (event.type === 'page-up' || (event.type === 'char' && event.char === 'b')) return actions.concat({ kind: 'scroll-transcript', move: 'page-up' })
    if (event.type === 'page-down' || (event.type === 'char' && (event.char === 'f' || event.char === ' '))) return actions.concat({ kind: 'scroll-transcript', move: 'page-down' })
    if (event.type === 'ctrl' && event.key === 'u') return actions.concat({ kind: 'scroll-transcript', move: 'half-up' })
    if (event.type === 'ctrl' && event.key === 'd') return actions.concat({ kind: 'scroll-transcript', move: 'half-down' })
    if (event.type === 'home' || (event.type === 'char' && event.char === 'g')) return actions.concat({ kind: 'scroll-transcript', move: 'top' })
    if (event.type === 'end' || ((event.type === 'shift-char' || event.type === 'char') && event.char === 'G')) return actions.concat({ kind: 'scroll-transcript', move: 'bottom' })
    return actions
  }
  if (overlay.kind === 'selector') return actions.concat({ kind: 'selector-key' })
  if (overlay.kind === 'ask-user') return actions.concat({ kind: 'ask-key' })
  // The output view claims its own keys first; remaining chords are inert.
  if (overlay.kind === 'background-output') return actions

  // ctrl+o toggles expanded view in both loading and idle states
  if (event.type === 'ctrl' && event.key === 'o') return actions.concat({ kind: 'toggle-expanded' })

  // In-app transcript scrollback: wheel up (Mosh), PageUp, or Ctrl+P.
  if (event.type === 'scroll-up') return actions.concat({ kind: 'scroll-transcript', move: -event.lines })
  if (event.type === 'scroll-down') return actions
  if (event.type === 'page-up' || (event.type === 'ctrl' && event.key === 'p')) {
    return actions.concat({ kind: 'scroll-transcript', move: 'page-up' })
  }

  // A visible completion owns confirmation/navigation even during a run.
  // Otherwise loading-enter submits the draft before the editor can accept
  // the selected path or command.
  if (editor.completion && editor.completion.items.length > 0
    && (event.type === 'enter' || event.type === 'tab' || event.type === 'up' || event.type === 'down')) {
    return actions.concat({ kind: 'normal-key' })
  }

  if (isLoading) {
    if (event.type === 'enter') return actions.concat({ kind: 'loading-enter' })
    if (event.type === 'char' || event.type === 'shift-char') return actions.concat({ kind: 'loading-char' })
    if (event.type === 'paste') return actions.concat({ kind: 'loading-paste' })
  }

  return actions.concat({ kind: 'normal-key' })
}
