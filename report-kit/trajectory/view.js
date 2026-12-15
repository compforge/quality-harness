// A file scopes ATIF IDs. Two daily recordings can reuse both a path and a step ID.
function rkTrajectory(root, {rows, skipped = [], ranking}) {
  root.classList.add('rk-trajectory');
  const format = new Intl.NumberFormat('en-US', {maximumFractionDigits: 3});
  const number = value => Number.isFinite(value) ? format.format(value) : '—';
  const duration = value => Number.isFinite(value) ? number(value) + ' ms' : '—';

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function link(label, row, step, action) {
    const anchor = element('a', label);
    const params = new URLSearchParams({file: row.file, trajectory: row.trajectory_id});
    if (step != null) params.set('step', step);
    if (action != null) params.set('action', action);
    anchor.href = '#' + params;
    return anchor;
  }

  function field(parent, label, value) {
    if (value == null) return;
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    parent.append(element('h3', label), element('pre', text));
  }

  function raw(parent, label, value) {
    const details = element('details');
    details.append(element('summary', label), element('pre', JSON.stringify(value, null, 2)));
    parent.append(details);
  }

  function textParts(parts) {
    return (parts || []).filter(part => part.type === 'text').map(part => part.text).join('\n');
  }

  function choice(label, options) {
    const select = element('select');
    select.setAttribute('aria-label', label);
    for (const [value, title] of options) select.add(new Option(title, value));
    return select;
  }

  const list = element('section');
  const heading = element('div', null, 'rk-toolbar');
  const count = element('strong');
  count.setAttribute('aria-live', 'polite');
  const search = element('input');
  search.type = 'search';
  search.placeholder = 'Search ID, agent, model or status';
  search.setAttribute('aria-label', search.placeholder);
  const files = choice(ranking ? 'Session' : 'Source', [['', ranking ? 'All sessions' : 'All files']]);
  for (const name of new Set(rows.map(row => row.file))) files.add(new Option(name, name));
  const sort = choice('Order', [
    ['start', 'Latest first'], ['duration', 'Longest first'],
    ['input', 'Most input tokens'], ['output', 'Most output tokens']
  ]);
  heading.append(count, search, files, sort);
  list.append(heading);
  if (skipped.length) raw(list, 'Skipped files (' + skipped.length + ')', skipped);
  const scroll = element('div', null, 'rk-scroll');
  const table = element('table');
  const header = table.createTHead().insertRow();
  for (const title of [ranking ? 'Trajectory / Session' : 'Trajectory / File', 'Agent / Model', 'Status', 'Start', 'Duration',
    'Input', 'Cache read', 'Output', 'LLM', 'Tools']) header.append(element('th', title));
  const body = table.createTBody();
  scroll.append(table);
  list.append(scroll, element('p',
    'Token counts use recorded path totals or available model usage. Cache reads are part of input. ' +
    'Tools count observed executions. A dash marks missing evidence.', 'rk-note'));

  function updateList() {
    const query = search.value.trim().toLowerCase();
    const visible = rows.filter(row => {
      const agent = row.trajectory.agent;
      const values = [row.trajectory_id, row.session_id, agent.name, agent.model?.name, row.summary.status];
      return (!files.value || row.file === files.value) && values.join(' ').toLowerCase().includes(query);
    });
    const rank = row => {
      const value = sort.value === 'start' ? Date.parse(row.trajectory.start_time) : row.summary[sort.value];
      return Number.isFinite(value) ? value : -Infinity;
    };
    visible.sort((a, b) => rank(b) - rank(a));
    count.textContent = visible.length + ' / ' + rows.length + ' trajectories';
    body.replaceChildren();
    for (const row of visible) {
      const tr = body.insertRow();
      const {trajectory, summary} = row;
      tr.insertCell().append(link(row.trajectory_id, row), element('small', row.file));
      tr.insertCell().append(element('span', trajectory.agent.name), element('small', trajectory.agent.model?.name));
      tr.insertCell().append(element('span', summary.status || 'unknown', 'rk-status'));
      tr.insertCell().textContent = trajectory.start_time || '—';
      tr.insertCell().textContent = duration(summary.duration);
      for (const key of ['input', 'cache', 'output', 'models', 'tools']) {
        tr.insertCell().textContent = number(summary[key]);
      }
    }
  }
  search.oninput = files.onchange = sort.onchange = updateList;
  updateList();

  function inspect(panel, step, action) {
    if (action) {
      panel.append(element('h2', action.name), element('small', action.action_id));
      field(panel, 'Arguments', action.arguments);
      field(panel, 'Output', textParts(action.output) || action.output || 'No output recorded');
      field(panel, 'Error', action.error ?? (action.errored ? 'Action failed' : null));
      field(panel, 'Approval', action.approval);
      raw(panel, 'Action record', action);
      return;
    }
    panel.append(element('h2', 'Step ' + step.step_id + ' · ' + step.source));
    const request = step.extensions?.['org.compforge.agent-ledger']?.request
      ?? step.extensions?.['org.compforge.quality-harness']?.input_messages;
    if (request || step.source === 'agent') field(panel, 'Model request', request ?? 'Not recorded');
    field(panel, 'Content', textParts(step.content) || step.content);
    field(panel, 'Usage', step.metrics);
    field(panel, 'Compaction', step.compaction);
    field(panel, 'Error', step.error);
    raw(panel, 'Step record', step);
  }

  function showPath(row, params) {
    const {trajectory, summary, steps} = row;
    const title = element('div', null, 'rk-toolbar');
    title.append(element('strong', row.trajectory_id), element('span', summary.status || 'unknown', 'rk-status'),
      element('span', duration(summary.duration)), element('span', 'Input ' + number(summary.input)),
      element('span', 'Output ' + number(summary.output)));
    const layout = element('div', null, 'rk-layout');
    const related = element('aside');
    if (row.rank) rkBreakdown(related, row.rank.score, element, id => link('#' + id, row, id));
    if (row.rank?.error_code) field(related, row.rank.error_code, row.rank.error_message);
    if (!ranking) related.append(element('h3', 'Source'), element('p', row.file));
    related.append(
      element('h3', 'Session'), element('p', row.session_id || 'Unassigned'));
    const siblings = rows.filter(other => other.file === row.file);
    const parent = siblings.find(other => other.trajectory_id === trajectory.parent_trajectory_id);
    if (parent) {
      related.append(element('h3', trajectory.parent_reason || 'Parent'),
        link('↰ ' + parent.trajectory_id, parent, trajectory.parent_step_id || undefined));
    }
    if (trajectory.parent_steps_excluded) related.append(element('small', 'Shared prefix omitted'));
    const children = siblings.filter(other => other.trajectory.parent_trajectory_id === row.trajectory_id);
    if (children.length) related.append(element('h3', 'Branches'));
    for (const child of children) {
      const reason = child.trajectory.parent_reason || 'Branch';
      related.append(link(reason + ' · ' + child.trajectory_id, child));
    }
    raw(related, 'Trajectory record', trajectory);

    const timeline = element('section', null, 'rk-steps');
    const panel = element('section', null, 'rk-inspector');
    layout.append(related, timeline, panel);
    root.append(title, layout);
    const stepId = params.get('step') ?? String(steps[0]?.step_id);
    const actionId = params.get('action');
    let selected;
    for (const step of steps) {
      const active = String(step.step_id) === stepId;
      const item = link('#' + step.step_id + ' · ' + step.source, row, step.step_id);
      const message = textParts(step.content);
      if (message) item.append(element('p', message.slice(0, 180)));
      if (step.stop_reason) item.append(element('small', step.stop_reason));
      if (step.original_trajectory_id) item.append(element('small', 'Copied from ' + step.original_trajectory_id));
      timeline.append(item);
      if (active && actionId === null) {
        selected = item;
        inspect(panel, step);
      }
      for (const action of step.actions || []) {
        const call = link('↳ ' + action.name, row, step.step_id, action.action_id);
        call.className = 'rk-action';
        const label = action.error || action.errored ? 'Error' : action.output ? 'Output recorded' : 'No output recorded';
        call.append(element('small', label));
        timeline.append(call);
        if (active && action.action_id === actionId) {
          selected = call;
          inspect(panel, step, action);
        }
      }
    }
    if (selected) {
      selected.setAttribute('aria-current', 'true');
      selected.scrollIntoView({block: 'nearest'});
    } else {
      panel.textContent = steps.length ? 'Referenced step or action unavailable.' : 'No steps recorded.';
    }
  }

  const home = ranking ? rkRanking(rows, ranking, list, element, link, choice) : list;

  function navigate() {
    const params = new URLSearchParams(location.hash.slice(1));
    root.replaceChildren();
    if (!params.has('trajectory')) {
      root.append(home);
      return;
    }
    const back = element('a', ranking ? '← 返回分析' : '← All trajectories');
    back.href = '#';
    root.append(back);
    const row = rows.find(item => item.file === params.get('file') && item.trajectory_id === params.get('trajectory'));
    if (row) showPath(row, params);
    else root.append(element('p', 'Referenced trajectory unavailable.'));
  }
  window.addEventListener('hashchange', navigate);
  navigate();
}

