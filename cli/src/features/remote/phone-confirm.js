const trash = 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6';
const close = 'm7 7 10 10M17 7 7 17';
const check = 'm5 12 4 4 10-10';

function draw(button, kind, name, confirm) {
  button.toggleAttribute('data-confirm', confirm);
  if (kind === 'close') {
    button.title = confirm ? 'Confirm close · keep chat history' : 'Close window';
    button.setAttribute('aria-label', `${confirm ? 'Confirm closing' : 'Close window:'} ${name}. Saved chat history is kept.`);
  } else {
    button.title = confirm ? 'Confirm deletion' : 'Delete';
    button.setAttribute('aria-label', `${confirm ? 'Confirm deletion of' : 'Delete'} ${name}`);
  }
  const path = confirm ? check : kind === 'close' ? close : trash;
  button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
}

// One armed action across the directory. Polling can replace its button,
// but a different action, window or conversation never inherits the first tap.
export function inlineConfirmation() {
  let armed = null, timer;
  const matches = (kind, id) => armed?.kind === kind && armed.id === id;
  function cancel() {
    clearTimeout(timer);
    if (armed) draw(armed.button, armed.kind, armed.name, false);
    armed = null;
  }
  return {
    cancel,
    render(button, kind, id, name) {
      const confirm = matches(kind, id);
      if (confirm) Object.assign(armed, {button, name});
      draw(button, kind, name, confirm);
    },
    click(button, kind, id, name) {
      const confirmed = matches(kind, id) && armed.button === button;
      cancel();
      if (!confirmed) {
        armed = {button, kind, id, name}; draw(button, kind, name, true);
        timer = setTimeout(cancel, 8000);
      }
      return confirmed;
    },
    get button() { return armed?.button; },
  };
}
