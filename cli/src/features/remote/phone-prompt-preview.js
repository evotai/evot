// Scrollable prompt history list above the composer — zero navigation buttons.
// Shows the live tail immediately (newest first), lazily appends older archive
// pages on scroll, and inserts any tapped prompt straight into the composer.
export function promptPreview({ previous, panel, list, load, apply }) {
  let messages, session, compact = false, open = false, entries = [];
  let before = null, loading = false, generation = 0, error = '', archivePossible = false;

  const doc = panel.ownerDocument;

  function renderRows() {
    if (!list || !doc) return;
    const nodes = [];
    for (const text of entries) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'prompt-history-item';
      btn.textContent = text;
      btn.onpointerdown = e => e.preventDefault();
      btn.onclick = () => {
        close();
        apply?.(text);
      };
      nodes.push(btn);
    }
    if (loading || error || !entries.length) {
      const status = doc.createElement('div');
      status.className = 'prompt-history-status';
      status.setAttribute?.('role', 'status');
      status.textContent = loading ? 'Loading…' : error || 'No saved prompts.';
      nodes.push(status);
    }
    if (list.replaceChildren) list.replaceChildren(...nodes);
    else {
      list.textContent = '';
      for (const n of nodes) list.append?.(n);
    }
  }

  function paint() {
    panel.hidden = !open;
    previous.hidden = compact || (!entries.length && !messages?.some(m => m.role === 'user' && m.text) && !archivePossible);
    previous.disabled = false;
    previous.setAttribute?.('aria-expanded', String(open));
    if (open) renderRows();
    else if (list?.replaceChildren) list.replaceChildren();
    else if (list) list.textContent = '';
  }

  function reset() {
    generation++;
    open = false;
    loading = false;
    error = '';
    before = null;
    entries = [];
  }

  function close() {
    if (!open) return;
    reset();
    paint();
  }

  async function loadOlder() {
    if (!open || loading || !load || !session || before === 0) return;
    const request = generation;
    loading = true;
    error = '';
    paint();
    try {
      do {
        const page = await load(session, before);
        if (request !== generation) return;
        let older = page.prompts ?? [];
        if (before === null && entries.length) {
          // `entries` is newest-first; archive pages are oldest-first.
          // Match the longest overlap against the oldest end of `entries`.
          const liveChrono = entries.slice().reverse();
          let best = 0, start = older.length;
          for (let i = older.length - 1; i >= 0; i--) {
            let n = 0;
            while (n < liveChrono.length && i + n < older.length && older[i + n] === liveChrono[n]) n++;
            if (n > best) { best = n; start = i; }
          }
          older = older.slice(0, start);
        }
        before = page.before;
        if (older.length) {
          entries.push(...older.slice().reverse());
          break;
        }
      } while (before > 0);
    } catch {
      if (request === generation) error = 'Could not load earlier prompts.';
    } finally {
      if (request === generation) {
        loading = false;
        paint();
      }
    }
  }

  async function toggle() {
    if (previous.hidden) return;
    if (open) {
      close();
      return;
    }
    error = '';
    open = true;
    entries = (messages ?? []).filter(m => m.role === 'user' && m.text).map(m => m.text).reverse();
    paint();
    if (list) list.scrollTop = 0;
    if (archivePossible && entries.length < 12) {
      await loadOlder();
    }
  }

  previous.onpointerdown = e => e.preventDefault();
  previous.onclick = () => { void toggle(); };

  list?.addEventListener?.('scroll', () => {
    if (!open || loading || before === 0) return;
    if (list.scrollTop + list.clientHeight >= list.scrollHeight - 40) {
      void loadOlder();
    }
  }, { passive: true });

  doc?.addEventListener?.('pointerdown', e => {
    if (!open || panel.contains?.(e.target) || previous.contains?.(e.target)) return;
    close();
  });

  doc?.addEventListener?.('keydown', e => {
    if (open && e.key === 'Escape') {
      close();
      e.preventDefault?.();
    }
  });

  return {
    update(view) {
      if (!view || session !== view.sessionId) reset();
      session = view?.sessionId;
      messages = view?.messages;
      archivePossible = !!(load && session && (messages?.length || view.messageOffset));
      paint();
    },
    setCompact(value) {
      compact = value;
      if (value) reset();
      paint();
    },
    close,
  };
}
