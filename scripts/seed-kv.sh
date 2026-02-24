#!/usr/bin/env bash
# Seed local KV with sample heartbeat data for development.
# Usage: ./scripts/seed-kv.sh
set -euo pipefail

KV="HEARTBEAT_KV"
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)

# Helper: minutes ago as ISO timestamp
mins_ago() {
  if [[ "$OSTYPE" == "darwin"* ]]; then
    date -u -v-"${1}"M +%Y-%m-%dT%H:%M:%SZ
  else
    date -u -d "-${1} minutes" +%Y-%m-%dT%H:%M:%SZ
  fi
}

put() {
  npx wrangler kv key put --binding "$KV" --local "$1" "$2"
}

echo "🌱 Seeding local KV..."

# App list
APPS='["web-app","api-server","worker-jobs","cron-scheduler","payment-service","notification-hub"]'
put "apps:list" "$APPS"

# web-app — healthy, seen just now
put "heartbeat:web-app:latest" "{
  \"payload\": {
    \"app\": { \"name\": \"web-app\", \"version\": \"2.4.1\" },
    \"server\": { \"uptimeFormatted\": \"14d 6h\", \"platform\": \"linux\", \"nodeVersion\": \"20.11.0\" },
    \"database\": { \"status\": \"ok\", \"latencyMs\": 3 },
    \"timestamp\": \"$NOW\"
  },
  \"receivedAt\": \"$NOW\",
  \"ip\": \"203.0.113.10\"
}"

# api-server — healthy, seen 1 min ago
TS=$(mins_ago 1)
put "heartbeat:api-server:latest" "{
  \"payload\": {
    \"app\": { \"name\": \"api-server\", \"version\": \"3.1.0\" },
    \"server\": { \"uptimeFormatted\": \"7d 2h\", \"platform\": \"linux\", \"nodeVersion\": \"22.1.0\", \"environment\": \"production\" },
    \"database\": { \"status\": \"ok\", \"latencyMs\": 5 },
    \"timestamp\": \"$TS\"
  },
  \"receivedAt\": \"$TS\",
  \"ip\": \"203.0.113.20\"
}"

# worker-jobs — stale (2 hours ago)
TS=$(mins_ago 120)
put "heartbeat:worker-jobs:latest" "{
  \"payload\": {
    \"app\": { \"name\": \"worker-jobs\", \"version\": \"1.8.3\" },
    \"server\": { \"uptimeFormatted\": \"2d 18h\", \"platform\": \"linux\" },
    \"timestamp\": \"$TS\"
  },
  \"receivedAt\": \"$TS\",
  \"ip\": \"203.0.113.30\"
}"

# cron-scheduler — healthy, seen 3 min ago
TS=$(mins_ago 3)
put "heartbeat:cron-scheduler:latest" "{
  \"payload\": {
    \"app\": { \"name\": \"cron-scheduler\", \"version\": \"0.9.2\" },
    \"server\": { \"uptimeFormatted\": \"30d 4h\", \"platform\": \"linux\" },
    \"timestamp\": \"$TS\"
  },
  \"receivedAt\": \"$TS\",
  \"ip\": \"203.0.113.40\"
}"

# payment-service — error (database error, 5+ hours stale)
TS=$(mins_ago 332)
put "heartbeat:payment-service:latest" "{
  \"payload\": {
    \"app\": { \"name\": \"payment-service\", \"version\": \"4.0.0\" },
    \"server\": { \"uptimeFormatted\": \"0d 0h\", \"platform\": \"linux\" },
    \"database\": { \"status\": \"error\", \"latencyMs\": 0 },
    \"timestamp\": \"$TS\"
  },
  \"receivedAt\": \"$TS\",
  \"ip\": \"203.0.113.50\"
}"

# notification-hub — healthy, seen 1 min ago
TS=$(mins_ago 1)
put "heartbeat:notification-hub:latest" "{
  \"payload\": {
    \"app\": { \"name\": \"notification-hub\", \"version\": \"1.2.7\" },
    \"server\": { \"uptimeFormatted\": \"21d 11h\", \"platform\": \"linux\" },
    \"database\": { \"status\": \"ok\", \"latencyMs\": 2 },
    \"timestamp\": \"$TS\"
  },
  \"receivedAt\": \"$TS\",
  \"ip\": \"203.0.113.60\"
}"

echo "✅ Seeded 6 apps into local KV."
