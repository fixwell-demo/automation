// The nightly report: what it sends to Google (the mock server stands in), what it records, and
// what is left of it when it fails. The committed workflow runs at 23:50 UTC, which no test waits
// for, so a copy that fires every 10 seconds is published for this file (helpers/report.ts).
//
// The committed one is published in the test stack too. It cannot interfere: a day is reported by
// whoever claims it, and the day is claimed here but for the moments in which a test gives it back.
// Those moments are kept away from 23:50.
import { createVerify } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';

import {
  claimDay,
  dailyReports,
  deleteDailyReport,
  emptyRunLog,
  failedExecutionsSince,
  insertFailure,
  insertIntakeRuns,
  newestExecutionId,
  removeSetting,
  storedExecutionData,
  workflowFailures,
  type DailyReport,
} from '../helpers/app-db.ts';
import { ERROR_WORKFLOW_ID, REPORT_TEST_WORKFLOW_ID, waitForIdle } from '../helpers/executions.ts';
import { alertsSent, resetMock, type MockRequest } from '../helpers/intake.ts';
import {
  activeWorkflows,
  FIRING_INTERVAL_SECONDS,
  nextFiring,
  startTestCopy,
  stopTestCopy,
  TEST_COPY_NAME,
} from '../helpers/report.ts';
import { validator } from '../helpers/schema.ts';
import { WEBHOOK_TIMEOUT_MS } from './env.ts';

const TOKEN = 'mock-access-token';
const WAIT = { timeout: 30_000, interval: 500 };
// Publishing, a firing and the CLI calls around them.
const HOOK_TIMEOUT_MS = 180_000;
// Two firings and what they are waited with.
const TEST_TIMEOUT_MS = 90_000;

const { env, googlePublicKey, mocksUrl, n8nUrl } = inject('stack');
const sheetId = env['GOOGLE_SHEET_ID'] ?? '';
const email = env['GOOGLE_SERVICE_ACCOUNT_EMAIL'] ?? '';

const validate = validator(new URL('../../contracts/runs.schema.json', import.meta.url).pathname);

const today = (): string => new Date().toISOString().slice(0, 10);

const reportOfToday = async (): Promise<DailyReport | undefined> =>
  (await dailyReports()).find(({ day }) => day === today());

async function requestsTo(service: 'google-oauth' | 'google-sheets'): Promise<MockRequest[]> {
  const response = await fetch(`${mocksUrl}/__control/requests?service=${service}`);
  return ((await response.json()) as { requests: (MockRequest & { query: object })[] }).requests;
}

async function program(rule: object): Promise<void> {
  const response = await fetch(`${mocksUrl}/__control/rules`, {
    method: 'POST',
    body: JSON.stringify(rule),
  });
  expect(response.status).toBe(201);
}

/** Lets the next firing report today. Held back around the time of the committed workflow. */
async function giveTheDayBack(): Promise<void> {
  const now = new Date();
  const nightly = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23, 50);
  const until = nightly - now.getTime();
  if (until < 2 * FIRING_INTERVAL_SECONDS * 1_000 && until > -5_000) await sleep(until + 5_000);
  await deleteDailyReport();
}

/** The runs the public log serves for a skill; the report's by default. */
async function publicRuns(
  skill = 'google-workspace-apis',
): Promise<{ input: string; output: string; result: string }[]> {
  const response = await fetch(`${n8nUrl}/webhook/runs?skill=${skill}`);
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    runs: { input: string; output: string; result: string }[];
  };
  expect(validate(body)).toEqual({ valid: true, errors: [] });
  return body.runs;
}

const assertionOf = (request: MockRequest | undefined): string =>
  new URLSearchParams(String(request?.body)).get('assertion') ?? '';

const decoded = (part = ''): unknown => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

/** The row of a day, as the sheet gets it. */
const appended = (...figures: number[]): object => ({ values: [[today(), ...figures]] });

afterAll(async () => {
  await emptyRunLog();
  await deleteDailyReport();
  await resetMock();
});

describe('with the test copy published', () => {
  beforeAll(async () => {
    const deadline = Date.now() + WEBHOOK_TIMEOUT_MS;
    while ((await fetch(`${n8nUrl}/webhook/runs`)).status !== 400) {
      if (Date.now() >= deadline) throw new Error('the runs webhook is not served');
      await sleep(500);
    }
    // Claimed before the copy exists: it reports nothing until a test gives the day back.
    await deleteDailyReport();
    await claimDay();
    await startTestCopy();
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await stopTestCopy().catch((error: unknown) => {
      throw new Error('the test copy could not be removed and may still fire in the test stack', {
        cause: error,
      });
    });
  }, HOOK_TIMEOUT_MS);

  it('leaves a day that is still being reported out of the public log', async () => {
    const inputs = (await publicRuns()).map(({ input }) => input);

    expect(inputs.filter((input) => input.includes(today()))).toEqual([]);
  });

  describe('a day with inquiries', () => {
    let tokenRequests: MockRequest[];
    let appends: MockRequest[];

    beforeAll(async () => {
      await emptyRunLog();
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1_000).toISOString();
      // Twelve of today, so that the ten figures all differ, and one that must not count.
      await insertIntakeRuns(
        ...Array.from({ length: 12 }, (_, index) => ({
          channel: index < 8 ? 'form' : 'email',
          urgency: index < 1 ? 'emergency' : index < 6 ? 'soon' : 'routine',
          classification_source: index < 2 ? 'fallback' : 'model',
          result: index < 3 ? 'error' : 'ok',
          // The average is 250.5, which is rounded up.
          duration_ms: index < 6 ? 250 : 251,
        })),
        { at: yesterday, duration_ms: 90_000 },
      );
      const failure = {
        workflow_name: 'Inquiry intake',
        execution_id: '1',
        last_node: 'Stop with failures',
        message: 'no message',
      };
      for (const at of [...Array<string>(7).fill(new Date().toISOString()), yesterday]) {
        await insertFailure({ ...failure, at });
      }
      await resetMock();
      await giveTheDayBack();
      await nextFiring();
      tokenRequests = await requestsTo('google-oauth');
      appends = await requestsTo('google-sheets');
    }, TEST_TIMEOUT_MS);

    it('asks for a token with an assertion signed by the service account', () => {
      expect(tokenRequests).toHaveLength(1);
      expect(tokenRequests[0]).toMatchObject({ method: 'POST', path: '/token', query: {} });
      expect(tokenRequests[0]?.headers['content-type']).toBe('application/x-www-form-urlencoded');
      const form = new URLSearchParams(String(tokenRequests[0]?.body));
      expect([...form.keys()]).toEqual(['grant_type', 'assertion']);
      expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');

      const [header, payload, signature = ''] = assertionOf(tokenRequests[0]).split('.');
      expect(decoded(header)).toEqual({ alg: 'RS256', typ: 'JWT' });
      expect(
        createVerify('RSA-SHA256')
          .update(`${header ?? ''}.${payload ?? ''}`)
          .verify(googlePublicKey, signature, 'base64url'),
      ).toBe(true);
      const claims = decoded(payload) as { iat: number; exp: number };
      expect(claims).toEqual({
        iss: email,
        scope: 'https://www.googleapis.com/auth/spreadsheets',
        aud: 'https://oauth2.googleapis.com/token',
        iat: claims.iat,
        exp: claims.iat + 300,
      });
      expect(Math.abs(claims.iat - Date.now() / 1_000)).toBeLessThan(60);
    });

    // The mock answers every POST to this service alike: the request is what has to be right.
    it('appends one row of the eleven values to the sheet', () => {
      expect(appends).toHaveLength(1);
      expect(appends[0]).toMatchObject({
        method: 'POST',
        path: `/v4/spreadsheets/${sheetId}/values/Daily!A%3AK:append`,
      });
      expect((appends[0] as MockRequest & { query: object }).query).toEqual({
        valueInputOption: 'RAW',
        insertDataOption: 'INSERT_ROWS',
      });
      expect(appends[0]?.headers['authorization']).toBe(`Bearer ${TOKEN}`);
      expect(appends[0]?.headers['content-type']).toContain('application/json');
      expect(appends[0]?.body).toEqual(appended(12, 8, 4, 1, 5, 6, 2, 3, 7, 251));
    });

    it('marks the day as reported, and says so in the public log', async () => {
      const report = await reportOfToday();
      expect(report).toMatchObject({ result: 'ok', failed_step: '', inquiries: 12 });
      expect(report?.duration_ms).toBeGreaterThanOrEqual(0);
      expect(report?.duration_ms).toBeLessThan(30_000);

      expect((await publicRuns())[0]).toMatchObject({
        input: `report for ${today()}: 12 inquiries`,
        output: 'row appended to the sheet',
        result: 'ok',
      });
      expect(await alertsSent()).toEqual([]);
    });

    it(
      'sends nothing more when it fires again the same day',
      async () => {
        // n8n's database gets a row for every firing: a newer id is the sign of one.
        let newest = await newestExecutionId(REPORT_TEST_WORKFLOW_ID);
        let firings = 0;
        await expect
          .poll(
            async () => {
              const id = await newestExecutionId(REPORT_TEST_WORKFLOW_ID);
              if (id > newest) {
                newest = id;
                firings += 1;
              }
              return firings;
            },
            { timeout: 45_000, interval: 1_000 },
          )
          .toBeGreaterThanOrEqual(2);
        await waitForIdle(REPORT_TEST_WORKFLOW_ID);

        expect(await requestsTo('google-oauth')).toHaveLength(1);
        expect(await requestsTo('google-sheets')).toHaveLength(1);
      },
      TEST_TIMEOUT_MS,
    );
  });

  it(
    'reports zeros for a day without inquiries',
    async () => {
      await emptyRunLog();
      await resetMock();
      await giveTheDayBack();
      await nextFiring();

      expect((await requestsTo('google-sheets')).map(({ body }) => body)).toEqual([
        appended(0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
      ]);
      expect(await reportOfToday()).toMatchObject({ result: 'ok', inquiries: 0 });
    },
    TEST_TIMEOUT_MS,
  );

  interface Failure {
    name: string;
    step: 'token' | 'append' | 'database';
    rule?: object;
    /** Requests to the token service and to the sheet. */
    sent: [number, number];
  }

  const failures: Failure[] = [
    {
      name: 'the token is refused',
      step: 'token',
      rule: {
        service: 'google-oauth',
        path: '/token',
        status: 400,
        body: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' },
      },
      sent: [1, 0],
    },
    {
      name: 'the answer holds no token',
      step: 'token',
      rule: { service: 'google-oauth', path: '/token', body: { token_type: 'Bearer' } },
      sent: [1, 0],
    },
    {
      name: 'the sheet refuses the row',
      step: 'append',
      rule: {
        service: 'google-sheets',
        status: 403,
        body: {
          error: {
            code: 403,
            message: 'The caller does not have permission',
            status: 'PERMISSION_DENIED',
          },
        },
      },
      sent: [1, 1],
    },
    {
      name: 'the answer of the sheet names no appended row',
      step: 'append',
      rule: { service: 'google-sheets', body: { spreadsheetId: 'mock-spreadsheet-id' } },
      sent: [1, 1],
    },
    {
      name: 'the token call is answered with a redirect',
      step: 'token',
      rule: {
        service: 'google-oauth',
        path: '/token',
        status: 307,
        headers: { location: 'http://egress:8080/google-oauth/elsewhere' },
      },
      // One request: the assertion is not sent on.
      sent: [1, 0],
    },
    { name: 'a setting is missing', step: 'database', sent: [0, 0] },
  ];

  it.each(failures)(
    'marks the day failed and raises one alert when $name',
    async ({ step, rule, sent }) => {
      await emptyRunLog();
      await resetMock();
      if (rule !== undefined) await program(rule);
      const restore = step === 'database' ? await removeSetting('google_sheet_id') : undefined;
      try {
        await giveTheDayBack();
        await nextFiring();
      } finally {
        await restore?.();
      }
      // The error workflow runs after the failed execution.
      await vi.waitFor(async () => {
        expect(await alertsSent()).toHaveLength(1);
      }, WAIT);
      await waitForIdle(ERROR_WORKFLOW_ID);

      const message = `nightly report failed: ${step}`;
      expect(await reportOfToday()).toMatchObject({
        result: 'error',
        failed_step: step,
        inquiries: null,
      });
      const recorded = await workflowFailures();
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        workflow_name: TEST_COPY_NAME,
        last_node: `Stop: ${step}`,
        message,
      });
      const alerts = await alertsSent();
      expect(alerts).toHaveLength(1);
      expect(JSON.stringify(alerts[0]?.body)).toContain(TEST_COPY_NAME);
      expect(JSON.stringify(alerts[0]?.body)).toContain(message);

      const tokenRequests = await requestsTo('google-oauth');
      expect([tokenRequests.length, (await requestsTo('google-sheets')).length]).toEqual(sent);
      expect((await publicRuns())[0]).toMatchObject({
        input: `report for ${today()}`,
        output: `failed at ${step}`,
        result: 'error',
      });

      const failureRuns = await publicRuns('workflow-error-handling');
      expect(failureRuns.map(({ output }) => output)).toEqual([message]);

      // Without stored data there would be nothing to look through. n8n's sweep can have just
      // removed it: the next firing stores a row again.
      const stored = await vi.waitFor(async () => {
        const data = [
          await storedExecutionData(REPORT_TEST_WORKFLOW_ID),
          await storedExecutionData(ERROR_WORKFLOW_ID),
        ].join(' ');
        expect(data).toContain('Every night');
        return data;
      }, WAIT);
      const announced = JSON.stringify([recorded, alerts, await publicRuns(), failureRuns]);
      const assertion = assertionOf(tokenRequests[0]);
      if (sent[0] > 0) expect(assertion).toMatch(/^eyJ/);
      // The header of the assertion, which it shares with any other one of this service account.
      for (const value of [TOKEN, sheetId, ...(sent[0] > 0 ? [assertion.slice(0, 30)] : [])]) {
        expect(stored).not.toContain(value);
        expect(announced).not.toContain(value);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'ends quietly when the day is given back while it is being reported',
    async () => {
      await emptyRunLog();
      await resetMock();
      const before = await newestExecutionId(REPORT_TEST_WORKFLOW_ID);
      await program({
        service: 'google-oauth',
        path: '/token',
        delayMs: 4_000,
        times: 1,
        body: { access_token: TOKEN, token_type: 'Bearer', expires_in: 3600 },
      });
      await giveTheDayBack();
      await expect
        .poll(async () => (await requestsTo('google-oauth')).length, WAIT)
        .toBeGreaterThan(0);
      // As a reset would: the statement that marks the day then matches no row.
      await deleteDailyReport();
      await expect
        .poll(async () => (await requestsTo('google-sheets')).length, WAIT)
        .toBeGreaterThan(0);
      // The next firing finds the day unclaimed, and reports it again.
      await nextFiring();
      await waitForIdle(REPORT_TEST_WORKFLOW_ID);
      await waitForIdle(ERROR_WORKFLOW_ID);

      expect(await requestsTo('google-sheets')).toHaveLength(2);
      expect(await failedExecutionsSince(REPORT_TEST_WORKFLOW_ID, before)).toBe(0);
      expect(await workflowFailures()).toEqual([]);
      expect(await alertsSent()).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );
});

describe('once the test copy is removed', () => {
  it(
    'nothing fires any more',
    async () => {
      await resetMock();
      await giveTheDayBack();
      await sleep((FIRING_INTERVAL_SECONDS + 3) * 1_000);

      expect(await reportOfToday()).toBeUndefined();
      expect(await requestsTo('google-oauth')).toEqual([]);
      expect(await activeWorkflows()).not.toContain(REPORT_TEST_WORKFLOW_ID);
    },
    TEST_TIMEOUT_MS,
  );
});
