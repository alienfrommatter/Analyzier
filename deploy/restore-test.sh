#!/bin/sh
# Restore test (Stack Standard: at least monthly, result recorded). Restores a backup
# into a throwaway PostgreSQL container, never the live one, and counts the rows.
#   deploy/restore-test.sh /var/backups/hivenest-analyzer/analyzer-<time>.dump
set -eu
file="${1:?give the .dump file to test}"
name="analyzer-restore-test-$$"
docker run -d --rm --name "$name" -e POSTGRES_PASSWORD=restore-test-only postgres:17-alpine >/dev/null
trap 'docker stop "$name" >/dev/null 2>&1 || true' EXIT
i=0; until docker exec "$name" pg_isready -U postgres -q; do i=$((i+1)); [ $i -lt 60 ] || { echo "restore db did not start" >&2; exit 1; }; sleep 1; done
sleep 2
docker exec "$name" psql -U postgres -qc "create role analyzer_migrate" -c "create role analyzer_app" -c "create database analyzer owner analyzer_migrate"
docker exec -i "$name" pg_restore -U postgres -d analyzer --exit-on-error < "$file"
echo "restored $file. Rows:"
docker exec "$name" psql -U postgres -d analyzer -Atc "
  select 'migrations', count(*) from drizzle.__drizzle_migrations union all
  select 'accounts', count(*) from grader_accounts union all
  select 'sites', count(*) from grader_sites union all
  select 'scans', count(*) from grader_scans union all
  select 'findings', count(*) from grader_findings"
echo "RESTORE TEST PASSED $(date -u +%Y-%m-%dT%H:%MZ): record this in the deployment log."
