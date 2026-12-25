# Run log, error handling and reset

The workflows record what they did in an application database, `fixwell`, which is separate from
n8n's own database. It has its own role, `fixwell_app`, and neither role may connect to the
other's database.

## What is stored

| Table               | Written by                                                                   | What a row holds                                                                                                                                                                                                                                                                                                                  |
| ------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `processed_events`  | inquiry intake, before the 202; mailbox intake, before it calls the pipeline | the id of an accepted event, in lower case and without a `urn:uuid:` prefix, when it was first seen, and `channel` (`form` or `email`)                                                                                                                                                                                            |
| `intake_runs`       | inquiry intake, at the end                                                   | time; first eight characters of the event id; service type, urgency and classification source; masked name and masked email; whether the contact, deal, alert and forward steps succeeded (`deal_ok` is empty when no deal was attempted, `forward_ok` for an email); the failed step names; duration; `ok` or `error`; `channel` |
| `workflow_failures` | error workflow                                                               | time, workflow name, execution id, last node and error message                                                                                                                                                                                                                                                                    |
| `daily_reports`     | nightly report: at the claim of a day and at its outcome                     | one row per UTC day: when it was claimed, `pending`, `ok` or `error`, the failed step, the number of inquiries, duration                                                                                                                                                                                                          |
| `app_settings`      | the start script and `npm run db:migrate` (`scripts/n8n/settings.cjs`)       | the service account's email address, the sheet id and the range of the [nightly report](nightly-report.md#what-is-stored), only while its variables are set                                                                                                                                                                       |

The tables have no pruning of their own. Rows of `app_settings` are rewritten or removed at every
start. Rows of the others stay until the next [reset](#reset).

An inquiry gets a row in `intake_runs` only when its execution reaches the end of the pipeline. A
refused or duplicate request writes none, and neither does a
[skipped mail](mailbox-intake.md#what-is-skipped) or an execution that breaks off earlier.

### Masking in the run log

`intake_runs` holds no email address as submitted, and of a name only what the rules below leave
(all of it when the last word is a single letter, as in `Dana R`), and no phone number, message,
summary or postcode. The "Mask" node of the intake decides what is left:

- **Name**: the first word and the initial of the last one (`Dana Reyes` is stored as `Dana R.`).
  The exact rule is in [the intake's privacy rules](inquiry-intake.md#privacy-rules). With more than
  one word the first is therefore stored, and published, in full; a single word is stored as its
  first character and `***` (`D***`).
- **Email**: the first character, `***` and the domain (`d***@example.com`). The public run log
  shows the domain only when it is `example.com`; any other address is shown as `d***@***`,
  because the sender chooses the domain.

Masking works on the shape of the text. It cannot tell which word of a name is the first name, so
`Reyes Dana` is stored as `Reyes D.`, and when more than one word is typed, the first is shown
whole, so two names run together (`DanaReyes Quill` is stored as `DanaReyes Q.`) or an ordinary word
typed first are shown.

The "Format" node of the runs workflow is a second guard: it leaves out a row whose masked name or
email does not have the shape the intake gives them.

### n8n's execution history

n8n keeps its own record of executions in its database. All six workflows set successful runs not to
be saved. Failed runs are saved, except those of the
[nightly report](nightly-report.md#what-is-stored), which saves neither of its scheduled runs. n8n
prunes them after 168 hours, or earlier when there are more than 2,000 (`EXECUTIONS_DATA_MAX_AGE`
and `EXECUTIONS_DATA_PRUNE_MAX_COUNT` in both Compose files; pruning runs a little later than that).

The data of a failed execution can contain the request as received: for the intake, the inquiry in
clear, and for the mailbox intake every mail of the batch. The instance owner can see it in the
editor, which is not public. Runs started by hand in the editor are saved as well. The nightly
report sets them not to be saved, but n8n 3.7.6 still writes the data of a run started from the
editor, with the report's access token and signed assertion, and removes it about an hour later
([Nightly report](nightly-report.md#what-is-stored)).

## Reset

`scripts/n8n/reset.cjs` puts the application database back to its demo data. In one transaction it
empties `processed_events`, `intake_runs`, `workflow_failures` and `daily_reports`, restarts their
row numbers, and inserts the rows of [`db/fixtures/`](../db/fixtures): eight runs (two of them email
runs), two failures and four report days (one of them failed), dated relative to the moment of the
reset. `app_settings` is not touched. `processed_events` stays empty, so an event sent before the
reset is accepted again.

The fixtures are read and checked before the database is touched. Inside the transaction the lock
timeout is 10 seconds and the statement timeout 30 seconds. When a table is held too long the
reset gives up and nothing changes.

| Exit code | Meaning                              |
| --------- | ------------------------------------ |
| 0         | done; it prints `reset done`         |
| 78        | `APP_DB_PASSWORD` is not set         |
| 1         | anything else; the reason is printed |

Locally, with the stack running:

```sh
npm run data:reset
```

In the deployment it is the `reset` service, described in
[Deployment](deployment.md#nightly-reset).

The reset does not touch n8n's database, so credentials, workflows and the execution history stay
as they are. The mock server's list of received requests is not cleared either.

## Migrations

The schema is in [`db/migrations/`](../db/migrations), in files named `NNN_<name>.sql`.
`scripts/n8n/migrate.cjs` applies the files that are not yet recorded in `schema_migrations`, in
order, each in a transaction of its own. Locally `npm run up` runs it, and `npm run db:migrate`
runs it without the rest of `up`, followed by `scripts/n8n/settings.cjs`. In the deployment the
start script of the image (`deploy/start.sh`) runs it before anything else changes, so a failing migration stops the start.

- Each applied file is recorded with a checksum. A file edited after it was applied is refused:
  add a new file instead. A new file with a number lower than one already applied is refused too.
- A Postgres advisory lock makes two runs at the same time take turns.
- `002_app_role_timeouts.sql` gives the application role a lock timeout of 5 seconds and a
  statement timeout of 10 seconds, so that a workflow's query cannot wait without bound. The
  migrator turns both off for its own session, so that they do not cancel a long migration or a
  run waiting for the lock.

## Error workflow

`workflows/error-handler.json` runs when an execution of the inquiry intake, the mailbox intake,
the nightly report or the run log workflow fails: each names it in `settings.errorWorkflow`. The
health workflow does not. A failed pipeline run of an email appears under `Inquiry intake`. This covers
production executions; runs started by hand in the editor were not examined.

It records one row in `workflow_failures` and posts one message to the Slack channel
`#automation-alerts` with the workflow name, the last node, the execution id and the error message.
In the local and test stacks the mock server receives that message. In the deployment it does too
by default; with `slack` in `EGRESS_LIVE` the message [reaches Slack](deployment.md#outside-calls).
The recording and the alert do not depend on each other: if one fails, the other still happens.
Neither is retried. If both fail, what remains is the stored execution of the workflow that failed
and, for an intake run that reached the end, its row in `intake_runs`, if that could be written. A
failed insert or alert does not fail the error workflow's own run, so nothing of that run is
stored.

Before the message is stored or sent, the "Describe failure" node treats it as follows. Email
addresses and long number sequences become `[redacted]`. Unless it is the intake's own message
(`intake completed with failures: ...`), text in quotes becomes `[redacted]` too. It is put on one
line and cut to 300 characters. The stack trace and the data of the failed execution are not
taken. An unquoted name or other free text inside an error message would still be stored and sent
to Slack. The public run log does not show such a message.

A failed [nightly report](nightly-report.md#failures) ends in a Stop and Error node with one of
three fixed messages, `nightly report failed: <step>`, where the step is `token`, `append` or
`database`.

A [lost mailbox connection](mailbox-intake.md#mailbox-outages) has no execution. It is recorded
and announced once for the outage, as `Mailbox intake` with an empty execution id, `unknown` as
last node and the message `The trigger node [redacted] failed at runtime`. The public run log
shows `Mailbox intake: unknown` and `unhandled error in unknown`. A mailbox that cannot be
reached when the workflow is published raised no alert when tried.

A mail that the mailbox intake cannot record, or cannot hand to the pipeline, fails its execution.
There is one alert and one row for the batch. When the application database cannot be used while
n8n's own database still works, as with a missing credential, the alert is still posted but no row
is written: the error workflow writes through the same credential to the same database. The row
reads `Mailbox intake`, the last node `Stop: mail not processed` and the message
`mail could not be recorded or handed over`. The public run log shows
`unhandled error in Stop: mail not processed`. Both databases are on one Postgres server. When that
server is down, n8n 3.7.6 cannot store the execution and runs no node, so nothing is announced and
the mail, already marked read, is lost (not tried).

Limits:

- A workflow cancelled by its execution timeout may not reach the error workflow. In the n8n
  version used here it did not when this was tried, so such a run is neither recorded nor
  announced.
- A failure of the webhook trigger node itself is neither recorded nor announced (the "Not a
  webhook failure?" node). An anonymous caller can provoke one, for example with an unsigned body
  over the size limit that is sent neither as JSON nor as a form, and could otherwise post to Slack and add to the
  public failure list at will. The cost: a genuine fault inside the trigger node is visible only
  in n8n's stored executions. Such a request still stores one failed execution, which counts
  towards the pruning limit.
- When the task runner is down, the intake fails at its first Code node and the sender gets 500
  `{"message":"Error in workflow"}`. A Code node waits 20 seconds for a runner
  (`N8N_RUNNERS_TASK_REQUEST_TIMEOUT`), and the answer was observed after about that long. The event
  is not recorded as accepted, so it can be sent again. The error workflow needs no runner for its
  fallback node, "Failure details": it still records and announces the failure, with the message
  `error details unavailable`.
- There is no de-duplication or cap on alerts. A fault that fails every execution posts one alert
  per failed execution.
- The error workflow has no error workflow of its own. Its insert, its alert and its "Describe
  failure" node carry on after an error. A failure of one of its other nodes, such as "Failure
  details", would fail its run: n8n would store it and nothing would announce it.
- The run log workflow answers 503 instead of failing when its database query or its Code nodes
  cannot run. Such faults store no execution and raise no alert: only a check from outside would
  notice them.
- A 503 from the intake's duplicate check is not recorded or announced either.

## Run log endpoint

```
GET /webhook/runs?skill=<slug>
```

The endpoint is public and read-only (`workflows/runs.json`). The response follows
[`contracts/runs.schema.json`](../contracts/runs.schema.json): at most the 50 newest rows, newest
first, with times in UTC. After the nightly reset, and until something new is recorded, a list holds
only the demo rows from [`db/fixtures/`](../db/fixtures), which are invented examples and not runs
that happened.

| `skill`                   | Rows read                                | `input`                                                              | `output`                                                              |
| ------------------------- | ---------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `n8n-ai-inquiry-triage`   | `intake_runs`                            | service type, masked name and email                                  | service type, urgency and classification source                       |
| `hubspot-crm-integration` | `intake_runs`                            | the same                                                             | contact `ok` or `failed`; deal `ok`, `failed`, skipped                |
| `slack-integration`       | `intake_runs`                            | the same                                                             | `alert posted` or `alert failed`                                      |
| `inbound-email-imap`      | `intake_runs` of `channel` `email`       | `email inquiry from` masked name and email                           | the three outputs above, separated by `;`                             |
| `workflow-error-handling` | `workflow_failures`                      | workflow name and last node                                          | the intake's or the report's own message, or `unhandled error in ...` |
| `google-workspace-apis`   | `daily_reports` that are `ok` or `error` | `report for <day>: <n> inquiries`, without the count after a failure | `row appended to the sheet` or `failed at <step>`                     |

The first three list website and email runs alike.

`duration_ms` and `result` of an intake run or a report day are the stored values. A failure has
`duration_ms` 0 and `result` `error`. A stored error message is published only when it is one of the
workflows' own: the intake's, which names its failed steps, or one of the report's three
(`nightly report failed: token`, `append` or `database` after the colon). Any other is replaced by
`unhandled error in <last node>`.

With the demo data, one entry of `n8n-ai-inquiry-triage` looks like this:

```json
{
  "skill": "n8n-ai-inquiry-triage",
  "runs": [
    {
      "at": "2026-12-24T09:15:00.000Z",
      "input": "plumbing inquiry from Dana R. (d***@example.com)",
      "output": "classified plumbing, emergency (model)",
      "duration_ms": 2140,
      "result": "ok"
    }
  ]
}
```

| Request                                                                    | Status | Body                                  |
| -------------------------------------------------------------------------- | ------ | ------------------------------------- |
| a served skill                                                             | 200    | `{"skill":"...","runs":[...]}`        |
| `skill` missing, repeated, not a slug or over 64 characters                | 400    | `{"error":"invalid_skill"}`           |
| a slug that is not served                                                  | 404    | `{"error":"unknown_skill"}`           |
| the application database cannot be read, or the task runner is unavailable | 503    | `{"error":"temporarily_unavailable"}` |

The 503 needs n8n's own database: both databases are on one Postgres server, and when that server
is down n8n 3.7.6 runs no workflow, so the answer is then an error of n8n's own (not tried).

The CORS preflight (`OPTIONS`) for a `GET` is answered with 204 and the CORS headers. No other
method is served. Without an `Origin` header n8n answers 404; with one it answers with an error of
its own. No workflow runs either way.

- **CORS**: the allowed origin is `https://fixwelldemo.com`. A request from another origin gets the
  header with `https://fixwelldemo.com` too, not its own origin, so its browser does not hand it the
  response. This limits browsers only: anyone can fetch the endpoint directly.
- **Headers**: `Content-Type: application/json; charset=utf-8`, and `Cache-Control: public,
max-age=30` on a 200, `no-store` on the others. The former helps only when a cache is in front.
- **Input**: only `skill` is read. It chooses between fixed SQL statements, so nothing from the
  request reaches SQL.
- **Request bodies**: a node that runs in n8n's main process keeps only `skill`, before the first
  Code node. `/webhook/health` likewise keeps nothing of the request. Otherwise a deeply nested JSON
  body stalls the hand-over to the task runner; this was observed to last until the 20-second runner
  timeout.
- **Rate limit**: in the deployment the proxy limits this path per visitor
  ([Deployment](deployment.md#the-proxy)). The local stack has no rate limit.

## Tests

- `tests/integration/app-database.test.ts`: columns, keys and owner of the tables, the isolation
  of the two database roles, a repeated migration and the reset.
- `tests/integration/intake-gate.test.ts`: duplicates, also concurrent ones, and the 503 while the
  table is unusable or locked or the credential is missing.
- `tests/integration/intake-pipeline.test.ts`: the masked run row and what happens when it cannot
  be written.
- `tests/integration/error-handler.test.ts`: what is recorded and announced, trigger failures, a
  refused alert, a failed insert and a stopped task runner, during which the run log must answer 503
  within 25 seconds.
- `tests/integration/runs.test.ts`: the answers per skill, masking, status codes, headers, other
  methods, request bodies and an unreadable database.
- `tests/integration/mailbox-intake.test.ts`: email runs in the run log, and what a lost mailbox
  connection records and announces.
- `tests/integration/nightly-report.test.ts`: what a failed report records and announces
  ([Nightly report](nightly-report.md#tests)).
- `tests/unit/migrate.test.ts`: the migrator and the reset against a stand-in database client.
- `tests/unit/error-handler-code.test.ts` and `tests/unit/runs-code.test.ts`: the code of the
  Code nodes, run from the workflow files.
- `npm run deploy:smoke`: the run log, the reset and the database isolation on the deployment's
  Compose file ([Deployment](deployment.md#testing-the-deployment-locally)).

The error workflow's behaviour on an execution timeout is not covered by a test.
