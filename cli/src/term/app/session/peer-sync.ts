/**
 * Real-time peer session synchronization across local TUI windows.
 *
 * Sibling evot windows on the same machine already bind private Unix sockets
 * inside the 0700 socket directory. When two or more windows share a
 * `sessionId`, this controller:
 *   1. Discovers peers on the same `sessionId` and mirrors any busy peer's
 *      live prompt, streaming assistant content, tool cards, spinner phase,
 *      and queued prompts at interactive cadence (~100ms).
 *   2. Triggers a final `transcript.jsonl` catch-up the moment the peer
 *      finishes, so the transition from live streaming to committed scrollback
 *      is seamless with zero duplicate lines.
 *   3. Forwards prompts (`steer` / `queue`) and `stop` interrupts to the busy
 *      peer so the user can interact from any window without colliding runs.
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { validTerminal } from '../../../features/remote/discovery.js'
import type { PeerSessionAction, PeerSessionSnapshot, PeerSuggestionSnapshot } from '../../../features/remote/peer-session.js'
import type { RemoteImage } from '../../../features/remote/protocol.js'

const IDLE_POLL_MS = 400
const ACTIVE_POLL_MS = 100
const DISCOVERY_REFRESH_MS = 1200
const FETCH_TIMEOUT_MS = 800

export interface PeerSessionSyncOptions {
  /** Directory holding `<terminal-id>.sock` files, or `null` if unavailable. */
  socketDir: () => string | null
  /** This window's own terminal id, skipped during peer scans. */
  selfTerminalId: () => string | null
  /** True while this window owns a local run/compaction/log-fork. */
  isLocalBusy: () => boolean
  /**
   * Called whenever mirrored peer state changes.
   * `peerFinished` is true on the transition from a busy peer to idle/gone.
   */
  onUpdate: (live: PeerSessionSnapshot | null, peerFinished: boolean) => void
  /** Called whenever a sibling window on the same session publishes a newer placeholder suggestion. */
  onSuggestion?: (suggestion: PeerSuggestionSnapshot) => void
  idlePollMs?: number
  activePollMs?: number
}

function isPeerSnapshot(value: unknown): value is PeerSessionSnapshot {
  if (!value || typeof value !== 'object') return false
  const s = value as Record<string, unknown>
  return typeof s.terminal === 'string'
    && typeof s.sessionId === 'string'
    && typeof s.busy === 'boolean'
    && typeof s.generation === 'number'
    && Array.isArray(s.partialContent)
    && typeof s.streaming === 'boolean'
}

export class PeerSessionSync {
  private readonly socketDir: () => string | null
  private readonly selfTerminalId: () => string | null
  private readonly isLocalBusy: () => boolean
  private readonly onUpdate: (live: PeerSessionSnapshot | null, peerFinished: boolean) => void
  private readonly onSuggestion?: (suggestion: PeerSuggestionSnapshot) => void
  private readonly idlePollMs: number
  private readonly activePollMs: number

  private sessionId: string | null = null
  private activePeer: PeerSessionSnapshot | null = null
  private knownPeers = new Set<string>()
  private lastScanAt = 0
  private lastSuggestionAt = 0
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private polling = false
  private disposed = false

  constructor(options: PeerSessionSyncOptions) {
    this.socketDir = options.socketDir
    this.selfTerminalId = options.selfTerminalId
    this.isLocalBusy = options.isLocalBusy
    this.onUpdate = options.onUpdate
    this.onSuggestion = options.onSuggestion
    this.idlePollMs = options.idlePollMs ?? IDLE_POLL_MS
    this.activePollMs = options.activePollMs ?? ACTIVE_POLL_MS
  }

  get live(): PeerSessionSnapshot | null {
    return this.activePeer
  }

  /** True when at least one sibling window has been observed on this session. */
  hasPeers(): boolean {
    return this.activePeer !== null || this.knownPeers.size > 0
  }

  bind(sessionId: string): void {
    if (this.disposed) return
    if (this.sessionId === sessionId) return
    this.unbind()
    this.sessionId = sessionId
    this.lastScanAt = 0
    this.schedule(0)
  }

  unbind(): void {
    const hadPeer = this.activePeer !== null
    this.sessionId = null
    this.activePeer = null
    this.knownPeers.clear()
    this.lastScanAt = 0
    this.lastSuggestionAt = 0
    this.clearTimer()
    if (hadPeer) this.onUpdate(null, false)
  }

  dispose(): void {
    this.disposed = true
    this.unbind()
  }

  /**
   * If a peer on the bound session is currently busy (either already mirrored
   * or discovered by a fast probe across known peers), forward a `steer` or
   * `queue` action to it so the two windows never start colliding runs.
   */
  async forwardPrompt(
    mode: 'steer' | 'queue',
    text: string,
    images?: RemoteImage[],
  ): Promise<'forwarded' | 'not_busy'> {
    if (this.disposed || !this.sessionId) return 'not_busy'
    const busy = await this.findBusyPeer(this.sessionId)
    if (!busy) return 'not_busy'
    const ok = await this.sendAction(busy.terminal, {
      kind: mode,
      sessionId: this.sessionId,
      generation: busy.generation,
      text,
      ...(images?.length ? { images } : {}),
    })
    if (ok) {
      this.schedule(0)
      return 'forwarded'
    }
    // Peer may have just finished between probe and POST.
    await this.pollOnce()
    return 'not_busy'
  }

  /** Send a `stop` interrupt to the currently mirrored busy peer. */
  async interruptPeer(): Promise<boolean> {
    const peer = this.activePeer
    if (this.disposed || !this.sessionId || !peer) return false
    const ok = await this.sendAction(peer.terminal, {
      kind: 'stop',
      sessionId: this.sessionId,
      generation: peer.generation,
    })
    if (ok) this.schedule(0)
    return ok
  }

  /** Force an immediate poll tick (useful in tests and after session transitions). */
  async pollNow(): Promise<PeerSessionSnapshot | null> {
    await this.pollOnce()
    return this.activePeer
  }

  private clearTimer(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
  }

  private schedule(delayMs: number): void {
    if (this.disposed || !this.sessionId) return
    this.clearTimer()
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      void this.pollOnce().finally(() => {
        if (!this.disposed && this.sessionId) {
          this.schedule(this.activePeer ? this.activePollMs : this.idlePollMs)
        }
      })
    }, delayMs)
    this.pollTimer.unref?.()
  }

  private async pollOnce(): Promise<void> {
    if (this.disposed || !this.sessionId || this.polling) return
    const targetSession = this.sessionId
    if (this.isLocalBusy()) {
      if (this.activePeer) {
        this.activePeer = null
        this.onUpdate(null, false)
      }
      return
    }
    this.polling = true
    try {
      const dir = this.socketDir()
      if (!dir) return

      // If we already follow a busy peer, talk directly to it first at 100ms cadence.
      if (this.activePeer) {
        const next = await this.fetchPeerSnapshot(dir, this.activePeer.terminal)
        if (this.disposed || this.sessionId !== targetSession || this.isLocalBusy()) return
        if (next && next.sessionId === targetSession && next.busy) {
          this.activePeer = next
          this.knownPeers.add(next.terminal)
          this.onUpdate(next, false)
          return
        }
        // Peer finished, switched sessions, or exited.
        if (next && next.sessionId === targetSession) {
          this.knownPeers.add(next.terminal)
          this.maybeAdoptSuggestion(next.suggestion)
        } else {
          this.knownPeers.delete(this.activePeer.terminal)
        }
        this.activePeer = null
        this.onUpdate(null, true)
        return
      }

      const busy = await this.scanForBusyPeer(dir, targetSession)
      if (this.disposed || this.sessionId !== targetSession || this.isLocalBusy()) return
      if (busy) {
        this.activePeer = busy
        this.onUpdate(busy, false)
      }
    } finally {
      this.polling = false
    }
  }

  private async findBusyPeer(targetSession: string): Promise<PeerSessionSnapshot | null> {
    const dir = this.socketDir()
    if (!dir) return null
    if (this.activePeer && this.activePeer.sessionId === targetSession) {
      const fresh = await this.fetchPeerSnapshot(dir, this.activePeer.terminal)
      if (fresh && fresh.sessionId === targetSession && fresh.busy) {
        this.activePeer = fresh
        return fresh
      }
      this.activePeer = null
      this.onUpdate(null, true)
    }
    if (this.knownPeers.size === 0) return null
    const checks = await Promise.all(
      [...this.knownPeers].map(id => this.fetchPeerSnapshot(dir, id)),
    )
    for (const snap of checks) {
      if (snap && snap.sessionId === targetSession && snap.busy) {
        this.activePeer = snap
        this.onUpdate(snap, false)
        return snap
      }
    }
    return null
  }

  private async scanForBusyPeer(dir: string, targetSession: string): Promise<PeerSessionSnapshot | null> {
    const now = Date.now()
    const self = this.selfTerminalId()
    let terminals: string[]
    if (now - this.lastScanAt >= DISCOVERY_REFRESH_MS || this.knownPeers.size === 0) {
      this.lastScanAt = now
      terminals = await this.listPeerTerminals(dir, self)
    } else {
      terminals = [...this.knownPeers].filter(id => id !== self)
    }
    if (terminals.length === 0) return null

    const nextKnown = new Set<string>()
    let busyPeer: PeerSessionSnapshot | null = null
    let newestSuggestion: PeerSuggestionSnapshot | undefined
    await Promise.all(
      terminals.map(async terminal => {
        const snap = await this.fetchPeerSnapshot(dir, terminal)
        if (!snap || snap.sessionId !== targetSession) return
        nextKnown.add(terminal)
        if (snap.busy && !busyPeer) busyPeer = snap
        if (!snap.busy && snap.suggestion && (!newestSuggestion || snap.suggestion.updatedAt > newestSuggestion.updatedAt)) {
          newestSuggestion = snap.suggestion
        }
      }),
    )
    this.knownPeers = nextKnown
    if (!busyPeer && newestSuggestion) this.maybeAdoptSuggestion(newestSuggestion)
    return busyPeer
  }

  private maybeAdoptSuggestion(suggestion: PeerSuggestionSnapshot | undefined): void {
    if (!suggestion || !this.onSuggestion) return
    if (suggestion.updatedAt <= this.lastSuggestionAt) return
    if (!Array.isArray(suggestion.candidates) || suggestion.candidates.length === 0) return
    this.lastSuggestionAt = suggestion.updatedAt
    this.onSuggestion(suggestion)
  }

  private async listPeerTerminals(dir: string, self: string | null): Promise<string[]> {
    try {
      const files = await readdir(dir, { withFileTypes: true })
      const out: string[] = []
      for (const file of files) {
        if (!file.isSocket() || !file.name.endsWith('.sock')) continue
        const id = file.name.slice(0, -5)
        if (id !== self && validTerminal(id)) out.push(id)
      }
      return out
    } catch {
      return []
    }
  }

  private async fetchPeerSnapshot(dir: string, terminal: string): Promise<PeerSessionSnapshot | null> {
    try {
      const response = await fetch('http://localhost/peer-session', {
        unix: join(dir, `${terminal}.sock`),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!response.ok) return null
      const data: unknown = await response.json()
      return isPeerSnapshot(data) ? data : null
    } catch {
      return null
    }
  }

  private async sendAction(terminal: string, action: PeerSessionAction): Promise<boolean> {
    const dir = this.socketDir()
    if (!dir) return false
    try {
      const response = await fetch('http://localhost/peer-action', {
        unix: join(dir, `${terminal}.sock`),
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(action),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      return response.status === 204
    } catch {
      return false
    }
  }
}
