import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRunController, type RunDeps } from '../../../src/term/host/run.js'
import type { ReplState } from '../../../src/term/host/state.js'
import { createInitialState } from '../../../src/term/app/run/state.js'
import { ConversationTail } from '../../../src/term/app/remote/conversation.js'
import { RunOwnership } from '../../../src/term/app/run/run-ownership.js'
import { liveProgressFrom } from '../../../src/term/app/progress/step-tray.js'
import { createSpinnerState } from '../../../src/term/widgets/spinner.js'
import { createAdSlotState } from '../../../src/term/viewmodel/ad-slot.js'
import { blocksToLines, buildOutputBlocks } from '../../../src/term/viewmodel/index.js'
import type { QueryStream } from '../../../src/native/index.js'
import type { RunEvent } from '../../../src/native/contracts/query-event.js'
import type { OutputLine } from '../../../src/render/output.js'

function fakeStream(events: RunEvent[], sessionId = 'session-refusal'): QueryStream {
  return {
    sessionId,
    abort() {},
    async *[Symbol.asyncIterator]() {
      for (const event of events) yield event
    },
  } as unknown as QueryStream
}

const tempHomes: string[] = []
let prevEvotHome: string | undefined

afterEach(() => {
  if (prevEvotHome === undefined) delete process.env.EVOT_HOME
  else process.env.EVOT_HOME = prevEvotHome
  for (const dir of tempHomes.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function harness(queryImpl: () => Promise<QueryStream>) {
  prevEvotHome = process.env.EVOT_HOME
  const home = mkdtempSync(join(tmpdir(), 'evot-run-errors-'))
  tempHomes.push(home)
  process.env.EVOT_HOME = home
  const loggedLines: string[] = []
  const st = {
    destroyed: false,
    isLoading: false,
    sessionId: 'session-refusal',
    remoteEpoch: 0,
    runStartedAt: null,
    runTurnCount: 0,
    activePrompt: null,
    streamRef: null,
    streamMachine: null,
    spinnerTimer: null,
    spinnerState: createSpinnerState(),
    appState: createInitialState('claude-opus-5.5', '/tmp'),
    conversationTail: new ConversationTail(),
    liveSteps: [],
    progressTracker: liveProgressFrom([]),
    pendingModelHandoff: null,
    pendingEnqueue: null,
    pendingQueue: { entries: [], blocked: false },
    queueStartupTarget: null,
    composerRevision: 0,
    peerCommittedPromptKey: null,
    liveContentMaxHeight: 0,
    terminalBus: null,
    adSlot: createAdSlotState([], []),
    turnChanges: { begin: async () => {} },
    configInfo: null,
  } as unknown as ReplState

  const deps = {
    agent: { cwd: '/tmp', query: queryImpl },
    asks: { resolvePendingAsk: () => {} },
    backgroundTerminals: { beginRun: () => {}, foregroundCount: () => 0, blockingWaitCount: () => 0, runningCount: () => 0, stopTarget: () => null, isStopping: () => false, parkUntilBackground: () => {} },
    cloudCtl: { queryBlockedByCloudLogin: () => false, activeProviderIsCloud: () => true, syncCloudNow: async () => {}, handleCloudSessionRevoked: () => {} },
    cloudSessions: { schedulePush: () => {} },
    committer: { commitNotice: () => {} },
    gitInfo: { refresh: () => {} },
    idle: { syncBackgroundNow: () => {}, unfreezeTerminalTitle: () => {}, idleWaitTitle: () => undefined },
    manualCompaction: { active: false },
    privacyFeed: { lastBlocked: () => undefined },
    queueLifecycle: { begin: () => 1, started: () => {}, reconcile: () => {}, settled: () => {}, dispatchNext: () => {}, pause: () => {} },
    refreshConfigInfo: () => {},
    renderer: { termRows: 24, termCols: 100, requestRender: () => {} },
    rendererTrace: { bind: () => {} },
    runInteraction: { clear: () => {} },
    runOwnership: new RunOwnership(),
    runThinking: { reset: () => {}, observe: () => {} },
    screenLog: {
      bind: () => {},
      logLines: (lines: string[]) => { loggedLines.push(...lines) },
    },
    scrollback: {
      commitFlushResult: (flushed: { lines: OutputLine[] }) => {
        const blocks = buildOutputBlocks(flushed.lines, { columns: 100 })
        loggedLines.push(...blocksToLines(blocks))
      },
      commitPrivacyHappenings: () => {},
      commitRunFooter: () => {},
      commitStatusLine: () => {},
      commitSystem: (_id: string, text: string) => { loggedLines.push(text) },
    },
    sessionCtl: { invalidateResumeSessionCache: () => {} },
    sessionHook: { startSession: () => {}, runStarted: () => {}, runFinished: () => {}, runFailed: () => {}, settleRun: () => {} },
    sessionSync: { bindOrAbsorb: () => {}, absorbAfterInterrupt: () => {} },
    peerSync: { bind: () => {} },
    setTerminalTitle: () => {},
    shareNotices: { record: () => {} },
    suggest: { requestProductSuggestion: () => {} },
    suggestionContext: { begin: () => {}, observe: () => {}, fail: () => {}, hasAnswer: false },
    suggestions: { cancel: () => {}, cancelAutomatic: () => {}, credentialsChanged: () => {} },
    suggestionTaskWait: { sync: () => {} },
  } as unknown as RunDeps

  return { st, loggedLines, ctl: createRunController(st, deps) }
}

test('run refusal cards and recovery failures sync to Remote UI and log once', async () => {
  const refusal = "Provider ended the response with stop reason 'refusal' (safety filter / refusal)"
  const recovery = 'Refusal recovery failed: could not compact the context. Rephrase the request or remove the content that triggers the safety filter.'
  const h = harness(async () => fakeStream([
    { kind: 'run_started', payload: {} },
    { kind: 'turn_started', payload: {} },
    {
      kind: 'llm_call_completed',
      payload: { model: 'claude-opus-5.5', turn: 6, error: refusal, stop_reason: 'error', metrics: { duration_ms: 2900 } },
    },
    { kind: 'error', payload: { message: refusal } },
    { kind: 'error', payload: { message: recovery } },
    { kind: 'run_finished', payload: { turn_count: 1, duration_ms: 2925 } },
  ]))

  const ok = await h.ctl.runQuery('继续')
  expect(ok).toBe(false)
  expect(h.st.conversationTail.outcome).toBe('Run failed')
  expect(h.st.conversationTail.messages).toHaveLength(2)
  expect(h.st.conversationTail.messages[0]).toMatchObject({
    role: 'notice',
    blocks: [{ kind: 'tool', state: 'error' }],
  })
  expect(h.st.conversationTail.messages[0]?.text).toContain('Request refused by safety filter')
  expect(h.st.conversationTail.messages[1]).toEqual({
    role: 'notice',
    text: `✗ ${recovery}`,
    tone: 'error',
  })

  // Screen log receives the actionable recovery message once, not duplicated.
  const recoveryHits = h.loggedLines.filter(line => line.includes('Refusal recovery failed'))
  expect(recoveryHits).toHaveLength(1)
})

test('unexpected query errors sync to Remote UI with error tone', async () => {
  const h = harness(async () => {
    throw new Error('Native transport closed unexpectedly')
  })

  const ok = await h.ctl.runQuery('hello')
  expect(ok).toBe(false)
  expect(h.st.conversationTail.outcome).toBe('Run failed')
  expect(h.st.conversationTail.messages).toEqual([{
    role: 'notice',
    text: '✗ Native transport closed unexpectedly',
    tone: 'error',
  }])
})
