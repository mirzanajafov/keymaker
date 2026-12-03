#!/bin/sh
set -eu
mounted="$1" at="$2" name="$3"
k6_image=$(docker compose -f bench/docker-compose.lab.yml config --images | grep '^grafana/k6:')
docker run --rm --init --label keymaker-ci --name "$name" -v "$mounted:$at" --entrypoint sh "$k6_image" "$at/inspect.sh"
echo "every k6 script starts with the settings its runner passes"
