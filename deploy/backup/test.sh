#!/bin/sh
set -eu
export MSYS_NO_PATHCONV=1

usage='usage: KEYMAKER_IMAGE=<the service image> WEB_IMAGE=<the web image> POSTGRES_IMAGE=<the compose file postgres image> sh deploy/backup/test.sh'
keymaker_image=${KEYMAKER_IMAGE:?$usage}
web_image=${WEB_IMAGE:?$usage}
postgres_image=${POSTGRES_IMAGE:?$usage}
here=$(cd "$(dirname "$0")" && pwd)
name=keymaker-backup-test-$$
token=ci-only-service-token-not-a-secret
cleanup() {
  docker rm --force "$name-source" "$name-restored" "$name-checked" "$name-keymaker" "$name-web" "$name-scheduler" > /dev/null 2>&1 || true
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

for server in source restored checked; do
  docker run --detach --label keymaker-ci --name "$name-$server" --network "$name" --tmpfs /var/lib/postgresql \
    --env POSTGRES_USER=keymaker --env POSTGRES_PASSWORD=test --env POSTGRES_DB=keymaker "$postgres_image" -c max_prepared_transactions=1 > /dev/null
  timeout 60 sh -c "until docker exec $name-$server pg_isready --host localhost --username keymaker --quiet; do sleep 1; done" ||
    fail "postgres ($server) did not start within 60 seconds"
done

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
}

start_web() {
  docker run --detach --init --label keymaker-ci --name "$name-web" --network "$name" --memory 192m --env EDGE_PROXY_HOST=edge-caddy \
    --env DATABASE_URL="postgresql://keymaker:test@$name-$1:5432/keymaker" --env KEYMAKER_URL="http://$name-keymaker:3160" \
    --env KEYMAKER_SERVICE_TOKEN="$token" "$web_image" > /dev/null
  serving "$name-web" "fetch('http://127.0.0.1:3161/').then((r) => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))" ||
    { docker logs --tail 40 "$name-web" >&2; fail "the web app did not serve its front page on the $1 database"; }
}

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
status=0
docker run --rm --user 1000:1000 --network "$name" --volume "$name:/backups" --env PGHOST="$name-source" --env PGUSER=keymaker \
  --env PGDATABASE=keymaker --env PGPASSWORD=test --env DUMP_TIMEOUT=3s "$name" once > /dev/null 2>&1 || status=$?
psql "$name-source" --command "ROLLBACK PREPARED 'held'" --command 'DROP TABLE held'
[ "$status" -eq 124 ] || fail "a dump stuck behind a lock ended with $status, not the timeout's 124"
expect "a dump stuck behind a lock is given up and leaves nothing behind" "$nothing_kept"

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
[ "$(psql "$name-restored" --command "$epochs")" = "1 after 0, 2 after 3" ] ||
  fail "the restore runs in epochs $(psql "$name-restored" --command "$epochs"), not a new epoch 2 after the restored head 3"
[ -n "$(psql "$name-restored" --command "SELECT 1 FROM pg_database WHERE datname LIKE 'keymaker_before_%'")" ] ||
  fail "the restore did not keep the database it replaced"

if backup "$name-restored" restore /backups/last-success > /dev/null 2>&1; then
  fail "restoring a file that is not a dump exited successfully"
fi
[ "$(psql "$name-restored" --command "$epochs")" = "1 after 0, 2 after 3" ] || fail "a refused restore changed the database"

checked() {
  docker run --rm --user 1000:1000 --network "$name" --volume "$name:/backups" --env PGHOST="$name-source" --env PGUSER=keymaker \
    --env PGDATABASE=keymaker --env PGPASSWORD=test --env CHECK_HOST="$name-checked" "$name" restore-check 2>&1
}
output=$(checked) || fail "the restore check refused a good dump: $output"
case $output in
  *"restore check passed"*"head 3 with the source's 3 live tuples"*"in epoch 2, and the source is at 3"*) ;;
  *) fail "the restore check passed without saying what it compared: $output" ;;
esac
psql "$name-source" --command "
  INSERT INTO revisions (rev, written_at) VALUES (4, now());
  INSERT INTO tuples (object_type, object_id, relation, subject_type, subject_id, created_rev) VALUES ('group', 'k7f2q9/eng', 'member', 'user', 'k7f2q9/dana', 4);
  UPDATE revision_head SET rev = 4"
output=$(checked) || fail "the restore check refused a good dump once the source had moved on: $output"
case $output in
  *"and the source is at 4"*) ;;
  *) fail "the restore check did not compare against the source at the dump's head: $output" ;;
esac
psql "$name-source" --command "UPDATE tuples SET subject_id = 'k7f2q9/mallory' WHERE subject_id = 'k7f2q9/charlie'"
if output=$(checked); then
  fail "the restore check passed a dump whose tuples differ from the source's at its head"
fi
case $output in
  *"differ from the source's at revision 3"*) ;;
  *) fail "the restore check failed for another reason than the differing tuples: $output" ;;
esac

start_keymaker restored
logs=$(docker logs "$name-keymaker" 2>&1)
case $logs in
  *" ERROR ["*) fail "the service logged an error on the restored database: $logs" ;;
esac
verdicts=$(docker exec --workdir /app "$name-keymaker" node --input-type=module -e "
const { decodeZookie, encodeZookie } = await import('@keymaker/zookie')
const call = (path, body) => fetch('http://127.0.0.1:3160/v1/' + path, {
  method: 'POST', headers: { authorization: 'Bearer $token', 'content-type': 'application/json' }, body: JSON.stringify(body),
}).then(async (response) => ({ status: response.status, body: await response.json() }))
const check = (subject, consistency) => call('check', { resource: 'document:k7f2q9/roadmap', permission: 'view', subject, consistency })
const charlie = await check('user:k7f2q9/charlie', { mode: 'fully_consistent' })
const hash = String.fromCharCode(35)
const written = await call('write', { updates: [{ op: 'touch', tuple: 'document:k7f2q9/roadmap' + hash + 'viewer@user:k7f2q9/dana' }] })
const kept = await check('user:k7f2q9/charlie', { mode: 'at_least_as_fresh', zookie: encodeZookie({ epoch: 1, revision: 3n }) })
const lost = await check('user:k7f2q9/charlie', { mode: 'at_least_as_fresh', zookie: encodeZookie({ epoch: 1, revision: 4n }) })
console.log([
  'charlie ' + charlie.body.allowed + ' in epoch ' + decodeZookie(charlie.body.checkedAt).epoch,
  'write ' + String(decodeZookie(written.body.writtenAt).epoch) + ' ' + String(decodeZookie(written.body.writtenAt).revision),
  'kept ' + kept.status,
  'lost ' + lost.status + ' ' + lost.body.code,
].join(', '))") || fail "the restored service could not be asked"
[ "$verdicts" = "charlie true in epoch 2, write 2 4, kept 200, lost 400 revision_from_future" ] ||
  fail "the restored service answered $verdicts, where a zookie the restore kept should pass and one it lost should be refused"
start_web restored

expect "the health check fails once the last good backup is over 26 hours old" 'touch -d "27 hours ago" /backups/last-success && ! backup check'

docker run --detach --label keymaker-ci --name "$name-scheduler" --user 1000:1000 --volume "$name:/backups" "$name" > /dev/null
timeout 30 sh -c "until docker logs $name-scheduler 2>&1 | grep -q scheduled; do sleep 1; done" || fail "the scheduler did not start within 30 seconds"
docker stop "$name-scheduler" > /dev/null
[ "$(docker inspect --format '{{.State.ExitCode}}' "$name-scheduler")" = 0 ] || fail "the scheduler was killed instead of stopping on SIGTERM"

echo "backup tests passed: a dump of both schemas restores table for table into a new epoch, the restore check compares it with the source at its head, and the restored service keeps the zookies the dump kept and refuses the ones it lost"
