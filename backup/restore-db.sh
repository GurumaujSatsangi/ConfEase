#!/usr/bin/env bash
# Restore a ConfEase Postgres snapshot produced by backup-db.sh.
#
# Usage:
#   ./restore-db.sh <path-to-snapshot.sql.gz.gpg> [target-db-name]
#
# If target-db-name is omitted, restores into DB_NAME from .env (DANGEROUS on
# a live server - prefer restoring into a fresh/empty database to verify the
# snapshot first, then swap it in).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/../.env}"
SNAPSHOT="${1:?Usage: restore-db.sh <snapshot.sql.gz.gpg> [target-db-name]}"

if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

: "${DB_USER:?DB_USER not set}"
: "${DB_HOST:?DB_HOST not set}"
: "${DB_PORT:=5432}"
TARGET_DB="${2:-${DB_NAME:?DB_NAME not set}}"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

DECRYPTED="$TMP_DIR/$(basename "${SNAPSHOT%.gpg}")"
echo "Decrypting $SNAPSHOT"
gpg --batch --yes --output "$DECRYPTED" --decrypt "$SNAPSHOT"

echo "Restoring into database: $TARGET_DB on $DB_HOST:$DB_PORT"
read -r -p "This will run the dump's SQL against '$TARGET_DB'. Continue? [y/N] " CONFIRM
if [[ "$CONFIRM" != "y" && "$CONFIRM" != "Y" ]]; then
  echo "Aborted."
  exit 1
fi

gunzip -c "$DECRYPTED" | PGPASSWORD="${DB_PASSWORD:-}" psql \
  -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$TARGET_DB"

echo "Restore complete."
