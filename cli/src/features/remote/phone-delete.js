const trash = 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6';
const check = 'm5 12 4 4 10-10';

// Only one session can be armed. Keep its identity (not its grid position)
// when fresh catalog data replaces the button between the two taps.
export function inlineDelete() {
  let armed = null, timer;
  function draw(button, name, confirm) {
    button.toggleAttribute('data-confirm', confirm);
    button.title = confirm ? 'Confirm deletion' : 'Delete';
    button.setAttribute('aria-label', `${confirm ? 'Confirm deletion of' : 'Delete'} ${name}`);
    button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${confirm ? check : trash}"/></svg>`;
  }
  function cancel() {
    clearTimeout(timer);
    if (armed) draw(armed.button, armed.name, false);
    armed = null;
  }
  return {
    cancel,
    render(button, id, name) {
      const confirm = armed?.id === id;
      if (confirm) Object.assign(armed, {button, name});
      draw(button, name, confirm);
    },
    click(button, id, name) {
      const confirmed = armed?.id === id && armed.button === button;
      cancel();
      if (!confirmed) {
        armed = {button, id, name}; draw(button, name, true);
        timer = setTimeout(cancel, 8000);
      }
      return confirmed;
    },
    get button() { return armed?.button; },
  };
}
