// The public run log: what GET /webhook/runs serves of the application database, and to whom.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest';

import {
  clearFormEvents,
  emptyRunLog,
  executionCount,
  insertFailure,
  insertIntakeRuns,
  intakeRuns,
  queryInTimeZone,
  renameTable,
  workflowFailures,
} from '../helpers/app-db.ts';
import {
  deleteCredential,
  ERROR_WORKFLOW_ID,
  HEALTH_WORKFLOW_ID,
  INTAKE_WORKFLOW_ID,
  latestExecution,
  RUNS_WORKFLOW_ID,
  waitForIdle,
} from '../helpers/executions.ts';
import { alertsSent, failureAlerts, postInquiry, resetMock } from '../helpers/intake.ts';
import { getWithBody } from '../helpers/raw-get.ts';
import { validator } from '../helpers/schema.ts';
import { runScript, SCRIPT_TIMEOUT_MS, succeeded, WEBHOOK_TIMEOUT_MS } from './env.ts';

interface Run {
  at: string;
  input: string;
  output: string;
  duration_ms: number;
  result: string;
}

interface Answer {
  status: number;
  headers: Headers;
  text: string;
}

// How long a stored execution, a row or an alert is given to show up where none is expected.
const SETTLE_MS = 3_000;
const HUB = 'https://fixwelldemo.com';
const TRIAGE = 'n8n-ai-inquiry-triage';
const HUBSPOT = 'hubspot-crm-integration';
const SLACK = 'slack-integration';
const ERRORS = 'workflow-error-handling';
const EMAIL = 'inbound-email-imap';
const REPORT = 'google-workspace-apis';
// The skills of the two run log tables.
const SKILLS = [TRIAGE, HUBSPOT, SLACK, ERRORS, EMAIL];

const validate = validator(new URL('../../contracts/runs.schema.json', import.meta.url).pathname);

async function request(query: string, init: RequestInit = {}): Promise<Answer> {
  const response = await fetch(`${inject('stack').n8nUrl}/webhook/runs${query}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

const fromHub = (query: string): Promise<Answer> => request(query, { headers: { Origin: HUB } });

/** A 200 answer that meets the contract, newest first. */
async function runsOf(skill: string): Promise<Run[]> {
  const answer = await fromHub(`?skill=${skill}`);
  expect(answer.status).toBe(200);
  const body = JSON.parse(answer.text) as { skill: string; runs: Run[] };
  expect(validate(body)).toEqual({ valid: true, errors: [] });
  expect(body.skill).toBe(skill);
  const times = body.runs.map(({ at }) => Date.parse(at));
  expect(times).toEqual([...times].sort((a, b) => b - a));
  return body.runs;
}

async function resetData(): Promise<void> {
  succeeded(await runScript(inject('stack').env, 'scripts/reset-data.sh'));
}

// Inquiries that earlier files sent within the hour would count towards the hourly cap.
beforeAll(() => clearFormEvents());

// n8n starts serving a published workflow some seconds later: until then the answer is 404.
beforeAll(async () => {
  const deadline = Date.now() + WEBHOOK_TIMEOUT_MS;
  while ((await request('')).status !== 400) {
    if (Date.now() >= deadline) throw new Error('the runs webhook is not served');
    await sleep(500);
  }
});

describe('the demo rows', () => {
  beforeAll(resetData);

  it.each<[string, string, string]>([
    [
      TRIAGE,
      'plumbing inquiry from Dana R. (d***@example.com)',
      'classified plumbing, emergency (model)',
    ],
    [HUBSPOT, 'plumbing inquiry from Petra V. (p***@example.com)', 'contact ok, deal failed'],
    [SLACK, 'plumbing inquiry from Dana R. (d***@example.com)', 'alert posted'],
    [ERRORS, 'Inquiry intake: Stop with failures', 'intake completed with failures: ops_app'],
  ])('are served for %s in its own words', async (skill, input, output) => {
    const runs = await runsOf(skill);

    // Both channels for the three skills of the pipeline.
    expect(runs).toHaveLength(skill === ERRORS ? 2 : 8);
    expect(runs.find((run) => run.input === input)?.output).toBe(output);
  });

  it('show the two that came in as email on their own, masked', async () => {
    expect(
      (await runsOf(EMAIL)).map(({ input, output, duration_ms, result }) => [
        input,
        output,
        duration_ms,
        result,
      ]),
    ).toEqual([
      [
        'email inquiry from Hana S. (h***@example.com)',
        'classified plumbing, soon (model); contact ok, deal ok; alert posted',
        1980,
        'ok',
      ],
      [
        'email inquiry from Felix D. (f***@example.com)',
        'classified other, routine (fallback); contact ok, deal ok; alert posted',
        6210,
        'ok',
      ],
    ]);
  });

  it('show the daily reports, also the one that failed and has no count', async () => {
    const runs = await runsOf(REPORT);
    // Each demo day is the UTC day of its time.
    const day = (index: number): string => runs[index]?.at.slice(0, 10) ?? '';

    expect(
      runs.map(({ input, output, duration_ms, result }) => [input, output, duration_ms, result]),
    ).toEqual([
      [`report for ${day(0)}: 11 inquiries`, 'row appended to the sheet', 1240, 'ok'],
      [`report for ${day(1)}: 8 inquiries`, 'row appended to the sheet', 1105, 'ok'],
      [`report for ${day(2)}`, 'failed at append', 10480, 'error'],
      [`report for ${day(3)}: 14 inquiries`, 'row appended to the sheet', 1372, 'ok'],
    ]);
  });

  it('keep their duration and result', async () => {
    expect((await runsOf(TRIAGE))[0]).toMatchObject({ duration_ms: 2140, result: 'ok' });
    expect((await runsOf(ERRORS))[0]).toMatchObject({ duration_ms: 0, result: 'error' });
  });
});

describe('runs sent through the inquiry webhook', () => {
  const event = JSON.parse(
    readFileSync(new URL('../fixtures/inquiries/valid-plumbing.json', import.meta.url), 'utf8'),
  ) as { data: Record<string, unknown> };
  const data = {
    ...event.data,
    name: 'Dana Quillfeather',
    email: 'dana.quillfeather@example.com',
    phone: '+1 555 0142',
    message: 'Zanzibar gurgles beneath washbasin, flibbertigibbet valve.',
    postcode: 'NB9 7ZQ',
  };
  const ids = [randomUUID(), randomUUID()] as const;
  const INPUT = 'plumbing inquiry from Dana Q. (d***@example.com)';
  let executionId: string;

  async function send(id: string, fields: Record<string, unknown> = data): Promise<void> {
    const answer = await postInquiry({ ...event, id, data: fields }, { keepId: true });
    expect(answer.status).toBe(202);
    await waitForIdle(INTAKE_WORKFLOW_ID);
  }

  beforeAll(async () => {
    await resetData();
    await resetMock();
    await send(ids[0]);
    const response = await fetch(`${inject('stack').mocksUrl}/__control/rules`, {
      method: 'POST',
      body: JSON.stringify({
        service: 'ops-app',
        path: '/api/webhooks/automation',
        status: 500,
        body: { message: 'unavailable' },
      }),
    });
    expect(response.status).toBe(201);
    await send(ids[1]);
    // The failure row is written by the error workflow, before it posts its alert.
    await vi.waitFor(
      async () => {
        expect(await failureAlerts()).toHaveLength(1);
      },
      { timeout: 30_000, interval: 500 },
    );
    executionId = (await workflowFailures()).at(-1)?.execution_id ?? '';
    await resetMock();
  });

  it('appear at the top, newest first', async () => {
    const [failed, passed] = await runsOf(TRIAGE);

    expect(failed).toMatchObject({ input: INPUT, result: 'error' });
    expect(passed).toMatchObject({ input: INPUT, result: 'ok' });
  });

  it('name the failed step of the failed one', async () => {
    const [failure] = await runsOf(ERRORS);

    expect(failure).toMatchObject({
      input: 'Inquiry intake: Stop with failures',
      output: 'intake completed with failures: ops_app',
    });
  });

  it('do not appear among the email runs', async () => {
    const inputs = (await runsOf(EMAIL)).map(({ input }) => input);

    // By the masked name: the email skill words every row as an email.
    expect(inputs.filter((input) => input.includes('Dana Q.'))).toEqual([]);
    expect(inputs).toHaveLength(2);
  });

  // Not for the email skill: none of these events is in its answer.
  it.each([TRIAGE, HUBSPOT, SLACK, ERRORS])(
    'carry no clear value of the events for %s',
    async (skill) => {
      const { text } = await fromHub(`?skill=${skill}`);
      // Without the run in the answer there would be nothing to find.
      if (skill !== ERRORS) expect(text).toContain(INPUT);

      const clear = [
        data.name,
        'Quillfeather',
        data.email,
        data.phone,
        '555 0142',
        data.postcode,
        ...data.message.split(/\W+/).filter((word) => word.length > 3),
        ...ids,
        ...ids.map((id) => id.slice(0, 8)),
      ];
      for (const value of clear) expect(text.toLowerCase()).not.toContain(value.toLowerCase());
      // A small number: looked for as a whole word, outside the times and durations.
      expect(executionId).toMatch(/^\d+$/);
      for (const { input, output } of await runsOf(skill)) {
        expect(`${input} ${output}`).not.toMatch(new RegExp(`\\b${executionId}\\b`));
      }
    },
  );

  it('withhold a domain that is not the one of the demo data', async () => {
    await send(randomUUID(), { ...data, email: 'dana.quillfeather@example.org' });
    await resetMock();

    for (const skill of [TRIAGE, HUBSPOT, SLACK]) {
      const [newest] = await runsOf(skill);
      expect(newest?.input).toBe('plumbing inquiry from Dana Q. (d***@***)');
    }
  });
});

describe('rows put into the tables directly', () => {
  beforeAll(emptyRunLog);

  it('are none: an empty list', async () => {
    for (const skill of SKILLS) {
      const answer = await fromHub(`?skill=${skill}`);

      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text)).toEqual({ skill, runs: [] });
    }
  });

  it('never publish an arbitrary failure message', async () => {
    await emptyRunLog();
    await insertFailure({
      at: new Date().toISOString(),
      workflow_name: 'Inquiry intake',
      execution_id: '7',
      last_node: 'Sign outbound',
      message: 'duplicate key value violates unique constraint (email)=(dana@example.com)',
    });

    const { text } = await fromHub(`?skill=${ERRORS}`);

    expect(text).toContain('"output":"unhandled error in Sign outbound"');
    expect(text).not.toContain('dana');
    expect(text).not.toContain('duplicate key');
  });

  it('leave out the ones that do not look masked', async () => {
    await emptyRunLog();
    await insertIntakeRuns(
      { masked_email: 'dana@example.com' },
      { masked_name: 'Dana 5550142' },
      { masked_name: 'Kept K.' },
      { masked_name: 'Dana 5550142', channel: 'email' },
      { masked_name: 'Mail M.', channel: 'email' },
    );

    for (const skill of [TRIAGE, HUBSPOT, SLACK]) {
      expect((await runsOf(skill)).map(({ input }) => input).sort()).toEqual([
        'plumbing inquiry from Kept K. (t***@example.com)',
        'plumbing inquiry from Mail M. (t***@example.com)',
      ]);
    }
    expect((await runsOf(EMAIL)).map(({ input }) => input)).toEqual([
      'email inquiry from Mail M. (t***@example.com)',
    ]);
  });

  it('are served up to the newest 50', async () => {
    await emptyRunLog();
    const start = Date.parse('2026-01-01T00:00:00Z');
    // Inserted out of order, so that the order of insertion cannot pass for the order in time.
    await insertIntakeRuns(
      ...Array.from({ length: 60 }, (_, index) => (index * 7) % 60).map((minute) => ({
        at: new Date(start + minute * 60_000).toISOString(),
        duration_ms: minute,
      })),
    );

    const runs = await runsOf(TRIAGE);

    expect(runs.map(({ duration_ms }) => duration_ms)).toEqual(
      Array.from({ length: 50 }, (_, index) => 59 - index),
    );
  });

  it('of email are served up to the newest 50, however many of the form are newer', async () => {
    await emptyRunLog();
    const start = Date.parse('2026-01-01T00:00:00Z');
    await insertIntakeRuns(
      ...Array.from({ length: 120 }, (_, minute) => ({
        at: new Date(start + minute * 60_000).toISOString(),
        duration_ms: minute,
        channel: minute < 60 ? 'email' : 'form',
      })),
    );

    const runs = await runsOf(EMAIL);

    expect(runs.map(({ duration_ms }) => duration_ms)).toEqual(
      Array.from({ length: 50 }, (_, index) => 59 - index),
    );
  });

  it('give their time in UTC whatever offset they were written with', async () => {
    await emptyRunLog();
    await insertIntakeRuns({ at: '2026-03-01T01:30:00.250+05:30' });

    expect((await runsOf(TRIAGE)).map(({ at }) => at)).toEqual(['2026-02-28T20:00:00.250Z']);
  });

  // The sessions of n8n are in UTC, where a statement without the conversion would pass the test
  // above. So the committed statements are also run in a session that is not.
  it.each(['Read intake runs', 'Read email runs', 'Read failures'])(
    'give it in UTC in a session of another zone: %s',
    async (name) => {
      await emptyRunLog();
      const at = '2026-03-01T01:30:00.250+05:30';
      await insertIntakeRuns({ at, channel: 'email' });
      await insertFailure({
        at,
        workflow_name: 'Inquiry intake',
        execution_id: '7',
        last_node: 'Sign outbound',
        message: 'no message',
      });
      const { nodes } = JSON.parse(
        readFileSync(new URL('../../workflows/runs.json', import.meta.url), 'utf8'),
      ) as { nodes: { name: string; parameters: { query?: string } }[] };
      const query = nodes.find((node) => node.name === name)?.parameters.query ?? '';

      const found = JSON.parse(await queryInTimeZone('Asia/Kolkata', query)) as { at: string }[];

      expect(found.map((row) => row.at)).toEqual(['2026-02-28T20:00:00.250Z']);
    },
  );
});

describe('a bad request', () => {
  beforeAll(resetData);

  const tables = async (): Promise<unknown> => [await intakeRuns(), await workflowFailures()];

  it.each([
    '',
    '?skill=',
    '?skill=Slack-integration',
    '?skill=slack%20integration',
    `?skill=${'a'.repeat(65)}`,
    '?skill=slack-integration&skill=slack-integration',
    '?skill[]=x',
    "?skill=x';DROP%20TABLE%20intake_runs;--",
    '?skill=../etc',
  ])('is refused: "%s"', async (query) => {
    const before = await tables();

    const answer = await fromHub(query);

    expect(answer.status).toBe(400);
    expect(answer.text).toBe('{"error":"invalid_skill"}');
    expect(await tables()).toEqual(before);
  });

  it('for a skill that is not served is not found', async () => {
    const answer = await fromHub('?skill=no-such-skill');

    expect(answer.status).toBe(404);
    expect(answer.text).toBe('{"error":"unknown_skill"}');
  });

  it('does not come from other parameters', async () => {
    const plain = await fromHub(`?skill=${SLACK}`);
    const extra = await fromHub(`?skill=${SLACK}&limit=1&table=workflow_failures`);

    expect(extra.status).toBe(200);
    expect(extra.text).toBe(plain.text);
  });
});

const ANSWERS: [number, string, string][] = [
  [200, `?skill=${SLACK}`, 'public, max-age=30'],
  [400, '', 'no-store'],
  [404, '?skill=nope', 'no-store'],
];

function expectHeaders(headers: Headers, cacheControl: string): void {
  expect(headers.get('content-type')).toBe('application/json; charset=utf-8');
  expect(headers.get('cache-control')).toBe(cacheControl);
  expect(headers.getSetCookie()).toEqual([]);
  expect(headers.get('access-control-allow-credentials')).toBeNull();
}

describe('headers', () => {
  it.each(ANSWERS)('of a %s answer', async (status, query, cacheControl) => {
    const answer = await fromHub(query);

    expect(answer.status).toBe(status);
    expectHeaders(answer.headers, cacheControl);
    expect(answer.headers.get('access-control-allow-origin')).toBe(HUB);
    expect(answer.headers.get('vary')).toContain('Origin');
  });

  // n8n names the allowed origin rather than the asking one, so a browser elsewhere is refused.
  it.each(ANSWERS)('never name another origin (%s)', async (status, query) => {
    const answer = await request(query, { headers: { Origin: 'https://evil.example' } });

    expect(answer.status).toBe(status);
    expect(answer.headers.get('access-control-allow-origin')).toBe(HUB);
  });

  it.each([HUB, 'https://evil.example'])('of the preflight from %s', async (origin) => {
    const answer = await request(`?skill=${SLACK}`, {
      method: 'OPTIONS',
      headers: { Origin: origin, 'Access-Control-Request-Method': 'GET' },
    });

    expect(answer.status).toBe(204);
    expect(answer.headers.get('access-control-allow-origin')).toBe(HUB);
    expect(answer.headers.get('access-control-allow-methods')).toBe('OPTIONS, GET');
    expect(answer.headers.get('access-control-max-age')).toBe('300');
    expect(answer.headers.get('vary')).toContain('Origin');
  });
});

describe('another method', () => {
  it.each(['POST', 'PUT', 'DELETE', 'HEAD'])('is not served: %s', async (method) => {
    const answer = await request(`?skill=${SLACK}`, { method });

    expect(answer.status).toBe(404);
    if (method !== 'HEAD') expect(answer.text).toContain(`not registered for ${method} requests`);
  });

  // What n8n answers here is its own affair (an error of its CORS lookup): only that it serves
  // nothing and gives nothing away.
  it.each(['POST', 'PUT', 'DELETE', 'HEAD'])(
    'is refused with an origin too: %s',
    async (method) => {
      const answer = await request(`?skill=${SLACK}`, { method, headers: { Origin: HUB } });

      expect(answer.status).toBeGreaterThanOrEqual(400);
      expect(answer.headers.get('access-control-allow-origin')).toBeNull();
      expect(answer.text).not.toMatch(/n8n@|node_modules|\/(usr|home|app)\/|fixwell[A-Za-z]+\d/);
    },
  );
});

describe('when the database cannot be read', () => {
  async function expectUnavailable(skill: string): Promise<void> {
    const answer = await fromHub(`?skill=${skill}`);

    expect(answer.status).toBe(503);
    expect(answer.text).toBe('{"error":"temporarily_unavailable"}');
    expectHeaders(answer.headers, 'no-store');
    expect(answer.headers.get('access-control-allow-origin')).toBe(HUB);
  }

  it('says so, for the skills of that table only', async () => {
    await renameTable('intake_runs', 'intake_runs_away');
    try {
      for (const skill of [TRIAGE, HUBSPOT, SLACK, EMAIL]) await expectUnavailable(skill);
      await runsOf(ERRORS);
    } finally {
      await renameTable('intake_runs_away', 'intake_runs');
    }
  });

  it('says so for the daily reports alone', async () => {
    await renameTable('daily_reports', 'daily_reports_away');
    try {
      await expectUnavailable(REPORT);
      await runsOf(ERRORS);
      await runsOf(TRIAGE);
    } finally {
      await renameTable('daily_reports_away', 'daily_reports');
    }
  });

  // The query does not start then, and the node hands its input on instead of failing.
  it(
    'says so when the query cannot start',
    async () => {
      try {
        await deleteCredential('fixwellCredAppDb01');
        await expectUnavailable(TRIAGE);
        await expectUnavailable(EMAIL);
        await expectUnavailable(ERRORS);
        await expectUnavailable(REPORT);
      } finally {
        succeeded(await runScript(inject('stack').env, 'scripts/import-credentials.sh'));
      }
    },
    SCRIPT_TIMEOUT_MS,
  );
});

// fetch sends no body with a GET, and anyone else can.
describe('a GET that carries a body', () => {
  const DEEP = '['.repeat(10_000) + ']'.repeat(10_000);
  const MIB_2 = 2 * 1024 * 1024;
  const targets = [
    ['/webhook/runs?skill=slack-integration', RUNS_WORKFLOW_ID],
    ['/webhook/health', HEALTH_WORKFLOW_ID],
  ] as const;

  beforeAll(resetData);
  beforeEach(resetMock);

  /** Sends it, and checks that nothing was stored, recorded or announced because of it. */
  async function sendBody(
    path: string,
    workflowId: string,
    type: string,
    body: string,
  ): Promise<{ status: number; text: string; took: number }> {
    const handlerRuns = await executionCount(ERROR_WORKFLOW_ID);
    const rows = await workflowFailures();
    const latest = await latestExecution(workflowId);
    const started = Date.now();

    const answer = await getWithBody(`${inject('stack').n8nUrl}${path}`, type, body);
    const took = Date.now() - started;

    await sleep(SETTLE_MS);
    await waitForIdle(workflowId);
    expect((await latestExecution(workflowId))?.id).toBe(latest?.id);
    expect(await executionCount(ERROR_WORKFLOW_ID)).toBe(handlerRuns);
    expect(await workflowFailures()).toEqual(rows);
    expect(await alertsSent()).toEqual([]);
    return { ...answer, took };
  }

  async function plain(path: string): Promise<string> {
    return (await fetch(`${inject('stack').n8nUrl}${path}`)).text();
  }

  it.each(targets)('of deeply nested JSON is answered as usual: %s', async (path, id) => {
    const usual = await plain(path);

    const answer = await sendBody(path, id, 'application/json', DEEP);

    expect(answer).toMatchObject({ status: 200, text: usual });
    expect(answer.took).toBeLessThan(5_000);
  });

  it.each(targets)('of 2 MiB of bytes is answered as usual: %s', async (path, id) => {
    const usual = await plain(path);

    const answer = await sendBody(path, id, 'application/octet-stream', 'a'.repeat(MIB_2));

    expect(answer).toMatchObject({ status: 200, text: usual });
  });

  // Over n8n's size limit, which it applies to JSON before any workflow runs.
  it.each(targets)('of 2 MiB of JSON is refused by n8n itself: %s', async (path, id) => {
    const body = JSON.stringify({ a: 'x'.repeat(MIB_2) });

    const answer = await sendBody(path, id, 'application/json', body);

    expect(answer.status).toBe(500);
    expect(answer.text).toContain('There was a problem executing the workflow');
  });
});

describe('its own executions', () => {
  it('are not stored', async () => {
    for (const skill of [...SKILLS, REPORT]) await runsOf(skill);
    await fromHub('');
    await fromHub('?skill=nope');
    await waitForIdle(RUNS_WORKFLOW_ID);

    // A stored one would be listed, whether it had succeeded or failed.
    expect(await latestExecution(RUNS_WORKFLOW_ID)).toBeUndefined();
  });
});
