#!/bin/sh
set -eu

work=$(mktemp -d)
trap 'rm -rf -- "${work:?}"' EXIT
trap 'exit 1' INT TERM

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

mkdir -p "$work/app/deploy" "$work/bin"
cp "$(dirname "$0")/init-env.sh" "$work/app/deploy/"
env="$work/app/.env"

openssl_does() {
  printf '\043!/bin/sh\n%s\n' "$1" > "$work/bin/openssl"
  chmod +x "$work/bin/openssl"
}

written() {
  PATH="$work/bin:$PATH" sh "$work/app/deploy/init-env.sh" > /dev/null 2>&1
}

value() {
  sed -n "s/^$1=//p" "$env"
}

openssl_does 'od -An -tx1 -N32 /dev/urandom | tr -d " \n"'
written || fail "init-env.sh failed with a working openssl"
[ "$(stat -c %a "$env")" = 600 ] || fail ".env is mode $(stat -c %a "$env"), not 600"
[ "$(wc -l < "$env" | tr -d ' ')" = 4 ] || fail ".env has other lines than the four it should: $(sed 's/=.*/=.../' "$env")"
for secret in POSTGRES_PASSWORD SERVICE_TOKEN; do
  value "$secret" | grep -qx '[0-9a-f]\{64\}' || fail "$secret is not 64 hex characters"
done
[ "$(value POSTGRES_PASSWORD)" != "$(value SERVICE_TOKEN)" ] || fail "the password and the service token are the same"
[ "$(value BACKUP_UID):$(value BACKUP_GID)" = "$(id -u):$(id -g)" ] || fail "the backup ids are not the user's"

before=$(cat "$env")
if written; then
  fail "init-env.sh wrote over an existing .env"
fi
[ "$(cat "$env")" = "$before" ] || fail "init-env.sh changed an existing .env"

for broken in 'exit 1' 'echo 0123' 'echo zzzz'; do
  rm -f "$env"
  openssl_does "$broken"
  if written; then
    fail "init-env.sh succeeded with an openssl that does $broken"
  fi
  [ ! -e "$env" ] || fail "init-env.sh wrote .env with an openssl that does $broken"
done

echo "init-env tests passed: .env is mode 600 with two distinct 64-hex secrets and the user's ids, an existing one is never written over, and a failing openssl writes nothing"
