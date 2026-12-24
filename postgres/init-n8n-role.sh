#!/bin/sh
# Creates the unprivileged role and the database n8n uses.
# The postgres image runs this only when the data volume is empty: a changed password
# is not applied to an existing volume.
set -eu

if [ -z "${N8N_DB_PASSWORD:-}" ]; then
  echo 'N8N_DB_PASSWORD is empty: set DB_POSTGRESDB_PASSWORD' >&2
  exit 1
fi

# psql reads the password from the environment, which keeps it off the command line, and
# quotes it itself. The quoted delimiter keeps the shell out of the SQL.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv n8n_password N8N_DB_PASSWORD
CREATE ROLE n8n LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'n8n_password';
CREATE DATABASE n8n OWNER n8n;
SQL
