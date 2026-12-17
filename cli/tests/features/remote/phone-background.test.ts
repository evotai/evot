import { expect, mock, test } from 'bun:test'
import { backgroundPanel } from '../../../src/features/remote/phone-background.js'
import { stepTray } from '../../../src/features/remote/phone-steps.js'
import { parseRemoteAction } from '../../../src/features/remote/protocol.js'

test('the composer status row opens live background output and clears when the task finishes', () => {
  const statusButton = { hidden:true, textContent:'', ariaLabel:'', onclick() {} }
  const panel = {
    open:false, onclose() {},
    showModal() { this.open = true },
    close() { this.open = false; this.onclose() },
  }
  const output = { hidden:true, textContent:'', scrollHeight:60, scrollTop:0, clientHeight:60 }
  const subtitle = { textContent:'' }
  const mark = () => ({hidden:true, running:false, toggleAttribute(_attr: string, enabled: boolean) { this.running = enabled }})
  const outputActivity = mark()
  const nodes = new Map<string, object>([
    ['bgStatus', statusButton], ['bgPanel', panel], ['bgOutput', output], ['bgSubtitle', subtitle],
    ['bgTitle', {}], ['bgOutputActivity', outputActivity],
    ['bgTasks', {querySelectorAll: () => []}], ['allTasks', {}], ['closeBg', {}],
  ])
  const refresh = mock(() => {})
  const ui = backgroundPanel({ getElementById: (id: string) => nodes.get(id) }, refresh)
  expect(ui.open()).toBe(false)
  expect(panel.open).toBe(false)
  const task = { id:'shell-id', title:'Run tests', status:'running · 3s' }
  ui.setConnected(true)
  ui.render({ tasks:[task] })
  expect(statusButton).toMatchObject({hidden:false, textContent:'1 task', ariaLabel:'Open background tasks: 1 task running'})
  expect(ui.open()).toBe(true)
  expect(panel.open).toBe(true)
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(ui.selected).toBe(task.id)
  expect(output).toMatchObject({ hidden:false, textContent:'Loading task output…' })
  ui.setConnected(false)
  expect(output.textContent).toBe('Reconnecting to load task output…')
  ui.setConnected(true)
  ui.render({ tasks:[task] })
  expect(output.textContent).toBe('No task output available yet.')
  ui.render({ tasks:[task], output:{ id:task.id, text:'Compiling…' } })
  expect(subtitle.textContent).toBe('Run tests · running · 3s')
  expect(outputActivity).toMatchObject({hidden:false, running:true})
  expect(output).toMatchObject({ hidden:false, textContent:'Compiling…' })
  ui.render({ tasks:[{ ...task, status:'running · 10s' }], output:{ id:task.id, text:'Testing…' } })
  expect(subtitle.textContent).toBe('Run tests · running · 10s')
  expect(output.textContent).toBe('Testing…')
  panel.close()
  expect(ui.selected).toBeNull()
  expect(refresh).toHaveBeenCalledTimes(2)
  statusButton.onclick()
  expect(ui.selected).toBe(task.id)
  expect(output.textContent).toBe('Loading task output…')

  ui.setConnected(false)
  expect(outputActivity.running).toBe(false)
  ui.render(null)
  expect(statusButton).toMatchObject({hidden:true, textContent:'', ariaLabel:''})
  expect(panel.open).toBe(false)
  expect(ui.selected).toBeNull()
  expect(output.textContent).toBe('')
})

test('inline active strip shows running tasks + timers, jumps 1-tap to detail, stays open on settle, and supports stop-task', () => {
  type FakeEl = {
    tag: string
    className: string
    textContent: string
    hidden: boolean
    dataset: Record<string, string>
    attrs: Record<string, string>
    children: FakeEl[]
    onclick?: () => void
    setAttribute(k: string, v: string): void
    toggleAttribute(k: string, on?: boolean): void
    append(...nodes: FakeEl[]): void
    replaceChildren(...nodes: FakeEl[]): void
    querySelectorAll(sel: string): FakeEl[]
  }
  const makeEl = (tag = 'div'): FakeEl => ({
    tag,
    className: '',
    textContent: '',
    hidden: false,
    dataset: {},
    attrs: {},
    children: [],
    setAttribute(k, v) { this.attrs[k] = v },
    toggleAttribute(k, on) { if (on) this.attrs[k] = ''; else delete this.attrs[k] },
    append(...nodes) { this.children.push(...nodes) },
    replaceChildren(...nodes) { this.children = [...nodes] },
    querySelectorAll(sel) {
      return this.children.flatMap(c => (c.tag === sel ? [c] : []).concat(c.querySelectorAll(sel)))
    },
  })

  const statusButton = { hidden: true, textContent: '', ariaLabel: '', onclick() {} }
  const strip = makeEl('div')
  strip.hidden = true
  const panel = {
    open: false, onclose() {},
    showModal() { this.open = true },
    close() { this.open = false; this.onclose() },
  }
  const output = { hidden: true, textContent: '', scrollHeight: 60, scrollTop: 0, clientHeight: 60 }
  const subtitle = { textContent: '' }
  const title = { textContent: '' }
  const meta = makeEl('div')
  meta.hidden = true
  const triggerBtn = makeEl('button')
  triggerBtn.hidden = true
  const stopBtn = makeEl('button')
  stopBtn.hidden = true
  const outputActivity = makeEl('evot-activity')
  outputActivity.hidden = true
  const list = makeEl('div')
  const allTasks = makeEl('button')
  allTasks.hidden = true
  const closeBg = makeEl('button')

  const nodes = new Map<string, object>([
    ['bgStatus', statusButton], ['bgStrip', strip], ['bgPanel', panel], ['bgOutput', output],
    ['bgSubtitle', subtitle], ['bgTitle', title], ['bgMeta', meta], ['triggerTask', triggerBtn], ['stopTask', stopBtn],
    ['bgOutputActivity', outputActivity], ['bgTasks', list], ['allTasks', allTasks], ['closeBg', closeBg],
  ])
  const doc = {
    getElementById: (id: string) => nodes.get(id),
    createElement: (tag: string) => makeEl(tag),
  }
  const refresh = mock(() => {})
  const stopped: string[] = []
  const triggered: string[] = []
  const ui = backgroundPanel(doc, refresh, (taskId: string) => stopped.push(taskId), undefined, (taskId: string) => triggered.push(taskId))
  ui.setConnected(true)

  const timer = {
    id: 'tmr-1', kind: 'timer' as const, live: true, clock: '[11:32:41]',
    title: '10m timer (cancels on any task)', status: 'running · 7m 42s', tone: 'active' as const,
  }
  const shell = {
    id: 'sh-1', kind: 'shell' as const, live: true, clock: '[10:30:13]',
    title: 'ssh db0-aws "SELECT 1"', status: 'running · 1h 2m',
  }
  const recent = {
    id: 'sh-old', kind: 'shell' as const, live: false, clock: '[10:15:00]',
    title: 'cargo test', status: 'exit 0 · 48s',
  }

  ui.render({ chip: '2 running', subtitle: '2 running · 1 recent', runningCount: 2, tasks: [timer, shell, recent] })
  // Inline strip shows only live items (2 rows, newest first).
  expect(strip.hidden).toBe(false)
  expect(strip.children).toHaveLength(2)
  expect(strip.children[0]!.dataset.id).toBe('tmr-1')
  expect(strip.children[1]!.dataset.id).toBe('sh-1')
  expect(statusButton.textContent).toBe('2 tasks')

  // 1-tap on timer row jumps straight to timer detail with Run now + Cancel timer buttons.
  strip.children[0]!.onclick?.()
  expect(panel.open).toBe(true)
  expect(ui.selected).toBe('tmr-1')
  expect(title.textContent).toBe('Scheduled timer')
  expect(triggerBtn.hidden).toBe(false)
  expect(stopBtn.hidden).toBe(false)
  expect(stopBtn.textContent).toBe('Cancel timer')

  // Clicking Run now invokes onTriggerTask with exact task id.
  triggerBtn.onclick?.()
  expect(triggered).toEqual(['tmr-1'])

  // Clicking Cancel timer invokes onStopTask with exact task id.
  stopBtn.onclick?.()
  expect(stopped).toEqual(['tmr-1'])

  // Shell tasks hide Run now and only show Stop.
  strip.children[1]!.onclick?.()
  expect(triggerBtn.hidden).toBe(true)
  expect(stopBtn.hidden).toBe(false)
  expect(stopBtn.textContent).toBe('Stop')

  // Return to timer and settle it -> drawer stays open, both action buttons hide.
  strip.children[0]!.onclick?.()
  ui.render({
    chip: '1 running',
    subtitle: '1 running · 2 recent',
    runningCount: 1,
    tasks: [shell, { ...timer, live: false, status: 'cancelled by user · 2m' }, recent],
    output: { id: 'tmr-1', kind: 'timer', live: false, meta: ['Cancel on: any background task completion'], text: 'Wakeup prompt\nCheck progress' },
  })
  expect(panel.open).toBe(true)
  expect(triggerBtn.hidden).toBe(true)
  expect(stopBtn.hidden).toBe(true)
  expect(outputActivity.hidden).toBe(true)
  expect(meta.hidden).toBe(false)
  expect(meta.textContent).toContain('Cancel on: any background task completion')

  // Back to list shows Running and Recent group headings.
  allTasks.onclick?.()
  expect(list.children.some(c => c.className === 'bg-group-head' && c.textContent === 'Running (1)')).toBe(true)
  expect(list.children.some(c => c.className === 'bg-group-head' && c.textContent === 'Recent (2)')).toBe(true)
})

test('waiting-for-input banner, daemon title, and send-task-input + EOF controls in backgroundPanel', () => {
  type FakeEl = {
    tag: string
    className: string
    textContent: string
    value: string
    hidden: boolean
    dataset: Record<string, string>
    attrs: Record<string, string>
    children: FakeEl[]
    onclick?: () => void
    onsubmit?: (e: { preventDefault(): void }) => void
    setAttribute(k: string, v: string): void
    toggleAttribute(k: string, on?: boolean): void
    append(...nodes: FakeEl[]): void
    replaceChildren(...nodes: FakeEl[]): void
    querySelectorAll(sel: string): FakeEl[]
  }
  const makeEl = (tag = 'div'): FakeEl => ({
    tag,
    className: '',
    textContent: '',
    value: '',
    hidden: false,
    dataset: {},
    attrs: {},
    children: [],
    setAttribute(k, v) { this.attrs[k] = v },
    toggleAttribute(k, on) { if (on) this.attrs[k] = ''; else delete this.attrs[k] },
    append(...nodes) { this.children.push(...nodes) },
    replaceChildren(...nodes) { this.children = [...nodes] },
    querySelectorAll(sel) {
      return this.children.flatMap(c => (c.tag === sel ? [c] : []).concat(c.querySelectorAll(sel)))
    },
  })

  const statusButton = { hidden: true, textContent: '', ariaLabel: '', onclick() {} }
  const strip = makeEl('div')
  strip.hidden = true
  const panel = {
    open: false, onclose() {},
    showModal() { this.open = true },
    close() { this.open = false; this.onclose() },
  }
  const output = { hidden: true, textContent: '', scrollHeight: 60, scrollTop: 0, clientHeight: 60 }
  const subtitle = { textContent: '' }
  const title = { textContent: '' }
  const promptBanner = makeEl('div')
  promptBanner.hidden = true
  const inputForm = makeEl('form')
  inputForm.hidden = true
  const stdinField = makeEl('input')
  const eofBtn = makeEl('button')
  const outputActivity = makeEl('evot-activity')
  outputActivity.hidden = true
  const list = makeEl('div')
  const allTasks = makeEl('button')
  allTasks.hidden = true
  const closeBg = makeEl('button')

  const nodes = new Map<string, object>([
    ['bgStatus', statusButton], ['bgStrip', strip], ['bgPanel', panel], ['bgOutput', output],
    ['bgSubtitle', subtitle], ['bgTitle', title], ['bgPromptBanner', promptBanner],
    ['bgInputForm', inputForm], ['bgStdin', stdinField], ['bgSendEof', eofBtn],
    ['bgOutputActivity', outputActivity], ['bgTasks', list], ['allTasks', allTasks], ['closeBg', closeBg],
  ])
  const doc = {
    getElementById: (id: string) => nodes.get(id),
    createElement: (tag: string) => makeEl(tag),
  }
  const sent: Array<{ taskId: string; input: string; closeStdin: boolean }> = []
  const ui = backgroundPanel(
    doc,
    () => {},
    () => {},
    (taskId: string, input: string, closeStdin: boolean) => sent.push({ taskId, input, closeStdin }),
  )
  ui.setConnected(true)

  const promptTask = {
    id: 'sh-prompt',
    kind: 'shell' as const,
    live: true,
    waitingForInput: 'Proceed? [y/N]',
    title: 'npm init',
    status: 'waiting for input',
    tone: 'warn' as const,
  }
  const daemonTask = {
    id: 'sh-daemon',
    kind: 'shell' as const,
    live: true,
    isDaemon: true,
    title: 'npm run dev',
    status: 'daemon',
    tone: 'active' as const,
  }

  ui.render({ chip: '2 running', runningCount: 2, tasks: [promptTask, daemonTask] })
  expect(strip.children[0]!.dataset.waiting).toBe('true')
  expect(strip.children[1]!.dataset.daemon).toBe('true')

  // Open prompting shell: banner + highlighted stdin form appear.
  strip.children[0]!.onclick?.()
  expect(promptBanner.hidden).toBe(false)
  expect(promptBanner.textContent).toBe('Waiting for input: Proceed? [y/N]')
  expect(inputForm.hidden).toBe(false)
  expect('data-waiting' in inputForm.attrs).toBe(true)

  // Submit stdin line -> appends newline and clears input.
  stdinField.value = 'yes'
  inputForm.onsubmit?.({ preventDefault() {} })
  expect(stdinField.value).toBe('')
  expect(sent).toEqual([{ taskId: 'sh-prompt', input: 'yes\n', closeStdin: false }])

  // Click EOF -> sends empty input with closeStdin=true.
  eofBtn.onclick?.()
  expect(sent[1]).toEqual({ taskId: 'sh-prompt', input: '', closeStdin: true })

  // Switch to daemon task -> title reads "Daemon task" and prompt banner hides.
  allTasks.onclick?.()
  const daemonRow = list.children.find(c => c.dataset.id === 'sh-daemon')
  daemonRow?.onclick?.()
  expect(title.textContent).toBe('Daemon task')
  expect(promptBanner.hidden).toBe(true)
  expect(inputForm.hidden).toBe(false)
})

test('phone stepTray renders windowed checklist aligned with TUI step-tray', () => {
  type FakeEl = {
    tag: string
    className: string
    textContent: string
    hidden: boolean
    dataset: Record<string, string>
    children: FakeEl[]
    ownerDocument: { createElement(tag: string): FakeEl }
    setAttribute(): void
    append(...nodes: FakeEl[]): void
    replaceChildren(...nodes: FakeEl[]): void
  }
  const doc = {
    createElement(tag: string): FakeEl {
      return {
        tag,
        className: '',
        textContent: '',
        hidden: false,
        dataset: {},
        children: [],
        ownerDocument: doc,
        setAttribute() {},
        append(...nodes) { this.children.push(...nodes) },
        replaceChildren(...nodes) { this.children = [...nodes] },
      }
    },
  }
  const container = doc.createElement('div')
  container.hidden = true
  const tray = stepTray(container)

  tray.render({
    progress: '1/4 steps',
    earlier: 1,
    more: 1,
    items: [
      { title: 'Build panel', status: 'in_progress' },
      { title: 'Run checks', status: 'pending' },
    ],
  })
  expect(container.hidden).toBe(false)
  expect(container.children).toHaveLength(4)
  // First row carries the ⎿ tree connector, subsequent rows keep empty prefix.
  expect(container.children[0]!.children[0]!.textContent).toBe('⎿')
  expect(container.children[0]!.children[1]!.textContent).toBe('⋮ 1 earlier')
  expect(container.children[1]!.dataset.status).toBe('in_progress')
  expect(container.children[1]!.children[0]!.textContent).toBe('')
  expect(container.children[1]!.children[1]!.textContent).toBe('●')
  expect(container.children[1]!.children[2]!.textContent).toBe('Build panel')
  expect(container.children[2]!.children[1]!.textContent).toBe('○')
  expect(container.children[3]!.children[1]!.textContent).toBe('⋮ 1 more')

  tray.render(null)
  expect(container.hidden).toBe(true)
  expect(container.children).toHaveLength(0)
})

test('parseRemoteAction validates send-task-input payloads strictly', () => {
  expect(parseRemoteAction({ generation: 1, kind: 'send-task-input', taskId: 'task-1', input: 'yes\n' }))
    .toEqual({ generation: 1, kind: 'send-task-input', taskId: 'task-1', input: 'yes\n' })
  expect(parseRemoteAction({ generation: 1, kind: 'send-task-input', taskId: 'task-1', input: '', closeStdin: true }))
    .toEqual({ generation: 1, kind: 'send-task-input', taskId: 'task-1', input: '', closeStdin: true })
  expect(parseRemoteAction({ generation: 1, kind: 'send-task-input', taskId: 'task-1', input: '' })).toBeNull()
  expect(parseRemoteAction({ generation: 1, kind: 'send-task-input', taskId: '../bad', input: 'y\n' })).toBeNull()
  expect(parseRemoteAction({ generation: 1, kind: 'send-task-input', taskId: 'task-1', input: '\x1b[31m' })).toBeNull()
})
