// Ephemeral `/btw` side-question card mirroring TUI `cli/src/term/viewmodel/btw-card.ts`.
// Sits in the exclusive above-input card slot directly above `.run-line` without
// polluting the conversation transcript or interrupting an active main run.

export function btwCard(container, onDismiss) {
  let lastKey = '';

  function render(btw) {
    if (!container) return;
    if (!btw || !btw.question) {
      if (lastKey !== '') {
        lastKey = '';
        container.hidden = true;
        delete container.dataset.status;
        if (container.replaceChildren) container.replaceChildren();
        else container.textContent = '';
      }
      return;
    }

    const key = JSON.stringify(btw);
    if (key === lastKey) return;
    lastKey = key;

    const doc = container.ownerDocument;
    container.dataset.status = btw.status || 'loading';

    const head = doc.createElement('div');
    head.className = 'btw-card-head';

    const label = doc.createElement('span');
    label.className = 'btw-card-label';
    label.textContent = 'btw';

    const sep = doc.createElement('span');
    sep.className = 'btw-card-sep';
    sep.setAttribute('aria-hidden', 'true');
    sep.textContent = '·';

    const question = doc.createElement('span');
    question.className = 'btw-card-question';
    question.textContent = btw.question;

    const dismiss = doc.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'btw-card-dismiss';
    dismiss.textContent = btw.status === 'loading' ? 'Cancel' : 'Dismiss';
    dismiss.setAttribute('aria-label', btw.status === 'loading' ? 'Cancel side question' : 'Dismiss side question');
    dismiss.onclick = () => onDismiss?.();

    head.append(label, sep, question, dismiss);

    const body = doc.createElement('div');
    body.className = 'btw-card-body';
    if (btw.status === 'error') {
      body.dataset.tone = 'error';
      body.textContent = btw.error || 'Side question failed';
    } else if (btw.status === 'loading' && !String(btw.answer || '').trim()) {
      body.dataset.tone = 'muted';
      body.textContent = btw.activity || 'Thinking…';
    } else {
      body.textContent = String(btw.answer || '').trim() || '(no response)';
    }

    container.hidden = false;
    if (container.replaceChildren) container.replaceChildren(head, body);
    else {
      container.textContent = '';
      container.append?.(head, body);
    }
  }

  return { render };
}
