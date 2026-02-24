/**
 * Heartbeat Status Worker
 *
 * Generic multi-tenant heartbeat receiver and status dashboard.
 * Any app can POST JSON to /api/:app/heartbeat and get:
 *   - A JSON status API
 *   - A built-in HTML status dashboard
 *
 * Routes:
 *   POST /api/:app/heartbeat  — receive heartbeat (requires X-Heartbeat-Secret if configured)
 *   GET  /api/:app/status     — JSON status for an app
 *   GET  /api/:app/history    — JSON history for an app
 *   GET  /api/apps            — JSON list of all registered apps
 *   GET  /version             — Worker version info
 *   GET  /:app                — HTML status page for an app
 *   GET  /                    — HTML dashboard (all apps)
 */

declare const APP_VERSION: string
declare const DEPLOY_TIMESTAMP: string
declare const GIT_REVISION: string

export interface Env {
  HEARTBEAT_KV: KVNamespace
  HEARTBEAT_SECRET?: string
  MAX_HISTORY?: string
  STALE_THRESHOLD_MINUTES?: string
  DASHBOARD_TITLE?: string
  FOOTER_TEXT?: string
  FOOTER_URL?: string
}

// Minimal required fields — everything else is accepted as-is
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

// ─── KV key helpers ───────────────────────────────────────────────

const kvKeys = {
  latest: (app: string) => `heartbeat:${app}:latest`,
  history: (app: string, ts: string) => `heartbeat:${app}:history:${ts}`,
  authFailure: (app: string) => `heartbeat:${app}:auth-failure`,
  appList: 'apps:list',
}

// ─── Entry point ──────────────────────────────────────────────────

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders() })
    }

    if (path === '/version') {
      return json({ version: APP_VERSION, revision: GIT_REVISION, deployedAt: DEPLOY_TIMESTAMP })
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

    return new Response('Not Found', { status: 404 })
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

  // POST /api/verify — verify a secret is valid without sending a heartbeat
  if (path === '/api/verify' && request.method === 'POST') {
    return handleVerifySecret(request, env)
  }

  // GET /api/apps
  if (path === '/api/apps' && request.method === 'GET') {
    const apps = await getApps(env)
    return json({ apps })
  }

  return json({ error: 'Not found' }, 404)
}

async function handleVerifySecret(request: Request, env: Env): Promise<Response> {
  if (!env.HEARTBEAT_SECRET) {
    return json({ valid: true, message: 'No HEARTBEAT_SECRET configured — all requests accepted' })
  }

  const secret = request.headers.get('X-Heartbeat-Secret')
  if (!secret) {
    return json({ valid: false, message: 'No X-Heartbeat-Secret header provided' }, 401)
  }

  const isValid = secret === env.HEARTBEAT_SECRET

  return json({
    valid: isValid,
    message: isValid ? 'Secret is valid' : 'Secret does not match',
    providedPrefix: secret.slice(0, 6) + '...',
    expectedPrefix: env.HEARTBEAT_SECRET.slice(0, 6) + '...',
  }, isValid ? 200 : 401)
}

async function handleHeartbeat(request: Request, env: Env, appName: string): Promise<Response> {
  // Auth check
  const secret = request.headers.get('X-Heartbeat-Secret')
  if (env.HEARTBEAT_SECRET) {
    if (!secret || secret !== env.HEARTBEAT_SECRET) {
      // Track auth failure for debugging stale status
      const failure = {
        timestamp: new Date().toISOString(),
        hadSecret: !!secret,
        secretPrefix: secret ? secret.slice(0, 6) + '...' : null,
        expectedPrefix: env.HEARTBEAT_SECRET.slice(0, 6) + '...',
        ip: request.headers.get('CF-Connecting-IP'),
      }
      await env.HEARTBEAT_KV.put(
        kvKeys.authFailure(appName),
        JSON.stringify(failure),
        { expirationTtl: 7 * 24 * 60 * 60 },
      )
      return json({ error: 'Unauthorized' }, 401)
    }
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

  // Store latest
  await env.HEARTBEAT_KV.put(kvKeys.latest(appName), JSON.stringify(stored))

  // Store in history (TTL: 30 days)
  await env.HEARTBEAT_KV.put(
    kvKeys.history(appName, now),
    JSON.stringify(stored),
    { expirationTtl: 30 * 24 * 60 * 60 },
  )

  // Register app
  await registerApp(env, appName)

  return json({ ok: true, receivedAt: now })
}

async function handleStatus(env: Env, appName: string): Promise<Response> {
  const data = await env.HEARTBEAT_KV.get(kvKeys.latest(appName))
  if (!data) {
    return json({ error: 'No heartbeat received', app: appName }, 404)
  }

  const stored: StoredHeartbeat = JSON.parse(data)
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
  const prefix = `heartbeat:${appName}:history:`
  const maxHistory = parseInt(env.MAX_HISTORY || '50', 10)
  const list = await env.HEARTBEAT_KV.list({ prefix, limit: maxHistory })

  const entries: StoredHeartbeat[] = []
  for (const key of list.keys) {
    const data = await env.HEARTBEAT_KV.get(key.name)
    if (data) {
      entries.push(JSON.parse(data))
    }
  }

  entries.reverse()

  return json({ app: appName, count: entries.length, entries })
}

// ─── App registry ─────────────────────────────────────────────────

async function registerApp(env: Env, appName: string): Promise<void> {
  const existing = await env.HEARTBEAT_KV.get(kvKeys.appList)
  const apps: string[] = existing ? JSON.parse(existing) : []
  if (!apps.includes(appName)) {
    apps.push(appName)
    await env.HEARTBEAT_KV.put(kvKeys.appList, JSON.stringify(apps))
  }
}

async function getApps(env: Env): Promise<string[]> {
  const data = await env.HEARTBEAT_KV.get(kvKeys.appList)
  return data ? JSON.parse(data) : []
}

// ─── HTML pages ───────────────────────────────────────────────────

async function handleDashboard(env: Env): Promise<Response> {
  const apps = await getApps(env)
  const staleMinutes = parseInt(env.STALE_THRESHOLD_MINUTES || '60', 10)
  const title = env.DASHBOARD_TITLE || 'Status Dashboard'

  let appCards = ''
  if (apps.length === 0) {
    appCards = '<p class="empty">No apps registered yet. Send your first heartbeat!</p>'
  } else {
    for (const app of apps) {
      const data = await env.HEARTBEAT_KV.get(kvKeys.latest(app))
      if (data) {
        const stored: StoredHeartbeat = JSON.parse(data)
        const age = Date.now() - new Date(stored.receivedAt).getTime()
        const isStale = age > staleMinutes * 60 * 1000
        const agoText = formatAge(age)

        // Check for database status if present in payload
        const dbStatus = (stored.payload as Record<string, any>).database?.status
        const hasDbError = dbStatus === 'error'

        const statusClass = hasDbError ? 'error' : isStale ? 'stale' : 'healthy'
        const statusLabel = hasDbError ? 'Error' : isStale ? 'Stale' : 'Healthy'

        // Extract uptime if present
        const uptimeFormatted = (stored.payload as Record<string, any>).server?.uptimeFormatted || ''

        appCards += `
          <a href="/${esc(app)}" class="card ${statusClass}">
            <div class="card-header">
              <span class="app-name">${esc(app)}</span>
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
  }

  const footer = buildFooter(env)

  return html(`
    <div class="container">
      <header>
        <h1>📡 ${esc(title)}</h1>
      </header>
      <div class="grid">${appCards}</div>
      ${footer}
    </div>
  `)
}

async function handleAppPage(env: Env, appName: string): Promise<Response> {
  const data = await env.HEARTBEAT_KV.get(kvKeys.latest(appName))
  if (!data) {
    return html(`
      <div class="container">
        <header><h1>📡 ${esc(appName)}</h1></header>
        <p class="empty">No heartbeat received for this app.</p>
        <a href="/" class="back">← Back to dashboard</a>
      </div>
    `, 404)
  }

  const stored: StoredHeartbeat = JSON.parse(data)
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
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #0f172a; color: #e2e8f0; min-height: 100vh; }
    .container { max-width: 900px; margin: 0 auto; padding: 2rem 1.5rem; }
    header { margin-bottom: 2rem; }
    h1 { font-size: 1.75rem; font-weight: 700; display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap; }
    .subtitle { color: #94a3b8; margin-top: 0.25rem; }
    h2 { font-size: 0.875rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8; margin-bottom: 0.75rem; }
    .back { color: #60a5fa; text-decoration: none; font-size: 0.875rem; display: inline-block; margin-bottom: 1rem; }
    .back:hover { text-decoration: underline; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 1rem; }
    .card { display: block; background: #1e293b; border: 1px solid #334155; border-radius: 0.75rem; padding: 1.25rem; text-decoration: none; color: inherit; transition: border-color 0.2s, transform 0.2s; }
    .card:hover { border-color: #60a5fa; transform: translateY(-2px); }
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
    td { padding: 0.375rem 0; font-size: 0.875rem; border-bottom: 1px solid #334155; }
    td:first-child { color: #94a3b8; width: 40%; }
    td:last-child { font-weight: 500; }
    tr:last-child td { border-bottom: none; }
    code { background: #334155; padding: 0.125rem 0.375rem; border-radius: 0.25rem; font-size: 0.8125rem; }
    .empty { color: #94a3b8; text-align: center; padding: 3rem; }
    footer { margin-top: 2rem; text-align: center; color: #64748b; font-size: 0.8125rem; }
    footer a { color: #60a5fa; text-decoration: none; }
    footer a:hover { text-decoration: underline; }
    footer .version { color: #475569; }
    @media (max-width: 640px) { .container { padding: 1rem; } h1 { font-size: 1.25rem; } }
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
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Heartbeat-Secret',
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
  const versionInfo = versionParts.length
    ? `<span class="version">${versionParts.join(' · ')}</span>`
    : ''

  const linkHtml = text
    ? url
      ? `<a href="${esc(url)}">${esc(text)}</a>`
      : esc(text)
    : ''

  if (!linkHtml && !versionInfo) return ''

  const separator = linkHtml && versionInfo ? ' · ' : ''
  return `<footer>${linkHtml}${separator}${versionInfo}</footer>`
}
