#!/bin/sh
# Applies the database migrations to the application database of the local stack.
#
# Runs inside the n8n container, which has the connection settings and the files at /db.
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"

docker compose exec -T n8n node /fixwell/migrate.cjs </dev/null
