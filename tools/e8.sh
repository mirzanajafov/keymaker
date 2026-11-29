#!/bin/sh
set -eu
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

usage='usage: tools/e8.sh <commit> catches|long-run <results directory>'
commit=$(git rev-parse --verify "${1:?$usage}^{commit}")
driver="${2:?$usage}"
out="${3:?$usage}"
case "$driver" in
  catches | long-run) ;;
  *)
    echo "$usage"
    exit 2
    ;;
esac
memory="${E8_MEMORY:-3g}"
postgres_image=$(docker compose config --images | grep '^postgres:')
node_image=$(sed -n 's/^FROM \(node:[^ ]*\).*/\1/p' apps/keymaker/Dockerfile | head -1)
run="keymaker-e8-$(date +%s)-$$"
sampler=''
cleanup() {
  trap '' INT TERM HUP
  [ -z "$sampler" ] || kill "$sampler" 2> /dev/null || true
  docker rm -f "$run-driver" "$run-postgres" > /dev/null 2>&1 || true
  docker network rm "$run" > /dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$out"
docker network create --label keymaker-e8 "$run" > /dev/null
docker run -d --rm --label keymaker-e8 --name "$run-postgres" --network "$run" --tmpfs /var/lib/postgresql \
  -e POSTGRES_USER=keymaker -e POSTGRES_PASSWORD=keymaker "$postgres_image" > /dev/null
tries=0
until docker exec "$run-postgres" pg_isready -h 127.0.0.1 -U keymaker > /dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || {
    echo 'postgres did not start'
    exit 1
  }
  sleep 1
done

(
  while sleep 60; do
    printf '%s postgres_tmpfs_mib=%s %s\n' "$(date +%Y-%m-%dT%H:%M:%S)" \
      "$(docker exec "$run-postgres" du -sm /var/lib/postgresql 2> /dev/null | cut -f1)" \
      "$(docker stats --no-stream --format '{{.Name}}={{.MemUsage}}' "$run-postgres" "$run-driver" 2> /dev/null | tr '\n' ' ')"
  done
) > "$out/samples.log" &
sampler=$!

set +e
git -c core.autocrlf=false archive --format=tar "$commit" | docker run -i --init --label keymaker-e8 --name "$run-driver" --memory "$memory" --network "$run" \
  -e TEST_DATABASE_ADMIN_URL="postgresql://keymaker:keymaker@$run-postgres:5432/postgres" \
  -e E8_DRIVER="$driver" -e E8_COMMIT="$commit" -e E8_RESULTS=/results \
  -e E8_SEEDS -e E8_BUGS -e E8_LONG_SECONDS -e E8_LONG_SEED -e NODE_OPTIONS \
  "$node_image" sh -c '
  set -e
  mkdir /work /results
  tar -x -C /work
  cd /work
  corepack enable > /dev/null
  pnpm install --frozen-lockfile > /tmp/install.log 2>&1 || {
    tail -40 /tmp/install.log
    exit 1
  }
  if [ "$E8_DRIVER" = catches ]; then
    pnpm vitest run --project db proof/test/planted.db.test.ts --reporter=default --reporter=json --outputFile.json=/results/deterministic.json ||
      echo "a deterministic test failed, and its report says which"
  fi
  pnpm vitest run --project e8 "proof/test/$E8_DRIVER.e8.test.ts" --reporter=verbose
'
status=$?
set -e
docker cp "$run-driver:/results/." "$out" > /dev/null
echo "e8 $driver exit=$status, results in $out"
exit "$status"
