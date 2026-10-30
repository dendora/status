/**
 * Alerting interface.
 *
 * The cron calls `dispatchAlert()` whenever an app or monitor changes its
 * confirmed status. Every event is logged (KV + `wrangler tail`) and handed
 * to each configured channel. Telegram ships (set
 * `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`); to add a webhook or email, implement `AlertChannel` and return it from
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

export function configuredChannels(env: Env): AlertChannel[] {
  const channels: AlertChannel[] = []
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) channels.push(telegramChannel(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID))
  return channels
}

const ICONS: Record<AlertEvent['kind'], string> = { down: '🔴', degraded: '🟠', recovered: '🟢', test: '🧪' }

export function formatTelegramMessage(e: AlertEvent): string {
  const lines = [
    `${ICONS[e.kind]} ${e.target.name}: ${e.previous} → ${e.status}`,
    ...(e.reason ? [e.reason] : []),
    e.at,
    ...(e.target.pageUrl ? [e.target.pageUrl] : []),
  ]
  return lines.join('\n')
}

function telegramChannel(token: string, chatId: string): AlertChannel {
  return {
    name: 'Telegram',
    async send(event) {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: formatTelegramMessage(event), disable_web_page_preview: true }),
        signal: AbortSignal.timeout(10_000),
      })
      // Thrown errors are recorded per channel by dispatchAlert(); keep the token out of them.
      if (!res.ok) throw new Error(`Telegram HTTP ${res.status}: ${(await res.text()).slice(0, 150)}`)
    },
  }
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
