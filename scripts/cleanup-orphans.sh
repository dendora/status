#!/usr/bin/env bash
# Remove orphaned KV keys from the old schema:
#   heartbeat:*:latest
#   heartbeat:*:history:*
#   apps:list
#
# Usage: ./scripts/cleanup-orphans.sh [--local]
set -euo pipefail

KV="HEARTBEAT_KV"
LOCATION_FLAG="--remote"

if [[ "${1:-}" == "--local" ]]; then
  LOCATION_FLAG="--local"
fi

echo "🔍 Scanning for orphaned keys (${LOCATION_FLAG#--})..."

ALL_KEYS=$(npx wrangler kv key list --binding "$KV" $LOCATION_FLAG 2>/dev/null | grep '"name"' | sed 's/.*"name"[[:space:]]*:[[:space:]]*"//;s/".*//')

if [ -z "$ALL_KEYS" ]; then
  echo "ℹ️  No keys found."
  exit 0
fi

# Filter orphan keys into an array
ORPHANS=()
while IFS= read -r key; do
  case "$key" in
    heartbeat:*:latest)    ORPHANS+=("$key") ;;
    heartbeat:*:history:*) ORPHANS+=("$key") ;;
    apps:list)             ORPHANS+=("$key") ;;
  esac
done <<< "$ALL_KEYS"

if [ ${#ORPHANS[@]} -eq 0 ]; then
  echo "✅ No orphaned keys found, already clean."
  exit 0
fi

echo "  Found ${#ORPHANS[@]} orphaned key(s), deleting..."

COUNT=0
for key in "${ORPHANS[@]}"; do
  echo "  🗑  $key"
  echo "y" | npx wrangler kv key delete --binding "$KV" $LOCATION_FLAG "$key" >/dev/null 2>&1 || true
  COUNT=$((COUNT + 1))
done

echo "✅ Deleted $COUNT orphaned keys."
