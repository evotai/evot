// The phone only chooses which TUI view to inspect. The owning terminal
// resolves the task, formats status/output and restricts it to its session.
const MAX_STRIP_ROWS = 5;
const EMPTY_MESSAGE = 'No background tasks.';

export function backgroundPanel(document, refresh, onStopTask, onSendInput, onTriggerTask, onRemoveTask) {
  const el = (id) => document.getElementById(id),
    panel = el('bgPanel'), statusButton = el('bgStatus'),
    strip = el('bgStrip'),
    output = el('bgOutput'), subtitle = el('bgSubtitle'), outputActivity = el('bgOutputActivity'),
    metaEl = el('bgMeta'), triggerTaskBtn = el('triggerTask'), stopTaskBtn = el('stopTask'),
    removeTaskBtn = el('removeTask'), promptBanner = el('bgPromptBanner'),
    inputForm = el('bgInputForm'), stdinField = el('bgStdin'), eofBtn = el('bgSendEof'),
    list = el('bgTasks'), allTasks = el('allTasks');
  let selected = null, background = null, connected = false, loading = false, shownTask = null, allowEmptyOpen = false;

  const isLive = (task) => task.live !== false;
  const isSchedule = (task) => task?.kind === 'timer' || task?.kind === 'cron';
  const taskTone = (task) => {
    if (task.statusTone) return task.statusTone;
    if (isLive(task)) return task.waitingForInput ? 'warn' : 'running';
    const st = (task.status ?? '').toLowerCase();
    if (st.includes('fail') || st.includes('timed out')) return 'failed';
    if (st.includes('cancel') || st.includes('stop')) return 'cancelled';
    return 'completed';
  };

  function setConnected(yes) {
    if (connected === yes) return;
    connected = yes;
    outputActivity.toggleAttribute('data-running', yes);
    for (const mark of list.querySelectorAll('evot-activity')) mark.toggleAttribute('data-running', yes);
    if (panel.open && loading) paint();
  }

  function select(id) {
    selected = id;
    loading = true;
    paint();
    if (!panel.open) panel.showModal();
    void refresh();
  }

  function open() {
    const tasks = background?.tasks;
    if (!tasks?.length) return false;
    allowEmptyOpen = false;
    const live = tasks.filter(isLive);
    if (tasks.length === 1 && live.length === 1) select(tasks[0].id);
    else select('list');
    return true;
  }

  /** Always opens the `Tasks` drawer (matching `/tasks` in agy CLI & TUI even when empty). */
  function openList() {
    allowEmptyOpen = true;
    selected = 'list';
    loading = false;
    paint();
    if (!panel.open) panel.showModal();
    void refresh();
    return true;
  }

  statusButton.onclick = () => { open(); };
  allTasks.onclick = () => select('list');
  if (triggerTaskBtn) {
    triggerTaskBtn.onclick = () => {
      const task = background?.tasks?.find(t => t.id === selected);
      if (task && isSchedule(task) && isLive(task) && onTriggerTask) onTriggerTask(task.id);
    };
  }
  if (stopTaskBtn) {
    stopTaskBtn.onclick = () => {
      const task = background?.tasks?.find(t => t.id === selected);
      if (task && isLive(task) && onStopTask) onStopTask(task.id);
    };
  }
  if (removeTaskBtn) {
    removeTaskBtn.onclick = () => {
      const task = background?.tasks?.find(t => t.id === selected);
      if (!task || !onRemoveTask) return;
      allowEmptyOpen = true;
      selected = 'list';
      onRemoveTask(task.id);
      paint();
    };
  }
  if (inputForm && stdinField) {
    inputForm.onsubmit = (e) => {
      e.preventDefault();
      const task = background?.tasks?.find(t => t.id === selected);
      if (!task || isSchedule(task) || !isLive(task) || !onSendInput) return;
      const text = stdinField.value;
      if (!text) return;
      stdinField.value = '';
      onSendInput(task.id, text.endsWith('\n') ? text : text + '\n', false);
    };
  }
  if (eofBtn) {
    eofBtn.onclick = () => {
      const task = background?.tasks?.find(t => t.id === selected);
      if (!task || isSchedule(task) || !isLive(task) || !onSendInput) return;
      onSendInput(task.id, '', true);
    };
  }
  el('closeBg').onclick = () => panel.close();
  panel.onclose = () => {
    if (panel.open || !selected) return;
    clearSelection();
    void refresh(); // Stop the old stream from reading task output after dismissal.
  };

  function clearSelection() {
    selected = shownTask = null;
    loading = false;
    allowEmptyOpen = false;
    output.textContent = '';
    if (metaEl) {
      metaEl.hidden = true;
      metaEl.textContent = '';
    }
    if (promptBanner) {
      promptBanner.hidden = true;
      promptBanner.textContent = '';
    }
    if (inputForm) inputForm.hidden = true;
    if (stdinField) stdinField.value = '';
    if (triggerTaskBtn) triggerTaskBtn.hidden = true;
    if (stopTaskBtn) stopTaskBtn.hidden = true;
    if (removeTaskBtn) removeTaskBtn.hidden = true;
  }

  function renderStrip(bg) {
    if (!strip) return;
    const live = (bg?.tasks ?? []).filter(isLive);
    strip.hidden = live.length === 0;
    if (live.length === 0) {
      if (strip.replaceChildren) strip.replaceChildren();
      else strip.textContent = '';
      return;
    }
    const visible = live.slice(0, MAX_STRIP_ROWS);
    const overflow = live.length - visible.length;
    const nodes = [];
    for (const task of visible) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bg-strip-row';
      btn.dataset.id = task.id;
      btn.dataset.kind = task.kind ?? 'shell';
      if (task.tone) btn.dataset.tone = task.tone;
      if (task.isDaemon) btn.dataset.daemon = 'true';
      if (task.waitingForInput) btn.dataset.waiting = 'true';
      btn.onclick = () => select(task.id);

      const dot = document.createElement('span');
      dot.className = 'bg-strip-dot';
      dot.setAttribute('aria-hidden', 'true');
      dot.textContent = '●';

      const main = document.createElement('span');
      main.className = 'bg-strip-main';
      if (task.clock) {
        const clk = document.createElement('span');
        clk.className = 'bg-strip-clock';
        clk.textContent = task.clock + ' ';
        main.append(clk);
      }
      const title = document.createElement('span');
      title.className = 'bg-strip-title';
      title.textContent = task.title || 'Background task';
      main.append(title);

      const status = document.createElement('span');
      status.className = 'bg-strip-status';
      status.textContent = task.status ?? 'running';

      btn.append(dot, main, status);
      nodes.push(btn);
    }
    if (overflow > 0) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'bg-strip-more';
      more.textContent = `↓ ${overflow} more · View all tasks`;
      more.onclick = () => openList();
      nodes.push(more);
    }
    if (strip.replaceChildren) strip.replaceChildren(...nodes);
  }

  function render(bg) {
    background = bg;
    loading = false;
    const tasks = bg?.tasks ?? [];
    const liveCount = bg?.runningCount ?? tasks.filter(isLive).length;
    const totalCount = tasks.length;
    statusButton.hidden = !liveCount;
    const label = liveCount > 0 ? `${liveCount} task(s)` : '';
    if (statusButton.textContent !== label) {
      statusButton.textContent = label;
      statusButton.ariaLabel = liveCount > 0
        ? `Open background tasks: ${label} running`
        : '';
    }
    renderStrip(bg);
    if (!totalCount) {
      if (panel.open && allowEmptyOpen && bg !== null) {
        selected = 'list';
        paint();
      } else {
        clearSelection();
        if (panel.open) panel.close();
      }
    } else if (panel.open) {
      paint();
    }
  }

  function createTaskButton(task) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.id = task.id;
    button.dataset.kind = task.kind ?? 'shell';
    button.dataset.origin = task.origin === 'user' ? 'user' : 'agent';
    button.dataset.live = isLive(task) ? 'true' : 'false';
    if (task.isDaemon) button.dataset.daemon = 'true';
    if (task.waitingForInput) button.dataset.waiting = 'true';
    button.onclick = () => select(task.id);

    const tone = taskTone(task);
    const dot = document.createElement('span');
    dot.className = 'bg-row-dot';
    dot.dataset.tone = tone;
    dot.setAttribute('aria-hidden', 'true');
    dot.textContent = '●';

    const strong = document.createElement('strong');
    const titleText = task.clock && !(task.title || '').includes(task.clock)
      ? `${task.clock} ${task.title || 'Background task'}`
      : (task.title || 'Background task');
    strong.textContent = titleText;

    const small = document.createElement('small');
    small.className = 'bg-row-status';
    small.dataset.tone = tone;
    small.textContent = task.status || (isLive(task) ? 'running' : 'completed');

    button.append(dot, strong, small);
    return button;
  }

  function paint() {
    const tasks = background?.tasks ?? [];
    const task = tasks.find(t => t.id === selected);
    if (!task) selected = 'list';
    const data = task && !loading && background?.output?.id === task.id ? background.output : null;
    const liveTask = task ? isLive(task) : false;
    el('bgTitle').textContent = task ? 'Task Details' : 'Tasks';
    outputActivity.hidden = !task || !liveTask;
    outputActivity.toggleAttribute('data-running', connected && liveTask);
    const description = task ? [task.title, task.status].filter(Boolean).join(' · ') : '';
    if (subtitle.textContent !== description) subtitle.textContent = description;
    allTasks.hidden = !task;
    if (triggerTaskBtn) {
      triggerTaskBtn.hidden = !task || !liveTask || !isSchedule(task) || !onTriggerTask;
    }
    if (stopTaskBtn) {
      stopTaskBtn.hidden = !task || !liveTask || !onStopTask;
      stopTaskBtn.textContent = 'Kill Task';
    }
    if (removeTaskBtn) {
      removeTaskBtn.hidden = !task || !onRemoveTask;
    }
    if (promptBanner) {
      const prompt = task && liveTask ? task.waitingForInput : null;
      promptBanner.hidden = !prompt;
      promptBanner.textContent = prompt ? `Waiting for input: ${prompt}` : '';
    }
    if (inputForm) {
      const canSend = !!(task && liveTask && !isSchedule(task) && onSendInput);
      inputForm.hidden = !canSend;
      inputForm.toggleAttribute?.('data-waiting', !!(canSend && task.waitingForInput));
    }
    if (metaEl) {
      const meta = task && data?.meta?.length
        ? data.meta
        : task
          ? [
              `Command: ${task.title || ''}`,
              `Status:  ● ${task.status || (liveTask ? 'running' : 'completed')}`,
              `Type:    ${task.origin === 'user' ? 'User' : 'Agent'}`,
              ...(task.startedAt ? [`Started: ${task.startedAt}`] : []),
            ]
          : [];
      metaEl.hidden = meta.length === 0;
      metaEl.textContent = meta.join('\n');
    }
    output.hidden = !task;
    list.hidden = !!task;
    if (task) {
      const follow = shownTask !== task.id || output.scrollHeight - output.scrollTop - output.clientHeight < 32;
      shownTask = task.id;
      const text = data
        ? (data.outputText ?? data.text ?? '(no output)')
        : (loading ? connected ? 'Loading task output…' : 'Reconnecting to load task output…' : 'No task output available yet.');
      if (output.textContent !== text) output.textContent = text;
      if (follow) output.scrollTop = output.scrollHeight;
    } else {
      shownTask = null;
      const nodes = [];
      if (tasks.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'bg-empty';
        empty.textContent = EMPTY_MESSAGE;
        nodes.push(empty);
      } else {
        const userTasks = tasks.filter(t => t.origin === 'user');
        const agentTasks = tasks.filter(t => t.origin !== 'user');
        const addGroup = (label, groupTasks) => {
          if (!groupTasks.length) return;
          const heading = document.createElement('div');
          heading.className = 'bg-group-head';
          heading.textContent = label;
          nodes.push(heading);
          for (const item of groupTasks) nodes.push(createTaskButton(item));
        };
        addGroup('User Backgrounded', userTasks);
        addGroup('Agent Backgrounded', agentTasks);
      }
      if (list.replaceChildren) {
        list.replaceChildren(...nodes);
      } else {
        for (const b of Array.from(list.children ?? [])) b.remove?.();
        for (const n of nodes) list.append?.(n);
      }
    }
  }

  return {
    render, setConnected, open, openList,
    get selected() {
      return panel.open ? selected : null;
    },
  };
}
