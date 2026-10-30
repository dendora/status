export interface Env {
  HEARTBEAT_KV: KVNamespace
  SCHEDULER: DurableObjectNamespace<import('./scheduler').Scheduler>
  ADMIN_PASSWORD: string
  TELEGRAM_BOT_TOKEN?: string
  TELEGRAM_CHAT_ID?: string
  MAX_HISTORY?: string
  STALE_THRESHOLD_MINUTES?: string
  WRITE_THROTTLE_SECONDS?: string
  HISTORY_TTL_HOURS?: string
  CONFIRM_CHECKS?: string
  SSL_WARN_DAYS?: string
  PUBLIC_URL?: string
  DASHBOARD_TITLE?: string
  FOOTER_TEXT?: string
  FOOTER_URL?: string
}

export interface AppInfo {
  name: string
  version: string
  [key: string]: unknown
}

export interface HeartbeatPayload {
  app: AppInfo
  timestamp?: string
  [key: string]: unknown
}

export interface StoredHeartbeat {
  payload: HeartbeatPayload
  receivedAt: string
  ip: string | null
}

export interface AppData {
  latest: StoredHeartbeat
  history: StoredHeartbeat[]
}

export interface TokenEntry {
  name: string
  createdAt: string
}

export interface TokenIndexEntry {
  id: string
  name: string
  prefix: string
  createdAt: string
}

export interface PingMonitor {
  id: string
  name: string
  url: string
  expectedStatus: number
  contentMatch?: string
  /** Dotted path into a JSON body, e.g. `db.ok` or `$.checks.0.status` */
  jsonPath?: string
  /** Expected value at jsonPath, compared as text (`true`, `ok`, `3`) */
  jsonExpect?: string
  /** Slower responses mark the monitor degraded */
  maxLatencyMs?: number
  /** Warn when the TLS certificate is close to expiry (https only) */
  checkSsl?: boolean
  enabled: boolean
  createdAt: string
}

/** Result of one ping check, stored as `payload.monitor` */
export interface PingResult {
  type: 'ping'
  url: string
  /** `healthy` and `error` predate `degraded`; kept for API compatibility */
  status: 'healthy' | 'degraded' | 'error'
  statusCode: number
  latencyMs: number
  expectedStatus: number
  error?: string
}

export type Health = 'up' | 'degraded' | 'down'

export interface Incident {
  status: Exclude<Health, 'up'>
  start: string
  end?: string
  reason?: string
}

/**
 * Confirmed status of one app or monitor, written by the cron only when it
 * changes, so it stays cheap on KV writes.
 */
export interface TargetState {
  status: Health
  since: string
  reason?: string
  /** Consecutive checks that disagree with `status` */
  streak: number
  trackedSince: string
  incidents: Incident[]
  ssl?: { expiresAt?: string; checkedAt: string; error?: string }
}
