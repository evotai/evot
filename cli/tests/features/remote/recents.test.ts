import { expect, test } from 'bun:test'
import type { SessionMeta, SessionWithText } from '../../../src/native/index.js'
import { startFixtureRelay } from '../../helpers/remote-relay.js'
import { phoneCatalog } from '../../../src/features/remote/catalog.js'
import { canCloseDesktop, createSearchObserver, directoryGroups, openPlace, rowMetaText, searchSection, stableGridRows, windowStatusLabel } from '../../../src/features/remote/phone-directory.js'
import { hasOpenWindow } from '../../../src/features/remote/session-order.js'
import { profileKey, registerTerminal, type SessionBadge } from '../../../src/features/remote/discovery.js'
import { phoneWorkspace } from '../../../src/features/remote/workspace.js'
import legacyCatalog from '../../fixtures/contracts/remote-session-list-legacy.json'

test('the overview surfaces older running work and omits anonymous window placeholders', () => {
  const now = new Date(2026, 8, 18, 12).getTime(), day = 86400000
  const data = {
    rows: [
      {session:'working', terminal:'live', phase:'working', updatedAt:now - day},
      {session:'yesterday', terminal:'idle', phase:'idle', updatedAt:now - day},
      {session:'saved', updatedAt:now},
      {session:'open', terminal:'open', phase:'idle', updatedAt:now - 60000},
    ],
    privateWindows:[{phase:'idle', updatedAt:now}],
  }
  const options = {now}
  const groups = directoryGroups(data, options)
  expect(groups.map(({title, rows}) => [title, rows.map(r => r.session)])).toEqual([
    ['Open on this computer', ['working', 'yesterday', 'open']], ['Saved sessions', ['saved']],
  ])
  expect(groups[0].rows[1].timeLabel).toBe(`Yesterday · ${localClock(now - day)}`)
})

test('the overview preserves live statuses without exposing an older window as a selectable session', () => {
  const now = Date.UTC(2026, 8, 18, 12)
  const data = {
    rows: [
      { terminal:'bg', phase:'working', runState:'waiting-background', updatedAt:now, completed:true },
      { terminal:'retry', phase:'working', runState:'retrying', updatedAt:now },
      { terminal:'ask', phase:'input', updatedAt:now },
      { session:'unshared', unshared:true, updatedAt:now },
    ],
    privateWindows: [{ phase:'working', updatedAt:now }],
  }
  const groups = directoryGroups(data, {now})
  expect(groups.map(g => g.rows.map(windowStatusLabel))).toEqual([['Background task', 'Retrying', 'Needs input', 'Open, not shared']])
  expect(groups.every(g => g.rows.every(hasOpenWindow))).toBe(true)
})

const localClock = (instant: number) =>
  Intl.DateTimeFormat(undefined, {hour:'2-digit', minute:'2-digit', hourCycle:'h23'}).format(instant)

test('session times and day labels follow midnight on the phone for epoch and ISO timestamps', () => {
  const now = new Date(2027, 0, 1, 0, 2).getTime()
  const recent = now - 5 * 60000, older = new Date(2026, 11, 30, 12).getTime()
  const data = {
    rows: [{updatedAt:now}, {updated:new Date(recent).toISOString()}, {updatedAt:older}, {updated:'unknown'}],
    privateWindows: [{updatedAt:recent}],
  }
  const [recentGroup] = directoryGroups(data, {now})
  expect(recentGroup.rows.map(r => r.timeLabel)).toEqual(['Today · 00:02', 'Yesterday · 23:57',
    `${Intl.DateTimeFormat(undefined, {year:'numeric',month:'short',day:'numeric'}).format(older)} · 12:00`, ''])
})

test('yesterday is a local calendar day even after the spring DST transition', () => {
  const now = new Date(2026, 2, 9, 0, 30).getTime()
  const yesterday = new Date(2026, 2, 8, 12).getTime()
  const rows = [{updatedAt:yesterday}]
  expect(directoryGroups({rows}, {now})).toEqual([
    {key:'recent', title:'Saved sessions', rows:[expect.objectContaining({timeLabel:`Yesterday · ${localClock(yesterday)}`})]},
  ])
})

test('idle phone windows remain open and followable, just like busy and local windows', () => {
  const now = Date.UTC(2026, 8, 18), stamp = (minutes: number) => now - minutes * 60000
  const window = (session: string, phase: SessionBadge['phase'], phoneCreated: boolean, minutes: number) =>
    ({ session, phase, phoneCreated, terminal: crypto.randomUUID(), workspace: 'w', title: session, updatedAt: stamp(minutes) })
  const live = [window('parked', 'idle', true, 1), window('phone-running', 'working', true, 5), window('local', 'idle', false, 9), window('viewed', 'idle', true, 2)]
  const saved = { session_id: 'saved', cwd: '/w', updated_at: new Date(stamp(30)).toISOString(), turns: 2 } as SessionMeta
  const page = phoneCatalog([saved], live, { limit: 10, query: '' })
  expect(page.rows.map(r => [r.session, windowStatusLabel(r)])).toEqual([
    ['parked', 'Open'], ['viewed', 'Open'], ['phone-running', 'Running'], ['local', 'Open'], ['saved', 'Saved']])
  expect(page.rows.filter(hasOpenWindow).map(r => r.session)).toEqual(['parked', 'viewed', 'phone-running', 'local'])
  // Still followable: tapping a parked row attaches to its window instead of starting another.
  expect(page.rows.find(r => r.session === 'parked')?.terminal).toBe(live[0]!.terminal)
  expect(page.online).toHaveLength(4)
})

test('grid ranks all Remote windows before computer windows and saved sessions, before pagination', () => {
  const base = { ...legacyCatalog.online[0]!, phase:'idle' as const, hasConversation:true }
  const live = [
    { ...base, session:'', terminal:'first-turn', phase:'working' as const, updatedAt:1 },
    { ...base, session:'ask', terminal:'ask', phase:'input' as const, updatedAt:3 },
    { ...base, session:'busy', terminal:'busy', phase:'busy' as const, updatedAt:2 },
    { ...base, session:'idle', terminal:'idle', updatedAt:4 },
    { ...base, session:'parked', terminal:'parked', phoneCreated:true, updatedAt:5 },
    { ...base, session:'remote', terminal:'remote', phoneCreated:true, phase:'working' as const, updatedAt:7 },
  ]
  const saved = { session_id:'saved', cwd:'/w', turns:1, updated_at:new Date(6).toISOString() } as SessionMeta
  const page = { limit:3, query:'' }
  expect(phoneCatalog([saved], live, page).rows.map(r => r.session)).toEqual(['remote','saved','parked'])
  const first = phoneCatalog([saved], live, { ...page, activeFirst:true })
  expect(first.more).toBe(true)
  expect(first.rows.map(r => r.terminal)).toEqual(['remote','parked','ask'])
  const occupied = { ...saved, session_id:'unshared', updated_at:new Date(1).toISOString() }
  const firstWithOpen = phoneCatalog([saved, occupied], live, { ...page, limit:5, activeFirst:true }, new Set(['unshared']))
  expect(firstWithOpen.more).toBe(true)
  expect(firstWithOpen.rows.map(r => r.terminal || r.session)).toEqual(['remote','parked','ask','busy','first-turn'])
  const all = phoneCatalog([saved, occupied], live, { ...page, limit:8, activeFirst:true }, new Set(['unshared']))
  expect(directoryGroups(all).map(g => [g.title, g.rows.map(r => r.terminal || r.session)]))
    .toEqual([['Opened from Remote',['remote','parked']], ['Open on this computer',['ask','busy','first-turn','idle','unshared']], ['Saved sessions',['saved']]])
})

test('a session with a computer window stays in the computer group when following its running remote window', () => {
  const desktop = { ...legacyCatalog.online[0]!, terminal:'desktop', phase:'idle' as const }
  const remote = { ...desktop, terminal:'remote', phoneCreated:true, phase:'working' as const }
  const page = phoneCatalog([], [remote, desktop], { limit:1, query:'', activeFirst:true })
  expect(page.rows[0]).toMatchObject({ terminal:'remote' })
  expect(page.rows[0]?.remoteOnly).toBeUndefined()
  expect(directoryGroups(page).map(g => g.title)).toEqual(['Open on this computer'])
})

test('Close is offered only for the matching idle desktop follow target, never for a mirror or gateway', () => {
  const target = {session:'s', terminal:'target', phase:'idle'}
  expect(canCloseDesktop(target,[target])).toBe(true)
  for (const change of [{phoneCreated:true},{phase:'working'},{phase:'input'},{phase:'busy'},{gateway:true},{session:'changed'},{terminal:'mirror'}])
    expect(canCloseDesktop(target,[{...target,...change}])).toBe(false)
  expect(canCloseDesktop({...target,gateway:true},[target])).toBe(false)
  expect(canCloseDesktop({session:'s'},[target])).toBe(false)
})

test('streaming updates and active phase changes do not reorder or displace paginated work', () => {
  const window = { ...legacyCatalog.online[0]!, phase:'working' as const, hasConversation:true }
  const live = [
    { ...window, session:'a', terminal:'one', updatedAt:100 },
    { ...window, session:'b', terminal:'two', updatedAt:90 },
    { ...window, session:'c', terminal:'three', updatedAt:80 },
  ]
  const page = { limit:2, query:'', activeFirst:true }
  expect(phoneCatalog([], live, page).rows.map(r => r.session)).toEqual(['a','b'])
  const polling = [{ ...live[2]!, updatedAt:300 }, { ...live[1]!, updatedAt:200, phase:'input' as const }, live[0]!]
  const refreshed = phoneCatalog([], polling, page)
  expect(refreshed.more).toBe(true)
  expect(refreshed.rows.map(r => [r.session, r.phase, r.updatedAt])).toEqual([
    ['a','working',100], ['b','input',200],
  ])
})

test('the grid keeps existing active cards in place and appends newly active cards', () => {
  const first = { session:'b', terminal:'one', phase:'working', updatedAt:100 }
  const next = { session:'', terminal:'two', phase:'working', updatedAt:90 }
  const open = { session:'a', terminal:'three', phase:'idle', updatedAt:200 }
  const saved = { session:'recent', updatedAt:300 }
  const incoming = { ...open, phase:'working' }
  const nextUpdate = { ...next, session:'c', updatedAt:400 }
  const firstUpdate = { ...first, phase:'input' }
  const newcomer = { session:'aa', terminal:'four', phase:'busy', updatedAt:999 }
  const remote = { session:'phone', terminal:'five', phase:'working', remoteOnly:true, updatedAt:1000 }
  expect(stableGridRows([incoming, newcomer, nextUpdate, firstUpdate, remote, saved], [first, next, open, remote, saved]))
    .toEqual([firstUpdate, nextUpdate, incoming, newcomer, remote, saved])
  const finished = { ...firstUpdate, phase:'idle', completed:true }
  expect(stableGridRows([incoming, nextUpdate, finished, saved], [firstUpdate, nextUpdate, incoming, saved]))
    .toEqual([nextUpdate, incoming, finished, saved])
})

test('the completion mark is additive to the legacy catalog, including for a parked window', () => {
  const window = { ...legacyCatalog.online[0]!, phase:'idle' as const }
  const page = { limit:40, query:'' }
  expect(windowStatusLabel(legacyCatalog.rows[0])).toBe('Open')
  expect(JSON.parse(JSON.stringify(phoneCatalog([], [window], page)))).toEqual(legacyCatalog)

  const catalog = phoneCatalog([], [{ ...window, completed:true }], page)
  expect(windowStatusLabel(catalog.rows[0])).toBe('Completed')
  // The old drawer still sees an idle, followable window with the same target.
  const { completed, ...legacyRow } = JSON.parse(JSON.stringify(catalog)).rows[0]
  expect(completed).toBe(true)
  expect(legacyRow).toEqual(legacyCatalog.rows[0])

  const parked = phoneCatalog([], [{ ...window, completed:true, phoneCreated:true }], page).rows[0]!
  expect(parked).toMatchObject({ parked:true, terminal:window.terminal })
  expect(windowStatusLabel(parked)).toBe('Completed')
})

test('the gateway badge follows the hosted session without changing order or the preferred follow target', () => {
  const host = {...legacyCatalog.online[0]!, phase:'idle' as const, gateway:true}
  const mirror = {...host, terminal:'mirror', gateway:false, phase:'working' as const}
  const other = {...host, session:'s2', terminal:'other', gateway:false, updatedAt:host.updatedAt + 1}
  const page = {limit:40, query:''}
  const rows = phoneCatalog([], [host, mirror, other], page).rows
  expect(rows.map(r=>[r.terminal,r.gateway])).toEqual([['other',undefined],['mirror',true]])
  const moved = phoneCatalog([], [{...host,gateway:false}, mirror, {...other,gateway:true}], {...page,query:'gateway'}).rows
  expect(moved.map(r=>r.terminal)).toEqual(['other'])
  // A legacy reader still sees the same idle, followable row; old catalogs need no badge.
  const {gateway,...legacyRow} = JSON.parse(JSON.stringify(phoneCatalog([], [host], page))).rows[0]
  expect(gateway).toBe(true); expect(legacyRow).toEqual(legacyCatalog.rows[0])
})

test('an empty shared gateway is discoverable without exposing other unused windows', () => {
  const empty = {...legacyCatalog.online[0]!,session:'',title:'New conversation',hasConversation:false,phase:'idle' as const,phoneCreated:true}
  const host = {...empty,gateway:true}, page = {limit:40,query:'gateway'}
  const list = phoneCatalog([], [host,{...empty,terminal:'unused'}],page)
  expect(list.rows).toHaveLength(1); expect(list.rows[0]).toMatchObject({terminal:host.terminal,gateway:true})
  expect(list.rows[0]?.parked).toBeUndefined()
  expect(phoneCatalog([], [empty],page).rows).toEqual([])
})

test('open rows carry only an icon place: tmux when the window says so, a visible terminal otherwise', () => {
  const window = { ...legacyCatalog.online[0]!, phase:'idle' as const }
  const page = { limit:40, query:'' }
  // A legacy window without the field renders exactly as before, as an ordinary open window.
  expect(openPlace(legacyCatalog.rows[0])).toBe('desktop')
  const tmux = phoneCatalog([], [{ ...window, tmux:true }], page).rows[0]!
  const { tmux: flag, ...legacyRow } = JSON.parse(JSON.stringify(tmux))
  expect(flag).toBe(true)
  expect(legacyRow).toEqual(legacyCatalog.rows[0])
  expect(openPlace(tmux)).toBe('tmux')
  // Legacy catalogs omit the tmux flag for parked phone windows. They still run in tmux.
  const parked = phoneCatalog([], [{ ...window, tmux:true, phoneCreated:true }], page).rows[0]!
  expect([parked.tmux, openPlace(parked)]).toEqual([undefined, 'tmux'])
  expect(openPlace({ session:'saved', updated:'2026-09-18T12:00:00.000Z' })).toBeNull()
  expect(openPlace({ kind:'private' })).toBe('desktop')
})

test('Remote New is reachable on page one before the first prompt, even with a screenful of active desktop windows', () => {
  const base = { ...legacyCatalog.online[0]!, phase:'working' as const, hasConversation:true }
  const desktops = Array.from({length:45}, (_, i) => ({ ...base, session:`s${i}`, terminal:`t${i}` }))
  const fresh = { ...base, terminal:'new', session:'', title:'New conversation', phase:'idle' as const, hasConversation:false }
  const page = phoneCatalog([], [...desktops, fresh, { ...fresh, terminal:'remote-new', phoneCreated:true }],
    {limit:40, query:'', activeFirst:true})
  expect(page.count).toBe(46)
  expect(page.more).toBe(true)
  const [remote] = directoryGroups(page)
  expect(remote).toMatchObject({key:'remote', rows:[{terminal:'remote-new', session:''}]})
  expect([openPlace(remote.rows[0]), windowStatusLabel(remote.rows[0])]).toEqual(['tmux','Open'])
})

test('empty windows stay discoverable but do not take slots; a first real prompt counts even before save', () => {
  const old = {...legacyCatalog.online[0]!,phase:'idle' as const}
  const live = [
    {...old,terminal:'fresh',session:'',title:'New conversation'},
    {...old,terminal:'placeholder',title:`Session ${old.session}`},
    {...old,terminal:'hosting',hasConversation:false,title:'Hosting services',phase:'busy' as const},
    {...old,terminal:'first-turn',session:'',hasConversation:true,title:'New conversation'},
  ]
  const empty = {session_id:'occupied-empty',turns:0,cwd:'/fixture'} as SessionMeta
  const page = phoneCatalog([empty],live,{limit:1,query:''},new Set([empty.session_id]))
  expect(page.online).toHaveLength(4)
  expect(page).toMatchObject({count:1,more:false,rows:[{terminal:'first-turn'}]})
  expect(phoneCatalog([empty],live,{limit:1,query:'Hosting'}).count).toBe(0)
  const {hasConversation,...legacyBadge} = phoneCatalog([],[{...old,hasConversation:true}],{limit:1,query:''}).online[0]!
  expect(hasConversation).toBe(true); expect(legacyBadge).toEqual(old)
})

test('a legacy idle window replaying old history does not outrank a newer saved conversation', () => {
  const w = {...legacyCatalog.online[0]!,phase:'idle' as const}
  const saved = {session_id:w.session,turns:1,cwd:'/test',updated_at:'2026-01-01T00:00:00Z'} as SessionMeta
  const newer = {...saved,session_id:'newer',updated_at:'2026-01-02T00:00:00Z'}
  expect(phoneCatalog([saved,newer],[w],{limit:2,query:''}).rows.map(r=>r.session)).toEqual(['newer',w.session])
})

test('blank first-run metadata does not hide the live opening title in Sessions or search', () => {
  const window = { terminal: 'phone', session: 's', workspace: 'w', phase: 'working' as const, title: 'Plan the migration' }
  const saved = { session_id: 's', cwd: '/w', turns: 0 } as SessionMeta
  const page = phoneCatalog([saved], [window], { limit: 10, query: 'migration' })
  expect(page.rows[0]?.title).toBe(window.title)
  expect(page.online[0]?.title).toBe(window.title)
})

test('sorts saved metadata before taking the first page', async () => {
  const home = '/fixture/'+crypto.randomUUID()
  const bus = registerTerminal(home, {snapshot(){throw Error('unused')}, act(){}},
    () => ({session:'', workspace:'fixture', phase:'idle', title:'New'}))
  try {
    const rows = ['old','latest','middle'].map((session_id,i) => ({session_id, cwd:'/fixture', updated_at:['2026-01-01','2026-01-03','2026-01-02'][i]+'T00:00:00Z'} as SessionMeta))
    const ws = phoneWorkspace(bus, {listSessions:async()=>rows, deleteSession:async()=>true, listSessionsWithText:async()=>[]}, home, '/fixture', 'scope')
    const page = await ws.list(false, {limit:2,query:''})
    expect(page.history.map(r=>r.session)).toEqual(['latest','middle'])
  } finally { bus.close() }
})

test('one profile-wide list sorts all sessions by activity, hides unused drafts and paginates after ranking', async () => {
  const home = '/fixture/' + crypto.randomUUID(), cwd = '/code/a/project', other = '/code/b/project'
  const rows = [
    {session_id:'elsewhere', cwd:other, title:'Outside', turns:3},
    {session_id:'empty', cwd, title:'Opened, never used', turns:0},
    {session_id:'branch', parent_session_id:'parent', cwd, title:'Fork title', turns:1, updated_at:'2026-01-03T00:00:00Z'},
    {session_id:'active', cwd, title:'Automatic title', custom_title:'  Renamed\n  session  ', turns:0},
    {session_id:'parent', cwd, title:'Original … latest', turns:2, updated_at:'2026-01-01T00:00:00Z'},
    {session_id:'private', cwd:'/secret', title:'hidden title', turns:1},
    {session_id:'task', cwd, source:'automation'},
  ] as SessionMeta[]
  const host = {snapshot(){throw Error('unexpected transcript read')},act(){}}
  const owner = registerTerminal(home, host, () => ({workspace:'project', project:profileKey(cwd), title:'Stale snippet', session:'active', phase:'working', updatedAt:99}))
  const sibling = registerTerminal(home, host, () => ({workspace:'project', project:profileKey(other), title:'Old', session:'elsewhere', phase:'idle'}))
  const hidden = registerTerminal(home, host, () => ({workspace:'secret', title:'hidden title', session:'private', phase:'idle'}))
  const mirror = registerTerminal(home, host, () => ({workspace:'project', title:'Mirror', session:'active', phase:'idle'}))
  try {
    owner.share('scope'); sibling.share('scope'); mirror.share('scope')
    const asked: number[] = [], scans: number[] = []
    const ws = phoneWorkspace(owner, {listSessions:async limit => { asked.push(limit); return limit ? rows.slice(0, limit) : rows }, deleteSession:async()=>true,
      listSessionsWithText:async () => { scans.push(1); return [{...rows.find(r=>r.session_id==='parent')!, search_text:'Explain the Original planner bug', user_prompts:['why does the planner choke']} as SessionWithText] }}, home, cwd, 'scope')
    const page = { limit:40, query:'' }
    const result = await ws.catalog(page)
    expect(result.rows[2]).toMatchObject({session:'active',title:'Renamed session',phase:'working',terminal:owner.id})
    expect(result.online.filter(w=>w.session === 'active').map(w=>w.title)).toEqual(['Renamed session','Renamed session'])
    expect(result.rows.map(r=>r.session)).toEqual(['branch','parent','active','elsewhere','private'])
    expect(result.rows[4]).toMatchObject({session:'private', title:'hidden title', unshared:true})
    expect(result.rows[4]!.terminal).toBeUndefined()
    const first = await ws.catalog({...page,limit:2}); expect(first.count).toBe(5); expect(first.more).toBe(true); expect(first.rows).toEqual(result.rows.slice(0,2))
    expect(result.more).toBe(false)
    expect(asked).toEqual([80]) // the first page reads a bounded number of newest sessions, once; a smaller page reuses it
    await ws.catalog({...page,query:'outside'}); expect(asked).toEqual([80, 0]) // search scans everything
    // Transcript words find a session whose title never mentions them; all words must match.
    expect((await ws.catalog({...page,query:'planner choke'})).rows.map(r=>r.session)).toEqual(['parent'])
    expect((await ws.catalog({...page,query:'planner nowhere'})).rows).toEqual([])
    expect(scans).toEqual([1])
    // A page that read as many rows as it asked for may hide more on disk, even when filtering emptied it.
    const tiny = await phoneWorkspace(owner, {listSessions:async limit => rows.slice(0, limit || undefined), deleteSession:async()=>true, listSessionsWithText:async()=>[]}, home, cwd, 'scope').catalog({limit:1, query:''})
    expect(tiny.more).toBe(true)
    expect((await ws.catalog({...page,query:'outside'})).rows).toEqual([result.rows[3]!])
    expect(JSON.stringify(result)).not.toMatch(/Stale snippet|never used/)
    expect(JSON.stringify(result.online)).not.toMatch(/secret|hidden/)
  } finally { owner.close(); sibling.close(); hidden.close(); mirror.close() }
})

test('unsaved conversations appear immediately and newer activity wins before pagination', () => {
  const w = (terminal:string, phase:'working'|'idle', updatedAt:number) => ({terminal, phase, updatedAt, session:'', workspace:'scratch', title:terminal})
  const live = [w('open-new', 'idle', 90), w('run-old', 'working', 1), w('open-old', 'idle', 80), w('run-new', 'working', 2)]
  const page = {limit:3, query:''}
  const first = phoneCatalog([], live, page)
  expect(first.count).toBe(4)
  expect(first.rows.map(r=>r.terminal)).toEqual(['open-new','open-old','run-new'])
  expect(first.online.map(w=>w.terminal)).toEqual(['run-new','run-old','open-new','open-old'])
  expect(phoneCatalog([], live, {...page, query:'open'}).rows.map(r=>r.terminal)).toEqual(['open-new','open-old'])
})

test('profile gateway discovers a new live window; another profile and an opted-out window stay hidden', async () => {
  const home='/fixture/'+crypto.randomUUID(), host={snapshot(){throw Error('unexpected read')},act(){throw Error('unexpected action')}}
  const badge:SessionBadge={workspace:'private-project',title:'private-title',session:'private-id',phase:'idle',updatedAt:2}
  const gateway=registerTerminal(home,host,()=>({...badge,session:'gateway',title:'gateway',workspace:'fixture'}))
  const scope = 'e'.repeat(24), ws=phoneWorkspace(gateway,{listSessions:async()=>[], deleteSession:async()=>true, listSessionsWithText:async()=>[]},home,'/fixture',scope)
  const release = await startFixtureRelay(home, scope, gateway)
  expect((await ws.list(true)).privateWindows).toEqual([])
  const window=registerTerminal(home,host,()=>badge,undefined,{
    session:()=>badge.session, currentScope:()=>scope,
  })
  try {
    for(const phase of ['idle','working','input'] as const){
      badge.phase=phase
      const list=await ws.list(true)
      expect(list.privateWindows).toEqual([])
      expect(list.online).toEqual([expect.objectContaining({...badge,terminal:window.id})])
    }
    gateway.share(scope)
    expect((await ws.catalog({query:'remote gateway',limit:40})).rows.map(r=>[r.terminal,r.gateway])).toEqual([[gateway.id,true]])
    gateway.share(null)
    expect((await ws.catalog({query:'remote gateway',limit:40})).rows).toEqual([])
    gateway.route('other'); expect(JSON.stringify(await ws.catalog({query:'',limit:40}))).not.toContain('private-')
    gateway.route(null); gateway.share(scope); expect((await ws.list(true)).online.some(t=>t.terminal===window.id)).toBe(false)
    gateway.route(scope); window.share(null)
    expect(JSON.stringify(await ws.list(true))).not.toContain('private-')
    expect((await gateway.request(window.id,'/state')).status).toBe(403)
  } finally { release(); gateway.close(); window.close() }
})

test('semantic search section merges live window status, deduplicates literal groups, and clears on query change', () => {
  const now = new Date(2026, 9, 29, 15, 0).getTime(), day = 86400000
  const runningId = '019ecf98-a948-7ee1-b28a-e352da2aee40'
  const savedId = '019ecff1-0ee9-76d1-9edf-a8e10b8794b7'
  const parkedId = '019ed000-1111-7222-8333-444455556666'
  const data = {
    online: [
      { session: runningId, terminal: 't-run', phase: 'working', runState: 'retrying', tmux: true, title: 'Live auth debug', workspace: 'evot', updatedAt: now },
      { session: parkedId, terminal: 't-parked', phase: 'idle', phoneCreated: true, tmux: true, completed: true, title: 'Parked fix', workspace: 'evot', updatedAt: now - 3600000 },
    ],
    rows: [
      { session: savedId, title: 'Saved login session', workspace: 'evot', updatedAt: now - day },
      { session: 'other-literal', title: 'Other login note', workspace: 'docs', updatedAt: now - day },
    ],
  }
  const searching = { id: 2, query: 'login bug', phase: 'searching' as const, results: [] }
  // Searching shows in an empty drawer AND under the matching query, never under a different filter.
  expect(searchSection(searching, data, '', { now })).toEqual({ phase: 'searching', query: 'login bug', rows: [] })
  expect(searchSection(searching, data, '"LOGIN BUG"', { now })?.phase).toBe('searching')
  expect(searchSection(searching, data, 'unrelated', { now })).toBeNull()

  const settled = {
    id: 2,
    query: 'login bug',
    phase: 'done' as const,
    results: [
      { session: savedId, title: 'Saved login session', summary: 'Traced OAuth token expiry', workspace: 'evot', updatedAt: now - day },
      { session: runningId, title: 'Old saved title', summary: 'Investigating retry storm', workspace: 'evot', updatedAt: now - 7200000 },
      { session: parkedId, title: 'Parked fix', summary: 'Patched cookie flags', workspace: 'evot', updatedAt: now - 7200000 },
    ],
  }
  // Empty filter returns to the normal chronological drawer once settled; matching query shows ranked hits.
  expect(searchSection(settled, data, '', { now })).toBeNull()
  const active = searchSection(settled, data, 'Login Bug', { now })!
  expect(active.rows.map(r => [r.session, r.title, r.summary, windowStatusLabel(r), openPlace(r), r.terminal])).toEqual([
    [savedId, 'Saved login session', 'Traced OAuth token expiry', 'Saved', null, undefined],
    [runningId, 'Live auth debug', 'Investigating retry storm', 'Retrying', 'tmux', 't-run'],
    [parkedId, 'Parked fix', 'Patched cookie flags', 'Completed', 'tmux', 't-parked'],
  ])
  const exclude = new Set(active.rows.map(r => r.session))
  expect(directoryGroups(data, { now, exclude }).flatMap(g => g.rows.map(r => r.session))).toEqual(['other-literal'])
})

test('search observer auto-opens only for searches completed while watching the current window', () => {
  const observer = createSearchObserver()
  // Attaching to a window that already finished a search earlier does not auto-open the drawer.
  expect(observer.observe('term-1', { id: 3, query: 'old', phase: 'done', results: [] })).toBe('none')
  expect(observer.observe('term-1', { id: 3, query: 'old', phase: 'done', results: [] })).toBe('settled')
  // A new search started while watching triggers 'completed' exactly once when done, even if polling skipped 'searching'.
  expect(observer.observe('term-1', { id: 4, query: 'fast', phase: 'done', results: [] })).toBe('completed')
  expect(observer.observe('term-1', { id: 4, query: 'fast', phase: 'done', results: [] })).toBe('settled')
  // Attaching mid-search still reports 'completed' when that search settles.
  expect(observer.observe('term-2', { id: 1, query: 'inflight', phase: 'searching', results: [] })).toBe('searching')
  expect(observer.observe('term-2', { id: 1, query: 'inflight', phase: 'done', results: [] })).toBe('completed')
  expect(observer.observe('term-2', { id: 1, query: 'inflight', phase: 'done', results: [] })).toBe('settled')
})

test('catalog, search and overview metadata surface the last used model name cleanly', () => {
  const now = new Date(2026, 9, 29, 15, 0).getTime()
  const saved = [
    { session_id: 'saved-cloud', cwd: '/repo/evot', title: 'Cloud work', model: 'claude-opus-5.5', provider: 'evot-pro', turns: 2, updated_at: new Date(now - 60000).toISOString() },
    { session_id: 'saved-legacy-live', cwd: '/repo/evot', title: 'Legacy live', model: 'gpt-5.4', provider: 'openai', turns: 1, updated_at: new Date(now - 120000).toISOString() },
    { session_id: 'live-switched', cwd: '/repo/evot', title: 'Switched live', model: 'gpt-5.4', provider: 'openai', turns: 1, updated_at: new Date(now - 180000).toISOString() },
  ] as SessionMeta[]
  const live = [
    { terminal: 't-legacy', session: 'saved-legacy-live', workspace: 'evot', title: 'Legacy live', phase: 'idle' as const, updatedAt: now },
    { terminal: 't-switched', session: 'live-switched', workspace: 'evot', title: 'Switched live', model: 'Claude Opus 5.5', phase: 'working' as const, updatedAt: now },
  ]
  const resolveModel = (model: string, provider?: string) =>
    model === 'claude-opus-5.5' && (!provider || provider === 'evot-pro') ? 'Claude Opus 5.5' : model || provider || ''

  const catalog = phoneCatalog(saved, live, { limit: 40, query: '' }, new Set(), undefined, resolveModel)
  expect(catalog.rows.map(r => [r.session, r.model])).toEqual([
    ['live-switched', 'Claude Opus 5.5'],
    ['saved-cloud', 'Claude Opus 5.5'],
    ['saved-legacy-live', 'gpt-5.4'],
  ])
  expect(catalog.online.find(w => w.terminal === 't-legacy')?.model).toBe('gpt-5.4')

  // Searching matches both display name and raw saved model id.
  expect(phoneCatalog(saved, live, { limit: 40, query: 'opus' }, new Set(), undefined, resolveModel).rows.map(r => r.session))
    .toEqual(['live-switched', 'saved-cloud'])
  expect(phoneCatalog(saved, live, { limit: 40, query: 'claude-opus-5.5' }, new Set(), undefined, resolveModel).rows.map(r => r.session))
    .toEqual(['saved-cloud'])

  // Overview metadata includes workspace, model and time without empty separators.
  expect(rowMetaText({ workspace: '/repo/evot', model: 'Claude Opus 5.5', timeLabel: 'Today · 15:00' }))
    .toBe('evot · Claude Opus 5.5 · Today · 15:00')
  expect(rowMetaText({ workspace: '/repo/evot', timeLabel: 'Today · 15:00' }))
    .toBe('evot · Today · 15:00')

  // Semantic search prefers the live window's model, then the hit's saved model, then catalog metadata.
  const section = searchSection({
    id: 1,
    query: 'work',
    phase: 'done',
    results: [
      { session: 'live-switched', title: 'Switched live', summary: 'Active', workspace: 'evot', model: 'gpt-5.4', updatedAt: now },
      { session: 'saved-cloud', title: 'Cloud work', summary: 'Saved', workspace: 'evot', model: 'Claude Opus 5.5', updatedAt: now },
    ],
  }, catalog, 'work', { now })!
  expect(section.rows.map(r => [r.session, r.model])).toEqual([
    ['live-switched', 'Claude Opus 5.5'],
    ['saved-cloud', 'Claude Opus 5.5'],
  ])
})
