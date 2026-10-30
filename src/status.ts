/**
 * Health evaluation, ping checks, confirmed state and uptime maths.
 */

import type { AlertEvent } from './alerts'
import { alertKind } from './alerts'
import type { AppData, Env, Health, Incident, PingMonitor, PingResult, StoredHeartbeat, TargetState } from './types'

const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
/** Three missed 5-minute cron runs */
const CHECK_STALE_MINUTES = 15
const INCIDENT_RETENTION_DAYS = 90

export const kvKeys = {
  app: (app: string) => `heartbeat:${app}`,
  authFailure: (app: string) => `heartbeat:${app}:auth-failure`,
  state: (id: string) => `state:${id}`,
  token: (token: string) => `token:${token}`,
  tokenIndex: 'tokens:index',
  monitorIndex: 'monitors:index',
  /** Ids of apps and monitors shown only to a signed-in viewer */
  privateIds: 'config:private',
}

export function int(value: string | undefined, fallback: number): number {
  const n = parseInt(value || '', 10)
  return Number.isFinite(n) ? n : fallback
}

// ─── Evaluation ───────────────────────────────────────────────────

export interface Observed {
  status: Health
  reason?: string
}

export function pingOf(stored: StoredHeartbeat): PingResult | undefined {
  const monitor = (stored.payload as Record<string, any>).monitor
  return monitor?.type === 'ping' ? monitor : undefined
}

/** Current health of an app or monitor from its latest record */
export function evaluate(stored: StoredHeartbeat, env: Env, opts: { paused?: boolean } = {}, now = Date.now()): Observed {
  const ping = pingOf(stored)
  if (ping) {
    // An old result means the checks themselves stopped, so it can't count as up
    if (!opts.paused && now - Date.parse(stored.receivedAt) > CHECK_STALE_MINUTES * 60_000) {
      return { status: 'down', reason: `No check in the last ${CHECK_STALE_MINUTES} min; scheduled checks may not be running` }
    }
    if (ping.status === 'healthy') return { status: 'up' }
    return { status: ping.status === 'degraded' ? 'degraded' : 'down', reason: ping.error }
  }

  const staleMinutes = int(env.STALE_THRESHOLD_MINUTES, 60)
  const age = now - new Date(stored.receivedAt).getTime()
  if (age > staleMinutes * 60_000) {
    // Stable text: a changing reason would rewrite the state on every cron run
    return { status: 'down', reason: `No heartbeat in the last ${staleMinutes} min` }
  }
  if ((stored.payload as Record<string, any>).database?.status === 'error') {
    return { status: 'down', reason: 'Database reports an error' }
  }
  return { status: 'up' }
}

// ─── Ping checks ──────────────────────────────────────────────────

export async function runPing(monitor: PingMonitor, ssl: TargetState['ssl'], sslWarnDays: number): Promise<PingResult> {
  const result: PingResult = {
    type: 'ping',
    url: monitor.url,
    status: 'healthy',
    statusCode: 0,
    latencyMs: 0,
    expectedStatus: monitor.expectedStatus,
  }
  const fail = (status: 'degraded' | 'error', error: string) => {
    result.status = status
    result.error = error
    return result
  }

  let body = ''
  try {
    const start = Date.now()
    await withTimeout(15_000, async (signal) => {
      const res = await fetch(monitor.url, {
        method: 'GET',
        headers: { 'User-Agent': 'dendora-status-monitor/1.0' },
        redirect: 'follow',
        signal,
      })
      if (monitor.contentMatch || monitor.jsonPath) body = await res.text()
      else await res.body?.cancel()
      result.latencyMs = Date.now() - start
      result.statusCode = res.status
    })
  } catch (err: unknown) {
    return fail('error', err instanceof Error ? err.message : 'Fetch failed')
  }

  if (result.statusCode !== monitor.expectedStatus) {
    return fail('error', `Expected ${monitor.expectedStatus}, got ${result.statusCode}`)
  }
  if (monitor.contentMatch && !body.includes(monitor.contentMatch)) {
    return fail('error', `Text "${monitor.contentMatch}" not found in the response`)
  }
  if (monitor.jsonPath) {
    const problem = checkJson(body, monitor.jsonPath, monitor.jsonExpect)
    if (problem) return fail('error', problem)
  }
  if (monitor.maxLatencyMs && result.latencyMs > monitor.maxLatencyMs) {
    return fail('degraded', `Slow: ${result.latencyMs} ms (limit ${monitor.maxLatencyMs} ms)`)
  }
  if (ssl?.expiresAt) {
    const days = Math.floor((new Date(ssl.expiresAt).getTime() - Date.now()) / DAY_MS)
    if (days < sslWarnDays) return fail('degraded', `TLS certificate expires in ${days} days`)
  }
  return result
}

/** Returns a problem description, or undefined when the JSON matches */
export function checkJson(body: string, path: string, expect?: string): string | undefined {
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    return 'Response is not JSON'
  }
  const label = path.startsWith('$') ? path : `$.${path}`
  for (const part of path.replace(/^\$\.?/, '').split('.').filter(Boolean)) {
    if (value === null || typeof value !== 'object' || !(part in value)) return `${label} is missing`
    value = (value as Record<string, unknown>)[part]
  }
  if (expect === undefined || expect === '') return undefined
  const actual = typeof value === 'string' ? value : JSON.stringify(value)
  return actual === expect ? undefined : `${label} is ${actual}, expected ${expect}`
}

/**
 * Latest expiry of a certificate covering the host, from Certificate
 * Transparency logs via Cert Spotter (Workers can't see the served
 * certificate; crt.sh timed out and missed certificates). Checked once a day,
 * retried after an hour when a lookup fails; a failure keeps the previous answer.
 */
export async function refreshSsl(monitor: PingMonitor, prev: TargetState['ssl'], now: number): Promise<TargetState['ssl']> {
  if (!monitor.checkSsl || !monitor.url.startsWith('https://')) return undefined
  if (prev && now - new Date(prev.checkedAt).getTime() < (prev.error ? HOUR_MS : DAY_MS)) return prev

  const host = new URL(monitor.url).hostname
  const wildcard = '*.' + host.split('.').slice(1).join('.')
  const checkedAt = new Date(now).toISOString()
  try {
    const certs = await withTimeout(20_000, async (signal) => {
      const res = await fetch(`https://api.certspotter.com/v1/issuances?domain=${encodeURIComponent(host)}&expand=dns_names`, { signal })
      if (!res.ok) throw new Error(`Cert Spotter answered ${res.status}`)
      return (await res.json()) as { dns_names: string[]; not_after: string }[]
    })
    const expiries = certs
      .filter((c) => c.dns_names.some((n) => n === host || n === wildcard))
      .map((c) => new Date(c.not_after).getTime())
    if (!expiries.length) throw new Error('No certificate found in CT logs')
    return { expiresAt: new Date(Math.max(...expiries)).toISOString(), checkedAt }
  } catch (err: unknown) {
    return { ...prev, checkedAt, error: err instanceof Error ? err.message : 'Lookup failed' }
  }
}

/**
 * Aborts `fn` after `ms` and clears the timer when it settles.
 * `AbortSignal.timeout()` leaves its timer running, which keeps the
 * invocation open for the full timeout even after a fast response.
 */
async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${ms / 1000} s`)), ms)
  try {
    return await fn(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

// ─── Records ──────────────────────────────────────────────────────

export function appendRecord(existing: AppData | null, stored: StoredHeartbeat, env: Env): AppData {
  const maxHistory = int(env.MAX_HISTORY, 50)
  const ttlCutoff = Date.now() - int(env.HISTORY_TTL_HOURS, 24) * 60 * 60 * 1000
  const appData = existing ?? { latest: stored, history: [] }
  appData.latest = stored
  appData.history.push(stored)
  appData.history = appData.history
    .filter((h) => new Date(h.receivedAt).getTime() > ttlCutoff)
    .slice(-maxHistory)
  return appData
}

export async function getState(env: Env, id: string): Promise<TargetState | null> {
  const data = await env.HEARTBEAT_KV.get(kvKeys.state(id))
  return data ? JSON.parse(data) : null
}

// ─── Confirmed state ──────────────────────────────────────────────

/**
 * Folds one observation into the confirmed state. Going worse needs
 * `confirm` checks in a row; recovering takes one. Returns the alert to
 * send when the confirmed status changed.
 */
export function advance(
  prev: TargetState | null,
  observed: Observed,
  confirm: number,
  now: string,
): { state: TargetState; transition?: { from: Health; previousSince: string } } {
  if (!prev) {
    const state: TargetState = { status: observed.status, since: now, reason: observed.reason, streak: 0, trackedSince: now, incidents: [] }
    if (observed.status !== 'up') state.incidents.push({ status: observed.status, start: now, reason: observed.reason })
    return { state }
  }

  const state: TargetState = { ...prev, incidents: [...prev.incidents] }
  if (observed.status === prev.status) {
    state.streak = 0
    state.reason = observed.reason
    return { state }
  }

  if (observed.status !== 'up' && prev.streak + 1 < confirm) {
    state.streak = prev.streak + 1
    return { state }
  }

  const open = state.incidents.at(-1)
  if (open && !open.end) state.incidents[state.incidents.length - 1] = { ...open, end: now }
  if (observed.status !== 'up') state.incidents.push({ status: observed.status, start: now, reason: observed.reason })
  const cutoff = Date.parse(now) - INCIDENT_RETENTION_DAYS * DAY_MS
  state.incidents = state.incidents.filter((i) => !i.end || Date.parse(i.end) > cutoff).slice(-500)

  state.status = observed.status
  state.since = now
  state.reason = observed.reason
  state.streak = 0
  return { state, transition: { from: prev.status, previousSince: prev.since } }
}

/** Advances and saves the state; returns an alert event on a status change */
export async function track(
  env: Env,
  target: AlertEvent['target'],
  observed: Observed,
  confirm: number,
  extra: Partial<TargetState> & Pick<AlertEvent, 'statusCode' | 'latencyMs'> = {},
): Promise<AlertEvent | undefined> {
  const { statusCode, latencyMs, ...stateExtra } = extra
  const prev = await getState(env, target.id)
  const now = new Date().toISOString()
  const { state, transition } = advance(prev, observed, confirm, now)
  Object.assign(state, stateExtra)

  if (JSON.stringify(state) !== JSON.stringify(prev)) {
    await env.HEARTBEAT_KV.put(kvKeys.state(target.id), JSON.stringify(state))
  }
  if (!transition) return undefined

  return {
    id: crypto.randomUUID(),
    kind: alertKind(state.status),
    target,
    status: state.status,
    previous: transition.from,
    reason: state.reason,
    at: now,
    previousSince: transition.previousSince,
    statusCode,
    latencyMs,
  }
}

// ─── Uptime ───────────────────────────────────────────────────────

export interface UptimeWindow {
  trackedMs: number
  downMs: number
  degradedMs: number
}

export function uptimeWindow(state: TargetState, from: number, to: number): UptimeWindow {
  const start = Math.max(from, Date.parse(state.trackedSince))
  const out: UptimeWindow = { trackedMs: Math.max(0, to - start), downMs: 0, degradedMs: 0 }
  for (const i of state.incidents) {
    const s = Math.max(start, Date.parse(i.start))
    const e = Math.min(to, i.end ? Date.parse(i.end) : to)
    if (e <= s) continue
    if (i.status === 'down') out.downMs += e - s
    else out.degradedMs += e - s
  }
  return out
}

/** Share of tracked time not down, or null before tracking started */
export function uptimePct(w: UptimeWindow): number | null {
  return w.trackedMs > 0 ? (1 - w.downMs / w.trackedMs) * 100 : null
}

export interface DayBar extends UptimeWindow {
  date: string
}

/** One entry per UTC day, oldest first, today last */
export function dailyBars(state: TargetState | null, days: number, now = Date.now()): DayBar[] {
  const today = Math.floor(now / DAY_MS) * DAY_MS
  const bars: DayBar[] = []
  for (let d = days - 1; d >= 0; d--) {
    const from = today - d * DAY_MS
    const to = Math.min(from + DAY_MS, now)
    const date = new Date(from).toISOString().slice(0, 10)
    bars.push(state ? { date, ...uptimeWindow(state, from, to) } : { date, trackedMs: 0, downMs: 0, degradedMs: 0 })
  }
  return bars
}
