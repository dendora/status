/**
 * Heartbeat Status Worker
 *
 * Generic multi-tenant heartbeat receiver and status dashboard.
 * Any app can POST JSON to /api/:app/heartbeat and get:
 *   - A JSON status API
 *   - A built-in HTML status dashboard with 30-day uptime
 *
 * Also supports active ping monitoring — configure URLs in the admin UI
 * and the worker checks them on a cron schedule (every 5 minutes).
 *
 * Routes:
 *   POST /api/:app/heartbeat  — receive heartbeat (requires valid token)
 *   GET  /api/:app/status     — JSON status for an app
 *   GET  /api/:app/history    — JSON history for an app
 *   GET  /api/apps            — JSON list of all registered apps
 *   POST /api/verify          — verify a token is valid
 *   GET  /version             — Worker version info
 *   GET  /admin               — Admin UI (monitors, tokens, alerts)
 *   GET  /:app                — HTML status page for an app
 *   GET  /                    — HTML dashboard (all apps)
 *
 * Cron:
 *   scheduled()               — ping monitors, track status, send alerts
 */

import faviconSvg from '../public/favicon.svg'
import type { AlertEvent } from './alerts'
import { configuredChannels, dispatchAlert, getAlertLog } from './alerts'
import { clearedCookie, isAdmin, passwordMatches, sameOrigin, sessionCookie } from './auth'
import { appendRecord, evaluate, getState, int, kvKeys, refreshSsl, runPing, track } from './status'
import type { AppData, Env, HeartbeatPayload, PingMonitor, StoredHeartbeat, TokenEntry, TokenIndexEntry } from './types'
import { adminPage, appPage, dashboardPage, faviconFor, loginPage, missingAppPage, toTarget } from './ui'

export type { Env } from './types'

declare const APP_VERSION: string
declare const DEPLOY_TIMESTAMP: string
declare const GIT_REVISION: string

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

// ─── Monitor helpers ──────────────────────────────────────────────

async function getMonitorIndex(env: Env): Promise<PingMonitor[]> {
  const data = await env.HEARTBEAT_KV.get(kvKeys.monitorIndex)
  return data ? JSON.parse(data) : []
}

async function saveMonitorIndex(env: Env, index: PingMonitor[]): Promise<void> {
  await env.HEARTBEAT_KV.put(kvKeys.monitorIndex, JSON.stringify(index))
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48)
}

/** Applies the optional check settings from an admin request body */
function applyMonitorOptions(m: PingMonitor, body: Partial<PingMonitor>): string | undefined {
  if (body.expectedStatus !== undefined) {
    const code = Number(body.expectedStatus)
    if (!Number.isInteger(code) || code < 100 || code > 599) return 'Expected status must be between 100 and 599'
    m.expectedStatus = code
  }
  if (body.contentMatch !== undefined) m.contentMatch = String(body.contentMatch).trim() || undefined
  if (body.jsonPath !== undefined) m.jsonPath = String(body.jsonPath).trim() || undefined
  if (body.jsonExpect !== undefined) m.jsonExpect = String(body.jsonExpect).trim() || undefined
  if (body.maxLatencyMs !== undefined) {
    const ms = Number(body.maxLatencyMs)
    m.maxLatencyMs = Number.isFinite(ms) && ms > 0 ? Math.round(ms) : undefined
  }
  if (body.checkSsl !== undefined) m.checkSsl = !!body.checkSsl
  if (body.enabled !== undefined) m.enabled = !!body.enabled
  return undefined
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

    // Favicons: brand mark, plus status variants used by the pages
    const iconMatch = path.match(/^\/favicon(?:-(degraded|down))?\.svg$/)
    if (iconMatch) {
      const svg = iconMatch[1] ? faviconFor(faviconSvg, iconMatch[1]) : faviconSvg
      return new Response(svg, {
        headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' },
      })
    }
    if (path === '/favicon.ico') {
      return Response.redirect(new URL('/favicon.svg', url).toString(), 301)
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

  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    await runChecks(env)
  },
}

/** One round of checks: the cron runs it, and the admin "Run checks now" button */
async function runChecks(env: Env): Promise<{ monitors: number; apps: number; changes: number }> {
  const monitors = await getMonitorIndex(env)
  const monitorIds = new Set(monitors.map((m) => m.id))
  const confirm = Math.max(1, int(env.CONFIRM_CHECKS, 2))
  const sslWarnDays = int(env.SSL_WARN_DAYS, 14)
  const events: AlertEvent[] = []

  // Ping monitors
  await Promise.allSettled(monitors.filter((m) => m.enabled).map(async (monitor) => {
    const state = await getState(env, monitor.id)
    const ssl = await refreshSsl(monitor, state?.ssl, Date.now())
    const result = await runPing(monitor, ssl, sslWarnDays)
    const now = new Date().toISOString()

    const stored: StoredHeartbeat = {
      payload: { app: { name: monitor.name, version: 'ping' }, timestamp: now, monitor: result },
      receivedAt: now,
      ip: null,
    }
    const existing = await env.HEARTBEAT_KV.get(kvKeys.app(monitor.id))
    const appData = appendRecord(existing ? JSON.parse(existing) : null, stored, env)
    await env.HEARTBEAT_KV.put(kvKeys.app(monitor.id), JSON.stringify(appData))

    const event = await track(env, target(env, monitor.id, 'ping', monitor.url), evaluate(stored, env), confirm, {
      ssl,
      statusCode: result.statusCode || undefined,
      latencyMs: result.latencyMs || undefined,
    })
    if (event) events.push(event)
  }))

  // Heartbeat apps: staleness is already a time threshold, so no extra confirmation
  const apps = (await getApps(env)).filter((id) => !monitorIds.has(id))
  await Promise.allSettled(apps.map(async (id) => {
    const raw = await env.HEARTBEAT_KV.get(kvKeys.app(id))
    if (!raw) return
    const { latest }: AppData = JSON.parse(raw)
    const event = await track(env, target(env, id, 'heartbeat'), evaluate(latest, env), 1)
    if (event) events.push(event)
  }))

  // One at a time: each dispatch appends to the shared alert log
  for (const event of events) await dispatchAlert(env, event)
  return { monitors: monitors.filter((m) => m.enabled).length, apps: apps.length, changes: events.length }
}

function target(env: Env, id: string, type: AlertEvent['target']['type'], url?: string): AlertEvent['target'] {
  const base = env.PUBLIC_URL?.replace(/\/$/, '')
  return { id, name: id, type, url, pageUrl: base ? `${base}/${id}` : undefined }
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

  const throttleSeconds = int(env.WRITE_THROTTLE_SECONDS, 600)

  // Read current combined key (1 read — cheap on free tier)
  const existing = await env.HEARTBEAT_KV.get(kvKeys.app(appName))
  const appData: AppData | null = existing ? JSON.parse(existing) : null

  // Write throttle: skip KV write if last write is within the throttle window
  if (appData) {
    const lastWriteAge = Date.now() - new Date(appData.latest.receivedAt).getTime()
    if (lastWriteAge < throttleSeconds * 1000) {
      return json({ ok: true, receivedAt: now, throttled: true, tokenName })
    }
  }

  await env.HEARTBEAT_KV.put(kvKeys.app(appName), JSON.stringify(appendRecord(appData, stored, env)))

  return json({ ok: true, receivedAt: now, tokenName })
}

async function handleStatus(env: Env, appName: string): Promise<Response> {
  const raw = await env.HEARTBEAT_KV.get(kvKeys.app(appName))
  if (!raw) {
    return json({ error: 'No heartbeat received', app: appName }, 404)
  }

  const { latest: stored }: AppData = JSON.parse(raw)
  const staleMinutes = int(env.STALE_THRESHOLD_MINUTES, 60)
  const age = Date.now() - new Date(stored.receivedAt).getTime()
  const monitorData = (stored.payload as Record<string, any>).monitor
  const isPing = monitorData?.type === 'ping'

  let status: string
  let isStale: boolean

  if (isPing) {
    status = monitorData?.status === 'healthy' ? 'healthy' : monitorData?.status === 'degraded' ? 'degraded' : 'error'
    isStale = false
  } else {
    isStale = age > staleMinutes * 60 * 1000
    status = isStale ? 'stale' : 'healthy'
  }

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
    status,
    isStale,
    ...(isPing ? { type: 'ping' } : {}),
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
  // Admin UI (GET /admin): the admin page, or the login form
  if ((path === '/admin' || path === '/admin/') && request.method === 'GET') {
    if (!(await isAdmin(request, env))) return loginPage(env)
    return adminPage(env, configuredChannels(env).map((c) => c.name))
  }

  // POST /admin/login — password form; sets the session cookie
  if (path === '/admin/login' && request.method === 'POST') {
    const form = await request.formData()
    const next = String(form.get('next') || '')
    if (!(await passwordMatches(String(form.get('password') || ''), env))) {
      await new Promise((r) => setTimeout(r, 1000)) // slows down guessing
      return loginPage(env, { error: true, next, status: 401 })
    }
    const hash = /^#[a-z0-9-]{1,60}$/.test(next) ? next : ''
    return new Response(null, { status: 303, headers: { Location: `/admin${hash}`, 'Set-Cookie': await sessionCookie(env) } })
  }

  // POST /admin/logout
  if (path === '/admin/logout' && request.method === 'POST') {
    if (!sameOrigin(request)) return json({ error: 'Forbidden' }, 403)
    return new Response(null, { status: 303, headers: { Location: '/admin', 'Set-Cookie': clearedCookie() } })
  }

  // Admin API — all require auth
  if (path.startsWith('/admin/api/')) {
    if (!(await isAdmin(request, env))) {
      return json({ error: 'Your session has ended. Reload the page and log in again' }, 401)
    }
    if (!sameOrigin(request)) {
      return json({ error: 'Forbidden' }, 403)
    }

    // GET /admin/api/tokens
    if (path === '/admin/api/tokens' && request.method === 'GET') {
      const index = await getTokenIndex(env)
      return json({ tokens: index })
    }

    // POST /admin/api/tokens — create a token
    if (path === '/admin/api/tokens' && request.method === 'POST') {
      const body = await request.json() as { name?: string }
      const name = body.name?.trim() || 'unnamed'
      const token = generateToken()
      const now = new Date().toISOString()

      // Store token for O(1) auth lookup
      await env.HEARTBEAT_KV.put(kvKeys.token(token), JSON.stringify({ name, createdAt: now } as TokenEntry))

      // Update index
      const index = await getTokenIndex(env)
      index.push({ id: token, name, prefix: token.slice(0, 10) + '...', createdAt: now })
      await saveTokenIndex(env, index)

      return json({ token, name, createdAt: now }, 201)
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

    // ─── Monitor CRUD ───────────────────────────────────────────

    // GET /admin/api/monitors
    if (path === '/admin/api/monitors' && request.method === 'GET') {
      const monitors = await getMonitorIndex(env)
      return json({ monitors })
    }

    // POST /admin/api/monitors — create a ping monitor
    if (path === '/admin/api/monitors' && request.method === 'POST') {
      const body = await request.json() as Partial<PingMonitor>
      const name = body.name?.trim()
      const url = body.url?.trim()
      if (!name || !url) {
        return json({ error: 'Name and URL are required' }, 400)
      }
      try { new URL(url) } catch { return json({ error: 'Enter a full URL, starting with https://' }, 400) }

      const id = slugify(name)
      if (!id) return json({ error: 'Use letters or digits in the name' }, 400)

      const monitors = await getMonitorIndex(env)
      if (monitors.some((m) => m.id === id)) {
        return json({ error: `A monitor called ${id} already exists` }, 409)
      }

      const monitor: PingMonitor = {
        id,
        name,
        url,
        expectedStatus: 200,
        enabled: true,
        createdAt: new Date().toISOString(),
      }
      const problem = applyMonitorOptions(monitor, body)
      if (problem) return json({ error: problem }, 400)

      monitors.push(monitor)
      await saveMonitorIndex(env, monitors)
      return json(monitor, 201)
    }

    // PUT /admin/api/monitors/:id — update a ping monitor
    const updateMonitorMatch = path.match(/^\/admin\/api\/monitors\/([a-z0-9][a-z0-9-]*)$/)
    if (updateMonitorMatch && request.method === 'PUT') {
      const monitorId = updateMonitorMatch[1]
      const monitors = await getMonitorIndex(env)
      const idx = monitors.findIndex((m) => m.id === monitorId)
      if (idx === -1) return json({ error: 'Monitor not found' }, 404)

      const body = await request.json() as Partial<PingMonitor>
      const monitor = { ...monitors[idx] }
      if (body.url !== undefined) {
        const url = body.url.trim()
        try { new URL(url) } catch { return json({ error: 'Enter a full URL, starting with https://' }, 400) }
        monitor.url = url
      }
      if (body.name !== undefined && body.name.trim()) monitor.name = body.name.trim()
      const problem = applyMonitorOptions(monitor, body)
      if (problem) return json({ error: problem }, 400)

      monitors[idx] = monitor
      await saveMonitorIndex(env, monitors)
      return json(monitor)
    }

    // DELETE /admin/api/monitors/:id
    const deleteMonitorMatch = path.match(/^\/admin\/api\/monitors\/([a-z0-9][a-z0-9-]*)$/)
    if (deleteMonitorMatch && request.method === 'DELETE') {
      const monitorId = deleteMonitorMatch[1]
      const monitors = await getMonitorIndex(env)
      const filtered = monitors.filter((m) => m.id !== monitorId)
      if (filtered.length === monitors.length) return json({ error: 'Monitor not found' }, 404)

      await saveMonitorIndex(env, filtered)
      // Also clean up stored checks and status for this monitor
      await env.HEARTBEAT_KV.delete(kvKeys.app(monitorId))
      await env.HEARTBEAT_KV.delete(kvKeys.state(monitorId))
      return json({ ok: true, deleted: monitorId })
    }

    // POST /admin/api/run-checks — run one round of checks now
    if (path === '/admin/api/run-checks' && request.method === 'POST') {
      return json(await runChecks(env))
    }

    // ─── Alerts ─────────────────────────────────────────────────

    // GET /admin/api/alerts — recent alert events
    if (path === '/admin/api/alerts' && request.method === 'GET') {
      return json({ channels: configuredChannels(env).map((c) => c.name), log: await getAlertLog(env) })
    }

    // POST /admin/api/alerts/test — send a test event through every channel
    if (path === '/admin/api/alerts/test' && request.method === 'POST') {
      const now = new Date().toISOString()
      const entry = await dispatchAlert(env, {
        id: crypto.randomUUID(),
        kind: 'test',
        target: target(env, 'test', 'ping'),
        status: 'up',
        previous: 'up',
        reason: 'Test event from the admin page',
        at: now,
        previousSince: now,
      })
      return json(entry)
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

async function handleDashboard(env: Env): Promise<Response> {
  const [apps, alerts, monitors] = await Promise.all([getApps(env), getAlertLog(env), getMonitorIndex(env)])
  const paused = new Set(monitors.filter((m) => !m.enabled).map((m) => m.id))
  const targets = await Promise.all(apps.map(async (id) => {
    const [raw, state] = await Promise.all([env.HEARTBEAT_KV.get(kvKeys.app(id)), getState(env, id)])
    return raw ? toTarget(id, JSON.parse(raw), state, env, paused.has(id)) : null
  }))
  return dashboardPage(env, targets.filter((t) => t !== null), alerts)
}

async function handleAppPage(env: Env, appName: string): Promise<Response> {
  const [raw, state, monitors] = await Promise.all([
    env.HEARTBEAT_KV.get(kvKeys.app(appName)),
    getState(env, appName),
    getMonitorIndex(env),
  ])
  if (!raw) return missingAppPage(env, appName)
  const monitor = monitors.find((m) => m.id === appName)
  return appPage(env, toTarget(appName, JSON.parse(raw), state, env, monitor ? !monitor.enabled : false), monitor)
}

// ─── Helpers ──────────────────────────────────────────────────────

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() },
  })
}

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Heartbeat-Secret, Authorization',
  }
}
