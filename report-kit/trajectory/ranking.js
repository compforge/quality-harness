// Display only. The domain supplies all scores, group membership and error codes.
function rkRankOrder(a, b, descending) {
  const left = a.score?.value, right = b.score?.value;
  if (left == null || right == null) return Number(left == null) - Number(right == null);
  return descending ? right - left : left - right;
}

function rkPoints(score) {
  return score?.value == null ? '—' : score.value.toFixed(1);
}

function rkBreakdown(panel, score, el, stepLink) {
  if (!score) return;
  const section = el('div', null, 'rr-breakdown');
  section.append(el('b', score.label + '  ' + rkPoints(score)));
  for (const part of score.parts) {
    const box = el('div', null, 'rr-part');
    const line = el('div', null, 'rr-line');
    line.append(el('b', part.label), el('small', part.value == null ? '未计入' : '权重 ' + part.weight), el('b', rkPoints(part)));
    box.append(line);
    if (part.value != null) {
      const bar = el('div', null, 'rr-bar');
      const fill = el('div');
      fill.style.width = part.value + '%';
      bar.append(fill);
      box.append(bar);
    }
    if (part.detail) box.append(el('small', part.detail));
    const evidence = (item, prefix) => {
      if (prefix) box.append(el('small', item.label + ' · ' + rkPoints(item) + '  ' + item.detail));
      if (stepLink && item.step_ids.length) {
        const steps = el('div');
        for (const id of item.step_ids) steps.append(stepLink(id));
        if (item.step_ids.length > 6) {
          const more = el('details');
          more.append(el('summary','查看 ' + item.step_ids.length + ' 个证据步骤'), steps);
          box.append(more);
        } else box.append(steps);
      }
    };
    evidence(part, false);
    if (stepLink) for (const item of part.parts) evidence(item, true);
    section.append(box);
  }
  panel.append(section);
}

function rkRanking(rows, ranking, original, el, link, choice) {
  const root = el('div', null, 'rr');
  const paths = new Map(rows.map(row => [row.trajectory_id, row]));
  const all = rows.map(row => row.rank);
  const success = all.filter(t => t.outcome === 'success');
  const failures = all.filter(t => t.outcome === 'failure');
  const other = all.filter(t => t.outcome === 'other');
  const tabs = [
    ['success', '成功轨迹', success], ['jobs', '业务 Job', ranking.jobs],
    ['failure', '失败归类', failures], ['other', '其他状态', other],
    ['all', '全部记录', all], ['report', '分析报告', null]
  ];
  const button = (text, click, cls) => {
    const b = el('button', text, cls);
    b.onclick = click;
    return b;
  };
  const header = el('header');
  const identity = el('div');
  identity.append(el('div', 'TRAJECTORY   /   REVIEW', 'rr-brand'), el('h1', ranking.title));
  const rules = el('details', null, 'rr-rules');
  rules.append(el('summary', '评分规则  ·  ' + ranking.policy), el('p', ranking.description));
  header.append(identity, el('div', rows.length + ' 条轨迹   /   ' + ranking.jobs.length + ' 个 Job', 'rr-meta'));
  const nav = el('nav');
  const pane = el('div');
  root.append(header, nav, pane);
  const search = el('input');
  search.type = 'search';
  search.placeholder = '搜索请求、ID 或错误码';
  search.setAttribute('aria-label', search.placeholder);
  const scope = choice('范围', [['', '全部场景'], ...[...new Set(all.map(t => t.scope))].sort().map(v => [v,v])]);
  const order = choice('分数排序', [['asc','分数从低到高'],['desc','分数从高到低']]);
  const coverage = choice('分项覆盖', [['','全部覆盖度'],['full','分项齐全'],['partial','缺少分项']]);
  const group = choice('Job 范围', [['','全部 Job'],['multi','仅多轨迹 Job']]);
  const report = el('iframe');
  report.setAttribute('sandbox','allow-scripts');
  report.title = '分析报告';
  const layout = el('div', null, 'rr-layout');
  const main = el('div', null, 'rr-main');
  const detail = el('aside', null, 'rr-detail');
  const grid = el('div', null, 'rr-table');
  const tools = el('div', null, 'rr-tools');
  const summary = el('div', null, 'rr-line rr-summary');
  const filters = el('div', null, 'rr-filters');
  main.append(tools, summary, filters, grid);
  layout.append(main, detail);
  let active, selectedFilter = '';
  const idOf = item => item.job_id ?? item.trajectory_id;
  function inspect(item) {
    detail.replaceChildren(el('div', item.scope + '   /   ' + (item.members ? 'JOB' : item.status), 'rr-brand'),
      el('h2', item.title), el('small', idOf(item)));
    if (item.members) {
      rkBreakdown(detail, item.score, el);
      detail.append(el('h3', '关联轨迹 · ' + item.members.length));
      for (const id of item.members) {
        const row = paths.get(id);
        const weight = item.score.parts[0]?.parts.find(p => p.label === id)?.weight;
        const anchor = link('', row);
        anchor.append(el('span',row.rank.title));
        anchor.className = 'rr-member';
        anchor.append(el('small', [row.rank.status, row.rank.error_code, rkPoints(row.rank.score),
          weight ? '权重 ' + weight : ''].filter(Boolean).join('  ·  ')));
        detail.append(anchor);
      }
    } else {
      const row = paths.get(item.trajectory_id);
      const open = link('查看轨迹与步骤  →', row);
      open.className = 'rr-open';
      detail.append(open);
      if (item.error_code) detail.append(el('h3',item.error_code), el('pre',item.error_message || '未记录错误详情'));
      rkBreakdown(detail, item.score, el, step => link('#' + step, row, step));
      if (item.score && item.score.value == null) detail.append(el('small','证据不足，未评分'));
      detail.append(el('h3', '执行记录'), el('small', row.steps.length + ' 步  ·  ' + row.summary.tools + ' 次工具执行'),
        el('small', 'Session  ' + (row.session_id || '—')));
    }
  }
  function draw() {
    const jobs = active === 'jobs', failed = active === 'failure', rated = jobs || active === 'success';
    const data = tabs.find(tab => tab[0] === active)[2];
    const query = search.value.trim().toLowerCase();
    let visible = data.filter(item => {
      if (scope.value && item.scope !== scope.value) return false;
      if (active === 'success' && coverage.value) {
        const full = item.score?.value != null && item.score.parts.every(p => p.value != null);
        if (full !== (coverage.value === 'full')) return false;
      }
      if (jobs && group.value && item.members.length < 2) return false;
      return [item.title, idOf(item), item.error_code, item.status, paths.get(item.trajectory_id)?.session_id,
        ...(item.members || [])].join(' ').toLowerCase().includes(query);
    });
    filters.replaceChildren();
    let buckets = [];
    if (rated) {
      const scored = visible.filter(t => t.score?.value != null);
      const mean = scored.length ? (scored.reduce((n,t) => n+t.score.value,0)/scored.length).toFixed(1) : '—';
      summary.replaceChildren(el('b','已评分 ' + scored.length + ' / ' + visible.length), el('small','平均分 ' + mean),
        el('small', '缺项不计分，满分仅代表未见扣分项'));
      buckets = [['低于 60', v => v != null && v < 60], ['60 – 79', v => v >= 60 && v < 80],
        ['80 – 89', v => v >= 80 && v < 90], ['90 – 100', v => v >= 90], ['未评分', v => v == null]]
        .map(([label, test]) => [label, item => test(item.score?.value)]);
      visible.sort((a,b) => rkRankOrder(a,b,order.value === 'desc'));
    } else {
      const key = item => failed ? item.error_code : item.status;
      const counts = new Map();
      for (const item of visible) counts.set(key(item), (counts.get(key(item)) || 0) + 1);
      summary.replaceChildren(el('b', visible.length + ' 条轨迹'),el('small',failed ? '按错误码归类，不参与评分' : '停止、等待或未完结的轨迹不评分'));
      buckets = [...counts.keys()].sort((a,b)=>counts.get(b)-counts.get(a)).map(k => [k, item => key(item) === k]);
      visible.sort((a,b)=>key(a).localeCompare(key(b)));
    }
    const selected = buckets.find(([label]) => label === selectedFilter);
    for (const [label, match] of [['全部',()=>true], ...buckets]) {
      const on = selected ? label === selectedFilter : label === '全部';
      const chip = button(label + '  ·  ' + visible.filter(match).length, () => {
        selectedFilter = label === '全部' ? '' : label;
        draw();
      });
      chip.setAttribute('aria-pressed',String(on));
      filters.append(chip);
    }
    if (selected) visible = visible.filter(selected[1]);
    const table = el('table');
    const head = table.createTHead().insertRow();
    for (const title of [rated ? '分数' : failed ? '错误码' : '状态','场景',jobs?'业务请求':'请求 / 轨迹 ID',
      jobs ? '轨迹数' : rated ? '分项覆盖' : '步骤']) head.append(el('th', title));
    const body = table.createTBody();
    grid.replaceChildren(table);
    detail.replaceChildren(el('small','没有匹配记录，尝试切换筛选条件。'));
    let picked;
    for (const item of visible) {
      const tr = body.insertRow();
      const select = () => {
        if (picked) picked.removeAttribute('aria-selected');
        picked = tr;
        tr.setAttribute('aria-selected','true');
        inspect(item);
      };
      tr.onclick = select;
      const first = tr.insertCell();
      if (rated) {
        const score = item.score?.value;
        first.append(el('b',rkPoints(item.score), score == null ? '' : score < 60 ? 'rr-low' : score < 90 ? 'rr-mid' : 'rr-high'));
      } else first.textContent = item.error_code || item.status;
      tr.insertCell().append(el('span',item.scope,'rr-tag'));
      const label = tr.insertCell();
      const title = button(item.title, null, 'rr-title');
      title.title = item.title;
      label.append(title, el('small',idOf(item)));
      const end = tr.insertCell();
      if (jobs) {
        end.textContent = item.members.length;
        const failures = item.members.filter(id => paths.get(id).rank.outcome === 'failure').length;
        if (failures) end.append(el('small',failures + ' 失败','rr-low'));
      }
      else if (rated) {
        const parts = item.score?.parts || [];
        end.textContent = parts.length ? parts.filter(p=>p.value!=null).length+' / '+parts.length : '—';
      }
      else end.textContent = paths.get(item.trajectory_id).steps.length;
      if (!picked) select();
    }
    if (!picked) grid.append(el('p','没有匹配记录'));
  }
  function changeTab(key) {
    active = key;
    for (const b of nav.children) b.setAttribute('aria-pressed', String(b.dataset.key === key));
    selectedFilter = '';
    search.value = '';
    scope.value = coverage.value = group.value = '';
    if (key === 'report') {
      pane.replaceChildren(report);
      report.srcdoc = ranking.report;
    } else if (key === 'all') pane.replaceChildren(original);
    else {
      pane.replaceChildren(rules,layout);
      tools.replaceChildren(search,scope);
      if (key === 'jobs') tools.append(group);
      if (key === 'success') tools.append(coverage);
      if (key === 'success' || key === 'jobs') tools.append(order);
      draw();
    }
  }
  for (const [key,name,data] of tabs) {
    const b = button(name,()=>changeTab(key));
    if (data) b.append(el('span',data.length));
    b.dataset.key = key;
    nav.append(b);
  }
  search.oninput = scope.onchange = coverage.onchange = group.onchange = () => { selectedFilter=''; draw(); };
  order.onchange = draw;
  changeTab(success.length ? 'success' : failures.length ? 'failure' : 'other');
  return root;
}
