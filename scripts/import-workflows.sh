#!/bin/sh
# Imports the workflows mounted in the n8n container, publishes them and checks they are active.
#
# The ids to publish are read inside the container, from the directory it imports, so that
# nothing is imported (and thereby unpublished) without being published again.
#
# PUBLISH_TIMEOUT_SECONDS  how long to wait for them to become active (default: 60)
#
# Uses no Node: the server it runs on has none.
set -eu

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

# Stdin is closed so that exec never swallows the caller's input.
n8n_cli() {
  docker compose exec -T n8n n8n "$@" </dev/null 2>&1
}

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
[ -f scripts/lib/workflow-ids.sh ] || fail "scripts/lib/workflow-ids.sh is missing"
# shellcheck source=scripts/lib/workflow-ids.sh
. scripts/lib/workflow-ids.sh

timeout=${PUBLISH_TIMEOUT_SECONDS:-60}
# A leading zero would be read as octal by the arithmetic below.
case $timeout in
  *[!0-9]* | 0*) fail "PUBLISH_TIMEOUT_SECONDS must be a positive integer without a leading zero" ;;
esac

# The ids are read before anything changes, so a bad file stops the run early.
# The function is sent into the container and run there on the directory it imports.
listing=$({
  echo 'set -eu'
  cat scripts/lib/workflow-ids.sh
  echo 'list_ids /workflows'
} | docker compose exec -T n8n sh -s) || fail "could not read the workflow ids from the n8n container"
ids=$(printf '%s\n' "$listing" | sed 's/.* //')
# An import without ids to publish would leave every workflow unpublished and still succeed.
[ -n "$ids" ] || fail "no workflow ids were read from the n8n container"

# Asked of the container, whose variables the credentials are made from.
mailbox=yes
if printf '%s\n' "$ids" | grep -qxF "$MAILBOX_WORKFLOW_ID"; then
  mailbox=$(docker compose exec -T n8n node /fixwell/build-credentials.cjs --has-mailbox </dev/null) ||
    mailbox=''
fi
published=$(ids_to_publish "$ids" "$mailbox") ||
  fail 'could not tell whether a mailbox is configured'

output=$(n8n_cli import:workflow --separate --input=/workflows) ||
  fail "import failed:
$output"

# Import leaves every workflow unpublished.
for id in $published; do
  output=$(n8n_cli publish:workflow --id="$id") ||
    fail "publishing $id failed:
$output"
done

# A running n8n applies a publish asynchronously: the active list confirms it.
deadline=$(($(date +%s) + timeout))
while :; do
  if listing=$(n8n_cli list:workflow --active=true --onlyId); then
    error=''
  else
    error=$listing
    listing=''
  fi
  # The CLI mixes log lines into the list.
  active=$(printf '%s\n' "$listing" | grep -E '^[A-Za-z0-9]{8,32}$') || active=''

  missing=''
  for id in $published; do
    printf '%s\n' "$active" | grep -qxF "$id" || missing="$missing $id"
  done
  [ -n "$missing" ] || break

  if [ "$(date +%s)" -ge "$deadline" ]; then
    [ -z "$error" ] || printf '%s\n' "$error" >&2
    fail "not active after ${timeout}s:$missing"
  fi
  sleep 2
done

for id in $published; do
  printf 'published %s\n' "$id"
done
[ "$published" = "$ids" ] || printf '%s\n' "$MAILBOX_LEFT_OUT"
