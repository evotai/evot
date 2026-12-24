import { expect, test } from 'bun:test'
import { createAskController, type AskDeps } from '../../../src/term/host/ask.js'
import { createReplState } from '../../../src/term/host/state.js'
import { decideReplControl } from '../../../src/term/app/composer/repl-control.js'
import { resolveRunInteraction } from '../../../src/term/app/run/run-interaction.js'
import { createEditorState } from '../../../src/term/input/editor.js'

function harness() {
  const st = createReplState('test', '/tmp')
  const calls: string[] = []
  const asks = createAskController(st, {
    freezeTerminalTitle: () => calls.push('freeze'),
    unfreezeTerminalTitle: () => calls.push('unfreeze'),
    renderer: { requestRender: () => calls.push('render') },
    sessionHook: { state: (state: string) => calls.push(`state:${state}`) },
    scrollback: { commitLines: (lines: unknown[]) => calls.push(`lines:${lines.length}`), commitSystem: (id: string) => calls.push(`system:${id}`) },
  } as unknown as AskDeps)
  return { st, asks, calls }
}

const question = (text: string) => [{
  header: 'Q',
  question: text,
  options: [{ label: 'One' }],
}]

test('questions queue behind the active one instead of cancelling it', async () => {
  const { st, asks } = harness()
  const first = asks.presentAskQuestions(question('First?'), 'working')
  const second = asks.presentAskQuestions(question('Second?'), 'working')
  expect(asks.pendingCount()).toBe(2)
  expect(st.overlay.kind).toBe('ask-user')
  expect(st.overlay.kind === 'ask-user' && st.overlay.state.questions[0]?.question).toBe('First?')

  asks.handleAskKey({ type: 'escape' })
  expect(await first).toBeNull()
  expect(st.overlay.kind === 'ask-user' && st.overlay.state.questions[0]?.question).toBe('Second?')
  expect(asks.pendingCount()).toBe(1)

  asks.handleAskKey({ type: 'escape' })
  expect(await second).toBeNull()
  expect(asks.pendingCount()).toBe(0)
  expect(st.overlay.kind).toBe('none')
})

test('minimize keeps the question pending and reopen restores its answer state', async () => {
  const { st, asks } = harness()
  const answer = asks.presentAskQuestions(
    [{ header: 'Note', question: 'Say something', options: [] }], 'working')
  asks.handleAskKey({ type: 'char', char: 'h' })
  asks.handleAskKey({ type: 'char', char: 'i' })
  expect(st.overlay.kind).toBe('ask-user')

  expect(asks.minimizePendingAsk()).toBe(true)
  expect(st.overlay.kind).toBe('none')
  expect(asks.pendingCount()).toBe(1)

  expect(asks.reopenPendingAsk()).toBe(true)
  expect(st.overlay.kind).toBe('ask-user')
  expect(asks.activeAsk()?.state.uiStates.get(0)?.otherText).toBe('hi')

  asks.handleAskKey({ type: 'enter' })
  expect(await answer).toEqual([{ header: 'Note', question: 'Say something', answer: 'hi' }])
})

test('resolvePendingAsk cancels every queued question and clears the overlay', async () => {
  const { st, asks } = harness()
  const first = asks.presentAskQuestions(question('First?'), 'working')
  const second = asks.presentAskQuestions(question('Second?'), 'working')
  asks.resolvePendingAsk()
  expect(await first).toBeNull()
  expect(await second).toBeNull()
  expect(asks.pendingCount()).toBe(0)
  expect(st.overlay.kind).toBe('none')
})

test('Ctrl+Q toggles a waiting question between hidden and visible', () => {
  const base = {
    event: { type: 'ctrl', key: 'q' } as const,
    overlay: { kind: 'none' } as const,
    isLoading: true,
    hasStream: true,
    editor: createEditorState(),
    exitHint: false,
    hasQueuedPrompt: false,
    pendingAskCount: 1,
    interaction: resolveRunInteraction({ active: true, owner: null }),
  }
  expect(decideReplControl(base)).toEqual([{ kind: 'reopen-ask' }])
  expect(decideReplControl({ ...base, overlay: { kind: 'ask-user', state: {} } as never }))
    .toEqual([{ kind: 'minimize-ask' }])
  expect(decideReplControl({ ...base, pendingAskCount: 0 })).not.toContainEqual({ kind: 'reopen-ask' })
})
