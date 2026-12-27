#!/usr/bin/env bash
# Encrypted backup: pg_dump (custom format) streamed through AES-256-GCM (chunked, authenticated)
# under a fresh file key wrapped by the master key. Nothing unencrypted touches the disk.
#   ./scripts/backup.sh                -> ~/.kuber/backups/kuber-<UTC timestamp>.kbk (mode 0600)
# Restoring needs this file AND master.keys: store them in different places.
#
# The file is written as <name>.partial and only renamed to <name> once it has been decrypted and listed:
# a backup that does not verify never sits in the backups folder looking like the newest good one.
set -euo pipefail
cd "$(dirname "$0")/.."
DIR="${KUBER_HOME:-$HOME/.kuber}"
OUT="${1:-$DIR/backups/kuber-$(date -u +%Y%m%dT%H%M%SZ).kbk}"
umask 077
# The outcome is recorded for /metrics (check="backup"), so a failed or missing nightly backup
# raises an alert. Recording is best effort: if the database cannot be reached, the missing success alerts instead.
record() {
  ./kuber run --rm -T tools record-check backup "$1" "$2" >/dev/null 2>&1 \
    || echo "could not record the backup outcome ($1) for monitoring" >&2
}
# Whatever happens, an unfinished file never stays behind looking like a backup, and a failure is recorded.
on_exit() {
  rc=$?
  [ -f "$OUT.partial" ] && mv "$OUT.partial" "$OUT.failed" && echo "backup did not complete: kept as $OUT.failed" >&2
  [ "$rc" -ne 0 ] && record failed "backup.sh exited $rc"
  exit "$rc"
}
trap on_exit EXIT
# Build the tools image first, with its log on stderr: `compose run` would otherwise build it on first use and
# print the build log into the encrypted stream (seen on a fresh stack: the backup failed its own verification).
./kuber build --quiet tools >&2
./kuber exec -T postgres pg_dump -U kuber -d kuber --format=custom --compress=6 \
  | ./kuber run --rm -T tools backup-encrypt > "$OUT.partial"
# Prove the backup is complete and restorable before calling it a backup: decrypt and list its contents.
n=$(./kuber run --rm -T tools backup-decrypt < "$OUT.partial" | ./kuber exec -T postgres pg_restore --list | grep -c "TABLE DATA" || true)
if [ "$n" -gt 0 ]; then
  mv "$OUT.partial" "$OUT"
  echo "backup $OUT ($(du -h "$OUT" | cut -f1), $n tables) verified"
  record ok "$(basename "$OUT"), $n tables"
else
  mv "$OUT.partial" "$OUT.failed"
  echo "backup verification FAILED: kept as $OUT.failed for inspection; no backup was written" >&2
  exit 1
fi
