#!/bin/sh
set -eu
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

postgres_image=$(docker compose config --images | grep '^postgres:')
k6_image=$(docker compose -f bench/docker-compose.lab.yml config --images | grep '^grafana/k6:')
node_image=$(sed -n 's/^FROM \(node:[^ ]*\).*/\1/p' apps/keymaker/Dockerfile | head -1)
run="keymaker-ci-$(date +%s)-$$"
commit=$(git rev-parse HEAD)
cleanup() {
  trap '' INT TERM HUP
  docker rm -f "$run-checks" "$run-k6" "$run-keymaker" "$run-postgres" > /dev/null 2>&1 || true
  docker network rm "$run" > /dev/null 2>&1 || true
  docker volume rm "$run" > /dev/null 2>&1 || true
  docker image rm keymaker:"$run" > /dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
docker network create --label keymaker-ci "$run" > /dev/null
docker volume create --label keymaker-ci "$run" > /dev/null
docker run -d --rm --label keymaker-ci --name "$run-postgres" --network "$run" --tmpfs /var/lib/postgresql \
  -e POSTGRES_USER=keymaker -e POSTGRES_PASSWORD=keymaker "$postgres_image" > /dev/null
tries=0
until docker exec "$run-postgres" pg_isready -h 127.0.0.1 -U keymaker > /dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo 'postgres did not start'; exit 1; }
  sleep 1
done

git -c core.autocrlf=false archive --format=tar "$commit" | docker run -i --rm --init --label keymaker-ci --name "$run-checks" --memory 3g --network "$run" -v "$run:/k6-inits" \
  -e TEST_DATABASE_ADMIN_URL="postgresql://keymaker:keymaker@$run-postgres:5432/postgres" \
  "$node_image" sh -c '
  set -e
  mkdir /work
  tar -x -C /work
  cd /work
  node tools/check-comments.ts
  corepack enable > /dev/null
  timeout 600 pnpm install --frozen-lockfile > /tmp/install.log 2>&1 || {
    status=$?
    tail -40 /tmp/install.log
    [ "$status" -ne 124 ] || echo "pnpm install took over 10 minutes"
    exit 1
  }
  pnpm format:check
  pnpm typecheck
  pnpm lint
  pnpm test
  pnpm test:db
  HARNESS_SECONDS=120 pnpm test:harness
  pnpm build
  pnpm bench:k6-inits /k6-inits
  echo "checks passed on $(node -v), $(uname -sr)"
'

docker run --rm --init --label keymaker-ci --name "$run-k6" -v "$run:/k6-inits" --entrypoint sh "$k6_image" /k6-inits/inspect.sh
echo "every k6 script starts with the settings its runner passes"

git -c core.autocrlf=false archive --format=tar "$commit" |
  timeout 900 docker build --quiet --label keymaker-ci --tag keymaker:"$run" --file apps/keymaker/Dockerfile - > /dev/null
echo "the image builds"

failed() {
  echo "$1"
  docker logs --tail 40 "$run-keymaker" 2>&1
  exit 1
}

running() {
  [ "$(docker inspect -f '{{.State.Running}}' "$run-keymaker")" = true ]
}

docker exec "$run-postgres" createdb -U keymaker image
docker run -d --init --label keymaker-ci --name "$run-keymaker" --network "$run" --memory 256m \
  -e DATABASE_URL="postgresql://keymaker:keymaker@$run-postgres:5432/image" -e SERVICE_TOKEN=ci-only-service-token-not-a-secret -e NO_COLOR=1 \
  keymaker:"$run" > /dev/null
deadline=$(($(date +%s) + 60))
until timeout 5 docker exec "$run-keymaker" node -e \
  "fetch('http://127.0.0.1:3160/health', { signal: AbortSignal.timeout(2000) }).then((r) => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))" \
  > /dev/null 2>&1; do
  if [ "$(date +%s)" -ge "$deadline" ] || ! running; then
    failed 'the image did not answer /health within 60 s'
  fi
  sleep 1
done
sleep 2
logs=$(docker logs "$run-keymaker" 2>&1) || failed 'could not read the service log'
if ! running || printf '%s\n' "$logs" | grep -qF ' ERROR ['; then
  failed 'the service stopped or logged an error once it was healthy'
fi
committed=$(git ls-tree --name-only "$commit" apps/keymaker/migrations/ | sed 's|.*/||' | LC_ALL=C sort)
applied=$(docker exec "$run-postgres" psql -U keymaker -d image -tAc 'SELECT name FROM schema_migrations ORDER BY name COLLATE "C"')
if [ -z "$committed" ] || [ "$applied" != "$committed" ]; then
  printf 'the image applied:\n%s\nbut the commit has:\n%s\n' "$applied" "$committed"
  exit 1
fi
echo "the image migrates and starts"
