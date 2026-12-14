/**
 * Local-only peer session protocol shared between sibling TUI windows on the
 * same machine over the 0700 Unix socket directory.
 *
 * Unlike `/state` and `/action` (which serve paired Remote phones through the
 * gateway relay), `/peer-session` and `/peer-action` are strictly local to
 * this user's own evot processes (rejecting `origin` and `x-evot-relay`).
 * They let any window opened on the same session mirror live streaming output,
 * spinner phase, and queued prompts in real time — and steer, queue, or stop
 * the active run instead of starting a colliding second run.
 */

import type { StepItem, UIAssistantBlock } from '../../render/message-types.js'
import type { RemoteImage } from './protocol.js'

export interface PeerPrompt {
  id: number
  text: string
  timestamp: number
}

export type PeerSpinnerPhase =
  | 'preparing'
  | 'waiting'
  | 'quota_waiting'
  | 'outage_waiting'
  | 'retrying'
  | 'thinking'
  | 'responding'
  | 'executing'
  | 'awaiting_background'

export interface PeerSpinnerSnapshot {
  frame: number
  phase: PeerSpinnerPhase
  phaseStartedAt: number
  lastTokenAt: number | null
  streaming: boolean
  toolName: string | null
  waitRetryAt: number | null
  retryError?: string
  recoveryStartedAt?: number
  retryAttempt: number | null
  retryMaxAttempts: number | null
  tokenCount: number
  streamStartedAt: number | null
}

export interface PeerSpinnerStats {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

export interface PeerSuggestionSnapshot {
  updatedAt: number
  candidates: string[]
  index: number
}

export interface PeerSessionSnapshot {
  terminal: string
  sessionId: string
  busy: boolean
  generation: number
  activePrompt: PeerPrompt | null
  partialContent: UIAssistantBlock[]
  streaming: boolean
  spinner: PeerSpinnerSnapshot | null
  spinnerStats?: PeerSpinnerStats
  queuedLabels?: string[]
  /** Active step checklist mirrored while the peer window is running. */
  steps?: StepItem[]
  /** Empty-composer placeholder suggestion so sibling windows stay aligned. */
  suggestion?: PeerSuggestionSnapshot
}

export type PeerSessionAction =
  | { kind: 'steer' | 'queue'; sessionId: string; generation: number; text: string; images?: RemoteImage[] }
  | { kind: 'stop'; sessionId: string; generation: number }

export interface PeerSessionHandler {
  snapshot(): PeerSessionSnapshot
  act(action: PeerSessionAction): void
}

const VALID_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])

function parsePeerImages(value: unknown): RemoteImage[] | undefined | null {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 4) return null
  const out: RemoteImage[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') return null
    const { mimeType, data } = item as Record<string, unknown>
    if (typeof mimeType !== 'string' || !VALID_IMAGE_MIMES.has(mimeType) || typeof data !== 'string' || !data) {
      return null
    }
    out.push({ mimeType: mimeType as RemoteImage['mimeType'], data })
  }
  return out
}

export function parsePeerSessionAction(value: unknown): PeerSessionAction | null {
  if (!value || typeof value !== 'object') return null
  const { kind, sessionId, generation, text, images } = value as Record<string, unknown>
  if (typeof sessionId !== 'string' || !sessionId) return null
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) return null
  if (kind === 'stop') {
    return { kind: 'stop', sessionId, generation }
  }
  if (kind === 'steer' || kind === 'queue') {
    const parsedImages = parsePeerImages(images)
    if (parsedImages === null) return null
    if (typeof text !== 'string') return null
    if (!text.trim() && (!parsedImages || parsedImages.length === 0)) return null
    return {
      kind,
      sessionId,
      generation,
      text,
      ...(parsedImages?.length ? { images: parsedImages } : {}),
    }
  }
  return null
}
