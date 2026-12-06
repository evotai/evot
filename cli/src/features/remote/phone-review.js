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
  let showing = null;
  function sync() {
    const terminal = target();
    const state = history.state;
    const wanted = terminal && terminal === state?.reviewTerminal ? terminal : null;
    // One run's changes (a card's Review) or the whole working tree (the header button).
    const key = wanted && JSON.stringify([wanted, state.reviewTurn ?? null, state.reviewFile ?? null]);
    if (key === showing) return;
    showing = key;
    dialog.replaceChildren();
    if (!wanted) { if (dialog.open) dialog.close(); return; }
    const frame = document.createElement('iframe');
    frame.title = state.reviewTurn ? 'Changes from this run' : 'Working tree changes';
    const theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    frame.src = '/changes?' + new URLSearchParams({terminal:wanted, theme,
      ...(state.reviewTurn ? {turn:state.reviewTurn} : {}), ...(state.reviewFile ? {file:state.reviewFile} : {})});
    dialog.append(frame);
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
    if (e.origin===location.origin && e.source===dialog.firstChild?.contentWindow && e.data==='evot-close-changes') history.back();
  });
  dialog.addEventListener('cancel',e=>{e.preventDefault();history.back();});
  return Object.assign(sync, { open });
}
