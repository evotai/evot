import { expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sandboxCommand } from '../../src/features/sandbox/command.js'
import { sandboxGuide } from '../../src/features/sandbox/guide.js'
import { SandboxList } from '../../src/features/sandbox/list.js'
import { suggestName } from '../../src/features/sandbox/name.js'
import { readCachedMachineId, sandboxSsh, writeCachedMachineNames } from '../../src/features/sandbox/ssh.js'
import type { AskUserParams } from '../../src/features/host-tools.js'
import type { SelectorState } from '../../src/ui/selector.js'

const box = { id: '0123456789abcdef', name: 'smoke', state: 'running' }
const call = { tool_name: 'sandbox_propose', tool_call_id: 'proposal', arguments: { name: 'smoke' } }
const images = [{ name: 'large', cpu: 8, memory: 16384, available: true, disks: [40, 100] }]
const answer = (answer: string) => async ({ questions }: AskUserParams) => questions.map(q => ({ ...q, answer: q.header === 'Name' ? q.options[0]!.label : q.header === 'Spec' ? 'large · 100 GiB' : answer }))
/** `/api/v1/machines` GET lists none until created, POST creates `box`. */
const boxApi = (create: () => unknown = () => box, listed: unknown[] = []) => {
  const machines = [...listed]
  return mock(async (path: string, body?: object, _method?: string) => {
    if (path === '/api/v1/images') return { images }
    if (path === '/api/v1/machines' && body === undefined) return { machines }
    const created = create()
    if (path === '/api/v1/machines' && body !== undefined) machines.push(created)
    return created
  })
}

test('the CLI cannot create or run; delete needs confirmation', async () => {
  const api = mock(async (_path: string, _body?: object, _method?: string) => ({ machines: [box] }))
  const connect = async () => api
  const run = (argv: string[], confirm = false) => sandboxCommand(argv, () => {}, async () => confirm, connect)
  for (const args of [['create','smoke'], ['run','smoke','--','pwd'], ['delete'], ['suspend','smoke','extra']]) expect(await run(args)).toBe(2)
  expect(api).not.toHaveBeenCalled()
  expect(await run([])).toBe(0)
  expect(await run(['delete','smoke'])).toBe(1)
  expect(await run(['suspend','smoke'])).toBe(0)
  expect(await run(['delete','smoke'], true)).toBe(0)
  expect(api.mock.calls.filter(c => c[1] !== undefined)).toEqual([
    [`/api/v1/machines/${box.id}/suspend`, {}, 'POST'],
    [`/api/v1/machines/${box.id}`, { confirm: 'smoke' }, 'DELETE'],
  ])
})

test('creation hands back to the model with SSH usage; a decline or failure cannot replay', async () => {
  const api = boxApi()
  const declined = sandboxGuide(answer('Cancel'), async () => api)
  expect((await declined.dispatch(call)).content[0]?.text).toContain('Cancelled')
  expect((await declined.dispatch(call)).is_error).toBe(true)
  expect(api.mock.calls).toEqual([['/api/v1/machines'], ['/api/v1/images']])
  const guide = sandboxGuide(answer('Confirm'), async () => api)
  const created = await guide.dispatch(call)
  expect(created.is_error).toBe(false)
  expect(created.content[0]?.text).toStartWith('Created smoke · running')
  expect(created.content[0]?.text).toContain("evot sandbox ssh smoke -- 'COMMAND'")
  expect((await guide.dispatch(call)).is_error).toBe(true)
  expect(api.mock.calls.filter(c => c[1] !== undefined)).toEqual([['/api/v1/machines', { name: 'smoke', template: 'large', disk: 100, idleSeconds: 300, network: 'open' }]])
})

test('chat deletion asks with Cancel first; only Delete removes the machine, once per name', async () => {
  const api = boxApi(() => ({}), [box])
  const del = { tool_name: 'sandbox_delete', tool_call_id: 'deletion', arguments: { name: 'smoke' } }
  const steps: AskUserParams[] = []
  const events: string[] = []
  const progress = { step: (step: string) => events.push(`step ${step}`), note: (text: string) => events.push(`note ${text}`) }
  const ask = (choice: string) => async (params: AskUserParams) => { steps.push(params); return params.questions.map(q => ({ ...q, answer: choice })) }

  const declined = sandboxGuide(ask('Cancel'), async () => api, () => true, progress)
  expect(declined.handles('sandbox_delete')).toBe(true)
  expect(declined.specs.map(s => s.name)).toEqual(['ask_user', 'sandbox_propose', 'sandbox_delete'])
  expect((await declined.dispatch(del)).content[0]?.text).toBe('Cancelled. smoke was not deleted.')
  expect((await declined.dispatch(del)).is_error).toBe(true)
  const review = steps[0]!.questions[0]!
  expect(review.options.map(o => o.label)).toEqual(['Cancel', 'Delete'])
  expect(review.question).toContain('cannot be undone')

  const confirmed = sandboxGuide(ask('Delete'), async () => api, () => true, progress)
  expect((await confirmed.dispatch({ ...del, arguments: { name: 'bad name!' } })).is_error).toBe(true)
  expect((await confirmed.dispatch({ ...del, arguments: { name: 'missing' } })).content[0]?.text).toContain('Nothing was deleted')
  const done = await confirmed.dispatch(del)
  expect(done.is_error).toBe(false)
  expect(done.content[0]?.text).toBe('Deleted smoke.')
  expect(events).toEqual(['step sandbox_delete', 'note Deleted smoke'])
  expect(api.mock.calls.filter(c => c[1] !== undefined)).toEqual([[`/api/v1/machines/${box.id}`, { confirm: 'smoke' }, 'DELETE']])
})

test('an interrupted turn never deletes', async () => {
  const api = boxApi(() => ({}), [box])
  let live = true
  const guide = sandboxGuide(async params => { live = false; return params.questions.map(q => ({ ...q, answer: 'Delete' })) }, async () => api, () => live)
  await guide.dispatch({ tool_name: 'sandbox_delete', tool_call_id: 'deletion', arguments: { name: 'smoke' } })
  expect(api.mock.calls.filter(c => c[1] !== undefined)).toEqual([])
})

test('the final creation step defaults to Confirm and mentions no command', async () => {
  const api = boxApi()
  const steps: AskUserParams[] = []
  await sandboxGuide(async params => { steps.push(params); return answer('Confirm')(params) }, async () => api).dispatch(call)
  const review = steps.at(-1)!.questions[0]!
  expect(review.header).toBe('Sandbox')
  expect(review.options.map(o => o.label)).toEqual(['Confirm', 'Cancel'])
  expect(review.question).not.toContain('SSH')
})

test('evot sandbox ssh runs on an existing machine without asking and returns the remote exit', async () => {
  const api = boxApi(() => box, [box])
  const ssh = mock(async () => 7)
  const confirm = mock(async () => true)
  const show = mock((_text: string) => {})
  expect(await sandboxCommand(['ssh', 'smoke', '--', 'uname', '-a'], show, confirm, async () => api, ssh)).toBe(7)
  expect(ssh.mock.calls).toEqual([[api, box.id, 'uname -a']])
  expect(confirm).not.toHaveBeenCalled()
  expect(api.mock.calls.filter(c => c[1] !== undefined)).toEqual([])
  for (const args of [['ssh', 'smoke'], ['ssh', 'smoke', '--'], ['ssh', 'bad name!', '--', 'pwd'], ['ssh', 'smoke', 'pwd']]) {
    expect(await sandboxCommand(args, show, confirm, async () => api, ssh)).toBe(2)
  }
  expect(ssh).toHaveBeenCalledTimes(1)
  const broken = mock(async () => { throw Error('SSH refused.') })
  expect(await sandboxCommand(['ssh', 'smoke', '--', 'pwd'], show, confirm, async () => api, broken)).toBe(255)
  expect(show.mock.calls.at(-1)?.[0]).toBe('SSH refused.')
})

test('creation refusal comes from Bendbox and cannot retry on conflict', async () => {
  const api = boxApi(() => { throw Error('Machine name already in use.') })
  const guide = sandboxGuide(answer('Confirm'), async () => api)
  expect((await guide.dispatch(call)).content[0]?.text).toContain('Machine name already in use.')
  expect((await guide.dispatch(call)).is_error).toBe(true)
  expect(api.mock.calls).toEqual([['/api/v1/machines'], ['/api/v1/images'], ['/api/v1/machines', { name: 'smoke', template: 'large', disk: 100, idleSeconds: 300, network: 'open' }]])
})

test('locked image cannot be launched by typing its name', async () => {
  const api = mock(async (path: string) => path === '/api/v1/images' ? { images: [{ ...images[0], available: false }, { ...images[0], name: 'permitted' }] } : { machines: [] })
  const result = await sandboxGuide(answer('Confirm'), async () => api).dispatch(call)
  expect(result.content[0]?.text).toContain('Cancelled')
  expect(api.mock.calls).toEqual([['/api/v1/machines'], ['/api/v1/images']])
})

test('evot sandbox internal joins or leaves the internal network by name', async () => {
  const api = mock(async (_path: string, _body?: object, _method?: string) => ({ machines: [box] }))
  const show = mock((_text: string) => {})
  const run = (args: string[]) => sandboxCommand(args, show, async () => false, async () => api)
  for (const args of [['internal', 'smoke'], ['internal', 'smoke', 'other'], ['internal', 'bad name!', 'default'], ['internal', 'smoke', 'default', 'x']]) expect(await run(args)).toBe(2)
  expect(api).not.toHaveBeenCalled()
  expect(await run(['internal', 'smoke', 'default'])).toBe(0)
  expect(show.mock.calls.at(-1)?.[0]).toContain('smoke.internal')
  expect(await run(['internal', 'smoke', 'none'])).toBe(0)
  expect(api.mock.calls.filter(c => c[1] !== undefined)).toEqual([
    [`/api/v1/machines/${box.id}`, { internal: 'default' }, 'PATCH'],
    [`/api/v1/machines/${box.id}`, { internal: null }, 'PATCH'],
  ])
})

test('lifecycle and auto-suspend act on the named machine; bad arguments send nothing', async () => {
  const api = mock(async (_path: string, _body?: object, _method?: string) => ({ machines: [box] }))
  const show = mock((_text: string) => {})
  const run = (args: string[]) => sandboxCommand(args, show, async () => false, async () => api)
  for (const args of [['stop'], ['resume', 'smoke', 'now'], ['auto-suspend', 'smoke'], ['auto-suspend', 'smoke', '15'], ['auto-suspend', 'smoke', 'off'], ['auto-suspend', 'smoke', 'toString'], ['publish', 'smoke'], ['publish', 'smoke', '0'], ['publish', 'smoke', '3000', 'open'], ['unpublish', 'smoke', '70000']]) {
    expect(await run(args)).toBe(2)
  }
  expect(api).not.toHaveBeenCalled()
  for (const args of [['stop', 'smoke'], ['resume', 'smoke'], ['auto-suspend', 'smoke', '5'], ['auto-suspend', 'smoke', '30'], ['unpublish', 'smoke', '3000']]) expect(await run(args)).toBe(0)
  expect(show.mock.calls.map(c => c[0]).slice(-5)).toEqual(['Stopped smoke.', 'Resumed smoke.', 'smoke auto-suspend: after 5 min idle.', 'smoke auto-suspend: after 30 min idle.', 'Unpublished smoke port 3000.'])
  expect(api.mock.calls.filter(c => c[2] !== undefined)).toEqual([
    [`/api/v1/machines/${box.id}/stop`, {}, 'POST'],
    [`/api/v1/machines/${box.id}/resume`, {}, 'POST'],
    [`/api/v1/machines/${box.id}`, { idleSeconds: 300 }, 'PATCH'],
    [`/api/v1/machines/${box.id}`, { idleSeconds: 1800 }, 'PATCH'],
    [`/api/v1/machines/${box.id}/ports/3000`, undefined, 'DELETE'],
  ])
})

test('publish prints the address Box gave the port; list shows every published port', async () => {
  let published: object = { ports: [] }
  const api = mock(async (path: string, body?: object, method?: string) => {
    if (path === '/api/v1/me') return { previewSuffix: '.preview.evot.ai', privateSuffix: null }
    if (method === 'PUT' && path.includes('/ports/')) { published = { ports: [3000, 8080], publicPorts: { 3000: '0123abcd0123456789abcdef' } }; return { ...box, ...published } }
    return body ? { ok: true } : { machines: [{ ...box, ...published }] }
  })
  const show = mock((_text: string) => {})
  const run = (args: string[]) => sandboxCommand(args, show, async () => false, async () => api)
  expect(await run(['publish', 'smoke', '3000', 'public'])).toBe(0)
  expect(api.mock.calls.filter(c => c[1] !== undefined)).toEqual([[`/api/v1/machines/${box.id}/ports/3000`, { public: true, private: false }, 'PUT']])
  expect(show.mock.calls.at(-1)?.[0]).toBe('Published smoke port 3000. 3000 public: https://3000-0123abcd0123456789abcdef.preview.evot.ai')
  expect(await run(['publish', 'smoke', '8080'])).toBe(0)
  expect(api.mock.calls.at(-3)).toEqual([`/api/v1/machines/${box.id}/ports/8080`, { public: false, private: false }, 'PUT'])
  expect(show.mock.calls.at(-1)?.[0]).toContain(`8080 workspace preview: https://box.evot.ai/port/${box.id}/8080/ (opens for someone signed in`)
  expect(await run(['list'])).toBe(0)
  expect(show.mock.calls.at(-1)?.[0]).toContain('\n  Port 3000 public: https://3000-0123abcd0123456789abcdef.preview.evot.ai\n  Port 8080 workspace preview:')
})

test('list shows allocated resources and policy, not template defaults', async () => {
  const api = async () => ({machines:[{...box, cpu:2, memory:1536, disk:100, network:'blocked', idleSeconds:0}, {...box, name:'db', internal:'default'}]})
  const show = mock((_text: string) => {})
  expect(await sandboxCommand(['list'], show, async () => false, async () => api)).toBe(0)
  expect(show.mock.calls[0]?.[0]).toContain('2 vCPU · 1.5 GiB RAM · 100 GiB disk')
  expect(show.mock.calls[0]?.[0]).toContain('\n  https://box.evot.ai/machines?open=0123456789abcdef')
  expect(show.mock.calls[0]?.[0]).toContain('Network: blocked · Internal network: none · Auto-suspend: off')
  expect(show.mock.calls[0]?.[0]).toContain('Internal network: default')
})

test('list keys bind to selection: search is inert, s suspends, d twice deletes, n opens guide', async () => {
  let state: SelectorState | null = null
  const guide = mock(() => {})
  const api = mock(async (_path: string, _body?: object, _method?: string) => ({ machines: [{ ...box, id: '0000000000000000', name: 'other' }, box] }))
  const list = new SandboxList({ current: () => state, show: s => { state = s }, close: () => { state = null }, dimensions: () => ({ columns: 80, rows: 24 }), guide }, async () => api)
  const char = (char: string) => list.key({ type: 'char', char })
  await list.open(); await char('/'); await char('s'); await char('d'); await list.key({ type: 'escape' })
  expect(api.mock.calls).toEqual([['/api/v1/machines']])
  await list.key({type:'down'}); await char('s'); await char('d'); await list.key({type:'up'}); await char('d')
  expect(api.mock.calls.filter(c => c[1] !== undefined)).toEqual([[`/api/v1/machines/${box.id}/suspend`, {}, 'POST']])
  await char('d'); await char('n')
  expect(api.mock.calls.at(-1)).toEqual(['/api/v1/machines/0000000000000000', { confirm: 'other' }, 'DELETE'])
  expect(guide).toHaveBeenCalledTimes(1)
  expect(state).toBeNull()
})

test('creation asks one step at a time: name, spec, then confirm; auto-suspend is 5 min and network is always open', async () => {
  const api = boxApi(() => ({ ...box, name: 'mine' }))
  const steps: AskUserParams[] = []
  const typed = ['bad name!', 'other', 'mine']
  const ask = async (params: AskUserParams) => {
    steps.push(params)
    return params.questions.map(q => ({ ...q, answer: q.header === 'Name' ? typed.shift()! : q.header === 'Spec' ? 'large · 100 GiB' : 'Confirm' }))
  }
  const listed = mock(async (path: string, body?: object, method?: string) => path === '/api/v1/machines' && body === undefined ? { machines: [{ ...box, name: 'other' }] } : api(path, body, method))
  const result = await sandboxGuide(ask, async () => listed).dispatch({ ...call, arguments: {} })
  expect(result.content[0]?.text).toStartWith('Created mine · running')
  expect(steps.every(s => s.questions.length === 1)).toBe(true)
  expect(steps.map(s => s.questions[0]!.header)).toEqual(['Name', 'Name', 'Name', 'Spec', 'Sandbox'])
  // Only the largest published disk of each image is offered.
  expect(steps[3]!.questions[0]!.options.map(o => o.label)).toEqual(['large · 100 GiB'])
  expect(steps[3]!.questions[0]!.options[0]!.description).toBe('8 vCPU · 16 GiB RAM · 100 GiB disk')
  expect(steps[4]!.questions[0]!.question).toContain('Name: mine\nImage: large · 8 vCPU · 16 GiB RAM · 100 GiB disk\nAuto-suspend: after 5 min idle')
  expect(steps[0]!.questions[0]!.options[0]!.label).toBe('dev')
  expect(steps[1]!.questions[0]!.question).toContain('not a valid name')
  expect(steps[2]!.questions[0]!.question).toContain('other is already used')
  expect(listed.mock.calls.filter(c => c[1] !== undefined)).toEqual([['/api/v1/machines', { name: 'mine', template: 'large', disk: 100, idleSeconds: 300, network: 'open' }]])
})

test('dismissing the name step creates nothing', async () => {
  const api = boxApi()
  const result = await sandboxGuide(async () => null, async () => api).dispatch(call)
  expect(result.content[0]?.text).toContain('Cancelled')
  expect(api.mock.calls).toEqual([['/api/v1/machines']])
})

test('suggested names avoid machines that already exist', () => {
  expect(suggestName(undefined, new Set())).toBe('dev')
  expect(suggestName('smoke', new Set(['smoke', 'smoke-2']))).toBe('smoke-3')
  expect(suggestName('no spaces', new Set(['dev']))).toBe('dev-2')
})

test('typing /sandbox previews the list under the composer; an arrow hands it the keys', async () => {
  let state: SelectorState | null = null
  const api = mock(async (_path: string, _body?: object) => ({ machines: [box] }))
  const list = new SandboxList({ current: () => state, show: s => { state = s }, close: () => { state = null }, dimensions: () => ({ columns: 80, rows: 24 }), guide: () => {} }, async () => api)
  let repaint = () => {}
  const painted = new Promise<void>(resolve => { repaint = resolve })
  expect(list.preview(() => repaint()).state.subtitle).toBe('Loading personal sandboxes…')
  await painted
  const shown = list.previewState()
  expect(shown.listFocused).toBe(false)
  expect(shown.items.map(i => i.label)).toEqual(['smoke'])
  // The pane names the console page; OSC 8 (where supported) wraps the same visible address.
  const address = shown.items[0]!.preview!.at(-1)!.replace(/\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
  expect(address).toBe('https://box.evot.ai/machines?open=0123456789abcdef')
  await list.open(box.id)
  expect(api.mock.calls).toEqual([['/api/v1/machines']])
  expect(state!.items[state!.focusIndex]?.id).toBe(box.id)
  await list.key({ type: 'char', char: 's' })
  expect(api.mock.calls.at(-1)).toEqual([`/api/v1/machines/${box.id}/suspend`, {}, 'POST'])
})

test('creation names its wait and keeps the milestone in scrollback', async () => {
  const api = boxApi(() => ({ ...box, cpu: 8, memory: 16384, disk: 100, source: 'large' }))
  const events: string[] = []
  const progress = { step: (step: string) => events.push(`step ${step}`), note: (text: string) => events.push(`note ${text}`) }
  await sandboxGuide(answer('Confirm'), async () => api, () => true, progress).dispatch(call)
  expect(events[0]).toBe('step sandbox_create')
  expect(events[1]).toMatch(/^note Created smoke · running · large · 8 vCPU · 16 GiB RAM · 100 GiB disk · \d+s$/)
  expect(events).toHaveLength(2)
})

test('list prints built-in workspace S3 storage when /api/v1/me includes it', async () => {
  const api = async (path: string) => path === '/api/v1/me'
    ? { storage: { uri: 's3://bbx-5c3820/56fbeca6a4bf/', bucket: 'bbx-5c3820', prefix: '56fbeca6a4bf/', region: 'us-east-2' } }
    : { machines: [box] }
  const show = mock((_text: string) => {})
  expect(await sandboxCommand(['list'], show, async () => false, async () => api)).toBe(0)
  expect(show.mock.calls[0]?.[0]).toContain('Storage: s3://bbx-5c3820/56fbeca6a4bf/ (region: us-east-2 · https://box.evot.ai/storage)')
})

test('sandboxSsh caches grant and ControlMaster socket, recovers on 255, and never retries command errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evot-ssh-test-'))
  const sockDir = join(dir, 's')
  try {
    const endpoint = { host: 'ssh.box.evot.ai', port: 2222, user: `gg_12345.${box.id}`, hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey' }
    const api = mock(async (_path: string, body?: object) => (body ? undefined : endpoint))
    const keygen = mock(async (keyPath: string) => {
      writeFileSync(keyPath, 'PRIVATE', { mode: 0o600 })
      writeFileSync(keyPath + '.pub', 'ssh-ed25519 AAAA test\n')
    })
    const sshCalls: string[][] = []
    let nextResults: Array<number | { code: number; stderr?: string }> = [
      0,
      0,
      { code: 1, stderr: 'ls: no such file\n' },
      255,
      0,
      { code: 1, stderr: 'bendbox: SSH grant revoked, mismatched, or expired.\n' },
      0,
      { code: 255, stderr: 'bendbox: Machine name no longer matches.\n' },
    ]
    const sshEnvs: Array<Record<string, string> | undefined> = []
    const runSsh = mock(async (args: string[], options?: { env?: Record<string, string> }) => {
      sshCalls.push(args)
      sshEnvs.push(options?.env)
      return nextResults.shift() ?? 0
    })

    const opts = { cacheDir: dir, socketDir: sockDir, accountId: 'gg_12345', runSsh, keygen }

    // 1. Cold call: generates key once, uploads & fetches grant, runs ssh with ControlMaster.
    expect(await sandboxSsh(api, box.id, 'echo 1', 'ssh.box.evot.ai', opts)).toBe(0)
    expect(keygen).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledTimes(2)
    expect(sshCalls[0]).toContain('ControlMaster=auto')
    expect(sshCalls[0]).toContain('ControlPersist=300')

    // 2. Warm call: 0 API calls, 0 keygen calls.
    expect(await sandboxSsh(api, box.id, 'echo 2', 'ssh.box.evot.ai', opts)).toBe(0)
    expect(keygen).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledTimes(2)

    // 3. Remote command exit 1: NOT retried, 0 API calls.
    expect(await sandboxSsh(api, box.id, 'false', 'ssh.box.evot.ai', opts)).toBe(1)
    expect(api).toHaveBeenCalledTimes(2)
    expect(runSsh).toHaveBeenCalledTimes(3)

    // 4. SSH transport error 255: invalidates grant, reuses keypair, refreshes grant once, retries -> 0.
    expect(await sandboxSsh(api, box.id, 'echo 4', 'ssh.box.evot.ai', opts)).toBe(0)
    expect(keygen).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledTimes(4)
    expect(runSsh).toHaveBeenCalledTimes(5)

    // 5. Gateway exit 1 on live ControlMaster with revoked grant stderr: recovers just like 255!
    expect(await sandboxSsh(api, box.id, 'echo 5', 'ssh.box.evot.ai', opts)).toBe(0)
    expect(keygen).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledTimes(6)
    expect(runSsh).toHaveBeenCalledTimes(7)

    // 6. Renamed machine: SendEnv forwards expectedName and name mismatch returns 255 with 0 extra API calls.
    expect(await sandboxSsh(api, box.id, 'echo 6', 'ssh.box.evot.ai', { ...opts, expectedName: 'old-name' })).toBe(255)
    expect(sshCalls[7]).toContain('SendEnv=BENDBOX_EXPECTED_NAME')
    expect(sshEnvs[7]).toEqual({ BENDBOX_EXPECTED_NAME: 'old-name' })
    expect(api).toHaveBeenCalledTimes(6)
    expect(runSsh).toHaveBeenCalledTimes(8)

    // 5. Name cache respects account isolation and unique names.
    await writeCachedMachineNames('gg_12345', [{ name: 'meta', id: box.id }, { name: 'dup', id: '1111111111111111' }, { name: 'dup', id: '2222222222222222' }], dir)
    expect(await readCachedMachineId('gg_12345', 'meta', dir)).toBe(box.id)
    expect(await readCachedMachineId('gg_12345', 'dup', dir)).toBeNull()
    expect(await readCachedMachineId('gh_99999', 'meta', dir)).toBeNull()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sandbox_propose allows creating multiple distinct sandboxes in one turn, but stops after a cancel or duplicate', async () => {
  const created: unknown[] = []
  let seq = 0
  const api = mock(async (path: string, body?: Record<string, unknown>) => {
    if (path === '/api/v1/images') return { images }
    if (path === '/api/v1/machines' && body === undefined) return { machines: created }
    if (path === '/api/v1/machines' && body) {
      const m = { id: `000000000000000${++seq}`, name: String(body.name), state: 'running' }
      created.push(m)
      return m
    }
    return {}
  })
  const guide = sandboxGuide(answer('Confirm'), async () => api)
  const first = await guide.dispatch({ ...call, arguments: { name: 'meta' } })
  const second = await guide.dispatch({ ...call, arguments: { name: 'query' } })
  const dup = await guide.dispatch({ ...call, arguments: { name: 'query' } })
  expect(first.is_error).toBe(false)
  expect(first.content[0]?.text).toStartWith('Created meta · running')
  expect(second.is_error).toBe(false)
  expect(second.content[0]?.text).toStartWith('Created query · running')
  expect(dup.is_error).toBe(true)
  expect(dup.content[0]?.text).toContain('already created')
})
