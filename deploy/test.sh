#!/bin/sh
set -eu
unset MSYS_NO_PATHCONV COMPOSE_PROJECT_NAME

work=$(mktemp -d)
trap 'cd / && rm -rf -- "${work:?}"' EXIT
trap 'exit 1' INT TERM

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$work/app/deploy" "$work/bin"
cp "$here/restore.sh" "$here/restore-check.sh" "$work/app/deploy/"

printf '\043!/bin/sh\n' > "$work/bin/sleep"
printf '\043!/bin/sh\n' > "$work/bin/docker"
cat >> "$work/bin/docker" << 'EOF'
echo "$*" >> "$WORK/calls"
release=$(cat release 2> /dev/null || true)
broken() {
  case " $BREAK " in
    *" $1 "*) return 0 ;;
  esac
  return 1
}
unreadable() {
  if [ -e "$WORK/upped" ]; then broken psql; else broken precheck-psql; fi
}
case "$*" in
  "compose config --images") echo postgres:18.6-alpine ;;
  *" run --rm --no-deps backup once") ! broken once ;;
  *" run --rm --no-deps backup restore "*)
    if broken restore; then exit 1; fi
    echo "$*" | sed 's/.* backup restore //' > "$WORK/restored-from"
    echo 0001_start.sql > "$WORK/public"
    echo 0001_start.sql > "$WORK/demo"
    ;;
  *" backup restore-check") ! broken check ;;
  *" run --rm backup once")
    if broken backup; then exit 1; fi
    mkdir -p backups/db
    dump="backups/db/keymaker-$(date +%s%N).dump"
    : > "$dump"
    echo "/$dump" > "$WORK/dumped"
    ;;
  *" build") ! { [ "$release" != old ] && broken build; } ;;
  *" up -d --wait postgres") ;;
  *" up -d --remove-orphans")
    : > "$WORK/upped"
    if [ "$release" = old ]; then
      if broken rollback-up; then
        : > "$WORK/down"
        exit 1
      fi
    elif broken up; then
      exit 1
    elif [ "$release" = migrating ]; then
      printf '0001_start.sql\n0002_more.sql\n' > "$WORK/public"
      printf '0001_start.sql\n0002_more.sql\n' > "$WORK/demo"
    fi
    ;;
  *" exec -T postgres psql "*"pg_tables"*)
    if unreadable; then exit 1; fi
    echo 1
    ;;
  *" exec -T postgres psql "*"public.schema_migrations"*) cat "$WORK/public" ;;
  *" exec -T postgres psql "*"demo.schema_migrations"*) cat "$WORK/demo" ;;
  "inspect "*)
    if [ "$release" = old ]; then
      if [ -e "$WORK/down" ] || broken rollback-health || grep -q 0002 "$WORK/public"; then echo starting; else echo healthy; fi
    elif broken health; then
      echo starting
    else
      echo healthy
    fi
    ;;
  "image prune"*) ! broken prune ;;
  "system df"*) echo "Build Cache 1.23GB" ;;
esac
EOF
chmod +x "$work/bin/docker" "$work/bin/sleep"

run() {
  breaking=$1
  shift
  : > "$work/calls"
  status=0
  output=$(cd "$work/app" && WORK=$work BREAK=$breaking PATH="$work/bin:$PATH" bash "$@" 2>&1) || status=$?
}

expect() {
  case $output in
    *"$2"*) ;;
    *) fail "$1: no \"$2\" in: $output" ;;
  esac
}

line() {
  grep -n -e "$1" "$work/calls" | head -1 | cut -d: -f1
}

run '' deploy/restore.sh ''
[ "$status" != 0 ] || fail "a restore given no dump exited successfully"
expect "a restore given no dump" "no dump was named"
[ ! -s "$work/calls" ] || fail "a restore given no dump still called docker"

run '' deploy/restore.sh backups/db/keymaker-missing.dump
[ "$status" != 0 ] || fail "a restore of a dump that does not exist exited successfully"
expect "a restore of a dump that does not exist" "there is no dump at backups/db/keymaker-missing.dump"
[ ! -s "$work/calls" ] || fail "a restore of a dump that does not exist still called docker"

mkdir -p "$work/app/backups/db"
: > "$work/app/backups/db/keymaker-1.dump"
run '' deploy/restore.sh /elsewhere/keymaker-1.dump
[ "$status" = 0 ] || fail "a restore exited $status: $output"
stopped=$(line ' stop web keymaker backup$')
restored=$(line ' run --rm --no-deps backup restore /backups/db/keymaker-1.dump$')
[ -n "$stopped" ] && [ -n "$restored" ] && [ "$stopped" -lt "$restored" ] || fail "a restore did not stop the web app, the service and the scheduler before restoring"
! grep -q ' up ' "$work/calls" || fail "a restore started containers"
expect "a restore" "The containers stay stopped"

run restore deploy/restore.sh backups/db/keymaker-1.dump
[ "$status" != 0 ] || fail "a failed restore exited successfully"
! grep -q ' up ' "$work/calls" || fail "a failed restore started containers"

rm -rf "$work/app/backups"
run '' deploy/restore-check.sh
[ "$status" = 0 ] || fail "a restore check exited $status: $output"
[ -d "$work/app/backups" ] || fail "a restore check did not make the backups folder before its dump"
dumped=$(line ' run --rm --no-deps backup once$')
started=$(line '^run --detach --rm --name keymaker-restore-check --network keymaker_default ')
checked=$(line ' run --rm --no-deps --env CHECK_HOST=keymaker-restore-check backup restore-check$')
[ -n "$dumped" ] && [ -n "$started" ] && [ -n "$checked" ] && [ "$dumped" -lt "$started" ] && [ "$started" -lt "$checked" ] ||
  fail "a restore check did not take a fresh dump, start its throwaway Postgres and then check, in that order: $(cat "$work/calls")"
[ "$(tail -1 "$work/calls")" = "rm --force --volumes keymaker-restore-check" ] || fail "a restore check did not remove its throwaway Postgres and its volume at the end"

COMPOSE_PROJECT_NAME=keymaker-restore-scratch
export COMPOSE_PROJECT_NAME
run '' deploy/restore-check.sh
unset COMPOSE_PROJECT_NAME
[ "$status" = 0 ] || fail "a restore check in a named compose project exited $status: $output"
[ -n "$(line '^run --detach --rm --name keymaker-restore-check --network keymaker-restore-scratch_default ')" ] ||
  fail "a restore check in the compose project keymaker-restore-scratch did not put its throwaway on that project's network"

run check deploy/restore-check.sh
[ "$status" != 0 ] || fail "a failed restore check exited successfully"
[ "$(tail -1 "$work/calls")" = "rm --force --volumes keymaker-restore-check" ] || fail "a failed restore check left its throwaway Postgres or its volume"

run once deploy/restore-check.sh
[ "$status" != 0 ] || fail "a restore check whose dump failed exited successfully"
! grep -q -- '--name keymaker-restore-check' "$work/calls" || fail "a restore check whose dump failed still started a throwaway Postgres"

git init --quiet --bare "$work/origin.git"
git clone --quiet "$work/origin.git" "$work/repo" 2> /dev/null
cd "$work/repo"
git config user.email deploy-test@example.com
git config user.name "Deploy test"
git config core.autocrlf false
mkdir -p deploy apps/keymaker/migrations apps/web/migrations
cp "$here/deploy.sh" "$here/restore.sh" deploy/
: > apps/keymaker/migrations/0001_start.sql
: > apps/web/migrations/0001_start.sql
echo old > release
git add .
git commit --quiet --message old
git branch --move main
git push --quiet origin main
old=$(git rev-parse HEAD)
git checkout --quiet -b plain
echo plain > release
git commit --quiet --all --message plain
git push --quiet origin plain
plain=$(git rev-parse HEAD)
git checkout --quiet -b migrating "$old"
echo migrating > release
: > apps/keymaker/migrations/0002_more.sql
: > apps/web/migrations/0002_more.sql
git add .
git commit --quiet --message migrating
git push --quiet origin migrating

deploy() {
  breaking=$2
  git checkout --quiet main
  git reset --quiet --hard "$old"
  rm -f "$work/upped" "$work/down" "$work/dumped" "$work/restored-from"
  echo 0001_start.sql > "$work/public"
  echo 0001_start.sql > "$work/demo"
  [ "${3:-}" != migrated ] || printf '0001_start.sql\n0002_more.sql\n' > "$work/public"
  : > "$work/calls"
  status=0
  output=$(WORK=$work BREAK=$breaking DEPLOY_BRANCH=$1 PATH="$work/bin:$PATH" bash deploy/deploy.sh 2>&1) || status=$?
  ups=$(grep -c ' up -d --remove-orphans' "$work/calls" || true)
}

restored_dump() {
  [ -e "$work/restored-from" ]
}

not_deployed() {
  [ "$status" = 1 ] || fail "$1 exited $status: $output"
  [ "$(git rev-parse HEAD)" = "$old" ] || fail "$1 moved the checkout"
  [ "$ups" = 0 ] || fail "$1 replaced containers"
  [ ! -e backups/deploy.lock ] || fail "$1 left the deploy lock behind"
}

rolled_back() {
  [ "$status" = 1 ] || fail "$1 exited $status: $output"
  [ "$(git rev-parse HEAD)" = "$old" ] || fail "$1 did not go back to the old commit"
  [ "$ups" = 2 ] || fail "$1 ran up $ups times instead of once for the release and once for the rollback"
  stopped=$(line ' stop web keymaker$')
  read_at=$(grep -n 'pg_tables' "$work/calls" | tail -1 | cut -d: -f1)
  [ -n "$stopped" ] && [ -n "$read_at" ] && [ "$stopped" -lt "$read_at" ] || fail "$1 read the applied migrations before stopping the web app and the service"
  [ ! -e backups/deploy.lock ] || fail "$1 left the deploy lock behind"
}

rolled_back_without_a_restore() {
  rolled_back "$1"
  ! restored_dump || fail "$1 restored the dump though no migration ran"
  expect "$1" "Rolled back without a restore"
}

deploy main ''
[ "$status" = 0 ] || fail "a deploy with nothing new exited $status: $output"
expect "a deploy with nothing new" "Already at"
[ ! -s "$work/calls" ] || fail "a deploy with nothing new called docker"
[ -d backups ] || fail "a deploy did not make the backups folder before anything else"

mkdir backups/deploy.lock
deploy plain ''
rmdir backups/deploy.lock
[ "$status" = 1 ] || fail "a deploy ran while another held the lock"
expect "a deploy while another holds the lock" "Another deploy holds backups/deploy.lock"
[ ! -s "$work/calls" ] || fail "a deploy that found the lock taken still called docker"

deploy plain ''
[ "$status" = 0 ] || fail "a clean deploy exited $status: $output"
[ "$(git rev-parse HEAD)" = "$plain" ] || fail "a clean deploy is not on the new commit"
[ "$ups" = 1 ] || fail "a clean deploy ran up $ups times"
built=$(line ' build$')
backed_up=$(line ' run --rm backup once$')
started=$(line ' up -d --remove-orphans$')
[ -n "$built" ] && [ -n "$backed_up" ] && [ -n "$started" ] && [ "$built" -lt "$backed_up" ] && [ "$backed_up" -lt "$started" ] ||
  fail "a deploy did not build, then back up, then start: $(cat "$work/calls")"
[ ! -e backups/deploy.lock ] || fail "a clean deploy left the deploy lock behind"
expect "a clean deploy" "Live:"
expect "a clean deploy" "Docker build cache: 1.23GB"

deploy plain prune
[ "$status" = 0 ] || fail "a healthy release whose old images could not be pruned failed the deploy: $output"
expect "a deploy whose prune failed" "Pruning the old images failed"

deploy plain build
not_deployed "a deploy whose build failed"
! grep -q ' backup once$' "$work/calls" || fail "a deploy whose build failed still took a dump"

deploy plain backup
not_deployed "a deploy whose backup failed"

deploy plain '' migrated
not_deployed "a deploy onto a database already past its commit's migrations"
expect "a deploy onto a migrated database" "has applied public.0002_more.sql"
! grep -q ' build$' "$work/calls" || fail "a deploy onto a migrated database still built"

deploy plain precheck-psql
not_deployed "a deploy that could not read the applied migrations"
expect "a deploy that could not read the applied migrations" "nothing was deployed"

deploy plain up
rolled_back_without_a_restore "a release that failed to start"
deploy plain health
rolled_back_without_a_restore "a release that never turns healthy"
deploy migrating up
rolled_back_without_a_restore "a migrating release that failed before it started"

deploy migrating health
rolled_back "a migrating release that never turns healthy"
restored_dump || fail "a rollback past a migration did not restore"
[ "$(cat "$work/restored-from")" = "$(cat "$work/dumped")" ] || fail "a rollback restored $(cat "$work/restored-from"), not the dump this deploy took, $(cat "$work/dumped")"
restored=$(line ' backup restore ')
started=$(grep -n ' up -d --remove-orphans' "$work/calls" | tail -1 | cut -d: -f1)
[ "$restored" -lt "$started" ] || fail "a rollback past a migration started the old release before restoring"
[ "$(cat "$work/public") $(cat "$work/demo")" = "0001_start.sql 0001_start.sql" ] || fail "a rollback past a migration left a migration applied"
expect "a rollback past a migration" "restored in a new epoch"

deploy migrating "health restore"
[ "$status" = 1 ] || fail "a rollback whose restore failed exited $status"
[ "$ups" = 1 ] || fail "a rollback whose restore failed still started the old release on the migrated database"
expect "a rollback whose restore failed" "The restore failed"

deploy migrating "health psql"
[ "$status" = 1 ] || fail "a rollback that could not read the migrations exited $status"
! restored_dump || fail "a rollback that could not read the migrations restored the dump"
expect "a rollback that could not read the migrations" "nothing is restored"
expect "a rollback that could not read the migrations, onto a migrated database" "Not healthy after the rollback"

deploy plain "health psql"
rolled_back "a plain rollback that could not read the migrations"
! restored_dump || fail "a plain rollback that could not read the migrations restored the dump"
expect "a plain rollback that could not read the migrations" "Rolled back without a restore"

deploy plain "health rollback-up"
[ "$status" = 1 ] || fail "a rollback whose previous release failed exited $status"
expect "a rollback whose previous release failed" "The previous release failed too"
expect "a rollback whose previous release failed" "Not healthy after the rollback"

deploy plain "health rollback-health"
[ "$status" = 1 ] || fail "a rollback that never turned healthy exited $status"
! restored_dump || fail "a rollback that never turned healthy restored the dump"
expect "a rollback that never turned healthy" "Not healthy after the rollback"

echo "deploy tests passed: restore.sh stops what writes before it restores and starts nothing, restore-check.sh dumps first and always removes its throwaway Postgres, and deploy.sh takes a lock, refuses a database past its commit, builds before it backs up, rolls back with a restore only when the database holds a migration the old release lacks, and never restores when it can't tell"
