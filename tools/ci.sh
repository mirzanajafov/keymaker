#!/bin/sh
set -eu
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

lab=ci
. tools/lab.sh
commit=$(git rev-parse HEAD)
lab_containers="$run-checks $run-k6"
docker volume create --label keymaker-ci "$run" > /dev/null

git -c core.autocrlf=false archive --format=tar "$commit" | docker run -i --rm --init --label keymaker-ci --name "$run-checks" --memory 3g --network "$run" -v "$run:/k6-inits" \
  -e TEST_DATABASE_ADMIN_URL="$admin_url" \
  "$node_image" sh -c 'mkdir /work && tar -x -C /work && cd /work && sh tools/checks.sh /k6-inits'

sh tools/inspect-k6-inits.sh "$run" /k6-inits "$run-k6"

. tools/image-tests.sh
