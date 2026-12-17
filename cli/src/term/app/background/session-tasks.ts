/**
 * Reconstruct the full session task history (agent shell commands + timers/crons)
 * from persisted transcript items and merge it with live `ProcessManager` state.
 *
 * Mirrors agy CLI's `model.backgroundTasks` + `store.IsBackgroundTaskStep`:
 * every agent `bash` command (foreground or backgrounded) and every `schedule`
 * (`timer` / `cron`) from the session stays inspectable in `/tasks` (including
 * across `/resume`), while live `ProcessManager` records remain authoritative
 * for active work and user `!command` background tasks.
 */

import type { BackgroundProcess, TranscriptItem } from '../../../native/index.js'
import { toolArgsRecord } from '../../../session/tool-args.js'

export interface SessionTaskHistory {
  readonly tasks: BackgroundProcess[]
  /** Fallback output text keyed by `task_id` when no output file exists on disk. */
  readonly inlineOutput: ReadonlyMap<string, string>
}

export const EMPTY_SESSION_TASK_HISTORY: SessionTaskHistory = {
  tasks: [],
  inlineOutput: new Map(),
}

type RawAssistantBlock =
  | { type: 'text'; text?: string }
  | { type: 'thinking'; text?: string }
  | { type: 'tool_call'; id?: string; name?: string; input?: unknown }

interface RawTranscriptItem {
  type?: string
  text?: string
  content?: RawAssistantBlock[] | Array<{ type?: string; text?: string }> | string
  content_blocks?: RawAssistantBlock[]
  timestamp?: number
  tool_call_id?: string
  tool_name?: string
  is_error?: boolean
  details?: unknown
}

interface RawToolResult {
  content: string
  isError: boolean
  details: Record<string, unknown> | null
}

interface TaskUpdate {
  status?: BackgroundProcess['status']
  exitCode?: number | null
  elapsedMs?: number
  outputFile?: string
  output?: string
  stoppedByUser?: boolean
}

const SHELL_TOOL_NAMES = new Set(['bash', 'run_command'])
const SCHEDULE_TOOL_NAMES = new Set(['schedule', 'schedule_timer'])
const MANAGE_TOOL_NAMES = new Set(['manage_task', 'managetask', 'task_output', 'taskoutput'])

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function parseTaskStatus(raw: string | undefined): BackgroundProcess['status'] | undefined {
  switch (raw?.trim().toLowerCase()) {
    case 'running':
      return 'running'
    case 'running_foreground':
      return 'running_foreground'
    case 'completed':
      return 'completed'
    case 'failed':
      return 'failed'
    case 'timed_out':
      return 'timed_out'
    case 'killed':
    case 'cancelled':
    case 'cancelled_early':
      return 'killed'
    default:
      return undefined
  }
}

function isTerminalStatus(status: BackgroundProcess['status'] | undefined): boolean {
  return status === 'completed' || status === 'failed' || status === 'timed_out' || status === 'killed'
}

/** Format timer duration identically to Rust `format_timer_label` (`6m timer`, `2m 30s timer`). */
export function formatTimerLabel(durationSeconds: number): string {
  const total = Math.max(1, Math.floor(durationSeconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  let span: string
  if (hours > 0 && minutes > 0) span = `${hours}h ${minutes}m`
  else if (hours > 0) span = `${hours}h`
  else if (minutes > 0 && seconds > 0) span = `${minutes}m ${seconds}s`
  else if (minutes > 0) span = `${minutes}m`
  else span = `${seconds}s`
  return `${span} timer`
}

/** Concise cron label matching Rust `format_cron_label`. */
export function formatCronLabel(expr: string): string {
  const trimmed = expr.trim()
  if (!trimmed) return 'cron'
  let tz: string | undefined
  let body = trimmed
  const tzMatch = /^CRON_TZ=(\S+)\s+(.+)$/.exec(trimmed)
  if (tzMatch) {
    tz = tzMatch[1]
    body = tzMatch[2]!.trim()
  }
  const parts = body.split(/\s+/)
  let summary = body
  if (parts.length === 5 && parts[2] === '*' && parts[3] === '*' && parts[4] === '*') {
    if (parts[0]!.startsWith('*/') && parts[1] === '*' && /^\d+$/.test(parts[0]!.slice(2))) {
      summary = `every ${parts[0]!.slice(2)}m`
    } else if (parts[0] === '0' && parts[1]!.startsWith('*/') && /^\d+$/.test(parts[1]!.slice(2))) {
      summary = `every ${parts[1]!.slice(2)}h`
    } else if (parts[0] === '0' && parts[1] === '*') {
      summary = 'hourly'
    } else if (/^\d+$/.test(parts[0]!) && /^\d+$/.test(parts[1]!)) {
      const min = Number(parts[0])
      const hour = Number(parts[1])
      if (min <= 59 && hour <= 23) {
        summary = `daily at ${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}`
      }
    }
  }
  return tz ? `cron (${summary}, ${tz})` : `cron (${summary})`
}

function parseExitCodeHeader(content: string): number | null {
  const match = /^Exit code:\s*(-?\d+)\b/.exec(content)
  if (!match) return null
  const parsed = Number(match[1])
  return Number.isInteger(parsed) ? parsed : null
}

function stripSyntheticExitCodeHeader(content: string): string {
  return content.replace(/^Exit code:\s*-?\d+\r?\n?/, '')
}

function extractXmlTag(block: string, tag: string): string | undefined {
  const open = `<${tag}>`
  const close = `</${tag}>`
  const start = block.indexOf(open)
  if (start < 0) return undefined
  const contentStart = start + open.length
  const end = block.indexOf(close, contentStart)
  if (end < 0) return undefined
  return block.slice(contentStart, end)
}

function recordTaskUpdate(map: Map<string, TaskUpdate>, taskId: string, patch: TaskUpdate): void {
  if (!taskId || taskId === 'idle-nudge') return
  const prev = map.get(taskId) ?? {}
  // Once a task has reached a terminal state, ignore older non-terminal updates
  // (e.g. a delayed "still running" notice) while allowing later terminal overrides.
  const nextStatus = patch.status
    ? (isTerminalStatus(prev.status) && !isTerminalStatus(patch.status) ? prev.status : patch.status)
    : prev.status
  map.set(taskId, {
    status: nextStatus,
    exitCode: patch.exitCode !== undefined ? patch.exitCode : prev.exitCode,
    elapsedMs: patch.elapsedMs !== undefined ? patch.elapsedMs : prev.elapsedMs,
    outputFile: patch.outputFile ?? prev.outputFile,
    output: patch.output !== undefined && patch.output.length > 0 ? patch.output : prev.output,
    stoppedByUser: patch.stoppedByUser ?? prev.stoppedByUser,
  })
}

function parseTaskNotifications(text: string, updates: Map<string, TaskUpdate>): void {
  if (!text.includes('<task-notification>')) return
  const pattern = /<task-notification>([\s\S]*?)<\/task-notification>/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    const body = match[1] ?? ''
    const taskId = extractXmlTag(body, 'task-id')?.trim()
    if (!taskId) continue
    const status = parseTaskStatus(extractXmlTag(body, 'status'))
    const rawExit = extractXmlTag(body, 'exit-code')?.trim()
    const exitCode = rawExit !== undefined && /^-?\d+$/.test(rawExit) ? Number(rawExit) : undefined
    const outputFile = extractXmlTag(body, 'output-file')?.trim()
    const output = extractXmlTag(body, 'output') ?? extractXmlTag(body, 'result')
    recordTaskUpdate(updates, taskId, {
      status,
      exitCode,
      outputFile: outputFile || undefined,
      output: output !== undefined ? output.replace(/^\n|\n$/g, '') : undefined,
      stoppedByUser: status === 'killed' ? true : undefined,
    })
  }
}

function collectToolResultsAndUpdates(items: RawTranscriptItem[]): {
  toolResults: Map<string, RawToolResult>
  taskUpdates: Map<string, TaskUpdate>
} {
  const toolResults = new Map<string, RawToolResult>()
  const taskUpdates = new Map<string, TaskUpdate>()

  for (const item of items) {
    if (item.type === 'tool_result' && item.tool_call_id) {
      const content = typeof item.content === 'string' ? item.content : ''
      const details = asRecord(item.details)
      toolResults.set(item.tool_call_id, {
        content,
        isError: item.is_error === true,
        details,
      })

      const name = (item.tool_name ?? '').toLowerCase()
      if (MANAGE_TOOL_NAMES.has(name) && details) {
        const action = asString(details.action)?.toLowerCase()
        const taskId = asString(details.task_id)
        if (taskId) {
          const status = parseTaskStatus(asString(details.status))
          const exitCode = details.exit_code === null
            ? null
            : asNumber(details.exit_code)
          const elapsedMs = asNumber(details.elapsed_ms)
          const stoppedByUser = details.stopped_by_user === true
            ? true
            : action === 'kill'
              ? true
              : undefined
          recordTaskUpdate(taskUpdates, taskId, {
            status: action === 'kill' && !status ? 'killed' : status,
            exitCode,
            elapsedMs,
            stoppedByUser,
          })
        }
        if (action === 'list' && Array.isArray(details.tasks)) {
          for (const rawTask of details.tasks) {
            const rec = asRecord(rawTask)
            const id = asString(rec?.task_id)
            if (!id || !rec) continue
            recordTaskUpdate(taskUpdates, id, {
              status: parseTaskStatus(asString(rec.status)),
              exitCode: rec.exit_code === null ? null : asNumber(rec.exit_code),
              elapsedMs: asNumber(rec.elapsed_ms),
            })
          }
        }
      }
      continue
    }

    if (item.type === 'user') {
      if (typeof item.text === 'string') {
        parseTaskNotifications(item.text, taskUpdates)
      }
      if (Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') {
            parseTaskNotifications(part.text, taskUpdates)
          }
        }
      }
    }
  }

  return { toolResults, taskUpdates }
}

/**
 * Extract all historical shell commands (`bash`) and schedules (`schedule`) from
 * a session transcript into `BackgroundProcess` entries for `/tasks`.
 */
export function extractSessionTasks(
  items: readonly TranscriptItem[],
  nowMs = Date.now(),
): SessionTaskHistory {
  const rawItems = items as unknown as RawTranscriptItem[]
  const { toolResults, taskUpdates } = collectToolResultsAndUpdates(rawItems)
  const tasks: BackgroundProcess[] = []
  const inlineOutput = new Map<string, string>()
  const seenTaskIds = new Set<string>()
  let ordinal = 0

  for (const item of rawItems) {
    if (item.type !== 'assistant') continue
    const blocks = Array.isArray(item.content)
      ? (item.content as RawAssistantBlock[])
      : Array.isArray(item.content_blocks)
        ? item.content_blocks
        : []
    const assistantTimestamp = asPositiveNumber(item.timestamp) ?? 0

    for (const block of blocks) {
      if (!block || block.type !== 'tool_call' || !block.id || !block.name) continue
      const name = block.name.toLowerCase()
      const args = toolArgsRecord(block.input) ?? {}
      const result = toolResults.get(block.id)
      const details = result?.details ?? null

      if (SHELL_TOOL_NAMES.has(name)) {
        const command = asString(args.command)
        if (!command) continue
        ordinal++
        const taskId = asString(details?.task_id) ?? block.id
        if (seenTaskIds.has(taskId)) continue
        seenTaskIds.add(taskId)

        const startedAtMs = asPositiveNumber(details?.started_at_ms) ?? assistantTimestamp
        const update = taskUpdates.get(taskId)
        const backgrounded = details?.backgrounded === true
        const outputPath = asString(details?.output_path)
          ?? asString(details?.full_output_path)
          ?? update?.outputFile
          ?? ''

        let status: BackgroundProcess['status']
        let exitCode: number | null = null
        let elapsedMs = asNumber(details?.elapsed_ms) ?? update?.elapsedMs ?? 0
        let stoppedByUser = update?.stoppedByUser ?? false
        let capturedOutput = ''

        if (backgrounded) {
          if (update?.status && isTerminalStatus(update.status)) {
            status = update.status
            exitCode = update.exitCode !== undefined ? update.exitCode : (status === 'completed' ? 0 : null)
          } else {
            // A persisted backgrounded shell that is not present in live
            // ProcessManager and has no completion notification did not survive
            // across sessions: never report a dead historical task as running.
            status = 'killed'
            exitCode = null
          }
          capturedOutput = update?.output ?? ''
        } else if (!result) {
          status = 'killed'
          exitCode = null
        } else if (result.isError) {
          const text = result.content
          if (/\bcancel(?:led|ed)?\b|\binterrupt(?:ed)?\b/i.test(text)) {
            status = 'killed'
            exitCode = null
            stoppedByUser = true
          } else if (/^Command timed out\b/i.test(text.trim())) {
            status = 'timed_out'
            exitCode = asNumber(details?.exit_code) ?? null
          } else {
            status = 'failed'
            exitCode = asNumber(details?.exit_code) ?? parseExitCodeHeader(text)
          }
          capturedOutput = stripSyntheticExitCodeHeader(text)
        } else {
          exitCode = asNumber(details?.exit_code) ?? parseExitCodeHeader(result.content) ?? 0
          status = 'completed'
          capturedOutput = stripSyntheticExitCodeHeader(result.content)
        }

        if (capturedOutput.trim().length > 0) {
          inlineOutput.set(taskId, capturedOutput)
        }

        tasks.push({
          task_id: taskId,
          step_index: asPositiveNumber(details?.step_index) ?? ordinal,
          kind: 'shell',
          origin: 'agent',
          command,
          description: asString(args.description) ?? null,
          cwd: '',
          output_path: outputPath,
          status,
          exit_code: exitCode,
          started_at_ms: startedAtMs,
          elapsed_ms: elapsedMs,
          output_file_truncated: false,
          stopped_by_user: stoppedByUser,
          is_daemon: Boolean(details?.is_daemon ?? args.is_daemon),
        })
        continue
      }

      if (SCHEDULE_TOOL_NAMES.has(name)) {
        const rawKind = asString(details?.kind)?.toLowerCase()
        const durationSecs = asPositiveNumber(details?.duration_seconds) ?? asPositiveNumber(args.duration_seconds)
        const cronExpr = asString(details?.cron) ?? asString(args.cron)
        const kind: 'timer' | 'cron' | null = rawKind === 'timer'
          ? 'timer'
          : rawKind === 'cron'
            ? 'cron'
            : durationSecs !== undefined
              ? 'timer'
              : cronExpr !== undefined
                ? 'cron'
                : null
        if (!kind) continue
        ordinal++

        const taskId = asString(details?.task_id) ?? block.id
        if (seenTaskIds.has(taskId)) continue
        seenTaskIds.add(taskId)

        const startedAtMs = asPositiveNumber(details?.started_at_ms) ?? assistantTimestamp
        const command = asString(details?.command)
          ?? (kind === 'timer' ? formatTimerLabel(durationSecs ?? 1) : formatCronLabel(cronExpr ?? ''))
        const prompt = asString(details?.prompt) ?? asString(args.prompt) ?? null
        const nextFireAtMs = asPositiveNumber(details?.next_fire_at_ms) ?? null
        const update = taskUpdates.get(taskId)
        const cancelledEarly = details?.cancelled_early === true || asString(details?.status) === 'cancelled_early'

        let status: BackgroundProcess['status']
        let stoppedByUser = update?.stoppedByUser ?? false
        if (result?.isError) {
          status = 'failed'
        } else if (cancelledEarly) {
          status = 'killed'
        } else if (update?.status && isTerminalStatus(update.status)) {
          status = update.status
        } else if (!result) {
          status = 'killed'
        } else if (kind === 'timer' && nextFireAtMs !== null && nowMs >= nextFireAtMs) {
          status = 'completed'
        } else if (kind === 'timer' && startedAtMs > 0 && durationSecs && nowMs >= startedAtMs + durationSecs * 1000) {
          status = 'completed'
        } else {
          // Persisted schedule no longer active in live ProcessManager.
          status = 'killed'
        }

        tasks.push({
          task_id: taskId,
          step_index: asPositiveNumber(details?.step_index) ?? ordinal,
          kind,
          origin: 'agent',
          command,
          description: null,
          cwd: '',
          output_path: '',
          status,
          exit_code: null,
          started_at_ms: startedAtMs,
          elapsed_ms: 0,
          timer_duration_ms: kind === 'timer' && durationSecs ? Math.round(durationSecs * 1000) : null,
          timer_condition: kind === 'timer' ? (asString(details?.cancel_on) ?? asString(args.cancel_on) ?? 'never') : null,
          timer_prompt: prompt,
          cron_expression: kind === 'cron' ? (cronExpr ?? null) : null,
          next_fire_at_ms: nextFireAtMs,
          cron_iterations: null,
          cron_max_iterations: asPositiveNumber(details?.max_iterations) ?? asPositiveNumber(args.max_iterations) ?? null,
          cancelled_early: cancelledEarly,
          output_file_truncated: false,
          stopped_by_user: stoppedByUser,
          is_daemon: Boolean(details?.is_daemon ?? args.is_daemon),
        })
      }
    }
  }

  return { tasks, inlineOutput }
}

/**
 * Merge live `ProcessManager` tasks with historical transcript tasks.
 *
 * Live processes always win by `task_id`, and an in-flight foreground shell
 * suppresses any unsettled duplicate command call from the transcript.
 */
export function mergeSessionTasks(
  live: readonly BackgroundProcess[],
  history: SessionTaskHistory,
): BackgroundProcess[] {
  if (history.tasks.length === 0) return live.slice()
  const liveIds = new Set(live.map(process => process.task_id))
  const liveForegroundCommands = new Set(
    live
      .filter(process => process.status === 'running_foreground' && (process.kind ?? 'shell') === 'shell')
      .map(process => process.command),
  )
  const merged = live.slice()
  for (const entry of history.tasks) {
    if (liveIds.has(entry.task_id)) continue
    // If an in-flight foreground bash command is currently running in
    // ProcessManager, don't duplicate an unsettled transcript entry for it.
    if (
      entry.status === 'killed'
      && entry.exit_code === null
      && (entry.kind ?? 'shell') === 'shell'
      && liveForegroundCommands.has(entry.command)
      && !history.inlineOutput.has(entry.task_id)
    ) {
      continue
    }
    merged.push(entry)
  }
  return merged
}
