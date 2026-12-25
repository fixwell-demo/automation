# Mailbox intake

## What it does

The workflow in `workflows/mailbox-intake.json` reads a mailbox over IMAP and hands each email
that looks like an inquiry to the [inquiry intake](inquiry-intake.md), which classifies it with
Claude, writes a HubSpot contact and deal, posts a Slack alert and records the run. It is built
and runs in the local and test stacks against a local mail server. The deployment reads
[a Gmail mailbox of the demo](#in-the-deployment).

1. **`Mail`** (the IMAP trigger) takes every unread mail of `INBOX` that is smaller than
   2,000,000 bytes, and marks it read. That includes mail that was already unread in the mailbox
   when the workflow was published. Binary attachments are not downloaded; an attached plain-text
   part can be taken as the mail's text. Up to 20 mails can arrive as one execution. A
   [larger mail](#size) is never downloaded, and a
   [mail that n8n cannot read](#before-a-real-mailbox-is-connected) stays unread.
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
7. **`Accepted?`** continues to `Hand over` only with a mail that was newly recorded.
8. **`Known or over the cap?`** takes the others. A duplicate or a mail over the cap ends here,
   quietly. A mail that left `Record event id` without a true or false result goes on to
   `Stop: mail not processed`.
9. **`Hand over`** keeps the inquiry and the time the mail reached the workflow.
10. **`Run the pipeline`** calls the inquiry intake, once for each mail.
11. **`Stop: mail not processed`** fails the execution when `Record event id` or
    `Run the pipeline` failed for a mail, or `Known or over the cap?` found no true or false
    result. It runs after the accepted mails of the batch were handed over.

## What is taken from a mail

| Part       | Read                                                                           | Used                                      |
| ---------- | ------------------------------------------------------------------------------ | ----------------------------------------- |
| From       | first 500 characters                                                           | the sender's address and name (see below) |
| Subject    | first 300 characters                                                           | on one line, as the start of the message  |
| Plain text | first 20,000 characters                                                        | the text of the message                   |
| HTML       | first 40,000 characters, only when there is no plain text                      | reduced to text                           |
| Message-ID | first 300 characters                                                           | the event id                              |
| Headers    | `Auto-Submitted`, `Precedence` and `List-Id`, the first 100 characters of each | to skip automatic and list mail           |

The address is the angle-bracket group that ends the first mailbox of `From`, or, without such a
group, that mailbox as a whole. Comments in round brackets may follow either. The comment's text
becomes the name in `dana@example.com (Dana Reyes)`, and in `<dana@example.com> (Dana Reyes)`,
where nothing stands before the address. It is ignored after a display name, as in
`Dana Reyes <dana@example.com> (sent from phone)`. The address must be at most 254 characters and
pass the same rule as the address of a website inquiry ([step 3 of the
intake](inquiry-intake.md#the-steps)).

The name comes from the display name: parts in round or square brackets are dropped,
words without a letter are dropped, `Last, First` is turned round, characters that do not belong
to a name are removed and the result is cut to 120 characters. So `Dana Reyes (Home)` and `Reyes, Dana` both give `Dana Reyes`. The
part of the address before the `@` is used instead when nothing usable is left, or when the
display name holds an `@`. The pipeline then masks the name like any other.

The message is `Subject: <subject>`, an empty line and the text, cut to 2000 characters in all.
In the text, control characters are removed, white space is collapsed and lines that start with
`>` (quoted replies) are dropped. HTML loses its comments, scripts, styles and tags, and the
entities `&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#39;`, `&apos;` and `&nbsp;` are decoded. The
reduction is rough: quoted history that is not marked with `>`, as in an HTML reply, and
signatures stay in the text.

The recipients, binary attachments, all other headers and everything beyond the lengths above are
ignored. n8n 3.7.6 takes the first `text/plain` part of a mail as its plain text, also when that
part is an attached file. In an HTML-only mail with a `.txt` file attached, the file's content is
then used and the HTML is discarded: the sender's words are lost, and the file's text goes to
Claude and into the CRM.

## What is skipped

A skipped mail gets no row in the application database, no run record, no alert and no entry in
the run log.

A mail of 2,000,000 bytes or more, for example one with photos, is never downloaded. It stays
**unread** in the mailbox. So does a
[mail that n8n cannot read](#before-a-real-mailbox-is-connected).

The others stay in the mailbox, marked as read:

- Plain text and HTML together over 200,000 characters.
- No usable sender address: none that passes the [rule above](#what-is-taken-from-a-mail).
- Automatic and list mail: an `Auto-Submitted` header with any value other than `no`; a
  `Precedence` header of `bulk`, `junk`, `list` or `auto_reply`; a `List-Id` header.
- A sender whose address before the `@` is `mailer-daemon` or `postmaster`, or starts with
  `no-reply` or `noreply`.
- No text left after the quoted lines are dropped. A subject alone is not enough.
- A mail that `Parse` cannot read.
- A Message-ID that was already accepted.
- A mail over the [hourly cap](#hourly-cap).

The rules drop some legitimate mail, by design:

- all mail of a mailbox that sits behind a mailing list or group, as it carries `List-Id`;
- a mail that has only a subject;
- a forwarded mail whose lines all begin with `>`.

Junk mail that passes the rules counts towards the hourly cap. It can use the cap up, so that
legitimate mail in the same hour is dropped.

## Delivery: at most once

n8n marks a mail as read before the workflow runs. A mail whose processing fails is not fetched
again. Nothing moves it or marks it unread. These are the known ways to lose one:

| What happens                                                                                                   | Announced                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the mailbox workflow's execution fails, for example without a task runner                                      | yes, by the [error workflow](runs-and-errors.md#error-workflow); the whole batch can be lost                                                              |
| on a slow server, the first batch after a start finds no task runner within 20 seconds (inferred, not seen)    | yes, one failure and one alert                                                                                                                            |
| the database statement of `Record event id` fails, or the node gives no result at all                          | yes, one alert for the batch under `Mailbox intake`; one failure row, but none when the application database cannot be used, as with a missing credential |
| the Postgres server is down: it holds n8n's own database too, so no node runs (n8n 3.7.6 behaviour, not tried) | no; the mail is marked read and lost                                                                                                                      |
| the call to the pipeline does not start, as with an unpublished or missing pipeline                            | yes, one failure and one alert for the batch; the id is already recorded                                                                                  |
| the call to the pipeline is refused because the caller is not listed                                           | no                                                                                                                                                        |
| fetching a mail's text fails while the connection survives: n8n gives an empty text                            | no; skipped as empty                                                                                                                                      |
| `Small enough?` cannot check the mail                                                                          | no                                                                                                                                                        |
| the pipeline starts and then fails with an error                                                               | yes, once, under `Inquiry intake`                                                                                                                         |
| the mailbox workflow (300 seconds) or the pipeline (180 seconds) is cancelled by its execution timeout         | possibly not, see the [error workflow's limits](runs-and-errors.md#error-workflow)                                                                        |
| n8n stops between marking the mail read and finishing the pipeline                                             | not by these workflows as far as is known; this was not tried                                                                                             |

A mail over the cap is also marked read and not processed.

The event id is a UUID made from the SHA-256 digest of the Message-ID, or, for a mail without
one, of the sender address, subject and text. The same mail sent twice therefore gives one run.
The id is recorded before the pipeline runs: sending the same mail again after a failed run does
not repair it. The nightly [reset](runs-and-errors.md#reset) empties the table, after which an
old id is accepted again.

## Hourly cap

The cap is 20 accepted emails in an hour. One SQL statement for each mail does the duplicate
check and the count together:

```sql
WITH recent AS (SELECT count(*) AS n FROM processed_events WHERE channel = 'email' AND first_seen_at > now() - interval '1 hour'), ins AS (INSERT INTO processed_events (event_id, channel) SELECT $1, 'email' FROM recent WHERE recent.n < $2 ON CONFLICT DO NOTHING RETURNING event_id) SELECT EXISTS (SELECT 1 FROM ins) AS inserted, (SELECT n FROM recent) AS recent
```

It counts the emails accepted in the last 60 minutes. Skipped mail, duplicates and website
inquiries do not count. Two executions that run at the same moment can both see 19 and both pass,
so the cap can be overshot slightly. A mail over the cap is not retried. The nightly reset empties the counted table, so the count
starts again.

Mail dropped by the cap leaves no count anywhere: junk can displace genuine mail without anyone
seeing it. While the statement that counts cannot run, the cap does not apply. As long as n8n's own
database still works, every batch that contains an inquiry then gives one stored failed execution,
with the whole batch in clear (up to 20 mails of just under 2,000,000 bytes each, kept as long as
n8n keeps failed executions), one alert and, if it can be written, one failure row.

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

| Destination    | What of a mail it receives                                                                                                                                                                                                  |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude         | the redacted message, which starts with the subject line                                                                                                                                                                    |
| HubSpot        | contact: email, first name and last name in clear; deal: masked name in the deal name, summary and urgency in the description                                                                                               |
| Slack          | masked name and email, `Phone: not given`, service type, urgency, the model's redacted summary, notes, the event id and deal link in the buttons; no subject line; for a failed execution, an alert to `#automation-alerts` |
| Run record     | masked name and email, classification, outcome of each step, first eight characters of the event id, duration, `channel`                                                                                                    |
| Public run log | masked values, see below                                                                                                                                                                                                    |

Redaction removes email addresses, phone-like numbers and the words of the sender's name, as
described in the [intake's privacy rules](inquiry-intake.md#privacy-rules). It is pattern-based.
Street addresses and other people's names are sent as written. The words removed are those of the
name described [above](#what-is-taken-from-a-mail). Words of a name that does not appear in the
display name are not removed, for example in a signature.

Parts of a display name in brackets are dropped from the name, so their words are not removed:
with `Reyes (Dana)`, "Dana" reaches Claude. The text of an
[attached text file](#what-is-taken-from-a-mail) can be what Claude receives.

A display name that is not a person's name still gives words, and the public run log shows the
first one and an initial: `14 Wrenfield Lane` appears as `Wrenfield L.`. A sender can therefore
publish one chosen word of up to 30 letters, apostrophes or hyphens, plus an initial, at most
about 20 times an hour.

When the classification is a fallback, the deal description holds the start of the redacted
message, subject line included.

The run log shows an email run under `skill=inbound-email-imap` as
`email inquiry from Dana R. (d***@example.com)` with an output such as
`classified plumbing, soon (model); contact ok, deal ok; alert posted`. The three other intake
skills list email runs too, worded like their other rows
([Run log endpoint](runs-and-errors.md#run-log-endpoint)).

n8n stores failed executions. A failed mailbox execution holds the data of the whole batch in
clear, also of the mails that were processed. A failed pipeline execution holds the inquiry in
clear. See [n8n's execution history](runs-and-errors.md#n8ns-execution-history).

The sender address of a mail is not verified: anyone can send mail under any address. A mail can
therefore create a CRM contact for an address its sender does not own, or overwrite the name of an
existing one. The same holds for the website form.

## How the pipeline is called

The inquiry intake has a second trigger, `From the mailbox workflow`, which leads straight to its
`Mask` step. `Run the pipeline` calls it once for each mail (`mode: each`) and does not wait for
the result, so a slow or failing mail does not hold the others. A call that does not start leads
to `Stop: mail not processed`, which fails the mailbox execution once for the batch. A pipeline
that started and then fails with an error is announced once, by its own error workflow run under
`Inquiry intake`, and does not fail the mailbox execution. A pipeline cancelled by its timeout of 180 seconds may not be announced.

The intake accepts calls only from listed workflows: `callerPolicy` is `workflowsFromAList` and
`callerIds` names the mailbox workflow. A call from another workflow is refused, and nothing announces it. As `Run the pipeline` does not
wait, the call returns before n8n 3.7.6 checks the caller list: the error output never sees the
refusal, no error workflow runs, and n8n writes it to its log at debug level only.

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
three days. The intake then stays off until the workflow is published again, which the deployed
stack does at every start. Whether a restart of n8n alone revives it is not established.
Publishing the workflow again made it connect at once when tried.

A mailbox that is unreachable or misconfigured when the workflow is published is different: n8n
shows the workflow as active, and no alert was raised when this was tried. Only a delivered test
mail proves that the intake works.

The trigger asks for unread mail and does not use n8n's "only new emails" tracking
(`trackLastMessageId` is `false`). That tracking remembers the number of the last message, so a
mailbox that was made anew would be ignored. With it off, n8n 3.7.6 clears the stored number only
when the trigger is activated, and still records and applies it while it stays connected. A
mailbox that is made anew while the connection heals in place can therefore ignore new mail until
the trigger is next activated. After a real outage the trigger is activated again and starts
clean. A mail that someone else opens first is never taken. Without
the tracking, mails that n8n cannot read are found again after every restart, so they add up.

## Size

n8n loads every fetched mail of a batch, up to 20, into memory before the workflow starts. A few
large mails could exhaust the container's memory. The trigger therefore asks the mail server only
for unread mail smaller than 2,000,000 bytes. A larger mail stays unread in the mailbox and is
not processed, and nothing reports it. This bounds memory, not the
[cost of reading headers](#before-a-real-mailbox-is-connected).

Up to 20 mails of just under that size are still held at once. The deployed n8n container is
limited to 768 MiB; whether such a batch fits was not measured. Within a fetched mail,
`Small enough?` still bounds the text.

## Before a real mailbox is connected

The intake depends on how the mail server behaves. Check the following on the server you connect.
What was tried on the deployment's mailbox is listed [below](#in-the-deployment).

- **The size search.** The server must honour the search for mails smaller than 2,000,000 bytes.
- **A limit on header size.** n8n 3.7.6 unfolds a mail's headers before the mail is marked read
  and before `Small enough?`, in a time that grows with the square of a header's length. For one
  header of folded lines it was observed to take 0.6 to 0.9 seconds at 200 KB, 3 to 5 seconds at
  400 KB and 69 seconds at 1.9 MB; nineteen headers of 100 KB each took about 1 second. Meanwhile
  n8n's main process answers nothing: the website intake, the run log and the health check wait.
  Two mails like the largest would likely exceed n8n's 120-second connection timeout, so that
  they are never marked read and are fetched again (inferred, not seen). The server has to limit
  one header to about 100 KB.
- **Deeply nested mails.** n8n 3.7.6 refuses a mail structure nested deeper than 25 levels, for
  example from more than about 20 nested multipart containers. It skips such a mail without an
  error and does not mark it read. It looks at the first 20 unread mails of a search only: when
  all of them are such mails, the intake stops with no execution, no failure row and no alert, and
  the only sign is unread mail piling up. Try such a mail on the server: whether a given server
  reports the structure in full is not established.

To recover from a blocked intake, open or delete the old unread mails in the mailbox, then publish
the workflow again.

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
default. A port or flag that cannot be read fails the import, also without a mailbox. With
`IMAP_SECURE` `false`, n8n 3.7.6 does not use STARTTLS either: the password and the mail travel
in clear. `false` is for the local mail server only. The credential, "Fixwell mailbox", does not
accept invalid certificates.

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

Use a dedicated, empty mailbox. When the workflow is first published, every unread mail under
2,000,000 bytes that n8n can read is taken and marked read, also the mail already in it. At most
about 20 an hour are processed, and the rest are never processed.

The deployment has a mailbox configured: a Gmail mailbox of the demo, read over IMAP
(`imap.gmail.com`, port 993, TLS) with an app password, for which Gmail requires 2-step
verification on the account. The start imports the mail credential and publishes six workflows,
the mailbox intake among them.

**The mailbox is not a dedicated one**: the account also receives notifications from services. A
filter in the mailbox marks as read, on arrival, every message that is not addressed to a dedicated
address, a plus-address of the account. The workflow takes unread mail only, so only mail sent to
that address is taken. The filter was also applied to the mail already there, so the mailbox had no
unread mail when the workflow was first published.

The dedicated address, published on 2026-12-25, is `fixwelldemo+inquiries@gmail.com`.

**The address is public: whoever writes to it is stored as a contact in the demo's CRM.** Before
you send a mail to it:

- Your name and email address are stored as a contact in the demo's HubSpot account. They are
  masked in the logs, in Slack and in the [public run log](https://flows.fixwelldemo.com/webhook/runs?skill=inbound-email-imap).
- The message text is sent to the Claude API for classification.
- Use made-up details in the message.
- At most 20 mails an hour are processed, and the rest are not.
- The demo's own data is reset every night; the HubSpot account is not.

`deploy/compose.yml` defines no mail server. Checked from the server before publishing: the login
with the stored values works, the inbox opens, and the server accepts the search the trigger uses
(`UNSEEN SMALLER 2000000`), which returned no unread mail.

On 2026-12-25 one inquiry with fictional data was sent to the dedicated address, from an address at
the demo's own domain, through the mail provider. Within about 45 seconds the proxy logged 200 for
the Claude call, 200 for the HubSpot contact upsert, 201 for the deal creation and 200 for the
Slack message, and no call to the operations app. The
[public run log](https://flows.fixwelldemo.com/webhook/runs?skill=inbound-email-imap) then listed
`email inquiry from Priya N. (p***@***)` with
`classified electrical, soon (model); contact ok, deal ok; alert posted`, result `ok`, duration
about 5.5 seconds.

Not tried in the deployment:

- a lost mail connection and its alert;
- the hourly cap of 20;
- a mail over the size limit;
- a deeply nested mail;
- a very large header;
- several mails arriving together;
- what a redeploy does while unread mail is waiting.

The server's own limits on header size and nesting were not looked up.

Removing the variables later unpublishes the workflow at the next start. The stored credential
stays in n8n until it is deleted in the editor.

## Tests

- `tests/unit/mailbox-code.test.ts`: the code of `Parse` and the field cuts, run from the workflow
  file.
- `tests/unit/workflow-wiring.test.ts`: the size check before any Code node, the trigger's
  settings and size filter, the cap statement, the call, the stop node, the caller id and the
  publish order.
- `tests/unit/intake-code.test.ts`: the pipeline's Code nodes for a form and an email event.
- `tests/unit/import-script.test.ts` and `tests/unit/start-script.test.ts`: the import and the
  start, with and without a mailbox.
- `tests/unit/build-credentials.test.ts`: the optional mailbox credential.
- `tests/unit/mail-helper.test.ts`: the builder of test mail.
- `tests/integration/mail-server.test.ts`: the local mail server takes and lists mail, asks for a
  password and is reached by n8n.
- `tests/integration/mailbox-intake.test.ts`: processed, duplicate, skipped and failing mail, a
  large mail left unread, an unavailable table, a missing database credential, a batch in which one
  mail cannot be recorded, a display name with a bracketed part, the public run log, the cap, also
  crossed inside one batch, and an outage of the mail server.
- `npm run deploy:smoke` starts the deployment's Compose file without a mailbox and checks that
  the mailbox workflow is imported and not active.
