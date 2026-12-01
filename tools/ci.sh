#!/bin/sh
set -eu
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

lab=ci
. tools/lab.sh
k6_image=$(docker compose -f bench/docker-compose.lab.yml config --images | grep '^grafana/k6:')
commit=$(git rev-parse HEAD)
lab_containers="$run-checks $run-k6 $run-keymaker $run-web $run-edge"
lab_images="keymaker:$run keymaker-web:$run"
docker volume create --label keymaker-ci "$run" > /dev/null

git -c core.autocrlf=false archive --format=tar "$commit" | docker run -i --rm --init --label keymaker-ci --name "$run-checks" --memory 3g --network "$run" -v "$run:/k6-inits" \
  -e TEST_DATABASE_ADMIN_URL="$admin_url" \
  "$node_image" sh -c '
  set -e
  mkdir /work
  tar -x -C /work
  cd /work
  node tools/check-comments.ts
  sh tools/install.sh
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
  docker logs --tail 40 "$2" 2>&1
  exit 1
}

running() {
  [ "$(docker inspect -f '{{.State.Running}}' "$1")" = true ]
}

docker exec "$run-postgres" createdb -U keymaker image
docker run -d --init --label keymaker-ci --name "$run-keymaker" --network "$run" --memory 256m \
  -e DATABASE_URL="postgresql://keymaker:keymaker@$run-postgres:5432/image" -e SERVICE_TOKEN=ci-only-service-token-not-a-secret -e NO_COLOR=1 \
  keymaker:"$run" > /dev/null
deadline=$(($(date +%s) + 60))
until timeout 5 docker exec "$run-keymaker" node -e \
  "fetch('http://127.0.0.1:3160/health', { signal: AbortSignal.timeout(2000) }).then((r) => process.exit(r.status === 200 ? 0 : 1), () => process.exit(1))" \
  > /dev/null 2>&1; do
  if [ "$(date +%s)" -ge "$deadline" ] || ! running "$run-keymaker"; then
    failed 'the image did not answer /health within 60 s' "$run-keymaker"
  fi
  sleep 1
done
sleep 2
logs=$(docker logs "$run-keymaker" 2>&1) || failed 'could not read the service log' "$run-keymaker"
if ! running "$run-keymaker" || printf '%s\n' "$logs" | grep -qF ' ERROR ['; then
  failed 'the service stopped or logged an error once it was healthy' "$run-keymaker"
fi
committed=$(git ls-tree --name-only "$commit" apps/keymaker/migrations/ | sed 's|.*/||' | LC_ALL=C sort)
applied=$(docker exec "$run-postgres" psql -U keymaker -d image -tAc 'SELECT name FROM schema_migrations ORDER BY name COLLATE "C"')
if [ -z "$committed" ] || [ "$applied" != "$committed" ]; then
  printf 'the image applied:\n%s\nbut the commit has:\n%s\n' "$applied" "$committed"
  exit 1
fi
echo "the image migrates and starts"

git -c core.autocrlf=false archive --format=tar "$commit" |
  timeout 900 docker build --quiet --label keymaker-ci --tag keymaker-web:"$run" --file apps/web/Dockerfile - > /dev/null
echo "the web image builds, at $(docker image inspect -f '{{.Size}}' keymaker-web:"$run" | awk '{ printf "%.0f", $1 / 1048576 }') MB"
docker run -d --init --label keymaker-ci --name "$run-web" --network "$run" --memory 192m -e EDGE_PROXY_HOST=edge-caddy keymaker-web:"$run" > /dev/null
deadline=$(($(date +%s) + 60))
until timeout 5 docker exec "$run-web" node -e \
  "fetch('http://127.0.0.1:3161/', { signal: AbortSignal.timeout(2000) }).then(async (r) => process.exit(r.status === 200 && (await r.text()).includes('Keymaker') ? 0 : 1), () => process.exit(1))" \
  > /dev/null 2>&1; do
  if [ "$(date +%s)" -ge "$deadline" ] || ! running "$run-web"; then
    failed 'the web image did not serve its front page from loopback within 60 s' "$run-web"
  fi
  sleep 1
done
timeout 5 docker exec "$run-web" node -e \
  "fetch('http://127.0.0.1:3161/api/health', { headers: { 'x-forwarded-for': '203.0.113.9', 'x-keymaker-visitor': '198.51.100.7' }, signal: AbortSignal.timeout(2000) }).then(async (r) => process.exit(r.status === 200 && (await r.json()).visitorAddress === null ? 0 : 1), () => process.exit(1))" \
  > /dev/null 2>&1 || failed 'the web image named a visitor for its own loopback request' "$run-web"
timeout 20 docker exec "$run-keymaker" node -e \
  "fetch('http://$run-web:3161/', { signal: AbortSignal.timeout(15000) }).then((r) => process.exit(r.status === 403 ? 0 : 1), () => process.exit(1))" \
  > /dev/null 2>&1 || failed 'the web image did not answer a peer that is not the edge proxy with 403 within 15 s' "$run-web"
docker run -d --init --label keymaker-ci --name "$run-edge" --network "$run" --network-alias edge-caddy "$node_image" sleep 600 > /dev/null
deadline=$(($(date +%s) + 30))
until timeout 20 docker exec "$run-edge" node -e \
  "fetch('http://$run-web:3161/api/health', { headers: { 'x-forwarded-for': '10.0.0.1, 203.0.113.9' }, signal: AbortSignal.timeout(15000) }).then(async (r) => process.exit(r.status === 200 && (await r.json()).visitorAddress === '203.0.113.9' ? 0 : 1), () => process.exit(1))" \
  > /dev/null 2>&1; do
  if [ "$(date +%s)" -ge "$deadline" ] || ! running "$run-web"; then
    failed 'the web image did not pass the address edge-caddy saw on to Next within 30 s' "$run-web"
  fi
  sleep 1
done
sleep 2
web_logs=$(docker logs "$run-web" 2>&1) || failed 'could not read the web log' "$run-web"
if ! running "$run-web" || printf '%s\n' "$web_logs" | grep -qE 'Error|⨯'; then
  failed 'the web image stopped or logged an error once it served' "$run-web"
fi
echo "the web image serves its front page from loopback, names no visitor for it whatever its headers say, refuses any other peer, and passes the address edge-caddy saw on to Next"
