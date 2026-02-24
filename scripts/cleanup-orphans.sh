#!/usr/bin/env bash
# Remove orphaned KV keys from the old schema:
#   heartbeat:*:latest
#   heartbeat:*:history:*
#   apps:list
#
# Usage: ./scripts/cleanup-orphans.sh [--local]
set -euo pipefail

KV="HEARTBEAT_KV"
LOCAL_FLAG=""

if [[ "${1:-}" == "--local" ]]; then
  LOCAL_FLAG="--local"
fi

echo "🔍 Scanning for orphaned keys${LOCAL_FLAG:+ (local)}..."

KEYS=$(npx wrangler kv key list --binding "$KV" $LOCAL_FLAG 2>/dev/null | grep -o '"name":"[^"]*"' | sed 's/"name":"//;s/"//')

if [ -z "$KEYS" ]; then
  echo "ℹ️  No keys found."
  exit 0
fi

COUNT=0
while IFS= read -r key; do
  DELETE=false
  case "$key" in
    heartbeat:*:latest)   DELETE=true ;;
    heartbeat:*:history:*) DELETE=true ;;
    apps:list)            DELETE=true ;;
  esac

  if [ "$DELETE" = true ]; then
    echo "  🗑  $key"
    npx wrangler kv key delete --binding "$KV" $LOCAL_FLAG "$key" --force
    COUNT=$((COUNT + 1))
  fi
done <<< "$KEYS"

if [ "$COUNT" -eq 0 ]; then
  echo "✅ No orphaned keys found, already clean."
else
  echo "✅ Deleted $COUNT orphaned keys."
fi
