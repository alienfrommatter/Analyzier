#!/bin/sh
# Daily backup of the Analyzer database (Stack Standard: automated, off-server, tested).
#   deploy/backup.sh [BACKUP_DIR]      default /var/backups/hivenest-analyzer
# Run from cron, e.g.  17 2 * * *  /opt/hivenest-analyzer/deploy/backup.sh
# Uses the PostgreSQL superuser: the tables have FORCED row-level security, so even
# their owner would back up no rows. Keeps 14 days locally; copying the files
# OFF this server (BACKUP_COPY_CMD) is required, a local copy alone is not a backup.
set -eu
cd "$(dirname "$0")/.."
dir="${1:-/var/backups/hivenest-analyzer}"
mkdir -p "$dir"; chmod 700 "$dir"
file="$dir/analyzer-$(date -u +%Y%m%dT%H%M%SZ).dump"
umask 077
docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d analyzer --format=custom' > "$file.part"
mv "$file.part" "$file"
echo "backup written: $file ($(wc -c < "$file") bytes)"
find "$dir" -name 'analyzer-*.dump' -mtime +14 -delete
if [ -n "${BACKUP_COPY_CMD:-}" ]; then sh -c "$BACKUP_COPY_CMD \"$file\""; echo "copied off-server"; else echo "WARNING: BACKUP_COPY_CMD is not set, so this backup is on this server only" >&2; fi
