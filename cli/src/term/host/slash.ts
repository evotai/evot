import chalk from 'chalk'
import { resolveCommand } from '../../commands/index.js'
import { hasNoModels, nextModelOption, noModelsNotice } from '../../features/models/options.js'
import { createCommandOutput } from '../widgets/command-output.js'
import type { SandboxList } from '../../features/sandbox/list.js'
import type { AskController } from './ask.js'
import type { TaskSession } from '../../features/task/session.js'
import { type Agent, taskShareId } from '../../native/index.js'
import type { OutputLine } from '../../render/output.js'
import { type CloudSessionSync, mergeRemoteSessions } from '../../session/cloud-sessions.js'
import type { SessionHook } from '../../session/hook.js'
import { isSessionIdPrefix, normalizeResumeQuery, resolveSessionByPrefix } from '../../session/resume.js'
import type { BackgroundTerminals } from '../app/background/background-terminals.js'
import type { BtwController } from '../app/btw/session.js'
import { createActiveItemsNavState } from '../app/background/active-items.js'
import { handleSlashCommand } from '../app/composer/slash-commands.js'
import type { PrivacyFeed } from '../app/privacy-feed.js'
import { createInitialState } from '../app/run/state.js'
import type { ResumeSessionCache } from '../app/session/resume-cache.js'
import type { SessionTranscriptSync } from '../app/session/session-sync.js'
import type { PeerSessionSync } from '../app/session/peer-sync.js'
import type { SuggestionContext } from '../app/suggestion/context.js'
import type { PromptSuggestion } from '../app/suggestion/index.js'
import {
  type ReplCommandContext,
  handleEnvCommand,
  handleLoginCommand,
  handleLogoutCommand,
  handleOAuthLoginCommand,
  handleOAuthLogoutCommand,
  handleSkillCommand,
  handleUpdateCommand,
  handleVersionCommand,
} from '../command-handlers.js'
import { logsDir, screenLogPath } from '../diagnostics/screen-log.js'
import type { RendererTrace } from '../diagnostics/renderer-trace.js'
import type { RenderDiagnostics } from '../screen/render-diagnostics.js'
import { createSpinnerState, setSpinnerPhase } from '../widgets/spinner.js'
import type { GitInfoProvider } from '../git-info.js'
import type { CloudController } from './cloud.js'
import type { CompactionController } from './compaction.js'
import type { FrameController } from './frame.js'
import type { RemoteController } from './remote.js'
import type { RestartController } from './restart.js'
import type { RunController } from './run.js'
import type { ScrollbackController } from './scrollback.js'
import type { SessionController } from './session.js'
import type { ReplState } from './state.js'
import { setGhostHintContext } from '../input/editor.js'
import type { TermRenderer } from '../screen/renderer.js'
import { renderErrorNotice } from '../../ui/command-notice.js'
import { errorText } from '../../ui/format.js'

/** What this controller needs from the host. Looked up lazily on every use. */
export interface SlashDeps {
  readonly remoteCtl: RemoteController
  readonly agent: Agent
  readonly backgroundTerminals: BackgroundTerminals
  readonly cloudCtl: CloudController
  readonly cloudSessions: CloudSessionSync
  readonly compaction: CompactionController
  readonly compactLines: OutputLine[]
  readonly sandboxList: SandboxList
  readonly startSandboxGuide: (input: string) => void
  readonly asks: AskController
  readonly exitAfterCleanup: (code: number) => void
  readonly expandedLines: OutputLine[]
  readonly frames: FrameController
  readonly gitInfo: GitInfoProvider
  readonly privacyFeed: PrivacyFeed
  readonly queueLifecycle: import('../app/queue/queue-lifecycle.js').QueueLifecycle
  readonly pendingQueue: import('../app/queue/pending-queue.js').PendingQueue
  readonly refreshConfigInfo: () => void
  readonly renderer: TermRenderer
  readonly renderDiagnostics: Pick<RenderDiagnostics, 'summary'>
  readonly rendererTrace: Pick<RendererTrace, 'filePath'>
  readonly sessionSync?: Pick<SessionTranscriptSync, 'unbind' | 'syncNow'>
  readonly peerSync?: Pick<PeerSessionSync, 'unbind'>
  readonly replCommands: ReplCommandContext
  readonly restartCtl: Pick<RestartController, 'command'>
  readonly resumeCache: ResumeSessionCache
  readonly runCtl: RunController
  readonly scrollback: ScrollbackController
  readonly sessionCtl: SessionController
  readonly sessionHook: SessionHook
  readonly suggestionContext: SuggestionContext
  readonly suggestions: PromptSuggestion
  readonly taskSession: TaskSession
  readonly btw?: BtwController
}

export interface SlashController {
  readonly handleSlashInput: (text: string) => Promise<void>
}

/** Slash-command dispatch for the REPL. */
export function createSlashController(st: ReplState, deps: SlashDeps): SlashController {
  function pairedCommandContext(): ReplCommandContext {
    const port = deps.scrollback.commandOutput?.(deps.replCommands.requestRender)
    if (!port) return deps.replCommands
    return {
      ...deps.replCommands,
      commitLines: lines => port.commitLines(lines),
      replaceLine: (id, text, spans) => port.replaceLine(id, text, spans),
      commitSystem: (id, text, kind = 'system') => deps.scrollback.commitSystem(id, text, kind, true),
    }
  }

  // Used after either surface has admitted the transition. Do not persist an
  // empty conversation: the query path binds the id on its first real prompt.
  function startNewSession() {
    st.composerRevision++
    st.suggestionContextId++
    deps.suggestionContext.clear()
    deps.privacyFeed.forget(st.sessionId)
    deps.suggestions.cancel()
    deps.taskSession.cancelFlow()
    deps.runCtl.abandonRun()
    deps.queueLifecycle.pause()
    deps.sessionHook.endSession('new_session')
    st.queueStartupTarget = { startup: st.queueStartupTarget.startup + 1 }
    deps.sessionSync?.unbind()
    deps.peerSync?.unbind()
    st.sessionId = null
    st.activeItemsNav = createActiveItemsNavState()
    st.liveSteps = []
    deps.btw?.dismiss()
    st.conversationTail.replace([])
    st.lastLineage = []
    setGhostHintContext({ forked: false })
    st.appState = createInitialState(st.appState.model, deps.agent.cwd)
    deps.gitInfo.setCwd(deps.agent.cwd)
    deps.renderer.clearScreen()
    deps.compactLines.length = 0
    deps.expandedLines.length = 0
    deps.frames.resetHistoryCache()
    deps.scrollback.commitSystem('sys-new-session', chalk.dim('  new session'))
    deps.renderer.requestRender()
  }

  async function exportLogShot() {
    st.foregroundCommand = 'log-shot'
    st.isLoading = true
    st.spinnerState = setSpinnerPhase(createSpinnerState(), 'executing', 'log_shot_render')
    deps.runCtl.startSpinner()
    deps.renderer.requestRender()
    try {
      // Paint the status before the synchronous HTML render.
      await Bun.sleep(0)
      const { writeMarkdownShot } = await import('../log-shot.js')
      const shot = await writeMarkdownShot({
        historyLines: deps.compactLines,
        columns: deps.renderer.termCols,
        header: {
          model: st.appState.model || deps.agent.model,
          thinkingLevel: st.configInfo?.thinkingLevel,
          sessionId: st.sessionId ?? undefined,
          cwd: deps.agent.cwd,
          branch: deps.gitInfo.getBranch() ?? undefined,
        },
        onProgress(stage) {
          const tool = { rendering_html: 'log_shot_render', starting_chrome: 'log_shot_chrome', capturing_png: 'log_shot_capture', opening_html: 'log_shot_open' }[stage]
          st.spinnerState = setSpinnerPhase(st.spinnerState, 'executing', tool)
          deps.renderer.requestRender()
        },
      })
      const lines = [
        `  Shot: ${shot.messageId}${shot.chunkCount > 1 ? ` (${shot.chunkCount} chunks)` : ''}`,
        `  HTML: ${shot.htmlPath}`,
        `  PNG:  ${shot.pngPath ?? '(HTML only. Check Chrome/Chromium or set EVOT_CHROME.)'}`,
      ]
      deps.scrollback.commitSystem('sys-log-shot', lines.join('\n'), 'system', true)
    } catch (err) {
      deps.scrollback.commitSystem('sys-log-err', renderErrorNotice(`Shot failed: ${errorText(err)}`), 'system', true)
    } finally {
      st.foregroundCommand = null
      st.isLoading = false
      deps.runCtl.stopSpinner()
      if (!st.destroyed) deps.queueLifecycle.dispatchNext()
    }
  }

  async function handleSlashInput(text: string) {
    const pendingCommand = resolveCommand(text)
    if (pendingCommand.kind === 'resolved' && pendingCommand.name === '/new' && !st.sessionId && deps.pendingQueue.visible(st.queueStartupTarget).length) {
      deps.scrollback.commitSystem('sys-queue-startup', '  Recover or remove the unsaved session’s pending prompts with Esc or Ctrl+G before starting a new session.', 'system', true)
      deps.renderer.requestRender()
      return
    }
    if (pendingCommand.kind === 'resolved' && deps.backgroundTerminals.guardSessionSwitch(pendingCommand.name)) {
      return
    }
    // `/model` used to await a cloud catalog fetch here, which froze the TUI
    // for the whole HTTP round-trip. Open on the cached list instead; a
    // background sync below refreshes the overlay when the catalog lands.
    if (pendingCommand.kind === 'resolved' && pendingCommand.name === '/model') {
      try {
        st.configInfo = deps.agent.configInfo()
        if (!st.isLoading) st.appState = { ...st.appState, model: deps.agent.model }
      } catch (err) {
        deps.scrollback.commitSystem('sys-model-config', renderErrorNotice(`Failed to reload model config: ${errorText(err)}`))
        deps.renderer.requestRender()
        return
      }
      void deps.cloudCtl.syncCloudNow(true)
      if (st.isLoading) {
        const { args } = pendingCommand
        if (!args) {
          deps.sessionCtl.openModelSelector()
        } else if (args === 'n') {
          const next = nextModelOption(st.configInfo, deps.agent.model)
          if (next) deps.runCtl.requestModelHandoff(next.spec)
          else deps.scrollback.commitSystem('sys-m', '  Only one model available.')
        } else {
          deps.runCtl.requestModelHandoff(args)
        }
        deps.renderer.requestRender()
        return
      }
    }

    let action
    try {
      action = handleSlashCommand(text, {
        agent: deps.agent,
        appState: st.appState,
        configInfo: st.configInfo,
      })
    } catch (err) {
      deps.scrollback.commitSystem('sys-command-err', renderErrorNotice(`Command failed: ${errorText(err)}`), 'system', true)
      deps.renderer.requestRender()
      return
    }
    if (action.kind === 'new_session') deps.remoteCtl.sessionChanged()
    if (action.kind === 'overlay') st.overlay = action.overlay
    if (action.kind === 'new_session') startNewSession()
    if (action.kind === 'exit') { deps.exitAfterCleanup(0); return }
    if (action.kind === 'restart') { deps.restartCtl.command(action.mode); return }
    if (action.kind === 'notice') {
      if (action.appState) st.appState = action.appState
      if (action.lines.length > 0) deps.scrollback.commitSystemLines(action.lines)
    }

    // Handle async commands that the simple handleSlashCommand can't do
    const resolved = resolveCommand(text)
    if (resolved.kind !== 'resolved') {
      deps.renderer.requestRender()
      return
    }
    const { name, args } = resolved

    if (name === '/model' && args) {
      deps.refreshConfigInfo()
      // The current-model suggestion route now carries this provider's key.
      deps.suggestions.credentialsChanged()
      st.appState = { ...st.appState, model: deps.agent.model }
    }

    if (name === '/remote') {
      await deps.remoteCtl.command(args)
    } else if (name === '/tasks') {
      st.activeItemsNav = createActiveItemsNavState()
      deps.backgroundTerminals.openTasksPanel()
    } else if (name === '/btw') {
      if (!args) {
        deps.scrollback.commitSystem('sys-btw', '  Usage: /btw <question> (runs a read-only side query without interrupting the active run)', 'system', true)
      } else {
        void deps.btw?.ask(args)
      }
    } else if (name === '/task') {
      if (args === 'cancel') {
        deps.scrollback.commitSystem('sys-task-cancel', deps.taskSession.cancelFlow()
          ? '  Task edit cancelled · nothing was saved'
          : '  No task edit in progress')
      } else if (!args || args === 'list') {
        deps.taskSession.open()
      } else if (taskShareId(args) !== null) {
        // A pasted share link is an import, not a request to interpret.
        deps.scrollback.commitUserMessage(text.trim())
        void deps.taskSession.import(args.trim())
      } else {
        deps.taskSession.create(text.trim(), args)
      }
    } else if (name === '/sandbox') {
      if (args === 'list') {
        const output = createCommandOutput(deps.scrollback.commandOutput(deps.replCommands.requestRender), 'sandbox')
        const listing = await deps.sandboxList.describe()
        if (listing !== null) output.list('sys-sandbox-list', listing)
      } else if (args) deps.startSandboxGuide(text.trim())
      else void deps.sandboxList.open()
    } else if (name === '/compact') {
      await deps.compaction.runManualCompaction(args)
    } else if (name === '/env') {
      await handleEnvCommand(pairedCommandContext(), args)
    } else if (name === '/skill') {
      try {
        await handleSkillCommand(pairedCommandContext(), args)
      } finally {
        deps.cloudCtl.noteOfficialSkillSync()
        deps.frames.refreshBannerData()
      }
    } else if (name === '/update') {
      await handleUpdateCommand(pairedCommandContext())
    } else if (name === '/log') {
      if (args === 'shot') {
        await exportLogShot()
      } else if (args) {
        deps.scrollback.commitSystem('sys-log', '  Usage: /log [shot]', 'system', true)
      } else if (!st.sessionId) {
        deps.scrollback.commitSystem('sys-log', `  Log dir: ${logsDir()} (no active session)`, 'system', true)
      } else {
        // On resume the writer can still be bound to the previous session until the first run.
        const lines = [`  Log: ${screenLogPath(st.sessionId)}`]
        if (deps.rendererTrace.filePath) lines.push(`  Renderer run: ${deps.rendererTrace.filePath}`)
        const summary = deps.renderDiagnostics.summary()
        if (summary) lines.push(summary)
        deps.scrollback.commitSystem('sys-log', lines.join('\n'), 'system', true)
      }
    } else if (name === '/version') {
      handleVersionCommand(deps.scrollback.commandOutput(deps.replCommands.requestRender))
    } else if (name === '/login') {
      const target = args.trim().toLowerCase()
      if (st.loginInFlight) {
        deps.scrollback.commitSystem('sys-login', '  login already in progress')
      } else if (target && target !== 'evot') {
        const { GOOGLE_AI_ULTRA_PROVIDER, isOAuthProviderTarget } = await import('../../commands/login.js')
        if (!isOAuthProviderTarget(target)) {
          deps.scrollback.commitSystem(
            'sys-login-err',
            renderErrorNotice(`unknown login target: ${args.trim()} (supported: evot, ${GOOGLE_AI_ULTRA_PROVIDER})`),
          )
        } else {
          st.loginInFlight = true
          const askOwner = Symbol('oauth-login')
          try {
            const loggedIn = await handleOAuthLoginCommand(deps.replCommands, target, {
              promptManualUrl: async (question) => {
                const answers = await deps.asks.presentAskQuestions(
                  [{ header: 'Google AI Ultra', question, options: [] }],
                  'idle',
                  true,
                  askOwner,
                )
                return answers ? (answers[0]?.answer ?? '') : null
              },
              dismissPrompt: () => deps.asks.dismissAskByOwner(askOwner),
            })
            if (loggedIn) {
              try {
                const hasModel = deps.cloudCtl.reloadAfterAuthChange()
                st.authWatcher?.sync()
                if (!hasModel) {
                  deps.scrollback.commitSystem('sys-login-model', `  ${noModelsNotice(st.serverState?.address)}`)
                }
              } catch (err) {
                deps.scrollback.commitSystem('sys-login-model-err', renderErrorNotice(`Failed to load the signed-in provider: ${errorText(err)}`))
              }
            }
          } finally {
            deps.asks.dismissAskByOwner(askOwner)
            st.loginInFlight = false
          }
        }
      } else {
        if (st.revocationCleanup) await st.revocationCleanup
        const { authWhoami } = await import('../../native/index.js')
        const { decideLoginGate } = await import('../../commands/login-flow.js')
        const existing = st.cloudLoginRequired ? null : await authWhoami()
        const gate = decideLoginGate(existing, st.cloudLoginRequired)
        if (gate.kind === 'already-logged-in') {
          const hint = hasNoModels(st.configInfo)
            ? `\n  ${noModelsNotice(st.serverState?.address)}` : ''
          deps.scrollback.commitSystem('sys-login', `  already logged in as ${gate.user.name} <${gate.user.email}>${hint}`)
        } else {
          st.loginInFlight = true
          try {
            const loggedIn = await handleLoginCommand(deps.replCommands)
            if (loggedIn) {
              try {
                st.cloudLoginRequired = false
                const hasModel = deps.cloudCtl.reloadAfterAuthChange()
                st.authWatcher?.sync()
                if (!hasModel) {
                  deps.scrollback.commitSystem('sys-login-model', `  ${noModelsNotice(st.serverState?.address)}`)
                } else {
                  void deps.cloudCtl.syncCloudNow(true)
                }
              } catch (err) {
                deps.scrollback.commitSystem('sys-login-model-err', renderErrorNotice(`Failed to load the signed-in cloud model: ${errorText(err)}`))
              }
            }
          } finally {
            st.loginInFlight = false
          }
        }
      }
    } else if (name === '/logout') {
      const target = args.trim().toLowerCase()
      if (st.loginInFlight) {
        deps.scrollback.commitSystem('sys-logout', '  login in progress — wait or restart to log out')
      } else if (target && target !== 'evot') {
        const { GOOGLE_AI_ULTRA_PROVIDER, isOAuthProviderTarget } = await import('../../commands/login.js')
        if (!isOAuthProviderTarget(target)) {
          deps.scrollback.commitSystem(
            'sys-logout-err',
            renderErrorNotice(`unknown logout target: ${args.trim()} (supported: evot, ${GOOGLE_AI_ULTRA_PROVIDER})`),
          )
        } else {
          const loggedOut = await handleOAuthLogoutCommand(deps.replCommands, target)
          if (loggedOut) {
            try {
              deps.cloudCtl.reloadAfterAuthChange()
              st.authWatcher?.sync()
            } catch (err) {
              deps.scrollback.commitSystem('sys-logout-model-err', renderErrorNotice(`Failed to reload providers after logout: ${errorText(err)}`))
            }
          }
        }
      } else {
        if (st.revocationCleanup) await st.revocationCleanup
        const loggedOut = await handleLogoutCommand(deps.replCommands)
        if (loggedOut) {
          try {
            st.cloudLoginRequired = !deps.cloudCtl.reloadAfterAuthChange()
            st.authWatcher?.sync()
          } catch (err) {
            st.cloudLoginRequired = true
            deps.scrollback.commitSystem('sys-logout-model-err', renderErrorNotice(`Failed to reload providers after logout: ${errorText(err)}`))
          }
        }
      }
    } else if (name === '/resume') {
      const query = normalizeResumeQuery(args)
      try {
        if (query === '--all') {
          deps.sessionCtl.openResumeSelector(undefined, { includeAutomation: true })
        } else if (query && isSessionIdPrefix(query)) {
          const allSessions = mergeRemoteSessions(await deps.resumeCache.all(), deps.cloudSessions.remoteSessions)
          const resolved = resolveSessionByPrefix(allSessions, query)
          if (resolved.kind === 'matched') {
            await deps.sessionCtl.resumeSession(resolved.session)
          } else {
            deps.sessionCtl.openResumeSelector(query)
          }
        } else if (query) {
          await deps.sessionCtl.handleSessionSearch(args)
        } else {
          deps.sessionCtl.openResumeSelector(undefined)
        }
      } catch (err) {
        deps.scrollback.commitSystem('sys-r-err', renderErrorNotice(`Failed to list sessions: ${errorText(err)}`))
      }
    } else if (name === '/model' && !args) {
      deps.sessionCtl.openModelSelector()
    }

    deps.renderer.requestRender()
  }

  return { handleSlashInput }
}
