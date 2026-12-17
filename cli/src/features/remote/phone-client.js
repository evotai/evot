import { paintChangesButton, reviewNavigation } from './phone-review.js';
import { questionPanel } from './phone-ask.js';
import { inlineCommandGhost, installTouchDraft } from './phone-draft.js';
import { backgroundPanel } from './phone-background.js';
import { stepTray } from './phone-steps.js';
import { btwCard } from './phone-btw.js';
import { runInterrupt } from './phone-interrupt.js';
import { turnStartFeedback } from './phone-turn-start.js';
import { registerActivityMarks } from './phone-activity.js';
import { completionReminder } from './phone-reminder.js';
import { applyEdit, enterIntent } from './phone-editor.js';
import { composerTab, draftHintText, inlineSuggestion } from './phone-composer-keys.js';
import { photoViewer, messagePhotos } from './phone-photo-preview.js';
import { taskKeys } from './phone-task-keys.js';
import { lastDraft, pendingDrafts, queueStrip } from './phone-queue.js';
import { sessionOverview } from './phone-directory.js';
import { copyMessageMarkdown, renderHistory, updateToolAt } from './phone-history.js';
import { promptPreview } from './phone-prompt-preview.js';
import { conversationScroll } from './phone-scroll.js';
import { fitConversationViewport } from './phone-viewport.js';
import { navigation } from './phone-navigation.js';
import { imageTray, pastePhotos } from './phone-images.js';
import { apiError, closeFailureMessage } from './phone-api-error.js';
import { CONFIRM_MS, delivered, photoExpired, refused, requestTimeout, uploadRequest } from './phone-send.js';
import { commandMenu, helpEntries, phoneLocalCommand, phoneShortcut } from './phone-commands.js';
import { createPickers, menuIcon } from './phone-picker.js';
import { displayedModel, selectModelFeedback } from './phone-models.js';
import { remoteCommandRunSafe, remoteSessionSwitchCommand } from './local-commands.js';
import { draftCarry, reloadForRecovery } from './phone-update.js';

import { sessionRecovery, temporaryDisconnect, pairingFeedback, retryStatus, stageStatus, useLiveStream } from './phone-recovery.js';
import { connectDevice, returnTicket, invitedTerminal } from './phone-device.js';
const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem('evot.remote'),
  view = null,
  etag = '',
  busy = false, sendingMessage = false;
let timer,
  noticeTimer,
  epoch = 0,
  catalogKey = '';
registerActivityMarks(document, document.documentElement.dataset.activityFrames.split(' '));
const messageField = installTouchDraft($('draft'), max => notice(`Message limit: ${max} characters.`));
const renderCommandGhost = inlineCommandGhost(messageField, $('draftGhost'));
fitConversationViewport($('conversation'));
const compactComposer = $('compactComposer');
const prompts = promptPreview({load:async (session,before) => {
  const params = new URLSearchParams({session}); if (before != null) params.set('before',String(before));
  return (await api('/prompts?'+params)).json();
}, previous:$('previousTurn'), panel:$('promptPreview'), list:$('promptList'), apply:text => { $('draft').focus(); setDraft(text); }});
const transcript = conversationScroll({chat:$('chat'), seat:$('seat'), editor:$('composerContent'),
  dock:compactComposer, write:$('writeMessage'), writeLabel:$('writeLabel'), jump:$('jump'), draft:messageField, isComposing:() => tab.composing, compactChanged:value => { shortcuts.setCompact(value); tab.setCompact(value); prompts.setCompact(value); }});
const askPanel = questionPanel($('questions'), action);
const reminder = completionReminder($('completionSound'), () => inventory(), notice);
// A QR code or account return only starts pairing. Which session to follow is
// always the user's pick from the list, never the window that happened to show the code.
const nav = navigation(null, !!returnTicket, history, sessionStorage);
let terminal = nav.target?.terminal ?? null, newRequest = null, pairing = false, leaving = false, connected = false;
let expectSessionSwitch = null;
let linkStatus = null;
let runningCommand = null;
const starting = turnStartFeedback(paintRunStatus);
const stopping = runInterrupt({
  lock(locked) { busy = locked || sendingMessage; paintRunStatus(); controls(); },
  async post(message) {
    const res = await api('/action',message,{Accept:'application/json'});
    return res.status === 204 ? null : res.json();
  },
  replace(state) {
    // An SSE patch from before the stop cannot be merged onto the POST snapshot.
    ++epoch; liveRequest?.abort(); etag = '';
    render(state); void refresh();
  }, refresh, error:e => notice(e.message + ' Check the current run before retrying.',true),
});
const syncReview = reviewNavigation($('changesPage'), $('openChanges'), () => $('pair-screen').hidden ? terminal : null);
// Keep the draft when reconnect has to open the account page.
const drafts = draftCarry(sessionStorage);
let draftCarried = true;
const keepDraft = () => drafts.keep(terminal, $('draft').value);
// Only dismissal and per-tab draft completions stay phone-local.
let dismissed = '', draftAssist = null;
function clearDraftAssist() {
  if (!draftAssist) return false;
  draftAssist.ctrl?.abort();
  draftAssist = null;
  return true;
}
function activeDraftAssist() {
  if (!draftAssist) return null;
  const value = messageField.value, start = messageField.selectionStart, end = messageField.selectionEnd;
  if (!connected || !view || view.input !== 'send' || view.ask || photos.count || start !== end
    || draftAssist.draft !== value || draftAssist.cursor !== start
    || draftAssist.terminal !== terminal || draftAssist.session !== view.sessionId) {
    clearDraftAssist();
    return null;
  }
  const candidate = draftAssist.candidates[draftAssist.index] ?? '';
  const count = draftAssist.candidates.length;
  const ghost = draftAssist.pending
    ? ' · suggesting…'
    : candidate
      ? candidate + (count > 1 ? `  ${draftAssist.index + 1}/${count} ⇥` : '  →')
      : draftAssist.hint || '';
  return { candidate, count, pending: draftAssist.pending, ghost };
}
function requestSuggestion() {
  const value = messageField.value, cursor = messageField.selectionStart;
  if (!value) { void action({ kind: 'suggest' }); return; }
  const active = activeDraftAssist();
  if (active && active.count > 1) {
    draftAssist.index = (draftAssist.index + 1) % draftAssist.candidates.length;
    controls();
    return;
  }
  if (active?.pending || !connected || !view || view.input !== 'send') return;
  clearDraftAssist();
  const ctrl = new AbortController();
  const entry = draftAssist = {
    draft: value, cursor, terminal, session: view.sessionId,
    candidates: [], index: 0, pending: true, hint: '', ctrl,
  };
  controls();
  void api('/suggest', { draft: value, cursor }, {}, ctrl.signal)
    .then(res => res.json())
    .then(data => {
      if (draftAssist !== entry) return;
      entry.pending = false;
      const list = Array.isArray(data?.candidates) ? data.candidates.filter(c => typeof c === 'string' && c) : [];
      entry.candidates = list;
      entry.index = 0;
      if (!list.length) {
        entry.hint = data?.status === 'failed' || data?.status === 'timed_out' ? ' · suggestion unavailable' : ' · nothing to suggest';
      }
      controls();
    })
    .catch(err => {
      if (draftAssist !== entry || err?.name === 'AbortError') return;
      entry.pending = false;
      entry.hint = err?.status === 404 ? '' : ' · suggestion unavailable';
      controls();
    });
}
function acceptDraftSuggestion() {
  const active = activeDraftAssist();
  if (!active?.candidate) return;
  const { cursor } = draftAssist, candidate = active.candidate;
  clearDraftAssist();
  messageField.focus({ preventScroll: true });
  applyEdit(messageField, { start: cursor, end: messageField.value.length, text: candidate });
  resize();
}
function selectTarget(id, session) {
  clearDraftAssist();
  expectSessionSwitch = null;
  runningCommand = null;
  recovery.reset();
  stopping.clear(); starting.clear();
  nav.select(id, session);
  reminder.select(nav.target);
  terminal = nav.target?.terminal ?? null;
}
const steps = stepTray($('stepTray'));
const btw = btwCard($('btwCard'), () => {
  if (!view || !token) return;
  void action({ kind: 'dismiss-btw' });
});
const background = backgroundPanel(
  document,
  () => {
    etag = '';
    return refresh();
  },
  (taskId) => {
    if (!view) return;
    void action({ kind: 'stop-task', taskId });
  },
  (taskId, input, closeStdin) => {
    if (!view) return;
    void action({ kind: 'send-task-input', taskId, input, ...(closeStdin ? { closeStdin: true } : {}) });
  },
  (taskId) => {
    if (!view) return;
    void action({ kind: 'trigger-task', taskId });
  },
  (taskId) => {
    if (!view) return;
    void action({ kind: 'remove-task', taskId });
  },
);
function clearDraft() { clearDraftAssist(); $('draft').value = ''; photos.clear(); resize(); }
function draftEmpty() { return !messageField.value && !tab.composing; }
function currentSuggestion(empty = draftEmpty()) {
  return inlineSuggestion(connected ? view : null, empty && !photos.count, dismissed);
}
function dismissHint() {
  if (commands.dismiss()) return;
  if (clearDraftAssist()) { controls(); return; }
  const preview = currentSuggestion();
  if (preview) { dismissed = preview.key; controls(); }
}
const shortcuts = taskKeys($('escapeKey'), {pull:pullDraft, dismissMenu:dismissHint, clear:clearDraft, interruptAsk:askPanel.interrupt, act:action});
const setDraft = value => {
  const d = $('draft');
  d.value = value;
  d.setSelectionRange?.(value.length, value.length);
  resize();
};
// Sessions, models and folders are chosen in the command panel, like any other completion.
const pickers = createPickers({ api, changed:() => resize(),
  selection:() => ({ terminal:connected ? terminal : null, session:connected ? view?.sessionId ?? null : null }),
  choose:(id, session, folder, current) => {
    setDraft('');
    if (current) { notice('Already in this session.'); return; }
    void choose(id, session, folder);
  },
  selectModel:(spec, fromButton, effort) => {
    if (!view) return;
    const submitted = $('draft').value;
    void action({kind:'select-model', generation:view.generation, revision:view.models.revision, spec, ...(effort !== undefined ? { effort } : {})}, () => {
      if (!fromButton && $('draft').value === submitted) setDraft('');
    });
  },
  // A level applies to the model being shown (the queued one during a switch).
  selectEffort:effort => {
    if (!view) return;
    void action({kind:'select-model', generation:view.generation, revision:view.models.revision, spec:displayedModel(view.models).spec, effort});
  } });
const commands = commandMenu($('draft'), $('commandMenu'), resize, pickers);
const tab = composerTab($('draft'),$('tabKey'), {commands, changed:resize, queue:() => submitMessage('queue'),
  suggest:requestSuggestion, acceptDraft:acceptDraftSuggestion, disarm:shortcuts.disarm});
const viewer = photoViewer($('photoPreview')), sentPhotos = messagePhotos();
const outbox = [], renderQueue = queueStrip($('promptQueue'),viewer.thumbnail);
const photos = imageTray({ thumbnail:viewer.thumbnail, tray: $('attachments'), input: $('imageInput'), button: $('attach'),
  changed: () => controls(), notice: (text) => notice(text),
  upload: async (blob,progress,signal) => token ? (await (await api('/photos',blob,{},signal,progress)).json()).id : null });
const overview = sessionOverview({ api, selected: () => connected ? terminal : null,
  selectedSession: () => connected ? view?.sessionId ?? null : null,
  choose, closeDesktop, create: () => choose(null, null),
  createIn: () => showFolders(), host: () => view?.place?.host,
  ask: {
    available: () => connected && view?.input === 'send' && !busy,
    canStop: () => connected && !!view?.canStop && !busy,
    stop: () => { void action({ kind: 'stop' }); },
    submit: (query) => submitSessionSearch(query),
  } });

function submitSessionSearch(query) {
  const q = String(query ?? '').trim();
  if (!q || !connected || view?.input !== 'send' || busy) return false;
  // Submit directly without overwriting an unsent composer draft or pending photo tray.
  const text = `/sessions ${q}`;
  const feedback = !view.active ? starting.begin(view, false) : null;
  $('welcome').hidden = true;
  void action({ kind: 'send', text }, () => { feedback?.accepted(); }, () => { feedback?.failed(); return false; });
  return true;
}
function requestId() {
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
async function closeDesktop(row) {
  if (!token || busy) return false;
  const following = terminal === row.terminal, credential = token;
  if (following && (!draftEmpty() || photos.count || outbox.length)) {
    notice('Finish or clear your phone draft before closing this window.'); return false;
  }
  busy = true; controls();
  // Stop reconnect from reopening the session just as its desktop process exits.
  if (following) { ++epoch; clearTimeout(timer); liveRequest?.abort(); }
  const unfollow = () => {
    if (following && terminal === row.terminal) {
      selectTarget(null, null); connected = false; view = null; etag = ''; paired(true);
    }
  };
  try {
    const reply = await api('/sessions/close', { terminal:row.terminal, session:row.session });
    if (reply.status !== 204) throw Error('Unexpected close response.');
    if (credential !== token) return false;
    unfollow(); notice('Window closed.'); return true;
  } catch (e) {
    if (credential === token) {
      // A lost reply is not a refusal. Don't let recovery launch a fresh TUI.
      if (!e.status || e.status >= 500) unfollow();
      notice(closeFailureMessage(e));
    }
    return false;
  } finally {
    busy = false; controls();
    if (following && credential === token && terminal === row.terminal) void refresh();
  }
}
async function choose(id, session, folder) {
  if (!token || busy) return;
  busy = true;
  controls();
  const credential = token;
  notice(id ? '' : session ? 'Opening session…' : 'Starting terminal…', true);
  try {
    if (!id) {
      const request = session || folder ? requestId() : (newRequest ??= requestId());
      const result = await (await api('/open', { requestId: request, session, ...(folder ? { folder } : {}) })).json();
      id = result.terminal;
      if (!session) newRequest = null;
    }
    if (credential !== token) return;
    // Following another window for the conversation already on screen is
    // a reconnect, not a switch. Keep its transcript, scroll, editor and tray.
    if (session && view?.sessionId === session) {
      followOwner({terminal:id}, session);
    } else {
      selectTarget(id, session);
      connected = false;
      view = null;
      $('history').replaceChildren(); clearOutbox(); photos.clear();
      $('draft').value = '';
      $('draft').rows = 1;
      etag = '';
      paired(true);
    }
    overview.showOverview(false);
    notice('');
    await refresh();
    if (token && terminal) notice('');
  } catch (e) {
    notice(e.message, true);
  } finally {
    busy = false;
    controls();
  }
}
const titleCase = (text) => (text ? text[0].toUpperCase() + text.slice(1) : '');
function notice(text, persistent = false) {
  clearTimeout(noticeTimer);
  $('notice').textContent = text;
  $('notice').hidden = !text;
  if (text && !persistent)
    noticeTimer = setTimeout(() => {
      $('notice').hidden = true;
    }, 3600);
}
function paired(yes) {
  $('newSession').hidden = !yes;
  reminder.select(nav.target);
  reminder.setPaired(yes && !!token);
  if (!yes) {
    overview.reset();
    clearOutbox(); photos.clear();
    background.render(null);
    steps.render(null);
    btw.render(null);
    place(null);
    $('threadTitle').textContent = 'evot remote';
    $('history').replaceChildren();
    $('draft').value = '';
    $('deviceStatus').textContent = '';
  }
  $('pair-screen').hidden = yes;
  $('openChanges').hidden = !yes || !terminal;
  syncReview();
  $('openOverview').hidden = $('backToChat').hidden = !yes || !terminal;
  overview.showOverview(yes && !!token && !terminal);
  $('chat').hidden = !yes || !terminal;
  setLinkStatus(yes && terminal ? 'Connecting…' : '', true);
  if (yes && terminal && !view) {
    $('statusDetail').textContent = '';
    $('welcome').hidden = true;
    background.render(null);
    steps.render(null);
    btw.render(null);
    place(null);
    $('threadTitle').textContent = 'Session';
    $('chatLoading').hidden = false;
  }
  if (yes && !terminal) {
    place(null);
    $('threadTitle').textContent = 'Your sessions';
  }
  transcript.latest();
  controls();
}
function controls() {
  const input = connected ? view?.input : null,
    switchable = connected && !!(input || view?.ask) && !busy;
  commands.render(input && !busy && !tab.composing && !view?.ask ? view : null);
  paintChangesButton($('openChanges'), connected && !!token, view);
  overview.lock(busy || !token);
  $('openOverview').disabled = busy || !token;
  const empty = draftEmpty(), preview = currentSuggestion(empty), candidate = preview?.candidate || '';
  $('send').disabled = busy || !input || (!$('draft').value.trim() && !photos.count && !candidate);
  $('attach').disabled = busy || !input || photos.count >= 4;
  const queuedCount = renderQueue(view, outbox), queueSummary = $('queueSummary');
  const paused = view?.promptQueue?.filter(r => r.state === 'paused').length ?? 0;
  const queueLabel = [queuedCount > paused && `${queuedCount - paused} queued`, paused && `${paused} paused`].filter(Boolean).join(' · ');
  if (queueSummary.textContent !== queueLabel) queueSummary.textContent = queueLabel;
  queueSummary.hidden = !queuedCount;
  paintSend(busy ? 'busy' : input === 'steer' ? 'steer' : 'send');
  $('send').toggleAttribute('aria-busy', busy);
  $('newSession').disabled = $('newInFolder').disabled = !token || busy;
  $('send').ariaLabel = $('send').title = candidate ? 'Send suggestion' : input === 'steer' ? 'Steer active run' : 'Send message';
  const hint = $('draftHint'), text = draftHintText(empty, connected ? view : null, preview, queuedCount - paused);
  if (hint.textContent !== text) hint.textContent = text;
  hint.hidden = !text;
  hint.toggleAttribute('data-preview', !!preview);
  const draftHint = activeDraftAssist();
  const commandHint = renderCommandGhost(draftHint?.ghost || commands.hint || '');
  const pending = lastDraft(view);
  const hintKind = !$('commandMenu').hidden ? 'menu' : commandHint || preview?.candidate ? 'inline' : null;
  shortcuts.render(connected && !tab.composing ? view : null, busy, $('draft').value || photos.count,
    pending && outbox.some(item => item.draftId === pending) ? pending : null,
    input && hintKind, sendingMessage && !stopping.pending);
  tab.render(connected ? view : null, busy, photos.count, candidate, draftHint);
  background.setConnected(connected);
  $('modelButton').disabled = !switchable || !view.models.options.length;
  $('compose').hidden = !!view?.ask;
  $('compose').toggleAttribute('data-locked', connected && !!view && !input);
  askPanel.render(view?.ask, view?.generation, busy || !connected);
  prompts.update(input && !view.ask && !busy && empty && !photos.count && !messageField.readOnly && $('commandMenu').hidden ? view : null);
  transcript.update(!!view && !view.ask, !empty || !!photos.count);
}
// agy's SendButton: one glyph per state, swapped only when the state changes.
const sendGlyphs = {
  send: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  steer: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5v6a4 4 0 0 0 4 4h9M15 11l4 4-4 4"/></svg>',
  busy: '<evot-activity data-running aria-hidden="true"></evot-activity>',
};
function paintSend(state) {
  const send = $('send');
  if (send.dataset.glyph !== state) { send.dataset.glyph = state; send.innerHTML = sendGlyphs[state]; }
}
function models(m) {
  const shown = displayedModel(m);
  $('modelLabel').textContent = shown.label || 'Model';
  $('compactModel').textContent = shown.label;
  $('modelButton').title = shown.option?.spec || shown.spec;
  const effort = shown.levels.length ? titleCase(shown.effort) : '';
  $('effortLabel').textContent = effort;
  $('effortLabel').hidden = !effort;
  $('modelButton').ariaLabel = effort ? `Model ${shown.label}, thinking ${effort}` : `Model ${shown.label || ''}`.trim();
  $('compactEffort').textContent = effort;
}
function setLinkStatus(label, spinning = false) {
  linkStatus = label ? {label, spinning} : null;
  $('seat').hidden = !$('pair-screen').hidden || (!view && !linkStatus);
  $('composerStack').hidden = !view;
  paintRunStatus();
}
function paintRunStatus() {
  const pending = stopping.pending ? 'Stopping…' : starting.label || runningCommand?.label;
  const baseLabel = linkStatus?.label ?? pending ?? view?.status ?? '';
  const stepPrefix = !linkStatus && !pending && view?.steps?.progress ? `${view.steps.progress} · ` : '';
  const label = stepPrefix ? `${stepPrefix}${baseLabel || 'Working…'}` : baseLabel;
  if ($('status').textContent !== label) $('status').textContent = label;
  $('statusDetail').textContent = linkStatus || pending ? '' : view?.statusDetail ?? '';
  const busyHost = !!view && !view.input && !view.ask;
  const showStatus = !!linkStatus || !!pending || !!view?.active || !!view?.steps?.items?.length || busyHost || (!!baseLabel && baseLabel !== 'Ready' && baseLabel !== 'Completed');
  $('activity').toggleAttribute('data-running', linkStatus?.spinning ?? (!!pending || (!!view?.active && !view.ask)));
  const line = document.querySelector('.run-line');
  line.toggleAttribute('data-connection', !!linkStatus);
  line.toggleAttribute('data-active', showStatus);
  line.toggleAttribute('data-has-steps', !!view?.steps?.items?.length && !linkStatus && !pending);
}
function render(s) {
  if (expectSessionSwitch && (expectSessionSwitch.terminal !== terminal || Date.now() > expectSessionSwitch.until)) {
    expectSessionSwitch = null;
  }
  if (nav.target?.session && nav.target.session !== s.sessionId) {
    if (expectSessionSwitch && expectSessionSwitch.terminal === terminal && expectSessionSwitch.from === nav.target.session) {
      expectSessionSwitch = null;
      nav.select(terminal, s.sessionId ?? null); reminder.select(nav.target);
    } else {
      throw Object.assign(Error('This window changed sessions. Choose the session again.'), {status:409});
    }
  }
  // Bind a newly opened window to its conversation as soon as the host assigns
  // an ID. A reload or copied URL must never silently follow a different chat.
  if (terminal && !nav.target?.session && s.sessionId) {
    nav.select(terminal, s.sessionId); reminder.select(nav.target);
  }
  // Never reuse a window's unsent input across conversations.
  if (view?.sessionId && view.sessionId !== s.sessionId) {
    $('draft').value = ''; $('draft').rows = 1; clearOutbox(); photos.clear(); askPanel.render(null, null, true);
    background.render(null);
    steps.render(null);
    btw.render(null);
    transcript.latest();
  }
  recovery.reset();
  connected = true;
  $('chatLoading').hidden = true;
  if (draftCarried) {
    draftCarried = false;
    const kept = $('draft').value ? '' : drafts.take(terminal);
    if (kept) { $('draft').value = kept; resize(); }
  }
  if ((s.suggestion || s.suggestionHint) !== (view?.suggestion || view?.suggestionHint)) dismissed = '';
  view = s;
  reminder.observe(terminal, s);
  stopping.observe(s);
  $('resumeConnection').hidden = true;
  $('threadTitle').textContent = s.title || (s.sessionId ? `Session ${s.sessionId.slice(-8)}` : 'New conversation');
  starting.observe(s);
  setLinkStatus('');
  models(s.models);
  place(s.place);
  background.render(s.background);
  steps.render(s.steps);
  btw.render(s.btw);
  overview.observe(s, terminal, !s.ask && !stopping.pending);
  settleOutbox(s);
  const offset = s.messageOffset ?? 0;
  const total = offset + s.messages.length;
  if (runningCommand) {
    if (!s.input) runningCommand.sawBusy = true;
    else if (runningCommand.sawBusy || total > runningCommand.seenTotal || s.sessionId !== runningCommand.session || Date.now() > runningCommand.until) {
      runningCommand = null;
      paintRunStatus();
    }
  }
  transcript.paintHistory(() => {
    $('welcome').hidden = !!renderHistory($('history'), s, sentPhotos, viewer.thumbnail) || !!s.ask || s.active || outbox.length > 0;
  }, { total,
    countSince: index => s.messages.filter((m, i) => offset + i >= index && (m.role === 'assistant' || m.role === 'user' || m.role === 'notice')).length });
  controls();
  transcript.keepLatest();
}
// Where this window runs, under the conversation title: folder and branch. The
// computer's name sits at the foot of the session overview.
function place(p) {
  $('place').hidden = !p;
  if (!p) return;
  $('placeName').textContent = p.name;
  $('place').title = p.path;
  $('placeBranch').textContent = p.branch ?? '';
}
const folderPanel = $('folderPanel');
let openingFolder = null;
async function showFolders() {
  if (!token || busy) return;
  $('folderList').replaceChildren(); $('folderMessage').textContent = 'Loading folders…';
  if (!folderPanel.open) folderPanel.showModal();
  try {
    const { folders } = await (await api('/folders')).json();
    if (!folderPanel.open) return;
    $('folderMessage').textContent = folders.length ? '' : 'No folders yet.';
    $('folderList').replaceChildren(...folders.map((f) => {
      const b = document.createElement('button'); b.type = 'button';
      if (f.path === view?.place?.path) b.setAttribute('aria-current', 'true');
      const name = document.createElement('strong'), meta = document.createElement('small');
      name.textContent = f.name;
      meta.textContent = [f.path, f.open ? `${f.open} open` : '', f.sessions ? `${f.sessions} saved` : ''].filter(Boolean).join(' · ');
      b.append(name, meta);
      b.onclick = () => startIn(f, b);
      return b;
    }));
  } catch (e) { $('folderMessage').textContent = e.message || 'Could not load folders.'; }
}
async function startIn(folder, button) {
  if (openingFolder || busy) return;
  openingFolder = folder.id; button.disabled = true;
  const label = button.firstChild.textContent; button.firstChild.textContent = `Starting in ${label}…`;
  try { await choose(null, null, folder.id); folderPanel.close(); }
  finally { openingFolder = null; button.disabled = false; button.firstChild.textContent = label; }
}
$('closeFolders').onclick = () => folderPanel.close();
folderPanel.onclick = (e) => { if (e.target === folderPanel) folderPanel.close(); };
const bgPanel = $('bgPanel');
bgPanel.onclick = (e) => { if (e.target === bgPanel) bgPanel.close(); };
const helpPanel = $('helpPanel');
function showHelp(query = '') {
  const entries = helpEntries(view, query);
  const sub = $('helpSubtitle'), list = $('helpList'), msg = $('helpMessage');
  sub.textContent = query ? `Filtered by "${query}"` : 'Tap a command to use it in the composer.';
  sub.hidden = false;
  list.replaceChildren();
  msg.textContent = entries.length ? '' : `No commands matching "${query}".`;
  let group = '';
  for (const item of entries) {
    if (item.group !== group) {
      group = item.group;
      const heading = document.createElement('h3');
      heading.className = 'help-group';
      heading.textContent = group;
      list.append(heading);
    }
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'help-row';
    const icon = document.createElement('i'); icon.className = 'menu-icon'; icon.innerHTML = menuIcon(item.icon);
    const copy = document.createElement('div'); copy.className = 'help-copy';
    const head = document.createElement('div'); head.className = 'help-head';
    const name = document.createElement('strong'); name.textContent = item.name;
    head.append(name);
    if (item.args) {
      const args = document.createElement('small'); args.className = 'help-args'; args.textContent = item.args;
      head.append(args);
    }
    copy.append(head);
    if (item.description) {
      const desc = document.createElement('span'); desc.className = 'help-desc'; desc.textContent = item.description;
      copy.append(desc);
    }
    b.append(icon, copy);
    b.onclick = () => {
      helpPanel.close();
      if (item.shortcut && item.shortcut !== 'help') {
        runShortcut({ kind: item.shortcut, args: '' }, item.name);
      } else {
        const next = item.args ? `${item.name} ` : item.name;
        $('draft').focus();
        setDraft(next);
      }
    };
    list.append(b);
  }
  if (!helpPanel.open) helpPanel.showModal();
}
$('closeHelp').onclick = () => helpPanel.close();
helpPanel.onclick = (e) => { if (e.target === helpPanel) helpPanel.close(); };
// A browser the computer already approved reconnects by itself: after the gateway
// restarts, the tab was suspended, or the network came back. Only an explicit
// denial or a storage failure hands control back to the button.
let reconnectTimer, reconnectFailures = 0, needsInteraction = false, pairingStarted = false;
const approvedBefore = () => { try { return localStorage.getItem('evot.remote.approved') === '1'; } catch { return false; } };
const rememberApproval = () => { try { localStorage.setItem('evot.remote.approved', '1'); } catch { /* Without site data, every visit pairs manually. */ } };
function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  if (token || needsInteraction || (!pairingStarted && !approvedBefore() && !$('pair-screen').hidden) || document.hidden) return;
  reconnectTimer = setTimeout(() => { if (!token && !document.hidden) void pair(true); }, Math.min(15000, 250 * 2 ** Math.min(Math.max(0,reconnectFailures - 1), 6)));
}
function reconnecting(error, stage) {
  starting.clear();
  connected = false;
  const button = $('resumeConnection');
  button.hidden = !error;
  if (error) button.textContent = 'Retry now';
  setLinkStatus(error ? retryStatus(error, stage) : 'Gateway · access expired (401), renewing…', true);
  controls();
}
function unpair() {
  ++epoch; liveRequest?.abort(); clearTimeout(timer);
  token = null;
  overview.reset();
  reminder.setPaired(false);
  stopping.clear();
  sessionStorage.removeItem('evot.remote');
  etag = '';
  reconnecting();
  $('deviceStatus').textContent = linkStatus.label;
  if (!recoverPage(++reconnectFailures)) scheduleReconnect();
}
let gatewayBuild = null;
function recoverPage(count) {
  if (!reloadForRecovery({page:document.documentElement.dataset.build, gateway:gatewayBuild, failures:count,
    protectedWork:leaving || document.hidden || busy || tab.composing || !!photos.count || !!outbox.length,
    storage:sessionStorage, saveDraft:keepDraft})) return false;
  leaving = true;
  location.reload();
  return true;
}
// iPadOS in desktop mode describes itself as a Mac in its user agent.
const touchMac = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
async function api(path, body, extra = {}, signal, progress) {
  const credential = token;
  const headers = { ...extra };
  if (token) {
    headers.Authorization = 'Bearer ' + token;
    if (touchMac) headers['X-Evot-Touch-Mac'] = '1';
  }
  if (terminal && (path === '/state' || path === '/action' || path === '/suggest' || path.startsWith('/prompts?') || path.startsWith('/message?') || path.startsWith('/sessions?limit='))) headers['X-Evot-Terminal'] = terminal;
  if (path === '/state' && background.selected) headers['X-Evot-Background'] = background.selected;
  const binary = body instanceof Blob;
  if (body) headers['Content-Type'] = binary ? body.type : 'application/json';
  const payload = binary ? body : body ? JSON.stringify(body) : undefined;
  const timeout = requestTimeout(path, binary ? body.size : payload?.length);
  const res = progress ? await uploadRequest(path,payload,headers,timeout,progress,signal) : await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers,
    body: payload,
    cache: 'no-store',
    signal: signal ?? AbortSignal.timeout(timeout),
  });
  const build = res.headers.get('x-evot-build');
  if (build) gatewayBuild = build;
  if (res.status === 401 && credential && token === credential) unpair();
  if (!res.ok && res.status !== 304) throw await apiError(res);
  return res;
}
let lastHealthy = 0;
const recentView = () => connected && !!view && view.sessionId === nav.target?.session && Date.now() - lastHealthy < 12000;
let liveRequest, pollUntil = 0, nextOwnerCheck = 0, checkingOwner = false, failures = 0;
const inventory = async () => (await api('/sessions?online')).json();
const recovery = sessionRecovery({requestId,
  lookup:async session => (await api('/sessions?resolve=' + encodeURIComponent(session))).json(),
  open:async body => (await api('/open', body)).json(),
});
function followOwner(owner, session) {
  selectTarget(owner.terminal, session);
  // Keep the mounted editor, transcript and reader position until the same session answers.
  connected = false; etag = '';
  setLinkStatus('Connecting…', true);
  controls();
}
// A saved conversation can later become active in a shared TUI. Follow
// only the same session. Never migrate a running action or create a terminal.
async function checkIdleOwner(mine) {
  const session = nav.target?.session;
  if (!connected || !session || view?.active || busy || checkingOwner || Date.now() < nextOwnerCheck) return;
  checkingOwner = true; nextOwnerCheck = Date.now() + 5000;
  try {
    const owner = (await inventory()).online.find(row => row.session === session);
    if (mine === epoch && token && !busy && !view?.active && nav.target?.session === session && owner && !owner.phoneCreated && owner.terminal !== terminal) {
      followOwner(owner, session);
      void refresh();
    }
  } catch { /* An inventory failure must not interrupt the current live stream. */ }
  finally { checkingOwner = false; }
}
// Callers that change selection/submit wait only for the first frame, not EOF.
function refresh() {
  return new Promise(ready => { void synchronize(ready); });
}
async function synchronize(ready) {
  clearTimeout(timer);
  const mine = ++epoch;
  liveRequest?.abort();
  if (!token || !terminal || document.hidden) { ready(); return; }
  const ctrl = liveRequest = new AbortController(), live = useLiveStream(failures, pollUntil, Date.now());
  let stage = live ? 'stream' : 'snapshot';
  const showStage = () => { if (!connected) setLinkStatus(stageStatus(stage), true); };
  showStage();
  let watchdog;
  const heartbeat = () => { clearTimeout(watchdog); watchdog = setTimeout(() => ctrl.abort(), 10000); };
  try {
    heartbeat();
    const res = await api('/state', null, live ? { Accept: 'text/event-stream' } : etag ? { 'If-None-Match': etag } : {}, ctrl.signal);
    if (mine !== epoch || !token) return;
    if (res.headers.get('content-type')?.startsWith('text/event-stream')) {
      stage = 'firstFrame'; showStage();
      const reader = res.body.getReader(), decoder = new TextDecoder();
      let buffer = '', initialized = false;
      while (mine === epoch && token) {
        const chunk = await reader.read();
        if (mine !== epoch || !token) return;
        if (chunk.done) throw Error('Connection closed.');
        if (initialized) { heartbeat(); lastHealthy = Date.now(); } // Keepalives cannot postpone the first snapshot deadline.
        buffer += decoder.decode(chunk.value, { stream: true });
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const event = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          if (!event.startsWith('data: ')) { void checkIdleOwner(mine); continue; }
          const frame = JSON.parse(event.slice(6));
          if (frame.status === 401) unpair();
          if (frame.status) throw Object.assign(Error('Live session unavailable.'), {status:frame.status});
          if (!frame.view && !initialized) throw Error('Missing first snapshot.');
          render(frame.view ?? { ...view, ...frame.patch });
          if (!initialized) heartbeat();
          initialized = true; stage = 'updates'; lastHealthy = Date.now(); etag = ''; failures = reconnectFailures = 0; ready();
          void checkIdleOwner(mine);
        }
      }
      return;
    }
    stage = 'sync'; showStage();
    const snapshot = res.status === 304 ? null : await res.json();
    if (mine !== epoch) return;
    if (snapshot) {
      etag = res.headers.get('etag');
      render(snapshot);
    }
    lastHealthy = Date.now(); failures = reconnectFailures = 0;
    void checkIdleOwner(mine);
  } catch (e) {
    if (mine !== epoch) return;
    failures++; etag = '';
    if (recoverPage(failures)) return;
    // A stream rollover isn't necessarily an outage. Try one full snapshot
    // quietly while the current view is fresh; explicit denials never wait.
    if (!recentView() || failures > 1 || (e.status && !temporaryDisconnect(e))) reconnecting(e, stage);
    // Even when the directory returns the same window, retry a full snapshot:
    // a failing stream must not keep us returning before the polling fallback.
    if (live) pollUntil = Date.now() + 10000;
    const session = nav.target?.session, original = terminal;
    if (session && (e.status === 409 || e.status === 403 || e.status === 404 || failures >= 2)) {
      const current = () => mine === epoch && !!token && !busy && !document.hidden &&
        terminal === original && nav.target?.session === session;
      let recoveryStage;
      try {
        const restored = await recovery.recover(original, session, current, step => {
          recoveryStage = step;
          setLinkStatus(stageStatus(step), true);
        });
        if (restored?.terminal && restored.terminal !== original && current()) {
          followOwner(restored, session);
          void refresh();
        } else if (recoveryStage && current()) reconnecting(e, stage);
      } catch (err) {
        if (current()) reconnecting(err, recoveryStage);
      }
    }
  } finally {
    clearTimeout(watchdog);
    ctrl.abort(); ready();
    if (mine === epoch && token && terminal && !leaving && !document.hidden)
      timer = setTimeout(refresh, failures ? Math.min(5000, 300 * 2 ** Math.min(failures - 1, 5)) : view?.active && !view.ask ? 300 : 800);
  }
}
async function pair(auto = false) {
  if (pairing || leaving) return;
  pairing = pairingStarted = true;
  clearTimeout(reconnectTimer);
  const form = $('pair'), button = form.querySelector('button');
  const inPlace = $('pair-screen').hidden;
  const showStatus = (label, spinning = false) => {
    if (inPlace) setLinkStatus(label, spinning); else $('deviceStatus').textContent = label;
  };
  needsInteraction = false;
  $('resumeConnection').hidden = true;
  let countdown;
  button.hidden = button.disabled = true;
  $('approvalCode').hidden = $('approvalClock').hidden = true;
  let stage = 'identity';
  notice('');
  try {
    const result = await connectDevice(async (path,data) => (await api(path,data)).json(), (step, code, until) => {
      stage = step;
      if (step === 'approval') {
        if (inPlace) { showStatus(stageStatus(step, `/remote approve ${code}`)); return; }
        showStatus(invitedTerminal ? 'Match the code in the QR terminal:' : 'Match the code in your evot terminal:');
        $('approvalCode').hidden = $('approvalClock').hidden = false;
        $('approvalCode').textContent = `/remote approve ${code}`;
        const tick = () => { $('approvalClock').textContent = `Expires in ${Math.max(0, Math.ceil((until - Date.now()) / 1000))}s`; };
        tick(); countdown = setInterval(tick, 1000);
      } else showStatus(stageStatus(step), true);
    }, url => {
      if (auto && document.hidden) return; // visibilitychange retries when the reader returns.
      keepDraft(); nav.redirect();
      history.replaceState({...history.state, evotSigningIn:true}, '');
      location.assign(url); leaving = true;
    }, auto);
    if (!result) return;
    sessionStorage.setItem('evot.remote', result.token);
    token = result.token;
    rememberApproval();
    // A proof is not recovery until the gateway accepts the new token for /state.
    if (!terminal) reconnectFailures = 0;
    etag = '';
    notice('');
    // Silent renewal is not navigation: paired() would reset the reader's scroll.
    if (!$('pair-screen').hidden) paired(true);
    else reminder.setPaired(true);
    controls();
    if (terminal) void refresh(); // A 401 on the next state request must be able to pair again.
    else { setLinkStatus(''); overview.showOverview(true); }
  } catch (e) {
    const feedback = pairingFeedback(e, stage);
    needsInteraction = !feedback.retry;
    if (feedback.retry && recoverPage(++reconnectFailures)) return;
    showStatus(feedback.status, feedback.retry);
    if (feedback.action) {
      const action = inPlace ? $('resumeConnection') : button;
      action.textContent = feedback.action;
      action.hidden = false;
    } else if (!inPlace && !feedback.retry) {
      button.textContent = 'Connect'; button.hidden = false;
    }
    if (feedback.retry) scheduleReconnect();
  } finally {
    clearInterval(countdown);
    $('approvalCode').hidden = $('approvalClock').hidden = true;
    pairing = false;
    if (!leaving) button.disabled = false;
  }
}
async function action(payload, done, failed, command = false, dispatch = message => api('/action',message)) {
  if (!connected || !view) return;
  if (payload.kind === 'stop' || payload.kind === 'interrupt-ask') {
    if (busy && !sendingMessage) return;
    notice(''); return stopping.request(view, payload);
  }
  if (busy) return;
  busy = true;
  sendingMessage = !command && ['send','queue','steer'].includes(payload.kind);
  const generation = view.generation;
  if (payload.kind === 'suggest') dismissed = ''; // an explicit retry may return the same candidate
  controls();
  const feedback = command ? null : payload.kind === 'select-model'
    ? selectModelFeedback(payload, view)
    : {
      'cancel-ask': ['Cancelling question…', 'Question cancelled.'],
      answer: ['Sending answers…', 'Answers sent.'],
      'pull-draft': ['Pulling back pending message…', 'Pulled back · not sent.'],
      'stop-background': ['Stopping background tasks…', 'Stop requested.'],
      'stop-task': ['Stopping task…', 'Stop requested.'],
      'remove-task': ['Removing task…', 'Task removed.'],
      'trigger-task': ['Triggering schedule…', 'Triggered now.'],
      'send-task-input': ['Sending input…', 'Input sent.'],
      'tool-view': ['Updating details…', 'Details updated.'],
    }[payload.kind === 'pull-steer' ? 'pull-draft' : payload.kind];
  // The queue strip is the feedback for a steer/follow-up. HTTP admission is not consumption.
  notice(feedback?.[0] ?? '', true);
  try {
    await dispatch({ generation: view.generation, ...payload });
    done?.();
    notice(feedback?.[1] ?? '');
  } catch (e) {
    if (payload.kind === 'select-model' && view) models(view.models);
    // A send whose fate is unknown checks the transcript before saying anything.
    if (!failed?.(e)) notice(e.status === 409 ? e.message : e.message + ' Check before retrying.', true);
  } finally {
    // A newer streamed run already supersedes this send. Don't stall Esc (or
    // reopen an obsolete stream) waiting for another round trip to that state.
    if (payload.kind !== 'stop-background' && !(sendingMessage && connected && (stopping.pending || view?.generation !== generation))) {
      etag = ''; await refresh();
    }
    sendingMessage = false; busy = stopping.pending;
    controls();
  }
}
$('modelButton').onclick = () => commands.open('model');
$('pair').onsubmit = (e) => {
  e.preventDefault();
  void pair();
};
// An idle send has an optimistic bubble; steers/follow-ups live only in the queue strip.
// The host owns the transcript. A rejected request stays recoverable in this page.
function clearOutbox() {
  starting.clear();
  dismissed = ''; viewer.close(); sentPhotos.prune([]);
  for (const item of outbox.splice(0)) item.release();
  $('outbox').replaceChildren(); renderQueue(null, outbox);
}
function settleOutbox(s) {
  sentPhotos.prune(s.messages);
  const confirmed = new Set(), spoken = new Map();
  s.messages.forEach((m,i) => {
    if (m.role !== 'user') return;
    if (m.photoId) confirmed.add(m.photoId);
    else spoken.set(m.text, (s.messageOffset ?? 0) + i);
  });
  for (const item of outbox.splice(0)) {
    if (item.sending && item.draftId && delivered(s,item.draftId)) {
      item.confirmBy = 0; item.sending = false;
      if (item.el) item.el.lastElementChild.textContent = 'Sent';
      if (item.kind !== 'send') item.el?.remove();
    }
    if (item.confirmBy) {
      if (Date.now() < item.confirmBy) { outbox.push(item); continue; }
      if (item.el && item.previews.length) failPhoto(item,'Delivery not confirmed.');
      else { item.el?.remove(); item.restore(); transcript.openComposer(); notice('Delivery not confirmed. Draft restored.',true); }
      continue;
    }
    // A repeated message can already be in history. The host queue, not the text or a timeout,
    // decides whether the original draft and its photos must stay recoverable.
    if (item.sending || item.pulling || (item.draftId && pendingDrafts(s)?.includes(item.draftId))) outbox.push(item);
    else if (item.previews.length && confirmed.has(item.draftId)) {
      sentPhotos.remember(item.draftId,item.previews); item.el?.remove(); // history now owns the object URLs
    } else if ((item.kind !== 'send' && item.draftId && pendingDrafts(s)) || (spoken.get(item.text) ?? -1) >= item.firstRow || Date.now() > item.expires) {
      // Missing from an authoritative queue: consumed, edited or removed elsewhere. Only
      // the transcript can speak for consumption. Text/expiry are fallbacks for old hosts.
      item.el?.remove(); item.release();
    } else outbox.push(item);
  }
}
function removeBubble(item) {
  item.el?.remove();
  const index = outbox.indexOf(item);
  if (index >= 0) outbox.splice(index, 1);
}
function pullDraft(draftId) {
  const item = outbox.find(i => i.draftId === draftId);
  if (!item || draftId !== lastDraft(view)) return;
  if ($('draft').value || photos.count) { notice('Clear the current draft before pulling back a pending message.'); return; }
  // Keep the insertion point empty while the host atomically removes the native queue entry.
  $('draft').readOnly = true; item.pulling = true;
  void action({kind:view.pendingDrafts ? 'pull-draft' : 'pull-steer', draftId}, () => {
    if (outbox.includes(item)) { removeBubble(item); item.restore(); transcript.openComposer(); }
  })
    .finally(() => { item.pulling = false; $('draft').readOnly = false; $('draft').focus({preventScroll:true}); });
}
// Blurring the mobile editor can dismiss the keyboard and move Send between
// pointerdown and click. Keep the draft focused; click alone admits the turn.
$('send').onpointerdown = e => {
  if (e.button === 0 && document.activeElement === messageField && !tab.composing) e.preventDefault();
};
$('send').onclick = () => submitMessage(view?.input, currentSuggestion()?.candidate);
function bubblePhotos(bubble, previews) {
  bubble.querySelector('.bubble-images')?.remove();
  if (!previews.length) return;
  const strip = document.createElement('div'); strip.className = 'bubble-images';
  strip.append(...previews.map(viewer.thumbnail)); bubble.append(strip);
}
function failPhoto(item, reason) {
  removeBubble(item);
  item.el.classList.add('failed'); item.el.querySelector('.bubble-images')?.remove();
  item.el.querySelector('progress')?.remove();
  item.el.lastElementChild.textContent = `${reason} Draft restored.`;
  $('outbox').append(item.el); item.restore(); transcript.openComposer();
}
function sendingBubble(text, previews) {
  const el = document.createElement('article'), bubble = document.createElement('div'), state = document.createElement('small');
  el.className = 'message message-user pending'; bubble.className = 'bubble'; bubble.textContent = text;
  bubblePhotos(bubble,previews);
  state.className = 'outbox-state'; state.textContent = previews.length ? 'Uploading…' : 'Sending…';
  el.append(bubble,state); $('outbox').append(el); return el;
}
function submitMessage(kind, suggested) {
  if (kind === 'queue' && !view?.composerKeys?.queue) return;
  if (!connected || !kind || tab.composing || messageField.readOnly || busy) return;
  // Only the explicit Send button submits a preview. Tab can instead copy it
  // into the draft for editing; status hints are never message text.
  if (!messageField.value && suggested && !photos.count) { messageField.value = suggested; resize(); }
  const text = messageField.value;
  if (!text.trim() && !photos.count) return;
  if (text.length > messageField.maxLength) { notice(`Message is too long (${text.length}/${messageField.maxLength}). Shorten it before sending.`); return; }
  clearDraftAssist();
  const shortcut = phoneShortcut(text, view.commands, view.slashHints);
  if (shortcut) { if (kind !== 'queue') runShortcut(shortcut, text); return; }
  const command = phoneLocalCommand(text, view.slashHints);
  if (command) {
    if (photos.count) { notice('Remove the photos before running this command.'); return; }
    const cmdArgs = text.trim().replace(/^\S+\s*/, '');
    if (remoteCommandRunSafe(command, cmdArgs)) {
      if (kind === 'queue') { notice(`Send ${command} directly instead of queuing it.`); return; }
      if (command === '/btw' || kind !== 'send') {
        const target = terminal, session = view.sessionId;
        void action({ kind, text: text.trim() }, () => {
          if (terminal === target && view?.sessionId === session && $('draft').value === text) {
            $('draft').value = ''; resize();
          }
        }, undefined, true);
        return;
      }
    }
    if (kind !== 'send') { notice(`Wait for the current run to finish before running ${command}.`); return; }
    const target = terminal, session = view.sessionId;
    const cmdRun = { label: `Running ${command}…`, session, seenTotal: (view.messageOffset ?? 0) + view.messages.length, sawBusy: false, until: Date.now() + 15000 };
    runningCommand = cmdRun;
    paintRunStatus();
    // A local command yields notices, not a user-message bubble. Retain the
    // draft on rejection, or if the user starts typing again while admission is pending.
    void action({kind, text: text.trim()}, () => {
      if (terminal === target && view?.sessionId === session) {
        if (remoteSessionSwitchCommand(command) && session) {
          expectSessionSwitch = { terminal: target, from: session, until: Date.now() + 15000 };
        }
        if ($('draft').value === text) {
          $('draft').value = ''; resize();
        }
        transcript.submitted({ followLatest: true });
      }
    }, () => {
      if (runningCommand === cmdRun) { runningCommand = null; paintRunStatus(); }
      return false;
    }, true).finally(() => {
      if (runningCommand === cmdRun && connected && view?.input && !view.active) {
        runningCommand = null; paintRunStatus();
      }
    });
    return;
  }
  if (text && text === view.suggestion) dismissed = text; // sent: do not offer it again
  const taken = photos.take(), n = taken.count, target = terminal, session = view.sessionId, credential = token;
  $('outbox').querySelector('.failed')?.remove();
  // The computer records the turn as text plus this label; match it to retire the pending bubble.
  const shown = [text.trim(), n ? `[${n === 1 ? 'Image' : `${n} images`} from phone]` : ''].filter(Boolean).join('\n');
  const previews = taken.previews();
  const el = kind === 'send' || n ? sendingBubble(shown,previews) : null;
  const draftId = (n > 0 || (kind !== 'send' && pendingDrafts(view))) ? requestId() : undefined;
  const item = {kind, text:shown, el, draftId, firstRow:(view.messageOffset ?? 0) + view.messages.length, previews, sending:true, expires:Date.now()+30000, release:taken.release, restore() {
    taken.restore();
    const d = $('draft');
    // A failed HTTP request can race typing the next draft. Restore both, keep the
    // selection on the new text, and never resubmit automatically.
    if (text && d.value) {
      const prefix = `${text}\n`, start = d.selectionStart, end = d.selectionEnd, direction = d.selectionDirection;
      d.value = prefix + d.value; d.setSelectionRange(start + prefix.length,end + prefix.length,direction);
    } else if (text) d.value = text;
    resize();
  }};
  outbox.push(item);
  const feedback = kind === 'send' && !view.active ? starting.begin(view, n > 0) : null;
  $('draft').value = ''; resize(); $('welcome').hidden = true;
  transcript.submitted({followLatest:!!el});
  const meter = n ? document.createElement('progress') : null;
  if (meter) { meter.max = 100; meter.setAttribute('aria-label','Photo upload'); el.insertBefore(meter,el.lastElementChild); }
  const status = (text, percent = null) => {
    if (el && el.lastElementChild.textContent !== text) el.lastElementChild.textContent = text;
    if (meter) { meter.hidden = percent === null; if (percent !== null) meter.value = percent; }
  };
  let attempted = false;
  void action({kind, text:text.trim(), draftId}, () => {
    item.sending = false; status('Sent'); feedback?.accepted();
    item.expires = Date.now() + 30000;
    if (kind !== 'send') el?.remove(); // admitted; the host queue owns the status now
  }, e => {
    feedback?.failed();
    if (!outbox.includes(item) || !item.sending) return true;
    if (attempted && draftId && !refused(e)) {
      item.confirmBy = Date.now() + CONFIRM_MS; status('Checking delivery…'); return true;
    }
    if (n) { failPhoto(item,e.message); return true; }
    removeBubble(item); item.restore(); transcript.openComposer(); return false;
  }, false, async message => {
    if (n) await taken.ready((ready, label, percent) => {
      if (!outbox.includes(item)) return;
      if (ready.length !== item.previews.length) {
        item.previews = ready;
        bubblePhotos(el.firstElementChild,ready); transcript.keepLatest();
      }
      status(label,percent);
    });
    async function post(allInline) {
      if (!outbox.includes(item)) return;
      const images = n ? await taken.images(allInline) : [];
      if (!outbox.includes(item) || terminal !== target || token !== credential || view?.sessionId !== session)
        throw Error('Conversation changed.');
      const inline = images.some(i => i.data);
      const progress = (loaded,total) => {
        const percent = Math.floor(100 * loaded / total);
        if (loaded === total) status('Waiting for computer…'); else status(`Uploading · ${percent}%`,percent);
      };
      if (inline) progress(0,1); else status('Waiting for computer…');
      attempted = true;
      await api('/action',{...message,...(n ? {images} : {})},{},undefined,inline ? progress : undefined);
    }
    try { await post(false); } catch (e) {
      if (!n || !photoExpired(e)) throw e;
      attempted = false; await post(true); // 412 means the first action never ran
    }
  });
}
// These commands already have native phone controls. Never open an invisible overlay in the followed TUI.
// A picker command keeps its spelling in the draft, which then filters the panel's list.
function runShortcut({kind, args}, text) {
  if (photos.count) { notice('Remove the photos before running this command.'); return; }
  const token = text.trim().split(/\s+/, 1)[0];
  if (kind === 'sessions' || kind === 'new' || (kind === 'model' && !args)) {
    if (kind === 'new' && args) { notice('Usage: /new'); return; }
    $('draft').focus(); setDraft(`${token} ${args}`);
    if (kind === 'model' && $('modelButton').disabled) notice('No models available in this window.');
  }
  if (kind === 'help') {
    setDraft('');
    showHelp(args);
  }
  if (kind === 'tasks') {
    if (args) { notice('Usage: /tasks'); return; }
    setDraft('');
    background.openList();
  }
  if (kind === 'model' && args) {
    if (args === 'n' && !view.models.next) { notice('No next model in this window.'); return; }
    const exact = view.models.options.find(o => o.spec === (args === 'n' ? view.models.next : args));
    const matches = exact ? [exact] : view.models.options.filter(o => o.spec.slice(o.spec.indexOf(':') + 1) === args);
    if (matches.length !== 1) { notice('Choose a configured model from the list or type its full provider:model name.'); return; }
    const submitted = $('draft').value;
    void action({kind:'select-model', spec:matches[0].spec, revision:view.models.revision}, () => {
      if ($('draft').value === submitted) setDraft('');
    });
  }
}
function resize() {
  const d = $('draft');
  if (d.localName === 'textarea') d.rows = Math.min(5, Math.max(1, d.value.split('\n').length));
  controls();
}
$('draft').oninput = () => { shortcuts.disarm(); resize(); };
if (messageField.isContentEditable) document.addEventListener('selectionchange', () => { if (document.activeElement === messageField) controls(); });
else messageField.addEventListener('selectionchange', controls);
// A photo pasted into the box (desktop browsers, iPad) joins the tray instead of the text.
messageField.addEventListener('paste', e => {
  if (connected && view?.input && !busy && !messageField.readOnly) pastePhotos(e, photos.add);
});
$('draft').onkeydown = (e) => {
  if (tab.composing || e.isComposing || e.keyCode === 229) return;
  if (e.key !== 'Escape') shortcuts.disarm();
  const desktop = matchMedia('(pointer: fine)').matches;
  if (e.key === 'Enter' && !desktop) return; // phone Return is always a newline
  if (tab.keydown(e) || commands.keydown(e) || shortcuts.keydown(e)) return;
  const intent = enterIntent(e, connected && !busy ? view?.input : null, $('draft').value,
    $('draft').selectionStart, desktop);
  if (!intent) return;
  e.preventDefault();
  if (intent === 'continue') {
    const d = $('draft'), start = d.selectionStart;
    applyEdit(d,{start:d.value[start-1] === '\\' ? start-1 : start,end:d.selectionEnd,text:'\n'}); resize();
  }
  if (intent === 'submit') submitMessage(view?.input);
};
// Clicking Send can leave focus on the button (or on body once it disables).
// Native selects/dialogs and an open completion keep first refusal on Escape.
document.addEventListener('keydown', e => {
  if (e.defaultPrevented || e.target === $('draft') || document.querySelector('dialog[open]') || e.target.closest('select')) return;
  if (view?.ask && (e.target === document.body || e.target.closest('#questions'))) askPanel.keydown(e);
  else if (e.key === 'Escape' && (e.target === document.body || e.target.closest('.task-keys') ||
    (compactComposer.inert ? e.target.closest('#compose') : e.target === $('chat') || compactComposer.contains(e.target)))) shortcuts.keydown(e);
});
$('welcome').onclick = (e) => {
  const prompt = e.target.closest('[data-prompt]')?.dataset.prompt;
  if (prompt) {
    $('draft').value = prompt;
    resize();
    $('draft').focus();
  }
};
$('history').onclick = async (e) => {
  const copyMessage = e.target.closest('[data-copy-message]');
  if (copyMessage) { copyMessageMarkdown(copyMessage, { fetchFull: index => api('/message?index=' + index).then(res => res.json()), notice }); return; }
  const toggleFiles = e.target.closest('[data-turn-toggle]');
  if (toggleFiles) {
    const list = toggleFiles.closest('.turn-changes').querySelector('.turn-changes-files'), open = list.hidden;
    list.hidden = !open; toggleFiles.setAttribute('aria-expanded', String(open));
    return;
  }
  const turnReview = e.target.closest('[data-turn-review]');
  if (turnReview) { syncReview.open(turnReview.dataset.turnReview, turnReview.dataset.turnFile); return; }
  const sessionCard = e.target.closest('[data-open-session]');
  if (sessionCard) {
    const targetSession = sessionCard.dataset.openSession;
    if (!targetSession || !token || busy) return;
    if (targetSession === view?.sessionId) { notice('Already in this session.'); return; }
    void choose(null, targetSession);
    return;
  }
  const toggle = e.target.closest('.tool-details');
  if (toggle) {
    if (!view || !connected || busy) return;
    const expanded = toggle.getAttribute('aria-pressed') !== 'true';
    if (view.expanded !== expanded) await action({ kind: 'tool-view', expanded });
    // A reader's transcript stays pinned. An explicit detail toggle updates
    // only the card they chose, not earlier rows or the moving live tail.
    if (toggle.isConnected && view?.expanded === expanded && !updateToolAt(toggle, view)) notice('This tool is outside the current live history.');
    return;
  }
  const button = e.target.closest('[data-copy-code]');
  if (!button) return;
  const code = button.closest('.code-block').querySelector('code');
  try {
    await navigator.clipboard.writeText(code.textContent);
    notice('Code copied.');
  } catch {
    const range = document.createRange();
    range.selectNodeContents(code);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    notice('Code selected · use Copy.');
  }
};
function refreshOnReturn() {
  if (!document.hidden && token && terminal && view) {
    etag = ''; // Always fetch a full view, without flickering controls on a brief switch.
    if (!recentView()) {
      connected = false;
      setLinkStatus('Syncing messages…', true);
      controls();
    }
  }
  void refresh(); // When hidden, this just cancels the current stream and poll timer.
  scheduleReconnect();
}
document.addEventListener('visibilitychange', refreshOnReturn);
window.addEventListener('online', () => { if (!recentView() || failures) refreshOnReturn(); });
$('resumeConnection').onclick = () => {
  if (!token) { void pair(!needsInteraction); return; }
  etag = ''; pollUntil = Date.now() + 10000;
  void refresh(); // Retry the read only; never replay a message or other action.
};
function signInCancelled() {
  leaving = false;
  clearTimeout(reconnectTimer);
  needsInteraction = true;
  const button = $('pair').querySelector('button'); button.hidden = button.disabled = false; button.textContent = 'Continue sign-in';
  const inPlace = $('pair-screen').hidden;
  if (inPlace) setLinkStatus('Sign-in wasn’t finished.');
  else $('deviceStatus').textContent = 'Sign-in wasn’t finished.';
  $('resumeConnection').textContent = 'Sign in'; $('resumeConnection').hidden = !inPlace;
}
window.addEventListener('pageshow', event => {
  if (event.persisted && leaving) signInCancelled();
});
// A reload of a previously approved chat can also need a fresh credential.
paired(!!token || (!!terminal && (approvedBefore() || !!returnTicket)));
const connectButton = $('pair').querySelector('button');
connectButton.textContent = 'Connect';
connectButton.disabled = false;
$('deviceStatus').textContent = '';
// Back can rebuild the page instead of restoring it from the browser cache.
if (!token && !returnTicket && history.state?.evotSigningIn && performance.getEntriesByType('navigation')[0]?.type === 'back_forward') signInCancelled();
else if (!token && (returnTicket || invitedTerminal || approvedBefore())) void pair(approvedBefore() && !returnTicket);
else if (terminal) void refresh();
