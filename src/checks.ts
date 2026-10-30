/**
 * One round of checks: ping every enabled monitor and re-evaluate every
 * heartbeat app, then send alerts for status changes. Run by the Scheduler
 * (alarm and cron) and by the admin "Run checks now" button.
 */

import type { AlertEvent } from './alerts'
import { dispatchAlert } from './alerts'
import { appendRecord, evaluate, getState, int, kvKeys, refreshSsl, runPing, track } from './status'
import type { AppData, Env, PingMonitor, StoredHeartbeat } from './types'

export interface RunSummary {
  monitors: number
  apps: number
  changes: number
}

export async function getMonitorIndex(env: Env): Promise<PingMonitor[]> {
  const data = await env.HEARTBEAT_KV.get(kvKeys.monitorIndex)
  return data ? JSON.parse(data) : []
}

export async function getPrivateIds(env: Env): Promise<Set<string>> {
  const data = await env.HEARTBEAT_KV.get(kvKeys.privateIds)
  return new Set(data ? (JSON.parse(data) as string[]) : [])
}

export async function getApps(env: Env): Promise<string[]> {
  const list = await env.HEARTBEAT_KV.list({ prefix: 'heartbeat:' })
  const apps = new Set<string>()
  for (const key of list.keys) {
    // Match heartbeat:{app} but not heartbeat:{app}:auth-failure
    const match = key.name.match(/^heartbeat:([^:]+)$/)
    if (match) apps.add(match[1])
  }
  return [...apps].sort()
}

export async function runChecks(env: Env): Promise<RunSummary> {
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

export function target(env: Env, id: string, type: AlertEvent['target']['type'], url?: string): AlertEvent['target'] {
  const base = env.PUBLIC_URL?.replace(/\/$/, '')
  return { id, name: id, type, url, pageUrl: base ? `${base}/${id}` : undefined }
}
