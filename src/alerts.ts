/**
 * Alerting interface.
 *
 * The cron calls `dispatchAlert()` whenever an app or monitor changes its
 * confirmed status. Every event is logged (KV + `wrangler tail`) and handed
 * to each configured channel. No channels ship yet: to add Telegram, a
 * webhook or email, implement `AlertChannel` and return it from
 * `configuredChannels()` when its secrets are set.
 */

import type { Env, Health } from './types'

export interface AlertEvent {
  id: string
  kind: 'down' | 'degraded' | 'recovered' | 'test'
  target: {
    id: string
    name: string
    type: 'heartbeat' | 'ping'
    /** Checked URL (ping monitors only) */
    url?: string
    /** Link to the target's status page, when PUBLIC_URL is set */
    pageUrl?: string
  }
  status: Health
  previous: Health
  /** Why the target is not up, e.g. "Expected 200, got 502" */
  reason?: string
  at: string
  /** When the previous status began, to say how long it lasted */
  previousSince: string
  statusCode?: number
  latencyMs?: number
}

export interface AlertChannel {
  /** Short label for logs and the admin page, e.g. "Telegram" */
  readonly name: string
  send(event: AlertEvent): Promise<void>
}

export interface AlertLogEntry extends AlertEvent {
  delivered: { channel: string; ok: boolean; error?: string }[]
}

const LOG_KEY = 'alerts:log'
const LOG_LIMIT = 100

export function configuredChannels(_env: Env): AlertChannel[] {
  const channels: AlertChannel[] = []
  // Example, once implemented:
  // if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) channels.push(telegramChannel(env))
  return channels
}

export async function dispatchAlert(env: Env, event: AlertEvent): Promise<AlertLogEntry> {
  const channels = configuredChannels(env)
  const results = await Promise.allSettled(channels.map((c) => c.send(event)))
  const delivered = results.map((r, i) => ({
    channel: channels[i].name,
    ok: r.status === 'fulfilled',
    ...(r.status === 'rejected' ? { error: String(r.reason).slice(0, 200) } : {}),
  }))

  const entry: AlertLogEntry = { ...event, delivered }
  console.log(JSON.stringify({ alert: entry }))

  const log = await getAlertLog(env)
  log.unshift(entry)
  await env.HEARTBEAT_KV.put(LOG_KEY, JSON.stringify(log.slice(0, LOG_LIMIT)))
  return entry
}

export async function getAlertLog(env: Env): Promise<AlertLogEntry[]> {
  const data = await env.HEARTBEAT_KV.get(LOG_KEY)
  return data ? JSON.parse(data) : []
}

export function alertKind(status: Health): AlertEvent['kind'] {
  return status === 'up' ? 'recovered' : status
}
