#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

compose=(docker compose -f docker-compose.yml -f docker-compose.prod.yml)
[ -n "${1:-}" ] || { echo "no dump was named: deploy/restore.sh takes a file in backups/db, such as backups/db/keymaker-<time>.dump" >&2; exit 1; }
dump="backups/db/$(basename "$1")"
[ -f "$dump" ] || { echo "there is no dump at $dump, the file named by $1" >&2; exit 1; }

echo "Stopping the web app, the service and the backup scheduler"
"${compose[@]}" stop web keymaker backup
"${compose[@]}" run --rm --no-deps backup restore "/$dump"
echo "Restored $dump. The containers stay stopped: start the release that matches the restored migrations."
