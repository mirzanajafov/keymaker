#!/bin/sh
set -eu
corepack enable > /dev/null
timeout 600 pnpm install --frozen-lockfile > /tmp/install.log 2>&1 || {
  status=$?
  tail -40 /tmp/install.log
  [ "$status" -ne 124 ] || echo "pnpm install took over 10 minutes"
  exit 1
}
