#!/bin/sh
# Runs inside the n8n container, which has this directory at /fixwell (mounted locally, copied
# into the deployed image): builds the credentials from the container's environment and imports
# them. Run by scripts/import-credentials.sh and by deploy/start.sh.
set -eu
umask 077
file=$(mktemp)
trap 'rm -f "$file"' EXIT
# A signal would otherwise skip the EXIT trap.
trap 'exit 1' HUP INT TERM

node /fixwell/build-credentials.cjs >"$file"

# n8n is given nothing to read: it must not wait for input.
status=0
output=$(n8n import:credentials --input="$file" </dev/null 2>&1) || status=$?
if [ "$status" != 0 ]; then
  printf '%s\n' "$output" | node /fixwell/build-credentials.cjs --mask >&2
  exit "$status"
fi

node /fixwell/build-credentials.cjs --list | sed '/^left out /!s/^/imported /'
