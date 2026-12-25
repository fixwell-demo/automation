#!/bin/sh
# Entrypoint of the deployed image: migrates the application database, writes the settings and
# creates the credentials from the environment, imports and publishes the workflows baked into it
# and unpublishes any other, then replaces itself with the n8n server, so nothing answers before
# all of it is in place. The CLI commands work on a database the server has never started on, and a
# publish or unpublish made while n8n is stopped is applied when it starts: an unpublished webhook
# can still answer for a moment then.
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
  N8N_INSTANCE_OWNER_PASSWORD_HASH \
  INBOUND_HMAC_SECRET \
  OPS_APP_HMAC_SECRET \
  ANTHROPIC_API_KEY \
  HUBSPOT_ACCESS_TOKEN \
  SLACK_BOT_TOKEN \
  APP_DB_PASSWORD; do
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

configured() {
  node "$(dirname -- "$0")/build-credentials.cjs" --configured "$1" </dev/null
}
select_published "$ids" configured || fail "$unclear"

# The script waits for Postgres to accept the application role.
node "$(dirname -- "$0")/migrate.cjs" </dev/null ||
  fail 'migrating the application database failed'
# Needs the tables of the migrations.
node "$(dirname -- "$0")/settings.cjs" </dev/null ||
  fail 'writing the settings failed'

# Before the workflows: n8n refuses to publish a workflow whose credentials do not exist. The
# script is the one the local stack runs; it masks the values in what it prints.
#
# The variable is for this one command. n8n 3.7.6 encrypts with a data key that it keeps in the
# database and that only a starting server creates, so on a new database the import fails with
# "No active encryption key found". With key rotation off the CLI encrypts with
# N8N_ENCRYPTION_KEY itself, the older format, which the server still reads. The smoke test
# proves both on every image change: scripts/deploy-smoke.sh.
N8N_ENV_FEAT_ENCRYPTION_KEY_ROTATION=false \
  sh "$(dirname -- "$0")/import-credentials-inner.sh" </dev/null ||
  fail 'importing the credentials failed'

output=$(n8n_cli import:workflow --separate --input="$workflows") ||
  fail "import failed:
$output"

unpublish_stale "$ids" || fail "$problem"

# Import leaves every workflow in the files unpublished.
for id in $published; do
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
for id in $published; do
  printf '%s\n' "$active" | grep -qxF "$id" || missing="$missing $id"
done
[ -z "$missing" ] || fail "not active after publishing:$missing"

for id in $published; do
  printf 'published %s\n' "$id"
done
printf '%s' "$left_out"

# The entrypoint of the base image; without arguments it starts the server.
exec "${FIXWELL_SERVER:-/docker-entrypoint.sh}" "$@"
