/** Project the model and thinking-level controls from a host snapshot.
 *  During a mid-run switch, show the queued target and its own effort ladder
 *  instead of snapping back to the outgoing model or locking out effort. */
export function displayedModel(m) {
  const spec = m?.pending?.spec || m?.active || '';
  const option = m?.options?.find((o) => o.spec === spec);
  const label = option?.label || spec || '';
  const levels = option?.levels ?? [];
  let effort = '';
  if (levels.length) {
    if (m?.pending) {
      effort = (m.pending.effort && levels.includes(m.pending.effort) && m.pending.effort)
        || (option?.defaultEffort && levels.includes(option.defaultEffort) && option.defaultEffort)
        || (m.effort && levels.includes(m.effort) && m.effort)
        || levels[0]
        || '';
    } else {
      effort = m?.effort ?? '';
    }
  }
  return { spec, option, label, levels, effort };
}

/** Brief toast copy for a model or thinking-level pick, aligned with the TUI notices. */
export function selectModelFeedback(payload, view) {
  const active = view?.models?.active ?? '';
  const switching = payload.spec !== active || !!view?.models?.pending;
  if (switching && view?.input === 'steer') return ['Switching model…', 'Model queued · next request.'];
  if (!switching && payload.effort !== undefined) return ['Updating thinking level…', 'Thinking level updated.'];
  return ['Applying selection…', 'Model updated.'];
}
