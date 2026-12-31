import { createBackgroundPanelState } from '../../../src/term/app/background/background-panel.js'
import type { BackgroundProcess } from '../../../src/native/index.js'
import { TermRenderer } from '../../../src/term/screen/renderer.js'
import { ScreenHarness } from '../../helpers/screen.js'
import { describe, expect, test } from 'bun:test'
import stripAnsi from 'strip-ansi'
import { buildShellFrame, type ShellSnapshot } from '../../../src/term/viewmodel/shell.js'
import { promptFromSnapshot } from '../../../src/term/viewmodel/prompt-snapshot.js'
import { createEditorState } from '../../../src/term/input/editor.js'
import { createInitialState } from '../../../src/term/app/run/state.js'
import { createModelWindow, createResumeWindow } from '../../../src/term/app/selector/selector-windows.js'
import { CURSOR_MARKER } from '../../../src/term/screen/render-frame.js'
import { createQueueSelectorState } from '../../../src/term/app/queue/queue-manage.js'
import { createAskState } from '../../../src/ui/ask.js'
import { buildAskRegionLines } from '../../../src/term/viewmodel/ask.js'
import { buildSelectorRegionLines } from '../../../src/term/viewmodel/selector.js'
import { blocksToLines } from '../../../src/term/viewmodel/types.js'
import { buildPromptFooterBlocks } from '../../../src/term/viewmodel/prompt-footer.js'

function snapshot(columns = 80, rows = 24): ShellSnapshot {
  return {
    contentLines: ['history'], preEditorBlocks: [{ lines: [{ spans: [{ text: 'status' }] }] }],
    overlay: { kind: 'none' }, preview: null, commandFocused: false,
    prompt: promptFromSnapshot({
      editor: createEditorState(), session: createInitialState('model', '/work'),
      active: true, logMode: false,
      dashboardUrl: null, exitHint: false, columns, rows, gitBranch: null, backgroundProcessCount: 0,
    }),
  }
}

function taskProc(overrides: Partial<BackgroundProcess> = {}): BackgroundProcess {
  return {
    task_id: 'task-1',
    command: 'make check-cli',
    cwd: '/work',
    output_path: '/tmp/out.txt',
    status: 'completed',
    exit_code: 0,
    elapsed_ms: 1200,
    output_file_truncated: false,
    ...overrides,
  }
}

describe('shell composition', () => {
  test('preview to focused command preserves geometry at all supported sizes', () => {
    const selector = createModelWindow(undefined, 'model')
    for (const [columns, rows] of [[20, 8], [80, 24], [160, 40]]) {
      const input = snapshot(columns, rows)
      const preview = buildShellFrame({ ...input, preview: { kind: 'selector', state: selector } })
      const focused = buildShellFrame({ ...input, overlay: { kind: 'selector', state: selector }, commandFocused: true, prompt: { ...input.prompt, active: false } })
      expect(preview.lines).toEqual(input.contentLines)
      expect(focused.lines).toEqual(input.contentLines)
      expect(preview.overlay?.bottomDocked).toBe(true)
      expect(focused.overlay?.bottomDocked).toBe(true)
      expect(preview.overlay?.lines.length).toBe(focused.overlay?.lines.length)
      expect(preview.transientRows).toBe(0)
      expect(focused.transientRows).toBe(0)
      expect(focused.bottomAnchor).toBe(false)
      expect(focused.bottomAnchorStart).toBeUndefined()
    }
  })

  test('share preview keeps the composer fixed across completion, loading, refresh and focus', () => {
    for (const [columns, rows] of [[80, 24], [160, 40], [100, 50]]) {
      const input = snapshot(columns, rows)
      input.prompt = { ...input.prompt, lines: ['/sha'], cursorCol: 4 }
      const empty = { ...createResumeWindow([]), title: 'Cloud sessions', emptyMessage: 'Loading sessions…' }
      const loaded = { ...createResumeWindow([{ id: 'one', label: 'one', detail: '☁ session', preview: ['Session'] }]), title: 'Cloud sessions' }
      const completion = { items: [{ label: '/share', value: '/share' }], selectedIndex: 0, replaceStart: 0, replaceEnd: 4 }
      const frames = [
        buildShellFrame({ ...input, preview: { kind: 'selector', state: empty } }),
        buildShellFrame({ ...input, prompt: { ...input.prompt, completion }, preview: { kind: 'selector', state: empty } }),
        buildShellFrame({ ...input, prompt: { ...input.prompt, completion }, preview: { kind: 'selector', state: loaded } }),
        buildShellFrame({ ...input, preview: { kind: 'selector', state: loaded } }),
        buildShellFrame({ ...input, overlay: { kind: 'selector', state: { ...loaded, listFocused: true } }, commandFocused: true }),
      ]
      const overlayLines = (frame: typeof frames[number]) => frame.overlay?.lines ?? []
      const cursor = (frame: typeof frames[number]) => overlayLines(frame).findLastIndex(line => line.includes(CURSOR_MARKER))
      expect(frames.every(frame => frame.overlay?.bottomDocked === true)).toBe(true)
      expect(new Set(frames.map(frame => overlayLines(frame).length)).size).toBe(1)
      expect(cursor(frames[0]!)).toBeGreaterThanOrEqual(0)
      expect(frames.map(cursor)).toEqual(frames.map(() => cursor(frames[0]!)))
    }
  })

  test('closing the list restores argument completions without modifying editor state', () => {
    const input = snapshot(100, 50)
    input.prompt = {
      ...input.prompt, lines: ['/share p'], cursorCol: 8,
      completion: { items: [{ label: 'private', value: 'private' }], selectedIndex: 0, replaceStart: 7, replaceEnd: 8 },
    }
    const before = structuredClone(input)
    const preview = buildShellFrame({ ...input, preview: { kind: 'selector', state: createResumeWindow([]) } })
    expect(preview.overlay?.lines.join('\n')).not.toContain('private')
    const restored = buildShellFrame(input)
    expect(restored.overlay?.bottomDocked).toBe(true)
    expect(restored.overlay?.lines.join('\n')).toContain('private')
    expect(input).toEqual(before)
  })

  test('queue and ask dock at viewport bottom, replacing only editor while keeping status and footer', () => {
    const input = snapshot()
    const queue = createQueueSelectorState([])
    const ask = createAskState([{ header: 'Q', question: 'Choose?', options: [{ label: 'yes', description: '' }] }])
    for (const [overlay, lines] of [
      [{ kind: 'selector', state: queue }, buildSelectorRegionLines(queue, 80, 24)],
      [{ kind: 'ask-user', state: ask }, buildAskRegionLines(ask, 80)],
    ] as const) {
      const frame = buildShellFrame({ ...input, overlay })
      expect(frame.lines).toEqual(['history'])
      expect(frame.overlay).toEqual({
        lines: ['status', ...lines, ...blocksToLines(buildPromptFooterBlocks(input.prompt))],
        bottomDocked: true,
      })
      expect(frame.transientRows).toBe(0)
    }
  })

  test('background panel suppresses its duplicate entry hint while keeping the status line tasks badge, closing restores the down arrow', () => {
    const input = snapshot()
    input.prompt.backgroundProcessCount = 1
    input.prompt.backgroundPanelDownAvailable = true
    const open = buildShellFrame({ ...input, overlay: { kind: 'selector', state: createBackgroundPanelState([]) } })
    expect(open.overlay?.bottomDocked).toBe(true)
    expect(stripAnsi(open.overlay?.lines.join('\n') ?? '')).not.toContain('to manage')
    expect(stripAnsi(open.overlay?.lines.join('\n') ?? '')).toContain('1 task(s) · /tasks')
    const closed = buildShellFrame(input)
    expect(closed.bottomAnchor).toBe(false)
    expect(closed.lines.join('\n')).toContain('↓ to manage')
    expect(closed.lines.join('\n')).not.toContain('ctrl+t')
  })

  test('help is a modal and closing it leaves the durable layout intact', () => {
    const input = snapshot()
    const normal = buildShellFrame(input)
    const help = buildShellFrame({ ...input, overlay: { kind: 'help' } })
    expect(help.lines).toEqual(normal.lines)
    expect(help.overlay?.lines.length).toBeGreaterThan(0)
    expect(normal.overlay).toBeUndefined()
    expect(normal.bottomAnchor).toBe(false)
    expect(normal.bottomAnchorStart).toBeUndefined()
    expect(normal.transientRows).toBe(0)
  })

  test('help preview, paging and dismissal preserve a scrolled composer', async () => {
    const screen = new ScreenHarness(64, 16)
    const renderer = new TermRenderer({ stdout: screen.stdout })
    const input = snapshot(64, 16)
    input.contentLines = Array.from({ length: 30 }, (_, i) => `history ${i}`)
    input.prompt.lines = ['/help']
    let frame = buildShellFrame(input)
    renderer.init()
    renderer.setRenderCallback(() => frame)
    const paint = async () => {
      renderer.requestRender()
      await Bun.sleep(25)
      await screen.settle()
    }
    try {
      // Simulate a completion menu that scrolled history, then shrank in place.
      frame = { lines: frame.lines.concat(Array(8).fill('candidate')) }
      await paint()
      frame = buildShellFrame(input)
      await paint()
      const before = screen.viewport()
      const origin = screen.terminal.buffer.active.baseY
      frame = buildShellFrame({ ...input, preview: { kind: 'help' } })
      await paint()
      expect(screen.rowOf('/help')).toBe(before.findIndex(row => row.includes('/help')))
      expect(screen.rowOf('Enter or ↑↓ to open help')).toBeGreaterThanOrEqual(0)
      for (const page of [0, 999, 0]) {
        frame = buildShellFrame({ ...input, overlay: { kind: 'help', page } })
        await paint()
        expect(screen.rowOf('Keyboard Shortcuts & Commands')).toBeGreaterThanOrEqual(0)
        expect(screen.rowOf(page ? '/exit' : 'Send now')).toBeGreaterThanOrEqual(0)
        expect(screen.rowOf('esc close')).toBeGreaterThanOrEqual(0)
        expect(screen.terminal.buffer.active.baseY).toBe(origin)
      }
      frame = buildShellFrame(input)
      await paint()
      expect(screen.viewport()).toEqual(before)
    } finally {
      renderer.destroy()
      await screen.settle()
      screen.terminal.dispose()
    }
  })

  test('real compositor restores the composer after closing a transient selector', async () => {
    const screen = new ScreenHarness(80, 24)
    const renderer = new TermRenderer({ stdout: screen.stdout })
    const input = snapshot()
    const selector = createModelWindow(undefined, 'model')
    let frame = buildShellFrame(input)
    renderer.init()
    renderer.setRenderCallback(() => frame)
    const render = async () => {
      renderer.requestRender()
      await Bun.sleep(25)
      await screen.settle()
    }
    try {
      await render()
      const initial = screen.viewport()
      expect(screen.rowOf('history')).toBe(0)
      expect(screen.rowOf('status')).toBe(1)
      frame = buildShellFrame({ ...input, preview: { kind: 'selector', state: selector } })
      await render()
      expect(screen.lastNonBlankRow()).toBe(screen.rows - 2)
      frame = buildShellFrame({ ...input, overlay: { kind: 'selector', state: selector }, commandFocused: true, prompt: { ...input.prompt, active: false } })
      await render()
      expect(screen.lastNonBlankRow()).toBe(screen.rows - 2)
      frame = buildShellFrame(input)
      await render()
      expect(screen.viewport()).toEqual(initial)
    } finally {
      renderer.destroy()
      await screen.settle()
      screen.terminal.dispose()
    }
  })

  test('composer follows content after a tall live shrink without leaving a blank hole in the middle', async () => {
    const screen = new ScreenHarness(100, 50)
    const renderer = new TermRenderer({ stdout: screen.stdout })
    const input = snapshot(100, 50)
    let frame = buildShellFrame({
      ...input,
      preEditorBlocks: [{ lines: Array.from({ length: 42 }, () => ({ spans: [{ text: 'working' }] })) }],
    })
    renderer.init()
    renderer.setRenderCallback(() => frame)
    const render = async () => {
      renderer.requestRender()
      await Bun.sleep(25)
      await screen.settle()
    }
    const editorRow = () => screen.viewport().findIndex(line => line.includes('draft-marker'))
    try {
      await render()

      input.prompt = { ...input.prompt, lines: ['draft-marker'], cursorCol: 12 }
      frame = buildShellFrame(input)
      await render()
      const naturalRow = editorRow()
      expect(naturalRow).toBeGreaterThanOrEqual(0)
      expect(naturalRow).toBeLessThan(10)

      for (const selector of [createModelWindow(undefined, 'model'), createResumeWindow([])]) {
        frame = buildShellFrame({ ...input, preview: { kind: 'selector', state: selector } })
        await render()
        expect(editorRow()).toBeGreaterThan(naturalRow)
        // Clearing the command closes the docked preview and returns composer directly beneath content.
        frame = buildShellFrame(input)
        await render()
        expect(editorRow()).toBe(naturalRow)
      }
    } finally {
      renderer.destroy()
      await screen.settle()
      screen.terminal.dispose()
    }
  })

  test('short resumed session and /tasks panel flow directly beneath content without a blank gap in the middle', async () => {
    const screen = new ScreenHarness(100, 48)
    const renderer = new TermRenderer({ stdout: screen.stdout })
    const input = snapshot(100, 48)
    input.contentLines = [
      '* Now amend and push.',
      '⌘ bash git push origin main',
      '  • still running · moved to background · 10.1s',
    ]
    input.prompt.backgroundProcessCount = 1
    let frame = buildShellFrame(input)
    renderer.init()
    renderer.setRenderCallback(() => frame)
    const render = async () => {
      renderer.requestRender()
      await Bun.sleep(25)
      await screen.settle()
    }
    try {
      await render()
      const normalViewport = screen.viewport()
      expect(screen.rowOf('* Now amend and push.')).toBe(0)
      expect(screen.rowOf('status')).toBe(3)

      // Opening /tasks mounts directly beneath content without inserting a blank void in the middle.
      const tasks = createBackgroundPanelState([
        taskProc({ task_id: 'task-1', command: 'git push origin main', status: 'running', exit_code: null }),
        taskProc({ task_id: 'task-2', command: 'make check-cli', status: 'completed', exit_code: 0 }),
      ])
      frame = buildShellFrame({ ...input, overlay: { kind: 'selector', state: tasks } })
      await render()
      expect(screen.rowOf('* Now amend and push.')).toBe(0)
      expect(screen.rowOf('status')).toBe(3)
      expect(screen.rowOf('Tasks')).toBe(6)
      expect(screen.terminal.buffer.active.baseY).toBe(0)

      // Closing /tasks restores the exact normal viewport without shifting anything.
      frame = buildShellFrame(input)
      await render()
      expect(screen.viewport()).toEqual(normalViewport)
    } finally {
      renderer.destroy()
      await screen.settle()
      screen.terminal.dispose()
    }
  })

  test('waiting spinner and composer never leave a multi-row blank gap below the user prompt on tall or shrunk viewports', async () => {
    for (const [rows, seedMultiLineDraft] of [[38, false], [24, true]] as const) {
      const screen = new ScreenHarness(100, rows)
      const renderer = new TermRenderer({ stdout: screen.stdout })
      const bannerAndSwitch = [
        ...Array.from({ length: 12 }, (_, i) => `banner ${i}`),
        '[Dashboard]',
        '  http://127.0.0.1:8082',
        '',
        'Esc interrupt  ·  / commands  ·  Ctrl+O expand  ·  Ctrl+D exit',
        '',
        '  Model → gemini-4-neon@Evot Premium · thinking xhigh',
      ]
      const input = snapshot(100, rows)
      input.contentLines = bannerAndSwitch
      input.preEditorBlocks = []
      if (seedMultiLineDraft) {
        input.prompt = {
          ...input.prompt,
          lines: Array.from({ length: 8 }, (_, i) => `draft line ${i}`),
          cursorLine: 7,
          cursorCol: 12,
        }
      }
      let frame = buildShellFrame(input)
      renderer.init()
      renderer.setRenderCallback(() => frame)
      const render = async () => {
        renderer.requestRender()
        await Bun.sleep(25)
        await screen.settle()
      }
      try {
        await render()

        // Submit the prompt and enter "Waiting for model…": spinner must sit right under the prompt (1 margin row).
        input.contentLines = [
          ...bannerAndSwitch,
          '',
          '  [09:57:36]',
          '❯ 请从jd上分析下，成人牙膏防蛀以及清新口气，性价比最高的几款牙膏是',
        ]
        input.committedRows = input.contentLines.length
        input.preEditorBlocks = [{
          marginTop: 1,
          lines: [{ spans: [{ text: '* Waiting for model… (2.4s) · esc twice to interrupt' }] }],
        }]
        input.prompt = { ...input.prompt, lines: [''], cursorLine: 0, cursorCol: 0, busy: true }
        frame = buildShellFrame(input)
        await render()

        const promptRow = screen.rowOf('请从jd上分析下')
        const waitingRow = screen.rowOf('Waiting for model')
        expect(promptRow).toBeGreaterThanOrEqual(0)
        expect(waitingRow).toBe(promptRow + 2)
      } finally {
        renderer.destroy()
        await screen.settle()
        screen.terminal.dispose()
      }
    }
  })

  test('docked overlays and slash completion over long history never scroll history or leave a gap on close', async () => {
    const screen = new ScreenHarness(80, 24)
    const renderer = new TermRenderer({ stdout: screen.stdout })
    const input = snapshot(80, 24)
    input.contentLines = Array.from({ length: 50 }, (_, i) => `history ${i}`)
    input.committedRows = input.contentLines.length
    input.prompt = { ...input.prompt, lines: ['draft-anchor'], cursorCol: 12 }
    let frame = buildShellFrame(input)
    renderer.init()
    renderer.setRenderCallback(() => frame)
    const render = async () => {
      renderer.requestRender()
      await Bun.sleep(25)
      await screen.settle()
    }
    try {
      await render()
      const before = screen.viewport()
      const beforeBaseY = screen.terminal.buffer.active.baseY
      const pinnedDraftRow = screen.rowOf('draft-anchor')
      expect(screen.lastNonBlankRow()).toBe(screen.rows - 2)

      // 1. Slash completion docks over the bottom without scrolling history.
      frame = buildShellFrame({
        ...input,
        prompt: {
          ...input.prompt,
          lines: ['/'],
          cursorCol: 1,
          completion: {
            items: Array.from({ length: 8 }, (_, i) => ({ label: `/cmd-${i}`, value: `/cmd-${i}` })),
            selectedIndex: 0,
            replaceStart: 0,
            replaceEnd: 1,
          },
        },
      })
      await render()
      expect(screen.terminal.buffer.active.baseY).toBe(beforeBaseY)
      expect(screen.rowOf('/cmd-0')).toBeGreaterThanOrEqual(0)
      expect(screen.lastNonBlankRow()).toBe(screen.rows - 2)

      // 2. Switching to /tasks docks over the bottom without scrolling history.
      const tasks = createBackgroundPanelState(
        Array.from({ length: 12 }, (_, i) => taskProc({ task_id: `t-${i}`, command: `task ${i}` })),
      )
      frame = buildShellFrame({ ...input, overlay: { kind: 'selector', state: tasks } })
      await render()
      expect(screen.terminal.buffer.active.baseY).toBe(beforeBaseY)
      expect(screen.rowOf('Tasks')).toBeGreaterThanOrEqual(0)
      expect(screen.lastNonBlankRow()).toBe(screen.rows - 2)

      // 3. Closing restores the exact prior viewport with zero gap above or below the composer.
      frame = buildShellFrame(input)
      await render()
      expect(screen.terminal.buffer.active.baseY).toBe(beforeBaseY)
      expect(screen.rowOf('draft-anchor')).toBe(pinnedDraftRow)
      expect(screen.viewport()).toEqual(before)
    } finally {
      renderer.destroy()
      await screen.settle()
      screen.terminal.dispose()
    }
  })

  test('layout is deterministic and leaves caller snapshots unchanged', () => {
    const input = snapshot()
    const before = structuredClone(input)
    expect(buildShellFrame(input)).toEqual(buildShellFrame(input))
    expect(input).toEqual(before)
  })
})
