#!/bin/sh
set -eu
unset MSYS_NO_PATHCONV COMPOSE_PROJECT_NAME

work=$(mktemp -d)
trap 'rm -rf -- "${work:?}"' EXIT
trap 'exit 1' INT TERM

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$work/app/deploy" "$work/bin"
cp "$here/restore.sh" "$here/restore-check.sh" "$work/app/deploy/"

printf '\043!/bin/sh\n' > "$work/bin/docker"
cat >> "$work/bin/docker" << 'EOF'
echo "$*" >> "$WORK/calls"
broken() {
  case " $BREAK " in
    *" $1 "*) return 0 ;;
  esac
  return 1
}
case "$*" in
  "compose config --images") echo postgres:18.6-alpine ;;
  *" run --rm --no-deps backup once") ! broken once ;;
  *" run --rm --no-deps backup restore "*) ! broken restore ;;
  *" backup restore-check") ! broken check ;;
esac
EOF
chmod +x "$work/bin/docker"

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

run '' deploy/restore.sh backups/db/keymaker-missing.dump
[ "$status" != 0 ] || fail "a restore of a dump that does not exist exited successfully"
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

echo "deploy tests passed: restore.sh stops what writes before it restores and starts nothing, and restore-check.sh dumps first and always removes its throwaway Postgres"
