#!/bin/sh
# Creates the n8n credentials from the environment variables of the n8n container, by fixed id,
# so running it again updates them in place.
#
# Everything happens inside the container: the values never reach the host or the output.
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"

docker compose exec -T n8n sh -s <<'EOF'
set -eu
umask 077
file=$(mktemp)
trap 'rm -f "$file"' EXIT
# A signal would otherwise skip the EXIT trap.
trap 'exit 1' HUP INT TERM

node /fixwell/build-credentials.cjs >"$file"

# Stdin is closed so that n8n never swallows the rest of this script.
status=0
output=$(n8n import:credentials --input="$file" </dev/null 2>&1) || status=$?
if [ "$status" != 0 ]; then
  printf '%s\n' "$output" | node /fixwell/build-credentials.cjs --mask >&2
  exit "$status"
fi

node /fixwell/build-credentials.cjs --list | sed 's/^/imported /'
EOF
