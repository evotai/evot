import { expect, test } from 'bun:test'
import { enterIntent } from '../../../src/features/remote/phone-editor.js'
import { commandMenu, helpEntries, phoneCompletion } from '../../../src/features/remote/phone-commands.js'
import { createPickers } from '../../../src/features/remote/phone-picker.js'
import { composerTab, draftHintText, inlineSuggestion, tabIntent } from '../../../src/features/remote/phone-composer-keys.js'
import { phoneCommandHints, phoneCommands } from '../../../src/term/app/remote/commands.js'
import old from '../../fixtures/contracts/remote-composer-legacy.json'

const running = {...old,input:'steer',composerKeys:{queue:true},commands:[{name:'/review',prefix:'/rev'}]}
const plain = {choices:false,photos:0,ghost:''}
test('inline feedback is never insertable and respects local drafts, dismissal, and older hosts', () => {
  const hint = '· nothing to suggest · ⇥ retry', empty = {...old, suggestionHint:hint}
  expect(inlineSuggestion(empty,true,'')).toEqual({key:hint,candidate:'',text:hint})
  expect(inlineSuggestion(empty,true,hint)).toBeNull()
  expect(inlineSuggestion({...old,suggestionHint:'no suggestion'},true,'')).toBeNull()
  for (const view of [{...empty,input:null},{...empty,ask:{id:'ask'}},null]) expect(inlineSuggestion(view,true,'')).toBeNull()
  const ready = {...old, suggestion:'Run tests.'}
  expect(inlineSuggestion(ready,true,'')?.candidate).toBe(ready.suggestion) // old host: candidate only
  expect(inlineSuggestion(ready,false,'')).toBeNull() // user typed, composing, or attached a photo while waiting
  expect(inlineSuggestion(ready,true,ready.suggestion)).toBeNull()
  expect(inlineSuggestion({...ready,suggestionHint:'· suggesting…'},true,'')).toMatchObject({candidate:ready.suggestion,text:'Run tests.'})
})

test('only one line of guidance owns the empty field, and none paints over typing or IME', () => {
  const preview = {text:'Can you help me debug some code?'}
  expect(draftHintText(true, old, null, 0)).toBe('Ask anything about this project…')
  expect(draftHintText(true, old, preview, 2)).toBe(preview.text)
  expect(draftHintText(false, old, preview, 2)).toBe('')
  expect(draftHintText(true, running, {text:'· nothing to suggest · ⇥ retry'}, 0)).toBe('· nothing to suggest · ⇥ retry')
  expect(draftHintText(true, running, null, 2)).toBe('2 messages queued')
  expect(draftHintText(true, running, null, 0)).toBe('Steer the active run…')
  expect(draftHintText(true, {...old, input:null}, null, 0)).toBe('Waiting for computer…')
})

test('Tab never submits an idle/legacy draft, an unfinished command or a file completion', () => {
  const tab = (text:string) => tabIntent(running,text,text.length,plain)
  expect(tab('next step')).toBe('Send after'); expect(tab('/rev inspect')).toBe('Send after')
  for (const text of ['hello @name','read src/main.rs','read "./a path"','read ./a\\ path','/unknown command','   ']) expect(tab(text)).toBeNull()
  expect(tab('inspect https://example.org/a')).toBe('Send after'); expect(tab('done 2/3')).toBe('Send after')
  expect(tabIntent(running,'/rev',4,{...plain,choices:true})).toBe('Complete')
  expect(tabIntent(old,'next step',9,plain)).toBeNull(); expect(tabIntent(null,'hi',2,plain)).toBeNull()
  expect(tabIntent({...old,composerKeys:{suggest:true}},'',0,plain)).toBe('Suggest')
  expect(tabIntent({...old,composerKeys:{suggest:true}},'',0,{...plain,ghost:'Run tests.'})).toBeNull()
  expect(tabIntent(running,'',0,{...plain,photos:1})).toBe('Send after')
})

test('showing builtins in the shared hint catalog does not let them queue', () => {
  const catalog = phoneCommandHints([{name:'harden',dir:'/private/fixture',command:{description:'Review a plan'}}])
  const view = {...running,slashHints:{catalog,forked:false,inventory:{models:[],sessions:[]}}}
  for (const text of ['/share team', '/restart now', '/remote off', '/remote hide', '/skill list']) {
    expect(tabIntent(view,text,text.length,plain)).toBeNull()
  }
  const task = '/ha check edge cases'
  expect(tabIntent(view,task,task.length,plain)).toBe('Send after')
  expect(tabIntent(view,'/schedule every hour check CI',29,plain)).toBe('Send after')
  expect(tabIntent(view,'/sc check CI',12,plain)).toBe('Send after')

  // Idle non-empty drafts and argument-taking slash commands offer AI Suggest/Next/Accept on Tab (1:1 with TUI).
  const idleSuggest = {...old, input:'send', composerKeys:{suggest:true}, slashHints:{catalog,forked:false,inventory:{models:[],sessions:[]}}}
  for (const text of ['/schedule ', '/btw ', '/compact ', '/sandbox ', '/harden inspect ', 'Fix the ']) {
    expect(tabIntent(idleSuggest, text, text.length, plain), text).toBe('Suggest')
  }
  for (const text of ['/remote ', '/share ', '/new ', '/unknown ', 'read src/main.rs', 'ping @user']) {
    expect(tabIntent(idleSuggest, text, text.length, plain), text).toBeNull()
  }
  expect(tabIntent(idleSuggest, '/schedule ', 10, {...plain, draftGhost:'every hour check CI', draftCount:3})).toBe('Next')
  expect(tabIntent(idleSuggest, '/schedule ', 10, {...plain, draftGhost:'every hour check CI', draftCount:1})).toBe('Accept')
  expect(tabIntent(idleSuggest, '/schedule ', 10, {...plain, draftPending:true})).toBeNull()
})

test('only unmodified Tab is intercepted by the accessory; typing, Shift+Tab and IME stay native', () => {
  const calls:string[] = [], button = {hidden:false,disabled:false,lastElementChild:{textContent:''},onclick(){},addEventListener(){}},
    doc = {activeElement:null as object | null}, draft = {ownerDocument:doc,value:'later',selectionStart:5,addEventListener(){},focus(){}}
  const tab = composerTab(draft,button,{commands:{hasChoices:false}, queue:()=>calls.push('queue'), disarm(){}, suggest(){},changed(){}})
  draft.value = ''; const idle = {...old,composerKeys:{suggest:true}}
  tab.render(idle,false,0,''); expect(button.hidden).toBe(true)
  doc.activeElement = draft; tab.render(idle,false,0,''); expect(button.hidden).toBe(false)
  tab.render(idle,true,0,''); expect(button.hidden).toBe(true)
  draft.value = 'later'; tab.render(old,false,0,''); expect(button.hidden).toBe(true)
  tab.render(running,false,0,''); expect(button.hidden).toBe(false); expect(button.lastElementChild.textContent).toBe('Send after')
  for (const e of [{key:'Tab',shiftKey:true},{key:'Tab',isComposing:true},{key:'Tab',keyCode:229},{key:'k',ctrlKey:true},{key:'ArrowDown'},{key:'d',altKey:true}])
    expect(tab.keydown(e)).toBe(false)
  expect(calls).toBeEmpty(); expect(tab.keydown({key:'Tab',preventDefault(){}})).toBe(true); button.onclick()
  expect(calls).toEqual(['queue','queue'])
  tab.setCompact(true); tab.render(running,false,0,''); expect(button.hidden).toBe(true)
  button.onclick(); expect(tab.keydown({key:'Tab'})).toBe(false); expect(calls).toHaveLength(2)
  tab.setCompact(false); expect(button.hidden).toBe(false); button.onclick(); expect(calls).toHaveLength(3)
})

test('a visible suggestion leaves Tab to native focus navigation, without cycling', () => {
  let next = 0
  const draft = {value:'', selectionStart:0, addEventListener(){}, focus(){throw Error('unexpected focus')}}
  const button = {hidden:true, disabled:true, lastElementChild:{textContent:''}, onclick(){}, addEventListener(){}}
  const tab = composerTab(draft,button,{commands:{hasChoices:false}, suggest(){next++}, disarm(){}})
  tab.render({...old,composerKeys:{suggest:true}},false,0,'First')
  expect(button.hidden).toBe(true)
  expect(tab.keydown({key:'Tab',preventDefault(){}})).toBe(false)
  expect(next).toBe(0); expect(draft.value).toBe('')
})

test('tapping a suggestion inserts only the current candidate, without cycling or sending', () => {
  const draft = {value:'', selectionStart:0, maxLength:8192, ownerDocument:{}, focus(){}, addEventListener(){},
    setSelectionRange(){}, setRangeText(text:string){this.value = text}}
  const button = {lastElementChild:{textContent:''},addEventListener(){}}
  const tab = composerTab(draft,button,{commands:{hasChoices:false},changed(){}})
  tab.render(old,false,0,'First'); tab.accept()
  expect(draft.value).toBe('First'); draft.value = 'my draft'; tab.accept(); expect(draft.value).toBe('my draft')
  draft.value = ''; tab.render(old,true,0,'Second'); tab.accept(); expect(draft.value).toBe('')
})

function menuHarness(view: object, pickers: unknown = null) {
  const doc = {createElement: (tag: string) => new Element(tag)}
  class Element {
    ownerDocument = doc
    children: Element[] = []
    attributes: Record<string, string> = {}
    hidden = true
    disabled = false
    textContent = ''
    innerHTML = ''
    className = ''
    dataset: Record<string, string> = {}
    scrollTop = 0
    onclick?: () => void
    constructor(readonly tag: string) {}
    addEventListener() {}
    append(...children: (Element | string)[]) { for (const child of children) if (typeof child !== 'string') this.children.push(child) }
    replaceChildren() { this.children.length = 0 }
    querySelectorAll(tag: string) { return this.children.filter(child => child.tag === tag) }
    setAttribute(name: string, value: string) { this.attributes[name] = value }
    toggleAttribute() {}
    scrollIntoView() {}
  }
  const panel = new Element('panel')
  const draft = {value:'',selectionStart:0,selectionEnd:0,maxLength:8192,ownerDocument:doc,
    focus(){},setAttribute(){},removeAttribute(){},
    setSelectionRange(start:number,end:number) { this.selectionStart = start; this.selectionEnd = end },
    setRangeText(text:string,start:number,end:number) {
      this.value = this.value.slice(0,start) + text + this.value.slice(end)
      this.setSelectionRange(start+text.length,start+text.length)
    }}
  const commands = commandMenu(draft,panel,() => commands.render(view),pickers as never)
  const type = (text: string) => { draft.value = text; draft.setSelectionRange(text.length,text.length); commands.render(view) }
  const press = (key:string) => commands.keydown({key,target:draft,preventDefault(){}})
  const labels = () => panel.querySelectorAll('button').map(b => b.children.find(c => c.tag === 'strong')?.textContent)
  return {panel, draft, commands, type, press, labels}
}

test('slash commands hint and complete inline inside the input box without popping up a menu', () => {
  const view = {slashHints:{catalog:phoneCommandHints([]),forked:false,inventory:{models:[],sessions:[]}}}
  const {panel, draft, commands, type} = menuHarness(view)
  type('/')
  expect(panel.hidden).toBe(true)
  expect(commands.hint).toContain('schedule')
  expect(commands.hint).not.toContain('remote')
  expect(commands.hint).not.toContain('login')
  type('/sc')
  expect(panel.hidden).toBe(true)
  expect(commands.hint).toBe('hedule  [<request>]')
  expect(commands.hasChoices).toBe(true)
  commands.complete()
  expect(draft.value).toBe('/schedule '); expect(panel.hidden).toBe(true)
  expect(commands.hint).toBe('  [<request>]')
  expect(commands.hasChoices).toBe(false)
  type('/share t')
  expect(panel.hidden).toBe(true)
  expect(commands.hint).toBe('eam')
  expect(commands.hasChoices).toBe(true)
  commands.complete()
  expect(draft.value).toBe('/share team '); expect(panel.hidden).toBe(true)
  type('/share t'); expect(commands.dismiss()).toBe(true); expect(commands.hint).toBe('')
  type('/share te'); expect(commands.hint).toBe('am') // editing re-enables inline hint
  type('/share team with more words'); expect(panel.hidden).toBe(true); expect(commands.hint).toBe('')
  type('note\n/share team'); expect(panel.hidden).toBe(true); expect(commands.hint).toBe('')
})

test('picker commands list their choices in the same panel, and a row runs its action', () => {
  const view = {commands:phoneCommands([]),slashHints:{catalog:phoneCommandHints([]),forked:false,inventory:{models:[],sessions:[]}}}
  const runs: string[] = [], targets: unknown[] = []
  const pickers = {
    list: (target: {kind: string, query: string}) => { targets.push(target); return {rows:[
      {key:'a', icon:'model', label:`${target.kind} one`, group:'local', current:true},
      {key:'b', icon:'model', label:`${target.kind} two`, group:'local', detail:'slow'},
    ], status:''} },
    run: (target: {kind: string, forced?: boolean}, row: {label: string}) => { runs.push(`${target.kind}${target.forced ? '!' : ''}:${row.label}`) },
    more: () => false, close: () => {},
  }
  const {panel, type, press, commands, labels} = menuHarness(view, pickers)
  type('/resume ab')
  expect(targets.at(-1)).toEqual({kind:'sessions', query:'ab'}); expect(labels()).toEqual(['sessions one','sessions two'])
  // agy's trailing label: a row's group sits at its right edge, after any current-choice check.
  const end = (i: number) => panel.querySelectorAll('button')[i]!.children.find(c => c.className === 'menu-end')!
  expect(end(0).children.map(c => [c.className, c.textContent])).toEqual([['menu-trailing','local'], ['menu-check','✓']])
  expect(end(1).children.map(c => c.textContent)).toEqual(['local'])
  expect(panel.querySelectorAll('button')[0]?.attributes['aria-current']).toBe('true')
  expect(press('ArrowDown')).toBe(true); expect(press('Enter')).toBe(true)
  expect(runs).toEqual(['sessions:sessions two'])
  type('/model '); expect(labels()).toEqual(['model one','model two'])
  type('/new '); expect(targets.at(-1)).toEqual({kind:'new', query:''})
  type('/compact '); expect(labels()).not.toContain('new one')
  type('draft text'); commands.open('model')
  expect(labels()).toEqual(['model one','model two'])
  panel.querySelectorAll('button')[1]!.onclick!()
  expect(runs.at(-1)).toBe('model!:model two'); expect(panel.hidden).toBe(true)
  commands.open('model'); commands.open('model'); expect(panel.hidden).toBe(true) // a second tap closes it
})

test('the model panel shows thinking levels as one row that applies a level and closes', () => {
  const view = {commands:phoneCommands([]),slashHints:{catalog:phoneCommandHints([]),forked:false,inventory:{models:[],sessions:[]}}}
  const levels: string[] = []
  const pickers = {
    list: () => ({rows:[{key:'a', icon:'model', label:'One', current:true}], status:'',
      levels:[{value:'low', label:'Low', current:false}, {value:'high', label:'High', current:true}]}),
    run(){}, more: () => false, close(){}, effort: (level: string) => { levels.push(level) },
  }
  const {panel, commands, labels, type} = menuHarness(view, pickers)
  type(''); commands.open('model')
  const row = panel.children.find(c => c.className === 'menu-levels')!
  expect(row.children.filter(c => c.tag === 'button').map(c => [c.textContent, c.attributes['aria-checked']])).toEqual([['Low','false'], ['High','true']])
  expect(labels()).toEqual(['One']) // the level row is not a list row
  row.children.filter(c => c.tag === 'button')[0]!.onclick!()
  expect(levels).toEqual(['low']); expect(panel.hidden).toBe(true)
})

test('selecting a thinking-capable model steps into its thinking level picker, and effort opens directly', () => {
  const view = {
    commands: phoneCommands([]),
    slashHints: { catalog: phoneCommandHints([]), forked: false, inventory: { models: [], sessions: [] } },
    models: {
      active: 'p:fast',
      effort: 'medium',
      revision: 'r1',
      pending: null,
      options: [
        { spec: 'p:fast', label: 'Fast', group: 'Cloud', levels: [], warning: '' },
        { spec: 'p:opus', label: 'Opus', group: 'Cloud', levels: ['low', 'medium', 'high'], defaultEffort: 'high', warning: '' },
      ],
    },
  }
  const calls: Array<unknown[]> = []
  const pickers = createPickers({
    api: async () => ({ json: async () => ({}) }),
    changed() {},
    choose() {},
    selectModel: (spec: string, fromButton: boolean, effort?: string) => calls.push(['model', spec, fromButton, effort]),
    selectEffort: (effort: string) => calls.push(['effort', effort]),
    selection: () => ({ terminal: null, session: null }),
  })
  const { panel, commands, labels, type } = menuHarness(view, pickers)

  // Step 1: open model picker -> choose Opus -> transitions to Step 2 (Thinking · Opus) with ‹ Models back button.
  type(''); commands.open('model')
  expect(labels()).toEqual(['Fast', 'Opus'])
  const modelButtons = panel.querySelectorAll('button').filter(b => b.id?.startsWith('completion-'))
  modelButtons[1]!.onclick!()
  expect(panel.hidden).toBe(false)
  expect(calls).toEqual([]) // not committed until thinking level is picked
  const head = panel.children.find(c => c.className === 'menu-picker-head')!
  expect(head.children.find(c => c.className === 'menu-back')?.textContent).toBe('‹ Models')
  expect(head.children.find(c => c.className === 'menu-picker-title')?.textContent).toBe('Thinking · Opus')
  expect(labels()).toEqual(['Low', 'Medium', 'High'])

  // Clicking ‹ Models goes back to the model list.
  head.children.find(c => c.className === 'menu-back')!.onclick!()
  expect(labels()).toEqual(['Fast', 'Opus'])

  // Picking Fast (no thinking levels) applies immediately in 1 step and closes.
  panel.querySelectorAll('button').filter(b => b.id?.startsWith('completion-'))[0]!.onclick!()
  expect(calls).toEqual([['model', 'p:fast', true, undefined]])
  expect(panel.hidden).toBe(true)

  // Picking Opus -> Medium commits both spec and effort atomically in 1 call and closes.
  commands.open('model')
  panel.querySelectorAll('button').filter(b => b.id?.startsWith('completion-'))[1]!.onclick!()
  panel.querySelectorAll('button').filter(b => b.id?.startsWith('completion-'))[1]!.onclick!()
  expect(calls.at(-1)).toEqual(['model', 'p:opus', true, 'medium'])
  expect(panel.hidden).toBe(true)

  // Direct effort picker opens straight to the active model's levels without a back button.
  view.models.active = 'p:opus'
  commands.open('effort')
  const directHead = panel.children.find(c => c.className === 'menu-picker-head')!
  expect(directHead.children.find(c => c.className === 'menu-back')).toBeUndefined()
  expect(labels()).toEqual(['Low', 'Medium', 'High'])
  panel.querySelectorAll('button').filter(b => b.id?.startsWith('completion-'))[2]!.onclick!()
  expect(calls.at(-1)).toEqual(['effort', 'high'])
  expect(panel.hidden).toBe(true)
})

test('selected text and unavailable views suppress inline completion; old windows still work', () => {
  expect(phoneCompletion('/share pu',7,9,running)).toBeNull()
  expect(phoneCompletion('/review',7,7,null)).toBeNull()
  expect(phoneCompletion('/rev',4,4,running)?.hint).toBe('iew')
})

test('ordinary desktop Enter keeps continuation, software Return and modified Enter stay native', () => {
  const enter = {key:'Enter'}
  for (const [text,cursor] of [['```ts\nconst x = 1',6],['path\\ rest',5],['a\nb\\',0]] as const)
    expect(enterIntent(enter,'send',text,cursor,true)).toBe('continue')
  expect(enterIntent(enter,'send','```\nx\n```',9,true)).toBe('submit')
  expect(enterIntent(enter,'steer','a\\',2,true)).toBe('submit')
  expect(enterIntent(enter,'send','hi',2,false)).toBeNull()
  for (const prop of ['isComposing','shiftKey','metaKey','altKey','ctrlKey']) expect(enterIntent({...enter,[prop]:true},'send','hi',2,true)).toBeNull()
})

test('helpEntries lists Remote-runnable commands grouped cleanly and /help arguments carry descriptions', () => {
  const skills = [{ name: 'harden', dir: '/private/fixture', command: { description: 'Review a plan' } }]
  const view = { commands: phoneCommands(skills), slashHints: { catalog: phoneCommandHints(skills), forked: false, inventory: { models: [], sessions: [] } } }
  const all = helpEntries(view, '')
  const names = all.map(e => e.name)
  expect(names).toContain('/resume')
  expect(names).toContain('/model')
  expect(names).toContain('/schedule')
  expect(names).toContain('/sandbox')
  expect(names).toContain('/share')
  expect(names).toContain('/harden')
  expect(names).not.toContain('/remote')
  expect(names).not.toContain('/login')
  expect(names).not.toContain('/_mem')
  expect(all.find(e => e.name === '/model')?.group).toBe('Quick pickers')
  expect(all.find(e => e.name === '/schedule')).toMatchObject({ group: 'Commands', icon: 'schedule', args: '<request>' })
  expect(all.find(e => e.name === '/share')).toMatchObject({ group: 'Commands', icon: 'share' })
  expect(all.find(e => e.name === '/sandbox')).toMatchObject({ group: 'Commands', icon: 'sandbox' })
  expect(all.find(e => e.name === '/btw')).toMatchObject({ group: 'Commands', icon: 'btw' })
  expect(all.find(e => e.name === '/harden')?.group).toBe('Skills')
  expect(helpEntries(view, 'schedule').map(e => e.name)).toEqual(['/schedule'])
  expect(helpEntries(view, 'sandbox').map(e => e.name)).toEqual(['/sandbox'])
  const helpArgs = phoneCompletion('/help sa', 8, 8, view)
  expect(helpArgs?.items).toEqual([{ label: 'sandbox', value: 'sandbox ', detail: expect.stringContaining('Personal sandboxes') }])
})

test('composerTab accepts a non-empty draft suggestion on Right arrow and cycles on Tab', () => {
  const calls: string[] = []
  const button = { hidden: false, disabled: false, lastElementChild: { textContent: '' }, onclick() {}, addEventListener() {} }
  const doc = { activeElement: null as object | null }
  const draft = { ownerDocument: doc, value: '/schedule ', selectionStart: 10, selectionEnd: 10, addEventListener() {}, focus() {} }
  const view = { ...old, input: 'send', composerKeys: { suggest: true }, slashHints: { catalog: phoneCommandHints([]), forked: false, inventory: { models: [], sessions: [] } } }
  const tab = composerTab(draft, button, {
    commands: { hasChoices: false }, queue() {}, disarm() {}, changed() {},
    suggest: () => calls.push('suggest'), acceptDraft: () => calls.push('accept'),
  })
  tab.render(view, false, 0, '', { candidate: 'every hour check CI', count: 3, pending: false })
  expect(button.hidden).toBe(false)
  expect(button.lastElementChild.textContent).toBe('Next')
  expect(tab.keydown({ key: 'Tab', preventDefault() {} })).toBe(true)
  expect(tab.keydown({ key: 'ArrowRight', preventDefault() {} })).toBe(true)
  expect(calls).toEqual(['suggest', 'accept'])
  tab.render(view, false, 0, '', { candidate: 'only option', count: 1, pending: false })
  expect(button.lastElementChild.textContent).toBe('Accept')
  button.onclick()
  expect(calls).toEqual(['suggest', 'accept', 'accept'])
})
