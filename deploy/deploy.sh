#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p backups && chmod 700 backups

compose=(docker compose -f docker-compose.yml -f docker-compose.prod.yml)
branch="${DEPLOY_BRANCH:-main}"
force=false
[ "${1:-}" = "--force" ] && force=true

say() { printf '\n== %s\n' "$1"; }

health() {
  docker inspect -f '{{.State.Health.Status}}' "$1" 2> /dev/null || true
}

healthy() {
  say "Waiting for the service and the web app"
  for _ in $(seq 1 60); do
    if [ "$(health keymaker-service)" = healthy ] && [ "$(health keymaker-web)" = healthy ]; then
      return 0
    fi
    sleep 3
  done
  return 1
}

release() {
  "${compose[@]}" build && "${compose[@]}" up -d --remove-orphans
}

migrated_past() {
  local schema=$1 directory=$2 commit=$3 known applied name
  known=$(git ls-tree --name-only "$commit" "$directory/" | sed 's|.*/||')
  if ! applied=$("${compose[@]}" exec -T postgres psql --username keymaker --dbname keymaker --no-align --tuples-only \
    --command "SELECT name FROM $schema.schema_migrations ORDER BY name"); then
    echo "Could not read $schema.schema_migrations, so the rollback restores the dump to be safe." >&2
    return 0
  fi
  for name in $applied; do
    grep -qxF "$name" <<< "$known" || return 0
  done
  return 1
}

previous=$(git rev-parse HEAD)
git fetch --quiet origin "$branch"
target=$(git rev-parse "origin/$branch")

if [ "$previous" = "$target" ] && [ "$force" = false ]; then
  echo "Already at $(git log --oneline -1). Use --force to rebuild anyway."
  exit 0
fi

say "Backing up before the deploy"
"${compose[@]}" run --rm backup once
dump=$(find backups/db -name 'keymaker-*.dump' | sort | tail -1)

say "Deploying $(git log --oneline -1 "$target")"
git merge --ff-only --quiet "$target"
if release && healthy; then
  docker image prune -f --filter "label=com.docker.compose.project=keymaker" > /dev/null
  say "Live: $(git log --oneline -1)"
  cache=$(docker system df --format '{{.Type}} {{.Size}}' | sed -n 's/^Build Cache //p') || cache=''
  echo "Docker build cache: ${cache:-not reported}"
  exit 0
fi

say "Failed or not healthy, rolling back to $(git log --oneline -1 "$previous")"
git reset --hard --quiet "$previous"
restored=false
if migrated_past public apps/keymaker/migrations "$previous" || migrated_past demo apps/web/migrations "$previous"; then
  say "The database has a migration $(git log --oneline -1 "$previous") doesn't, so restoring $dump"
  if ! bash deploy/restore.sh "$dump"; then
    echo "The restore failed, so the release was not started. The dump is $dump, and the containers are stopped." >&2
    exit 1
  fi
  restored=true
fi
release || echo "The previous release failed too." >&2
if healthy; then
  if [ "$restored" = true ]; then
    echo "Rolled back. The database is the dump taken above, restored in a new epoch, and the one the failed release migrated is kept beside it."
    echo "Writes between the dump and the rollback are gone."
  else
    echo "Rolled back. The failed release applied no migration, so the database is as it left it."
  fi
else
  echo "Not healthy after the rollback. Check: ${compose[*]} logs keymaker web" >&2
fi
exit 1
