import type { ConfigInfo } from '../../native/contracts/config-info.js'
import type { AppState } from '../app/run/state.js'
import type { SuggestionFeedback } from '../app/suggestion/index.js'
import { modelAvailabilityLabel, providerDisplayName } from '../../features/models/options.js'
import { shouldDownOpenPanel } from '../app/background/background-panel.js'
import type { ActiveItem, ActiveItemsNavState } from '../app/background/active-items.js'
import { isEditorEmpty, type EditorState } from '../input/editor.js'
import type { PromptVMInput } from './prompt.js'
import { resolveComposerGuidance } from '../app/composer/composer-guidance.js'
import { resolveRunInteraction, type RunInteractionState } from '../app/run/run-interaction.js'

export interface PromptSnapshot {
  editor: EditorState
  session: Pick<AppState, 'model' | 'cwd' | 'sessionTokens' | 'lastCallModel'> & Partial<Pick<AppState, 'forkTrail' | 'cloudBadge'>>
  config?: ConfigInfo
  active: boolean
  logMode: boolean
  dashboardUrl: string | null
  exitHint: boolean
  columns: number
  rows: number
  gitBranch: string | null
  backgroundProcessCount: number
  activeItems?: readonly ActiveItem[]
  activeItemsNav?: ActiveItemsNavState
  totalBackgroundTasks?: number
  backgroundStopHint?: string
  backgroundStopPending?: boolean
  /** A turn is streaming: the empty composer says typing steers it. */
  busy?: boolean
  /** Model suggestion is separate from slash-command ghost hints. */
  suggestion?: string
  /** Which of several candidates is shown; drives the Tab-to-cycle hint. */
  suggestionPosition?: { current: number; total: number }
  /** Continuation of the typed draft, drawn as ghost text after the cursor. */
  suggestionCompletion?: string
  /** Preview replaces all existing text after the caret, without mutation. */
  suggestionReplacing?: boolean
  /** Explicit Tab feedback: waiting on the model, or it had nothing to add. */
  suggestionStatus?: SuggestionFeedback
  /** Explicit user completion remains visible while the agent works. */
  suggestionExplicit?: boolean
  suggestionFrame?: number
  interaction?: RunInteractionState
  /** A `/loop` is parked between ticks. */
  loopParked?: boolean
  /** Prompts queued behind the running turn. */
  queuedCount?: number
}

/** Pure projection of a single host snapshot. No agent, terminal or clocks. */
export function promptFromSnapshot(input: PromptSnapshot): PromptVMInput {
  const { editor, session, config } = input
  const empty = isEditorEmpty(editor)
  const shownCall = input.busy ? session.lastCallModel : undefined
  const selectedProvider = config?.provider ?? ''
  const differentModel = Boolean(
    shownCall
    && (shownCall.model !== session.model
      || (shownCall.provider && selectedProvider && shownCall.provider !== selectedProvider)),
  )
  const model = shownCall?.model ?? session.model
  const provider = shownCall?.provider ?? (differentModel ? '' : selectedProvider)
  const active = config?.availableModels.find(option => option.model === model && option.provider === provider)
    ?? (!provider ? config?.availableModels.find(option => option.model === model) : undefined)
  const thinkingLevels = active?.thinking_levels
  const selectedThinkingLevel = config?.thinkingLevel ?? ''
  // For the selected route the badge is the setting for the next request,
  // even while an older request is streaming. A different in-flight route (or
  // a readonly log fork) still reports the effort of the call it is showing.
  let thinkingLevel = selectedThinkingLevel
  if (shownCall && (differentModel || input.logMode)) {
    thinkingLevel = thinkingLevels?.length ? shownCall.thinkingLevel ?? (differentModel ? '' : selectedThinkingLevel) : ''
  }
  // Availability belongs to the selected model that the next prompt will use.
  const selected = config?.availableModels.find(option => option.model === session.model && option.provider === selectedProvider)
  const modelAvailability = modelAvailabilityLabel(selected)
  // A running turn or readonly log fork owns its pinned window.
  // At idle use the live capacity with the most recent token estimate.
  const contextWindow = !input.busy && !input.logMode
    ? config?.contextWindow ?? session.sessionTokens.contextWindow
    : session.sessionTokens.contextWindow
  return {
    lines: editor.lines,
    cursorLine: editor.cursorLine,
    cursorCol: editor.cursorCol,
    active: input.active,
    model,
    provider: providerDisplayName(active, provider),
    logMode: input.logMode,
    dashboardUrl: input.dashboardUrl,
    exitHint: input.exitHint,
    completion: editor.completion,
    ghostHint: editor.ghostHint,
    columns: input.columns,
    rows: input.rows,
    placeholder: empty,
    cwd: session.cwd,
    forkTrail: session.forkTrail ?? [],
    cloudBadge: session.cloudBadge ?? '',
    gitBranch: input.gitBranch,
    contextTokens: session.sessionTokens.contextTokens,
    contextWindow,
    backgroundProcessCount: input.backgroundProcessCount,
    ...(input.activeItems !== undefined ? { activeItems: input.activeItems } : {}),
    ...(input.activeItemsNav !== undefined ? { activeItemsNav: input.activeItemsNav } : {}),
    ...(input.totalBackgroundTasks !== undefined ? { totalBackgroundTasks: input.totalBackgroundTasks } : {}),
    backgroundStopHint: input.backgroundStopHint,
    backgroundStopPending: input.backgroundStopPending,
    backgroundPanelDownAvailable: shouldDownOpenPanel({ editorEmpty: empty, running: input.backgroundProcessCount }),
    busy: input.busy ?? false,
    guidance: resolveComposerGuidance({
      interaction: input.interaction ?? resolveRunInteraction({ active: input.busy ?? false, owner: null, loopParked: input.loopParked }),
      mode: input.logMode ? 'log' : 'normal',
      queuedCount: input.queuedCount,
    }),
    ...(input.suggestion ? { suggestion: input.suggestion } : {}),
    ...((input.suggestion || input.suggestionCompletion) && input.suggestionPosition ? { suggestionPosition: input.suggestionPosition } : {}),
    ...(input.suggestionCompletion ? { suggestionCompletion: input.suggestionCompletion } : {}),
    ...(input.suggestionReplacing ? { suggestionReplacing: true } : {}),
    ...(input.suggestionStatus ? { suggestionStatus: input.suggestionStatus, suggestionFrame: input.suggestionFrame ?? 0 } : {}),
    ...(input.suggestionExplicit ? { suggestionExplicit: true } : {}),
    loopParked: input.loopParked ?? false,
    queuedCount: input.queuedCount ?? 0,
    thinkingLevel,
    ...(thinkingLevels?.length ? { thinkingLevels } : {}),
    ...(modelAvailability ? { modelAvailability } : {}),
  }
}
