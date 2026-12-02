#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

compose=(docker compose -f docker-compose.yml -f docker-compose.prod.yml)
throwaway=keymaker-restore-check
network="${COMPOSE_PROJECT_NAME:-keymaker}_default"
cleanup() {
  docker rm --force --volumes "$throwaway" > /dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 1' INT TERM

mkdir -p backups && chmod 700 backups
"${compose[@]}" run --rm --no-deps backup once
postgres_image=$(docker compose config --images | grep '^postgres:')
docker run --detach --rm --name "$throwaway" --network "$network" --memory 256m --cpus 0.5 \
  --env POSTGRES_USER=keymaker --env POSTGRES_DB=keymaker --env POSTGRES_HOST_AUTH_METHOD=trust "$postgres_image" -c shared_buffers=32MB > /dev/null
timeout 60 sh -c "until docker exec $throwaway pg_isready --host localhost --username keymaker --quiet; do sleep 1; done" ||
  { echo "the throwaway Postgres did not start within 60 seconds" >&2; exit 1; }
"${compose[@]}" run --rm --no-deps --env CHECK_HOST="$throwaway" backup restore-check
