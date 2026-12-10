/** Split a single relative path into its basename and parent directory (without trailing slash). */
function splitSinglePath(path) {
  const clean = String(path ?? '');
  const slash = clean.lastIndexOf('/');
  if (slash <= 0) return { base: clean, dir: '' };
  return { base: clean.slice(slash + 1), dir: clean.slice(0, slash) };
}

/**
 * Split a diff file name (including `old → new` renames) into a scannable
 * filename (`base`) and parent directory (`dir`). Same-directory renames keep
 * the directory once; same-name moves keep the filename once.
 */
export function splitFilePath(raw) {
  const text = String(raw ?? '');
  const arrow = text.indexOf(' → ');
  if (arrow < 0) return { ...splitSinglePath(text), full: text };
  const from = splitSinglePath(text.slice(0, arrow));
  const to = splitSinglePath(text.slice(arrow + 3));
  const base = from.base === to.base ? to.base : `${from.base} → ${to.base}`;
  const dir = from.dir === to.dir ? to.dir : `${from.dir || '.'} → ${to.dir || '.'}`;
  return { base, dir, full: text };
}

/**
 * Split one directory path into a shrinkable middle prefix (`mid`) and a
 * preserved tail (`tail`, starting with `/` when `mid` is present). Concatenating
 * `mid + tail` reproduces the exact original directory so copy/paste stays intact.
 */
export function splitDirForMiddleEllipsis(dir) {
  const text = String(dir ?? '');
  if (!text) return [];
  const parts = text.split('/');
  if (parts.length <= 2) return [{ kind: 'tail', text }];
  const lastTwo = parts.slice(-2).join('/');
  const keep = lastTwo.length <= 26 ? 2 : 1;
  return [
    { kind: 'mid', text: parts.slice(0, -keep).join('/') },
    { kind: 'tail', text: '/' + parts.slice(-keep).join('/') },
  ];
}

/** Render a directory (including `old → new` cross-directory moves) as middle-ellipsized flex segments. */
export function appendDirSegments(doc, container, dir) {
  const arrow = dir.indexOf(' → ');
  const sides = arrow >= 0 ? [dir.slice(0, arrow), dir.slice(arrow + 3)] : [dir];
  sides.forEach((side, index) => {
    if (index > 0) {
      const sep = doc.createElement('span');
      sep.className = 'path-arrow';
      sep.textContent = ' → ';
      container.append(sep);
    }
    for (const seg of splitDirForMiddleEllipsis(side)) {
      const span = doc.createElement('span');
      span.className = seg.kind === 'mid' ? 'path-mid' : 'path-tail';
      span.textContent = seg.text;
      container.append(span);
    }
  });
}

/** Compact one-line label for native `<select>` file pickers where long prefixes hide the filename. */
export function compactFileOption(raw) {
  const { base, dir } = splitFilePath(raw);
  if (!dir) return base;
  const arrow = dir.indexOf(' → ');
  const compactSide = side => {
    const parts = side.split('/');
    return side.length <= 36 || parts.length <= 2 ? side : `${parts[0]}/…/${parts.at(-1)}`;
  };
  const shownDir = arrow >= 0
    ? `${compactSide(dir.slice(0, arrow))} → ${compactSide(dir.slice(arrow + 3))}`
    : compactSide(dir);
  return `${base} — ${shownDir}`;
}
