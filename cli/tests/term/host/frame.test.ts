import { expect, test } from 'bun:test'
import stripAnsi from 'strip-ansi'
import { PendingQueue, currentQueueTarget } from '../../../src/term/app/queue/pending-queue.js'
import { resolveRunInteraction } from '../../../src/term/app/run/run-interaction.js'
import { createFrameController, type FrameDeps } from '../../../src/term/host/frame.js'
import { createReplState } from '../../../src/term/host/state.js'
import { TermRenderer, type RendererDiagnostic } from '../../../src/term/screen/renderer.js'
import { createSpinnerState } from '../../../src/term/widgets/spinner.js'
import { HistoryRenderCache } from '../../../src/term/viewmodel/history-cache.js'
import { BannerCache } from '../../../src/term/widgets/banner-cache.js'
import { SELECTOR_OWNER } from '../../../src/ui/selector-identity.js'
import { createSelectorState } from '../../../src/ui/selector.js'
import { draft } from '../../helpers/prompt-queue.js'
import { ScreenHarness } from '../../helpers/screen.js'

test('dashboard discovery cannot move a reader by removing and restoring the historical banner section', async () => {
  const screen = new ScreenHarness(135, 39)
  const events: RendererDiagnostic[] = []
  const renderer = new TermRenderer({ stdout: screen.stdout, onDiagnostic: e => events.push(e) })
  const st = createReplState('test', '/tmp')
  const compactLines = Array.from({ length: 1200 }, (_, i) => ({ id: `h${i}`, kind: 'system', text: `history ${i}` }))
  const server = { address: 'http://localhost:8080', port: 8080, owned: true, channels: [], startedAt: 0, envFile: '' }
  st.serverState = server
  const empty = () => undefined
  const frames = createFrameController(st, {
    taskIdentity: { signedIn: false },
    renderer, compactLines, compactHistoryCache: new HistoryRenderCache(),
    bannerCache: new BannerCache('/tmp', [], () => ({ skills: { units: [], total: 0 }, contextFiles: [] })),
    agent: { cwd: '/tmp', model: 'test' }, appVersion: 'test', activity: { current: empty },
    commandWindow: { commandWindowMounted: () => false }, adSlotWakeup: { replace: empty },
    suggestions: { reconcile: empty, completing: empty, text: empty, position: empty, replacing: empty, feedback: empty, isExplicit: empty },
    suggestionTicker: { sync: empty }, suggest: { suggestionInventory: empty }, gitInfo: { getBranch: empty },
    backgroundTerminals: { runningCount: () => 0 }, runInteraction: { snapshot: resolveRunInteraction },
    runInteractionInput: () => ({ active: false, owner: null }),
  } as unknown as FrameDeps)
  renderer.init()
  renderer.setRenderCallback(frames.buildFrame)
  const paint = async () => { renderer.requestRender(); await Bun.sleep(30); await screen.settle() }
  try {
    await paint()
    screen.terminal.scrollToLine(60)
    const reading = screen.viewport()
    for (const status of [null, server, null, server]) {
      st.serverState = status
      await paint()
      expect(events.filter(e => e.kind === 'full_redraw')).toEqual([])
      expect(screen.terminal.buffer.active.viewportY).toBe(60)
      expect(screen.viewport()).toEqual(reading)
    }
    // A new screen gets current discovery data, not the old frozen snapshot.
    st.serverState = null
    renderer.clearScreen()
    compactLines.length = 0
    await paint()
    expect(screen.viewport().join('\n')).not.toContain('Dashboard')
    st.serverState = server
    await paint()
    expect(screen.viewport().join('\n')).toContain('Dashboard')
  } finally {
    renderer.destroy(); await screen.settle(); screen.terminal.dispose()
  }
})

test('queued messages sit below the step tray right above the composer without duplicate hints', () => {
  const st = createReplState('test', '/tmp')
  st.isLoading = true
  st.liveSteps = [
    { title: 'Check baseline', status: 'done' },
    { title: 'Run A/B S3 benchmarks', status: 'in_progress' },
  ]
  const queue = new PendingQueue(st.pendingQueue)
  const target = currentQueueTarget(st)
  queue.begin(target)
  queue.accept({
    target,
    queue: 'steering',
    text: '这台机器上还有其他的在占cpu，你要注意',
    expandedText: '这台机器上还有其他的在占cpu，你要注意',
    snapshot: draft('这台机器上还有其他的在占cpu，你要注意'),
  })

  const empty = () => undefined
  const spinner = createSpinnerState('executing', 'bash')
  const frames = createFrameController(st, {
    taskIdentity: { signedIn: false },
    renderer: { termCols: 90, termRows: 30, frameStartsInScrollback: false, invalidateScrollback: empty, requestRender: empty },
    compactLines: [], compactHistoryCache: new HistoryRenderCache(),
    expandedLines: [], expandedHistoryCache: new HistoryRenderCache(),
    bannerCache: new BannerCache('/tmp', [], () => ({ skills: { units: [], total: 0 }, contextFiles: [] })),
    agent: { cwd: '/tmp', model: 'test' }, appVersion: 'test',
    activity: { current: () => ({ kind: 'spinner', state: spinner, options: {} }) },
    commandWindow: { commandWindowMounted: () => false }, adSlotWakeup: { replace: empty },
    suggestions: { reconcile: empty, completing: empty, text: empty, position: empty, replacing: empty, feedback: empty, isExplicit: empty },
    suggestionTicker: { sync: empty }, suggest: { suggestionInventory: empty }, gitInfo: { getBranch: empty },
    backgroundTerminals: { runningCount: () => 0 }, runInteraction: { snapshot: resolveRunInteraction },
    runInteractionInput: () => ({ active: true, owner: 'run' }),
  } as unknown as FrameDeps)

  const lines = frames.buildFrame().lines.map(l => stripAnsi(l))
  const stepIdx = lines.findIndex(l => l.includes('Run A/B S3 benchmarks'))
  const msgIdx = lines.findIndex(l => l.includes('▸ 这台机器上还有其他的在占cpu，你要注意'))
  const statusIdx = lines.findIndex(l => l.includes('└ Sending to agent...'))
  const topRuleIdx = lines.findIndex((l, i) => i > statusIdx && /^─+$/.test(l))
  const hintCount = lines.filter(l => l.includes('esc pull back · ctrl+g manage')).length

  expect(stepIdx).toBeGreaterThan(-1)
  expect(msgIdx).toBe(stepIdx + 1)
  expect(statusIdx).toBe(msgIdx + 1)
  expect(topRuleIdx).toBe(statusIdx + 1)
  expect(hintCount).toBe(1)

  // Opening the queue manager selector suppresses the duplicate inline block.
  st.overlay = {
    kind: 'selector',
    state: { ...createSelectorState('Prompt queue', [{ label: '#1 test' }]), owner: SELECTOR_OWNER.queue },
  }
  const selectorLines = frames.buildFrame().lines.map(l => stripAnsi(l))
  expect(selectorLines.some(l => l.includes('Sending to agent...'))).toBe(false)
})
