# Mailbox intake

## What it does

The workflow in `workflows/mailbox-intake.json` reads a mailbox over IMAP and hands each email
that looks like an inquiry to the [inquiry intake](inquiry-intake.md), which classifies it with
Claude, writes a HubSpot contact and deal, posts a Slack alert and records the run. It is built
and runs in the local and test stacks against a local mail server. The deployment has no mailbox.

1. **`Mail`** (the IMAP trigger) takes every unread mail of `INBOX` and marks it read. That
   includes mail that was already unread in the mailbox when the workflow was published.
   Attachments are not downloaded. Several mails can arrive as one execution.
2. **`Small enough?`** lets a mail through when its plain text and HTML together are at most
   200,000 characters. A larger mail, or one that cannot be checked, goes no further. The content
   of a mail is untrusted and can be of any size, so this check runs in n8n's main process,
   before anything of the mail reaches the task runner.
3. **`Keep what the parser needs`** keeps a fixed set of fields, each cut to a fixed length. It
   too runs in the main process, so that the task runner never sees the rest of a mail.
4. **`Parse`**, the first Code node, reads the sender and the text and builds an inquiry, or
   marks the mail to be skipped. Each mail of a batch is parsed on its own.
5. **`Inquiry?`** drops the skipped ones.
6. **`Record event id`** records the mail in the application database, unless it is already known
   or the [hourly cap](#hourly-cap) is reached.
7. **`Accepted?`** continues only with a mail that was newly recorded.
8. **`Hand over`** keeps the inquiry and the time the mail reached the workflow.
9. **`Run the pipeline`** calls the inquiry intake, once for each mail.

## What is taken from a mail

| Part       | Read                                                                           | Used                                                              |
| ---------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| From       | first 500 characters                                                           | the first address, at most 254 characters, and a name (see below) |
| Subject    | first 300 characters                                                           | on one line, as the start of the message                          |
| Plain text | first 20,000 characters                                                        | the text of the message                                           |
| HTML       | first 40,000 characters, only when there is no plain text                      | reduced to text                                                   |
| Message-ID | first 300 characters                                                           | the event id                                                      |
| Headers    | `Auto-Submitted`, `Precedence` and `List-Id`, the first 100 characters of each | to skip automatic and list mail                                   |

The sender's name is the display name of the mail when it looks like a personal name, and
otherwise the part of the address before the `@`. The pipeline then masks it like any other name.

The message is `Subject: <subject>`, an empty line and the text, cut to 2000 characters in all.
In the text, control characters are removed, white space is collapsed and lines that start with
`>` (quoted replies) are dropped. HTML loses its comments, scripts, styles and tags, and the
entities `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#39;`, `&apos;` and `&nbsp;` are decoded. The
reduction is rough: quoted history that is not marked with `>`, as in an HTML reply, and
signatures stay in the text.

Attachments, the recipients, all other headers and everything beyond the lengths above are
ignored.

## What is skipped

A skipped mail stays in the mailbox, marked as read. It gets no row in the application database,
no run record, no alert and no entry in the run log.

- Plain text and HTML together over 200,000 characters.
- No usable sender address: the first address of `From` is not a plain ASCII address with a
  domain that ends in letters, or it is longer than 254 characters.
- Automatic and list mail: an `Auto-Submitted` header with any value other than `no`; a
  `Precedence` header of `bulk`, `junk`, `list` or `auto_reply`; a `List-Id` header.
- A sender whose address before the `@` is `mailer-daemon` or `postmaster`, or starts with
  `no-reply` or `noreply`.
- No text left after the quoted lines are dropped. A subject alone is not enough.
- A mail that `Parse` cannot read.
- A Message-ID that was already accepted.
- A mail over the [hourly cap](#hourly-cap).
- A mail whose database statement fails.

## Delivery: at most once

n8n marks a mail as read before the workflow runs. A mail whose processing fails is not fetched
again. Nothing moves it or marks it unread. These are the known ways to lose one:

| What happens                                                              | Announced                                                                                    |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| the mailbox workflow's execution fails, for example without a task runner | yes, by the [error workflow](runs-and-errors.md#error-workflow); the whole batch can be lost |
| the database statement of `Record event id` fails                         | no                                                                                           |
| `Small enough?` cannot check the mail                                     | no                                                                                           |
| the call to the pipeline is refused or does not start                     | no                                                                                           |
| the pipeline fails after it started                                       | yes, once, by the pipeline's own error workflow run                                          |
| the workflow is cancelled by its execution timeout (300 seconds)          | possibly not, see the [error workflow's limits](runs-and-errors.md#error-workflow)           |
| n8n stops between marking the mail read and finishing the pipeline        | not by these workflows as far as is known; this was not tried                                |

A mail over the cap is also marked read and not processed.

The event id is a UUID made from the SHA-256 digest of the Message-ID, or, for a mail without
one, of the sender address, subject and text. The same mail sent twice therefore gives one run.
The id is recorded before the pipeline runs: sending the same mail again after a failed run does
not repair it. The nightly [reset](runs-and-errors.md#reset) empties the table, after which an
old id is accepted again.

## Hourly cap

At most 20 emails are accepted in an hour. One SQL statement for each mail does the duplicate
check and the count together:

```sql
WITH recent AS (SELECT count(*) AS n FROM processed_events WHERE channel = 'email' AND first_seen_at > now() - interval '1 hour'), ins AS (INSERT INTO processed_events (event_id, channel) SELECT $1, 'email' FROM recent WHERE recent.n < $2 ON CONFLICT DO NOTHING RETURNING event_id) SELECT EXISTS (SELECT 1 FROM ins) AS inserted, (SELECT n FROM recent) AS recent
```

It counts the emails accepted in the last 60 minutes. Skipped mail, duplicates and website
inquiries do not count. Two executions that run at the same moment can both see 19 and both pass,
so the cap can be overshot slightly. A mail over the cap is not retried. The nightly reset empties
the counted table, so the count starts again.

The cap exists because anyone who knows the address can send mail, and every accepted mail causes
a Claude call and writes to the CRM. It also bounds how many of these pipelines start at once:
in n8n 3.7.6 such a call does not count against the limit of five production executions.

## Compared with a website inquiry

An email goes through the same masking, classification, CRM, alert and run record steps as a
website inquiry ([Inquiry intake](inquiry-intake.md#the-steps)). The differences:

| Step           | Website inquiry                                 | Email                                                                |
| -------------- | ----------------------------------------------- | -------------------------------------------------------------------- |
| Entry          | signed webhook, contract check, duplicate check | the mailbox workflow and the checks above; no signature, no contract |
| Claude request | the selected service and the message            | the message only; the system prompt says it was received by email    |
| Fallback       | `service_type` is the selected service          | `service_type` is `other`                                            |
| Contact        | name, email, phone and postcode when given      | name and email                                                       |
| Deal name      | ends `(inquiry <number>)`                       | ends `(email)`                                                       |
| Slack alert    | no channel note                                 | adds the line `Received by email`                                    |
| Operations app | forwarded                                       | not forwarded                                                        |
| Run record     | `channel` is `form`                             | `channel` is `email`; `forward_ok` is empty                          |

Emails are not forwarded because the event the operations app receives
([`contracts/inquiry.triaged.json`](../contracts/inquiry.triaged.json)) requires a website inquiry
id and a ticked consent box. An email has neither. Until a contract for email inquiries exists,
they do not reach the operations app.

## Privacy

| Destination    | What of a mail it receives                                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Claude         | the redacted message, which starts with the subject line                                                                      |
| HubSpot        | contact: email, first name and last name in clear; deal: masked name in the deal name, summary and urgency in the description |
| Slack          | masked name and email, `Phone: not given`, service type, urgency, the model's redacted summary, notes; no subject line        |
| Run record     | masked name and email, classification, outcome of each step, first eight characters of the event id, duration, `channel`      |
| Public run log | masked values, see below                                                                                                      |

Redaction removes email addresses, phone-like numbers and the words of the sender's name, as
described in the [intake's privacy rules](inquiry-intake.md#privacy-rules). It is pattern-based.
Street addresses and other people's names are sent as written. Words of a name that the workflow
did not recognise as the sender's name are not removed either, for example in a signature.

When the classification is a fallback, the deal description holds the start of the redacted
message, subject line included.

The run log shows an email run under `skill=inbound-email-imap` as
`email inquiry from Dana R. (d***@example.com)` with an output such as
`classified plumbing, soon (model); contact ok, deal ok; alert posted`. The three other intake
skills list email runs too, worded like their other rows
([Run log endpoint](runs-and-errors.md#run-log-endpoint)).

A failed execution is stored by n8n with the mail or the inquiry in clear, see
[n8n's execution history](runs-and-errors.md#n8ns-execution-history).

The sender address of a mail is not verified: anyone can send mail under any address. A mail can
therefore create a CRM contact for an address its sender does not own, or overwrite the name of an
existing one. The same holds for the website form.

## How the pipeline is called

The inquiry intake has a second trigger, `From the mailbox workflow`, which leads straight to its
`Mask` step. `Run the pipeline` calls it once for each mail (`mode: each`) and does not wait for
the result, so a slow or failing mail does not hold the others. It carries on after an error.
A pipeline that fails is announced once, by its own error workflow run under `Inquiry intake`; the
mailbox execution itself succeeds.

The intake accepts calls only from listed workflows: `callerPolicy` is `workflowsFromAList` and
`callerIds` names the mailbox workflow. A call from another workflow is refused. n8n stores a
failed `Inquiry intake` execution, but the caller, which does not wait, succeeds and no alert is
raised.

A called workflow has to be published before its caller. The import publishes in file-name order,
and `inquiry-intake.json` sorts before `mailbox-intake.json`.

## Mailbox outages

When the connection to a working mailbox is lost and n8n cannot restore it at once, the error
workflow records one failure and posts one alert for the outage, not one for each retry. The row
names `Mailbox intake`, has no execution id, has `unknown` as last node and reads
`The trigger node [redacted] failed at runtime`. The public run log shows it as
`unhandled error in unknown`.

n8n connects again on its own retry schedule. In the local stack the failure was recorded about
half a minute after the mail server was stopped. A mail was processed 20 seconds after the server
came back from a short outage, and 59 seconds after one of about three minutes. In n8n 3.7.6 the
delay between retries grows, up to 4 hours after long outages, and the retries end after about
three days. Publishing the workflow again made it connect at once when tried.

A mailbox that is unreachable or misconfigured when the workflow is published is different: n8n
shows the workflow as active, and no alert was raised when this was tried. Only a delivered test
mail proves that the intake works.

The trigger does not use n8n's "only new emails" tracking (`trackLastMessageId` is `false`). It
remembers the number of the last message, so a mailbox that was made anew would be ignored and its
mail silently lost. The workflow asks for unread mail instead and relies on the duplicate check.
A mail that someone else opens first is therefore never taken.

## Size

n8n has no limit on the size of a fetched mail. A very large one is loaded into memory and into
the execution's data before `Small enough?` drops it. In a local test a mail of about 30 MB
(41 MB as sent) stopped at that check, with no failure and no run. n8n's memory rose from about
360 MiB to a peak of 486 MiB in one run and 727 MiB in another, and the execution held about
31 MB of data, which n8n marked as deleted on success. The deployed n8n container is limited to
768 MiB. The message size limit of the mailbox provider is what bounds a mail.

## Configuration

| Variable        | What it is              | Default |
| --------------- | ----------------------- | ------- |
| `IMAP_HOST`     | mail server             | none    |
| `IMAP_USER`     | login of the mailbox    | none    |
| `IMAP_PASSWORD` | password of the mailbox | none    |
| `IMAP_PORT`     | IMAP port               | `993`   |
| `IMAP_SECURE`   | TLS, `true` or `false`  | `true`  |

The first three are a group. With none of them set, no credential is made. With only some of them
set the import fails. A value of blanks only counts as not set. An empty port or flag gives the
default. A port or flag that cannot be read fails the import, also without a mailbox. The
credential, "Fixwell mailbox", does not accept invalid certificates.

### Locally

The `mail` service of `compose.yml` (GreenMail) stands in for the mailbox. It is part of the local
and test stacks only. It keeps mail in memory and publishes SMTP on `127.0.0.1:3025` and its API
on `127.0.0.1:8090`. The API asks for no login. IMAP is not published.

Take the `IMAP_*` lines of `.env.example` and make up a password. The mail server is started with
this login: use letters and digits only, and no `@` in `IMAP_USER`. The local stack does not start
without `IMAP_USER` and `IMAP_PASSWORD`.

To try the intake, run `npm run up` and send a plain mail with any SMTP client to
`intake@example.com` (the `IMAP_USER` at `example.com`) on port `3025`. A moment later the mock
server holds the requests (`curl http://localhost:8089/__control/requests`) and
`http://localhost:5678/webhook/runs?skill=inbound-email-imap` lists the run.

### In the deployment

The variables are optional there. Without them no mailbox credential is created, and the workflow
is imported but not published. The start prints
`not published: Mailbox intake (no mailbox configured)`.

The deployed stack has no mail server and no mailbox today. `deploy/compose.yml` puts n8n on the
proxy's network and on the project's own network, and has nothing meant for reaching a mail
server. Whether an outside one can be reached depends on the server's networks, which are not
part of this repository; it has not been tried.

Removing the variables later unpublishes the workflow at the next start. The stored credential
stays in n8n until it is deleted in the editor.

## Tests

- `tests/unit/mailbox-code.test.ts`: the code of `Parse` and the field cuts, run from the workflow
  file.
- `tests/unit/workflow-wiring.test.ts`: the size check before any Code node, the trigger's
  settings, the cap statement, the call, the caller id and the publish order.
- `tests/unit/intake-code.test.ts`: the pipeline's Code nodes for a form and an email event.
- `tests/unit/import-script.test.ts` and `tests/unit/start-script.test.ts`: the import and the
  start, with and without a mailbox.
- `tests/unit/build-credentials.test.ts`: the optional mailbox credential.
- `tests/unit/mail-helper.test.ts`: the builder of test mail.
- `tests/integration/mail-server.test.ts`: the local mail server takes and lists mail, asks for a
  password and is reached by n8n.
- `tests/integration/mailbox-intake.test.ts`: processed, duplicate, skipped and failing mail, the
  public run log, the cap and an outage of the mail server.
- `npm run deploy:smoke` starts the deployment's Compose file without a mailbox.
