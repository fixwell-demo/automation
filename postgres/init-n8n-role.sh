#!/bin/sh
# Creates two unprivileged roles, each with a database of its own that the other role is refused:
# n8n's, and the one of the application tables (db/migrations).
# The postgres image runs this only when the data volume is empty: a changed password, or a role
# added here later, is not applied to an existing volume. Good enough for the local stack, which
# `docker compose down -v` recreates; the deployment does this at every start (deploy/compose.yml).
set -eu

if [ -z "${N8N_DB_PASSWORD:-}" ]; then
  echo 'N8N_DB_PASSWORD is empty: set DB_POSTGRESDB_PASSWORD' >&2
  exit 1
fi
if [ -z "${APP_DB_PASSWORD:-}" ]; then
  echo 'APP_DB_PASSWORD is empty' >&2
  exit 1
fi

# psql reads the passwords from the environment, which keeps them off the command line, and
# quotes them itself. The quoted delimiter keeps the shell out of the SQL.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv n8n_password N8N_DB_PASSWORD
CREATE ROLE n8n LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'n8n_password';
CREATE DATABASE n8n OWNER n8n;
REVOKE CONNECT ON DATABASE n8n FROM PUBLIC;
GRANT CONNECT ON DATABASE n8n TO n8n;

\getenv app_password APP_DB_PASSWORD
CREATE ROLE fixwell_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'app_password';
CREATE DATABASE fixwell OWNER fixwell_app;
REVOKE CONNECT ON DATABASE fixwell FROM PUBLIC;
GRANT CONNECT ON DATABASE fixwell TO fixwell_app;
SQL
