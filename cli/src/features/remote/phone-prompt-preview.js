// The live tail opens instantly. Only reaching its oldest prompt reads the
// selected session's archive. Older pages prepend without changing the draft.
export function promptPreview({previous, older, next, use, close, panel, label, body, load, apply}) {
  let messages, session, compact = false, entries = [], index = -1;
  let before = null, loading = false, generation = 0, error = '', archivePossible = false;
  function paint() {
    const open = index >= 0 || loading || !!error;
    panel.hidden = !open; next.hidden = index < 0;
    if (use) use.hidden = index < 0 || !entries[index];
    previous.hidden = compact || (!entries.length && !messages?.some(m => m.role === 'user' && m.text) && !archivePossible);
    previous.disabled = loading || (index === 0 && !archivePossible) || (index <= 0 && before === 0);
    previous.setAttribute?.('aria-expanded', String(open));
    if (older) older.disabled = previous.disabled;
    const text = entries[index] || '';
    if (body.textContent !== text) { body.textContent = text; body.scrollTop = 0; }
    const offset = before || 0;
    label.textContent = loading ? 'Loading earlier prompts…' : error || (open ? `Your prompts · ${offset+index+1} / ${offset+entries.length}` : '');
  }
  function reset() { generation++; loading = false; error = ''; before = null; entries = []; index = -1; }
  for (const button of [previous,older,next,use,close]) if (button) button.onpointerdown = e => e.preventDefault();
  async function stepOlder() {
    if (previous.hidden || previous.disabled) return;
    error = '';
    if (index < 0 && !entries.length) {
      entries = messages.filter(m => m.role === 'user' && m.text).map(m => m.text);
      index = entries.length;
    }
    if (index > 0) { index--; paint(); return; }
    if (!entries.length) index = -1;
    const request = generation;
    loading = true; paint();
    try {
      // The first archive page can overlap the live tail. Match the whole
      // overlap (not a Set): two identical prompts can be distinct turns.
      do {
        const page = await load(session,before);
        if (request !== generation) return;
        let older = page.prompts;
        if (before === null && entries.length) {
          // The archive may already contain newer turns than this preview.
          // Find the longest match with its frozen beginning, preferring the most recent tie.
          let best = 0, start = older.length;
          for (let i = older.length-1; i >= 0; i--) {
            let n = 0;
            while (n < entries.length && i+n < older.length && older[i+n] === entries[n]) n++;
            if (n > best) { best = n; start = i; }
          }
          older = older.slice(0,start);
        }
        before = page.before;
        if (older.length) { entries.unshift(...older); index = older.length-1; break; }
      } while (before > 0);
      if (!entries.length) error = 'No saved prompts.';
    } catch {
      if (request === generation) error = 'Could not load earlier prompts. Tap Prev to retry.';
    } finally { if (request === generation) { loading = false; paint(); } }
  }
  previous.onclick = stepOlder;
  if (older) older.onclick = stepOlder;
  next.onclick = () => {
    if (index < 0) return;
    generation++; loading = false; error = '';
    if (++index === entries.length) reset();
    paint();
  };
  close.onclick = () => { reset(); paint(); };
  if (use) use.onclick = () => {
    const text = entries[index];
    if (!text) return;
    reset(); paint(); apply?.(text);
  };
  return {
    update(view) {
      if (!view || session !== view.sessionId) reset();
      session = view?.sessionId; messages = view?.messages;
      archivePossible = !!(load && session && (messages?.length || view.messageOffset)); paint();
    },
    setCompact(value) { compact = value; if (value) reset(); paint(); },
  };
}
