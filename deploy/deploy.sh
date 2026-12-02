#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p backups
chmod 700 backups

lock=backups/deploy.lock
if ! mkdir "$lock" 2> /dev/null; then
  echo "Another deploy holds $lock. If none is running, a deploy was killed: remove $lock and run again." >&2
  exit 1
fi
trap 'rmdir "$lock"' EXIT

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

applied() {
  local schema=$1 table
  table=$("${compose[@]}" exec -T postgres psql --username keymaker --dbname keymaker --no-align --tuples-only \
    --command "SELECT count(*) FROM pg_tables WHERE schemaname = '$schema' AND tablename = 'schema_migrations'") || return 1
  [ "$table" = 1 ] || return 0
  "${compose[@]}" exec -T postgres psql --username keymaker --dbname keymaker --no-align --tuples-only \
    --command "SELECT name FROM $schema.schema_migrations ORDER BY name"
}

unknown_in() {
  local schema=$1 directory=$2 commit=$3 names known name
  names=$(applied "$schema") || return 2
  known=$(git ls-tree --name-only "$commit" "$directory/" | sed 's|.*/||')
  for name in $names; do
    grep -qxF "$name" <<< "$known" || { echo "$schema.$name"; return 0; }
  done
  return 1
}

unknown_to() {
  local status=0
  unknown_in public apps/keymaker/migrations "$1" || status=$?
  [ "$status" = 1 ] || return "$status"
  unknown_in demo apps/web/migrations "$1"
}

previous=$(git rev-parse HEAD)
git fetch --quiet origin "$branch"
target=$(git rev-parse "origin/$branch")

if [ "$previous" = "$target" ] && [ "$force" = false ]; then
  echo "Already at $(git log --oneline -1). Use --force to rebuild anyway."
  exit 0
fi

"${compose[@]}" up -d --wait postgres
status=0
ahead=$(unknown_to "$previous") || status=$?
if [ "$status" = 2 ]; then
  echo "Could not read the applied migrations, so nothing was deployed." >&2
  exit 1
fi
if [ "$status" = 0 ]; then
  echo "The database has applied $ahead, which $(git log --oneline -1) doesn't have, perhaps after a failed rollback." >&2
  echo "Nothing was deployed: a dump now would keep that migration. Restore the dump from before it (deploy/restore.sh) first." >&2
  exit 1
fi

say "Building $(git log --oneline -1 "$target")"
git merge --ff-only --quiet "$target"
if ! "${compose[@]}" build; then
  git reset --hard --quiet "$previous"
  echo "The build failed, so nothing was replaced and no dump was taken. Back at $(git log --oneline -1)." >&2
  exit 1
fi

say "Backing up before starting it"
if ! "${compose[@]}" run --rm backup once; then
  git reset --hard --quiet "$previous"
  echo "The backup failed, so nothing was replaced. Back at $(git log --oneline -1)." >&2
  exit 1
fi
dump=$(find backups/db -name 'keymaker-*.dump' | sort | tail -1)

if "${compose[@]}" up -d --remove-orphans && healthy; then
  docker image prune -f --filter "label=com.docker.compose.project=keymaker" > /dev/null || echo "Pruning the old images failed, which the release doesn't need." >&2
  say "Live: $(git log --oneline -1)"
  cache=$(docker system df --format '{{.Type}} {{.Size}}' | sed -n 's/^Build Cache //p') || cache=''
  echo "Docker build cache: ${cache:-not reported}"
  exit 0
fi

say "Failed or not healthy, rolling back to $(git log --oneline -1 "$previous")"
git reset --hard --quiet "$previous"
"${compose[@]}" stop web keymaker
status=0
ahead=$(unknown_to "$previous") || status=$?
restored=false
if [ "$status" = 2 ]; then
  echo "Could not read the applied migrations, so nothing is restored. The previous release refuses a migration it doesn't know." >&2
elif [ "$status" = 0 ]; then
  say "The database has applied $ahead, which $(git log --oneline -1) doesn't have, so restoring $dump"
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
    echo "Rolled back without a restore, so nothing written meanwhile is lost."
  fi
  exit 1
fi
echo "Not healthy after the rollback, and nothing more was restored. Check: ${compose[*]} logs keymaker web" >&2
exit 1
