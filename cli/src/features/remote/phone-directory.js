import { normalizeResumeQuery } from '../../session/resume-query.js';
import { gridGroups, hasActiveWork, hasOpenWindow, sessionGridGroup } from './session-order.js';
import { inlineConfirmation } from './phone-confirm.js';

// Same-origin, paired computer only. The gateway ranks windows and sessions before pagination.
function calendarStamp(now) {
  const clock = Intl.DateTimeFormat(undefined, {hour:'2-digit', minute:'2-digit', hourCycle:'h23'});
  const date = Intl.DateTimeFormat(undefined, {year:'numeric', month:'short', day:'numeric'});
  // Compare calendar days on the phone, even when a DST day isn't 24 hours long.
  const today = new Date(now), yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const todayKey = today.toDateString(), yesterdayKey = yesterday.toDateString();
  return time => {
    const instant = new Date(time);
    if (!time || !Number.isFinite(instant.getTime())) return { day:'other', text:'' };
    const day = instant.toDateString();
    if (day === todayKey) return { day:'today', text:clock.format(time) };
    if (day === yesterdayKey) return { day:'yesterday', text:clock.format(time) };
    return { day:'earlier', text:`${date.format(time)} · ${clock.format(time)}` };
  };
}
const groupTitles = { computer:'Open on this computer', remote:'Opened from Remote', recent:'Saved sessions', today:'Today', yesterday:'Yesterday' };
function directoryPhase(r) {
  if (r.unshared) return 'unshared';
  const phase = hasOpenWindow(r) ? r.phase ?? 'idle' : 'history';
  return r.completed === true && (phase === 'idle' || phase === 'history') ? 'completed' : phase;
}
/** Preserve the gateway's order within each overview section. */
export function directoryGroups(data, {now = Date.now(), exclude} = {}) {
  if (!data) return [];
  const stamp = calendarStamp(now);
  const groups = Object.fromEntries(gridGroups.map(key => [key, []]));
  for (const row of data.rows ?? []) {
    if (exclude && row.session && exclude.has(row.session)) continue;
    const { day, text } = stamp(row.updatedAt || Date.parse(row.updated));
    const timeLabel = day === 'today' || day === 'yesterday' ? `${groupTitles[day]} · ${text}` : text;
    groups[sessionGridGroup(row)].push({ ...row, age:text, timeLabel });
  }
  return Object.entries(groups).filter(([,rows]) => rows.length).map(([key, rows]) => ({ key, title:groupTitles[key], rows }));
}

/** Keep the visible in-progress slots in place during polling; newcomers go last. */
export function stableGridRows(rows, previous) {
  if (!previous.length) return rows;
  const prior = previous.filter(hasActiveWork);
  const ordered = { computer:[], remote:[] };
  for (const row of rows.filter(hasActiveWork)) {
    const group = sessionGridGroup(row);
    const index = prior.findIndex(old => sessionGridGroup(old) === group && (row.session && old.session
      ? row.session === old.session
      : row.terminal && row.terminal === old.terminal));
    ordered[group].push({ row, rank:index === -1 ? prior.length : index });
  }
  for (const group of Object.values(ordered)) group.sort((a, b) => a.rank - b.rank).reverse();
  return rows.map(row => hasActiveWork(row) ? ordered[sessionGridGroup(row)].pop().row : row);
}

const livePhaseRank = { input:0, working:1, busy:2, idle:3 };
function preferredOnlineWindow(online, session) {
  if (!session || !online?.length) return null;
  const matches = online.filter(w => w.session === session);
  if (!matches.length) return null;
  matches.sort((a, b) => (livePhaseRank[a.phase] ?? 3) - (livePhaseRank[b.phase] ?? 3)
    || Number(!!a.phoneCreated) - Number(!!b.phoneCreated)
    || String(a.terminal ?? '').localeCompare(String(b.terminal ?? '')));
  return matches[0];
}

/** Project `/sessions <query>` hits onto drawer rows, enriched with live window state. */
export function searchSection(sessionSearch, data, query, {now = Date.now()} = {}) {
  if (!sessionSearch) return null;
  const q = normalizeResumeQuery(query || '').toLowerCase();
  const target = normalizeResumeQuery(sessionSearch.query || '').toLowerCase();
  if (!target) return null;
  if (q ? q !== target : sessionSearch.phase !== 'searching') return null;
  if (sessionSearch.phase === 'searching') {
    return { phase:'searching', query:sessionSearch.query, rows:[] };
  }
  const stamp = calendarStamp(now);
  const online = data?.online ?? [];
  const gateway = online.find(w => w.gateway === true);
  const rows = (sessionSearch.results ?? []).map(hit => {
    const live = preferredOnlineWindow(online, hit.session);
    const catalogRow = data?.rows?.find(x => x.session === hit.session);
    const hostsRemote = !!gateway && !!live && (gateway.terminal === live.terminal || (!!gateway.session && gateway.session === hit.session));
    const parked = !hostsRemote && !!live?.phoneCreated && live.phase === 'idle';
    const unshared = !live && !!catalogRow?.unshared;
    const savedAt = hit.updatedAt || Date.parse(hit.updated) || 0;
    const liveAt = live?.updatedAt || 0;
    const updatedAt = Math.max(savedAt, liveAt);
    const { day, text } = stamp(updatedAt);
    const timeLabel = day === 'today' || day === 'yesterday' ? `${groupTitles[day]} · ${text}` : text;
    const model = live?.model || hit.model || catalogRow?.model || '';
    return {
      session: hit.session,
      title: live?.title || hit.title || 'New conversation',
      summary: hit.summary || '',
      workspace: hit.workspace || live?.workspace,
      ...(model ? { model } : {}),
      updatedAt,
      age: text,
      timeLabel,
      ...(live ? {
        terminal: live.terminal,
        phase: parked ? undefined : live.phase,
        runState: live.runState,
        completed: live.completed,
        ...(live.tmux && !parked ? { tmux:true } : {}),
        ...(hostsRemote ? { gateway:true } : {}),
        ...(parked ? { parked:true } : {}),
      } : {}),
      ...(unshared ? { unshared:true } : {}),
    };
  });
  return { phase:'done', query:sessionSearch.query, rows };
}

/** Track whether a `/sessions <query>` run completed while this page watched the window. */
export function createSearchObserver() {
  let currentTerminal = null, baselineId = 0, openedId = 0;
  return {
    reset() { currentTerminal = null; baselineId = 0; openedId = 0; },
    observe(terminal, sessionSearch) {
      if (!terminal) { currentTerminal = null; baselineId = 0; openedId = 0; return 'none'; }
      if (terminal !== currentTerminal) {
        currentTerminal = terminal;
        openedId = 0;
        // A search already running on attach may still open on completion; an older settled one stays quiet.
        baselineId = sessionSearch ? (sessionSearch.phase === 'searching' ? sessionSearch.id - 1 : sessionSearch.id) : 0;
        return sessionSearch?.phase === 'searching' ? 'searching' : 'none';
      }
      if (!sessionSearch) return 'none';
      if (sessionSearch.phase === 'searching') return 'searching';
      if (sessionSearch.id > baselineId && sessionSearch.id !== openedId) {
        openedId = sessionSearch.id;
        return 'completed';
      }
      return 'settled';
    },
  };
}
// This is state, not an action: a window can be running even while it is
// being viewed, and an unshared window can still be waiting for input.
const phases = { input:'Needs input', working:'Running', busy:'Busy', idle:'Open',
  completed:'Completed', history:'Saved', unshared:'Open, not shared' };
const runStates = { 'waiting-task':'Waiting for task', 'waiting-background':'Background task',
  'waiting-loop':'Loop waiting', retrying:'Retrying', compacting:'Compacting' };
export function windowStatusLabel(r) {
  const phase = directoryPhase(r);
  return (phase === 'working' && runStates[r.runState]) || phases[phase] || 'Open';
}
const placeIcons = {
  desktop: ['Open on this computer', '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>'],
  tmux: ['Open in tmux', '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16M12 12h9"/>'],
};
/** Where an open row runs, shown as an icon only: in tmux, or a visible terminal. */
export function openPlace(r) {
  return hasOpenWindow(r) ? (r.tmux || r.parked || r.remoteOnly ? 'tmux' : 'desktop') : null;
}
/** Use the actual follow target, not the group: a desktop group can contain a remote mirror. */
export function canCloseDesktop(row, online) {
  if (!row.terminal || row.gateway || row.unshared || row.kind === 'private') return false;
  const owner = online?.find(w => w.terminal === row.terminal);
  return owner?.phase === 'idle' && !owner.phoneCreated && !owner.gateway && owner.session === row.session;
}
export function rowMetaText(r) {
  const workspaceLabel = r.workspace ? String(r.workspace).replace(/\/+$/, '').split('/').pop() || r.workspace : '';
  const note = r.unshared ? 'Not shared · run /remote in that window' : r.kind === 'private' ? 'Update evot there' : '';
  return [workspaceLabel, r.model, r.timeLabel, note].filter(Boolean).join(' · ');
}
export function sessionOverview({ api, selected, selectedSession, choose, closeDesktop, create, createIn, host, ask }) {
  const el = id => document.getElementById(id);
  const observer = createSearchObserver();
  let timer, version = 0, data = null, limit = 40, locked = false, painted = '', error = '', loadingMore = false;
  let latestSearch = null, pendingQuery = '';
  const overview = el('sessionOverview');
  const confirmation = inlineConfirmation();
  function row(r) {
    const live = !!r.terminal, statusOnly = r.kind === 'private' || !!r.unshared;
    const button = document.createElement(statusOnly ? 'div' : 'button');
    if (!statusOnly) { button.type = 'button'; button.disabled = locked; }
    button.className = 'terminal-row';
    const current = !statusOnly && ((live && r.terminal === selected()) || (!!r.session && r.session === selectedSession?.()));
    if (current) button.setAttribute('aria-current', 'page');
    // Older windows can report a phase without sharing a session to open.
    const phase = directoryPhase(r), label = windowStatusLabel(r);
    const heading = document.createElement('span'), title = document.createElement('strong'), meta = document.createElement('small');
    heading.className = 'terminal-heading';
    title.textContent = r.title || 'New conversation';
    heading.append(title);
    if (r.gateway === true) {
      const badge = document.createElement('span');
      badge.className = 'terminal-gateway';
      badge.innerHTML = '<svg aria-hidden="true" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="5" rx="1.5"/><rect x="2" y="9" width="12" height="5" rx="1.5"/><path d="M4.5 4.5h2m-2 7h2"/></svg>Gateway';
      badge.title = 'Hosts the Remote gateway'; heading.append(badge);
    }
    const badge = document.createElement('span');
    badge.className = 'terminal-status'; badge.dataset.state = phase; badge.textContent = label;
    heading.append(badge);
    const place = openPlace(r);
    if (place) {
      const [name, paths] = placeIcons[place], icon = document.createElement('span');
      icon.className = 'terminal-open'; icon.dataset.place = place; icon.title = name;
      icon.setAttribute('aria-hidden', 'true'); // Named in the row's accessible label.
      icon.innerHTML = `<svg viewBox="0 0 24 24">${paths}</svg>`;
      heading.append(icon);
    }
    let summary = null;
    if (r.summary && r.summary !== title.textContent) {
      summary = document.createElement('span');
      summary.className = 'terminal-summary';
      summary.textContent = r.summary;
    }
    const workspaceLabel = r.workspace ? String(r.workspace).replace(/\/+$/, '').split('/').pop() || r.workspace : '';
    meta.textContent = rowMetaText(r);
    if (r.workspace && workspaceLabel !== r.workspace) meta.title = r.workspace;
    const status = r.unshared ? 'Not shared' : place && phase === 'idle' ? '' : label;
    button.setAttribute('aria-label', [title.textContent, summary?.textContent, r.gateway && 'Hosts the Remote gateway', place && placeIcons[place][0], status, r.workspace, r.model, r.timeLabel].filter(Boolean).join(', '));
    button.append(heading, ...(summary ? [summary] : []), meta);
    if (!statusOnly) button.onclick = () => {
      if (!current) { choose(r.terminal || null, r.session || null); return; }
      showOverview(false); el('openOverview').focus();
    };
    if (canCloseDesktop(r, data?.online)) {
      const wrap = document.createElement('div'), close = document.createElement('button');
      wrap.className = 'session-row'; close.type = 'button'; close.className = 'row-action'; close.disabled = locked;
      const id = JSON.stringify([r.terminal, r.session]), name = title.textContent;
      confirmation.render(close, 'close', id, name);
      close.onclick = async () => {
        if (!locked && confirmation.click(close, 'close', id, name) && await closeDesktop(r)) reload();
      };
      wrap.append(button, close);
      return wrap;
    }
    // Saved sessions and idle windows the phone opened can be deleted; the computer closes such a window first.
    return (live && !r.parked) || current || statusOnly || !r.session ? button : deletable(button, r);
  }
  // Deleting affects the stored session, not just this browser's overview.
  const removing = new Set();
  function deletable(button, r) {
    const wrap = document.createElement('div'), remove = document.createElement('button');
    wrap.className = 'session-row'; wrap.dataset.session = r.session;
    const name = r.title || 'session';
    remove.type = 'button'; remove.className = 'row-action'; remove.disabled = locked || removing.has(r.session);
    confirmation.render(remove, 'delete', r.session, name);
    wrap.append(button, remove);
    remove.onclick = async () => {
      if (locked || removing.has(r.session) || !confirmation.click(remove, 'delete', r.session, name)) return;
      removing.add(r.session); remove.disabled = button.disabled = true; wrap.setAttribute('aria-busy', 'true');
      try {
        await api('/sessions/delete', { session: r.session });
        if (data) data = {...data, rows: data.rows.filter(x => x.session !== r.session), count: Math.max(0, data.count - 1)};
        error = ''; reload(200);
      } catch (e) {
        error = e.message || 'Could not delete the session.'; reload(1500);
      } finally { removing.delete(r.session); painted = ''; paint(); }
    };
    return wrap;
  }
  function group({key, title, rows}) {
    const section = document.createElement('section'), heading = document.createElement('h3');
    section.className = 'session-group'; section.dataset.group = key;
    heading.id = 'overview-group-' + key;
    heading.textContent = title;
    section.setAttribute('aria-labelledby', heading.id);
    section.append(heading, ...rows.map(row));
    return section;
  }
  function matchedGroup(active) {
    if (!active) return null;
    if (active.phase === 'searching') {
      const section = document.createElement('section'), heading = document.createElement('h3'), status = document.createElement('div');
      section.className = 'session-group session-search-group';
      heading.id = 'session-group-matched'; heading.textContent = 'Matched by evot';
      section.setAttribute('aria-labelledby', heading.id);
      status.className = 'search-status-row'; status.setAttribute('role', 'status');
      const glyph = document.createElement('evot-activity'), text = document.createElement('span');
      glyph.setAttribute('data-running', ''); glyph.setAttribute('aria-hidden', 'true');
      text.textContent = `Searching for “${active.query}”…`;
      status.append(glyph, text);
      if (ask?.canStop?.()) {
        const stop = document.createElement('button');
        stop.type = 'button'; stop.className = 'search-cancel'; stop.textContent = 'Stop';
        stop.onclick = () => ask.stop();
        status.append(stop);
      }
      section.append(heading, status);
      return section;
    }
    if (!active.rows.length) return null;
    return group({ key:'matched', title:'Matched by evot', rows:active.rows });
  }
  function paint() {
    const problem = error || (data?.unavailable ? 'A terminal is not responding; saved sessions are temporarily hidden.'
      : data?.failed ? 'Saved sessions unavailable. Retrying…' : '');
    if (overview.hidden) return;
    const rawQuery = el('sessionSearch').value.trim();
    const q = rawQuery.toLowerCase();
    const effectiveSearch = pendingQuery
      ? { id:0, query:pendingQuery, phase:'searching', results:[] }
      : latestSearch;
    const activeSearch = searchSection(effectiveSearch, data, rawQuery);
    const exclude = activeSearch?.rows?.length ? new Set(activeSearch.rows.map(r => r.session)) : undefined;
    const groups = directoryGroups(data, { exclude });
    el('overviewHost').textContent = host() ?? '';
    el('overviewMore').hidden = !data?.more;
    el('overviewMore').disabled = loadingMore; el('overviewMore').textContent = loadingMore ? 'Loading…' : 'Load more';
    // The computer's semantic search (/sessions <request>) runs as an agent turn in the followed window.
    const askable = !!q && !activeSearch && ask?.available();
    el('askSearch').hidden = !askable;
    if (askable) el('askSearch').textContent = `Ask evot: /sessions ${rawQuery}`;
    const hasSearchContent = activeSearch?.phase === 'searching' || !!activeSearch?.rows?.length;
    el('overviewMessage').textContent = problem || (groups.length || hasSearchContent ? '' : !data ? 'Loading sessions…'
      : q ? 'No matching sessions.' : 'No sessions yet. Start a new session to get going.');
    const canStopSearch = activeSearch?.phase === 'searching' && !!ask?.canStop?.();
    // Raw activity ticks don't matter once the visible time labels have been formatted.
    const renderKey = JSON.stringify([activeSearch, canStopSearch, groups, selected(), selectedSession?.(), locked],
      (key, value) => key === 'updatedAt' || key === 'updated' ? undefined : value);
    if (renderKey !== painted) {
      painted = renderKey;
      const refocus = confirmation.button && document.activeElement === confirmation.button;
      const top = matchedGroup(activeSearch);
      el('overviewCards').replaceChildren(...(top ? [top] : []), ...groups.map(group));
      if (!confirmation.button?.isConnected) confirmation.cancel();
      else if (refocus) confirmation.button.focus({preventScroll:true});
    }
  }
  const current = mine => mine === version && !overview.hidden && !document.hidden;
  async function load(mine) {
    if (!current(mine)) return;
    const params = new URLSearchParams({limit, catalog:'1', order:'active', q:el('sessionSearch').value.trim()});
    try {
      const response = await api('/sessions?' + params), result = await response.json();
      if (!current(mine)) return;
      data = { ...result, rows:stableGridRows(result.rows ?? [], data?.rows ?? []) };
      error = ''; loadingMore = false;
    } catch {
      if (!current(mine)) return;
      loadingMore = false; data = null; error = 'Could not refresh sessions. Retrying…';
    }
    paint();
    timer = setTimeout(() => load(mine), 1800);
  }
  function reload(delay = 0) {
    clearTimeout(timer);
    const mine = ++version;
    if (!current(mine)) return;
    timer = setTimeout(() => load(mine), delay);
  }
  function resetFilter() {
    resetPage(120);
  }
  function resetPage(delay = 0) {
    confirmation.cancel();
    limit = 40; loadingMore = false; data = null; error = ''; painted = '';
    paint(); reload(delay);
  }
  function showOverview(show, query = '') {
    if (show === !overview.hidden && (!show || query === el('sessionSearch').value)) return;
    el('sessionSearch').value = query;
    overview.hidden = el('overviewTitle').hidden = !show;
    el('threadTitle').hidden = show;
    el('conversation').classList.toggle('viewing-overview', show);
    resetPage();
    if (show) { overview.scrollTop = 0; el('overviewTitle').focus(); }
    else el('overviewCards').replaceChildren();
  }
  el('openOverview').onclick = () => showOverview(true);
  el('backToChat').onclick = () => { showOverview(false); el('openOverview').focus(); };
  const headIdentity = el('headIdentity');
  if (headIdentity) {
    headIdentity.onclick = () => {
      const btn = el('openOverview');
      if (btn && !btn.hidden && !btn.disabled && overview.hidden) showOverview(true);
    };
  }
  el('sessionSearch').oninput = resetFilter;
  const cancelOutside = e => {
    if (confirmation.button && !confirmation.button.contains(e.target)) confirmation.cancel();
  };
  document.addEventListener('pointerdown', cancelOutside);
  document.addEventListener('focusin', cancelOutside);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && confirmation.button) { confirmation.cancel(); e.preventDefault(); }
  });
  el('overviewMore').onclick = () => { limit += 40; loadingMore = true; paint(); reload(); };
  el('askSearch').onclick = () => {
    const q = el('sessionSearch').value.trim();
    if (!q) return;
    if (ask.submit(q) !== false) { pendingQuery = q; painted = ''; paint(); }
  };
  // Only the unusual case needs a word: a local test page served over plain HTTP.
  el('transport').textContent = location.protocol === 'https:' ? '' : 'Not encrypted';
  document.addEventListener('visibilitychange', () => { confirmation.cancel(); reload(); });
  el('newInFolder').onclick = createIn;
  el('newSession').onclick = create;
  return {
    showOverview,
    observe(snapshot, currentTerminal, canAutoOpen = true) {
      latestSearch = snapshot?.sessionSearch ?? null;
      if (latestSearch || !snapshot?.active) pendingQuery = '';
      const transition = observer.observe(currentTerminal, latestSearch);
      if (transition === 'completed' && latestSearch) {
        if (!overview.hidden) {
          const currentQuery = normalizeResumeQuery(el('sessionSearch').value).toLowerCase();
          const targetQuery = normalizeResumeQuery(latestSearch.query).toLowerCase();
          if (!currentQuery || currentQuery === targetQuery) {
            el('sessionSearch').value = latestSearch.query;
            resetFilter();
            return;
          }
          paint();
          return;
        }
        if (canAutoOpen && overview.hidden && latestSearch.results?.length > 0 && !document.querySelector('dialog[open]')) {
          showOverview(true, latestSearch.query);
        }
        return;
      }
      paint();
    },
    lock(value) { if (value !== locked) { locked = value; if (locked) confirmation.cancel(); paint(); } },
    reset() {
      ++version; clearTimeout(timer); data = null; locked = false; error = ''; painted = '';
      latestSearch = null; pendingQuery = ''; observer.reset();
      showOverview(false);
    },
  };
}
