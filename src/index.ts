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
import serifFont from '../public/fonts/instrument-serif-regular.woff2'
import logoSvg from '../public/logo.svg'
import { configuredChannels, dispatchAlert, getAlertLog } from './alerts'
import { clearedCookies, isAdmin, passwordMatches, sameOrigin, sessionCookie, sha256Hex } from './auth'
import { getApps, getMonitorIndex, getPrivateIds, runChecks, target } from './checks'
import { scheduler } from './scheduler'
import { appendRecord, getState, int, kvKeys } from './status'
import type { AppData, Env, HeartbeatPayload, PingMonitor, StoredHeartbeat, TokenEntry, TokenIndexEntry } from './types'
import { adminPage, appPage, dashboardPage, faviconFor, loginPage, missingAppPage, toTarget } from './ui'

export type { Env } from './types'
export { Scheduler } from './scheduler'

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
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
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
    // Dendora D mark and the headline font (Instrument Serif, OFL), as on dendora.hu
    if (path === '/logo.svg') {
      return new Response(logoSvg, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' } })
    }
    if (path === '/fonts/instrument-serif-regular.woff2') {
      return new Response(serifFont, { headers: { 'Content-Type': 'font/woff2', 'Cache-Control': 'public, max-age=31536000, immutable' } })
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
      if (request.method === 'POST') ctx.waitUntil(scheduler(env).ensure())
      return handleApi(request, env, path)
    }

    if (path === '/' || path === '') {
      ctx.waitUntil(scheduler(env).ensure())
      return handleDashboard(request, env)
    }

    const appMatch = path.match(/^\/([a-z0-9][a-z0-9-]*)\/?$/)
    if (appMatch) {
      return handleAppPage(request, env, appMatch[1])
    }

    return new Response(null, { status: 404 })
  },

  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    const stub = scheduler(env)
    await stub.ensure()
    await stub.tick('cron')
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
    const admin = await isAdmin(request, env)
    if (!admin && (await getPrivateIds(env)).has(statusMatch[1])) return json({ error: 'No heartbeat received', app: statusMatch[1] }, 404)
    return handleStatus(env, statusMatch[1], admin)
  }

  // GET /api/:app/history
  const historyMatch = path.match(/^\/api\/([a-z0-9][a-z0-9-]*)\/history\/?$/)
  if (historyMatch && request.method === 'GET') {
    const admin = await isAdmin(request, env)
    if (!admin && (await getPrivateIds(env)).has(historyMatch[1])) return json({ error: 'No heartbeat received', app: historyMatch[1] }, 404)
    return handleHistory(env, historyMatch[1], admin)
  }

  // POST /api/verify — verify a token is valid
  if (path === '/api/verify' && request.method === 'POST') {
    return handleVerifyToken(request, env)
  }

  // GET /api/apps
  if (path === '/api/apps' && request.method === 'GET') {
    const [apps, hidden, admin] = await Promise.all([getApps(env), getPrivateIds(env), isAdmin(request, env)])
    return json({ apps: admin ? apps : apps.filter((id) => !hidden.has(id)) })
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

async function handleStatus(env: Env, appName: string, admin: boolean): Promise<Response> {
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
  if (isStale && admin) {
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
    ...(admin ? stored : publicView(stored)),
  })
}

/** What anyone may see of a heartbeat: the check result, not the app's payload or source IP */
function publicView(stored: StoredHeartbeat): { receivedAt: string; payload: Record<string, unknown> } {
  const { monitor } = stored.payload as Record<string, unknown>
  return { receivedAt: stored.receivedAt, payload: monitor ? { monitor } : {} }
}

async function handleHistory(env: Env, appName: string, admin: boolean): Promise<Response> {
  const raw = await env.HEARTBEAT_KV.get(kvKeys.app(appName))
  if (!raw) {
    return json({ error: 'No heartbeat received', app: appName }, 404)
  }

  const appData: AppData = JSON.parse(raw)
  const entries = [...appData.history].reverse().map((e) => (admin ? e : publicView(e)))

  return json({ app: appName, count: entries.length, entries })
}

// ─── Admin handlers ───────────────────────────────────────────────

async function handleAdmin(request: Request, env: Env, path: string): Promise<Response> {
  // Admin UI (GET /admin): the admin page, or the login form
  if ((path === '/admin' || path === '/admin/') && request.method === 'GET') {
    if (!(await isAdmin(request, env))) return loginPage(env)
    return adminPage(env, configuredChannels(env).map((c) => c.name), await scheduler(env).status())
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
    const headers = new Headers({ Location: '/admin' })
    for (const cookie of clearedCookies()) headers.append('Set-Cookie', cookie)
    return new Response(null, { status: 303, headers })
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
      // The full token is only ever shown once, on creation; rows are addressed by its hash
      const index = await getTokenIndex(env)
      const tokens = await Promise.all(index.map(async (t) => ({ ...t, id: await sha256Hex(t.id) })))
      return json({ tokens })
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
      const hash = decodeURIComponent(deleteMatch[1])
      const index = await getTokenIndex(env)
      const hashes = await Promise.all(index.map((t) => sha256Hex(t.id)))
      const entry = index[hashes.indexOf(hash)]
      if (!entry) return json({ error: 'Token not found' }, 404)

      await env.HEARTBEAT_KV.delete(kvKeys.token(entry.id))
      await saveTokenIndex(env, index.filter((t) => t !== entry))

      return json({ ok: true, deleted: entry.name })
    }

    // ─── Monitor CRUD ───────────────────────────────────────────

    // GET /admin/api/monitors
    if (path === '/admin/api/monitors' && request.method === 'GET') {
      const [index, hidden] = await Promise.all([getMonitorIndex(env), getPrivateIds(env)])
      const monitors = await Promise.all(index.map(async (m) => ({ ...m, status: (await getState(env, m.id))?.status ?? null, private: hidden.has(m.id) })))
      return json({ monitors })
    }

    // GET /admin/api/apps — heartbeat apps (everything that is not a ping monitor)
    if (path === '/admin/api/apps' && request.method === 'GET') {
      const [ids, monitors, hidden] = await Promise.all([getApps(env), getMonitorIndex(env), getPrivateIds(env)])
      const apps = await Promise.all(ids.filter((id) => !monitors.some((m) => m.id === id)).map(async (id) => {
        const [raw, state] = await Promise.all([env.HEARTBEAT_KV.get(kvKeys.app(id)), getState(env, id)])
        const latest = raw ? (JSON.parse(raw) as AppData).latest : null
        return { id, receivedAt: latest?.receivedAt ?? null, status: state?.status ?? null, private: hidden.has(id) }
      }))
      return json({ apps })
    }

    // PUT /admin/api/visibility/:id — {"private": true} shows the app or monitor only to signed-in viewers
    const visibilityMatch = path.match(/^\/admin\/api\/visibility\/([a-z0-9][a-z0-9-]*)$/)
    if (visibilityMatch && request.method === 'PUT') {
      const id = visibilityMatch[1]
      const body = await request.json() as { private?: boolean }
      const hidden = await getPrivateIds(env)
      if (body.private) hidden.add(id)
      else hidden.delete(id)
      await env.HEARTBEAT_KV.put(kvKeys.privateIds, JSON.stringify([...hidden].sort()))
      return json({ id, private: hidden.has(id) })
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
      // Also clean up stored checks, status and visibility for this monitor
      await env.HEARTBEAT_KV.delete(kvKeys.app(monitorId))
      await env.HEARTBEAT_KV.delete(kvKeys.state(monitorId))
      const hidden = await getPrivateIds(env)
      if (hidden.delete(monitorId)) await env.HEARTBEAT_KV.put(kvKeys.privateIds, JSON.stringify([...hidden]))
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


// ─── HTML pages ───────────────────────────────────────────────────

async function handleDashboard(request: Request, env: Env): Promise<Response> {
  const [apps, alerts, monitors, hidden, signedIn] = await Promise.all([
    getApps(env), getAlertLog(env), getMonitorIndex(env), getPrivateIds(env), isAdmin(request, env),
  ])
  const visible = (id: string) => signedIn || !hidden.has(id)
  const targets = await Promise.all(apps.filter(visible).map(async (id) => {
    const [raw, state] = await Promise.all([env.HEARTBEAT_KV.get(kvKeys.app(id)), getState(env, id)])
    return raw ? toTarget(id, JSON.parse(raw), state, env, monitors.find((m) => m.id === id), hidden.has(id)) : null
  }))
  return dashboardPage(env, targets.filter((t) => t !== null), alerts.filter((a) => visible(a.target.id)), signedIn)
}

async function handleAppPage(request: Request, env: Env, appName: string): Promise<Response> {
  const [raw, state, monitors, hidden, signedIn] = await Promise.all([
    env.HEARTBEAT_KV.get(kvKeys.app(appName)),
    getState(env, appName),
    getMonitorIndex(env),
    getPrivateIds(env),
    isAdmin(request, env),
  ])
  if (!raw || (hidden.has(appName) && !signedIn)) return missingAppPage(env, appName, signedIn)
  const monitor = monitors.find((m) => m.id === appName)
  return appPage(env, toTarget(appName, JSON.parse(raw), state, env, monitor, hidden.has(appName)), signedIn)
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
