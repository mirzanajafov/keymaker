#!/bin/sh
set -eu
export MSYS_NO_PATHCONV=1

usage='usage: KEYMAKER_IMAGE=<the service image> WEB_IMAGE=<the web image> POSTGRES_IMAGE=<the compose file postgres image> sh deploy/backup/test.sh'
keymaker_image=${KEYMAKER_IMAGE:?$usage}
web_image=${WEB_IMAGE:?$usage}
postgres_image=${POSTGRES_IMAGE:?$usage}
here=$(dirname "$0")
probe="$here/../../apps/keymaker/test/restored-service.ts"
name=keymaker-backup-test-$$
token=ci-only-service-token-not-a-secret
cleanup() {
  docker rm --force --volumes "$name-source" "$name-restored" "$name-checked" "$name-keymaker" "$name-web" "$name-scheduler" > /dev/null 2>&1 || true
  docker network rm "$name" > /dev/null 2>&1 || true
  docker volume rm "$name" > /dev/null 2>&1 || true
  docker image rm "$name" > /dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 1' INT TERM

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

grep -qx "FROM $postgres_image" "$here/Dockerfile" || fail "the backup image is not built from $postgres_image, so its pg_dump could be another major version"
docker build --quiet --label keymaker-ci --tag "$name" "$here" > /dev/null
docker network create --label keymaker-ci "$name" > /dev/null
docker volume create --label keymaker-ci "$name" > /dev/null
docker run --rm --volume "$name:/backups" --entrypoint chown "$name" 1000:1000 /backups

server() {
  docker rm --force "$name-$1" > /dev/null 2>&1 || true
  docker run --detach --label keymaker-ci --name "$name-$1" --network "$name" --tmpfs /var/lib/postgresql \
    --env POSTGRES_USER=keymaker --env POSTGRES_PASSWORD=test --env POSTGRES_DB=keymaker "$postgres_image" -c max_prepared_transactions=1 > /dev/null
  timeout 60 sh -c "until docker exec $name-$1 pg_isready --host localhost --username keymaker --quiet; do sleep 1; done" ||
    fail "postgres ($1) did not start within 60 seconds"
}

psql() {
  server=$1
  shift
  docker exec "$server" psql --username keymaker --dbname keymaker --quiet --no-align --tuples-only --set ON_ERROR_STOP=1 "$@"
}

backup() {
  host=$1
  shift
  docker run --rm --user 1000:1000 --network "$name" --volume "$name:/backups" \
    --env PGHOST="$host" --env PGUSER=keymaker --env PGDATABASE=keymaker --env PGPASSWORD=test "$name" "$@"
}

expect() {
  docker run --rm --volume "$name:/backups" --entrypoint sh "$name" -c "$2" || fail "$1"
}

serving() {
  tries=0
  until docker exec "$1" node -e "$2" > /dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -lt 90 ] && [ "$(docker inspect -f '{{.State.Running}}' "$1")" = true ] || return 1
    sleep 1
  done
}

start_keymaker() {
  docker run --detach --init --label keymaker-ci --name "$name-keymaker" --network "$name" --memory 256m \
    --env DATABASE_URL="postgresql://keymaker:test@$name-$1:5432/keymaker" --env SERVICE_TOKEN="$token" --env NO_COLOR=1 "$keymaker_image" > /dev/null
  serving "$name-keymaker" "fetch('http://127.0.0.1:3160/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" ||
    { docker logs --tail 40 "$name-keymaker" >&2; fail "the service did not turn healthy on the $1 database"; }
  case $(docker logs "$name-keymaker" 2>&1) in
    *" ERROR ["*) fail "the service logged an error on the $1 database" ;;
  esac
  docker cp "$probe" "$name-keymaker:/app/restored-service.ts"
}

asked() {
  docker exec "$name-keymaker" node restored-service.ts "$@" 2> /dev/null || fail "the service on the restored database could not be asked"
}

start_web() {
  docker run --detach --init --label keymaker-ci --name "$name-web" --network "$name" --memory 192m --env EDGE_PROXY_HOST=edge-caddy \
    --env DATABASE_URL="postgresql://keymaker:test@$name-$1:5432/keymaker" --env KEYMAKER_URL="http://$name-keymaker:3160" \
    --env KEYMAKER_SERVICE_TOKEN="$token" "$web_image" > /dev/null
  serving "$name-web" "fetch('http://127.0.0.1:3161/').then((r) => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))" ||
    { docker logs --tail 40 "$name-web" >&2; fail "the web app did not serve its front page on the $1 database"; }
}

checked() {
  docker run --rm --user 1000:1000 --network "$name" --volume "$name:/backups" --env PGHOST="$name-source" --env PGUSER=keymaker \
    --env PGDATABASE=keymaker --env PGPASSWORD=test --env CHECK_HOST="$name-checked" "$name" restore-check 2>&1
}

check_passes() {
  output=$(checked) || fail "$1: $output"
  case $output in
    *"restore check passed"*"$2"*) ;;
    *) fail "$1, without saying \"$2\": $output" ;;
  esac
}

check_refuses() {
  if output=$(checked); then
    fail "$1: $output"
  fi
  case $output in
    *"$2"*) ;;
    *) fail "$1 for another reason than \"$2\": $output" ;;
  esac
}

for server in source restored checked; do
  server "$server"
done

nothing_kept='[ -z "$(find /backups/db -name "keymaker-*")" ] && [ ! -e /backups/last-success ]'

if output=$(backup missing.invalid once 2>&1); then
  fail "a backup of a host that does not exist exited successfully"
fi
case $output in
  *'"message":"FAILED"'*) ;;
  *) fail "a backup of a host that does not exist did not run to its own failure: $output" ;;
esac
expect "a failed dump leaves no dump, no partial file and no success mark" "$nothing_kept"
expect "the health check fails before any backup has succeeded" '! backup check'

psql "$name-source" --command 'CREATE TABLE held (id int)' --command 'BEGIN' --command 'LOCK TABLE held' --command "PREPARE TRANSACTION 'held'"
if output=$(docker run --rm --user 1000:1000 --network "$name" --volume "$name:/backups" --env PGHOST="$name-source" --env PGUSER=keymaker \
  --env PGDATABASE=keymaker --env PGPASSWORD=test --env LOCK_WAIT_TIMEOUT=2s "$name" once 2>&1); then
  fail "a dump behind a lock exited successfully"
fi
dumping=$(psql "$name-source" --command "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'pg_dump'")
psql "$name-source" --command "ROLLBACK PREPARED 'held'" --command 'DROP TABLE held'
case $output in
  *'"message":"FAILED"'*) ;;
  *) fail "a dump behind a lock did not run to its own failure: $output" ;;
esac
[ "$dumping" = 0 ] || fail "a dump that gave up on a lock left $dumping backends behind"
expect "a dump that gives up on a lock leaves nothing behind" "$nothing_kept"

start_keymaker source
start_web source
docker rm --force "$name-web" "$name-keymaker" > /dev/null
psql "$name-source" --command "
  INSERT INTO revisions (rev, written_at) SELECT rev, now() FROM generate_series(1, 3) AS rev;
  INSERT INTO tuples (object_type, object_id, relation, subject_type, subject_id, subject_relation, created_rev, deleted_rev) VALUES
    ('document', 'k7f2q9/roadmap', 'owner', 'user', 'k7f2q9/alice', '', 1, DEFAULT),
    ('document', 'k7f2q9/roadmap', 'viewer', 'user', 'k7f2q9/bob', '', 1, 3),
    ('document', 'k7f2q9/roadmap', 'viewer', 'group', 'k7f2q9/eng', 'member', 2, DEFAULT),
    ('group', 'k7f2q9/eng', 'member', 'user', 'k7f2q9/charlie', '', 2, DEFAULT);
  UPDATE revision_head SET rev = 3;
  INSERT INTO demo.sandboxes (id, written_at, written_epoch, written_revision) VALUES ('k7f2q9', 'AQAAAAEAAAAAAAAAAw', 1, 3);
  INSERT INTO demo.sessions (token_hash, sandbox_id) VALUES (sha256('a session'::bytea), 'k7f2q9');
  INSERT INTO demo.documents (sandbox_id, name, title) VALUES ('k7f2q9', 'roadmap', 'Roadmap');
  INSERT INTO demo.versions (sandbox_id, document, number, body, author, zookie) VALUES ('k7f2q9', 'roadmap', 1, 'Sharing ships in March.', 'alice', 'AQAAAAEAAAAAAAAAAw')" ||
  fail "the source could not be seeded"

backup "$name-source" once > /dev/null
expect "a good backup is marked successful and every dump is readable" \
  '[ -s /backups/last-success ] && ls /backups/db/*.dump | xargs -n 1 pg_restore --list > /dev/null'
expect "dumps and the success mark can be read only by their owner" \
  '[ "$(stat -c %a /backups/db /backups/last-success /backups/db/*.dump | sort -u | tr "\n" " ")" = "600 700 " ]'
expect "the health check passes after a good backup" 'backup check'
dump=$(docker run --rm --volume "$name:/backups" --entrypoint sh "$name" -c 'ls /backups/db/*.dump | tail -1')

backup "$name-restored" restore "$dump" > /dev/null || fail "the dump did not restore into an empty server"
tables="SELECT schemaname || '.' || tablename FROM pg_tables WHERE schemaname IN ('public', 'demo') ORDER BY 1"
[ "$(psql "$name-source" --command "$tables")" = "$(psql "$name-restored" --command "$tables")" ] || fail "the restore has other tables than the source"
for table in $(psql "$name-source" --command "$tables"); do
  [ "$table" != public.epochs ] || continue
  rows="SELECT count(*) || ' ' || md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) FROM $table t"
  [ "$(psql "$name-source" --command "$rows")" = "$(psql "$name-restored" --command "$rows")" ] || fail "$table's rows differ after the restore"
done
epochs="SELECT string_agg(epoch || ' after ' || started_after_rev, ', ' ORDER BY epoch) FROM epochs"
kept="SELECT count(*) FROM pg_database WHERE datname LIKE 'keymaker_before_%'"
[ "$(psql "$name-restored" --command "$epochs")" = "1 after 0, 2 after 3" ] ||
  fail "the restore runs in epochs $(psql "$name-restored" --command "$epochs"), not a new epoch 2 after the restored head 3"
[ "$(psql "$name-restored" --command "$kept")" = 1 ] || fail "the restore did not keep the database it replaced"
if backup "$name-restored" restore /backups/last-success > /dev/null 2>&1; then
  fail "restoring a file that is not a dump exited successfully"
fi
[ "$(psql "$name-restored" --command "$epochs")" = "1 after 0, 2 after 3" ] || fail "a refused restore changed the database"

digest=$(psql "$name-source" --command "SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) FROM (SELECT object_type, object_id, relation,
  subject_type, subject_id, subject_relation, created_rev FROM tuples WHERE created_rev <= 3 AND deleted_rev > 3) t")
check_passes "the restore check refused a good dump" "head 3, in epoch 2, with the source's 3 live tuples at that head, MD5 $digest, and the source is at 3"
check_refuses "the restore check passed although its throwaway already held a newer epoch" "runs in epoch 3 after 3 instead of epoch 2 after revision 3"
psql "$name-source" --command "
  INSERT INTO revisions (rev, written_at) VALUES (4, now());
  INSERT INTO tuples (object_type, object_id, relation, subject_type, subject_id, created_rev) VALUES ('group', 'k7f2q9/eng', 'member', 'user', 'k7f2q9/dana', 4);
  UPDATE revision_head SET rev = 4"
server checked
check_passes "the restore check refused a good dump once the source had moved on" "and the source is at 4"
psql "$name-source" --command 'UPDATE gc_horizon SET rev = 4'
server checked
check_refuses "the restore check compared a dump older than the source's GC horizon" "collected tuple versions up to revision 4, past the dump's head 3"
psql "$name-source" --command 'UPDATE gc_horizon SET rev = 0' --command "UPDATE tuples SET subject_id = 'k7f2q9/mallory' WHERE subject_id = 'k7f2q9/charlie'"
server checked
check_refuses "the restore check passed a dump whose tuples differ from the source's at its head" "differ from the source's at revision 3"

start_keymaker restored
verdicts=$(asked --write 1:3 1:4)
[ "$verdicts" = "charlie true at 2:3, wrote 2:4, 1:3 200, 1:4 400 revision_from_future" ] ||
  fail "the restored service answered \"$verdicts\", where a zookie the dump kept should pass and one it lost should be refused"
if output=$(backup "$name-restored" restore "$dump" 2>&1); then
  fail "a restore went ahead while the service was connected"
fi
case $output in
  *"has clients connected"*) ;;
  *) fail "a restore under a connected service failed for another reason: $output" ;;
esac
[ "$(psql "$name-restored" --command "$epochs")" = "1 after 0, 2 after 3" ] || fail "a restore refused for a connected client changed the database"
docker rm --force "$name-keymaker" > /dev/null
tries=0
while [ "$(psql "$name-restored" --command "SELECT count(*) FROM pg_stat_activity WHERE datname = 'keymaker' AND pid <> pg_backend_pid()")" != 0 ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || fail "the stopped service's connections did not close within 30 seconds"
  sleep 1
done
backup "$name-restored" restore "$dump" > /dev/null || fail "the dump did not restore over a database that had moved on"
[ "$(psql "$name-restored" --command "$epochs")" = "1 after 0, 3 after 3" ] ||
  fail "restoring over epoch 2 runs in epochs $(psql "$name-restored" --command "$epochs"), not a new epoch 3 above the live one"
[ "$(psql "$name-restored" --command "$kept")" = 2 ] || fail "the second restore did not keep the database it replaced"
start_keymaker restored
verdicts=$(asked 2:4 1:3)
[ "$verdicts" = "charlie true at 3:3, 2:4 400 revision_from_future, 1:3 200" ] ||
  fail "after a second restore the service answered \"$verdicts\", where the replaced epoch 2 should be refused"
start_web restored

expect "the health check fails once the last good backup is over 26 hours old" 'touch -d "27 hours ago" /backups/last-success && ! backup check'

docker run --detach --label keymaker-ci --name "$name-scheduler" --user 1000:1000 --volume "$name:/backups" "$name" > /dev/null
timeout 30 sh -c "until docker logs $name-scheduler 2>&1 | grep -q scheduled; do sleep 1; done" || fail "the scheduler did not start within 30 seconds"
docker stop "$name-scheduler" > /dev/null
[ "$(docker inspect --format '{{.State.ExitCode}}' "$name-scheduler")" = 0 ] || fail "the scheduler was killed instead of stopping on SIGTERM"

echo "backup tests passed: a dump of both schemas restores table for table into an epoch above the live and dumped ones, refuses to run under a connected client, the restore check compares it with the source at its head, and the restored service refuses zookies from the history it replaced"
