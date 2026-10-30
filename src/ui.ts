/**
 * HTML rendering: layout, dashboard, app page, admin page.
 *
 * Design rule: colour only ever means status. Everything else is ink on
 * tone steps, so a red or amber mark is the first thing the eye finds.
 */

import type { AlertLogEntry } from './alerts'
import type { SchedulerStatus } from './scheduler'
import { dailyBars, evaluate, pingOf, uptimePct, uptimeWindow } from './status'
import type { DayBar } from './status'
import type { AppData, Env, Health, HeartbeatPayload, PingMonitor, StoredHeartbeat, TargetState } from './types'

declare const APP_VERSION: string
declare const DEPLOY_TIMESTAMP: string
declare const GIT_REVISION: string

const DAY_MS = 24 * 60 * 60 * 1000

export interface Target {
  id: string
  /** Display name: the monitor's name, or the name the app reports */
  label: string
  data: AppData
  state: TargetState | null
  status: Health
  reason?: string
  monitor?: PingMonitor
  paused?: boolean
  /** Shown only to signed-in viewers */
  hidden?: boolean
}

export function toTarget(id: string, data: AppData, state: TargetState | null, env: Env, monitor?: PingMonitor, hidden = false): Target {
  const paused = monitor ? !monitor.enabled : false
  const { status, reason } = evaluate(data.latest, env, { paused })
  const appName = (data.latest.payload as Record<string, any>).app?.name
  const label = monitor?.name || (typeof appName === 'string' && appName) || id
  return { id, label, data, state, status, reason, monitor, paused, hidden }
}

function hostOf(url: string): string {
  try { return new URL(url).host } catch { return url }
}

const STATUS_LABEL: Record<Health, string> = { up: 'Up', degraded: 'Degraded', down: 'Down' }
const STATUS_ORDER: Record<Health, number> = { down: 0, degraded: 1, up: 2 }

// ─── Layout ───────────────────────────────────────────────────────

interface PageOptions {
  title: string
  body: string
  env: Env
  status?: Health
  /** Reload the page every minute while it is visible */
  live?: boolean
  status_code?: number
  /** Page script, runs after the shared client script */
  script?: string
  /** The viewer has a session: private details show, and the page is never cached */
  signedIn?: boolean
  /** Sign-in and admin pages: no admin link in the header */
  adminArea?: boolean
}

export function page(opts: PageOptions): Response {
  const siteTitle = opts.env.DASHBOARD_TITLE || 'Status'
  const icon = opts.status && opts.status !== 'up' ? `/favicon-${opts.status}.svg` : '/favicon.svg'
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta name="theme-color" content="#0d100f" media="(prefers-color-scheme: dark)">
  <meta name="theme-color" content="#f3f5f4" media="(prefers-color-scheme: light)">
  <title>${esc(opts.title)}${opts.title === siteTitle ? '' : ` – ${esc(siteTitle)}`}</title>
  <link rel="icon" href="${icon}" type="image/svg+xml">
  <link rel="preload" href="/fonts/instrument-serif-regular.woff2" as="font" type="font/woff2" crossorigin>
  <style>${CSS}</style>
</head>
<body>
  <a class="skip" href="#main">Skip to content</a>
  <header class="top">
    <div class="wrap top-row">
      <a class="brand" href="/"><img class="logo" src="/logo.svg" alt="" width="26" height="25"><span>${esc(siteTitle)}</span></a>
      ${opts.adminArea ? '' : `<a class="btn btn-quiet btn-sm" href="/admin">${opts.signedIn ? 'Manage' : 'Sign in'}</a>`}
    </div>
  </header>
  <main id="main" class="wrap">${opts.body}</main>
  ${footer(opts.env)}
  <script>${CLIENT_JS}${opts.live ? LIVE_JS : ''}${opts.script ?? ''}</script>
</body>
</html>`
  return new Response(html, {
    status: opts.status_code ?? 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', ...(opts.signedIn ? { 'Cache-Control': 'private, no-store' } : {}) },
  })
}

export function faviconFor(svg: string, status: string): string | null {
  const colours: Record<string, string> = { degraded: '#f2b33d', down: '#ff6b5e' }
  return colours[status] ? svg.replace('#3fd18a', colours[status]) : null
}

function footer(env: Env): string {
  const parts: string[] = []
  if (env.FOOTER_TEXT) {
    parts.push(env.FOOTER_URL ? `<a href="${esc(env.FOOTER_URL)}">${esc(env.FOOTER_TEXT)}</a>` : esc(env.FOOTER_TEXT))
  }
  const build: string[] = []
  if (typeof APP_VERSION !== 'undefined' && APP_VERSION) build.push(`v${esc(APP_VERSION)}`)
  if (typeof GIT_REVISION !== 'undefined' && GIT_REVISION) build.push(esc(GIT_REVISION))
  if (typeof DEPLOY_TIMESTAMP !== 'undefined' && DEPLOY_TIMESTAMP && DEPLOY_TIMESTAMP !== 'unknown') build.push(esc(DEPLOY_TIMESTAMP))
  if (build.length) parts.push(`<span class="build">${build.join(' ')}</span>`)
  return parts.length ? `<footer class="wrap foot">${parts.join('')}</footer>` : ''
}

// ─── Dashboard ────────────────────────────────────────────────────

export function dashboardPage(env: Env, targets: Target[], alerts: AlertLogEntry[], signedIn: boolean): Response {
  const sorted = [...targets].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.id.localeCompare(b.id))
  const issues = sorted.filter((t) => t.status !== 'up')
  const healthy = sorted.filter((t) => t.status === 'up')
  const down = issues.filter((t) => t.status === 'down').length
  const degraded = issues.length - down
  const worst: Health = down ? 'down' : degraded ? 'degraded' : 'up'

  let headline: string
  if (!targets.length) headline = 'Nothing is reporting yet'
  else if (!issues.length) headline = targets.length === 1 ? 'Everything is up' : `All ${targets.length} systems are up`
  else headline = [down && `${down} ${down === 1 ? 'system' : 'systems'} down`, degraded && `${degraded} degraded`].filter(Boolean).join(', ')

  const lastCheck = targets.map((t) => t.data.latest.receivedAt).sort().at(-1)
  const labels = new Map(targets.map((t) => [t.id, t.label]))
  const body = targets.length
    ? `
    <div class="summary ${worst}">
      <h1>${headline}</h1>
      <p class="muted">${issues.length ? `${healthy.length} of ${targets.length} up. ` : ''}${lastCheck ? `Last check ${relTime(lastCheck)}.` : ''}</p>
    </div>
    ${issues.length ? `
    <section class="panel" aria-labelledby="issues-h">
      <div class="panel-head">
        <h2 id="issues-h" class="panel-title">Needs attention</h2>
        <span class="faint small">Last 30 days</span>
      </div>
      <ul class="rows">${issues.map((t) => targetRow(t, true)).join('')}</ul>
    </section>` : ''}
    ${healthy.length ? `
    <section class="panel" aria-labelledby="ok-h">
      <div class="panel-head">
        <h2 id="ok-h" class="panel-title">${issues.length ? 'Operational' : 'Systems'}</h2>
        ${issues.length ? '' : '<span class="faint small">Last 30 days</span>'}
      </div>
      <ul class="rows">${healthy.map((t) => targetRow(t, false)).join('')}</ul>
    </section>` : ''}
    <section class="panel" aria-labelledby="events-h">
      <h2 id="events-h" class="panel-title">Recent status changes</h2>
      ${eventList(alerts.filter((a) => a.kind !== 'test').slice(0, 8), labels)}
    </section>`
    : `
    <div class="summary">
      <h1>${headline}</h1>
    </div>
    ${signedIn ? `<section class="panel empty-panel">
      <p>Add a ping monitor, or let an app send heartbeats to <code>POST /api/&lt;app&gt;/heartbeat</code> with an <code>X-Heartbeat-Secret</code> token.</p>
      <p><a class="btn" href="/admin#monitors">Add a monitor</a> <a class="btn btn-quiet" href="/admin#heartbeats">Create a token</a></p>
    </section>` : ''}`

  return page({
    title: issues.length ? `(${issues.length}) ${env.DASHBOARD_TITLE || 'Status'}` : env.DASHBOARD_TITLE || 'Status',
    body,
    env,
    status: worst,
    live: true,
    signedIn,
  })
}

function targetRow(t: Target, withReason: boolean): string {
  const latest = t.data.latest
  const kind = `${t.monitor ? esc(hostOf(t.monitor.url)) : 'Heartbeat'}${t.paused ? ' <span class="note-tag">paused</span>' : ''}${t.hidden ? ' <span class="note-tag">private</span>' : ''}`
  const bars = dailyBars(t.state, 30)
  const pct = t.state ? uptimePct(uptimeWindow(t.state, Date.now() - 30 * DAY_MS, Date.now())) : null

  return `
    <li class="row">
      <div class="row-main">
        ${statusTag(t.status)}
        <span class="row-text">
          <a class="row-name stretch" href="/${esc(t.id)}">${esc(t.label)}</a>
          <span class="faint small row-kind">${kind}</span>
        </span>
      </div>
      ${withReason ? `<p class="row-reason">${problemLine(t)}</p>` : ''}
      <div class="row-meta">
        ${barStrip(bars, 'compact')}
        <span class="pct">${pct === null ? '<span class="faint">–</span>' : formatPct(pct)}</span>
        <span class="faint small seen">${relTime(latest.receivedAt)}</span>
      </div>
    </li>`
}

/** Why a target is not up and for how long, e.g. "Slow: 1905 ms (limit 1500 ms) for 12 min" */
function problemLine(t: Target): string {
  const ping = pingOf(t.data.latest)
  const age = Date.now() - Date.parse(t.data.latest.receivedAt)
  if (!ping && t.reason?.startsWith('No heartbeat')) return `No heartbeat for ${formatDuration(age)}`
  const since = t.state && t.state.status === t.status ? t.state.since : null
  return `${esc(t.reason || STATUS_LABEL[t.status])}${since ? ` <span class="faint">for ${formatDuration(Date.now() - Date.parse(since))}</span>` : ''}`
}

function statusTag(status: Health): string {
  return `<span class="tag ${status}"><span class="dot" aria-hidden="true"></span>${STATUS_LABEL[status]}</span>`
}

function eventList(events: AlertLogEntry[], labels: Map<string, string>): string {
  if (!events.length) return '<p class="faint small">No status changes recorded yet.</p>'
  return `<ul class="events">${events.map((e) => {
    const verb = e.kind === 'recovered' ? 'recovered' : e.kind === 'test' ? 'test event' : `went ${e.status}`
    const lasted = e.kind === 'recovered' ? ` after ${formatDuration(Date.parse(e.at) - Date.parse(e.previousSince))}` : ''
    return `
      <li class="event">
        <span class="dot ${e.status}" aria-hidden="true"></span>
        <div>
          <p><a href="/${esc(e.target.id)}">${esc(labels.get(e.target.id) ?? e.target.id)}</a> ${verb}${lasted}</p>
          ${e.reason && e.kind !== 'recovered' ? `<p class="faint small">${esc(e.reason)}</p>` : ''}
        </div>
        ${timeTag(e.at)}
      </li>`
  }).join('')}</ul>`
}

// ─── App page ─────────────────────────────────────────────────────

export function appPage(env: Env, t: Target, signedIn: boolean): Response {
  const { monitor } = t
  const latest = t.data.latest
  const ping = pingOf(latest)
  const now = Date.now()
  const since = t.state && t.state.status === t.status ? t.state.since : null
  const bars = dailyBars(t.state, 30, now)

  const windows = [
    ['24 hours', 1],
    ['7 days', 7],
    ['30 days', 30],
  ] as const
  const figures = windows.map(([label, days]) => {
    const pct = t.state ? uptimePct(uptimeWindow(t.state, now - days * DAY_MS, now)) : null
    return `<div class="figure"><dt>${label}</dt><dd>${pct === null ? '–' : formatPct(pct)}</dd></div>`
  }).join('')

  const incidents = (t.state?.incidents ?? []).slice().reverse().slice(0, 20)

  const body = `
    <nav class="crumbs" aria-label="Breadcrumb"><a href="/">All systems</a></nav>
    <div class="app-head">
      <h1>${esc(t.label)}</h1>
      ${statusTag(t.status)}
      ${t.hidden ? '<span class="note-tag">private</span>' : ''}
    </div>
    ${monitor ? `<p class="app-host"><a href="https://${esc(hostOf(monitor.url))}/" rel="noreferrer">${esc(hostOf(monitor.url))}</a></p>` : ''}
    <p class="lead">${t.status === 'up'
      ? `Up${since ? ` for ${formatDuration(now - Date.parse(since))}` : ''}.`
      : `${problemLine(t)}${since && !problemLine(t).startsWith('No heartbeat') ? `, since ${timeTag(since)}` : ''}.`}
      <span class="faint">${ping ? 'Last checked' : 'Last heartbeat'} ${relTime(latest.receivedAt)}.</span></p>

    <div class="grid-2">
      <section class="panel" aria-labelledby="uptime-h">
        <div class="panel-head">
          <h2 id="uptime-h" class="panel-title">Uptime</h2>
          ${t.state ? `<span class="faint small">Tracked since ${timeTag(t.state.trackedSince, 'date')}</span>` : ''}
        </div>
        ${barStrip(bars, 'full')}
        <div class="strip-ends faint small" aria-hidden="true"><span>30 days ago</span><span>Today</span></div>
        <dl class="figures">${figures}</dl>
        <p class="faint small note">Degraded time counts as up. Hover a day for details.</p>
      </section>
      ${ping ? latencyPanel(t.data, monitor?.maxLatencyMs) : heartbeatPanel(latest, signedIn)}
    </div>

    ${monitor && signedIn ? monitorPanel(monitor, t.state) : ''}

    <section class="panel" aria-labelledby="inc-h">
      <h2 id="inc-h" class="panel-title">Incidents</h2>
      ${incidents.length ? `<ul class="events">${incidents.map((i) => `
        <li class="event">
          <span class="dot ${i.status}" aria-hidden="true"></span>
          <div>
            <p>${STATUS_LABEL[i.status]} for ${formatDuration((i.end ? Date.parse(i.end) : Date.now()) - Date.parse(i.start))}${i.end ? '' : ', <strong>ongoing</strong>'}</p>
            ${i.reason ? `<p class="faint small">${esc(i.reason)}</p>` : ''}
          </div>
          ${timeTag(i.start)}
        </li>`).join('')}</ul>` : '<p class="faint small">No incidents in the last 90 days.</p>'}
    </section>

    ${ping || !signedIn ? '' : `<div class="grid-2 sections">${renderSections(latest.payload)}</div>`}

    <p class="api-links small">
      <a href="/api/${esc(t.id)}/status">Status as JSON</a>
      <a href="/api/${esc(t.id)}/history">History as JSON</a>
    </p>`

  return page({ title: t.label, body, env, status: t.status, live: true, signedIn })
}

export function missingAppPage(env: Env, appName: string, signedIn: boolean): Response {
  return page({
    title: appName,
    env,
    signedIn,
    status_code: 404,
    body: `
      <nav class="crumbs" aria-label="Breadcrumb"><a href="/">All systems</a></nav>
      <div class="summary"><h1>${esc(appName)}</h1>
      <p class="muted">No heartbeat has arrived for this app yet. Once it sends one to <code>/api/${esc(appName)}/heartbeat</code>, its status appears here.</p></div>`,
  })
}

function heartbeatPanel(latest: StoredHeartbeat, signedIn: boolean): string {
  return `
    <section class="panel" aria-labelledby="hb-h">
      <h2 id="hb-h" class="panel-title">Last heartbeat</h2>
      <table class="kv">
        <tr><th scope="row">Received</th><td>${timeTag(latest.receivedAt)}</td></tr>
        ${signedIn ? `<tr><th scope="row">Source IP</th><td><code>${esc(latest.ip || 'unknown')}</code></td></tr>` : ''}
        ${latest.payload.timestamp ? `<tr><th scope="row">App clock</th><td>${timeTag(latest.payload.timestamp)}</td></tr>` : ''}
      </table>
    </section>`
}

function latencyPanel(data: AppData, limitMs?: number): string {
  const checks = data.history.map((h) => pingOf(h)).filter((p) => p !== undefined)
  const ok = checks.filter((c) => c.status !== 'error' && c.latencyMs > 0).map((c) => c.latencyMs)
  const avg = ok.length ? Math.round(ok.reduce((a, b) => a + b, 0) / ok.length) : null
  return `
    <section class="panel" aria-labelledby="lat-h">
      <div class="panel-head">
        <h2 id="lat-h" class="panel-title">Response time</h2>
        <span class="faint small">Last ${checks.length} checks</span>
      </div>
      ${sparkline(checks.map((c) => ({ ms: c.latencyMs, failed: c.status === 'error' })), limitMs)}
      <dl class="figures">
        <div class="figure"><dt>Fastest</dt><dd>${ok.length ? `${Math.min(...ok)} ms` : '–'}</dd></div>
        <div class="figure"><dt>Average</dt><dd>${avg === null ? '–' : `${avg} ms`}</dd></div>
        <div class="figure"><dt>Slowest</dt><dd>${ok.length ? `${Math.max(...ok)} ms` : '–'}</dd></div>
      </dl>
    </section>`
}

function monitorPanel(m: PingMonitor, state: TargetState | null): string {
  const rows: [string, string][] = [
    ['URL', `<a href="${esc(m.url)}" rel="noreferrer">${esc(m.url)}</a>`],
    ['Expected status', String(m.expectedStatus)],
  ]
  if (m.contentMatch) rows.push(['Body contains', `<code>${esc(m.contentMatch)}</code>`])
  if (m.jsonPath) rows.push(['JSON check', `<code>${esc(m.jsonPath)}</code>${m.jsonExpect ? ` is <code>${esc(m.jsonExpect)}</code>` : ' exists'}`])
  if (m.maxLatencyMs) rows.push(['Degraded above', `${m.maxLatencyMs} ms`])
  if (m.checkSsl) {
    const ssl = state?.ssl
    rows.push(['TLS certificate', ssl?.expiresAt
      ? `Valid until ${timeTag(ssl.expiresAt, 'date')}${ssl.error ? ` <span class="faint">(last lookup failed)</span>` : ''}`
      : ssl?.error ? `Unknown: ${esc(ssl.error)}` : 'Not checked yet'])
  }
  if (!m.enabled) rows.push(['Checks', 'Paused'])
  return `
    <section class="panel" aria-labelledby="mon-h">
      <div class="panel-head">
        <h2 id="mon-h" class="panel-title">Monitor</h2>
        <a class="small" href="/admin#monitor-${esc(m.id)}">Edit monitor</a>
      </div>
      <table class="kv">${rows.map(([k, v]) => `<tr><th scope="row">${k}</th><td>${v}</td></tr>`).join('')}</table>
    </section>`
}

// ─── Charts ───────────────────────────────────────────────────────

function barStrip(bars: DayBar[], size: 'compact' | 'full'): string {
  const tracked = bars.filter((b) => b.trackedMs > 0)
  const total = tracked.reduce((a, b) => a + b.trackedMs, 0)
  const down = tracked.reduce((a, b) => a + b.downMs, 0)
  const bad = tracked.filter((b) => b.downMs || b.degradedMs).length
  const label = tracked.length
    ? `${bars.length} days: ${formatPct((1 - down / total) * 100)} up${bad ? `, ${bad} ${bad === 1 ? 'day' : 'days'} with incidents` : ''}`
    : 'No history yet'
  return `<div class="bars ${size}" role="img" aria-label="${label}">${bars.map((b) => {
    const cls = !b.trackedMs ? 'none' : b.downMs ? 'down' : b.degradedMs ? 'degraded' : 'up'
    const tip = !b.trackedMs
      ? `${b.date}: no data`
      : `${b.date}: ${formatPct((1 - b.downMs / b.trackedMs) * 100)} up${b.downMs ? `, down ${formatDuration(b.downMs)}` : ''}${b.degradedMs ? `, degraded ${formatDuration(b.degradedMs)}` : ''}`
    return `<span class="bar ${cls}" title="${tip}"></span>`
  }).join('')}</div>`
}

/** Line per run of successful checks; failed checks break the line and get a red mark */
function sparkline(points: { ms: number; failed: boolean }[], limitMs?: number): string {
  if (points.length < 2) return '<p class="faint small chart-empty">Needs a few more checks to draw a chart.</p>'
  const w = 600
  const h = 72
  const okMax = Math.max(...points.filter((p) => !p.failed).map((p) => p.ms), 1)
  const max = Math.max(okMax, limitMs ?? 0)
  const x = (i: number) => ((i / (points.length - 1)) * w).toFixed(1)
  const y = (ms: number) => (h - 4 - (ms / max) * (h - 8)).toFixed(1)
  const runs: string[][] = [[]]
  points.forEach((p, i) => p.failed ? runs.push([]) : runs.at(-1)!.push(`${x(i)},${y(p.ms)}`))
  const lines = runs.map((r) => r.length > 1 ? `<polyline points="${r.join(' ')}"/>` : r.length ? `<circle cx="${r[0].split(',')[0]}" cy="${r[0].split(',')[1]}" r="1.5"/>` : '').join('')
  const fails = points.map((p, i) => p.failed ? `<line x1="${x(i)}" x2="${x(i)}" y1="0" y2="${h}" class="fail"/>` : '').join('')
  const limit = limitMs ? `<line x1="0" x2="${w}" y1="${y(limitMs)}" y2="${y(limitMs)}" class="limit"/>` : ''
  const failed = points.filter((p) => p.failed).length
  const label = `Response time over the last ${points.length} checks, up to ${okMax} ms${failed ? `, ${failed} failed` : ''}${limitMs ? `, limit ${limitMs} ms` : ''}`
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="${label}">${limit}${fails}${lines}</svg>`
}

// ─── Payload sections ─────────────────────────────────────────────

const SECTION_LABELS: Record<string, string> = {
  app: 'Application',
  server: 'Server',
  database: 'Database',
  timezone: 'Timezone',
  config: 'Configuration',
}

const FIELD_LABELS: Record<string, string> = {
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
  emailProvider: 'Email provider',
  detectedTimezoneName: 'Server TZ',
  factoryTimezoneName: 'Factory TZ',
}

/** Any object in the payload becomes a titled table, known ones first */
function renderSections(payload: HeartbeatPayload): string {
  const knownOrder = Object.keys(SECTION_LABELS)
  const keys = [
    ...knownOrder.filter((k) => k in payload),
    ...Object.keys(payload).filter((k) => !knownOrder.includes(k) && k !== 'timestamp'),
  ]
  return keys.map((key) => {
    const value = payload[key]
    if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
    const rows = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== null && v !== undefined)
      .map(([k, v]) => `<tr><th scope="row">${esc(FIELD_LABELS[k] || titleCase(k))}</th><td>${renderValue(k, v)}</td></tr>`)
      .join('')
    if (!rows) return ''
    return `
      <section class="panel">
        <h2 class="panel-title">${esc(SECTION_LABELS[key] || titleCase(key))}</h2>
        <table class="kv">${rows}</table>
      </section>`
  }).join('')
}

function renderValue(key: string, value: unknown): string {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (key === 'status') {
    const v = String(value)
    if (v === 'ok') return statusTag('up').replace('>Up<', '>ok<')
    if (v === 'error') return statusTag('down').replace('>Down<', '>error<')
    return esc(v)
  }
  if (key === 'version') return `<code>v${esc(String(value))}</code>`
  if (key === 'revision') return `<code>${esc(String(value).slice(0, 7))}</code>`
  if (key.endsWith('Ms') && typeof value === 'number') return `${value} ms`
  if ((key.endsWith('Timestamp') || key.endsWith('At')) && typeof value === 'string') return timeTag(value)
  if (typeof value === 'number') return `<span class="num">${value}</span>`
  if (typeof value === 'string') return /version|revision|ip$|path|url|host|id$/i.test(key) ? `<code>${esc(value)}</code>` : esc(value)
  return `<code>${esc(JSON.stringify(value))}</code>`
}

// ─── Admin ────────────────────────────────────────────────────────

export function adminPage(env: Env, channels: string[], sched: SchedulerStatus): Response {
  const now = Date.now()
  const lastRun = sched.lastRun
    ? `Last automatic round ${now - sched.lastRun < 60_000 ? 'just now' : `${formatDuration(now - sched.lastRun)} ago`}${sched.nextAlarm ? `, next in ${formatDuration(Math.max(0, sched.nextAlarm - now)).replace('under a minute', 'less than a minute')}` : ''}.`
    : 'No automatic round has run yet; the first starts within a minute.'
  const lastRunLate = !sched.lastRun || now - sched.lastRun > 15 * 60_000
  const body = `
    <div class="summary">
      <div class="title-row">
        <h1>Admin</h1>
        <form method="post" action="/admin/logout"><button class="btn btn-quiet btn-sm" type="submit">Sign out</button></form>
      </div>
      <p class="muted">Monitors, heartbeat tokens and alerting.</p>
    </div>
    <nav class="tabs" aria-label="Admin sections">
      <a href="#monitors">Monitors</a><a href="#heartbeats">Heartbeats</a><a href="#alerts">Alerts</a>
    </nav>

    <section class="panel tab-panel" id="monitors" aria-labelledby="monitors-h">
      <div class="panel-head">
        <h2 id="monitors-h" class="panel-title">Ping monitors</h2>
        <button class="btn btn-quiet btn-sm" type="button" id="run-checks">Run checks now</button>
      </div>
      <p class="muted small" id="monitor-home">The worker requests each URL every 5 minutes. A monitor counts as down after ${esc(env.CONFIRM_CHECKS || '2')} failed checks in a row. Private ones show only when you are signed in. <span class="${lastRunLate && sched.lastRun ? 'late' : ''}">${lastRun}</span></p>
      <details class="disclosure" id="monitor-details">
        <summary><span id="monitor-form-title">Add a monitor</span><span class="faint small">Status code, text, JSON, response time and TLS checks</span></summary>
        <form id="monitor-form" class="form" novalidate>
          <div class="fields">
            <label class="field"><span>Name</span><input name="name" required autocomplete="off" placeholder="marketing-site…" spellcheck="false"></label>
            <label class="field wide"><span>URL</span><input name="url" type="url" inputmode="url" required autocomplete="off" placeholder="https://example.com/health…" spellcheck="false"></label>
            <label class="field"><span>Expected status</span><input name="expectedStatus" type="number" inputmode="numeric" min="100" max="599" value="200"></label>
            <label class="field wide"><span>Body must contain</span><input name="contentMatch" autocomplete="off" placeholder="Optional text…" spellcheck="false"></label>
            <label class="field"><span>JSON path</span><input name="jsonPath" autocomplete="off" placeholder="db.ok…" spellcheck="false"></label>
            <label class="field"><span>Equals</span><input name="jsonExpect" autocomplete="off" placeholder="true…" spellcheck="false"></label>
            <label class="field"><span>Degraded above (ms)</span><input name="maxLatencyMs" type="number" inputmode="numeric" min="1" placeholder="Off"></label>
            <label class="check wide"><input name="checkSsl" type="checkbox" checked> <span>Warn ${esc(env.SSL_WARN_DAYS || '14')} days before the TLS certificate expires</span></label>
          </div>
          <div class="actions">
            <button class="btn" type="submit" id="monitor-submit">Add monitor</button>
            <button class="btn btn-quiet" type="button" id="monitor-cancel" hidden>Cancel editing</button>
          </div>
        </form>
      </details>
      <p class="form-msg" id="monitor-msg" role="status"></p>
      <div id="monitor-list" class="rows-admin"><p class="faint small">Loading monitors…</p></div>
    </section>

    <section class="panel tab-panel" id="heartbeats" aria-labelledby="apps-h">
      <h2 id="apps-h" class="panel-title">Heartbeat apps</h2>
      <p class="muted small">Apps that report in themselves. One counts as down after ${esc(env.STALE_THRESHOLD_MINUTES || '60')} minutes without a heartbeat. Private ones show only when you are signed in.</p>
      <p class="form-msg" id="app-msg" role="status"></p>
      <div id="app-list" class="rows-admin"><p class="faint small">Loading apps…</p></div>

      <h2 id="tokens-h" class="panel-title sub-title">Tokens</h2>
      <p class="muted small">Apps send a token in the <code>X-Heartbeat-Secret</code> header. A token is shown once, when it is created.</p>
      <div id="token-list" class="rows-admin"><p class="faint small">Loading tokens…</p></div>
      <form id="token-form" class="form inline-form">
        <label class="field grow"><span>Token name</span><input name="name" required autocomplete="off" placeholder="foundrypulse…" spellcheck="false"></label>
        <button class="btn" type="submit" id="token-submit">Create token</button>
      </form>
      <p class="form-msg" id="token-msg" role="status"></p>
      <div id="new-token" class="new-token" hidden>
        <p>Copy this token now. It won’t be shown again.</p>
        <div class="joined"><code id="new-token-value"></code><button class="btn" type="button" id="copy-token">Copy</button></div>
      </div>
    </section>

    <section class="panel tab-panel" id="alerts" aria-labelledby="alerts-h">
      <h2 id="alerts-h" class="panel-title">Alerts</h2>
      <p class="muted small">${channels.length
        ? `Status changes go to ${channels.map(esc).join(', ')}.`
        : 'No alert channels are set up yet. Status changes are logged here and in <code>wrangler tail</code>; Telegram and webhook channels plug into <code>src/alerts.ts</code>.'}</p>
      <div class="actions"><button class="btn btn-quiet" type="button" id="test-alert">Send a test event</button></div>
      <p class="form-msg" id="alert-msg" role="status"></p>
      <div id="alert-log"><p class="faint small">Loading events…</p></div>
    </section>`

  return page({ title: 'Admin', body, env, script: ADMIN_JS, signedIn: true, adminArea: true })
}

export function loginPage(env: Env, opts: { error?: boolean; next?: string; status?: number } = {}): Response {
  const body = `
    <div class="summary">
      <h1>Sign in</h1>
    </div>
    <section class="panel login">
      <form class="login-form" method="post" action="/admin/login">
        <input type="text" name="username" value="admin" autocomplete="username" hidden>
        <input type="hidden" name="next" id="next" value="${esc(opts.next || '')}">
        <label class="field"><span>Password</span><input name="password" type="password" autocomplete="current-password" required autofocus${opts.error ? ' aria-invalid="true" aria-describedby="login-error"' : ''}></label>
        <button class="btn" type="submit">Sign in</button>
      </form>
      ${opts.error ? '<p class="form-msg error" id="login-error" role="alert">Wrong password. Try again.</p>' : ''}
    </section>`
  const keepHash = `var n = document.getElementById('next'); if (!n.value) n.value = location.hash;`
  return page({ title: 'Sign in', body, env, script: keepHash, adminArea: true, status_code: opts.status ?? 200 })
}

// ─── Formatting ───────────────────────────────────────────────────

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function formatPct(pct: number): string {
  if (pct >= 100) return '100%'
  return `${Math.min(pct, 99.99).toFixed(2)}%`
}

export function formatDuration(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000))
  if (min < 1) return 'under a minute'
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  if (h < 24) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`
  const d = Math.floor(h / 24)
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`
}

function relTime(iso: string): string {
  const ms = Date.now() - Date.parse(iso)
  const text = ms < 60_000 ? 'just now' : `${formatDuration(ms)} ago`
  return `<time datetime="${esc(iso)}" title="${esc(utc(iso))}">${text}</time>`
}

/** UTC on the server; the client script rewrites it in the viewer's zone */
function timeTag(iso: string, style: 'datetime' | 'date' = 'datetime'): string {
  return `<time datetime="${esc(iso)}" data-local="${style}">${esc(style === 'date' ? utc(iso).slice(0, 10) : utc(iso))}</time>`
}

function utc(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
}

function titleCase(s: string): string {
  const spaced = s.replace(/([A-Z])/g, ' $1').replace(/[_-]/g, ' ').trim().toLowerCase()
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

// ─── Assets ───────────────────────────────────────────────────────

const CSS = `
@font-face { font-family: "Instrument Serif"; font-style: normal; font-weight: 400; font-display: swap; src: url("/fonts/instrument-serif-regular.woff2") format("woff2"); }
/* Local fallback scaled to Instrument Serif, so the swap doesn't shift the layout */
@font-face { font-family: "Instrument Serif Fallback"; src: local("Times New Roman"), local("Times"), local("Liberation Serif"); size-adjust: 84.8%; ascent-override: 116.7%; descent-override: 36.6%; line-gap-override: 0%; }
:root {
  color-scheme: dark;
  --bg: #0d100f; --s1: #151a18; --s2: #1d2321; --s3: #2a312e;
  --ink: #e9eeeb; --muted: #a3aea8; --faint: #8a9590;
  --up: #3fd18a; --degraded: #f2b33d; --down: #ff7a6e;
  --on-ink: #0d100f;
  --r: 10px;
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  -webkit-text-size-adjust: 100%;
}
@media (prefers-color-scheme: light) {
  :root {
    color-scheme: light;
    --bg: #f3f5f4; --s1: #ffffff; --s2: #ebefed; --s3: #d5dcd8;
    --ink: #101513; --muted: #4f5a55; --faint: #646f6a;
    --up: #0f7a4a; --degraded: #8f5a00; --down: #c0261a;
    --on-ink: #ffffff;
  }
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; font-size: 0.9375rem; background: var(--bg); color: var(--ink); min-height: 100dvh; display: flex; flex-direction: column; }
main { flex: 1; padding-block: 2rem 3rem; }
h1, h2, h3, p { margin: 0; }
h1 { font: 400 2.5rem/1.1 "Instrument Serif", "Instrument Serif Fallback", ui-serif, Georgia, serif; letter-spacing: -0.005em; text-wrap: balance; }
h3 { font-size: 1rem; font-weight: 600; }
p { text-wrap: pretty; }
a { color: inherit; text-decoration-color: color-mix(in oklab, currentColor 40%, transparent); text-underline-offset: 3px; }
a:hover { text-decoration-color: currentColor; }
:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; border-radius: 4px; }
code { font: 0.8125rem/1.4 ui-monospace, "SF Mono", Menlo, Consolas, monospace; background: var(--s2); padding: 0.1rem 0.35rem; border-radius: 5px; overflow-wrap: anywhere; }
.num, .pct, .figure dd, time { font-variant-numeric: tabular-nums; }
.wrap { width: 100%; max-width: 68rem; margin-inline: auto; padding-inline: 1.5rem; }
.muted { color: var(--muted); }
.faint { color: var(--faint); }
.small { font-size: 0.8125rem; }
.skip { position: absolute; left: -999px; top: 0.5rem; background: var(--ink); color: var(--on-ink); padding: 0.5rem 0.75rem; border-radius: 6px; z-index: 10; }
.skip:focus { left: 0.5rem; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

.top-row { display: flex; align-items: center; justify-content: space-between; gap: 1rem; min-height: 3.5rem; }
.brand { display: flex; align-items: center; gap: 0.625rem; font-weight: 600; text-decoration: none; min-width: 0; }
.brand span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.logo { width: 1.625rem; height: auto; flex: none; filter: invert(1); }
@media (prefers-color-scheme: light) { .logo { filter: none; } }

.summary { margin-bottom: 1.75rem; display: grid; gap: 0.5rem; }
.summary .muted { max-width: 46rem; }
.summary.down h1 { color: var(--down); }
.summary.degraded h1 { color: var(--degraded); }

.panel { background: var(--s1); border-radius: var(--r); padding: 1.25rem; margin-bottom: 1rem; min-width: 0; }
.panel-head { display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; margin-bottom: 0.875rem; flex-wrap: wrap; }
.panel-title { font-size: 0.9375rem; font-weight: 600; }
.panel > .panel-title { margin-bottom: 0.875rem; }
.panel > .sub-title { margin-top: 2rem; padding-top: 1.25rem; border-top: 1px solid var(--s2); }
.panel > .muted.small { margin: -0.375rem 0 1rem; max-width: 46rem; }
.late { color: var(--down); }
.title-row { display: flex; justify-content: space-between; align-items: center; gap: 1rem; }
.login { max-width: 26rem; }
.login-form { display: flex; flex-wrap: wrap; align-items: end; gap: 0.75rem; }
.login-form .field { flex: 1 1 12rem; }
.login .form-msg { margin-bottom: 0; }
.empty-panel { display: grid; gap: 1rem; }

.tag { display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.8125rem; font-weight: 600; white-space: nowrap; }
.tag.up { color: var(--up); } .tag.degraded { color: var(--degraded); } .tag.down { color: var(--down); }
.dot { width: 0.5rem; height: 0.5rem; border-radius: 50%; background: currentColor; flex: none; }
.dot.up { background: var(--up); } .dot.degraded { background: var(--degraded); } .dot.down { background: var(--down); }
.dot.test { background: var(--faint); }

.rows { list-style: none; margin: 0 -0.75rem; padding: 0; }
.row { position: relative; display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 0.25rem 1.5rem; padding: 0.75rem; border-radius: 8px; }
.row + .row::before { content: ""; position: absolute; top: 0; left: 0.75rem; right: 0.75rem; border-top: 1px solid var(--s2); }
.row:hover { background: var(--s2); }
.row:hover::before, .row:hover + .row::before { display: none; }
.row-main { display: flex; align-items: baseline; gap: 0.75rem; min-width: 0; }
.row-main .tag { width: 5.75rem; }
.row-text { display: grid; min-width: 0; }
.row-name { font-weight: 600; text-decoration: none; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.note-tag { display: inline-block; padding: 0 0.375rem; border-radius: 4px; background: var(--s2); color: var(--muted); font-size: 0.75rem; }
.stretch::after { content: ""; position: absolute; inset: 0; border-radius: 8px; }
.stretch:focus-visible { outline: none; }
.stretch:focus-visible::after { outline: 2px solid var(--ink); outline-offset: -2px; }
.row-kind { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-reason { grid-column: 1; padding-left: 6.5rem; font-size: 0.875rem; }
.row-meta { grid-column: 2; grid-row: 1 / span 2; display: flex; align-items: center; gap: 1rem; }
.pct { width: 4.25rem; text-align: right; font-size: 0.875rem; }
.seen { width: 6.5rem; text-align: right; white-space: nowrap; }

.bars { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 2px; }
.bars.compact { width: 9.5rem; height: 1.25rem; }
.bars.full { height: 2.5rem; gap: 3px; }
.bar { border-radius: 2px; background: var(--up); }
.bar.none { background: var(--s3); }
.bar.degraded { background: var(--degraded); }
.bar.down { background: var(--down); }

.events { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.875rem; }
.event { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 0.125rem 0.75rem; align-items: baseline; }
.event > time { color: var(--faint); font-size: 0.8125rem; white-space: nowrap; }
.event .dot { transform: translateY(-1px); }

.crumbs { margin-bottom: 1rem; font-size: 0.875rem; }
.crumbs a { color: var(--muted); }
.app-head { display: flex; align-items: baseline; gap: 1rem; flex-wrap: wrap; }
.app-head h1 { overflow-wrap: anywhere; }
.app-head .tag { font-size: 0.9375rem; }
.app-host { margin-top: 0.25rem; font-size: 0.875rem; color: var(--muted); }
.lead { margin: 0.5rem 0 1.75rem; font-size: 1rem; max-width: 46rem; }
.grid-2 { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0 1rem; }
@media (min-width: 52rem) { .grid-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); } .sections { align-items: start; } }
.figures { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1rem; margin: 1rem 0 0; }
.figure { margin: 0; }
.figure dt { color: var(--muted); font-size: 0.8125rem; }
.figure dd { margin: 0.125rem 0 0; font-size: 1.25rem; font-weight: 600; }
.spark { display: block; width: 100%; height: 4.5rem; overflow: visible; }
.spark polyline { fill: none; stroke: var(--ink); stroke-width: 1.5; vector-effect: non-scaling-stroke; stroke-linejoin: round; }
.spark .fail { stroke: var(--down); stroke-width: 2; vector-effect: non-scaling-stroke; }
.spark circle { fill: var(--ink); }
.spark .limit { stroke: var(--faint); stroke-width: 1; stroke-dasharray: 4 4; vector-effect: non-scaling-stroke; }
.strip-ends { display: flex; justify-content: space-between; margin-top: 0.375rem; }
.note { margin-top: 0.75rem; }
.chart-empty { min-height: 4.5rem; display: flex; align-items: center; }

.kv { width: 100%; border-collapse: collapse; font-size: 0.875rem; }
.kv th, .kv td { text-align: left; padding: 0.5rem 0; vertical-align: baseline; }
.kv tr + tr > * { border-top: 1px solid var(--s2); }
.kv th { color: var(--muted); font-weight: 400; width: 40%; padding-right: 1rem; }
.kv td { overflow-wrap: anywhere; }
.api-links { display: flex; gap: 1.25rem; flex-wrap: wrap; color: var(--muted); }

.foot { display: flex; justify-content: space-between; gap: 1rem; flex-wrap: wrap; padding-block: 1.25rem 2rem; color: var(--faint); font-size: 0.8125rem; }
.foot a { color: var(--muted); }
.build { font: 0.75rem/1.5 ui-monospace, "SF Mono", Menlo, monospace; }

.btn { display: inline-flex; align-items: center; justify-content: center; min-height: 2.25rem; padding: 0.4rem 0.95rem; border: 0; border-radius: 8px; background: var(--ink); color: var(--on-ink); font: inherit; font-weight: 600; font-size: 0.875rem; text-decoration: none; cursor: pointer; touch-action: manipulation; transition: opacity 0.15s; }
.btn:hover { opacity: 0.88; }
.btn:disabled { opacity: 0.5; cursor: default; }
.btn-quiet { background: var(--s2); color: var(--ink); }
.btn-quiet:hover { opacity: 1; background: var(--s3); }
.btn-danger { background: transparent; color: var(--down); }
.btn-danger:hover { opacity: 1; background: color-mix(in oklab, var(--down) 14%, transparent); }
.btn-sm { min-height: 2rem; padding: 0.25rem 0.7rem; font-size: 0.8125rem; }

.tabs { display: flex; gap: 0.25rem; margin-bottom: 1rem; overflow-x: auto; }
.tabs a { padding: 0.4rem 0.8rem; border-radius: 8px; text-decoration: none; color: var(--muted); white-space: nowrap; }
.tabs a:hover { background: var(--s1); color: var(--ink); }
.tabs a[aria-current="true"] { background: var(--s1); color: var(--ink); font-weight: 600; box-shadow: inset 0 -2px 0 var(--ink); border-radius: 8px 8px 0 0; }
.panel[id] { scroll-margin-top: 1rem; }

.form { margin-top: 1.25rem; padding-top: 1.25rem; border-top: 1px solid var(--s2); display: grid; gap: 1rem; }
.fields { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.875rem 1rem; }
@media (min-width: 40rem) { .fields { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (min-width: 60rem) { .fields { grid-template-columns: repeat(4, minmax(0, 1fr)); } .fields .wide { grid-column: span 2; } }
.field { display: grid; gap: 0.3rem; font-size: 0.8125rem; color: var(--muted); min-width: 0; }
.field input { width: 100%; min-width: 0; min-height: 2.25rem; padding: 0.4rem 0.65rem; border: 1px solid var(--s3); border-radius: 8px; background: var(--bg); color: var(--ink); font: inherit; font-size: 0.9375rem; }
.field input::placeholder { color: var(--faint); }
.field input:focus-visible { outline: 2px solid var(--ink); outline-offset: 0; border-color: transparent; }
.field input[aria-invalid="true"] { border-color: var(--down); }
.check { display: flex; align-items: center; gap: 0.5rem; font-size: 0.875rem; align-self: end; min-height: 2.25rem; cursor: pointer; }
.check input { width: 1rem; height: 1rem; accent-color: var(--ink); margin: 0; }
.inline-form { display: flex; align-items: end; gap: 0.75rem; flex-wrap: wrap; }
.grow { flex: 1 1 14rem; }
.actions { display: flex; gap: 0.5rem; flex-wrap: wrap; }
.form-msg { font-size: 0.875rem; margin: 0.5rem 0; }
.form-msg.error { color: var(--down); }
.form-msg:empty { display: none; }
.new-token { margin-top: 1rem; display: grid; gap: 0.5rem; font-size: 0.875rem; }
.joined { display: flex; align-items: stretch; border-radius: 8px; background: var(--bg); min-width: 0; }
.joined code { flex: 1; min-width: 0; padding: 0.5rem 0.75rem; background: none; user-select: all; align-self: center; }
.joined .btn { border-radius: 0 8px 8px 0; flex: none; }

.rows-admin { display: grid; }
.disclosure { margin-bottom: 0.5rem; border-radius: 8px; background: var(--s2); }
.disclosure > summary { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0 1rem; align-items: baseline; padding: 0.75rem 1rem; cursor: pointer; list-style: none; border-radius: 8px; font-weight: 600; }
.disclosure > summary::-webkit-details-marker { display: none; }
.disclosure > summary::after { content: ""; grid-column: 2; grid-row: 1 / span 2; align-self: center; width: 0.5rem; height: 0.5rem; border: solid var(--muted); border-width: 0 2px 2px 0; transform: rotate(45deg); transition: transform 0.15s; }
.disclosure[open] > summary::after { transform: rotate(-135deg); }
.disclosure > summary .small { font-weight: 400; }
.disclosure .form { margin: 0; padding: 0.25rem 1rem 1rem; border: 0; }
.disclosure .field input { background: var(--s1); }
.warn { display: flex; gap: 0.6rem; align-items: baseline; padding: 0.25rem 0 0.5rem; }
.admin-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0.25rem 1rem; align-items: center; padding: 0.75rem 0; }
.admin-row + .admin-row { border-top: 1px solid var(--s2); }
.admin-row:target { background: var(--s2); margin-inline: -0.75rem; padding-inline: 0.75rem; border-radius: 8px; }
.admin-row .name { font-weight: 600; display: flex; gap: 0.6rem; align-items: baseline; flex-wrap: wrap; }
.admin-row .name .dot { align-self: center; }
.dot.none { background: var(--s3); }
.rows-admin > .disclosure { margin: 0 0 0.75rem; }
.admin-row .meta { color: var(--muted); font-size: 0.8125rem; overflow-wrap: anywhere; }
.admin-row .row-actions { grid-column: 2; grid-row: 1 / span 3; display: flex; gap: 0.25rem; flex-wrap: wrap; justify-content: end; }
.admin-row.editing { box-shadow: inset 3px 0 0 var(--ink); padding-left: 0.75rem; }
.paused { color: var(--faint); font-size: 0.8125rem; font-weight: 400; }

@media (max-width: 47.99rem) {
  .wrap { padding-inline: 1rem; }
  main { padding-top: 1.25rem; }
  h1 { font-size: 2rem; }
  .row-main { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: baseline; gap: 0 0.625rem; }
  .row-main .tag { width: auto; }
  .row-reason { padding-left: 0; grid-column: 1 / -1; }
  .row-meta { display: contents; }
  .row-meta .pct { grid-column: 2; grid-row: 1; align-self: start; width: auto; }
  .bars.compact { grid-column: 1 / -1; width: 100%; height: 1rem; margin-top: 0.375rem; }
  .seen { display: none; }
  .event { grid-template-columns: auto minmax(0, 1fr); }
  .event > time { grid-column: 2; }
  .admin-row { grid-template-columns: minmax(0, 1fr); }
  .admin-row .row-actions { grid-column: 1; grid-row: auto; justify-content: start; }
}
@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
`

const CLIENT_JS = `
// Compact local time: "09:25" today, "24 Oct, 09:25" this year, full date otherwise
window.when = function (iso, dateOnly) {
  var date = new Date(iso), now = new Date();
  var o = dateOnly ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' };
  if (!dateOnly && date.toDateString() === now.toDateString()) o = { hour: '2-digit', minute: '2-digit' };
  if (date.getFullYear() !== now.getFullYear()) o.year = 'numeric';
  return new Intl.DateTimeFormat(undefined, o).format(date);
};
document.querySelectorAll('time[data-local]').forEach(function (el) {
  var date = new Date(el.getAttribute('datetime'));
  if (isNaN(date)) return;
  el.title = el.textContent;
  el.textContent = window.when(date, el.dataset.local === 'date');
});
`

const LIVE_JS = `
(function () {
  var loaded = Date.now();
  var lastInput = 0;
  ['keydown', 'pointerdown', 'scroll'].forEach(function (t) { addEventListener(t, function () { lastInput = Date.now(); }, { passive: true }); });
  function maybeReload() {
    var busy = document.activeElement && document.activeElement !== document.body;
    if (!document.hidden && !busy && Date.now() - loaded > 60000 && Date.now() - lastInput > 30000) location.reload();
  }
  setInterval(maybeReload, 15000);
  document.addEventListener('visibilitychange', maybeReload);
})();
`

const ADMIN_JS = `
(function () {
  function $(id) { return document.getElementById(id); }
  function esc(s) { var d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }
  function api(method, path, body) {
    var opts = { method: method, headers: {} };
    if (body) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401) { location.reload(); throw new Error('Logged out'); }
        if (!res.ok) throw new Error(data.error || ('Request failed (' + res.status + ')'));
        return data;
      });
    });
  }
  function setMsg(el, text, isError) { el.textContent = text || ''; el.className = 'form-msg' + (isError ? ' error' : ''); }
  function failTo(id) { return function (err) { setMsg($(id), err.message + '. Try again.', true); }; }
  var LABELS = { up: 'Up', degraded: 'Degraded', down: 'Down' };
  function statusDot(s) { return '<span class="dot ' + (s || 'none') + '" aria-hidden="true"></span><span class="sr">' + (LABELS[s] || 'Not checked yet') + ': </span>'; }
  function host(url) { try { return new URL(url).host; } catch (e) { return url; } }
  // Private apps and monitors show only to signed-in viewers
  function setPrivate(btn, id, name, makePrivate, msgId, reload) {
    btn.disabled = true;
    return api('PUT', '/admin/api/visibility/' + id, { private: makePrivate })
      .then(function () { setMsg($(msgId), (makePrivate ? 'Hid ' + name + ' from the public page.' : 'Showing ' + name + ' on the public page.')); return reload(); })
      .catch(function (err) { btn.disabled = false; failTo(msgId)(err); });
  }
  function visibilityButton(x, name) {
    return '<button class="btn btn-quiet btn-sm" data-act="visibility" data-id="' + esc(x.id) + '" aria-label="' + (x.private ? 'Show ' : 'Hide ') + name + (x.private ? ' on' : ' from') + ' the public page">' + (x.private ? 'Make public' : 'Make private') + '</button>';
  }

  // ── Tabs: one section at a time, chosen by the URL hash ──
  var panels = document.querySelectorAll('.tab-panel');
  function showTab() {
    var hash = location.hash.slice(1);
    var active = /^monitor-/.test(hash) ? 'monitors' : hash === 'tokens' ? 'heartbeats' : hash;
    if (!document.getElementById(active) || !$(active).classList.contains('tab-panel')) active = 'monitors';
    panels.forEach(function (p) { p.hidden = p.id !== active; });
    document.querySelectorAll('.tabs a').forEach(function (a) { a.setAttribute('aria-current', String(a.getAttribute('href') === '#' + active)); });
  }
  window.addEventListener('hashchange', showTab);
  showTab();

  // ── Monitors ──
  var monitors = [];
  var editing = null;
  var form = $('monitor-form');
  var details = $('monitor-details');
  var formHome = $('monitor-home');

  function rules(m) {
    var r = ['expects ' + m.expectedStatus];
    if (m.contentMatch) r.push('body contains “' + esc(m.contentMatch) + '”');
    if (m.jsonPath) r.push(esc(m.jsonPath) + (m.jsonExpect ? ' = ' + esc(m.jsonExpect) : ' exists'));
    if (m.maxLatencyMs) r.push('degraded above ' + m.maxLatencyMs + ' ms');
    if (m.checkSsl) r.push('TLS expiry');
    return r.join(', ');
  }

  // The add/edit form sits above the list, or right under the monitor being edited
  function renderMonitors() {
    var list = $('monitor-list');
    formHome.after(details);
    if (!monitors.length) { list.innerHTML = '<p class="faint small">No monitors yet. Add the first one above.</p>'; return; }
    list.innerHTML = monitors.map(function (m) {
      var n = esc(m.name);
      return '<div class="admin-row' + (editing === m.id ? ' editing' : '') + '" id="monitor-' + esc(m.id) + '">'
        + '<div class="name">' + statusDot(m.status) + '<a href="/' + esc(m.id) + '">' + n + '</a>'
        + (m.enabled ? '' : '<span class="note-tag">paused</span>') + (m.private ? '<span class="note-tag">private</span>' : '') + '</div>'
        + '<div class="meta">' + esc(host(m.url)) + ', ' + rules(m) + '</div>'
        + '<div class="row-actions">'
        + '<button class="btn btn-quiet btn-sm" data-act="edit" data-id="' + esc(m.id) + '" aria-label="Edit ' + n + '">Edit</button>'
        + '<button class="btn btn-quiet btn-sm" data-act="toggle" data-id="' + esc(m.id) + '" aria-label="' + (m.enabled ? 'Pause ' : 'Resume ') + n + '">' + (m.enabled ? 'Pause' : 'Resume') + '</button>'
        + visibilityButton(m, n)
        + '<button class="btn btn-danger btn-sm" data-act="delete" data-id="' + esc(m.id) + '" aria-label="Delete ' + n + '">Delete</button>'
        + '</div></div>';
    }).join('');
    var row = editing && $('monitor-' + editing);
    if (row) row.after(details);
  }

  function loadMonitors() {
    return api('GET', '/admin/api/monitors').then(function (d) { monitors = d.monitors || []; renderMonitors(); })
      .catch(failTo('monitor-msg'));
  }

  function resetForm() {
    editing = null;
    form.reset();
    form.elements.expectedStatus.value = '200';
    $('monitor-form-title').textContent = 'Add a monitor';
    $('monitor-submit').textContent = 'Add monitor';
    $('monitor-cancel').hidden = true;
    if (/^#monitor-/.test(location.hash)) history.replaceState(null, '', '#monitors');
    renderMonitors();
  }

  function startEdit(m) {
    editing = m.id;
    ['name', 'url', 'expectedStatus', 'maxLatencyMs', 'contentMatch', 'jsonPath', 'jsonExpect'].forEach(function (k) {
      form.elements[k].value = m[k] == null ? '' : m[k];
    });
    form.elements.checkSsl.checked = !!m.checkSsl;
    $('monitor-form-title').textContent = 'Edit ' + m.name;
    $('monitor-submit').textContent = 'Save changes';
    $('monitor-cancel').hidden = false;
    setMsg($('monitor-msg'), '');
    history.replaceState(null, '', '#monitor-' + m.id);
    details.open = true;
    renderMonitors();
    var reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    details.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'nearest' });
    form.elements.url.focus({ preventScroll: true });
  }

  $('monitor-list').addEventListener('click', function (e) {
    var btn = e.target.closest('button[data-act]');
    if (!btn) return;
    var m = monitors.find(function (x) { return x.id === btn.dataset.id; });
    if (!m) return;
    setMsg($('monitor-msg'), '');
    if (btn.dataset.act === 'edit') startEdit(m);
    if (btn.dataset.act === 'visibility') setPrivate(btn, m.id, m.name, !m.private, 'monitor-msg', loadMonitors);
    if (btn.dataset.act === 'toggle') {
      btn.disabled = true;
      api('PUT', '/admin/api/monitors/' + m.id, { enabled: !m.enabled })
        .then(function () { setMsg($('monitor-msg'), (m.enabled ? 'Paused ' : 'Resumed ') + m.name + '.'); return loadMonitors(); })
        .catch(function (err) { btn.disabled = false; failTo('monitor-msg')(err); });
    }
    if (btn.dataset.act === 'delete' && confirm('Delete monitor “' + m.name + '”? Its history and incidents go too.')) {
      btn.disabled = true;
      api('DELETE', '/admin/api/monitors/' + m.id)
        .then(function () { if (editing === m.id) resetForm(); setMsg($('monitor-msg'), 'Deleted ' + m.name + '.'); return loadMonitors(); })
        .catch(function (err) { btn.disabled = false; failTo('monitor-msg')(err); });
    }
  });

  $('monitor-cancel').addEventListener('click', function () { resetForm(); details.open = false; });

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var f = form.elements;
    var msg = $('monitor-msg');
    var invalid = [f.name, f.url].filter(function (el) { el.setAttribute('aria-invalid', String(!el.checkValidity())); return !el.checkValidity(); });
    if (invalid.length) { setMsg(msg, invalid[0] === f.url ? 'Enter a full URL, starting with https://' : 'Give the monitor a name.', true); invalid[0].focus(); return; }
    var body = {
      name: f.name.value.trim(),
      url: f.url.value.trim(),
      expectedStatus: parseInt(f.expectedStatus.value, 10) || 200,
      maxLatencyMs: parseInt(f.maxLatencyMs.value, 10) || 0,
      contentMatch: f.contentMatch.value.trim(),
      jsonPath: f.jsonPath.value.trim(),
      jsonExpect: f.jsonExpect.value.trim(),
      checkSsl: f.checkSsl.checked
    };
    var btn = $('monitor-submit');
    var label = btn.textContent;
    btn.disabled = true; btn.textContent = 'Saving…';
    var req = editing ? api('PUT', '/admin/api/monitors/' + editing, body) : api('POST', '/admin/api/monitors', body);
    req.then(function (m) {
      var wasEditing = editing;
      resetForm();
      details.open = false;
      setMsg(msg, wasEditing ? 'Saved ' + m.name + '.' : 'Added ' + m.name + '. Its first check runs within 5 minutes.');
      return loadMonitors();
    }).catch(failTo('monitor-msg'))
      .finally(function () { btn.disabled = false; if (btn.textContent === 'Saving…') btn.textContent = label; });
  });

  $('run-checks').addEventListener('click', function () {
    var btn = this;
    btn.disabled = true; btn.textContent = 'Checking…';
    api('POST', '/admin/api/run-checks').then(function (r) {
      setMsg($('monitor-msg'), 'Checked ' + r.monitors + (r.monitors === 1 ? ' monitor' : ' monitors') + ' and ' + r.apps + (r.apps === 1 ? ' app' : ' apps') + '; ' + r.changes + (r.changes === 1 ? ' status change.' : ' status changes.'));
      return loadAlerts();
    }).catch(failTo('monitor-msg'))
      .finally(function () { btn.disabled = false; btn.textContent = 'Run checks now'; });
  });

  // ── Heartbeat apps ──
  var apps = [];
  function loadApps() {
    return api('GET', '/admin/api/apps').then(function (d) {
      apps = d.apps || [];
      $('app-list').innerHTML = apps.length ? apps.map(function (a) {
        var n = esc(a.id);
        return '<div class="admin-row"><div class="name">' + statusDot(a.status) + '<a href="/' + n + '">' + n + '</a>'
          + (a.private ? '<span class="note-tag">private</span>' : '') + '</div>'
          + '<div class="meta">' + (a.receivedAt ? 'Last heartbeat ' + window.when(a.receivedAt) : 'No heartbeat yet') + '</div>'
          + '<div class="row-actions">' + visibilityButton(a, n) + '</div></div>';
      }).join('') : '<p class="faint small">No app has sent a heartbeat yet.</p>';
    }).catch(failTo('app-msg'));
  }

  $('app-list').addEventListener('click', function (e) {
    var btn = e.target.closest('button[data-act="visibility"]');
    var a = btn && apps.find(function (x) { return x.id === btn.dataset.id; });
    if (a) setPrivate(btn, a.id, a.id, !a.private, 'app-msg', loadApps);
  });

  // ── Tokens ──
  function loadTokens() {
    return api('GET', '/admin/api/tokens').then(function (d) {
      var tokens = d.tokens || [];
      $('token-list').innerHTML = tokens.length ? tokens.map(function (t) {
        return '<div class="admin-row"><div class="name">' + esc(t.name) + '</div>'
          + '<div class="meta"><code>' + esc(t.prefix) + '</code> created ' + window.when(t.createdAt, true) + '</div>'
          + '<div class="row-actions"><button class="btn btn-danger btn-sm" data-id="' + esc(t.id) + '" data-name="' + esc(t.name) + '" aria-label="Delete token ' + esc(t.name) + '">Delete</button></div></div>';
      }).join('') : '<p class="warn"><span class="dot down" aria-hidden="true"></span>No tokens yet, so any heartbeat is accepted. Create one to lock the API down.</p>';
    }).catch(failTo('token-msg'));
  }

  $('token-list').addEventListener('click', function (e) {
    var btn = e.target.closest('button[data-id]');
    if (!btn || !confirm('Delete token “' + btn.dataset.name + '”? Apps using it will be rejected.')) return;
    btn.disabled = true;
    api('DELETE', '/admin/api/tokens/' + encodeURIComponent(btn.dataset.id))
      .then(function () { $('new-token').hidden = true; setMsg($('token-msg'), 'Deleted ' + btn.dataset.name + '.'); return loadTokens(); })
      .catch(function (err) { btn.disabled = false; failTo('token-msg')(err); });
  });

  $('token-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var input = e.target.elements.name;
    if (!input.value.trim()) { input.focus(); return; }
    var btn = $('token-submit');
    btn.disabled = true; btn.textContent = 'Creating…';
    api('POST', '/admin/api/tokens', { name: input.value.trim() }).then(function (d) {
      $('new-token-value').textContent = d.token;
      $('new-token').hidden = false;
      setMsg($('token-msg'), '');
      input.value = '';
      return loadTokens();
    }).catch(failTo('token-msg'))
      .finally(function () { btn.disabled = false; btn.textContent = 'Create token'; });
  });

  $('copy-token').addEventListener('click', function () {
    var btn = this;
    navigator.clipboard.writeText($('new-token-value').textContent).then(function () {
      btn.textContent = 'Copied';
      setTimeout(function () { btn.textContent = 'Copy'; }, 2000);
    }).catch(function () { setMsg($('token-msg'), 'Copy failed. Select the token and copy it by hand.', true); });
  });

  // ── Alerts ──
  function loadAlerts() {
    return api('GET', '/admin/api/alerts').then(function (d) {
      var log = (d.log || []).slice(0, 20);
      $('alert-log').innerHTML = log.length ? '<ul class="events">' + log.map(function (a) {
        var what = a.kind === 'test' ? 'Test event' : esc(a.target.id) + (a.kind === 'recovered' ? ' recovered' : ' went ' + a.status);
        var sent = a.delivered.length ? a.delivered.map(function (x) { return esc(x.channel) + (x.ok ? ' delivered' : ' failed: ' + esc(x.error)); }).join(', ') : 'Logged only';
        return '<li class="event"><span class="dot ' + (a.kind === 'test' ? 'test' : a.status) + '" aria-hidden="true"></span>'
          + '<div><p>' + what + '</p><p class="faint small">' + (a.reason ? esc(a.reason) + '. ' : '') + sent + '</p></div>'
          + '<time datetime="' + esc(a.at) + '">' + window.when(a.at) + '</time></li>';
      }).join('') + '</ul>' : '<p class="faint small">No events yet.</p>';
    }).catch(failTo('alert-msg'));
  }

  $('test-alert').addEventListener('click', function () {
    var btn = this;
    btn.disabled = true;
    api('POST', '/admin/api/alerts/test')
      .then(function () { setMsg($('alert-msg'), 'Test event sent.'); return loadAlerts(); })
      .catch(failTo('alert-msg'))
      .finally(function () { btn.disabled = false; });
  });

  loadMonitors().then(function () {
    var target = location.hash.match(/^#monitor-(.+)$/);
    var m = target && monitors.find(function (x) { return x.id === target[1]; });
    if (m) startEdit(m);
  });
  loadApps();
  loadTokens();
  loadAlerts();
})();
`
