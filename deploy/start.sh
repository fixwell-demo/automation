#!/bin/sh
# Entrypoint of the deployed image: imports and publishes the workflows baked into it, then
# replaces itself with the n8n server, so nothing answers before the workflows are in place.
# Both CLI commands work on a database the server has never started on, and a publish made
# while n8n is stopped is applied when it starts.
#
# Exits 78 when a required variable is empty. No value is ever printed.
# FIXWELL_WORKFLOWS_DIR and FIXWELL_SERVER exist for the tests only.
set -eu

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

# Compose turns a variable that is missing from .env into an empty one.
missing=''
for name in \
  DB_POSTGRESDB_PASSWORD \
  N8N_ENCRYPTION_KEY \
  N8N_RUNNERS_AUTH_TOKEN \
  N8N_INSTANCE_OWNER_EMAIL \
  N8N_INSTANCE_OWNER_PASSWORD_HASH; do
  eval "value=\${$name:-}"
  [ -n "$value" ] || missing="$missing $name"
done
if [ -n "$missing" ]; then
  printf 'missing required variables:%s\n' "$missing" >&2
  exit 78
fi
unset value

# shellcheck source=scripts/lib/workflow-ids.sh
. "$(dirname -- "$0")/workflow-ids.sh"

n8n_cli() {
  n8n "$@" </dev/null 2>&1
}

workflows=${FIXWELL_WORKFLOWS_DIR:-/workflows}

# The ids are read before anything changes, so a bad file stops the start early.
listing=$(list_ids "$workflows") || fail "could not read the workflow ids from $workflows"
ids=$(printf '%s\n' "$listing" | sed 's/.* //')
[ -n "$ids" ] || fail "no workflow ids were read from $workflows"

output=$(n8n_cli import:workflow --separate --input="$workflows") ||
  fail "import failed:
$output"

# Import leaves every workflow unpublished.
for id in $ids; do
  output=$(n8n_cli publish:workflow --id="$id") ||
    fail "publishing $id failed:
$output"
done

output=$(n8n_cli list:workflow --active=true --onlyId) ||
  fail "listing the active workflows failed:
$output"
# The CLI mixes log lines into the list.
active=$(printf '%s\n' "$output" | grep -E '^[A-Za-z0-9]{8,32}$') || active=''
missing=''
for id in $ids; do
  printf '%s\n' "$active" | grep -qxF "$id" || missing="$missing $id"
done
[ -z "$missing" ] || fail "not active after publishing:$missing"

for id in $ids; do
  printf 'published %s\n' "$id"
done

# The entrypoint of the base image; without arguments it starts the server.
exec "${FIXWELL_SERVER:-/docker-entrypoint.sh}" "$@"
