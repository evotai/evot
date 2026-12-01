import type { ConfigInfo } from '../../../native/contracts/config-info.js'
import type { AppState } from '../run/state.js'
import type { OutputLine } from '../../../render/output.js'
import type { OverlayState } from '../selector/overlay-state.js'
import { resolveCommand } from '../../../commands/index.js'
import { modelShareEvents } from '../../../session/share-events.js'
import { modelChangeNotice, nextModelOption } from '../../../features/models/options.js'

export interface CommandModelClient {
  model: string
  setProvider(spec: string): void
  configInfo(): Pick<ConfigInfo, 'provider'> & Partial<Pick<ConfigInfo, 'thinkingLevel'>>
}

export interface CommandContext {
  agent: CommandModelClient
  appState: AppState
  configInfo?: ConfigInfo
}

/**
 * What a synchronously handled slash command asks the host to do. `deferred`
 * means the host's async command path owns it (`/resume`, `/compact`, …).
 */
export type SlashAction =
  | { kind: 'deferred' }
  | { kind: 'overlay'; overlay: OverlayState }
  | { kind: 'clear_context' }
  | { kind: 'new_session' }
  | { kind: 'exit' }
  | { kind: 'restart'; mode: 'safe' | 'now' | 'cancel' }
  /** System lines to commit; `appState` replaces the host's when present. */
  | { kind: 'notice'; lines: OutputLine[]; appState?: AppState }

const DEFERRED: SlashAction = { kind: 'deferred' }

export function handleSlashCommand(text: string, ctx: CommandContext): SlashAction {
  const resolved = resolveCommand(text)

  if (resolved.kind === 'unknown') {
    return notice([{ id: 'sys-unk', kind: 'system', text: `  Unknown command: ${text.trim()}` }])
  }

  if (resolved.kind === 'ambiguous') {
    return notice([
      { id: 'sys-amb', kind: 'system', text: `  Ambiguous command: ${resolved.candidates.join(', ')}` },
      { id: 'sys-amb2', kind: 'system', text: '  Type more characters or /help for commands' },
    ])
  }

  const { name, args } = resolved

  switch (name) {
    case '/help':
      return { kind: 'overlay', overlay: { kind: 'help' } }

    case '/new':
      return { kind: 'new_session' }

    case '/clear':
      return { kind: 'clear_context' }

    case '/exit':
      return { kind: 'exit' }

    case '/restart':
      if (args === '' || args === 'now' || args === 'cancel') return { kind: 'restart', mode: args || 'safe' }
      return notice([{ id: 'sys-restart-usage', kind: 'system', text: '  Usage: /restart [now | cancel]' }])

    case '/model': {
      if (args === 'n') {
        const next = nextModelOption(ctx.configInfo, ctx.agent.model)
        if (!next) return notice([{ id: 'sys-m', kind: 'system', text: '  Only one model available.' }])
        ctx.agent.setProvider(next.spec)
        const config = ctx.agent.configInfo()
        const shareEvents = modelShareEvents(next.provider, next.model, config.thinkingLevel)
        return notice(
          [{ id: 'sys-model', kind: 'system', ...modelChangeNotice(next.model, next.provider, config.thinkingLevel, next), shareEvents }],
          { ...ctx.appState, model: next.model },
        )
      }
      if (args) {
        const configured = ctx.configInfo?.availableModels.find(option => option.spec === args)
        if (configured) {
          ctx.agent.setProvider(configured.spec)
        } else {
          ctx.agent.model = args
        }
        const model = ctx.agent.model
        const config = ctx.agent.configInfo()
        const provider = config.provider
        const selected = configured ?? ctx.configInfo?.availableModels.find(
          option => option.model === model && option.provider === provider)
        const shareEvents = modelShareEvents(provider, model, config.thinkingLevel)
        return notice(
          [{ id: 'sys-model', kind: 'system', ...modelChangeNotice(model, provider, config.thinkingLevel, selected), shareEvents }],
          { ...ctx.appState, model },
        )
      }
      // No arg: the host opens the model selector.
      return DEFERRED
    }

    default:
      return DEFERRED
  }
}

function notice(lines: OutputLine[], appState?: AppState): SlashAction {
  return appState ? { kind: 'notice', lines, appState } : { kind: 'notice', lines }
}
