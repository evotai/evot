import { normalizeResumeQuery } from '../../session/resume-query.js';
import { directoryGroups, windowStatusLabel } from './phone-directory.js';
import { displayedModel } from './phone-models.js';

// One picker grammar for every command that chooses something: the composer is
// the search field and the panel above it lists the choices. A row is
// {key, icon, label, detail?, meta?, current?, disabled?, group?, run}.
export const PICKER_KINDS = ['sessions', 'model', 'new'];
export const SESSION_PAGE = 40;
// agy's two menu states: a spinner row while results load, one line when nothing matches.
export const SEARCHING = 'Searching…', NO_MATCH = 'No matching results';

/** `/resume foo`, `/model `, `/new ` at the end of a one-line draft select a picker. */
export function pickerTarget(text, cursor, end, shortcutKind) {
  if (cursor !== end || cursor !== text.length || text.includes('\n')) return null;
  const match = /^\s*(\/\S+)(\s+)(.*)$/su.exec(text);
  if (!match) return null;
  const kind = shortcutKind(match[1].toLowerCase());
  if (!PICKER_KINDS.includes(kind)) return null;
  const query = match[3];
  if (kind === 'model' && /\s/u.test(query)) return null;
  return { kind, query: kind === 'sessions' ? sessionQuery(query) : query.trim() };
}

function sessionQuery(query) {
  const q = normalizeResumeQuery(query);
  return q === '--all' ? '' : q;
}

const matches = (query, ...fields) => {
  const q = query.toLowerCase();
  return !q || fields.some(field => String(field ?? '').toLowerCase().includes(q));
};
/** A right-hand note short enough for one row: the time today, then the day. */
export function shortAge(time, now) {
  const at = new Date(time);
  if (!time || !Number.isFinite(at.getTime())) return '';
  const today = new Date(now), yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (at.toDateString() === today.toDateString()) return Intl.DateTimeFormat(undefined, {hour:'2-digit', minute:'2-digit', hourCycle:'h23'}).format(at);
  if (at.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return Intl.DateTimeFormat(undefined, {month:'short', day:'numeric', ...(at.getFullYear() === today.getFullYear() ? {} : {year:'numeric'})}).format(at);
}
const basename = path => String(path ?? '').replace(/\/+$/, '').split('/').pop() || path;

/** Session rows in the overview's order and groups; the status rides on the icon. */
export function sessionRows(data, { selectedTerminal, selectedSession, now } = {}) {
  const rows = [];
  for (const group of directoryGroups(data, { now })) {
    for (const r of group.rows) {
      const statusOnly = r.kind === 'private' || !!r.unshared;
      const current = !statusOnly && ((!!r.terminal && r.terminal === selectedTerminal) || (!!r.session && r.session === selectedSession));
      const label = windowStatusLabel(r);
      rows.push({
        key: `session:${r.terminal ?? ''}:${r.session ?? ''}`,
        group: group.title,
        icon: `session-${r.terminal ? (['input','working','busy'].includes(r.phase) ? 'active' : 'open') : 'saved'}`,
        label: r.title || 'New conversation',
        detail: [basename(r.workspace), r.model, r.terminal && label !== 'Open' ? label : ''].filter(Boolean).join(' · '),
        meta: shortAge(r.updatedAt || Date.parse(r.updated), now ?? Date.now()),
        current,
        disabled: statusOnly,
        target: { terminal: r.terminal || null, session: r.session || null },
      });
    }
  }
  return rows;
}

export function modelRows(models, query) {
  const shown = displayedModel(models);
  return (models?.options ?? []).filter(o => matches(query, o.spec, o.label)).map(o => ({
    key: `model:${o.spec}`, group: o.group, icon: 'model', label: o.label, detail: o.warning || '',
    current: o.spec === shown.spec, spec: o.spec, levels: o.levels ?? [],
  }));
}

const EFFORT_HINTS = {
  off: 'No extended reasoning',
  minimal: 'Fastest, minimal reasoning',
  low: 'Quick reasoning',
  medium: 'Balanced speed & depth',
  high: 'Deep reasoning',
  xhigh: 'Extra-deep reasoning',
  max: 'Maximum reasoning depth',
};

/** Thinking level choices for `spec` (or the currently displayed model). */
export function effortRows(models, spec) {
  const shown = displayedModel(models);
  const targetSpec = spec || shown.spec;
  const option = models?.options?.find(o => o.spec === targetSpec);
  const levels = option?.levels ?? (targetSpec === shown.spec ? shown.levels : []);
  const activeEffort = targetSpec === shown.spec
    ? shown.effort
    : (option?.defaultEffort && levels.includes(option.defaultEffort) && option.defaultEffort)
      || (shown.effort && levels.includes(shown.effort) && shown.effort)
      || levels[0]
      || '';
  return levels.map(level => ({
    key: `effort:${targetSpec}:${level}`,
    icon: 'thinking',
    label: level[0].toUpperCase() + level.slice(1),
    detail: EFFORT_HINTS[level.toLowerCase()] || '',
    current: level === activeEffort,
    value: level,
    spec: targetSpec,
  }));
}

/** The thinking levels of the shown model (kept for callers inspecting raw level metadata). */
export function effortLevels(models) {
  const shown = displayedModel(models);
  return shown.levels.map(level => ({ value: level, label: level[0].toUpperCase() + level.slice(1), current: level === shown.effort }));
}

export function folderRows(folders, query, currentPath) {
  return (folders ?? []).filter(f => matches(query, f.name, f.path)).map(f => ({
    key: `folder:${f.id}`, icon: 'folder', label: f.name, detail: f.path,
    meta: [f.open ? `${f.open} open` : '', f.sessions ? `${f.sessions} saved` : ''].filter(Boolean).join(' · '),
    current: f.path === currentPath, folder: f.id,
  }));
}

/**
 * Data for the pickers. Sessions page in as the panel scrolls; folders load
 * once per opening; models come from the followed window's snapshot.
 */
export function createPickers({ api, changed, choose, selectModel, selectEffort = () => {}, selection, now = () => Date.now(), delay = 150 }) {
  let sessions = null, folders = null, timer;
  function close() { clearTimeout(timer); sessions = null; folders = null; }
  function loadSessions(state, wait) {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const params = new URLSearchParams({ limit: String(state.limit), catalog: '1', order: 'active', q: state.query });
      try {
        const result = await (await api('/sessions?' + params)).json();
        if (sessions !== state) return;
        state.data = result; state.error = '';
      } catch (e) {
        if (sessions !== state) return;
        state.error = e?.message || 'Could not load sessions.';
      }
      state.loading = false; changed();
    }, wait);
  }
  function sessionState(query) {
    if (sessions?.query === query) return sessions;
    sessions = { query, limit: SESSION_PAGE, data: sessions?.data ?? null, loading: true, error: '' };
    loadSessions(sessions, delay);
    return sessions;
  }
  function folderState() {
    if (folders) return folders;
    const state = folders = { list: null, error: '' };
    (async () => {
      try { state.list = (await (await api('/folders')).json()).folders ?? []; }
      catch (e) { state.error = e?.message || 'Could not load folders.'; }
      if (folders === state) changed();
    })();
    return state;
  }
  /** Rows plus one status line (loading, empty, error) for the target. */
  function list(target, view) {
    if (target.kind !== 'sessions') sessions = null;
    if (target.kind !== 'new') folders = null;
    if (target.kind === 'model') {
      const rows = modelRows(view?.models, target.query);
      return { rows, header: { title: 'Select model' }, status: rows.length ? '' : NO_MATCH };
    }
    if (target.kind === 'effort') {
      const shown = displayedModel(view?.models);
      const spec = target.spec || shown.spec;
      const option = view?.models?.options?.find(o => o.spec === spec);
      const modelLabel = target.modelLabel || option?.label || shown.label || spec;
      const rows = effortRows(view?.models, spec);
      return {
        rows,
        header: {
          title: modelLabel ? `Thinking · ${modelLabel}` : 'Thinking level',
          back: target.fromModel ? { kind: 'model', query: '', forced: true } : null,
        },
        status: rows.length ? '' : 'No thinking levels for this model',
      };
    }
    if (target.kind === 'new') {
      const state = folderState();
      const rows = state.list ? folderRows(state.list, target.query, view?.place?.path) : [];
      return { rows, status: state.error || (!state.list ? SEARCHING : rows.length ? '' : NO_MATCH), loading: !state.list && !state.error };
    }
    const state = sessionState(target.query), { terminal, session } = selection();
    const rows = sessionRows(state.data, { selectedTerminal: terminal, selectedSession: session, now: now() });
    const loading = state.loading;
    return { rows, loading, more: !!state.data?.more,
      status: state.error || (loading ? SEARCHING : rows.length ? '' : NO_MATCH) };
  }
  /** Scrolling near the end pages in more sessions. */
  function more(target) {
    const state = sessions;
    if (target.kind !== 'sessions' || !state || state.query !== target.query || state.loading || !state.data?.more) return false;
    state.limit += SESSION_PAGE; state.loading = true; loadSessions(state, 0); changed();
    return true;
  }
  function run(target, row) {
    if (row.disabled) return null;
    if (target.kind === 'model') {
      if (row.levels?.length) {
        return { kind: 'effort', query: '', forced: !!target.forced, spec: row.spec, modelLabel: row.label, fromModel: true };
      }
      selectModel(row.spec, !!target.forced);
      return null;
    }
    if (target.kind === 'effort') {
      if (target.spec) selectModel(target.spec, !!target.forced, row.value);
      else selectEffort(row.value);
      return null;
    }
    if (target.kind === 'new') choose(null, null, row.folder);
    else choose(row.target.terminal, row.target.session, null, row.current);
    return null;
  }
  return { list, more, run, close, effort: level => selectEffort(level) };
}

// Line icons on a 24px grid, drawn in the row's muted ink. Commands without
// their own glyph share the slash mark so every row keeps the same rhythm.
const ICONS = {
  command: '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="m14 8-4 8"/>',
  skill: '<path d="M12 4.5 13.8 10l5.7.2-4.5 3.4 1.6 5.4-4.6-3.2-4.6 3.2 1.6-5.4-4.5-3.4 5.7-.2z"/>',
  option: '<circle cx="12" cy="12" r="3"/>',
  help: '<circle cx="12" cy="12" r="8"/><path d="M9.8 9.6a2.3 2.3 0 1 1 3.3 2.1c-.7.4-1.1.9-1.1 1.7M12 16.5v.1"/>',
  resume: '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 9"/><path d="M4.5 4.5V9H9M12 8v4l3 2"/>',
  new: '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M12 8.5v7M8.5 12h7"/>',
  model: '<path d="M12 3.5c.6 4.4 2.6 6.9 7 8.5-4.4 1.6-6.4 4.1-7 8.5-.6-4.4-2.6-6.9-7-8.5 4.4-1.6 6.4-4.1 7-8.5z"/>',
  thinking: '<path d="M12 3a6.5 6.5 0 0 0-3.8 11.8c.7.5 1.1 1.2 1.2 2h5.2c.1-.8.5-1.5 1.2-2A6.5 6.5 0 0 0 12 3zM9.8 19.5h4.4M10.5 22h3"/>',
  compact: '<path d="M8 4v4H4M16 4v4h4M8 20v-4H4M16 20v-4h4"/>',
  clear: '<path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/>',
  fork: '<circle cx="7" cy="6" r="2"/><circle cx="17" cy="6" r="2"/><circle cx="7" cy="18" r="2"/><path d="M7 8v8M17 8c0 4-10 3-10 8"/>',
  back: '<path d="M10 7 5 12l5 5M5 12h9a5 5 0 0 1 0 10"/>',
  share: '<path d="M12 15V4M8 8l4-4 4 4M5 13v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5"/>',
  log: '<path d="M8 7h11M8 12h11M8 17h11M4.5 7h.01M4.5 12h.01M4.5 17h.01"/>',
  loop: '<path d="M17 4l3 3-3 3"/><path d="M4 12V11a4 4 0 0 1 4-4h12M7 20l-3-3 3-3"/><path d="M20 12v1a4 4 0 0 1-4 4H4"/>',
  schedule: '<circle cx="12" cy="13" r="7.5"/><path d="M12 9.5V13l2.5 1.5M9 3.5h6M12 3.5v2"/>',
  tasks: '<rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="m7.5 10 2.5 2-2.5 2m4.5 0h4.5"/>',
  btw: '<path d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v6A2.5 2.5 0 0 1 16.5 15H10l-4 3.5V15a2.5 2.5 0 0 1-1-2V6.5z"/><path d="M9.5 9.5h5"/>',
  sandbox: '<path d="M12 3.5 19.5 7.5v9L12 20.5 4.5 16.5v-9L12 3.5z"/><path d="M12 12v8.5M12 12l7.5-4.5M12 12 4.5 7.5"/>',
  env: '<path d="M4 8h16M4 16h16"/><circle cx="9" cy="8" r="2"/><circle cx="15" cy="16" r="2"/>',
  goal: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r=".6"/>',
  version: '<circle cx="12" cy="12" r="8"/><path d="M12 11v5M12 8v.1"/>',
  update: '<path d="M12 4v11M8 11l4 4 4-4M5 20h14"/>',
  restart: '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3L19.5 9"/><path d="M19.5 4.5V9H15"/>',
  done: '<circle cx="12" cy="12" r="8"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  folder: '<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  'session-active': '<circle cx="12" cy="12" r="4" fill="currentColor"/>',
  'session-open': '<circle cx="12" cy="12" r="4"/>',
  'session-saved': '<path d="M7 4.5h10v15l-5-3.5-5 3.5z"/>',
};
ICONS.sessions = ICONS.resume;
ICONS.privacy = '<path d="M12 3.5 5 6v6c0 4 3 7 7 8.5 4-1.5 7-4.5 7-8.5V6z"/>';

export function menuIcon(name) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] ?? ICONS.command}</svg>`;
}
/** The icon for a completion row: a skill star, its own glyph, or the shared mark. */
export function commandIcon(label, handler) {
  if (handler === 'skill') return 'skill';
  const name = String(label).replace(/^\//, '');
  return Object.hasOwn(ICONS, name) ? name : 'command';
}
