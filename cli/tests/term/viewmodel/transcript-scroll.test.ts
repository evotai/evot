import { describe, expect, test } from 'bun:test'
import stripAnsi from 'strip-ansi'
import stringWidth from 'string-width'
import { parseInput } from '../../../src/ui/keys.js'
import { TerminalInputBuffer } from '../../../src/term/input/buffer.js'
import { decideReplControl } from '../../../src/term/app/composer/repl-control.js'
import { createEditorState } from '../../../src/term/input/editor.js'
import { buildTranscriptScrollOverlay } from '../../../src/term/viewmodel/transcript-scroll.js'
import { TermRenderer } from '../../../src/term/screen/renderer.js'
import { isInsideMosh } from '../../../src/term/host/terminal.js'
import { ScreenHarness } from '../../helpers/screen.js'

describe('mouse wheel input decoding', () => {
  test('parses SGR mouse wheel up/down and silently consumes clicks/releases', () => {
    expect(parseInput(Buffer.from('\x1b[<64;12;8M'))).toEqual([{ type: 'scroll-up', lines: 3 }])
    expect(parseInput(Buffer.from('\x1b[<65;12;8M'))).toEqual([{ type: 'scroll-down', lines: 3 }])
    // Clicks and releases must not leak characters or bare Escape.
    expect(parseInput(Buffer.from('\x1b[<0;12;8M\x1b[<0;12;8m'))).toEqual([])
  })

  test('reassembles chunked SGR and X10 mouse sequences through TerminalInputBuffer', () => {
    const buf = new TerminalInputBuffer()
    expect(buf.write('\x1b[<64;')).toEqual([])
    expect(buf.write('10;5M')).toEqual([{ type: 'scroll-up', lines: 3 }])
    // Legacy X10 wheel down: button = 65 -> byte = 65 + 32 = 97 ('a')
    expect(buf.write('\x1b[M')).toEqual([])
    expect(buf.write('a!!')).toEqual([{ type: 'scroll-down', lines: 3 }])
  })
})

describe('buildTranscriptScrollOverlay', () => {
  const lines = Array.from({ length: 80 }, (_, i) => `row-${i + 1}`)

  test('slices requested viewport and renders compact status bar within narrow and wide widths', () => {
    for (const cols of [32, 42, 80, 120]) {
      const view = buildTranscriptScrollOverlay(lines, 10, cols, 12, false)
      expect(view.lines).toHaveLength(12)
      expect(view.top).toBe(10)
      expect(view.bodyHeight).toBe(11)
      expect(view.maxTop).toBe(69)
      expect(view.lines[0]).toBe('row-11')
      expect(view.lines[10]).toBe('row-21')
      const bar = stripAnsi(view.lines[11]!)
      expect(stringWidth(bar)).toBeLessThanOrEqual(cols)
      expect(bar).toContain('Scroll')
      expect(bar).toContain('11–21/80')
    }
  })

  test('clamps out-of-range offsets safely', () => {
    expect(buildTranscriptScrollOverlay(lines, -50, 42, 12, false).top).toBe(0)
    expect(buildTranscriptScrollOverlay(lines, 999, 42, 12, false).top).toBe(69)
  })
})

describe('transcript-scroll control routing', () => {
  const editor = createEditorState()

  test('opens scroll mode on wheel-up, PageUp, and Ctrl+P when idle or loading', () => {
    for (const event of [
      { type: 'scroll-up' as const, lines: 3 },
      { type: 'page-up' as const },
      { type: 'ctrl' as const, key: 'p' },
    ]) {
      const actions = decideReplControl({
        event,
        overlay: { kind: 'none' },
        isLoading: false,
        hasStream: false,
        editor,
        exitHint: false,
        logMode: false,
        hasQueuedPrompt: false,
      })
      expect(actions[0]?.kind).toBe('scroll-transcript')
    }
  })

  test('routes pager navigation, Ctrl+O, and Esc/q inside transcript-scroll without leaking typing', () => {
    const overlay = { kind: 'transcript-scroll' as const, top: 20 }
    const run = (event: Parameters<typeof decideReplControl>[0]['event']) => decideReplControl({
      event, overlay, isLoading: false, hasStream: false, editor, exitHint: false, logMode: false, hasQueuedPrompt: false,
    })
    expect(run({ type: 'up' })).toEqual([{ kind: 'scroll-transcript', move: -1 }])
    expect(run({ type: 'char', char: 'j' })).toEqual([{ kind: 'scroll-transcript', move: 1 }])
    expect(run({ type: 'scroll-down', lines: 3 })).toEqual([{ kind: 'scroll-transcript', move: 3 }])
    expect(run({ type: 'page-up' })).toEqual([{ kind: 'scroll-transcript', move: 'page-up' }])
    expect(run({ type: 'char', char: ' ' })).toEqual([{ kind: 'scroll-transcript', move: 'page-down' }])
    expect(run({ type: 'char', char: 'g' })).toEqual([{ kind: 'scroll-transcript', move: 'top' }])
    expect(run({ type: 'shift-char', char: 'G' })).toEqual([{ kind: 'scroll-transcript', move: 'bottom' }])
    expect(run({ type: 'ctrl', key: 'o' })).toEqual([{ kind: 'toggle-expanded' }])
    expect(run({ type: 'escape' })).toEqual([{ kind: 'close-overlay' }])
    expect(run({ type: 'char', char: 'q' })).toEqual([{ kind: 'close-overlay' }])
    expect(run({ type: 'char', char: 'x' })).toEqual([])
  })
})

describe('TermRenderer fullScreen overlay', () => {
  test('renders full-viewport scroll overlay edge-to-edge and restores live view on close', async () => {
    const screen = new ScreenHarness(40, 6)
    const renderer = new TermRenderer({ stdout: screen.stdout })
    renderer.init()
    const history = Array.from({ length: 12 }, (_, i) => `hist-${i + 1}`)
    let scrollOverlay = false
    renderer.setRenderCallback(() => ({
      lines: [...history, '> prompt'],
      committedRows: history.length,
      ...(scrollOverlay
        ? { overlay: { lines: buildTranscriptScrollOverlay(history, 0, 40, 6, false).lines, fullScreen: true } }
        : {}),
    }))

    const flush = async () => {
      renderer.requestRender()
      await Bun.sleep(25)
      await screen.settle()
    }

    await flush()
    expect(screen.viewport().at(-1)).toBe('> prompt')

    scrollOverlay = true
    await flush()
    const scrolled = screen.viewport()
    expect(scrolled[0]).toBe('hist-1')
    expect(scrolled[4]).toBe('hist-5')
    expect(scrolled[5]).toContain('Scroll')

    scrollOverlay = false
    await flush()
    expect(screen.viewport().at(-1)).toBe('> prompt')
    renderer.destroy()
  })
})

describe('isInsideMosh', () => {
  test('honors explicit env overrides and stays off inside tmux', () => {
    expect(isInsideMosh({ EVOT_MOSH: '1' })).toBe(true)
    expect(isInsideMosh({ MOSH_CONNECTION: '127.0.0.1 60001' })).toBe(true)
    expect(isInsideMosh({ EVOT_MOSH: '0', MOSH_CONNECTION: '127.0.0.1 60001' })).toBe(false)
    expect(isInsideMosh({ TMUX: '/tmp/tmux-501/default,1,0', EVOT_MOSH: '1' })).toBe(false)
  })
})
