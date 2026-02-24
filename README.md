# heartbeat-status

Generic multi-tenant heartbeat receiver and status dashboard, deployed as a [Cloudflare Worker](https://workers.cloudflare.com/) with KV storage.

Any app can POST a JSON payload and get a live status dashboard + JSON API for free.

## Setup

```bash
# 1. Install
npm install

# 2. Create KV namespace
wrangler kv namespace create HEARTBEAT_KV

# 3. Paste the KV id into wrangler.toml

# 4. (Optional) Set a shared secret
wrangler secret put HEARTBEAT_SECRET

# 5. Deploy
npm run deploy
```

## Configuration

Set these in `wrangler.toml` under `[vars]`:

| Variable | Default | Description |
|---|---|---|
| `MAX_HISTORY` | `50` | Max history entries to return |
| `STALE_THRESHOLD_MINUTES` | `60` | Minutes before a heartbeat is considered stale |
| `DASHBOARD_TITLE` | `Status Dashboard` | Title shown on the HTML dashboard |
| `FOOTER_TEXT` | *(none)* | Footer text on the dashboard |
| `FOOTER_URL` | *(none)* | Footer link URL |

Secrets (set via `wrangler secret put`):
| Secret | Description |
|---|---|
| `HEARTBEAT_SECRET` | If set, all POST requests must include `X-Heartbeat-Secret` header |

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
- `X-Heartbeat-Secret: <secret>` *(if `HEARTBEAT_SECRET` is configured)*

**curl example:**
```bash
curl -X POST https://status.example.com/api/my-app/heartbeat \
  -H "Content-Type: application/json" \
  -H "X-Heartbeat-Secret: s3cret" \
  -d '{"app":{"name":"my-app","version":"1.0.0"}}'
```

### Get status

```
GET /api/:app/status
```

Returns the latest heartbeat payload with `status: "healthy" | "stale"`.

### Get history

```
GET /api/:app/history
```

Returns the last N heartbeat entries (configurable via `MAX_HISTORY`).

### List apps

```
GET /api/apps
```

Returns all registered app names.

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

MIT
