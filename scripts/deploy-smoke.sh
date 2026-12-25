#!/bin/sh
# Builds the deployed image and runs deploy/compose.yml with it the way the server does, with
# generated secrets and a network of its own in place of `edge`, then checks the result, including
# signed inquiries through the intake workflow and the forwarding proxy to the mock server of the
# stack, after the first start and after a restart, the calls the proxy refuses, the public run log,
# and the application database with its `reset` service. A published workflow that is not in the
# image has to be unpublished by a restart.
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
      -e "s/$owner_password/***/g" -e "s/$inbound_secret/***/g" -e "s/$ops_secret/***/g" \
      -e "s/$app_db_password/***/g" -e "s/$claude_key/***/g" -e "s/$hubspot_token/***/g" -e "s/$slack_token/***/g" \
      -e 's/\$2[aby]\$[./A-Za-z0-9$]*/***/g'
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
app_db_password=$(openssl rand -hex 24)
encryption_key=$(openssl rand -hex 24)
runners_token=$(openssl rand -hex 24)
owner_password=$(openssl rand -hex 24)
inbound_secret=$(openssl rand -hex 32)
ops_secret=$(openssl rand -hex 32)
# Made up: the mock server answers, and records what it receives.
claude_key=$(openssl rand -hex 24)
hubspot_token=$(openssl rand -hex 24)
slack_token=$(openssl rand -hex 24)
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
INBOUND_HMAC_SECRET=$inbound_secret
OPS_APP_HMAC_SECRET=$ops_secret
ANTHROPIC_API_KEY=$claude_key
HUBSPOT_ACCESS_TOKEN=$hubspot_token
SLACK_BOT_TOKEN=$slack_token
APP_DB_PASSWORD=$app_db_password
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

# Prints how long it took: the server gives up after the same 180 seconds.
up() {
  started=$(date +%s)
  compose up -d --wait --wait-timeout 180 --remove-orphans --no-build ||
    fail 'the stack did not become healthy'
  step "up --wait took $(($(date +%s) - started))s"
}

# Runs wget from a throwaway container on the network the proxy would use.
get() {
  docker run --rm --name "$probe" --network "$network" --entrypoint wget "$probe_image" \
    -qO- -T 5 "http://automation:5678$1"
}

# Posts standard input to the inquiry webhook from a throwaway container on the network the proxy
# would use, and prints "<status> <body>". With INBOUND_HMAC_SECRET set, the input is an inquiry
# that gets a new id and is signed as the website signs it. The secret travels in the environment,
# not on a command line. Values derived from the id mark what each service is sent (see
# mock_script): the marker is in letters, because the workflow redacts long numbers.
# shellcheck disable=SC2016 # JavaScript, not shell variables
post_script='
const { createHmac, randomUUID } = require("node:crypto");
(async () => {
  let body = require("node:fs").readFileSync(0, "utf8");
  const headers = { "content-type": "application/json" };
  const secret = process.env.INBOUND_HMAC_SECRET;
  if (secret) {
    const id = randomUUID();
    const marker = id.replace(/-/g, "").replace(/./g, (hex) => "abcdefghijklmnop"[parseInt(hex, 16)]);
    const event = JSON.parse(body);
    event.id = id;
    event.data.inquiry_id = parseInt(id.slice(0, 8), 16) + 1;
    event.data.email = `smoke.${marker}@example.com`;
    event.data.message += ` Reference ${marker}.`;
    body = JSON.stringify(event);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const digest = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
    Object.assign(headers, {
      "x-fixwell-event": "inquiry.created",
      "x-fixwell-delivery": randomUUID(),
      "x-fixwell-timestamp": timestamp,
      "x-fixwell-signature": `sha256=${digest}`,
    });
  }
  const response = await fetch("http://automation:5678/webhook/inquiry", {
    method: "POST", headers, body, signal: AbortSignal.timeout(10000),
  });
  console.log(response.status, await response.text());
})().catch((error) => {
  console.log(error.message);
  process.exit(1);
});'

post_inquiry() {
  docker run --rm -i --name "$probe" --network "$network" -e INBOUND_HMAC_SECRET \
    --entrypoint node "$image" -e "$post_script"
}

# Asks for the run log as the hub does, from a throwaway container on the network the proxy would
# use, and prints the status, the CORS header and the body as one JSON line.
# shellcheck disable=SC2016 # JavaScript, not shell variables
run_log_script='
fetch(`http://automation:5678/webhook/runs?skill=${process.argv[1]}`, {
  headers: { origin: "https://fixwelldemo.com" }, signal: AbortSignal.timeout(5000),
})
  .then(async (response) => {
    const allow = response.headers.get("access-control-allow-origin");
    console.log(JSON.stringify({ status: response.status, allow, text: await response.text() }));
  })
  .catch((error) => {
    console.log(error.message);
    process.exit(1);
  });'

# Checks such a line. `refusal` takes the expected "<status> <body>". Everything else expects the
# list: `run` also the successful run of a smoke inquiry at the given time (the list names no event),
# `fixtures` also exactly the demo rows, `email-fixtures` exactly the two of them that came in as
# email, as the email skill words them, `report-fixtures` exactly the demo days of the nightly
# report. The body is public, so it may be printed.
# shellcheck disable=SC2016 # JavaScript, not shell variables
run_log_check='
const [wanted, value] = process.argv.slice(1);
const line = require("node:fs").readFileSync(0, "utf8");
const fail = (why) => {
  console.log(`${why}: ${line.slice(0, 600)}`);
  process.exit(1);
};
if (!line.startsWith("{")) fail("no answer");
const { status, allow, text } = JSON.parse(line);
if (wanted === "refusal") {
  if (`${status} ${text}` !== value) fail(`not ${value}`);
  process.exit(0);
}
if (status !== 200) fail("not 200");
if (allow !== "https://fixwelldemo.com") fail("not open to the hub");
const { runs } = JSON.parse(text);
if (!Array.isArray(runs)) fail("no list of runs");
if (wanted === "run") {
  const found = runs.some(
    (run) => run.at === value && run.result === "ok" && run.input.endsWith("(s***@example.com)"),
  );
  if (!found) fail(`the run of ${value} is not listed`);
}
if (wanted === "fixtures" || wanted === "email-fixtures") {
  const email = wanted === "email-fixtures";
  const outcome = (ok) => (ok === null ? "skipped" : ok ? "ok" : "failed");
  const rows = require("./db/fixtures/intake_runs.json")
    .filter((row) => !email || row.channel === "email")
    .sort((a, b) => a.minutes_ago - b.minutes_ago);
  if (email && rows.length !== 2) fail("not two email demo rows");
  const fixtures = rows.map((row) => {
    const classified = `classified ${row.service_type}, ${row.urgency} (${row.classification_source})`;
    const crm = `contact ${outcome(row.contact_ok)}, deal ${outcome(row.deal_ok)}`;
    return [
      `${email ? "email" : row.service_type} inquiry from ${row.masked_name} (${row.masked_email})`,
      email ? `${classified}; ${crm}; alert ${row.slack_ok ? "posted" : "failed"}` : classified,
      row.duration_ms,
      row.result,
    ];
  });
  const listed = runs.map((run) => [run.input, run.output, run.duration_ms, run.result]);
  if (JSON.stringify(listed) !== JSON.stringify(fixtures)) fail("not the demo rows");
}
if (wanted === "report-fixtures") {
  const rows = require("./db/fixtures/daily_reports.json")
    .sort((a, b) => a.minutes_ago - b.minutes_ago);
  // The day of a demo report is the UTC day of its time.
  const fixtures = rows.map((row, index) => [
    `report for ${String(runs[index]?.at).slice(0, 10)}` +
      (row.inquiries === null ? "" : `: ${row.inquiries} inquiries`),
    row.result === "ok" ? "row appended to the sheet" : `failed at ${row.failed_step}`,
    row.duration_ms,
    row.result,
  ]);
  const listed = runs.map((run) => [run.input, run.output, run.duration_ms, run.result]);
  if (JSON.stringify(listed) !== JSON.stringify(fixtures)) fail("not the demo days");
}'

# Takes the skill, then the arguments of the check above. Polls: n8n serves a published workflow
# some seconds after publishing it.
wait_for_run_log() {
  run_log_deadline=$(($(date +%s) + 60))
  while :; do
    answer=$(docker run --rm --name "$probe" --network "$network" --entrypoint node "$image" \
      -e "$run_log_script" "$1" 2>&1) || true
    if reason=$(printf '%s\n' "$answer" | node -e "$run_log_check" "$2" "${3:-}" 2>&1); then
      break
    fi
    [ "$(date +%s)" -lt "$run_log_deadline" ] || fail "/webhook/runs?skill=$1 after 60s: $reason"
    sleep 2
  done
}

# n8n can start serving the workflows seconds apart.
wait_for_webhooks() {
  deadline=$(($(date +%s) + 90))
  while :; do
    body=$(get /webhook/health 2>&1) || true
    [ "$body" != "$expected" ] || break
    [ "$(date +%s)" -lt "$deadline" ] || fail "/webhook/health not answering after 90s: $body"
    sleep 2
  done
  step '/webhook/health answers'
  # Unsigned: a 401 shows that the workflow is published and that its gate works.
  while :; do
    answer=$(printf '{}' | INBOUND_HMAC_SECRET='' post_inquiry) || true
    [ "$answer" != '401 {"error":"invalid_signature"}' ] || break
    [ "$(date +%s)" -lt "$deadline" ] || fail "/webhook/inquiry not answering after 90s: $answer"
    sleep 2
  done
  step '/webhook/inquiry refuses an unsigned request'
  wait_for_run_log n8n-ai-inquiry-triage list
  step '/webhook/runs lists runs for the hub'
}

# Runs in the mock's own container (only the proxy reaches it, and passes none of its control API
# on), with the event id of one inquiry as its argument: only requests made for that inquiry count.
# It names what is missing and never prints a recorded request: their headers hold the tokens.
# shellcheck disable=SC2016 # JavaScript, not shell variables
mock_script='
const id = process.argv[1];
const marker = id.replace(/-/g, "").replace(/./g, (hex) => "abcdefghijklmnop"[parseInt(hex, 16)]);
const wanted = [
  ["anthropic /v1/messages", marker],
  ["hubspot /crm/v3/objects/contacts/batch/upsert", marker],
  ["hubspot /crm/v3/objects/deals", `(inquiry ${parseInt(id.slice(0, 8), 16) + 1})`],
  ["slack /api/chat.postMessage", id],
  ["ops-app /api/webhooks/automation", id],
];
fetch("http://127.0.0.1:8080/__control/requests", { signal: AbortSignal.timeout(5000) })
  .then((response) => response.json())
  .then(({ requests }) => {
    const missing = wanted
      .filter(([call, mark]) => !requests.some(
        (r) => `${r.service} ${r.path}` === call && JSON.stringify(r.body).includes(mark),
      ))
      .map(([call]) => call);
    if (missing.length === 0) return;
    console.log(`not received: ${missing.join(", ")}`);
    process.exit(1);
  })
  .catch((error) => {
    console.log(error.message);
    process.exit(1);
  });'

assert_intake_reaches_the_mock() {
  answer=$(INBOUND_HMAC_SECRET=$inbound_secret post_inquiry \
    <tests/fixtures/inquiries/valid-plumbing.json) || true
  id=$(printf '%s\n' "$answer" |
    sed -n 's/^202 {"status":"accepted","id":"\([0-9a-f-]\{36\}\)"}$/\1/p')
  [ -n "$id" ] || fail "a signed inquiry was not accepted: $answer"
  step 'a signed inquiry is accepted'
  deadline=$(($(date +%s) + 60))
  until missing=$(compose exec -T mock node -e "$mock_script" "$id" 2>&1); do
    [ "$(date +%s)" -lt "$deadline" ] || fail "the mock after 60s: $missing"
    sleep 2
  done
  step 'the mock received its Claude, HubSpot, Slack and ops app requests'
}

# Runs in the n8n container, which reaches the proxy and must not reach the mock. It uses node:http,
# which tells a refusal of the proxy from a failed connection. It exits 0 only after every probe has
# run and passed: Node also exits, without a word, when a promise is left unsettled.
# shellcheck disable=SC2016 # JavaScript, not shell variables
refusal_script='
const http = require("node:http");
process.exitCode = 1;
const call = (method, url) => new Promise((resolve) => {
  let answered = false;
  const cut = () => resolve("cut off");
  const request = http.request(url, { method, timeout: 5000 }, (response) => {
    answered = true;
    let body = "";
    response.setEncoding("utf8");
    response.on("data", (chunk) => { body += chunk; });
    response.on("end", () => resolve(`${response.statusCode} ${body}`));
    response.on("error", cut);
    response.on("close", cut);
  });
  request.on("timeout", () => request.destroy(new Error("timeout")));
  // After the headers of an answer, a failure does not mean that there was no connection.
  request.on("error", (error) =>
    resolve(answered ? "cut off" : `no connection: ${error.code || error.message}`));
  request.end();
});
(async () => {
  let passed = true;
  for (const [method, url] of [
    ["POST", "http://egress:8080/slack/api/users.list"],
    ["GET", "http://egress:8080/__control/requests"],
  ]) {
    const answer = await call(method, url);
    if (answer !== `404 {"error":"not_allowed"}`) {
      // Only the start of it: an answer of the control API would hold tokens.
      console.log(`${method} ${url}: ${answer.slice(0, 3)}, not refused`);
      passed = false;
    }
  }
  const direct = await call("GET", "http://mock:8080/__control/health");
  if (!direct.startsWith("no connection: ")) {
    console.log(`the mock is reachable from n8n: ${direct.slice(0, 3)}`);
    passed = false;
  }
  if (passed) process.exitCode = 0;
})();'

# Runs in the mock's container: the refused Slack call must not have been passed on.
# shellcheck disable=SC2016 # JavaScript, not shell variables
refused_call_script='
fetch("http://127.0.0.1:8080/__control/requests", { signal: AbortSignal.timeout(5000) })
  .then((response) => response.json())
  .then(({ requests }) => {
    if (!requests.some((r) => r.path === "/api/users.list")) return;
    console.log("the mock received /api/users.list");
    process.exit(1);
  })
  .catch((error) => {
    console.log(error.message);
    process.exit(1);
  });'

assert_proxy_refuses_other_calls() {
  answer=$(compose exec -T automation node -e "$refusal_script" 2>&1) || fail "the proxy: $answer"
  answer=$(compose exec -T mock node -e "$refused_call_script" 2>&1) || fail "the mock: $answer"
  step 'the proxy refuses other calls, and n8n cannot reach the mock itself'
}

# The deployment has no mailbox: the mailbox workflow is imported, but not published, and the start
# says so.
assert_mailbox_workflow_is_left_unpublished() {
  all=$(compose exec -T automation n8n list:workflow --onlyId 2>&1) ||
    fail "listing the workflows failed: $all"
  printf '%s\n' "$all" | grep -qxF fixwellMailbox001 || fail 'the mailbox workflow is not in n8n'
  active=$(compose exec -T automation n8n list:workflow --active=true --onlyId 2>&1) ||
    fail "listing the active workflows failed: $active"
  if printf '%s\n' "$active" | grep -qxF fixwellMailbox001; then
    fail 'the mailbox workflow is active without a mailbox'
  fi
  # Not "id": that holds the id of the inquiry, which the later checks look for.
  for workflow in fixwellErrors0001 fixwellHealth0001 fixwellIntake0001 fixwellRuns000001; do
    printf '%s\n' "$active" | grep -qxF "$workflow" || fail "$workflow is not active"
  done
  log=$(compose logs --no-color automation 2>&1) || fail 'reading the log of automation failed'
  for line in \
    'not published: Mailbox intake (no mailbox configured)' \
    'left out fixwellCredImap001 (imap)'; do
    printf '%s\n' "$log" | grep -qF "$line" || fail "the start did not print: $line"
  done
  step 'the mailbox workflow is imported and not published'
}

# Nor a Google sheet: the report workflow is imported, but not published, and the start says so.
assert_report_workflow_is_left_unpublished() {
  all=$(compose exec -T automation n8n list:workflow --onlyId 2>&1) ||
    fail "listing the workflows failed: $all"
  printf '%s\n' "$all" | grep -qxF fixwellReport0001 || fail 'the report workflow is not in n8n'
  active=$(compose exec -T automation n8n list:workflow --active=true --onlyId 2>&1) ||
    fail "listing the active workflows failed: $active"
  if printf '%s\n' "$active" | grep -qxF fixwellReport0001; then
    fail 'the report workflow is active without a Google sheet'
  fi
  log=$(compose logs --no-color automation 2>&1) || fail 'reading the log of automation failed'
  for line in \
    'not published: Nightly report (no Google sheet configured)' \
    'left out fixwellCredGoogle1 (jwtAuth)' \
    'settings: no Google sheet configured, no keys to remove'; do
    printf '%s\n' "$log" | grep -qF "$line" || fail "the start did not print: $line"
  done
  step 'the report workflow is imported and not published'
}

# A workflow that no file in the repository holds, as one made by hand in the editor would be.
stale_id=smokeStaleCheck01
stale_answer='{"stale":"check"}'
stale_workflow='{"id":"smokeStaleCheck01","name":"Smoke: not in the repository","nodes":[
{"id":"5a1e0000-0000-4000-8000-000000000001","name":"Webhook","type":"n8n-nodes-base.webhook",
"typeVersion":2,"position":[0,0],"webhookId":"5a1e0000-0000-4000-8000-000000000002",
"parameters":{"httpMethod":"GET","path":"stale-check","responseMode":"lastNode","options":{}}},
{"id":"5a1e0000-0000-4000-8000-000000000003","name":"Answer","type":"n8n-nodes-base.set",
"typeVersion":3.4,"position":[220,0],"parameters":{"assignments":{"assignments":[
{"id":"stale","name":"stale","type":"string","value":"check"}]},"options":{}}}],
"connections":{"Webhook":{"main":[[{"node":"Answer","type":"main","index":0}]]}},
"settings":{"executionOrder":"v1","saveDataSuccessExecution":"none"}}'

# Adds it to the running stack with the n8n CLI, and waits until the server serves its webhook.
publish_stale_workflow() {
  # shellcheck disable=SC2016 # expanded by the shell in the container
  output=$(compose exec -T automation sh -c 'printf %s "$1" >/tmp/stale-check.json' sh \
    "$stale_workflow" 2>&1) || fail "writing the stale workflow failed: $output"
  output=$(compose exec -T automation n8n import:workflow --input=/tmp/stale-check.json 2>&1) ||
    fail "importing the stale workflow failed: $output"
  output=$(compose exec -T automation n8n publish:workflow --id="$stale_id" 2>&1) ||
    fail "publishing the stale workflow failed: $output"
  deadline=$(($(date +%s) + 90))
  while :; do
    body=$(get /webhook/stale-check 2>&1) || true
    [ "$body" != "$stale_answer" ] || break
    [ "$(date +%s)" -lt "$deadline" ] || fail "/webhook/stale-check not answering after 90s: $body"
    sleep 2
  done
  step 'a workflow that is not in the repository is published and answers'
}

# Prints "<status> <body>" of its webhook. wget would not show the body of a 404.
# shellcheck disable=SC2016 # JavaScript, not shell variables
stale_webhook_script='
fetch("http://automation:5678/webhook/stale-check", { signal: AbortSignal.timeout(5000) })
  .then(async (response) => console.log(response.status, await response.text()))
  .catch((error) => {
    console.log(error.message);
    process.exit(1);
  });'

# The start unpublishes it, without deleting it. A starting n8n first serves the webhooks it had
# registered and only then applies the unpublish, so this one can still answer for a moment.
assert_stale_workflow_is_unpublished() {
  log=$(compose logs --no-color automation 2>&1) || fail 'reading the log of automation failed'
  printf '%s\n' "$log" | grep -qF "unpublished: $stale_id (not in the repository)" ||
    fail 'the start did not say that it unpublished the stale workflow'
  active=$(compose exec -T automation n8n list:workflow --active=true --onlyId 2>&1) ||
    fail "listing the active workflows failed: $active"
  if printf '%s\n' "$active" | grep -qxF "$stale_id"; then
    fail 'the stale workflow is still published'
  fi
  all=$(compose exec -T automation n8n list:workflow --onlyId 2>&1) ||
    fail "listing the workflows failed: $all"
  printf '%s\n' "$all" | grep -qxF "$stale_id" || fail 'the stale workflow was removed'
  deadline=$(($(date +%s) + 60))
  while :; do
    answer=$(docker run --rm --name "$probe" --network "$network" --entrypoint node "$image" \
      -e "$stale_webhook_script" 2>&1) || true
    case $answer in
      '404 '*'is not registered'*) break ;;
    esac
    [ "$(date +%s)" -lt "$deadline" ] || fail "/webhook/stale-check still answers after 60s: $answer"
    sleep 2
  done
  step 'the restart unpublished it: its webhook is not registered'
}

# /webhook/ is routed publicly but matches no webhook: it must answer 404, without the editor page.
# shellcheck disable=SC2016 # JavaScript, not shell variables
bare_path_script='
fetch("http://automation:5678/webhook/", {
  redirect: "manual", headers: { accept: "text/html" }, signal: AbortSignal.timeout(5000),
})
  .then(async (response) => {
    const body = await response.text();
    const editor = ["__n8nSettings", "n8n.io - Workflow Automation"].some((m) => body.includes(m));
    if (response.status === 404 && !editor) return;
    console.log(`status ${response.status}${editor ? ", the editor page" : ""}`);
    process.exit(1);
  })
  .catch((error) => {
    console.log(error.message);
    process.exit(1);
  });'

assert_no_page_on_bare_webhook_path() {
  answer=$(docker run --rm --name "$probe" --network "$network" --entrypoint node "$image" \
    -e "$bare_path_script" 2>&1) || fail "/webhook/: $answer"
  step '/webhook/ is 404 and not the editor page'
}

# Runs in the n8n container, with the connection settings of the migrator. With `dirty` it changes
# every table, for the reset to undo; then it prints the tables and what they hold. With `time-of`
# and an event_ref it prints only when that run was.
# shellcheck disable=SC2016 # JavaScript, not shell variables
database_script='
const { connect, settings } = require("/fixwell/migrate.cjs");
const { Client } = require("/usr/local/lib/node_modules/n8n/node_modules/pg");
(async () => {
  const client = await connect(Client, settings(process.env), { timeoutMs: 10000 });
  const column = async (text) => (await client.query(text)).rows.map((row) => row.v).join(",");
  if (process.argv[1] === "time-of") {
    // The time of one run, written as the run log writes it.
    const { rows } = await client.query(
      `SELECT to_char(at AT TIME ZONE $$UTC$$, $$YYYY-MM-DD"T"HH24:MI:SS.MS"Z"$$) AS v
         FROM intake_runs WHERE event_ref = $1`,
      [process.argv[2]],
    );
    console.log(rows.map((row) => row.v).join(","));
    await client.end();
    return;
  }
  if (process.argv[1] === "dirty") {
    await client.query("INSERT INTO processed_events (event_id) VALUES ($1)", ["smoke"]);
    await client.query(
      "INSERT INTO workflow_failures (workflow_name, execution_id, last_node, message) VALUES ($1, $1, $1, $1)",
      ["smoke"],
    );
    await client.query("DELETE FROM intake_runs");
  }
  console.log([
    await column(`SELECT tablename AS v FROM pg_tables WHERE tablename IN
      ($$processed_events$$, $$intake_runs$$, $$workflow_failures$$) ORDER BY 1`),
    await column("SELECT event_id AS v FROM processed_events ORDER BY 1"),
    await column("SELECT event_ref AS v FROM intake_runs ORDER BY 1"),
    await column("SELECT execution_id AS v FROM workflow_failures ORDER BY 1"),
  ].join(" | "));
  await client.end();
})().catch((error) => {
  console.log(error.message);
  process.exit(1);
});'

# db-init holds a copy of the role SQL of its own. Runs in the n8n container, which has both
# passwords. Only this refusal passes: a wrong password gives another message.
# shellcheck disable=SC2016 # JavaScript, not shell variables
isolation_script='
const { Client } = require("/usr/local/lib/node_modules/n8n/node_modules/pg");
(async () => {
  for (const [user, password, database] of [
    ["fixwell_app", process.env.APP_DB_PASSWORD, "n8n"],
    ["n8n", process.env.DB_POSTGRESDB_PASSWORD, "fixwell"],
  ]) {
    const client = new Client({ host: "postgres", user, password, database, connectionTimeoutMillis: 5000 });
    let answer = "connected";
    try {
      await client.connect();
    } catch (error) {
      answer = error.message;
    }
    await client.end().catch(() => {});
    if (!answer.startsWith(`permission denied for database "${database}"`)) {
      console.log(`${user} on ${database}: ${answer}`);
      process.exitCode = 1;
    }
  }
})();'

assert_databases_are_closed_to_each_other() {
  answer=$(compose exec -T automation node -e "$isolation_script" 2>&1) || fail "$answer"
  step 'each database role is refused by the other database'
}

database() {
  compose exec -T automation node -e "$database_script" "$@"
}

# The workflow writes its run row last, after the mock has everything: a row that arrives after the
# tables are changed below would fail the check.
wait_for_run_row() {
  ref=$(printf '%s' "$id" | cut -c1-8)
  deadline=$(($(date +%s) + 60))
  while :; do
    held=$(database) || fail "the application database: $held"
    case $(printf '%s\n' "$held" | awk -F ' [|] ' '{ print $3 }') in
      *"$ref"*) break ;;
    esac
    [ "$(date +%s)" -lt "$deadline" ] || fail "no run row for $ref after 60s: $held"
    sleep 2
  done
  step 'the run of the signed inquiry is recorded'
}

# The public list names no event: the run of the last signed inquiry is found by the time that the
# table holds for its event_ref.
assert_run_log_shows_the_inquiry() {
  wait_for_run_row
  at=$(database time-of "$ref") || fail "the application database: $at"
  wait_for_run_log n8n-ai-inquiry-triage run "$at"
  step 'the run log lists the run of the signed inquiry'
}

assert_run_log_answers_other_skills() {
  wait_for_run_log workflow-error-handling list
  wait_for_run_log no-such-skill refusal '404 {"error":"unknown_skill"}'
  step 'the run log serves the failures and refuses an unknown skill'
}

assert_database_and_reset() {
  tables=intake_runs,processed_events,workflow_failures
  before=$(database dirty) || fail "the application database: $before"
  # processed_events also holds the ids of the inquiries posted above.
  case $before in
    "$tables | "*'smoke |  | smoke') ;;
    *) fail "unexpected application tables: $before" ;;
  esac
  step 'the three application tables exist'
  services=$(compose ps -a --services)
  if printf '%s\n' "$services" | grep -qx reset; then
    fail 'up started the reset service'
  fi
  # The command the server runs, without --profile: naming a service is enough.
  output=$(compose run --rm -T reset 2>&1) || fail "reset failed: $output"
  # shellcheck disable=SC2016 # JavaScript, not shell variables
  rows=$(node -e '
const list = (name, key) => require(`./db/fixtures/${name}.json`).map((row) => row[key]).sort().join(",");
console.log(` | ${list("intake_runs", "event_ref")} | ${list("workflow_failures", "execution_id")}`);
')
  after=$(database) || fail "the application database: $after"
  [ "$after" = "$tables | $rows" ] || fail "after the reset: $after"
  step 'the reset service leaves exactly the fixture rows'
  wait_for_run_log n8n-ai-inquiry-triage fixtures
  step 'the run log is back to the fixture runs'
  wait_for_run_log inbound-email-imap email-fixtures
  step 'the run log shows the two email runs of the fixtures on their own'
  wait_for_run_log google-workspace-apis report-fixtures
  step 'the run log shows the demo days of the nightly report'
}

probe_image=$(sed -n 's/^    image: \(postgres:.*\)$/\1/p' deploy/compose.yml | head -n 1)
[ -n "$probe_image" ] || fail 'no postgres image in deploy/compose.yml'

step 'first start'
up
wait_for_webhooks
assert_intake_reaches_the_mock
assert_proxy_refuses_other_calls
assert_mailbox_workflow_is_left_unpublished
assert_report_workflow_is_left_unpublished
get /healthz/readiness >/dev/null || fail '/healthz/readiness is not 200'
step '/healthz/readiness is 200'
assert_no_page_on_bare_webhook_path
assert_run_log_shows_the_inquiry
assert_run_log_answers_other_skills
# Last of the checks of the data: it replaces the rows of the inquiry with the fixtures.
assert_database_and_reset
assert_databases_are_closed_to_each_other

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

# A service called egress on the shared network would answer other projects too, and the mock is
# for the proxy alone. Takes a service and the networks it has to be on, in name order.
assert_networks_and_no_port() {
  container=$(compose ps -q "$1")
  [ -n "$container" ] || fail "no $1 container"
  networks=$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "$container")
  [ "$networks" = "$2 " ] || fail "$1 is attached to: $networks"
  ports=$(docker inspect -f '{{len .HostConfig.PortBindings}} {{.HostConfig.PublishAllPorts}}' "$container")
  [ "$ports" = '0 false' ] || fail "$1 publishes a host port"
  step "$1 is on $2 only and publishes no port"
}
assert_networks_and_no_port egress "${project}_internal ${project}_standin"
assert_networks_and_no_port mock "${project}_standin"

step 'second up'
up
wait_for_webhooks

publish_stale_workflow
step 'restart of automation'
restarted=$(date +%s)
compose restart automation
wait_for_webhooks
step "the webhooks answered $(($(date +%s) - restarted))s after the restart began"
assert_stale_workflow_is_unpublished
# The credentials were imported again, this time next to the data key n8n made for itself.
assert_intake_reaches_the_mock
assert_run_log_shows_the_inquiry

step 'passed'
