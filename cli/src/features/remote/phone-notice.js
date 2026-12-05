import { noticeHref, noticeResult } from '../../ui/notice-layout.js';

/** Hosts predating spans only sent text, an optional glyph flag and a URL. */
function legacySpans(text, {styled, link}) {
  const mark = styled && /^(\s*)([⋯✓✗]) /.exec(text);
  if (!mark) return link ? noticeResult(text, link) : [{text, tone:'muted'}];
  const tone = mark[2] === '✗' ? 'error' : mark[2] === '✓' ? 'success' : 'muted';
  const body = text.slice(mark[0].length);
  const rest = link ? noticeResult(body, link) : [{text:body, tone:tone === 'error' ? 'body' : 'muted'}];
  return [{text:mark[1]}, {text:mark[2], tone}, {text:' '}, ...rest];
}

function part(parent, tag, cls, text) {
  const node = parent.ownerDocument.createElement(tag);
  node.className = cls;
  if (text) node.textContent = text;
  parent.append(node);
  return node;
}

function paintList(root, list) {
  const head = part(root, 'header', 'result-heading');
  part(head, 'strong', 'result-title', list.title);
  if (list.rows.length) part(head, 'span', 'result-count', String(list.rows.length));
  function rows(parent, items) {
    for (const row of items) {
      const item = part(parent, 'div', 'result-item'), line = part(item, 'div', 'result-line');
      part(line, 'strong', 'result-name', row.name);
      part(line, 'span', 'result-badge', row.badge);
      part(item, 'div', 'result-detail', row.detail);
      part(item, 'small', 'result-meta', row.meta);
      // The destination remains visible and selectable, never a hidden redirect.
      const href = noticeHref(row.url);
      if (href) {
        const a = part(item, 'a', 'result-link', row.url);
        a.href = href; a.title = row.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
      }
    }
  }
  rows(root, list.rows.slice(0, 3));
  if (list.rows.length > 3) {
    const more = part(root, 'details', 'result-more');
    part(more, 'summary', '', `Show ${list.rows.length - 3} more`);
    rows(more, list.rows.slice(3));
  }
  if (list.note) part(root, 'p', 'result-note', list.note).dataset.tone = list.error ? 'error' : 'muted';
}

/** Notices share a card shell; list rows are display data, not parsed terminal output. */
export function paintCommandNotice(root, text, command) {
  const doc = root.ownerDocument;
  root.classList.add('command-notice');
  if (command.list) { paintList(root, command.list); return; }
  part(root, 'header', 'result-heading', 'Command result');
  const body = part(root, 'div', 'result-body');
  for (const span of command.spans ?? legacySpans(text, command)) {
    if (!span.text) continue;
    const href = span.link && noticeHref(span.text);
    if (!href && !span.tone) { body.append(span.text); continue; }
    const node = doc.createElement(href ? 'a' : 'span');
    node.textContent = span.text;
    if (href) { node.href = href; node.target = '_blank'; node.rel = 'noopener noreferrer'; }
    if (span.tone) node.dataset.tone = span.tone;
    body.append(node);
  }
}
