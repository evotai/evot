import { applyEdit } from './phone-editor.js';
import { isSessionIdPrefix, normalizeResumeQuery } from '../../session/resume-query.js';
import { matchCatalogPrefix, resolveSpelling, slashCompletion } from '../composer/slash-completion.js';
import { argumentCompletion } from '../composer/command-arguments.js';
import { remoteLocalCommand, remotePromptCommand } from './local-commands.js';
import { commandIcon, menuIcon, pickerTarget } from './phone-picker.js';

function legacyCommand(token, commands) {
  return commands?.find(c => token.startsWith(c.prefix) && c.name.toLowerCase().startsWith(token));
}
function currentCommand(token, hints) {
  if (!token.startsWith('/')) return null;
  const matches = resolveSpelling(matchCatalogPrefix(hints.catalog, token), token);
  return matches.length === 1 ? matches[0] : null;
}
export function phoneSkill(token, commands, hints) {
  if (hints) {
    const cmd = currentCommand(token, hints);
    return cmd?.handler === 'skill' || remotePromptCommand(cmd?.name);
  }
  const command = legacyCommand(token, commands);
  return !!command && !command.shortcut;
}
export function phoneLocalCommand(text, hints) {
  const token = text.trim().split(/\s+/,1)[0].toLowerCase();
  const name = hints ? currentCommand(token, hints)?.name : token;
  return remoteLocalCommand(name) ? name : null;
}
const HINT_SHORTCUTS = { '/tasks': 'tasks' };
/** The phone control a command token maps to (`sessions`, `new`, `model`, `help`, `tasks`), if any. */
export function shortcutKind(token, commands, hints) {
  const key = token.toLowerCase();
  const canonical = hints && currentCommand(key, hints)?.name;
  if (canonical && Object.hasOwn(HINT_SHORTCUTS, canonical)) return HINT_SHORTCUTS[canonical];
  const command = hints ? commands?.find(c => c.name === canonical) : legacyCommand(key, commands);
  return command?.shortcut ?? null;
}

/** Browser-safe mirror of TUI `suggestionCommand`: whether a typed draft
 * (plain text or a registered slash command whose usage takes arguments) is
 * eligible for explicit Tab AI completion. */
export function canSuggestDraft(text, cursor, hints) {
  if (!text || cursor < 0 || cursor > text.length) return false;
  const trimmed = text.trimStart();
  if (!trimmed) return false;
  if (!trimmed.startsWith('/')) return true;
  const match = /^(\s*)(\/\S+)/u.exec(text);
  if (!match) return false;
  const spelling = match[2].toLowerCase(), end = match[0].length;
  if (cursor < end) return false;
  const catalog = hints?.catalog;
  if (!catalog?.length) return false;
  const command = catalog.find(c => c.name.toLowerCase() === spelling || c.aliases?.includes(spelling));
  if (!command?.usage || command.name === '/remote' || command.name === '/share') return false;
  const indent = match[1].length;
  const local = slashCompletion(text.slice(indent, cursor), catalog, !!hints.forked);
  if (local && local.replacement !== null && local.wordStart + indent >= end && cursor === text.length) return false;
  return true;
}
export function phoneShortcut(text, commands, hints) {
  const [token, ...rest] = text.trim().split(/\s+/);
  const kind = shortcutKind(token, commands, hints);
  if (!kind) return null;
  const args = rest.join(' ');
  if (kind === 'sessions') {
    const query = normalizeResumeQuery(args);
    // A natural-language search is an agent turn; a lookup stays in the phone drawer.
    if (query && query !== '--all' && !isSessionIdPrefix(query)) return null;
    return { kind: 'sessions', args: query === '--all' ? '' : query };
  }
  return { kind, args };
}

/** New windows ship the same display grammar and argument inventory used by the
 * TUI. A completion only edits a range of the local draft. */
export function sharedChoices(text, cursor, hints) {
  const {catalog, forked, inventory} = hints;
  const before = text.slice(0, cursor), lineStart = before.lastIndexOf('\n') + 1;
  const lineEnd = text.indexOf('\n', cursor), after = text.slice(cursor, lineEnd < 0 ? undefined : lineEnd);
  const line = before.slice(lineStart), input = line.trimStart(), indent = line.length - input.length;
  const slash = slashCompletion(input, catalog, forked);
  const hint = !indent && !after.trim() ? slash?.hint ?? '' : '';
  // The configured picker takes precedence on Tab, not in the passive hint.
  const args = argumentCompletion(text, cursor, inventory, catalog);
  if (args) return {items: args.items.map(item => ({label:item.label, detail:item.description, value:item.value})),
    hint, note:args.note, start:args.start, end:args.end, replacement:null};
  const start = lineStart + indent + (slash?.wordStart ?? 0);
  const items = (slash?.choices ?? []).map(item => {
    if (item.detail || item.label.startsWith('/')) return item;
    const match = catalog.find(c => c.name === `/${item.label}`);
    return match ? { ...item, detail: match.description } : item;
  });
  return {items, hint, start, end:cursor, replacement:slash?.replacement ?? null};
}

// Fallback for windows predating the shared grammar; the original field is unchanged.
export function commandChoices(text, commands, models = []) {
  const items = [];
  let hint = '';
  const input = text.trimStart();
  if (!input.startsWith('/') || !commands?.length) return { items, hint };
  const [token, arg, ...rest] = input.split(/\s+/), key = token.toLowerCase();
  if (arg === undefined) {
    const builtin = legacyCommand(key, commands)?.shortcut;
    for (const cmd of commands) if ((!builtin || cmd.shortcut) && cmd.name.toLowerCase().startsWith(key)) {
      items.push({ label: cmd.name, detail: cmd.description, value: `${cmd.name} ` });
    }
  } else if (!rest.length) {
    const cmd = legacyCommand(key, commands);
    if (cmd) {
      if (!arg) hint = cmd.usage || cmd.description;
      if (cmd.shortcut === 'model') {
        const query = arg.toLowerCase();
        for (const {spec, label} of models) if (spec.toLowerCase().startsWith(query) || label.toLowerCase().includes(query))
          items.push({label:spec, detail:label, value:`${cmd.name} ${spec} `});
      }
      for (const literal of cmd.arguments ?? []) if (!literal.startsWith('<') && literal.toLowerCase().startsWith(arg.toLowerCase())) {
        items.push({ label: literal, value: `${cmd.name} ${literal} ` });
      }
    }
  }
  return { items, hint };
}

/** Commands available in Remote, grouped for the /help sheet. */
export function helpEntries(view, query = '') {
  const q = String(query ?? '').trim().toLowerCase().replace(/^\//, '');
  const catalog = view?.slashHints?.catalog;
  const raw = catalog?.length
    ? catalog.filter(c => c.handler === 'skill' || !!shortcutKind(c.name, view.commands, view.slashHints) || !!remoteLocalCommand(c.name) || remotePromptCommand(c.name))
    : (view?.commands ?? []).map(c => ({
      name: c.name, description: c.description || '', arguments: c.arguments,
      handler: c.shortcut ? 'builtin' : 'skill', aliases: [],
    }));
  const seen = new Set();
  const entries = [];
  for (const c of raw) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    const shortcut = shortcutKind(c.name, view?.commands, view?.slashHints);
    if (shortcut === 'help' && !q) continue;
    const hay = [c.name, ...(c.aliases ?? []), c.description].join(' ').toLowerCase();
    if (q && !hay.includes(q)) continue;
    const args = (c.arguments ?? []).join(' · ');
    entries.push({
      name: c.name,
      description: c.description || '',
      args,
      shortcut,
      group: c.handler === 'skill' ? 'Skills' : shortcut ? 'Quick pickers' : 'Commands',
      icon: commandIcon(c.name, c.handler),
    });
  }
  const order = { 'Quick pickers': 0, Commands: 1, Skills: 2 };
  entries.sort((a, b) => order[a.group] - order[b.group]);
  return entries;
}

export function phoneCompletion(text, cursor, end, view) {
  if (!view || cursor !== end) return null;
  if (view.slashHints) return sharedChoices(text, cursor, view.slashHints);
  if (cursor !== text.length) return null;
  const {items, hint} = commandChoices(text, view.commands, view.models?.options);
  const suffix = items.length === 1 && items[0].value.toLowerCase().startsWith(text.toLowerCase())
    ? items[0].value.slice(text.length).trimEnd() : '';
  return {items, start:0, end:cursor, replacement:items.length === 1 ? items[0].value : null,
    hint:suffix || (hint ? `  ${hint}` : items.length > 1 ? `  [${items.map(item => item.label).join('  ')}]` : '')};
}

/** Slash commands stay inline inside the input box (matching the TUI); only
 * dynamic pickers (`/model `, `/resume `, `/new `) open the panel above it. */
export function autoOpens() {
  return false;
}

function catalogHandler(label, view) {
  const token = label.toLowerCase();
  const hint = view?.slashHints?.catalog?.find(c => c.name === token || c.aliases?.includes(token));
  if (hint) return hint.handler;
  const legacy = view?.commands?.find(c => c.name === token);
  return legacy && !legacy.shortcut ? 'skill' : 'builtin';
}

/**
 * The one panel above the composer. Commands, their literal arguments and the
 * pickers that choose something (sessions, models, folders) share its rows:
 * icon, name, a muted detail and an optional right-hand note. The draft is the
 * search field; Esc, a tap elsewhere or editing past the command closes it.
 */
export function commandMenu(draft, panel, changed, pickers = null) {
  let painted = '', source = '', dismissed = null, opened = false, selected = 0, edit = null;
  let forced = null, picker = null, rows = [], listKey = '';
  const doc = panel.ownerDocument;
  function highlight(scroll) {
    const buttons = [...panel.querySelectorAll('button')].filter(b => b.id?.startsWith('completion-'));
    buttons.forEach((b,i) => b.toggleAttribute('data-current', i === selected));
    if (scroll) buttons[selected]?.scrollIntoView({block:'nearest'});
    if (buttons[selected]) draft.setAttribute('aria-activedescendant', buttons[selected].id);
    else draft.removeAttribute('aria-activedescendant');
  }
  function apply(text) {
    const {start,end} = edit;
    opened = false;
    draft.focus({preventScroll:true}); applyEdit(draft,{start,end,text}); changed();
  }
  function pick(i) {
    const row = rows[i];
    if (!row || row.disabled) return;
    if (!picker) { apply(row.value); return; }
    const target = picker;
    const next = pickers.run(target, row);
    if (next && typeof next === 'object' && next.kind) {
      forced = next;
      dismissed = null;
    } else {
      forced = null;
    }
    changed();
  }
  function row(item, i, view) {
    const b = doc.createElement('button'); b.type = 'button'; b.id = `completion-${i}`;
    if (item.disabled) b.disabled = true;
    if (item.current) b.setAttribute('aria-current', 'true');
    const icon = doc.createElement('i'); icon.className = 'menu-icon';
    icon.innerHTML = menuIcon(item.icon ?? (item.label.startsWith('/') ? commandIcon(item.label, catalogHandler(item.label, view)) : 'option'));
    const name = doc.createElement('strong'); name.textContent = picker ? item.label : item.label.replace(/^\//, '');
    b.append(icon, name);
    if (item.detail) { const detail = doc.createElement('span'); detail.textContent = item.detail; b.append(detail); }
    // agy's trailing label: the row's own note (a time, a count), else its group.
    const handler = !picker && item.label.startsWith('/') ? catalogHandler(item.label, view) : null;
    const trailing = item.meta || item.group || (handler === 'skill' ? 'Skill' : '');
    if (trailing || item.current) {
      const end = doc.createElement('small'); end.className = 'menu-end';
      if (trailing) {
        const label = doc.createElement('span'); label.className = 'menu-trailing'; label.textContent = trailing;
        if (!item.meta) label.dataset.group = '';
        end.append(label);
      }
      if (item.current) { const check = doc.createElement('span'); check.className = 'menu-check'; check.textContent = '✓'; end.append(check); }
      b.append(end);
    }
    b.onmousedown = e => e.preventDefault(); // keep the software keyboard and caret
    b.onclick = () => pick(i);
    b.onfocus = b.onmouseenter = () => { selected = i; highlight(false); };
    return b;
  }
  // Step header inside multi-step pickers (e.g. Select model -> Thinking · Model).
  function headerRow(header) {
    const bar = doc.createElement('div'); bar.className = 'menu-picker-head';
    if (header.back) {
      const back = doc.createElement('button'); back.type = 'button'; back.className = 'menu-back';
      back.textContent = '‹ Models';
      back.onmousedown = e => e.preventDefault();
      back.onclick = () => { forced = header.back; dismissed = null; changed(); };
      bar.append(back);
    }
    const title = doc.createElement('span'); title.className = 'menu-picker-title';
    title.textContent = header.title || '';
    bar.append(title);
    return bar;
  }
  // Legacy segmented thinking-level bar when a caller supplies `levels` directly.
  function levelRow(levels) {
    const line = doc.createElement('div'); line.className = 'menu-levels';
    line.setAttribute('role', 'radiogroup'); line.setAttribute('aria-label', 'Thinking level');
    const label = doc.createElement('span'); label.textContent = 'Thinking'; line.append(label);
    for (const level of levels) {
      const b = doc.createElement('button'); b.type = 'button'; b.textContent = level.label;
      b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(level.current));
      b.onmousedown = e => e.preventDefault();
      b.onclick = () => { forced = null; pickers.effort(level.value); changed(); };
      line.append(b);
    }
    return line;
  }
  function render(view) {
    const {value, selectionStart:cursor, selectionEnd:end} = draft;
    const next = JSON.stringify([value,cursor,end]);
    if (source !== next) forced = null;
    if (source !== next || !view) { source = next; opened = false; }
    if (!view) forced = null;
    if (dismissed !== source) dismissed = null;
    const shortcut = token => shortcutKind(token, view?.commands, view?.slashHints);
    picker = view && dismissed === null && pickers ? forced ?? pickerTarget(value, cursor, end, shortcut) : null;
    edit = !picker && dismissed === null ? phoneCompletion(value,cursor,end,view) : null;
    let note = '', status = null, levels = [], header = null;
    if (picker) {
      const list = pickers.list(picker, view);
      rows = list.rows; levels = list.levels ?? []; header = list.header ?? null;
      status = list.status ? {text:list.status, loading:!!list.loading} : null;
    } else {
      pickers?.close();
      const shown = opened || (!!view && autoOpens(value, cursor, end));
      rows = shown ? edit?.items ?? [] : []; note = shown ? edit?.note ?? '' : '';
    }
    const key = JSON.stringify([picker, rows, note, status, levels, header]);
    if (key === painted) return;
    painted = key;
    const list = picker ? `${picker.kind}:${picker.spec ?? ''}:${picker.query}` : source;
    const fresh = list !== listKey; listKey = list;
    const scroll = panel.scrollTop;
    panel.replaceChildren(); panel.hidden = !rows.length && !note && !status;
    panel.toggleAttribute('data-picker', !!picker);
    if (header) panel.append(headerRow(header));
    if (note) {
      const line = doc.createElement('small'); line.className = 'menu-status'; line.textContent = note; panel.append(line);
    }
    if (levels.length) panel.append(levelRow(levels));
    for (const [i,item] of rows.entries()) panel.append(row(item, i, view));
    if (status) {
      const line = doc.createElement('div'); line.className = 'menu-status'; line.setAttribute('role', 'status');
      if (rows.length) line.dataset.afterRows = '';
      if (status.loading) {
        const glyph = doc.createElement('evot-activity'); glyph.setAttribute('data-running', ''); glyph.setAttribute('aria-hidden', 'true');
        line.append(glyph);
      }
      line.append(status.text); panel.append(line);
    }
    if (fresh) {
      const currentIdx = picker ? rows.findIndex(r => r.current) : -1;
      selected = currentIdx >= 0 ? currentIdx : 0;
      panel.scrollTop = 0;
    }
    else { selected = Math.min(selected, Math.max(0, rows.length - 1)); panel.scrollTop = scroll; }
    highlight(false); edges();
  }
  // Fade only the edge that has more to scroll, as agy's menu does.
  function edges() {
    const more = panel.scrollHeight > panel.clientHeight;
    panel.toggleAttribute('data-fade-top', more && panel.scrollTop > 4);
    panel.toggleAttribute('data-fade-bottom', more && panel.scrollTop + panel.clientHeight < panel.scrollHeight - 4);
  }
  function close() {
    if (panel.hidden && !edit?.hint) return false;
    dismissed = source; forced = null; opened = false; changed(); return true;
  }
  function dismiss() {
    if (!close()) return false;
    draft.focus({preventScroll:true}); return true;
  }
  function browse() {
    if (!edit?.items.length && !edit?.note) return false;
    opened = true; changed(); return true;
  }
  function complete() {
    if (picker) pick(selected);
    else if (!panel.hidden && rows[selected]) apply(rows[selected].value);
    else if (edit?.replacement != null && edit.replacement !== draft.value.slice(edit.start,edit.end)) {
      apply(edit.replacement);
    }
  }
  /** Open a picker without touching the draft, as the model button does. A second tap closes it. */
  function open(kind) {
    if (forced?.kind === kind && !panel.hidden) { close(); return; }
    forced = {kind, query:'', forced:true}; dismissed = null; changed();
  }
  function keydown(e) {
    if (e.isComposing || e.keyCode === 229 || panel.hidden || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false;
    const count = rows.length;
    if (!count) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      selected = (selected + (e.key === 'ArrowDown' ? 1 : -1) + count) % count;
      draft.focus({preventScroll:true}); highlight(true);
    } else if (e.key === 'Enter' && e.target === draft) {
      // A fully typed choice runs as typed; Enter only completes a partial word.
      const typed = !picker && edit && rows[selected]?.value.trim().toLowerCase() === draft.value.slice(edit.start, edit.end).trim().toLowerCase();
      if (typed) return false;
      if (!e.repeat) complete();
    } else return false;
    e.preventDefault(); return true;
  }
  panel.addEventListener('keydown', keydown);
  // Paging: the end of a picker list loads the next page.
  panel.addEventListener('scroll', () => {
    edges();
    if (picker && panel.scrollHeight > panel.clientHeight && panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 24) pickers.more(picker);
  }, {passive:true});
  // A tap outside the panel and the draft closes it, without raising the keyboard.
  doc.addEventListener?.('pointerdown', e => {
    if (panel.hidden || panel.contains(e.target) || e.target === draft || draft.contains?.(e.target)
      || e.target.closest?.('[data-picker-trigger],#send')) return;
    close();
  });
  return { render, keydown, dismiss, complete, browse, open,
    get hint() { return panel.hidden ? edit?.hint || '' : ''; },
    get hasChoices() {
      if (picker) return rows.length > 0;
      if (!panel.hidden) return rows.length > 0;
      return edit?.replacement != null && edit.replacement !== draft.value.slice(edit.start, edit.end);
    } };
}
