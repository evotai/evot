import { expect, test } from 'bun:test'
import { createSlashController, type SlashDeps } from '../../../src/term/host/slash.js'
import type { ReplState } from '../../../src/term/host/state.js'
import type { ForkedAgent } from '../../../src/native/index.js'
import type { QueryEvent } from '../../../src/native/contracts/query-event.js'
import { createInitialState } from '../../../src/term/app/run/state.js'
import { createPendingQueueState } from '../../../src/term/app/queue/pending-queue.js'
import { queueFixture } from '../../helpers/prompt-queue.js'

function event(kind: 'run_finished' | 'error'): QueryEvent {
  return { event_id: 'e', run_id: 'r', session_id: 'fork-session', created_at: '', turn: 0, kind,
    payload: kind === 'error' ? { message: 'fixture error' }
      : { text: '', usage: { input: 0, output: 0 }, turn_count: 1, duration_ms: 1, transcript_count: 0 } }
}

function harness(events: QueryEvent[] = [event('run_finished')]) {
  const native = queueFixture(events), outcomes: boolean[] = [], targets: unknown[] = [], notices: string[] = []
  const queries: unknown[][] = []
  const fork = { query: async (...args: unknown[]) => { queries.push(args); return native.stream } } as unknown as ForkedAgent
  const st = { sessionId: 'main-session', logMode: fork, logDiscardTarget: fork,
    appState: createInitialState('model', '/tmp'), pendingQueue: createPendingQueueState(), queueDispatchId: null,
    composerRevision: 0, destroyed: false, isLoading: false } as ReplState
  let generation = 0
  const deps = {
    cloudCtl: { queryBlockedByCloudLogin: () => false, activeProviderIsCloud: () => false },
    runCtl: { beginRun: () => ++generation, ownsRun: current => current === generation, startSpinner: () => {}, stopSpinner: () => {} },
    runThinking: { reset: () => {}, observe: () => {} },
    queueEdit: { entries: () => [], refresh: () => {} },
    queueLifecycle: { begin: target => { targets.push(target); return 1 }, started: () => {},
      reconcile: () => {}, settled: (_stream, _chain, success) => { outcomes.push(success) }, dispatchNext: () => {} },
    renderer: { termRows: 24, requestRender: () => {} },
    suggestionContext: { observe: () => {} }, suggestions: { cancel: () => {} }, suggest: { requestProductSuggestion: () => {} },
    scrollback: { commitUserMessage: () => {}, commitRunFooter: () => {}, commitLines: () => {}, commitFlushResult: () => {},
      commitSystem: (_id, message) => { notices.push(message) } },
  } as unknown as SlashDeps
  return { ctl: createSlashController(st, deps), st, native, fork, outcomes, targets, queries, notices, deps }
}

function shareHarness() {
  const h = harness()
  const calls: string[] = []
  h.deps.scrollback.commitLocalNotice = (_id, text) => { h.notices.push(text) }
  Object.assign(h.deps, {
    backgroundTerminals: { guardSessionSwitch: () => false },
    shareNotices: { flush: async () => { calls.push('flush') } },
    cloudSessions: {
      withShareChange: async (sid: string, change: () => Promise<void>) => { calls.push(sid); await change() },
      acknowledge: () => calls.push('ack'), forget: () => calls.push('forget'),
    },
    sessionCtl: { invalidateResumeSessionCache() {}, refreshForkTrail: async () => [] },
    agent: {
      cloudShareSession: async (sid: string, mode: string) => {
        calls.push(`${sid}:${mode}`)
        return { kind: 'synced', cloud: { visibility: 'private', team: mode === 'team', team_name: 'Engineering', team_url: 'https://evot.ai/team/example' } }
      },
      cloudUnshareSession: async (sid: string) => { calls.push(`${sid}:off`) },
    },
  })
  return { ...h, calls }
}

test('/share team shares only the current session and can be made private or removed', async () => {
  const h = shareHarness()
  const pending = h.ctl.handleSlashInput('/share team')
  expect(h.st.foregroundCommand).toBe('share')
  await pending
  expect(h.calls).toEqual(['main-session', 'flush', 'main-session:team', 'ack'])
  expect(h.notices[0]).toContain('future updates')
  expect(h.notices.at(-1)).toContain('Engineering · https://evot.ai/team/example')
  expect(h.st.foregroundCommand).toBeNull()
  expect(h.st.isLoading).toBe(false)
  await h.ctl.handleSlashInput('/share private')
  expect(h.calls.slice(-2)).toEqual(['main-session:private', 'ack'])
  expect(h.notices.at(-1)).not.toContain('https://')
  await h.ctl.handleSlashInput('/share off')
  expect(h.calls.slice(-2)).toEqual(['main-session:off', 'forget'])
  expect(h.notices.at(-1)).toContain('local copy kept')
})

test('/share requires an explicit supported mode and an idle, active session', async () => {
  const h = shareHarness()
  for (const text of ['/share', '/share public', '/share team other']) await h.ctl.handleSlashInput(text)
  expect(h.notices.every(text => text.includes('Usage:'))).toBe(true)
  h.st.isLoading = true
  await h.ctl.handleSlashInput('/share team')
  h.st.isLoading = false
  h.st.sessionId = null
  await h.ctl.handleSlashInput('/share team')
  expect(h.calls).toEqual([])
})

test('/share team never substitutes a public URL or retries a blocked upload', async () => {
  const h = shareHarness()
  h.deps.agent.cloudShareSession = async () => ({ kind: 'synced', pushed: 1,
    cloud: { visibility: 'public', synced_seq: 1, synced_at: 't', public_url: 'https://example.org/public' } })
  await h.ctl.handleSlashInput('/share team')
  expect(h.notices.at(-1)).toContain('did not confirm team access')
  expect(h.notices.join('')).not.toContain('https://')
  const cards: string[] = []
  h.deps.scrollback.commitLines = lines => { cards.push(...lines.map(line => line.text)) }
  h.deps.agent.cloudShareSession = async () => { throw Error('privacy blocked this share: it contains PRIVATE_KEY. Nothing was sent') }
  await h.ctl.handleSlashInput('/share team')
  expect(cards.join('')).toContain('PRIVATE_KEY')
  expect(h.st.isLoading).toBe(false)
  expect(h.st.foregroundCommand).toBeNull()
})

test('/tasks opens the Tasks panel even while streaming', async () => {
  const h = harness()
  const opened: boolean[] = []
  Object.assign(h.deps, {
    backgroundTerminals: {
      guardSessionSwitch: () => false,
      openTasksPanel: (fromSlash: boolean) => opened.push(fromSlash),
    },
  })
  h.st.isLoading = true
  await h.ctl.handleSlashInput('/tasks')
  expect(opened).toEqual([true])
  expect(h.st.isLoading).toBe(true)
})

test('/log shows current session diagnostics, never an old path or a log query', async () => {
  const h = harness()
  Object.assign(h.deps, {
    backgroundTerminals: { guardSessionSwitch: () => false },
    rendererTrace: { filePath: '/tmp/run' },
    renderDiagnostics: { summary: () => '  Render: x' },
  })
  h.st.isLoading = true
  await h.ctl.handleSlashInput('/log')
  expect(h.notices[0]).toEndWith('main-session.screen.log\n  Renderer run: /tmp/run\n  Render: x')
  expect(h.st.isLoading).toBe(true)
  h.st.isLoading = false
  h.st.sessionId = null
  await h.ctl.handleSlashInput('/log')
  expect(h.notices[1]).toEndWith('logs (no active session)')
  await h.ctl.handleSlashInput('/log why')
  expect(h.notices[2]).toBe('  Usage: /log [shot]')
  expect(h.queries).toEqual([])
})

test('/log shot releases the foreground and resumes the queue after an empty history', async () => {
  const h = harness()
  let dispatched = false
  Object.assign(h.deps, {
    backgroundTerminals: { guardSessionSwitch: () => false },
    agent: { cwd: '/tmp' }, gitInfo: { getBranch: () => null }, compactLines: [],
    queueLifecycle: { dispatchNext: () => { dispatched = true } },
  })
  const shot = h.ctl.handleSlashInput('/log shot')
  expect(h.st.foregroundCommand).toBe('log-shot')
  await shot
  expect(h.notices[0]).toContain('No assistant markdown')
  expect(h.st.foregroundCommand).toBeNull()
  expect(h.st.isLoading).toBe(false)
  expect(dispatched).toBe(true)
})

test('running /model opens the picker and dispatches a spec without mutating the live agent', async () => {
  const h = harness()
  h.st.isLoading = true
  h.st.logMode = null
  const actions: string[] = []
  const source = { spec: 'one:old', provider: 'one', model: 'old' }
  const target = { spec: 'two:new', provider: 'two', model: 'new' }
  Object.assign(h.deps, {
    agent: { model: 'old', configInfo: () => ({ provider: 'one', availableModels: [source, target] }) },
    backgroundTerminals: { guardSessionSwitch: () => false },
    sessionCtl: { openModelSelector: () => { actions.push('picker') } },
  })
  Object.assign(h.deps.cloudCtl, { syncCloudNow: () => {} })
  Object.assign(h.deps.runCtl, { requestModelHandoff: (spec: string) => { actions.push(spec) } })
  await h.ctl.handleSlashInput('/model')
  await h.ctl.handleSlashInput('/model two:new')
  await h.ctl.handleSlashInput('/model n')
  expect(actions).toEqual(['picker', 'two:new', 'two:new'])
  expect(h.deps.agent.model).toBe('old')
  expect(h.st.sessionId).toBe('main-session')
})

test.each([false, true])('skill commands reconcile metadata even when output fails: %s', async fails => {
  const h = harness(), refreshed: string[] = []
  Object.assign(h.deps, {
    backgroundTerminals: { guardSessionSwitch: () => false },
    frames: { refreshBannerData: () => { refreshed.push('banner') } },
    replCommands: {
      agent: { skillsDirs: () => [] }, columns: () => 80, requestRender: () => {},
      commitLines: () => { if (fails) throw new Error('fixture output failure') },
    },
  })
  Object.assign(h.deps.cloudCtl, { noteOfficialSkillSync: () => { refreshed.push('skills') } })
  const run = h.ctl.handleSlashInput('/skill list')
  if (fails) await expect(run).rejects.toThrow('fixture output failure')
  else await run
  expect(refreshed).toEqual(['skills', 'banner'])
})

test('sandbox list mirrors fresh text without opening a selector; requests keep the guided flow', async () => {
  const h = harness(), actions: string[] = []
  Object.assign(h.deps, {
    backgroundTerminals: { guardSessionSwitch: () => false },
    sandboxList: { describe: async () => ({title:'Sandboxes', rows:[], note:'No machines'}), open: () => actions.push('selector') },
    startSandboxGuide: (text: string) => actions.push(text),
    replCommands: { requestRender() {} },
  })
  Object.assign(h.deps.scrollback, { commandOutput: () => ({
    commitLines: (lines: { text: string }[]) => actions.push(...lines.map(l => l.text)), requestRender() {},
  }) })
  await h.ctl.handleSlashInput('/sandbox list')
  await h.ctl.handleSlashInput('/sandbox create a dev box')
  await h.ctl.handleSlashInput('/sandbox')
  expect(actions).toEqual(['Sandboxes\nNo machines', '/sandbox create a dev box', 'selector'])
})
