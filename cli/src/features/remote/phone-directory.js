import { normalizeResumeQuery } from '../../session/resume-query.js';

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
const groupTitles = { today:'Today', yesterday:'Yesterday', earlier:'Earlier', other:'Other' };
function directoryPhase(r) {
  if (r.unshared) return 'unshared';
  const phase = r.parked || (!r.terminal && r.kind !== 'private') ? 'history' : r.phase ?? 'idle';
  return r.completed === true && (phase === 'idle' || phase === 'history') ? 'completed' : phase;
}
/** Keep the gateway's chronological order; status badges don't affect rank. */
export function directoryGroups(data, query, {now = Date.now(), exclude} = {}) {
  if (!data) return [];
  const stamp = calendarStamp(now);
  const groups = { today:[], yesterday:[], earlier:[], other:[] };
  for (const row of data.rows ?? []) {
    if (exclude && row.session && exclude.has(row.session)) continue;
    const { day, text } = stamp(row.updatedAt || Date.parse(row.updated));
    const timeLabel = day === 'today' || day === 'yesterday' ? `${groupTitles[day]} · ${text}` : text;
    groups[day].push({ ...row, age:text, timeLabel });
  }
  return Object.entries(groups).filter(([,rows]) => rows.length).map(([key, rows]) => ({ key, title:groupTitles[key], rows }));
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
    const liveAt = live && !parked ? live.updatedAt || 0 : 0;
    const updatedAt = Math.max(savedAt, liveAt);
    const { day, text } = stamp(updatedAt);
    const timeLabel = day === 'today' || day === 'yesterday' ? `${groupTitles[day]} · ${text}` : text;
    return {
      session: hit.session,
      title: live?.title || hit.title || 'New conversation',
      summary: hit.summary || '',
      workspace: hit.workspace || live?.workspace,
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
// A parked phone-created window is not an open session on the computer's desktop.
export function hasOpenWindow(r) {
  return !r.parked && (!!r.terminal || !!r.unshared || r.kind === 'private');
}
const placeIcons = {
  desktop: ['Open on this computer', '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>'],
  tmux: ['Open in tmux', '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16M12 12h9"/>'],
};
/** Where an open row runs, shown as an icon only: in tmux, or a visible terminal. */
export function openPlace(r) {
  return hasOpenWindow(r) ? (r.tmux ? 'tmux' : 'desktop') : null;
}
export function sessionDrawer({ api, selected, selectedSession, choose, create, createIn, host, ask }) {
  const el = id => document.getElementById(id), dialog = el('sessionsDrawer');
  const observer = createSearchObserver();
  let timer, version = 0, data = null, limit = 40, locked = false, painted = '', error = '', loadingMore = false;
  let latestSearch = null, pendingQuery = '';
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
      badge.className = 'terminal-gateway'; badge.textContent = 'Gateway';
      badge.title = 'Hosts the Remote gateway'; heading.append(badge);
    }
    if (['working','completed','input','busy'].includes(phase)) {
      const badge = document.createElement('span');
      badge.className = 'terminal-status';
      badge.dataset.state = phase;
      badge.title = label;
      if (phase === 'working' || phase === 'completed') {
        badge.setAttribute('role', 'img');
        badge.setAttribute('aria-label', label);
        if (phase === 'completed') badge.textContent = '✓';
        else {
          const glyph = document.createElement('evot-activity');
          glyph.setAttribute('data-running', '');
          glyph.setAttribute('aria-hidden', 'true');
          badge.append(glyph);
        }
      } else badge.textContent = label;
      heading.append(badge);
    }
    const place = openPlace(r);
    if (place) {
      const [name, paths] = placeIcons[place], icon = document.createElement('span');
      icon.className = 'terminal-open'; icon.dataset.place = place; icon.title = name;
      icon.setAttribute('aria-hidden', 'true'); // Named in the row's accessible label.
      icon.innerHTML = `<svg viewBox="0 0 24 24">${paths}</svg>`;
      heading.append(icon);
    }
    const note = r.unshared ? 'Not shared · run /remote in that window' : r.kind === 'private' ? 'Update evot there' : '';
    let summary = null;
    if (r.summary && r.summary !== title.textContent) {
      summary = document.createElement('span');
      summary.className = 'terminal-summary';
      summary.textContent = r.summary;
    }
    meta.textContent = [r.age, r.workspace, note].filter(Boolean).join(' · ');
    const status = r.unshared ? 'Not shared' : place && phase === 'idle' ? '' : label;
    button.setAttribute('aria-label', [title.textContent, summary?.textContent, r.gateway && 'Hosts the Remote gateway', place && placeIcons[place][0], status, r.workspace, r.timeLabel].filter(Boolean).join(', '));
    button.append(heading, ...(summary ? [summary] : []), meta);
    if (!statusOnly) button.onclick = () => current ? dialog.close() : choose(r.terminal || null, r.session || null);
    // Saved sessions and idle windows the phone opened can be deleted; the computer closes such a window first.
    return (live && !r.parked) || current || statusOnly || !r.session ? button : deletable(button, r);
  }
  // A trash button on each deletable row removes the session at once, on the computer and
  // for every list. Open windows, the viewed one and status-only rows have none.
  const removing = new Set();
  function deletable(button, r) {
    const wrap = document.createElement('div'), remove = document.createElement('button');
    wrap.className = 'session-row'; wrap.dataset.session = r.session;
    remove.type = 'button'; remove.className = 'row-delete'; remove.disabled = locked;
    remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>';
    remove.setAttribute('aria-label', `Delete ${r.title || 'session'}`); remove.title = 'Delete';
    wrap.append(button, remove);
    remove.onclick = async () => {
      if (removing.has(r.session)) return;
      removing.add(r.session); remove.disabled = true; wrap.setAttribute('aria-busy', 'true');
      try {
        await api('/sessions/delete', { session: r.session });
        if (data) data = {...data, rows: data.rows.filter(x => x.session !== r.session), count: Math.max(0, data.count - 1)};
        error = ''; painted = ''; paint(); reload(200);
      } catch (e) {
        wrap.removeAttribute('aria-busy'); remove.disabled = false;
        error = e.message || 'Could not delete the session.'; painted = ''; paint(); reload(1500);
      } finally { removing.delete(r.session); }
    };
    return wrap;
  }
  // Placeholder rows while the computer reads its sessions, so the list has a shape at once.
  function skeleton() {
    return [78, 62, 70, 54, 66].map(width => {
      const row = document.createElement('div'), title = document.createElement('i'), meta = document.createElement('i');
      row.className = 'terminal-row skeleton-row'; row.setAttribute('aria-hidden', 'true');
      title.style.width = width + '%'; meta.style.width = Math.round(width / 2) + '%';
      row.append(title, meta);
      return row;
    });
  }
  function group({key, title, rows}) {
    const section = document.createElement('section'), heading = document.createElement('h3');
    section.className = 'session-group';
    heading.id = 'session-group-' + key;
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
    const rawQuery = el('sessionSearch').value.trim();
    const q = rawQuery.toLowerCase();
    const effectiveSearch = pendingQuery
      ? { id:0, query:pendingQuery, phase:'searching', results:[] }
      : latestSearch;
    const activeSearch = searchSection(effectiveSearch, data, rawQuery);
    const exclude = activeSearch?.rows?.length ? new Set(activeSearch.rows.map(r => r.session)) : undefined;
    const groups = directoryGroups(data, q, { exclude });
    el('drawerHost').textContent = host() ?? '';
    el('moreSessions').hidden = !data || !data.more;
    el('moreSessions').disabled = loadingMore; el('moreSessions').textContent = loadingMore ? 'Loading…' : 'Load more';
    // The computer's semantic search (/sessions <request>) runs as an agent turn in the followed window.
    const askable = !!q && !activeSearch && ask?.available();
    el('askSearch').hidden = !askable;
    if (askable) el('askSearch').textContent = `Ask evot: /sessions ${rawQuery}`;
    el('directoryMessage').textContent = error || (data?.unavailable ? 'A terminal is not responding; saved sessions are temporarily hidden.'
      : data?.failed ? 'Saved sessions unavailable. Retrying…' : '');
    const hasSearchContent = activeSearch?.phase === 'searching' || !!activeSearch?.rows?.length;
    el('archived').textContent = groups.length || hasSearchContent || error || data?.unavailable || data?.failed || !data ? ''
      : q ? 'No matching sessions.' : 'No sessions yet.';
    const loading = !data && !error && !hasSearchContent;
    const canStopSearch = activeSearch?.phase === 'searching' && !!ask?.canStop?.();
    const renderKey = JSON.stringify([activeSearch, canStopSearch, groups, selected(), locked, loading]);
    if (renderKey !== painted) {
      painted = renderKey;
      const top = matchedGroup(activeSearch);
      el('terminals').replaceChildren(...(top ? [top] : []), ...(loading ? skeleton() : groups.map(group)));
    }
  }
  const current = mine => mine === version && dialog.open && !document.hidden;
  async function load(mine) {
    if (!current(mine)) return;
    const params = new URLSearchParams({limit, catalog:'1', q:el('sessionSearch').value.trim()});
    try {
      const response = await api('/sessions?' + params), result = await response.json();
      if (!current(mine)) return;
      data = result; error = ''; loadingMore = false;
    } catch {
      loadingMore = false;
      if (!current(mine)) return;
      data = null; error = 'Could not refresh sessions. Retrying…';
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
    limit = 40; error = '';
    if (data) data = {...data, count:0, rows:[]};
    paint(); reload(120);
  }
  function open(message = '', query = '') {
    const info = el('selectionMessage');
    info.textContent = typeof message === 'string' ? message : ''; info.hidden = !info.textContent;
    limit = 40; data = null; error = ''; el('sessionSearch').value = query;
    if (!dialog.open) dialog.showModal();
    paint(); reload();
  }
  el('sessionSearch').oninput = resetFilter;
  el('moreSessions').onclick = () => { limit += 40; loadingMore = true; paint(); reload(); };
  el('askSearch').onclick = () => {
    const q = el('sessionSearch').value.trim();
    if (!q) return;
    if (ask.submit(q) !== false) { pendingQuery = q; painted = ''; paint(); }
  };
  // Only the unusual case needs a word: a local test page served over plain HTTP.
  el('transport').textContent = location.protocol === 'https:' ? '' : 'Not encrypted';
  el('openSessions').onclick = open;
  el('closeSessions').onclick = () => dialog.close();
  dialog.onclose = () => { ++version; clearTimeout(timer); data = null; };
  dialog.onclick = e => { if (e.target === dialog && e.clientX > dialog.getBoundingClientRect().right) dialog.close(); };
  // Swipe the drawer itself left to close it; vertical movement is list scrolling.
  let swipe = null;
  dialog.addEventListener('pointerdown', e => {
    swipe = e.pointerType === 'mouse' || e.target.closest('input, textarea, select') ? null : { x: e.clientX, y: e.clientY, dx: 0, live: false };
  });
  dialog.addEventListener('pointermove', e => {
    if (!swipe) return;
    const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
    if (!swipe.live && Math.abs(dy) > Math.abs(dx)) { swipe = null; return; }
    if (dx < -10) swipe.live = true;
    swipe.dx = dx;
    if (swipe.live) dialog.style.transform = `translateX(${Math.min(0, dx)}px)`;
  });
  const endSwipe = () => {
    if (!swipe) return;
    const close = swipe.live && swipe.dx < -Math.min(90, dialog.getBoundingClientRect().width / 3);
    swipe = null; dialog.style.transform = '';
    if (close) dialog.close();
  };
  dialog.addEventListener('pointerup', endSwipe); dialog.addEventListener('pointercancel', endSwipe);
  document.addEventListener('visibilitychange', () => reload());
  el('drawerNew').onclick = () => { dialog.close(); createIn(); };
  el('newSession').onclick = create;
  return {
    open,
    observe(snapshot, currentTerminal, canAutoOpen = true) {
      latestSearch = snapshot?.sessionSearch ?? null;
      if (latestSearch || !snapshot?.active) pendingQuery = '';
      const transition = observer.observe(currentTerminal, latestSearch);
      if (transition === 'completed' && latestSearch) {
        if (dialog.open) {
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
        if (canAutoOpen && latestSearch.results?.length > 0 && !document.querySelector('dialog[open]')) {
          open('', latestSearch.query);
        }
        return;
      }
      if (dialog.open) paint();
    },
    lock(value) { if (value !== locked) { locked = value; if (dialog.open) paint(); } },
    reset() {
      ++version; clearTimeout(timer); data = null; locked = false; error = ''; painted = '';
      latestSearch = null; pendingQuery = ''; observer.reset();
      if (dialog.open) dialog.close();
      paint();
    },
    close: () => dialog.close(),
    get visible() { return dialog.open; },
  };
}
