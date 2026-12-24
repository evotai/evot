/**
 * Cross-window live session synchronization.
 *
 * Multiple evot windows (local terminals, tmux panes, iPhone over Mosh) can
 * open the same session id against the shared `~/.evotai/sessions/<id>/`
 * directory. Rust reloads the latest `transcript.jsonl` from disk on every run
 * and appends each finished turn atomically under `transcript.lock`.
 *
 * This module watches the bound session's `transcript.jsonl`, reads only newly
 * appended bytes (`seq > lastSeq`), and projects them into the same display
 * lines, conversation tail, suggestion context, and context-meter figures as a
 * live turn — so every open window on the same session stays in sync and can
 * continue the conversation seamlessly.
 */

import { closeSync, fstatSync, openSync, readSync, statSync, watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { TranscriptItem } from '../../../native/contracts/results.js'
import type { UIMessage } from '../../../render/message-types.js'
import { messagesToOutputLines } from '../../../render/history.js'
import type { OutputLine } from '../../../render/output.js'
import { buildRunFooterLine } from '../../../render/run-footer.js'
import { transcriptToMessages } from '../../../session/transcript.js'
import { isLegacyContextSummary, replayUserInput } from '../../../session/user-input.js'
import { stateDir } from '../../../update/paths.js'

const DEBOUNCE_MS = 60
const POLL_FALLBACK_MS = 1500
const RETRY_WATCH_MS = 3000
const INTERRUPT_ABSORB_MS = 250
const TRANSCRIPT_FILE = 'transcript.jsonl'

export interface StoredTranscriptEntry {
  session_id: string
  run_id?: string | null
  seq: number
  turn: number
  item: TranscriptItem
  created_at?: string
}

export interface TranscriptSyncBatch {
  sessionId: string
  entries: StoredTranscriptEntry[]
  lastSeq: number
}

export interface SyncedBatchProjection {
  items: TranscriptItem[]
  messages: UIMessage[]
  compactLines: OutputLine[]
  expandedLines: OutputLine[]
  footerText?: string
  contextTokens?: number
  contextWindow?: number
}

export interface SessionTranscriptSyncOptions {
  /** Base EVOT_HOME directory (defaults to `stateDir()`). */
  root?: string
  /** True while this window owns an active run/compaction/log-fork. */
  isBusy: () => boolean
  /** Called with each newly synced external batch when idle. */
  onBatch: (batch: TranscriptSyncBatch) => void
  /** Override poll interval (mainly for tests). `0` disables fallback polling. */
  pollMs?: number
  /** Override fs.watch debounce (mainly for tests). */
  debounceMs?: number
}

interface ParsedLine {
  entries: StoredTranscriptEntry[]
  /** Byte offset immediately after this line's `\n` in `transcript.jsonl`. */
  endOffset: number
}

interface FileCursor {
  dev: number
  ino: number
  byteOffset: number
  lastSeq: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseEntry(value: unknown): StoredTranscriptEntry | null {
  if (!isRecord(value)) return null
  if (typeof value.session_id !== 'string' || typeof value.seq !== 'number' || !Number.isFinite(value.seq)) {
    return null
  }
  if (!isRecord(value.item) || typeof value.item.type !== 'string') return null
  return {
    session_id: value.session_id,
    run_id: typeof value.run_id === 'string' || value.run_id === null ? value.run_id : undefined,
    seq: value.seq,
    turn: typeof value.turn === 'number' && Number.isFinite(value.turn) ? value.turn : 0,
    item: value.item as TranscriptItem,
    created_at: typeof value.created_at === 'string' ? value.created_at : undefined,
  }
}

function parseJsonlLines(buf: Buffer, startOffset: number): { lines: ParsedLine[]; nextOffset: number } {
  const lines: ParsedLine[] = []
  let lineStart = 0
  let consumed = 0
  while (lineStart < buf.length) {
    const nl = buf.indexOf(0x0a, lineStart)
    if (nl === -1) break
    const slice = buf.subarray(lineStart, nl).toString('utf8').trim()
    consumed = nl + 1
    lineStart = nl + 1
    if (!slice) continue
    try {
      const parsed: unknown = JSON.parse(slice)
      if (!Array.isArray(parsed)) continue
      const entries: StoredTranscriptEntry[] = []
      for (const raw of parsed) {
        const entry = parseEntry(raw)
        if (entry) entries.push(entry)
      }
      if (entries.length > 0) {
        lines.push({ entries, endOffset: startOffset + consumed })
      }
    } catch {
      // Ignore malformed lines; storage truncates incomplete tails on its own.
    }
  }
  return { lines, nextOffset: startOffset + consumed }
}

function readBytesFromOffset(path: string, offset: number): { dev: number; ino: number; size: number; data: Buffer; readFrom: number } | null {
  let fd: number | null = null
  try {
    fd = openSync(path, 'r')
    const stat = fstatSync(fd)
    const size = stat.size
    const readFrom = offset <= size ? offset : 0
    const remaining = size - readFrom
    if (remaining <= 0) {
      return { dev: stat.dev, ino: stat.ino, size, data: Buffer.alloc(0), readFrom }
    }
    const data = Buffer.allocUnsafe(remaining)
    let total = 0
    while (total < remaining) {
      const n = readSync(fd, data, total, remaining - total, readFrom + total)
      if (n <= 0) break
      total += n
    }
    return {
      dev: stat.dev,
      ino: stat.ino,
      size,
      data: total === remaining ? data : data.subarray(0, total),
      readFrom,
    }
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function assistantToolCallIds(item: TranscriptItem): string[] {
  const raw = item as Record<string, unknown>
  if (raw.type !== 'assistant') return []
  const blocks = Array.isArray(raw.content)
    ? raw.content
    : Array.isArray(raw.content_blocks)
      ? raw.content_blocks
      : []
  const ids: string[] = []
  for (const block of blocks) {
    if (isRecord(block) && block.type === 'tool_call' && typeof block.id === 'string' && block.id) {
      ids.push(block.id)
    }
  }
  return ids
}

/**
 * If a rare mid-turn flush persisted an assistant message with tool calls
 * before its `tool_result` entries landed, hold back from that line onwards so
 * we render the completed tool card once the results arrive. A subsequent user
 * turn, compaction, or `run_finished` settles any orphaned tool calls.
 */
function settledLineCount(lines: ParsedLine[]): number {
  const toolResults = new Set<string>()
  const settledAfter = new Set<number>()
  for (let i = 0; i < lines.length; i++) {
    for (const entry of lines[i]!.entries) {
      const raw = entry.item as Record<string, unknown>
      if (raw.type === 'tool_result' && typeof raw.tool_call_id === 'string') {
        toolResults.add(raw.tool_call_id)
      }
    }
  }
  let hasSettlerAfter = false
  for (let i = lines.length - 1; i >= 0; i--) {
    if (hasSettlerAfter) settledAfter.add(i)
    for (const entry of lines[i]!.entries) {
      const raw = entry.item as Record<string, unknown>
      if (
        raw.type === 'user'
        || raw.type === 'compact'
        || (raw.type === 'stats' && raw.kind === 'run_finished')
      ) {
        hasSettlerAfter = true
      }
    }
  }
  for (let i = 0; i < lines.length; i++) {
    if (settledAfter.has(i)) continue
    for (const entry of lines[i]!.entries) {
      const callIds = assistantToolCallIds(entry.item)
      if (callIds.some(id => !toolResults.has(id))) {
        return i
      }
    }
  }
  return lines.length
}

/** Convert newly synced transcript entries into display lines and state updates. */
export function projectSyncedBatch(batch: TranscriptSyncBatch): SyncedBatchProjection {
  const items = batch.entries
    .map(entry => entry.item)
    .filter(item => !isLegacyContextSummary(item))

  // Preserve wall-clock timestamps on synced user prompts so they render with
  // the same `[HH:MM:SS]` header as locally submitted turns.
  const userTimestamps: number[] = []
  for (const entry of batch.entries) {
    const raw = entry.item as Record<string, unknown>
    if (raw.type !== 'user' || isLegacyContextSummary(entry.item)) continue
    const ts = entry.created_at ? Date.parse(entry.created_at) : 0
    const parsedTs = Number.isFinite(ts) && ts > 0 ? ts : 0
    for (const part of replayUserInput(raw as { text?: string; display_parts?: unknown })) {
      if (part.kind === 'runtime-context') continue
      if (part.kind === 'user') userTimestamps.push(parsedTs)
    }
  }

  const messages = transcriptToMessages(items)
  let userIndex = 0
  for (const message of messages) {
    if (message.role === 'user') {
      const ts = userTimestamps[userIndex++] ?? 0
      if (ts > 0) message.timestamp = ts
    }
  }

  const compactLines = messagesToOutputLines(messages, false)
  const expandedLines = messagesToOutputLines(messages, true)

  let footerText: string | undefined
  let contextTokens: number | undefined
  let contextWindow: number | undefined

  for (const entry of batch.entries) {
    const raw = entry.item as Record<string, unknown>
    if (raw.type === 'compact') {
      if (typeof raw.tokens_after === 'number' && raw.tokens_after > 0) {
        contextTokens = raw.tokens_after
      }
      continue
    }
    if (raw.type !== 'stats' || !isRecord(raw.data)) continue
    const data = raw.data
    if (raw.kind === 'llm_call_started') {
      if (typeof data.estimated_context_tokens === 'number' && data.estimated_context_tokens > 0) {
        contextTokens = data.estimated_context_tokens
      }
      if (typeof data.context_window === 'number' && data.context_window > 0) {
        contextWindow = data.context_window
      }
    } else if (raw.kind === 'llm_call_completed') {
      if (isRecord(data.usage)) {
        const input = typeof data.usage.input === 'number' ? data.usage.input : 0
        const cacheRead = typeof data.usage.cache_read === 'number' ? data.usage.cache_read : 0
        const cacheWrite = typeof data.usage.cache_write === 'number' ? data.usage.cache_write : 0
        const total = input + cacheRead + cacheWrite
        if (total > 0) contextTokens = total
      }
      if (typeof data.context_window === 'number' && data.context_window > 0) {
        contextWindow = data.context_window
      }
    } else if (raw.kind === 'context_compaction_started') {
      if (typeof data.estimated_tokens === 'number' && data.estimated_tokens > 0) {
        contextTokens = data.estimated_tokens
      }
      if (typeof data.budget_tokens === 'number' && data.budget_tokens > 0) {
        contextWindow = data.budget_tokens
      }
    } else if (raw.kind === 'run_finished') {
      const durationMs = typeof data.duration_ms === 'number' ? data.duration_ms : 0
      const turnCount = typeof data.turn_count === 'number' ? data.turn_count : 0
      const finishedAt = entry.created_at && Number.isFinite(Date.parse(entry.created_at))
        ? Date.parse(entry.created_at)
        : Date.now()
      const footer = buildRunFooterLine(finishedAt - durationMs, finishedAt, turnCount)
      if (footer) {
        compactLines.push(footer)
        expandedLines.push(footer)
        footerText = stripVTControlCharacters(footer.text).trim()
      }
    }
  }

  return {
    items,
    messages,
    compactLines,
    expandedLines,
    ...(footerText ? { footerText } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  }
}

export class SessionTranscriptSync {
  private readonly root: string
  private readonly isBusy: () => boolean
  private readonly onBatch: (batch: TranscriptSyncBatch) => void
  private readonly pollMs: number
  private readonly debounceMs: number

  private sessionId: string | null = null
  private cursor: FileCursor | null = null
  private watcher: FSWatcher | null = null
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private interruptAbsorbTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(options: SessionTranscriptSyncOptions) {
    this.root = options.root ?? stateDir()
    this.isBusy = options.isBusy
    this.onBatch = options.onBatch
    this.pollMs = options.pollMs ?? POLL_FALLBACK_MS
    this.debounceMs = options.debounceMs ?? DEBOUNCE_MS
  }

  get activeSessionId(): string | null {
    return this.sessionId
  }

  /** Bind to `sessionId`, snapshotting the current transcript EOF without emitting. */
  bind(sessionId: string): void {
    if (this.disposed) return
    if (this.sessionId === sessionId) {
      this.absorbLocalWrite()
      return
    }
    this.unbind()
    this.sessionId = sessionId
    this.cursor = this.snapshotTail(sessionId)
    this.startWatching()
    this.startPolling()
  }

  /** Bind if unbound or switched, otherwise absorb local writes on the same session. */
  bindOrAbsorb(sessionId: string | null): void {
    if (!sessionId) return
    if (this.sessionId === sessionId) this.absorbLocalWrite()
    else this.bind(sessionId)
  }

  /** Stop watching the current session. */
  unbind(): void {
    this.sessionId = null
    this.cursor = null
    this.clearTimers()
    this.closeWatcher()
  }

  /**
   * Advance the cursor to the current transcript tail without emitting.
   * Called after this window completes its own run or compaction so its own
   * persisted writes are never echoed back as external turns.
   */
  absorbLocalWrite(): void {
    if (this.disposed || !this.sessionId) return
    this.clearInterruptAbsorbTimer()
    const next = this.snapshotTail(this.sessionId, this.cursor)
    if (next) this.cursor = next
  }

  /**
   * After an interrupted local run, Rust may flush the partial turn a few
   * milliseconds after the stream closes. Absorb immediately and once more
   * after a brief grace window if this window stays idle on the same session.
   */
  absorbAfterInterrupt(sessionId: string | null): void {
    if (this.disposed || !sessionId) return
    this.bindOrAbsorb(sessionId)
    this.clearInterruptAbsorbTimer()
    const target = sessionId
    this.interruptAbsorbTimer = setTimeout(() => {
      this.interruptAbsorbTimer = null
      if (this.disposed || this.sessionId !== target || this.isBusy()) return
      this.absorbLocalWrite()
    }, INTERRUPT_ABSORB_MS)
    this.interruptAbsorbTimer.unref?.()
  }

  /** Synchronously check for and emit any newly appended external entries. */
  syncNow(): TranscriptSyncBatch | null {
    // A late local flush after an interrupt is the interrupted turn's own
    // transcript, not an external turn: hold it until the grace timer absorbs it.
    if (this.disposed || !this.sessionId || this.isBusy() || this.interruptAbsorbTimer !== null) return null
    const batch = this.readDelta(this.sessionId)
    if (!batch) return null
    this.onBatch(batch)
    return batch
  }

  dispose(): void {
    this.disposed = true
    this.unbind()
  }

  private sessionDir(sessionId: string): string {
    return join(this.root, 'sessions', sessionId)
  }

  private transcriptPath(sessionId: string): string {
    return join(this.sessionDir(sessionId), TRANSCRIPT_FILE)
  }

  private snapshotTail(sessionId: string, existing?: FileCursor | null): FileCursor | null {
    const path = this.transcriptPath(sessionId)
    const offset = existing ? existing.byteOffset : 0
    const raw = readBytesFromOffset(path, offset)
    if (!raw) return existing ?? null
    const replaced = !existing || raw.dev !== existing.dev || raw.ino !== existing.ino || raw.size < existing.byteOffset
    const read = replaced && raw.readFrom !== 0 ? readBytesFromOffset(path, 0) : raw
    if (!read) return existing ?? null
    const { lines, nextOffset } = parseJsonlLines(read.data, read.readFrom)
    let lastSeq = replaced ? 0 : (existing?.lastSeq ?? 0)
    for (const line of lines) {
      for (const entry of line.entries) {
        if (entry.seq > lastSeq) lastSeq = entry.seq
      }
    }
    return { dev: read.dev, ino: read.ino, byteOffset: nextOffset, lastSeq }
  }

  private readDelta(sessionId: string): TranscriptSyncBatch | null {
    const path = this.transcriptPath(sessionId)
    const prev = this.cursor
    // Fast stat check: when nothing changed, skip opening and reading the file.
    const stat = statSync(path, { throwIfNoEntry: false })
    if (!stat) return null
    if (prev && stat.dev === prev.dev && stat.ino === prev.ino && stat.size === prev.byteOffset) {
      return null
    }
    const replaced = !prev || stat.dev !== prev.dev || stat.ino !== prev.ino || stat.size < prev.byteOffset
    const readFrom = replaced ? 0 : prev.byteOffset
    const read = readBytesFromOffset(path, readFrom)
    if (!read || read.data.length === 0) return null

    const { lines } = parseJsonlLines(read.data, read.readFrom)
    if (lines.length === 0) return null

    const prevSeq = prev?.lastSeq ?? 0
    const freshLines: ParsedLine[] = []
    let skipOffset = read.readFrom
    for (const line of lines) {
      const fresh = line.entries.filter(entry => entry.seq > prevSeq)
      if (fresh.length === 0) {
        skipOffset = line.endOffset
        continue
      }
      freshLines.push({ entries: fresh, endOffset: line.endOffset })
    }
    if (freshLines.length === 0) {
      this.cursor = { dev: read.dev, ino: read.ino, byteOffset: skipOffset, lastSeq: prevSeq }
      return null
    }

    const readyCount = settledLineCount(freshLines)
    if (readyCount === 0) {
      // Waiting for tool_result to land; preserve byteOffset before the unsettled line.
      if (skipOffset > read.readFrom) {
        this.cursor = { dev: read.dev, ino: read.ino, byteOffset: skipOffset, lastSeq: prevSeq }
      }
      return null
    }

    const readyLines = freshLines.slice(0, readyCount)
    const entries: StoredTranscriptEntry[] = []
    let lastSeq = prevSeq
    for (const line of readyLines) {
      for (const entry of line.entries) {
        entries.push(entry)
        if (entry.seq > lastSeq) lastSeq = entry.seq
      }
    }
    const endOffset = readyLines[readyLines.length - 1]!.endOffset
    this.cursor = { dev: read.dev, ino: read.ino, byteOffset: endOffset, lastSeq }
    return { sessionId, entries, lastSeq }
  }

  private startWatching(): void {
    if (this.disposed || !this.sessionId) return
    this.closeWatcher()
    const dir = this.sessionDir(this.sessionId)
    try {
      const watcher = watch(dir, { persistent: false }, (_event, filename) => {
        if (filename && filename.toString() !== TRANSCRIPT_FILE && !filename.toString().startsWith('transcript')) {
          return
        }
        this.scheduleSync()
      })
      watcher.on('error', () => this.scheduleRetry())
      this.watcher = watcher
    } catch {
      this.scheduleRetry()
    }
  }

  private startPolling(): void {
    if (this.pollMs <= 0 || this.pollTimer) return
    this.pollTimer = setInterval(() => {
      if (this.disposed || !this.sessionId || this.isBusy()) return
      if (!this.watcher) this.startWatching()
      this.syncNow()
    }, this.pollMs)
    this.pollTimer.unref?.()
  }

  private scheduleSync(): void {
    if (this.disposed || !this.sessionId || this.debounceTimer) return
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      this.syncNow()
    }, this.debounceMs)
    this.debounceTimer.unref?.()
  }

  private scheduleRetry(): void {
    if (this.disposed || !this.sessionId || this.retryTimer) return
    this.closeWatcher()
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.startWatching()
    }, RETRY_WATCH_MS)
    this.retryTimer.unref?.()
  }

  private closeWatcher(): void {
    if (!this.watcher) return
    try { this.watcher.close() } catch { /* already closed */ }
    this.watcher = null
  }

  private clearInterruptAbsorbTimer(): void {
    if (!this.interruptAbsorbTimer) return
    clearTimeout(this.interruptAbsorbTimer)
    this.interruptAbsorbTimer = null
  }

  private clearTimers(): void {
    this.clearInterruptAbsorbTimer()
    if (this.debounceTimer) { clearTimeout(this.debounceTimer); this.debounceTimer = null }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null }
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null }
  }
}
