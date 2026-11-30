#!/bin/sh
set -eu
export MSYS_NO_PATHCONV=1

usage='usage: tools/e8.sh <commit> catches|long-run <results directory>'
driver="${2:?$usage}"
case "$driver" in
  catches | long-run) ;;
  *) echo "$usage"; exit 2 ;;
esac
[ ! -e "${3:?$usage}" ] || { echo "$3 already exists, and a run never writes into an earlier run's results"; exit 2; }
mkdir -p "$3"
out=$(cd "$3" && { pwd -W 2> /dev/null || pwd; })
cd "$(dirname "$0")/.."
commit=$(git rev-parse --verify "${1:?$usage}^{commit}")
memory="${E8_MEMORY:-3g}"

diagnosis=
if [ -n "${E8_HEAP_SNAPSHOTS:-}" ]; then
  diagnosis="heap snapshots at minutes $E8_HEAP_SNAPSHOTS stall the worker for seconds, so this run is a diagnosis and its verdict is not an E8 result"
  echo "$diagnosis"
fi

lab=e8
. tools/lab.sh
lab_containers="$run-driver"
if [ -n "$diagnosis" ]; then trap 'cleanup; echo "$diagnosis"' EXIT; fi

driver_memory_stat() {
  docker exec "$run-driver" cat /sys/fs/cgroup/memory.stat 2> /dev/null |
    awk '$1 ~ /^(anon|file|kernel|shmem|active_file|inactive_file)$/ { printf "driver_%s_mib=%.0f ", $1, $2 / 1048576 }'
}

driver_node_rss() {
  docker exec "$run-driver" sh -c 'for process in /proc/[0-9]*; do
    grep -q "^Name:[[:space:]]*node\$" "$process/status" 2> /dev/null || continue
    script=$(tr "\0" "\n" < "$process/cmdline" | sed -n 2p)
    awk -v pid="$(basename "$process")" -v script="$(basename "$script")" "/^VmRSS:/ { printf \"node_%s_%s_rss_mib=%.0f \", pid, script, \$2 / 1024 }" "$process/status"
  done' 2> /dev/null
}

(
  while docker inspect "$run-postgres" > /dev/null 2>&1; do
    printf '%s postgres_tmpfs_mib=%s postgres_memory=%s driver_memory=%s %s%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      "$(docker exec "$run-postgres" du -sm /var/lib/postgresql 2> /dev/null | cut -f1)" \
      "$(docker stats --no-stream --format '{{.MemUsage}}' "$run-postgres" 2> /dev/null)" \
      "$(docker stats --no-stream --format '{{.MemUsage}}' "$run-driver" 2> /dev/null)" \
      "$(driver_memory_stat)" \
      "$(driver_node_rss)"
    sleep 60
  done
) >> "$out/samples.log" &

git -c core.autocrlf=false archive --format=tar "$commit" | docker run -i --rm --init --label keymaker-e8 --name "$run-driver" --memory "$memory" --network "$run" -v "$out:/results" \
  -e TEST_DATABASE_ADMIN_URL="$admin_url" -e E8_DRIVER="$driver" -e E8_COMMIT="$commit" -e E8_RESULTS=/results \
  -e E8_SEEDS -e E8_BUGS -e E8_LONG_SECONDS -e E8_LONG_SEED -e E8_HEAP_SNAPSHOTS -e NODE_OPTIONS \
  "$node_image" sh -c '
  set -e
  mkdir /work
  tar -x -C /work
  cd /work
  sh tools/install.sh
  if [ "$E8_DRIVER" = catches ]; then
    pnpm vitest run --project db proof/test/planted.db.test.ts --reporter=default --reporter=json --outputFile.json=/results/deterministic.json ||
      echo "a deterministic test failed, and its report says which"
  fi
  pnpm vitest run --project e8 "proof/test/$E8_DRIVER.e8.test.ts" --reporter=verbose
'
echo "e8 $driver finished, results in $out"
