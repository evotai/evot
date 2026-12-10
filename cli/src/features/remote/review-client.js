// Standalone review document. Never poll: keep the reviewed snapshot until Refresh.
const el = id => document.getElementById(id), params = new URLSearchParams(location.search);
const terminal = params.get('terminal'), dark = params.get('theme') === 'dark', embedded = parent !== window;
// A run's review (from its changes card) instead of the working tree; `file` picks a name to open first.
const turn = params.get('turn'), focusFile = params.get('file');
let focused = false, readySent = false;
document.documentElement.dataset.theme = dark ? 'dark' : 'light';
if (embedded) {
  document.documentElement.dataset.embedded = '1';
  const back = el('back');
  back.title = back.ariaLabel = 'Close changes';
  const path = back.querySelector('path');
  if (path) path.setAttribute('d', 'M6 6l12 12M18 6 6 18');
}
function notifyReady() {
  if (!embedded || readySent) return;
  readySent = true;
  parent.postMessage('evot-review-ready', location.origin);
}
let split = matchMedia('(min-width: 850px)').matches, snapshot;
// Import only passive diff layout nodes. Repository content cannot supply links,
// attributes, scripts, interactive controls or external resources to this page.
function diffFragment(markup) {
  const template = document.createElement('template'); template.innerHTML = markup;
  const allowed = new Set(['DIV','SPAN','TABLE','TBODY','TR','TD','INS','DEL','CODE','PRE']);
  for (const node of template.content.querySelectorAll('*')) {
    if (!allowed.has(node.tagName)) { node.remove(); continue; }
    for (const attr of [...node.attributes]) if (attr.name !== 'class') node.removeAttribute(attr.name);
    if (node.classList.contains('d2h-file-header')) node.remove();
  }
  return template.content;
}
function lineStats({added,deleted}) {
  const stats = document.createElement('span'); stats.className = 'line-stats';
  const plus = document.createElement('span'), minus = document.createElement('span');
  plus.textContent = '+' + added; minus.textContent = '−' + deleted;
  stats.title = `${added} lines added, ${deleted} lines deleted`;
  stats.append(plus,' ',minus); return stats;
}
// Older terminals send only diff2html markup. Each real +/- line has one prefix
// in either layout; word highlights, gutters and split placeholders do not count.
function reviewLines(file, body) {
  if (file.lines) return file.lines;
  if (file.unified) return {
    added:body.querySelectorAll('td.d2h-ins .d2h-code-line-prefix').length,
    deleted:body.querySelectorAll('td.d2h-del .d2h-code-line-prefix').length,
  };
  if (file.note === 'No text changes.' || file.note === 'Empty file.') return {added:0,deleted:0};
}
function paintTotal(added, deleted, counted) {
  const total = el('total'), n = added + deleted, files = snapshot.files.length;
  total.replaceChildren();
  if (!files && snapshot.message) return; // not a working tree
  if (files && !counted) { total.textContent = 'Line count unavailable'; return; }
  const partial = counted < files || !!snapshot.message;
  total.append(`${n} ${n === 1 ? 'line' : 'lines'} ${partial ? 'counted' : 'changed'} · `, lineStats({added,deleted}));
  if (partial) el('message').append(` ${counted} of ${files} listed files counted.`);
}
function expand(row, open) {
  row.querySelector('.file-body').hidden = !open;
  row.querySelector('.file-toggle').setAttribute('aria-expanded', String(open));
}
function jumpTo(index) {
  const row = el('files').children[index]; expand(row,true);
  row.querySelector('.file-toggle').focus({preventScroll:true}); row.scrollIntoView();
}
function splitSinglePath(path) {
  const clean = String(path ?? '');
  const slash = clean.lastIndexOf('/');
  if (slash <= 0) return { base: clean, dir: '' };
  return { base: clean.slice(slash + 1), dir: clean.slice(0, slash) };
}
function splitFilePath(raw) {
  const text = String(raw ?? '');
  const arrow = text.indexOf(' → ');
  if (arrow < 0) return { ...splitSinglePath(text), full: text };
  const from = splitSinglePath(text.slice(0, arrow)), to = splitSinglePath(text.slice(arrow + 3));
  return {
    base: from.base === to.base ? to.base : `${from.base} → ${to.base}`,
    dir: from.dir === to.dir ? to.dir : `${from.dir || '.'} → ${to.dir || '.'}`,
    full: text,
  };
}
function appendFilename(container, base) {
  // Offer wrap opportunities after separators so an unusually long filename wraps cleanly instead of mid-word.
  const parts = base.split(/([_.-])/);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    container.append(part);
    if (i % 2 === 1 && i < parts.length - 1) container.append(document.createElement('wbr'));
  }
}
function appendDirSegments(container, dir) {
  const arrow = dir.indexOf(' → ');
  const sides = arrow >= 0 ? [dir.slice(0, arrow), dir.slice(arrow + 3)] : [dir];
  sides.forEach((side, index) => {
    if (index > 0) {
      const sep = document.createElement('span'); sep.className = 'path-arrow'; sep.textContent = ' → ';
      container.append(sep);
    }
    const parts = side.split('/');
    if (parts.length <= 2) {
      const tail = document.createElement('span'); tail.className = 'path-tail'; tail.textContent = side;
      container.append(tail);
      return;
    }
    const keep = parts.slice(-2).join('/').length <= 26 ? 2 : 1;
    const mid = document.createElement('span'); mid.className = 'path-mid'; mid.textContent = parts.slice(0, -keep).join('/');
    const tail = document.createElement('span'); tail.className = 'path-tail'; tail.textContent = '/' + parts.slice(-keep).join('/');
    container.append(mid, tail);
  });
}
function jumpOptionLabel(raw) {
  const { base, dir } = splitFilePath(raw);
  if (!dir) return base;
  const compactSide = side => {
    const parts = side.split('/');
    return side.length <= 36 || parts.length <= 2 ? side : `${parts[0]}/…/${parts[parts.length - 1]}`;
  };
  const arrow = dir.indexOf(' → ');
  const shownDir = arrow >= 0
    ? `${compactSide(dir.slice(0, arrow))} → ${compactSide(dir.slice(arrow + 3))}`
    : compactSide(dir);
  return `${base} — ${shownDir}`;
}
function stepButton(index, direction) {
  const btn = document.createElement('button'); btn.className = 'file-step';
  btn.textContent = direction > 0 ? '↓' : '↑';
  btn.title = btn.ariaLabel = direction > 0 ? 'Next file' : 'Previous file';
  const target = index + direction;
  btn.disabled = target < 0 || target >= snapshot.files.length;
  btn.onclick = () => jumpTo(target); return btn;
}
function paint() {
  const files = el('files'), jump = el('jump'); files.replaceChildren(); jump.replaceChildren(new Option('Files ('+snapshot.files.length+')',''));
  jump.hidden = snapshot.files.length < 2; el('layout').hidden = !snapshot.files.some(f=>f.unified);
  el('count').textContent = `${snapshot.files.length} ${snapshot.files.length === 1 ? 'file' : 'files'}`;
  let added = 0, deleted = 0, counted = 0;
  paintLayoutButtons();
  el('folder').textContent = [snapshot.folder,snapshot.branch].filter(Boolean).join(' · ');
  el('message').textContent = snapshot.message || (snapshot.files.length ? '' : turn ? 'No file changes in this run.' : 'Working tree clean.');
  if (turn) { document.querySelector('h1').textContent = 'Changes in this run'; if (snapshot.turn) el('folder').textContent = snapshot.turn; }
  for (const [i,file] of snapshot.files.entries()) {
    const row = document.createElement('section'), bar = document.createElement('div'), title = document.createElement('button'), body = document.createElement('div');
    row.className = 'file'; bar.className = 'file-bar'; title.className = 'file-toggle'; body.className = 'file-body';
    body.id = 'diff-' + i; title.setAttribute('aria-controls',body.id); title.setAttribute('aria-expanded','true');
    title.title = file.name;
    title.onclick = () => expand(row,body.hidden);
    const { base, dir } = splitFilePath(file.name);
    const info = document.createElement('span'), main = document.createElement('span'), name = document.createElement('span'), meta = document.createElement('span'), badge = document.createElement('span');
    info.className = 'file-info'; main.className = 'file-main'; name.className = 'filename'; meta.className = 'file-meta';
    appendFilename(name, base);
    badge.className = 'status'; badge.dataset.kind = file.status; badge.textContent = ({'?':'New',A:'Added',M:'Modified',D:'Deleted',R:'Renamed',T:'Type changed'})[file.status] || file.status;
    meta.append(badge); main.append(name, meta); info.append(main);
    if (dir) {
      const path = document.createElement('span'); path.className = 'filepath';
      appendDirSegments(path, dir);
      info.append(path);
    }
    title.append(info);
    bar.append(title);
    if (snapshot.files.length > 1) {
      const steps = document.createElement('span'); steps.className = 'file-steps';
      steps.append(stepButton(i,-1),stepButton(i,1));
      bar.append(steps);
    }
    if (file.unified) body.append(diffFragment(split ? file.split : file.unified));
    else { const note = document.createElement('p'); note.className='note'; note.textContent=file.note; body.append(note); }
    const lines = reviewLines(file,body);
    if (lines) { added += lines.added; deleted += lines.deleted; counted++; meta.append(lineStats(lines)); }
    row.append(bar,body); files.append(row); jump.add(new Option(jumpOptionLabel(file.name),String(i)));
  }
  paintTotal(added,deleted,counted);
  if (focusFile && !focused) {
    focused = true;
    const index = snapshot.files.findIndex(f => f.name === focusFile);
    if (index >= 0) requestAnimationFrame(() => jumpTo(index));
  }
}
function paintLayoutButtons() {
  el('unified').setAttribute('aria-pressed',String(!split)); el('split').setAttribute('aria-pressed',String(split));
}
async function refresh() {
  el('refresh').disabled = true; el('message').textContent = 'Loading changes…';
  try {
    const token = sessionStorage.getItem('evot.remote'); if (!token || !terminal) throw Error('Open Changes from a connected chat.');
    const r = await fetch('/changes/snapshot' + (turn ? '?' + new URLSearchParams({turn}) : ''),{headers:{Authorization:'Bearer '+token,'X-Evot-Terminal':terminal},cache:'no-store',signal:AbortSignal.timeout(20000)});
    if (!r.ok) {
      if ([401,403,409].includes(r.status)) { snapshot=null; for (const id of ['files','jump','count','total','folder']) el(id).replaceChildren(); el('jump').hidden=el('layout').hidden=true; }
      throw Error(r.status===404 ? 'Update the selected evot window to review changes.' : r.status===401 ? 'Reconnect in chat to review changes.' : 'Changes unavailable. Return to chat or try again.');
    }
    snapshot = await r.json(); paint();
  } catch(e) { el('message').textContent=e.message || 'Could not refresh changes.'; }
  finally { el('refresh').disabled=false; notifyReady(); }
}
el('refresh').onclick=refresh;
el('jump').onchange=e=>{if(e.target.value!==''){jumpTo(Number(e.target.value));e.target.value='';}};
for (const id of ['unified','split']) el(id).onclick=()=>{
  if (split === (id==='split')) return;
  split=id==='split'; paintLayoutButtons();
  snapshot.files.forEach((file,i)=>{if (file.unified) el('diff-'+i).replaceChildren(diffFragment(split ? file.split : file.unified));});
};
el('back').onclick=()=>{if(parent!==window)parent.postMessage('evot-close-changes', location.origin);else location.assign('/');};
void refresh();
