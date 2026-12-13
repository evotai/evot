// Like the TUI, pending prompts live above the input, outside conversation history.
// The host supplies order/state only. Previews and pullback data belong to this page.
export const pendingDrafts = s => s?.pendingDrafts ?? s?.pendingSteers;

export const lastDraft = s => s?.promptQueue ? s.promptQueue.at(-1)?.draftId : pendingDrafts(s)?.at(-1);

export function queueRows(s, outbox) {
  const queued = outbox.filter(item => item.kind !== 'send');
  const local = new Map(queued.filter(item => item.draftId).map(item => [item.draftId,item]));
  const stateFor = item => item.kind === 'queue' ? 'after' : 'now';
  const rows = (s?.promptQueue ?? (pendingDrafts(s) ?? []).map(draftId => ({draftId,
    state: local.has(draftId) ? stateFor(local.get(draftId)) : s.pendingSteers?.includes(draftId) ? 'now' : 'after'})))
    .map(({state,draftId}) => ({state, item:local.get(draftId)}));
  const represented = new Set(rows.map(r => r.item));
  for (const item of queued) {
    if (represented.has(item) || (item.sending && item.el)) continue; // photo transfer has its own chat bubble
    if (item.sending || !pendingDrafts(s) && !s?.promptQueue) rows.push({state:item.sending ? 'sending' : stateFor(item), item});
  }
  return rows;
}

export function queueStateLabel(state) {
  if (state === 'after') return 'Queued for next turn';
  if (state === 'paused') return 'Paused';
  return 'Sending to agent...';
}

export function queueStrip(root, thumbnail) {
  let painted = '';
  return function render(s, outbox) {
    const rows = queueRows(s,outbox), visible = rows.slice(0,3);
    const key = JSON.stringify([rows.length,visible.map(({state,item}) => [state,item?.draftId,item?.text,item?.previews.map(p => p.url)])]);
    if (key === painted) return rows.length;
    painted = key; root.hidden = !rows.length;
    root.replaceChildren(...visible.map(({state,item}) => {
      const entry = document.createElement('div');
      entry.className = 'queue-entry';
      entry.dataset.state = state;
      const main = document.createElement('div');
      main.className = 'queue-main';
      const caret = document.createElement('span');
      caret.className = 'queue-caret';
      caret.setAttribute('aria-hidden', 'true');
      caret.textContent = '▸';
      const text = document.createElement('span');
      text.className = 'queue-text';
      text.textContent = (item?.text || 'Pending message').replace(/\s+/g,' ').trim();
      main.append(caret, text);
      if (item?.previews.length) main.append(...item.previews.map(thumbnail));
      const status = document.createElement('div');
      status.className = 'queue-status';
      const branch = document.createElement('span');
      branch.className = 'queue-branch';
      branch.setAttribute('aria-hidden', 'true');
      branch.textContent = '└';
      const stateText = document.createElement('span');
      stateText.className = 'queue-state';
      stateText.textContent = queueStateLabel(state);
      status.append(branch, stateText);
      entry.append(main, status);
      return entry;
    }));
    if (rows.length > visible.length) {
      const more = document.createElement('small'); more.textContent = `↓ ${rows.length-visible.length} more queued`; root.append(more);
    }
    return rows.length;
  };
}
