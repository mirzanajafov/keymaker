#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

if [ -e .env ]; then
  echo ".env already exists, so nothing was written" >&2
  exit 1
fi
secret() {
  value=$(openssl rand -hex 32 | tr -d '\r\n')
  case $value in
    *[!0-9a-f]*) return 1 ;;
  esac
  [ "$(printf '%s' "$value" | wc -c | tr -d ' ')" = 64 ] && printf '%s' "$value"
}
postgres_password=$(secret) || { echo "openssl gave no 64 hex characters, so nothing was written" >&2; exit 1; }
service_token=$(secret) || { echo "openssl gave no 64 hex characters, so nothing was written" >&2; exit 1; }
umask 077
printf 'POSTGRES_PASSWORD=%s\nSERVICE_TOKEN=%s\nBACKUP_UID=%s\nBACKUP_GID=%s\n' "$postgres_password" "$service_token" "$(id -u)" "$(id -g)" > .env
chmod 600 .env
echo "Wrote .env (mode 600) with POSTGRES_PASSWORD, SERVICE_TOKEN, and BACKUP_UID and BACKUP_GID for the backups folder's owner."
