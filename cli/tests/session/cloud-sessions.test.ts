import { test, expect } from 'bun:test'
import {
  CloudSessionSync, cloudBadge, cloudLabel, cloudState, mergeRemoteSessions, describeShareResult, shareAccess,
} from '../../src/session/cloud-sessions.js'
import { applySessionText, formatSessionItems, sessionCloudSection, sessionPreviewLines } from '../../src/session/resume.js'
import type { CloudPushResult, RemoteSession, SessionMeta } from '../../src/native/index.js'

function meta(id: string, extra: Partial<SessionMeta> = {}): SessionMeta {
  return { session_id: id, cwd: '/w', model: 'm', turns: 2, title: `t-${id}`, created_at: '2024-01-01T00:00:00Z', updated_at: '2024-01-02T00:00:00Z', ...extra }
}

function remote(id: string, seq: number, extra: Partial<RemoteSession> = {}): RemoteSession {
  return { session_id: id, meta: meta(id, { cwd: '/elsewhere' }), seq, visibility: 'private', origin_host: 'macbook', ...extra }
}

test('cloudState reads the relation from metadata alone', () => {
  const synced = meta('a', { cloud: { visibility: 'private', synced_seq: 5, synced_at: '2024-01-03T00:00:00Z' } })
  expect(cloudState(undefined, undefined)).toBe('local')
  expect(cloudState(undefined, remote('a', 5))).toBe('remote_only')
  expect(cloudState(meta('a'), remote('a', 5))).toBe('local')
  expect(cloudState(synced, remote('a', 5))).toBe('synced')
  expect(cloudState(synced, undefined)).toBe('synced')
  expect(cloudState(synced, remote('a', 7))).toBe('pull_pending')
  const edited = { ...synced, updated_at: '2024-01-04T00:00:00Z' }
  expect(cloudState(edited, remote('a', 5))).toBe('push_pending')
  expect(cloudState(edited, remote('a', 7))).toBe('diverged')
})

test('badges: private ☁, public 🌐, suffix says what is pending', () => {
  expect(cloudBadge('local', 'private')).toBe('')
  expect(cloudBadge('synced', 'private')).toBe('☁')
  expect(cloudBadge('synced', 'public')).toBe('🌐')
  expect(cloudBadge('push_pending', 'private')).toBe('☁↑')
  expect(cloudBadge('pull_pending', 'private')).toBe('☁⇣')
  expect(cloudBadge('remote_only', 'public')).toBe('🌐⇣')
  expect(cloudBadge('diverged', 'private')).toBe('☁!')
  expect(cloudBadge('synced', 'private', true)).toBe('👥')
  expect(cloudBadge('push_pending', 'private', true)).toBe('👥↑')
  // Public wins: a stale team flag never hides that anyone can read it.
  expect(cloudBadge('synced', 'public', true)).toBe('🌐')
})

test('remote-only rows join the list by recency and read as pull-pending', () => {
  const local = [meta('a'), meta('b')]
  const merged = mergeRemoteSessions(local, [remote('b', 3), remote('z', 4), remote('y', 2, { meta: meta('y', { updated_at: '2024-02-01T00:00:00Z' }) })])
  // Newest first; equal stamps keep local order, then remote order.
  expect(merged.map(s => s.session_id)).toEqual(['y', 'a', 'b', 'z'])
  expect(cloudState(merged[0], remote('y', 2))).toBe('pull_pending')
  expect(merged[0]!.cloud?.origin_host).toBe('macbook')
  expect(mergeRemoteSessions(local, [])).toBe(local)
})

test('a session just synced from another machine leads its cwd group in the shared list', () => {
  const synced = { visibility: 'private' as const, synced_seq: 5, synced_at: '2026-11-04T10:00:00Z' }
  // Machines write different fraction widths; order follows the instant, not the text.
  const local = [
    meta('here-new', { cwd: '/w', updated_at: '2026-11-04T09:00:00.123456+00:00', cloud: synced }),
    meta('far-old', { cwd: '/home/u', updated_at: '2026-10-20T00:00:00.000000+00:00', cloud: synced }),
  ]
  const fresh = remote('far-new', 9, { meta: meta('far-new', { cwd: '/home/u', updated_at: '2026-11-04T10:10:38.532343123+00:00' }) })
  const merged = mergeRemoteSessions(local, [fresh, remote('undated', 1, { meta: meta('undated', { cwd: '/home/u', updated_at: '' }) })])
  expect(merged.map(s => s.session_id)).toEqual(['far-new', 'here-new', 'far-old', 'undated'])
  const ids = formatSessionItems(merged, '/w', () => undefined, null, () => 'private', { showOtherCwds: true, cloudFirst: true })
    .map(item => item.id ?? `# ${item.label}`)
  expect(ids.filter(id => !id.startsWith('# ')).join(' ')).toBe('here-new far-new far-old undated')
})

test('list labels spell out who can read the session', () => {
  expect(cloudLabel('local', 'private')).toBe('')
  expect(cloudLabel('synced', 'private')).toBe('private')
  expect(cloudLabel('synced', 'private', true)).toBe('team')
  expect(cloudLabel('synced', 'public')).toBe('public')
  // Public wins over a stale team flag.
  expect(cloudLabel('synced', 'public', true)).toBe('public')
  expect(cloudLabel('push_pending', 'private', true)).toBe('team ↑')
  expect(cloudLabel('remote_only', 'public')).toBe('public ⇣')
  expect(cloudLabel('diverged', 'private')).toBe('private !')
})

test('the sessions list shows a cloud column only when some row is on the cloud', () => {
  const rows = (items: ReturnType<typeof formatSessionItems>) => items.filter(item => item.id)
  const plain = rows(formatSessionItems([meta('a'), meta('b')], '/w'))
  expect(plain[0]!.badge).toBeUndefined()
  const synced = meta('a', { cloud: { visibility: 'private', synced_seq: 5, synced_at: '2024-01-03T00:00:00Z' } })
  const items = rows(formatSessionItems([synced, meta('b')], '/w', () => undefined, null,
    s => s.session_id === 'a' ? 'team' : ''))
  // Titles lead; provenance is compact metadata, not a padded column.
  expect(items[0]!.label).toBe('t-a')
  expect(items[1]!.label).toBe('t-b')
  expect(items[0]!.badge).toBe('team')
  expect(items[1]!.badge).toBeUndefined()
  expect(items[0]!.cloud).toBe(true)
  expect(items[1]!.cloud).toBeUndefined()
  // Remote rows name their origin so the user knows which machine they came from.
  const remoteRow = mergeRemoteSessions([], [remote('z', 4)])
  const remoteItems = formatSessionItems(remoteRow, '/w', () => undefined, null, () => 'private ⇣')
  expect(remoteItems.find(item => item.id === 'z')?.badge).toContain('(macbook)')
})

test('both the sessions list and the shared list expose sessions from every cwd', () => {
  const here = meta('a', { cwd: '/w', updated_at: '2024-01-01T00:00:00Z' })
  const elsewhere = meta('b', { cwd: '/home/ubuntu/other', updated_at: '2024-01-03T00:00:00Z' })
  const hidden = (items: ReturnType<typeof formatSessionItems>) =>
    items.filter(item => item.searchOnly).map(item => item.id ?? item.label)

  // /sessions: all workspaces listed chronologically with other-cwd context on the row.
  const resume = formatSessionItems([here, elsewhere], '/w')
  expect(hidden(resume)).toEqual([])
  expect(resume.map(item => item.id)).toEqual(['b', 'a'])
  expect(resume[0]!.badge).toContain('/home/ubuntu/other')
  // /share: everything shared is listed, grouped by cwd with its cwd on the row.
  const shared = formatSessionItems([here, elsewhere], '/w', () => undefined, null, () => 'team', { showOtherCwds: true, cloudFirst: true })
  expect(hidden(shared)).toEqual([])
  expect(shared.map(item => item.header ? item.label.split(' · ')[0] : item.id)).toEqual(['Current cwd', 'a', 'Other cwd', 'b'])
  expect(shared.find(item => item.id === 'b')?.detail).toContain('/home/ubuntu/other')
  // Even when nothing shared is from here.
  expect(hidden(formatSessionItems([elsewhere], '/w', () => undefined, null, () => 'team', { showOtherCwds: true }))).toEqual([])
})

test('the pane names the share link and how to take it down', () => {
  const base = { synced_seq: 4, synced_at: 't' }
  const published = meta('01a1019d-0000-4000-8000-000000000000',
    { cloud: { ...base, visibility: 'public', public_url: 'https://evot.ai/share/abcdefghijklmnopqrstuv' } })
  const section = sessionCloudSection(published)
  expect(section[0]).toStartWith('# Public link')
  expect(section[1]).toBe('https://evot.ai/share/abcdefghijklmnopqrstuv')
  expect(section[2]).toBe('Stop sharing  u in this list · /share off 01a1019d')

  const team = meta('b', { cloud: { ...base, visibility: 'private', team: true, team_url: 'https://evot.ai/team/x', team_name: 'Databend' } })
  expect(sessionCloudSection(team).slice(0, 2)).toEqual(['# Team link · Databend · members sign in to read', 'https://evot.ai/team/x'])

  const synced = meta('c', { cloud: { ...base, visibility: 'private' } })
  expect(sessionCloudSection(synced)[0]).toBe('# Cloud · private')
  // A link the server has not handed back yet is said to be pending, never blank.
  expect(sessionCloudSection(meta('d', { cloud: { ...base, visibility: 'public', public_url: null } }))[1]).toContain('link pending')
  expect(sessionCloudSection(meta('e'))).toEqual([])
})

test('the share list leads with the link; the sessions list keeps it after the transcript', () => {
  const cloud = { visibility: 'public' as const, synced_seq: 4, synced_at: 't', public_url: 'https://evot.ai/share/x' }
  const session = meta('a', { cloud })
  const text = { ...session, search_text: '', user_prompts: ['first ask', 'second ask'], first_prompt: 'first ask' }

  const lead = sessionPreviewLines(session, text, { cloudFirst: true })
  expect(lead.indexOf('# Public link · anyone with it can read')).toBeLessThan(lead.indexOf('# Started with'))
  const trail = sessionPreviewLines(session, text)
  expect(trail.indexOf('# Public link · anyone with it can read')).toBeGreaterThan(trail.indexOf('# Latest'))
  expect(trail).toContain('https://evot.ai/share/x')
  // Metadata-only rows carry the link too, so it shows before any transcript is read.
  expect(sessionPreviewLines(session)).toContain('https://evot.ai/share/x')

  // The /share list rows ask for the link first, and keep that when the
  // transcript lands for the focused row.
  const [row] = formatSessionItems([session], '/w', () => undefined, null, () => 'public', { showOtherCwds: true, cloudFirst: true })
    .filter(item => item.id)
  expect(row?.preview?.[3]).toBe('# Public link · anyone with it can read')
  // The row itself carries the link, after the identity so a narrow list
  // truncates the link and not the id; and it is searchable.
  expect(row?.detail).toEndWith(' · a · https://evot.ai/share/x')
  expect(row?.searchText).toContain('https://evot.ai/share/x')
  const [team] = formatSessionItems([meta('t', { cloud: { ...cloud, visibility: 'private', team: true, team_url: 'https://evot.ai/team/y' } })],
    '/w', () => undefined, null, () => 'team', { cloudFirst: true }).filter(item => item.id)
  expect(team?.detail).toEndWith(' · https://evot.ai/team/y')
  const [synced] = formatSessionItems([meta('s', { cloud: { ...cloud, visibility: 'private' } })], '/w', () => undefined, null, () => 'private',
    { cloudFirst: true }).filter(item => item.id)
  expect(synced?.detail).toEndWith(' · s')
  expect(row?.hints?.map(hint => hint.action)).toContain('unshare')
  expect(applySessionText(row!, text, '/w', null, true).preview?.[3]).toBe('# Public link · anyone with it can read')
  // A local-only row offers no unshare.
  const [local] = formatSessionItems([meta('b')], '/w').filter(item => item.id)
  expect(local?.hints?.map(hint => hint.action)).not.toContain('unshare')
})

test('CloudSessionSync pushes once per settle, coalesces, and reports failures softly', async () => {
  const pushes: string[] = []
  const notices: string[] = []
  let fail = false
  const sync = new CloudSessionSync({
    push: async (id, force) => {
      pushes.push(`${id}:${force}`)
      if (fail) throw new Error('offline')
      return { kind: 'synced', pushed: 1, cloud: { visibility: 'private', synced_seq: 9, synced_at: 't' } }
    },
    list: async () => [remote('a', 5)],
    notify: text => notices.push(text),
  }, 1)
  await sync.refreshIndex()
  expect(sync.remoteFor('a')?.seq).toBe(5)

  sync.schedulePush('a')
  sync.schedulePush('a')
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(pushes).toEqual(['a:false'])
  // The acknowledgement moves the cached remote row so the list agrees at once.
  expect(sync.remoteFor('a')?.seq).toBe(9)
  expect(notices).toEqual([])

  fail = true
  const result = await sync.pushNow('a')
  expect(result).toBeNull()
  expect(notices[0]).toContain('sync failed')
  expect(notices[0]).toContain('offline')

  sync.dispose()
  sync.schedulePush('a')
  await new Promise(resolve => setTimeout(resolve, 5))
  expect(pushes).toHaveLength(2)
})

test('access changes wait for an old push and block newer pushes for that session', async () => {
  const old = Promise.withResolvers<CloudPushResult>(), edit = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const calls: string[] = []
  const sync = new CloudSessionSync({
    push: async id => { calls.push(id); return id === 'target' ? old.promise : {kind:'not_shared'} },
    list: async () => [], notify() {},
  })
  try {
    const push = sync.pushNow('target')
    const change = sync.withShareChange('target', () => { entered.resolve(); calls.push('change'); return edit.promise })
    expect(await sync.pushNow('target')).toBeNull()
    expect(calls).toEqual(['target'])
    old.resolve({kind:'not_shared'})
    await push; await entered.promise
    expect(await sync.pushNow('target')).toBeNull()
    await expect(sync.withShareChange('target', async () => { calls.push('duplicate') })).rejects.toThrow('already in progress')
    await sync.pushNow('other')
    expect(calls).toEqual(['target','change','other'])
    edit.reject(new Error('cloud rejected the change'))
    await expect(change).rejects.toThrow('cloud rejected')
    await sync.pushNow('target')
    expect(calls).toEqual(['target','change','other','target'])
  } finally { sync.dispose() }
})

test('local-only pushes stay silent across runs without entering the remote index', async () => {
  const pushes: string[] = []
  const notices: string[] = []
  const sync = new CloudSessionSync({
    push: async id => { pushes.push(id); return { kind: 'not_shared' } },
    list: async () => [],
    notify: text => notices.push(text),
  }, 1)
  try {
    for (let run = 0; run < 2; run++) {
      sync.schedulePush('local')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(pushes).toEqual(['local', 'local'])
    expect(notices).toEqual([])
    expect(sync.remoteSessions).toEqual([])
  } finally {
    sync.dispose()
  }
})

test('CloudSessionSync surfaces divergence from a background push as a hint, not an error', async () => {
  const notices: string[] = []
  const diverged: CloudPushResult = { kind: 'diverged', local_seq: 3, remote_seq: 8 }
  const sync = new CloudSessionSync({ push: async () => diverged, list: async () => [], notify: text => notices.push(text) }, 1)
  await sync.pushNow('a')
  expect(notices[0]).toContain('☁!')
  expect(notices[0]).toContain('/sessions')
})

test('index refresh notifies the open list after replacing rows, without pushing', async () => {
  let rows: RemoteSession[] = [remote('first', 2)]
  const updates: string[][] = []
  const sync = new CloudSessionSync({
    push: async () => { throw new Error('listing must not push') },
    list: async () => rows,
    notify: () => {},
    indexUpdated: () => updates.push(sync.remoteSessions.map(row => row.session_id)),
  })
  await sync.refreshIndex()
  rows = [remote('second', 3)]
  await sync.refreshIndex()
  rows = []
  await sync.refreshIndex()
  expect(updates).toEqual([['first'], ['second'], []])
  sync.dispose()
  await sync.refreshIndex()
  expect(updates).toHaveLength(3)
})

test('describeShareResult words match the visibility', () => {
  const cloud = { visibility: 'public' as const, synced_seq: 4, synced_at: 't', public_url: 'https://evot.ai/share/x' }
  expect(describeShareResult({ kind: 'synced', cloud, pushed: 4 }, 'public')).toContain('https://evot.ai/share/x')
  expect(describeShareResult({ kind: 'synced', cloud: { ...cloud, visibility: 'private', public_url: null }, pushed: 4 }, 'private')).toContain('any machine')
  expect(describeShareResult({ kind: 'not_shared' }, 'private')).toContain('/share')
  const team = { ...cloud, visibility: 'private' as const, public_url: null, team: true,
    team_url: 'https://auto.evot.ai/team/x', team_name: 'Databend' }
  expect(describeShareResult({ kind: 'synced', cloud: team, pushed: 4 }, 'team')).toContain('👥 Team Databend · https://auto.evot.ai/team/x')
  expect(shareAccess(team)).toBe('team')
  expect(shareAccess({ ...team, visibility: 'public' })).toBe('public')
  expect(shareAccess({ ...team, team: false })).toBe('private')
})
