#!/bin/sh
# Creates deploy/postgres.env, deploy/migrate.env and deploy/analyzer.env from the
# examples, with random database passwords and guest-hash secret. Owner-readable only.
# Never overwrites a file that exists. Service keys and addresses are left for you to fill.
set -eu
cd "$(dirname "$0")"
umask 077
rand() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
[ -e postgres.env ] || {
  sed -e "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(rand)/" \
      -e "s/^ANALYZER_MIGRATE_PASSWORD=.*/ANALYZER_MIGRATE_PASSWORD=$(rand)/" \
      -e "s/^ANALYZER_APP_PASSWORD=.*/ANALYZER_APP_PASSWORD=$(rand)/" postgres.env.example > postgres.env
  echo "wrote deploy/postgres.env"
}
mig=$(sed -n 's/^ANALYZER_MIGRATE_PASSWORD=//p' postgres.env)
app=$(sed -n 's/^ANALYZER_APP_PASSWORD=//p' postgres.env)
[ -e migrate.env ] || {
  echo "DATABASE_URL=postgres://analyzer_migrate:$mig@postgres:5432/analyzer" > migrate.env
  echo "wrote deploy/migrate.env"
}
[ -e analyzer.env ] || {
  sed -e "s|^DATABASE_URL=.*|DATABASE_URL=postgres://analyzer_app:$app@postgres:5432/analyzer|" \
      -e "s/^GUEST_HASH_SECRET=.*/GUEST_HASH_SECRET=$(rand)/" ../.env.example > analyzer.env
  echo "wrote deploy/analyzer.env: now fill in CORE_AUTH_URL, keys and service addresses"
}
