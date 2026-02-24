/**
 * Heartbeat Status Worker
 *
 * Generic multi-tenant heartbeat receiver and status dashboard.
 * Any app can POST JSON to /api/:app/heartbeat and get:
 *   - A JSON status API
 *   - A built-in HTML status dashboard
 *
 * Routes:
 *   POST /api/:app/heartbeat  — receive heartbeat (requires valid token)
 *   GET  /api/:app/status     — JSON status for an app
 *   GET  /api/:app/history    — JSON history for an app
 *   GET  /api/apps            — JSON list of all registered apps
 *   POST /api/verify          — verify a token is valid
 *   GET  /version             — Worker version info
 *   GET  /admin               — Admin UI (token management)
 *   GET  /:app                — HTML status page for an app
 *   GET  /                    — HTML dashboard (all apps)
 */

declare const APP_VERSION: string
declare const DEPLOY_TIMESTAMP: string
declare const GIT_REVISION: string

export interface Env {
  HEARTBEAT_KV: KVNamespace
  ADMIN_PASSWORD: string
  MAX_HISTORY?: string
  STALE_THRESHOLD_MINUTES?: string
  WRITE_THROTTLE_SECONDS?: string
  HISTORY_TTL_HOURS?: string
  DASHBOARD_TITLE?: string
  FOOTER_TEXT?: string
  FOOTER_URL?: string
}

// ─── Types ────────────────────────────────────────────────────────

interface AppInfo {
  name: string
  version: string
  [key: string]: unknown
}

interface HeartbeatPayload {
  app: AppInfo
  timestamp?: string
  [key: string]: unknown
}

interface StoredHeartbeat {
  payload: HeartbeatPayload
  receivedAt: string
  ip: string | null
}

interface AppData {
  latest: StoredHeartbeat
  history: StoredHeartbeat[]
}

interface TokenEntry {
  name: string
  createdAt: string
}

interface TokenIndexEntry {
  id: string
  name: string
  prefix: string
  createdAt: string
}

// ─── KV key helpers ───────────────────────────────────────────────

const kvKeys = {
  app: (app: string) => `heartbeat:${app}`,
  authFailure: (app: string) => `heartbeat:${app}:auth-failure`,
  token: (token: string) => `token:${token}`,
  tokenIndex: 'tokens:index',
}

// ─── Token helpers ────────────────────────────────────────────────

function generateToken(): string {
  const bytes = new Uint8Array(20)
  crypto.getRandomValues(bytes)
  return 'hb_' + Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function getTokenIndex(env: Env): Promise<TokenIndexEntry[]> {
  const data = await env.HEARTBEAT_KV.get(kvKeys.tokenIndex)
  return data ? JSON.parse(data) : []
}

async function saveTokenIndex(env: Env, index: TokenIndexEntry[]): Promise<void> {
  await env.HEARTBEAT_KV.put(kvKeys.tokenIndex, JSON.stringify(index))
}

async function verifyToken(env: Env, token: string | null): Promise<{ valid: boolean; tokenName: string | null }> {
  if (!token) return { valid: false, tokenName: null }

  // If no tokens exist yet, allow all (first-run)
  const index = await getTokenIndex(env)
  if (index.length === 0) return { valid: true, tokenName: null }

  const data = await env.HEARTBEAT_KV.get(kvKeys.token(token))
  if (!data) return { valid: false, tokenName: null }

  const entry: TokenEntry = JSON.parse(data)
  return { valid: true, tokenName: entry.name }
}

// ─── Admin auth helper ───────────────────────────────────────────

function checkAdminAuth(request: Request, env: Env): boolean {
  if (!env.ADMIN_PASSWORD) return false
  const authHeader = request.headers.get('Authorization')
  if (!authHeader) return false
  const [scheme, credentials] = authHeader.split(' ', 2)
  if (scheme !== 'Basic' || !credentials) return false
  try {
    const decoded = atob(credentials)
    const [, password] = decoded.split(':', 2)
    return password === env.ADMIN_PASSWORD
  } catch {
    return false
  }
}

// ─── Scanner / bot rejection ──────────────────────────────────────

const SCANNER_PATTERN = /\.(php|xml|env|git|asp|aspx|cgi|sql|bak|config|ini|log|swp|yml|yaml|toml|DS_Store)|wp-(?:admin|includes|content|login)|xmlrpc|wlwmanifest|\.well-known\/security\.txt/i

const ROBOTS_TXT = `User-agent: *
Disallow: /api/
Disallow: /admin/
Allow: /
`

// ─── Entry point ──────────────────────────────────────────────────

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders() })
    }

    // robots.txt
    if (path === '/robots.txt') {
      return new Response(ROBOTS_TXT, { headers: { 'Content-Type': 'text/plain' } })
    }

    // Reject common scanner/bot probes immediately
    if (SCANNER_PATTERN.test(path)) {
      return new Response(null, { status: 404 })
    }

    if (path === '/version') {
      return json({ version: APP_VERSION, revision: GIT_REVISION, deployedAt: DEPLOY_TIMESTAMP })
    }

    // Admin routes
    if (path.startsWith('/admin')) {
      return handleAdmin(request, env, path)
    }

    if (path.startsWith('/api/')) {
      return handleApi(request, env, path)
    }

    if (path === '/' || path === '') {
      return handleDashboard(env)
    }

    const appMatch = path.match(/^\/([a-z0-9][a-z0-9-]*)\/?$/)
    if (appMatch) {
      return handleAppPage(env, appMatch[1])
    }

    return new Response(null, { status: 404 })
  },
}

// ─── API handlers ─────────────────────────────────────────────────

async function handleApi(request: Request, env: Env, path: string): Promise<Response> {
  // POST /api/:app/heartbeat
  const postMatch = path.match(/^\/api\/([a-z0-9][a-z0-9-]*)\/heartbeat\/?$/)
  if (postMatch && request.method === 'POST') {
    return handleHeartbeat(request, env, postMatch[1])
  }

  // GET /api/:app/status
  const statusMatch = path.match(/^\/api\/([a-z0-9][a-z0-9-]*)\/status\/?$/)
  if (statusMatch && request.method === 'GET') {
    return handleStatus(env, statusMatch[1])
  }

  // GET /api/:app/history
  const historyMatch = path.match(/^\/api\/([a-z0-9][a-z0-9-]*)\/history\/?$/)
  if (historyMatch && request.method === 'GET') {
    return handleHistory(env, historyMatch[1])
  }

  // POST /api/verify — verify a token is valid
  if (path === '/api/verify' && request.method === 'POST') {
    return handleVerifyToken(request, env)
  }

  // GET /api/apps
  if (path === '/api/apps' && request.method === 'GET') {
    const apps = await getApps(env)
    return json({ apps })
  }

  return json({ error: 'Not found' }, 404)
}

async function handleVerifyToken(request: Request, env: Env): Promise<Response> {
  const token = request.headers.get('X-Heartbeat-Secret')
  if (!token) {
    return json({ valid: false, message: 'No X-Heartbeat-Secret header provided' }, 401)
  }

  const { valid, tokenName } = await verifyToken(env, token)

  return json({
    valid,
    tokenName,
    message: valid ? 'Token is valid' : 'Token not recognized',
    providedPrefix: token.slice(0, 10) + '...',
  }, valid ? 200 : 401)
}

async function handleHeartbeat(request: Request, env: Env, appName: string): Promise<Response> {
  const token = request.headers.get('X-Heartbeat-Secret')
  const { valid, tokenName } = await verifyToken(env, token)

  if (!valid) {
    const failure = {
      timestamp: new Date().toISOString(),
      hadToken: !!token,
      tokenPrefix: token ? token.slice(0, 10) + '...' : null,
      ip: request.headers.get('CF-Connecting-IP'),
    }
    await env.HEARTBEAT_KV.put(
      kvKeys.authFailure(appName),
      JSON.stringify(failure),
      { expirationTtl: 7 * 24 * 60 * 60 },
    )
    return json({ error: 'Unauthorized' }, 401)
  }

  let payload: HeartbeatPayload
  try {
    payload = (await request.json()) as HeartbeatPayload
  } catch {
    return json({ error: 'Invalid JSON' }, 400)
  }

  // Validate minimal required fields
  if (!payload.app?.name || !payload.app?.version) {
    return json({ error: 'Payload must include app.name and app.version' }, 400)
  }

  const now = new Date().toISOString()
  const stored: StoredHeartbeat = {
    payload: { ...payload, timestamp: payload.timestamp || now },
    receivedAt: now,
    ip: request.headers.get('CF-Connecting-IP'),
  }

  const throttleSeconds = parseInt(env.WRITE_THROTTLE_SECONDS || '600', 10)
  const maxHistory = parseInt(env.MAX_HISTORY || '50', 10)
  const historyTtlHours = parseInt(env.HISTORY_TTL_HOURS || '24', 10)

  // Read current combined key (1 read — cheap on free tier)
  const existing = await env.HEARTBEAT_KV.get(kvKeys.app(appName))
  const appData: AppData = existing
    ? JSON.parse(existing)
    : { latest: stored, history: [] }

  // Write throttle: skip KV write if last write is within the throttle window
  if (existing) {
    const lastWriteAge = Date.now() - new Date(appData.latest.receivedAt).getTime()
    if (lastWriteAge < throttleSeconds * 1000) {
      return json({ ok: true, receivedAt: now, throttled: true, tokenName })
    }
  }

  // Update combined key
  appData.latest = stored
  appData.history.push(stored)

  // Trim history by age and count
  const ttlCutoff = Date.now() - historyTtlHours * 60 * 60 * 1000
  appData.history = appData.history
    .filter((h) => new Date(h.receivedAt).getTime() > ttlCutoff)
    .slice(-maxHistory)

  await env.HEARTBEAT_KV.put(kvKeys.app(appName), JSON.stringify(appData))

  return json({ ok: true, receivedAt: now, tokenName })
}

async function handleStatus(env: Env, appName: string): Promise<Response> {
  const raw = await env.HEARTBEAT_KV.get(kvKeys.app(appName))
  if (!raw) {
    return json({ error: 'No heartbeat received', app: appName }, 404)
  }

  const { latest: stored }: AppData = JSON.parse(raw)
  const staleMinutes = parseInt(env.STALE_THRESHOLD_MINUTES || '60', 10)
  const isStale = Date.now() - new Date(stored.receivedAt).getTime() > staleMinutes * 60 * 1000

  // Include last auth failure info if status is stale (helps debug secret issues)
  let lastAuthFailure = null
  if (isStale) {
    const failureData = await env.HEARTBEAT_KV.get(kvKeys.authFailure(appName))
    if (failureData) {
      lastAuthFailure = JSON.parse(failureData)
    }
  }

  return json({
    app: appName,
    status: isStale ? 'stale' : 'healthy',
    isStale,
    ...(lastAuthFailure ? { lastAuthFailure } : {}),
    ...stored,
  })
}

async function handleHistory(env: Env, appName: string): Promise<Response> {
  const raw = await env.HEARTBEAT_KV.get(kvKeys.app(appName))
  if (!raw) {
    return json({ error: 'No heartbeat received', app: appName }, 404)
  }

  const appData: AppData = JSON.parse(raw)
  const entries = [...appData.history].reverse()

  return json({ app: appName, count: entries.length, entries })
}

// ─── Admin handlers ───────────────────────────────────────────────

async function handleAdmin(request: Request, env: Env, path: string): Promise<Response> {
  // Admin UI (GET /admin) — serves HTML, auth handled by browser basic auth prompt
  if ((path === '/admin' || path === '/admin/') && request.method === 'GET') {
    if (!checkAdminAuth(request, env)) {
      return new Response('Unauthorized', {
        status: 401,
        headers: { 'WWW-Authenticate': 'Basic realm="Admin"' },
      })
    }
    return handleAdminPage(env)
  }

  // Admin API — all require auth
  if (path.startsWith('/admin/api/')) {
    if (!checkAdminAuth(request, env)) {
      return json({ error: 'Unauthorized' }, 401)
    }

    // GET /admin/api/tokens
    if (path === '/admin/api/tokens' && request.method === 'GET') {
      const index = await getTokenIndex(env)
      return json({ tokens: index })
    }

    // POST /admin/api/tokens — create or import a token
    if (path === '/admin/api/tokens' && request.method === 'POST') {
      const body = await request.json() as { name?: string; token?: string }
      const name = body.name?.trim() || 'unnamed'
      const token = body.token?.trim() || generateToken()
      const imported = !!body.token?.trim()
      const now = new Date().toISOString()

      // Check for duplicate if importing
      if (imported) {
        const existing = await env.HEARTBEAT_KV.get(kvKeys.token(token))
        if (existing) {
          return json({ error: 'Token already exists' }, 409)
        }
      }

      // Store token for O(1) auth lookup
      await env.HEARTBEAT_KV.put(kvKeys.token(token), JSON.stringify({ name, createdAt: now } as TokenEntry))

      // Update index
      const index = await getTokenIndex(env)
      index.push({ id: token, name, prefix: token.slice(0, 10) + '...', createdAt: now })
      await saveTokenIndex(env, index)

      return json({ token, name, createdAt: now, imported }, 201)
    }

    // DELETE /admin/api/tokens/:id
    const deleteMatch = path.match(/^\/admin\/api\/tokens\/(.+)$/)
    if (deleteMatch && request.method === 'DELETE') {
      const tokenId = decodeURIComponent(deleteMatch[1])

      await env.HEARTBEAT_KV.delete(kvKeys.token(tokenId))

      const index = await getTokenIndex(env)
      const filtered = index.filter((t) => t.id !== tokenId)
      await saveTokenIndex(env, filtered)

      return json({ ok: true, deleted: tokenId })
    }
  }

  return json({ error: 'Not found' }, 404)
}

// ─── App registry ─────────────────────────────────────────────────

async function getApps(env: Env): Promise<string[]> {
  const list = await env.HEARTBEAT_KV.list({ prefix: 'heartbeat:' })
  const apps = new Set<string>()
  for (const key of list.keys) {
    // Match heartbeat:{app} but not heartbeat:{app}:auth-failure
    const match = key.name.match(/^heartbeat:([^:]+)$/)
    if (match) apps.add(match[1])
  }
  return [...apps].sort()
}

// ─── HTML pages ───────────────────────────────────────────────────

async function handleAdminPage(env: Env): Promise<Response> {
  const footer = buildFooter(env)

  return html(`
    <div class="container">
      <a href="/" class="back">&larr; Dashboard</a>
      <header>
        <h1>🔑 Token Management</h1>
      </header>

      <section>
        <div class="tabs">
          <button class="tab active" data-tab="create" onclick="switchTab('create')">Create Token</button>
          <button class="tab" data-tab="import" onclick="switchTab('import')">Import Legacy Token</button>
        </div>

        <div id="tab-create" class="tab-panel active">
          <form id="create-form" class="token-form">
            <input type="text" id="token-name" placeholder="Token name (e.g. foundrypulse)" class="input" required>
            <button type="submit" class="btn">Create</button>
          </form>
          <div id="new-token-result" class="new-token" style="display:none">
            <p>Token created! Copy it now &mdash; it won't be shown again:</p>
            <div class="token-copy-row">
              <code id="new-token-value" class="token-display" onclick="copyToken()" title="Click to copy"></code>
              <button class="btn btn-copy" onclick="copyToken()" id="copy-btn">Copy</button>
            </div>
            <p id="copy-feedback" class="copy-feedback" style="display:none">Copied!</p>
          </div>
        </div>

        <div id="tab-import" class="tab-panel">
          <p class="section-desc">Paste an existing token/secret to register it.</p>
          <form id="import-form" class="token-form">
            <input type="text" id="import-name" placeholder="Token name" class="input" required>
            <input type="text" id="import-token" placeholder="Paste existing token" class="input" required>
            <button type="submit" class="btn btn-import">Import</button>
          </form>
          <div id="import-result" class="import-result" style="display:none">
            <p id="import-message"></p>
          </div>
        </div>
      </section>

      <section style="margin-top: 1.5rem">
        <h2>Active Tokens</h2>
        <div id="token-list">
          <p class="empty">Loading...</p>
        </div>
      </section>
      ${footer}
    </div>

    <style>
      .token-form { display: flex; gap: 0.75rem; flex-wrap: wrap; }
      .input { background: #0f172a; border: 1px solid #334155; color: #e2e8f0; padding: 0.5rem 0.75rem; border-radius: 0.5rem; font-size: 0.875rem; flex: 1; min-width: 0; }
      .input:focus { outline: none; border-color: #60a5fa; box-shadow: 0 0 0 2px rgba(96,165,250,0.2); }
      .btn { background: #2563eb; color: #fff; border: none; padding: 0.5rem 1.25rem; border-radius: 0.5rem; font-size: 0.875rem; font-weight: 600; cursor: pointer; white-space: nowrap; }
      .btn:hover { background: #1d4ed8; }
      .btn-danger { background: #dc2626; }
      .btn-danger:hover { background: #b91c1c; }
      .btn-sm { padding: 0.25rem 0.75rem; font-size: 0.8125rem; }
      .new-token { background: #14532d; border: 1px solid #22c55e; border-radius: 0.75rem; padding: 1rem; margin-top: 1rem; }
      .new-token p { margin-bottom: 0.5rem; color: #86efac; font-size: 0.875rem; }
      .token-display { display: block; word-break: break-all; font-size: 0.9375rem; padding: 0.5rem; background: #0f172a; border-radius: 0.375rem; user-select: all; cursor: pointer; flex: 1; }
      .token-display:hover { background: #1e293b; }
      .token-copy-row { display: flex; gap: 0.5rem; align-items: stretch; }
      .btn-copy { background: #166534; flex-shrink: 0; }
      .btn-copy:hover { background: #15803d; }
      .copy-feedback { color: #86efac; font-size: 0.8125rem; margin-top: 0.5rem; }
      .tabs { display: flex; gap: 0; border-bottom: 1px solid #334155; margin-bottom: 1.25rem; }
      .tab { background: none; border: none; color: #94a3b8; font-size: 0.875rem; font-weight: 600; padding: 0.625rem 1rem; cursor: pointer; border-bottom: 2px solid transparent; transition: color 0.2s, border-color 0.2s; }
      .tab:hover { color: #e2e8f0; }
      .tab.active { color: #60a5fa; border-bottom-color: #60a5fa; }
      .tab-panel { display: none; }
      .tab-panel.active { display: block; }
      .section-desc { color: #94a3b8; font-size: 0.8125rem; margin-bottom: 0.75rem; }
      .btn-import { background: #7c3aed; }
      .btn-import:hover { background: #6d28d9; }
      .import-result { border-radius: 0.75rem; padding: 1rem; margin-top: 1rem; }
      .import-result.success { background: #14532d; border: 1px solid #22c55e; }
      .import-result.success p { color: #86efac; font-size: 0.875rem; }
      .import-result.error { background: #450a0a; border: 1px solid #ef4444; }
      .import-result.error p { color: #fca5a5; font-size: 0.875rem; }
      .token-row { display: flex; justify-content: space-between; align-items: center; padding: 0.75rem 0; border-bottom: 1px solid #334155; }
      .token-row:last-child { border-bottom: none; }
      .token-info { display: flex; flex-direction: column; gap: 0.25rem; }
      .token-name { font-weight: 600; font-size: 0.9375rem; }
      .token-meta { color: #94a3b8; font-size: 0.8125rem; }
    </style>

    <script>
      function escHtml(s) {
        const d = document.createElement('div');
        d.textContent = s;
        return d.innerHTML;
      }

      async function api(method, path, body) {
        const opts = { method, headers: {} };
        if (body) {
          opts.headers['Content-Type'] = 'application/json';
          opts.body = JSON.stringify(body);
        }
        const res = await fetch(path, opts);
        return res.json();
      }

      async function loadTokens() {
        const { tokens } = await api('GET', '/admin/api/tokens');
        const list = document.getElementById('token-list');
        if (!tokens || tokens.length === 0) {
          list.innerHTML = '<p class="empty">No tokens yet. Create one above.</p>';
          return;
        }
        list.innerHTML = tokens.map(function(t) {
          return '<div class="token-row">'
            + '<div class="token-info">'
            + '<span class="token-name">' + escHtml(t.name) + '</span>'
            + '<span class="token-meta"><code>' + escHtml(t.prefix) + '</code> &middot; Created ' + new Date(t.createdAt).toLocaleDateString() + '</span>'
            + '</div>'
            + '<button class="btn btn-danger btn-sm" onclick="deleteToken(\\'' + escHtml(t.id) + '\\', \\'' + escHtml(t.name) + '\\')">Delete</button>'
            + '</div>';
        }).join('');
      }

      document.getElementById('create-form').addEventListener('submit', async function(e) {
        e.preventDefault();
        var nameInput = document.getElementById('token-name');
        var name = nameInput.value.trim();
        if (!name) return;

        var data = await api('POST', '/admin/api/tokens', { name: name });
        if (data.token) {
          document.getElementById('new-token-value').textContent = data.token;
          document.getElementById('new-token-result').style.display = 'block';
          nameInput.value = '';
          loadTokens();
        }
      });

      document.getElementById('import-form').addEventListener('submit', async function(e) {
        e.preventDefault();
        var nameInput = document.getElementById('import-name');
        var tokenInput = document.getElementById('import-token');
        var name = nameInput.value.trim();
        var token = tokenInput.value.trim();
        if (!name || !token) return;

        var resultDiv = document.getElementById('import-result');
        var msgEl = document.getElementById('import-message');

        var data = await api('POST', '/admin/api/tokens', { name: name, token: token });
        if (data.error) {
          resultDiv.className = 'import-result error';
          msgEl.textContent = data.error;
          resultDiv.style.display = 'block';
        } else {
          resultDiv.className = 'import-result success';
          msgEl.textContent = 'Token "' + name + '" imported successfully!';
          resultDiv.style.display = 'block';
          nameInput.value = '';
          tokenInput.value = '';
          loadTokens();
          setTimeout(function() { resultDiv.style.display = 'none'; }, 3000);
        }
      });

      async function deleteToken(id, name) {
        if (!confirm('Delete token "' + name + '"? Apps using it will lose access.')) return;
        await api('DELETE', '/admin/api/tokens/' + encodeURIComponent(id));
        document.getElementById('new-token-result').style.display = 'none';
        loadTokens();
      }

      function switchTab(tab) {
        document.querySelectorAll('.tab').forEach(function(t) { t.classList.remove('active'); });
        document.querySelectorAll('.tab-panel').forEach(function(p) { p.classList.remove('active'); });
        document.querySelector('.tab[data-tab="' + tab + '"]').classList.add('active');
        document.getElementById('tab-' + tab).classList.add('active');
      }

      function copyToken() {
        var token = document.getElementById('new-token-value').textContent;
        navigator.clipboard.writeText(token).then(function() {
          var fb = document.getElementById('copy-feedback');
          var btn = document.getElementById('copy-btn');
          fb.style.display = 'block';
          btn.textContent = 'Copied!';
          setTimeout(function() { fb.style.display = 'none'; btn.textContent = 'Copy'; }, 2000);
        });
      }

      loadTokens();
    </script>
  `)
}

async function handleDashboard(env: Env): Promise<Response> {
  const apps = await getApps(env)
  const staleMinutes = parseInt(env.STALE_THRESHOLD_MINUTES || '60', 10)
  const title = env.DASHBOARD_TITLE || 'Status Dashboard'

  let appCards = ''
  if (apps.length === 0) {
    appCards = '<p class="empty">No apps registered yet. Send your first heartbeat!</p>'
  } else {
    // Collect app data for sorting
    const appEntries: { name: string; stored: StoredHeartbeat; statusClass: string; statusLabel: string; age: number }[] = []

    for (const app of apps) {
      const data = await env.HEARTBEAT_KV.get(kvKeys.app(app))
      if (data) {
        const { latest: stored }: AppData = JSON.parse(data)
        const age = Date.now() - new Date(stored.receivedAt).getTime()
        const isStale = age > staleMinutes * 60 * 1000
        const dbStatus = (stored.payload as Record<string, any>).database?.status
        const hasDbError = dbStatus === 'error'
        const statusClass = hasDbError ? 'error' : isStale ? 'stale' : 'healthy'
        const statusLabel = hasDbError ? 'Error' : isStale ? 'Stale' : 'Healthy'
        appEntries.push({ name: app, stored, statusClass, statusLabel, age })
      }
    }

    // Sort: errors first, then stale, then healthy; alphabetical within each group
    const statusOrder: Record<string, number> = { error: 0, stale: 1, healthy: 2 }
    appEntries.sort((a, b) => {
      const orderDiff = (statusOrder[a.statusClass] ?? 3) - (statusOrder[b.statusClass] ?? 3)
      if (orderDiff !== 0) return orderDiff
      return a.name.localeCompare(b.name)
    })

    for (const { name, stored, statusClass, statusLabel, age } of appEntries) {
      const agoText = formatAge(age)
      const uptimeFormatted = (stored.payload as Record<string, any>).server?.uptimeFormatted || ''

        appCards += `
          <a href="/${esc(name)}" class="card ${statusClass}">
            <div class="card-header">
              <span class="app-name">${esc(name)}</span>
              <span class="badge ${statusClass}">${statusLabel}</span>
            </div>
            <div class="card-body">
              <div class="info-row"><span class="label">Version</span><span class="value">v${esc(stored.payload.app.version)}</span></div>
              ${uptimeFormatted ? `<div class="info-row"><span class="label">Uptime</span><span class="value">${esc(uptimeFormatted)}</span></div>` : ''}
              <div class="info-row"><span class="label">Last seen</span><span class="value">${agoText} ago</span></div>
            </div>
          </a>`
    }
  }

  const footer = buildFooter(env)

  return html(`
    <div class="container">
      <header>
        <a href="/admin" class="admin-link" title="Admin">&#9881;</a>
        <h1>📡 ${esc(title)}</h1>
      </header>
      <div class="grid">${appCards}</div>
      ${footer}
    </div>
  `)
}

async function handleAppPage(env: Env, appName: string): Promise<Response> {
  const data = await env.HEARTBEAT_KV.get(kvKeys.app(appName))
  if (!data) {
    return html(`
      <div class="container">
        <header><h1>📡 ${esc(appName)}</h1></header>
        <p class="empty">No heartbeat received for this app.</p>
        <a href="/" class="back">← Back to dashboard</a>
      </div>
    `, 404)
  }

  const { latest: stored }: AppData = JSON.parse(data)
  const p = stored.payload
  const staleMinutes = parseInt(env.STALE_THRESHOLD_MINUTES || '60', 10)
  const age = Date.now() - new Date(stored.receivedAt).getTime()
  const isStale = age > staleMinutes * 60 * 1000

  const dbStatus = (p as Record<string, any>).database?.status
  const hasDbError = dbStatus === 'error'

  const statusClass = hasDbError ? 'error' : isStale ? 'stale' : 'healthy'
  const statusLabel = hasDbError ? 'Error' : isStale ? 'Stale' : 'Healthy'

  // Dynamically render payload sections as tables
  const sectionsHtml = renderSections(p)

  // Heartbeat meta section
  const metaSection = `
    <section>
      <h2>Heartbeat</h2>
      <table>
        <tr><td>Last received</td><td>${esc(formatDate(stored.receivedAt))}</td></tr>
        <tr><td>Age</td><td>${formatAge(age)} ago</td></tr>
        <tr><td>Source IP</td><td><code>${esc(stored.ip || 'unknown')}</code></td></tr>
      </table>
    </section>
  `

  const footer = buildFooter(env)

  return html(`
    <div class="container">
      <a href="/" class="back">← Dashboard</a>
      <header>
        <a href="/admin" class="admin-link" title="Admin">&#9881;</a>
        <h1>📡 ${esc(appName)} <span class="badge ${statusClass}">${statusLabel}</span></h1>
      </header>
      <div class="sections">
        ${sectionsHtml}
        ${metaSection}
      </div>
      <footer>
        <a href="/api/${esc(appName)}/status">JSON</a> ·
        <a href="/api/${esc(appName)}/history">History</a>
      </footer>
      ${footer}
    </div>
  `)
}

// ─── Dynamic section renderer ─────────────────────────────────────

/**
 * Renders payload sections dynamically.
 * Known top-level keys with object values become titled sections with tables.
 * The "app" section is always rendered first with well-known field labels.
 */
function renderSections(payload: HeartbeatPayload): string {
  const sections: string[] = []

  // Well-known section labels
  const sectionLabels: Record<string, string> = {
    app: 'Application',
    server: 'Server',
    database: 'Database',
    timezone: 'Timezone',
    config: 'Configuration',
  }

  // Well-known field labels
  const fieldLabels: Record<string, string> = {
    name: 'Name',
    version: 'Version',
    revision: 'Revision',
    buildTimestamp: 'Built',
    gitBranch: 'Branch',
    nodeVersion: 'Node.js',
    platform: 'Platform',
    uptime: 'Uptime (s)',
    uptimeFormatted: 'Uptime',
    provider: 'Provider',
    region: 'Region',
    environment: 'Environment',
    status: 'Status',
    latencyMs: 'Latency',
    server: 'Server TZ',
    factory: 'Factory TZ',
    isSameTimezone: 'Same TZ',
    storageProvider: 'Storage',
    emailConfigured: 'Email',
    emailProvider: 'Email Provider',
    detectedTimezoneName: 'Server TZ',
    factoryTimezoneName: 'Factory TZ',
  }

  // Ordered known keys first, then any extras
  const knownOrder = ['app', 'server', 'database', 'timezone', 'config']
  const allKeys = Object.keys(payload)
  const orderedKeys = [
    ...knownOrder.filter((k) => k in payload),
    ...allKeys.filter((k) => !knownOrder.includes(k) && k !== 'timestamp'),
  ]

  for (const key of orderedKeys) {
    const value = payload[key]
    if (value === null || value === undefined) continue
    if (typeof value !== 'object' || Array.isArray(value)) continue

    const sectionTitle = sectionLabels[key] || titleCase(key)
    const obj = value as Record<string, unknown>
    const rows = Object.entries(obj)
      .filter(([, v]) => v !== null && v !== undefined)
      .map(([fieldKey, fieldValue]) => {
        const label = fieldLabels[fieldKey] || titleCase(fieldKey)
        const rendered = renderValue(fieldKey, fieldValue)
        return `<tr><td>${esc(label)}</td><td>${rendered}</td></tr>`
      })
      .join('\n')

    if (rows) {
      sections.push(`
        <section>
          <h2>${esc(sectionTitle)}</h2>
          <table>${rows}</table>
        </section>
      `)
    }
  }

  return sections.join('\n')
}

function renderValue(key: string, value: unknown): string {
  if (typeof value === 'boolean') {
    return value ? '✅ Yes' : '❌ No'
  }
  if (key === 'status') {
    const v = String(value)
    if (v === 'ok') return '<span class="badge healthy">ok</span>'
    if (v === 'error') return '<span class="badge error">error</span>'
    return esc(v)
  }
  if (key === 'version') {
    return `<code>v${esc(String(value))}</code>`
  }
  if (key === 'revision') {
    return `<code>${esc(String(value).slice(0, 7))}</code>`
  }
  if (key === 'latencyMs' || key.endsWith('Ms')) {
    return `${value} ms`
  }
  if (key === 'buildTimestamp' || key.endsWith('Timestamp') || key.endsWith('At')) {
    return esc(formatDate(String(value)))
  }
  if (typeof value === 'string' || typeof value === 'number') {
    return `<code>${esc(String(value))}</code>`
  }
  return esc(JSON.stringify(value))
}

// ─── Helpers ──────────────────────────────────────────────────────

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() },
  })
}

function html(body: string, status = 200): Response {
  const page = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Status</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #0f172a; color: #e2e8f0; min-height: 100vh; display: flex; flex-direction: column; align-items: center; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }
    .container { max-width: 900px; width: 100%; margin: 0 auto; padding: 2.5rem 1.5rem; }
    header { margin-bottom: 2rem; text-align: center; position: relative; }
    h1 { font-size: 1.75rem; font-weight: 700; display: flex; align-items: center; justify-content: center; gap: 0.75rem; flex-wrap: wrap; }
    .admin-link { position: absolute; top: 0; right: 0; color: #475569; text-decoration: none; font-size: 1.25rem; line-height: 1; transition: color 0.2s; }
    .admin-link:hover { color: #94a3b8; }
    .subtitle { color: #94a3b8; margin-top: 0.25rem; }
    h2 { font-size: 0.875rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8; margin-bottom: 0.75rem; }
    .back { color: #60a5fa; text-decoration: none; font-size: 0.875rem; display: inline-block; margin-bottom: 1rem; }
    .back:hover { text-decoration: underline; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 1rem; }
    .card { display: block; background: #1e293b; border: 1px solid #334155; border-radius: 0.75rem; padding: 1.25rem; text-decoration: none; color: inherit; transition: border-color 0.2s, transform 0.2s, box-shadow 0.2s; }
    .card:hover { border-color: #60a5fa; transform: translateY(-2px); box-shadow: 0 4px 12px rgba(0,0,0,0.3); }
    .card.error { border-left: 3px solid #ef4444; }
    .card.stale { border-left: 3px solid #f59e0b; }
    .card.healthy { border-left: 3px solid #22c55e; }
    .card-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem; }
    .app-name { font-weight: 600; font-size: 1.125rem; }
    .badge { font-size: 0.75rem; font-weight: 600; padding: 0.125rem 0.5rem; border-radius: 9999px; text-transform: uppercase; letter-spacing: 0.03em; }
    .badge.healthy { background: #166534; color: #86efac; }
    .badge.stale { background: #854d0e; color: #fde68a; }
    .badge.error { background: #991b1b; color: #fca5a5; }
    .info-row { display: flex; justify-content: space-between; padding: 0.25rem 0; font-size: 0.875rem; }
    .info-row .label { color: #94a3b8; }
    .info-row .value { font-weight: 500; }
    .sections { display: grid; gap: 1.5rem; }
    section { background: #1e293b; border: 1px solid #334155; border-radius: 0.75rem; padding: 1.25rem; }
    table { width: 100%; border-collapse: collapse; }
    td { padding: 0.5rem 0; font-size: 0.875rem; border-bottom: 1px solid #334155; }
    td:first-child { color: #94a3b8; width: 40%; }
    td:last-child { font-weight: 500; }
    tr:last-child td { border-bottom: none; }
    code { background: #334155; padding: 0.125rem 0.375rem; border-radius: 0.25rem; font-size: 0.8125rem; }
    footer code { background: none; padding: 0; color: inherit; }
    .empty { color: #94a3b8; text-align: center; padding: 3rem; grid-column: 1 / -1; }
    footer { margin-top: 2.5rem; padding-top: 1.5rem; border-top: 1px solid #1e293b; text-align: center; color: #64748b; font-size: 0.8125rem; line-height: 1.75; }
    footer a { color: #60a5fa; text-decoration: none; }
    footer a:hover { text-decoration: underline; }
    footer .version { color: #475569; font-size: 0.75rem; }
    @media (max-width: 640px) {
      .container { padding: 1.25rem 1rem; }
      h1 { font-size: 1.25rem; }
      .grid { grid-template-columns: 1fr; }
      table { font-size: 0.8125rem; }
      td:first-child { width: 35%; }
    }
  </style>
</head>
<body>${body}</body>
</html>`
  return new Response(page, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  })
}

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Heartbeat-Secret, Authorization',
  }
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function formatAge(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ${minutes % 60}m`
  const days = Math.floor(hours / 24)
  return `${days}d ${hours % 24}h`
}

function formatDate(iso: string): string {
  try {
    const d = new Date(iso)
    return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
  } catch {
    return iso
  }
}

function titleCase(s: string): string {
  return s
    .replace(/([A-Z])/g, ' $1')
    .replace(/[_-]/g, ' ')
    .replace(/^\w/, (c) => c.toUpperCase())
    .trim()
}

function buildFooter(env: Env): string {
  const text = env.FOOTER_TEXT
  const url = env.FOOTER_URL

  const versionParts: string[] = []
  if (typeof APP_VERSION !== 'undefined' && APP_VERSION) versionParts.push(`v${esc(APP_VERSION)}`)
  if (typeof GIT_REVISION !== 'undefined' && GIT_REVISION) versionParts.push(`<code>${esc(GIT_REVISION)}</code>`)
  if (typeof DEPLOY_TIMESTAMP !== 'undefined' && DEPLOY_TIMESTAMP) versionParts.push(esc(DEPLOY_TIMESTAMP))
  const versionLine = versionParts.length
    ? `<div class="version">${versionParts.join(' · ')}</div>`
    : ''

  const copyrightLine = text
    ? url
      ? `<div><a href="${esc(url)}">${esc(text)}</a></div>`
      : `<div>${esc(text)}</div>`
    : ''

  if (!versionLine && !copyrightLine) return ''

  return `<footer>${versionLine}${copyrightLine}</footer>`
}
