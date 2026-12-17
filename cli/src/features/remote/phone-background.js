// The phone only chooses which TUI view to inspect. The owning terminal
// resolves the task, formats status/output and restricts it to its session.
const MAX_STRIP_ROWS = 5;

export function backgroundPanel(document, refresh, onStopTask, onSendInput, onTriggerTask) {
  const el = (id) => document.getElementById(id),
    panel = el('bgPanel'), statusButton = el('bgStatus'),
    strip = el('bgStrip'),
    output = el('bgOutput'), subtitle = el('bgSubtitle'), outputActivity = el('bgOutputActivity'),
    metaEl = el('bgMeta'), triggerTaskBtn = el('triggerTask'), stopTaskBtn = el('stopTask'),
    promptBanner = el('bgPromptBanner'),
    inputForm = el('bgInputForm'), stdinField = el('bgStdin'), eofBtn = el('bgSendEof'),
    list = el('bgTasks'), allTasks = el('allTasks');
  let selected = null, background = null, connected = false, loading = false, shownTask = null;

  const isLive = (task) => task.live !== false;
  const isSchedule = (task) => task?.kind === 'timer' || task?.kind === 'cron';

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
    const live = tasks.filter(isLive);
    if (tasks.length === 1 && live.length === 1) select(tasks[0].id);
    else select('list');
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
      more.onclick = () => select('list');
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
    statusButton.hidden = !totalCount;
    const label = liveCount > 0
      ? `${liveCount} ${liveCount === 1 ? 'task' : 'tasks'}`
      : totalCount > 0
        ? `${totalCount} recent`
        : '';
    if (statusButton.textContent !== label) {
      statusButton.textContent = label;
      statusButton.ariaLabel = liveCount > 0
        ? `Open background tasks: ${label} running`
        : totalCount > 0
          ? `Open background tasks: ${label}`
          : '';
    }
    renderStrip(bg);
    if (!totalCount) {
      clearSelection();
      if (panel.open) panel.close();
    } else if (panel.open) {
      paint();
    }
  }

  function createTaskButton(task) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.id = task.id;
    button.dataset.kind = task.kind ?? 'shell';
    button.dataset.live = isLive(task) ? 'true' : 'false';
    if (task.isDaemon) button.dataset.daemon = 'true';
    if (task.waitingForInput) button.dataset.waiting = 'true';
    button.onclick = () => select(task.id);

    const strong = document.createElement('strong');
    const titleText = task.clock && !(task.title || '').includes(task.clock)
      ? `${task.clock} ${task.title || 'Background task'}`
      : (task.title || 'Background task');
    strong.textContent = titleText;

    let marker;
    if (isLive(task)) {
      marker = document.createElement('evot-activity');
      marker.toggleAttribute('data-running', connected);
      marker.setAttribute('aria-hidden', 'true');
    } else {
      marker = document.createElement('span');
      marker.className = 'bg-row-mark';
      marker.setAttribute('aria-hidden', 'true');
      const st = (task.status ?? '').toLowerCase();
      marker.textContent = st.includes('fail') ? '✗' : st.includes('stop') || st.includes('cancel') ? '■' : '✓';
    }

    const small = document.createElement('small');
    small.textContent = [task.status, task.activity, task.detail].filter(Boolean).join(' · ');

    button.append(strong, marker, small);
    return button;
  }

  function paint() {
    const tasks = background.tasks;
    const task = tasks.find(t => t.id === selected);
    if (!task) selected = 'list';
    const data = task && !loading && background.output?.id === task.id ? background.output : null;
    const liveTask = task ? isLive(task) : false;
    el('bgTitle').textContent = task
      ? (task.kind === 'timer' ? 'Scheduled timer' : task.kind === 'cron' ? 'Scheduled cron' : task.isDaemon ? 'Daemon task' : 'Background task')
      : 'Tasks';
    outputActivity.hidden = !task || !liveTask;
    outputActivity.toggleAttribute('data-running', connected && liveTask);
    const description = task ? [task.title, task.status].filter(Boolean).join(' · ') : background.subtitle ?? '';
    if (subtitle.textContent !== description) subtitle.textContent = description;
    allTasks.hidden = !task || tasks.length < 2;
    if (triggerTaskBtn) {
      triggerTaskBtn.hidden = !task || !liveTask || !isSchedule(task) || !onTriggerTask;
    }
    if (stopTaskBtn) {
      stopTaskBtn.hidden = !task || !liveTask || !onStopTask;
      stopTaskBtn.textContent = task?.kind === 'cron' ? 'Cancel cron' : task?.kind === 'timer' ? 'Cancel timer' : 'Stop';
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
      const meta = task && data?.meta?.length ? data.meta : [];
      metaEl.hidden = meta.length === 0;
      metaEl.textContent = meta.join(' · ');
    }
    output.hidden = !task;
    list.hidden = !!task;
    if (task) {
      const follow = shownTask !== task.id || output.scrollHeight - output.scrollTop - output.clientHeight < 32;
      shownTask = task.id;
      const text = data?.text ?? (loading ? connected ? 'Loading task output…' : 'Reconnecting to load task output…' : 'No task output available yet.');
      if (output.textContent !== text) output.textContent = text;
      if (follow) output.scrollTop = output.scrollHeight;
    } else {
      shownTask = null;
      const liveTasks = tasks.filter(isLive);
      const recentTasks = tasks.filter(t => !isLive(t));
      const nodes = [];
      const addHeader = (label, count) => {
        const heading = document.createElement('div');
        heading.className = 'bg-group-head';
        heading.textContent = `${label} (${count})`;
        nodes.push(heading);
      };
      if (liveTasks.length > 0 && recentTasks.length > 0) addHeader('Running', liveTasks.length);
      for (const item of liveTasks) nodes.push(createTaskButton(item));
      if (recentTasks.length > 0) {
        addHeader('Recent', recentTasks.length);
        for (const item of recentTasks) nodes.push(createTaskButton(item));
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
    render, setConnected, open,
    get selected() {
      return panel.open ? selected : null;
    },
  };
}
