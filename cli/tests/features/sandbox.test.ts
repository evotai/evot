import { expect, mock, test } from 'bun:test'
import type { AskUserParams } from '../../src/features/host-tools.js'
import { sandboxGuide } from '../../src/features/sandbox/guide.js'
import { SandboxList } from '../../src/features/sandbox/list.js'
import { mutateMachine } from '../../src/features/sandbox/machines.js'
import { suggestName } from '../../src/features/sandbox/name.js'
import { sandboxEnvironment } from '../../src/features/sandbox/client.js'
import type { SelectorState } from '../../src/ui/selector.js'

const box = { id: '0123456789abcdef', name: 'smoke', state: 'running' }
const call = { tool_name: 'sandbox_propose', tool_call_id: 'proposal', arguments: { name: 'smoke' } }
const del = { ...call, tool_name: 'sandbox_delete' }
const image = { name: 'large', cpu: 8, memory: 16384, available: true, disks: [40, 100] }
const answer = (choice: string) => async ({ questions }: AskUserParams) => questions.map(q => ({ ...q, answer: ['Name', 'Spec'].includes(q.header) ? q.options[0]!.label : choice }))

function fixture(rows: typeof box[] = []) {
  const run = mock(async (...args: string[]): Promise<unknown> => {
    switch (args[0]) {
      case 'ls': return rows
      case 'images': return [image, { ...image, name: 'locked', available: false }]
      case 'create': return { ...box, ...image, name: args[1], disk: 100, source: 'large' }
      case 'rm': return { deleted: true, id: args[1] }
      case 'suspend': return { ...box, state: 'suspended' }
      default: throw Error(`Unexpected command ${args[0]}`)
    }
  })
  const connect = mock(async (_install = true) => run)
  const writes = () => run.mock.calls.filter(([cmd]) => cmd !== 'ls' && cmd !== 'images')
  return { run, connect, writes }
}

test('creation selects an available spec, confirms and delegates once per name', async () => {
  const { connect, writes } = fixture()
  const steps: AskUserParams[] = []
  const events: string[] = []
  const guide = sandboxGuide(async p => { steps.push(p); return answer('Confirm')(p) }, connect, () => true, {
    step: s => events.push(s), note: s => events.push(s),
  })
  const result = await guide.dispatch(call)
  expect(result.content[0]?.text).toContain("evot tool bendbox exec smoke -- 'COMMAND'")
  expect(events[0]).toBe('sandbox_create')
  expect(events[1]).toMatch(/^Created smoke · running · large · 8 vCPU · 16 GiB RAM · 100 GiB disk · \d+s$/)
  expect(steps.map(p => p.questions[0]!.header)).toEqual(['Name', 'Spec', 'Sandbox'])
  expect(steps[1]!.questions[0]!.options.map(o => o.label)).toEqual(['large · 100 GiB'])
  expect(steps[2]!.questions[0]!.question).toContain('Auto-suspend: after 5 min idle')
  expect(steps[2]!.questions[0]!.options.map(o => o.label)).toEqual(['Confirm', 'Cancel'])
  expect((await guide.dispatch(call)).is_error).toBe(true)
  expect(writes()).toEqual([['create', 'smoke', '--image', 'large', '--disk', '100']])
  expect((await guide.dispatch({ ...call, arguments: { name: 'query' } })).is_error).toBe(false)
  expect(writes()).toHaveLength(2)
})

test('cancel, dismissal and typing a locked spec never create or retry', async () => {
  for (const ask of [answer('Cancel'), async () => null, async (p: AskUserParams) => p.questions.map(q => ({ ...q, answer: q.header === 'Spec' ? 'locked · 100 GiB' : 'smoke' }))]) {
    const { connect, writes } = fixture()
    const guide = sandboxGuide(ask, connect)
    await guide.dispatch(call)
    expect((await guide.dispatch(call)).is_error).toBe(true)
    expect(writes()).toEqual([])
  }
})

test('an ambiguous creation failure is not replayed', async () => {
  const { connect, run, writes } = fixture()
  run.mockResolvedValueOnce([]).mockResolvedValueOnce([image]).mockRejectedValueOnce(Error('connection closed'))
  const guide = sandboxGuide(answer('Confirm'), connect)
  expect((await guide.dispatch(call)).content[0]?.text).toContain('connection closed')
  expect((await guide.dispatch(call)).is_error).toBe(true)
  expect(writes()).toHaveLength(1)
})

test('deletion defaults to Cancel; only a live confirmation deletes once by ID', async () => {
  for (const [choice, active] of [['Cancel', true], ['Delete', false], ['Delete', true]] as const) {
    const { connect, writes } = fixture([box])
    let live = true
    const guide = sandboxGuide(async p => {
      expect(p.questions[0]!.options.map(o => o.label)).toEqual(['Cancel', 'Delete'])
      expect(p.questions[0]!.question).toContain('cannot be undone')
      live = active
      return answer(choice)(p)
    }, connect, () => live)
    await guide.dispatch(del)
    expect((await guide.dispatch(del)).is_error).toBe(true)
    expect(writes()).toEqual(active && choice === 'Delete' ? [['rm', box.id, '--yes']] : [])
  }
})

test('rejects a replaced, renamed or ambiguous selection', async () => {
  for (const rows of [[{ ...box, id: '0000000000000000' }], [{ ...box, name: 'new' }], [box, { ...box, name: box.id, id: '0000000000000000' }]]) {
    const { run, writes } = fixture(rows)
    await expect(mutateMachine(run, box, 'delete')).rejects.toThrow('changed')
    expect(writes()).toEqual([])
  }
})

test('agent-facing commands cannot substitute for host confirmations or change origin', () => {
  for (const action of ['create', 'new', 'rm', 'delete', 'mcp', '--url']) {
    expect(() => sandboxEnvironment(['--json', action, 'smoke', '--yes'])).toThrow('/sandbox')
  }
})

test('suggested names avoid collisions and invalid input', () => {
  expect(suggestName('smoke', new Set(['smoke', 'smoke-2']))).toBe('smoke-3')
  expect(suggestName('no spaces', new Set(['dev']))).toBe('dev-2')
})

test('preview never installs; keyboard actions use selected IDs and double delete', async () => {
  const { connect, writes } = fixture([{ ...box, id: '0000000000000000', name: 'other' }, box])
  let state: SelectorState | null = null
  const guide = mock(() => {})
  const list = new SandboxList({ current: () => state, show: s => { state = s }, close: () => { state = null }, dimensions: () => ({ columns: 80, rows: 24 }), guide }, connect)
  await new Promise<void>(resolve => list.preview(resolve))
  expect(connect.mock.calls).toEqual([[false]])
  expect(list.previewState().listFocused).toBe(false)
  await list.open(box.id)
  const char = (char: string) => list.key({ type: 'char', char })
  await char('s')
  await char('d')
  expect(writes()).toEqual([['suspend', box.id]])
  await char('d')
  expect(writes().at(-1)).toEqual(['rm', box.id, '--yes'])
  await char('n')
  expect(guide).toHaveBeenCalledTimes(1)
  expect(state).toBeNull()
})
