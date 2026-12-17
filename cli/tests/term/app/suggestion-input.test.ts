import { expect, test } from 'bun:test'
import { PromptSuggestion, createSuggestionInput, type SuggestionHints } from '../../../src/term/app/suggestion/index.js'
import { createEditorState, editorCursorOffset, getEditorText, insertText, replaceAfterCursor } from '../../../src/term/input/editor.js'
import type { SuggestionOutcome } from '../../../src/native/contracts/ports.js'
import type { UIMessage } from '../../../src/render/message-types.js'
import { context } from '../../helpers/suggestion-context.js'
import { parsePasteRefs } from '../../../src/term/input/paste_refs.js'
import { PendingImages } from '../../../src/term/app/composer/pending-images.js'
import type { SkillEntry } from '../../../src/commands/skill/scan.js'

const tick = () => new Promise<void>(resolve => queueMicrotask(resolve))

function harness(text: string, history: UIMessage[] = [], skills: SkillEntry[] = []) {
  let editor = insertText(createEditorState(), text)
  let eligible = true
  let dismissed = 0
  const requests: { hints?: SuggestionHints; resolve(outcome: SuggestionOutcome): void; aborted: boolean }[] = []
  const controller = new PromptSuggestion({
    key: () => 'session', eligible: () => eligible, context: () => context(history), draft: () => getEditorText(editor), cursor: () => editorCursorOffset(editor), changed: () => {}, skills: () => skills,
    start: (_messages, hints) => {
      let resolve!: (outcome: SuggestionOutcome) => void
      const promise = new Promise<SuggestionOutcome>(yes => { resolve = yes })
      const request = { hints, resolve, aborted: false }
      requests.push(request)
      return { outcome: () => promise, result: async () => null, abort: () => { request.aborted = true } }
    },
  })
  const input = createSuggestionInput({
    controller, eligible: () => eligible, editor: () => editor, skills: () => skills,
    replace: text => { editor = replaceAfterCursor(editor, text) }, changed: () => {}, dismissed: () => { dismissed++ },
  })
  return { input, controller, requests, text: () => getEditorText(editor), dismissed: () => dismissed,
    setEligible: (value: boolean) => { eligible = value }, setEditor: (value: typeof editor) => { editor = value } }
}

test('interrupted turn ending in a user message still accepts Tab and cycles three cached completions', async () => {
  const h = harness('Commit', [{ id: 'u', role: 'user', text: 'Commit', timestamp: 0 }])
  expect(h.input.handle({ type: 'tab' })).toBe(true)
  expect(h.controller.pending()).toBe(true)
  expect(h.requests[0]!.hints).toMatchObject({ explicit: true, draft: 'Commit', suffix: '' })
  h.requests[0]!.resolve({ candidates: [' current changes', ' after reviewing the diff', ' and push the branch'], status: 'ready' })
  await tick()
  for (let i = 0; i < 13; i++) {
    expect(h.input.handle({ type: 'tab' })).toBe(true)
    expect(h.controller.pending()).toBe(false)
  }
  expect(h.requests).toHaveLength(1)
  expect(h.controller.position()).toEqual({ current: 2, total: 3 })
  expect(h.input.handle({ type: 'right' })).toBe(true)
  expect(h.text()).toBe('Commit after reviewing the diff')
  expect(h.requests).toHaveLength(1)
  expect(h.input.handle({ type: 'right' })).toBe(false)
})

test('Right inserts the selected placeholder and clearing the draft restores it', async () => {
  const h = harness('')
  h.input.handle({ type: 'tab' })
  h.requests[0]!.resolve({ candidates: ['Run tests', 'Review diff'], status: 'ready' })
  await tick()
  h.input.handle({ type: 'tab' }); h.input.handle({ type: 'right' })
  expect(h.text()).toBe('Review diff')
  expect(h.controller.text()).toBe('')
  h.setEditor(createEditorState()); h.controller.reconcile()
  expect(h.controller.text()).toBe('Review diff')
  expect(h.requests).toHaveLength(1)
})

test('empty composer and draft-only new sessions start explicit requests and never silently ignore Tab', async () => {
  for (const draft of ['', 'who']) {
    const h = harness(draft)
    expect(h.input.handle({ type: 'tab' })).toBe(true)
    expect(h.controller.pending()).toBe(true)
    for (let i = 0; i < 5; i++) expect(h.input.handle({ type: 'tab' })).toBe(true)
    expect(h.requests).toHaveLength(1)
    h.requests[0]!.resolve({ candidates: [], status: 'empty' })
    await tick()
    expect(h.controller.feedback()).toBe('none')
    expect(h.input.handle({ type: 'tab' })).toBe(true)
    expect(h.requests).toHaveLength(2)
    expect(h.controller.pending()).toBe(true)
    h.controller.cancel()
  }
})

test('slash and @ completion, unavailable input and ordinary cursor keys retain their routing', () => {
  for (const draft of ['/lo', '/new', '@src', 'read @src']) {
    const h = harness(draft)
    expect(h.input.handle({ type: 'tab' })).toBe(false)
    expect(h.requests).toHaveLength(0)
  }
  const h = harness('draft')
  h.setEligible(false)
  expect(h.input.handle({ type: 'tab' })).toBe(false)
  h.setEligible(true)
  expect(h.input.handle({ type: 'left' })).toBe(false)
  h.setEditor({ ...insertText(createEditorState(), 'draft'), cursorCol: 2 })
  expect(h.input.handle({ type: 'tab' })).toBe(true)
  expect(h.requests).toHaveLength(1)
  expect(h.requests[0]!.hints).toMatchObject({ explicit: true, draft: 'dr', suffix: 'aft' })
})

test('Esc dismisses a preview or explicit wait without modifying the draft or falling through', async () => {
  for (const resolved of [false, true]) {
    const h = harness('Run the old suite')
    h.setEditor({ ...insertText(createEditorState(), h.text()), cursorCol: 8 })
    h.input.handle({ type: 'tab' })
    if (resolved) {
      h.requests[0]!.resolve({ candidates: ['new suite'], status: 'ready' })
      await tick()
    }
    expect(h.input.handle({ type: 'escape' })).toBe(true)
    expect(h.text()).toBe('Run the old suite')
    expect(h.controller.text()).toBe('')
    expect(h.controller.pending()).toBe(false)
    expect(h.dismissed()).toBe(1)
    expect(h.input.handle({ type: 'escape' })).toBe(false)
  }
})

test('Esc does not steal local completion menus or invisible automatic work', () => {
  const h = harness('')
  const history: UIMessage[] = [
    { id: 'u', role: 'user', text: 'Fix the test', timestamp: 0 },
    { id: 'a', role: 'assistant', text: 'Done', timestamp: 0 },
  ]
  h.controller.start()
  expect(h.input.handle({ type: 'escape' })).toBe(false)
  expect(h.dismissed()).toBe(0)
  h.controller.cancel()
})

test('paths keep local Tab priority even when there are no filesystem matches', () => {
  for (const text of ['../evot/xx', './missing-path/file', '~/projects/missing', '/tmp/missing/file', 'read ../evot/xx', '/loop inspect ../evot/xx']) {
    const h = harness(text)
    for (let i = 0; i < 3; i++) expect(h.input.handle({ type: 'tab' })).toBe(false)
    expect(h.requests).toHaveLength(0)
    expect(h.text()).toBe(text)
  }
  const h = harness('read ../evot/xx then explain')
  h.setEditor({ ...insertText(createEditorState(), h.text()), cursorCol: 'read ../evot/xx'.length })
  expect(h.input.handle({ type: 'tab' })).toBe(false)
  expect(h.requests).toHaveLength(0)
})

test('local path completion preempts cached and in-flight model suggestions', async () => {
  for (const resolved of [false, true]) {
    const h = harness('read ../evot/xx')
    // Simulate a request started before the input router handed ownership over.
    h.controller.complete(h.text())
    if (resolved) {
      h.requests[0]!.resolve({ candidates: [' and explain it'], status: 'ready' })
      await tick()
      expect(h.controller.text()).toBe(' and explain it')
    }
    expect(h.input.handle({ type: 'tab' })).toBe(false)
    expect(h.controller.pending()).toBe(false)
    expect(h.controller.text()).toBe('')
    if (!resolved) expect(h.requests[0]!.aborted).toBe(true)
    expect(h.requests).toHaveLength(1)
  }
})

test('local Tab and Right retain the empty-composer suggestion for later clearing', async () => {
  for (const text of ['@src', 'read @src', './missing-path/file', 'read ../evot/xx']) {
    for (const type of ['tab', 'right']) {
      const h = harness('')
      h.input.handle({ type: 'tab' })
      h.requests[0]!.resolve({ candidates: ['Run the tests', 'Review the diff'], status: 'ready' })
      await tick()
      h.controller.next()
      h.setEditor(insertText(createEditorState(), text))
      h.controller.reconcile()
      expect(h.input.handle({ type })).toBe(false)
      expect(h.text()).toBe(text)
      expect(h.controller.text()).toBe('')
      h.setEditor(createEditorState())
      h.controller.reconcile()
      expect(h.controller.text()).toBe('Review the diff')
      expect(h.controller.position()).toEqual({ current: 2, total: 2 })
      expect(h.requests).toHaveLength(1)
    }
  }
})

test('finishing a path with whitespace returns Tab to intent assistance', () => {
  const h = harness('read ../evot/xx ')
  expect(h.input.handle({ type: 'tab' })).toBe(true)
  expect(h.requests).toHaveLength(1)
})

test('middle-caret suggestions replace the saved suffix, cycle locally, and leave the prefix untouched', async () => {
  const h = harness('Run the old suite')
  h.setEditor({ ...insertText(createEditorState(), 'Run the old suite'), cursorCol: 'Run the '.length })
  expect(h.input.handle({ type: 'tab' })).toBe(true)
  expect(h.requests[0]!.hints).toMatchObject({ explicit: true, draft: 'Run the ', suffix: 'old suite' })
  h.requests[0]!.resolve({ candidates: ['unit tests', 'integration tests', 'smoke tests'], status: 'ready' })
  await tick()
  expect(h.controller.replacing()).toBe(true)
  expect(h.text()).toBe('Run the old suite')
  for (let i = 0; i < 4; i++) expect(h.input.handle({ type: 'tab' })).toBe(true)
  expect(h.requests).toHaveLength(1)
  h.input.handle({ type: 'right' })
  expect(h.text()).toBe('Run the integration tests')
})

test('cursor changes discard stale replacements even when the draft text is unchanged', async () => {
  const h = harness('Run the old suite')
  h.setEditor({ ...insertText(createEditorState(), 'Run the old suite'), cursorCol: 8 })
  h.input.handle({ type: 'tab' })
  h.setEditor({ ...insertText(createEditorState(), 'Run the old suite'), cursorCol: 4 })
  h.requests[0]!.resolve({ candidates: ['unit tests'], status: 'ready' })
  await tick()
  expect(h.controller.text()).toBe('')
  h.input.handle({ type: 'tab' })
  expect(h.requests[1]!.hints).toMatchObject({ explicit: true, draft: 'Run ', suffix: 'the old suite' })
})

test('rewrites at the start or on a previous line replace all text through the end', async () => {
  for (const [draft, row, col, prefix, suffix] of [
    ['Old text', 0, 0, '', 'Old text'],
    ['Keep this\nRun old tests\nRemove this too', 1, 4, 'Keep this\nRun ', 'old tests\nRemove this too'],
  ] as const) {
    const h = harness(draft)
    h.setEditor({ ...insertText(createEditorState(), draft), cursorLine: row, cursorCol: col })
    h.input.handle({ type: 'tab' })
    expect(h.requests[0]!.hints).toMatchObject({ explicit: true, ...(prefix ? { draft: prefix } : {}), suffix })
    h.requests[0]!.resolve({ candidates: ['new tests\nThen review'], status: 'ready' })
    await tick()
    h.input.handle({ type: 'right' })
    expect(h.text()).toBe(prefix + 'new tests\nThen review')
  }
})

test('known slash commands use registered usage and cycle argument suggestions without executing', async () => {
  for (const command of ['/btw', '/resume', '/sessions', '/schedule']) {
    const h = harness(command)
    expect(h.input.handle({ type: 'tab' })).toBe(true)
    expect(h.requests[0]!.hints?.command?.name).toBe(command)
    expect(h.requests[0]!.hints?.command?.usage).toBeTruthy()
    expect(h.requests[0]!.hints?.draft).toBe(command)
    expect(h.requests[0]!.hints?.suffix).toBe('')
    h.requests[0]!.resolve({ candidates: [' first argument', ' second argument', ' third argument'], status: 'ready' })
    await tick()
    for (let i = 0; i < 4; i++) h.input.handle({ type: 'tab' })
    h.input.handle({ type: 'right' })
    expect(h.text()).toBe(command + ' second argument')
    expect(h.requests).toHaveLength(1)
  }
})

test('completeDetached suggests slash command arguments without touching the local editor slot', async () => {
  const h = harness('local draft')
  const pending = h.controller.completeDetached('/schedule ', 10)
  expect(h.requests).toHaveLength(1)
  expect(h.requests[0]!.hints?.command?.name).toBe('/schedule')
  expect(h.requests[0]!.hints?.draft).toBe('/schedule ')
  h.requests[0]!.resolve({ candidates: ['every hour check CI', 'in 30m review PR'], status: 'ready' })
  const first = await pending
  expect(first).toEqual({ candidates: ['every hour check CI', 'in 30m review PR'], status: 'none' })
  expect(h.text()).toBe('local draft')
  expect(h.controller.text()).toBe('')
  // Second identical detached request hits the shared cache.
  expect(await h.controller.completeDetached('/schedule ', 10)).toEqual(first)
  expect(h.requests).toHaveLength(1)
  // Unsupported local commands return empty without firing a model request.
  expect(await h.controller.completeDetached('/remote ', 8)).toEqual({ candidates: [], status: 'none' })
  expect(h.requests).toHaveLength(1)
})

test('skill command metadata grounds AI argument hints while literals and paths stay local', async () => {
  const command = { description: 'Stress-test plans and changes', usage: '/harden [changes | <target>]', arguments: ['changes', '<target>'] }
  const skills = [{ name: 'harden', dir: '/fixture/harden', command }]
  for (const text of ['/ha', '/harden ch', '/harden ./missing']) {
    const h = harness(text, [], skills)
    expect(h.input.handle({ type: 'tab' })).toBe(false)
    expect(h.requests).toHaveLength(0)
  }
  const h = harness('/harden inspect ', [], skills)
  expect(h.input.handle({ type: 'tab' })).toBe(true)
  expect(h.requests[0]?.hints?.command).toEqual({ name: '/harden', description: command.description, usage: command.usage })
  h.requests[0]!.resolve({ candidates: ['retry behavior', 'session persistence'], status: 'ready' })
  await tick()
  expect(h.input.handle({ type: 'right' })).toBe(true)
  expect(h.text()).toBe('/harden inspect retry behavior')
  expect(h.requests).toHaveLength(1)
  const unregistered = harness('/harden inspect ', [], [{ name: 'harden', dir: '/fixture/harden' }])
  expect(unregistered.input.handle({ type: 'tab' })).toBe(false)
  expect(unregistered.requests).toHaveLength(0)
})

test('command names and fixed subcommands keep their local completion path', () => {
  for (const draft of ['/', '/lo', '/unknown', '/new', '/harden ch', '/share te', '/share team', '/share pub']) {
    const h = harness(draft)
    expect(h.input.handle({ type: 'tab' })).toBe(false)
    expect(h.requests).toHaveLength(0)
  }
  const h = harness('/btw check old task')
  h.setEditor({ ...insertText(createEditorState(), '/btw check old task'), cursorCol: 11 })
  expect(h.input.handle({ type: 'tab' })).toBe(true)
  expect(h.requests[0]!.hints?.draft).toBe('/btw check ')
  expect(h.requests[0]!.hints?.suffix).toBe('old task')
  expect(h.requests[0]!.hints?.command?.name).toBe('/btw')
})

test('image references survive Tab cycling and acceptance while attachment data stays untouched', async () => {
  const images = new Map([[7, { base64: 'private-image-data' }]])
  const pending = new PendingImages()
  let finish!: () => void
  pending.track(7, new Promise<void>(resolve => { finish = resolve }))
  for (const [draft, col, prefix, suffix, candidates, expected] of [
    ['[Image #7]', 10, '[Image #7]', '', [' explain the problem', ' compare it with the expected result'], '[Image #7] compare it with the expected result'],
    ['Review the old issue [Image #7]', 11, 'Review the ', 'old issue [Image #7]', ['layout [Image #7]', 'contrast [Image #7]'], 'Review the contrast [Image #7]'],
    ['[Image #7]', 0, '', '[Image #7]', ['Explain [Image #7]', 'Review [Image #7]'], 'Review [Image #7]'],
  ] as const) {
    const h = harness(draft)
    h.setEditor({ ...insertText(createEditorState(), draft), cursorCol: col })
    expect(h.input.handle({ type: 'tab' })).toBe(true)
    expect(h.requests[0]?.hints).toMatchObject({ suffix, ...(prefix ? { draft: prefix } : {}) })
    expect(JSON.stringify(h.requests[0]?.hints)).not.toContain('private-image-data')
    h.requests[0]!.resolve({ candidates: [...candidates], status: 'ready' })
    await tick()
    expect(h.input.handle({ type: 'tab' })).toBe(true)
    expect(h.requests).toHaveLength(1)
    expect(h.input.handle({ type: 'right' })).toBe(true)
    expect(h.text()).toBe(expected)
    expect(parsePasteRefs(h.text()).map(ref => ref.id)).toEqual([7])
    expect(images.get(7)?.base64).toBe('private-image-data')
    expect(pending.has(7)).toBe(true)
  }
  finish()
  await tick()
})

test('candidates cannot remove, duplicate, reorder or invent attachment references', async () => {
  const h = harness('Old [Image #7] [Image #8] [Pasted text #2 +3 lines]')
  h.setEditor({ ...insertText(createEditorState(), h.text()), cursorCol: 0 })
  h.input.handle({ type: 'tab' })
  h.requests[0]!.resolve({ candidates: [
    'No attachments', 'Duplicate [Image #7] [Image #7] [Image #8] [Pasted text #2 +3 lines]',
    'Reorder [Image #8] [Image #7] [Pasted text #2 +3 lines]', 'Invent [Image #9]',
    'Review [Image #7] [Image #8] [Pasted text #2 +3 lines]',
  ], status: 'ready' })
  await tick()
  expect(h.controller.position().total).toBe(1)
  h.input.handle({ type: 'right' })
  expect(h.text()).toBe('Review [Image #7] [Image #8] [Pasted text #2 +3 lines]')
})

test('explicit context reads past interrupted tool calls without sending tool arguments or reasoning', () => {
  const user: UIMessage = { id: 'u', role: 'user', text: 'Commit', timestamp: 0 }
  const tool: UIMessage = { id: 'a', role: 'assistant', text: '', timestamp: 0, content: [
    { type: 'thinking', text: 'private thought', contentIndex: 0 },
    { type: 'tool_call', contentIndex: 1, toolCall: { id: 't', name: 'bash', args: { command: 'private command' }, status: 'done' } },
  ] }
  expect(context([user, tool]).messages).toEqual([{ role: 'user', text: 'Commit' }])
})
