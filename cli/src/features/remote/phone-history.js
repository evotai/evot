import { paintCommandNotice } from './phone-notice.js';
import { appendDirSegments, splitFilePath } from './file-path.js';
import { hasSessionSearchId, parseSessionSearchItem } from '../../session/session-search.js';

// A window from before the computer sent rendered Markdown: show its text as written.
function plainHtml(text) {
  const esc = String(text ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
  return esc.split(/\n{2,}/).map(p => '<p>' + p.replace(/\n/g, '<br>') + '</p>').join('');
}

export function upgradeSessionHits(node, s) {
  const doc = node.ownerDocument ?? document;
  const byId = new Map((s?.sessionSearch?.results ?? []).map(r => [r.session, r]));
  for (const li of node.querySelectorAll('li')) {
    const parsed = parseSessionSearchItem(li.textContent ?? '');
    if (!parsed) continue;
    li.parentElement?.classList.add('session-hit-list');
    li.classList.add('session-hit-item');
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'session-hit';
    button.dataset.openSession = parsed.sessionId;
    const current = parsed.sessionId === s?.sessionId;
    if (current) button.setAttribute('aria-current', 'page');
    const meta = byId.get(parsed.sessionId);
    const title = doc.createElement('strong');
    title.className = 'session-hit-title';
    const hasDistinctTitle = !!meta?.title && meta.title !== parsed.summary;
    title.textContent = hasDistinctTitle ? meta.title : parsed.summary;
    button.append(title);
    if (hasDistinctTitle) {
      const summary = doc.createElement('span');
      summary.className = 'session-hit-summary';
      summary.textContent = parsed.summary;
      button.append(summary);
    }
    const detail = doc.createElement('small');
    detail.className = 'session-hit-meta';
    detail.textContent = [parsed.date, meta?.workspace, meta?.model, parsed.sessionId.slice(0, 8), current ? 'Current session' : ''].filter(Boolean).join(' · ');
    button.append(detail);
    li.replaceChildren(button);
  }
}

// Reuse the actual DOM node across deltas, completion and bounded-history shifts:
// an expanded thinking block, text selection or focused button must not reset on poll.
function paintBlock(node, block, expanded, s) {
  if (block.kind === 'thinking') {
    if (node.source === (block.html ?? block.text)) return;
    if (!node.firstChild) {
      node.className = 'reason-card';
      const summary = document.createElement('summary'),
        preview = document.createElement('span'),
        text = document.createElement('div');
      summary.append('Thinking', preview);
      preview.className = 'reason-tail';
      text.className = 'reason-full';
      node.append(summary, text);
    }
    node.source = block.html ?? block.text;
    // The folded preview is the last lines as read, without Markdown marks.
    let readable = block.text;
    if (block.html) { const scratch = document.createElement('div'); scratch.innerHTML = block.html.replace(/<\/(p|li|h\d|div|pre|tr)>/g, '$&\n'); readable = scratch.textContent; }
    node.firstChild.lastChild.textContent = readable
      .trimEnd()
      .split('\n')
      .filter(Boolean)
      .slice(-2)
      .join('\n')
      .slice(-220);
    if (block.html) { node.lastChild.innerHTML = block.html; node.lastChild.classList.add('text-content'); }
    else node.lastChild.textContent = block.text;
  } else if (block.kind === 'tool') {
    // The TUI sends exactly the current compact/expanded tool card. Do not
    // parse tool names, exit codes or lifecycle states again in the browser.
    paintDiff(node, block.diff);
    if (!node.querySelector('.tool-rail')) {
      node.className = 'tool-activity';
      const rail = document.createElement('div'), toggle = document.createElement('button');
      rail.className = 'tool-rail'; rail.tabIndex = 0;
      toggle.type = 'button'; toggle.className = 'tool-details'; toggle.textContent = '···';
      node.prepend(rail, toggle);
    }
    const rail = node.querySelector('.tool-rail'), toggle = node.querySelector('.tool-details');
    node.dataset.state = block.state;
    const label = expanded ? 'Collapse tool details' : 'Expand tool details';
    toggle.ariaLabel = toggle.title = label;
    toggle.setAttribute('aria-pressed', String(expanded));
    if (node.source !== block.text || node.expanded !== expanded) {
      paintCard(rail, block.text);
      node.source = block.text; node.expanded = expanded;
    }
    rail.title = `Tool · ${block.state}. Scroll sideways for long lines.`;
  } else {
    const hasHits = hasSessionSearchId(block.text ?? '');
    const hitKey = hasHits
      ? '\0' + JSON.stringify([s?.sessionId ?? '', (s?.sessionSearch?.results ?? []).map(r => [r.session, r.title, r.workspace, r.model])])
      : '';
    const nextSource = (block.html ?? block.text) + hitKey;
    if (node.source === nextSource) return;
    const offsets = Array.from(node.querySelectorAll('.table-wrap'), (el) => el.scrollLeft);
    node.source = nextSource;
    node.className = 'text-content';
    // The computer sends the TUI's own Markdown layout; a window too old to send it shows plain text.
    node.innerHTML = block.html ?? plainHtml(block.text);
    if (hasHits) upgradeSessionHits(node, s);
    node.querySelectorAll('.table-wrap').forEach((el, i) => {
      if (offsets[i]) el.scrollLeft = offsets[i];
    });
  }
}
// A tool card row for row as the TUI draws it: headline, status, body. Lines never
// wrap; the card scrolls sideways. The ··· button stands in for the TUI's ctrl+o, so
// its key hints are dropped. A mixed group can have several different marks.
function paintCard(rail, text) {
  const rows = text.replace(/\s*\(ctrl\+o[^)]*\)/g, '').split(/\r?\n/).filter((row, i) => i === 0 || row.trim());
  const lines = document.createElement('div');
  lines.className = 'card-lines';
  rows.forEach((row, i) => {
    const line = document.createElement('div');
    line.className = i === 0 ? 'card-row card-head' : 'card-row';
    const mark = /^(\s*)([✓✗●○■])(.*)$/.exec(row);
    if (mark) {
      const glyph = document.createElement('span'); glyph.className = 'card-mark'; glyph.textContent = mark[2];
      glyph.dataset.mark = mark[2];
      line.append(mark[1], glyph, mark[3]);
    } else line.textContent = row || ' ';
    lines.append(line);
  });
  rail.replaceChildren(lines);
}
// A Write/Edit patch as the TUI lays it out on a narrow pane: recessed line
// numbers, row tint for added/removed lines, a stronger fill on changed words.
// Long lines wrap beside the gutter, never under it.
function paintDiff(node, rows) {
  const key = rows ? JSON.stringify(rows) : '';
  if (node.diffKey === key) return;
  node.diffKey = key;
  node.querySelector('.tool-diff')?.remove();
  if (!rows?.length) return;
  const box = document.createElement('div'), lines = document.createElement('div');
  box.className = 'tool-diff'; box.tabIndex = 0; box.setAttribute('aria-label', 'Patch. Scroll sideways for long lines.');
  lines.className = 'diff-lines'; box.append(lines);
  box.addEventListener('scroll', () => box.toggleAttribute('data-scrolled', box.scrollLeft > 0), { passive: true });
  for (const row of rows) {
    const line = document.createElement('div'), num = document.createElement('span'), code = document.createElement('span');
    line.className = 'diff-row'; line.dataset.kind = row.kind;
    num.className = 'diff-num'; num.textContent = row.num ?? '';
    code.className = 'diff-code';
    for (const seg of row.code) {
      if (seg.word) { const mark = document.createElement('mark'); mark.textContent = seg.text; code.append(mark); }
      else code.append(seg.text);
    }
    line.append(num, code);
    lines.append(line);
  }
  node.append(box);
}
export function updateToolAt(toggle, s) {
  const node = toggle.closest('[data-kind="tool"]'), row = node?.parentElement;
  if (!row) return false;
  const i = Number(row.dataset.index) - (s.messageOffset ?? 0);
  const blocks = i === s.messages.length ? s.liveBlocks : s.messages[i]?.blocks;
  const block = blocks?.[Array.prototype.indexOf.call(row.children, node)];
  if (block?.kind !== 'tool') return false;
  paintBlock(node, block, !!s.expanded, s);
  return true;
}
// agy's ChangedFilesCard: what one run changed, under that run's footer. The
// header toggles the file list in place; Review and each file open the run's
// diff. Counts are the host's numstat; names are display text only.
export function changesCard(changes) {
  const card = document.createElement('section'), head = document.createElement('div');
  card.className = 'turn-changes'; card.dataset.turn = changes.id;
  head.className = 'turn-changes-head';
  const toggle = document.createElement('button'), list = document.createElement('div');
  const listId = `turn-files-${changes.id}`;
  toggle.type = 'button'; toggle.className = 'turn-changes-toggle'; toggle.dataset.turnToggle = '';
  toggle.setAttribute('aria-expanded', 'false'); toggle.setAttribute('aria-controls', listId);
  const count = document.createElement('span');
  count.textContent = `${changes.files} ${changes.files === 1 ? 'file' : 'files'} changed`;
  toggle.append(count, lineDelta(changes.added, changes.deleted));
  const review = document.createElement('button');
  review.type = 'button'; review.className = 'turn-changes-review'; review.dataset.turnReview = changes.id;
  review.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 4h8l4 4v12H8zM16 4v4h4M4 8v12h4M11 12h6M11 16h6"/></svg>';
  review.append('Review');
  review.ariaLabel = `Review changes from this run`;
  head.append(toggle, review);
  list.className = 'turn-changes-files'; list.id = listId; list.hidden = true;
  changes.list.forEach(file => {
    const row = document.createElement('button');
    row.type = 'button'; row.dataset.turnReview = changes.id; row.dataset.turnFile = file.name;
    const { base, dir } = splitFilePath(file.name);
    const name = document.createElement('span'); name.className = 'turn-file-name'; name.title = file.name;
    const fileBase = document.createElement('span'); fileBase.className = 'turn-file-base'; fileBase.textContent = base;
    name.append(fileBase);
    if (dir) {
      const fileDir = document.createElement('small'); fileDir.className = 'turn-file-dir';
      appendDirSegments(document, fileDir, dir);
      name.append(fileDir);
    }
    row.append(name, file.binary ? Object.assign(document.createElement('small'), {className:'line-delta', textContent:'binary'}) : lineDelta(file.added, file.deleted));
    list.append(row);
  });
  if (changes.files > changes.list.length) {
    const more = document.createElement('small'); more.className = 'turn-changes-more';
    more.textContent = `${changes.files - changes.list.length} more in Review`; list.append(more);
  }
  card.append(head, list);
  return card;
}
function lineDelta(added, deleted) {
  const delta = document.createElement('span'), plus = document.createElement('span'), minus = document.createElement('span');
  delta.className = 'line-delta'; plus.className = 'delta-add'; minus.className = 'delta-del';
  plus.textContent = '+' + added; minus.textContent = '-' + deleted;
  delta.append(plus, minus);
  delta.ariaLabel = `${added} lines added, ${deleted} lines deleted`;
  return delta;
}
/**
 * The Markdown a finished reply copies, or '' for every other row. A row with a
 * tool card is a step of the run (the model went on to call tools), as is the
 * still-streaming tail; only the answer that ends the run gets a Copy button.
 */
export function replyMarkdown(m) {
  if (m.role !== 'assistant' || m.live) return '';
  if (!m.blocks) return String(m.text ?? '').trim() ? m.text : '';
  if (m.blocks.some(b => b.kind === 'tool')) return '';
  return m.blocks.filter(b => b.kind === 'text' && b.text?.trim()).map(b => b.text).join('\n\n');
}
/**
 * Copy one reply as Markdown. The bar holds the Markdown the phone already has;
 * a bounded reply's full text stays on the computer (`fetchFull`). Safari only
 * honours a clipboard write started inside the tap itself, so a fetched reply
 * goes in as a pending ClipboardItem instead of being written after an await.
 * Returns the write's promise so tests can wait for it.
 */
export function copyMessageMarkdown(button, { fetchFull, notice, clipboard = globalThis.navigator?.clipboard, Item = globalThis.ClipboardItem }) {
  const bar = button.closest('.message-actions'), index = bar?.parentElement?.dataset.index;
  const failed = () => notice('Copy failed · long-press the text to select it.');
  if (!bar || index == null) return Promise.resolve();
  if (!clipboard) { failed(); return Promise.resolve(); }
  if (!bar.truncated) return clipboard.writeText(bar.markdown).then(() => notice('Copied as Markdown.'), failed);
  let partial = false;
  const full = Promise.resolve()
    .then(() => fetchFull(index))
    .then(body => typeof body?.markdown === 'string' ? body.markdown : Promise.reject(new Error('no markdown')))
    .catch(() => { partial = true; return bar.markdown; });
  const report = () => notice(partial ? 'Copied only the part shown here · the full reply could not be loaded.' : 'Copied as Markdown.');
  const late = () => full.then(text => clipboard.writeText(text)).then(report, failed);
  if (typeof Item !== 'function' || !clipboard.write) return late();
  const blob = full.then(text => new Blob([text], { type: 'text/plain' }));
  // Browsers without pending clipboard items can still accept the text once it arrives.
  return clipboard.write([new Item({ 'text/plain': blob })]).then(report, late);
}
function copyBar() {
  const bar = document.createElement('div'), button = document.createElement('button');
  bar.className = 'message-actions';
  button.type = 'button'; button.className = 'message-copy'; button.dataset.copyMessage = '';
  button.ariaLabel = button.title = 'Copy Markdown';
  button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>';
  button.append('Copy');
  bar.append(button);
  return bar;
}
function paintErrorNotice(body, text) {
  body.dataset.tone = 'error';
  const mark = /^(\s*)(✗)(\s+)(.*)$/s.exec(text);
  if (!mark) { body.textContent = text; return; }
  const glyph = body.ownerDocument.createElement('span');
  glyph.className = 'notice-mark';
  glyph.textContent = mark[2];
  body.append(mark[1], glyph, mark[3], mark[4]);
}

export function renderHistory(root, s, photos, thumbnail) {
  const rows = [...s.messages];
  if (s.live || s.liveBlocks?.length) rows.push({ role: 'assistant', text: s.live, blocks: s.liveBlocks, live: true });
  const first = s.messageOffset ?? 0;
  while (root.firstChild && Number(root.firstChild.dataset.index) < first) root.firstChild.remove();
  while (root.childElementCount > rows.length) root.lastElementChild.remove();
  rows.forEach((m, i) => {
    const el = root.children[i] || root.appendChild(document.createElement('article'));
    if (el.dataset.index !== String(first + i) || el.dataset.role !== m.role) {
      el.replaceChildren();
      el.source = null;
      el.dataset.index = first + i;
      el.dataset.role = m.role;
      el.className = 'message message-' + m.role;
    }
    if (m.role !== 'assistant' && !(m.role === 'notice' && m.blocks?.length)) {
      const images = m.role === 'user' && photos?.get(m.photoId);
      const source = m.command || m.changes || m.tone ? JSON.stringify([m.text, m.command, m.changes, m.tone]) : m.text;
      if (el.source === source && el.photos === images) return;
      el.photos = images; el.source = source;
      const body = document.createElement('div');
      body.className = m.role === 'user' ? 'bubble' : m.role === 'notice' ? 'terminal-notice' : 'turn-footer';
      if (m.role === 'notice' && m.command) paintCommandNotice(body, m.text, m.command);
      else if (m.role === 'notice' && m.tone === 'error') paintErrorNotice(body, m.text);
      else body.textContent = m.role === 'footer' ? m.text.replace(/✳(?!\uFE0E)/g, '✳\uFE0E') : m.text;
      if (images) {
        const strip = document.createElement('div'); strip.className = 'bubble-images';
        strip.append(...images.map(thumbnail)); body.append(strip);
      }
      el.replaceChildren(body);
      if (m.role === 'footer' && m.changes) el.append(changesCard(m.changes));
      return;
    }
    el.source = null; // A later plain notice at the same index must paint again.
    const blocks = m.blocks ?? [{ kind: 'text', text: m.text }];
    // The copy bar trails the blocks; keep it out of their index-aligned children.
    let bar = el.lastElementChild?.classList.contains('message-actions') ? el.lastElementChild : null;
    const blockCount = () => el.childElementCount - (bar ? 1 : 0);
    while (blockCount() > blocks.length) (bar ? bar.previousElementSibling : el.lastElementChild).remove();
    blocks.forEach((b, j) => {
      let node = j < blockCount() ? el.children[j] : undefined;
      if (node?.dataset.kind !== b.kind) {
        const next = document.createElement(b.kind === 'thinking' ? 'details' : 'div');
        next.dataset.kind = b.kind;
        if (node) node.replaceWith(next);
        else el.insertBefore(next, bar);
        node = next;
      }
      paintBlock(node, b, !!s.expanded, s);
    });
    const markdown = replyMarkdown(m);
    if (!markdown) { bar?.remove(); return; }
    if (!bar) { bar = copyBar(); el.append(bar); }
    // What a tap copies: these blocks, or the computer's full copy when they were bounded.
    bar.markdown = markdown;
    bar.truncated = !!m.truncated;
  });
  return rows.length;
}
