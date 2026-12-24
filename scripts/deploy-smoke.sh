#!/bin/sh
# Builds the deployed image and runs deploy/compose.yml with it the way the server does, with
# generated secrets and a network of its own in place of `edge`, then checks the result.
# Everything it creates is named automation-smoke..., apart from the image tag, and is removed.
#
# KEEP_IMAGE=1  keep the ghcr.io/fixwell-demo/automation:smoke tag
set -eu

project=automation-smoke
network=$project-edge
probe=$project-probe
image=ghcr.io/fixwell-demo/automation:smoke
expected='{"status":"ok","service":"fixwell-automation"}'

fail() {
  printf 'smoke: %s\n' "$*" >&2
  exit 1
}

step() {
  printf 'smoke: %s\n' "$*"
}

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"

# Never take over, and then remove, what another run is using.
leftovers=$(docker ps -aq --filter "label=com.docker.compose.project=$project") ||
  fail 'docker is not reachable'
if [ -n "$leftovers" ] || docker network inspect "$network" >/dev/null 2>&1; then
  fail "$project already exists: another run is active, or remove its containers and networks"
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/$project.XXXXXX")

# As on the server, nothing but .env and IMAGE_TAG reaches the interpolation.
compose() {
  env -i "PATH=$PATH" "HOME=$HOME" "DOCKER_HOST=${DOCKER_HOST:-}" \
    "DOCKER_CONFIG=${DOCKER_CONFIG:-$HOME/.docker}" "IMAGE_TAG=smoke" \
    docker compose -p "$project" --project-directory "$tmp" --env-file "$tmp/.env" \
    -f "$tmp/compose.yml" -f "$tmp/override.yml" "$@" </dev/null
}

# The images do not print their environment; the generated values are masked all the same.
# shellcheck disable=SC2016 # the last pattern matches literal "$" signs
masked_logs() {
  compose logs --no-color --tail 60 2>&1 |
    sed -e "s/$postgres_password/***/g" -e "s/$db_password/***/g" \
      -e "s/$encryption_key/***/g" -e "s/$runners_token/***/g" \
      -e "s/$owner_password/***/g" -e 's/\$2[aby]\$[./A-Za-z0-9$]*/***/g'
}

cleanup() {
  status=$?
  trap - EXIT
  set +e
  if [ -f "$tmp/override.yml" ]; then
    [ "$status" = 0 ] || masked_logs
    docker rm -f "$probe" >/dev/null 2>&1
    compose --profile '*' down -v --remove-orphans >/dev/null 2>&1 ||
      echo "smoke: could not remove the $project stack" >&2
    docker network rm "$network" >/dev/null 2>&1
  fi
  rm -rf "$tmp"
  [ "${KEEP_IMAGE:-}" = 1 ] || docker image rm "$image" >/dev/null 2>&1
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

step "building $image"
docker build -q -t "$image" -f deploy/Dockerfile . >/dev/null

postgres_password=$(openssl rand -hex 24)
db_password=$(openssl rand -hex 24)
encryption_key=$(openssl rand -hex 24)
runners_token=$(openssl rand -hex 24)
owner_password=$(openssl rand -hex 24)
hash_line=$(printf '%s\n' "$owner_password" | node scripts/hash-owner-password.ts)
(
  umask 077
  cat >"$tmp/.env" <<ENV
POSTGRES_PASSWORD=$postgres_password
DB_POSTGRESDB_PASSWORD=$db_password
N8N_ENCRYPTION_KEY=$encryption_key
N8N_RUNNERS_AUTH_TOKEN=$runners_token
N8N_INSTANCE_OWNER_EMAIL=owner@example.com
$hash_line
ENV
)
cp deploy/compose.yml "$tmp/compose.yml"
docker network create "$network" >/dev/null
cat >"$tmp/override.yml" <<YAML
networks:
  edge:
    name: $network
    external: true
YAML

up() {
  compose up -d --wait --wait-timeout 180 --remove-orphans --no-build ||
    fail 'the stack did not become healthy'
}

# Runs wget from a throwaway container on the network the proxy would use.
get() {
  docker run --rm --name "$probe" --network "$network" --entrypoint wget "$probe_image" \
    -qO- -T 5 "http://automation:5678$1"
}

wait_for_webhook() {
  deadline=$(($(date +%s) + 90))
  while :; do
    body=$(get /webhook/health 2>&1) || true
    [ "$body" != "$expected" ] || break
    [ "$(date +%s)" -lt "$deadline" ] || fail "/webhook/health not answering after 90s: $body"
    sleep 2
  done
  step '/webhook/health answers'
}

# /webhook/ is routed publicly but matches no webhook: it must not answer with the editor page.
assert_no_page_on_bare_webhook_path() {
  headers=$(docker run --rm --name "$probe" --network "$network" --entrypoint wget "$probe_image" \
    -S -O /dev/null -T 5 http://automation:5678/webhook/ 2>&1) || true
  # Without an HTTP answer there is nothing to judge.
  printf '%s\n' "$headers" | grep -q 'HTTP/1\.1 ' || fail "/webhook/ gave no HTTP answer: $headers"
  if printf '%s\n' "$headers" | grep -q 'HTTP/1\.1 200' &&
    printf '%s\n' "$headers" | grep -qi 'content-type: *text/html'; then
    fail '/webhook/ serves an HTML page'
  fi
  step '/webhook/ serves no page'
}

probe_image=$(sed -n 's/^    image: \(postgres:.*\)$/\1/p' deploy/compose.yml | head -n 1)
[ -n "$probe_image" ] || fail 'no postgres image in deploy/compose.yml'

step 'first start'
up
wait_for_webhook
get /healthz/readiness >/dev/null || fail '/healthz/readiness is not 200'
step '/healthz/readiness is 200'
assert_no_page_on_bare_webhook_path

superuser=$(compose exec -T postgres psql -h 127.0.0.1 -U n8n -d n8n -Atc \
  'select rolsuper from pg_roles where rolname = current_user')
[ "$superuser" = f ] || fail "the n8n database role is a superuser ($superuser)"
step 'the n8n database role is not a superuser'

containers=$(compose ps -aq)
[ -n "$containers" ] || fail 'no containers'
for container in $containers; do
  name=$(docker inspect -f '{{.Name}}' "$container")
  if [ "$(docker inspect -f '{{.State.Running}}' "$container")" = true ]; then
    uid=$(docker exec "$container" sh -c 'grep ^Uid: /proc/1/status' | awk '{ print $2 }')
  else
    # An exited one-shot service: the user it was configured with.
    uid=$(docker inspect -f '{{.Config.User}}' "$container")
  fi
  case $uid in
    '' | 0 | 0:* | root | root:*) fail "$name runs as root" ;;
  esac
  ports=$(docker inspect -f '{{len .HostConfig.PortBindings}} {{.HostConfig.PublishAllPorts}}' "$container")
  [ "$ports" = '0 false' ] || fail "$name publishes a host port"
  step "$name: user $uid, no host port"
done

step 'second up'
up
wait_for_webhook

step 'restart of automation'
compose restart automation
wait_for_webhook

step 'passed'
