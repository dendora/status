#!/usr/bin/env bash
# Delete all local KV data (nuke for clean slate).
# Usage: ./scripts/nuke-kv.sh
set -euo pipefail

KV="HEARTBEAT_KV"

echo "💥 Nuking local KV..."

# List all keys and delete them
KEYS=$(npx wrangler kv key list --binding "$KV" --local 2>/dev/null | grep '"name"' | sed 's/.*"name"[[:space:]]*:[[:space:]]*"//;s/".*//')

if [ -z "$KEYS" ]; then
  echo "ℹ️  No keys found, already clean."
  exit 0
fi

COUNT=0
while IFS= read -r key; do
  yes | npx wrangler kv key delete --binding "$KV" --local "$key"
  COUNT=$((COUNT + 1))
done <<< "$KEYS"

echo "✅ Deleted $COUNT keys from local KV."
