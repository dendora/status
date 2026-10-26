#!/usr/bin/env node
// Seed local KV with sample apps, monitors, status history and alerts for development.
// Usage: npm run seed   (then `npm run dev`)
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MIN = 60_000
const DAY = 24 * 60 * MIN
const now = Date.now()
const iso = (msAgo) => new Date(now - msAgo).toISOString()

function heartbeat(name, version, minsAgo, extra = {}) {
  const at = iso(minsAgo * MIN)
  const stored = { payload: { app: { name, version, revision: 'a1b2c3d', gitBranch: 'main' }, ...extra, timestamp: at }, receivedAt: at, ip: '203.0.113.10' }
  return { latest: stored, history: [stored] }
}

function pings(url, latencies, failAt = []) {
  const history = latencies.map((ms, i) => {
    const at = iso((latencies.length - 1 - i) * 5 * MIN)
    const failed = failAt.includes(i)
    const monitor = { type: 'ping', url, status: failed ? 'error' : 'healthy', statusCode: failed ? 502 : 200, latencyMs: ms, expectedStatus: 200, ...(failed ? { error: 'Expected 200, got 502' } : {}) }
    return { payload: { app: { name: url, version: 'ping' }, timestamp: at, monitor }, receivedAt: at, ip: null }
  })
  return { latest: history.at(-1), history }
}

function state(status, trackedDaysAgo, incidents, reason) {
  const open = incidents.find((i) => !i.end)
  return { status, since: open ? open.start : iso(2 * DAY), reason, streak: 0, trackedSince: iso(trackedDaysAgo * DAY), incidents }
}
const incident = (status, startAgo, durationMs, reason) => ({ status, start: iso(startAgo), ...(durationMs ? { end: iso(startAgo - durationMs) } : {}), reason })

const slowLatencies = Array.from({ length: 40 }, (_, i) => 380 + Math.round(Math.sin(i / 3) * 60) + (i > 34 ? 1500 : 0))
const slow = pings('https://dendora.hu/', slowLatencies)
slow.latest.payload.monitor.status = 'degraded'
slow.latest.payload.monitor.error = `Slow: ${slowLatencies.at(-1)} ms (limit 1500 ms)`

const kv = {
  'heartbeat:web-app': heartbeat('web-app', '2.4.1', 1, { server: { nodeVersion: 'v22.11.0', platform: 'linux/x64', uptimeFormatted: '14d 6h', provider: 'hetzner', region: 'eu-central', environment: 'production' }, database: { status: 'ok', latencyMs: 3 } }),
  'heartbeat:api-server': heartbeat('api-server', '3.1.0', 2, { server: { nodeVersion: 'v22.1.0', uptimeFormatted: '7d 2h' }, database: { status: 'ok', latencyMs: 5 }, queue: { pendingJobs: 42, failedJobs: 0, workers: 3 } }),
  'heartbeat:worker-jobs': heartbeat('worker-jobs', '1.8.3', 120, { server: { uptimeFormatted: '2d 18h' } }),
  'heartbeat:payment-service': heartbeat('payment-service', '4.0.0', 3, { database: { status: 'error', latencyMs: 0 } }),
  'heartbeat:notification-hub': heartbeat('notification-hub', '1.2.7', 4),
  'heartbeat:marketing-site': slow,
  'heartbeat:docs-site': pings('https://example.com/', Array.from({ length: 40 }, (_, i) => 120 + ((i * 37) % 50)), [12, 13]),

  'state:web-app': state('up', 40, [incident('down', 9 * DAY, 25 * MIN, 'No heartbeat in the last 15 min'), incident('down', 3 * DAY, 75 * MIN, 'Database reports an error')]),
  'state:api-server': state('up', 12, []),
  'state:worker-jobs': state('down', 30, [incident('degraded', 20 * DAY, 3 * 60 * MIN), incident('down', 105 * MIN, 0, 'No heartbeat in the last 15 min')], 'No heartbeat in the last 15 min'),
  'state:payment-service': state('down', 30, [incident('down', 15 * MIN, 0, 'Database reports an error')], 'Database reports an error'),
  'state:notification-hub': state('up', 2, []),
  'state:marketing-site': state('degraded', 30, [incident('degraded', 10 * MIN, 0, 'Slow: 1880 ms (limit 1500 ms)')], 'Slow: 1880 ms (limit 1500 ms)'),
  'state:docs-site': state('up', 25, [incident('down', 27 * 5 * MIN, 10 * MIN, 'Expected 200, got 502')]),

  'monitors:index': [
    { id: 'marketing-site', name: 'marketing-site', url: 'https://dendora.hu/', expectedStatus: 200, maxLatencyMs: 1500, checkSsl: true, enabled: true, createdAt: iso(30 * DAY) },
    { id: 'docs-site', name: 'docs-site', url: 'https://example.com/', expectedStatus: 200, contentMatch: 'Example Domain', enabled: true, createdAt: iso(25 * DAY) },
  ],
  'alerts:log': [
    { id: '1', kind: 'degraded', target: { id: 'marketing-site', name: 'marketing-site', type: 'ping' }, status: 'degraded', previous: 'up', reason: 'Slow: 1880 ms (limit 1500 ms)', at: iso(10 * MIN), previousSince: iso(4 * DAY), delivered: [] },
    { id: '2', kind: 'down', target: { id: 'payment-service', name: 'payment-service', type: 'heartbeat' }, status: 'down', previous: 'up', reason: 'Database reports an error', at: iso(15 * MIN), previousSince: iso(2 * DAY), delivered: [] },
    { id: '3', kind: 'down', target: { id: 'worker-jobs', name: 'worker-jobs', type: 'heartbeat' }, status: 'down', previous: 'up', reason: 'No heartbeat in the last 15 min', at: iso(105 * MIN), previousSince: iso(5 * DAY), delivered: [] },
    { id: '4', kind: 'recovered', target: { id: 'docs-site', name: 'docs-site', type: 'ping' }, status: 'up', previous: 'down', at: iso(125 * MIN), previousSince: iso(135 * MIN), delivered: [] },
    { id: '5', kind: 'down', target: { id: 'docs-site', name: 'docs-site', type: 'ping' }, status: 'down', previous: 'up', reason: 'Expected 200, got 502', at: iso(135 * MIN), previousSince: iso(6 * DAY), delivered: [] },
  ],
}

const dir = mkdtempSync(join(tmpdir(), 'hb-seed-'))
const file = join(dir, 'seed.json')
writeFileSync(file, JSON.stringify(Object.entries(kv).map(([key, value]) => ({ key, value: JSON.stringify(value) }))))
execFileSync('npx', ['wrangler', 'kv', 'bulk', 'put', file, '--binding', 'HEARTBEAT_KV', '--local'], { stdio: 'inherit' })
console.log(`Seeded ${Object.keys(kv).length} keys into local KV.`)
