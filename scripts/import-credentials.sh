#!/bin/sh
# Creates the n8n credentials from the environment variables of the n8n container, by fixed id,
# so running it again updates them in place.
#
# Everything happens inside the container: the values never reach the host or the output.
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"

docker compose exec -T n8n sh /fixwell/import-credentials-inner.sh </dev/null
