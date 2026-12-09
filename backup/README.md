# Database backups

Nightly off-server backup of the ConfEase Postgres database to Google Drive,
so a crash or disk failure on `dsc.dei.ac.in` doesn't lose data.

## How it works

Every night at 12:30 AM, `backup-db.sh`:

1. Runs `pg_dump` against the live database (safe to run while the app is
   serving traffic — see below).
2. Gzips the dump.
3. Encrypts it with GPG (so a leaked/compromised Drive account alone can't
   expose attendee, reviewer, or submission data).
4. Uploads the encrypted file to a `confease-backups/` folder on Google
   Drive via `rclone`.
5. Deletes local and remote copies older than `RETENTION_DAYS` (default 30).

### Does this affect the live database?

No meaningful impact. `pg_dump` reads through a consistent MVCC snapshot and
only takes `ACCESS SHARE` locks (which block schema changes like `DROP
TABLE`, not normal reads/writes). The app keeps serving requests normally
during the dump. The only cost is some extra CPU/disk I/O while the dump
runs, which is why it's scheduled for 12:30 AM when traffic is lowest.

## One-time setup on the server

1. **Install rclone**: `curl https://rclone.org/install.sh | sudo bash`
2. **Connect Google Drive**: `rclone config` → `n` (new remote) → name it
   `gdrive` → choose Google Drive → follow the OAuth prompts (use the DEI
   Google Workspace account with unlimited storage). Verify with:
   ```
   rclone lsd gdrive:
   ```
3. **Set up encryption** — pick one:
   - Symmetric (simplest): generate a strong passphrase and store it as
     `BACKUP_GPG_PASSPHRASE` in a root-only-readable file, e.g.
     `/etc/confease-backup.env`:
     ```
     BACKUP_GPG_PASSPHRASE=<long random string>
     ```
   - Public-key: `gpg --full-generate-key` on the server, then set
     `BACKUP_GPG_RECIPIENT=<key-id-or-email>` the same way. Keep the private
     key's passphrase/backup somewhere safe off this server too — you'll
     need it to decrypt.
4. **Make the script executable**:
   ```
   chmod +x backup/backup-db.sh backup/restore-db.sh
   ```
5. **Add the cron job** (`crontab -e`):
   ```
   30 0 * * * /path/to/ConfEase/backup/backup-db.sh >> /var/log/confease-backup.log 2>&1
   ```
   If you stored secrets in `/etc/confease-backup.env` instead of exporting
   them in cron's environment, source that file at the top of the cron line:
   ```
   30 0 * * * . /etc/confease-backup.env && /path/to/ConfEase/backup/backup-db.sh >> /var/log/confease-backup.log 2>&1
   ```
6. **Test it manually first**:
   ```
   BACKUP_GPG_PASSPHRASE=... ./backup/backup-db.sh
   rclone ls gdrive:confease-backups
   ```

## Restoring from a snapshot

```
rclone copy gdrive:confease-backups/confease-<timestamp>.sql.gz.gpg ./backup/snapshots/
./backup/restore-db.sh ./backup/snapshots/confease-<timestamp>.sql.gz.gpg [target-db-name]
```

Restore into a fresh/empty database first to verify the snapshot is good,
before pointing the app at it or overwriting the live database.

## Notes

- This backs up the database only — uploaded files under `uploads/` are not
  covered (add a separate `rclone sync uploads/ gdrive:confease-uploads` job
  if those need backing up too).
- Redis is intentionally not part of this — it's optional/cache-only for
  this app and is not touched by this backup setup.
- `RETENTION_DAYS` defaults to 30; raise it freely since Drive storage here
  is unlimited, just mind that `rclone delete --min-age` still runs to keep
  the folder tidy rather than growing forever unchecked.
