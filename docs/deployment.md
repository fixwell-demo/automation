# Deployment

The stack is built to run on a shared server behind a reverse proxy (Traefik), with Cloudflare in
front. The server side and the rules a project has to follow are described in the [deploy
contract](https://github.com/fixwell-demo/infra/blob/main/docs/deploying-a-project.md).

## What gets deployed

`deploy/compose.yml` defines seven services:

| Service      | Purpose                                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------------------- |
| `automation` | n8n, built from `deploy/Dockerfile` with the workflows, migrations and demo data inside the image                   |
| `postgres`   | the database server, reachable only by the other services                                                           |
| `db-init`    | runs at every start and exits: creates the `n8n` and `fixwell_app` roles and their databases and sets the passwords |
| `runners`    | runs the code of Code nodes                                                                                         |
| `egress`     | a forwarding proxy for the [outside calls](#outside-calls), run from the same image as `automation`                 |
| `mock`       | the mock server, run from the same image; it answers every service that is not [live](#outside-calls)               |
| `reset`      | puts the demo data back and exits; in the `reset` profile, so `up` does not start it                                |

The `/tmp` of `automation` is held in memory and limited to 64 MiB; uploaded files pass through it.

### The proxy

Only paths under `https://flows.fixwelldemo.com/webhook/` are routed to n8n. The editor, `/rest`,
`/api`, `/webhook-test/` and `/form` are not routed. The bare `/webhook/` path matches no webhook;
`N8N_ADDITIONAL_NON_UI_ROUTES` makes n8n answer it with 404 where it would otherwise serve the
editor page. Two of the public paths take no signature: `/webhook/health` and the
[run log](runs-and-errors.md#run-log-endpoint), `/webhook/runs`, which is read-only.

| Router            | Paths                         | Limit per visitor                 |
| ----------------- | ----------------------------- | --------------------------------- |
| `automation`      | under `/webhook/`             | 5 requests a second, bursts of 20 |
| `automation-runs` | starting with `/webhook/runs` | 2 requests a second, bursts of 10 |

The run log has a tighter limit because every call runs a workflow, and n8n runs at most five
production executions at once. The limit is per visitor: it does not cap what many visitors can
send together.

The proxy's network is shared with other projects on the server, so their containers can reach
n8n's port and the task broker port directly. Both require a login or a token, apart from the
webhooks, the health check and whatever else n8n serves without one.

### Start sequence

At every start the `automation` container (`deploy/start.sh`) applies the
[database migrations](runs-and-errors.md#migrations), writes the
[settings](nightly-report.md#what-is-stored) that come from its environment into the application
database, creates the n8n credentials from that environment, imports the workflows in its image,
unpublishes every [other published workflow](#workflows-that-are-not-in-the-repository), publishes
those of the image, and only then starts n8n. A workflow whose optional variables are not set is
imported but not published, and the start says so:
`not published: Mailbox intake (no mailbox configured)` without a
[mailbox](mailbox-intake.md#configuration), and
`not published: Nightly report (no Google sheet configured)` without a
[Google sheet](nightly-report.md#configuration). The
workflows are published in file-name order, because n8n refuses to publish a workflow that calls
an unpublished one: `inquiry-intake.json` comes before `mailbox-intake.json`. A
workflow edited in the deployed editor is overwritten at the next start. The same holds for the six
credentials, which are rebuilt from `.env` at every start: the inbound and the outbound signing
secret, the Claude API key, the HubSpot token, the Slack token and the application database login.

At every start the credentials are written with the instance encryption key
(`N8N_ENCRYPTION_KEY`), in n8n's older storage format: the import runs before the server, and n8n
creates its data key only when the server starts. n8n reads both formats. The imported credentials
are therefore not covered by n8n's key rotation, and are replaced from `.env` at each start anyway.

Two more are made only when their variables are set ([below](#variables-on-the-server)): one for
the inbound mailbox and one for the Google service account. One made earlier stays in n8n when the
variables are removed: delete it in the editor.

### Workflows that are not in the repository

The repository is the source of truth for what runs. After the import and before publishing, the
start lists the workflows that n8n has published and unpublishes each one whose id is not that of a
workflow file in the image, with one line each: `unpublished: <id> (not in the repository)`. That
covers a workflow whose file was removed or given another id, and one that somebody made by hand in
the editor: publishing it there lasts until the next start. A workflow whose file is in the image
and whose variables are not set is not one of these; the import leaves it unpublished.

The unpublishing is not complete the instant the server starts: n8n opens its port and serves the
webhooks it had registered, and only then applies the unpublish. The webhook of such a workflow can
still answer for a moment.

The workflow is unpublished, not deleted: it and its past executions stay in the database, and it
can be archived or deleted in the editor. If the list cannot be read or a workflow cannot be
unpublished, the start stops with the reason and n8n does not start, as at every other step.

## What is real and what is a mock in the deployment

Real: the webhook, the signature check, validation, masking, redaction, the retries and the
failure handling.

Real too: the application database, the error workflow, the run log and the reset.

Real as well: the website form. The
[contact form of the demo site](inquiry-intake.md#in-the-deployment) sends its inquiries to the
webhook. The operations app is still answered by the mock.

Real as well: the mailbox. The [mailbox intake](mailbox-intake.md#in-the-deployment) reads a Gmail
mailbox of the demo, directly and not through `egress`. The [nightly report](nightly-report.md) is
published there too.

Mocked by default: the Claude API, HubSpot, Slack, the operations app and Google's token and
Sheets APIs are answered by the bundled mock server (`mock`) on the project's private network,
with fixed answers. A service named in `EGRESS_LIVE` reaches its real host instead
([Outside calls](#outside-calls)). With `EGRESS_LIVE` empty, none of these services' real accounts
is used and no inquiry is sent to them. The mock keeps the last 200 requests it received, with their
headers and bodies, in memory only. For an inquiry it therefore holds the sender's name, email address and
message in clear. In the deployment only `egress` can reach it, and `egress` passes none of its
control API.

Failed executions keep the inquiry in clear in n8n's database for about 168 hours
(`EXECUTIONS_DATA_MAX_AGE` in `deploy/compose.yml`; pruning runs a little later than that).
[Run log, error handling and reset](runs-and-errors.md) lists what else is stored.

## Outside calls

Every outbound HTTP call of the workflows goes to `egress:8080`, with the service as the first
part of the path. `egress` is a forwarding proxy (`egress/src`) with a fixed list of allowed calls:

| Service         | Real host                       | Allowed calls                                      |
| --------------- | ------------------------------- | -------------------------------------------------- |
| `anthropic`     | `https://api.anthropic.com`     | `POST /v1/messages`                                |
| `hubspot`       | `https://api.hubapi.com`        | `POST /crm/v3/objects/contacts/batch/upsert`       |
|                 |                                 | `POST /crm/v3/objects/deals`                       |
| `slack`         | `https://slack.com`             | `POST /api/chat.postMessage`                       |
| `ops-app`       | `https://app.fixwelldemo.com`   | `POST /api/webhooks/automation`                    |
| `google-oauth`  | `https://oauth2.googleapis.com` | `POST /token`                                      |
| `google-sheets` | `https://sheets.googleapis.com` | `POST /v4/spreadsheets/<id>/values/<range>:append` |

In the Sheets call, `<id>` is 1 to 200 letters, digits, `_` or `-`, and `<range>`, as encoded in
the path, is 1 to 300 of letters, digits and `! % _ . ' ( ) * ~ -`. It is the only call that may
carry a query string, which is passed on unchanged.

### Going live

`EGRESS_LIVE` is an optional, comma-separated list of the service names above. It is empty by
default, and everything is answered by the mock. A service in the list is sent to its real host;
the others stay on the mock. Like the other [variables](#variables-on-the-server), it takes effect
at the next deploy.

- `google-oauth` and `google-sheets` are listed together or not at all.
- An unknown name, or only one of the two Google services, stops `egress` with exit code 78 at
  every restart. `automation` waits for `egress` to be healthy, so it does not start, and the
  public log of the deploy job only says that the new version did not become healthy. The reason is
  in the log of the `egress` container only.
- With a service live, the matching variable must hold a real token: `ANTHROPIC_API_KEY`,
  `HUBSPOT_ACCESS_TOKEN` or `SLACK_BOT_TOKEN`. For Google it is the group
  `GOOGLE_SERVICE_ACCOUNT_EMAIL`, `GOOGLE_SERVICE_ACCOUNT_KEY_B64` and `GOOGLE_SHEET_ID`.
- `ops-app` stays on the mock until the operations app has the receiving endpoint.

On 2026-12-25 the deployment had every service but `ops-app` live, and one signed inquiry with
fictional data was accepted: the Claude call, the HubSpot contact upsert and deal creation and the
Slack message succeeded, and the mock answered for the operations app. The nightly report ran there
for the first time at 23:50 UTC that day, and its row reached the Google sheet
([details](nightly-report.md#in-the-deployment)).

Later the same day the website's contact form posted to the deployment: one submission with
made-up details was answered 202, the Claude, HubSpot and Slack calls succeeded, and the mock
answered for the operations app ([details](inquiry-intake.md#in-the-deployment)).

### What is refused, and the limits

- Any other service, method or path is answered 404 and nothing is sent. So are a query string on
  any call but the Sheets one, a request line that does not start with a single `/`, a `#`, and a
  path holding `..`, a backslash or an encoded dot, slash or backslash.
- A request body over 1 MiB is answered 413, and a `Transfer-Encoding` other than `chunked` 400.
  Neither is sent on.
- Only these request headers are passed on: `content-type`, `accept`, `authorization`,
  `x-api-key`, `anthropic-version` and the four `x-fixwell-*` signing headers. The proxy sets
  `host`, `content-length` and `user-agent` itself.
- Of the answer, the status, the body and the headers `content-type` and `retry-after` are passed
  back.
- A redirect is not followed or passed on: it is answered 502. So are an answer over 4 MiB and a
  host that cannot be reached, a failed TLS check included. With no complete answer within 30
  seconds the answer is 504.
- The workflows give up sooner than that: after 20 seconds for the Claude call and 10 for the
  others. When the caller closes its connection, the proxy drops the outside call, so that it does
  not run on next to a retry. The service may have acted on the request all the same.

### What it logs

At start, one line with the services that are live. Then one line per request, except the health
check: the service, the name of the allowed call, where it went (`live` or `standin`, which is the
mock), the status and the time in milliseconds. The status is 499 when the caller gave up while
the outside call was under way. A refused call shows `-` in place of what is not known. No header, body, path, query string or spreadsheet id is logged.

## Images

The n8n, runners and Postgres images are pinned by digest in `compose.yml`,
`deploy/compose.yml` and `deploy/Dockerfile`. A bump has to change all the places that name the
image together; `tests/unit/image-pins.test.ts` fails otherwise.
Dependabot opens one pull request per file, so each of them fails that test on its own:
combine them into one branch by hand before merging.

## How a deploy happens

A push to `main` runs CI. When all test jobs pass:

1. CI builds the image and pushes it to `ghcr.io/fixwell-demo/automation`, tagged with the
   commit SHA. The package has to be public, so that the server can pull it without
   credentials. The first push may create it as private: the deploy then fails at the pull
   step until the package is made public.
2. The deploy job hands `deploy/compose.yml` to the server.
3. The server checks the file against its policy, pulls the images, starts the services and
   waits for their health checks. If they do not become healthy, it puts the previous version
   back and the job fails. It does not undo changes made to the data volumes.
4. The job then checks that the health webhook answers, that an unsigned request to
   `/webhook/inquiry` is refused with 401 and `{"error":"invalid_signature"}`, that the
   [run log](runs-and-errors.md#run-log-endpoint) answers 200 with a list and the CORS header for
   the hub, and that the editor is not served. This shows that the three webhook workflows are
   published, that the signature check answers and that the run log can be read. It does not send
   a signed inquiry, so it shows nothing about new runs being recorded or about the reset.

## Variables on the server

The server keeps them in the `.env` file of the project. A change takes effect at the next
deploy, for `reset` too: the server installs the Compose file with the values from `.env` already
filled in.

| Variable                           | What it is                                                                   | How to generate it     |
| ---------------------------------- | ---------------------------------------------------------------------------- | ---------------------- |
| `POSTGRES_PASSWORD`                | password of the Postgres superuser                                           | `openssl rand -hex 24` |
| `DB_POSTGRESDB_PASSWORD`           | password of the `n8n` database role                                          | `openssl rand -hex 24` |
| `APP_DB_PASSWORD`                  | password of the `fixwell_app` database role, owner of the application tables | `openssl rand -hex 24` |
| `N8N_ENCRYPTION_KEY`               | encrypts the credentials n8n stores                                          | `openssl rand -hex 24` |
| `N8N_RUNNERS_AUTH_TOKEN`           | shared by n8n and the task runners                                           | `openssl rand -hex 24` |
| `N8N_INSTANCE_OWNER_EMAIL`         | login of the owner account                                                   | an email address       |
| `N8N_INSTANCE_OWNER_PASSWORD_HASH` | bcrypt hash of the owner password                                            | `npm run owner:hash`   |
| `INBOUND_HMAC_SECRET`              | signs inquiries from the website                                             | `openssl rand -hex 32` |
| `OPS_APP_HMAC_SECRET`              | signs events to the operations app                                           | `openssl rand -hex 32` |
| `ANTHROPIC_API_KEY`                | key for the Claude API                                                       | see below              |
| `HUBSPOT_ACCESS_TOKEN`             | token of a HubSpot private app                                               | see below              |
| `SLACK_BOT_TOKEN`                  | token of the Slack bot                                                       | see below              |

All twelve are required. Check that all twelve names are in `.env`, each with a value, before you
deploy: a missing one is hard to find afterwards.

| Empty or missing         | What fails                                                               |
| ------------------------ | ------------------------------------------------------------------------ |
| `POSTGRES_PASSWORD`      | `postgres` on a new volume, which refuses to initialise; later `db-init` |
| `DB_POSTGRESDB_PASSWORD` | `db-init`, with `DB_POSTGRESDB_PASSWORD is empty`                        |
| `APP_DB_PASSWORD`        | `db-init`, with `APP_DB_PASSWORD is empty`                               |
| any of the other nine    | `automation`, with `missing required variables:` and the names           |

The message is in the log of that container only. A failed first deploy removes its
containers, and a later failed one replaces `automation`, so the log usually goes with them. The job log, which is public, only says that the new version
did not become healthy, and the server's journal holds what Docker Compose printed, not what the
containers logged.

`INBOUND_HMAC_SECRET` is a long random value shared only with the website, and
`OPS_APP_HMAC_SECRET` one shared only with the operations app. While a service is answered by the
mock, its `ANTHROPIC_API_KEY`, `HUBSPOT_ACCESS_TOKEN` or `SLACK_BOT_TOKEN` must be a made-up value:
the proxy passes the authorisation headers on to the mock, which keeps the headers of the requests
it receives in memory (the last `MOCK_MAX_REQUESTS` requests, 200). Only `egress` can reach the
mock. A service in `EGRESS_LIVE` needs a real one.

`EGRESS_LIVE` is optional and empty by default, so the server's `.env` needs no line for it. It
names the services that reach their real hosts ([Outside calls](#outside-calls)).

`npm run owner:hash` prints the whole `N8N_INSTANCE_OWNER_PASSWORD_HASH=` line. Copy it with its
single quotes: the hash contains `$`, which Compose would otherwise substitute.

`APP_DB_PASSWORD` is the password of the role that owns the application database. A changed
`DB_POSTGRESDB_PASSWORD` or `APP_DB_PASSWORD` is applied at the next deploy, because `db-init` sets
both at every start. It also creates a missing role or database, so a data volume made before the
application database existed gets it. This differs from the local stack, where the roles are created
only with a new volume (see the [README](../README.md#running-it-locally)). `reset` gets the
value of the last deploy, so a change to `.env` reaches the database and the reset together, at the
next one.

`N8N_ENCRYPTION_KEY` and
`POSTGRES_PASSWORD` must be settled before the first deploy, because even a failed first deploy
keeps its volumes:

- `POSTGRES_PASSWORD` is applied only when the database volume is first created. Changing it
  later makes the deploy fail.
- `N8N_ENCRYPTION_KEY` is also stored in the `n8n-data` volume. With a different key n8n
  refuses to start and the deploy fails, and credentials stored under the old key cannot be
  read.

The mailbox variables are not among them. `IMAP_HOST`, `IMAP_USER` and `IMAP_PASSWORD` are
optional as a group, with `IMAP_PORT` (default `993`) and `IMAP_SECURE` (default `true`). With
none of the three set, no mailbox credential is made. With only some of them set, or with a port
or a flag that cannot be read, `automation` does not start. With the three set, the
[mailbox intake](mailbox-intake.md) is published, to read that mailbox. The deployment has no
mail server of its own; there the three are set, for a
[Gmail mailbox of the demo](mailbox-intake.md#in-the-deployment).

Use a dedicated, empty mailbox. When the workflow is first published, every unread mail under
2,000,000 bytes that n8n can read is taken and marked read, also the mail already in it. At most
about 20 an hour are processed, and the rest are never processed. The deployment's mailbox is not
dedicated; a filter in it [stands in for that](mailbox-intake.md#in-the-deployment). Check
[what the mail server has to guarantee](mailbox-intake.md#before-a-real-mailbox-is-connected)
first.

`HUBSPOT_RECORDS_URL` is optional and not among the twelve. It is the address of the HubSpot
account's record pages up to the portal id, such as `https://app.hubspot.com/contacts/12345678`,
and gives the Slack alert its [Open deal button](inquiry-intake.md#the-open-deal-button). Without it
the alert has no such button. With a value of another form `automation` does not start.

The Google variables are not among the twelve either. `GOOGLE_SERVICE_ACCOUNT_EMAIL`,
`GOOGLE_SERVICE_ACCOUNT_KEY_B64` and `GOOGLE_SHEET_ID` are optional as a group, with
`GOOGLE_SHEET_RANGE` (default `Daily!A:K`). With none of the three set, no Google credential is
made and the server's `.env` needs no new line. With only some of them set, or with a value that
fails [the checks](nightly-report.md#configuration), `automation` does not start, and so no
workflow runs. With the three set, the [nightly report](nightly-report.md) is published. While the
two Google services are not in [`EGRESS_LIVE`](#outside-calls), the mock answers: the report
records `ok` although nothing reaches Google, and the key must be a generated throwaway one.

## Testing the deployment locally

```sh
npm ci
npm run deploy:smoke
```

It needs Docker with Compose. It builds the image and starts `deploy/compose.yml` with generated
secrets and a network of its own. It waits for the three webhooks, sends a signed inquiry and
checks inside the `mock` container that the mock server received the Claude, HubSpot contact,
HubSpot deal, Slack and operations app requests for it. It checks that `egress` refuses calls that
are not on its list, the mock's control API among them, that the mock did not receive the refused
Slack call, and that `automation` cannot reach the mock directly. It checks that the run log lists
the run of that inquiry, serves the failures and refuses an unknown skill. It runs without a Google
sheet, and checks that the nightly report is imported and not active, that the start says why (for
the workflow, the credential and the settings) and that after the reset the run log holds the four
demo report days. It runs without a mailbox, and checks that the mailbox workflow is imported and
not active, that the health, inquiry intake, error handler and run log workflows are active and
that the start says so. It then changes three of the application tables, checks that `up` did not
start `reset`, runs `docker compose run --rm -T reset` and checks that the tables and the run log
hold the demo rows again, the two email runs also on their own under `inbound-email-imap`. It also
checks that each database role is refused by the other database, that the `n8n` role is not a
superuser, the container users, that `egress` is only on the project's private network and the one
it shares with the mock, that `mock` is only on the latter, and that neither publishes a port. Then
it starts the stack a second time, restarts n8n, sends a second signed inquiry, checks the mock
server and the run log for it, and removes everything again. Before that restart it publishes a
workflow that is not in the repository; after it, it checks that this workflow is unpublished and
that its webhook no longer answers. It prints how long each start took, to compare with the 180
seconds the server waits. Set `KEEP_IMAGE=1` to keep the built image.

## Reaching the editor

The editor is not reachable from the internet. The owner can reach it through an SSH tunnel
with administrator access to the server: look up the address of the `automation` container
there, then forward a local port to port 5678 of that address.

```sh
ssh -L 5678:<container address>:5678 <administrator>@<server>
```

Then open `http://localhost:5678`. The session cookie is marked secure, so use a browser that
accepts such cookies on `localhost`, for example Chrome or Firefox. The address of the
container can change at a deploy.

## Nightly reset

The command for the server to run every night, from the project's Compose file:

```sh
docker compose run --rm -T reset
```

It leaves `processed_events` empty and `intake_runs`, `workflow_failures` and `daily_reports`
holding the demo rows. Run between 23:50 and midnight UTC, it erases the outcome of that day's
[nightly report](nightly-report.md#limits).
The schedule is the server's and is not part of this repository. Details and exit codes are in
[Run log, error handling and reset](runs-and-errors.md#reset).

On 2026-12-26 the reset ran at 03:00 UTC in the deployment for the first time with this project and
completed, and after it the website's three demo inquiries arrived and were processed. The server
restarted itself for updates at 04:30 UTC, and the stack came back with six workflows published.

The reset does not clear:

- the settings in `app_settings`, which come from `.env`;
- failed executions in n8n's database, with the inquiry in clear, until pruned;
- the mock server's list of its last 200 requests, in memory, gone when `mock` restarts.

## Operating notes

- n8n buffers up to 20 MiB of ordinary `multipart/form-data` fields per request before the
  workflow starts, and none of its limits covers part names or file names. The first step of the
  intake refuses every multipart request, so none of this reaches the task runner, but n8n has
  still parsed the request by then. The server's policy allows no body-size middleware on the
  project's router, so a cap on the request size for this route has to come from the proxy's
  global configuration or from the CDN in front of it.
- A rollback runs the older image's own start sequence. An image built before the start
  [unpublished workflows that are not in the repository](#workflows-that-are-not-in-the-repository)
  does not have that step: what a newer version added stays published, as the next three notes
  describe, and has to be unpublished by hand. An image that has the step unpublishes at its start
  what it does not hold; tables and credentials stay.
- If the deployment is rolled back to an image without the run log, the workflows that the older
  image does not contain stay published in the database: the run log (`Runs`) and the error
  handler (`Error handler`), and, in a version without the intake, the inquiry intake
  (`Inquiry intake`) too. The run log then keeps answering from data that is no longer reset,
  because the older version has no `reset` service. A left-over intake accepts inquiries and then
  fails, because the `egress` service is gone. Unpublish these workflows by hand in the editor.
- A rollback to an image without the mailbox intake leaves that workflow as it is in the
  database. Without mailbox variables it is not published, and stays so. With a mailbox
  configured, as in the deployment now, it would stay published and keep marking mail read, while
  the older inquiry intake
  has no trigger for its calls: each call fails to start, the mails are lost, and each batch gives
  one failure row and one alert. The older image accepts the newer database schema. Unpublish the
  mailbox workflow in the editor before such a rollback.
- A rollback to an image without the nightly report leaves its workflow, the tables
  `daily_reports` and `app_settings` and any Google credential in the database. Without the Google
  variables the workflow is not published, and stays so. Had they been set, it would stay published
  and fire at 23:50 UTC, while the older mock has no answer prepared for Google: expect a failure
  row and an alert each night (inferred, not tried). Unpublish it in the editor before such a
  rollback.
- A rollback to an image from before the [forwarding proxy](#outside-calls), with a real token in
  `.env` (whether or not its service is in `EGRESS_LIVE`), runs the mock under the name `egress` on
  the `internal` network. n8n then sends that token to the mock, which keeps request headers in
  memory behind a control API without authentication that `automation` and `runners` can reach.
  Before such a rollback, empty `EGRESS_LIVE` and replace the real tokens in `.env` with made-up
  values. Otherwise accept that the mock holds them, and restart `egress` to empty its memory;
  later calls fill it again.
- The server's own restore after a failed deploy is different. It starts the previous version with
  the values it was deployed with, which are written into its installed Compose file, so it does
  not pick up tokens added to `.env` since. If real tokens were already there at the previous
  deploy, and that version still had the mock as `egress`, the mock had them already.
