'use strict';

const VIEW_NAMES = ['overview','tasks','agents','content','approvals','council','calendar','projects','memory','docs','people','office','team','system','radar','factory','pipeline','feedback'];

const state = {
  currentView: 'overview',
  taskFilter: 'all',
  tasks: [],
  sessions: [],
  monitor: null,
  cron: null,
  memories: [],
  docs: [],
  projects: [],
  projectSort: localStorage.getItem('mc-project-sort') || 'recent',
};

function el(id) { return document.getElementById(id); }
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtMoney(value, currency = 'USD') {
  const amount = Number(value || 0);
  if (!Number.isFinite(amount)) return '—';
  return new Intl.NumberFormat(currency === 'IDR' ? 'id-ID' : 'en-US', {
    style: 'currency', currency, maximumFractionDigits: currency === 'IDR' ? 0 : 2,
  }).format(amount);
}
function timeAgo(value) {
  if (!value) return '—';
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return '—';
  const diff = Math.max(0, Date.now() - ms);
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}
function timeFromNow(ms) {
  const value = Number(ms || 0);
  if (!Number.isFinite(value) || value <= 0) return '—';
  const diff = value - Date.now();
  if (diff <= 0) return 'due now';
  const min = Math.floor(diff / 60000);
  if (min < 60) return `in ${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `in ${hr}h`;
  return `in ${Math.floor(hr / 24)}d`;
}
function routePill(route) {
  return route?.isFallbackActive ? 'FALLBACK' : 'PRIMARY';
}
function routePillClass(route) {
  return route?.isFallbackActive ? 'status-pill warn' : 'status-pill ok';
}
function showToast(msg, type = 'error') {
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.textContent = msg;
  document.body.appendChild(toast);
  setTimeout(() => toast.remove(), 4000);
}

function isAuditMode() {
  return localStorage.getItem('mc-audit-mode') === '1';
}

function updateAuditModeUi() {
  const on = isAuditMode();
  document.body.classList.toggle('audit-mode', on);
  const btn = el('audit-mode-btn');
  if (btn) {
    btn.textContent = `Audit Mode: ${on ? 'On' : 'Off'}`;
    btn.classList.toggle('audit-active', on);
  }
  document.querySelectorAll('[data-write-action], #new-task-btn, #new-person-btn, #new-feedback-btn, .reader-edit, .reader-save').forEach(node => {
    node.disabled = on;
    node.title = on ? 'Audit Mode is on: write actions are disabled in this browser.' : '';
  });
}

function requireWriteAllowed(action = 'write action') {
  if (!isAuditMode()) return true;
  showToast(`Audit Mode is on — ${action} blocked`, 'error');
  return false;
}

function setView(view) {
  state.currentView = view;
  document.querySelectorAll('.nav-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.view === view));
  document.querySelectorAll('.view').forEach(node => node.classList.toggle('active', node.id === `view-${view}`));
  el('view-title').textContent = view.charAt(0).toUpperCase() + view.slice(1);

  if (view !== 'office' && window.officeRefreshInterval) {
    clearInterval(window.officeRefreshInterval);
    window.officeRefreshInterval = null;
  }

  updateAuditModeUi();

  if (view === 'tasks') {
    if (!window.sessionPollInterval) {
      window.sessionPollInterval = setInterval(loadSessionActivity, 15000);
    }
  } else {
    if (window.sessionPollInterval) {
      clearInterval(window.sessionPollInterval);
      window.sessionPollInterval = null;
    }
  }
}

async function loadOverview() {
  let data;
  try {
    const res = await fetch('/api/monitor/overview', { credentials: 'include' });
    if (!res.ok) throw new Error(`Overview API error: ${res.status}`);
    data = await res.json();
  } catch (err) {
    showToast(`Overview failed to load: ${err.message}`);
    el('refresh-status').textContent = `Error: ${err.message}`;
    return;
  }
  state.monitor = data;

  const or = data.openrouter || {};
  el('or-balance').textContent = Number.isFinite(or.creditBalance) ? fmtMoney(or.creditBalance, 'USD') : '—';
  el('or-detail').textContent = Number.isFinite(or.totalCredits)
    ? `${fmtMoney(or.totalUsage, 'USD')} used of ${fmtMoney(or.totalCredits, 'USD')}`
    : (or.error || or.keyError || or.creditsError || 'No credit data');

  const billing = data.billing || {};
  el('billing-total').textContent = billing.status === 'ok' ? fmtMoney(billing.totalCost, billing.currency || 'USD') : '—';
  el('billing-detail').textContent = billing.status === 'ok'
    ? `${billing.currency || 'USD'} month-to-date`
    : billing.status === 'pending'
      ? 'Waiting for export data'
      : (billing.error || 'Billing unavailable');
  el('billing-period').textContent = billing.startOfMonth || '—';
  el('billing-breakdown').innerHTML = (billing.breakdown || []).slice(0, 10).map(item => `
    <div class="stack-item compact">
      <div>
        <div class="item-title">${escapeHtml(item.service)}</div>
        <div class="item-sub">${escapeHtml(item.sku)}</div>
      </div>
      <div class="item-right">${fmtMoney(item.cost, billing.currency || 'USD')}</div>
    </div>
  `).join('') || '<div class="empty">No billing rows yet.</div>';

  const monitor = data.monitor || {};
  renderRoute('main', monitor.main);
  renderRoute('automation', monitor.automation);

  const quotaSummary = monitor.quota || {};
  const quotaEvents = monitor.recentQuotaEvents || [];
  el('quota-summary').textContent = `Claude: ${quotaSummary.claude?.status || '—'} · Codex: ${quotaSummary.codex?.status || '—'}`;
  el('quota-events').innerHTML = quotaEvents.map(item => `
    <div class="stack-item">
      <div>
        <div class="item-title">${escapeHtml(item.provider)} · ${escapeHtml(item.model || 'unknown')}</div>
        <div class="item-sub">${escapeHtml(item.preview || '')}</div>
      </div>
      <div class="item-right subtle">${timeAgo(item.time)}</div>
    </div>
  `).join('') || '<div class="empty">No recent Claude/Codex quota events.</div>';

  el('switch-events').innerHTML = (monitor.recentSwitches || []).map(item => `
    <div class="stack-item">
      <div>
        <div class="item-title">${escapeHtml(item.requested)} → ${escapeHtml(item.active)}</div>
        <div class="item-sub">${escapeHtml(item.reason || 'fallback')}</div>
      </div>
      <div class="item-right subtle">${timeAgo(item.time)}</div>
    </div>
  `).join('') || '<div class="empty">No recent model switching detected.</div>';

  el('alerts-state').textContent = data.alerts?.enabled ? 'ENABLED' : 'OFF';
  el('alerts-detail').textContent = data.alerts?.enabled
    ? 'focused alerts: quota + switching'
    : 'Telegram alert scheduler disabled';

  // Load system health
  try {
    const healthRes = await fetch('/api/system-health', { credentials: 'include' });
    const health = await healthRes.json();
    renderSystemHealth(health);
  } catch (e) {
    el('system-health').innerHTML = '<div class="empty">Could not load system health</div>';
    el('pc-metrics').innerHTML = '<div class="empty">Could not load PC metrics</div>';
    el('agent-status').innerHTML = '<div class="empty">Could not load agent status</div>';
  }

  el('refresh-status').textContent = `Updated ${timeAgo(data.updatedAt)}`;
}

function formatCpuUsage(cpuUsage) {
  return Number.isFinite(cpuUsage?.percent) ? `${cpuUsage.percent}%` : '—';
}

function cpuUsageDetail(cpuUsage) {
  if (!cpuUsage || typeof cpuUsage !== 'object') return 'Host CPU time sample';
  const source = cpuUsage.source || 'host-cpu-time';
  const windowSec = cpuUsage.sampleWindowMs ? `${Math.round(cpuUsage.sampleWindowMs / 1000)}s sample` : 'sample';
  const updated = cpuUsage.updatedAt ? ` · ${timeAgo(cpuUsage.updatedAt)}` : '';
  return `${source} · ${windowSec}${updated}`;
}

function formatCpuTemp(cpuTemp) {
  if (cpuTemp && typeof cpuTemp === 'object') {
    if (Number.isFinite(cpuTemp.celsius)) return `${cpuTemp.celsius}°C`;
    return cpuTemp.error || '—';
  }
  return Number.isFinite(cpuTemp) ? `${cpuTemp}°C` : '—';
}

function cpuTempDetail(cpuTemp) {
  if (!cpuTemp || typeof cpuTemp !== 'object') return 'Intel coretemp Package id 0';
  const label = cpuTemp.label || 'Package id 0';
  const source = cpuTemp.source || 'coretemp-pkg';
  const updated = cpuTemp.updatedAt ? ` · ${timeAgo(cpuTemp.updatedAt)}` : '';
  return `${source} · ${label}${updated}`;
}

function renderSystemHealth(health) {
  const pc = health.pc || {};
  const agents = health.agents || {};
  const system = health.system || {};

  // System Health
  el('system-health').innerHTML = `
    <div class="kv-row"><span>Data Freshness</span><strong>${agents.minutesSinceActive ? `${agents.minutesSinceActive} min ago` : '—'}</strong></div>
    <div class="kv-row"><span>Errors (last 1h)</span><strong>${system.errorRateLastHour || 0}</strong></div>
  `;

  // PC Metrics
  const ramPercent = pc.ram?.percent || 0;
  const diskPercent = pc.disk?.percent || 0;
  const cpuUsagePercent = pc.cpuUsage?.percent ?? null;
  const ramStatus = ramPercent > 90 ? 'critical' : ramPercent > 75 ? 'warn' : 'ok';
  const diskStatus = diskPercent > 90 ? 'critical' : diskPercent > 80 ? 'warn' : 'ok';
  const cpuUsageStatus = cpuUsagePercent > 90 ? 'critical' : cpuUsagePercent > 75 ? 'warn' : 'ok';

  el('pc-metrics').innerHTML = `
    <div class="kv-row">
      <span>RAM ${pc.ram?.percent || '?'}%</span>
      <strong class="status-text ${ramStatus}">${pc.ram?.used || '?'}/${pc.ram?.total || '?'} GB</strong>
    </div>
    <div class="kv-row">
      <span>CPU Usage</span>
      <strong class="status-text ${cpuUsageStatus}" title="${escapeHtml(cpuUsageDetail(pc.cpuUsage))}">${formatCpuUsage(pc.cpuUsage)}</strong>
    </div>
    <div class="kv-row">
      <span>CPU Package Temp</span>
      <strong title="${escapeHtml(cpuTempDetail(pc.cpuTemp))}">${formatCpuTemp(pc.cpuTemp)}</strong>
    </div>
    <div class="kv-row">
      <span>Disk ${pc.disk?.percent || '?'}%</span>
      <strong class="status-text ${diskStatus}">${pc.disk?.used || '?'}/${pc.disk?.total || '?'} GB</strong>
    </div>
  `;

  // Agent Status
  el('agent-status').innerHTML = `
    <div class="kv-row"><span>Total Sessions</span><strong>${agents.total || 0}</strong></div>
    <div class="kv-row"><span>Running</span><strong class="status-text ok">${agents.running || 0}</strong></div>
    <div class="kv-row"><span>Idle</span><strong>${agents.idle || 0}</strong></div>
    <div class="kv-row"><span>Errors</span><strong class="status-text ${agents.error ? 'critical' : 'ok'}">${agents.error || 0}</strong></div>
    ${agents.lastActive ? `<div class="kv-row"><span>Last Active</span><strong>${timeAgo(agents.lastActive)}</strong></div>` : ''}
  `;
}

function renderRoute(prefix, route) {
  el(`${prefix}-route-pill`).textContent = routePill(route);
  el(`${prefix}-route-pill`).className = routePillClass(route);
  el(`${prefix}-route`).innerHTML = `
    <div class="kv-row"><span>Configured primary</span><strong>${escapeHtml(route?.primary || '—')}</strong></div>
    <div class="kv-row"><span>Configured fallbacks</span><strong>${escapeHtml((route?.fallbacks || []).join(', ') || '—')}</strong></div>
    <div class="kv-row"><span>Current active</span><strong>${escapeHtml(route?.activeModel || '—')}</strong></div>
    <div class="kv-row"><span>Fallback active</span><strong>${route?.isFallbackActive ? 'Yes' : 'No'}</strong></div>
    <div class="kv-row"><span>Last switch</span><strong>${route?.lastSwitch?.time ? `${timeAgo(route.lastSwitch.time)} · ${escapeHtml(route.lastSwitch.active || '')}` : 'No recent switch'}</strong></div>
  `;
}

async function loadTasks() {
  try {
    const res = await fetch('/api/mc/tasks', { credentials: 'include' });
    if (!res.ok) throw new Error(`Tasks API error: ${res.status}`);
    state.tasks = await res.json();
  } catch (err) {
    showToast(`Tasks failed to load: ${err.message}`);
    return;
  }
  renderTaskFilters();
  renderTaskStats();
  renderTasks();
  await loadSessionActivity();
}

function renderTaskFilters() {
  const row = el('task-filters');
  if (!row) return;
  const seen = new Set();
  const assignees = [];
  for (const t of state.tasks) {
    const a = (t.assignee || '').trim();
    if (a && !seen.has(a)) { seen.add(a); assignees.push(a); }
  }
  assignees.sort();
  if (state.taskFilter !== 'all' && !seen.has(state.taskFilter)) {
    state.taskFilter = 'all';
  }
  row.innerHTML = [
    `<button class="filter-btn${state.taskFilter === 'all' ? ' active' : ''}" data-filter="all">All</button>`,
    ...assignees.map(a => `<button class="filter-btn${state.taskFilter === a ? ' active' : ''}" data-filter="${escapeHtml(a)}">${escapeHtml(a)}</button>`)
  ].join('');
}

async function loadSessionActivity() {
  try {
    const res = await fetch('/api/sessions', { credentials: 'include' });
    if (!res.ok) throw new Error(`Sessions API error: ${res.status}`);
    const data = await res.json();
    state.sessions = data.sessions || [];
  } catch {
    state.sessions = [];
  }
  renderTaskActivity();
}

function getFilteredTasks() {
  return state.tasks.filter(task => state.taskFilter === 'all' || task.assignee === state.taskFilter);
}

function renderTaskStats() {
  const tasks = getFilteredTasks();
  const stats = [
    ['Total', tasks.length],
    ['Backlog', tasks.filter(t => t.status === 'Backlog').length],
    ['In Progress', tasks.filter(t => t.status === 'In Progress').length],
    ['Done', tasks.filter(t => t.status === 'Done').length],
  ];
  el('task-stats').innerHTML = stats.map(([label, value]) => `
    <div class="panel task-stat-card">
      <div class="panel-label">${label}</div>
      <div class="metric-value metric-sm">${value}</div>
    </div>
  `).join('');
}

function renderTasks() {
  const columns = [
    ['Backlog', 'Backlog'],
    ['In Progress', 'In Progress'],
    ['Review', 'Review'],
    ['Done', 'Done'],
  ];
  const tasks = getFilteredTasks();
  const kanban = el('kanban');

  kanban.innerHTML = columns.map(([label, status]) => `
    <div class="kanban-col" data-status="${status}">
      <div class="kanban-title-row">
        <div class="kanban-title">${label}</div>
        <span class="kanban-count">${tasks.filter(t => t.status === status).length}</span>
      </div>
      <div class="kanban-drop" id="col-${status.replace(/\s+/g, '-').toLowerCase()}"></div>
    </div>
  `).join('');

  tasks.forEach(task => {
    const id = `col-${task.status.replace(/\s+/g, '-').toLowerCase()}`;
    const root = document.getElementById(id) || document.getElementById('col-backlog');
    const card = document.createElement('div');
    card.className = 'task-card';
    card.draggable = true;
    card.dataset.id = task.id;
    card.innerHTML = `
      <div class="item-title">${escapeHtml(task.title)}</div>
      <div class="item-sub">${escapeHtml(task.description || '')}</div>
      <div class="task-meta"><span class="task-assignee">${escapeHtml(task.assignee || '—')}</span><span class="task-id">${timeAgo(task.updatedAt || task.createdAt)}</span></div>
    `;
    card.addEventListener('dragstart', e => e.dataTransfer.setData('text/plain', task.id));
    root.appendChild(card);
  });


  document.querySelectorAll('.kanban-drop').forEach(drop => {
    drop.addEventListener('dragover', e => e.preventDefault());
    drop.addEventListener('drop', async e => {
      e.preventDefault();
      if (!requireWriteAllowed('task drag/drop update')) return;
      const id = e.dataTransfer.getData('text/plain');
      const col = e.currentTarget.closest('.kanban-col');
      const task = state.tasks.find(item => item.id === id);
      if (!task || !col) return;
      const prevStatus = task.status;
      const prevUpdatedAt = task.updatedAt;
      task.status = col.dataset.status;
      task.updatedAt = new Date().toISOString();
      try {
        await saveTasks();
      } catch {
        task.status = prevStatus;
        task.updatedAt = prevUpdatedAt;
        renderTaskStats();
        renderTasks();
        return;
      }
      renderTaskFilters();
      renderTaskStats();
      renderTasks();
      renderTaskActivity();
    });
  });
}

async function saveTasks() {
  if (!requireWriteAllowed('task save')) throw new Error('Audit Mode is on');
  try {
    const res = await fetch('/api/mc/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state.tasks),
      credentials: 'include',
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Save failed: ${res.status}`);
    }
  } catch (err) {
    showToast(`Tasks could not be saved: ${err.message}`);
    throw err;
  }
}

function renderTaskActivity() {
  const items = [];
  const tsIso = ms => Number.isFinite(ms) ? new Date(ms).toISOString() : null;

  // Live: running sessions
  const running = (state.sessions || [])
    .filter(s => (s.status === 'running' || s.status === 'busy') && Number.isFinite(s.updatedAt))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 4);
  for (const s of running) {
    const model = (s.model || '').split('/').pop();
    items.push({
      label: '🟢',
      title: s.currentAction || `Active on ${s.displayName}`,
      sub: `${s.displayName} · ${model}`,
      time: timeAgo(tsIso(s.updatedAt)),
      live: true,
    });
  }

  // Recent: sessions completed in last 2h
  const recentSessions = (state.sessions || [])
    .filter(s => s.status !== 'running' && s.status !== 'busy' && Number.isFinite(s.updatedAt) && s.updatedAt > Date.now() - 2 * 60 * 60 * 1000)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 3);
  for (const s of recentSessions) {
    const model = (s.model || '').split('/').pop();
    items.push({
      label: '⚪',
      title: s.displayName,
      sub: `${s.status} · ${model}`,
      time: timeAgo(tsIso(s.updatedAt)),
    });
  }

  // Recent task changes
  const recentTasks = state.tasks
    .filter(t => t.updatedAt || t.createdAt)
    .slice()
    .sort((a, b) => (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || ''))
    .slice(0, 4);
  for (const task of recentTasks) {
    items.push({
      label: '📋',
      title: task.title,
      sub: `${task.status} · ${task.assignee || '—'}`,
      time: timeAgo(task.updatedAt || task.createdAt),
    });
  }

  // Fallback: In Progress tasks without timestamps
  if (items.length === 0) {
    for (const task of state.tasks.filter(t => t.status === 'In Progress').slice(0, 4)) {
      items.push({ label: '📋', title: task.title, sub: `In Progress · ${task.assignee || '—'}`, time: '—' });
    }
  }

  el('task-activity').innerHTML = items.map(item => `
    <div class="stack-item${item.live ? ' live-item' : ''}">
      <div>
        <div class="item-title">${escapeHtml(item.label)} ${escapeHtml(item.title)}</div>
        <div class="item-sub">${escapeHtml(item.sub)}</div>
      </div>
      <div class="item-right subtle">${escapeHtml(item.time)}</div>
    </div>
  `).join('') || '<div class="empty">No recent activity.</div>';
}

function openTaskModal() {
  if (!requireWriteAllowed('new task')) return;
  const modal = document.getElementById('task-modal');
  if (!modal) return;
  document.getElementById('task-modal-title-input').value = '';
  document.getElementById('task-modal-desc-input').value = '';
  document.getElementById('task-modal-assignee-input').value = '';
  document.getElementById('task-modal-status-input').value = 'Backlog';
  const dl = document.getElementById('task-modal-assignees');
  const seen = new Set();
  dl.innerHTML = '';
  for (const t of state.tasks) {
    const a = (t.assignee || '').trim();
    if (a && !seen.has(a)) {
      seen.add(a);
      const opt = document.createElement('option');
      opt.value = a;
      dl.appendChild(opt);
    }
  }
  modal.showModal();
  document.getElementById('task-modal-title-input').focus();
}

function createTask() { openTaskModal(); }

async function loadCalendar() {
  let data;
  try {
    const res = await fetch('/api/cron', { credentials: 'include' });
    if (!res.ok) throw new Error(`Cron API error: ${res.status}`);
    data = await res.json();
  } catch (err) {
    showToast(`Calendar failed to load: ${err.message}`);
    return;
  }
  state.cron = data;
  const jobs = data.jobs || [];
  const enabled = jobs.filter(j => j.enabled);
  const failing = jobs.filter(j => j.enabled && j.consecutiveErrors > 0);
  // Also surface disabled jobs that errored — they matter
  const needsAttention = jobs.filter(j => j.consecutiveErrors > 0);
  const next = enabled.slice().sort((a, b) => (a.nextRunAtMs || Infinity) - (b.nextRunAtMs || Infinity))[0] || null;

  el('cron-enabled-count').textContent = enabled.length;
  el('cron-enabled-detail').textContent = `of ${jobs.length} total jobs`;
  el('cron-failing-count').textContent = needsAttention.length;
  el('cron-failing-detail').textContent = needsAttention.length ? 'Has errors' : 'All healthy';
  el('cron-next-wake').textContent = next ? timeFromNow(next.nextRunAtMs) : '—';
  el('cron-next-wake-detail').textContent = next ? cronJobLabel(next.name) : 'No upcoming run';
  el('cron-jobs-note').textContent = `${jobs.length} jobs · live`;

  // Human-readable cron expression
  function cronHuman(expr, tz) {
    if (!expr) return '—';
    if (expr.startsWith('every ')) return expr;
    const parts = expr.split(/\s+/);
    if (parts.length < 5) return expr;
    const [min, hour, , , dow] = parts;
    let time = '—';
    if (hour !== '*' && min !== '*') {
      const h = parseInt(hour), m = parseInt(min);
      time = `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`;
    }
    let days = 'Daily';
    if (dow === '*') days = 'Daily';
    else if (dow === '1-5') days = 'Weekdays';
    else if (dow === '0,6' || dow === '6,0') days = 'Weekends';
    else if (dow === '1') days = 'Mon';
    else if (dow === '5') days = 'Fri';
    const tzLabel = tz && tz !== 'UTC' ? tz.split('/').pop() : 'UTC';
    return `${days} ${time} ${tzLabel}`;
  }

  // Clean up job name: strip long thread IDs
  function cronJobLabel(name) {
    return name
      .replace(/-thread-\d{17,}(-delivery-audit)?$/, (m) => m.includes('delivery-audit') ? ' · delivery-audit' : '')
      .replace(/-manus-/, ' (manus) ')
      .replace(/-/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Status pill for last run
  function statusPill(status, errors) {
    if (!status) return '';
    if (status === 'ok') return `<span class="status-pill ok">OK</span>`;
    if (status === 'error') return `<span class="status-pill critical">ERROR ×${errors || 1}</span>`;
    if (status === 'skipped') return `<span class="status-pill warn">SKIP</span>`;
    return `<span class="status-pill">${escapeHtml(status)}</span>`;
  }

  el('calendar-jobs').innerHTML = jobs.map(job => {
    const label = cronJobLabel(job.name);
    const sched = cronHuman(job.schedule, job.tz);
    const lastAt = job.lastRunAtMs ? timeAgo(new Date(job.lastRunAtMs).toISOString()) : 'never';
    const dur = job.lastDurationMs ? ` · ${(job.lastDurationMs/1000).toFixed(1)}s` : '';
    const dimmed = job.enabled ? '' : ' style="opacity:0.45"';
    return `
    <div class="stack-item"${dimmed}>
      <div style="min-width:0;flex:1">
        <div class="item-title" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${escapeHtml(job.name)}">${escapeHtml(label)}</div>
        <div class="item-sub">${escapeHtml(sched)} · last ${lastAt}${dur}</div>
      </div>
      <div class="item-right" style="flex-shrink:0;align-items:flex-end;gap:4px">
        ${statusPill(job.lastRunStatus, job.consecutiveErrors)}
        <div class="subtle" style="font-size:11px">${job.enabled ? timeFromNow(job.nextRunAtMs) : 'disabled'}</div>
      </div>
    </div>`;
  }).join('') || '<div class="empty">No cron jobs found.</div>';

  // dayIndex: 0=Mon … 6=Sun (matching weekDays array), cron dow: 0=Sun,1=Mon…6=Sat
  function jobRunsOnDay(job, dayIndex) {
    const schedule = (job.schedule || '').trim();
    const parts = schedule.split(/\s+/);
    if (parts.length < 5) return true;
    const dow = parts[4];
    if (dow === '*') return true;
    const cronDay = (dayIndex + 1) % 7; // Mon=1…Sat=6, Sun=0
    return dow.split(',').some(part => {
      if (part.includes('-')) {
        const [lo, hi] = part.split('-').map(Number);
        return cronDay >= lo && cronDay <= hi;
      }
      return Number(part) === cronDay;
    });
  }

  // Today's day index (0=Mon…6=Sun)
  const todayDow = (new Date().getDay() + 6) % 7;

  const weekDays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  el('calendar-week').innerHTML = weekDays.map((day, dayIndex) => {
    const dayJobs = enabled.filter(job => jobRunsOnDay(job, dayIndex));
    const isToday = dayIndex === todayDow;
    return `
    <div class="week-day${isToday ? ' week-day-today' : ''}">
      <div class="week-day-title">${day}${isToday ? ' ●' : ''}</div>
      ${dayJobs.map(job => `<div class="week-chip" title="${escapeHtml(job.name)}">${escapeHtml(cronJobLabel(job.name))}</div>`).join('') || '<div class="week-empty">—</div>'}
    </div>`;
  }).join('');
}

function statusToClass(status) {
  const s = String(status || '').toLowerCase();
  if (s.includes('progress') || s.includes('building')) return 'building';
  if (s.includes('complet') || s.includes('done')) return 'completed';
  if (s.includes('plan')) return 'planning';
  if (s.includes('develop')) return 'building';
  return 'active';
}

function sortProjects(items, sort) {
  const arr = items.slice();
  if (sort === 'progress') arr.sort((a, b) => Number(b.progress || 0) - Number(a.progress || 0));
  else if (sort === 'priority') {
    const rank = { critical: 0, high: 1, medium: 2, low: 3 };
    arr.sort((a, b) => (rank[a.priority] ?? 9) - (rank[b.priority] ?? 9));
  } else if (sort === 'status') arr.sort((a, b) => String(a.status).localeCompare(String(b.status)));
  else arr.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  return arr;
}

function renderProjects() {
  const sorted = sortProjects(state.projects, state.projectSort);
  el('projects-grid').innerHTML = sorted.map(item => {
    const progress = Math.max(0, Math.min(100, Number(item.progress || 0)));
    const milestone = (Number.isFinite(item.milestonesTotal) && item.milestonesTotal > 0)
      ? `${item.milestonesDone}/${item.milestonesTotal} milestones`
      : '';
    const priorityClass = ['critical','high','medium','low'].includes(item.priority) ? item.priority : 'medium';
    const docPath = item.filePath || '';
    return `
    <article class="project-card${docPath ? ' project-card-link' : ''}"${docPath ? ` data-doc-path="${escapeHtml(docPath)}"` : ''} tabindex="0">
      <div class="project-top">
        <div class="project-title">${escapeHtml(item.title)}</div>
        <span class="project-status ${statusToClass(item.status)}">${escapeHtml(item.status || '—')}</span>
      </div>
      <div class="project-desc">${escapeHtml(item.description || '')}</div>
      <div class="project-progress-row">
        <span>${escapeHtml(milestone || item.updated || '—')}</span>
        <span>${progress}%</span>
      </div>
      <div class="project-bar"><div class="project-bar-fill" style="width:${progress}%"></div></div>
      <div class="project-meta">
        <span class="project-owner">${escapeHtml(item.owner || '—')}</span>
        <span class="project-priority project-priority-${priorityClass}">${escapeHtml(priorityClass)}</span>
      </div>
    </article>`;
  }).join('') || '<div class="empty">No projects found.</div>';
}

async function loadProjects() {
  try {
    const res = await fetch('/api/mc/projects', { credentials: 'include' });
    if (!res.ok) throw new Error(`Projects API error: ${res.status}`);
    state.projects = await res.json();
  } catch (err) {
    showToast(`Projects failed to load: ${err.message}`);
    return;
  }
  renderProjects();

  const toolbar = document.getElementById('projects-sort-toolbar');
  if (toolbar) {
    toolbar.querySelectorAll('.filter-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.sort === state.projectSort);
    });
  }
}

async function loadMemories() {
  try {
    const res = await fetch('/api/mc/memories', { credentials: 'include' });
    if (!res.ok) throw new Error(`Memories API error: ${res.status}`);
    const data = await res.json();
    state.memories = data.items || [];
  } catch (err) {
    showToast(`Memory failed to load: ${err.message}`);
    return;
  }
  const countEl = document.getElementById('memory-count');
  if (countEl) countEl.textContent = `${state.memories.length} files`;
  renderMemoryList(state.memories);

  const searchEl = document.getElementById('memory-search');
  if (searchEl) {
    searchEl.oninput = () => renderMemoryList(state.memories, searchEl.value.trim());
  }
}

async function loadDocs() {
  try {
    const res = await fetch('/api/mc/docs', { credentials: 'include' });
    if (!res.ok) throw new Error(`Docs API error: ${res.status}`);
    const data = await res.json();
    state.docs = data.items || [];
  } catch (err) {
    showToast(`Docs failed to load: ${err.message}`);
    return;
  }
  const countEl = document.getElementById('docs-count');
  if (countEl) countEl.textContent = `${state.docs.length} docs`;
  renderDocsList(state.docs);

  const searchEl = document.getElementById('docs-search');
  if (searchEl) {
    searchEl.oninput = () => renderDocsList(state.docs, searchEl.value.trim());
  }
}

const DOCS_GROUP_ICON = {
  Dashboard: '📊', Projects: '📋', People: '👥', Decisions: '⚖️', SOPs: '📖', Workspace: '🗂️',
};

function renderDocsList(items, query) {
  const q = (query || '').toLowerCase();
  const filtered = q
    ? items.filter(i => (i.name + ' ' + (i.filename || '') + ' ' + (i.preview || '') + ' ' + (i.group || '')).toLowerCase().includes(q))
    : items;

  const countEl = document.getElementById('docs-count');
  if (countEl) countEl.textContent = q ? `${filtered.length} of ${items.length}` : `${items.length} docs`;

  const listEl = el('docs-list');
  const groups = {};
  const groupOrder = [];
  for (const item of filtered) {
    const g = item.group || 'Other';
    if (!groups[g]) { groups[g] = []; groupOrder.push(g); }
    groups[g].push(item);
  }

  let html = '';
  let globalIdx = 0;
  const indexMap = [];

  for (const g of [...new Set(groupOrder)]) {
    const icon = DOCS_GROUP_ICON[g] || '📄';
    html += `<div class="list-group-title">${icon} ${escapeHtml(g)} <span class="subtle">${groups[g].length}</span></div>`;
    for (const item of groups[g]) {
      html += `
        <article class="reader-card" data-idx="${globalIdx}">
          <div style="display:flex;align-items:flex-start;gap:6px">
            <div style="min-width:0;flex:1">
              <div class="item-title" style="font-size:13px;margin-bottom:2px">${escapeHtml(item.name)}</div>
              ${item.preview ? `<div class="item-sub subtle" style="font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(item.preview)}</div>` : ''}
            </div>
            <div class="subtle" style="font-size:10px;flex-shrink:0;padding-top:2px">${escapeHtml(item.date || '')}</div>
          </div>
        </article>`;
      indexMap.push(item);
      globalIdx++;
    }
  }

  if (!html) html = '<div class="empty">No docs match your search.</div>';
  listEl.innerHTML = html;

  listEl.querySelectorAll('.reader-card').forEach(card => {
    card.addEventListener('click', async () => {
      listEl.querySelectorAll('.reader-card').forEach(c => c.classList.remove('active'));
      card.classList.add('active');
      const item = indexMap[+card.dataset.idx];
      const icon = DOCS_GROUP_ICON[item.group] || '📄';
      const readerEl = el('docs-reader');
      readerEl.innerHTML = `
        <div class="reader-header-meta">
          <div class="reader-icon">${icon}</div>
          <div style="min-width:0;flex:1">
            <h2 style="margin-bottom:4px;font-size:17px;line-height:1.3">${escapeHtml(item.name)}</h2>
            <div class="item-sub subtle" style="font-size:11px">${escapeHtml(item.group || '')} · ${escapeHtml(item.path)} · <span class="reader-date">${escapeHtml(item.date || '')}</span></div>
          </div>
          <div class="reader-actions" id="docs-reader-actions"></div>
        </div>
        <div id="docs-reader-body"><div class="subtle">Loading…</div></div>`;
      let raw = '';
      try {
        const res = await fetch(`/api/mc/file?path=${encodeURIComponent(item.path)}`, { credentials: 'include' });
        const data = await res.json();
        raw = data.content || item.preview || 'No content';
        document.getElementById('docs-reader-body').innerHTML = renderMarkdownSimple(raw);
      } catch {
        document.getElementById('docs-reader-body').innerHTML = `<pre>${escapeHtml(item.preview || 'Error loading')}</pre>`;
      }
      setupReaderEditor({
        actionsId: 'docs-reader-actions',
        bodyId: 'docs-reader-body',
        item,
        getRaw: () => raw,
        setRaw: (v) => { raw = v; },
      });
    });
  });

  // Honor pending doc path from a deep-link or project-card click
  if (state.pendingDocPath) {
    const idx = indexMap.findIndex(it => it.path === state.pendingDocPath);
    if (idx >= 0) {
      const card = listEl.querySelector(`.reader-card[data-idx="${idx}"]`);
      if (card) {
        card.click();
        card.scrollIntoView({ block: 'nearest' });
        state.pendingDocPath = null;
        return;
      }
    }
    state.pendingDocPath = null;
  }

  const first = listEl.querySelector('.reader-card');
  if (first) first.click();
}

const CONTENT_GROUP_ICON = {
  Workspace: '🗂️', Briefings: '📋', Reports: '📊', Research: '🔬',
  Reviews: '🔍', Plans: '📐', Policies: '📜', SOPs: '⚙️',
};

async function loadContent() {
  let data;
  try {
    const res = await fetch('/api/mc/content', { credentials: 'include' });
    if (!res.ok) throw new Error(`Content API error: ${res.status}`);
    data = await res.json();
  } catch (err) {
    showToast(`Content failed to load: ${err.message}`);
    return;
  }
  state.content = data.items || [];
  const countEl = document.getElementById('content-count');
  if (countEl) countEl.textContent = `${state.content.length} docs`;
  renderContentList(state.content);

  const searchEl = document.getElementById('content-search');
  if (searchEl) {
    searchEl.oninput = () => renderContentList(state.content, searchEl.value.trim());
  }
}

function renderContentList(items, query) {
  const q = (query || '').toLowerCase();
  const filtered = q
    ? items.filter(i => (i.name + ' ' + (i.filename || '') + ' ' + (i.preview || '') + ' ' + (i.group || '')).toLowerCase().includes(q))
    : items;

  const countEl = document.getElementById('content-count');
  if (countEl) countEl.textContent = q ? `${filtered.length} of ${items.length}` : `${items.length} docs`;

  const listEl = el('content-list');
  const groups = {};
  const groupOrder = [];
  for (const item of filtered) {
    const g = item.group || 'Other';
    if (!groups[g]) { groups[g] = []; groupOrder.push(g); }
    groups[g].push(item);
  }

  let html = '';
  let globalIdx = 0;
  const indexMap = [];

  for (const g of [...new Set(groupOrder)]) {
    const icon = CONTENT_GROUP_ICON[g] || '📄';
    html += `<div class="list-group-title">${icon} ${escapeHtml(g)} <span class="subtle">${groups[g].length}</span></div>`;
    for (const item of groups[g]) {
      html += `
        <article class="reader-card" data-idx="${globalIdx}">
          <div style="display:flex;align-items:flex-start;gap:6px">
            <div style="min-width:0;flex:1">
              <div class="item-title" style="font-size:13px;margin-bottom:2px">${escapeHtml(item.name)}</div>
              ${item.preview ? `<div class="item-sub subtle" style="font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(item.preview)}</div>` : ''}
            </div>
            <div class="subtle" style="font-size:10px;flex-shrink:0;padding-top:2px">${escapeHtml(item.date || '')}</div>
          </div>
        </article>`;
      indexMap.push(item);
      globalIdx++;
    }
  }

  if (!html) html = '<div class="empty">No content matches your search.</div>';
  listEl.innerHTML = html;

  listEl.querySelectorAll('.reader-card').forEach(card => {
    card.addEventListener('click', async () => {
      listEl.querySelectorAll('.reader-card').forEach(c => c.classList.remove('active'));
      card.classList.add('active');
      const item = indexMap[+card.dataset.idx];
      const icon = CONTENT_GROUP_ICON[item.group] || '📄';
      const readerEl = el('content-reader');
      readerEl.innerHTML = `
        <div class="reader-header-meta">
          <div class="reader-icon">${icon}</div>
          <div style="min-width:0">
            <h2 style="margin-bottom:4px;font-size:17px;line-height:1.3">${escapeHtml(item.name)}</h2>
            <div class="item-sub subtle" style="font-size:11px">${escapeHtml(item.group)} · ${escapeHtml(item.path)} · ${escapeHtml(item.date || '')}</div>
          </div>
        </div>
        <div id="content-reader-body"><div class="subtle">Loading…</div></div>`;
      try {
        const res = await fetch(`/api/mc/file?path=${encodeURIComponent(item.path)}`, { credentials: 'include' });
        const data = await res.json();
        document.getElementById('content-reader-body').innerHTML = renderMarkdownSimple(data.content || item.preview || 'No content');
      } catch {
        document.getElementById('content-reader-body').innerHTML = `<pre>${escapeHtml(item.preview || 'Error loading')}</pre>`;
      }
    });
  });

  const first = listEl.querySelector('.reader-card');
  if (first) first.click();
}

async function loadTeam() {
  let data;
  try {
    const res = await fetch('/api/mc/team', { credentials: 'include' });
    if (!res.ok) throw new Error(`Team API error: ${res.status}`);
    data = await res.json();
  } catch (err) {
    showToast(`Team failed to load: ${err.message}`);
    return;
  }
  const grid = el('agents-grid');
  const count = el('team-agents-count');
  const mission = el('mission-text');

  mission.textContent = `"${data.missionStatement || 'No mission statement'}"`;
  count.textContent = `Team (${data.agents?.length || 0})`;

  grid.innerHTML = (data.agents || []).map(agent => {
    const statusClass = agent.status === 'running' ? 'ok'
      : agent.status === 'stale' ? 'stale'
      : agent.status === 'idle' ? 'idle' : 'warn';
    const statusLabel = agent.status === 'running'
      ? `Running · ${agent.runningSessions} session${agent.runningSessions !== 1 ? 's' : ''}`
      : agent.status === 'stale' ? 'Stale'
      : agent.status === 'idle' ? 'Idle' : escapeHtml(agent.status || '—');
    const modelShort = agent.model
      ? agent.model.replace(/^[^/]+\//, '').replace('claude-', '').replace('gpt-', 'GPT-').replace('gemini-', 'Gemini ')
      : '—';
    return `
    <div class="agent-card">
      <div class="agent-header">
        <div class="agent-avatar" style="background:${agent.color}22;border-color:${agent.color}4d">${agent.icon || '🤖'}</div>
        <div class="agent-info">
          <h3>${escapeHtml(agent.name)}</h3>
          <div class="agent-role">${escapeHtml(agent.role)}</div>
        </div>
        <span class="status-pill ${statusClass}" style="margin-left:auto;align-self:flex-start">${statusLabel}</span>
      </div>
      <div class="agent-desc">${escapeHtml(agent.description)}</div>
      <div class="agent-meta">
        <div class="agent-meta-row">
          <span class="agent-meta-label">Model</span>
          <span class="agent-meta-value" style="font-family:monospace;font-size:11px">${escapeHtml(modelShort)}</span>
        </div>
        <div class="agent-meta-row">
          <span class="agent-meta-label">Sessions</span>
          <span class="agent-meta-value">${agent.totalSessions ?? '—'} total · ${agent.runningSessions ?? 0} active</span>
        </div>
        <div class="agent-meta-row">
          <span class="agent-meta-label">Last Active</span>
          <span class="agent-meta-value">${timeAgo(agent.lastActive)}</span>
        </div>
        ${agent.device ? `<div class="agent-meta-row"><span class="agent-meta-label">Device</span><span class="agent-meta-value">${escapeHtml(agent.device)}</span></div>` : ''}
      </div>
      <div class="agent-skills">
        ${(agent.skills || []).map(skill => `<span class="skill-tag">${escapeHtml(skill)}</span>`).join('')}
      </div>
    </div>`;
  }).join('') || '<div class="empty">No agents configured yet.</div>';
}

const GROUP_LABEL = {
  index: 'Index',
  feedback: 'Feedback',
  project: 'Project',
  user: 'User',
  reference: 'Reference',
  note: 'Notes',
  system: 'System',
  session: 'Session Logs',
};
const GROUP_ICON = {
  index: '🗂️', feedback: '💬', project: '📋', user: '👤',
  reference: '🔗', note: '📝', system: '⚙️', session: '🕑',
};

function renderMemoryList(items, query) {
  const q = (query || '').toLowerCase();
  const filtered = q
    ? items.filter(i => (i.name + ' ' + (i.id || '') + ' ' + (i.description || '') + ' ' + (i.type || '')).toLowerCase().includes(q))
    : items;

  const countEl = document.getElementById('memory-count');
  if (countEl) countEl.textContent = q ? `${filtered.length} of ${items.length}` : `${items.length} files`;

  const listEl = el('memory-list');

  // Group items
  const groups = {};
  for (const item of filtered) {
    const g = item.group || 'note';
    if (!groups[g]) groups[g] = [];
    groups[g].push(item);
  }

  const groupOrder = ['index', 'feedback', 'project', 'user', 'reference', 'note', 'system', 'session'];
  let html = '';
  let globalIdx = 0;
  const indexMap = []; // maps rendered idx → item

  for (const g of groupOrder) {
    if (!groups[g] || !groups[g].length) continue;
    html += `<div class="list-group-title">${GROUP_ICON[g] || '📄'} ${GROUP_LABEL[g] || g} <span class="subtle">${groups[g].length}</span></div>`;
    for (const item of groups[g]) {
      const badge = item.type ? `<span class="mem-type-badge mem-type-${escapeHtml(item.type)}">${escapeHtml(item.type)}</span>` : '';
      html += `
        <article class="reader-card" data-idx="${globalIdx}">
          <div style="display:flex;align-items:flex-start;gap:6px">
            <div style="min-width:0;flex:1">
              <div class="item-title" style="font-size:13px;margin-bottom:2px">${escapeHtml(item.name)}${badge}</div>
              ${item.description ? `<div class="item-sub subtle" style="font-size:11px">${escapeHtml(item.description)}</div>` : ''}
            </div>
            <div class="subtle" style="font-size:10px;flex-shrink:0;padding-top:2px">${escapeHtml(item.date || '')}</div>
          </div>
        </article>`;
      indexMap.push(item);
      globalIdx++;
    }
  }

  if (!html) html = '<div class="empty">No memories match your search.</div>';
  listEl.innerHTML = html;

  // Attach click handlers
  listEl.querySelectorAll('.reader-card').forEach(card => {
    card.addEventListener('click', async () => {
      listEl.querySelectorAll('.reader-card').forEach(c => c.classList.remove('active'));
      card.classList.add('active');
      const item = indexMap[+card.dataset.idx];
      openMemoryReader(item);
    });
  });

  // Auto-select first
  const first = listEl.querySelector('.reader-card');
  if (first) first.click();
}

async function openMemoryReader(item) {
  const readerId = 'memory-reader';
  const typeColor = { feedback: '#f59e0b', project: '#60a5fa', user: '#34d399', reference: '#a78bfa', session: '#6b7280' };
  const color = typeColor[item.type] || typeColor[item.group] || '#94a3b8';
  el(readerId).innerHTML = `
    <div class="reader-header-meta">
      <div class="reader-icon">${GROUP_ICON[item.group] || '📄'}</div>
      <div style="min-width:0;flex:1">
        <h2 style="margin-bottom:4px;font-size:17px;line-height:1.3">${escapeHtml(item.name)}</h2>
        ${item.description ? `<div class="item-sub" style="color:${color};font-size:12px">${escapeHtml(item.description)}</div>` : ''}
        <div class="item-sub subtle" style="font-size:11px;margin-top:2px">${escapeHtml(item.path)} · <span class="reader-date">${escapeHtml(item.date || '')}</span></div>
      </div>
      <div class="reader-actions" id="mem-reader-actions"></div>
    </div>
    <div id="mem-reader-body" style="padding:16px 0"><div class="subtle">Loading…</div></div>
  `;

  let raw = '';
  try {
    const res = await fetch(`/api/mc/file?path=${encodeURIComponent(item.path)}`, { credentials: 'include' });
    const data = await res.json();
    raw = data.content || item.preview || 'No content available';
    el('mem-reader-body').innerHTML = renderMarkdownSimple(raw);
  } catch {
    el('mem-reader-body').innerHTML = `<pre>${escapeHtml(item.preview || 'Error loading content')}</pre>`;
  }
  setupReaderEditor({
    actionsId: 'mem-reader-actions',
    bodyId: 'mem-reader-body',
    item,
    getRaw: () => raw,
    setRaw: (v) => { raw = v; },
  });
}

function setupReaderEditor({ actionsId, bodyId, item, getRaw, setRaw }) {
  const actions = document.getElementById(actionsId);
  if (!actions) return;
  const editable = item && item.path && /\.md$/i.test(item.path);
  if (!editable) { actions.innerHTML = ''; return; }

  const renderActions = (mode) => {
    if (isAuditMode()) {
      actions.innerHTML = `<span class="status-pill idle">Audit Mode: read-only</span>`;
      return;
    }
    actions.innerHTML = mode === 'edit'
      ? `<button type="button" class="secondary-btn reader-cancel" data-write-action="reader-cancel">Cancel</button>
         <button type="button" class="primary-btn reader-save" data-write-action="reader-save">Save</button>`
      : `<button type="button" class="secondary-btn reader-edit" data-write-action="reader-edit">Edit</button>`;
  };

  const renderView = () => {
    const body = document.getElementById(bodyId);
    if (!body) return;
    body.innerHTML = renderMarkdownSimple(getRaw() || '');
    renderActions('view');
  };

  const renderEdit = () => {
    const body = document.getElementById(bodyId);
    if (!body) return;
    const text = getRaw() || '';
    body.innerHTML = `<textarea class="reader-editor" spellcheck="false">${escapeHtml(text)}</textarea>`;
    renderActions('edit');
    const ta = body.querySelector('.reader-editor');
    if (ta) {
      ta.focus();
      ta.setSelectionRange(0, 0);
    }
  };

  const save = async () => {
    if (!requireWriteAllowed('document save')) return;
    const body = document.getElementById(bodyId);
    if (!body) return;
    const ta = body.querySelector('.reader-editor');
    if (!ta) return;
    const newContent = ta.value;
    const saveBtn = actions.querySelector('.reader-save');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }
    try {
      const res = await fetch('/api/mc/file', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: item.path, content: newContent }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setRaw(newContent);
      const dateEl = document.querySelector(`#${actionsId.replace('-actions','')} .reader-date`);
      if (dateEl) dateEl.textContent = 'just now';
      showToast('Saved', 'success');
      renderView();
    } catch (e) {
      showToast(`Save failed: ${e.message}`);
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save'; }
    }
  };

  actions.addEventListener('click', (e) => {
    if (e.target.closest('.reader-edit')) { if (requireWriteAllowed('document edit')) renderEdit(); }
    else if (e.target.closest('.reader-cancel')) renderView();
    else if (e.target.closest('.reader-save')) save();
  });

  renderActions('view');
}

function renderMarkdownSimple(md) {
  // Strip YAML frontmatter
  let text = md.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
  const lines = text.split('\n');
  let html = '';
  let inCode = false;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (line.startsWith('```')) {
      if (!inCode) { html += '<pre class="mem-code">'; inCode = true; }
      else { html += '</pre>'; inCode = false; }
      continue;
    }
    if (inCode) { html += escapeHtml(line) + '\n'; continue; }
    if (!line.trim()) { html += '<br>'; continue; }
    if (line.startsWith('# ')) { html += `<h2 class="mem-h1">${escapeHtml(line.slice(2))}</h2>`; continue; }
    if (line.startsWith('## ')) { html += `<h3 class="mem-h2">${escapeHtml(line.slice(3))}</h3>`; continue; }
    if (line.startsWith('### ')) { html += `<h4 class="mem-h3">${escapeHtml(line.slice(4))}</h4>`; continue; }
    if (line.startsWith('- ') || line.startsWith('* ')) {
      html += `<div class="mem-li">${renderInline(line.slice(2))}</div>`; continue;
    }
    if (/^\d+\.\s/.test(line)) {
      html += `<div class="mem-li">${renderInline(line)}</div>`; continue;
    }
    html += `<p class="mem-p">${renderInline(line)}</p>`;
  }
  return html;
}

function renderInline(text) {
  return escapeHtml(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`(.+?)`/g, '<code class="mem-inline-code">$1</code>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<span class="mem-link">$1</span>');
}

function renderListAndReader(listId, readerId, items) {
  // Generic fallback for Docs tab
  const listEl = el(listId);
  let html = '<div class="list-group-title">All Files</div>';
  html += items.map((item, idx) => `
    <article class="reader-card" data-idx="${idx}">
      <div class="item-title" style="font-size:13px;margin-bottom:2px">📄 ${escapeHtml(item.name)}</div>
      <div class="item-sub subtle" style="font-size:11px">${escapeHtml(item.path)}${item.date ? ` · ${escapeHtml(item.date)}` : ''}</div>
    </article>
  `).join('') || '<div class="empty">No files found.</div>';
  listEl.innerHTML = html;

  listEl.querySelectorAll('.reader-card').forEach(card => {
    card.addEventListener('click', async () => {
      listEl.querySelectorAll('.reader-card').forEach(c => c.classList.remove('active'));
      card.classList.add('active');
      const item = items[+card.dataset.idx];
      const readerEl = el(readerId);
      readerEl.innerHTML = `
        <div class="reader-header-meta">
          <div class="reader-icon">📄</div>
          <div>
            <h2 style="margin-bottom:4px;font-size:18px">${escapeHtml(item.name)}</h2>
            <div class="item-sub subtle">${escapeHtml(item.path)}</div>
          </div>
        </div>
        <pre>Loading…</pre>`;
      try {
        const res = await fetch(`/api/mc/file?path=${encodeURIComponent(item.path)}`, { credentials: 'include' });
        const data = await res.json();
        readerEl.querySelector('pre').innerHTML = escapeHtml(data.content || item.preview || 'No content');
      } catch {
        readerEl.querySelector('pre').innerHTML = escapeHtml(item.preview || 'Error loading');
      }
    });
  });
  const first = listEl.querySelector('.reader-card');
  if (first) first.click();
}

const CHANNEL_ICON = { discord: '💬', telegram: '✈️', main: '🖥️', cron: '⏰', unknown: '◆' };
const AGENT_ICON = { main: '🧠', automation: '⏱️', dev: '🛠️', auditor: '🔍' };

function shortModelName(model) {
  return String(model || '—')
    .replace(/^openrouter\//, '')
    .replace(/^anthropic\//, '')
    .replace(/^openai-codex\//, '')
    .replace(/^google\//, '')
    .replace('claude-', 'Claude ')
    .replace('gemini-', 'Gemini ')
    .replace('gpt-', 'GPT-');
}

function renderAgentRegistry(agents) {
  el('agents-configured').textContent = agents.length || '—';
  el('agents-registry-note').textContent = `${agents.length} configured · ${agents.reduce((sum, a) => sum + (a.fallbackModels?.length || 0), 0)} fallbacks`;
  el('agents-registry').innerHTML = agents.length ? agents.map(a => {
    const activeClass = a.runningSessions > 0 ? 'online' : 'idle';
    const fallbacks = a.fallbackModels?.length ? a.fallbackModels.map(m => `<span class="skill-tag">${escapeHtml(shortModelName(m))}</span>`).join('') : '<span class="subtle">No fallback configured</span>';
    const workspace = String(a.workspace || '—').replace('/home/flat06/.openclaw/', '~/.openclaw/');
    return `
      <div class="agent-card">
        <div class="agent-header">
          <div class="agent-avatar">${AGENT_ICON[a.id] || '◆'}</div>
          <div class="agent-info">
            <h3>${escapeHtml(a.name || a.id)}${a.isDefault ? ' <span class="status-pill ok">default</span>' : ''}</h3>
            <div class="agent-role">${escapeHtml(a.id)}</div>
          </div>
        </div>
        <div class="agent-desc">${escapeHtml(workspace)}</div>
        <div class="agent-meta">
          <div class="agent-meta-row"><span class="agent-meta-label">Status</span><span class="agent-status ${activeClass}">${a.runningSessions > 0 ? `${a.runningSessions} running` : 'idle'}</span></div>
          <div class="agent-meta-row"><span class="agent-meta-label">Main model</span><span class="agent-meta-value">${escapeHtml(shortModelName(a.primaryModel))}</span></div>
          <div class="agent-meta-row"><span class="agent-meta-label">Runtime</span><span class="agent-meta-value">${escapeHtml(a.runtime || 'default')}</span></div>
          <div class="agent-meta-row"><span class="agent-meta-label">Sessions</span><span class="agent-meta-value">${a.sessionCount || 0}${a.lastActiveAt ? ` · ${timeAgo(new Date(a.lastActiveAt).toISOString())}` : ''}</span></div>
        </div>
        <div>
          <div class="agent-meta-label" style="margin-bottom:8px">Fallback chain</div>
          <div class="agent-skills">${fallbacks}</div>
        </div>
      </div>`;
  }).join('') : '<div class="empty">No configured agents found.</div>';
}

async function loadAgents() {
  let sessionsData;
  let agentsData;
  try {
    const [sessionsRes, agentsRes] = await Promise.all([
      fetch('/api/sessions', { credentials: 'include' }),
      fetch('/api/agents', { credentials: 'include' }),
    ]);
    if (!sessionsRes.ok) throw new Error(`Sessions API error: ${sessionsRes.status}`);
    if (!agentsRes.ok) throw new Error(`Agents API error: ${agentsRes.status}`);
    sessionsData = await sessionsRes.json();
    agentsData = await agentsRes.json();
  } catch (err) {
    showToast(`Agents failed to load: ${err.message}`);
    return;
  }

  const sessions = sessionsData.sessions || [];
  const agents = agentsData.agents || [];
  const running = sessions.filter(s => s.status === 'running' || s.status === 'busy');
  const totalCost = sessions.reduce((sum, s) => sum + (s.estimatedCostUsd || 0), 0);

  renderAgentRegistry(agents);
  el('agents-updated').textContent = `Updated ${timeAgo(agentsData.updatedAt || new Date().toISOString())} · ${sessions.length} sessions`;
  el('agents-running').textContent = running.length;
  el('agents-total').textContent = `${sessions.length} sessions seen`;
  el('agents-cost').textContent = totalCost > 0 ? `$${totalCost.toFixed(2)}` : '—';

  el('agents-session-list').innerHTML = sessions.length ? sessions.map(s => {
    const chIcon = CHANNEL_ICON[s.channel] || CHANNEL_ICON.unknown;
    const isRunning = s.status === 'running' || s.status === 'busy';
    const statusClass = isRunning ? 'ok'
      : s.status === 'stale' ? 'stale'
      : s.status === 'failed' ? 'critical' : 'idle';
    const modelShort = shortModelName(s.model);
    const cost = s.estimatedCostUsd ? `$${s.estimatedCostUsd.toFixed(3)}` : '—';
    const tokens = s.totalTokens ? `${(s.totalTokens / 1000).toFixed(0)}k` : '—';
    return `
    <div class="stack-item${isRunning ? ' live-item' : ''}">
      <div style="display:flex;align-items:center;gap:10px;flex:1;min-width:0">
        <span style="font-size:18px;flex-shrink:0">${chIcon}</span>
        <div style="min-width:0;flex:1">
          <div class="item-title" style="display:flex;align-items:center;gap:6px">
            ${escapeHtml(s.displayName)}
            ${s.currentAction ? `<span class="subtle" style="font-size:11px;font-weight:400">· ${escapeHtml(s.currentAction)}</span>` : ''}
          </div>
          <div class="item-sub subtle" style="font-family:monospace;font-size:11px">${escapeHtml(modelShort)} · ${escapeHtml(s.channel)} · ${timeAgo(new Date(s.updatedAt).toISOString())}</div>
        </div>
      </div>
      <div class="item-right" style="flex-shrink:0;align-items:flex-end;gap:4px">
        <span class="status-pill ${statusClass}">${escapeHtml(s.status)}</span>
        <div class="subtle" style="font-size:11px;text-align:right">${cost} · ${tokens} tok</div>
      </div>
    </div>`;
  }).join('') : '<div class="empty">No sessions in last 48 hours.</div>';
}

async function refreshCurrentView() {
  if (state.currentView === 'overview') await loadOverview();
  if (state.currentView === 'tasks') await loadTasks();
  if (state.currentView === 'agents') await loadAgents();
  if (state.currentView === 'calendar') await loadCalendar();
  if (state.currentView === 'projects') await loadProjects();
  if (state.currentView === 'memory') await loadMemories();
  if (state.currentView === 'docs') await loadDocs();
  if (state.currentView === 'team') await loadTeam();
  if (state.currentView === 'office') await loadOffice();
  if (state.currentView === 'system') await loadSystem();
  if (state.currentView === 'content') await loadContent();
  if (state.currentView === 'council') await loadCouncil();
  if (state.currentView === 'radar') await loadRadar();
  if (state.currentView === 'feedback') await loadFeedback();
  if (state.currentView === 'approvals') await loadApprovals();
  if (state.currentView === 'factory') await loadFactory();
  if (state.currentView === 'pipeline') await loadPipeline();
  if (state.currentView === 'people') await loadPeople();
}

async function navigateTo(view, { updateHash = true } = {}) {
  if (!VIEW_NAMES.includes(view)) return;
  setView(view);
  if (updateHash) {
    const target = `#${view}`;
    if (location.hash !== target) {
      history.replaceState(null, '', target);
    }
  }
  if (view === 'tasks') await loadTasks();
  if (view === 'agents') await loadAgents();
  if (view === 'content') await loadContent();
  if (view === 'calendar') await loadCalendar();
  if (view === 'projects') await loadProjects();
  if (view === 'memory') await loadMemories();
  if (view === 'docs') await loadDocs();
  if (view === 'team') await loadTeam();
  if (view === 'office') await loadOffice();
  if (view === 'system') await loadSystem();
  if (view === 'council') await loadCouncil();
  if (view === 'feedback') await loadFeedback();
  if (view === 'radar') await loadRadar();
  if (view === 'approvals') await loadApprovals();
  if (view === 'factory') await loadFactory();
  if (view === 'pipeline') await loadPipeline();
  if (view === 'people') await loadPeople();
}

document.querySelectorAll('.nav-btn').forEach(btn => btn.addEventListener('click', async () => {
  setView(btn.dataset.view);
  history.replaceState(null, '', `#${btn.dataset.view}`);
  if (btn.dataset.view === 'tasks') await loadTasks();
  if (btn.dataset.view === 'agents') await loadAgents();
  if (btn.dataset.view === 'content') await loadContent();
  if (btn.dataset.view === 'calendar') await loadCalendar();
  if (btn.dataset.view === 'projects') await loadProjects();
  if (btn.dataset.view === 'memory') await loadMemories();
  if (btn.dataset.view === 'docs') await loadDocs();
  if (btn.dataset.view === 'team') await loadTeam();
  if (btn.dataset.view === 'office') await loadOffice();
  if (btn.dataset.view === 'system') await loadSystem();
  if (btn.dataset.view === 'council') await loadCouncil();
  if (btn.dataset.view === 'feedback') await loadFeedback();
  if (btn.dataset.view === 'radar') await loadRadar();
  if (btn.dataset.view === 'approvals') await loadApprovals();
  if (btn.dataset.view === 'factory') await loadFactory();
  if (btn.dataset.view === 'pipeline') await loadPipeline();
  if (btn.dataset.view === 'people') await loadPeople();
}));

document.getElementById('refresh-btn').addEventListener('click', refreshCurrentView);
document.getElementById('audit-mode-btn')?.addEventListener('click', () => {
  localStorage.setItem('mc-audit-mode', isAuditMode() ? '0' : '1');
  updateAuditModeUi();
  showToast(`Audit Mode ${isAuditMode() ? 'enabled' : 'disabled'}`, 'success');
});
document.getElementById('new-task-btn').addEventListener('click', createTask);
document.getElementById('new-feedback-btn').addEventListener('click', createFeedback);
document.getElementById('new-person-btn').addEventListener('click', createPerson);
document.getElementById('task-filters').addEventListener('click', (e) => {
  const btn = e.target.closest('.filter-btn');
  if (!btn) return;
  state.taskFilter = btn.dataset.filter;
  document.querySelectorAll('#task-filters .filter-btn').forEach(node => node.classList.toggle('active', node === btn));
  renderTaskStats();
  renderTasks();
  renderTaskActivity();
});

(function wireTaskModal() {
  const modal = document.getElementById('task-modal');
  const form  = document.getElementById('task-modal-form');
  const cancel = document.getElementById('task-modal-cancel');
  if (!modal || !form || !cancel) return;
  cancel.addEventListener('click', () => modal.close());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = document.getElementById('task-modal-title-input').value.trim();
    if (!title) return;
    const description = document.getElementById('task-modal-desc-input').value.trim();
    const assignee = document.getElementById('task-modal-assignee-input').value.trim() || 'ClawPrime';
    const status = document.getElementById('task-modal-status-input').value;
    const now = new Date().toISOString();
    const newTask = {
      id: `task-${Date.now()}`,
      title,
      description,
      status,
      assignee,
      createdAt: now,
      updatedAt: now,
    };
    state.tasks.unshift(newTask);
    try {
      await saveTasks();
    } catch {
      state.tasks.shift();
      return;
    }
    modal.close();
    renderTaskFilters();
    renderTaskStats();
    renderTasks();
    renderTaskActivity();
  });
})();


// ── Office Floor ──────────────────────────────────────────────────────
const DESK_STATE = {
  working: { label: 'Working',  dot: '#34d399', anim: 'anim-working' },
  resting: { label: 'Resting',  dot: '#fbbf24', anim: '' },
  dormant: { label: 'Dormant',  dot: '#6b7280', anim: '' },
  idle:    { label: 'Idle',     dot: '#9ca3af', anim: '' },
  frozen:  { label: 'Frozen ⚠', dot: '#f87171', anim: 'anim-frozen' },
  done:    { label: 'Done',     dot: '#374151', anim: '' },
};

function deskSessionState(s) {
  if (s.status === 'done') return 'done';
  const ageMins = (Date.now() - (s.updatedAt || 0)) / 60000;
  if (ageMins < 5)    return 'working';
  if (ageMins < 60)   return 'resting';
  if (ageMins < 1440) return 'dormant';
  return 'frozen'; // running but > 24h stale
}

function deskTimeAgo(updatedAt) {
  if (!updatedAt) return '—';
  const mins = Math.floor((Date.now() - updatedAt) / 60000);
  if (mins < 1)   return 'just now';
  if (mins < 60)  return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24)   return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function deskLabel(s) {
  const ch = s.channel || '';
  const dn = s.displayName || '';
  if (ch === 'telegram' && dn.includes('heartbeat')) return 'Heartbeat';
  if (ch === 'telegram') return 'Bimo · Direct';
  if (ch === 'discord')  return dn.replace(/^#/, '').slice(0, 28) || '#channel';
  if (ch === 'webchat' || s.key?.endsWith(':main')) return 'Main · Internal';
  if (s.key?.includes('cron')) {
    const uuid = s.key.split(':').pop();
    return `Cron · ${uuid.slice(0, 8)}`;
  }
  return dn.slice(0, 28) || s.key?.split(':').pop() || 'Session';
}

function deskModelShort(model) {
  if (!model) return '—';
  const m = model.toLowerCase();
  if (m.includes('haiku'))  return 'Haiku';
  if (m.includes('sonnet')) return 'Sonnet';
  if (m.includes('opus'))   return 'Opus';
  if (m.includes('gpt-5'))  return 'GPT-5';
  if (m.includes('gpt-4'))  return 'GPT-4';
  if (m.includes('flash'))  return 'Gemini Flash';
  if (m.includes('gemini')) return 'Gemini';
  return model.split('-').slice(0, 2).join('-');
}

function renderDeskCard(s, agentIcon) {
  const state  = deskSessionState(s);
  const cfg    = DESK_STATE[state];
  const label  = deskLabel(s);
  const timeAg = deskTimeAgo(s.updatedAt);
  const model  = deskModelShort(s.model);
  const cost   = s.estimatedCostUsd != null ? `$${Number(s.estimatedCostUsd).toFixed(2)}` : '';
  return `
    <div class="office-desk state-${state}">
      <div class="desk-top-strip">
        <div class="desk-avatar ${cfg.anim}">${escapeHtml(agentIcon)}</div>
        <div class="desk-monitor">
          <div class="desk-monitor-title">${escapeHtml(label)}</div>
          <div class="desk-monitor-model">${escapeHtml(model)}</div>
        </div>
      </div>
      <div class="desk-footer">
        <span class="desk-state-label">
          <span class="desk-state-dot" style="background:${cfg.dot};display:inline-block;width:6px;height:6px;border-radius:50%;margin-right:3px;vertical-align:middle;"></span>${cfg.label}
        </span>
        <span class="desk-timeago">${timeAg}</span>
        ${cost ? `<span class="desk-cost">${cost}</span>` : ''}
      </div>
    </div>`;
}

function sessionBelongsToAgent(session, agent) {
  const key = session.key || '';
  const agentId = agent.agentId || agent.id || '';
  return key.startsWith(`agent:${agentId}:`);
}

function agentOverallState(agentSessions) {
  if (agentSessions.some(s => deskSessionState(s) === 'working')) return 'working';
  if (agentSessions.some(s => deskSessionState(s) === 'resting')) return 'resting';
  if (agentSessions.some(s => s.status === 'running'))            return 'dormant';
  return 'idle';
}

function renderAgentCard(agent, sessions) {
  const mySessions  = sessions.filter(s => sessionBelongsToAgent(s, agent));
  const overallState = agentOverallState(mySessions);
  const stateCfg    = DESK_STATE[overallState] || DESK_STATE.dormant;
  const running     = mySessions.filter(s => s.status === 'running').length;
  const totalCost   = mySessions.reduce((sum, s) => sum + (s.estimatedCostUsd || 0), 0);
  const model       = mySessions.find(s => s.model)?.model;

  // Bucket sessions — derive room from key (format: agent:ID:CHANNEL:...)
  // Key is authoritative; s.channel can be stale or 'unknown'
  const TERMINAL = new Set(['done', 'failed']);
  const buckets = { telegram: [], discord: [], webchat: [], cron: [], done: [] };
  mySessions.forEach(s => {
    if (TERMINAL.has(s.status)) { buckets.done.push(s); return; }
    const keyChannel = (s.key || '').split(':')[2] || s.channel || '';
    const room = ['telegram','discord','webchat'].includes(keyChannel) ? keyChannel : 'cron';
    buckets[room].push(s);
  });
  buckets.done = buckets.done.slice(0, 4);

  const modifiedRooms = [
    { key: 'telegram', icon: '✈', label: 'Telegram',      accentColor: '#38bdf8' },
    { key: 'discord',  icon: '⋈', label: 'Discord',       accentColor: '#818cf8' },
    { key: 'webchat',  icon: '💬', label: 'Webchat',      accentColor: '#10b981' },
    { key: 'cron',     icon: '⧖', label: 'Server / Cron', accentColor: '#a78bfa' },
    { key: 'done',     icon: '✓', label: 'Archive',       accentColor: '#4b5563' }
  ];

  const rooms = modifiedRooms.map(room => {
    const items = buckets[room.key] || [];
    if (!items.length) return '';
    const desks = items.map(s => renderDeskCard(s, agent.icon || '🤖')).join('');
    return `
      <div class="office-room">
        <div class="office-room-header" style="border-bottom-color:${room.accentColor}33;">
          <span class="room-icon">${room.icon}</span>
          <span class="room-name" style="color:${room.accentColor};">${room.label}</span>
          <span class="room-count">${items.length}</span>
        </div>
        <div class="office-room-floor">${desks}</div>
      </div>`;
  }).join('');

  const noSessions = !mySessions.length;

  return `
    <div class="office-agent-block">
      <div class="office-agent-header" style="border-left:3px solid ${agent.color || '#7dd3fc'};">
        <div class="office-agent-avatar" style="background:${agent.color}22;border-color:${agent.color}44;">
          <span class="desk-avatar ${stateCfg.anim}" style="width:36px;height:36px;font-size:20px;border-color:${agent.color}66;">${escapeHtml(agent.icon || '🤖')}</span>
        </div>
        <div class="office-agent-meta">
          <div class="office-agent-name">${escapeHtml(agent.name)}</div>
          <div class="office-agent-role subtle">${escapeHtml(agent.role)}</div>
        </div>
        <div class="office-agent-status">
          <span class="desk-state-dot" style="background:${stateCfg.dot};width:8px;height:8px;display:inline-block;border-radius:50%;margin-right:5px;vertical-align:middle;"></span>
          <span style="font-size:12px;font-family:monospace;">${stateCfg.label}</span>
          ${running ? `<span class="subtle" style="margin-left:10px;font-size:11px;">${running} running</span>` : ''}
          ${totalCost > 0 ? `<span class="subtle" style="margin-left:10px;font-size:11px;">$${totalCost.toFixed(2)}</span>` : ''}
          ${model ? `<span class="subtle" style="margin-left:10px;font-size:11px;">${deskModelShort(model)}</span>` : ''}
        </div>
      </div>
      ${noSessions
        ? `<div class="office-agent-empty">No sessions</div>`
        : `<div class="office-agent-rooms">${rooms || '<div class="office-agent-empty">All sessions archived</div>'}</div>`
      }
    </div>`;
}

function renderOfficeFloor(sessions, agents) {
  if (!agents.length) return '<div class="empty" style="padding:40px;">No agents configured.</div>';
  return agents.map(agent => renderAgentCard(agent, sessions)).join('');
}

function renderOfficeStats(agents, sessions) {
  const working   = sessions.filter(s => deskSessionState(s) === 'working').length;
  const frozen    = sessions.filter(s => deskSessionState(s) === 'frozen').length;
  const active    = sessions.filter(s => s.status === 'running' && deskSessionState(s) !== 'frozen').length;
  const totalCost = sessions.reduce((sum, s) => sum + (s.estimatedCostUsd || 0), 0);
  const statsEl   = el('network-stats');
  if (!statsEl) return;
  statsEl.innerHTML = [
    { val: agents.length,              label: 'Agents',      color: '' },
    { val: working,                    label: 'Working Now', color: working ? '#34d399' : '' },
    { val: active,                     label: 'Active',      color: '' },
    { val: frozen,                     label: 'Frozen',      color: frozen  ? '#f87171' : '' },
    { val: `$${totalCost.toFixed(2)}`, label: 'Total Cost',  color: '' },
  ].map(({ val, label, color }) => `
    <div class="office-stat-card">
      <div class="osc-val" style="${color ? `color:${color}` : ''}">${val}</div>
      <div class="osc-label">${label}</div>
    </div>`).join('');
}

async function loadOffice() {
  const floor = el('office-floor');
  if (!floor) return;
  const labelEl = el('office-refresh-label');
  const baseLabel = 'Live · refreshes every 10s';

  async function refresh() {
    const [teamRes, sessionsRes] = await Promise.all([
      fetch('/api/mc/team', { credentials: 'include' }),
      fetch('/api/sessions', { credentials: 'include' }),
    ]);
    if (!teamRes.ok)     throw new Error(`team ${teamRes.status}`);
    if (!sessionsRes.ok) throw new Error(`sessions ${sessionsRes.status}`);
    const agents   = (await teamRes.json()).agents   || [];
    const sessions = (await sessionsRes.json()).sessions || [];
    const f = el('office-floor');
    if (f) f.innerHTML = renderOfficeFloor(sessions, agents);
    renderOfficeStats(agents, sessions);
    if (labelEl) {
      labelEl.textContent = baseLabel;
      labelEl.style.color = '';
    }
    window.officeRefreshFails = 0;
  }

  try {
    await refresh();
  } catch(e) {
    floor.innerHTML = `<div class="empty error" style="padding:40px;">Failed: ${escapeHtml(e.message)}</div>`;
  }

  if (!window.officeRefreshInterval) {
    window.officeRefreshFails = 0;
    window.officeRefreshInterval = setInterval(() => {
      if (state.currentView !== 'office') return;
      refresh().catch(err => {
        window.officeRefreshFails = (window.officeRefreshFails || 0) + 1;
        if (labelEl) {
          labelEl.textContent = `⚠ Stale (${window.officeRefreshFails}× failed): ${err.message}`;
          labelEl.style.color = '#f87171';
        }
      });
    }, 10000);
  }
}

// ── Radar ─────────────────────────────────────────────────────────────
function radarModelShort(m) {
  if (!m) return '—';
  return m.replace(/^(claude-cli|openrouter|openai-codex|google|ollama)\//,'')
          .replace(/^anthropic\//,'')
          .replace(/:.*$/,'');
}

function radarTimeAgo(ts) {
  if (!ts) return '—';
  const mins = Math.floor((Date.now() - new Date(ts)) / 60000);
  if (mins < 1)   return 'just now';
  if (mins < 60)  return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24)   return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

async function loadRadar() {
  try {
    const res = await fetch('/api/mc/radar', { credentials: 'include' });
    const { signals: s, events } = await res.json();

    // KPI cards
    const balPct   = s.totalCredits ? Math.round((s.creditBalance / s.totalCredits) * 100) : null;
    const balColor = s.creditBalance < 3 ? '#f87171' : s.creditBalance < 8 ? '#fbbf24' : '#34d399';
    const kpis = [
      {
        label: 'Credit Balance',
        value: s.creditBalance != null ? `$${s.creditBalance.toFixed(2)}` : '—',
        sub: s.burnPerDay != null
          ? `$${s.burnPerDay.toFixed(2)}/day · ${s.daysLeft != null ? s.daysLeft.toFixed(1) + 'd left' : ''}`
          : `of $${s.totalCredits ?? '—'} total`,
        color: balColor,
      },
      {
        label: 'Primary Model',
        value: radarModelShort(s.primaryModel),
        sub: `${s.fallbacks?.length ?? 0} fallbacks · ${s.selectorCount ?? '?'} total`,
        color: '#7dd3fc',
      },
      {
        label: 'System Load',
        value: s.systemLoad != null ? s.systemLoad.toFixed(2) : '—',
        sub: s.memUsedPct != null ? `${s.memUsedPct}% RAM used` : '—',
        color: s.systemLoad > 2 ? '#f87171' : '#34d399',
      },
      {
        label: 'OpenRouter',
        value: s.orHealthy ? 'Online' : 'Error',
        sub: s.snapshotTs ? `Snapshot ${radarTimeAgo(s.snapshotTs)}` : '—',
        color: s.orHealthy ? '#34d399' : '#f87171',
      },
    ];

    el('radar-kpis').innerHTML = kpis.map(k => `
      <div class="panel metric-card">
        <div class="panel-label">${k.label}</div>
        <div class="metric-value" style="color:${k.color};font-size:22px;">${escapeHtml(String(k.value))}</div>
        <div class="metric-sub">${escapeHtml(k.sub)}</div>
      </div>`).join('');

    el('radar-updated').textContent = s.snapshotTs ? `Snapshot ${radarTimeAgo(s.snapshotTs)}` : '—';

    // Signals panel
    const channels = Object.entries(s.channels || {}).filter(([,v]) => v).map(([k]) => k).join(', ');
    const signalRows = [
      { icon: '💳', label: 'Credit', val: s.creditBalance != null ? `$${s.creditBalance.toFixed(2)} remaining (${balPct ?? '?'}%)` : '—', warn: s.creditBalance < 8 },
      { icon: '🤖', label: 'Main model', val: radarModelShort(s.primaryModel) },
      { icon: '🔄', label: 'Main fallbacks', val: (s.fallbacks || []).map(radarModelShort).join(' → ') || '—' },
      { icon: '⏰', label: 'Auto model', val: radarModelShort(s.automationModel) },
      { icon: '🔄', label: 'Auto fallbacks', val: (s.automationFallbacks || []).map(radarModelShort).join(' → ') || '—' },
      { icon: '📡', label: 'Channels', val: channels || '—' },
      { icon: '💾', label: 'RAM', val: s.memUsedPct != null ? `${s.memUsedPct}% used` : '—', warn: s.memUsedPct > 85 },
      { icon: '⚡', label: 'Load', val: s.systemLoad != null ? `${s.systemLoad.toFixed(2)} (1m avg)` : '—', warn: s.systemLoad > 2 },
      { icon: '🔗', label: 'OR Health', val: s.orHealthy ? 'Online ✓' : 'Unreachable ✗', warn: !s.orHealthy },
    ];

    el('radar-signals').innerHTML = signalRows.map(r => `
      <div class="stack-item">
        <div style="display:flex;align-items:center;gap:8px;">
          <span>${r.icon}</span>
          <span class="item-sub subtle">${r.label}</span>
        </div>
        <span class="item-title" style="${r.warn ? 'color:#fbbf24;' : ''};font-size:12px;font-family:monospace;">${escapeHtml(r.val)}</span>
      </div>`).join('');

    // Events panel
    const EVENT_ICON = { 'model-switch': '🔄', 'quota-error': '⚠', 'alert': '🔔' };
    const EVENT_COLOR = { 'model-switch': '#7dd3fc', 'quota-error': '#f87171', 'alert': '#fbbf24' };

    el('radar-events').innerHTML = events.length ? events.map(e => {
      const icon  = EVENT_ICON[e.type] || '●';
      const color = EVENT_COLOR[e.type] || '#94a3b8';
      let desc = '';
      if (e.type === 'model-switch') desc = `${radarModelShort(e.from)} → ${radarModelShort(e.to)}`;
      else if (e.type === 'quota-error') desc = e.detail || 'OpenRouter error';
      else desc = (e.detail || 'Alert')
        .replace(/danger:|warn:|info:/g,'')
        .replace(/quota:[a-z-]+:[^:]+:/gi, 'quota: ')
        .replace(/\d{4}-\d{2}-\d{2}T[\d:.+]+/g,'')
        .replace(/\s+/g,' ').trim().slice(0, 60);
      return `
        <div class="stack-item">
          <div style="display:flex;align-items:center;gap:8px;">
            <span>${icon}</span>
            <span class="item-title" style="color:${color};font-size:12px;">${escapeHtml(desc)}</span>
          </div>
          <span class="subtle" style="font-size:10px;flex-shrink:0;">${radarTimeAgo(e.ts)}</span>
        </div>`;
    }).join('') : '<div class="empty">No recent events.</div>';

  } catch(e) {
    ['radar-kpis','radar-signals','radar-events'].forEach(id => {
      if (el(id)) el(id).innerHTML = `<div class="empty error">Failed: ${escapeHtml(e.message)}</div>`;
    });
  }
}

// ── Initial hash route ────────────────────────────────────────────
(function bootRoute() {
  const hash = (location.hash || '').replace(/^#/, '');
  if (hash && VIEW_NAMES.includes(hash) && hash !== state.currentView) {
    setView(hash);
  }
})();

window.addEventListener('hashchange', () => {
  const hash = (location.hash || '').replace(/^#/, '');
  if (hash && VIEW_NAMES.includes(hash) && hash !== state.currentView) {
    navigateTo(hash, { updateHash: false }).catch(console.error);
  }
});

refreshCurrentView().catch(err => {
  console.error(err);
  el('refresh-status').textContent = err.message;
});
updateAuditModeUi();

async function refreshLiveSystemMetrics() {
  if (!['overview', 'system'].includes(state.currentView)) return;
  try {
    const res = await fetch('/api/system-health', { credentials: 'include' });
    if (!res.ok) throw new Error(`System health API error: ${res.status}`);
    const health = await res.json();
    if (state.currentView === 'overview') {
      renderSystemHealth(health);
      el('refresh-status').textContent = `Updated ${timeAgo(health.timestamp)}`;
      return;
    }
    if (state.currentView === 'system') {
      const h = {
        ...(health.pc || {}),
        hostname: el('sys-hostname')?.textContent || '',
        platform: el('sys-platform')?.textContent || '',
        nodeVersion: el('sys-node-version')?.textContent || '',
      };
      const cpuPct = h.cpuUsage?.percent ?? null;
      const ramPct = h.ram?.percent ?? null;
      const diskPct = h.disk?.percent ?? null;
      const ramStatus = ramPct > 90 ? 'critical' : ramPct > 75 ? 'warn' : 'ok';
      const diskStatus = diskPct > 90 ? 'critical' : diskPct > 80 ? 'warn' : 'ok';
      const cpuStatus = cpuPct > 90 ? 'critical' : cpuPct > 75 ? 'warn' : 'ok';
      el('sys-ram-pct').textContent = ramPct !== null ? `${ramPct}%` : '—';
      el('sys-ram-pct').className = `metric-value status-text ${ramStatus}`;
      el('sys-ram-detail').textContent = h.ram ? `${h.ram.used} / ${h.ram.total} GB` : '—';
      el('sys-cpu-usage').textContent = formatCpuUsage(h.cpuUsage);
      el('sys-cpu-usage').className = `metric-value status-text ${cpuStatus}`;
      el('sys-cpu-usage').title = cpuUsageDetail(h.cpuUsage);
      el('sys-cpu-usage-detail').textContent = cpuUsageDetail(h.cpuUsage);
      el('sys-cpu-temp').textContent = formatCpuTemp(h.cpuTemp);
      el('sys-cpu-temp').title = cpuTempDetail(h.cpuTemp);
      el('sys-disk-pct').textContent = diskPct !== null ? `${diskPct}%` : '—';
      el('sys-disk-pct').className = `metric-value status-text ${diskStatus}`;
      el('sys-disk-detail').textContent = h.disk ? `${h.disk.used} / ${h.disk.total} GB` : '—';
      el('refresh-status').textContent = `Updated ${timeAgo(health.timestamp)}`;
    }
  } catch (err) {
    console.error(err);
  }
}

setInterval(() => {
  if (['overview', 'calendar', 'projects'].includes(state.currentView)) {
    refreshCurrentView().catch(console.error);
  }
}, 60000);

setInterval(() => {
  refreshLiveSystemMetrics().catch(console.error);
}, 5000);

// ── Sidebar scroll position persistence ───────────────────────────
(function persistSidebarScroll() {
  const sidebar = document.querySelector('.sidebar-nav');
  if (!sidebar) return;
  const saved = Number(sessionStorage.getItem('mc-sidebar-scroll') || '0');
  if (saved) sidebar.scrollTop = saved;
  sidebar.addEventListener('scroll', () => {
    sessionStorage.setItem('mc-sidebar-scroll', String(sidebar.scrollTop));
  }, { passive: true });
})();

// ── Projects sort toolbar ─────────────────────────────────────────
(function wireProjectsSort() {
  const toolbar = document.getElementById('projects-sort-toolbar');
  if (!toolbar) return;
  toolbar.addEventListener('click', (e) => {
    const btn = e.target.closest('.filter-btn');
    if (!btn) return;
    state.projectSort = btn.dataset.sort;
    localStorage.setItem('mc-project-sort', state.projectSort);
    toolbar.querySelectorAll('.filter-btn').forEach(b => b.classList.toggle('active', b === btn));
    if (state.projects.length) renderProjects();
  });
})();

// ── Project card click-through to docs ────────────────────────────
(function wireProjectCardLinks() {
  const grid = document.getElementById('projects-grid');
  if (!grid) return;
  const open = (card) => {
    const docPath = card.dataset.docPath;
    if (!docPath) return;
    state.pendingDocPath = docPath;
    navigateTo('docs').catch(console.error);
  };
  grid.addEventListener('click', (e) => {
    const card = e.target.closest('.project-card-link');
    if (card) open(card);
  });
  grid.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const card = e.target.closest('.project-card-link');
    if (card) { e.preventDefault(); open(card); }
  });
})();

// ── Command palette (Ctrl/Cmd+K) and keyboard shortcuts ───────────
(function wireKeyboardShortcuts() {
  const palette = document.getElementById('cmd-palette');
  const input = document.getElementById('cmd-palette-input');
  const list = document.getElementById('cmd-palette-list');
  if (!palette || !input || !list) return;

  let cursor = 0;
  const items = VIEW_NAMES.map(v => ({ id: v, label: v.charAt(0).toUpperCase() + v.slice(1), kind: 'view' }));

  function render(query = '') {
    const q = query.trim().toLowerCase();
    const filtered = q ? items.filter(it => it.label.toLowerCase().includes(q)) : items;
    cursor = Math.min(cursor, Math.max(0, filtered.length - 1));
    list.innerHTML = filtered.map((it, i) => `
      <button type="button" class="cmd-item${i === cursor ? ' active' : ''}" data-view="${escapeHtml(it.id)}">
        <span class="cmd-item-label">${escapeHtml(it.label)}</span>
        <span class="cmd-item-kind">${escapeHtml(it.kind)}</span>
      </button>`).join('') || '<div class="empty">No matches.</div>';
    list._filtered = filtered;
  }

  function open() {
    palette.classList.add('open');
    cursor = 0;
    input.value = '';
    render();
    setTimeout(() => input.focus(), 0);
  }
  function close() { palette.classList.remove('open'); }

  palette.addEventListener('click', (e) => {
    if (e.target === palette) close();
    const btn = e.target.closest('.cmd-item');
    if (btn) { close(); navigateTo(btn.dataset.view).catch(console.error); }
  });
  input.addEventListener('input', () => render(input.value));
  input.addEventListener('keydown', (e) => {
    const filtered = list._filtered || [];
    if (e.key === 'ArrowDown') { e.preventDefault(); cursor = Math.min(filtered.length - 1, cursor + 1); render(input.value); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); cursor = Math.max(0, cursor - 1); render(input.value); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      const pick = filtered[cursor];
      if (pick) { close(); navigateTo(pick.id).catch(console.error); }
    } else if (e.key === 'Escape') { e.preventDefault(); close(); }
  });

  document.addEventListener('keydown', (e) => {
    const inEditable = e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      palette.classList.contains('open') ? close() : open();
      return;
    }
    if (e.key === 'Escape' && palette.classList.contains('open')) {
      e.preventDefault();
      close();
      return;
    }
    if (e.key === '/' && !inEditable && !palette.classList.contains('open')) {
      const view = state.currentView;
      const searchEl = document.querySelector(`#view-${view} input[type="search"]`);
      if (searchEl) { e.preventDefault(); searchEl.focus(); searchEl.select(); }
    }
  });
})();

async function loadSystem() {
  let data;
  try {
    const res = await fetch('/api/system', { credentials: 'include' });
    if (!res.ok) throw new Error(`System API error: ${res.status}`);
    data = await res.json();
  } catch (err) {
    showToast(`System failed to load: ${err.message}`);
    return;
  }

  let reliability = null;
  let modelControl = null;
  try {
    const [relRes, modelRes] = await Promise.all([
      fetch('/api/openclaw/reliability', { credentials: 'include' }),
      fetch('/api/openclaw/model-control', { credentials: 'include' }),
    ]);
    if (relRes.ok) reliability = await relRes.json();
    if (modelRes.ok) modelControl = await modelRes.json();
  } catch (e) {
    console.warn('System auxiliary panels failed:', e.message);
  }

  el('system-last-updated').textContent = `Updated ${timeAgo(data.updatedAt)}`;

  // PC metrics
  const h = data.health || {};
  const ramPct = h.ram?.percent ?? null;
  const diskPct = h.disk?.percent ?? null;
  const cpuPct = h.cpuUsage?.percent ?? null;
  const ramStatus = ramPct > 90 ? 'critical' : ramPct > 75 ? 'warn' : 'ok';
  const diskStatus = diskPct > 90 ? 'critical' : diskPct > 80 ? 'warn' : 'ok';
  const cpuStatus = cpuPct > 90 ? 'critical' : cpuPct > 75 ? 'warn' : 'ok';

  el('sys-ram-pct').textContent = ramPct !== null ? `${ramPct}%` : '—';
  el('sys-ram-pct').className = `metric-value status-text ${ramStatus}`;
  el('sys-ram-detail').textContent = h.ram ? `${h.ram.used} / ${h.ram.total} GB` : '—';

  el('sys-cpu-usage').textContent = formatCpuUsage(h.cpuUsage);
  el('sys-cpu-usage').className = `metric-value status-text ${cpuStatus}`;
  el('sys-cpu-usage').title = cpuUsageDetail(h.cpuUsage);
  el('sys-cpu-usage-detail').textContent = cpuUsageDetail(h.cpuUsage);

  el('sys-cpu-temp').textContent = formatCpuTemp(h.cpuTemp);
  el('sys-cpu-temp').title = cpuTempDetail(h.cpuTemp);

  el('sys-disk-pct').textContent = diskPct !== null ? `${diskPct}%` : '—';
  el('sys-disk-pct').className = `metric-value status-text ${diskStatus}`;
  el('sys-disk-detail').textContent = h.disk ? `${h.disk.used} / ${h.disk.total} GB` : '—';

  // Gateway hero card
  const gw = data.gateway;
  const gwRunning = gw?.service?.runtime?.status === 'running' || gw?.service?.runtime?.state === 'active';
  const gwRpcOk = !!gw?.rpc?.ok;
  const gwHealthy = !!(gw && gwRunning && gwRpcOk);
  const gwHasConfigIssues = !!(gw?.service?.configAudit && gw.service.configAudit.ok === false);
  el('sys-gw-status').textContent = gwHealthy ? (gwHasConfigIssues ? 'WARN' : 'HEALTHY') : (gw ? 'DOWN' : '—');
  el('sys-gw-status').className = `metric-value status-text ${gwHealthy ? (gwHasConfigIssues ? 'warn' : 'ok') : 'critical'}`;
  el('sys-gw-detail').textContent = gw ? `port ${gw.gateway?.port || '?'} · pid ${gw.service?.runtime?.pid || '?'}` : '—';

  // Gateway detail panel
  el('sys-gw-note').textContent = gwRunning ? '● running' : '○ stopped';
  el('sys-gateway').innerHTML = gw ? `
    <div class="kv-row"><span>Status</span><strong class="status-text ${gwRunning ? 'ok' : 'critical'}">${gw.service?.runtime?.state || '—'} / ${gw.service?.runtime?.subState || '—'}</strong></div>
    <div class="kv-row"><span>PID</span><strong>${gw.service?.runtime?.pid || '—'}</strong></div>
    <div class="kv-row"><span>Port</span><strong>${gw.gateway?.port || '—'}</strong></div>
    <div class="kv-row"><span>Bind</span><strong>${gw.gateway?.bindHost || '—'}</strong></div>
    <div class="kv-row"><span>RPC</span><strong class="status-text ${gw.rpc?.ok ? 'ok' : 'critical'}">${gw.rpc?.ok ? 'OK' : 'FAIL'}</strong></div>
    <div class="kv-row"><span>Service</span><strong>${gw.service?.label || '—'}</strong></div>
    <div class="kv-row"><span>Config valid</span><strong class="status-text ${gw.service?.configAudit?.ok ? 'ok' : 'warn'}">${gw.service?.configAudit?.ok ? 'Yes' : 'Issues found'}</strong></div>
  ` : '<div class="empty">Gateway data unavailable</div>';

  // Channels
  const channels = data.channels || [];
  el('sys-channels-note').textContent = `${channels.filter(c => c.running).length}/${channels.length} running`;
  el('sys-channels').innerHTML = channels.length ? channels.map(ch => `
    <div class="stack-item">
      <div>
        <div class="item-title">${escapeHtml(ch.label)}</div>
        <div class="item-sub">${ch.mode ? escapeHtml(ch.mode) : 'bot'} · ${ch.lastStartAt ? 'started ' + timeAgo(new Date(ch.lastStartAt).toISOString()) : 'not started'}${ch.lastError ? ' · ⚠ ' + escapeHtml(String(ch.lastError)) : ''}</div>
      </div>
      <div class="item-right"><span class="status-pill ${ch.running ? 'ok' : 'critical'}">${ch.running ? 'UP' : 'DOWN'}</span></div>
    </div>
  `).join('') : '<div class="empty">No channels configured</div>';

  // Host info
  el('sys-host').innerHTML = `
    <div class="kv-row"><span>Hostname</span><strong>${escapeHtml(h.hostname || '—')}</strong></div>
    <div class="kv-row"><span>Platform</span><strong>${escapeHtml(h.platform || '—')}</strong></div>
    <div class="kv-row"><span>Node.js</span><strong>${escapeHtml(h.nodeVersion || '—')}</strong></div>
    <div class="kv-row"><span>Uptime</span><strong>${h.uptime ? `${Math.floor(h.uptime / 3600)}h ${Math.floor((h.uptime % 3600) / 60)}m` : '—'}</strong></div>
  `;

  // Plugins
  const plugins = data.plugins;
  el('sys-plugins-note').textContent = plugins ? `${plugins.loaded} loaded / ${plugins.total} total` : '—';
  el('sys-plugins').innerHTML = plugins?.list?.length ? plugins.list.map(p => `
    <div class="stack-item">
      <div>
        <div class="item-title">${escapeHtml(p.name || p.id)}</div>
        <div class="item-sub">${escapeHtml(p.id)} · ${escapeHtml(p.origin || '—')} · v${escapeHtml(p.version || '?')}</div>
      </div>
      <div class="item-right"><span class="status-pill ok">${escapeHtml(p.status)}</span></div>
    </div>
  `).join('') : '<div class="empty">No plugins data</div>';

  renderPostUpdateChecklist(data, reliability, modelControl);
  renderModelWarnings(modelControl);
  updateAuditModeUi();
  refreshLiveSystemMetrics().catch(console.error);
}

function renderPostUpdateChecklist(systemData, reliability, modelControl) {
  const checks = [];
  const gw = systemData?.gateway;
  const channels = systemData?.channels || [];
  const plugins = systemData?.plugins || null;
  const cronCheck = (reliability?.checks || []).find(c => /enabled.*failing|cron/i.test(`${c.name || ''} ${c.detail || ''}`));
  const warningCount = reliability?.warnings?.warningCount ?? reliability?.summary?.warn ?? null;
  checks.push({ label: 'Gateway service + RPC', ok: !!(gw?.rpc?.ok && (gw?.service?.runtime?.status === 'running' || gw?.service?.runtime?.state === 'active')), detail: gw?.rpc?.ok ? 'running, RPC reachable' : 'RPC/service issue detected' });
  checks.push({ label: 'Channels', ok: channels.length > 0 && channels.every(c => c.running), detail: `${channels.filter(c => c.running).length}/${channels.length} running` });
  checks.push({ label: 'Plugins loaded', ok: plugins ? plugins.loaded >= Math.max(1, plugins.total - 1) : false, detail: plugins ? `${plugins.loaded}/${plugins.total} loaded` : 'no plugin data' });
  checks.push({ label: 'Cron / factory jobs', ok: !cronCheck || cronCheck.status === 'ok', detail: cronCheck?.detail || 'cron check unavailable' });
  checks.push({ label: 'Delivery queue', ok: !reliability?.queue || Number(reliability.queue.files || 0) === 0, detail: reliability?.queue ? `${reliability.queue.files || 0} queued file(s)` : 'queue check unavailable' });
  checks.push({ label: 'Model selector', ok: !!modelControl?.summary?.total, detail: modelControl?.summary ? `${modelControl.summary.total} models · ${modelControl.summary.attention} need attention` : 'model data unavailable' });
  checks.push({ label: 'Recent warning pressure', ok: !warningCount || warningCount < 10, warn: warningCount >= 10, detail: warningCount == null ? 'warning count unavailable' : `${warningCount} warning-like event(s)` });

  if (el('sys-checklist-note')) {
    const bad = checks.filter(c => !c.ok).length;
    el('sys-checklist-note').textContent = bad ? `${bad} item(s) need review` : 'all key checks passed';
  }
  if (el('sys-update-checklist')) {
    el('sys-update-checklist').innerHTML = checks.map(c => `
      <div class="stack-item">
        <div>
          <div class="item-title">${escapeHtml(c.label)}</div>
          <div class="item-sub">${escapeHtml(c.detail)}</div>
        </div>
        <div class="item-right"><span class="status-pill ${c.ok ? 'ok' : (c.warn ? 'warn' : 'critical')}">${c.ok ? 'OK' : (c.warn ? 'WARN' : 'CHECK')}</span></div>
      </div>
    `).join('');
  }
}

function renderModelWarnings(modelControl) {
  const attention = modelControl?.attention || [];
  if (el('sys-model-note')) {
    el('sys-model-note').textContent = modelControl?.summary ? `${attention.length} attention · ${modelControl.summary.inChain} in route chain` : 'model data unavailable';
  }
  if (!el('sys-model-warnings')) return;
  if (!attention.length) {
    el('sys-model-warnings').innerHTML = '<div class="empty">No provider/model warnings.</div>';
    return;
  }
  el('sys-model-warnings').innerHTML = attention.slice(0, 8).map(m => {
    const status = m.status || 'warn';
    const pill = status === 'blocked' || status === 'broken' ? 'critical' : 'warn';
    return `
      <div class="stack-item">
        <div>
          <div class="item-title">${escapeHtml(m.alias || m.model || 'unknown')}</div>
          <div class="item-sub">${escapeHtml(m.provider || 'provider')} · ${escapeHtml(m.lastKind || status)}${m.inChain ? ' · in route chain' : ''}</div>
          ${m.lastPreview ? `<div class="item-sub subtle" style="margin-top:3px;">${escapeHtml(m.lastPreview.slice(0, 160))}</div>` : ''}
        </div>
        <div class="item-right"><span class="status-pill ${pill}">${escapeHtml(status)}</span></div>
      </div>`;
  }).join('');
}

const COUNCIL_STATUS_CLASS = {
  'Approved': 'status-ok',
  'Executed': 'status-running',
  'Decided': 'status-running',
  'Pending': 'status-warn',
  'Blocked': 'status-err',
};

function renderCouncilList(items, query) {
  const q = (query || '').toLowerCase().trim();
  const filtered = q ? items.filter(it =>
    (it.title || '').toLowerCase().includes(q) ||
    (it.summary || '').toLowerCase().includes(q) ||
    (it.rationale || '').toLowerCase().includes(q) ||
    (it.date || '').includes(q) ||
    (it.status || '').toLowerCase().includes(q)
  ) : items;

  const countEl = el('council-count');
  if (countEl) countEl.textContent = q ? `${filtered.length} of ${items.length} decisions` : `${items.length} decisions`;

  const listEl = el('council-list');
  if (!listEl) return;
  if (!filtered.length) {
    listEl.innerHTML = q ? '<div class="empty">No matching decisions.</div>' : '<div class="empty">No decisions found.</div>';
    return;
  }

  listEl.innerHTML = filtered.map((item, i) => {
    const cls = COUNCIL_STATUS_CLASS[item.status] || 'status-ok';
    return `
      <article class="reader-card" data-council-idx="${i}">
        <div style="display:flex;align-items:flex-start;gap:6px;">
          <div style="min-width:0;flex:1;">
            <div class="item-title" style="font-size:13px;margin-bottom:2px;">${escapeHtml(item.title)}</div>
            ${item.summary ? `<div class="item-sub subtle" style="font-size:11px;">${escapeHtml(item.summary)}</div>` : ''}
          </div>
          <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex-shrink:0;">
            <span class="status-badge ${cls}">${escapeHtml(item.status)}</span>
            ${item.date ? `<div class="subtle" style="font-size:10px;">${escapeHtml(item.date)}</div>` : ''}
          </div>
        </div>
      </article>`;
  }).join('');

  listEl.querySelectorAll('.reader-card').forEach(card => {
    card.addEventListener('click', () => {
      listEl.querySelectorAll('.reader-card').forEach(c => c.classList.remove('active'));
      card.classList.add('active');
      openCouncilReader(filtered[+card.dataset.councilIdx]);
    });
  });

  const first = listEl.querySelector('.reader-card');
  if (first) first.click();
}

function openCouncilReader(item) {
  const reader = el('council-reader');
  if (!reader) return;
  const cls = COUNCIL_STATUS_CLASS[item.status] || 'status-ok';
  reader.innerHTML = `
    <div class="reader-header-meta">
      <div class="reader-icon">⚖️</div>
      <div style="min-width:0;">
        <h2 style="margin-bottom:4px;font-size:17px;line-height:1.3;">${escapeHtml(item.title)}</h2>
        ${item.summary ? `<div class="item-sub" style="font-size:12px;color:#94a3b8;">${escapeHtml(item.summary)}</div>` : ''}
        <div class="item-sub subtle" style="font-size:11px;margin-top:4px;display:flex;gap:8px;align-items:center;">
          <span>${escapeHtml(item.date || '')}</span>
          <span class="status-badge ${cls}">${escapeHtml(item.status)}</span>
        </div>
      </div>
    </div>
    <div style="padding:16px 0;">${renderMarkdownSimple(item.content || '')}</div>`;
}

async function loadCouncil() {
  try {
    const res = await fetch('/api/mc/council', { credentials: 'include' });
    const data = await res.json();
    const items = data.entries || [];

    renderCouncilList(items, '');

    const searchEl = el('council-search');
    if (searchEl) {
      searchEl.addEventListener('input', () => renderCouncilList(items, searchEl.value));
    }
  } catch(e) {
    if(el('council-list')) el('council-list').innerHTML = `<div class="empty error">Failed to load: ${e.message}</div>`;
  }
}

async function loadFeedback() {
  try {
    const res = await fetch('/api/mc/feedback', { credentials: 'include' });
    const data = await res.json();
    const items = data.entries || [];
    const typePill = { bug: 'critical', idea: 'ok', note: 'idle', praise: 'warn' };
    const typeIcon = { bug: '🐛', idea: '💡', note: '📝', praise: '⭐' };
    const listEl = el('feedback-list');
    if (!listEl) return;
    if (!items.length) { listEl.innerHTML = '<div class="empty">No feedback logged yet.</div>'; return; }
    listEl.innerHTML = items.map((item, i) => {
      const type = item.type || 'note';
      const pill = typePill[type] || 'idle';
      const icon = typeIcon[type] || '📝';
      const dateStr = item.date ? new Date(item.date).toLocaleDateString('en-GB', { day:'numeric', month:'short', year:'numeric' }) : '';
      return `
      <div class="stack-item" data-feedback-index="${i}">
        <div style="flex:1;min-width:0;">
          <div class="item-title" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span>${icon} ${escapeHtml(item.subject || 'Feedback')}</span>
            <span class="status-pill ${pill}" style="font-size:10px;padding:1px 6px;">${type}</span>
          </div>
          ${item.notes ? `<div class="item-sub" style="margin-top:3px;">${escapeHtml(item.notes)}</div>` : ''}
        </div>
        <div style="text-align:right;flex-shrink:0;padding-left:12px;">
          <div class="subtle" style="font-size:11px;">${escapeHtml(dateStr)}</div>
          <button data-write-action="delete-feedback" onclick="deleteFeedback(${i})" style="margin-top:4px;font-size:10px;background:none;border:none;color:var(--muted);cursor:pointer;padding:0;">✕ remove</button>
        </div>
      </div>`;
    }).join('');
  } catch(e) {
    if(el('feedback-list')) el('feedback-list').innerHTML = `<div class="empty error">Failed to load: ${e.message}</div>`;
  }
}

async function createFeedback() {
  if (!requireWriteAllowed('new feedback')) return;
  const type = (window.prompt('Type (bug / idea / note / praise)', 'note') || 'note').trim().toLowerCase();
  if (!['bug', 'idea', 'note', 'praise'].includes(type)) { showToast('Invalid type — use bug, idea, note, or praise'); return; }
  const subject = window.prompt('Subject');
  if (!subject) return;
  const notes = window.prompt('Notes (optional)') || '';
  const entry = { type, subject, notes, date: new Date().toISOString() };
  try {
    const res = await fetch('/api/mc/feedback', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(entry) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    showToast('Feedback saved', 'success');
    await loadFeedback();
  } catch(e) {
    showToast(`Failed to save: ${e.message}`);
  }
}

async function deleteFeedback(index) {
  if (!requireWriteAllowed('remove feedback')) return;
  if (!window.confirm('Remove this feedback entry?')) return;
  try {
    const res = await fetch('/api/mc/feedback', { credentials: 'include' });
    const data = await res.json();
    data.entries.splice(index, 1);
    await fetch('/api/mc/feedback/replace', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    await loadFeedback();
  } catch(e) {
    showToast(`Failed to delete: ${e.message}`);
  }
}

function renderComingSoon(view) {
  const container = el('view-' + view);
  if (!container) return;
  container.innerHTML = `
    <div class="page-head">
      <div>
        <div class="eyebrow">Module</div>
        <h2 style="text-transform: capitalize;">${view}</h2>
      </div>
    </div>
    <div class="empty" style="margin-top: 40px; border: 1px dashed var(--border); border-radius: 8px; padding: 60px; background: var(--panel);">
      <h3 style="margin-bottom: 8px;">Coming Soon</h3>
      <p class="subtle">The ${view} function is currently under development.</p>
    </div>
  `;
}

async function loadApprovals() {
  try {
    const res = await fetch('/api/mc/approvals', { credentials: 'include' });
    const data = await res.json();
    const items = data.entries || [];
    
    if (el('approvals-count')) {
      el('approvals-count').textContent = `${items.length} active policies`;
    }
    
    el('approvals-list').innerHTML = items.length ? items.map(item => `
      <div class="panel" style="margin-bottom: 12px;">
        <div class="panel-header">
          <div style="display: flex; justify-content: space-between; align-items: center; width: 100%;">
            <div>
              <h3>${escapeHtml(item.title || 'Policy')}</h3>
              <span class="panel-note">${escapeHtml(item.type || '')}</span>
            </div>
            <div class="status-badge status-ok">${escapeHtml(item.status || 'Active')}</div>
          </div>
        </div>
        <div class="kv-list" style="padding: 12px 16px;">
          <div style="font-size: 13px; color: var(--fg);">${escapeHtml(item.details || '')}</div>
        </div>
      </div>
    `).join('') : '<div class="empty">No approval policies configured.</div>';
  } catch(e) {
    if (el('approvals-count')) el('approvals-count').textContent = 'Error';
    if (el('approvals-list')) el('approvals-list').innerHTML = `<div class="empty error">Failed to load: ${e.message}</div>`;
  }
}

async function loadFactory() {
  try {
    const res = await fetch('/api/cron', { credentials: 'include' });
    const data = await res.json();
    const jobs = data.jobs || [];

    const activeJobs = jobs.filter(j => j.enabled);
    const disabledJobs = jobs.filter(j => !j.enabled);
    const failingCount = activeJobs.filter(j => j.consecutiveErrors > 0).length;

    let nextJob = null, nextTime = Infinity;
    let lastRanJob = null, lastRanTime = 0;
    activeJobs.forEach(j => {
      if (j.nextRunAtMs && j.nextRunAtMs < nextTime) { nextTime = j.nextRunAtMs; nextJob = j; }
      if (j.lastRunAtMs && j.lastRunAtMs > lastRanTime) { lastRanTime = j.lastRunAtMs; lastRanJob = j; }
    });

    if (el('factory-active')) el('factory-active').textContent = activeJobs.length;
    if (el('factory-failing')) {
      el('factory-failing').textContent = failingCount;
      el('factory-failing').className = `metric-value ${failingCount > 0 ? 'status-text critical' : ''}`;
    }
    if (el('factory-next')) el('factory-next').textContent = nextJob ? timeFromNow(nextJob.nextRunAtMs) : '—';
    if (el('factory-next-name')) el('factory-next-name').textContent = nextJob ? escapeHtml(nextJob.name || 'Unnamed') : 'None';
    if (el('factory-last-ran')) el('factory-last-ran').textContent = lastRanJob ? timeAgo(lastRanJob.lastRunAtMs) : '—';
    if (el('factory-last-ran-name')) el('factory-last-ran-name').textContent = lastRanJob ? escapeHtml(lastRanJob.name || 'Unnamed') : 'None';
    if (el('factory-summary')) el('factory-summary').textContent = `${activeJobs.length} active · ${failingCount > 0 ? failingCount + ' failing' : 'all healthy'}`;

    const renderJob = (j) => {
      const isOk = j.lastRunStatus === 'ok';
      const isFailing = j.consecutiveErrors > 0;
      const pillClass = isFailing ? 'critical' : (isOk ? 'ok' : 'idle');
      const pillLabel = isFailing ? `${j.consecutiveErrors} errors` : (isOk ? 'OK' : (j.lastRunStatus || 'pending'));
      const deliveryBadge = j.lastDeliveryStatus === 'delivered'
        ? `<span class="status-pill ok" style="font-size:10px;padding:1px 6px;">delivered</span>`
        : j.lastDeliveryStatus === 'not-delivered'
        ? `<span class="status-pill idle" style="font-size:10px;padding:1px 6px;">silent</span>`
        : '';
      const durationStr = j.lastDurationMs ? `${(j.lastDurationMs / 1000).toFixed(1)}s` : null;
      const channelStr = j.deliveryChannel ? `→ ${j.deliveryChannel}` : '';

      return `
      <div class="stack-item">
        <div style="flex:1;min-width:0;">
          <div class="item-title" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            ${escapeHtml(j.name || j.id)}
            <span class="status-pill ${pillClass}" style="font-size:10px;padding:1px 6px;">${escapeHtml(pillLabel)}</span>
            ${deliveryBadge}
          </div>
          ${j.description ? `<div class="item-sub" style="margin-top:2px;">${escapeHtml(j.description)}</div>` : ''}
          <div class="item-sub" style="margin-top:3px;">
            <span>${escapeHtml(j.schedule)}</span>
            ${j.tz && j.tz !== 'UTC' ? `<span class="subtle"> (${escapeHtml(j.tz)})</span>` : ''}
            ${channelStr ? `<span class="subtle"> · ${escapeHtml(channelStr)}</span>` : ''}
            ${j.agentId ? `<span class="subtle"> · agent: ${escapeHtml(j.agentId)}</span>` : ''}
          </div>
          ${isFailing && j.lastError ? `<div class="item-sub" style="margin-top:3px;color:var(--error);font-size:11px;">⚠ ${escapeHtml(j.lastError)}</div>` : ''}
        </div>
        <div style="text-align:right;flex-shrink:0;padding-left:12px;">
          <div class="subtle" style="font-size:11px;">Last: ${j.lastRunAtMs ? timeAgo(j.lastRunAtMs) : 'Never'}${durationStr ? ` (${durationStr})` : ''}</div>
          <div class="subtle" style="font-size:11px;">Next: ${j.nextRunAtMs ? timeFromNow(j.nextRunAtMs) : '—'}</div>
        </div>
      </div>`;
    };

    if (el('factory-active-count')) el('factory-active-count').textContent = `${activeJobs.length} job${activeJobs.length !== 1 ? 's' : ''}`;
    if (el('factory-jobs-active')) {
      el('factory-jobs-active').innerHTML = activeJobs.length
        ? activeJobs.map(renderJob).join('')
        : '<div class="empty">No active jobs.</div>';
    }

    if (el('factory-disabled-count')) el('factory-disabled-count').textContent = `${disabledJobs.length} job${disabledJobs.length !== 1 ? 's' : ''}`;
    if (el('factory-jobs-disabled')) {
      el('factory-jobs-disabled').innerHTML = disabledJobs.length
        ? disabledJobs.map(renderJob).join('')
        : '<div class="empty">None.</div>';
    }
    const disabledPanel = el('factory-disabled-panel');
    if (disabledPanel) disabledPanel.style.display = disabledJobs.length ? '' : 'none';

  } catch(e) {
    if(el('factory-jobs-active')) el('factory-jobs-active').innerHTML = `<div class="empty error">Failed to load factory data: ${e.message}</div>`;
  }
}

async function loadPipeline() {
  try {
    const [sessRes, modelRes] = await Promise.all([
      fetch('/api/sessions', { credentials: 'include' }),
      fetch('/api/openclaw/model-health', { credentials: 'include' })
    ]);
    const sessData = await sessRes.json();
    const modelData = await modelRes.json();

    const sessions = sessData.sessions || [];
    const models = (modelData.models || []).filter(m => m.status !== 'unknown');

    const now = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
    if (el('pipeline-updated')) el('pipeline-updated').textContent = `Updated ${now}`;

    const channelIcon = { telegram: '✈', discord: '◈', cron: '⏱', webchat: '◻' };

    const sessionEl = el('pipeline-sessions');
    if (sessionEl) {
      sessionEl.innerHTML = sessions.length
        ? sessions.map(s => {
            const isActive = s.status === 'running' || s.status === 'busy';
            const pillCls = isActive ? 'ok' : s.status === 'stale' ? 'stale' : 'idle';
            const icon = channelIcon[s.channel] || '·';
            const meta = [
              s.totalTokens ? `${Math.round(s.totalTokens / 1000)}k tok` : null,
              s.estimatedCostUsd ? `$${s.estimatedCostUsd.toFixed(3)}` : null
            ].filter(Boolean).join(' · ');
            return `
            <div class="stack-item">
              <div style="flex:1;min-width:0;">
                <div class="item-title" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                  <span>${escapeHtml(s.displayName)}</span>
                  <span class="status-pill ${pillCls}" style="font-size:10px;padding:1px 6px;">${escapeHtml(s.status || 'idle')}</span>
                </div>
                <div class="item-sub" style="margin-top:3px;">
                  <span>${icon} ${escapeHtml(s.channel)}</span>
                  ${s.currentAction ? `<span class="subtle"> · ${escapeHtml(s.currentAction)}</span>` : ''}
                </div>
                ${meta ? `<div class="item-sub" style="margin-top:2px;">${escapeHtml(meta)}</div>` : ''}
              </div>
              <div style="text-align:right;flex-shrink:0;padding-left:12px;">
                <div class="subtle" style="font-size:11px;">${s.updatedAt ? timeAgo(s.updatedAt) : '—'}</div>
              </div>
            </div>`;
          }).join('')
        : '<div class="empty">No recent sessions.</div>';
    }

    const modelEl = el('pipeline-events');
    if (modelEl) {
      const statusOrder = { blocked: 0, broken: 1, warn: 2, ok: 3, seen: 4 };
      const pillMap = { ok: 'ok', blocked: 'critical', broken: 'critical', warn: 'warn', seen: 'idle' };
      const sorted = [...models].sort((a, b) => (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9));
      modelEl.innerHTML = sorted.length
        ? sorted.map(m => {
            const alias = m.alias || m.model.split('/').pop();
            const kindLabel = m.lastKind ? m.lastKind.replace(/_/g, ' ') : null;
            return `
            <div class="stack-item">
              <div style="flex:1;min-width:0;">
                <div class="item-title" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                  <span>${escapeHtml(alias)}</span>
                  <span class="status-pill ${pillMap[m.status] || 'idle'}" style="font-size:10px;padding:1px 6px;">${m.status}</span>
                </div>
                <div class="item-sub" style="margin-top:3px;">
                  <span>${m.successes} ok · ${m.failures} fail</span>
                  ${kindLabel ? `<span class="subtle"> · ${escapeHtml(kindLabel)}</span>` : ''}
                </div>
              </div>
              <div style="text-align:right;flex-shrink:0;padding-left:12px;">
                <div class="subtle" style="font-size:11px;">${m.lastEventTime ? timeAgo(new Date(m.lastEventTime).getTime()) : '—'}</div>
              </div>
            </div>`;
          }).join('')
        : '<div class="empty">No model events.</div>';
    }
  } catch (e) {
    if (el('pipeline-sessions')) el('pipeline-sessions').innerHTML = `<div class="empty error">Failed to load pipeline: ${e.message}</div>`;
  }
}

async function loadPeople() {
  try {
    const res = await fetch('/api/mc/people', { credentials: 'include' });
    const data = await res.json();
    const contacts = data.contacts || [];

    const missionEl = el('people-mission-text');
    if (missionEl) missionEl.textContent = '"People behind the operation — team, vendors, stakeholders."';

    const countEl = el('people-count');
    if (countEl) countEl.textContent = `People (${contacts.length})`;

    const grid = el('people-grid');
    if (!grid) return;

    const channelIcon = { Telegram: '✈', Discord: '◈', WhatsApp: '📱', Email: '✉', Phone: '📞' };

    grid.innerHTML = contacts.length ? contacts.map((p, i) => {
      const icon = p.icon || '👤';
      const color = p.color || '#94a3b8';
      const chIcon = channelIcon[p.channel] || '·';
      return `
      <div class="agent-card">
        <div class="agent-header">
          <div class="agent-avatar" style="background:${color}22;border-color:${color}4d;font-size:22px">${icon}</div>
          <div class="agent-info">
            <h3>${escapeHtml(p.name)}</h3>
            <div class="agent-role">${escapeHtml(p.role)}${p.org ? ` · ${escapeHtml(p.org)}` : ''}</div>
          </div>
        </div>
        ${p.notes ? `<div class="agent-desc">${escapeHtml(p.notes)}</div>` : ''}
        <div class="agent-meta">
          ${p.channel ? `<div class="agent-meta-row"><span class="agent-meta-label">Contact</span><span class="agent-meta-value">${chIcon} ${escapeHtml(p.channel)}${p.contact ? ` · ${escapeHtml(p.contact)}` : ''}</span></div>` : ''}
        </div>
        <div class="agent-skills" style="justify-content:space-between;align-items:center">
          <div>${(p.tags || []).map(t => `<span class="skill-tag">${escapeHtml(t)}</span>`).join('')}</div>
          <button data-write-action="delete-person" onclick="deletePerson(${i})" style="font-size:10px;background:none;border:none;color:var(--muted);cursor:pointer;padding:0;">✕ remove</button>
        </div>
      </div>`;
    }).join('') : '<div class="empty">No contacts yet. Add one with the button above.</div>';
  } catch (e) {
    if (el('people-grid')) el('people-grid').innerHTML = `<div class="empty error">Failed to load: ${e.message}</div>`;
  }
}

async function createPerson() {
  if (!requireWriteAllowed('new contact')) return;
  const name = window.prompt('Name');
  if (!name) return;
  const role = window.prompt('Role / title') || '';
  const org = window.prompt('Organization (optional)') || '';
  const channel = (window.prompt('Contact channel (Telegram / Discord / WhatsApp / Email / Phone)', 'Telegram') || 'Telegram').trim();
  const contact = window.prompt(`${channel} handle / number (optional)`) || '';
  const tags = (window.prompt('Tags, comma-separated (e.g. vendor, team)', '') || '').split(',').map(t => t.trim()).filter(Boolean);
  const notes = window.prompt('Notes (optional)') || '';
  const icons = ['👤','👩','👨','🧑','💼','🏢','🤝','⭐'];
  const icon = icons[Math.floor(Math.random() * icons.length)];
  const colors = ['#7dd3fc','#86efac','#fbbf24','#f472b6','#a78bfa','#34d399','#fb923c'];
  const color = colors[Math.floor(Math.random() * colors.length)];
  const entry = { id: `person-${Date.now()}`, name, role, org, channel, contact, tags, notes, icon, color };
  try {
    const res = await fetch('/api/mc/people', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(entry) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    showToast('Contact added', 'success');
    await loadPeople();
  } catch (e) {
    showToast(`Failed to save: ${e.message}`);
  }
}

async function deletePerson(index) {
  if (!requireWriteAllowed('remove contact')) return;
  if (!window.confirm('Remove this contact?')) return;
  try {
    const res = await fetch('/api/mc/people', { credentials: 'include' });
    const data = await res.json();
    data.contacts.splice(index, 1);
    await fetch('/api/mc/people/replace', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    await loadPeople();
  } catch (e) {
    showToast(`Failed to delete: ${e.message}`);
  }
}
