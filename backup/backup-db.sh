#!/usr/bin/env bash
# Nightly ConfEase Postgres backup: dump -> gzip -> GPG-encrypt -> upload to
# Google Drive via rclone -> prune old local + remote copies.
#
# Run via cron at 12:30 AM on the server hosting Postgres (dsc.dei.ac.in):
#   30 0 * * * /path/to/ConfEase/backup/backup-db.sh >> /var/log/confease-backup.log 2>&1
#
# Requires (one-time setup, see backup/README.md):
#   - rclone configured with a remote named "gdrive" (rclone config)
#   - a GPG recipient key imported on this machine, OR a passphrase-based
#     symmetric key set via BACKUP_GPG_RECIPIENT / BACKUP_GPG_PASSPHRASE
#   - the app's existing .env file (for DB connection details) readable by
#     whatever user/cron job runs this script
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/../.env}"
LOCAL_BACKUP_DIR="${LOCAL_BACKUP_DIR:-$SCRIPT_DIR/snapshots}"
RCLONE_REMOTE="${RCLONE_REMOTE:-gdrive}"
RCLONE_REMOTE_DIR="${RCLONE_REMOTE_DIR:-confease-backups}"
RETENTION_DAYS="${RETENTION_DAYS:-30}"

if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

: "${DB_NAME:?DB_NAME not set (check .env or ENV_FILE)}"
: "${DB_USER:?DB_USER not set (check .env or ENV_FILE)}"
: "${DB_HOST:?DB_HOST not set (check .env or ENV_FILE)}"
: "${DB_PORT:=5432}"
: "${BACKUP_GPG_RECIPIENT:=}"
: "${BACKUP_GPG_PASSPHRASE:=}"

if [[ -z "$BACKUP_GPG_RECIPIENT" && -z "$BACKUP_GPG_PASSPHRASE" ]]; then
  echo "ERROR: set either BACKUP_GPG_RECIPIENT (public-key encryption) or" >&2
  echo "       BACKUP_GPG_PASSPHRASE (symmetric encryption) before running." >&2
  exit 1
fi

mkdir -p "$LOCAL_BACKUP_DIR"

TIMESTAMP="$(date +%Y-%m-%dT%H-%M-%S)"
DUMP_FILE="$LOCAL_BACKUP_DIR/confease-$TIMESTAMP.sql.gz"
ENC_FILE="$DUMP_FILE.gpg"

echo "[$TIMESTAMP] Starting pg_dump of $DB_NAME@$DB_HOST:$DB_PORT"
PGPASSWORD="${DB_PASSWORD:-}" pg_dump \
  -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" \
  --format=plain --no-owner --no-privileges \
  | gzip -9 > "$DUMP_FILE"
echo "Dump written: $DUMP_FILE ($(du -h "$DUMP_FILE" | cut -f1))"

echo "Encrypting dump"
if [[ -n "$BACKUP_GPG_RECIPIENT" ]]; then
  gpg --batch --yes --trust-model always -r "$BACKUP_GPG_RECIPIENT" \
    --output "$ENC_FILE" --encrypt "$DUMP_FILE"
else
  gpg --batch --yes --passphrase "$BACKUP_GPG_PASSPHRASE" --symmetric \
    --cipher-algo AES256 --output "$ENC_FILE" "$DUMP_FILE"
fi
rm -f "$DUMP_FILE"
echo "Encrypted: $ENC_FILE"

echo "Uploading to $RCLONE_REMOTE:$RCLONE_REMOTE_DIR"
rclone copy "$ENC_FILE" "$RCLONE_REMOTE:$RCLONE_REMOTE_DIR" --quiet

echo "Pruning local snapshots older than $RETENTION_DAYS days"
find "$LOCAL_BACKUP_DIR" -name '*.sql.gz.gpg' -mtime "+$RETENTION_DAYS" -delete

echo "Pruning remote snapshots older than $RETENTION_DAYS days"
rclone delete --min-age "${RETENTION_DAYS}d" "$RCLONE_REMOTE:$RCLONE_REMOTE_DIR" --quiet

echo "[$(date +%Y-%m-%dT%H-%M-%S)] Backup complete."
