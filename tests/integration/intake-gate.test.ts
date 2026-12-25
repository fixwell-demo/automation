// The front of the intake workflow: signature, contract, duplicates and the answers to them.
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import {
  clearEmailEvents,
  clearFormEvents,
  insertEmailEvents,
  insertFormEvents,
  lockTable,
  processedCount,
  processedEvent,
  renameTable,
  workflowFailures,
} from '../helpers/app-db.ts';
import {
  deleteCredential,
  INTAKE_WORKFLOW_ID,
  latestExecution,
  waitForIdle,
} from '../helpers/executions.ts';
import {
  failureAlerts,
  inboundSecret,
  mockRequests,
  postInquiry,
  resetMock,
  type Answer,
  type PostOptions,
} from '../helpers/intake.ts';
import { invalidCases, validCases, type InvalidCase } from '../helpers/inquiry-cases.ts';
import { sign } from '../helpers/signing.ts';
import { runScript, SCRIPT_TIMEOUT_MS, succeeded } from './env.ts';

interface Event {
  id: string;
  data: Record<string, unknown>;
}

const plumbing = (): Event => ({
  ...(JSON.parse(
    readFileSync(new URL('../fixtures/inquiries/valid-plumbing.json', import.meta.url), 'utf8'),
  ) as Event),
  id: randomUUID(),
});

const UNAUTHORIZED = '{"error":"invalid_signature"}';
const UNAVAILABLE = '{"error":"temporarily_unavailable"}';

const accepted = (id: string): object => ({ status: 'accepted', id });
const duplicate = (id: string): object => ({ status: 'duplicate', id });

const now = (): number => Math.floor(Date.now() / 1000);

function expectAccepted(answer: Answer, id: string): void {
  expect(answer.json).toEqual(accepted(id));
  expect(answer.status).toBe(202);
}

async function expectUnauthorized(answer: Answer): Promise<void> {
  expect(answer.text).toBe(UNAUTHORIZED);
  expect(answer.status).toBe(401);
  expect(await mockRequests()).toEqual([]);
}

function details(answer: Answer): string[] {
  expect(answer.status).toBe(422);
  expect(answer.json).toEqual({ error: 'invalid_payload', details: expect.any(Array) as unknown });
  const { details: list } = answer.json as { details: string[] };
  expect(list.length).toBeGreaterThan(0);
  for (const entry of list) expect(entry).toEqual(expect.any(String));
  return list;
}

/** The entry the workflow has to report for a case of the oracle. */
function expectedDetail({ path, rule }: InvalidCase): string {
  const keys = path.split('/').slice(1);
  // An unexpected key is submitted text: only its parent is named.
  if (rule === 'additionalProperties') keys.pop();
  return `${keys.join('.') || '$'}: ${rule}`;
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(strings) : [];
}

// This file and the ones before it send more inquiries than the hourly cap lets through: each
// test starts at zero.
beforeEach(async () => {
  await clearFormEvents();
  await resetMock();
});

// Nothing here ends as a failed execution, neither a refused request nor an accepted event, whose
// pipeline runs against services that answer. "Nothing was sent" above leaves the alerts of the
// error workflow out, so they are checked here, and the table it writes once for the whole file.
let failuresBefore: number;

beforeAll(async () => {
  await resetMock();
  failuresBefore = (await workflowFailures()).length;
});

afterEach(async () => {
  expect(await failureAlerts()).toEqual([]);
});

afterAll(async () => {
  expect(await workflowFailures()).toHaveLength(failuresBefore);
});

describe('an event that follows the contract', () => {
  it.each(validCases())('is accepted: $name', async ({ event }) => {
    const id = randomUUID();

    expectAccepted(await postInquiry({ ...(event as Event), id }, { keepId: true }), id);
  });
});

describe('an event that breaks the contract', () => {
  it.each(invalidCases())('is refused: $name', async (testCase) => {
    const { event, rule, path } = testCase;
    // A string would be sent as raw bytes, not as a JSON string.
    const answer = await postInquiry(typeof event === 'string' ? JSON.stringify(event) : event, {
      keepId: true,
    });

    expect(details(answer)).toContain(expectedDetail(testCase));
    for (const value of strings(event).filter((text) => text.length > 3)) {
      expect(answer.text).not.toContain(value);
    }
    if (rule === 'additionalProperties') {
      expect(answer.text).not.toContain(path.split('/').at(-1));
    }
    expect(await mockRequests()).toEqual([]);
  });

  // With Content-Type application/json n8n parses the body itself: see below.
  it.each([
    ['an unparseable body', '{', 'application/octet-stream', '$: not valid JSON'],
    ['an empty body', '', 'application/json', '$: not valid JSON'],
    ['a bare string', '"a bare string"', 'application/json', '$: type'],
  ])('is refused: %s', async (_name, body, contentType, detail) => {
    const answer = await postInquiry(body, { headers: { 'Content-Type': contentType } });

    expect(details(answer)).toEqual([detail]);
    expect(await mockRequests()).toEqual([]);
  });

  // n8n answers before the workflow starts, so neither the signature nor our body is involved.
  it.each([
    ['correctly signed', undefined],
    ['wrongly signed', `sha256=${'0'.repeat(64)}`],
  ])('is refused by n8n itself when unparseable JSON is %s', async (_name, signature) => {
    const answer = await postInquiry('{', signature === undefined ? {} : { signature });

    expect(answer.status).toBe(422);
    expect(answer.json).toMatchObject({ message: 'Failed to parse request body' });
    expect(await mockRequests()).toEqual([]);
  });
});

// n8n turns each file of a form into a binary property named after the part, with the file name in
// its metadata, and limits neither name. None of that may reach the task runner.
describe('a multipart request', () => {
  const BOUNDARY = 'fixwell-test-boundary';
  const LONG = 'n'.repeat(256 * 1024);
  // How long a further execution, row or alert is given to show up where none is expected.
  const SETTLE_MS = 3_000;
  const TYPE = `multipart/form-data; boundary=${BOUNDARY}`;

  const form = (field: string, fileName: string, content: string): string =>
    [
      `--${BOUNDARY}`,
      `Content-Disposition: form-data; name="${field}"; filename="${fileName}"`,
      'Content-Type: application/json',
      '',
      content,
      `--${BOUNDARY}--`,
      '',
    ].join('\r\n');

  /** Refused like any unsigned request, quickly, and with nothing stored, recorded or announced. */
  async function expectRefused(body: string, options: PostOptions): Promise<void> {
    const latest = (await latestExecution(INTAKE_WORKFLOW_ID))?.id;
    const rows = await workflowFailures();
    const started = Date.now();

    const answer = await postInquiry(body, options);

    expect(Date.now() - started).toBeLessThan(5_000);
    await expectUnauthorized(answer);
    await sleep(SETTLE_MS);
    await waitForIdle(INTAKE_WORKFLOW_ID);
    expect((await latestExecution(INTAKE_WORKFLOW_ID))?.id).toBe(latest);
    expect(await workflowFailures()).toEqual(rows);
    expect(await failureAlerts()).toEqual([]);
  }

  it.each([
    ['a very long field name', TYPE, form(LONG, 'a.txt', 'x')],
    ['a very long file name', TYPE, form('data', LONG, 'x')],
    [
      'its type written in capitals',
      `Multipart/Form-Data; boundary=${BOUNDARY}`,
      form('data', 'a.txt', 'x'),
    ],
  ])('is refused unsigned with %s', async (_name, contentType, body) => {
    await expectRefused(body, {
      headers: { 'Content-Type': contentType },
      omitHeaders: ['X-Fixwell-Signature'],
    });
  });

  it('is refused when its bytes are correctly signed', async () => {
    const body = form('data', 'event.json', JSON.stringify(plumbing()));

    await expectRefused(body, { headers: { 'Content-Type': TYPE } });
  });

  // The file called "data" stands where the raw body does, so this signature would verify.
  it.each([
    ['as usual', TYPE],
    ['in capitals', `Multipart/Form-Data; boundary=${BOUNDARY}`],
  ])(
    'is refused when the file in it is correctly signed, its type written %s',
    async (_name, contentType) => {
      const event = JSON.stringify(plumbing());
      const timestamp = now();

      await expectRefused(form('data', 'event.json', event), {
        timestamp,
        signature: sign(inboundSecret(), timestamp, event),
        headers: { 'Content-Type': contentType },
      });
    },
  );
});

describe('the signature', () => {
  const event = plumbing();
  const serialisations: [string, (sent: Event) => string][] = [
    ['extra whitespace', (sent) => ` \n${JSON.stringify(sent, null, 6)}\n\n`],
    [
      'another key order',
      (sent) => JSON.stringify(Object.fromEntries(Object.entries(sent).reverse())),
    ],
    [
      'escaped characters',
      (sent) =>
        JSON.stringify({ ...sent, data: { ...sent.data, name: 'Ren@' } }).replace('@', '\\u00e9'),
    ],
  ];

  it.each(serialisations)('covers the bytes as sent: %s', async (_name, serialise) => {
    const sent = { ...event, id: randomUUID() };

    expectAccepted(await postInquiry(serialise(sent)), sent.id);
  });

  const raw = JSON.stringify(event);
  const good = (timestamp: number): string => sign(inboundSecret(), timestamp, raw);
  const changeLastDigit = (signature: string): string =>
    `${signature.slice(0, -1)}${signature.endsWith('0') ? '1' : '0'}`;

  it.each([
    ['another secret', () => ({ secret: `${inboundSecret()}x` })],
    ['one changed digit', () => ({ timestamp: now(), signature: changeLastDigit(good(now())) })],
    ['63 digits', () => ({ timestamp: now(), signature: good(now()).slice(0, -1) })],
    ['no sha256= prefix', () => ({ timestamp: now(), signature: good(now()).slice(7) })],
    [
      'upper-case digits',
      () => ({ timestamp: now(), signature: `sha256=${good(now()).slice(7).toUpperCase()}` }),
    ],
    ['no signature header', () => ({ omitHeaders: ['X-Fixwell-Signature'] })],
    // Signed as the workflow would sign an absent timestamp, so only the timestamp check refuses.
    [
      'no timestamp header',
      () => ({
        omitHeaders: ['X-Fixwell-Timestamp'],
        signature: sign(inboundSecret(), '', raw),
      }),
    ],
    ['a timestamp that is a word', () => ({ timestamp: 'abc' })],
    ['a negative timestamp', () => ({ timestamp: '-5' })],
    ['a timestamp 301 s old', () => ({ timestamp: now() - 301 })],
    // Not 301: a second passing on the way would bring that within the limit.
    ['a timestamp 305 s ahead', () => ({ timestamp: now() + 305 })],
    [
      'the signature of another body',
      () => ({ timestamp: now(), signature: sign(inboundSecret(), now(), `${raw} `) }),
    ],
    ['the signature of another second', () => ({ timestamp: now() + 1, signature: good(now()) })],
  ])('is refused with %s', async (_name, options) => {
    await expectUnauthorized(await postInquiry(raw, options()));
  });

  // Each is signed over exactly this header value, and most read as the current time to Number().
  // HTTP drops the leading space on the way, so for that one it is the signature that no longer fits.
  it.each([
    ['a leading space', (time: number) => ` ${String(time)}`],
    ['a leading no-break space', (time: number) => `\u00a0${String(time)}`],
    ['a plus sign', (time: number) => `+${String(time)}`],
    ['a fraction', (time: number) => `${String(time)}.0`],
    // The current time, so that only its form can be what is refused.
    ['an exponent', (time: number) => `${String(time / 1e9)}e9`],
  ])('is refused with %s in the timestamp', async (_name, timestamp) => {
    await expectUnauthorized(await postInquiry(raw, { timestamp: timestamp(now()) }));
  });

  it.each([-290, 299])('is accepted with a timestamp %i s from now', async (offset) => {
    const sent = plumbing();

    expectAccepted(await postInquiry(sent, { keepId: true, timestamp: now() + offset }), sent.id);
  });

  it('is refused for bytes that are not UTF-8', async () => {
    const bytes = Uint8Array.from(Buffer.from('{"name":"Ren\u00e9"}', 'latin1'));
    const timestamp = now();
    const digest = createHmac('sha256', inboundSecret())
      .update(`${String(timestamp)}.`)
      .update(bytes)
      .digest('hex');

    await expectUnauthorized(
      await postInquiry(bytes, { timestamp, signature: `sha256=${digest}` }),
    );
  });

  it('is checked before the payload', async () => {
    const [broken] = invalidCases();

    await expectUnauthorized(await postInquiry(broken?.event, { secret: 'not-the-secret' }));
  });
});

// Small enough for any size limit, deep enough to overflow whatever walks it recursively.
describe('a deeply nested body', () => {
  const nested = `${'['.repeat(8000)}${']'.repeat(8000)}`;
  const contentTypes = ['application/json', 'application/octet-stream'];
  // A stalled Code task would answer only when the runner cancels it, far later than this.
  const timeoutMs = 5000;

  it.each(contentTypes)('is refused unsigned as %s without being parsed', async (contentType) => {
    await expectUnauthorized(
      await postInquiry(nested, {
        headers: { 'Content-Type': contentType },
        omitHeaders: ['X-Fixwell-Signature', 'X-Fixwell-Timestamp'],
        timeoutMs,
      }),
    );
  });

  it.each(contentTypes)('is refused correctly signed as %s', async (contentType) => {
    const answer = await postInquiry(nested, {
      headers: { 'Content-Type': contentType },
      timeoutMs,
    });

    expect(details(answer)).toEqual(['$: type']);
    expect(await mockRequests()).toEqual([]);
  });

  it('leaves the instance serving the next event', async () => {
    const event = plumbing();

    expectAccepted(await postInquiry(event, { keepId: true, timeoutMs }), event.id);
  });
});

describe('a repeated delivery', () => {
  it('is recognised whichever way its id is spelled', async () => {
    const event = plumbing();
    const send = (id: string): Promise<Answer> => postInquiry({ ...event, id }, { keepId: true });
    expectAccepted(await send(event.id), event.id);

    const spellings = [event.id.toUpperCase(), `urn:uuid:${event.id}`, `URN:UUID:${event.id}`];
    for (const id of spellings) {
      const answer = await send(id);

      expect(answer.json).toEqual(duplicate(id));
      expect(answer.status).toBe(200);
    }
  });

  it('is answered as a duplicate, whatever its content', async () => {
    const event = plumbing();
    const send = (sent: Event): Promise<Answer> => postInquiry(sent, { keepId: true });
    expectAccepted(await send(event), event.id);

    for (const repeat of [event, { ...event, data: { ...event.data, message: 'Changed.' } }]) {
      const answer = await send(repeat);

      expect(answer.json).toEqual(duplicate(event.id));
      expect(answer.status).toBe(200);
    }

    const id = randomUUID();
    expectAccepted(await send({ ...event, id }), id);
  });
});

describe('simultaneous deliveries', () => {
  const AT_ONCE = 10;

  const statuses = (answers: Answer[]): number[] => answers.map((answer) => answer.status).sort();

  it('of one event are accepted exactly once', async () => {
    // Repeated, to give a race more than one chance to show.
    for (let round = 0; round < 3; round += 1) {
      await resetMock();
      const event = plumbing();

      const answers = await Promise.all(
        Array.from({ length: AT_ONCE }, () => postInquiry(event, { keepId: true })),
      );

      expect(statuses(answers)).toEqual([...Array<number>(AT_ONCE - 1).fill(200), 202]);
      for (const answer of answers) {
        expect(answer.json).toEqual(
          answer.status === 202 ? accepted(event.id) : duplicate(event.id),
        );
      }
      // Waits until every execution has ended.
      expect(await mockRequests('anthropic')).toHaveLength(1);
      expect(await processedEvent(event.id)).toMatchObject({ event_id: event.id });
    }
  });

  it('of different events are all accepted', async () => {
    const events = Array.from({ length: AT_ONCE }, plumbing);

    const answers = await Promise.all(events.map((event) => postInquiry(event, { keepId: true })));

    expect(statuses(answers)).toEqual(Array<number>(AT_ONCE).fill(202));
    expect(await mockRequests('anthropic')).toHaveLength(AT_ONCE);
  });
});

describe('the duplicate check', () => {
  async function expectUnavailable(event: Event): Promise<void> {
    const answer = await postInquiry(event, { keepId: true });

    expect(answer.text).toBe(UNAVAILABLE);
    expect(answer.status).toBe(503);
    expect(await mockRequests()).toEqual([]);
  }

  it('answers 503 while its table cannot be used, and accepts the retry', async () => {
    const event = plumbing();
    await renameTable('processed_events', 'processed_events_away');
    try {
      await expectUnavailable(event);
    } finally {
      await renameTable('processed_events_away', 'processed_events');
    }

    expectAccepted(await postInquiry(event, { keepId: true }), event.id);
  });

  // An insert that waited for longer than the caller could would commit unseen, and the retry
  // would be answered as a duplicate.
  it('gives up on a locked table, and accepts the retry', async () => {
    const event = plumbing();
    // Longer than both timeouts of the application role.
    const release = await lockTable('processed_events', 12);
    try {
      const started = Date.now();
      const answer = await postInquiry(event, { keepId: true });
      const took = Date.now() - started;

      expect(answer.text).toBe(UNAVAILABLE);
      expect(answer.status).toBe(503);
      // The lock timeout is 5 s; the rest is room for a busy machine. Below the statement
      // timeout (10 s), so it is the former that answered.
      expect(took).toBeLessThan(9_000);
      expect(await mockRequests()).toEqual([]);
    } finally {
      await release();
    }

    expectAccepted(await postInquiry(event, { keepId: true }), event.id);
  });

  // The node fails before its query and then passes its input on: that must not read as
  // "seen before", or the sender would not try again.
  it(
    'answers 503 without its credential, and accepts the retry',
    { timeout: SCRIPT_TIMEOUT_MS + 60_000 },
    async () => {
      const event = plumbing();
      await deleteCredential('fixwellCredAppDb01');
      try {
        await expectUnavailable(event);
      } finally {
        succeeded(await runScript(inject('stack').env, 'scripts/import-credentials.sh'));
      }

      expectAccepted(await postInquiry(event, { keepId: true }), event.id);
    },
  );

  it('is not reached by a refused request', async () => {
    const before = await processedCount();
    const event = plumbing();

    await expectUnauthorized(await postInquiry(event, { keepId: true, secret: 'not-the-secret' }));
    details(await postInquiry({ ...event, type: 'something.else' }, { keepId: true }));

    expect(await processedCount()).toBe(before);
    expect(await processedEvent(event.id)).toBeUndefined();
  });
});

describe('the hourly cap', () => {
  const CAP = 60;
  const TOO_MANY = '{"error":"too_many_inquiries"}';
  // How long a further execution, row or alert is given to show up where none is expected.
  const SETTLE_MS = 3_000;

  const ids = (count: number): string[] => Array.from({ length: count }, () => randomUUID());
  const send = (event: Event): Promise<Answer> => postInquiry(event, { keepId: true });

  function expectRefused(answer: Answer): void {
    expect(answer.text).toBe(TOO_MANY);
    expect(answer.status).toBe(429);
    expect(answer.retryAfter).toBe('600');
  }

  // The website inquiries are cleared before each test of this file, above.
  afterAll(clearEmailEvents);

  it('refuses a new inquiry after 60 in the hour, and keeps and sends nothing', async () => {
    await insertFormEvents(ids(CAP), 59);
    await waitForIdle(INTAKE_WORKFLOW_ID);
    const latest = await latestExecution(INTAKE_WORKFLOW_ID);
    const failures = await workflowFailures();
    const count = await processedCount();
    const event = plumbing();

    expectRefused(await send(event));

    await sleep(SETTLE_MS);
    expect(await mockRequests()).toEqual([]);
    expect(await processedCount()).toBe(count);
    expect(await processedEvent(event.id)).toBeUndefined();
    expect(await latestExecution(INTAKE_WORKFLOW_ID)).toEqual(latest);
    expect(await workflowFailures()).toEqual(failures);
    expect(await failureAlerts()).toEqual([]);
  });

  it('accepts the 60th and refuses the next, which is accepted once the count is gone', async () => {
    const seeded = ids(CAP - 1);
    await insertFormEvents(seeded);
    const last = plumbing();
    expectAccepted(await send(last), last.id);
    const next = plumbing();

    expectRefused(await send(next));

    await clearFormEvents(seeded);
    expectAccepted(await send(next), next.id);
  });

  it('does not count what was accepted more than an hour ago', async () => {
    await insertFormEvents(ids(CAP), 61);
    const event = plumbing();

    expectAccepted(await send(event), event.id);
  });

  it('does not count emails', async () => {
    await insertEmailEvents(CAP);
    const event = plumbing();

    expectAccepted(await send(event), event.id);
  });

  it('still answers an event accepted earlier as a duplicate', async () => {
    const event = plumbing();
    expectAccepted(await send(event), event.id);
    await insertFormEvents(ids(CAP - 1));
    expectRefused(await send(plumbing()));

    const answer = await send(event);

    expect(answer.json).toEqual(duplicate(event.id));
    expect(answer.status).toBe(200);
  });
});

describe('the webhook', () => {
  it('does not answer GET', async () => {
    const response = await fetch(`${inject('stack').n8nUrl}/webhook/inquiry`);
    await response.body?.cancel();

    expect(response.status).toBe(404);
  });

  // Trailing whitespace keeps the event valid, so only the size can be what is refused.
  const padded = (event: Event, bytes: number): string => JSON.stringify(event).padEnd(bytes, ' ');

  it('takes a body just under the size limit', async () => {
    const event = plumbing();

    expectAccepted(await postInquiry(padded(event, 1000 * 1024)), event.id);
  });

  it('refuses a body over the size limit', async () => {
    const answer = await postInquiry(padded(plumbing(), 2 * 1024 * 1024));

    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(await mockRequests()).toEqual([]);
  });

  // N8N_PAYLOAD_SIZE_MAX does not cover multipart/form-data. n8n limits its files with another
  // setting and has none for its other fields, which it parses up to a fixed 20 MiB.
  it.each([
    ['a file', new Blob(['x'.repeat(2 * 1024 * 1024)]), 413],
    ['a field', 'x'.repeat(2 * 1024 * 1024), 401],
  ])(
    'answers 2 MiB in %s of an unsigned multipart body without an error',
    async (_name, part, status) => {
      await waitForIdle(INTAKE_WORKFLOW_ID);
      const before = await latestExecution(INTAKE_WORKFLOW_ID);
      const form = new FormData();
      form.append('data', part);

      const response = await fetch(`${inject('stack').n8nUrl}/webhook/inquiry`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(30_000),
      });
      await response.body?.cancel();

      expect(response.status).toBe(status);
      expect(await mockRequests()).toEqual([]);
      // Only a failed execution stays listed.
      expect(await latestExecution(INTAKE_WORKFLOW_ID)).toEqual(before);
    },
  );
});
