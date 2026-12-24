import { createHash } from 'node:crypto'
import { fstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { SessionMeta } from '../native/index.js'
import { findPreviousSession } from './session-view.js'

const STORE_VERSION = 1
const MAX_STORED_ENTRIES = 200

export interface TerminalSessionEntry {
  sessionId: string
  updatedAt: number
}

interface TerminalSessionStore {
  version: typeof STORE_VERSION
  entries: Record<string, TerminalSessionEntry>
}

export interface TerminalIdentityOptions {
  env?: NodeJS.ProcessEnv
  ppid?: number
  /** Override controlling TTY device identifier (for deterministic tests). */
  ttyId?: string | null
}

export interface TerminalSessionStoreOptions extends TerminalIdentityOptions {
  storePath?: string
  now?: () => number
  maxEntries?: number
}

export type ContinueSelectionSource = 'terminal' | 'unoccupied' | 'latest' | 'none'

export interface ContinueSelection {
  session: SessionMeta | undefined
  source: ContinueSelectionSource
}

export function defaultTerminalSessionsFile(): string {
  return join(homedir(), '.evotai', 'terminal-sessions.json')
}

function shortHash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 12)
}

/**
 * Identify the controlling PTY device via `fstatSync(fd).rdev` without spawning
 * a subprocess. Works identically on macOS and Linux whenever any stdio stream
 * is attached to a terminal (e.g. Ghostty, Alacritty, VS Code, SSH).
 */
export function detectControllingTtyId(): string | null {
  const streams: Array<[number, boolean | undefined]> = [
    [0, process.stdin?.isTTY],
    [1, process.stdout?.isTTY],
    [2, process.stderr?.isTTY],
  ]
  for (const [fd, isTty] of streams) {
    if (!isTty) continue
    try {
      const stat = fstatSync(fd)
      if (typeof stat.rdev === 'number' && stat.rdev > 0) return String(stat.rdev)
    } catch {
      // Try next stdio stream.
    }
  }
  return null
}

/**
 * Resolve a stable identifier for the current terminal pane/tab/shell so
 * parallel `evot` windows in the same working directory each keep their own
 * `-c` / `--continue` target without interfering with one another.
 */
export function resolveTerminalKey(opts: TerminalIdentityOptions = {}): string | null {
  const env = opts.env ?? process.env
  const slot = env.EVOT_SESSION_SLOT?.trim()
  if (slot) return `slot:${slot}`

  const tmuxPane = env.TMUX_PANE?.trim()
  if (tmuxPane) {
    const socket = env.TMUX?.split(',')[0]?.trim()
    return socket ? `tmux:${shortHash(socket)}:${tmuxPane}` : `tmux:${tmuxPane}`
  }

  const wezterm = env.WEZTERM_PANE?.trim()
  if (wezterm) return `wezterm:${wezterm}`

  const iterm = env.ITERM_SESSION_ID?.trim()
  if (iterm) return `iterm:${iterm}`

  const kitty = env.KITTY_WINDOW_ID?.trim()
  if (kitty) {
    const kittyPid = env.KITTY_PID?.trim()
    return kittyPid ? `kitty:${kittyPid}:${kitty}` : `kitty:${kitty}`
  }

  const zellijPane = env.ZELLIJ_PANE_ID?.trim()
  if (zellijPane) {
    const session = env.ZELLIJ_SESSION_NAME?.trim() || 'default'
    return `zellij:${session}:${zellijPane}`
  }

  const wt = env.WT_SESSION?.trim()
  if (wt) return `wt:${wt}`

  const termSession = env.TERM_SESSION_ID?.trim()
  if (termSession) return `term:${termSession}`

  const ppid = opts.ppid ?? process.ppid
  const ttyId = opts.ttyId !== undefined ? opts.ttyId : detectControllingTtyId()
  if (ttyId && Number.isSafeInteger(ppid) && ppid > 1) {
    return `tty:${ttyId}:ppid:${ppid}`
  }

  return null
}

function storeEntryKey(terminalKey: string, cwd: string): string {
  return JSON.stringify([terminalKey, resolve(cwd)])
}

function readStore(storePath: string): TerminalSessionStore {
  try {
    const raw = JSON.parse(readFileSync(storePath, 'utf8')) as Partial<TerminalSessionStore>
    if (raw.version !== STORE_VERSION || !raw.entries || typeof raw.entries !== 'object') {
      return { version: STORE_VERSION, entries: {} }
    }
    const entries: Record<string, TerminalSessionEntry> = {}
    for (const [key, value] of Object.entries(raw.entries)) {
      if (
        value
        && typeof value.sessionId === 'string'
        && value.sessionId.length > 0
        && typeof value.updatedAt === 'number'
        && Number.isFinite(value.updatedAt)
      ) {
        entries[key] = { sessionId: value.sessionId, updatedAt: value.updatedAt }
      }
    }
    return { version: STORE_VERSION, entries }
  } catch {
    return { version: STORE_VERSION, entries: {} }
  }
}

/** Look up the last session active in this terminal pane/tab for `cwd`. */
export function lookupTerminalSession(cwd: string, opts: TerminalSessionStoreOptions = {}): string | null {
  const terminalKey = resolveTerminalKey(opts)
  if (!terminalKey) return null
  const store = readStore(opts.storePath ?? defaultTerminalSessionsFile())
  return store.entries[storeEntryKey(terminalKey, cwd)]?.sessionId ?? null
}

/**
 * Record `sessionId` as the active session for the current terminal pane/tab
 * and `cwd`. Atomic best-effort write so concurrent windows never corrupt state.
 */
export function recordTerminalSession(sessionId: string, cwd: string, opts: TerminalSessionStoreOptions = {}): void {
  if (!sessionId) return
  const terminalKey = resolveTerminalKey(opts)
  if (!terminalKey) return

  const storePath = opts.storePath ?? defaultTerminalSessionsFile()
  const now = opts.now ?? Date.now
  const maxEntries = opts.maxEntries ?? MAX_STORED_ENTRIES
  try {
    const store = readStore(storePath)
    store.entries[storeEntryKey(terminalKey, cwd)] = { sessionId, updatedAt: now() }
    const sorted = Object.entries(store.entries)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, maxEntries)
    const pruned: TerminalSessionStore = {
      version: STORE_VERSION,
      entries: Object.fromEntries(sorted),
    }
    mkdirSync(dirname(storePath), { recursive: true, mode: 0o700 })
    const temp = `${storePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    writeFileSync(temp, `${JSON.stringify(pruned, null, 2)}\n`, { mode: 0o600 })
    renameSync(temp, storePath)
  } catch {
    // Best-effort bookkeeping; never fail session creation or resume.
  }
}

/**
 * Resolve which session `-c` / `--continue` (or bare `--fork`) should resume:
 *   1. This terminal pane/tab's own last session for `cwd`, if still present.
 *   2. Otherwise, the newest interactive session in `cwd` not currently open in
 *      another live `evot` window.
 *   3. Otherwise, the newest interactive session in `cwd`.
 */
export function selectContinueSession(
  preloaded: SessionMeta[],
  cwd: string,
  opts: { terminalSessionId?: string | null; occupiedSessionIds?: ReadonlySet<string> } = {},
): ContinueSelection {
  if (opts.terminalSessionId) {
    const own = preloaded.find(s => s.session_id === opts.terminalSessionId && s.source !== 'automation')
    if (own) return { session: own, source: 'terminal' }
  }

  const inCwd = [...preloaded]
    .filter(s => s.cwd === cwd && s.source !== 'automation')
    .sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''))

  if (inCwd.length === 0) return { session: undefined, source: 'none' }

  if (opts.occupiedSessionIds && opts.occupiedSessionIds.size > 0) {
    const free = inCwd.find(s => !opts.occupiedSessionIds!.has(s.session_id))
    if (free) return { session: free, source: 'unoccupied' }
  }

  const latest = findPreviousSession(preloaded, cwd)
  return latest ? { session: latest, source: 'latest' } : { session: undefined, source: 'none' }
}
