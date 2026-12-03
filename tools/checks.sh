#!/bin/sh
set -eu
k6_inits="$1"
node tools/check-comments.ts
sh deploy/init-env.test.sh
sh tools/install.sh
pnpm format:check
pnpm typecheck
NODE_OPTIONS=--max-old-space-size=2560 pnpm lint
pnpm test
pnpm test:db
HARNESS_SECONDS=120 pnpm test:harness
pnpm build
pnpm bench:k6-inits "$k6_inits"
echo "checks passed on $(node -v), $(uname -sr)"
