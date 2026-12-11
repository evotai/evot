/**
 * Pure adaptive text-drip queue for smooth streaming output, matching agy CLI's
 * `store/text_drip.go`.
 *
 * Bursty SSE chunks are paced across frames at valid UTF-16 code-point
 * boundaries (never splitting surrogate pairs), while `flush()` drains the
 * entire backlog synchronously before any tool call, phase change, or turn end
 * so boundary latency stays zero.
 */

const MIN_CHUNK_CHARS = 8
const TARGET_DRAIN_TICKS = 6

/** Advance `limit` code units without splitting a UTF-16 surrogate pair. */
export function cutAtCodePointBoundary(text: string, limit: number): number {
  if (limit >= text.length) return text.length
  if (limit <= 0) return 0
  const code = text.charCodeAt(limit - 1)
  // High surrogate (0xD800..0xDBFF) followed by low surrogate: include the pair.
  if (code >= 0xd800 && code <= 0xdbff && limit < text.length) {
    return limit + 1
  }
  return limit
}

export class TextDripBuffer {
  private pending = ''

  get hasPending(): boolean {
    return this.pending.length > 0
  }

  get pendingLength(): number {
    return this.pending.length
  }

  enqueue(chunk: string): void {
    if (!chunk) return
    this.pending += chunk
  }

  /** Take the next adaptive slice (scales up smoothly under burst backlog). */
  takeChunk(): string {
    if (!this.pending) return ''
    const budget = Math.max(MIN_CHUNK_CHARS, Math.ceil(this.pending.length / TARGET_DRAIN_TICKS))
    let cut = cutAtCodePointBoundary(this.pending, budget)
    // Prefer ending on whitespace/newline within a few chars so words don't flicker mid-letter.
    if (cut < this.pending.length) {
      const lookahead = Math.min(this.pending.length, cut + 6)
      for (let i = cut; i < lookahead; i++) {
        const ch = this.pending[i]
        if (ch === ' ' || ch === '\n') {
          cut = i + 1
          break
        }
      }
    }
    const out = this.pending.slice(0, cut)
    this.pending = this.pending.slice(cut)
    return out
  }

  /** Synchronously drain every remaining buffered character (used on boundaries). */
  flush(): string {
    if (!this.pending) return ''
    const out = this.pending
    this.pending = ''
    return out
  }

  clear(): void {
    this.pending = ''
  }
}

export interface DripScheduler {
  enqueue(chunk: string): void
  flush(): void
  dispose(): void
}

/** Timer-driven wrapper that emits paced slices into `emit` every `intervalMs`. */
export function createDripScheduler(
  emit: (chunk: string) => void,
  intervalMs = 20,
): DripScheduler {
  const buffer = new TextDripBuffer()
  let timer: ReturnType<typeof setInterval> | null = null

  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  const pump = () => {
    const piece = buffer.takeChunk()
    if (piece) emit(piece)
    if (!buffer.hasPending) stopTimer()
  }

  return {
    enqueue(chunk: string) {
      if (!chunk) return
      buffer.enqueue(chunk)
      if (buffer.pendingLength <= MIN_CHUNK_CHARS && timer === null) {
        pump()
        return
      }
      if (timer === null) {
        pump()
        if (buffer.hasPending) timer = setInterval(pump, intervalMs)
      }
    },
    flush() {
      stopTimer()
      const rest = buffer.flush()
      if (rest) emit(rest)
    },
    dispose() {
      stopTimer()
      buffer.clear()
    },
  }
}
