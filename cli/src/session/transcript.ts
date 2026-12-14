/**
 * Parse raw transcript items (from NAPI loadTranscript) into UIMessages
 * with ordered assistant content and completed tool results.
 */

import { replayUserInput } from './user-input.js'
import { toolArgsRecord } from './tool-args.js'
import type { TranscriptItem } from '../native/index.js'
import { readSavedPrivacyCard } from '../native/contracts/privacy.js'
import type { ModelSwitchOutcome, UIAssistantBlock, UIMessage } from '../render/message-types.js'
import { MODEL_SWITCH_TOOL, modelSwitchTarget, modelSwitchFailure, successfulModelResponse } from '../render/model-switch.js'

// ---------------------------------------------------------------------------
// Raw transcript item shapes (from Rust TranscriptItem serialization)
// ---------------------------------------------------------------------------

type RawAssistantBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }

interface RawItem {
  type: string
  // User
  text?: string
  display_parts?: unknown
  provenance?: { mid_run?: boolean }
  // Assistant content uses an array; tool results use a string.
  content?: RawAssistantBlock[] | string
  // Transcripts written before the canonical content migration.
  content_blocks?: RawAssistantBlock[]
  stop_reason?: string
  model?: string
  provider?: string
  error_message?: string
  // ToolResult
  tool_call_id?: string
  tool_name?: string
  is_error?: boolean
  details?: unknown
  // Stats
  kind?: string
  data?: Record<string, unknown>
  // Compact
  reason?: 'threshold' | 'overflow' | 'manual' | 'prune' | 'refusal'
  summary?: string
  tokens_before?: number
  tokens_after?: number
  messages_before?: number
  messages_after?: number
}

// ---------------------------------------------------------------------------
// Main conversion
// ---------------------------------------------------------------------------

export function transcriptToMessages(items: TranscriptItem[]): UIMessage[] {
  const rawItems = items as unknown as RawItem[]
  const messages: UIMessage[] = []
  const toolResults = collectToolResults(rawItems)
  const modelSwitches = collectModelSwitchOutcomes(rawItems, toolResults)
  let idx = 0

  for (const item of rawItems) {
    const t = item.type
    if (t === 'user') {
      for (const part of replayUserInput(item)) {
        // Model-facing runtime context has no user-facing form; the addon's
        // display projection hides it too.
        if (part.kind === 'runtime-context') continue
        messages.push({
          id: `transcript-${part.kind}-${idx++}`,
          role: part.kind === 'user' ? 'user' : 'system',
          ...(part.kind === 'user' && item.provenance?.mid_run === true ? { midRun: true } : {}),
          text: part.text,
          timestamp: 0,
        })
      }
    } else if (t === 'assistant') {
      const canonical = Array.isArray(item.content) ? item.content : undefined
      const content = buildAssistantContent(canonical ?? item.content_blocks ?? [], toolResults, modelSwitches)
      const text = content
        .filter((block): block is Extract<UIAssistantBlock, { type: 'text' }> => block.type === 'text')
        .map(block => block.text)
        .join('')

      messages.push({
        id: `transcript-assistant-${idx++}`,
        role: 'assistant',
        text,
        timestamp: 0,
        content,
      })
    } else if (t === 'stats' && item.kind === 'privacy_card') {
      const privacyCard = readSavedPrivacyCard(item.data)
      if (privacyCard) messages.push({ id: `transcript-privacy-${idx++}`, role: 'system', text: '', timestamp: 0, privacyCard })
    } else if (t === 'compact') {
      const details = item.details && typeof item.details === 'object' && !Array.isArray(item.details)
        ? item.details as Record<string, unknown>
        : undefined
      messages.push({
        id: `transcript-compact-${idx++}`,
        role: 'assistant',
        text: '',
        timestamp: 0,
        compaction: {
          reason: item.reason ?? 'threshold',
          summary: item.summary ?? '',
          tokensBefore: item.tokens_before ?? 0,
          tokensAfter: item.tokens_after ?? 0,
          messagesBefore: item.messages_before ?? 0,
          messagesAfter: item.messages_after ?? 0,
          method: typeof details?.method === 'string' ? details.method : undefined,
          remoteBlobBytes: typeof details?.remote_blob_bytes === 'number' ? details.remote_blob_bytes : undefined,
          fallbackReason: typeof details?.fallback_reason === 'string' ? details.fallback_reason : undefined,
        },
      })
    }
    // stats, tool_result, system, extension, marker — skipped
  }

  return messages
}

function buildAssistantContent(
  persisted: RawAssistantBlock[],
  toolResults: ReturnType<typeof collectToolResults>,
  modelSwitches: Map<string, ModelSwitchOutcome>,
): UIAssistantBlock[] {
  return persisted.map((block, contentIndex): UIAssistantBlock => {
    switch (block.type) {
      case 'thinking':
        return { type: 'thinking', contentIndex, text: block.text }
      case 'tool_call': {
        const result = toolResults.get(block.id)
        const args = toolArgsRecord(block.input) ?? {}
        return {
          type: 'tool_call',
          contentIndex,
          toolCall: {
            id: block.id,
            name: block.name,
            args,
            status: result ? (result.isError ? 'error' : 'done') : 'queued',
            result: result?.content,
            details: result?.details,
            modelSwitchOutcome: modelSwitches.get(block.id),
            previewCommand: inferPreviewCommand(block.name, args),
          },
        }
      }
      case 'text':
        return { type: 'text', contentIndex, text: block.text }
    }
  })
}

// ---------------------------------------------------------------------------
// Tool results
// ---------------------------------------------------------------------------

function collectToolResults(items: RawItem[]): Map<string, { content: string; isError: boolean; details?: unknown }> {
  const map = new Map<string, { content: string; isError: boolean; details?: unknown }>()
  for (const item of items) {
    if (item.type === 'tool_result' && item.tool_call_id) {
      map.set(item.tool_call_id, {
        content: typeof item.content === 'string' ? item.content : '',
        isError: item.is_error ?? false,
        details: item.details,
      })
    }
  }
  return map
}

function collectModelSwitchOutcomes(items: RawItem[], toolResults: ReturnType<typeof collectToolResults>): Map<string, ModelSwitchOutcome> {
  const outcomes = new Map<string, ModelSwitchOutcome>()
  let requested: { id: string; model: string; provider?: string } | undefined
  let pending: (NonNullable<typeof requested> & { turn?: unknown; failure?: ModelSwitchOutcome }) | undefined
  const settle = (outcome: ModelSwitchOutcome) => {
    if (pending) outcomes.set(pending.id, outcome)
    pending = undefined
  }
  for (const item of items) {
    if (item.type === 'assistant') {
      if (pending && item.model === pending.model && (!item.provider || item.provider === pending.provider)) {
        const result = { error: item.error_message, stop_reason: item.stop_reason }
        if (successfulModelResponse(result)) settle('started')
        else pending.failure = modelSwitchFailure(result)
      }
      const content = Array.isArray(item.content) ? item.content : item.content_blocks ?? []
      for (const block of content) {
        if (block.type !== 'tool_call' || block.name !== MODEL_SWITCH_TOOL) continue
        const result = toolResults.get(block.id)
        if (!result || result.isError) continue
        requested = { id: block.id, ...modelSwitchTarget(toolArgsRecord(block.input) ?? {}) }
        outcomes.set(block.id, 'unconfirmed')
      }
    } else if (requested && item.type === 'tool_result' && item.tool_call_id === requested.id) {
      settle(pending?.failure ?? 'unconfirmed')
      pending = requested
      requested = undefined
    } else if (pending && item.type === 'stats') {
      const data = item.data ?? {}
      if (item.kind === 'llm_call_started') {
        if (data.model !== pending.model) settle(pending.failure ?? 'unconfirmed')
        else pending = { ...pending, turn: data.turn, failure: undefined }
      } else if (item.kind === 'llm_call_completed' && pending.turn !== undefined && data.turn === pending.turn) {
        if (successfulModelResponse(data)) settle('started')
        else pending.failure = modelSwitchFailure(data)
      } else if (item.kind === 'run_finished') {
        settle(pending.failure ?? 'unconfirmed')
      }
    }
  }
  settle(pending?.failure ?? 'unconfirmed')
  return outcomes
}

/** Re-derive previewCommand from tool name + args (mirrors engine preview_command logic). */
function inferPreviewCommand(name: string, args: Record<string, unknown>): string | undefined {
  const n = name.toLowerCase()
  if (n === 'bash') {
    const cmd = args.command as string | undefined
    return cmd || undefined
  }
  if (n === 'read') {
    const path = args.path as string | undefined
    if (!path) return undefined
    const offset = args.offset as number | undefined
    const limit = args.limit as number | undefined
    if (offset || limit) return `read ${path} [${offset ?? 1}:${(offset ?? 1) + (limit ?? 0) - 1}]`
    return `read ${path}`
  }
  if (n === 'write') {
    const path = args.path as string | undefined
    return path ? `write ${path}` : undefined
  }
  if (n === 'edit') {
    const path = args.path as string | undefined
    const edits = args.edits as unknown[] | undefined
    const count = edits?.length ?? 1
    return path ? `edit ${path} (${count} replacement(s))` : undefined
  }
  return undefined
}
