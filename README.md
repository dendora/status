# status

Generic multi-tenant heartbeat receiver and status dashboard, deployed as a [Cloudflare Worker](https://workers.cloudflare.com/) with KV storage.

Any app can POST a JSON payload and get a live status dashboard + JSON API for free.

## Setup

```bash
# 1. Install
npm install

# 2. Create KV namespace
wrangler kv namespace create HEARTBEAT_KV

# 3. Paste the KV id into wrangler.toml

# 4. Set admin password
wrangler secret put ADMIN_PASSWORD

# 5. Deploy (pushes to main deploy through Cloudflare Workers Builds,
#    deploy command `npm run deploy`; this runs the same thing by hand)
npm run deploy

# 6. Create tokens via admin UI at https://your-domain/admin
```

## Configuration

Set these in `wrangler.toml` under `[vars]`:

| Variable | Default | Description |
|---|---|---|
| `MAX_HISTORY` | `50` | Max history entries to return |
| `STALE_THRESHOLD_MINUTES` | `60` | Minutes without a heartbeat before an app counts as down |
| `WRITE_THROTTLE_SECONDS` | `600` (deployed: `240`, keep well below the stale threshold) | Minimum interval between stored heartbeats per app |
| `HISTORY_TTL_HOURS` | `24` | How long raw heartbeat and check history is kept |
| `CONFIRM_CHECKS` | `2` | Failed ping checks in a row before a monitor counts as down |
| `SSL_WARN_DAYS` | `14` | Monitors with TLS checks turn degraded this close to certificate expiry |
| `PUBLIC_URL` | *(none)* | Base URL of the dashboard, used for links in alerts |
| `DASHBOARD_TITLE` | `Status Dashboard` | Title shown on the HTML dashboard |
| `FOOTER_TEXT` | *(none)* | Footer text on the dashboard |
| `FOOTER_URL` | *(none)* | Footer link URL |

Secrets (set via `wrangler secret put`):
| Secret | Description |
|---|---|
| `ADMIN_PASSWORD` | Password for the admin page at `/admin`. Changing it logs every session out |
| `TELEGRAM_BOT_TOKEN` | Optional. Bot token from @BotFather: `wrangler secret put TELEGRAM_BOT_TOKEN` |
| `TELEGRAM_CHAT_ID` | Optional. Chat, group or channel id the bot posts to: `wrangler secret put TELEGRAM_CHAT_ID`. Telegram alerts are on only when both are set |

## Token Management

Tokens are managed on the admin page at `/admin` (the "Sign in" button in the header), under Heartbeats. Sign in with `ADMIN_PASSWORD`; the session lasts 30 days.

- Create tokens with a label (e.g. "my-app", "website")
- Each token is shown once on creation — copy it immediately. The admin API never returns it again; rows are addressed by the token's SHA-256
- Delete tokens anytime; apps using deleted tokens will get 401
- Tokens are stored in KV — no redeploy needed to add/remove
- If no tokens exist, all heartbeats are accepted (first-run mode)

## Public and private

The dashboard, app pages and the `/api/:app/status` and `/api/:app/history` JSON are public, but show only the check result. The source IP, the app's own heartbeat payload (server, config, database sections) and a monitor's settings appear only to a signed-in viewer; the session cookie covers the whole site for that.

An app or monitor marked private (Make private on the admin page, stored in KV under `config:private`) disappears from the public dashboard, status-change list and `/api/apps`; its page and JSON answer 404 unless you are signed in.

## Monitoring, uptime and alerts

Every 5 minutes the worker checks each ping monitor and evaluates every heartbeat app. The rounds run from a Durable Object alarm (`src/scheduler.ts`); the `*/5` cron stays configured as a second trigger, and rounds closer than 4 minutes apart are skipped, so normally the alarm runs them and the cron finds nothing to do. Why both: this worker's own `*/5` cron was silent from about 23 Oct 2026 until a different expression was registered on 26 Oct, while other Workers' crons on the account kept firing. Workers Logs (observability) is on: count `scheduled` and `alarm` events there, not in the GraphQL `workersInvocationsScheduled` dataset, which showed no runs account-wide from 20 Oct even for crons that fired. The admin page shows when the last automatic round ran.


- **Statuses:** `up`, `degraded` (slow response or TLS certificate close to expiry) and `down` (wrong status code, missing text, failed JSON check, no heartbeat within the stale threshold, or `database.status: "error"` in the payload).
- **Ping checks:** expected status code, text the body must contain, a JSON path that must exist or equal a value (e.g. `db.ok` = `true`), a latency limit, and TLS expiry. Workers can't see the served certificate, so expiry comes from Certificate Transparency logs (Cert Spotter) once a day, an hour after a failed lookup, and is the latest certificate issued for the host.
- **Missed checks:** a monitor whose last result is older than 15 minutes shows as down ("scheduled checks may not be running"), so a stopped cron is visible on the dashboard. Paused monitors keep their last result. "Run checks now" on the admin page (`POST /admin/api/run-checks`) runs one round of checks by hand.
- **Confirmation:** a monitor goes down only after `CONFIRM_CHECKS` failed checks in a row and recovers after one good check. Heartbeat apps change status as soon as the threshold passes.
- **Uptime:** each status change opens or closes an incident (kept 90 days) under `state:<app>`. The dashboard shows 30 daily bars and 30-day uptime; app pages add 24-hour and 7-day figures, response times and incidents. State is written only when it changes, to keep KV writes low.
- **Alerts:** every status change goes through `dispatchAlert()` in `src/alerts.ts`. It is logged to `alerts:log` (shown on the dashboard and admin page) and to `wrangler tail`. Telegram is the one delivery channel (see Secrets); a failed send is recorded in the log entry's `delivered` list. To add another (a webhook, email), implement `AlertChannel` and return it from `configuredChannels()` when its secrets are set. "Send a test event" on the admin page runs the whole pipeline.

## Local development

```bash
echo 'ADMIN_PASSWORD=dev' > .dev.vars
npm run seed        # sample apps, monitors, incidents and alerts in local KV
npm run dev -- --test-scheduled
curl 'localhost:8787/__scheduled?cron=*/5+*+*+*+*'   # run the cron once
```

The favicon lives at `public/favicon.svg` (the worker serves it, and tools like Paseo pick it up as the project icon). Pages swap in amber and red variants when something is degraded or down.

## API

### Send a heartbeat

```
POST /api/:app/heartbeat
```

**Required fields:**
```json
{
  "app": {
    "name": "my-app",
    "version": "1.2.3"
  }
}
```

**Full example** (all extra fields are stored and displayed automatically):
```json
{
  "app": {
    "name": "my-app",
    "version": "1.2.3",
    "revision": "abc1234",
    "gitBranch": "main"
  },
  "server": {
    "nodeVersion": "v22.0.0",
    "platform": "linux/x64",
    "uptime": 86400,
    "uptimeFormatted": "1d 0h",
    "provider": "hetzner",
    "region": "eu-central",
    "environment": "production"
  },
  "database": {
    "status": "ok",
    "latencyMs": 3
  },
  "timestamp": "2026-02-24T12:00:00.000Z"
}
```

**Headers:**
- `Content-Type: application/json`
- `X-Heartbeat-Secret: <token>` *(token created via admin UI)*

**curl example:**
```bash
curl -X POST https://status.example.com/api/my-app/heartbeat \
  -H "Content-Type: application/json" \
  -H "X-Heartbeat-Secret: hb_abc123..." \
  -d '{"app":{"name":"my-app","version":"1.0.0"}}'
```

### Get status

```
GET /api/:app/status
```

Returns `status: "healthy" | "stale"` and the time of the latest heartbeat. The payload and source IP are included only for a signed-in viewer.

### Get history

```
GET /api/:app/history
```

Returns the last N heartbeat entries (configurable via `MAX_HISTORY`), reduced like `/status` unless you are signed in.

### List apps

```
GET /api/apps
```

Returns all registered app names, without private ones unless you are signed in.

### Dashboard

- `GET /` — overview of all apps
- `GET /:app` — detail page for a specific app

## Dynamic rendering

The dashboard automatically renders any object in the payload as a titled section. Known sections (`app`, `server`, `database`, `timezone`, `config`) get human-friendly labels; unknown sections are title-cased from the key name.

This means you can add any custom section to your payload and it will appear on the status page without any worker changes:

```json
{
  "app": { "name": "x", "version": "1.0" },
  "queue": {
    "pendingJobs": 42,
    "failedJobs": 0,
    "workers": 3
  }
}
```

## Sending heartbeats from your app

A minimal Node.js sender (~20 lines, no dependencies):

```typescript
const HEARTBEAT_URL = process.env.HEARTBEAT_URL // e.g. https://status.example.com/api/my-app/heartbeat
const HEARTBEAT_SECRET = process.env.HEARTBEAT_SECRET

async function sendHeartbeat() {
  if (!HEARTBEAT_URL) return

  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (HEARTBEAT_SECRET) headers['X-Heartbeat-Secret'] = HEARTBEAT_SECRET

  await fetch(HEARTBEAT_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      app: { name: 'my-app', version: '1.0.0' },
      timestamp: new Date().toISOString(),
    }),
    signal: AbortSignal.timeout(10_000),
  })
}

// Send every 30 minutes
sendHeartbeat()
setInterval(sendHeartbeat, 30 * 60 * 1000)
```

## License

MIT, see [LICENSE](LICENSE).
