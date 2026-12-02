#!/bin/sh
set -eu

BACKUPS=/backups
KEEP_DAYS="${KEEP_DAYS:-14}"
RUN_AT="${RUN_AT:-04:00}"
DUMP_TIMEOUT="${DUMP_TIMEOUT:-30m}"
live=9223372036854775807
partial=

log() {
  printf '{"event":"backup","time":"%s","message":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1"
}

fail() {
  echo "$1" >&2
  exit 1
}

finish() {
  if [ "$?" -ne 0 ]; then
    rm -f "$partial"
    log "FAILED"
  fi
}

sql() {
  psql --quiet --no-align --tuples-only --set ON_ERROR_STOP=1 "$@"
}

in_restore() {
  sql --host="$CHECK_HOST" --command="$1"
}

in_source() {
  sql --command="$1"
}

newest() {
  find "$BACKUPS/db" -name 'keymaker-*.dump' 2> /dev/null | sort | tail -1
}

run_once() {
  stamp=$(date -u +%Y-%m-%dT%H-%M-%SZ)
  target="$BACKUPS/db/keymaker-$stamp.dump"
  partial="$target.partial"
  mkdir -p "$BACKUPS/db"
  timeout --foreground "$DUMP_TIMEOUT" pg_dump --format=custom --no-owner --no-privileges --file="$partial"
  pg_restore --list "$partial" > /dev/null
  mv "$partial" "$target"
  log "database $(du -h "$target" | cut -f1) $target"
  find "$BACKUPS/db" -name 'keymaker-*' -mtime +"$KEEP_DAYS" -delete
  date -u +%Y-%m-%dT%H:%M:%SZ > "$BACKUPS/last-success"
}

restore() {
  file=$1
  [ -f "$file" ] || fail "there is no dump at $file"
  pg_restore --list "$file" > /dev/null 2>&1 || fail "$file is not a dump pg_restore can read"
  target=$PGDATABASE
  restoring="${target}_restoring"
  replaced="${target}_before_$(date -u +%Y%m%d%H%M%S%N)"
  sql --dbname=postgres --command="DROP DATABASE IF EXISTS $restoring" --command="CREATE DATABASE $restoring"
  pg_restore --dbname="$restoring" --no-owner --no-privileges --single-transaction --exit-on-error "$file"
  epoch=$(sql --dbname="$restoring" --command="INSERT INTO epochs (epoch, started_after_rev)
    SELECT max(epoch) + 1, (SELECT rev FROM revision_head) FROM epochs RETURNING epoch || ' after revision ' || started_after_rev")
  kept=
  if [ -n "$(sql --dbname=postgres --command="SELECT 1 FROM pg_database WHERE datname = '$target'")" ]; then
    sql --dbname=postgres --command="SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = '$target'" > /dev/null
    sql --dbname=postgres --command="ALTER DATABASE $target RENAME TO $replaced"
    kept=", and the database it replaced is kept as $replaced"
  fi
  sql --dbname=postgres --command="ALTER DATABASE $restoring RENAME TO $target"
  log "restored $file into $target, which now runs in epoch $epoch$kept"
}

restore_check() {
  file=${1:-$(newest)}
  [ -n "$file" ] || fail "there is no dump to check"
  [ -n "${CHECK_HOST:-}" ] || fail "CHECK_HOST names no throwaway Postgres to restore into"
  PGHOST="$CHECK_HOST" sh "$0" restore "$file"
  head=$(in_restore "SELECT rev FROM revision_head")
  latest=$(in_restore "SELECT epoch || ' ' || started_after_rev FROM epochs ORDER BY epoch DESC LIMIT 1")
  source_epoch=$(in_source "SELECT max(epoch) FROM epochs")
  epoch=$((source_epoch + 1))
  source_head=$(in_source "SELECT rev FROM revision_head")
  horizon=$(in_source "SELECT rev FROM gc_horizon")
  [ "$latest" = "$epoch $head" ] || fail "the restore runs in epoch $latest instead of epoch $epoch after revision $head"
  [ "$head" -le "$source_head" ] || fail "the dump's head $head is above the source's $source_head"
  [ "$horizon" -le "$head" ] ||
    fail "the source has collected tuple versions up to revision $horizon, past the dump's head $head, so its tuples at that head can't be compared"
  columns="object_type, object_id, relation, subject_type, subject_id, subject_relation, created_rev"
  digest="count(*) || ' ' || md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), ''))"
  restored=$(in_restore "SELECT $digest FROM (SELECT $columns FROM tuples WHERE deleted_rev = $live) t")
  expected=$(in_source "SELECT $digest FROM (SELECT $columns FROM tuples WHERE created_rev <= $head AND deleted_rev > $head) t")
  [ "$restored" = "$expected" ] || fail "the restore's live tuples ($restored) differ from the source's at revision $head ($expected)"
  log "restore check passed: $file restores at head $head with the source's ${restored%% *} live tuples at that head, in epoch $epoch, and the source is at $source_head"
}

seconds_until_next_run() {
  now=$(date -u +%s)
  today=$(date -u +%Y-%m-%d)
  next=$(date -u -d "$today $RUN_AT" +%s)
  [ "$next" -gt "$now" ] || next=$((next + 86400))
  echo $((next - now))
}

case "${1:-}" in
  once)
    trap finish EXIT
    run_once
    exit
    ;;
  check)
    [ -n "$(find "$BACKUPS/last-success" -mmin -$((26 * 60)) 2> /dev/null)" ]
    exit
    ;;
  restore)
    trap finish EXIT
    restore "${2:?restore takes the dump to restore}"
    exit
    ;;
  restore-check)
    trap finish EXIT
    restore_check "${2:-}"
    exit
    ;;
esac

trap 'exit 0' TERM INT
log "scheduled daily at $RUN_AT UTC, keeping $KEEP_DAYS days"
while true; do
  sleep "$(seconds_until_next_run)" &
  wait $!
  sh "$0" once || true
done
