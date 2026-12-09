import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { privateSocketDirectory, registerTerminal, type TerminalBus } from '../../../src/features/remote/discovery.js'
import type { PeerSessionAction, PeerSessionSnapshot } from '../../../src/features/remote/peer-session.js'
import type { RemoteHost } from '../../../src/features/remote/protocol.js'
import { PeerSessionSync } from '../../../src/term/app/session/peer-sync.js'
import { createSpinnerState } from '../../../src/term/widgets/spinner.js'

const homes: string[] = []
const buses: TerminalBus[] = []
const syncers: PeerSessionSync[] = []

const noopRemoteHost: RemoteHost = {
  snapshot: () => ({
    models: { active: 'm', effort: '', pending: null, revision: 'r', options: [] },
    sessionId: null,
    generation: 0,
    status: 'Ready',
    messages: [],
    live: '',
    input: null,
    canStop: false,
    ask: null,
  }),
  act: () => {},
}

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'evot-peer-sync-'))
  homes.push(home)
  return home
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(15)
  }
  throw new Error('Timed out waiting for condition')
}

afterEach(() => {
  for (const sync of syncers.splice(0)) sync.dispose()
  for (const bus of buses.splice(0)) bus.close()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describe('PeerSessionSync (real-time local multi-window sync)', () => {
  test('mirrors live prompt, streaming content, spinner, and completion across sibling windows', async () => {
    const home = makeHome()
    const sid = '01a1a11d-b2cc-7c71-aa68-c43c4346c6ea'
    const terminalA = '11111111-1111-4111-8111-111111111111'
    const terminalB = '22222222-2222-4222-8222-222222222222'

    let peerState: PeerSessionSnapshot = {
      terminal: terminalB,
      sessionId: sid,
      busy: false,
      generation: 1,
      activePrompt: null,
      partialContent: [],
      streaming: false,
      spinner: null,
    }
    const receivedActions: PeerSessionAction[] = []

    const busB = registerTerminal(
      home,
      noopRemoteHost,
      () => ({ workspace: 'w', session: sid, phase: peerState.busy ? 'working' : 'idle', title: 'test' }),
      terminalB,
      undefined,
      undefined,
      {
        snapshot: () => peerState,
        act: action => receivedActions.push(action),
      },
    )
    buses.push(busB)

    const updates: Array<{ live: PeerSessionSnapshot | null; finished: boolean }> = []
    const syncA = new PeerSessionSync({
      socketDir: () => privateSocketDirectory(home),
      selfTerminalId: () => terminalA,
      isLocalBusy: () => false,
      onUpdate: (live, finished) => updates.push({ live, finished }),
      idlePollMs: 40,
      activePollMs: 25,
    })
    syncers.push(syncA)
    syncA.bind(sid)

    // While Window B is idle, forwardPrompt reports not_busy so Window A runs locally.
    await syncA.pollNow()
    expect(syncA.hasPeers()).toBe(true)
    expect(await syncA.forwardPrompt('steer', 'hello')).toBe('not_busy')

    // Window B starts a task -> Window A immediately mirrors its prompt, streaming text, and spinner.
    const spinner = { ...createSpinnerState(), phase: 'responding' as const, streaming: true, tokenCount: 42 }
    peerState = {
      terminal: terminalB,
      sessionId: sid,
      busy: true,
      generation: 2,
      activePrompt: { id: 2, text: 'check xcode', timestamp: 1700000000000 },
      partialContent: [
        { type: 'thinking', contentIndex: 0, text: 'Checking installed tools.' },
        { type: 'text', contentIndex: 1, text: '正在检查 Xcode…' },
      ],
      streaming: true,
      spinner,
      spinnerStats: { inputTokens: 1200, outputTokens: 42 },
      queuedLabels: ['and check brew'],
    }

    await waitUntil(() => syncA.live?.busy === true)
    expect(syncA.live?.activePrompt?.text).toBe('check xcode')
    expect(syncA.live?.partialContent).toHaveLength(2)
    expect(syncA.live?.spinner?.phase).toBe('responding')
    expect(syncA.live?.queuedLabels).toEqual(['and check brew'])

    // Typing in Window A forwards steer/queue/stop to Window B instead of colliding.
    expect(await syncA.forwardPrompt('steer', 'keep it short')).toBe('forwarded')
    expect(await syncA.forwardPrompt('queue', 'also check git')).toBe('forwarded')
    expect(await syncA.interruptPeer()).toBe(true)
    expect(receivedActions).toEqual([
      { kind: 'steer', sessionId: sid, generation: 2, text: 'keep it short' },
      { kind: 'queue', sessionId: sid, generation: 2, text: 'also check git' },
      { kind: 'stop', sessionId: sid, generation: 2 },
    ])

    // When Window B finishes, Window A receives peerFinished=true so it flushes transcript.jsonl.
    peerState = {
      ...peerState,
      busy: false,
      activePrompt: null,
      partialContent: [],
      streaming: false,
      spinner: null,
    }
    await waitUntil(() => updates.some(u => u.finished && u.live === null))
    expect(syncA.live).toBeNull()
  })

  test('syncs empty-composer suggestions and candidate index across sibling windows without duplicate calls', async () => {
    const home = makeHome()
    const sid = '01a1a11d-b2cc-7c71-aa68-c43c4346c6ef'
    const terminalA = '55555555-5555-4555-8555-555555555555'
    const terminalB = '66666666-6666-4666-8666-666666666666'

    let peerSuggestion = {
      updatedAt: 1000,
      candidates: ['先帮我看看装没装 Xcode', '直接开始 git clone OpenScreens'],
      index: 0,
    }
    const busB = registerTerminal(
      home,
      noopRemoteHost,
      () => ({ workspace: 'w', session: sid, phase: 'idle', title: 'test' }),
      terminalB,
      undefined,
      undefined,
      {
        snapshot: () => ({
          terminal: terminalB,
          sessionId: sid,
          busy: false,
          generation: 1,
          activePrompt: null,
          partialContent: [],
          streaming: false,
          spinner: null,
          suggestion: peerSuggestion,
        }),
        act: () => {},
      },
    )
    buses.push(busB)

    const adopted: Array<{ updatedAt: number; candidates: string[]; index: number }> = []
    const syncA = new PeerSessionSync({
      socketDir: () => privateSocketDirectory(home),
      selfTerminalId: () => terminalA,
      isLocalBusy: () => false,
      onUpdate: () => {},
      onSuggestion: s => adopted.push(s),
      idlePollMs: 40,
      activePollMs: 25,
    })
    syncers.push(syncA)
    syncA.bind(sid)

    await waitUntil(() => adopted.length === 1)
    expect(adopted[0]).toEqual(peerSuggestion)

    // Cycling candidates in Window B updates index + updatedAt and propagates to Window A.
    peerSuggestion = { ...peerSuggestion, updatedAt: 2000, index: 1 }
    await waitUntil(() => adopted.length === 2)
    expect(adopted[1]!.index).toBe(1)
  })

  test('ignores busy peers on a different session and blocks relayed or browser-origin peer requests', async () => {
    const home = makeHome()
    const sidA = '01a1a11d-b2cc-7c71-aa68-c43c4346c6ea'
    const sidOther = '01a1a11d-b2cc-7c71-aa68-c43c4346c6ff'
    const terminalA = '33333333-3333-4333-8333-333333333333'
    const terminalOther = '44444444-4444-4444-8444-444444444444'

    const busOther = registerTerminal(
      home,
      noopRemoteHost,
      () => ({ workspace: 'w', session: sidOther, phase: 'working', title: 'other' }),
      terminalOther,
      undefined,
      undefined,
      {
        snapshot: () => ({
          terminal: terminalOther,
          sessionId: sidOther,
          busy: true,
          generation: 1,
          activePrompt: { id: 1, text: 'other session task', timestamp: Date.now() },
          partialContent: [],
          streaming: false,
          spinner: createSpinnerState(),
        }),
        act: () => {},
      },
    )
    buses.push(busOther)

    const sockPath = join(privateSocketDirectory(home), `${terminalOther}.sock`)
    const withOrigin = await fetch('http://localhost/peer-session', {
      unix: sockPath,
      headers: { origin: 'https://evil.example' },
    })
    expect(withOrigin.status).toBe(403)
    const withRelay = await fetch('http://localhost/peer-action', {
      unix: sockPath,
      method: 'POST',
      headers: { 'x-evot-relay': terminalA, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'stop', sessionId: sidOther, generation: 1 }),
    })
    expect(withRelay.status).toBe(403)

    const syncA = new PeerSessionSync({
      socketDir: () => privateSocketDirectory(home),
      selfTerminalId: () => terminalA,
      isLocalBusy: () => false,
      onUpdate: () => {},
      idlePollMs: 40,
      activePollMs: 25,
    })
    syncers.push(syncA)
    syncA.bind(sidA)
    await syncA.pollNow()
    expect(syncA.live).toBeNull()
    expect(syncA.hasPeers()).toBe(false)
  })
})
