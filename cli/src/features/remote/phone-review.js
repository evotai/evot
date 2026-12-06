// A separate, lazy document keeps diff2html and review state out of chat.
// Browser Back dismisses it without unloading the chat or resetting its scroll.
export function paintChangesButton(button, connected, view) {
  const dirty = connected ? view?.worktreeChanged : undefined;
  button.disabled = !connected;
  button.toggleAttribute('data-changed', dirty === true);
  const label = dirty === true ? 'Changes · Uncommitted changes' : dirty === false ? 'Changes · Working tree clean' : 'Changes';
  if (button.title !== label) button.title = button.ariaLabel = label;
}
export function reviewNavigation(dialog, button, target) {
  let showing = null, frame = null, shell = null, closeTimer = 0, fallbackTimer = 0;
  const clearTimers = () => { clearTimeout(closeTimer); closeTimer = 0; clearTimeout(fallbackTimer); fallbackTimer = 0; };
  function markReady() {
    clearTimeout(fallbackTimer); fallbackTimer = 0;
    if (!dialog.open || dialog.dataset.closing) return;
    dialog.dataset.ready = 'true';
    if (shell) { shell.inert = true; shell.setAttribute('aria-hidden', 'true'); }
  }
  function loadingShell(turn) {
    const shell = document.createElement('div'); shell.className = 'changes-shell';
    const head = document.createElement('div'); head.className = 'changes-shell-head';
    const close = document.createElement('button'); close.type = 'button'; close.className = 'icon-button';
    close.title = close.ariaLabel = 'Close changes';
    close.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    close.onclick = () => history.back();
    const title = document.createElement('span'); title.className = 'changes-shell-title';
    title.textContent = turn ? 'Changes in this run' : 'Changes';
    const spacer = document.createElement('span'); spacer.className = 'changes-shell-spacer'; spacer.setAttribute('aria-hidden', 'true');
    head.append(close, title, spacer);
    const body = document.createElement('div'); body.className = 'changes-shell-body'; body.setAttribute('role', 'status');
    const note = document.createElement('span'); note.textContent = 'Loading changes…';
    const a = document.createElement('i'), b = document.createElement('i');
    a.setAttribute('aria-hidden', 'true'); b.setAttribute('aria-hidden', 'true');
    body.append(note, a, b);
    shell.append(head, body);
    return shell;
  }
  function teardown() {
    clearTimers();
    frame = null; shell = null;
    delete dialog.dataset.closing; delete dialog.dataset.ready;
    if (dialog.open) dialog.close();
    dialog.replaceChildren();
  }
  function sync() {
    const terminal = target();
    const state = history.state;
    const wanted = terminal && terminal === state?.reviewTerminal ? terminal : null;
    // One run's changes (a card's Review) or the whole working tree (the header button).
    const key = wanted && JSON.stringify([wanted, state.reviewTurn ?? null, state.reviewFile ?? null]);
    if (key === showing) return;
    showing = key;
    clearTimers();
    if (!wanted) {
      if (!dialog.open) { teardown(); return; }
      const animated = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: no-preference)').matches;
      if (!animated) { teardown(); return; }
      dialog.dataset.closing = 'true';
      closeTimer = setTimeout(teardown, 150);
      return;
    }
    delete dialog.dataset.closing; delete dialog.dataset.ready;
    dialog.replaceChildren();
    const handle = document.createElement('div'); handle.className = 'changes-handle'; handle.setAttribute('aria-hidden', 'true');
    const stage = document.createElement('div'); stage.className = 'changes-stage';
    const next = document.createElement('iframe');
    next.title = state.reviewTurn ? 'Changes from this run' : 'Working tree changes';
    const theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    next.src = '/changes?' + new URLSearchParams({terminal:wanted, theme,
      ...(state.reviewTurn ? {turn:state.reviewTurn} : {}), ...(state.reviewFile ? {file:state.reviewFile} : {})});
    next.onload = () => {
      if (next === frame && !dialog.dataset.ready) fallbackTimer = setTimeout(markReady, 1200);
    };
    frame = next;
    shell = loadingShell(state.reviewTurn);
    stage.append(next, shell);
    dialog.append(handle, stage);
    if (!dialog.open) dialog.showModal();
  }
  function open(turn, file) {
    if (!target()) return;
    const url = new URL(location.href);
    url.searchParams.set('changes','');
    const {reviewTurn:_t, reviewFile:_f, ...rest} = history.state ?? {};
    history.pushState({...rest, reviewTerminal:target(), ...(turn ? {reviewTurn:turn} : {}), ...(file ? {reviewFile:file} : {})}, '', url.href);
    sync();
  }
  button.onclick = () => open();
  window.addEventListener('popstate',sync);
  window.addEventListener('message',e=>{
    if (e.origin!==location.origin || !frame || e.source!==frame.contentWindow) return;
    if (e.data==='evot-review-ready') markReady();
    else if (e.data==='evot-close-changes') history.back();
  });
  dialog.addEventListener('click',e=>{ if (e.target===dialog && !dialog.dataset.closing) history.back(); });
  dialog.addEventListener('cancel',e=>{e.preventDefault();history.back();});
  return Object.assign(sync, { open });
}
