// Live multi-step checklist tray mirroring TUI `cli/src/term/viewmodel/step-tray.ts`.
// The host projects the already-windowed `RemoteSteps` slice so TUI and remote
// browsers always agree on counts, sliding window, and open/closed state.

const GLYPHS = {
  in_progress: '●',
  done: '✓',
  skipped: '–',
  failed: '✗',
  pending: '○',
};

export function stepTray(container) {
  let lastKey = '';

  function render(steps) {
    if (!container) return;
    if (!steps || !Array.isArray(steps.items) || steps.items.length === 0) {
      if (lastKey !== '') {
        lastKey = '';
        container.hidden = true;
        if (container.replaceChildren) container.replaceChildren();
        else container.textContent = '';
      }
      return;
    }

    const key = JSON.stringify(steps);
    if (key === lastKey) return;
    lastKey = key;

    const doc = container.ownerDocument;
    const nodes = [];
    let firstRow = true;

    const makeRow = (prefixText, glyphText, labelText, status) => {
      const row = doc.createElement('div');
      row.className = 'step-tray-row';
      if (status) row.dataset.status = status;

      const connector = doc.createElement('span');
      connector.className = 'step-tray-prefix';
      connector.setAttribute('aria-hidden', 'true');
      connector.textContent = prefixText;
      row.append(connector);

      if (glyphText) {
        const glyph = doc.createElement('span');
        glyph.className = 'step-tray-glyph';
        glyph.setAttribute('aria-hidden', 'true');
        glyph.textContent = glyphText;
        row.append(glyph);
      }

      const label = doc.createElement('span');
      label.className = 'step-tray-title';
      label.textContent = labelText;
      row.append(label);

      return row;
    };

    const nextPrefix = () => {
      if (firstRow) {
        firstRow = false;
        return '⎿';
      }
      return '';
    };

    if (steps.earlier > 0) {
      nodes.push(makeRow(nextPrefix(), '', `⋮ ${steps.earlier} earlier`, 'meta'));
    }

    for (const item of steps.items) {
      const status = GLYPHS[item.status] ? item.status : 'pending';
      nodes.push(makeRow(nextPrefix(), GLYPHS[status], item.title || '', status));
    }

    if (steps.more > 0) {
      nodes.push(makeRow(nextPrefix(), '', `⋮ ${steps.more} more`, 'meta'));
    }

    container.hidden = false;
    if (container.replaceChildren) container.replaceChildren(...nodes);
    else {
      container.textContent = '';
      for (const n of nodes) container.append?.(n);
    }
  }

  return { render };
}
