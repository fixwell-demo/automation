# Nightly report

## What it does

The workflow in `workflows/nightly-report.json` appends one row of the day's figures to a Google
Sheet at 23:50 UTC, through the Sheets REST API, as a Google service account. It is optional: it is
published only when its [variables](#configuration) are set. It is built and tested against the
project's mock server. In the deployment it calls Google and writes to a
[real sheet](#in-the-deployment).

## The row

The day is the current UTC day. Columns B to I and K are computed from the rows of `intake_runs`
dated that day (the [run log](runs-and-errors.md#what-is-stored): website and email inquiries that
reached the end of the pipeline), and column J from the rows of `workflow_failures`.

| Column | Value              | What it holds                                                    |
| ------ | ------------------ | ---------------------------------------------------------------- |
| A      | `day`              | the UTC day, as text (`YYYY-MM-DD`)                              |
| B      | `inquiries`        | all runs of the day                                              |
| C      | `form`             | runs of channel `form`                                           |
| D      | `email`            | runs of channel `email`                                          |
| E      | `emergency`        | runs with urgency `emergency`                                    |
| F      | `soon`             | runs with urgency `soon`                                         |
| G      | `routine`          | runs with urgency `routine`                                      |
| H      | `fallback`         | runs whose classification source is `fallback`                   |
| I      | `with_failed_step` | runs with the result `error`                                     |
| J      | `failures`         | failures of any workflow recorded that day before the report ran |
| K      | `avg_duration_ms`  | average `duration_ms` of the day's runs, rounded; 0 without any  |

The report's own failure comes after its figures are read, so no row counts it.

The figures are counts and one average. The row holds no name, address, phone number, message or
event id. No header row is written, and the values are sent as `RAW`, so the sheet does not
interpret them.

## The steps

1. **`Every night`** fires on the cron expression `50 23 * * *`, in the workflow's time zone, UTC.
2. **`Claim the day`** inserts today's row into `daily_reports`. Whoever inserts it reports that
   day, so a day is reported once, also when the workflow fires twice:

   ```sql
   WITH ins AS (INSERT INTO daily_reports (day) VALUES ((now() AT TIME ZONE 'UTC')::date) ON CONFLICT DO NOTHING RETURNING day) SELECT EXISTS (SELECT 1 FROM ins) AS claimed, (now() AT TIME ZONE 'UTC')::date::text AS day
   ```

3. **`New day?`** goes on with a newly claimed day. **`Already reported?`** ends the run quietly
   when the day is plainly claimed already; any other answer is a database failure.
4. **`Read figures`** computes the figures and reads the three [settings](#what-is-stored) in one
   statement. **`Figures read?`** goes on only with a count and all three settings, so that no
   request is sent with an empty id.
5. **`Sign assertion`** signs the service account's assertion. **`Assertion signed?`** goes on only
   with a non-empty `token`, so that no request is sent without one.
6. **`Get access token`** exchanges it for an access token. **`Token received?`** requires status
   200 and a non-empty `access_token`.
7. **`Append row`** sends the row. **`Row appended?`** requires status 200 and
   `updates.updatedRows` equal to 1.
8. **`Mark done`** sets the day to `ok`, with the number of inquiries and the duration.
   **`Marked?`** ends the run only when the statement reports success.

The workflow has no Code node. Its expressions and nodes run in n8n's main process, so neither the
assertion nor the access token is handed to the task runner.

## Authentication

The workflow performs Google's service-account flow itself. n8n's own Google credential is not
used, because it fetches its token from Google directly, which bypasses the outbound host `egress`,
so neither the mock nor the forwarding proxy would see that request.

`Sign assertion` (n8n's JWT node, RS256) signs these claims:

| Claim   | Value                                          |
| ------- | ---------------------------------------------- |
| `iss`   | the service account's email address            |
| `scope` | `https://www.googleapis.com/auth/spreadsheets` |
| `aud`   | `https://oauth2.googleapis.com/token`          |
| `iat`   | now, in seconds                                |
| `exp`   | `iat` + 300                                    |

Both requests go through `egress`. Each has a timeout of 10 seconds and is tried a second time, a
second later, only when no answer came. An answer with an error status is not retried. Neither
request follows a redirect: a redirect counts as a failed step.

What counts as an answer depends on what `egress` is. In the local and test stacks it is the mock,
which n8n calls directly. In the deployment it is the forwarding proxy, which answers 502 itself
when it cannot reach the service behind it (a DNS failure, a refused or reset connection, a failed
TLS check), whether that is the real service or the mock. That 502 is an answer with an error
status, so there is no second try. A second try follows only when n8n hears nothing: the 10
seconds run out (the proxy would wait 30, so it is n8n that gives up, and the proxy then drops its
call) or `egress` itself cannot be reached.

The token request is a form:

```
POST http://egress:8080/google-oauth/token

grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer
assertion=<the signed assertion>
```

The append request carries `Authorization: Bearer <access token>`:

```
POST http://egress:8080/google-sheets/v4/spreadsheets/<sheet id>/values/<range>:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS

{"values": [[<day>, <the ten figures>]]}
```

The sheet id and the range are URL-encoded. The encoding leaves `!` as it is and encodes `:`, so
the default range is sent as `Daily!A%3AK`. Google accepted the append with this encoded range
([in the deployment](#in-the-deployment)).

In the local and test stacks `egress` is the mock. In the deployment it is a forwarding proxy: the
mock answers by default, and with `google-oauth` and `google-sheets` both in `EGRESS_LIVE` the two
requests [reach Google](deployment.md#outside-calls). The proxy refuses some ranges that pass the
[configuration checks](#configuration): one that holds `..`, `/` or `\`, and one that is longer than
300 characters once encoded, which takes many characters outside ASCII. With such a range the start
succeeds and the report fails at the `append` step, with the mock as well.

## What is stored

**n8n's execution history.** The workflow sets successful, failed and manual runs not to be saved.
For its scheduled runs n8n writes no node's output: a stored failed run would contain the access
token and the signed assertion (observed with n8n 3.7.6). A failed scheduled run was observed to
leave a row marked as deleted, holding the workflow and the trigger item only.

**A run started from n8n's editor is different.** n8n 3.7.6 still writes its data to its database,
the signed assertion and the access token included, and its clean-up removes it about an hour later
(that it is written was observed in a scratch instance; the removal is read in its code). The
assertion is valid for five minutes and a Google access token for an hour. Reading it takes the owner's login or access to n8n's database.
Such a run also claims the day, so that night's scheduled report is skipped, and in n8n 3.7.6 a
manual run does not start the error workflow. Do not run this workflow by hand in the editor.

**The day's outcome**, in `daily_reports` of the application database:

| Column        | What it holds                                                    |
| ------------- | ---------------------------------------------------------------- |
| `day`         | the UTC day, the key                                             |
| `at`          | when the day was claimed                                         |
| `result`      | `pending`, `ok` or `error`                                       |
| `failed_step` | `token`, `append` or `database` after a failure, otherwise empty |
| `inquiries`   | the count, only for `ok`                                         |
| `duration_ms` | from the claim to the outcome                                    |

`pending` means claimed with no outcome written: the report is running, or it ended without
writing one. The [run log](runs-and-errors.md#run-log-endpoint) does not serve pending days.

**The settings.** A workflow cannot read the environment here, and n8n Variables are a paid
feature. At every start `scripts/n8n/settings.cjs` writes `google_service_account_email`,
`google_sheet_id` and `google_sheet_range` into the table `app_settings`, and removes them when
the variables are removed. None of them is a secret, and the nightly reset leaves them alone.

**The key** is in the n8n credential "Google service account" (`jwtAuth`), which n8n stores
encrypted. Removing the variables later does not remove it: the credential stays in n8n's database,
with the key, until it is deleted in the editor.

## Failures

Each failure ends the run in a Stop and Error node with a fixed message. Where an item could hold an
answer, a token or an assertion, a node before the Stop node keeps only the day and, except after
`Mark done`, the step.

| Message                           | When                                                                                                                                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nightly report failed: token`    | signing fails, also with the signing credential missing or unreadable; the token request gets no answer on both tries; the answer is not 200 or holds no access token (a redirect included) |
| `nightly report failed: append`   | the append request gets no answer on both tries; the answer is not 200 or does not report one appended row (a redirect included)                                                            |
| `nightly report failed: database` | the claim fails or returns no plain yes or no; the figures cannot be read; a setting is missing; `Mark done` does not report success                                                        |

The day is marked `error` with the step, except after a failed claim or when `Mark done` does not
report success. If marking fails, the run still ends in the Stop node and the day stays `pending`.

The [error workflow](runs-and-errors.md#error-workflow) records one row in `workflow_failures` and
posts one alert: the workflow name `Nightly report`, the execution id, the last node (for example
`Stop: token`) and the message. When the application database cannot be used, the alert is posted
but no row is written.

The public run log shows a day marked `error` under `google-workspace-apis` as
`report for <day>` with `failed at <step>`. The failures view (`workflow-error-handling`) shows the same failure with the
report's own message, for example `nightly report failed: token`.

In the deployment, a service the proxy cannot reach is among the answers that are not 200. A refused
or reset connection at 23:50 is therefore enough to fail the step on its first try.

A failed day keeps its claim and is not retried: the day stays marked `error`, and unless the
sheet had already taken the request, its row is never written. A run missed while the server is
down is not made up: that is n8n's default. In a throwaway n8n 3.7.6, a server that was down at the scheduled time
and started again 144 seconds later did not run it, while a run 56 seconds late still ran. A
missed night leaves no row and raises no alert.

If `Mark done` does not succeed after the row was appended, the sheet has the row, the day stays
`pending`, and the alert says `database`. If the day's row is deleted while the report runs, the run
ends without an error and the day can be reported again. A run cut off by its timeout of 120 seconds
or by a restart can leave the day `pending` with no alert (not tried).

## In the deployment

On 2026-12-25 at 23:50 UTC the report ran in the deployment for the first time, with the default
range. The proxy logged 200 for the Google token call and 200 for the Sheets append. The sheet then
held the row below under its heading row, and the figures matched what ran that day: six inquiries
from the form path and one by email.

```
day, inquiries, form, email, emergency, soon, routine, fallback, with_failed_step, failures, avg_duration_ms
2026-12-25, 7, 6, 1, 0, 4, 3, 0, 0, 0, 3631
```

[The sheet](https://docs.google.com/spreadsheets/d/1Ad0BAUsDhi_Arv4YP9jymwqTVPxqEDz9mUOqOcCjYac/edit)
can be viewed by anyone with the link, without signing in. It holds daily counts only: no name,
address or text of an inquiry. The nightly reset does not touch it, so it keeps one real row per day.

The reset at 03:00 UTC does restore the public run log to its demo rows. The line of a real report
is therefore in the
[run log](https://flows.fixwelldemo.com/webhook/runs?skill=google-workspace-apis)
only from the run at 23:50 UTC until 03:00 UTC, and at other times that list shows demo lines.

## Limits

- The automated tests run against the mock only. What was seen with Google is one successful report
  [in the deployment](#in-the-deployment).
- While the mock answers (the default), a configured report records `ok` and the run log says
  `row appended to the sheet`, although nothing reached Google.
- The mock keeps the requests it receives in memory, the signed assertion among them. Use a
  generated throwaway key with it, never the key of a real service account.
- With Google, the sheet must be shared with the service account as an editor, and the Sheets API
  must be enabled in the account's project.
- Once a day, at a fixed time in UTC. What arrives between the run and midnight is in no report.
- The figures are of what the tables hold at that moment. The nightly
  [reset](runs-and-errors.md#reset) empties them: after a reset earlier that day, only the demo
  rows it dates to that day and the runs since are counted. A reset between 23:50 and midnight UTC
  erases that day's outcome and frees its claim. When the server runs the reset is not part of this
  repository.
- The second try follows a request that got no answer, which the sheet may have taken all the
  same: the row can then be there twice. In the deployment that is mainly the case of the 10
  seconds running out: dropping the call does not undo what the sheet already received.
- Not tried against Google: what it answers for a sheet that is not shared or does not exist; a
  failed append and its alert in the deployment; what a workflow timeout or a restart in the middle
  of a report leaves behind.
- A refused connection and a timeout of the Google calls were checked by hand, not by an automated
  test.

## Configuration

| Variable                         | What it is                                      | Default     |
| -------------------------------- | ----------------------------------------------- | ----------- |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL`   | the service account's email address             | none        |
| `GOOGLE_SERVICE_ACCOUNT_KEY_B64` | its PEM private key, base64-encoded on one line | none        |
| `GOOGLE_SHEET_ID`                | the id from the sheet's address                 | none        |
| `GOOGLE_SHEET_RANGE`             | the sheet and columns to append to              | `Daily!A:K` |

None of them is required, and a server that does not use the report needs no new line in `.env`.
The first three are a group: all or none. A value of blanks only counts as not set.

The key file that Google lets you download for a service account is JSON, not PEM. Take its
`private_key` value into a PEM file first, then base64-encode that file on one line and put the
output after the variable name:

```sh
jq -r .private_key <downloaded file>.json > key.pem
base64 < key.pem | tr -d '\n'
```

```sh
GOOGLE_SERVICE_ACCOUNT_KEY_B64=<base64 of key.pem>
```

The value must decode to an RSA private key of at least 2048 bits, in PEM form. The email address
must have the shape of one. The sheet id is 1 to 200 letters, digits, `-` or `_`. The range is at
most 100 characters without control characters, and is checked also without the group.

A range with a quoted sheet name goes in double quotes in `.env`; without them Compose cannot parse
the file, because of the `!`:

```sh
GOOGLE_SHEET_RANGE="'My Sheet'!A:K"
```

A partly set or invalid group stops the start with a message that names the variable. In the
deployment this stops the whole `automation` container, so the other workflows do not start either.
Locally `npm run up` stops before it imports the credentials and workflows.

Without the group the workflow is imported and not published, and the start prints
`not published: Nightly report (no Google sheet configured)`.

## Tests

- `tests/integration/nightly-report.test.ts`: the signed assertion and both requests, the eleven
  values, the second firing of a day, a day of zeros, a redirected token request, the failures with
  their alert and what is left stored, against the mock server. The committed schedule cannot be
  waited for, so the test builds from the committed file a copy that fires every 10 seconds,
  differing only in id, name and schedule, and removes it afterwards. The key pair is generated at
  run time.
- `tests/unit/workflow-wiring.test.ts`: no Code node, the ways out of every step, the guards, no
  redirects, the statements, the request shapes, that no answer reaches a Stop node, and the save
  settings.
- `tests/unit/build-credentials.test.ts`: the group, the checks of its values, the credential and
  the masking of the key.
- `tests/unit/import-credentials-script.test.ts`: a failed credential import does not print the key.
- `tests/unit/settings.test.ts`: the three settings written and removed.
- `tests/unit/import-script.test.ts` and `tests/unit/start-script.test.ts`: the workflow published
  or left out.
- `tests/unit/runs-code.test.ts` and `tests/integration/runs.test.ts`: the report days in the run
  log.
- `tests/integration/app-database.test.ts`: the two tables, the settings and the reset.
- `npm run deploy:smoke`: without the Google variables the workflow is imported and not published,
  and the run log holds the demo report days after a reset.
