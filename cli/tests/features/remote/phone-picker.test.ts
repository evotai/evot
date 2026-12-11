import { expect, test } from 'bun:test'
import { createPickers, effortLevels, folderRows, modelRows, pickerTarget, sessionRows, shortAge, SESSION_PAGE } from '../../../src/features/remote/phone-picker.js'

const kinds: Record<string, string> = { '/resume':'sessions', '/sessions':'sessions', '/model':'model', '/new':'new', '/help':'help' }
const kind = (token: string) => kinds[token] ?? null

test('a picker opens once the command is complete, with the rest of the line as its filter', () => {
  const at = (text: string) => pickerTarget(text, text.length, text.length, kind)
  expect(at('/resume')).toBeNull() // still choosing the command
  expect(at('/resume ')).toEqual({ kind:'sessions', query:'' })
  expect(at('/sessions  quota bug')).toEqual({ kind:'sessions', query:'quota bug' })
  expect(at('/resume --all')).toEqual({ kind:'sessions', query:'' })
  expect(at('/model gpt')).toEqual({ kind:'model', query:'gpt' })
  expect(at('/model gpt extra')).toBeNull()
  expect(at('/new ')).toEqual({ kind:'new', query:'' })
  for (const text of ['/help ', '/share ', 'fix /resume ', '/resume \nmore']) expect(at(text)).toBeNull()
  expect(pickerTarget('/resume ab', 3, 3, kind)).toBeNull() // caret inside the command
})

test('session rows keep the overview groups, mark the followed session and lock status-only rows', () => {
  const now = new Date(2026, 4, 2, 12).getTime()
  const rows = sessionRows({ rows: [
    { terminal:'t1', session:'s1', title:'Live', phase:'working', workspace:'/repo/evot', model:'Claude Opus 5.5', updatedAt:now },
    { session:'s2', title:'', workspace:'/repo/api', model:'gpt-5.4', updatedAt:now - 86_400_000 },
    { terminal:'t3', unshared:true, title:'Hidden', updatedAt:now },
  ] }, { selectedTerminal:'t1', selectedSession:'s1', now })
  expect(rows.map(r => [r.group, r.label, r.icon, r.current, !!r.disabled])).toEqual([
    ['Open on this computer', 'Live', 'session-active', true, false],
    ['Open on this computer', 'Hidden', 'session-open', false, true],
    ['Saved sessions', 'New conversation', 'session-saved', false, false],
  ])
  expect(rows[0]!.detail).toBe('evot · Claude Opus 5.5 · Running')
  expect(rows[2]!.detail).toBe('api · gpt-5.4')
  expect(rows[2]!.target).toEqual({ terminal:null, session:'s2' })
})

test('model and folder rows filter by the typed text and mark the current choice', () => {
  const models = { active:'a:one', options:[
    { spec:'a:one', label:'One', group:'a', warning:'' }, { spec:'b:two', label:'Two', group:'b', warning:'slow' },
  ] }
  expect(modelRows(models, '').map(r => [r.label, r.group, r.current, r.detail])).toEqual([['One','a',true,''], ['Two','b',false,'slow']])
  expect(modelRows(models, 'B:T').map(r => r.spec)).toEqual(['b:two'])
  const folders = [{ id:'f1', name:'evot', path:'/repo/evot', open:1, sessions:3 }, { id:'f2', name:'api', path:'/repo/api' }]
  expect(folderRows(folders, '', '/repo/api').map(r => [r.label, r.meta, r.current])).toEqual([['evot','1 open · 3 saved',false], ['api','',true]])
  expect(folderRows(folders, 'EVO').map(r => r.folder)).toEqual(['f1'])
})

test('sessions page in as the panel scrolls, and a new filter starts again from the first page', async () => {
  const requests: string[] = []
  let changes = 0
  const settle = () => new Promise(resolve => setTimeout(resolve, 5))
  const pickers = createPickers({
    api: async (path: string) => {
      requests.push(path)
      const limit = Number(new URLSearchParams(path.split('?')[1]).get('limit'))
      const rows = Array.from({ length:limit }, (_, i) => ({ session:`s${i}`, title:`S${i}`, updatedAt:1 }))
      return { json: async () => ({ rows, more: limit < 80 }) }
    },
    changed: () => { changes++ }, choose(){}, selectModel(){}, selection: () => ({ terminal:null, session:null }), delay:0,
  })
  const target = { kind:'sessions', query:'' }
  expect(pickers.list(target, null)).toMatchObject({ rows:[], loading:true, status:'Searching…' })
  await settle()
  expect(pickers.list(target, null).rows).toHaveLength(SESSION_PAGE)
  expect(pickers.more(target)).toBe(true)
  expect(pickers.more(target)).toBe(false) // one page at a time
  await settle()
  expect(pickers.list(target, null)).toMatchObject({ more:false, loading:false })
  expect(pickers.list(target, null).rows).toHaveLength(80)
  expect(pickers.more(target)).toBe(false)
  pickers.list({ kind:'sessions', query:'quota' }, null)
  await settle()
  expect(requests.map(r => new URLSearchParams(r.split('?')[1]).toString())).toEqual([
    'limit=40&catalog=1&order=active&q=', 'limit=80&catalog=1&order=active&q=', 'limit=40&catalog=1&order=active&q=quota',
  ])
  expect(changes).toBeGreaterThanOrEqual(3)
})

test('a picked row runs its own action', () => {
  const calls: unknown[] = []
  const pickers = createPickers({ api: async () => ({ json: async () => ({}) }), changed(){},
    choose: (...args: unknown[]) => { calls.push(['choose', ...args]) }, selectModel: (...args: unknown[]) => { calls.push(['model', ...args]) },
    selection: () => ({ terminal:null, session:null }) })
  pickers.run({ kind:'model', query:'', forced:true }, { spec:'b:two' })
  pickers.run({ kind:'new', query:'' }, { folder:'f1' })
  pickers.run({ kind:'sessions', query:'' }, { target:{ terminal:'t1', session:'s1' }, current:true })
  pickers.run({ kind:'sessions', query:'' }, { disabled:true, target:{ terminal:'t3', session:null } })
  expect(calls).toEqual([['model','b:two',true], ['choose',null,null,'f1'], ['choose','t1','s1',null,true]])
})

test('a session row note stays short: the time today, then the day', () => {
  const now = new Date(2026, 4, 2, 12).getTime()
  expect(shortAge(new Date(2026, 4, 2, 9, 5).getTime(), now)).toMatch(/09.05/)
  expect(shortAge(new Date(2026, 4, 1, 9).getTime(), now)).toBe('Yesterday')
  expect(shortAge(new Date(2026, 3, 20).getTime(), now)).not.toMatch(/2026|:/)
  expect(shortAge(new Date(2025, 3, 20).getTime(), now)).toMatch(/2025/)
  expect(shortAge(0, now)).toBe('')
})

test('the effort picker lists the shown model\'s thinking levels, the pending switch included', () => {
  const models = { active:'a:one', effort:'high', pending:null, options:[
    { spec:'a:one', label:'One', group:'a', levels:['low','high'], warning:'' }, { spec:'b:two', label:'Two', group:'b', levels:[], warning:'' },
  ] }
  expect(effortLevels(models)).toEqual([{ value:'low', label:'Low', current:false }, { value:'high', label:'High', current:true }])
  expect(effortLevels({ ...models, pending:{ spec:'b:two' } })).toEqual([])
  const picked: string[] = []
  const pickers = createPickers({ api: async () => ({ json: async () => ({}) }), changed(){}, choose(){}, selectModel(){},
    selectEffort: (level: string) => { picked.push(level) }, selection: () => ({ terminal:null, session:null }) })
  const effortList = pickers.list({ kind:'effort', query:'' }, { models })
  expect(effortList.rows.map(r => [r.value, r.current])).toEqual([['low', false], ['high', true]])
  expect(pickers.list({ kind:'effort', query:'' }, { models: { ...models, pending:{ spec:'b:two' } } }).rows).toEqual([])
  pickers.effort('low'); expect(picked).toEqual(['low'])
})
