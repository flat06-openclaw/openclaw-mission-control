'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, execFileSync } = require('child_process');
const crypto = require('crypto');
const { GoogleAuth } = require('google-auth-library');
const { BigQuery } = require('@google-cloud/bigquery');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const app = express();
app.disable('x-powered-by');
const PORT = 3000;

const OPENCLAW_BASE = '/home/flat06/.openclaw';
const CREDS_BASE = path.join(OPENCLAW_BASE, 'credentials');
const OPENROUTER_KEY = process.env.OPENROUTER_KEY || '';
const FAL_ADMIN_KEY = process.env.FAL_ADMIN_KEY || '';
const GOOGLE_CREDS_FILE = path.join(CREDS_BASE, 'google-cloud-billing.json');
const BILLING_ACCOUNT_ID = '01B619-AB35E9-6D2CD3';
const GOOGLE_PROJECT_ID = 'gen-lang-client-0587222586';
const BQ_DATASET = 'billing_export';
const TUYA_SCRIPT = '/home/flat06/.openclaw/workspace/skills/tuya-smarthome/scripts/tuya_devices.py';
const TUYA_ENV_FILE = path.join(CREDS_BASE, 'tuya.env');


const DASHBOARD_USER = process.env.DASHBOARD_USER || '';
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || '';
const AUTH_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const AUTH_LIMIT_MAX_FAILURES = 8;
const authFailures = new Map();

function clientIp(req) {
  // Prefer the real socket peer. This box is reached directly (Tailscale / LAN) with no
  // trusted reverse proxy, so a client-supplied X-Forwarded-For must NOT be trusted for the
  // auth rate-limiter — otherwise an attacker could rotate the header to evade the lockout.
  return String(req.socket?.remoteAddress || req.headers['x-forwarded-for'] || 'unknown').split(',')[0].trim();
}

// Constant-time credential comparison. Hashing first equalizes length so the comparison
// itself doesn't leak the secret's length, and timingSafeEqual avoids per-character timing.
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const hb = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function pruneAuthFailures(now) {
  for (const [ip, entry] of authFailures.entries()) {
    if (now - entry.firstAt > AUTH_LIMIT_WINDOW_MS) authFailures.delete(ip);
  }
}

function recordAuthFailure(ip, now) {
  const entry = authFailures.get(ip);
  if (!entry || now - entry.firstAt > AUTH_LIMIT_WINDOW_MS) {
    authFailures.set(ip, { count: 1, firstAt: now });
    return;
  }
  entry.count += 1;
}

function isAuthLimited(ip, now) {
  const entry = authFailures.get(ip);
  return !!entry && now - entry.firstAt <= AUTH_LIMIT_WINDOW_MS && entry.count >= AUTH_LIMIT_MAX_FAILURES;
}

function requireDashboardAuth(req, res, next) {
  const ip = clientIp(req);
  const now = Date.now();
  pruneAuthFailures(now);
  if (isAuthLimited(ip, now)) {
    res.setHeader('Retry-After', Math.ceil(AUTH_LIMIT_WINDOW_MS / 1000));
    return res.status(429).send('Too many authentication attempts');
  }

  if (!DASHBOARD_USER || !DASHBOARD_PASSWORD) {
    res.setHeader('WWW-Authenticate', 'Basic realm="FLAT06 Dashboard"');
    return res.status(401).send('Auth not configured — set DASHBOARD_USER and DASHBOARD_PASSWORD');
  }

  const header = req.headers.authorization || '';
  const [scheme, encoded] = header.split(' ');

  if (scheme === 'Basic' && encoded) {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    const user = decoded.slice(0, idx);
    const pass = decoded.slice(idx + 1);

    if (safeEqual(user, DASHBOARD_USER) && safeEqual(pass, DASHBOARD_PASSWORD)) {
      authFailures.delete(ip);
      return next();
    }
  }

  recordAuthFailure(ip, now);
  res.setHeader('WWW-Authenticate', 'Basic realm="FLAT06 Dashboard"');
  return res.status(401).send('Authentication required');
}

app.use(requireDashboardAuth);


function dashboardSecurityHeaders(req, res, next) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
}

app.use(dashboardSecurityHeaders);

function dashboardAccessLog(req, res, next) {
  const ip = clientIp(req);
  if (!req.path.startsWith('/style') && !req.path.startsWith('/app.js')) {
    console.log(`[dashboard] ${new Date().toISOString()} ${ip} ${req.method} ${req.path}`);
  }
  next();
}

app.use(dashboardAccessLog);


app.use(express.static(path.join(__dirname, 'public')));

function readCpuSample() {
  const cpus = os.cpus();
  if (!cpus || cpus.length === 0) return null;
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const times = cpu.times || {};
    idle += times.idle || 0;
    total += (times.user || 0) + (times.nice || 0) + (times.sys || 0) + (times.idle || 0) + (times.irq || 0);
  }
  return { idle, total, at: Date.now() };
}

let lastCpuSample = readCpuSample();
let lastCpuUsage = null;
let lastCpuUsageAt = lastCpuSample?.at || Date.now();

function updateCpuUsage() {
  const next = readCpuSample();
  if (!next) return getCpuUsageSnapshot();
  if (lastCpuSample) {
    const totalDelta = next.total - lastCpuSample.total;
    const idleDelta = next.idle - lastCpuSample.idle;
    if (totalDelta > 0) {
      lastCpuUsage = Math.max(0, Math.min(100, Math.round(((totalDelta - idleDelta) / totalDelta) * 100)));
      lastCpuUsageAt = next.at;
    }
  }
  lastCpuSample = next;
  return getCpuUsageSnapshot();
}

function getCpuUsageSnapshot() {
  return {
    percent: lastCpuUsage,
    source: 'host-cpu-time',
    sampleWindowMs: 5000,
    sampledAtMs: lastCpuUsageAt,
    updatedAt: new Date(lastCpuUsageAt).toISOString(),
  };
}

setInterval(updateCpuUsage, 5000).unref();
updateCpuUsage();

let lastCpuTempSnapshot = null;
const CPU_TEMP_CACHE_MS = 30000;

function readCpuTemperature() {
  const now = Date.now();
  if (lastCpuTempSnapshot && now - lastCpuTempSnapshot.sampledAtMs < CPU_TEMP_CACHE_MS) {
    return lastCpuTempSnapshot;
  }

  const snapshot = {
    celsius: null,
    source: 'coretemp-pkg',
    sensor: 'coretemp',
    label: 'Package id 0',
    path: null,
    sampledAtMs: now,
    updatedAt: new Date(now).toISOString(),
  };

  try {
    const hwmonBase = '/sys/class/hwmon';
    const hwmonDirs = fs.readdirSync(hwmonBase);
    for (const dir of hwmonDirs) {
      const dirPath = `${hwmonBase}/${dir}`;
      let sensorName = null;
      try {
        sensorName = fs.readFileSync(`${dirPath}/name`, 'utf8').trim();
      } catch {
        continue;
      }
      if (sensorName !== 'coretemp') continue;

      const tempInputs = fs.readdirSync(dirPath)
        .filter(name => /^temp\d+_input$/.test(name))
        .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));

      let selected = tempInputs.find(input => {
        const base = input.replace('_input', '');
        try {
          return fs.readFileSync(`${dirPath}/${base}_label`, 'utf8').trim() === 'Package id 0';
        } catch {
          return false;
        }
      }) || 'temp1_input';

      const base = selected.replace('_input', '');
      const inputPath = `${dirPath}/${selected}`;
      const raw = parseInt(fs.readFileSync(inputPath, 'utf8').trim(), 10);
      const label = fs.existsSync(`${dirPath}/${base}_label`)
        ? fs.readFileSync(`${dirPath}/${base}_label`, 'utf8').trim()
        : 'Package id 0';

      snapshot.celsius = Math.round(raw / 1000);
      snapshot.label = label;
      snapshot.path = inputPath;
      lastCpuTempSnapshot = snapshot;
      return snapshot;
    }

    snapshot.error = 'hwmon coretemp not found';
  } catch (e) {
    snapshot.error = e.message;
  }

  lastCpuTempSnapshot = snapshot;
  return snapshot;
}

function loadEnvFile(filePath) {
  const env = {};
  if (!fs.existsSync(filePath)) return env;
  fs.readFileSync(filePath, 'utf8').split('\n').forEach(line => {
    const m = line.match(/^([A-Z0-9_]+)="?([^"]*)"?$/);
    if (m) env[m[1]] = m[2];
  });
  return env;
}

// --- Cron Jobs ---
app.get('/api/cron', (req, res) => {
  try {
    const raw = fs.readFileSync(path.join(OPENCLAW_BASE, 'cron/jobs.json'), 'utf8');
    const data = JSON.parse(raw);
    const jobs = (data.jobs || []).map(j => {
      const sched = j.schedule || {};
      const state = j.state || {};
      const expr = sched.expr || (sched.everyMs ? `every ${Math.round(sched.everyMs/60000)}m` : '?');
      return {
        id: j.id,
        name: j.name,
        description: j.description || null,
        agentId: j.agentId || null,
        enabled: j.enabled,
        schedule: expr,
        tz: sched.tz || 'UTC',
        deliveryChannel: (j.delivery && j.delivery.channel) || null,
        lastRunStatus: state.lastRunStatus || null,
        lastRunAtMs: state.lastRunAtMs || null,
        nextRunAtMs: state.nextRunAtMs || null,
        consecutiveErrors: state.consecutiveErrors || 0,
        lastDurationMs: state.lastDurationMs || null,
        lastDeliveryStatus: state.lastDeliveryStatus || null,
        lastDelivered: state.lastDelivered || false,
        lastError: state.lastError || null,
      };
    });
    res.json({ jobs });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- Agents + Sessions ---
function readConfiguredAgents() {
  try {
    const configPath = path.join(OPENCLAW_BASE, 'openclaw.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const list = config.agents?.list || [];
    // Real binding counts per agent (telegram/discord/whatsapp routes) — was previously hardcoded to 0.
    const bindingCounts = {};
    for (const b of (Array.isArray(config.bindings) ? config.bindings : [])) {
      if (b && b.agentId) bindingCounts[b.agentId] = (bindingCounts[b.agentId] || 0) + 1;
    }
    return list.map(agent => {
      const model = agent.model || null;
      const primaryModel = typeof model === 'string' ? model : (model?.primary || null);
      const fallbackModels = Array.isArray(model?.fallbacks) ? model.fallbacks : [];
      // Display identity from openclaw.json identity blocks (name / theme / emoji) — used by the Office tab.
      const identity = agent.identity || {};
      return {
        id: agent.id,
        name: agent.name || agent.id,
        displayName: identity.name || agent.name || agent.id,
        role: identity.theme || null,
        icon: identity.emoji || null,
        description: agent.description || null,
        workspace: agent.workspace || null,
        agentDir: agent.agentDir || null,
        runtime: agent.agentRuntime?.id || null,
        toolsProfile: agent.tools?.profile || null,
        primaryModel,
        fallbackModels,
        bindingCount: bindingCounts[agent.id] || 0,
        isDefault: agent.id === 'main',
      };
    }).filter(agent => agent.id);
  } catch {
    return [];
  }
}

app.get('/api/agents', (req, res) => {
  try {
    const agents = readConfiguredAgents();
    const sessionsPathByAgent = Object.fromEntries(listAgentIds().map(agentId => [
      agentId,
      path.join(OPENCLAW_BASE, `agents/${agentId}/sessions/sessions.json`),
    ]));

    const result = agents.map(agent => {
      const sessionsPath = sessionsPathByAgent[agent.id];
      let sessionCount = 0;
      let lastActiveAt = null;
      let runningSessions = 0;
      let recentModel = null;
      if (sessionsPath && fs.existsSync(sessionsPath)) {
        try {
          const sessions = Object.values(JSON.parse(fs.readFileSync(sessionsPath, 'utf8')) || {});
          sessionCount = sessions.length;
          for (const s of sessions) {
            if (!s) continue;
            if ((s.status === 'running' || s.status === 'busy') &&
                effectiveSessionStatus(s.status, s.updatedAt) !== 'stale') runningSessions += 1;
            if (s.updatedAt && (!lastActiveAt || s.updatedAt > lastActiveAt)) {
              lastActiveAt = s.updatedAt;
              recentModel = s.model || recentModel;
            }
          }
        } catch {}
      }
      return {
        ...agent,
        sessionCount,
        runningSessions,
        lastActiveAt,
        recentModel,
      };
    });

    res.json({ updatedAt: new Date().toISOString(), agents: result });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function listAgentIds() {
  const ids = new Set(['main']);
  try {
    const agentsDir = path.join(OPENCLAW_BASE, 'agents');
    if (fs.existsSync(agentsDir)) {
      for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name.includes('ARCHIVED') || entry.name.includes('test')) continue;
        ids.add(entry.name);
      }
    }
  } catch {}
  return Array.from(ids);
}

const SESSION_STALE_AFTER_MS = 60 * 60 * 1000; // 1h: a "running" session with no update for >1h is stale

function effectiveSessionStatus(rawStatus, updatedAt) {
  if ((rawStatus === 'running' || rawStatus === 'busy') &&
      Number.isFinite(updatedAt) &&
      Date.now() - updatedAt > SESSION_STALE_AFTER_MS) {
    return 'stale';
  }
  return rawStatus || 'idle';
}

app.get('/api/sessions', (req, res) => {
  try {
    const cutoff = Date.now() - 48 * 60 * 60 * 1000;
    const all = [];
    for (const agentId of listAgentIds()) {
      const sessionsPath = path.join(OPENCLAW_BASE, `agents/${agentId}/sessions/sessions.json`);
      if (!fs.existsSync(sessionsPath)) continue;
      let data;
      try { data = JSON.parse(fs.readFileSync(sessionsPath, 'utf8')); } catch { continue; }
      const sessionsDir = path.join(OPENCLAW_BASE, `agents/${agentId}/sessions`);
      for (const [key, s] of Object.entries(data)) {
        if (!s.updatedAt) continue;
        if (!(s.updatedAt > cutoff || s.status === 'running' || s.status === 'busy')) continue;
        const status = effectiveSessionStatus(s.status, s.updatedAt);
        const rawDisplay = s.displayName || key;
        let displayName = rawDisplay
          .replace(/^agent:[^:]+:/, '')
          .replace(/^discord:g-\d+$/, key.split(':').pop())
          .replace(/^Discord thread /, '')
          .replace(/^discord:\d+#/, '#');
        let currentAction = null;
        if ((status === 'running' || status === 'busy') && s.sessionId) {
          try {
            const files = fs.readdirSync(sessionsDir);
            const match = files.find(f => f.startsWith(s.sessionId) && f.endsWith('.jsonl') && !f.includes('.checkpoint.') && !f.includes('.reset.'));
            if (match) {
              const logPath = path.join(sessionsDir, match);
              const fileData = fs.readFileSync(logPath, 'utf8');
              const lines = fileData.trim().split('\n').filter(Boolean);
              if (lines.length > 0) {
                const lastLine = JSON.parse(lines[lines.length - 1]);
                if (lastLine.content && Array.isArray(lastLine.content)) {
                  const lastBlock = lastLine.content[lastLine.content.length - 1];
                  if (lastBlock.type === 'toolCall') {
                    currentAction = 'Tool: ' + lastBlock.name;
                    if (lastBlock.name === 'exec' && lastBlock.arguments && lastBlock.arguments.command) {
                      currentAction += ' > ' + lastBlock.arguments.command.substring(0, 35) + '...';
                    } else if (lastBlock.arguments && lastBlock.arguments.path) {
                      currentAction += ' > ' + lastBlock.arguments.path.split('/').pop();
                    }
                  } else if (lastBlock.type === 'thinking') {
                    currentAction = 'Thinking...';
                  } else if (lastBlock.type === 'text') {
                    currentAction = 'Writing reply...';
                  }
                }
              }
            }
          } catch {
            currentAction = 'Working...';
          }
        }
        all.push({
          key,
          displayName,
          sessionId: s.sessionId,
          channel: s.lastChannel || (s.deliveryContext || {}).channel || (/^agent:[^:]+:([a-z]+):/.exec(key) || [])[1] || 'unknown',
          to: s.lastTo || null,
          updatedAt: s.updatedAt,
          abortedLastRun: s.abortedLastRun || false,
          totalTokens: s.totalTokens || null,
          estimatedCostUsd: s.estimatedCostUsd || null,
          status,
          model: s.model || null,
          currentAction
        });
      }
    }
    all.sort((a, b) => {
      if (a.status === 'running' && b.status !== 'running') return -1;
      if (b.status === 'running' && a.status !== 'running') return 1;
      return b.updatedAt - a.updatedAt;
    });
    res.json({ sessions: all });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- OpenRouter Credits ---
app.get('/api/openrouter', async (req, res) => {
  const result = {
    label: null,
    usage: null,
    limit: null,
    isFreeTier: false,
    rateLimitRequests: null,
    rateLimitInterval: null,

    creditBalance: null,
    totalCredits: null,
    totalUsage: null,
    creditsError: null,
    keyError: null,
  };

  try {
    // Key-level status: limit, key usage, rate-limit info.
    try {
      const keyResp = await fetch('https://openrouter.ai/api/v1/auth/key', {
        headers: { Authorization: `Bearer ${OPENROUTER_KEY}` },
        signal: AbortSignal.timeout(10000),
      });

      const keyData = await keyResp.json().catch(() => ({}));

      if (!keyResp.ok) {
        result.keyError = keyData.error?.message || `OpenRouter key endpoint HTTP ${keyResp.status}`;
      } else {
        result.label = keyData.data?.label || null;
        result.usage = keyData.data?.usage ?? null;
        result.limit = keyData.data?.limit ?? null;
        result.isFreeTier = keyData.data?.is_free_tier || false;
        result.rateLimitRequests = keyData.data?.rate_limit?.requests ?? null;
        result.rateLimitInterval = keyData.data?.rate_limit?.interval ?? null;
      }
    } catch (e) {
      result.keyError = e.message;
    }

    // Account-level credits: total purchased credits minus total account usage.
    // This may require an OpenRouter management key.
    try {
      const creditsResp = await fetch('https://openrouter.ai/api/v1/credits', {
        headers: { Authorization: `Bearer ${OPENROUTER_KEY}` },
        signal: AbortSignal.timeout(10000),
      });

      const creditsData = await creditsResp.json().catch(() => ({}));

      if (!creditsResp.ok) {
        result.creditsError = creditsData.error?.message || `OpenRouter credits endpoint HTTP ${creditsResp.status}`;
      } else {
        const totalCredits = Number(creditsData.data?.total_credits);
        const totalUsage = Number(creditsData.data?.total_usage);

        if (Number.isFinite(totalCredits) && Number.isFinite(totalUsage)) {
          result.totalCredits = totalCredits;
          result.totalUsage = totalUsage;
          result.creditBalance = totalCredits - totalUsage;
        } else {
          result.creditsError = 'OpenRouter credits response did not include total_credits/total_usage';
        }
      }
    } catch (e) {
      result.creditsError = e.message;
    }

    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


// --- fal.ai Credit Balance ---
app.get('/api/fal', async (req, res) => {
  const result = { creditBalance: null, currency: 'USD', error: null };
  if (!FAL_ADMIN_KEY) {
    result.error = 'FAL_ADMIN_KEY not configured';
    return res.json(result);
  }
  try {
    const resp = await fetch('https://api.fal.ai/v1/account/billing?expand=credits', {
      headers: { Authorization: `Key ${FAL_ADMIN_KEY}` },
      signal: AbortSignal.timeout(10000),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      result.error = data.error?.message || `fal.ai billing HTTP ${resp.status}`;
    } else {
      result.creditBalance = data.credits?.current_balance ?? null;
      result.currency = data.credits?.currency || 'USD';
    }
  } catch (e) {
    result.error = e.message;
  }
  res.json(result);
});

// --- Google Cloud Billing (via BigQuery export) ---
app.get('/api/billing', async (req, res) => {
  const today = new Date();
  const startOfMonth = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-01`;
  const endDate = today.toISOString().split('T')[0];

  try {
    const bq = new BigQuery({
      projectId: GOOGLE_PROJECT_ID,
      keyFilename: GOOGLE_CREDS_FILE,
    });

    // Find the actual table name (gcp_billing_export_v1_XXXXXX)
    const [tables] = await bq.dataset(BQ_DATASET).getTables();
    const billingTable = tables.find(t => t.id && t.id.startsWith('gcp_billing_export_resource'));
    const detailedTable = tables.find(t => t.id && t.id.startsWith('gcp_billing_export_v1'));
    const tableRef = billingTable || detailedTable;

    if (!tableRef) {
      // Data not yet available (export just enabled, ~few hours delay)
      return res.json({
        status: 'pending',
        message: 'BigQuery export enabled but no data yet. Google typically takes a few hours to export the first batch.',
        tables: tables.map(t => t.id),
        startOfMonth,
        endDate,
      });
    }

    const tableName = `\`${GOOGLE_PROJECT_ID}.${BQ_DATASET}.${tableRef.id}\``;

    // Query: total cost this month grouped by service + SKU (proxy for model)
    const query = `
      SELECT
        service.description AS service,
        sku.description AS sku,
        SUM(cost) AS total_cost,
        currency
      FROM ${tableName}
      WHERE DATE(usage_start_time) >= '${startOfMonth}'
        AND DATE(usage_start_time) <= '${endDate}'
      GROUP BY service, sku, currency
      ORDER BY total_cost DESC
      LIMIT 30
    `;

    const [rows] = await bq.query({ query, location: 'US' });

    const totalCost = rows.reduce((sum, r) => sum + (parseFloat(r.total_cost) || 0), 0);
    const currency = rows[0]?.currency || 'USD';

    res.json({
      totalCost: totalCost.toFixed(4),
      currency,
      breakdown: rows.map(r => ({
        service: r.service,
        sku: r.sku,
        cost: parseFloat(r.total_cost).toFixed(4),
      })),
      startOfMonth,
      endDate,
      tableUsed: tableRef.id,
    });
  } catch (e) {
    // If permission error, give a helpful message
    const msg = e.message || '';
    if (msg.includes('Permission') || msg.includes('denied') || msg.includes('403')) {
      return res.json({
        error: 'BigQuery permission denied. Add "BigQuery Data Viewer" + "BigQuery Job User" roles to the service account.',
        startOfMonth,
        endDate,
      });
    }
    res.json({ error: e.message, startOfMonth, endDate });
  }
});

// --- Tuya Devices ---
app.get('/api/tuya', (req, res) => {
  try {
    const tuyaEnv = loadEnvFile(TUYA_ENV_FILE);
    const env = {
      ...process.env,
      TUYA_CLIENT_ID: tuyaEnv.TUYA_CLIENT_ID || '',
      TUYA_CLIENT_SECRET: tuyaEnv.TUYA_CLIENT_SECRET || '',
    };
    const out = execSync(
      `python3 ${TUYA_SCRIPT} list`,
      { env, timeout: 30000, encoding: 'utf8' }
    );

    const aliases = JSON.parse(
      fs.readFileSync(path.join(CREDS_BASE, 'tuya_device_aliases.json'), 'utf8')
    );
    const aliasMap = {};
    Object.entries(aliases).forEach(([name, id]) => {
      aliasMap[id] = name;
    });

    // Parse plain text output: "🟢 Name (cat) — id: xxx"
    const lines = out.trim().split('\n').filter(l => l.includes('— id:'));
    const devices = lines.map(line => {
      const online = line.includes('🟢');
      const idMatch = line.match(/— id:\s*(\S+)/);
      const nameMatch = line.match(/[🟢🔴]\s+(.+?)\s+\(/);
      const id = idMatch ? idMatch[1].trim() : null;
      const rawName = nameMatch ? nameMatch[1].trim() : line.slice(2, 40).trim();
      return {
        id,
        name: (id && aliasMap[id]) ? aliasMap[id] : rawName,
        online,
        category: null,
      };
    }).filter(d => d.id);
    res.json({ devices, raw: devices.length === 0 ? out.slice(0, 500) : null });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- Error Log (last N error/abort sessions from sessions.json) ---
app.get('/api/errors', (req, res) => {
  try {
    const raw = fs.readFileSync(
      path.join(OPENCLAW_BASE, 'agents/main/sessions/sessions.json'), 'utf8'
    );
    const data = JSON.parse(raw);
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const errors = Object.entries(data)
      .filter(([, s]) => s.updatedAt > cutoff && (s.abortedLastRun || s.status === 'error'))
      .map(([key, s]) => ({
        key,
        channel: s.lastChannel || 'unknown',
        updatedAt: s.updatedAt,
        abortedLastRun: s.abortedLastRun,
        status: s.status,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 20);
    res.json({ errors });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


// --- OpenClaw Claude/Codex Usage Watch ---
function safeExec(command, timeout = 15000) {
  try {
    return execSync(command, {
      timeout,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (e) {
    const out = `${e.stdout || ''}${e.stderr || ''}${e.message || ''}`;
    return out.trim();
  }
}

function latestOpenClawLog() {
  const dir = '/tmp/openclaw';
  try {
    const files = fs.readdirSync(dir)
      .filter(f => /^openclaw-.*\.log$/.test(f))
      .map(f => path.join(dir, f))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return files[0] || null;
  } catch {
    return null;
  }
}

function tailLines(filePath, maxLines = 1500) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const txt = fs.readFileSync(filePath, 'utf8');
  return txt.split('\n').filter(Boolean).slice(-maxLines);
}

function redactPreviewSecrets(value) {
  return String(value || '')
    .replace(/sk-or-v1-[A-Za-z0-9_-]+/g, 'sk-or-v1-REDACTED')
    .replace(/sk-[A-Za-z0-9_-]{20,}/g, 'sk-REDACTED')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{20,}/gi, 'Bearer REDACTED')
    .replace(/"token"\s*:\s*"[^"]+"/gi, '"token":"REDACTED"')
    .replace(/"Authorization"\s*:\s*"[^"]+"/gi, '"Authorization":"REDACTED"');
}

function cleanText(value, max = 900) {
  return redactPreviewSecrets(value)
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function parseLogLine(line) {
  try {
    const obj = JSON.parse(line);
    const payload = obj['1'];
    const meta = obj._meta || {};
    const message = typeof payload === 'object'
      ? JSON.stringify(payload)
      : String(payload || obj['0'] || line);
    return {
      time: meta.time || obj.time || null,
      payload,
      message: cleanText(message, 1600),
      raw: line,
    };
  } catch {
    return {
      time: null,
      payload: null,
      message: cleanText(line, 1600),
      raw: line,
    };
  }
}

function detectProvider(entry) {
  const p = entry.payload || {};
  const msg = entry.message || '';

  if (p.provider) return p.provider;
  if (p.sourceProvider) return p.sourceProvider;
  if (p.candidateProvider) return p.candidateProvider;
  if (/openai-codex|ChatGPT usage limit|Codex/i.test(msg)) return 'openai-codex';
  if (/claude-cli/i.test(msg)) return 'claude-cli';
  if (/"provider":"anthropic"/.test(msg) && !/openrouter\/anthropic/i.test(msg)) return 'anthropic';
  if (/openrouter/i.test(msg)) return 'openrouter';
  if (/google|gemini/i.test(msg)) return 'google';

  return 'unknown';
}

function detectModel(entry) {
  const p = entry.payload || {};
  if (p.model || p.sourceModel || p.candidateModel) {
    return p.model || p.sourceModel || p.candidateModel;
  }
  // Fall back to the model named in the message text (e.g. "...model=claude-sonnet-4-6...")
  // so genuine alerts show the model instead of "unknown".
  const m = (entry.message || '').match(/\bmodel=([A-Za-z0-9._-]+)/);
  return m ? m[1] : null;
}

function detectCooldownMs(entry) {
  const p = entry.payload || {};
  const msg = entry.message || '';

  if (p.cooldownUntil && Number.isFinite(Number(p.cooldownUntil))) {
    return Number(p.cooldownUntil);
  }

  const min = msg.match(/try again in ~?(\d+)\s*min/i);
  if (min) return Date.now() + Number(min[1]) * 60 * 1000;

  const hour = msg.match(/try again in ~?(\d+)\s*h/i);
  if (hour) return Date.now() + Number(hour[1]) * 60 * 60 * 1000;

  return null;
}

// Watchdog idle-timeout: claude-cli (and similar) emits no stdout for N seconds
// and the supervisor terminates it. The model itself isn't unhealthy; it's just
// a deep-thinking session running past the watchdog ceiling. Surface separately
// so it doesn't get blasted as a quota/provider alert.
const WATCHDOG_TIMEOUT_RE = /produced no output for\s+\d+s and was terminated|cli watchdog timeout|cli exceeded timeout/i;

function isWatchdogTimeoutText(text) {
  return typeof text === 'string' && WATCHDOG_TIMEOUT_RE.test(text);
}

function entryIsWatchdogTimeout(entry) {
  const p = entry?.payload || {};
  if (isWatchdogTimeoutText(p.errorPreview) || isWatchdogTimeoutText(p.providerErrorMessagePreview)) return true;
  return isWatchdogTimeoutText(entry?.message);
}

function classifyEvent(entry) {
  const p = entry.payload || {};
  const msg = entry.message || '';
  const reason = p.failoverReason || p.profileFailureReason || p.reason || p.providerRuntimeFailureKind || null;

  // Idle-watchdog timeout — not a quota/provider issue. Check before any other
  // bucket so /timeout|terminated/ heuristics don't capture it.
  if (entryIsWatchdogTimeout(entry)) {
    return 'watchdog';
  }

  // A *successful* live session turn is an INFO success log. Its numeric metrics
  // (outBytes=403, rawLines=429, durationMs=402…) are byte/line/ms counts, NOT
  // HTTP status codes — never let them trip the quota/billing heuristics below.
  // The failure variant ("live session turn failed:") has no "turn:" token, so
  // genuine turn failures still fall through to classification.
  if (/\blive session turn:/i.test(msg)) {
    return 'info';
  }

  // A successful fallback may contain the previous Codex error in previousAttempts.
  // Classify it as failover first so it does not become a false Codex quota event.
  if (p.event === 'model_fallback_decision' && p.decision === 'candidate_succeeded') {
    return 'failover';
  }

  if (/usage limit|rate_limit|cooldown|quota|weekly|\b429\b/i.test(msg) || reason === 'rate_limit') {
    return 'quota';
  }
  if (/billing|Key limit|credits|\b402\b|\b403\b/i.test(msg) || reason === 'billing') {
    return 'billing';
  }
  if (/timeout|overloaded|503|502/i.test(msg) || reason === 'overloaded') {
    return 'provider';
  }
  if (/failover|fallback|candidate_/i.test(msg)) {
    return 'failover';
  }
  if (/payloads=0|incomplete turn|assistant_error/i.test(msg)) {
    return 'runtime';
  }
  return 'info';
}

function simplifyEvent(entry) {
  return {
    time: entry.time,
    provider: detectProvider(entry),
    model: detectModel(entry),
    kind: classifyEvent(entry),
    cooldownUntilMs: detectCooldownMs(entry),
    preview: cleanText(entry.message, 500),
  };
}

function providerSummary(name, events) {
  const last = events.length ? events[events.length - 1] : null;
  if (!last) {
    return {
      status: 'ok',
      label: 'No recent quota errors',
      lastEvent: null,
      cooldownUntilMs: null,
    };
  }

  const cooldown = last.cooldownUntilMs || null;
  const recentMs = last.time ? (Date.now() - Date.parse(last.time)) : 0;
  const isRecent = recentMs >= 0 && recentMs < 6 * 60 * 60 * 1000;

  if (cooldown && cooldown > Date.now()) {
    return {
      status: 'cooldown',
      label: 'Cooldown / quota window active',
      lastEvent: last,
      cooldownUntilMs: cooldown,
    };
  }

  if (isRecent && ['quota', 'billing', 'provider', 'runtime'].includes(last.kind)) {
    return {
      status: 'warn',
      label: `Recent ${last.kind} event`,
      lastEvent: last,
      cooldownUntilMs: cooldown,
    };
  }

  return {
    status: 'ok',
    label: 'No active cooldown detected',
    lastEvent: last,
    cooldownUntilMs: cooldown,
  };
}

app.get('/api/openclaw/usage', (req, res) => {
  try {
    const routes = getConfiguredRoutes();
    const monitor = buildFocusedMonitorSnapshot();
    res.json({
      updatedAt: new Date().toISOString(),
      logPath: monitor.logPath,
      config: {
        primary: routes.main.primary,
        fallbacks: routes.main.fallbacks,
        automation: routes.automation,
      },
      codex: monitor.quota.codex,
      claude: monitor.quota.claude,
      events: monitor.recentQuotaEvents,
      fallbackEvents: monitor.recentSwitches,
      statusUsage: 'Mission Control now uses lightweight log-based monitoring. openclaw status CLI calls removed to avoid blocking the dashboard.',
      statusDeep: JSON.stringify({
        main: monitor.main,
        automation: monitor.automation,
      }, null, 2),
      officialLinks: {
        codex: 'https://chatgpt.com/codex/usage',
        claude: 'https://claude.ai/settings/usage',
      },
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


// --- OpenClaw Model Health / Broken Model Detector ---
function canonicalModelRef(ref) {
  if (!ref) return null;
  ref = String(ref).trim();

  const knownPrefixes = [
    'openrouter/',
    'google/',
    'openai-codex/',
    'openai/',
    'claude-cli/',
    'anthropic/',
    'zai/',
  ];

  if (knownPrefixes.some(p => ref.startsWith(p))) return ref;

  // Common log/session shorthand cleanup
  if (/^gpt-5(\.|-|$)/i.test(ref)) return `openai-codex/${ref}`;
  if (/^gemini-/i.test(ref)) return `google/${ref}`;
  if (/^claude-/i.test(ref)) return `claude-cli/${ref}`;

  // OpenRouter-native author/model IDs that sometimes appear without openrouter/
  if (/^(moonshotai|deepseek|z-ai|inclusionai|google|anthropic|openai|qwen|meta-llama|minimax|nvidia|liquid|baidu|tencent|nousresearch)\//i.test(ref)) {
    return `openrouter/${ref}`;
  }

  return ref;
}

function normalizeModelRef(provider, model) {
  if (!provider && !model) return null;

  provider = provider ? String(provider).trim() : '';
  model = model ? String(model).trim() : '';

  if (!provider) return canonicalModelRef(model);
  if (!model) return canonicalModelRef(provider);

  if (model.startsWith(provider + '/')) return canonicalModelRef(model);

  if (provider === 'openrouter') {
    return canonicalModelRef(model.startsWith('openrouter/') ? model : `openrouter/${model}`);
  }

  return canonicalModelRef(`${provider}/${model}`);
}

function modelStatusRank(status) {
  return {
    blocked: 5,
    broken: 4,
    warn: 3,
    ok: 2,
    seen: 1,
    unknown: 0,
  }[status] || 0;
}

function betterModelStatus(current, next) {
  return modelStatusRank(next) > modelStatusRank(current) ? next : current;
}

function detectModelFailureKind(entry) {
  const p = entry.payload || {};
  const msg = entry.message || '';
  const reason = p.reason || p.failoverReason || p.profileFailureReason || p.providerRuntimeFailureKind || '';

  if (/usage limit|rate_limit|cooldown|quota|weekly|\b429\b/i.test(msg) || reason === 'rate_limit') return 'quota';
  if (/billing|Key limit|credits|\b402\b|\b403\b/i.test(msg) || reason === 'billing') return 'billing';
  if (/payloads=0|incomplete turn|assistant_error/i.test(msg)) return 'runtime';
  if (/timeout|overloaded|503|502/i.test(msg)) return 'provider';
  return 'error';
}

app.get('/api/openclaw/model-health', (req, res) => {
  try {
    const configPath = path.join(OPENCLAW_BASE, 'openclaw.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

    const defaults = config.agents?.defaults || {};
    const selectorModels = defaults.models || {};
    const modelRefs = Object.keys(selectorModels).sort();

    const health = {};
    for (const ref of modelRefs) {
      const provider = ref.split('/')[0] || 'unknown';
      health[ref] = {
        model: ref,
        alias: selectorModels[ref]?.alias || null,
        provider,
        status: 'unknown',
        attempts: 0,
        successes: 0,
        failures: 0,
        lastEventTime: null,
        lastKind: null,
        lastPreview: null,
      };
    }

    function ensureModel(ref) {
      ref = canonicalModelRef(ref);
      if (!ref) return null;
      if (!health[ref]) {
        health[ref] = {
          model: ref,
          alias: null,
          provider: ref.split('/')[0] || 'unknown',
          status: 'seen',
          attempts: 0,
          successes: 0,
          failures: 0,
          lastEventTime: null,
          lastKind: null,
          lastPreview: null,
          outsideSelector: true,
        };
      }
      return health[ref];
    }

    function mark(ref, status, entry, kind) {
      const h = ensureModel(ref);
      if (!h) return;

      h.status = betterModelStatus(h.status, status);
      h.lastEventTime = entry.time || h.lastEventTime;
      h.lastKind = kind || h.lastKind;
      h.lastPreview = cleanText(entry.message || '', 360);

      if (status === 'ok') h.successes += 1;
      if (['warn', 'blocked', 'broken'].includes(status)) h.failures += 1;
      h.attempts += 1;
    }

    const logPath = latestOpenClawLog();
    const parsed = tailLines(logPath, 3500).map(parseLogLine);

    for (const entry of parsed) {
      const p = entry.payload || {};
      const msg = entry.message || '';

      if (p.event === 'model_fallback_decision') {
        const candidateRef = normalizeModelRef(p.candidateProvider, p.candidateModel);

        if (p.decision === 'candidate_succeeded') {
          mark(candidateRef, 'ok', entry, 'fallback_success');
        } else if (p.decision === 'candidate_failed') {
          const kind = detectModelFailureKind(entry);
          const status = ['quota', 'billing'].includes(kind) ? 'blocked' : kind === 'runtime' ? 'broken' : 'warn';
          mark(candidateRef, status, entry, kind);
        }
        continue;
      }

      if (p.event === 'embedded_run_agent_end' || p.event === 'embedded_run_failover_decision') {
        const ref = normalizeModelRef(p.provider || p.sourceProvider, p.model || p.sourceModel);
        const kind = detectModelFailureKind(entry);
        if (p.isError || /rate_limit|usage limit|assistant_error|payloads=0|incomplete turn/i.test(msg)) {
          const status = ['quota', 'billing'].includes(kind) ? 'blocked' : kind === 'runtime' ? 'broken' : 'warn';
          mark(ref, status, entry, kind);
        } else if (ref) {
          mark(ref, 'ok', entry, 'success');
        }
        continue;
      }

      if (/payloads=0|incomplete turn|assistant_error/i.test(msg)) {
        const ref = normalizeModelRef(p.provider, p.model);
        mark(ref, 'broken', entry, 'runtime');
      }
    }

    // Sessions give us recent "seen" models, even if logs did not show a clean success.
    const sessionFiles = [
      path.join(OPENCLAW_BASE, 'agents/main/sessions/sessions.json'),
      path.join(OPENCLAW_BASE, 'agents/automation/sessions/sessions.json'),
    ];

    for (const sf of sessionFiles) {
      if (!fs.existsSync(sf)) continue;
      try {
        const sessions = JSON.parse(fs.readFileSync(sf, 'utf8'));
        for (const s of Object.values(sessions)) {
          if (!s || !s.model) continue;
          const h = ensureModel(s.model);
          if (!h) continue;
          if (h.status === 'unknown') h.status = 'seen';
          if (!h.lastEventTime && s.updatedAt) h.lastEventTime = new Date(s.updatedAt).toISOString();
        }
      } catch {}
    }

    const models = Object.values(health).sort((a, b) => {
      const rankDiff = modelStatusRank(b.status) - modelStatusRank(a.status);
      if (rankDiff) return rankDiff;
      const at = a.lastEventTime ? Date.parse(a.lastEventTime) : 0;
      const bt = b.lastEventTime ? Date.parse(b.lastEventTime) : 0;
      return bt - at;
    });

    const providerCounts = {};
    for (const m of models) {
      providerCounts[m.provider] = (providerCounts[m.provider] || 0) + 1;
    }

    const lastSuccessful = models
      .filter(m => m.status === 'ok' || m.successes > 0)
      .sort((a, b) => {
        const at = a.lastEventTime ? Date.parse(a.lastEventTime) : 0;
        const bt = b.lastEventTime ? Date.parse(b.lastEventTime) : 0;
        return bt - at;
      })[0] || null;

    const summary = {
      totalSelectorModels: modelRefs.length,
      totalIncludingLogOnly: models.length,
      ok: models.filter(m => m.status === 'ok').length,
      blocked: models.filter(m => m.status === 'blocked').length,
      broken: models.filter(m => m.status === 'broken').length,
      warn: models.filter(m => m.status === 'warn').length,
      seen: models.filter(m => m.status === 'seen').length,
      unknown: models.filter(m => m.status === 'unknown').length,
      lastSuccessful: lastSuccessful ? {
        model: lastSuccessful.model,
        alias: lastSuccessful.alias,
        provider: lastSuccessful.provider,
        lastEventTime: lastSuccessful.lastEventTime,
        lastKind: lastSuccessful.lastKind,
      } : null,
    };

    res.json({
      updatedAt: new Date().toISOString(),
      logPath,
      summary,
      providerCounts,
      main: defaults.model || {},
      automation: (config.agents?.list || []).find(a => a.id === 'automation')?.model || null,
      models,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


// --- OpenClaw Gateway / Service Health ---
function parseKeyValueOutput(out) {
  const obj = {};
  String(out || '').split('\n').forEach(line => {
    const idx = line.indexOf('=');
    if (idx > -1) {
      obj[line.slice(0, idx)] = line.slice(idx + 1);
    }
  });
  return obj;
}

function readProcMemoryKb(pid) {
  if (!pid || pid <= 0) return null;
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function getServiceHealth(unit) {
  const raw = safeExec(
    `systemctl --user show ${unit} --property=Id,LoadState,ActiveState,SubState,MainPID,NRestarts,ExecMainStartTimestamp,ActiveEnterTimestamp --no-pager`,
    8000
  );

  const p = parseKeyValueOutput(raw);
  const pid = Number(p.MainPID || 0);
  const uptimeSecRaw = pid > 0 ? safeExec(`ps -p ${pid} -o etimes=`, 5000).trim() : '';
  const cpuMemRaw = pid > 0 ? safeExec(`ps -p ${pid} -o %cpu=,%mem=`, 5000).trim() : '';

  let cpuPct = null;
  let memPct = null;
  if (cpuMemRaw) {
    const parts = cpuMemRaw.split(/\s+/).filter(Boolean);
    cpuPct = parts[0] ? Number(parts[0]) : null;
    memPct = parts[1] ? Number(parts[1]) : null;
  }

  return {
    unit,
    loadState: p.LoadState || 'unknown',
    activeState: p.ActiveState || 'unknown',
    subState: p.SubState || 'unknown',
    pid: pid || null,
    uptimeSec: uptimeSecRaw ? Number(uptimeSecRaw) : null,
    cpuPct,
    memPct,
    rssKb: readProcMemoryKb(pid),
    restarts: p.NRestarts ? Number(p.NRestarts) : null,
    startedAt: p.ExecMainStartTimestamp || p.ActiveEnterTimestamp || null,
    ok: p.ActiveState === 'active',
  };
}

function countFilesRecursive(dirPath, maxDepth = 4) {
  let count = 0;
  let bytes = 0;

  function walk(d, depth) {
    if (depth > maxDepth || !fs.existsSync(d)) return;
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }

    for (const e of entries) {
      const full = path.join(d, e.name);
      try {
        if (e.isDirectory()) {
          walk(full, depth + 1);
        } else if (e.isFile()) {
          count += 1;
          bytes += fs.statSync(full).size;
        }
      } catch {}
    }
  }

  walk(dirPath, 0);
  return { count, bytes };
}

function readCronHealth() {
  const cronPath = path.join(OPENCLAW_BASE, 'cron/jobs.json');
  if (!fs.existsSync(cronPath)) {
    return { found: false, total: 0, enabled: 0, failing: 0 };
  }

  try {
    const data = JSON.parse(fs.readFileSync(cronPath, 'utf8'));
    const jobs = data.jobs || [];
    return {
      found: true,
      total: jobs.length,
      enabled: jobs.filter(j => j.enabled).length,
      failing: jobs.filter(j => j.enabled && (j.state || {}).consecutiveErrors > 0).length,
    };
  } catch (e) {
    return { found: true, error: e.message, total: 0, enabled: 0, failing: 0 };
  }
}

app.get('/api/openclaw/service-health', (req, res) => {
  try {
    const configPath = path.join(OPENCLAW_BASE, 'openclaw.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

    const services = [
      getServiceHealth('openclaw-gateway.service'),
      getServiceHealth('flat06-dashboard.service'),
      getServiceHealth('openclaw-chrome-debug.service'),
    ];

    const logPath = latestOpenClawLog();
    let logInfo = null;
    let recentWarnings = [];

    if (logPath && fs.existsSync(logPath)) {
      const st = fs.statSync(logPath);
      recentWarnings = tailLines(logPath, 700)
        .map(parseLogLine)
        .filter(e => /WARN|ERROR|rate_limit|cooldown|quota|payloads=0|assistant_error|failed|failover|Key limit|\b403\b|\b429\b/i.test(e.message))
        .slice(-20)
        .map(e => ({
          time: e.time,
          preview: cleanText(e.message, 260),
        }));

      logInfo = {
        path: logPath,
        file: path.basename(logPath),
        sizeBytes: st.size,
        modifiedAt: st.mtime.toISOString(),
        recentWarningCount: recentWarnings.length,
      };
    }

    const deliveryQueuePath = path.join(OPENCLAW_BASE, 'delivery-queue');
    const deliveryQueue = countFilesRecursive(deliveryQueuePath, 4);

    const channels = config.channels || {};
    const plugins = config.plugins?.entries || {};

    const system = {
      hostname: os.hostname(),
      platform: os.platform(),
      arch: os.arch(),
      uptimeSec: os.uptime(),
      loadavg: os.loadavg(),
      totalMemBytes: os.totalmem(),
      freeMemBytes: os.freemem(),
      cpuCount: os.cpus().length,
    };

    const cron = readCronHealth();

    const summary = {
      servicesOk: services.filter(s => s.ok).length,
      servicesTotal: services.length,
      hasServiceIssue: services.some(s => !s.ok),
      deliveryQueueFiles: deliveryQueue.count,
      recentWarningCount: recentWarnings.length,
      cronFailing: cron.failing || 0,
    };

    res.json({
      updatedAt: new Date().toISOString(),
      summary,
      system,
      services,
      logInfo,
      recentWarnings,
      deliveryQueue: {
        path: deliveryQueuePath,
        files: deliveryQueue.count,
        bytes: deliveryQueue.bytes,
      },
      cron,
      channels: {
        discord: {
          enabled: !!channels.discord?.enabled || !!plugins.discord?.enabled,
          configured: !!channels.discord,
        },
        telegram: {
          enabled: !!channels.telegram?.enabled || !!plugins.telegram?.enabled,
          configured: !!channels.telegram,
        },
        browser: {
          enabled: !!config.browser?.enabled || !!plugins.browser?.enabled,
          configured: !!config.browser,
        },
      },
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


// --- OpenClaw History Collector ---
const HISTORY_DIR = path.join(__dirname, 'data');
const HISTORY_FILE = path.join(HISTORY_DIR, 'openclaw-history.jsonl');
const HISTORY_MAX_LINES = 5000;
const HISTORY_INTERVAL_MS = 5 * 60 * 1000;

function ensureHistoryDir() {
  fs.mkdirSync(HISTORY_DIR, { recursive: true, mode: 0o700 });
}

function appendHistoryLine(snapshot) {
  ensureHistoryDir();

  fs.appendFileSync(HISTORY_FILE, JSON.stringify(snapshot) + '\n', { mode: 0o600 });

  try {
    const stat = fs.statSync(HISTORY_FILE);
    // Prune only when file grows enough to matter.
    if (stat.size > 8 * 1024 * 1024) {
      const lines = fs.readFileSync(HISTORY_FILE, 'utf8')
        .split('\n')
        .filter(Boolean)
        .slice(-HISTORY_MAX_LINES);
      fs.writeFileSync(HISTORY_FILE, lines.join('\n') + '\n', { mode: 0o600 });
    }
  } catch (e) {
    console.warn('[history] prune failed:', e.message);
  }
}

function readHistoryLines(limit = 288) {
  ensureHistoryDir();

  if (!fs.existsSync(HISTORY_FILE)) return [];

  const safeLimit = Math.max(1, Math.min(Number(limit) || 288, HISTORY_MAX_LINES));

  return fs.readFileSync(HISTORY_FILE, 'utf8')
    .split('\n')
    .filter(Boolean)
    .slice(-safeLimit)
    .map(line => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function readSessionSummary() {
  const sessionPath = path.join(OPENCLAW_BASE, 'agents/main/sessions/sessions.json');

  const result = {
    active24h: 0,
    errors7d: 0,
    aborted7d: 0,
    latestSessionAt: null,
    topModels24h: {},
  };

  if (!fs.existsSync(sessionPath)) return result;

  try {
    const data = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
    const now = Date.now();
    const cutoff24 = now - 24 * 60 * 60 * 1000;
    const cutoff7 = now - 7 * 24 * 60 * 60 * 1000;

    for (const s of Object.values(data)) {
      if (!s || !s.updatedAt) continue;

      if (!result.latestSessionAt || s.updatedAt > result.latestSessionAt) {
        result.latestSessionAt = s.updatedAt;
      }

      if (s.updatedAt > cutoff24) {
        result.active24h += 1;
        const model = s.model || 'unknown';
        result.topModels24h[model] = (result.topModels24h[model] || 0) + 1;
      }

      if (s.updatedAt > cutoff7 && (s.status === 'error' || s.abortedLastRun)) {
        result.errors7d += 1;
      }

      if (s.updatedAt > cutoff7 && s.abortedLastRun) {
        result.aborted7d += 1;
      }
    }
  } catch (e) {
    result.error = e.message;
  }

  return result;
}

function readLogWarningSummary() {
  const logPath = latestOpenClawLog();

  const result = {
    logPath,
    logFile: logPath ? path.basename(logPath) : null,
    warningCount: 0,
    quotaCount: 0,
    runtimeCount: 0,
    latestWarningAt: null,
  };

  if (!logPath || !fs.existsSync(logPath)) return result;

  try {
    const warnings = tailLines(logPath, 1200)
      .map(parseLogLine)
      .filter(e => /WARN|ERROR|rate_limit|cooldown|quota|payloads=0|assistant_error|failed|failover|Key limit|\b403\b|\b429\b/i.test(e.message));

    result.warningCount = warnings.length;
    result.quotaCount = warnings.filter(e => /rate_limit|cooldown|quota|usage limit|\b429\b/i.test(e.message)).length;
    result.runtimeCount = warnings.filter(e => /payloads=0|assistant_error|incomplete turn/i.test(e.message)).length;

    const last = warnings[warnings.length - 1];
    result.latestWarningAt = last?.time || null;
  } catch (e) {
    result.error = e.message;
  }

  return result;
}

function readConfigSnapshot() {
  const configPath = path.join(OPENCLAW_BASE, 'openclaw.json');

  try {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const defaults = config.agents?.defaults || {};
    const selectorModels = defaults.models || {};
    const automation = (config.agents?.list || []).find(a => a.id === 'automation')?.model || null;

    return {
      primary: defaults.model?.primary || null,
      fallbacks: defaults.model?.fallbacks || [],
      automation,
      selectorModelCount: Object.keys(selectorModels).length,
      channels: {
        discord: !!config.channels?.discord?.enabled,
        telegram: !!config.channels?.telegram?.enabled,
        browser: !!config.browser?.enabled,
      },
    };
  } catch (e) {
    return { error: e.message };
  }
}

async function collectHistorySnapshot(reason = 'interval') {
  const openrouter = await fetchOpenRouterSnapshot();

  const services = typeof getServiceHealth === 'function'
    ? [
        getServiceHealth('openclaw-gateway.service'),
        getServiceHealth('flat06-dashboard.service'),
        getServiceHealth('openclaw-chrome-debug.service'),
      ]
    : [];

  const deliveryQueuePath = path.join(OPENCLAW_BASE, 'delivery-queue');
  const deliveryQueue = typeof countFilesRecursive === 'function'
    ? countFilesRecursive(deliveryQueuePath, 4)
    : { count: null, bytes: null };

  const cron = typeof readCronHealth === 'function'
    ? readCronHealth()
    : { found: false, total: 0, enabled: 0, failing: 0 };

  const system = {
    uptimeSec: os.uptime(),
    load1: os.loadavg()[0],
    load5: os.loadavg()[1],
    load15: os.loadavg()[2],
    totalMemBytes: os.totalmem(),
    freeMemBytes: os.freemem(),
  };

  const snapshot = {
    ts: new Date().toISOString(),
    reason,
    system,
    config: readConfigSnapshot(),
    openrouter,
    sessions: readSessionSummary(),
    log: readLogWarningSummary(),
    services: {
      ok: services.filter(s => s.ok).length,
      total: services.length,
      items: services.map(s => ({
        unit: s.unit,
        ok: s.ok,
        activeState: s.activeState,
        subState: s.subState,
        pid: s.pid,
        uptimeSec: s.uptimeSec,
        cpuPct: s.cpuPct,
        memPct: s.memPct,
        rssKb: s.rssKb,
        restarts: s.restarts,
      })),
    },
    deliveryQueue: {
      files: deliveryQueue.count,
      bytes: deliveryQueue.bytes,
    },
    cron,
  };

  appendHistoryLine(snapshot);
  return snapshot;
}

app.get('/api/openclaw/history/snapshot', async (req, res) => {
  try {
    const snapshot = await collectHistorySnapshot('manual');
    res.json({ ok: true, snapshot });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/openclaw/history', (req, res) => {
  try {
    const limit = req.query.limit || 288;
    const snapshots = readHistoryLines(limit);
    res.json({
      ok: true,
      file: HISTORY_FILE,
      count: snapshots.length,
      latest: snapshots[snapshots.length - 1] || null,
      snapshots,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

function startHistoryCollector() {
  ensureHistoryDir();

  setTimeout(() => {
    collectHistorySnapshot('startup').catch(e => {
      console.warn('[history] startup snapshot failed:', e.message);
    });
  }, 15000);

  setInterval(() => {
    collectHistorySnapshot('interval').catch(e => {
      console.warn('[history] interval snapshot failed:', e.message);
    });
  }, HISTORY_INTERVAL_MS);

  console.log(`[history] collector enabled: ${HISTORY_FILE}`);
}

startHistoryCollector();


// --- OpenClaw Reliability / Attention Center ---
function scanQueueDetailed(dirPath, maxDepth = 4) {
  const result = {
    path: dirPath,
    files: 0,
    bytes: 0,
    oldestMtimeMs: null,
    newestMtimeMs: null,
    oldestFile: null,
    newestFile: null,
  };

  function walk(d, depth) {
    if (depth > maxDepth || !fs.existsSync(d)) return;

    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }

    for (const e of entries) {
      const full = path.join(d, e.name);
      try {
        if (e.isDirectory()) {
          walk(full, depth + 1);
        } else if (e.isFile()) {
          const st = fs.statSync(full);
          result.files += 1;
          result.bytes += st.size;

          if (result.oldestMtimeMs === null || st.mtimeMs < result.oldestMtimeMs) {
            result.oldestMtimeMs = st.mtimeMs;
            result.oldestFile = full;
          }

          if (result.newestMtimeMs === null || st.mtimeMs > result.newestMtimeMs) {
            result.newestMtimeMs = st.mtimeMs;
            result.newestFile = full;
          }
        }
      } catch {}
    }
  }

  walk(dirPath, 0);
  return result;
}

function readHistoryHealth() {
  const file = path.join(__dirname, 'data', 'openclaw-history.jsonl');

  if (!fs.existsSync(file)) {
    return {
      exists: false,
      file,
      count: 0,
      latestTs: null,
      latestAgeMs: null,
    };
  }

  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const latestLine = lines[lines.length - 1] || null;
    let latest = null;

    if (latestLine) {
      try {
        latest = JSON.parse(latestLine);
      } catch {}
    }

    const latestTs = latest?.ts || null;
    const latestAgeMs = latestTs ? Date.now() - Date.parse(latestTs) : null;

    return {
      exists: true,
      file,
      count: lines.length,
      latestTs,
      latestAgeMs,
      sizeBytes: fs.statSync(file).size,
    };
  } catch (e) {
    return {
      exists: true,
      file,
      error: e.message,
      count: 0,
      latestTs: null,
      latestAgeMs: null,
    };
  }
}

function readRecentReliabilityWarnings() {
  const logPath = latestOpenClawLog();

  const result = {
    logPath,
    logFile: logPath ? path.basename(logPath) : null,
    logAgeMs: null,
    warningCount: 0,
    quotaCount: 0,
    runtimeCount: 0,
    mcpCount: 0,
    zapierCount: 0,
    activeMemoryCount: 0,
    toolReadCount: 0,
    events: [],
  };

  if (!logPath || !fs.existsSync(logPath)) return result;

  try {
    const st = fs.statSync(logPath);
    result.logAgeMs = Date.now() - st.mtimeMs;

    const cutoffMs = Date.now() - 6 * 60 * 60 * 1000;

    const isBenignZapierMention = msg => /exec: .*?(zapier|mcp)|elevated command .*?(zapier|mcp)|grep .*?(zapier|mcp)|rg -n .*?(zapier|mcp)|openclaw mcp list|MCP servers \(|^- zapier\b/i.test(msg);
    const isZapierMcpOperationalIssue = msg => {
      if (!/(zapier|mcp|failed to start server|fetch failed)/i.test(msg)) return false;
      if (isBenignZapierMention(msg)) return false;
      return /failed|error|warn|timeout|timed out|denied|unauthorized|forbidden|unreachable|disconnect|invalid|ECONN|ENOTFOUND|ETIMEDOUT|\b401\b|\b403\b|\b429\b/i.test(msg);
    };

    const events = tailLines(logPath, 2200)
      .map(parseLogLine)
      .filter(e => {
        const msg = e.message || '';
        const raw = e.raw || '';

        // Ignore noisy resolver/routing logs that are not operational problems.
        if (/discord (channels|users|channel users) resolved/i.test(msg)) return false;
        if (/aliases:guild|guild:OpenClaw/i.test(msg)) return false;
        if (/health.*websocket|gateway\/ws/i.test(msg)) return false;
        if (isBenignZapierMention(msg)) return false;
        // Successful live session turns are INFO success logs; their numeric metrics
        // (outBytes=403, rawLines=429, durationMs=402...) are not HTTP statuses, so the
        // 40x/429 patterns below must not match them. Genuine "live session turn failed:"
        // lines lack the "turn:" token and still pass through.
        if (/\blive session turn:/i.test(msg)) return false;
        if (/^elevated command\s+(grep|rg).*(quota|rate-limit|rate_limit|usage limit|\b429\b)/i.test(msg)) return false;

        // Prefer recent events for the reliability panel.
        if (e.time) {
          const t = Date.parse(e.time);
          if (Number.isFinite(t) && t < cutoffMs) return false;
        }

        // Keep real operational failure patterns.
        if (/rate_limit|cooldown|quota|usage limit|payloads=0|assistant_error|incomplete turn|Key limit|\b(?:status|code)?\s*[:=]?\s*403\b|\b(?:status|code)?\s*[:=]?\s*429\b|too many requests|EISDIR|read failed/i.test(msg)) return true;
        if (isZapierMcpOperationalIssue(msg)) return true;
        if (/active-memory/i.test(msg)) return true;
        if (/billing|credits|timeout|overloaded|ECONN|ENOTFOUND|ETIMEDOUT/i.test(msg)) return true;

        // Keep real WARN/ERROR only if not one of the known noisy patterns above.
        if (raw.includes('"logLevelName":"ERROR"')) return true;
        if (raw.includes('"logLevelName":"WARN"') && /failed|error|denied|timeout|cooldown|limit|quota|disabled|EISDIR|mcp|zapier/i.test(msg)) return true;

        return false;
      });

    result.warningCount = events.length;
    result.quotaCount = events.filter(e => /rate_limit|cooldown|quota|usage limit|\b(?:status|code)?\s*[:=]?\s*429\b|too many requests/i.test(e.message)).length;
    result.runtimeCount = events.filter(e => /payloads=0|assistant_error|incomplete turn/i.test(e.message)).length;
    result.mcpCount = events.filter(e => isZapierMcpOperationalIssue(e.message || '') || /failed to start server/i.test(e.message || '')).length;
    result.zapierCount = events.filter(e => isZapierMcpOperationalIssue(e.message || '') && /zapier/i.test(e.message || '')).length;
    result.activeMemoryCount = events.filter(e => /active-memory/i.test(e.message)).length;
    result.toolReadCount = events.filter(e => /EISDIR|read failed/i.test(e.message)).length;

    // Build quotaBreakdown grouped by provider/model
    const quotaEvents = events.filter(e => {
      const msg = e.message || '';
      if (/"decision":"candidate_succeeded"/.test(msg)) return false;
      if (/"reason":"rate_limit"|"failoverReason":"rate_limit"|"profileFailureReason":"rate_limit"|"providerRuntimeFailureKind":"rate_limit"/i.test(msg)) return true;
      if (/usage limit|quota exceeded|insufficient quota|too many requests/i.test(msg)) return true;
      return false;
    });
    const breakdownMap = {};
    for (const e of quotaEvents) {
      const msg = e.message || '';
      let provider = null;
      let model = null;
      const provMatch = msg.match(/["']?candidateProvider["']?\s*[=:]\s*["']?([^\s"',}]+)/i) || msg.match(/["']?provider["']?\s*[=:]\s*["']?([^\s"',}]+)/i);
      const modMatch  = msg.match(/["']?candidateModel["']?\s*[=:]\s*["']?([^\s"',}]+)/i) || msg.match(/["']?model["']?\s*[=:]\s*["']?([^\s"',}]+)/i);
      if (provMatch) provider = provMatch[1].replace(/^openrouter\//, '');
      if (modMatch)  model    = modMatch[1].split('/').pop();
      const key = provider && model ? provider+'/'+model : provider||model||'unknown';
      breakdownMap[key] = (breakdownMap[key] || 0) + 1;
    }
    result.quotaBreakdown = Object.entries(breakdownMap).sort((a,b)=>b[1]-a[1]).map(([key,count])=>({key,count}));

    result.events = events.slice(-12).reverse().map(e => ({
      time: e.time,
      preview: cleanText(e.message, 340),
    }));
  } catch (e) {
    result.error = e.message;
  }

  return result;
}

function reliabilityStatusRank(status) {
  return { danger: 3, warn: 2, ok: 1, info: 0 }[status] || 0;
}

function makeCheck(id, title, status, detail, meta = {}) {
  return { id, title, status, detail, meta };
}

app.get('/api/openclaw/reliability', async (req, res) => {
  try {
    const configPath = path.join(OPENCLAW_BASE, 'openclaw.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

    const services = [
      getServiceHealth('openclaw-gateway.service'),
      getServiceHealth('flat06-dashboard.service'),
      getServiceHealth('openclaw-chrome-debug.service'),
    ];

    const gateway = services.find(s => s.unit === 'openclaw-gateway.service');
    const dashboard = services.find(s => s.unit === 'flat06-dashboard.service');
    const chrome = services.find(s => s.unit === 'openclaw-chrome-debug.service');

    const queue = scanQueueDetailed(path.join(OPENCLAW_BASE, 'delivery-queue'), 4);
    const queueOldestAgeMs = queue.oldestMtimeMs ? Date.now() - queue.oldestMtimeMs : null;

    const cron = readCronHealth();
    const history = readHistoryHealth();
    const warnings = readRecentReliabilityWarnings();
    const openrouter = await fetchOpenRouterSnapshot();

    const systemUsedMem = os.totalmem() - os.freemem();
    const systemMemPct = os.totalmem() ? (systemUsedMem / os.totalmem()) * 100 : null;

    const checks = [];

    for (const svc of services) {
      checks.push(makeCheck(
        `service-${svc.unit}`,
        svc.unit,
        svc.ok ? 'ok' : 'danger',
        svc.ok ? `${svc.activeState}/${svc.subState}` : `Service not active: ${svc.activeState}/${svc.subState}`,
        {
          pid: svc.pid,
          uptimeSec: svc.uptimeSec,
          rssKb: svc.rssKb,
          restarts: svc.restarts,
        }
      ));

      if ((svc.restarts || 0) > 0) {
        checks.push(makeCheck(
          `restart-${svc.unit}`,
          `${svc.unit} restarts`,
          svc.restarts >= 5 ? 'danger' : 'warn',
          `${svc.restarts} restart(s) recorded by systemd`,
          { restarts: svc.restarts }
        ));
      }
    }

    const gatewayRssMb = gateway?.rssKb ? gateway.rssKb / 1024 : null;
    checks.push(makeCheck(
      'gateway-memory',
      'Gateway memory',
      gatewayRssMb === null ? 'info' : gatewayRssMb > 2500 ? 'danger' : gatewayRssMb > 1800 ? 'warn' : 'ok',
      gatewayRssMb === null ? 'Memory unknown' : `${gatewayRssMb.toFixed(1)} MB RSS`,
      { rssMb: gatewayRssMb }
    ));

    checks.push(makeCheck(
      'system-memory',
      'System memory',
      systemMemPct === null ? 'info' : systemMemPct > 90 ? 'danger' : systemMemPct > 80 ? 'warn' : 'ok',
      systemMemPct === null ? 'Unknown' : `${systemMemPct.toFixed(1)}% used`,
      {
        usedBytes: systemUsedMem,
        totalBytes: os.totalmem(),
        freeBytes: os.freemem(),
      }
    ));

    checks.push(makeCheck(
      'log-freshness',
      'OpenClaw log freshness',
      warnings.logAgeMs === null ? 'warn' : warnings.logAgeMs > 60 * 60 * 1000 ? 'danger' : warnings.logAgeMs > 20 * 60 * 1000 ? 'warn' : 'ok',
      warnings.logAgeMs === null ? 'No log found' : `Latest log modified ${Math.round(warnings.logAgeMs / 60000)} minute(s) ago`,
      {
        logFile: warnings.logFile,
        logAgeMs: warnings.logAgeMs,
      }
    ));

    checks.push(makeCheck(
      'delivery-queue',
      'Delivery queue',
      queue.files > 25 ? 'danger' : queue.files > 0 ? 'warn' : 'ok',
      queue.files === 0
        ? 'Queue empty'
        : `${queue.files} file(s), oldest ${queueOldestAgeMs ? Math.round(queueOldestAgeMs / 60000) + ' min ago' : 'unknown age'}`,
      {
        files: queue.files,
        bytes: queue.bytes,
        oldestAgeMs: queueOldestAgeMs,
        oldestFile: queue.oldestFile,
      }
    ));

    checks.push(makeCheck(
      'cron-health',
      'Cron jobs',
      (cron.failing || 0) > 0 ? 'danger' : 'ok',
      `${cron.enabled || 0}/${cron.total || 0} enabled, ${cron.failing || 0} failing`,
      cron
    ));

    checks.push(makeCheck(
      'history-collector',
      'History collector',
      !history.exists ? 'danger' : history.latestAgeMs === null ? 'warn' : history.latestAgeMs > 20 * 60 * 1000 ? 'danger' : history.latestAgeMs > 10 * 60 * 1000 ? 'warn' : 'ok',
      !history.exists
        ? 'History file missing'
        : history.latestAgeMs === null
          ? 'No valid latest snapshot'
          : `${history.count} snapshot(s), latest ${Math.round(history.latestAgeMs / 60000)} min ago`,
      history
    ));

    checks.push(makeCheck(
      'recent-warnings',
      'Recent warnings',
      warnings.warningCount > 40 ? 'danger' : warnings.warningCount > 0 ? 'warn' : 'ok',
      `${warnings.warningCount} warning-like event(s) in recent log window`,
      {
        quotaCount: warnings.quotaCount,
        runtimeCount: warnings.runtimeCount,
        mcpCount: warnings.mcpCount,
        zapierCount: warnings.zapierCount,
        activeMemoryCount: warnings.activeMemoryCount,
        toolReadCount: warnings.toolReadCount,
      }
    ));

    if (warnings.zapierCount > 0) {
      checks.push(makeCheck(
        'zapier-mcp',
        'Zapier MCP',
        'warn',
        `${warnings.zapierCount} recent Zapier/MCP warning(s)`,
        { count: warnings.zapierCount }
      ));
    }

    if (warnings.activeMemoryCount > 0) {
      checks.push(makeCheck(
        'active-memory-config',
        'Active memory config',
        'info',
        'Config present while plugin disabled',
        { count: warnings.activeMemoryCount }
      ));
    }

    if (warnings.toolReadCount > 0) {
      checks.push(makeCheck(
        'tool-read-warning',
        'Tool read warning',
        'info',
        `${warnings.toolReadCount} recent directory/file read warning(s)`,
        { count: warnings.toolReadCount }
      ));
    }

    let openrouterStatus = 'ok';
    let openrouterDetail = 'OpenRouter key reachable';

    if (!openrouter.ok) {
      openrouterStatus = 'danger';
      openrouterDetail = openrouter.error || `OpenRouter API status ${openrouter.status || 'unknown'}`;
    } else if (openrouter.limit !== null && Number.isFinite(openrouter.limit)) {
      const remaining = openrouter.limit - openrouter.usage;
      const pct = openrouter.limit > 0 ? (remaining / openrouter.limit) * 100 : 0;
      openrouterDetail = `$${remaining.toFixed(2)} remaining of $${openrouter.limit.toFixed(2)} limit`;
      openrouterStatus = pct < 10 ? 'danger' : pct < 25 ? 'warn' : 'ok';
    }

    checks.push(makeCheck(
      'openrouter-key',
      'OpenRouter key',
      openrouterStatus,
      openrouterDetail,
      {
        usage: openrouter.usage,
        limit: openrouter.limit,
        label: openrouter.label,
      }
    ));

    const danger = checks.filter(c => c.status === 'danger').length;
    const warn = checks.filter(c => c.status === 'warn').length;
    const info = checks.filter(c => c.status === 'info').length;
    const ok = checks.filter(c => c.status === 'ok').length;

    const overall = danger > 0 ? 'danger' : warn > 0 ? 'warn' : 'ok';

    const checksSorted = checks.sort((a, b) => reliabilityStatusRank(b.status) - reliabilityStatusRank(a.status));

    res.json({
      updatedAt: new Date().toISOString(),
      overall,
      summary: {
        ok,
        warn,
        danger,
        info,
        total: checks.length,
      },
      system: {
        hostname: os.hostname(),
        loadavg: os.loadavg(),
        systemMemPct,
        uptimeSec: os.uptime(),
      },
      services: {
        gateway,
        dashboard,
        chrome,
      },
      queue,
      queueOldestAgeMs,
      cron,
      history,
      warnings,
      openrouter,
      config: {
        primary: config.agents?.defaults?.model?.primary || null,
        fallbacks: config.agents?.defaults?.model?.fallbacks || [],
      },
      checks: checksSorted,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


// --- OpenClaw Model Control Center / Read-only Inventory ---
function modelCostClass(ref) {
  if (!ref) return 'unknown';
  if (ref.startsWith('claude-cli/')) return 'subscription';
  if (ref.startsWith('openai-codex/')) return 'subscription';
  if (ref.includes(':free')) return 'free';
  if (ref.startsWith('openrouter/')) return 'openrouter-api';
  if (ref.startsWith('google/')) return 'google-api';
  if (ref.startsWith('openai/')) return 'openai-api';
  return 'unknown';
}

function modelProvider(ref) {
  if (!ref) return 'unknown';
  return ref.split('/')[0] || 'unknown';
}

function modelFamily(ref) {
  if (!ref) return 'unknown';
  if (ref.includes('gemini')) return 'Gemini';
  if (ref.includes('claude')) return 'Claude';
  if (ref.includes('gpt')) return 'GPT / Codex';
  if (ref.includes('kimi') || ref.includes('moonshot')) return 'Kimi / Moonshot';
  if (ref.includes('glm') || ref.includes('z-ai')) return 'GLM / Z.ai';
  if (ref.includes('deepseek')) return 'DeepSeek';
  if (ref.includes('qwen')) return 'Qwen';
  if (ref.includes('ling')) return 'Ling / InclusionAI';
  return 'Other';
}

function latestModelHealthLite() {
  const logPath = latestOpenClawLog();
  const status = {};

  function ensure(ref) {
    ref = canonicalModelRef(ref);
    if (!ref) return null;
    if (!status[ref]) {
      status[ref] = {
        model: ref,
        status: 'unknown',
        lastKind: null,
        lastEventTime: null,
        lastPreview: null,
      };
    }
    return status[ref];
  }

  function rank(v) {
    return { blocked: 5, broken: 4, warn: 3, ok: 2, seen: 1, unknown: 0 }[v] || 0;
  }

  function mark(ref, nextStatus, entry, kind) {
    const item = ensure(ref);
    if (!item) return;

    if (rank(nextStatus) >= rank(item.status)) {
      item.status = nextStatus;
      item.lastKind = kind || item.lastKind;
      item.lastEventTime = entry?.time || item.lastEventTime;
      item.lastPreview = cleanText(entry?.message || '', 260);
    }
  }

  if (logPath && fs.existsSync(logPath)) {
    for (const entry of tailLines(logPath, 2600).map(parseLogLine)) {
      const p = entry.payload || {};
      const msg = entry.message || '';

      if (p.event === 'model_fallback_decision') {
        const ref = normalizeModelRef(p.candidateProvider, p.candidateModel);

        if (p.decision === 'candidate_succeeded') {
          mark(ref, 'ok', entry, 'fallback_success');
        } else if (p.decision === 'candidate_failed') {
          const kind = detectModelFailureKind(entry);
          const st = ['quota', 'billing'].includes(kind) ? 'blocked' : kind === 'runtime' ? 'broken' : 'warn';
          mark(ref, st, entry, kind);
        }
      } else if (/payloads=0|assistant_error|incomplete turn|rate_limit|usage limit|Key limit|\b429\b|\b403\b/i.test(msg)) {
        const ref = normalizeModelRef(p.provider || p.sourceProvider, p.model || p.sourceModel);
        const kind = detectModelFailureKind(entry);
        const st = ['quota', 'billing'].includes(kind) ? 'blocked' : kind === 'runtime' ? 'broken' : 'warn';
        mark(ref, st, entry, kind);
      }
    }
  }

  return status;
}

app.get('/api/openclaw/model-control', (req, res) => {
  try {
    const configPath = path.join(OPENCLAW_BASE, 'openclaw.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

    const defaults = config.agents?.defaults || {};
    const selector = defaults.models || {};
    const mainModel = defaults.model || {};
    const automationModel = (config.agents?.list || []).find(a => a.id === 'automation')?.model || null;

    const health = latestModelHealthLite();

    const chainSet = new Set([
      mainModel.primary,
      ...(mainModel.fallbacks || []),
      automationModel?.primary,
      ...((automationModel || {}).fallbacks || []),
    ].filter(Boolean).map(canonicalModelRef));

    const models = Object.entries(selector)
      .map(([ref, data]) => {
        const canonical = canonicalModelRef(ref);
        const h = health[canonical] || {};
        return {
          model: canonical,
          alias: data?.alias || null,
          provider: modelProvider(canonical),
          family: modelFamily(canonical),
          costClass: modelCostClass(canonical),
          inChain: chainSet.has(canonical),
          status: h.status || 'unknown',
          lastKind: h.lastKind || null,
          lastEventTime: h.lastEventTime || null,
          lastPreview: h.lastPreview || null,
          testCommand: `/new ${canonical}`,
        };
      })
      .sort((a, b) => {
        if (a.inChain !== b.inChain) return a.inChain ? -1 : 1;
        if (a.status !== b.status) {
          const r = { blocked: 5, broken: 4, warn: 3, ok: 2, seen: 1, unknown: 0 };
          return (r[b.status] || 0) - (r[a.status] || 0);
        }
        return a.model.localeCompare(b.model);
      });

    const providerCounts = {};
    const familyCounts = {};
    const costClassCounts = {};
    const statusCounts = {};

    for (const m of models) {
      providerCounts[m.provider] = (providerCounts[m.provider] || 0) + 1;
      familyCounts[m.family] = (familyCounts[m.family] || 0) + 1;
      costClassCounts[m.costClass] = (costClassCounts[m.costClass] || 0) + 1;
      statusCounts[m.status] = (statusCounts[m.status] || 0) + 1;
    }

    const attention = models.filter(m => ['blocked', 'broken', 'warn'].includes(m.status));

    res.json({
      updatedAt: new Date().toISOString(),
      summary: {
        total: models.length,
        inChain: models.filter(m => m.inChain).length,
        attention: attention.length,
        providers: Object.keys(providerCounts).length,
      },
      main: {
        primary: canonicalModelRef(mainModel.primary),
        fallbacks: (mainModel.fallbacks || []).map(canonicalModelRef),
      },
      automation: automationModel ? {
        primary: canonicalModelRef(automationModel.primary),
        fallbacks: (automationModel.fallbacks || []).map(canonicalModelRef),
      } : null,
      providerCounts,
      familyCounts,
      costClassCounts,
      statusCounts,
      attention,
      models,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function readOpenClawConfigSafe() {
  const configPath = path.join(OPENCLAW_BASE, 'openclaw.json');
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

function getConfiguredRoutes() {
  const config = readOpenClawConfigSafe();
  const mainModel = config.agents?.defaults?.model || {};
  const automationModel = (config.agents?.list || []).find(a => a.id === 'automation')?.model || null;

  return {
    config,
    main: {
      primary: canonicalModelRef(mainModel.primary),
      fallbacks: (mainModel.fallbacks || []).map(canonicalModelRef),
    },
    automation: automationModel ? {
      primary: canonicalModelRef(automationModel.primary),
      fallbacks: (automationModel.fallbacks || []).map(canonicalModelRef),
    } : null,
  };
}

function readFocusedMonitorEntries(maxLines = 2400) {
  const logPath = latestOpenClawLog();
  const entries = tailLines(logPath, maxLines).map(parseLogLine);
  return { logPath, entries };
}

function routeSwitchStatus(routeName, routeConfig, entries) {
  if (!routeConfig?.primary) {
    return {
      route: routeName,
      primary: null,
      fallbacks: [],
      activeModel: null,
      isFallbackActive: false,
      fallbackTarget: null,
      lastSwitch: null,
    };
  }

  const routeSet = new Set([routeConfig.primary, ...(routeConfig.fallbacks || [])].filter(Boolean));

  const switchEvent = [...entries].reverse().find(entry => {
    const p = entry.payload || {};
    if (p.event !== 'model_fallback_decision' || p.decision !== 'candidate_succeeded') return false;

    const requested = normalizeModelRef(p.requestedProvider, p.requestedModel);
    const candidate = normalizeModelRef(p.candidateProvider, p.candidateModel);

    return requested === routeConfig.primary || routeSet.has(candidate);
  });

  let lastSwitch = null;
  if (switchEvent) {
    const p = switchEvent.payload || {};
    const requested = normalizeModelRef(p.requestedProvider, p.requestedModel);
    const candidate = normalizeModelRef(p.candidateProvider, p.candidateModel);
    lastSwitch = {
      time: switchEvent.time,
      requested,
      active: candidate,
      reason: p.reason || p.failoverReason || p.profileFailureReason || 'fallback',
      preview: cleanText(switchEvent.message, 260),
    };
  }

  const recentWindowMs = 90 * 60 * 1000;
  const isRecent = lastSwitch?.time && (Date.now() - Date.parse(lastSwitch.time)) < recentWindowMs;
  const isFallbackActive = !!(isRecent && lastSwitch?.active && lastSwitch.active !== routeConfig.primary);

  return {
    route: routeName,
    primary: routeConfig.primary,
    fallbacks: routeConfig.fallbacks || [],
    activeModel: isFallbackActive ? lastSwitch.active : routeConfig.primary,
    isFallbackActive,
    fallbackTarget: isFallbackActive ? lastSwitch.active : null,
    lastSwitch,
  };
}

function focusedQuotaSummary(entries, provider) {
  const events = entries
    .filter(entry => detectProvider(entry) === provider)
    .map(simplifyEvent)
    .filter(entry => ['quota', 'billing'].includes(entry.kind));

  return providerSummary(provider, events);
}

function buildFocusedMonitorSnapshot() {
  const routes = getConfiguredRoutes();
  const { logPath, entries } = readFocusedMonitorEntries();

  const mainRoute = routeSwitchStatus('main', routes.main, entries);
  const automationRoute = routeSwitchStatus('automation', routes.automation, entries);

  const recentSwitches = entries
    .filter(entry => {
      const p = entry.payload || {};
      return p.event === 'model_fallback_decision' && p.decision === 'candidate_succeeded';
    })
    .map(entry => {
      const p = entry.payload || {};
      const previousAttempts = Array.isArray(p.previousAttempts) ? p.previousAttempts : [];
      // A "switch" is only worth alerting on if at least one upstream attempt failed
      // for a reason other than watchdog idle-timeout. A pure watchdog cascade is
      // expected behaviour during long thinking turns and shouldn't blast Telegram.
      const watchdogOnly = previousAttempts.length > 0 && previousAttempts.every(att => isWatchdogTimeoutText(att?.errorPreview) || isWatchdogTimeoutText(att?.providerErrorMessagePreview));
      return {
        time: entry.time,
        requested: normalizeModelRef(p.requestedProvider, p.requestedModel),
        active: normalizeModelRef(p.candidateProvider, p.candidateModel),
        reason: p.reason || p.failoverReason || p.profileFailureReason || 'fallback',
        preview: cleanText(entry.message, 240),
        watchdogOnly,
      };
    })
    .filter(item => item.requested && item.active && item.requested !== item.active)
    .slice(-12)
    .reverse();

  const recentQuotaEvents = entries
    .filter(entry => ['openai-codex', 'claude-cli'].includes(detectProvider(entry)))
    .map(entry => ({ simple: simplifyEvent(entry) }))
    .filter(item => ['quota', 'billing'].includes(item.simple.kind))
    .slice(-12)
    .reverse()
    .map(item => ({
      time: item.simple.time,
      provider: item.simple.provider,
      model: canonicalModelRef(item.simple.model),
      kind: item.simple.kind,
      cooldownUntilMs: item.simple.cooldownUntilMs,
      preview: item.simple.preview,
    }));

  return {
    updatedAt: new Date().toISOString(),
    logPath,
    main: mainRoute,
    automation: automationRoute,
    quota: {
      codex: focusedQuotaSummary(entries, 'openai-codex'),
      claude: focusedQuotaSummary(entries, 'claude-cli'),
    },
    recentSwitches,
    recentQuotaEvents,
  };
}

app.get('/api/monitor/overview', async (req, res) => {
  try {
    const monitor = buildFocusedMonitorSnapshot();
    const alertCfg = telegramAlertConfig();
    const alertState = readAlertState();
    const today = new Date();
    const startOfMonth = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-01`;

    let openrouter = null;
    let billing = null;
    let fal = null;

    try {
      openrouter = await fetchOpenRouterSnapshot();
    } catch (e) {
      openrouter = { ok: false, error: e.message };
    }

    try {
      const falResp = await fetch('https://api.fal.ai/v1/account/billing?expand=credits', {
        headers: { Authorization: `Key ${FAL_ADMIN_KEY}` },
        signal: AbortSignal.timeout(8000),
      });
      const falData = await falResp.json().catch(() => ({}));
      fal = falResp.ok
        ? { creditBalance: falData.credits?.current_balance ?? null, currency: falData.credits?.currency || 'USD' }
        : { creditBalance: null, error: falData.error?.message || `HTTP ${falResp.status}` };
    } catch (e) {
      fal = { creditBalance: null, error: e.message };
    }

    try {
      const bq = new BigQuery({
        projectId: GOOGLE_PROJECT_ID,
        keyFilename: GOOGLE_CREDS_FILE,
      });

      const [tables] = await bq.dataset(BQ_DATASET).getTables();
      const billingTable = tables.find(t => t.id && t.id.startsWith('gcp_billing_export_resource'));
      const detailedTable = tables.find(t => t.id && t.id.startsWith('gcp_billing_export_v1'));
      const tableRef = billingTable || detailedTable;

      if (!tableRef) {
        billing = { status: 'pending', startOfMonth, breakdown: [] };
      } else {
        const tableName = `\`${GOOGLE_PROJECT_ID}.${BQ_DATASET}.${tableRef.id}\``;
        const query = `
          SELECT service.description AS service, sku.description AS sku, SUM(cost) AS total_cost, currency
          FROM ${tableName}
          WHERE DATE(usage_start_time) >= '${startOfMonth}'
          GROUP BY service, sku, currency
          ORDER BY total_cost DESC
          LIMIT 12
        `;
        const [rows] = await bq.query({ query, location: 'US' });
        const totalCost = rows.reduce((sum, row) => sum + Number(row.total_cost || 0), 0);
        billing = {
          status: 'ok',
          startOfMonth,
          totalCost,
          currency: rows[0]?.currency || 'USD',
          breakdown: rows.map(row => ({
            service: row.service,
            sku: row.sku,
            cost: Number(row.total_cost || 0),
          })),
        };
      }
    } catch (e) {
      billing = { status: 'error', error: e.message, startOfMonth, breakdown: [] };
    }

    res.json({
      updatedAt: new Date().toISOString(),
      openrouter,
      fal,
      billing,
      monitor,
      alerts: {
        enabled: alertCfg.enabled,
        chatId: alertCfg.chatId,
        cooldownMinutes: alertCfg.cooldownMinutes,
        lastSent: Object.entries(alertState || {})
          .filter(([key]) => key.startsWith('focused-alert:'))
          .map(([key, value]) => ({
            key,
            lastSentAt: value?.lastSentAt || null,
            meta: value?.meta || {},
          }))
          .sort((a, b) => (b.lastSentAt ? Date.parse(b.lastSentAt) : 0) - (a.lastSentAt ? Date.parse(a.lastSentAt) : 0))
          .slice(0, 20),
      },
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


// --- Telegram Alert Sender ---
const ALERT_STATE_FILE = path.join(__dirname, 'data', 'alert-state.json');

function readAlertState() {
  try {
    if (!fs.existsSync(ALERT_STATE_FILE)) return {};
    return JSON.parse(fs.readFileSync(ALERT_STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeAlertState(state) {
  fs.mkdirSync(path.dirname(ALERT_STATE_FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(ALERT_STATE_FILE, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
}

function telegramAlertConfig() {
  return {
    enabled: String(process.env.TELEGRAM_ALERT_ENABLED || 'false').toLowerCase() === 'true',
    token: process.env.TELEGRAM_ALERT_BOT_TOKEN || '',
    chatId: process.env.TELEGRAM_ALERT_CHAT_ID || '',
    cooldownMinutes: Number(process.env.TELEGRAM_ALERT_COOLDOWN_MINUTES || 60),
  };
}

async function sendTelegramAlert(text) {
  const cfg = telegramAlertConfig();

  if (!cfg.enabled) {
    return { ok: false, skipped: true, reason: 'Telegram alerts disabled' };
  }

  if (!cfg.token || !cfg.chatId) {
    return { ok: false, error: 'Telegram alert token/chat ID missing' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);

  try {
    const resp = await fetch(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        chat_id: cfg.chatId,
        text,
        disable_web_page_preview: true,
      }),
    });

    const data = await resp.json().catch(() => ({}));

    return {
      ok: resp.ok,
      status: resp.status,
      telegramOk: data.ok,
      description: data.description || null,
      resultMessageId: data.result?.message_id || null,
    };
  } catch (e) {
    return {
      ok: false,
      error: e.name === 'AbortError' ? 'Telegram request timed out' : e.message,
    };
  } finally {
    clearTimeout(timeout);
  }
}

function shortHostStatusLine() {
  try {
    const load = os.loadavg()[0].toFixed(2);
    const memPct = (((os.totalmem() - os.freemem()) / os.totalmem()) * 100).toFixed(1);
    return `Host: ${os.hostname()} · load ${load} · memory ${memPct}%`;
  } catch {
    return `Host: ${os.hostname()}`;
  }
}

app.get('/api/openclaw/alerts/telegram/test', async (req, res) => {
  try {
    const cfg = telegramAlertConfig();
    const confirmed = req.query.confirm === '1' || req.query.confirm === 'true';

    if (!confirmed) {
      return res.json({
        ok: true,
        skipped: true,
        reason: 'Test alert not sent. Add ?confirm=1 to intentionally send a Telegram test alert.',
        config: {
          enabled: cfg.enabled,
          chatId: cfg.chatId,
          cooldownMinutes: cfg.cooldownMinutes,
          tokenConfigured: !!cfg.token,
        },
      });
    }

    const now = new Date().toLocaleString();
    const result = await sendTelegramAlert(
      `FLAT06 Dashboard test alert

` +
      `Time: ${now}
` +
      `${shortHostStatusLine()}

` +
      `Telegram alerts are connected.`
    );

    res.json({
      ok: !!result.ok,
      result,
      config: {
        enabled: cfg.enabled,
        chatId: cfg.chatId,
        cooldownMinutes: cfg.cooldownMinutes,
        tokenConfigured: !!cfg.token,
      },
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});



// --- OpenRouter Snapshot Override: key status + account credit balance ---
function getOpenRouterCreditThresholds() {
  return {
    warnUsd: Number(process.env.OPENROUTER_CREDIT_WARN_USD || 5),
    dangerUsd: Number(process.env.OPENROUTER_CREDIT_DANGER_USD || 2),
  };
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchJsonWithRetry(url, options = {}, retries = 2, delayMs = 1200) {
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const resp = await fetch(url, options);
      const data = await resp.json().catch(() => ({}));
      return { resp, data, attempt };
    } catch (e) {
      lastError = e;
      if (attempt < retries) await sleep(delayMs * (attempt + 1));
    }
  }

  throw lastError || new Error('fetch failed');
}

async function fetchOpenRouterSnapshot() {
  const result = {
    ok: false,
    status: null,
    error: null,

    label: null,
    usage: null,
    limit: null,
    isFreeTier: false,
    rateLimitRequests: null,
    rateLimitInterval: null,

    creditBalance: null,
    totalCredits: null,
    totalUsage: null,
    creditsError: null,
    keyError: null,
  };

  try {
    try {
      const { resp: keyResp, data: keyData } = await fetchJsonWithRetry('https://openrouter.ai/api/v1/auth/key', {
        headers: { Authorization: `Bearer ${OPENROUTER_KEY}` },
      });

      result.status = keyResp.status;

      if (!keyResp.ok) {
        result.keyError = keyData.error?.message || `OpenRouter key endpoint HTTP ${keyResp.status}`;
      } else {
        result.ok = true;
        result.label = keyData.data?.label || null;
        result.usage = keyData.data?.usage ?? null;
        result.limit = keyData.data?.limit ?? null;
        result.isFreeTier = keyData.data?.is_free_tier || false;
        result.rateLimitRequests = keyData.data?.rate_limit?.requests ?? null;
        result.rateLimitInterval = keyData.data?.rate_limit?.interval ?? null;
      }
    } catch (e) {
      result.keyError = e.name === 'AbortError' ? 'OpenRouter key request timed out' : e.message;
    }

    try {
      const { resp: creditsResp, data: creditsData } = await fetchJsonWithRetry('https://openrouter.ai/api/v1/credits', {
        headers: { Authorization: `Bearer ${OPENROUTER_KEY}` },
      });

      if (!creditsResp.ok) {
        result.creditsError = creditsData.error?.message || `OpenRouter credits endpoint HTTP ${creditsResp.status}`;
      } else {
        const totalCredits = Number(creditsData.data?.total_credits);
        const totalUsage = Number(creditsData.data?.total_usage);

        if (Number.isFinite(totalCredits) && Number.isFinite(totalUsage)) {
          result.ok = true;
          result.totalCredits = totalCredits;
          result.totalUsage = totalUsage;
          result.creditBalance = totalCredits - totalUsage;
        } else {
          result.creditsError = 'OpenRouter credits response missing total_credits/total_usage';
        }
      }
    } catch (e) {
      result.creditsError = e.name === 'AbortError' ? 'OpenRouter credits request timed out' : e.message;
    }

    if (!result.ok) {
      result.error = result.keyError || result.creditsError || 'OpenRouter snapshot unavailable';
    }

    return result;
  } catch (e) {
    return {
      ...result,
      ok: false,
      error: e.message,
    };
  }
}

// --- Telegram Alert Checker ---
function alertCooldownMs() {
  return Math.max(1, telegramAlertConfig().cooldownMinutes || 60) * 60 * 1000;
}

function canSendAlert(key, force = false) {
  if (force) return true;

  const state = readAlertState();
  const last = state[key]?.lastSentAt ? Date.parse(state[key].lastSentAt) : 0;

  return !last || (Date.now() - last) > alertCooldownMs();
}

function markAlertSent(key, meta = {}) {
  const state = readAlertState();

  state[key] = {
    lastSentAt: new Date().toISOString(),
    meta,
  };

  writeAlertState(state);
}

function alertLine(label, value) {
  return `${label}: ${value}`;
}

function updateOpenRouterFailureState(openrouter) {
  const state = readAlertState();
  const key = 'health:openrouter';
  const prev = state[key] || {};
  const consecutiveFailures = openrouter.ok ? 0 : Number(prev.consecutiveFailures || 0) + 1;

  state[key] = {
    consecutiveFailures,
    lastOkAt: openrouter.ok ? new Date().toISOString() : (prev.lastOkAt || null),
    lastErrorAt: openrouter.ok ? (prev.lastErrorAt || null) : new Date().toISOString(),
    lastError: openrouter.ok ? null : (openrouter.error || openrouter.keyError || openrouter.creditsError || 'OpenRouter snapshot unavailable'),
  };

  writeAlertState(state);
  return state[key];
}

function focusedAlertAlreadySent(key) {
  const state = readAlertState();
  return !!state[key]?.lastSentAt;
}

function buildFocusedAlertCandidates() {
  const monitor = buildFocusedMonitorSnapshot();
  const entries = [];

  for (const item of monitor.recentQuotaEvents.slice(0, 6)) {
    const providerLabel = item.provider === 'claude-cli' ? 'Claude CLI' : item.provider === 'openai-codex' ? 'Codex' : item.provider;
    const eventKey = `focused-alert:quota:${item.provider}:${item.time || 'unknown'}:${item.model || 'unknown'}`;
    entries.push({
      key: eventKey,
      kind: 'quota',
      time: item.time,
      provider: item.provider,
      model: item.model,
      message:
        `FLAT06 model quota alert\n\n` +
        `Provider: ${providerLabel}\n` +
        `Model: ${item.model || 'unknown'}\n` +
        `Time: ${item.time || 'unknown'}\n` +
        `Type: ${item.kind}\n` +
        `${item.preview || ''}`,
    });
  }

  for (const item of monitor.recentSwitches.slice(0, 6)) {
    if (item.watchdogOnly) continue; // suppress noisy watchdog-only fallbacks
    const eventKey = `focused-alert:switch:${item.time || 'unknown'}:${item.requested || 'unknown'}:${item.active || 'unknown'}`;
    entries.push({
      key: eventKey,
      kind: 'switch',
      time: item.time,
      requested: item.requested,
      active: item.active,
      message:
        `FLAT06 model switch detected\n\n` +
        `Requested: ${item.requested || 'unknown'}\n` +
        `Switched to: ${item.active || 'unknown'}\n` +
        `Time: ${item.time || 'unknown'}\n` +
        `Reason: ${item.reason || 'fallback'}\n` +
        `${item.preview || ''}`,
    });
  }

  return entries
    .filter(item => item.time && (Date.now() - Date.parse(item.time)) < 6 * 60 * 60 * 1000)
    .sort((a, b) => Date.parse(a.time || 0) - Date.parse(b.time || 0));
}

function alertCandidateGroupKey(item) {
  return item.kind === 'switch' ? 'switch' : item.kind === 'quota' ? 'quota' : 'other';
}

function groupAlertCandidates(items) {
  const groups = new Map();
  for (const item of items) {
    const key = alertCandidateGroupKey(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return Array.from(groups.entries()).map(([kind, entries]) => ({ kind, entries }));
}

function buildGroupedAlertMessage(group) {
  const entries = group.entries || [];
  if (entries.length === 1) return entries[0].message;

  if (group.kind === 'switch') {
    return `FLAT06 model switch digest\n\n` +
      `${entries.length} model switch event(s) detected.\n\n` +
      entries.map((item, idx) =>
        `${idx + 1}. ${item.requested || 'unknown'} → ${item.active || 'unknown'}\n` +
        `   Time: ${item.time || 'unknown'}\n` +
        `   Reason: ${item.reason || 'fallback'}`
      ).join('\n\n');
  }

  if (group.kind === 'quota') {
    return `FLAT06 model quota digest\n\n` +
      `${entries.length} quota/billing event(s) detected.\n\n` +
      entries.map((item, idx) =>
        `${idx + 1}. ${item.provider || 'unknown'} · ${item.model || 'unknown'}\n` +
        `   Time: ${item.time || 'unknown'}\n` +
        `   Type: ${item.kind || 'quota'}`
      ).join('\n\n');
  }

  return `FLAT06 alert digest\n\n` + entries.map((item, idx) => `${idx + 1}. ${item.kind || 'alert'} · ${item.time || 'unknown'}`).join('\n');
}

async function runTelegramAlertCheck(reason = 'auto', force = false, dryRun = false) {
  const candidates = buildFocusedAlertCandidates();
  const pending = force ? candidates : candidates.filter(item => !focusedAlertAlreadySent(item.key));
  const groups = groupAlertCandidates(pending);

  if (!pending.length) {
    return {
      ok: true,
      sent: false,
      reason: 'no new focused alerts',
      checks: [],
      groups: [],
    };
  }

  if (dryRun) {
    return {
      ok: true,
      sent: false,
      dryRun: true,
      reason: 'dry run only',
      checks: pending,
      groups: groups.map(g => ({ kind: g.kind, count: g.entries.length, keys: g.entries.map(e => e.key) })),
    };
  }

  const sent = [];
  for (const group of groups) {
    const message = buildGroupedAlertMessage(group);
    const result = await sendTelegramAlert(message);
    sent.push({
      kind: group.kind,
      keys: group.entries.map(item => item.key),
      count: group.entries.length,
      grouped: group.entries.length > 1,
      result,
    });

    if (result.ok) {
      for (const item of group.entries) {
        markAlertSent(item.key, {
          reason,
          kind: item.kind,
          time: item.time,
          requested: item.requested || null,
          active: item.active || null,
          provider: item.provider || null,
          model: item.model || null,
          grouped: group.entries.length > 1,
          groupKind: group.kind,
        });
      }
    }
  }

  return {
    ok: sent.every(item => item.result?.ok),
    sent: sent.some(item => item.result?.ok),
    result: sent,
    checks: pending,
    groups: groups.map(g => ({ kind: g.kind, count: g.entries.length, keys: g.entries.map(e => e.key) })),
  };
}

app.get('/api/openclaw/alerts/check', async (req, res) => {
  try {
    const force = req.query.force === '1' || req.query.force === 'true';
    const dryRun = req.query.dryRun === '1' || req.query.dryRun === 'true';
    const reason = dryRun ? 'manual-dry-run' : force ? 'manual-force' : 'manual';
    const result = await runTelegramAlertCheck(reason, force, dryRun);
    res.json(result);
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

function startTelegramAlertScheduler() {
  if (!telegramAlertConfig().enabled) {
    console.log('[alerts] Telegram alert scheduler disabled');
    return;
  }

  setTimeout(() => {
    runTelegramAlertCheck('startup', false).catch(e => {
      console.warn('[alerts] startup check failed:', e.message);
    });
  }, 45000);

  setInterval(() => {
    runTelegramAlertCheck('interval', false).catch(e => {
      console.warn('[alerts] interval check failed:', e.message);
    });
  }, 5 * 60 * 1000);

  console.log('[alerts] Telegram alert scheduler enabled (focused mode)');
}

startTelegramAlertScheduler();


app.get('/api/openclaw/alerts/status', (req, res) => {
  try {
    const cfg = telegramAlertConfig();
    const state = readAlertState();
    const keys = Object.keys(state || {}).sort();

    res.json({
      ok: true,
      updatedAt: new Date().toISOString(),
      config: {
        enabled: cfg.enabled,
        chatId: cfg.chatId,
        cooldownMinutes: cfg.cooldownMinutes,
        tokenConfigured: !!cfg.token,
      },
      state: {
        file: ALERT_STATE_FILE,
        count: keys.length,
        keys,
        items: keys.map(k => ({
          key: k,
          lastSentAt: state[k]?.lastSentAt || null,
          meta: state[k]?.meta || {},
        })).sort((a, b) => (b.lastSentAt ? Date.parse(b.lastSentAt) : 0) - (a.lastSentAt ? Date.parse(a.lastSentAt) : 0)),
      },
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});


// --- MISSION CONTROL API ---
const TASKS_FILE = '/home/flat06/.openclaw/workspace/03 Projects/Mission Control/data/tasks.json';
const TASK_RUNS_DB = path.join(OPENCLAW_BASE, 'tasks/runs.sqlite');
const PROJECTS_FILE = '/home/flat06/.openclaw/workspace/03 Projects/Mission Control/data/projects.json';
const WORKSPACE_BASE = '/home/flat06/.openclaw/workspace';
const MEMORY_INDEX_FILE = path.join(WORKSPACE_BASE, 'MEMORY.md');
const MEMORY_DIR = path.join(WORKSPACE_BASE, 'memory');
const DOCS_DIRS = [
  { dir: path.join(WORKSPACE_BASE, '01 Dashboard'), label: 'Dashboard' },
  { dir: path.join(WORKSPACE_BASE, '03 Projects'), label: 'Projects' },
  { dir: path.join(WORKSPACE_BASE, '04 People'), label: 'People' },
  { dir: path.join(WORKSPACE_BASE, '05 Decisions'), label: 'Decisions' },
  { dir: path.join(WORKSPACE_BASE, '06 SOPs'), label: 'SOPs' },
  { dir: WORKSPACE_BASE, label: 'Workspace', flat: true },
];

function atomicWriteFile(filePath, content, options) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  fs.writeFileSync(tmpPath, content, options);
  fs.renameSync(tmpPath, filePath);
}

function atomicWriteJson(filePath, data) {
  atomicWriteFile(filePath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
}

function isInsideBase(candidate, baseDir) {
  return candidate === baseDir || candidate.startsWith(baseDir + path.sep);
}

function resolveWorkspaceFile(filePath, { mustExist = true } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    const err = new Error('Missing path');
    err.statusCode = 400;
    throw err;
  }
  if (path.isAbsolute(filePath) || filePath.includes(0)) {
    const err = new Error('Access denied');
    err.statusCode = 403;
    throw err;
  }

  let fullPath;
  if (filePath.startsWith('memory/')) {
    fullPath = path.join(MEMORY_DIR, filePath.slice('memory/'.length));
  } else if (filePath === 'MEMORY.md') {
    fullPath = MEMORY_INDEX_FILE;
  } else if (filePath.startsWith('docs/')) {
    fullPath = path.join(WORKSPACE_BASE, filePath);
  } else {
    fullPath = path.join(WORKSPACE_BASE, filePath);
  }

  const baseDir = path.resolve(WORKSPACE_BASE);
  fullPath = path.resolve(fullPath);
  if (!isInsideBase(fullPath, baseDir)) {
    const err = new Error('Access denied');
    err.statusCode = 403;
    throw err;
  }

  if (fs.existsSync(fullPath)) {
    const realPath = fs.realpathSync(fullPath);
    if (!isInsideBase(realPath, baseDir)) {
      const err = new Error('Access denied');
      err.statusCode = 403;
      throw err;
    }
  } else if (mustExist) {
    const err = new Error('File not found');
    err.statusCode = 404;
    throw err;
  }

  return fullPath;
}

function textField(value, fallback = '', max = 500) {
  if (value == null) return fallback;
  if (typeof value !== 'string') return null;
  return value.trim().slice(0, max);
}

function validateTaskList(tasks) {
  if (!Array.isArray(tasks)) return 'Request body must be an array of tasks';
  if (tasks.length > 500) return 'Too many tasks';
  const ids = new Set();
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    if (!t || typeof t !== 'object' || Array.isArray(t)) return `Task at index ${i} is not an object`;
    if (typeof t.id !== 'string' || !t.id.trim() || t.id.length > 120) return `Task at index ${i} missing valid string id`;
    if (ids.has(t.id)) return `Duplicate task id ${t.id}`;
    ids.add(t.id);
    if (typeof t.title !== 'string' || !t.title.trim() || t.title.length > 240) return `Task ${t.id} missing valid title`;
    if (typeof t.status !== 'string' || !TASK_STATUSES.has(t.status)) return `Task ${t.id} has invalid status "${t.status}"`;
    if (t.assignee != null && (typeof t.assignee !== 'string' || t.assignee.length > 120)) return `Task ${t.id} assignee must be short string`;
    if (t.description != null && (typeof t.description !== 'string' || t.description.length > 2000)) return `Task ${t.id} description is too long`;
  }
  return null;
}

function validateFeedbackEntry(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const type = textField(body.type, 'note', 24);
  if (!['bug', 'idea', 'note', 'praise'].includes(type)) return null;
  const subject = textField(body.subject, '', 180);
  if (!subject) return null;
  const notes = textField(body.notes, '', 2000);
  if (notes === null) return null;
  const status = ['open', 'resolved'].includes(body.status) ? body.status : 'open';
  return {
    // Preserve id/date on re-validation (used by /replace) so editing/deleting one entry
    // doesn't regenerate ids or reset every other entry's date to now.
    id: textField(body.id, '', 64) || crypto.randomUUID(),
    type, subject, notes, status,
    date: textField(body.date, '', 40) || new Date().toISOString(),
  };
}

function validateFeedbackData(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.entries) || body.entries.length > 500) return null;
  const entries = body.entries.map(validateFeedbackEntry);
  if (entries.some(v => !v)) return null;
  return { entries };
}

function validatePersonEntry(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const name = textField(body.name, '', 120);
  if (!name) return null;
  return {
    id: textField(body.id, `person-${Date.now()}`, 120) || `person-${Date.now()}`,
    name,
    role: textField(body.role, '', 160) || '',
    org: textField(body.org, '', 160) || '',
    channel: textField(body.channel, '', 80) || '',
    contact: textField(body.contact, '', 180) || '',
    tags: Array.isArray(body.tags) ? body.tags.map(t => textField(t, '', 40)).filter(Boolean).slice(0, 12) : [],
    notes: textField(body.notes, '', 2000) || '',
    icon: textField(body.icon, 'person', 24) || 'person',
    color: /^#[0-9a-f]{6}$/i.test(body.color || '') ? body.color : '#94a3b8',
  };
}

function validatePeopleData(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.contacts) || body.contacts.length > 500) return null;
  const contacts = body.contacts.map(validatePersonEntry);
  if (contacts.some(v => !v)) return null;
  return { contacts };
}


function readManualTasks() {
  if (!fs.existsSync(TASKS_FILE)) return [];
  const data = JSON.parse(fs.readFileSync(TASKS_FILE, 'utf8'));
  return Array.isArray(data) ? data : [];
}

function taskIso(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

function compactText(value, max = 220) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function taskRunBoardStatus(status, error) {
  const s = String(status || '').toLowerCase();
  if (['succeeded', 'success', 'completed', 'complete', 'done', 'closed'].includes(s)) return 'Done';
  if (['running', 'busy', 'started', 'in_progress', 'active'].includes(s)) return 'In Progress';
  if (['blocked', 'waiting', 'pending', 'queued', 'paused'].includes(s) || error) return 'Review';
  if (['failed', 'error', 'cancelled', 'canceled', 'aborted'].includes(s)) return 'Review';
  return 'Backlog';
}

function readTaskRunRows() {
  if (!fs.existsSync(TASK_RUNS_DB)) return [];
  const query = [
    'SELECT task_id, runtime, task_kind, requester_session_key, owner_key, child_session_key,',
    '       agent_id, label, task, status, delivery_status, created_at, started_at,',
    '       ended_at, last_event_at, error, progress_summary, terminal_summary,',
    '       terminal_outcome',
    'FROM task_runs',
    "WHERE COALESCE(last_event_at, started_at, created_at) >= strftime('%s','now','-14 days') * 1000",
    "   OR status IN ('running','busy','pending','queued','started')",
    'ORDER BY COALESCE(last_event_at, started_at, created_at) DESC',
    'LIMIT 120',
  ].join(' ');
  try {
    const out = execFileSync('sqlite3', ['-json', TASK_RUNS_DB, query], {
      encoding: 'utf8', timeout: 2500, maxBuffer: 1024 * 1024,
    });
    return out.trim() ? JSON.parse(out) : [];
  } catch (e) {
    return [{ task_id: 'task-runs-error', runtime: 'openclaw', status: 'error', label: 'Task run database unavailable', task: e.message, error: e.message, created_at: Date.now(), last_event_at: Date.now() }];
  }
}

function taskRunTitle(row) {
  const label = compactText(row.label, 120);
  if (label) return label;
  return compactText(String(row.task || '').split('\n')[0], 120) || row.task_id;
}

function manualTaskCard(task) {
  const status = TASK_STATUSES.has(task.status) ? task.status : 'Backlog';
  return {
    ...task,
    status,
    source: 'manual',
    sourceLabel: 'Manual',
    runtime: null,
    taskName: task.title,
    draggable: true,
  };
}

function taskRunCard(row) {
  const updatedMs = row.last_event_at || row.ended_at || row.started_at || row.created_at || null;
  const summary = compactText(row.progress_summary || row.terminal_summary || row.error || row.task, 260);
  return {
    id: 'run-' + row.task_id,
    title: taskRunTitle(row),
    description: summary,
    status: taskRunBoardStatus(row.status, row.error),
    assignee: row.agent_id || 'OpenClaw',
    source: 'openclaw',
    sourceLabel: row.task_kind ? 'OpenClaw ' + row.task_kind : 'OpenClaw run',
    runtime: row.runtime || null,
    taskName: row.label || null,
    rawStatus: row.status || null,
    deliveryStatus: row.delivery_status || null,
    createdAt: taskIso(row.created_at),
    startedAt: taskIso(row.started_at),
    updatedAt: taskIso(updatedMs),
    endedAt: taskIso(row.ended_at),
    sessionKey: row.child_session_key || row.owner_key || row.requester_session_key || null,
    terminalOutcome: row.terminal_outcome || null,
    draggable: false,
  };
}

function buildTaskBoard() {
  const manualTasks = readManualTasks().map(manualTaskCard);
  const runTasks = readTaskRunRows().map(taskRunCard);
  return {
    updatedAt: new Date().toISOString(),
    columns: [
      { status: 'Backlog', label: 'Inbox / Backlog' },
      { status: 'In Progress', label: 'Active / In Progress' },
      { status: 'Review', label: 'Waiting / Blocked' },
      { status: 'Done', label: 'Done / Closed' },
    ],
    tasks: [...runTasks, ...manualTasks],
    sources: {
      openclawRuns: runTasks.length,
      manual: manualTasks.length,
      taskRunsDb: TASK_RUNS_DB,
      manualFile: TASKS_FILE,
    },
    limitations: 'OpenClaw task runs and recent session metadata are local sources; informal requests that never create a task run appear only as sessions/activity.',
  };
}

app.get('/api/mc/task-board', requireDashboardAuth, (req, res) => {
  try {
    res.json(buildTaskBoard());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/mc/tasks', requireDashboardAuth, (req, res) => {
  try {
    if (fs.existsSync(TASKS_FILE)) {
      res.json(JSON.parse(fs.readFileSync(TASKS_FILE, 'utf8')));
    } else {
      res.json([]);
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const TASK_STATUSES = new Set(['Backlog', 'In Progress', 'Review', 'Done']);

app.post('/api/mc/tasks', requireDashboardAuth, express.json({ limit: '1mb' }), (req, res) => {
  try {
    const error = validateTaskList(req.body);
    if (error) return res.status(400).json({ error });
    fs.mkdirSync(path.dirname(TASKS_FILE), { recursive: true, mode: 0o700 });
    atomicWriteJson(TASKS_FILE, req.body);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PROJECTS_DIR = path.join(WORKSPACE_BASE, '03 Projects');

function parseProjectMd(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split('\n');
  const title = (lines.find(l => l.startsWith('# ')) || '').replace(/^# /, '').trim();

  function getSection(heading) {
    const re = new RegExp(`^## ${heading}`, 'i');
    const idx = lines.findIndex(l => re.test(l));
    if (idx === -1) return null;
    const out = [];
    for (let i = idx + 1; i < lines.length; i++) {
      if (lines[i].startsWith('## ')) break;
      out.push(lines[i]);
    }
    return out.join('\n').trim();
  }

  // Accept ## Status, ## Current Status, or inline "Status: ..." line
  const statusRaw = getSection('Status') || getSection('Current Status');
  const inlineStatus = !statusRaw
    ? (lines.find(l => /^Status:\s/i.test(l)) || '').replace(/^Status:\s*/i, '').trim()
    : null;
  if (!statusRaw && !inlineStatus) return null; // skip non-project files

  const statusCandidates = (statusRaw || inlineStatus || '').split('\n').map(l =>
    l.replace(/^Status:\s*/i, '').replace(/[🔧✅⚡🔄*-]/g, '').trim()
  ).filter(l => l.length > 0 && l.length <= 30);
  let status = statusCandidates[0] || '';
  if (!status) {
    // Long narrative section — extract keyword (check "in progress" before "completed")
    const full = (statusRaw || '').toLowerCase();
    if (full.includes('in progress') || full.includes('building')) status = 'In Progress';
    else if (full.includes('active')) status = 'Active';
    else if (full.includes('planning')) status = 'Planning';
    else if (full.includes('develop')) status = 'Developing';
    else if (full.includes('complet')) status = 'Completed';
    else status = 'Active';
  }

  const ownerRaw = getSection('Owner') || '';
  const inlineOwner = !ownerRaw.trim()
    ? (lines.find(l => /^(Owner|Properti|By):\s/i.test(l)) || '').replace(/^[^:]+:\s*/i, '').trim()
    : '';
  const owner = (ownerRaw.split('\n')[0].trim() || inlineOwner || '—');

  const objectiveRaw = getSection('Objective') || getSection('Tujuan') || '';
  const description = objectiveRaw.split('\n').filter(l => l.trim()).slice(0, 2).join(' ').trim().slice(0, 200);

  // Progress from Key Milestones checkboxes
  const milestonesSection = getSection('Key Milestones') || '';
  const checked = (milestonesSection.match(/- \[x\]/gi) || []).length;
  const unchecked = (milestonesSection.match(/- \[ \]/g) || []).length;
  const total = checked + unchecked;
  let progress = total > 0 ? Math.round((checked / total) * 100) : null;

  if (progress === null) {
    const s = status.toLowerCase();
    if (s.includes('complet') || s.includes('done')) progress = 100;
    else if (s.includes('active') && !s.includes('develop')) progress = 50;
    else if (s.includes('progress') || s.includes('building')) progress = 40;
    else if (s.includes('develop')) progress = 25;
    else if (s.includes('planning') || s.includes('plan')) progress = 15;
    else progress = 0;
  }

  // If marked Completed but milestones show remaining work, correct the status
  if (status === 'Completed' && unchecked > 0) status = 'In Progress';

  // Priority: ## Priority section, inline "Priority:" line, or inferred from progress/status
  const prioritySection = getSection('Priority') || '';
  const inlinePriority = !prioritySection.trim()
    ? (lines.find(l => /^Priority:\s/i.test(l)) || '').replace(/^Priority:\s*/i, '').trim()
    : '';
  const priorityRaw = (prioritySection.split('\n')[0] || inlinePriority || '').toLowerCase();
  let priority;
  if (/(critical|p0|urgent)/.test(priorityRaw)) priority = 'critical';
  else if (/(high|p1)/.test(priorityRaw)) priority = 'high';
  else if (/(low|p3|nice)/.test(priorityRaw)) priority = 'low';
  else if (/(medium|p2|normal)/.test(priorityRaw)) priority = 'medium';
  else {
    // Infer: stale + active = high, completed = low, otherwise medium
    const s = status.toLowerCase();
    if (s.includes('complet') || s.includes('done') || progress >= 100) priority = 'low';
    else if (progress >= 70) priority = 'medium';
    else if (s.includes('progress') || s.includes('building')) priority = 'high';
    else priority = 'medium';
  }

  const stat = fs.statSync(filePath);
  const mtime = stat.mtime;
  const diffDays = Math.floor((Date.now() - mtime.getTime()) / 86400000);
  const updated = diffDays === 0 ? 'Today' : diffDays === 1 ? 'Yesterday' : `${diffDays}d ago`;

  return {
    id: path.basename(filePath, '.md'),
    title,
    description,
    status,
    owner,
    progress,
    priority,
    milestonesDone: checked,
    milestonesTotal: total,
    filePath: path.relative(WORKSPACE_BASE, filePath),
    updated,
    updatedAt: mtime.toISOString(),
  };
}

app.get('/api/mc/projects', requireDashboardAuth, (req, res) => {
  try {
    const projects = [];
    if (fs.existsSync(PROJECTS_DIR)) {
      const files = fs.readdirSync(PROJECTS_DIR)
        .filter(f => f.endsWith('.md') && !f.includes('Template') && f !== 'Projects Index.md')
        .sort();
      for (const f of files) {
        try {
          const parsed = parseProjectMd(path.join(PROJECTS_DIR, f));
          if (parsed) projects.push(parsed);
        } catch { /* skip unparseable */ }
      }
    }
    projects.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
    res.json(projects);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/mc/projects', requireDashboardAuth, express.json({ limit: '1mb' }), (req, res) => {
  try {
    if (req.body === null || typeof req.body !== 'object') {
      return res.status(400).json({ error: 'Body must be a JSON object or array' });
    }
    atomicWriteJson(PROJECTS_FILE, req.body);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function parseMemoryFile(filePath, relPath) {
  const text = fs.readFileSync(filePath, 'utf8');
  const stat = fs.statSync(filePath);
  const mtime = stat.mtime;

  // Parse YAML frontmatter
  let fmName = null, fmDesc = null, fmType = null;
  const fmMatch = text.match(/^---\n([\s\S]*?)\n---/);
  if (fmMatch) {
    const fm = fmMatch[1];
    const nameM = fm.match(/^name:\s*(.+)$/m);
    const descM = fm.match(/^description:\s*(.+)$/m);
    const typeM = fm.match(/^type:\s*(.+)$/m);
    if (nameM) fmName = nameM[1].trim();
    if (descM) fmDesc = descM[1].trim();
    if (typeM) fmType = typeM[1].trim();
  }

  // Extract title from first heading if no frontmatter name
  const headingMatch = text.match(/^#\s+(.+)$/m);
  const headingName = headingMatch ? headingMatch[1].trim() : null;

  // Determine memory type / group
  const basename = path.basename(filePath, '.md');
  let group = fmType || 'note';
  if (!fmMatch) {
    // No frontmatter — classify by filename pattern
    if (/^\d{4}-\d{2}-\d{2}/.test(basename)) group = 'session';
    else group = 'system';
  }

  // Human-readable date from mtime
  const diffDays = Math.floor((Date.now() - mtime.getTime()) / 86400000);
  const dateLabel = diffDays === 0 ? 'Today' : diffDays === 1 ? 'Yesterday' : `${diffDays}d ago`;

  // Preview: skip frontmatter block, take first meaningful paragraph
  const bodyText = fmMatch ? text.slice(fmMatch[0].length).trim() : text;
  const firstLine = bodyText.split('\n').find(l => l.trim() && !l.startsWith('#')) || '';
  const preview = (fmDesc || firstLine).slice(0, 200);

  return {
    id: basename,
    name: fmName || headingName || basename,
    description: fmDesc || null,
    type: fmType || null,
    group,
    path: relPath,
    date: dateLabel,
    updatedAt: mtime.toISOString(),
    preview,
  };
}

app.get('/api/mc/memories', requireDashboardAuth, (req, res) => {
  try {
    const items = [];

    // Memory Index (pinned at top)
    if (fs.existsSync(MEMORY_INDEX_FILE)) {
      const text = fs.readFileSync(MEMORY_INDEX_FILE, 'utf8');
      const stat = fs.statSync(MEMORY_INDEX_FILE);
      items.push({
        id: 'MEMORY.md',
        name: 'Memory Index',
        description: 'Index of all long-term memory files',
        group: 'index',
        type: null,
        path: 'MEMORY.md',
        date: 'Pinned',
        updatedAt: stat.mtime.toISOString(),
        preview: text.slice(0, 600),
      });
    }

    // Individual memory files
    if (fs.existsSync(MEMORY_DIR)) {
      const files = fs.readdirSync(MEMORY_DIR)
        .filter(name => name.endsWith('.md'))
        .sort().reverse();

      // Parse all, then cap session logs to 15 most recent
      const parsed = [];
      for (const name of files) {
        try {
          const filePath = path.join(MEMORY_DIR, name);
          parsed.push(parseMemoryFile(filePath, `memory/${name}`));
        } catch { /* skip */ }
      }
      const nonSession = parsed.filter(p => p.group !== 'session');
      const sessions = parsed.filter(p => p.group === 'session')
        .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
        .slice(0, 15);
      items.push(...nonSession, ...sessions);
    }

    // Sort within groups: index first, then memories, sessions, system — each by mtime desc
    const order = { index: 0, feedback: 1, project: 2, user: 3, reference: 4, note: 5, system: 6, session: 7 };
    items.sort((a, b) => {
      const ga = order[a.group] ?? 5, gb = order[b.group] ?? 5;
      if (ga !== gb) return ga - gb;
      return new Date(b.updatedAt) - new Date(a.updatedAt);
    });

    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/mc/docs', requireDashboardAuth, (req, res) => {
  try {
    const SKIP_NAMES = new Set(['Projects Index.md', 'People Index.md', 'SOP Index.md',
      'Decision Log.md', 'OpenClaw Decision Log Template.md', 'OpenClaw Decision Workflow.md',
      'OpenClaw Project Template.md', 'Obsidian Memory Home.md',
      'RAG Queries.md', 'OpenClaw Obsidian Memory Workflow.md',
      'MEMORY.md']);

    const items = [];

    function walk(dir, group, depth = 0, opts = {}) {
      if (!fs.existsSync(dir) || depth > 2) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (opts.flat) continue;
          if (!entry.name.startsWith('.') && !entry.name.startsWith('data')) walk(fullPath, group, depth + 1, opts);
          continue;
        }
        if (!/\.md$/i.test(entry.name)) continue;
        if (entry.name.startsWith('.')) continue;
        if (SKIP_NAMES.has(entry.name)) continue;
        if (entry.name.endsWith('.bak') || entry.name.includes('.fix-v2') || /\.bak[-.]/i.test(entry.name)) continue;

        try {
          const text = fs.readFileSync(fullPath, 'utf8');
          const stat = fs.statSync(fullPath);
          const mtime = stat.mtime;
          const rel = path.relative(WORKSPACE_BASE, fullPath);

          // Extract title from first # heading, else clean up filename
          const headingMatch = text.match(/^#\s+(.+)$/m);
          const title = headingMatch
            ? headingMatch[1].trim()
            : entry.name.replace(/\.md$/i, '');

          // First meaningful paragraph as preview
          const lines = text.split('\n');
          const previewLine = lines.find(l => l.trim() && !l.startsWith('#') && !l.startsWith('---')) || '';

          const diffDays = Math.floor((Date.now() - mtime.getTime()) / 86400000);
          const dateLabel = diffDays === 0 ? 'Today' : diffDays === 1 ? 'Yesterday' : `${diffDays}d ago`;

          items.push({
            id: rel,
            name: title,
            filename: entry.name,
            group,
            path: rel,
            date: dateLabel,
            updatedAt: mtime.toISOString(),
            preview: previewLine.slice(0, 200),
          });
        } catch { /* skip unreadable */ }
      }
    }

    for (const { dir, label, flat } of DOCS_DIRS) walk(dir, label, 0, { flat });

    // Sort within groups by mtime desc
    items.sort((a, b) => {
      if (a.group !== b.group) return 0; // preserve group order from walk
      return new Date(b.updatedAt) - new Date(a.updatedAt);
    });

    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Content ---
const CONTENT_DIRS = [
  { dir: WORKSPACE_BASE,                          label: 'Workspace' },
  { dir: path.join(WORKSPACE_BASE, 'briefings'), label: 'Briefings' },
  { dir: path.join(WORKSPACE_BASE, 'reports'),   label: 'Reports' },
  { dir: path.join(WORKSPACE_BASE, 'research'),  label: 'Research' },
  { dir: path.join(WORKSPACE_BASE, 'reviews'),   label: 'Reviews' },
  { dir: path.join(WORKSPACE_BASE, 'plans'),     label: 'Plans' },
  { dir: path.join(WORKSPACE_BASE, 'policies'),  label: 'Policies' },
  { dir: path.join(WORKSPACE_BASE, 'sops'),      label: 'SOPs' },
];

// Files to skip in workspace root — already in Memory tab or purely operational
const CONTENT_SKIP_ROOT = new Set([
  'MEMORY.md', 'SOUL.md', 'IDENTITY.md', 'USER.md', 'WEEKLY_CALIBRATION.md',
  'PREMARKET_CHECKLIST.md', 'PREMARKET_CHECKLIST_V2.md', 'trader_system_prompt_v2.md',
  'AGENTS.md', 'HEARTBEAT.md', 'SESSION_LOG.md', 'DREAMS.md', 'TOOLS.md',
  'premarket_checklist_gemini.md', 'premarket_checklist_gpt.md', 'premarket_checklist_manus.md',
]);

const CONTENT_SKIP = new Set([
  'README.md', 'OpenClaw Research Memo Template.md', 'OpenClaw Review Cadence.md',
  'OpenClaw Research Desk Workflow.md', 'example-daily-brief.md', 'example-weekly-review.md',
]);

function parseContentFile(fullPath, label) {
  const text = fs.readFileSync(fullPath, 'utf8');
  const stat = fs.statSync(fullPath);
  const mtime = stat.mtime;
  const f = path.basename(fullPath);
  const headingMatch = text.match(/^#\s+(.+)$/m);
  const title = headingMatch
    ? headingMatch[1].trim()
    : f.replace(/\.md$/i, '').replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  // Grab first 500 chars of non-heading body for richer search
  const bodyLines = text.split('\n').filter(l => l.trim() && !l.startsWith('#') && !l.startsWith('---') && !l.startsWith('```'));
  const preview = bodyLines.slice(0, 5).join(' ').slice(0, 500);
  const diffDays = Math.floor((Date.now() - mtime.getTime()) / 86400000);
  const dateLabel = diffDays === 0 ? 'Today' : diffDays === 1 ? 'Yesterday' : `${diffDays}d ago`;
  return {
    id: `${label}/${f}`,
    name: title,
    filename: f,
    group: label,
    path: path.relative(WORKSPACE_BASE, fullPath),
    date: dateLabel,
    updatedAt: mtime.toISOString(),
    preview,
  };
}

app.get('/api/mc/content', requireDashboardAuth, (req, res) => {
  try {
    const items = [];
    for (const { dir, label } of CONTENT_DIRS) {
      if (!fs.existsSync(dir)) continue;
      const isRoot = dir === WORKSPACE_BASE;
      const files = fs.readdirSync(dir)
        .filter(f => {
          if (!f.endsWith('.md')) return false;
          if (f.includes('.fix-v2') || f.includes('.bak')) return false;
          if (CONTENT_SKIP.has(f)) return false;
          if (isRoot && CONTENT_SKIP_ROOT.has(f)) return false;
          return true;
        })
        .sort().reverse();
      for (const f of files) {
        try {
          items.push(parseContentFile(path.join(dir, f), label));
        } catch { /* skip */ }
      }
    }
    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Team ---
function getAgentLiveStats(agentId) {
  try {
    const sessionsPath = path.join(OPENCLAW_BASE, `agents/${agentId}/sessions/sessions.json`);
    if (!fs.existsSync(sessionsPath)) return null;
    const sessions = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
    const entries = Object.values(sessions);
    const running = entries.filter(s =>
      (s.status === 'running' || s.status === 'busy') &&
      effectiveSessionStatus(s.status, s.updatedAt) !== 'stale'
    );
    const withTime = entries.filter(s => s.updatedAt).sort((a, b) => b.updatedAt - a.updatedAt);
    const latest = withTime[0] || null;
    const model = latest?.model || null;
    const lastActiveMs = latest?.updatedAt || null;
    const latestEff = latest ? effectiveSessionStatus(latest.status, latest.updatedAt) : null;
    // OpenClaw session statuses: 'running', 'busy', 'idle', 'error', 'stale' — not 'done'.
    // The 'done' branch was dead code; fold it into the standard idle fallback.
    const status = running.length > 0 ? 'running' : (latestEff === 'idle' || latestEff === 'done' ? 'idle' : latestEff || 'idle');
    return {
      totalSessions: entries.length,
      runningSessions: running.length,
      status,
      model,
      lastActiveMs,
      lastActive: lastActiveMs ? new Date(lastActiveMs).toISOString() : null,
    };
  } catch { return null; }
}

app.get('/api/mc/team', requireDashboardAuth, (req, res) => {
  try {
    // Source of truth is openclaw.json (via readConfiguredAgents): identities, models and binding
    // counts come from there, so the Office tab can never drift from the live agent config or silently
    // drop a newly-added agent. A legacy roster file, IF present, only supplies the mission statement
    // and optional per-agent display overrides (name/role/icon/color/skills) — it is no longer required.
    const rosterFile = path.join(WORKSPACE_BASE, '03 Projects/Mission Control/data/agents.json');
    let roster = { missionStatement: '', agents: [] };
    try {
      if (fs.existsSync(rosterFile)) roster = JSON.parse(fs.readFileSync(rosterFile, 'utf8')) || roster;
    } catch {}
    const overrides = {};
    for (const a of (roster.agents || [])) {
      const id = a && (a.agentId || a.id);
      if (id) overrides[id] = a;
    }

    const DEFAULT_MISSION = 'OpenClaw Mission Control: Local when possible. Cloud when powerful. Always under my control.';
    const COLORS = { main: '#f59e0b', automation: '#a78bfa' };

    const agents = readConfiguredAgents().map(cfg => {
      const ov = overrides[cfg.id] || {};
      const live = getAgentLiveStats(cfg.id) || {};
      const isMain = cfg.id === 'main';
      return {
        id: cfg.id,
        agentId: cfg.id,
        // main has no identity block in config; surface its known role rather than a generic fallback.
        name: ov.name || cfg.displayName || (isMain ? 'ClawPrime' : cfg.name),
        role: ov.role || cfg.role || (isMain ? 'Chief Agent' : 'Agent'),
        description: ov.description || cfg.description || '',
        icon: ov.icon || cfg.icon || (isMain ? '⚡' : '🤖'),
        color: ov.color || COLORS[cfg.id] || '#94a3b8',
        skills: Array.isArray(ov.skills) ? ov.skills : [],
        primaryModel: cfg.primaryModel,
        bindingCount: cfg.bindingCount,
        totalSessions: live.totalSessions || 0,
        runningSessions: live.runningSessions || 0,
        status: live.status || 'idle',
        model: live.model || (cfg.primaryModel ? cfg.primaryModel.split('/').pop() : null),
        lastActiveMs: live.lastActiveMs || null,
        lastActive: live.lastActive || null,
      };
    });

    res.json({ missionStatement: roster.missionStatement || DEFAULT_MISSION, agents });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Content File Explorer ---
const MC_FS_ROOT = process.env.MISSION_CONTROL_FILE_ROOT || '/home/flat06';
const MC_FS_MAX_EDIT_BYTES = 1024 * 1024;
const MC_FS_BLOCKED_PREFIXES = ['/proc', '/sys', '/dev', '/run', '/boot', '/mnt', '/media'];

function resolveMcFsPath(rawPath) {
  // NOTE: intentionally NOT confined to MC_FS_ROOT — the Content tab is meant to browse/read/edit
  // Markdown anywhere on the host for convenience (owner's explicit choice). The system-prefix
  // blocklist below is the only guard. This relies on dashboard Basic-auth for access control.
  const input = typeof rawPath === 'string' && rawPath.trim() ? rawPath.trim() : MC_FS_ROOT;
  const resolved = path.resolve(input);
  if (!resolved.startsWith('/')) {
    const err = new Error('Invalid path');
    err.statusCode = 400;
    throw err;
  }
  if (MC_FS_BLOCKED_PREFIXES.some(prefix => resolved === prefix || resolved.startsWith(prefix + path.sep))) {
    const err = new Error('Path is not allowed');
    err.statusCode = 403;
    throw err;
  }
  return resolved;
}

function isEditableMarkdownPath(filePath) {
  return /\.(md|markdown)$/i.test(filePath);
}

function mcFsKind(dirent, fullPath) {
  if (dirent.isDirectory()) return 'folder';
  if (dirent.isSymbolicLink()) return 'link';
  if (dirent.isFile()) return 'file';
  try {
    const stat = fs.statSync(fullPath);
    if (stat.isDirectory()) return 'folder';
    if (stat.isFile()) return 'file';
  } catch {}
  return 'other';
}

app.get('/api/mc/fs/list', requireDashboardAuth, (req, res) => {
  try {
    const target = resolveMcFsPath(req.query.path);
    const stat = fs.statSync(target);
    if (!stat.isDirectory()) return res.status(400).json({ error: 'Path is not a directory' });
    const entries = fs.readdirSync(target, { withFileTypes: true })
      .filter(e => !e.name.startsWith('.Trash'))
      .map(e => {
        const fullPath = path.join(target, e.name);
        let itemStat = null;
        try { itemStat = fs.statSync(fullPath); } catch {}
        const type = mcFsKind(e, fullPath);
        return {
          name: e.name,
          path: fullPath,
          type,
          size: itemStat ? itemStat.size : null,
          updatedAt: itemStat ? itemStat.mtime.toISOString() : null,
          editable: type === 'file' && isEditableMarkdownPath(fullPath),
        };
      })
      .sort((a, b) => {
        if (a.type === 'folder' && b.type !== 'folder') return -1;
        if (a.type !== 'folder' && b.type === 'folder') return 1;
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      });
    res.json({ path: target, parent: path.dirname(target), root: MC_FS_ROOT, entries });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.get('/api/mc/fs/read', requireDashboardAuth, (req, res) => {
  try {
    const target = resolveMcFsPath(req.query.path);
    if (!isEditableMarkdownPath(target)) return res.status(400).json({ error: 'Only Markdown files are editable here' });
    const stat = fs.statSync(target);
    if (!stat.isFile()) return res.status(400).json({ error: 'Path is not a file' });
    if (stat.size > MC_FS_MAX_EDIT_BYTES) return res.status(413).json({ error: 'File is larger than 1 MB' });
    res.json({ path: target, name: path.basename(target), content: fs.readFileSync(target, 'utf8'), updatedAt: stat.mtime.toISOString(), size: stat.size });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.put('/api/mc/fs/write', requireDashboardAuth, express.json({ limit: '2mb' }), (req, res) => {
  try {
    const target = resolveMcFsPath(req.body?.path);
    const content = req.body?.content;
    if (!isEditableMarkdownPath(target)) return res.status(400).json({ error: 'Only Markdown files can be saved' });
    if (typeof content !== 'string') return res.status(400).json({ error: 'Content must be text' });
    if (Buffer.byteLength(content, 'utf8') > MC_FS_MAX_EDIT_BYTES) return res.status(413).json({ error: 'File is larger than 1 MB' });
    const stat = fs.statSync(target);
    if (!stat.isFile()) return res.status(400).json({ error: 'Path is not a file' });
    const backup = target + '.bak-mission-control-' + new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
    fs.copyFileSync(target, backup, fs.constants.COPYFILE_EXCL);
    atomicWriteFile(target, content, { encoding: 'utf8', mode: stat.mode & 0o777 });
    const nextStat = fs.statSync(target);
    res.json({ success: true, path: target, backup, updatedAt: nextStat.mtime.toISOString(), bytes: nextStat.size });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// --- File Content ---
app.get('/api/mc/file', requireDashboardAuth, (req, res) => {
  try {
    const fullPath = resolveWorkspaceFile(req.query.path, { mustExist: true });
    const content = fs.readFileSync(fullPath, 'utf8');
    res.json({ content });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.post('/api/mc/file', requireDashboardAuth, express.json({ limit: '5mb' }), (req, res) => {
  try {
    const filePath = req.body?.path;
    const content = req.body?.content;
    if (typeof content !== 'string') {
      return res.status(400).json({ error: 'Content must be a string' });
    }
    if (typeof filePath !== 'string' || !/\.md$/i.test(filePath)) {
      return res.status(400).json({ error: 'Only .md files can be edited' });
    }

    const fullPath = resolveWorkspaceFile(filePath, { mustExist: false });
    const parent = path.dirname(fullPath);
    if (!fs.existsSync(parent)) {
      return res.status(404).json({ error: 'Parent directory does not exist' });
    }
    const parentReal = fs.realpathSync(parent);
    const baseDir = path.resolve(WORKSPACE_BASE);
    if (!isInsideBase(parentReal, baseDir)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    atomicWriteFile(fullPath, content, { encoding: 'utf8', mode: 0o600 });
    const stat = fs.statSync(fullPath);
    res.json({ success: true, updatedAt: stat.mtime.toISOString(), bytes: stat.size });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// --- Council & Feedback ---
const FEEDBACK_FILE = path.join(__dirname, 'data/feedback.json');
const PEOPLE_FILE = path.join(__dirname, 'data/people.json');
const DECISIONS_DIR = path.join(WORKSPACE_BASE, '05 Decisions');
const DECISIONS_SKIP = new Set(['Decision Log.md', 'OpenClaw Decision Log Template.md', 'OpenClaw Decision Workflow.md']);

function parseDecisionFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const filename = path.basename(filePath);

  // Strip YAML frontmatter
  let body = raw;
  let fmDate = '', fmStatus = '', fmTitle = '';
  const fmMatch = raw.match(/^---\n([\s\S]*?)\n---\n/);
  if (fmMatch) {
    const fm = fmMatch[1];
    const titleM = fm.match(/^title:\s*(.+)$/m);
    const dateM = fm.match(/^date:\s*(.+)$/m);
    const statusM = fm.match(/^status:\s*(.+)$/m);
    if (titleM) fmTitle = titleM[1].trim().replace(/^Decision[:\s—-]+/i, '').trim();
    if (dateM) fmDate = dateM[1].trim();
    if (statusM) fmStatus = statusM[1].trim();
    body = raw.slice(fmMatch[0].length);
  }

  const getSection = (heading) => {
    const m = body.match(new RegExp(`## ${heading}\\n([\\s\\S]*?)(?=\\n## |$)`));
    return m ? m[1].trim() : '';
  };

  const h1Match = body.match(/^# (.+)$/m);
  const rawH1 = h1Match ? h1Match[1]
    .replace(/^(Decision[:\s—-]+)/i, '')
    .replace(/^\d{4}-\d{2}-\d{2}[-\s]*/, '')
    .trim() : '';
  const filenameTitle = filename.replace(/^\d{4}-\d{2}-\d{2}[-\s]*/, '').replace(/\.md$/, '');
  const title = rawH1 || fmTitle || filenameTitle;

  const dateSection = getSection('Date');
  const dateStr = dateSection.split('\n')[0].trim() || fmDate ||
    (filename.match(/^(\d{4}-\d{2}-\d{2})/) ? filename.match(/^(\d{4}-\d{2}-\d{2})/)[1] : '');

  const statusRaw = (getSection('Status').split('\n')[0].trim() || fmStatus || 'logged')
    .replace(/^[-*]\s*/, '').split(/[,;]/)[0].trim();
  const statusNorm = statusRaw.charAt(0).toUpperCase() + statusRaw.slice(1).toLowerCase();

  const decisionBody = getSection('Decision Taken') || getSection('Decision');
  const summary = (decisionBody.split('\n').find(l => l.trim() && !/^[-*\s]/.test(l) && !l.startsWith('#')) || '').slice(0, 250);

  const rationaleBody = getSection('Rationale') || getSection('Reasoning');
  const rationale = (rationaleBody.split('\n').find(l => l.trim() && !l.startsWith('-') && !l.startsWith('#')) || '').slice(0, 300);

  return { filename, title, date: dateStr, status: statusNorm, summary, rationale, content: raw };
}

app.get('/api/mc/radar', requireDashboardAuth, (req, res) => {
  try {
    const HISTORY_FILE = path.join(__dirname, 'data/openclaw-history.jsonl');
    const lines = fs.existsSync(HISTORY_FILE)
      ? fs.readFileSync(HISTORY_FILE, 'utf8').split('\n').filter(Boolean)
      : [];

    // Parse last 500 entries for analysis
    const entries = lines.slice(-500).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const latest = entries[entries.length - 1] || {};
    const oldest = entries[0] || {};

    // Credit burn rate — use observed balance change across full history
    const latestBalance = latest?.openrouter?.creditBalance ?? null;
    const totalCredits  = latest?.openrouter?.totalCredits ?? null;
    const allEntries    = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const firstWithBalance = allEntries.find(e => e.openrouter?.creditBalance != null);
    const firstBalance  = firstWithBalance?.openrouter?.creditBalance ?? null;
    const windowMs      = firstWithBalance
      ? Date.now() - new Date(firstWithBalance.ts)
      : 0;
    const windowDays    = Math.max(windowMs / 86400000, 0.1);
    const burnPerDay    = (firstBalance != null && latestBalance != null && firstBalance > latestBalance)
      ? (firstBalance - latestBalance) / windowDays
      : null;
    const daysLeft      = (burnPerDay > 0 && latestBalance != null)
      ? latestBalance / burnPerDay
      : null;

    // Model switch events
    const events = [];
    let prevModel = null;
    for (const e of entries) {
      const m = e.config?.primary;
      if (m && m !== prevModel) {
        if (prevModel !== null) {
          events.push({ type: 'model-switch', ts: e.ts, from: prevModel, to: m });
        }
        prevModel = m;
      }
      // Quota / error events
      if (e.openrouter?.ok === false) {
        events.push({ type: 'quota-error', ts: e.ts, detail: e.openrouter?.error || 'OpenRouter unreachable' });
      }
    }

    // Recent alerts from alert-state
    const alertState = fs.existsSync(ALERT_STATE_FILE)
      ? JSON.parse(fs.readFileSync(ALERT_STATE_FILE, 'utf8'))
      : {};
    const alerts = Object.entries(alertState)
      .filter(([k]) => k.startsWith('telegram-alert:') || k.startsWith('focused-alert:'))
      .map(([k, v]) => ({
        type: 'alert',
        ts: v.lastSentAt,
        severity: k.includes('danger') ? 'danger' : 'warn',
        detail: k.replace(/^(telegram-alert:|focused-alert:)/, '').replace(/\|/g, ' + '),
      }))
      .filter(a => a.ts)
      .sort((a, b) => new Date(b.ts) - new Date(a.ts))
      .slice(0, 10);

    // Merge & sort all events
    const allEvents = [...events, ...alerts]
      .sort((a, b) => new Date(b.ts) - new Date(a.ts))
      .slice(0, 20);

    // Current signals
    const signals = {
      creditBalance: latestBalance,
      totalCredits:  latest?.openrouter?.totalCredits ?? null,
      burnPerDay,
      daysLeft,
      primaryModel:  latest?.config?.primary ?? null,
      fallbacks:     latest?.config?.fallbacks ?? [],
      automationModel: latest?.config?.automation?.primary ?? null,
      automationFallbacks: latest?.config?.automation?.fallbacks ?? [],
      channels:      latest?.config?.channels ?? {},
      selectorCount: latest?.config?.selectorModelCount ?? null,
      systemLoad:    latest?.system?.load1 ?? null,
      memUsedPct:    latest?.system
        ? Math.round((1 - latest.system.freeMemBytes / latest.system.totalMemBytes) * 100)
        : null,
      uptimeSec:     latest?.system?.uptimeSec ?? null,
      orHealthy:     latest?.openrouter?.ok ?? null,
      snapshotTs:    latest?.ts ?? null,
    };

    res.json({ signals, events: allEvents });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/mc/council', requireDashboardAuth, (req, res) => {
  try {
    if (!fs.existsSync(DECISIONS_DIR)) return res.json({ entries: [] });
    const files = fs.readdirSync(DECISIONS_DIR)
      .filter(f => f.endsWith('.md') && !DECISIONS_SKIP.has(f))
      .sort().reverse();
    const entries = files.map(f => parseDecisionFile(path.join(DECISIONS_DIR, f)));
    res.json({ entries });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/mc/feedback', requireDashboardAuth, (req, res) => {
  try {
    if (fs.existsSync(FEEDBACK_FILE)) {
      res.json(JSON.parse(fs.readFileSync(FEEDBACK_FILE, 'utf8')));
    } else {
      res.json({ entries: [] });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/mc/feedback', requireDashboardAuth, express.json({ limit: '512kb' }), (req, res) => {
  try {
    const entry = validateFeedbackEntry(req.body);
    if (!entry) return res.status(400).json({ error: 'Invalid feedback entry' });
    let data = { entries: [] };
    if (fs.existsSync(FEEDBACK_FILE)) data = JSON.parse(fs.readFileSync(FEEDBACK_FILE, 'utf8'));
    data.entries = Array.isArray(data.entries) ? data.entries : [];
    data.entries.unshift(entry);
    atomicWriteJson(FEEDBACK_FILE, data);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/mc/feedback/replace', requireDashboardAuth, express.json({ limit: '512kb' }), (req, res) => {
  try {
    const data = validateFeedbackData(req.body);
    if (!data) return res.status(400).json({ error: 'Invalid feedback data' });
    atomicWriteJson(FEEDBACK_FILE, data);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- People ---
app.get('/api/mc/people', requireDashboardAuth, (req, res) => {
  try {
    const data = fs.existsSync(PEOPLE_FILE) ? JSON.parse(fs.readFileSync(PEOPLE_FILE, 'utf8')) : { contacts: [] };
    res.json(data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/mc/people', requireDashboardAuth, express.json({ limit: '512kb' }), (req, res) => {
  try {
    const entry = validatePersonEntry(req.body);
    if (!entry) return res.status(400).json({ error: 'Invalid contact entry' });
    const data = fs.existsSync(PEOPLE_FILE) ? JSON.parse(fs.readFileSync(PEOPLE_FILE, 'utf8')) : { contacts: [] };
    data.contacts = Array.isArray(data.contacts) ? data.contacts : [];
    data.contacts.push(entry);
    atomicWriteJson(PEOPLE_FILE, data);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/mc/people/replace', requireDashboardAuth, express.json({ limit: '512kb' }), (req, res) => {
  try {
    const data = validatePeopleData(req.body);
    if (!data) return res.status(400).json({ error: 'Invalid people data' });
    atomicWriteJson(PEOPLE_FILE, data);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- System Health & PC Metrics ---
app.get('/api/system-health', (req, res) => {
  try {
    const health = {
      timestamp: new Date().toISOString(),
      system: {},
      pc: {},
      agents: {}
    };

    // PC Health: RAM
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    health.pc.ram = {
      used: Math.round((usedMem / 1024 / 1024 / 1024) * 10) / 10,
      total: Math.round((totalMem / 1024 / 1024 / 1024) * 10) / 10,
      percent: Math.round((usedMem / totalMem) * 100)
    };

    // PC Health: Disk Space
    try {
      const output = execSync('df -B1 / 2>/dev/null | tail -1', { timeout: 3000 }).toString().trim();
      const parts = output.split(/\s+/);
      if (parts.length >= 4) {
        const total = parseInt(parts[1]);
        const used = parseInt(parts[2]);
        const percent = Math.round((used / total) * 100);
        health.pc.disk = {
          used: Math.round((used / 1024 / 1024 / 1024) * 10) / 10,
          total: Math.round((total / 1024 / 1024 / 1024) * 10) / 10,
          percent
        };
      }
    } catch (e) {
      health.pc.disk = { error: 'Could not read disk usage' };
    }

    // PC Health: CPU Usage (shared 5s host CPU snapshot)
    health.pc.cpuUsage = getCpuUsageSnapshot();

    // PC Health: CPU Temperature (shared Intel coretemp Package sensor snapshot)
    health.pc.cpuTemp = readCpuTemperature();

    // Agent Health: Check sessions
    const sessionsPath = path.join(OPENCLAW_BASE, 'agents/main/sessions/sessions.json');
    if (fs.existsSync(sessionsPath)) {
      try {
        const sessionsData = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        const sessions = Object.values(sessionsData)
          .filter(s => s.updatedAt && s.updatedAt > cutoff);

        const statuses = {};
        sessions.forEach(s => {
          const status = s.status || 'unknown';
          statuses[status] = (statuses[status] || 0) + 1;
        });

        health.agents.status = statuses;
        health.agents.total = sessions.length;
        health.agents.running = statuses['running'] || 0;
        health.agents.idle = statuses['idle'] || 0;
        health.agents.error = statuses['error'] || 0;

        // Data freshness: last session update
        if (sessions.length > 0) {
          const lastUpdated = Math.max(...sessions.map(s => s.updatedAt || 0));
          health.agents.lastActive = new Date(lastUpdated).toISOString();
          health.agents.minutesSinceActive = Math.round((Date.now() - lastUpdated) / 60000);
        }
      } catch (e) {
        health.agents.parseError = e.message;
      }
    }

    // System error rate (from errors file if exists)
    try {
      const errorsPath = path.join(OPENCLAW_BASE, 'logs/errors.jsonl');
      if (fs.existsSync(errorsPath)) {
        const lines = fs.readFileSync(errorsPath, 'utf8').trim().split('\n').filter(Boolean);
        const hour = 60 * 60 * 1000;
        const recentErrors = lines
          .map(line => {
            try {
              return JSON.parse(line);
            } catch {
              return null;
            }
          })
          .filter(e => e && e.timestamp && Date.now() - new Date(e.timestamp) < hour)
          .length;

        health.system.errorRateLastHour = recentErrors;
      }
    } catch (e) {
      // Ignore if errors file doesn't exist
    }

    res.json(health);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- System View API ---

app.get('/api/mc/approvals', requireDashboardAuth, (req, res) => {
  try {
    const configPath = require('path').join(require('os').homedir(), '.openclaw/openclaw.json');
    const cfg = JSON.parse(require('fs').readFileSync(configPath, 'utf8'));
    const approvalsPath = require('path').join(require('os').homedir(), '.openclaw/exec-approvals.json');
    let localApprovals = {};
    if (require('fs').existsSync(approvalsPath)) {
      localApprovals = JSON.parse(require('fs').readFileSync(approvalsPath, 'utf8'));
    }
    
    const entries = [];
    
    // Discord approvals
    if (cfg.channels && cfg.channels.discord && cfg.channels.discord.execApprovals && cfg.channels.discord.execApprovals.enabled) {
      entries.push({
        id: 'discord-exec',
        type: 'Channel Approver',
        title: 'Discord Exec Approvals',
        status: 'Active',
        details: `Target: ${cfg.channels.discord.execApprovals.target} | Approvers: ${cfg.channels.discord.execApprovals.approvers.length}`,
        approvers: (cfg.channels.discord.execApprovals.approvers || []).map(String),
      });
    }

    // Tools elevated allowFrom
    if (cfg.tools && cfg.tools.elevated && cfg.tools.elevated.enabled) {
      const tgLength = (cfg.tools.elevated.allowFrom?.telegram || []).length;
      const dcLength = (cfg.tools.elevated.allowFrom?.discord || []).length;
      entries.push({
        id: 'tools-elevated',
        type: 'Tool Policy',
        title: 'Elevated Exec Tools',
        status: 'Active',
        details: `Allowed senders: ${tgLength} Telegram, ${dcLength} Discord`,
        approvers: [
          ...(cfg.tools.elevated.allowFrom?.telegram || []).map(x => `TG ${x}`),
          ...(cfg.tools.elevated.allowFrom?.discord || []).map(x => `DC ${x}`),
        ],
      });
    }

    // Local approvals
    if (localApprovals.defaults || Object.keys(localApprovals.agents || {}).length > 0) {
      entries.push({
        id: 'local-exec',
        type: 'Host Policy',
        title: 'Local Exec Policies',
        status: 'Active',
        details: `Agents explicitly configured: ${Object.keys(localApprovals.agents || {}).length}`,
        approvers: Object.keys(localApprovals.agents || {}),
      });
    }

    res.json({ entries });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


app.get('/api/system', requireDashboardAuth, async (req, res) => {
  const result = {
    updatedAt: new Date().toISOString(),
    gateway: null,
    channels: null,
    plugins: null,
    health: null,
  };

  const OPENCLAW_BIN = '/home/flat06/.npm-global/bin/openclaw';
  const ocEnv = { ...process.env, PATH: `/home/flat06/.npm-global/bin:${process.env.PATH || ''}` };

  function runJsonAsync(args) {
    return new Promise(resolve => {
      const { spawn } = require('child_process');
      const proc = spawn(OPENCLAW_BIN, args.split(' '), { env: ocEnv });
      let stdout = '';
      let timer = setTimeout(() => { proc.kill(); resolve(null); }, 12000);
      proc.stdout.on('data', d => { stdout += d; });
      proc.on('close', () => {
        clearTimeout(timer);
        try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
      });
      proc.on('error', () => { clearTimeout(timer); resolve(null); });
    });
  }

  // Run gateway status
  const gatewayRaw = await runJsonAsync('gateway status --json');
  
  // Read channels and plugins directly from config to prevent hanging
  let channelRaw = null;
  let pluginRaw = null;
  try {
    const configPath = require('path').join(require('os').homedir(), '.openclaw/openclaw.json');
    const cfg = JSON.parse(require('fs').readFileSync(configPath, 'utf8'));
    
    // Build channels status from config.
    // We cannot determine live process state without the openclaw gateway API,
    // so we mark a channel as "running" only when it is enabled in config AND
    // the gateway RPC is reachable (implying the gateway — and its channels — are up).
    // If gateway RPC is not available we expose configured=true but running=false
    // to avoid false-positive UP badges.
    const gatewayRpcOk = !!(gatewayRaw?.rpc?.ok);
    if (cfg.channels) {
      channelRaw = { channels: {}, channelLabels: {} };
      for (const [id, ch] of Object.entries(cfg.channels)) {
        const isEnabled = ch.enabled !== false;
        channelRaw.channels[id] = {
          configured: isEnabled,
          // Only report running when gateway RPC is reachable; otherwise we
          // cannot confirm the channel process is actually alive.
          running: isEnabled && gatewayRpcOk,
          liveCheckSource: gatewayRpcOk ? 'gateway-rpc' : 'config-only',
        };
        channelRaw.channelLabels[id] = id;
      }
    }

    // Build plugins list from config.
    // Plugins are bundled extensions inside the openclaw npm package itself —
    // they don’t have individual package.json files.  Read the main openclaw
    // package version once and attach it as the version for all bundled plugins.
    // External/local plugins (installed separately) may still have their own
    // package.json; we check those paths first.
    const ocNpmBase = path.join(require('os').homedir(), '.npm-global/lib/node_modules/openclaw');
    let ocVersion = null;
    try {
      const ocPkg = JSON.parse(fs.readFileSync(path.join(ocNpmBase, 'package.json'), 'utf8'));
      ocVersion = ocPkg.version || null;
    } catch { /* ignore */ }

    if (cfg.plugins && cfg.plugins.entries) {
      pluginRaw = { plugins: [] };
      for (const [id, p] of Object.entries(cfg.plugins.entries)) {
        const isEnabled = p.enabled !== false;
        let version = null;
        let origin = 'bundled';
        // Check for standalone plugin package.json (external/local installs)
        const standalonePluginPaths = [
          path.join(require('os').homedir(), `.openclaw/plugins/${id}/package.json`),
          path.join(require('os').homedir(), `.npm-global/lib/node_modules/openclaw-plugin-${id}/package.json`),
        ];
        for (const pkgPath of standalonePluginPaths) {
          try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            version = pkg.version || null;
            origin = pkg._resolved ? 'npm' : 'local';
            break;
          } catch { /* not a standalone install */ }
        }
        // Fall back to openclaw package version for bundled plugins
        if (!version) version = ocVersion;
        pluginRaw.plugins.push({
          id,
          name: p.name || id,
          enabled: isEnabled,
          status: isEnabled ? 'loaded' : 'disabled',
          version: version || '—',
          origin: origin,
        });
      }
    }
  } catch (e) {
    console.error("Config read error", e);
  }

  // Gateway status
  result.gateway = gatewayRaw;

  // Channels status
  const channelData = channelRaw;
  if (channelData?.channels) {
    result.channels = Object.entries(channelData.channels).map(([id, ch]) => ({
      id,
      label: channelData.channelLabels?.[id] || id,
      configured: ch.configured,
      running: ch.running,
      liveCheckSource: ch.liveCheckSource || 'config-only',
      lastError: ch.lastError || null,
      lastStartAt: ch.lastStartAt || null,
      mode: ch.mode || null,
    }));
  }

  // Plugins summary
  const pluginData = pluginRaw;
  if (pluginData?.plugins) {
    const plugins = pluginData.plugins;
    result.plugins = {
      total: plugins.length,
      enabled: plugins.filter(p => p.enabled).length,
      loaded: plugins.filter(p => p.status === 'loaded').length,
      withChannels: plugins.filter(p => p.channelIds?.length > 0).map(p => ({
        id: p.id,
        name: p.name,
        channels: p.channelIds,
        status: p.status,
      })),
      list: plugins.filter(p => p.enabled && p.status === 'loaded').slice(0, 20).map(p => ({
        id: p.id,
        name: p.name,
        version: p.version,
        origin: p.origin,
        status: p.status,
      })),
    };
  }

  // System health (reuse existing endpoint logic inline)
  try {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const ramPercent = Math.round((usedMem / totalMem) * 100);

    let diskPercent = null, diskUsed = null, diskTotal = null;
    try {
      const dfOut = execSync('df -B1 / 2>/dev/null | tail -1', { timeout: 3000, encoding: 'utf8' }).trim();
      const parts = dfOut.split(/\s+/);
      if (parts.length >= 4) {
        diskUsed = Math.round((parseInt(parts[2]) / 1024 / 1024 / 1024) * 10) / 10;
        diskTotal = Math.round((parseInt(parts[1]) / 1024 / 1024 / 1024) * 10) / 10;
        diskPercent = Math.round((parseInt(parts[2]) / parseInt(parts[1])) * 100);
      }
    } catch { /* ignore */ }

    const cpuUsage = getCpuUsageSnapshot();

    const cpuTemp = readCpuTemperature();

    result.health = {
      ram: { used: Math.round((usedMem / 1024 / 1024 / 1024) * 10) / 10, total: Math.round((totalMem / 1024 / 1024 / 1024) * 10) / 10, percent: ramPercent },
      disk: diskPercent !== null ? { used: diskUsed, total: diskTotal, percent: diskPercent } : null,
      cpuUsage,
      cpuTemp,
      hostname: os.hostname(),
      platform: process.platform,
      nodeVersion: process.version,
      uptime: Math.floor(os.uptime()),
    };
  } catch (e) {
    result.health = { error: e.message };
  }

  res.json(result);
});

// ---------------------------

// Safety net: this runs as a bare `node` process (no pm2/systemd auto-restart), so a single
// stray rejection/throw from a background timer would otherwise kill the whole dashboard.
// Log and keep serving instead of crashing.
process.on('unhandledRejection', (reason) => {
  console.error(`[dashboard] unhandledRejection ${new Date().toISOString()}:`, reason);
});
process.on('uncaughtException', (err) => {
  console.error(`[dashboard] uncaughtException ${new Date().toISOString()}:`, err);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Dashboard running at http://localhost:${PORT}`);
});
