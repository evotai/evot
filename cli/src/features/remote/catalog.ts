import { basename } from 'node:path'
import type { SessionMeta } from '../../native/index.js'
import { sessionLineTitle } from '../../session/resume.js'
import type { OnlineTerminal } from './discovery.js'
import { compareActivity, compareGridGroups, hasActiveWork } from './session-order.js'

// A conversation has one preferred destination, even when two windows own it.
// The window view, unlike the session picker, must still show both windows.
export function liveSessions(terminals: OnlineTerminal[]) {
  const rank = { input: 0, working: 1, busy: 2, idle: 3 }
  const seen = new Set<string>()
  return [...terminals].sort((a, b) => rank[a.phase] - rank[b.phase]
    || Number(!!a.phoneCreated) - Number(!!b.phoneCreated) || a.terminal.localeCompare(b.terminal))
    .filter(row => {
      if (!row.session) return true
      if (seen.has(row.session)) return false
      seen.add(row.session)
      return true
    }).sort((a, b) => compareActivity(a, b) || a.terminal.localeCompare(b.terminal))
}

export interface CatalogPage { limit: number; query: string; activeFirst?: boolean }

/** Rank the entire authorized profile before pagination. A live window is
 * followable even before its first session has been saved to disk. A session
 * open in a window that is not sharing (older CLI, or /remote hide) is listed
 * from its own saved metadata as status only: it can be neither followed nor resumed.
 * Saved sessions without a completed turn are noise on a phone and stay hidden. */
export function phoneCatalog(
  visible: SessionMeta[],
  live: OnlineTerminal[],
  page: CatalogPage,
  occupied = new Set<string>(),
  text?: Map<string, string>,
  resolveModel?: (model: string, provider?: string) => string,
) {
  const byId = new Map(visible.map(m => [m.session_id, m]))
  const formatModel = (model?: string, provider?: string) => {
    const raw = model?.trim() ?? ''
    const prov = provider?.trim() ?? ''
    return resolveModel ? resolveModel(raw, prov) : (raw || prov)
  }
  const online = live.map(w => {
    const meta = byId.get(w.session)
    const model = w.model?.trim() ? formatModel(w.model) : meta ? formatModel(meta.model, meta.provider) : ''
    if (!meta && !model) return w
    return { ...w, ...(meta ? { title: sessionLineTitle(meta, w.title) } : {}), ...(model ? { model } : {}) }
  })
  // Match the session, not just its preferred follow target: a second window
  // can be running the same conversation while its idle sibling hosts Remote.
  const gateway = live.find(w => w.gateway === true)
  // A phone window can be the active follow target while its desktop sibling is still open.
  const onComputer = new Set(live.filter(w => !w.phoneCreated && w.session).map(w => w.session))
  const matched = new Set<string>()
  function row(meta?: SessionMeta, window?: OnlineTerminal) {
    const savedAt = Date.parse(meta?.updated_at ?? '') || 0
    // Older idle windows timestamped transcript replay at startup. Prefer the saved
    // instant for those peers rather than bumping history on every restart.
    const liveAt = window?.hasConversation === undefined && window?.phase === 'idle' && savedAt ? 0 : window?.updatedAt || 0
    const updatedAt = Math.max(savedAt, liveAt)
    const unshared = !window && !!meta && occupied.has(meta.session_id)
    // Keep the parked flag for idle phone windows: they are followable and can
    // be closed before deletion, unlike a running window or the gateway.
    const hostsRemote = !!gateway && !!window && (gateway.terminal === window.terminal || (!!gateway.session && gateway.session === window.session))
    const parked = !hostsRemote && !!window?.phoneCreated && window.phase === 'idle'
    const remoteOnly = !parked && !!window?.phoneCreated && !onComputer.has(window.session)
    const model = window?.model?.trim() ? formatModel(window.model) : meta ? formatModel(meta.model, meta.provider) : ''
    return { session: meta?.session_id ?? window?.session ?? '',
      title: window?.title || (meta ? sessionLineTitle(meta) : 'New conversation'),
      workspace: meta ? basename(meta.cwd) || '/' : window?.workspace,
      ...(model ? { model } : {}),
      updatedAt, updated: updatedAt ? new Date(updatedAt).toISOString() : '',
      terminal: window?.terminal, phase: parked ? undefined : window?.phase, runState: window?.runState,
      ...(hostsRemote ? { gateway:true as const } : {}),
      completed: window?.completed, ...(window?.tmux && !parked ? { tmux: true } : {}),
      ...(unshared ? { unshared } : {}), ...(parked ? { parked } : {}),
      ...(remoteOnly ? { remoteOnly:true as const } : {}) }
  }
  const listed = live.filter(w => {
    // New in Remote is an intentional launch: keep it reachable before its first prompt.
    if (w === gateway || (page.activeFirst && w.phoneCreated)) return true
    if ((byId.get(w.session)?.turns ?? 0) > 0) return true
    if (w.hasConversation !== undefined) return w.hasConversation
    // Legacy badges only have a display title. Exclude their known empty
    // placeholders, but retain the opening prompt before the first save.
    return !!w.title.trim() && w.title !== 'New conversation' && w.title !== `Session ${w.session.slice(-8)}`
  })
  const all = liveSessions(listed).map(w => {
    matched.add(w.session)
    const meta = byId.get(w.session)
    return row(meta, meta ? {...w, title:sessionLineTitle(meta, w.title)} : w)
  })
  for (const m of visible) if (!matched.has(m.session_id) && m.turns > 0) all.push(row(m))
  // Every word must appear somewhere in the title, id, project, model or transcript text.
  const words = page.query.split(/\s+/).filter(Boolean)
  const filtered = all.filter(r => !words.length || words.every(word =>
    [r.title, r.session, r.workspace, r.model, r.gateway ? 'remote gateway' : undefined, byId.get(r.session)?.model, byId.get(r.session)?.title, text?.get(r.session)].some(value => value?.toLowerCase().includes(word))))
  filtered.sort((a, b) => {
    if (page.activeFirst) {
      const group = compareGridGroups(a, b)
      if (group) return group
      const active = hasActiveWork(a), otherActive = hasActiveWork(b)
      if (active !== otherActive) return Number(otherActive) - Number(active)
      // Streaming output must not change which active sessions fit in this page.
      if (active) return (a.session || a.terminal || '').localeCompare(b.session || b.terminal || '')
    }
    return b.updatedAt - a.updatedAt || a.session.localeCompare(b.session) || (a.terminal ?? '').localeCompare(b.terminal ?? '')
  })
  return { rows: filtered.slice(0, page.limit), count: filtered.length, more: filtered.length > page.limit, online: [...online].sort(compareActivity) }
}
