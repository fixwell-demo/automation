#!/bin/sh
# Empties the application tables of the local stack and puts the demo rows back.
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"

docker compose exec -T n8n node /fixwell/reset.cjs </dev/null
