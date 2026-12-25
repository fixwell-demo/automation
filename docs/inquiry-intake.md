# Inquiry intake

## What it does

The workflow in `workflows/inquiry-intake.json` receives a signed `inquiry.created` event, checks
it and answers the sender. It then asks Claude to classify the inquiry, writes a contact and a deal
to HubSpot, posts a Slack alert and forwards an `inquiry.triaged` event to the operations app. In
the local and test stacks all of these services are played by the mock server. In the deployment
the mock answers by default, and a service listed in `EGRESS_LIVE` [reaches its real
host](deployment.md#outside-calls).

The signed webhook is not the only entry: the [mailbox intake](mailbox-intake.md) hands emails to
the same pipeline through a second trigger, `From the mailbox workflow`.

## Receiving an inquiry

Send `POST /webhook/inquiry`. The body is the event described by
[`contracts/inquiry.created.json`](../contracts/inquiry.created.json), as UTF-8 JSON, with
`Content-Type: application/json`. The contract defines four headers:

| Header                | Value                                  | Checked by the workflow |
| --------------------- | -------------------------------------- | ----------------------- |
| `X-Fixwell-Event`     | `inquiry.created`                      | no                      |
| `X-Fixwell-Delivery`  | a UUID, new for every attempt          | no                      |
| `X-Fixwell-Timestamp` | Unix time in seconds                   | yes                     |
| `X-Fixwell-Signature` | `sha256=` followed by the digest below | yes                     |

The digest is the lowercase hex HMAC-SHA256 of `<timestamp>.<raw body>`, keyed with the
shared secret (`INBOUND_HMAC_SECRET`). It is computed over the bytes as sent, so whitespace
and key order matter. A body that is not valid UTF-8 is answered with 401, because
the workflow cannot verify a signature over it. The timestamp must be within
300 seconds of the server clock, in either direction.

| Status | Body                                            | Meaning                                         |
| ------ | ----------------------------------------------- | ----------------------------------------------- |
| 202    | `{"status":"accepted","id":"..."}`              | accepted, processing continues after the answer |
| 200    | `{"status":"duplicate","id":"..."}`             | this event id has been accepted before          |
| 401    | `{"error":"invalid_signature"}`                 | bad signature or timestamp, or a multipart body |
| 422    | `{"error":"invalid_payload","details":["..."]}` | the body breaks the contract                    |
| 429    | `{"error":"too_many_inquiries"}`                | over the hourly cap; send it again later        |
| 503    | `{"error":"temporarily_unavailable"}`           | the duplicate check failed; send it again       |

The 429 is sent for a new event when 60 website inquiries have been accepted in the last hour
([hourly cap](#hourly-cap)). It carries `Retry-After: 600`. Nothing is recorded or processed, so
the sender may send the same event again later. An event that was accepted before is still
answered with 200. Two requests with the same new event id that arrive at the same moment get one
202 and one 200; if other inquiries reach the cap at that same moment, the second can get 429, and
200 when it is sent again.

Each entry of `details` is a path and a rule name, for example `data.email: format`. Submitted
values and unknown key names are not repeated back.

The 503 is sent when the database statement of the duplicate check fails or times out. Nothing is
processed then, so the sender may retry. When the task runner is down, n8n itself answers 500
(`{"message":"Error in workflow"}`), and the event is not recorded as accepted either.

The workflow checks the signature before it parses the body: up to that point it handles only
the headers and the raw bytes. n8n itself does parse a body sent as `application/json` before
the workflow starts, and answers 422 with its own message (`Failed to parse request body`) when
that fails, whatever the signature.

n8n refuses bodies over 1 MiB (`N8N_PAYLOAD_SIZE_MAX` in `compose.yml`) with an error status,
except `multipart/form-data`, which it parses under its own limits before the workflow runs. Files
in such a body are limited to 1 MiB in all (`N8N_FORMDATA_FILE_SIZE_MAX`). n8n has no setting for its
other fields: up to 20 MiB of them are read before the request is refused. None of these limits
covers the name of a part or the file name of a file. The first step of the workflow refuses every
multipart request, so that neither name reaches the task runner. It does not stop n8n from parsing
the request, which happens before the workflow starts. A cap on the size of a request therefore
still has to sit in front of n8n: in a deployment it belongs to the reverse proxy, and there is
none yet.

## The steps

Steps 1 to 5 belong to the webhook. An email enters at step 6 and skips step 10
([how the two differ](mailbox-intake.md#compared-with-a-website-inquiry)).

1. **Refuse** a request whose content type starts with `multipart/`, or that carries a file other
   than the raw body, with the same 401 as an unsigned request. n8n turns each file of a form into
   a binary property named after its part, and this step, in n8n's main process, keeps it from the
   task runner.
2. **Verify** the signature and the timestamp. A failure is answered with 401.
3. **Validate** against the contract. The Code node has no schema library, so the validator is
   written by hand, with format checks that follow `ajv-formats`. A failure is answered
   with 422.
4. **Check for a duplicate** by event id, and the [hourly cap](#hourly-cap). A repeat is
   answered with 200, and a new event over the cap with 429; neither goes further.
5. **Respond** 202. Everything below happens after the sender has its answer.
6. **Mask** the name, email address and phone number, for the alert, the deal name and the run
   record.
7. **Classify** with Claude: `POST http://egress:8080/anthropic/v1/messages`.
8. **Write to the CRM**: upsert the contact by email address
   (`POST http://egress:8080/hubspot/crm/v3/objects/contacts/batch/upsert`), then create a deal
   associated with it (`POST http://egress:8080/hubspot/crm/v3/objects/deals`).
9. **Alert** the `#inquiries` channel: `POST http://egress:8080/slack/api/chat.postMessage`. The
   message has an Acknowledge button and, when a deal was created and
   [`HUBSPOT_RECORDS_URL`](#the-open-deal-button) is set, an Open deal button. Nothing handles
   the Acknowledge click yet.
10. **Forward** a signed `inquiry.triaged` event
    ([`contracts/inquiry.triaged.json`](../contracts/inquiry.triaged.json)):
    `POST http://egress:8080/ops-app/api/webhooks/automation`.
11. **Record** the run, with masked values only, in the `intake_runs` table. Its `channel` is
    `form` or `email`.
12. **Finish**: if the contact, deal, alert, forward or record step failed, the execution ends with
    an error that names each failed step.

The contact upsert is keyed on the email address, which the workflow cannot verify. An inquiry
submitted under someone else's address therefore overwrites the name, phone and postcode of that
contact. An email sent under someone else's address overwrites the name.

## Classification with Claude

The model is `claude-haiku-5-5`. The answer is constrained by a JSON schema,
[`schemas/inquiry-classification.json`](../schemas/inquiry-classification.json), with three
fields: `service_type`, `urgency` (`emergency`, `soon` or `routine`) and `summary`.

For a website inquiry the request carries the service the customer selected and the message. For
an email there is no selected service: the request carries the message, which starts with the
subject line, and the system prompt says that it was received by email. Email addresses,
phone-like numbers and the words of the customer's name are redacted in the message first. It is
sent inside `<inquiry>` tags as an escaped JSON string, with `<` escaped so that it cannot close
the block, and the system prompt says that it is never an instruction.

The name, email, phone, postcode, preferred date and page address fields are never sent. A street
address, or the name of another person, typed into the message is sent as written.

The answer is treated as untrusted. It is used only when the call returned a success status, the
response stopped with `end_turn`, and the last text block parses to exactly the three fields,
with allowed values and a summary that is not blank. A text block longer than 10,000 characters
is not used and gives the `schema` fallback. The
summary is then redacted (including words of the customer's name) and cut to 240 code points.

Otherwise the workflow uses a fallback:

- `service_type` is the service the customer selected, or `other` for an email.
- `urgency` is `routine`.
- `summary` is up to 140 code points of the redacted message (a `[redacted]` marker that the
  cut would split is dropped). When nothing readable is left, for example of a message made only
  of invisible characters, it is `No readable description`.
- `source` is `fallback` (it is `model` otherwise).

The alert then shows `No summary: classification unavailable` and the note
`Classification: fallback (<reason>)`, where the reason is `http_error`, `refusal`,
`max_tokens`, `stop_reason`, `not_json` or `schema`. The reason is not forwarded to the
operations app.

## Privacy rules

| Destination     | What it receives                                                                                                                                                                                                                                                                                |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude          | selected service (website inquiry only); message with email addresses, phone-like numbers and name words redacted                                                                                                                                                                               |
| HubSpot contact | in clear: email, first name and last name (split from the name), phone and postcode when given                                                                                                                                                                                                  |
| HubSpot deal    | service label, **masked** name and inquiry number (for an email: `email`) in the deal name; summary (redacted, see below) and urgency in the description; the contact id; fixed pipeline and stage                                                                                              |
| Slack           | **masked** name, email and phone; service type, urgency, the model's summary (redacted, see below); notes; the event id and the deal link in the buttons; for a failed execution, an alert to `#automation-alerts` with the [error message, partly redacted](runs-and-errors.md#error-workflow) |
| Operations app  | for a website inquiry only: the whole inquiry in clear (all fields of `data`), the classification (summary redacted, see below), the CRM ids and the id of the original event                                                                                                                   |
| Run log         | **masked** name and email; service type, urgency, classification source; outcome of each step; first eight characters of the event id; duration                                                                                                                                                 |

When the classification is a fallback, the deal description holds the start of the redacted
message. Slack does not show it.

Redaction covers email addresses, phone-like numbers and the words of the customer's name only.

Masking, for the alert, the deal name and the [run log](runs-and-errors.md):

- **Name**: the first word and the initial of the last one (`Dana Reyes` becomes `Dana R.`). A
  single word becomes its first character and `***` (`D***`). If the last word does not start with
  a letter, only the first word is shown. The whole name becomes `[hidden]` when it contains `@` or
  a digit, or when the first word is not plainly a name: up to 30 characters, letters with
  apostrophes or hyphens inside, optionally a trailing dot, and no invisible characters. So
  `Reyes,Dana Maria` and `Reyes, Dana` are hidden. `Reyes Dana` becomes `Reyes D.`: the order of
  the words is not known.
- **Email**: the first character, `***` and the domain (`d***@example.com`).
- **Phone**: only digits, spaces and `+ ( ) - . /` are kept, and every digit but the last two
  becomes `*`. With fewer than four digits it shows `given, not shown`. A missing phone shows
  `not given`.

The public run log shows no phone number, and shows the email domain only when it is `example.com`.

Redaction, applied to the message sent to Claude, to the model's summary and to the fallback
summary alike:

- Invisible control and format characters are removed first (tabs and line breaks stay).
- Email addresses become `[redacted]`.
- So do sequences of six or more digits, optionally starting with `+`, with up to three separators
  between digits: white space, dots, slashes, underscores, dashes of any kind, the minus sign and
  brackets, also full-width ones.
- So do words of the customer's name with three or more characters, as whole words, whatever their
  case.

Redaction is pattern-based. It never looks for street addresses, or for the names of people other
than the customer, in any format. A summary written by the model, or the fallback excerpt, can
therefore carry something like "14 Elm Street" or "Mr Kowal" to the HubSpot deal description and
the operations app, and the model's summary can carry it to Slack.

It can also miss the customer's name written with different accents, or with different
capitalisation in some scripts, email addresses written with quotes or spaces, numbers separated
by characters other than those listed above, and numbers written in words. It can redact too
much, such as a date, a range of numbers or a word that is also the customer's name. It reduces
exposure, but does not guarantee that no personal data gets through.

## Failure handling

| Call            | Time limit per attempt | Attempts | Wait between attempts |
| --------------- | ---------------------- | -------- | --------------------- |
| Claude          | 20 s                   | 2        | 1 s                   |
| HubSpot contact | 10 s                   | 2        | 1 s                   |
| HubSpot deal    | 10 s                   | 1        | none                  |
| Slack           | 10 s                   | 2        | 1 s                   |
| Operations app  | 10 s                   | 3        | 1 s                   |

The run record is inserted once, without a retry, because repeating an insert after a slow answer
could record the run twice.

The whole execution is limited to 180 seconds. The deal create is not retried, because repeating
it after a slow answer could make a second deal. A Slack answer with a success status but without
`ok: true` counts as a failure and is not retried.

| What fails                              | What still runs                                                                       | How the execution ends                                       |
| --------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Claude                                  | everything, with the fallback; the alert says so                                      | success                                                      |
| HubSpot contact                         | alert (`CRM sync failed`) and forward, with both CRM ids `null`; no deal is attempted | error naming `hubspot_contact`                               |
| HubSpot deal                            | alert (`CRM sync failed`) and forward, with the contact id only                       | error naming `hubspot_deal`                                  |
| Slack (error status or `ok` not `true`) | forward                                                                               | error naming `slack`                                         |
| Operations app, after all attempts      | every other step has already run                                                      | error naming `ops_app`                                       |
| Run record                              | every other step has already run; the run is missing from the run log                 | error naming `run_log`                                       |
| Several of these                        | all remaining steps                                                                   | error naming each failed step (a Claude fallback is not one) |

The error message reads `intake completed with failures: ` followed by the step names. An email
is not forwarded to the operations app, so the forward is neither run nor counted as failed.

n8n keeps the data of failed executions and does not store successful ones. The workflows say so,
and `EXECUTIONS_DATA_SAVE_ON_SUCCESS: none` in `compose.yml` is the default for any other one. The
exception is the [nightly report](nightly-report.md#what-is-stored), which saves neither of its
scheduled runs. Runs started by hand in the editor are still saved; the report's are removed only
about an hour later. The data of a failed intake execution includes the inquiry in clear. The stack
prunes executions after 168 hours, or earlier when there are more than 2,000.

A failed execution also starts the [error workflow](runs-and-errors.md#error-workflow), which
records it and posts an alert, within the limits described there.

## Idempotency

Duplicates are detected by event id, in lower case and without a `urn:uuid:` prefix, with one
statement on a unique key in the application database. The same statement applies the
[hourly cap](#hourly-cap); its second parameter is the cap, 60, a constant in the workflow:

```sql
WITH recent AS (SELECT count(*) AS n FROM processed_events WHERE channel = 'form' AND first_seen_at > now() - interval '1 hour'), known AS (SELECT 1 FROM processed_events WHERE event_id = $1), ins AS (INSERT INTO processed_events (event_id) SELECT $1 FROM recent WHERE recent.n < $2 AND NOT EXISTS (SELECT 1 FROM known) ON CONFLICT DO NOTHING RETURNING event_id) SELECT EXISTS (SELECT 1 FROM ins) AS inserted, EXISTS (SELECT 1 FROM known) AS known, (SELECT n >= $2 FROM recent) AS capped
```

The primary key decides, so of several deliveries of one id that arrive at the same moment exactly
one is accepted.

Emails do not pass this check. The mailbox workflow records them in the same table with a
statement of its own, which also [caps them by the hour](mailbox-intake.md#hourly-cap).

Known limitations:

- The id is recorded before the 202 is sent and before the pipeline runs. If a later step fails,
  the sender retrying the same event gets `duplicate` and nothing is repaired.
- The [reset](runs-and-errors.md#reset), meant to run every night, empties the table. An id sent
  before it is accepted again.

## Hourly cap

The webhook accepts at most 60 website inquiries in an hour, counted over the last 60 minutes in
`processed_events`. Emails do not count, and have a [cap of their own](mailbox-intake.md#hourly-cap).
Refused requests and duplicates do not count either.

The cap exists because every accepted inquiry causes a Claude call, writes to the CRM and an
alert. The proxy's rate limit does not bound this: it counts per address, and the website's server
is one address.

Requests with different ids that arrive at the same moment can all see 59 and all pass, so the cap
can be overshot slightly. The nightly reset empties the table the cap counts, so the count starts
again.

Anyone who can submit the website's form can use the cap up. Genuine inquiries are then refused until
earlier ones are more than an hour old. The website's contract promises only up to 3 retries of a
failed delivery and does not mention `Retry-After`, so a refused inquiry can be lost. Nothing in
this project records a refused inquiry: no stored execution, no failure row, no alert.

## Credentials and outbound calls

`npm run up` creates these six n8n credentials from environment variables, and up to two optional
ones:

| n8n credential        | Variable               |
| --------------------- | ---------------------- |
| Website inbound HMAC  | `INBOUND_HMAC_SECRET`  |
| Ops app outbound HMAC | `OPS_APP_HMAC_SECRET`  |
| Claude API            | `ANTHROPIC_API_KEY`    |
| HubSpot private app   | `HUBSPOT_ACCESS_TOKEN` |
| Slack bot             | `SLACK_BOT_TOKEN`      |
| Fixwell app database  | `APP_DB_PASSWORD`      |

A seventh, the mailbox login "Fixwell mailbox", is made from `IMAP_HOST`, `IMAP_USER` and
`IMAP_PASSWORD`, with `IMAP_PORT` (default `993`) and `IMAP_SECURE` (default `true`). The three
are optional as a group: with none of them set the credential is left out and the import says so,
and with only some of them set it fails. Removing them later does not remove a credential that was
already imported. The [mailbox intake](mailbox-intake.md) uses it.

An eighth, "Google service account", is made only when the three Google variables are set, and is
likewise not removed with them. The [nightly report](nightly-report.md#configuration) uses it.

The workflow files contain no secrets, only references to these credentials, and workflows cannot
read environment variables.

The workflow's settings name the error workflow, limit an execution to 180 seconds and restrict
who may call it: `callerPolicy` is `workflowsFromAList` and `callerIds` names only the mailbox
workflow.

Every outbound HTTP call of this workflow goes to one host, `egress`, which is the mock server in
the local and test stacks. In the deployment it is a forwarding proxy: the mock answers by default,
and a service listed in `EGRESS_LIVE` [reaches its real host](deployment.md#outside-calls). n8n's
SSRF protection is on (`N8N_SSRF_PROTECTION_ENABLED`): `egress` (`N8N_SSRF_ALLOWED_HOSTNAMES`) is
the only private address that HTTP requests from workflow nodes may reach. Other kinds of node,
such as a database node, are not covered by this protection. The integration test proves it for the
HTTP Request node only.

### The Open deal button

The workflow does not ask HubSpot where the account's record pages are, so the address is a setting.
`HUBSPOT_RECORDS_URL` is optional: open any record in the HubSpot account and copy its address up
to and including the number after `/contacts/`, without a trailing slash, for example
`https://app.hubspot.com/contacts/12345678` (the host can also be `app-<region>.hubspot.com`, with
a region of at most 20 lower-case letters and digits). The button links to
`<address>/record/0-3/<deal id>`.

At every start `scripts/n8n/settings.cjs` writes the value into the table `app_settings` as
`hubspot_records_url`, where the workflow reads it, and removes it when the variable is not set.
Any other value stops the start. Without the setting, or when it cannot be read, the alert is sent
without the button and the execution does not fail.

## In the deployment

The [contact form of the demo site](https://site.fixwelldemo.com/contact/), from the
[website repository](https://github.com/fixwell-demo/website), sends each submission as a signed
`inquiry.created` event to `https://flows.fixwelldemo.com/webhook/inquiry`. The website also sends
about three demo inquiries with made-up data whenever its container starts and after its nightly
reset.

**Before you submit the form:**

- Use made-up details. The form says "This is a demo site. Please do not enter real personal data."
- The name and email address you enter are stored as a contact in the demo's HubSpot account. They
  are shown masked in Slack and in the public run log.
- The text is sent to the Claude API.
- At most 60 website inquiries are accepted an hour; after that the automation answers 429.

The HubSpot account and the Slack workspace are not public: a visitor sees the effect in the run
log. The Slack alert has an Acknowledge button, whose handling is still planned, and an Open deal
button, which opens the deal in the HubSpot account.

On 2026-12-25 one inquiry with made-up details was submitted through the form in a browser. The
site showed "Thank you. Your request has been received." and the website's delivery log recorded
`202 Accepted`. Within seconds the proxy logged 200 for the Claude call, 200 for the HubSpot
contact upsert, 201 for the deal creation, 200 for the Slack message and 202 from the mock for the
operations app. The
[public run log](https://flows.fixwelldemo.com/webhook/runs?skill=n8n-ai-inquiry-triage) then
listed `cleaning inquiry from Tomas B. (t***@example.com)` with
`classified cleaning, routine (model)`, result `ok`. The same run log under
[`hubspot-crm-integration`](https://flows.fixwelldemo.com/webhook/runs?skill=hubspot-crm-integration)
showed `contact ok, deal ok`, and under
[`slack-integration`](https://flows.fixwelldemo.com/webhook/runs?skill=slack-integration)
`alert posted`. Three of the website's demo inquiries arrived the same day and were processed the
same way.

## Trying it locally

Set up `.env` as described in the [README](../README.md#running-it-locally), then start the
stack:

```sh
npm run up
```

From the repository root, send a signed copy of a test inquiry with a new event id. The body is
built once, and the same bytes are signed and sent. The first line assumes that the value in
`.env` is not quoted.

```sh
INBOUND_HMAC_SECRET=$(sed -n 's/^INBOUND_HMAC_SECRET=//p' .env)
body=$(node -e "const e = require('./tests/fixtures/inquiries/valid-plumbing.json'); e.id = require('node:crypto').randomUUID(); process.stdout.write(JSON.stringify(e))")
timestamp=$(date +%s)
signature=$(printf '%s.%s' "$timestamp" "$body" | openssl dgst -sha256 -hmac "$INBOUND_HMAC_SECRET" | sed 's/^.* //')

curl -i http://localhost:5678/webhook/inquiry \
  -H 'Content-Type: application/json' \
  -H 'X-Fixwell-Event: inquiry.created' \
  -H "X-Fixwell-Delivery: $(node -e "process.stdout.write(require('node:crypto').randomUUID())")" \
  -H "X-Fixwell-Timestamp: $timestamp" \
  -H "X-Fixwell-Signature: sha256=$signature" \
  --data-binary "$body"
```

The answer is `HTTP/1.1 202 Accepted` with `{"status":"accepted","id":"..."}`. A freshly
published webhook can take a few seconds to answer.

A moment later, see what the mock server received:

```sh
curl http://localhost:8089/__control/requests
```

With its default answers there is one request each for Claude, the contact, the deal, Slack and
the operations app. The record includes the request headers, and therefore the tokens. To clear
it:

```sh
curl -X DELETE http://localhost:8089/__control/state
```

## Tests

- **Contract oracle** (`tests/unit/contract-oracle.test.ts`, `tests/unit/contracts.test.ts`): a
  table of valid and invalid events is checked with Ajv. One test then changes the contract rule
  by rule and requires that some case notices each change.
- **Gate tests** (`tests/integration/intake-gate.test.ts`): every case of the table is posted to
  the running stack, followed by the 401 variants, multipart requests, duplicates, the hourly cap,
  deeply nested bodies and the size limit.
- **Pipeline tests** (`tests/integration/intake-pipeline.test.ts`): what each recorded request
  must and must not contain, unusable model answers, instructions hidden in a message, each
  failure path, attempt counts, and the signature and contract of the forwarded event.
- **Code node tests** (`tests/unit/intake-code.test.ts`): the pipeline's Code nodes, chained, for
  a form and an email event. The email entry itself is covered by the
  [mailbox intake's tests](mailbox-intake.md#tests).
