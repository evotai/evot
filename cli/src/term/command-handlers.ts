import { version, type Agent, type ConfigInfo, type OAuthLoginResult, type OAuthStartInfo } from '../native/index.js'
import { findLastAssistantMarkdown, findLastAssistantTurn } from '../session/assistant-markdown.js'
import { runShareCommand, type ShareContext } from '../commands/share.js'
import type { OutputLine } from '../render/output.js'
import { defaultDeps, loginDeniedMessage, type LoginDeps } from '../commands/login-flow.js'
import { commandOutputLine, createCommandOutput, type CommandOutputPort } from './widgets/command-output.js'
import { layoutCommandNotice } from '../ui/notice-layout.js'
import { renderErrorNotice } from '../ui/command-notice.js'
import type { RunResult } from '../update/types.js'

export interface ReplCommandContext extends Omit<ShareContext, 'progressBar'> {
  agent: Agent
  getCompactLines: () => import('../render/output.js').OutputLine[]
  getConfigInfo: () => ConfigInfo | null
  commitSystem: (id: string, text: string, kind?: OutputLine['kind']) => void
  /** Commit a secret shown on screen only, erased after `delayMs`. */
  commitRevealed: (id: string, text: string, erasedText: string, delayMs: number) => void
  commitLines: (lines: OutputLine[]) => void
  /** Rewrite an already-committed line, found by id. False when it is gone. */
  replaceLine: CommandOutputPort['replaceLine']
  /** Current terminal width, for commands that lay out their own columns. */
  columns: () => number
  requestRender: () => void
}

export function formatLogPaths(
  logPath: string | null,
  rendererPath: string | null = null,
  renderSummary: string | null = null,
): string | null {
  if (!logPath) return null
  const lines = [`  Log: ${logPath}`]
  if (rendererPath) lines.push(`  Renderer run: ${rendererPath}`)
  if (renderSummary) lines.push(renderSummary)
  return lines.join('\n')
}

/** System prompt of a temporary `/log <query>` fork. */
export function logAnalysisPrompt(logPath: string): string {
  return [
    'You are in a temporary log analysis session.',
    'This session is not persisted and does not affect the main session context.',
    '',
    `Screen log file to analyze:\n${logPath}`,
    '',
    'Rules:',
    '- Read relevant log sections before answering; do not guess',
    '- Prefer partial reads; avoid loading the entire file at once',
    '- Use search to locate key information when needed',
    '- Do not modify any files',
  ].join('\n')
}

function failureText(label: string, err: unknown): string {
  const message = (err as { message?: string })?.message ?? String(err)
  return renderErrorNotice(`${label}: ${message}`)
}

/** Distinguishes concurrent reveals; see the comment at its use site. */
let nextRevealId = 0

async function defaultLoginCommandDeps(): Promise<LoginCommandDeps> {
  const { deviceFingerprint, openLoginBrowser } = await import('../commands/login.js')
  const { authBegin, authPoll } = await import('../native/index.js')
  return {
    fingerprint: deviceFingerprint,
    begin: authBegin,
    poll: authPoll,
    openBrowser: openLoginBrowser,
  }
}

async function defaultLogoutCommandDeps(): Promise<LogoutCommandDeps> {
  const { authLogout, authWhoami } = await import('../native/index.js')
  return { whoami: authWhoami, logout: authLogout }
}

async function defaultOAuthLoginCommandDeps(): Promise<OAuthLoginCommandDeps> {
  const { openLoginBrowser } = await import('../commands/login.js')
  const { oauthLoginStart, oauthLoginWait, oauthLoginSubmitUrl, oauthLoginCancel } = await import('../native/index.js')
  return {
    start: oauthLoginStart,
    wait: oauthLoginWait,
    submitUrl: oauthLoginSubmitUrl,
    cancel: oauthLoginCancel,
    openBrowser: openLoginBrowser,
  }
}

async function defaultOAuthLogoutCommandDeps(): Promise<OAuthLogoutCommandDeps> {
  const { oauthLogout } = await import('../native/index.js')
  return { logout: oauthLogout }
}

export async function handleCopyCommand(ctx: ReplCommandContext): Promise<void> {
  const last = findLastAssistantMarkdown(ctx.getCompactLines())
  if (!last) {
    ctx.commitSystem('sys-copy', '  No agent messages to copy yet.')
    return
  }
  try {
    const { copyToClipboard } = await import('../render/clipboard.js')
    await copyToClipboard(last.rawMarkdown)
    ctx.commitSystem('sys-copy', '  Copied last agent message (Markdown source) to clipboard')
  } catch (err) {
    ctx.commitSystem('sys-copy-err', failureText('Copy failed', err))
  }
}

export async function handleClipCommand(ctx: ReplCommandContext): Promise<void> {
  const last = findLastAssistantTurn(ctx.getCompactLines())
  if (!last) {
    ctx.commitSystem('sys-clip', '  No agent messages to clip yet.')
    return
  }
  try {
    const { clipMarkdown } = await import('../commands/clip.js')
    const result = clipMarkdown(last.rawMarkdown, {
      sessionId: ctx.getSessionId() ?? undefined,
      cwd: ctx.agent.cwd,
    })
    ctx.commitSystem('sys-clip', `  Clipped: ${result.path}`)
  } catch (err) {
    ctx.commitSystem('sys-clip-err', failureText('Clip failed', err))
  }
}

/** The same progress row and diagnostics on either surface; private details are
 * supplied separately by the share operation, not guessed by the renderer. */
export function shareCommandOutput(port: CommandOutputPort) {
  const output = createCommandOutput(port, 'share')
  return {
    commitLines: port.commitLines,
    commitSystem(id: string, text: string, remoteText?: string) {
      const line = (message: string): OutputLine => id === 'sys-share-error'
        ? commandOutputLine(id, layoutCommandNotice({ state: 'error', message }))
        : commandOutputLine(id, [{ text: message, tone: 'muted' }])
      port.commitLines([line(text)], remoteText === undefined ? undefined : [line(remoteText)])
      port.requestRender()
    },
    progressBar: output.bar,
  }
}

export async function handleShareCommand(ctx: ReplCommandContext, args: string, port: CommandOutputPort = ctx): Promise<void> {
  await runShareCommand({ ...ctx, ...shareCommandOutput(port) }, args)
}

/**
 * `/skill`.
 *
 * All four subcommands render through `commands/skill/render.ts` and commit as
 * pre-styled system lines, so the block keeps its own hierarchy instead of being
 * flattened to one gray. The fetch/extract/install phases share a single line
 * that is rewritten in place: they are progress, not history, and stacking them
 * buried the result that follows.
 */
export async function handleSkillCommand(ctx: ReplCommandContext, args: string): Promise<void> {
  const sub = args.trim()
  const skill = await import('../commands/skill/index.js')

  const { commit: commitStyled, progress: progressLine } = createCommandOutput(ctx, 'skill')

  const notice = (text: string): void => {
    commitStyled(`sys-skill-${Date.now()}`, skill.renderNotice(text))
  }

  if (!sub || sub === 'list') {
    try {
      commitStyled('sys-skill', skill.skillList(ctx.agent.skillsDirs(), { columns: ctx.columns() }))
    } catch {
      notice('skill list unavailable')
    }
    return
  }

  if (sub === 'install' || sub.startsWith('install ')) {
    const source = sub.slice(7).trim()
    const status = progressLine()
    status.update(skill.renderProgress(`installing ${source || 'official skills'}...`))
    try {
      const outcome = await skill.skillInstall(source || undefined, {
        progress: (msg) => status.update(skill.renderProgress(msg)),
      })
      status.finish(
        'view' in outcome ? skill.renderOperation(outcome.view) : skill.renderNotice(outcome.notice),
      )
    } catch (err) {
      status.finish(layoutCommandNotice({ state: 'error', message: `install failed: ${(err as { message?: string })?.message ?? err}` }))
    }
    return
  }

  if (sub === 'update' || sub.startsWith('update ')) {
    const name = sub.slice(6).trim()
    const status = progressLine()
    status.update(skill.renderProgress(`updating ${name || 'official catalog and installed skills'}...`))
    try {
      const outcome = await skill.skillUpdate(name || undefined, {
        progress: (msg) => status.update(skill.renderProgress(msg)),
      })
      status.finish(
        'view' in outcome ? skill.renderOperation(outcome.view) : skill.renderNotice(outcome.notice),
      )
    } catch (err) {
      status.finish(layoutCommandNotice({ state: 'error', message: `update failed: ${(err as { message?: string })?.message ?? err}` }))
    }
    return
  }

  if (sub.startsWith('remove ')) {
    const name = sub.slice(7).trim()
    if (!name) {
      notice('Usage: /skill remove <name>')
      return
    }
    try {
      const result = skill.skillRemove(name)
      commitStyled(
        'sys-skill-rm',
        result.removed ? skill.renderRemoved(result.notice) : skill.renderNotice(result.notice),
      )
    } catch {
      notice('skill remove unavailable')
    }
    return
  }

  notice('Usage: /skill [list | install [name | source] | update [name] | remove <name>]')
}

export interface LoginCommandDeps {
  fingerprint: () => Promise<string>
  begin: LoginDeps['begin']
  poll: LoginDeps['poll']
  openBrowser: (url: string) => void
  sleep?: LoginDeps['sleep']
  now?: LoginDeps['now']
}

/** In-REPL login: device-code flow, then the caller reloads model config. */
export async function handleLoginCommand(
  ctx: ReplCommandContext,
  injected?: LoginCommandDeps,
): Promise<boolean> {
  ctx.commitSystem('sys-login', '  starting login...')
  ctx.requestRender()

  try {
    const { DEFAULT_SERVER, runDeviceLogin } = await import('../commands/login-flow.js')
    const deps: LoginCommandDeps = injected ?? await defaultLoginCommandDeps()
    const { outcome } = await runDeviceLogin(
      {
        ...defaultDeps,
        begin: deps.begin,
        poll: deps.poll,
        sleep: deps.sleep ?? defaultDeps.sleep,
        now: deps.now ?? defaultDeps.now,
      },
      DEFAULT_SERVER,
      await deps.fingerprint(),
      (url) => {
        deps.openBrowser(url)
        ctx.commitSystem('sys-login-url', `  Open this URL to log in:\n\n  ${url}`)
        ctx.requestRender()
      },
    )

    switch (outcome.status) {
      case 'success': {
        const lines = [`  ✓ logged in as ${outcome.user.name} <${outcome.user.email}>`]
        if (outcome.syncError) lines.push(`  ⚠ model sync failed: ${outcome.syncError}`)
        ctx.commitSystem('sys-login-ok', lines.join('\n'))
        return true
      }
      case 'denied':
        ctx.commitSystem('sys-login-err', renderErrorNotice(loginDeniedMessage(outcome)))
        return false
      case 'timeout':
        ctx.commitSystem('sys-login-err', renderErrorNotice('login timed out, try again'))
        return false
    }
  } catch (err) {
    ctx.commitSystem('sys-login-err', failureText('login failed', err))
    return false
  }
}

export interface OAuthLoginCommandDeps {
  start: (provider: string) => Promise<OAuthStartInfo>
  wait: (sessionId: string) => Promise<OAuthLoginResult>
  submitUrl: (sessionId: string, url: string) => Promise<void>
  cancel: (sessionId: string) => Promise<void>
  openBrowser: (url: string) => void
  promptManualUrl?: (question: string) => Promise<string | null>
  dismissPrompt?: () => void
}

/** In-REPL OAuth subscription login (e.g. `/login google-ai-ultra`). */
export async function handleOAuthLoginCommand(
  ctx: ReplCommandContext,
  provider: string,
  injected?: Partial<OAuthLoginCommandDeps>,
): Promise<boolean> {
  ctx.commitSystem('sys-login', `  starting ${provider} login...`)
  ctx.requestRender()

  let sessionId: string | null = null
  let waitSettled = false
  let deps: OAuthLoginCommandDeps | null = null

  try {
    const baseDeps = injected?.start && injected?.wait && injected?.submitUrl && injected?.cancel && injected?.openBrowser
      ? injected as OAuthLoginCommandDeps
      : { ...(await defaultOAuthLoginCommandDeps()), ...injected }
    deps = baseDeps

    const started = await deps.start(provider)
    sessionId = started.session_id
    deps.openBrowser(started.auth_url)

    const noticeLines = [`  Open this URL to sign in to ${started.provider_name}:\n\n  ${started.auth_url}`]
    if (started.notice) {
      const link = started.notice_url ? ` (${started.notice_url})` : ''
      noticeLines.push(`\n  ${started.notice}${link}`)
    }
    ctx.commitSystem('sys-login-url', noticeLines.join('\n'))
    ctx.requestRender()

    if (deps.promptManualUrl) {
      const activeDeps = deps
      const activeSessionId = started.session_id
      void deps.promptManualUrl(
        `Continue with ${started.provider_name} in your browser. If the browser is on another machine, paste the final URL from its address bar here (Esc to cancel):`,
      ).then((input) => {
        if (waitSettled) return
        if (input === null) {
          void activeDeps.cancel(activeSessionId)
          return
        }
        const trimmed = input.trim()
        if (trimmed) {
          void activeDeps.submitUrl(activeSessionId, trimmed)
        }
      }).catch(() => {
        if (!waitSettled) void activeDeps.cancel(activeSessionId)
      })
    }

    const result = await deps.wait(started.session_id)
    waitSettled = true
    deps.dismissPrompt?.()
    const suffix = result.email ? ` (${result.email})` : ''
    ctx.commitSystem('sys-login-ok', `  ✓ ${result.label}${suffix}. Pick a Gemini 4 model with /model.`)
    return true
  } catch (err) {
    waitSettled = true
    deps?.dismissPrompt?.()
    if (sessionId && deps) await deps.cancel(sessionId).catch(() => {})
    ctx.commitSystem('sys-login-err', failureText('login failed', err))
    return false
  }
}

export interface OAuthLogoutCommandDeps {
  logout: (provider: string) => Promise<boolean>
}

/** In-REPL OAuth subscription logout (e.g. `/logout google-ai-ultra`). */
export async function handleOAuthLogoutCommand(
  ctx: ReplCommandContext,
  provider: string,
  injected?: OAuthLogoutCommandDeps,
): Promise<boolean> {
  try {
    const deps = injected ?? await defaultOAuthLogoutCommandDeps()
    const removed = await deps.logout(provider)
    if (!removed) {
      ctx.commitSystem('sys-logout', `  not signed in to ${provider}`)
      return false
    }
    ctx.commitSystem('sys-logout-ok', `  ✓ logged out of ${provider}`)
    return true
  } catch (err) {
    ctx.commitSystem('sys-logout-err', failureText('logout failed', err))
    return false
  }
}

export interface LogoutCommandDeps {
  whoami: () => Promise<{ id: string; name: string; email: string } | null>
  logout: () => Promise<void>
}

/** In-REPL logout: drop cloud auth, then the caller reloads model config. */
export async function handleLogoutCommand(
  ctx: ReplCommandContext,
  injected?: LogoutCommandDeps,
): Promise<boolean> {
  try {
    const deps = injected ?? await defaultLogoutCommandDeps()
    const existing = await deps.whoami()
    if (!existing) {
      ctx.commitSystem('sys-logout', '  not logged in')
      return false
    }
    await deps.logout()
    ctx.commitSystem('sys-logout-ok', `  ✓ logged out ${existing.name} <${existing.email}>`)
    return true
  } catch (err) {
    ctx.commitSystem('sys-logout-err', failureText('logout failed', err))
    return false
  }
}

export function handleVersionCommand(port: CommandOutputPort): void {
  createCommandOutput(port, 'version').commit('sys-version', layoutCommandNotice({ message: `evot v${version()}` }))
}

export async function handleUpdateCommand(
  ctx: ReplCommandContext,
  run?: () => Promise<RunResult>,
): Promise<void> {
  const status = createCommandOutput(ctx, 'update').progress()
  status.update(layoutCommandNotice({ state: 'progress', label: 'update', message: 'checking for updates...' }))
  try {
    const result = await (run ?? (async () => {
      const { runUpdate } = await import('../update/index.js')
      const { version } = await import('../native/index.js')
      return runUpdate(version(), { onProgress: message => status.update(layoutCommandNotice({ state: 'progress', label: 'update', message })) })
    }))()
    switch (result.kind) {
      case 'up_to_date':
        status.finish(layoutCommandNotice({
          state: 'success',
          message: result.staleReason
            ? `evot is up to date, per the last successful check (${result.staleReason}).`
            : 'evot is up to date.',
          details: result.proxy ? [result.proxy] : [],
        }))
        break
      case 'updated':
        status.finish(layoutCommandNotice({
          state: 'success',
          message: `updated ${result.from} → ${result.to}. /restart to apply.`,
          details: result.notes?.length
            ? ['', `What's new in ${result.to}:`, ...result.notes.map(note => `• ${note}`)]
            : [],
        }))
        break
      case 'error':
        status.finish(layoutCommandNotice({
          state: 'error', message: result.message,
          details: result.proxy ? [result.proxy] : [],
        }))
        break
    }
  } catch (err) {
    status.finish(layoutCommandNotice({
      state: 'error', message: `update failed: ${(err as { message?: string })?.message ?? err}`,
    }))
  }
}

export async function handlePrivacyCommand(ctx: ReplCommandContext, args: string): Promise<void> {
  const { runPrivacyCommand, USAGE } = await import('../commands/privacy.js')
  const { privacyStatus, privacySave } = await import('../native/index.js')
  const { buildPrivacyCommandCard } = await import('../render/output.js')
  try {
    const text = await runPrivacyCommand({ status: privacyStatus, save: privacySave }, args)
    const refused = text === USAGE || /^\s*(that term is already listed|no such term)\s*$/.test(text)
    ctx.commitLines(buildPrivacyCommandCard(args, text, refused ? 'error' : 'success'))
  } catch (err) {
    ctx.commitLines(buildPrivacyCommandCard(args, failureText('privacy failed', err), 'error'))
  }
  ctx.requestRender()
}

export async function handleEnvCommand(ctx: ReplCommandContext, args: string): Promise<void> {
  const { runEnvCommand, parseRevealTarget, renderRevealed, REVEAL_ERASE_MS } = await import('../commands/env/index.js')
  const port = {
    list: () => ctx.agent.listVariables(),
    set: (key: string, value: string) => ctx.agent.setVariable(key, value),
    del: (key: string) => ctx.agent.deleteVariable(key),
    readFile: async (path: string) => {
      const { readFile } = await import('fs/promises')
      const { homedir } = await import('os')
      const expanded = path.startsWith('~/') ? `${homedir()}${path.slice(1)}` : path
      return readFile(expanded, 'utf8')
    },
  }
  try {
    // A reveal is committed differently from every other `/env` output: shown on
    // screen, withheld from the screen log, and erased on a timer. Everything
    // else is ordinary history.
    const revealKey = parseRevealTarget(args)
    const revealRow = revealKey ? port.list().find((row) => row.key === revealKey) : undefined
    if (revealRow) {
      const { text, erasedText } = renderRevealed(revealRow)
      // A fresh id per reveal. The erase finds its line by id, so a shared one
      // made the second reveal mask the first line twice and leave its own
      // value on screen for good.
      ctx.commitRevealed(`sys-env-reveal-${nextRevealId++}`, text, erasedText, REVEAL_ERASE_MS)
      ctx.requestRender()
      return
    }
    ctx.commitSystem('sys-env', await runEnvCommand(port, args))
  } catch (err) {
    ctx.commitSystem('sys-env-err', failureText('env failed', err))
  }
  ctx.requestRender()
}
