#!/bin/sh
# Runs once, when the PostgreSQL volume is first created (docker-entrypoint-initdb.d).
# Creates the two accounts of README "Database accounts and row-level security":
#   analyzer_migrate  owns the schema and runs migrations
#   analyzer_app      the app and worker; NOT a superuser, so row-level security applies
set -eu
: "${ANALYZER_MIGRATE_PASSWORD:?set in deploy/postgres.env}"
: "${ANALYZER_APP_PASSWORD:?set in deploy/postgres.env}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v mig="$ANALYZER_MIGRATE_PASSWORD" -v app="$ANALYZER_APP_PASSWORD" <<'SQL'
create role analyzer_migrate login password :'mig';
create role analyzer_app login password :'app';
create database analyzer owner analyzer_migrate;
SQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname analyzer <<'SQL'
alter default privileges for role analyzer_migrate in schema public grant select, insert, update, delete on tables to analyzer_app;
alter default privileges for role analyzer_migrate in schema public grant usage, select on sequences to analyzer_app;
-- pg-boss creates its own "pgboss" schema on first start.
grant create on database analyzer to analyzer_app;
SQL
echo "analyzer accounts created"
