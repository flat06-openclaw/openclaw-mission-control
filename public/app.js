'use strict';

const VIEW_NAMES = ['overview','tasks','agents','content','approvals','council','calendar','projects','memory','docs','people','office','team','system','radar','factory','pipeline','feedback'];

const state = {
  currentView: 'overview',
  taskFilter: 'all',
  taskStatusFilter: null,
  tasks: [],
  taskBoard: null,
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
// Only allow plain hex colors before interpolating into a style="" attribute. User-editable
// records (team/people) supply `color`; an unvalidated value could break out of the attribute
// and inject markup (stored XSS). Anything else falls back to a neutral slate.
function safeColor(value, fallback = '#94a3b8') {
  return /^#[0-9a-fA-F]{3,8}$/.test(String(value ?? '')) ? String(value) : fallback;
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

// ── Shared UI state helpers ───────────────────────────────────────
function setSkeleton(id, rows = 3) {
  const node = el(id);
  if (node) node.innerHTML = Array.from({ length: rows }, () => '<div class="skeleton-row"></div>').join('');
}
// Skeleton only on first paint (container empty / showing an empty-state), so periodic
// auto-refresh doesn't flash skeletons over already-rendered content.
function setSkeletonIfEmpty(id, rows = 3) {
  const node = el(id);
  if (node && (!node.children.length || node.querySelector(':scope > .empty'))) setSkeleton(id, rows);
}
function setEmptyState(id, msg = 'Nothing here yet') {
  const node = el(id);
  if (node) node.innerHTML = `<div class="empty">${escapeHtml(msg)}</div>`;
}
function setErrorState(id, msg = 'Failed to load') {
  const node = el(id);
  if (node) node.innerHTML = `<div class="empty error">${escapeHtml(msg)}</div>`;
}
function debounce(fn, ms = 200) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}
function matchesQuery(haystack, query) {
  if (!query) return true;
  return String(haystack ?? '').toLowerCase().includes(String(query).toLowerCase());
}

// Minimal inline SVG sparkline from a numeric series.
function sparklineSvg(values, { width = 160, height = 34, stroke = 'var(--accent)' } = {}) {
  const nums = values.filter(v => Number.isFinite(v));
  if (nums.length < 2) return '<span class="subtle" style="font-size:11px">not enough history</span>';
  const min = Math.min(...nums), max = Math.max(...nums);
  const range = max - min || 1;
  const pts = values.map((v, i) => {
    const x = (i / (values.length - 1)) * width;
    const y = height - ((Number.isFinite(v) ? v : min) - min) / range * height;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  return `<svg class="sparkline" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/></svg>`;
}

// Reusable modal <dialog> form builder. Replaces the window.prompt() chains.
// fields: [{ name, label, type:'text'|'textarea'|'select'|'color', options?, value?, required?, placeholder?, rows? }]
function openFormDialog({ title, fields, submitLabel = 'Save', onSubmit }) {
  const dlg = document.createElement('dialog');
  dlg.className = 'mc-dialog';
  const controls = fields.map(f => {
    const id = `fld-${f.name}`;
    let control;
    if (f.type === 'textarea') {
      control = `<textarea id="${id}" rows="${f.rows || 3}" ${f.required ? 'required' : ''} ${f.placeholder ? `placeholder="${escapeHtml(f.placeholder)}"` : ''}>${escapeHtml(f.value || '')}</textarea>`;
    } else if (f.type === 'select') {
      control = `<select id="${id}">${(f.options || []).map(o => `<option value="${escapeHtml(o)}" ${o === f.value ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('')}</select>`;
    } else {
      control = `<input id="${id}" type="${f.type || 'text'}" value="${escapeHtml(f.value || '')}" ${f.required ? 'required' : ''} ${f.placeholder ? `placeholder="${escapeHtml(f.placeholder)}"` : ''}>`;
    }
    return `<label class="mc-field"><span>${escapeHtml(f.label)}</span>${control}</label>`;
  }).join('');
  dlg.innerHTML = `
    <form class="mc-dialog-form">
      <h3>${escapeHtml(title)}</h3>
      ${controls}
      <div class="mc-dialog-actions">
        <button type="button" class="secondary-btn" data-cancel>Cancel</button>
        <button type="submit" class="primary-btn">${escapeHtml(submitLabel)}</button>
      </div>
    </form>`;
  document.body.appendChild(dlg);
  const cleanup = () => { try { dlg.close(); } catch {} dlg.remove(); };
  dlg.querySelector('[data-cancel]').addEventListener('click', cleanup);
  dlg.addEventListener('cancel', cleanup);
  dlg.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const values = {};
    fields.forEach(f => { values[f.name] = dlg.querySelector(`#fld-${f.name}`).value.trim(); });
    const missing = fields.find(f => f.required && !values[f.name]);
    if (missing) { showToast(`${missing.label} is required`, 'error'); return; }
    try { await onSubmit(values); cleanup(); }
    catch (err) { showToast(err.message || 'Save failed', 'error'); }
  });
  dlg.showModal();
  const first = dlg.querySelector('input,textarea,select');
  if (first) first.focus();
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
      window.sessionPollInterval = setInterval(loadTasks, 15000);
    }
  } else {
    if (window.sessionPollInterval) {
      clearInterval(window.sessionPollInterval);
      window.sessionPollInterval = null;
    }
  }
}

async function loadOverview() {
  setSkeletonIfEmpty('billing-breakdown', 4);
  setSkeletonIfEmpty('quota-events', 3);
  setSkeletonIfEmpty('switch-events', 3);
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

  const fal = data.fal || {};
  const falBalEl = el('fal-balance');
  const falDetEl = el('fal-detail');
  if (falBalEl) {
    falBalEl.textContent = Number.isFinite(fal.creditBalance) ? fmtMoney(fal.creditBalance, 'USD') : '—';
    if (Number.isFinite(fal.creditBalance)) {
      falBalEl.style.color = fal.creditBalance < 1 ? '#f87171' : fal.creditBalance < 3 ? '#fbbf24' : '';
    }
  }
  if (falDetEl) falDetEl.textContent = fal.error || (Number.isFinite(fal.creditBalance) ? 'fal.ai pay-per-use balance' : 'No balance data');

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
  const lastAlert = (data.alerts?.lastSent || []).find(a => a.lastSentAt);
  el('alerts-detail').textContent = data.alerts?.enabled
    ? (lastAlert ? `Last alert ${timeAgo(lastAlert.lastSentAt)} · ${escapeHtml((lastAlert.key || '').replace('focused-alert:', '') || 'alert')}` : 'No alerts sent yet · quota + switching')
    : 'Telegram alert scheduler disabled';

  // Best-effort credit burn-rate / days-left on the OpenRouter card (reuses Radar history math).
  if (Number.isFinite(or.creditBalance)) {
    fetch('/api/mc/radar', { credentials: 'include' })
      .then(r => r.ok ? r.json() : null)
      .then(rd => {
        const s = rd?.signals;
        if (s && s.burnPerDay > 0 && Number.isFinite(s.daysLeft)) {
          const detailEl = el('or-detail');
          if (detailEl) detailEl.textContent += ` · ${fmtMoney(s.burnPerDay)}/day · ~${Math.round(s.daysLeft)}d left`;
        }
      })
      .catch(() => {});
  }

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
    const res = await fetch('/api/mc/task-board', { credentials: 'include' });
    if (!res.ok) throw new Error(`Task board API error: ${res.status}`);
    const data = await res.json();
    state.taskBoard = data;
    state.tasks = data.tasks || [];
  } catch (err) {
    showToast(`Tasks failed to load: ${err.message}`);
    return;
  }
  renderTaskFilters();
  renderTaskStats();
  renderTasks();
  await loadSessionActivity();
}

function taskFilterKey(task) {
  if (state.taskFilter === 'all') return true;
  if (state.taskFilter === 'source:manual') return task.source === 'manual';
  if (state.taskFilter === 'source:openclaw') return task.source === 'openclaw';
  if (state.taskFilter.startsWith('assignee:')) return task.assignee === state.taskFilter.slice('assignee:'.length);
  return task.assignee === state.taskFilter;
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
  const validKeys = new Set(['all', 'source:openclaw', 'source:manual', ...assignees.map(a => 'assignee:' + a)]);
  if (!validKeys.has(state.taskFilter) && !seen.has(state.taskFilter)) state.taskFilter = 'all';
  const chips = [
    ['all', 'All'],
    ['source:openclaw', 'OpenClaw'],
    ['source:manual', 'Manual'],
    ...assignees.map(a => ['assignee:' + a, a]),
  ];
  row.innerHTML = chips.map(([key, label]) =>
    `<button class="filter-btn${state.taskFilter === key ? ' active' : ''}" data-filter="${escapeHtml(key)}">${escapeHtml(label)}</button>`
  ).join('');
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
  return state.tasks.filter(taskFilterKey);
}

function getTaskColumns() {
  return state.taskBoard?.columns || [
    { status: 'Backlog', label: 'Inbox / Backlog' },
    { status: 'In Progress', label: 'Active / In Progress' },
    { status: 'Review', label: 'Waiting / Blocked' },
    { status: 'Done', label: 'Done / Closed' },
  ];
}

function renderTaskStats() {
  const tasks = getFilteredTasks();
  const sources = state.taskBoard?.sources || {};
  const stats = [
    ['Visible', tasks.length, 'filtered cards'],
    ['Active', tasks.filter(t => t.status === 'In Progress').length, 'running work'],
    ['Waiting', tasks.filter(t => t.status === 'Review').length, 'blocked/review'],
    ['OpenClaw', state.taskFilter === 'all' ? (sources.openclawRuns ?? tasks.filter(t => t.source === 'openclaw').length) : tasks.filter(t => t.source === 'openclaw').length, 'auto cards'],
  ];
  const isActive = (label) =>
    (label === 'OpenClaw' && state.taskFilter === 'source:openclaw') ||
    (label === 'Active' && state.taskStatusFilter === 'In Progress') ||
    (label === 'Waiting' && state.taskStatusFilter === 'Review') ||
    (label === 'Visible' && state.taskFilter === 'all' && !state.taskStatusFilter);
  el('task-stats').innerHTML = stats.map(([label, value, sub]) => `
    <div class="panel task-stat-card clickable${isActive(label) ? ' active' : ''}" role="button" tabindex="0" data-stat="${escapeHtml(label)}" title="Filter board">
      <div class="panel-label">${escapeHtml(label)}</div>
      <div class="metric-value metric-sm">${value}</div>
      <div class="metric-sub">${escapeHtml(sub)}</div>
    </div>
  `).join('');
}

function applyTaskStatClick(label) {
  if (label === 'OpenClaw') { state.taskFilter = state.taskFilter === 'source:openclaw' ? 'all' : 'source:openclaw'; state.taskStatusFilter = null; }
  else if (label === 'Visible') { state.taskFilter = 'all'; state.taskStatusFilter = null; }
  else if (label === 'Active') { state.taskStatusFilter = state.taskStatusFilter === 'In Progress' ? null : 'In Progress'; }
  else if (label === 'Waiting') { state.taskStatusFilter = state.taskStatusFilter === 'Review' ? null : 'Review'; }
  renderTaskFilters();
  renderTaskStats();
  renderTasks();
  renderTaskActivity();
}

function taskColumnId(status) {
  return 'col-' + String(status || 'Backlog').replace(/\s+/g, '-').toLowerCase();
}

function taskCardMeta(task) {
  const pieces = [];
  if (task.runtime) pieces.push(task.runtime);
  if (task.rawStatus) pieces.push(task.rawStatus);
  if (task.deliveryStatus && task.deliveryStatus !== 'not_applicable') pieces.push(task.deliveryStatus);
  return pieces.join(' · ');
}

function renderTasks() {
  const columns = getTaskColumns();
  const tasks = getFilteredTasks();
  const kanban = el('kanban');

  kanban.innerHTML = columns.map(({ label, status }) => `
    <div class="kanban-col" data-status="${escapeHtml(status)}">
      <div class="kanban-title-row">
        <div class="kanban-title">${escapeHtml(label)}</div>
        <span class="kanban-count">${tasks.filter(t => t.status === status).length}</span>
      </div>
      <div class="kanban-drop" id="${taskColumnId(status)}"></div>
    </div>
  `).join('');

  // Dim non-matching columns when a status stat-filter is active.
  if (state.taskStatusFilter) {
    kanban.querySelectorAll('.kanban-col').forEach(col => {
      col.classList.toggle('col-dim', col.dataset.status !== state.taskStatusFilter);
      col.classList.toggle('col-highlight', col.dataset.status === state.taskStatusFilter);
    });
  }

  tasks.forEach(task => {
    const root = document.getElementById(taskColumnId(task.status)) || document.getElementById(taskColumnId('Backlog'));
    if (!root) return;
    const card = document.createElement('div');
    const isManual = task.source === 'manual';
    card.className = `task-card source-${escapeHtml(task.source || 'manual')}${isManual ? '' : ' readonly'}`;
    card.draggable = isManual && task.draggable !== false;
    card.dataset.id = task.id;
    const meta = taskCardMeta(task);
    card.innerHTML = `
      <div class="task-card-top">
        <span class="task-source-pill ${isManual ? 'manual' : 'openclaw'}">${escapeHtml(task.sourceLabel || (isManual ? 'Manual' : 'OpenClaw'))}</span>
        <span class="task-id">${escapeHtml(timeAgo(task.updatedAt || task.createdAt))}</span>
      </div>
      <div class="item-title">${escapeHtml(task.title)}</div>
      <div class="item-sub">${escapeHtml(task.description || '')}</div>
      <div class="task-meta">
        <span class="task-assignee">${escapeHtml(task.assignee || '—')}</span>
        <span class="task-id" title="${escapeHtml(task.sessionKey || '')}">${escapeHtml(meta || task.status || '')}</span>
      </div>
      ${isManual ? `<div class="task-card-actions">
        <button class="task-card-btn" data-act="edit" data-write-action="edit-task" title="Edit task">✎</button>
        <button class="task-card-btn" data-act="delete" data-write-action="delete-task" title="Delete task">✕</button>
      </div>` : ''}
    `;
    card.classList.add('clickable');
    card.tabIndex = 0;
    card.addEventListener('click', (e) => {
      const actBtn = e.target.closest('[data-act]');
      if (actBtn) {
        e.stopPropagation();
        if (actBtn.dataset.act === 'edit') openTaskModal(task);
        else if (actBtn.dataset.act === 'delete') deleteManualTask(task.id);
        return;
      }
      openTaskDetail(task);
    });
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); openTaskDetail(task); } });
    if (card.draggable) card.addEventListener('dragstart', e => e.dataTransfer.setData('text/plain', task.id));
    root.appendChild(card);
  });

  document.querySelectorAll('.kanban-drop').forEach(drop => {
    drop.addEventListener('dragover', e => e.preventDefault());
    drop.addEventListener('drop', async e => {
      e.preventDefault();
      if (!requireWriteAllowed('manual task drag/drop update')) return;
      const id = e.dataTransfer.getData('text/plain');
      const col = e.currentTarget.closest('.kanban-col');
      const task = state.tasks.find(item => item.id === id);
      if (!task || !col || task.source !== 'manual') return;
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
  updateAuditModeUi();
}

async function deleteManualTask(id) {
  if (!requireWriteAllowed('delete manual task')) return;
  if (!window.confirm('Delete this manual task?')) return;
  const idx = state.tasks.findIndex(t => t.id === id);
  if (idx < 0) return;
  const [removed] = state.tasks.splice(idx, 1);
  try { await saveTasks(); }
  catch { state.tasks.splice(idx, 0, removed); return; }
  renderTaskFilters();
  renderTaskStats();
  renderTasks();
  renderTaskActivity();
}

function openTaskDetail(task) {
  const dlg = document.createElement('dialog');
  dlg.className = 'mc-dialog';
  const rows = [
    ['Status', task.status],
    ['Source', task.sourceLabel || task.source || '—'],
    ['Assignee', task.assignee || '—'],
    ['Runtime', task.runtime || '—'],
    ['Raw status', task.rawStatus || '—'],
    ['Delivery', (task.deliveryStatus && task.deliveryStatus !== 'not_applicable') ? task.deliveryStatus : '—'],
    ['Session', task.sessionKey || '—'],
    ['Updated', timeAgo(task.updatedAt || task.createdAt)],
  ];
  dlg.innerHTML = `<div class="mc-dialog-form">
    <h3>${escapeHtml(task.title)}</h3>
    ${task.description ? `<div class="item-sub" style="white-space:pre-wrap">${escapeHtml(task.description)}</div>` : ''}
    <div class="kv-list">${rows.map(([k, v]) => `<div class="kv-row"><span>${escapeHtml(k)}</span><strong>${escapeHtml(String(v))}</strong></div>`).join('')}</div>
    <div class="mc-dialog-actions">
      ${task.assignee && task.assignee !== '—' ? `<button type="button" class="secondary-btn" data-office>View in Office</button>` : ''}
      <button type="button" class="primary-btn" data-close>Close</button>
    </div>
  </div>`;
  document.body.appendChild(dlg);
  const cleanup = () => { try { dlg.close(); } catch {} dlg.remove(); };
  dlg.querySelector('[data-close]').addEventListener('click', cleanup);
  dlg.addEventListener('cancel', cleanup);
  const officeBtn = dlg.querySelector('[data-office]');
  if (officeBtn) officeBtn.addEventListener('click', () => { cleanup(); navigateTo('office').catch(console.error); });
  dlg.showModal();
}

function manualTaskPayload(task) {
  return {
    id: task.id,
    title: task.title,
    description: task.description || '',
    status: task.status,
    assignee: task.assignee || 'ClawPrime',
    createdAt: task.createdAt || new Date().toISOString(),
    updatedAt: task.updatedAt || task.createdAt || new Date().toISOString(),
    source: 'manual',
  };
}

async function saveTasks() {
  if (!requireWriteAllowed('manual task save')) throw new Error('Audit Mode is on');
  const manualTasks = state.tasks.filter(t => t.source === 'manual' || !t.source).map(manualTaskPayload);
  try {
    const res = await fetch('/api/mc/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(manualTasks),
      credentials: 'include',
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Save failed: ${res.status}`);
    }
  } catch (err) {
    showToast(`Manual tasks could not be saved: ${err.message}`);
    throw err;
  }
}

function renderTaskActivity() {
  const items = [];
  const tsIso = ms => Number.isFinite(ms) ? new Date(ms).toISOString() : null;

  const running = (state.sessions || [])
    .filter(s => (s.status === 'running' || s.status === 'busy') && Number.isFinite(s.updatedAt))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 4);
  for (const s of running) {
    const model = (s.model || '').split('/').pop();
    items.push({
      label: 'Live',
      title: s.currentAction || `Active on ${s.displayName}`,
      sub: `${s.displayName} · ${model}`,
      time: timeAgo(tsIso(s.updatedAt)),
      live: true,
    });
  }

  const recentRuns = (state.tasks || [])
    .filter(t => t.source === 'openclaw' && t.updatedAt)
    .slice()
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
    .slice(0, 5);
  for (const task of recentRuns) {
    items.push({
      label: 'Run',
      title: task.title,
      sub: `${task.status} · ${task.assignee || 'OpenClaw'}`,
      time: timeAgo(task.updatedAt),
    });
  }

  const recentManual = state.tasks
    .filter(t => t.source === 'manual' && (t.updatedAt || t.createdAt))
    .slice()
    .sort((a, b) => (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || ''))
    .slice(0, 3);
  for (const task of recentManual) {
    items.push({
      label: 'Manual',
      title: task.title,
      sub: `${task.status} · ${task.assignee || '—'}`,
      time: timeAgo(task.updatedAt || task.createdAt),
    });
  }

  if (items.length === 0) {
    for (const task of state.tasks.filter(t => t.status === 'In Progress').slice(0, 4)) {
      items.push({ label: task.source || 'Task', title: task.title, sub: `In Progress · ${task.assignee || '—'}`, time: '—' });
    }
  }

  el('task-activity').innerHTML = items.map(item => `
    <div class="stack-item${item.live ? ' live-item' : ''}">
      <div>
        <div class="item-title">${escapeHtml(item.label)} · ${escapeHtml(item.title)}</div>
        <div class="item-sub">${escapeHtml(item.sub)}</div>
      </div>
      <div class="item-right subtle">${escapeHtml(item.time)}</div>
    </div>
  `).join('') || '<div class="empty">No recent activity.</div>';
}

let editingTaskId = null;
function openTaskModal(task = null) {
  if (!requireWriteAllowed(task ? 'edit manual task' : 'new manual task')) return;
  const modal = document.getElementById('task-modal');
  if (!modal) return;
  editingTaskId = task ? task.id : null;
  const titleEl = document.getElementById('task-modal-title');
  if (titleEl) titleEl.textContent = task ? 'Edit task' : 'New task';
  document.getElementById('task-modal-title-input').value = task?.title || '';
  document.getElementById('task-modal-desc-input').value = task?.description || '';
  document.getElementById('task-modal-assignee-input').value = task?.assignee || '';
  document.getElementById('task-modal-status-input').value = task?.status || 'Backlog';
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

let CAL_FILTER = 'all';
function renderCalendarFilters() {
  const wrap = el('calendar-filters');
  if (!wrap) return;
  const opts = [['all', 'All'], ['enabled', 'Enabled'], ['failing', 'Failing']];
  wrap.innerHTML = opts.map(([k, l]) => `<button class="chip${CAL_FILTER === k ? ' active' : ''}" data-cal="${k}">${l}</button>`).join('');
  wrap.onclick = (e) => { const b = e.target.closest('[data-cal]'); if (b) { CAL_FILTER = b.dataset.cal; renderCalendarFilters(); } };
  applyCalendarFilter();
}
function applyCalendarFilter() {
  const list = el('calendar-jobs');
  if (!list) return;
  list.querySelectorAll('[data-cron-enabled]').forEach(row => {
    const enabled = row.dataset.cronEnabled === '1';
    const failing = row.dataset.cronFailing === '1';
    const show = CAL_FILTER === 'all' ? true : CAL_FILTER === 'enabled' ? enabled : failing;
    row.style.display = show ? '' : 'none';
  });
}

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
    const failing = job.enabled && job.consecutiveErrors > 0;
    return `
    <div class="stack-item" data-cron-enabled="${job.enabled ? 1 : 0}" data-cron-failing="${failing ? 1 : 0}"${dimmed}>
      <div style="min-width:0;flex:1">
        <div class="item-title" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${escapeHtml(job.name)}">${escapeHtml(label)}</div>
        <div class="item-sub">${escapeHtml(sched)} · last ${lastAt}${dur}</div>
        ${failing && job.lastError ? `<div class="row-error">${escapeHtml(String(job.lastError).slice(0, 140))}</div>` : ''}
      </div>
      <div class="item-right" style="flex-shrink:0;align-items:flex-end;gap:4px">
        ${statusPill(job.lastRunStatus, job.consecutiveErrors)}
        <div class="subtle" style="font-size:11px">${job.enabled ? timeFromNow(job.nextRunAtMs) : 'disabled'}</div>
      </div>
    </div>`;
  }).join('') || '<div class="empty">No cron jobs found.</div>';

  renderCalendarFilters();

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

const PROJECT_STATE = { status: 'all', priority: 'all', q: '' };

function renderProjectsFilters() {
  const wrap = el('projects-filterbar');
  if (!wrap) return;
  const statuses = ['all', ...Array.from(new Set(state.projects.map(p => p.status).filter(Boolean)))];
  const priorities = ['all', ...Array.from(new Set(state.projects.map(p => p.priority).filter(Boolean)))];
  wrap.innerHTML = `
    <div class="chip-row" data-group="status">${statuses.map(s => `<button class="chip${PROJECT_STATE.status === s ? ' active' : ''}" data-status="${escapeHtml(s)}">${escapeHtml(s === 'all' ? 'All status' : s)}</button>`).join('')}</div>
    <div class="chip-row" data-group="priority">${priorities.map(p => `<button class="chip${PROJECT_STATE.priority === p ? ' active' : ''}" data-priority="${escapeHtml(p)}">${escapeHtml(p === 'all' ? 'All priority' : p)}</button>`).join('')}</div>`;
  wrap.querySelector('[data-group="status"]').onclick = (e) => { const b = e.target.closest('[data-status]'); if (b) { PROJECT_STATE.status = b.dataset.status; renderProjectsFilters(); renderProjects(); } };
  wrap.querySelector('[data-group="priority"]').onclick = (e) => { const b = e.target.closest('[data-priority]'); if (b) { PROJECT_STATE.priority = b.dataset.priority; renderProjectsFilters(); renderProjects(); } };
}

function renderProjects() {
  let list = state.projects.slice();
  if (PROJECT_STATE.status !== 'all') list = list.filter(p => p.status === PROJECT_STATE.status);
  if (PROJECT_STATE.priority !== 'all') list = list.filter(p => p.priority === PROJECT_STATE.priority);
  if (PROJECT_STATE.q) list = list.filter(p => matchesQuery(`${p.title || ''} ${p.description || ''} ${p.owner || ''}`, PROJECT_STATE.q));
  const sorted = sortProjects(list, state.projectSort);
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
  renderProjectsFilters();
  renderProjects();

  const toolbar = document.getElementById('projects-sort-toolbar');
  if (toolbar) {
    toolbar.querySelectorAll('.filter-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.sort === state.projectSort);
    });
  }
  const search = el('projects-search');
  if (search && !search.dataset.bound) {
    search.dataset.bound = '1';
    search.addEventListener('input', debounce(() => { PROJECT_STATE.q = search.value; renderProjects(); }, 150));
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

async function createMemory() {
  if (!requireWriteAllowed('create memory')) return;
  openFormDialog({
    title: 'New memory',
    submitLabel: 'Create',
    fields: [
      { name: 'name', label: 'Title', required: true, placeholder: 'Short title' },
      { name: 'type', label: 'Type', type: 'select', options: ['note', 'project', 'feedback', 'user', 'reference'], value: 'note' },
      { name: 'description', label: 'Description (one line, used for recall)', placeholder: 'What this is about' },
      { name: 'body', label: 'Content', type: 'textarea', rows: 6, required: true },
    ],
    onSubmit: async (v) => {
      const slug = v.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || `memory-${Date.now()}`;
      const fm = `---\nname: ${slug}\ndescription: ${v.description || ''}\nmetadata:\n  type: ${v.type}\n---\n\n${v.body}\n`;
      const res = await fetch('/api/mc/file', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: `memory/${slug}.md`, content: fm }),
      });
      if (!res.ok) { const b = await res.json().catch(() => ({})); throw new Error(b.error || `HTTP ${res.status}`); }
      showToast('Memory created', 'success');
      await loadMemories();
    },
  });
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
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        raw = data.content || '';
        document.getElementById('docs-reader-body').innerHTML = raw.trim()
          ? renderMarkdownSimple(raw)
          : '<div class="empty">This document is empty.</div>';
      } catch (e) {
        document.getElementById('docs-reader-body').innerHTML = `<div class="empty error">Failed to load: ${escapeHtml(e.message)}</div>`;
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

const CONTENT_DEFAULT_PATH = '/home/flat06';
const contentState = { dir: CONTENT_DEFAULT_PATH, file: null, dirty: false, loaded: false, entries: [] };

function contentIcon(item) {
  if (item.type === 'folder') return '▸';
  if (item.type === 'link') return '↗';
  if (item.editable) return 'MD';
  return '•';
}

function formatFileSize(size) {
  if (size == null) return '';
  if (size < 1024) return size + ' B';
  if (size < 1024 * 1024) return Math.round(size / 1024) + ' KB';
  return (size / 1024 / 1024).toFixed(1) + ' MB';
}

function setContentStatus(text, kind = '') {
  const status = el('content-editor-status');
  if (!status) return;
  status.textContent = text;
  status.className = 'panel-note content-status ' + kind;
}

async function loadContent(pathOverride) {
  initContentExplorer();
  const pathInput = el('content-path');
  const target = pathOverride || pathInput?.value || contentState.dir || CONTENT_DEFAULT_PATH;
  const listEl = el('content-list');
  if (!listEl) return;
  listEl.innerHTML = '<div class="empty">Loading files...</div>';
  try {
    const res = await fetch('/api/mc/fs/list?path=' + encodeURIComponent(target), { credentials: 'include' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to list directory');
    contentState.dir = data.path;
    contentState.loaded = true;
    contentState.entries = data.entries || [];
    if (pathInput) pathInput.value = data.path;
    renderContentBreadcrumb(data.path);
    renderContentList();
  } catch (err) {
    listEl.innerHTML = '<div class="empty error">' + escapeHtml(err.message) + '</div>';
    const countEl = el('content-count');
    if (countEl) countEl.textContent = 'Error';
  }
}

function renderContentList() {
  const q = (el('content-filter')?.value || '').trim();
  const all = contentState.entries || [];
  const entries = all.filter(e => matchesQuery(e.name, q));
  renderContentExplorer(entries);
  const countEl = el('content-count');
  if (countEl) countEl.textContent = q ? `${entries.length} of ${all.length}` : `${all.length} items`;
}

function renderContentBreadcrumb(dir) {
  const bc = el('content-breadcrumb');
  if (!bc) return;
  const parts = String(dir || '/').split('/').filter(Boolean);
  let acc = '';
  const crumbs = [`<span class="crumb" data-path="/" role="button" tabindex="0">/</span>`];
  for (const p of parts) {
    acc += '/' + p;
    crumbs.push(`<span class="crumb-sep">›</span><span class="crumb" data-path="${escapeHtml(acc)}" role="button" tabindex="0">${escapeHtml(p)}</span>`);
  }
  bc.innerHTML = crumbs.join('');
  bc.onclick = (e) => { const c = e.target.closest('.crumb'); if (c) loadContent(c.dataset.path); };
}

function toggleContentPreview() {
  const editor = el('content-editor');
  const preview = el('content-preview');
  const btn = el('content-preview-btn');
  if (!editor || !preview || !contentState.file) return;
  const showPreview = preview.style.display === 'none';
  if (showPreview) {
    preview.innerHTML = renderMarkdownSimple(editor.value || '');
    preview.style.display = '';
    editor.style.display = 'none';
    if (btn) btn.textContent = 'Edit';
  } else {
    preview.style.display = 'none';
    editor.style.display = '';
    if (btn) btn.textContent = 'Preview';
  }
}

function renderContentExplorer(entries) {
  const listEl = el('content-list');
  if (!listEl) return;
  if (!entries.length) {
    listEl.innerHTML = '<div class="empty">Empty folder.</div>';
    return;
  }
  listEl.innerHTML = entries.map((item, i) => {
    const active = contentState.file === item.path ? ' active' : '';
    const meta = item.type === 'folder' ? 'folder' : formatFileSize(item.size);
    return '<button class="content-file-row' + active + '" type="button" data-idx="' + i + '">' +
      '<span class="content-file-icon">' + escapeHtml(contentIcon(item)) + '</span>' +
      '<span class="content-file-name">' + escapeHtml(item.name) + '</span>' +
      '<span class="content-file-meta">' + escapeHtml(meta) + '</span>' +
      '</button>';
  }).join('');
  listEl.querySelectorAll('.content-file-row').forEach(row => {
    row.addEventListener('click', () => openContentItem(entries[+row.dataset.idx]));
  });
}

async function openContentItem(item) {
  if (!item) return;
  if (item.type === 'folder') {
    if (contentState.dirty && !confirm('Discard unsaved changes?')) return;
    await loadContent(item.path);
    return;
  }
  if (!item.editable) {
    setContentStatus('Read-only', 'error');
    return;
  }
  await openContentFile(item.path);
}

async function openContentFile(filePath) {
  if (contentState.dirty && contentState.file !== filePath && !confirm('Discard unsaved changes?')) return;
  setContentStatus('Loading');
  try {
    const res = await fetch('/api/mc/fs/read?path=' + encodeURIComponent(filePath), { credentials: 'include' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to read file');
    contentState.file = data.path;
    contentState.dirty = false;
    el('content-editor-empty').style.display = 'none';
    const editor = el('content-editor');
    editor.style.display = '';
    editor.value = data.content || '';
    // Reset preview toggle back to edit view for the newly opened file.
    const preview = el('content-preview');
    if (preview) preview.style.display = 'none';
    const previewBtn = el('content-preview-btn');
    if (previewBtn) previewBtn.textContent = 'Preview';
    el('content-editor-title').textContent = data.name || data.path;
    el('content-editor-path').textContent = data.path;
    setContentStatus('Loaded', 'saved');
    await loadContent(contentState.dir);
  } catch (err) {
    setContentStatus(err.message, 'error');
  }
}

function contentParentPath(dir) {
  const parts = String(dir || '/').split('/').filter(Boolean);
  if (!parts.length) return '/';
  parts.pop();
  return '/' + parts.join('/');
}

async function saveContentFile() {
  if (!contentState.file) return;
  if (!requireWriteAllowed('save file')) return;
  setContentStatus('Saving');
  try {
    const res = await fetch('/api/mc/fs/write', {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: contentState.file, content: el('content-editor').value }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to save file');
    contentState.dirty = false;
    setContentStatus('Saved', 'saved');
    await loadContent(contentState.dir);
  } catch (err) {
    setContentStatus(err.message, 'error');
  }
}

function initContentExplorer() {
  const pathInput = el('content-path');
  if (pathInput && !pathInput.dataset.bound) {
    pathInput.dataset.bound = '1';
    pathInput.addEventListener('keydown', e => { if (e.key === 'Enter') loadContent(pathInput.value); });
  }
  const goBtn = el('content-go-btn');
  if (goBtn && !goBtn.dataset.bound) {
    goBtn.dataset.bound = '1';
    goBtn.addEventListener('click', () => loadContent(pathInput?.value || contentState.dir));
  }
  const upBtn = el('content-up-btn');
  if (upBtn && !upBtn.dataset.bound) {
    upBtn.dataset.bound = '1';
    upBtn.addEventListener('click', () => loadContent(contentParentPath(contentState.dir)));
  }
  const reloadBtn = el('content-reload-btn');
  if (reloadBtn && !reloadBtn.dataset.bound) {
    reloadBtn.dataset.bound = '1';
    reloadBtn.addEventListener('click', () => contentState.file ? openContentFile(contentState.file) : loadContent(contentState.dir));
  }
  const saveBtn = el('content-save-btn');
  if (saveBtn && !saveBtn.dataset.bound) {
    saveBtn.dataset.bound = '1';
    saveBtn.addEventListener('click', saveContentFile);
  }
  const editor = el('content-editor');
  if (editor && !editor.dataset.bound) {
    editor.dataset.bound = '1';
    editor.addEventListener('input', () => {
      if (!contentState.file) return;
      contentState.dirty = true;
      setContentStatus('Unsaved', 'dirty');
    });
    // Ctrl/Cmd+S saves the open file.
    editor.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveContentFile(); }
    });
  }
  const filter = el('content-filter');
  if (filter && !filter.dataset.bound) {
    filter.dataset.bound = '1';
    filter.addEventListener('input', debounce(renderContentList, 120));
  }
  const previewBtn = el('content-preview-btn');
  if (previewBtn && !previewBtn.dataset.bound) {
    previewBtn.dataset.bound = '1';
    previewBtn.addEventListener('click', toggleContentPreview);
  }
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
  if (!grid) return;

  if (mission) mission.textContent = `"${data.missionStatement || 'No mission statement'}"`;
  if (count) count.textContent = `Team (${data.agents?.length || 0})`;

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
    <div class="agent-card clickable" data-team-agent="${escapeHtml(agent.id || agent.name || '')}" role="button" tabindex="0" title="Open in Office">
      <div class="agent-header">
        <div class="agent-avatar" style="background:${safeColor(agent.color)}22;border-color:${safeColor(agent.color)}4d">${escapeHtml(agent.icon || '🤖')}</div>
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

  // Click a team card to jump to that agent in the Office ops room.
  grid.onclick = (e) => {
    const card = e.target.closest('[data-team-agent]');
    if (!card) return;
    const id = card.dataset.teamAgent;
    if (id) OFFICE_STATE.selectedAgentId = id;
    navigateTo('office').catch(console.error);
  };
  grid.onkeydown = (e) => {
    if (e.key !== 'Enter') return;
    const card = e.target.closest('[data-team-agent]');
    if (card) { e.preventDefault(); if (card.dataset.teamAgent) OFFICE_STATE.selectedAgentId = card.dataset.teamAgent; navigateTo('office').catch(console.error); }
  };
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
    let body = '';
    for (const item of groups[g]) {
      const badge = item.type ? `<span class="mem-type-badge mem-type-${escapeHtml(item.type)}">${escapeHtml(item.type)}</span>` : '';
      body += `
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
    html += `<div class="list-group">
      <div class="list-group-title" data-group-toggle><span class="group-caret">▾</span>${GROUP_ICON[g] || '📄'} ${GROUP_LABEL[g] || g} <span class="subtle">${q ? groups[g].length + ' match' : groups[g].length}</span></div>
      <div class="list-group-body">${body}</div>
    </div>`;
  }

  if (!html) html = '<div class="empty">No memories match your search.</div>';
  listEl.innerHTML = html;

  listEl.querySelectorAll('[data-group-toggle]').forEach(t => {
    t.addEventListener('click', () => t.closest('.list-group').classList.toggle('collapsed'));
  });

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
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (m, label, url) => {
      // `label`/`url` are already HTML-escaped (whole line passed through escapeHtml first),
      // so quotes can't break out of the attribute. Only allow safe URL schemes; otherwise
      // fall back to plain text (no dangerous href injected).
      const u = url.trim();
      if (!/^(https?:\/\/|\/|#|mailto:)/i.test(u)) return `<span class="mem-link">${label}</span>`;
      const ext = /^https?:/i.test(u);
      return `<a class="mem-link" href="${u}"${ext ? ' target="_blank" rel="noopener noreferrer"' : ''}>${label}</a>`;
    });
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

function renderAgentRegistry(agents, sessions = []) {
  // Roll up 48h session cost/tokens per agent so each card shows its real spend.
  const rollup = {};
  for (const s of sessions) {
    const id = officeAgentIdFromSession(s);
    if (!id) continue;
    if (!rollup[id]) rollup[id] = { cost: 0, tokens: 0 };
    rollup[id].cost += s.estimatedCostUsd || 0;
    rollup[id].tokens += s.totalTokens || 0;
  }
  el('agents-configured').textContent = agents.length || '—';
  el('agents-registry-note').textContent = `${agents.length} configured · ${agents.reduce((sum, a) => sum + (a.fallbackModels?.length || 0), 0)} fallbacks`;
  el('agents-registry').innerHTML = agents.length ? agents.map(a => {
    const activeClass = a.runningSessions > 0 ? 'online' : 'idle';
    const fallbacks = a.fallbackModels?.length ? a.fallbackModels.map(m => `<span class="skill-tag">${escapeHtml(shortModelName(m))}</span>`).join('') : '<span class="subtle">No fallback configured</span>';
    const workspace = String(a.workspace || '—').replace('/home/flat06/.openclaw/', '~/.openclaw/');
    const roll = rollup[a.id];
    const spend = roll && (roll.cost > 0 || roll.tokens > 0)
      ? `${roll.cost > 0 ? '$' + roll.cost.toFixed(3) : '$0'} · ${roll.tokens ? (roll.tokens / 1000).toFixed(0) + 'k tok' : '0 tok'}`
      : '—';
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
          <div class="agent-meta-row"><span class="agent-meta-label">Spend (48h)</span><span class="agent-meta-value">${escapeHtml(spend)}</span></div>
        </div>
        <div>
          <div class="agent-meta-label" style="margin-bottom:8px">Fallback chain</div>
          <div class="agent-skills">${fallbacks}</div>
        </div>
      </div>`;
  }).join('') : '<div class="empty">No configured agents found.</div>';
}

// Session roster filter/sort state + renderers
const AGENT_ROSTER = { status: 'all', channel: 'all', sort: 'recent', q: '' };
let agentSessionsCache = [];

function renderAgentRosterControls(sessions) {
  const wrap = el('agents-roster-controls');
  if (!wrap) return;
  const statuses = ['all', ...Array.from(new Set(sessions.map(s => s.status).filter(Boolean)))];
  const channels = ['all', ...Array.from(new Set(sessions.map(s => s.channel).filter(Boolean)))];
  const sorts = [['recent', 'Recent'], ['cost', 'Cost'], ['tokens', 'Tokens']];
  wrap.innerHTML = `
    <div class="chip-row" data-group="status">${statuses.map(s => `<button class="chip${AGENT_ROSTER.status === s ? ' active' : ''}" data-status="${escapeHtml(s)}">${escapeHtml(s === 'all' ? 'All status' : s)}</button>`).join('')}</div>
    <div class="chip-row" data-group="channel">${channels.map(c => `<button class="chip${AGENT_ROSTER.channel === c ? ' active' : ''}" data-channel="${escapeHtml(c)}">${escapeHtml(c === 'all' ? 'All channels' : c)}</button>`).join('')}</div>
    <div class="chip-row" data-group="sort">${sorts.map(([k, l]) => `<button class="chip${AGENT_ROSTER.sort === k ? ' active' : ''}" data-sort="${k}">${escapeHtml(l)}</button>`).join('')}
      <input type="search" class="mc-search" id="agents-roster-search" placeholder="Search sessions…" value="${escapeHtml(AGENT_ROSTER.q)}">
    </div>`;
  wrap.querySelector('[data-group="status"]').onclick = (e) => { const b = e.target.closest('[data-status]'); if (b) { AGENT_ROSTER.status = b.dataset.status; renderAgentRosterControls(agentSessionsCache); renderAgentRoster(); } };
  wrap.querySelector('[data-group="channel"]').onclick = (e) => { const b = e.target.closest('[data-channel]'); if (b) { AGENT_ROSTER.channel = b.dataset.channel; renderAgentRosterControls(agentSessionsCache); renderAgentRoster(); } };
  wrap.querySelector('[data-group="sort"]').onclick = (e) => { const b = e.target.closest('[data-sort]'); if (b) { AGENT_ROSTER.sort = b.dataset.sort; renderAgentRosterControls(agentSessionsCache); renderAgentRoster(); } };
  const search = el('agents-roster-search');
  if (search) search.oninput = debounce(() => { AGENT_ROSTER.q = search.value; renderAgentRoster(); }, 150);
}

function renderAgentRoster() {
  const listEl = el('agents-session-list');
  if (!listEl) return;
  let sessions = agentSessionsCache.slice();
  if (AGENT_ROSTER.status !== 'all') sessions = sessions.filter(s => s.status === AGENT_ROSTER.status);
  if (AGENT_ROSTER.channel !== 'all') sessions = sessions.filter(s => s.channel === AGENT_ROSTER.channel);
  if (AGENT_ROSTER.q) sessions = sessions.filter(s => matchesQuery(`${s.displayName} ${s.currentAction || ''} ${s.model || ''} ${s.channel || ''}`, AGENT_ROSTER.q));
  if (AGENT_ROSTER.sort === 'cost') sessions.sort((a, b) => (b.estimatedCostUsd || 0) - (a.estimatedCostUsd || 0));
  else if (AGENT_ROSTER.sort === 'tokens') sessions.sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0));
  else sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  const note = el('agents-roster-note');
  if (note) note.textContent = `Last 48 hours · ${sessions.length} shown`;

  listEl.innerHTML = sessions.length ? sessions.map((s, i) => {
    const chIcon = CHANNEL_ICON[s.channel] || CHANNEL_ICON.unknown;
    const isRunning = s.status === 'running' || s.status === 'busy';
    const statusClass = isRunning ? 'ok' : s.status === 'stale' ? 'stale' : s.status === 'failed' ? 'critical' : 'idle';
    const modelShort = shortModelName(s.model);
    const cost = s.estimatedCostUsd ? `$${s.estimatedCostUsd.toFixed(3)}` : '—';
    const tokens = s.totalTokens ? `${(s.totalTokens / 1000).toFixed(0)}k` : '—';
    return `
    <div class="stack-item clickable${isRunning ? ' live-item' : ''}" role="button" tabindex="0" data-session-idx="${i}">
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
  }).join('') : '<div class="empty">No sessions match these filters.</div>';

  // store the filtered order for drill-down lookup
  listEl._rosterView = sessions;
  listEl.onclick = (e) => { const row = e.target.closest('[data-session-idx]'); if (row) openSessionDetail(sessions[Number(row.dataset.sessionIdx)]); };
  listEl.onkeydown = (e) => { if (e.key !== 'Enter') return; const row = e.target.closest('[data-session-idx]'); if (row) openSessionDetail(sessions[Number(row.dataset.sessionIdx)]); };
}

function openSessionDetail(s) {
  if (!s) return;
  const dlg = document.createElement('dialog');
  dlg.className = 'mc-dialog';
  const rows = [
    ['Status', s.status || '—'],
    ['Channel', s.channel || '—'],
    ['Model', shortModelName(s.model)],
    ['Current action', s.currentAction || '—'],
    ['Tokens', s.totalTokens ? s.totalTokens.toLocaleString() : '—'],
    ['Est. cost', s.estimatedCostUsd ? `$${s.estimatedCostUsd.toFixed(4)}` : '—'],
    ['Updated', s.updatedAt ? timeAgo(new Date(s.updatedAt).toISOString()) : '—'],
    ['Session key', s.sessionKey || s.key || '—'],
  ];
  dlg.innerHTML = `<div class="mc-dialog-form">
    <h3>${escapeHtml(s.displayName || 'Session')}</h3>
    <div class="kv-list">${rows.map(([k, v]) => `<div class="kv-row"><span>${escapeHtml(k)}</span><strong>${escapeHtml(String(v))}</strong></div>`).join('')}</div>
    <div class="mc-dialog-actions">
      <button type="button" class="secondary-btn" data-office>View in Office</button>
      <button type="button" class="primary-btn" data-close>Close</button>
    </div>
  </div>`;
  document.body.appendChild(dlg);
  const cleanup = () => { try { dlg.close(); } catch {} dlg.remove(); };
  dlg.querySelector('[data-close]').addEventListener('click', cleanup);
  dlg.addEventListener('cancel', cleanup);
  dlg.querySelector('[data-office]').addEventListener('click', () => { cleanup(); navigateTo('office').catch(console.error); });
  dlg.showModal();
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

  renderAgentRegistry(agents, sessions);
  el('agents-updated').textContent = `Updated ${timeAgo(agentsData.updatedAt || new Date().toISOString())} · ${sessions.length} sessions`;
  el('agents-running').textContent = running.length;
  el('agents-total').textContent = `${sessions.length} sessions seen`;
  el('agents-cost').textContent = totalCost > 0 ? `$${totalCost.toFixed(2)}` : '—';

  agentSessionsCache = sessions;
  renderAgentRosterControls(sessions);
  renderAgentRoster();
}

// Single source of truth: view name -> loader. Replaces three duplicated if-ladders
// (navigate, nav-click, refresh) that kept drifting out of sync — which is exactly why
// radar/factory/pipeline had been left out of auto-refresh.
const LOADERS = {
  overview: loadOverview, tasks: loadTasks, agents: loadAgents, content: loadContent,
  approvals: loadApprovals, council: loadCouncil, calendar: loadCalendar, projects: loadProjects,
  memory: loadMemories, docs: loadDocs, people: loadPeople, office: loadOffice, team: loadTeam,
  system: loadSystem, radar: loadRadar, factory: loadFactory, pipeline: loadPipeline, feedback: loadFeedback,
};

// Per-view auto-refresh cadence (ms) for the global tick. Tabs with their own dedicated
// intervals (tasks 15s, office 10s, system 5s live metrics) are intentionally omitted.
const REFRESH_MS = {
  overview: 60000, calendar: 60000, projects: 60000,
  agents: 60000, radar: 30000, factory: 30000, pipeline: 30000,
};
let lastViewRefresh = 0;

async function runLoader(view) {
  const fn = LOADERS[view];
  if (!fn) return;
  try { await fn(); }
  catch (err) { console.error(`loader ${view} failed`, err); }
}

async function refreshCurrentView() {
  lastViewRefresh = Date.now();
  await runLoader(state.currentView);
}

async function navigateTo(view, { updateHash = true } = {}) {
  if (!VIEW_NAMES.includes(view)) return;
  setView(view);
  if (updateHash) {
    const target = `#${view}`;
    if (location.hash !== target) history.replaceState(null, '', target);
  }
  lastViewRefresh = Date.now();
  await runLoader(view);
}

document.querySelectorAll('.nav-btn').forEach(btn =>
  btn.addEventListener('click', () => navigateTo(btn.dataset.view).catch(console.error))
);

document.getElementById('refresh-btn').addEventListener('click', refreshCurrentView);
document.getElementById('audit-mode-btn')?.addEventListener('click', () => {
  localStorage.setItem('mc-audit-mode', isAuditMode() ? '0' : '1');
  updateAuditModeUi();
  showToast(`Audit Mode ${isAuditMode() ? 'enabled' : 'disabled'}`, 'success');
});
document.getElementById('new-task-btn').addEventListener('click', createTask);
document.getElementById('new-feedback-btn').addEventListener('click', createFeedback);
document.getElementById('new-person-btn').addEventListener('click', createPerson);
document.getElementById('new-memory-btn')?.addEventListener('click', createMemory);
document.getElementById('task-filters').addEventListener('click', (e) => {
  const btn = e.target.closest('.filter-btn');
  if (!btn) return;
  state.taskFilter = btn.dataset.filter;
  state.taskStatusFilter = null;
  document.querySelectorAll('#task-filters .filter-btn').forEach(node => node.classList.toggle('active', node === btn));
  renderTaskStats();
  renderTasks();
  renderTaskActivity();
});

// Stat cards double as board filters (click or Enter/Space).
document.getElementById('task-stats')?.addEventListener('click', (e) => {
  const card = e.target.closest('[data-stat]');
  if (card) applyTaskStatClick(card.dataset.stat);
});
document.getElementById('task-stats')?.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const card = e.target.closest('[data-stat]');
  if (card) { e.preventDefault(); applyTaskStatClick(card.dataset.stat); }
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
    if (editingTaskId) {
      const t = state.tasks.find(x => x.id === editingTaskId);
      if (t) {
        const prev = { ...t };
        Object.assign(t, { title, description, status, assignee, updatedAt: now });
        try { await saveTasks(); }
        catch { Object.assign(t, prev); return; }
      }
    } else {
      const newTask = {
        id: `task-${Date.now()}`,
        title,
        description,
        status,
        assignee,
        createdAt: now,
        updatedAt: now,
        source: 'manual',
        sourceLabel: 'Manual',
        draggable: true,
      };
      state.tasks.unshift(newTask);
      try { await saveTasks(); }
      catch { state.tasks.shift(); return; }
    }
    editingTaskId = null;
    modal.close();
    renderTaskFilters();
    renderTaskStats();
    renderTasks();
    renderTaskActivity();
  });
})();


// ── Office Operations Room ────────────────────────────────────────────
const OFFICE_STATE = {
  selectedAgentId: 'main',
  lastAgents: [],
  lastSessions: []
};

const OFFICE_STATUS = {
  working: { label: 'Working', color: '#34d399' },
  resting: { label: 'Recent', color: '#fbbf24' },
  stale: { label: 'Stale', color: '#f87171' },
  failed: { label: 'Failed', color: '#ef4444' },
  done: { label: 'Done', color: '#64748b' },
  idle: { label: 'Idle', color: '#94a3b8' }
};

function officeAgentIdFromSession(session) {
  const m = /^agent:([^:]+):/.exec(session.key || '');
  return m ? m[1] : 'main';
}

function officeSessionState(s) {
  if (s.status === 'failed' || s.status === 'error' || s.abortedLastRun) return 'failed';
  if (s.status === 'stale') return 'stale';
  if (s.status === 'done' || s.status === 'idle') return 'done';
  const ageMins = (Date.now() - (s.updatedAt || 0)) / 60000;
  if (ageMins < 10) return 'working';
  if (ageMins < 60) return 'resting';
  return 'stale';
}

function officeTimeAgo(updatedAt) {
  if (!updatedAt) return '—';
  const mins = Math.floor((Date.now() - updatedAt) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function officeModelShort(model) {
  if (!model) return '—';
  return model
    .replace(/^(claude-cli|openrouter|openai-codex|openai|google|anthropic)\//, '')
    .replace(/^anthropic\//, '')
    .replace('claude-sonnet-4-6', 'Sonnet 4.6')
    .replace('openai/gpt-5.5', 'GPT-5.5')
    .replace('gpt-5.5', 'GPT-5.5');
}

function officeChannelLabel(s) {
  const keyChannel = (s.key || '').split(':')[2];
  const channel = keyChannel || s.channel || 'unknown';
  if (channel === 'subagent') return 'Subagent';
  if (channel === 'telegram') return 'Telegram';
  if (channel === 'discord') return 'Discord';
  if (channel === 'webchat') return 'Webchat';
  if (channel === 'cron') return 'Cron';
  return channel.charAt(0).toUpperCase() + channel.slice(1);
}

function officeSessionTitle(s) {
  const label = s.displayName || s.key || 'Session';
  return label
    .replace(/^telegram:direct:.+$/, 'Telegram direct')
    .replace(/^subagent:/, 'Delegated task · ')
    .replace(/^cron:/, 'Cron · ')
    .replace(/^webchat:/, 'Webchat · ')
    .slice(0, 96);
}

function sessionsForAgent(sessions, agentId) {
  return sessions.filter(s => officeAgentIdFromSession(s) === agentId);
}

function officeAgentStatus(agent, sessions) {
  const mine = sessionsForAgent(sessions, agent.agentId || agent.id || 'main');
  if (mine.some(s => officeSessionState(s) === 'failed')) return 'failed';
  if (mine.some(s => officeSessionState(s) === 'stale')) return 'stale';
  if (mine.some(s => officeSessionState(s) === 'working')) return 'working';
  if (mine.some(s => officeSessionState(s) === 'resting')) return 'resting';
  return agent.status === 'failed' ? 'failed' : 'idle';
}

function renderOfficeStats(agents, sessions) {
  const statsEl = el('network-stats');
  if (!statsEl) return;
  const working = sessions.filter(s => officeSessionState(s) === 'working').length;
  const stale = sessions.filter(s => officeSessionState(s) === 'stale').length;
  const failed = sessions.filter(s => officeSessionState(s) === 'failed').length;
  const running = sessions.filter(s => s.status === 'running' || s.status === 'busy').length;
  const delegated = sessions.filter(s => (s.key || '').includes(':subagent:')).length;
  statsEl.innerHTML = [
    { val: agents.length, label: 'Agents' },
    { val: working, label: 'Working', tone: working ? 'ok' : '' },
    { val: running, label: 'Running' },
    { val: stale, label: 'Stale', tone: stale ? 'warn' : '' },
    { val: failed, label: 'Failed', tone: failed ? 'bad' : '' },
    { val: delegated, label: 'Delegated' }
  ].map(s => `<div class="office-stat-card ${s.tone || ''}"><div class="osc-val">${escapeHtml(String(s.val))}</div><div class="osc-label">${escapeHtml(s.label)}</div></div>`).join('');
}

function renderOfficeRoster(agents, sessions) {
  const roster = el('office-agent-roster');
  if (!roster) return;
  const countEl = el('office-agent-count');
  if (countEl) countEl.textContent = `${agents.length} total`;
  if (!agents.length) {
    roster.innerHTML = '<div class="empty">No agents configured.</div>';
    return;
  }
  if (!agents.some(a => (a.agentId || a.id) === OFFICE_STATE.selectedAgentId)) {
    OFFICE_STATE.selectedAgentId = (agents.find(a => (a.agentId || a.id) === 'main') || agents[0]).agentId || agents[0].id;
  }
  roster.innerHTML = agents.map(agent => {
    const agentId = agent.agentId || agent.id || 'main';
    const mine = sessionsForAgent(sessions, agentId);
    const status = officeAgentStatus(agent, sessions);
    const cfg = OFFICE_STATUS[status] || OFFICE_STATUS.idle;
    const active = agentId === OFFICE_STATE.selectedAgentId ? ' active' : '';
    const last = mine.slice().sort((a,b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
    const model = officeModelShort(agent.model || last?.model);
    return `
      <button class="office-roster-row${active}" type="button" data-agent-id="${escapeHtml(agentId)}">
        <span class="office-roster-avatar" style="border-color:${agent.color || '#64748b'}66;background:${agent.color || '#64748b'}22;">${escapeHtml(agent.icon || '◆')}</span>
        <span class="office-roster-main">
          <span class="office-roster-name">${escapeHtml(agent.name || agentId)}</span>
          <span class="office-roster-role">${escapeHtml(agent.role || 'Agent')}</span>
        </span>
        <span class="office-roster-right">
          <span class="office-status-pill" style="color:${cfg.color};border-color:${cfg.color}55;">${cfg.label}</span>
          <span class="office-roster-model">${escapeHtml(model)}</span>
          <span class="office-roster-time">${escapeHtml(officeTimeAgo(agent.lastActiveMs || last?.updatedAt))}</span>
        </span>
      </button>`;
  }).join('');
  roster.querySelectorAll('.office-roster-row').forEach(row => {
    row.addEventListener('click', () => {
      OFFICE_STATE.selectedAgentId = row.dataset.agentId || 'main';
      renderOfficeAll(OFFICE_STATE.lastAgents, OFFICE_STATE.lastSessions);
    });
  });
}

function renderOfficeDetail(agents, sessions) {
  const detail = el('office-agent-detail');
  if (!detail) return;
  const agent = agents.find(a => (a.agentId || a.id) === OFFICE_STATE.selectedAgentId) || agents[0];
  if (!agent) {
    detail.innerHTML = '<div class="empty">No agent selected.</div>';
    return;
  }
  const agentId = agent.agentId || agent.id || 'main';
  const mine = sessionsForAgent(sessions, agentId).sort((a,b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const live = mine.filter(s => ['working','resting','stale','failed'].includes(officeSessionState(s))).slice(0, 6);
  const recent = mine.slice(0, 10);
  const status = officeAgentStatus(agent, sessions);
  const cfg = OFFICE_STATUS[status] || OFFICE_STATUS.idle;
  const model = officeModelShort(agent.model || mine.find(s => s.model)?.model);
  const runtimeNote = agentId === 'dev-engineer' ? 'Codex native harness expected for implementation work' : agentId === 'main' ? 'Supervisor and Telegram front door' : agent.role || 'Specialist agent';
  detail.innerHTML = `
    <div class="office-agent-hero" style="border-left-color:${agent.color || '#7dd3fc'};">
      <div class="office-agent-hero-icon" style="background:${agent.color || '#7dd3fc'}22;border-color:${agent.color || '#7dd3fc'}55;">${escapeHtml(agent.icon || '◆')}</div>
      <div class="office-agent-hero-main">
        <div class="office-agent-hero-title">${escapeHtml(agent.name || agentId)}</div>
        <div class="office-agent-hero-sub">${escapeHtml(runtimeNote)}</div>
      </div>
      <div class="office-agent-hero-meta">
        <span class="office-status-pill" style="color:${cfg.color};border-color:${cfg.color}55;">${cfg.label}</span>
        <span>Model: ${escapeHtml(model)}</span>
        <span>Last: ${escapeHtml(officeTimeAgo(agent.lastActiveMs || mine[0]?.updatedAt))}</span>
      </div>
    </div>
    <div class="office-detail-grid">
      <div class="office-detail-section">
        <div class="office-section-title">Active Work</div>
        <div class="office-session-list">${live.length ? live.map(renderOfficeSessionRow).join('') : '<div class="office-empty-line">No active work.</div>'}</div>
      </div>
      <div class="office-detail-section">
        <div class="office-section-title">Recent Sessions</div>
        <div class="office-session-list">${recent.length ? recent.map(renderOfficeSessionRow).join('') : '<div class="office-empty-line">No recent sessions.</div>'}</div>
      </div>
    </div>`;
}

function renderOfficeSessionRow(s) {
  const state = officeSessionState(s);
  const cfg = OFFICE_STATUS[state] || OFFICE_STATUS.idle;
  const action = s.currentAction || officeChannelLabel(s);
  const tokens = s.totalTokens ? ` · ${Number(s.totalTokens).toLocaleString()} tok` : '';
  return `
    <div class="office-session-row">
      <span class="office-session-dot" style="background:${cfg.color};"></span>
      <span class="office-session-main">
        <span class="office-session-title">${escapeHtml(officeSessionTitle(s))}</span>
        <span class="office-session-sub">${escapeHtml(action)} · ${escapeHtml(officeModelShort(s.model))}${tokens}</span>
      </span>
      <span class="office-session-meta">${escapeHtml(officeTimeAgo(s.updatedAt))}</span>
    </div>`;
}

function buildOfficeQueue(agents, sessions) {
  const items = [];
  sessions.forEach(s => {
    const state = officeSessionState(s);
    const agentId = officeAgentIdFromSession(s);
    if (state === 'failed') items.push({ severity: 'bad', title: 'Failed session', detail: `${agentId} · ${officeSessionTitle(s)}`, time: s.updatedAt });
    if (state === 'stale') items.push({ severity: 'warn', title: 'Stale session', detail: `${agentId} · last update ${officeTimeAgo(s.updatedAt)}`, time: s.updatedAt });
    if (agentId === 'dev-engineer' && s.model && !/gpt-5\.5|openai\/gpt-5\.5/i.test(s.model)) {
      items.push({ severity: 'warn', title: 'Dev model drift', detail: `dev-engineer used ${officeModelShort(s.model)}`, time: s.updatedAt });
    }
  });
  agents.forEach(agent => {
    const agentId = agent.agentId || agent.id || 'main';
    if (agent.status === 'failed') items.push({ severity: 'bad', title: 'Agent status failed', detail: agent.name || agentId, time: agent.lastActiveMs });
  });
  return items.sort((a,b) => (b.time || 0) - (a.time || 0)).slice(0, 10);
}

function renderOfficeQueue(agents, sessions) {
  const queue = el('office-queue');
  const count = el('office-queue-count');
  if (!queue) return;
  const items = buildOfficeQueue(agents, sessions);
  if (count) count.textContent = `${items.length} open`;
  queue.innerHTML = items.length ? items.map(item => `
    <div class="office-queue-item ${item.severity}">
      <div class="office-queue-title">${escapeHtml(item.title)}</div>
      <div class="office-queue-detail">${escapeHtml(item.detail)}</div>
      <div class="office-queue-time">${escapeHtml(officeTimeAgo(item.time))}</div>
    </div>`).join('') : '<div class="office-empty-line">No immediate agent risks.</div>';
}

function renderOfficeTimeline(sessions) {
  const timeline = el('office-timeline');
  if (!timeline) return;
  const items = sessions.slice().sort((a,b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 24);
  timeline.innerHTML = items.length ? items.map(s => {
    const agentId = officeAgentIdFromSession(s);
    const state = officeSessionState(s);
    const cfg = OFFICE_STATUS[state] || OFFICE_STATUS.idle;
    return `
      <div class="office-timeline-row">
        <span class="office-timeline-time">${escapeHtml(officeTimeAgo(s.updatedAt))}</span>
        <span class="office-session-dot" style="background:${cfg.color};"></span>
        <span class="office-timeline-main">
          <span class="office-timeline-title">${escapeHtml(agentId)} · ${escapeHtml(officeChannelLabel(s))}</span>
          <span class="office-timeline-sub">${escapeHtml(officeSessionTitle(s))} · ${escapeHtml(officeModelShort(s.model))}</span>
        </span>
      </div>`;
  }).join('') : '<div class="office-empty-line">No recent events.</div>';
}

function renderOfficeAll(agents, sessions) {
  OFFICE_STATE.lastAgents = agents;
  OFFICE_STATE.lastSessions = sessions;
  renderOfficeStats(agents, sessions);
  renderOfficeRoster(agents, sessions);
  renderOfficeDetail(agents, sessions);
  renderOfficeQueue(agents, sessions);
  renderOfficeTimeline(sessions);
}

async function loadOffice() {
  const roster = el('office-agent-roster');
  if (!roster) return;
  const labelEl = el('office-refresh-label');
  const baseLabel = 'Live · refreshes every 10s';

  async function refresh() {
    const [teamRes, sessionsRes] = await Promise.all([
      fetch('/api/mc/team', { credentials: 'include' }),
      fetch('/api/sessions', { credentials: 'include' }),
    ]);
    if (!teamRes.ok) throw new Error(`team ${teamRes.status}`);
    if (!sessionsRes.ok) throw new Error(`sessions ${sessionsRes.status}`);
    const agents = (await teamRes.json()).agents || [];
    const sessions = (await sessionsRes.json()).sessions || [];
    renderOfficeAll(agents, sessions);
    if (labelEl) {
      labelEl.textContent = baseLabel;
      labelEl.style.color = '';
    }
    window.officeRefreshFails = 0;
  }

  try {
    await refresh();
  } catch(e) {
    roster.innerHTML = `<div class="empty error">Failed: ${escapeHtml(e.message)}</div>`;
  }

  if (!window.officeRefreshInterval) {
    window.officeRefreshFails = 0;
    window.officeRefreshTick = 0;
    window.officeRefreshInterval = setInterval(() => {
      if (state.currentView !== 'office') return;
      window.officeRefreshTick++;
      // Backoff: after consecutive failures, only retry every (fails+1)th tick (capped) so a
      // persistent error doesn't hammer the endpoint every 10s.
      const fails = window.officeRefreshFails || 0;
      const skip = Math.min(fails, 6);
      if (skip > 0 && (window.officeRefreshTick % (skip + 1)) !== 0) return;
      refresh().catch(err => {
        window.officeRefreshFails = (window.officeRefreshFails || 0) + 1;
        if (labelEl) {
          const waitS = (Math.min(window.officeRefreshFails, 6) + 1) * 10;
          labelEl.textContent = `Stale (${window.officeRefreshFails}× failed, retrying ~${waitS}s): ${err.message}`;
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
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const { signals: s, events } = await res.json();

    // Credit-balance trend from history snapshots (best-effort).
    let balanceSeries = [];
    try {
      const hRes = await fetch('/api/openclaw/history', { credentials: 'include' });
      if (hRes.ok) {
        const h = await hRes.json();
        balanceSeries = (h.snapshots || []).map(sn => sn.openrouter?.creditBalance).filter(v => Number.isFinite(v));
      }
    } catch {}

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
        trend: balanceSeries.length > 1 ? balanceSeries : null,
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
        ${k.trend ? `<div class="sparkline-wrap">${sparklineSvg(k.trend, { stroke: k.color })}</div>` : ''}
      </div>`).join('');

    // Warn visibly if the history snapshot has gone stale (collector stalled).
    const ageMs = s.snapshotTs ? (Date.now() - Date.parse(s.snapshotTs)) : null;
    const stale = ageMs != null && ageMs > 20 * 60 * 1000;
    const updEl = el('radar-updated');
    if (updEl) {
      updEl.textContent = s.snapshotTs ? `${stale ? '⚠ stale · ' : ''}Snapshot ${radarTimeAgo(s.snapshotTs)}` : '—';
      updEl.classList.toggle('stale', stale);
    }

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
      // Use health.pc directly — no need to reconstruct with dead hostname/platform
      // fields (those elements don’t exist as standalone IDs; they’re rendered via
      // innerHTML in loadSystem and are not updated by this live-refresh path).
      const h = health.pc || {};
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
      if (el('sys-cpu-temp-detail')) el('sys-cpu-temp-detail').textContent = cpuTempDetail(h.cpuTemp);
      el('sys-disk-pct').textContent = diskPct !== null ? `${diskPct}%` : '—';
      el('sys-disk-pct').className = `metric-value status-text ${diskStatus}`;
      el('sys-disk-detail').textContent = h.disk ? `${h.disk.used} / ${h.disk.total} GB` : '—';
      el('refresh-status').textContent = `Updated ${timeAgo(health.timestamp)}`;
    }
  } catch (err) {
    console.error(err);
  }
}

// Unified auto-refresh: each view refreshes at its own cadence (REFRESH_MS). Ticks often but
// only fires when the current view is due — so radar/factory/pipeline/agents now stay live too.
setInterval(() => {
  const ms = REFRESH_MS[state.currentView];
  if (!ms) return;
  if (Date.now() - lastViewRefresh >= ms) {
    refreshCurrentView().catch(console.error);
  }
}, 10000);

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

async function renderSystemExtras() {
  // Service health: restart counts + recent warnings (from the service-health endpoint).
  try {
    const res = await fetch('/api/openclaw/service-health', { credentials: 'include' });
    if (res.ok) {
      const d = await res.json();
      const svc = el('sys-services');
      if (svc) svc.innerHTML = (d.services || []).map(s =>
        `<div class="kv-row"><span>${escapeHtml(s.unit.replace('.service', ''))}</span><strong class="status-text ${s.ok ? 'ok' : 'critical'}">${s.ok ? 'up' : (s.activeState || 'down')} · ${s.restarts || 0} restarts</strong></div>`
      ).join('') || '<div class="empty">No services.</div>';
      if (el('sys-svc-note') && d.summary) el('sys-svc-note').textContent = `${d.summary.servicesOk}/${d.summary.servicesTotal} healthy`;
      const warn = el('sys-warnings');
      const ws = d.recentWarnings || [];
      if (warn) warn.innerHTML = ws.length
        ? ws.slice(0, 12).map(w => `<div class="stack-item"><div class="item-sub" style="font-size:11px">${escapeHtml(typeof w === 'string' ? w : (w.message || w.line || w.text || JSON.stringify(w)))}</div></div>`).join('')
        : '<div class="empty">No recent warnings.</div>';
      if (el('sys-warn-note')) el('sys-warn-note').textContent = `${ws.length} in window`;
    }
  } catch {}
  // Resource trends (load + RAM%) from history snapshots.
  try {
    const res = await fetch('/api/openclaw/history', { credentials: 'include' });
    if (res.ok) {
      const snaps = (await res.json()).snapshots || [];
      const load = snaps.map(s => s.system?.load1).filter(Number.isFinite);
      const mem = snaps.map(s => s.system ? Math.round((1 - s.system.freeMemBytes / s.system.totalMemBytes) * 100) : NaN).filter(Number.isFinite);
      const trends = el('sys-trends');
      if (trends) trends.innerHTML =
        `<div class="kv-row"><span>Load (1m)</span><strong>${load.length ? load[load.length - 1].toFixed(2) : '—'}</strong></div><div class="sparkline-wrap">${sparklineSvg(load, { stroke: '#7dd3fc' })}</div>
         <div class="kv-row" style="margin-top:10px"><span>RAM used %</span><strong>${mem.length ? mem[mem.length - 1] + '%' : '—'}</strong></div><div class="sparkline-wrap">${sparklineSvg(mem, { stroke: '#fbbf24' })}</div>`;
    }
  } catch {}
}

async function loadSystem() {
  renderSystemExtras();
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
  if (el('sys-cpu-temp-detail')) el('sys-cpu-temp-detail').textContent = cpuTempDetail(h.cpuTemp);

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
        <div class="item-sub">${ch.mode ? escapeHtml(ch.mode) : 'bot'} · ${ch.lastStartAt ? 'started ' + timeAgo(new Date(ch.lastStartAt).toISOString()) : 'not started'}${ch.liveCheckSource === 'config-only' ? ' · 🔹 config-only' : ''}${ch.lastError ? ' · ⚠ ' + escapeHtml(String(ch.lastError)) : ''}</div>
      </div>
      <div class="item-right"><span class="status-pill ${ch.running ? 'ok' : 'critical'}" title="Source: ${escapeHtml(ch.liveCheckSource || 'config-only')}">${ch.running ? 'UP' : 'DOWN'}</span></div>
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

const councilState = { status: 'all', q: '' };
let councilItemsCache = [];

function renderCouncilFilters(items) {
  const wrap = el('council-filters');
  if (!wrap) return;
  const statuses = ['all', ...Array.from(new Set(items.map(i => i.status).filter(Boolean)))];
  wrap.innerHTML = statuses.map(s => {
    const count = s === 'all' ? items.length : items.filter(i => i.status === s).length;
    return `<button class="chip${councilState.status === s ? ' active' : ''}" data-status="${escapeHtml(s)}">${escapeHtml(s === 'all' ? 'All' : s)}<span class="chip-count">${count}</span></button>`;
  }).join('');
  wrap.onclick = (e) => {
    const b = e.target.closest('[data-status]');
    if (!b) return;
    councilState.status = b.dataset.status;
    renderCouncilFilters(councilItemsCache);
    renderCouncilList(councilItemsCache, councilState.q);
  };
}

function renderCouncilList(items, query) {
  const q = (query || '').toLowerCase().trim();
  councilState.q = query || '';
  let filtered = councilState.status === 'all' ? items : items.filter(it => it.status === councilState.status);
  filtered = q ? filtered.filter(it =>
    (it.title || '').toLowerCase().includes(q) ||
    (it.summary || '').toLowerCase().includes(q) ||
    (it.rationale || '').toLowerCase().includes(q) ||
    (it.date || '').includes(q) ||
    (it.status || '').toLowerCase().includes(q)
  ) : filtered;

  const countEl = el('council-count');
  if (countEl) countEl.textContent = (q || councilState.status !== 'all') ? `${filtered.length} of ${items.length} decisions` : `${items.length} decisions`;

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
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const items = data.entries || [];
    councilItemsCache = items;

    renderCouncilFilters(items);
    renderCouncilList(items, councilState.q);

    const searchEl = el('council-search');
    if (searchEl) {
      // Assign (not addEventListener) so repeat visits don't stack duplicate handlers.
      searchEl.oninput = () => renderCouncilList(items, searchEl.value);
    }
  } catch(e) {
    if(el('council-list')) el('council-list').innerHTML = `<div class="empty error">Failed to load: ${e.message}</div>`;
  }
}

const FEEDBACK_STATE = { type: 'all', q: '' };
let feedbackCache = [];
const FEEDBACK_TYPE_PILL = { bug: 'critical', idea: 'ok', note: 'idle', praise: 'warn' };
const FEEDBACK_TYPE_ICON = { bug: '🐛', idea: '💡', note: '📝', praise: '⭐' };
// Stable key for an entry — prefer id, fall back to date+subject for legacy entries without one.
const feedbackKey = (e) => e.id || `${e.date || ''}::${e.subject || ''}`;

async function loadFeedback() {
  try {
    const res = await fetch('/api/mc/feedback', { credentials: 'include' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    feedbackCache = data.entries || [];
    renderFeedbackControls();
    renderFeedback();
  } catch(e) {
    if(el('feedback-list')) el('feedback-list').innerHTML = `<div class="empty error">Failed to load: ${escapeHtml(e.message)}</div>`;
  }
}

function renderFeedbackControls() {
  const wrap = el('feedback-controls');
  if (!wrap) return;
  const types = ['all', 'bug', 'idea', 'note', 'praise'];
  const counts = {}; for (const e of feedbackCache) counts[e.type] = (counts[e.type] || 0) + 1;
  wrap.innerHTML = `
    <div class="chip-row">${types.map(t => {
      const c = t === 'all' ? feedbackCache.length : (counts[t] || 0);
      return `<button class="chip${FEEDBACK_STATE.type === t ? ' active' : ''}" data-ftype="${t}">${t === 'all' ? 'All' : t}<span class="chip-count">${c}</span></button>`;
    }).join('')}
      <input type="search" class="mc-search" id="feedback-search" placeholder="Search…" value="${escapeHtml(FEEDBACK_STATE.q)}">
    </div>`;
  wrap.querySelector('.chip-row').onclick = (e) => { const b = e.target.closest('[data-ftype]'); if (b) { FEEDBACK_STATE.type = b.dataset.ftype; renderFeedbackControls(); renderFeedback(); } };
  const s = el('feedback-search');
  if (s) s.oninput = debounce(() => { FEEDBACK_STATE.q = s.value; renderFeedback(); }, 150);
}

function renderFeedback() {
  const listEl = el('feedback-list');
  if (!listEl) return;
  let items = feedbackCache.slice();
  if (FEEDBACK_STATE.type !== 'all') items = items.filter(e => (e.type || 'note') === FEEDBACK_STATE.type);
  if (FEEDBACK_STATE.q) items = items.filter(e => matchesQuery(`${e.subject || ''} ${e.notes || ''} ${e.type || ''}`, FEEDBACK_STATE.q));

  const openCount = feedbackCache.filter(e => (e.status || 'open') !== 'resolved').length;
  const note = el('feedback-note');
  if (note) note.textContent = `${feedbackCache.length} total · ${openCount} open`;

  if (!items.length) { listEl.innerHTML = '<div class="empty">No feedback matches these filters.</div>'; return; }
  listEl.innerHTML = items.map(item => {
    const type = item.type || 'note';
    const pill = FEEDBACK_TYPE_PILL[type] || 'idle';
    const icon = FEEDBACK_TYPE_ICON[type] || '📝';
    const resolved = (item.status || 'open') === 'resolved';
    const key = encodeURIComponent(feedbackKey(item));
    const dateStr = item.date ? new Date(item.date).toLocaleDateString('en-GB', { day:'numeric', month:'short', year:'numeric' }) : '';
    return `
      <div class="stack-item${resolved ? ' feedback-resolved' : ''}">
        <div style="flex:1;min-width:0;">
          <div class="item-title" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span>${icon} ${escapeHtml(item.subject || 'Feedback')}</span>
            <span class="status-pill ${pill}" style="font-size:10px;padding:1px 6px;">${type}</span>
            ${resolved ? '<span class="status-pill ok" style="font-size:10px;padding:1px 6px;">resolved</span>' : ''}
          </div>
          ${item.notes ? `<div class="item-sub" style="margin-top:3px;">${escapeHtml(item.notes)}</div>` : ''}
        </div>
        <div style="text-align:right;flex-shrink:0;padding-left:12px;">
          <div class="subtle" style="font-size:11px;">${escapeHtml(dateStr)}</div>
          <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:4px;">
            <button data-write-action="toggle-feedback" data-fkey="${key}" class="link-btn">${resolved ? '↺ reopen' : '✓ resolve'}</button>
            <button data-write-action="delete-feedback" data-fkey="${key}" class="link-btn danger">✕ remove</button>
          </div>
        </div>
      </div>`;
  }).join('');
  listEl.onclick = (e) => {
    const t = e.target.closest('[data-write-action="toggle-feedback"]');
    const d = e.target.closest('[data-write-action="delete-feedback"]');
    if (t) toggleFeedbackStatus(decodeURIComponent(t.dataset.fkey));
    else if (d) deleteFeedbackByKey(decodeURIComponent(d.dataset.fkey));
  };
  updateAuditModeUi();
}

async function saveFeedbackList(entries) {
  const res = await fetch('/api/mc/feedback/replace', {
    method: 'POST', credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entries }),
  });
  if (!res.ok) { const b = await res.json().catch(() => ({})); throw new Error(b.error || `HTTP ${res.status}`); }
}

async function createFeedback() {
  if (!requireWriteAllowed('new feedback')) return;
  openFormDialog({
    title: 'Add feedback',
    submitLabel: 'Save',
    fields: [
      { name: 'type', label: 'Type', type: 'select', options: ['bug', 'idea', 'note', 'praise'], value: 'note' },
      { name: 'subject', label: 'Subject', required: true },
      { name: 'notes', label: 'Notes', type: 'textarea', rows: 4 },
    ],
    onSubmit: async (v) => {
      const res = await fetch('/api/mc/feedback', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(v) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      showToast('Feedback saved', 'success');
      await loadFeedback();
    },
  });
}

async function toggleFeedbackStatus(key) {
  if (!requireWriteAllowed('update feedback')) return;
  const entry = feedbackCache.find(e => feedbackKey(e) === key);
  if (!entry) return;
  entry.status = (entry.status || 'open') === 'resolved' ? 'open' : 'resolved';
  try { await saveFeedbackList(feedbackCache); renderFeedbackControls(); renderFeedback(); }
  catch (e) { showToast(`Failed to update: ${e.message}`); await loadFeedback(); }
}

async function deleteFeedbackByKey(key) {
  if (!requireWriteAllowed('remove feedback')) return;
  if (!window.confirm('Remove this feedback entry?')) return;
  const next = feedbackCache.filter(e => feedbackKey(e) !== key);
  try { await saveFeedbackList(next); feedbackCache = next; renderFeedbackControls(); renderFeedback(); }
  catch (e) { showToast(`Failed to delete: ${e.message}`); }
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
    if (!res.ok) throw new Error('HTTP ' + res.status);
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
          ${(item.approvers && item.approvers.length) ? `<div class="approver-chips">${item.approvers.map(a => `<span class="skill-tag">${escapeHtml(a)}</span>`).join('')}</div>` : ''}
        </div>
      </div>
    `).join('') : '<div class="empty">No approval policies configured.</div>';
  } catch(e) {
    if (el('approvals-count')) el('approvals-count').textContent = 'Error';
    if (el('approvals-list')) el('approvals-list').innerHTML = `<div class="empty error">Failed to load: ${e.message}</div>`;
  }
}

const FACTORY_STATE = { q: '', failingOnly: false };
function renderFactoryControls() {
  const wrap = el('factory-controls');
  if (!wrap) return;
  if (!wrap.dataset.bound) {
    wrap.dataset.bound = '1';
    wrap.innerHTML = `
      <button class="chip" id="factory-failing-toggle">Failing only</button>
      <input type="search" class="mc-search" id="factory-search" placeholder="Search jobs…">`;
    el('factory-failing-toggle').addEventListener('click', () => { FACTORY_STATE.failingOnly = !FACTORY_STATE.failingOnly; loadFactory().catch(console.error); });
    el('factory-search').addEventListener('input', debounce(() => { FACTORY_STATE.q = el('factory-search').value; loadFactory().catch(console.error); }, 200));
  }
  const toggle = el('factory-failing-toggle');
  if (toggle) toggle.classList.toggle('active', FACTORY_STATE.failingOnly);
  const search = el('factory-search');
  if (search && document.activeElement !== search) search.value = FACTORY_STATE.q;
}

async function loadFactory() {
  try {
    const res = await fetch('/api/cron', { credentials: 'include' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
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

    // Failing-first, then soonest next run.
    let viewJobs = activeJobs.slice().sort((a, b) => {
      const fa = a.consecutiveErrors > 0 ? 1 : 0, fb = b.consecutiveErrors > 0 ? 1 : 0;
      if (fa !== fb) return fb - fa;
      return (a.nextRunAtMs || Infinity) - (b.nextRunAtMs || Infinity);
    });
    if (FACTORY_STATE.failingOnly) viewJobs = viewJobs.filter(j => j.consecutiveErrors > 0);
    if (FACTORY_STATE.q) viewJobs = viewJobs.filter(j => matchesQuery(`${j.name || ''} ${j.description || ''} ${j.agentId || ''} ${j.deliveryChannel || ''}`, FACTORY_STATE.q));

    renderFactoryControls();
    if (el('factory-active-count')) el('factory-active-count').textContent = `${viewJobs.length} of ${activeJobs.length} job${activeJobs.length !== 1 ? 's' : ''}`;
    if (el('factory-jobs-active')) {
      el('factory-jobs-active').innerHTML = viewJobs.length
        ? viewJobs.map(renderJob).join('')
        : '<div class="empty">No jobs match.</div>';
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
    if (!sessRes.ok || !modelRes.ok) throw new Error('HTTP ' + (sessRes.ok ? modelRes.status : sessRes.status));
    const sessData = await sessRes.json();
    const modelData = await modelRes.json();

    const sessions = sessData.sessions || [];
    const models = (modelData.models || []).filter(m => m.status !== 'unknown');

    const now = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
    if (el('pipeline-updated')) el('pipeline-updated').textContent = `Updated ${now}`;

    const channelIcon = { telegram: '✈', discord: '◈', cron: '⏱', webchat: '◻' };

    // Merged chronological feed — the distinct "pipeline" view (everything else is detail panels).
    const feedEl = el('pipeline-feed');
    if (feedEl) {
      const feed = [];
      for (const s of sessions) {
        if (!s.updatedAt) continue;
        const active = s.status === 'running' || s.status === 'busy';
        feed.push({
          ts: new Date(s.updatedAt).getTime(),
          kind: 'session',
          pill: active ? 'ok' : s.status === 'stale' ? 'stale' : 'idle',
          title: s.displayName,
          sub: `${channelIcon[s.channel] || '·'} ${s.channel || ''}${s.currentAction ? ' · ' + s.currentAction : ''}`,
        });
      }
      for (const m of models) {
        if (!m.lastEventTime) continue;
        const pillMap = { ok: 'ok', blocked: 'critical', broken: 'critical', warn: 'warn', seen: 'idle' };
        feed.push({
          ts: new Date(m.lastEventTime).getTime(),
          kind: 'model',
          pill: pillMap[m.status] || 'idle',
          title: m.alias || m.model.split('/').pop(),
          sub: `model · ${m.successes} ok · ${m.failures} fail${m.lastKind ? ' · ' + m.lastKind.replace(/_/g, ' ') : ''}`,
        });
      }
      feed.sort((a, b) => b.ts - a.ts);
      feedEl.innerHTML = feed.length ? feed.slice(0, 40).map(f => `
        <div class="stack-item">
          <span class="pipeline-feed-dot ${f.kind}"></span>
          <div style="flex:1;min-width:0;">
            <div class="item-title" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <span>${escapeHtml(f.title)}</span>
              <span class="status-pill ${f.pill}" style="font-size:10px;padding:1px 6px;">${escapeHtml(f.kind)}</span>
            </div>
            <div class="item-sub" style="margin-top:3px;">${escapeHtml(f.sub)}</div>
          </div>
          <div class="subtle" style="font-size:11px;flex-shrink:0;padding-left:12px;">${timeAgo(new Date(f.ts).toISOString())}</div>
        </div>`).join('') : '<div class="empty">No pipeline activity in the last 24 hours.</div>';
    }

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

const PEOPLE_STATE = { tag: 'all', q: '' };
let peopleCache = [];
const PEOPLE_CHANNEL_ICON = { Telegram: '✈', Discord: '◈', WhatsApp: '📱', Email: '✉', Phone: '📞' };

async function loadPeople() {
  try {
    const res = await fetch('/api/mc/people', { credentials: 'include' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    peopleCache = data.contacts || [];
    const missionEl = el('people-mission-text');
    if (missionEl) missionEl.textContent = '"People behind the operation — team, vendors, stakeholders."';
    renderPeopleControls();
    renderPeopleGrid();
  } catch (e) {
    if (el('people-grid')) el('people-grid').innerHTML = `<div class="empty error">Failed to load: ${escapeHtml(e.message)}</div>`;
  }
}

function renderPeopleControls() {
  const wrap = el('people-controls');
  if (!wrap) return;
  const tags = ['all', ...Array.from(new Set(peopleCache.flatMap(p => p.tags || []))).sort()];
  wrap.innerHTML = `
    <div class="chip-row">${tags.map(t => `<button class="chip${PEOPLE_STATE.tag === t ? ' active' : ''}" data-ptag="${escapeHtml(t)}">${escapeHtml(t === 'all' ? 'All' : t)}</button>`).join('')}
      <input type="search" class="mc-search" id="people-search" placeholder="Search people…" value="${escapeHtml(PEOPLE_STATE.q)}">
    </div>`;
  wrap.querySelector('.chip-row').onclick = (e) => { const b = e.target.closest('[data-ptag]'); if (b) { PEOPLE_STATE.tag = b.dataset.ptag; renderPeopleControls(); renderPeopleGrid(); } };
  const s = el('people-search');
  if (s) s.oninput = debounce(() => { PEOPLE_STATE.q = s.value; renderPeopleGrid(); }, 150);
}

function renderPeopleGrid() {
  const grid = el('people-grid');
  if (!grid) return;
  let contacts = peopleCache.slice();
  if (PEOPLE_STATE.tag !== 'all') contacts = contacts.filter(p => (p.tags || []).includes(PEOPLE_STATE.tag));
  if (PEOPLE_STATE.q) contacts = contacts.filter(p => matchesQuery(`${p.name || ''} ${p.role || ''} ${p.org || ''} ${(p.tags || []).join(' ')} ${p.notes || ''}`, PEOPLE_STATE.q));

  const countEl = el('people-count');
  if (countEl) countEl.textContent = `People (${peopleCache.length})`;

  grid.innerHTML = contacts.length ? contacts.map(p => {
    const icon = escapeHtml(p.icon || '👤');
    const color = safeColor(p.color);
    const chIcon = PEOPLE_CHANNEL_ICON[p.channel] || '·';
    const pid = encodeURIComponent(p.id || p.name);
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
          <div style="display:flex;gap:8px;">
            <button data-write-action="edit-person" data-pid="${pid}" class="link-btn">✎ edit</button>
            <button data-write-action="delete-person" data-pid="${pid}" class="link-btn danger">✕ remove</button>
          </div>
        </div>
      </div>`;
  }).join('') : '<div class="empty">No contacts match. Add one with the button above.</div>';

  grid.onclick = (e) => {
    const edit = e.target.closest('[data-write-action="edit-person"]');
    const del = e.target.closest('[data-write-action="delete-person"]');
    if (edit) editPerson(decodeURIComponent(edit.dataset.pid));
    else if (del) deletePersonById(decodeURIComponent(del.dataset.pid));
  };
  updateAuditModeUi();
}

async function savePeopleList(contacts) {
  const res = await fetch('/api/mc/people/replace', {
    method: 'POST', credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contacts }),
  });
  if (!res.ok) { const b = await res.json().catch(() => ({})); throw new Error(b.error || `HTTP ${res.status}`); }
}

function personDialog(existing) {
  const isEdit = !!existing;
  openFormDialog({
    title: isEdit ? 'Edit person' : 'Add person',
    submitLabel: isEdit ? 'Save' : 'Add',
    fields: [
      { name: 'name', label: 'Name', required: true, value: existing?.name },
      { name: 'role', label: 'Role / title', value: existing?.role },
      { name: 'org', label: 'Organization', value: existing?.org },
      { name: 'channel', label: 'Channel', type: 'select', options: ['Telegram', 'Discord', 'WhatsApp', 'Email', 'Phone', ''], value: existing?.channel || 'Telegram' },
      { name: 'contact', label: 'Handle / number', value: existing?.contact },
      { name: 'tags', label: 'Tags (comma-separated)', value: (existing?.tags || []).join(', ') },
      { name: 'notes', label: 'Notes', type: 'textarea', rows: 3, value: existing?.notes },
      { name: 'color', label: 'Color (hex)', type: 'color', value: existing?.color || '#7dd3fc' },
    ],
    onSubmit: async (v) => {
      const tags = v.tags.split(',').map(t => t.trim()).filter(Boolean);
      if (isEdit) {
        const entry = { ...existing, ...v, tags };
        const next = peopleCache.map(p => (p.id || p.name) === (existing.id || existing.name) ? entry : p);
        await savePeopleList(next);
        showToast('Contact updated', 'success');
      } else {
        const entry = { id: `person-${Date.now()}`, ...v, tags, icon: '👤' };
        const res = await fetch('/api/mc/people', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(entry) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        showToast('Contact added', 'success');
      }
      await loadPeople();
    },
  });
}

function createPerson() {
  if (!requireWriteAllowed('new contact')) return;
  personDialog(null);
}

function editPerson(pid) {
  if (!requireWriteAllowed('edit contact')) return;
  const p = peopleCache.find(x => (x.id || x.name) === pid);
  if (p) personDialog(p);
}

async function deletePersonById(pid) {
  if (!requireWriteAllowed('remove contact')) return;
  if (!window.confirm('Remove this contact?')) return;
  const next = peopleCache.filter(p => (p.id || p.name) !== pid);
  try { await savePeopleList(next); peopleCache = next; renderPeopleControls(); renderPeopleGrid(); }
  catch (e) { showToast(`Failed to delete: ${e.message}`); }
}
