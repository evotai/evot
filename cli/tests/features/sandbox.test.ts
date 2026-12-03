import { expect, mock, test } from 'bun:test'
import { sandboxCommand } from '../../src/features/sandbox/command.js'
import { sandboxGuide } from '../../src/features/sandbox/guide.js'
import { SandboxList } from '../../src/features/sandbox/list.js'
import type { SelectorState } from '../../src/ui/selector.js'

const box = { id: '0123456789abcdef', name: 'smoke', state: 'running' }
const call = { tool_name: 'sandbox_propose', tool_call_id: 'proposal', arguments: { target: 'new', name: 'smoke', command: 'uname -a' } }
const answer = (answer: string) => async () => [{ header: 'Sandbox', question: 'Confirm?', answer }]

test('only management is available on the CLI; delete needs confirmation', async () => {
  const api = mock(async (_path: string, _body?: object) => ({ machines: [box] }))
  const connect = async () => api
  const run = (argv: string[], confirm = false) => sandboxCommand(argv, () => {}, async () => confirm, connect)
  for (const args of [['create','smoke'], ['run','smoke','--','pwd'], ['delete'], ['pause','smoke','extra']]) expect(await run(args)).toBe(2)
  expect(api).not.toHaveBeenCalled()
  expect(await run([])).toBe(0)
  expect(await run(['delete','smoke'])).toBe(1)
  expect(await run(['pause','smoke'])).toBe(0)
  expect(await run(['delete','smoke'], true)).toBe(0)
  expect(api.mock.calls.filter(c => c[1])).toEqual([[`/api/machines/${box.id}/pause`, {}], [`/api/machines/${box.id}/delete`, {confirm: 'smoke'}]])
})

test('guided creation and SSH require host confirmation and cannot replay', async () => {
  const api = mock(async (_path: string) => box)
  const ssh = mock(async () => ({ code: 7, output: 'test failure' }))
  const declined = sandboxGuide(answer('Cancel'), async () => api, ssh)
  expect((await declined.dispatch(call)).content[0]?.text).toContain('Cancelled')
  expect(api).not.toHaveBeenCalled()
  const guide = sandboxGuide(answer('Confirm'), async () => api, ssh)
  const result = await guide.dispatch(call)
  expect(result.is_error).toBe(true)
  expect(result.content[0]?.text).toContain('SSH exit 7')
  await guide.dispatch(call)
  expect(api.mock.calls).toEqual([['/api/machines', { name: 'smoke' }]])
  expect(ssh.mock.calls).toEqual([[api, box.id, 'uname -a']])
})

test('creation refusal comes from Bendbox; confirmed proposal cannot launch SSH or retry on conflict', async () => {
  const api = mock(async () => { throw Error('Machine name already in use.') })
  const ssh = mock(async () => ({ code: 0, output: '' }))
  const guide = sandboxGuide(answer('Confirm'), async () => api, ssh)
  expect((await guide.dispatch(call)).content[0]?.text).toContain('Machine name already in use.')
  expect((await guide.dispatch(call)).is_error).toBe(true)
  expect(api.mock.calls).toEqual([['/api/machines', { name: 'smoke' }]])
  expect(ssh).not.toHaveBeenCalled()
})

test('list keys bind to selection: search is inert, p pauses, d twice deletes, n opens guide', async () => {
  let state: SelectorState | null = null
  const guide = mock(() => {})
  const api = mock(async (_path: string, _body?: object) => ({ machines: [{ ...box, id: '0000000000000000', name: 'other' }, box] }))
  const list = new SandboxList({ current: () => state, show: s => { state = s }, close: () => { state = null }, dimensions: () => ({ columns: 80, rows: 24 }), guide }, async () => api)
  const char = (char: string) => list.key({ type: 'char', char })
  await list.open(); await char('/'); await char('p'); await char('d'); await list.key({ type: 'escape' })
  expect(api.mock.calls).toEqual([['/api/machines']])
  await list.key({type:'down'}); await char('p'); await char('d'); await list.key({type:'up'}); await char('d')
  expect(api.mock.calls.filter(c => c[1])).toEqual([[`/api/machines/${box.id}/pause`, {}]])
  await char('d'); await char('n')
  expect(api.mock.calls.at(-1)).toEqual(['/api/machines/0000000000000000/delete', {confirm:'other'}])
  expect(guide).toHaveBeenCalledTimes(1)
  expect(state).toBeNull()
})
