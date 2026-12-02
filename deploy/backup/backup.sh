#!/bin/sh
set -eu
umask 077

BACKUPS=/backups
KEEP_DAYS="${KEEP_DAYS:-14}"
RUN_AT="${RUN_AT:-04:00}"
DUMP_TIMEOUT="${DUMP_TIMEOUT:-30m}"
LOCK_WAIT_TIMEOUT="${LOCK_WAIT_TIMEOUT:-1min}"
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
  PGOPTIONS='-c client_min_messages=warning' psql --quiet --no-align --tuples-only --set ON_ERROR_STOP=1 "$@"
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
  timeout --foreground "$DUMP_TIMEOUT" pg_dump --format=custom --no-owner --no-privileges --lock-wait-timeout="$LOCK_WAIT_TIMEOUT" --file="$partial"
  pg_restore --list "$partial" > /dev/null
  mv "$partial" "$target"
  log "database $(du -h "$target" | cut -f1) $target"
  find "$BACKUPS/db" -name 'keymaker-*' -mtime +"$KEEP_DAYS" -delete
  date -u +%Y-%m-%dT%H:%M:%SZ > "$BACKUPS/last-success"
}

restore() {
  file=$1
  target=$PGDATABASE
  restoring="${target}_restoring"
  replaced="${target}_before_$(date -u +%Y%m%d%H%M%S%N)"
  [ -f "$file" ] || fail "there is no dump at $file"
  pg_restore --list "$file" > /dev/null 2>&1 || fail "$file is not a dump pg_restore can read"
  connected=$(sql --dbname=postgres --command="SELECT string_agg(coalesce(nullif(application_name, ''), 'a client') || ' from ' ||
    coalesce(host(client_addr), 'a local socket'), ', ') FROM pg_stat_activity WHERE datname = '$target'")
  [ -z "$connected" ] ||
    fail "$target has clients connected ($connected). Stop the web app and the service first, as deploy/restore.sh does: a service still running would reconnect to the restored database and go on issuing zookies in the epoch it started with."
  exists=$(sql --dbname=postgres --command="SELECT count(*) FROM pg_database WHERE datname = '$target'")
  above=${EPOCH_ABOVE:-0}
  if [ "$exists" = 1 ] && [ "$(sql --command="SELECT to_regclass('public.epochs') IS NOT NULL")" = t ]; then
    live_epoch=$(sql --command="SELECT max(epoch) FROM epochs")
    [ "$live_epoch" -le "$above" ] || above=$live_epoch
  fi
  sql --dbname=postgres --command="DROP DATABASE IF EXISTS $restoring" --command="CREATE DATABASE $restoring"
  pg_restore --dbname="$restoring" --no-owner --no-privileges --single-transaction --exit-on-error "$file"
  epoch=$(sql --dbname="$restoring" --command="INSERT INTO epochs (epoch, started_after_rev)
    SELECT greatest(max(epoch), $above) + 1, (SELECT rev FROM revision_head) FROM epochs RETURNING epoch || ' after revision ' || started_after_rev")
  if [ "$exists" = 1 ]; then
    sql --dbname=postgres --command="ALTER DATABASE $target RENAME TO $replaced; ALTER DATABASE $restoring RENAME TO $target"
    log "restored $file into $target, which now runs in epoch $epoch, and the database it replaced is kept as $replaced"
  else
    sql --dbname=postgres --command="ALTER DATABASE $restoring RENAME TO $target"
    log "restored $file into $target, which now runs in epoch $epoch"
  fi
}

restore_check() {
  file=${1:-$(newest)}
  [ -n "$file" ] || fail "there is no dump to check"
  [ -n "${CHECK_HOST:-}" ] || fail "CHECK_HOST names no throwaway Postgres to restore into"
  source_epoch=$(in_source "SELECT max(epoch) FROM epochs")
  PGHOST="$CHECK_HOST" EPOCH_ABOVE="$source_epoch" sh "$0" restore "$file"
  head=$(in_restore "SELECT rev FROM revision_head")
  latest=$(in_restore "SELECT epoch || ' after ' || started_after_rev FROM epochs ORDER BY epoch DESC LIMIT 1")
  dumped_epoch=$(in_restore "SELECT max(epoch) FROM epochs WHERE epoch < (SELECT max(epoch) FROM epochs)")
  epoch=$((source_epoch > dumped_epoch ? source_epoch + 1 : dumped_epoch + 1))
  source_head=$(in_source "SELECT rev FROM revision_head")
  horizon=$(in_source "SELECT rev FROM gc_horizon")
  [ "$latest" = "$epoch after $head" ] ||
    fail "the restore runs in epoch $latest instead of epoch $epoch after revision $head, above both the source's epoch $source_epoch and the dump's $dumped_epoch"
  [ "$head" -le "$source_head" ] || fail "the dump's head $head is above the source's $source_head"
  [ "$horizon" -le "$head" ] ||
    fail "the source has collected tuple versions up to revision $horizon, past the dump's head $head, so its tuples at that head can't be compared"
  columns="object_type, object_id, relation, subject_type, subject_id, subject_relation, created_rev"
  digest="count(*) || ' ' || md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), ''))"
  restored=$(in_restore "SELECT $digest FROM (SELECT $columns FROM tuples WHERE deleted_rev = $live) t")
  expected=$(in_source "SELECT $digest FROM (SELECT $columns FROM tuples WHERE created_rev <= $head AND deleted_rev > $head) t")
  [ "$restored" = "$expected" ] || fail "the restore's live tuples ($restored) differ from the source's at revision $head ($expected)"
  count=$(echo "$restored" | cut -d' ' -f1)
  md5=$(echo "$restored" | cut -d' ' -f2)
  log "restore check passed: $file restores at head $head, in epoch $epoch, with the source's $count live tuples at that head, MD5 $md5, and the source is at $source_head"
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
