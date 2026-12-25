// Mail that arrives in the mailbox goes through the inquiry pipeline: what is taken, what is left
// alone, and what an outage of the mail server looks like.
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';

import {
  clearEmailEvents,
  emailEventCount,
  executionCount,
  insertEmailEvents,
  intakeRuns,
  refuseSecondEmail,
  renameTable,
  workflowFailures,
  type IntakeRun,
  type WorkflowFailure,
} from '../helpers/app-db.ts';
import {
  deleteCredential,
  failedSince,
  INTAKE_WORKFLOW_ID,
  latestExecution,
  MAILBOX_WORKFLOW_ID,
  waitForIdle,
} from '../helpers/executions.ts';
import {
  alertsSent,
  failureAlerts,
  mockRequests,
  resetMock,
  type MockRequest,
} from '../helpers/intake.ts';
import {
  MAILBOX_ADDRESS,
  markAllRead,
  purgeMailbox,
  sendMail,
  unseenCount,
  type Mail,
} from '../helpers/mail.ts';
import { CLI_TIMEOUT_MS, compose, runScript, SCRIPT_TIMEOUT_MS, succeeded } from './env.ts';

const CLAUDE = '/v1/messages';
const CONTACTS = '/crm/v3/objects/contacts/batch/upsert';
const DEALS = '/crm/v3/objects/deals';
const SLACK = '/api/chat.postMessage';

// A mail is noticed at once by an idle connection, and up to 15 s after the one before it.
const MAIL_TIMEOUT_MS = 40_000;
// How long a run, a call or an alert is given to show up where none is expected.
const SETTLE_MS = 3_000;
const OUTAGE_ALERT_TIMEOUT_MS = 150_000;
const RECOVERY_TIMEOUT_MS = 180_000;

type Sent = Omit<Mail, 'to' | 'messageId'> & { messageId: string };

const mail = (from: string, subject: string, content: Partial<Mail> = {}): Sent => ({
  from,
  subject,
  messageId: `<${randomUUID()}@example.com>`,
  ...content,
});

/** All at once, so that they arrive as one batch or close to it. */
async function send(...mails: Sent[]): Promise<void> {
  for (const one of mails) await sendMail({ ...one, to: MAILBOX_ADDRESS });
}

/** The reference the run log gives the mail: the event id comes from the Message-ID. */
const refOf = ({ messageId }: Sent): string =>
  createHash('sha256').update(messageId).digest('hex').slice(0, 8);

async function runsOf(...mails: Sent[]): Promise<IntakeRun[]> {
  const refs = mails.map(refOf);
  return (await intakeRuns()).filter((run) => refs.includes(run.event_ref));
}

/** Usable in a hook, where `expect.poll` is not. */
async function processed(timeoutMs: number, ...mails: Sent[]): Promise<void> {
  await vi.waitFor(
    async () => {
      expect(await runsOf(...mails)).toHaveLength(mails.length);
    },
    {
      timeout: timeoutMs,
      interval: 500,
    },
  );
}

const allRead = (): Promise<void> =>
  vi.waitFor(
    async () => {
      expect(await unseenCount()).toBe(0);
    },
    {
      timeout: MAIL_TIMEOUT_MS,
      interval: 500,
    },
  );

const newest = async (workflowId: string): Promise<number> =>
  Number((await latestExecution(workflowId))?.id ?? 0);

async function snapshot() {
  return {
    runs: (await intakeRuns()).length,
    failures: (await workflowFailures()).length,
    emails: await emailEventCount(),
    mailboxRuns: await executionCount(MAILBOX_WORKFLOW_ID),
    pipelineRuns: await executionCount(INTAKE_WORKFLOW_ID),
    mailboxExecution: await newest(MAILBOX_WORKFLOW_ID),
    pipelineExecution: await newest(INTAKE_WORKFLOW_ID),
  };
}

type Before = Awaited<ReturnType<typeof snapshot>>;

/** Resolves once every mail has been read and the mailbox workflow has dealt with it. */
async function read(before: Before): Promise<void> {
  await allRead();
  // The mail is marked read a moment before the execution exists.
  await expect
    .poll(() => executionCount(MAILBOX_WORKFLOW_ID), { timeout: MAIL_TIMEOUT_MS })
    .toBeGreaterThan(before.mailboxRuns);
  await sleep(SETTLE_MS);
  await waitForIdle(MAILBOX_WORKFLOW_ID);
}

async function expectNothingHappened(before: Before): Promise<void> {
  // These two wait until the pipeline and the error workflow are idle.
  expect(await mockRequests()).toEqual([]);
  expect(await failureAlerts()).toEqual([]);
  expect(await executionCount(INTAKE_WORKFLOW_ID)).toBe(before.pipelineRuns);
  expect(await failedSince(MAILBOX_WORKFLOW_ID, before.mailboxExecution)).toEqual([]);
  expect(await failedSince(INTAKE_WORKFLOW_ID, before.pipelineExecution)).toEqual([]);
  expect((await intakeRuns()).length).toBe(before.runs);
  expect((await workflowFailures()).length).toBe(before.failures);
  expect(await emailEventCount()).toBe(before.emails);
}

const to = (requests: MockRequest[], path: string): MockRequest[] =>
  requests.filter((request) => request.path === path);

/** The request to a path that holds the text. */
function holding(requests: MockRequest[], path: string, value: string): string {
  const found = to(requests, path)
    .map(({ body }) => JSON.stringify(body))
    .filter((body) => body.includes(value));
  expect(found, `${path} with ${value}`).toHaveLength(1);
  return found[0] ?? '';
}

interface ClaudeRequest {
  system: string;
  messages: { content: string }[];
}

// Invented, and in no demo row: any of them in a public answer came from this mail.
const SENDER = 'dana.reyes@example.com';
const PHONE = '+1 555 0142';
const STREET = '14 Wrenfield Lane';
const SUBJECT = 'Zanzibar washbasin gurgle at Reyes home';

const first = mail(`"Reyes, Dana" <${SENDER}>`, SUBJECT, {
  text: `The valve at ${STREET} gurgles. Call Dana on ${PHONE} or write to ${SENDER} today.\n> quoted earlier mail`,
});
const htmlOnly = mail('Milo Tanner <milo.tanner@example.com>', 'Oven', {
  html: '<style>p { color: red }</style><p>The <b>oven</b> stays cold &amp; dark.</p>',
});
const others = [
  mail('Owen Birch <owen.birch@example.com>', 'Boiler', { text: 'No hot water since Monday.' }),
  mail('Petra Vale <petra.vale@example.com>', 'Gutter', { text: 'The gutter overflows.' }),
  mail('Luca Mercer <luca.mercer@example.com>', 'Door', { text: 'The back door sticks.' }),
];
const taken = [first, htmlOnly, ...others];

beforeAll(async () => {
  await resetMock();
  await purgeMailbox();
});

afterAll(async () => {
  await resetMock();
  await clearEmailEvents();
});

describe('mails that describe a problem', () => {
  let requests: MockRequest[];

  beforeAll(async () => {
    await clearEmailEvents();
    await resetMock();
    // The first one twice, with the same Message-ID.
    await send(...taken, first);
    await processed(MAIL_TIMEOUT_MS, ...taken);
    await allRead();
    await sleep(SETTLE_MS);
    await waitForIdle(MAILBOX_WORKFLOW_ID);
    requests = await mockRequests();
  });

  it('give one run each, also when one is sent twice', async () => {
    const runs = await runsOf(...taken);

    expect(runs.map(({ event_ref }) => event_ref).sort()).toEqual(taken.map(refOf).sort());
    for (const run of runs) {
      expect(run).toMatchObject({
        channel: 'email',
        forward_ok: null,
        contact_ok: true,
        deal_ok: true,
        slack_ok: true,
        failed_steps: '',
        result: 'ok',
      });
    }
    expect(await emailEventCount()).toBe(taken.length);
    expect(await failureAlerts()).toEqual([]);
  });

  it('are classified, put into the CRM and announced, and not sent to the ops app', () => {
    for (const path of [CLAUDE, CONTACTS, DEALS, SLACK]) {
      expect(to(requests, path), path).toHaveLength(taken.length);
    }
    expect(requests.filter(({ service }) => service === 'ops-app')).toEqual([]);

    expect(holding(requests, CONTACTS, SENDER)).toContain('"firstname":"Dana","lastname":"Reyes"');
    holding(requests, DEALS, 'Plumbing: Dana R. (email)');
    const alert = holding(requests, SLACK, 'Name: Dana R.');
    expect(alert).toContain('Received by email');
    expect(alert).toContain('Demo classification from the mock');
    for (const value of ['Zanzibar', 'washbasin', 'Wrenfield', 'valve', 'Reyes', SENDER, '0142']) {
      expect(alert).not.toContain(value);
    }
  });

  it('reach the model redacted, with the prompt for an email', () => {
    const request = to(requests, CLAUDE)
      .map(({ body }) => body as ClaudeRequest)
      .find(({ messages }) => messages[0]?.content.includes('Zanzibar'));

    expect(request?.messages[0]?.content).toBe(
      `<inquiry>\n${JSON.stringify(
        `Subject: Zanzibar washbasin gurgle at [redacted] home\n\nThe valve at ${STREET} gurgles. Call [redacted] on [redacted] or write to [redacted] today.`,
      )}\n</inquiry>`,
    );
    expect(request?.system).toContain(
      'You are given one inquiry, received by email, inside <inquiry> tags, as a JSON string; it may begin with its subject line.',
    );
    expect(request?.system).not.toContain('selected service');
  });

  it('are classified from their HTML when they have no plain text', () => {
    const content = holding(requests, CLAUDE, 'oven');

    expect(content).toContain('Subject: Oven\\\\n\\\\nThe oven stays cold & dark.');
    expect(content).not.toMatch(/<b>|color: red|&amp;/);
  });

  it('reach the model without the name that signs them', async () => {
    await resetMock();
    const signed = mail('Dana Reyes (Home) <dreyes@example.com>', 'Radiator', {
      text: 'The radiator knocks.\n\nThanks,\nDana Reyes',
    });

    await send(signed);
    await processed(MAIL_TIMEOUT_MS, signed);
    const content = holding(await mockRequests(), CLAUDE, 'radiator');

    expect(content).not.toContain('Reyes');
    expect(content).toContain('[redacted] [redacted]');
  });

  it('are in the public run log, masked', async () => {
    const answer = async (skill: string): Promise<string> => {
      const response = await fetch(`${inject('stack').n8nUrl}/webhook/runs?skill=${skill}`);
      expect(response.status).toBe(200);
      return response.text();
    };
    const email = await answer('inbound-email-imap');

    expect(email).toContain('email inquiry from Dana R. (d***@example.com)');
    expect(email).toContain('classified plumbing, soon (model); contact ok, deal ok; alert posted');
    const all = [
      email,
      ...(await Promise.all(
        ['n8n-ai-inquiry-triage', 'hubspot-crm-integration', 'slack-integration'].map(answer),
      )),
    ];
    for (const text of all) {
      for (const value of [SENDER, 'Dana Reyes', 'Reyes', '555 0142', 'Wrenfield', 'Zanzibar']) {
        expect(text.toLowerCase()).not.toContain(value.toLowerCase());
      }
    }
  });
});

describe('mails that are left alone', () => {
  it(
    'are read, and nothing else: an auto-reply, no text, 300 KB, one that was taken before',
    async () => {
      await resetMock();
      const before = await snapshot();

      await send(
        mail('Quill Marlowe <quill@example.com>', 'Out of office', {
          text: 'I am away until Monday.',
          headers: { 'Auto-Submitted': 'auto-replied' },
        }),
        mail('Ines Kettle <ines.kettle@example.com>', 'Empty', { text: '> only a quote' }),
        mail('Hana Sorrel <hana.sorrel@example.com>', 'Long', { text: 'leak '.repeat(60_000) }),
        first,
      );
      await read(before);

      await expectNothingHappened(before);
    },
    2 * MAIL_TIMEOUT_MS + CLI_TIMEOUT_MS,
  );
});

describe('a mail of 2,000,000 bytes or more', () => {
  it(
    'stays unread on the server and causes nothing, while a small one with it is processed',
    async () => {
      await clearEmailEvents();
      await resetMock();
      const before = await snapshot();
      // About 3 MB as sent.
      const large = mail('Hana Sorrel <hana.sorrel@example.com>', 'Photos', {
        text: 'leak '.repeat(440_000),
      });
      const small = mail('Nils Harrow <nils.harrow@example.com>', 'Vent', {
        text: 'The vent rattles.',
      });
      try {
        // The large one first: were it fetched, it would have an execution of its own.
        await send(large, small);
        await processed(MAIL_TIMEOUT_MS, small);
        await sleep(SETTLE_MS);
        await waitForIdle(MAILBOX_WORKFLOW_ID);

        expect(await unseenCount()).toBe(1);
        expect(await runsOf(large)).toEqual([]);
        expect(await executionCount(MAILBOX_WORKFLOW_ID)).toBe(before.mailboxRuns + 1);
        expect(await executionCount(INTAKE_WORKFLOW_ID)).toBe(before.pipelineRuns + 1);
        expect(await emailEventCount()).toBe(1);
        expect(await failureAlerts()).toEqual([]);
      } finally {
        // Or it stays unread, and the waits below never see every mail read.
        await markAllRead();
      }
    },
    2 * MAIL_TIMEOUT_MS + CLI_TIMEOUT_MS,
  );
});

describe('one mail of a batch whose CRM call fails', () => {
  it(
    'is announced once, and the others are processed',
    async () => {
      await clearEmailEvents();
      await resetMock();
      const failures = (await workflowFailures()).length;
      const bad = mail('Felix Moss <felix.moss@example.com>', 'Tap', { text: 'The tap drips.' });
      const good = [
        mail('Tamsin Reed <tamsin.reed@example.com>', 'Sink', { text: 'The sink is blocked.' }),
        mail('Rowan Pike <rowan.pike@example.com>', 'Fan', { text: 'The bathroom fan is loud.' }),
      ];
      const response = await fetch(`${inject('stack').mocksUrl}/__control/rules`, {
        method: 'POST',
        body: JSON.stringify({
          service: 'hubspot',
          path: CONTACTS,
          bodyContains: 'felix.moss@example.com',
          status: 500,
          body: { message: 'unavailable' },
        }),
      });
      expect(response.status).toBe(201);

      await send(bad, ...good);
      await processed(MAIL_TIMEOUT_MS, bad, ...good);
      await expect
        .poll(async () => (await alertsSent()).length, { timeout: MAIL_TIMEOUT_MS })
        .toBe(1);
      await sleep(SETTLE_MS);

      expect(await failureAlerts()).toHaveLength(1);
      const rows = (await workflowFailures()).slice(failures);
      expect(rows.map(({ workflow_name, message }) => [workflow_name, message])).toEqual([
        ['Inquiry intake', 'intake completed with failures: hubspot_contact'],
      ]);
      expect((await runsOf(...good)).map(({ result }) => result)).toEqual(['ok', 'ok']);
      expect(await runsOf(bad)).toMatchObject([
        { result: 'error', failed_steps: 'hubspot_contact', channel: 'email' },
      ]);
    },
    3 * MAIL_TIMEOUT_MS,
  );
});

/**
 * Sends a mail that is skipped and waits until it is read. The trigger notices what arrives in the
 * 15 s after it only later, together: the mails sent right after this come as one batch.
 * Resolves with the number of mailbox executions there are once that skipped mail has had its own,
 * so that a wait for another one is a wait for the batch.
 */
async function openBatch(): Promise<number> {
  const started = await executionCount(MAILBOX_WORKFLOW_ID);
  await send(
    mail('Quill Marlowe <quill@example.com>', 'Away', {
      text: 'I am away.',
      headers: { 'Auto-Submitted': 'auto-replied' },
    }),
  );
  await allRead();
  await vi.waitFor(
    async () => {
      expect(await executionCount(MAILBOX_WORKFLOW_ID)).toBeGreaterThan(started);
    },
    { timeout: MAIL_TIMEOUT_MS, interval: 500 },
  );
  return executionCount(MAILBOX_WORKFLOW_ID);
}

/** Says in the test output whether the batch was one, which the test does not depend on. */
async function reportBatch(opened: number, mails: number): Promise<void> {
  const executions = (await executionCount(MAILBOX_WORKFLOW_ID)) - opened;
  console.info(`${String(mails)} mails arrived in ${String(executions)} mailbox execution(s)`);
}

describe('a mail that cannot be recorded', () => {
  it(
    'is announced as lost, and the next one is processed once the table is back',
    async () => {
      await clearEmailEvents();
      await resetMock();
      const failures = (await workflowFailures()).length;
      const before = await newest(MAILBOX_WORKFLOW_ID);
      const lost = mail('Ivo Brandt <ivo.brandt@example.com>', 'Step', {
        text: 'A step is loose.',
      });

      await renameTable('processed_events', 'processed_events_away');
      try {
        await send(lost);
        await vi.waitFor(
          async () => {
            expect(await alertsSent()).toHaveLength(1);
          },
          {
            timeout: MAIL_TIMEOUT_MS,
            interval: 500,
          },
        );
        await sleep(SETTLE_MS);
      } finally {
        await renameTable('processed_events_away', 'processed_events');
      }

      const failed = await failedSince(MAILBOX_WORKFLOW_ID, before);
      expect(failed).toHaveLength(1);
      expect((await workflowFailures()).slice(failures)).toMatchObject([
        {
          workflow_name: 'Mailbox intake',
          execution_id: failed[0],
          last_node: 'Stop: mail not processed',
          message: 'mail could not be recorded or handed over',
        },
      ]);
      const alerts = await failureAlerts();
      expect(alerts).toHaveLength(1);
      expect(JSON.stringify(alerts[0]?.body)).toContain('Workflow failed: Mailbox intake');
      expect(await runsOf(lost)).toEqual([]);

      const next = mail('Lena Croft <lena.croft@example.com>', 'Rail', {
        text: 'The rail wobbles.',
      });
      await send(next);
      await processed(MAIL_TIMEOUT_MS, next);
    },
    3 * MAIL_TIMEOUT_MS,
  );

  it(
    'does not hold back the others of its batch, which fails once they are handed over',
    async () => {
      await clearEmailEvents();
      await resetMock();
      const failures = (await workflowFailures()).length;
      const before = await newest(MAILBOX_WORKFLOW_ID);
      const three = [
        mail('Edda Voss <edda.voss@example.com>', 'Hob', { text: 'The hob will not light.' }),
        mail('Bram Ostler <bram.ostler@example.com>', 'Tile', { text: 'A tile has cracked.' }),
        mail('Sela Quint <sela.quint@example.com>', 'Pipe', { text: 'The pipe knocks.' }),
      ];

      const allow = await refuseSecondEmail();
      try {
        const opened = await openBatch();
        await send(...three);
        await allRead();
        // Two runs and the alert: the refused mail may be in any of the batches, had they split.
        await vi.waitFor(
          async () => {
            expect(await runsOf(...three)).toHaveLength(2);
          },
          { timeout: MAIL_TIMEOUT_MS, interval: 500 },
        );
        await vi.waitFor(
          async () => {
            expect(await alertsSent()).toHaveLength(1);
          },
          { timeout: MAIL_TIMEOUT_MS, interval: 500 },
        );
        await sleep(SETTLE_MS);
        await waitForIdle(MAILBOX_WORKFLOW_ID);
        await reportBatch(opened, three.length);
      } finally {
        await allow();
      }
      await mockRequests();

      // Which one is refused depends on the order of arrival: one of the three, whichever.
      expect((await runsOf(...three)).map(({ result }) => result)).toEqual(['ok', 'ok']);
      expect(await emailEventCount()).toBe(2);
      const failed = await failedSince(MAILBOX_WORKFLOW_ID, before);
      expect(failed).toHaveLength(1);
      expect((await workflowFailures()).slice(failures)).toMatchObject([
        {
          workflow_name: 'Mailbox intake',
          execution_id: failed[0],
          last_node: 'Stop: mail not processed',
        },
      ]);
      expect(await failureAlerts()).toHaveLength(1);
    },
    3 * MAIL_TIMEOUT_MS,
  );

  // The database node then fails as a whole, and hands its input on as if it had succeeded.
  it(
    'is announced as lost when the database node has no credential',
    async () => {
      await clearEmailEvents();
      await resetMock();
      const failures = (await workflowFailures()).length;
      const before = await newest(MAILBOX_WORKFLOW_ID);
      const lost = mail('Orrin Vail <orrin.vail@example.com>', 'Hinge', {
        text: 'A hinge is broken.',
      });

      try {
        await deleteCredential('fixwellCredAppDb01');
        await send(lost);
        // No failure row: the error workflow writes it with the same credential.
        await vi.waitFor(
          async () => {
            expect(await alertsSent()).toHaveLength(1);
          },
          { timeout: MAIL_TIMEOUT_MS, interval: 500 },
        );
        await sleep(SETTLE_MS);
      } finally {
        succeeded(await runScript(inject('stack').env, 'scripts/import-credentials.sh'));
      }

      expect(await failedSince(MAILBOX_WORKFLOW_ID, before)).toHaveLength(1);
      const alerts = await failureAlerts();
      expect(alerts).toHaveLength(1);
      expect(JSON.stringify(alerts[0]?.body)).toContain('at Stop: mail not processed');
      expect((await workflowFailures()).length).toBe(failures);
      expect(await runsOf(lost)).toEqual([]);

      const next = mail('Tova Lind <tova.lind@example.com>', 'Seal', { text: 'The seal leaks.' });
      await send(next);
      await processed(MAIL_TIMEOUT_MS, next);
    },
    3 * MAIL_TIMEOUT_MS + SCRIPT_TIMEOUT_MS,
  );
});

describe('the hourly cap', () => {
  it(
    'is counted for each mail of a batch',
    async () => {
      await clearEmailEvents();
      await insertEmailEvents(19);
      await resetMock();
      // Before the batch is opened: reading all this takes a while.
      const before = await snapshot();
      const two = [
        mail('Cato Fenn <cato.fenn@example.com>', 'Lock', { text: 'The lock jams.' }),
        mail('Juno Ashby <juno.ashby@example.com>', 'Latch', { text: 'The latch sticks.' }),
      ];

      const opened = await openBatch();
      await send(...two);
      // Waits for an execution of the batch's own. Should the two arrive apart after all, the cap
      // still admits one of them: nothing below counts executions.
      await read({ ...before, mailboxRuns: opened });
      await vi.waitFor(
        async () => {
          expect(await runsOf(...two)).not.toHaveLength(0);
        },
        { timeout: MAIL_TIMEOUT_MS, interval: 500 },
      );
      await mockRequests();
      await reportBatch(opened, two.length);

      expect((await intakeRuns()).length).toBe(before.runs + 1);
      expect((await workflowFailures()).length).toBe(before.failures);
      expect(await runsOf(...two)).toHaveLength(1);
      expect(await emailEventCount()).toBe(20);
    },
    3 * MAIL_TIMEOUT_MS,
  );

  it(
    'leaves the twenty-first mail of an hour alone',
    async () => {
      await clearEmailEvents();
      await insertEmailEvents(20);
      await resetMock();
      const before = await snapshot();

      await send(mail('Cato Fenn <cato.fenn@example.com>', 'Lock', { text: 'The lock jams.' }));
      await read(before);

      await expectNothingHappened(before);
    },
    2 * MAIL_TIMEOUT_MS + CLI_TIMEOUT_MS,
  );
});

// Last in the file: it takes the mail server away.
describe('when the mail server goes away', () => {
  const server = async (...command: string[]): Promise<void> => {
    succeeded(await compose(inject('stack').env, command, CLI_TIMEOUT_MS));
  };
  const start = (): Promise<void> => server('up', '-d', '--wait', '--no-deps', 'mail');

  it(
    'is announced once, and mail is taken again after it is back',
    async () => {
      await clearEmailEvents();
      await resetMock();
      const failures = (await workflowFailures()).length;
      const rows = async (): Promise<WorkflowFailure[]> =>
        (await workflowFailures()).slice(failures);
      try {
        await server('stop', 'mail');

        await expect
          .poll(async () => (await rows()).length, {
            timeout: OUTAGE_ALERT_TIMEOUT_MS,
            interval: 2_000,
          })
          .toBe(1);
        await expect
          .poll(async () => (await alertsSent()).length, { timeout: MAIL_TIMEOUT_MS })
          .toBe(1);
      } finally {
        await start();
      }
      // The mail server keeps its mail in memory: the mailbox is a new one, numbered from the start.
      const after = mail('Rosa Imber <rosa.imber@example.com>', 'Drain', {
        text: 'The dishwasher will not drain.',
      });
      await send(after);
      await processed(RECOVERY_TIMEOUT_MS, after);

      expect(await rows()).toMatchObject([
        {
          workflow_name: 'Mailbox intake',
          execution_id: '',
          last_node: 'unknown',
          message: 'The trigger node [redacted] failed at runtime',
        },
      ]);
      const alerts = await failureAlerts();
      expect(alerts).toHaveLength(1);
      expect(JSON.stringify(alerts[0]?.body)).toContain('Workflow failed: Mailbox intake');
    },
    OUTAGE_ALERT_TIMEOUT_MS + RECOVERY_TIMEOUT_MS + 3 * CLI_TIMEOUT_MS,
  );
});
