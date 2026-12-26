# Fixwell automation (n8n)

[![CI](https://github.com/fixwell-demo/automation/actions/workflows/ci.yml/badge.svg)](https://github.com/fixwell-demo/automation/actions/workflows/ci.yml)

Workflow automation for the fictional Fixwell Home Services on self-hosted n8n: inquiry intake, CRM, chat alerts, email, spreadsheets.

Part of the **Fixwell demo lab** by Andrei Hurjui. Fixwell is a fictional company
and all data is made up.

## What is in here

This is the scope the project is being built towards. The table below shows the state of
each part.

- Self-hosted **n8n** in Docker, workflows versioned as JSON and imported on deploy
- Inquiry intake: signed webhook → validation → masking → AI classification → **HubSpot** deal → **Slack** alert
- Inbound email (IMAP) into the same pipeline
- A nightly report appended to a **Google Sheet**, and **Gmail** steps
- Error workflow with alerts, and a test harness that runs every workflow against fixtures

## Demonstrated features

| Feature                                                        | Status                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Self-hosted n8n with workflows as code and an automated import | live at flows.fixwelldemo.com                                                                                                                                                                                                                                                           |
| Inquiry intake with masking and AI classification in n8n       | live: submit the [contact form](https://site.fixwelldemo.com/contact/) with made-up details ([read first](docs/inquiry-intake.md#in-the-deployment)), see the [run log](https://flows.fixwelldemo.com/webhook/runs?skill=n8n-ai-inquiry-triage)                                         |
| HubSpot contacts and deals created from inquiries              | live: submit the [contact form](https://site.fixwelldemo.com/contact/) with made-up details ([read first](docs/inquiry-intake.md#in-the-deployment)), see the [run log](https://flows.fixwelldemo.com/webhook/runs?skill=hubspot-crm-integration)                                       |
| Slack alerts with action buttons                               | live: submit the [contact form](https://site.fixwelldemo.com/contact/) with made-up details ([read first](docs/inquiry-intake.md#in-the-deployment)), see the [run log](https://flows.fixwelldemo.com/webhook/runs?skill=slack-integration); handling the Acknowledge action is planned |
| Google Sheets and Gmail steps                                  | live: a nightly report adds a row to a [public sheet](https://docs.google.com/spreadsheets/d/1Ad0BAUsDhi_Arv4YP9jymwqTVPxqEDz9mUOqOcCjYac/edit) ([read first](docs/nightly-report.md#in-the-deployment)); Gmail steps planned                                                           |
| Inbound email processed over IMAP                              | live: mail `fixwelldemo+inquiries@gmail.com` ([read first](docs/mailbox-intake.md#in-the-deployment)), see the [run log](https://flows.fixwelldemo.com/webhook/runs?skill=inbound-email-imap)                                                                                           |
| Sending domain with SPF, DKIM and DMARC                        | records published for the demo domain and checked by the script                                                                                                                                                                                                                         |
| Error workflow, retries and a tested failure path              | deployed; tested locally against mocks                                                                                                                                                                                                                                                  |
| Public run log with masked values                              | live at flows.fixwelldemo.com                                                                                                                                                                                                                                                           |
| Application database with migrations and a reset to demo data  | deployed, holds the run log; the nightly reset ran there on 2026-12-26                                                                                                                                                                                                                  |

Deployment to `flows.fixwelldemo.com` is automated from `main`
([docs/deployment.md](docs/deployment.md)). `showcase.yml` lists each feature and marks it
`live` once it can be tried, with its address, how to try it, and where its source
and tests are. The [contact form of the demo site](https://site.fixwelldemo.com/contact/) posts to
the deployment.

## Inquiry intake

A signed webhook takes an inquiry, checks it against its contract, classifies it with Claude,
writes a HubSpot contact and deal, posts a Slack alert and forwards the result to the
operations app. Locally, the mock server answers for all of these services.
[How it works, what each service receives and how to try it](docs/inquiry-intake.md).

## Inbound email

A second workflow reads a mailbox over IMAP and hands each inquiry to the same pipeline, without
the forward to the operations app. Locally a mail server in the stack stands in for the mailbox.
The deployment reads a Gmail mailbox of the demo.
[What is taken from a mail, what is skipped and the limits](docs/mailbox-intake.md).

## Nightly report

A scheduled workflow appends the day's figures, counts and an average duration, to a Google Sheet as
a service account. It is optional and runs only with its variables set. Locally the mock server
answers for Google. The deployment writes to a
[sheet anyone can view](https://docs.google.com/spreadsheets/d/1Ad0BAUsDhi_Arv4YP9jymwqTVPxqEDz9mUOqOcCjYac/edit).
[The row, authentication, failures and limits](docs/nightly-report.md).

## Run log and errors

Inquiries that get through the pipeline are recorded with masked values. Failed executions of the
intake, the mailbox intake, the nightly report and the run log are recorded and announced to Slack
(the mock server locally), within stated limits. A public read-only endpoint serves both lists, and
the days of the nightly report.
[What is stored, the error workflow, the run log and the reset](docs/runs-and-errors.md).

## Sending domain records

A script reads a domain's SPF, DKIM and DMARC records from DNS and reports what is missing, broken
or weak. The demo's domain has these records published, and one test message sent by hand from it
passed SPF, DKIM and DMARC at Gmail; no project sends mail yet.
[The demo's records, the record template, what is checked and what is not](docs/email-deliverability.md).

```sh
npm run dns:check -- --domain example.com --dkim-selector sel1
```

## Running it locally

You need Docker with Compose, and Node 22.18 or newer.

1. Install the dependencies:

   ```sh
   npm ci
   ```

2. Create your settings file:

   ```sh
   cp .env.example .env
   ```

   Fill in `POSTGRES_PASSWORD`, `DB_POSTGRESDB_PASSWORD`, `APP_DB_PASSWORD`,
   `N8N_ENCRYPTION_KEY` and `N8N_RUNNERS_AUTH_TOKEN`. You can generate each one with
   `openssl rand -hex 24`.

   Also fill in the secrets of the services the workflows call: `INBOUND_HMAC_SECRET`,
   `OPS_APP_HMAC_SECRET`, `ANTHROPIC_API_KEY`, `HUBSPOT_ACCESS_TOKEN` and `SLACK_BOT_TOKEN`.
   With the bundled mock server any made-up non-empty value works. Do not use real keys with
   the mock server, because it records what it receives.

   The local mail server is started with `IMAP_USER` and `IMAP_PASSWORD`: keep the `IMAP_*`
   values of `.env.example` and make up a password of letters and digits. A `.env` created before
   these lines existed needs them added.

   The `GOOGLE_*` lines can stay empty: they are for the optional
   [nightly report](docs/nightly-report.md#configuration).

   The last required value is the password hash from the next step.

3. Hash the owner password. It needs at least 12 characters and at most 72 bytes.

   ```sh
   npm run owner:hash
   ```

   Replace the `N8N_INSTANCE_OWNER_PASSWORD_HASH=` line in `.env` with the whole line that
   is printed. The value is single-quoted because a bcrypt hash contains `$`.

4. Keep `N8N_SECURE_COOKIE=false`, as set in `.env.example`, for local use over plain http.

5. Start the stack, migrate the application database, import the credentials, then import and
   publish the workflows:

   ```sh
   npm run up
   ```

   The database roles and their passwords are set only when the database volume is first created.
   A volume created before `APP_DB_PASSWORD` or `DB_POSTGRESDB_PASSWORD` existed, or a changed
   database password, needs `docker compose down -v` once, which deletes the local n8n data.

   With the stack running, `npm run db:migrate` applies new database migrations and writes the
   settings from the environment, and `npm run data:reset` puts the demo rows back.

6. Open the editor at `http://localhost:5678`. Log in with `N8N_INSTANCE_OWNER_EMAIL` from
   `.env` (default `owner@example.com`) and the password you hashed.

7. Check the imported workflow:

   ```sh
   curl http://localhost:5678/webhook/health
   ```

   It returns `{"status":"ok","service":"fixwell-automation"}`. A freshly published webhook
   can take a few seconds to answer.

8. Stop the stack. The database and n8n volumes are kept.

   ```sh
   npm run down
   ```

The mock server listens on `http://127.0.0.1:8089`, and the local mail server takes SMTP on
port `3025` and serves its API on `8090`. You can override the network range and the host ports
with `COMPOSE_SUBNET` (default `10.213.178.0/24`), `N8N_HOST_PORT` (default `5678`),
`MOCKS_HOST_PORT` (default `8089`), `MAIL_SMTP_HOST_PORT` (default `3025`) and
`MAIL_API_HOST_PORT` (default `8090`). If you change `N8N_HOST_PORT`, set
`N8N_WEBHOOK_URL` (default `http://localhost:5678/`) to match, or the editor shows webhook
addresses on the old port.

## Deployment

CI builds an image with the workflows inside and deploys it with `deploy/compose.yml`. Only the
production webhooks are public. [docs/deployment.md](docs/deployment.md) lists the variables the
server needs and how to test the deployment locally.

## Tests

One command runs everything:

```sh
npm test
```

It runs three layers in order:

- Workflow lint (`npm run lint:workflows`): the committed workflow files are in normalised
  form and pass the checks for embedded credentials, known token formats, literal values
  under secret-looking keys, and email addresses outside `example.com`.
- Unit tests (`npm run test:unit`): the mock server, the workflow normaliser, the lint including its
  command line, the event contracts and the table of inquiry cases (with a test that the cases
  notice every rule of the contract), the signing helper, the builder of test mail, the credential
  builder, the migration runner, the settings writer, the reset, the Code nodes of the intake, the mailbox
  intake, the error workflow and the run log, the workflow wiring,
  the deployment files, the failure paths of the import scripts against a stub `docker`, the
  masking of secrets in test output, and the
  [sending-domain record check](docs/email-deliverability.md#tests) including its command line
  against a fake DNS server. They do not need Docker.
- Integration tests (`npm run test:integration`): start the real stack with generated secrets. They
  check health, authentication on the editor API, which parts of the public API are switched off,
  the imported and published webhook, request recording by the mock server, delivery to the local
  mail server, a database role without superuser rights, non-root containers, loopback-only ports,
  the imported credentials, the outbound address rules, the export round trip, the application database, the error workflow and the run
  log, the [nightly report](docs/nightly-report.md#tests), and the
  [mailbox intake](docs/mailbox-intake.md#tests), including an outage of the mail server. The gate and pipeline
  tests of the [inquiry intake](docs/inquiry-intake.md#tests) post signed
  events and check the answers and what the mock server received.

The integration run needs Docker and takes about thirteen minutes once the images are downloaded.
CI runs the suite in three groups ([groups.json](tests/integration/groups.json)) on separate
machines at the same time.
It uses a fixed project name and fixed ports, so run one at a time; a run that was
interrupted is cleaned up by the next run.
Set `KEEP_STACK=1` to keep the test stack running after a run whose startup succeeded. It
listens on `http://127.0.0.1:15678` (n8n), `http://127.0.0.1:18089` (mocks) and, for the mail
server, on `13025` (SMTP), `13143` (IMAP) and `18090` (API). Its owner
password is generated for the run and not stored, so use it to inspect containers and
webhooks, not to log in to the editor.

## Workflows as code

Workflows live in `workflows/*.json`, one file per workflow. The files are in a normalised
form: only `id`, `name`, `nodes`, `connections` and `settings`, with nested keys sorted, so
that diffs stay stable.

To change a workflow, edit it in the n8n editor, export it while the stack is running, and
commit the result:

```sh
npm run workflows:export
```

The export skips archived workflows and lints the directory afterwards. It does not delete
files, so remove the old file yourself after renaming, deleting or archiving a workflow.

```sh
npm run workflows:import
```

The import, also run by `npm run up`, imports every file and publishes it, in file-name order.
Without a configured mailbox the mailbox intake is imported but not published, and without a
configured Google sheet the nightly report. The import fails if a workflow it publishes does not become active. Export your editor changes before you run it.

It also unpublishes every published workflow that no file holds, including one made by hand in the
editor, and prints `unpublished: <id> (not in the repository)` for each. It does not delete it. To
keep a workflow made in the editor, export it first.

Credentials are never exported and are not stored in the repository.
`npm run lint:workflows` rejects files with embedded credentials, known token formats,
literal values under secret-looking keys in node parameters, or email addresses outside
`example.com`. It also rejects files that are not normalised, have a bad or duplicate id, a
duplicate name, or a file name that does not match the workflow name. It never prints the
offending value. The lint is a safety net for common mistakes, not a guarantee. CI also
scans the whole history with gitleaks.

## Mock server

`mocks/` holds a small HTTP server without dependencies. It stands in for the external APIs
the workflows call. It records every request under `/<service>/...`, and you can
program its responses through `/__control/...`. By default it answers the calls of the
inquiry intake with success responses. It is part of the local and test stacks. In the deployment it
answers by default, behind a forwarding proxy, and a service listed in `EGRESS_LIVE`
[reaches its real host](docs/deployment.md#outside-calls).

## Security notes

- The instance owner is created from environment variables, so the setup screen is never
  open.
- API keys for n8n's public REST API are disabled and its documentation page is switched
  off. The API routes are still there, they accept the owner's session cookie, and the raw
  OpenAPI document is served without a login, so a deployment has to keep `/api` closed at
  the reverse proxy.
- Code nodes run in a separate task runner container.
- Containers run as non-root users with `no-new-privileges`.
- Postgres has no host port, and n8n connects with a role that is not a superuser.
- Published ports bind to `127.0.0.1`.
- Container images are pinned by digest.
- Secrets come from the environment or `.env`, which is not committed.
- CI scans the history for secrets and audits the npm dependencies.

## Configuration

Settings come from environment variables. Copy `.env.example` to `.env` and fill it
in. No secret is stored in this repository.

## Licence

MIT
