import { test, expect } from 'bun:test'
import { Committer, MAX_HISTORY_LINES } from '../../../src/term/screen/committer.js'
import { TermRenderer, type RendererDiagnostic, type RendererTraceEntry } from '../../../src/term/screen/renderer.js'
import { createFrameController, type FrameDeps } from '../../../src/term/host/frame.js'
import { createReplState } from '../../../src/term/host/state.js'
import { resolveRunInteraction } from '../../../src/term/app/run/run-interaction.js'
import { HistoryRenderCache } from '../../../src/term/viewmodel/history-cache.js'
import { BannerCache } from '../../../src/term/widgets/banner-cache.js'
import type { OutputLine } from '../../../src/render/output.js'
import { ScreenHarness } from '../../helpers/screen.js'

function harness(expanded = false) {
  const compactLines: OutputLine[] = []
  const expandedLines: OutputLine[] = []
  let invalidations = 0
  const committer = new Committer({
    compactLines, expandedLines, isExpanded: () => expanded, columns: () => 80,
    logLines() {}, requestRender() {}, invalidateHistory() { invalidations++ },
  })
  return { committer, compactLines, expandedLines, invalidations: () => invalidations }
}

function rows(prefix: string, count: number): OutputLine[] {
  return Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i}`, kind: 'tool_result' as const, text: `${prefix} ${i}` }))
}

test('history past the bound drops its oldest rows behind one notice and rebuilds the cache', () => {
  const { committer, compactLines, expandedLines, invalidations } = harness()
  committer.commit(rows('a', MAX_HISTORY_LINES))
  expect(compactLines).toHaveLength(MAX_HISTORY_LINES)
  expect(invalidations()).toBe(0)

  committer.commit(rows('b', 10))
  expect(compactLines.length).toBeLessThan(MAX_HISTORY_LINES)
  expect(compactLines[0]?.id).toBe('history-trimmed')
  expect(compactLines.at(-1)?.text).toBe('b 9')
  expect(expandedLines[0]?.id).toBe('history-trimmed')
  expect(invalidations()).toBe(1)

  // The next trim replaces the notice instead of stacking a second one.
  committer.commit(rows('c', MAX_HISTORY_LINES))
  expect(compactLines.filter(line => line.id === 'history-trimmed')).toHaveLength(1)
  expect(compactLines[0]?.id).toBe('history-trimmed')
  expect(compactLines.at(-1)?.text).toBe(`c ${MAX_HISTORY_LINES - 1}`)
})

test('the expanded view is bounded on its own without invalidating compact view', () => {
  const { committer, compactLines, expandedLines, invalidations } = harness()
  for (let i = 0; i < 30; i++) {
    committer.commitDual([{ id: `s-${i}`, kind: 'tool', text: `step ${i}` }], rows(`out${i}`, 1_000))
  }
  expect(compactLines).toHaveLength(30)
  expect(expandedLines.length).toBeLessThanOrEqual(MAX_HISTORY_LINES)
  expect(expandedLines[0]?.id).toBe('history-trimmed')
  expect(expandedLines.at(-1)?.text).toBe('out29 999')
  expect(invalidations()).toBe(0)
})

test('a restored transcript is bounded too and never spreads into push', () => {
  const { committer, compactLines } = harness()
  committer.restore(rows('r', 200_000))
  expect(compactLines.length).toBeLessThanOrEqual(MAX_HISTORY_LINES)
  expect(compactLines.at(-1)?.text).toBe('r 199999')
})

function createScreenPipeline(columns = 80, height = 20) {
  const screen = new ScreenHarness(columns, height)
  const diagnostics: RendererDiagnostic[] = []
  const traces: RendererTraceEntry[] = []
  const renderer = new TermRenderer({
    stdout: screen.stdout,
    onDiagnostic: d => diagnostics.push(d),
    trace: t => traces.push(t),
  })
  const st = createReplState('test', '/tmp')
  const compactLines: OutputLine[] = []
  const expandedLines: OutputLine[] = []
  const compactHistoryCache = new HistoryRenderCache()
  const expandedHistoryCache = new HistoryRenderCache()
  const empty = () => undefined
  const frames = createFrameController(st, {
    taskIdentity: { signedIn: false },
    renderer,
    compactLines,
    compactHistoryCache,
    expandedLines,
    expandedHistoryCache,
    bannerCache: new BannerCache('/tmp', [], () => ({ skills: { units: [], total: 0 }, contextFiles: [] })),
    agent: { cwd: '/tmp', model: 'test' },
    appVersion: 'test',
    activity: { current: empty },
    commandWindow: { commandWindowMounted: () => false },
    frameWakeup: { replace: empty },
    suggestions: { reconcile: empty, completing: empty, text: empty, position: empty, replacing: empty, feedback: empty, isExplicit: empty },
    suggestionTicker: { sync: empty },
    suggest: { suggestionInventory: empty },
    gitInfo: { getBranch: empty },
    backgroundTerminals: { runningCount: () => 0 },
    runInteraction: { snapshot: resolveRunInteraction },
    runInteractionInput: () => ({ active: false, owner: null }),
  } as unknown as FrameDeps)
  const committer = new Committer({
    compactLines,
    expandedLines,
    isExpanded: () => st.expanded,
    columns: () => renderer.termCols,
    logLines() {},
    requestRender: () => renderer.requestRender(),
    invalidateHistory: () => {
      frames.resetHistoryCache()
      renderer.invalidateScrollback()
    },
    invalidateTrailingStatus: () => frames.invalidateTrailingStatus(),
    onHistoryTrimmed: ({ view, droppedSourceLines }) => frames.handleHistoryTrim(view, droppedSourceLines),
  })
  renderer.init()
  renderer.setRenderCallback(() => frames.buildFrame())
  const paint = async () => {
    renderer.requestRender()
    await Bun.sleep(25)
    await screen.settle()
  }
  return { screen, renderer, st, frames, committer, compactLines, expandedLines, diagnostics, traces, paint }
}

test('trimming expandedLines, trimming compactLines, and collapsing trailing status lines never trigger a full redraw even when scrollback is stale', async () => {
  const { screen, renderer, st, committer, compactLines, diagnostics, traces, paint } = createScreenPipeline(80, 20)
  try {
    // Seed 50 lines and latch `scrollbackStaleFrom` via an off-viewport streaming reflow.
    committer.commit(rows('seed', 50))
    await paint()
    st.isLoading = true
    st.streamMachine = {
      appState: {
        ...st.appState,
        currentAssistantContent: [{
          type: 'text',
          contentIndex: 0,
          text: Array.from({ length: 30 }, (_, i) => `stream line ${i}`).join('\n\n'),
        }],
      },
      spinnerState: st.spinnerState,
      activeLlmCall: true,
      quotaWaitShown: false,
      retryCardShown: false,
      lastLlmErrorMessage: null,
      sessionRevokedHandled: false,
      deferredRetry: null,
    }
    await paint()
    st.streamMachine = {
      ...st.streamMachine,
      appState: {
        ...st.streamMachine.appState,
        currentAssistantContent: [{
          type: 'text',
          contentIndex: 0,
          text: ['stream line 0 REFLOWED', ...Array.from({ length: 29 }, (_, i) => `stream line ${i + 1}`)].join('\n\n'),
        }],
      },
    }
    await paint()
    expect(diagnostics.some(d => d.kind === 'stale_scrollback')).toBe(true)
    st.isLoading = false
    st.streamMachine = null
    await paint()

    diagnostics.length = 0
    traces.length = 0

    // 1. Trimming `expandedLines` in the background while viewing compact view causes zero full redraws.
    for (let i = 0; i < 25; i++) {
      committer.commitDual([{ id: `c-${i}`, kind: 'system', text: `compact step ${i}` }], rows(`exp-${i}`, 1_000))
    }
    await paint()
    expect(diagnostics.filter(d => d.kind === 'full_redraw')).toEqual([])
    expect(traces.flatMap(t => t.ansiWrites).join('')).not.toContain('\x1b[3J')
    expect(screen.viewport().join('\n')).toContain('compact step 24')

    // 2. Collapsing trailing status lines (`sys-think` / `sys-model`) causes zero full redraws.
    diagnostics.length = 0
    traces.length = 0
    committer.commitStatus({ id: 'sys-think', kind: 'system', text: '  Thinking level → low' })
    await paint()
    committer.commitStatus({ id: 'sys-think', kind: 'system', text: '  Thinking level → high' })
    await paint()
    expect(diagnostics.filter(d => d.kind === 'full_redraw')).toEqual([])
    expect(traces.flatMap(t => t.ansiWrites).join('')).not.toContain('\x1b[3J')
    expect(screen.viewport().join('\n')).toContain('Thinking level → high')
    expect(screen.viewport().join('\n')).not.toContain('Thinking level → low')

    // 3. Crossing MAX_HISTORY_LINES in the active `compactLines` view drops oldest memory rows
    //    without clearing native scrollback or yanking a scrolled-up reader.
    committer.commit(rows('bulk', MAX_HISTORY_LINES - compactLines.length))
    await paint()
    expect(compactLines).toHaveLength(MAX_HISTORY_LINES)

    screen.terminal.scrollLines(-30)
    const readerViewportY = screen.terminal.buffer.active.viewportY
    const readerSnapshot = screen.viewport()

    diagnostics.length = 0
    traces.length = 0
    committer.commit(rows('overflow', 12))
    await paint()

    expect(compactLines.length).toBeLessThan(MAX_HISTORY_LINES)
    expect(compactLines[0]?.id).toBe('history-trimmed')
    expect(diagnostics.filter(d => d.kind === 'full_redraw')).toEqual([])
    const overflowAnsi = traces.flatMap(t => t.ansiWrites).join('')
    expect(overflowAnsi).not.toContain('\x1b[3J')
    expect(overflowAnsi).not.toContain('\x1b[2J')
    // xterm's 5,000-row scrollback ring buffer is at capacity after 20,000 rows,
    // so appending 12 new rows shifts `viewportY` by -12 to keep the exact same
    // lines under the reader's eyes (`readerSnapshot`).
    expect(screen.terminal.buffer.active.viewportY).toBe(readerViewportY - 12)
    expect(screen.viewport()).toEqual(readerSnapshot)

    screen.terminal.scrollToBottom()
    expect(screen.viewport().join('\n')).toContain('overflow 11')
  } finally {
    renderer.destroy()
    screen.terminal.dispose()
  }
})
