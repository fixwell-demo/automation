// The error workflow: each failed execution is recorded in the application database and announced
// in Slack, with nothing sensitive in either.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import {
  clearFormEvents,
  executionCount,
  renameTable,
  workflowFailures,
  type WorkflowFailure,
} from '../helpers/app-db.ts';
import {
  deleteCredential,
  ERROR_WORKFLOW_ID,
  failedSince,
  INTAKE_WORKFLOW_ID,
  latestExecution,
  ownerSession,
  waitForIdle,
} from '../helpers/executions.ts';
import {
  alertsSent,
  failureAlerts,
  forgetFailedIntakes,
  postInquiry,
  resetMock,
} from '../helpers/intake.ts';
import {
  CLI_TIMEOUT_MS,
  compose,
  runScript,
  SCRIPT_TIMEOUT_MS,
  succeeded,
  waitForHealthWebhook,
  WEBHOOK_TIMEOUT_MS,
} from './env.ts';

interface Inquiry {
  name: string;
  email: string;
  phone: string;
  message: string;
  postcode: string;
}

const SLACK = '/api/chat.postMessage';
const OPS_APP = '/api/webhooks/automation';
const OPS_APP_FAILURE = 'intake completed with failures: ops_app';
const FAILURE_TIMEOUT_MS = 30_000;
// How long a further execution, row or alert is given to show up where none is expected.
const SETTLE_MS = 3_000;

const inquiry = (() => {
  const path = new URL('../fixtures/inquiries/valid-plumbing.json', import.meta.url);
  return JSON.parse(readFileSync(path, 'utf8')) as { id: string; data: Inquiry };
})();

async function program(rule: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${inject('stack').mocksUrl}/__control/rules`, {
    method: 'POST',
    body: JSON.stringify(rule),
  });
  await response.body?.cancel();
  expect(response.status).toBe(201);
}

const opsAppDown = (): Promise<void> =>
  program({ service: 'ops-app', path: OPS_APP, status: 500, body: { message: 'unavailable' } });

const lastExecutionId = async (workflowId: string): Promise<number> =>
  Number((await latestExecution(workflowId))?.id ?? 0);

interface Before {
  row: number;
  handlerRuns: number;
  /** The newest failed execution of the error workflow, 0 without one. */
  handlerFailure: number;
}

async function snapshot(): Promise<Before> {
  return {
    row: (await workflowFailures()).at(-1)?.id ?? 0,
    handlerRuns: await executionCount(ERROR_WORKFLOW_ID),
    handlerFailure: await lastExecutionId(ERROR_WORKFLOW_ID),
  };
}

const rowsSince = async ({ row }: Before): Promise<WorkflowFailure[]> =>
  (await workflowFailures()).filter(({ id }) => id > row);

/** Posts an inquiry that is accepted. */
async function send(): Promise<void> {
  const answer = await postInquiry({ ...inquiry, id: randomUUID() }, { keepId: true });
  expect(answer.status).toBe(202);
}

/** Resolves once `count` executions of the error workflow have ended and no more are to come. */
async function handled(before: Before, count: number): Promise<void> {
  await expect
    .poll(() => executionCount(ERROR_WORKFLOW_ID), { timeout: FAILURE_TIMEOUT_MS })
    .toBe(before.handlerRuns + count);
  await sleep(SETTLE_MS);
  await waitForIdle(ERROR_WORKFLOW_ID);
  expect(await executionCount(ERROR_WORKFLOW_ID)).toBe(before.handlerRuns + count);
}

/** Only failed executions are kept, so a newer one would be a failed one. */
async function expectNoHandlerFailure(before: Before): Promise<void> {
  expect(await lastExecutionId(ERROR_WORKFLOW_ID)).toBe(before.handlerFailure);
}

function alertFor(row: Omit<WorkflowFailure, 'id' | 'at'>): object {
  const plain = (text: string): object => ({ type: 'plain_text', text });
  return {
    channel: '#automation-alerts',
    text: `Workflow failed: ${row.workflow_name}, at ${row.last_node} (execution ${row.execution_id}): ${row.message}`,
    blocks: [
      { type: 'header', text: plain('Workflow failed') },
      {
        type: 'section',
        fields: [
          plain(`Workflow: ${row.workflow_name}`),
          plain(`Last node: ${row.last_node}`),
          plain(`Execution: ${row.execution_id}`),
        ],
      },
      { type: 'section', text: plain(row.message) },
    ],
  };
}

// Inquiries that earlier files sent within the hour would count towards the hourly cap.
beforeAll(() => clearFormEvents());
beforeEach(resetMock);

describe('a failed execution', () => {
  it('is recorded once and announced once, without the details of the inquiry', async () => {
    const before = await snapshot();
    await opsAppDown();

    await send();
    await handled(before, 1);

    const rows = await rowsSince(before);
    expect(rows).toHaveLength(1);
    const [row] = rows as [WorkflowFailure];
    expect(row).toMatchObject({
      workflow_name: 'Inquiry intake',
      last_node: 'Stop with failures',
      message: OPS_APP_FAILURE,
      execution_id: String(await lastExecutionId(INTAKE_WORKFLOW_ID)),
    });

    const alerts = await failureAlerts();
    expect(alerts.map(({ path }) => path)).toEqual([SLACK]);
    const sent = JSON.stringify(alerts[0]?.body);
    const { name, email, phone, message, postcode } = inquiry.data;
    for (const personal of [name, ...name.split(' '), email, phone, message, postcode]) {
      expect(sent).not.toContain(personal);
    }
    expect(sent).not.toContain('stack');
    // A stack frame: a line that starts with "at", as it looks inside a JSON string.
    expect(sent).not.toMatch(/\\n\s*at /);
    expect(alerts[0]?.body).toEqual(alertFor(row));
    await expectNoHandlerFailure(before);
  });

  it('gets its own row and alert each time', async () => {
    const before = await snapshot();
    await opsAppDown();

    await send();
    await send();
    await handled(before, 2);

    const rows = await rowsSince(before);
    expect(rows.map(({ message }) => message)).toEqual([OPS_APP_FAILURE, OPS_APP_FAILURE]);
    const ids = rows.map(({ execution_id }) => execution_id);
    expect(new Set(ids).size).toBe(2);
    const alerts = (await failureAlerts()).map(({ body }) => JSON.stringify(body));
    expect(alerts).toHaveLength(2);
    for (const id of ids) {
      expect(alerts.filter((alert) => alert.includes(`"Execution: ${id}"`))).toHaveLength(1);
    }
  });

  it('is not invented for a run that succeeds', async () => {
    const before = await snapshot();

    await send();
    await waitForIdle(INTAKE_WORKFLOW_ID);
    await sleep(SETTLE_MS);

    expect(await executionCount(ERROR_WORKFLOW_ID)).toBe(before.handlerRuns);
    expect(await rowsSince(before)).toEqual([]);
    expect(await failureAlerts()).toEqual([]);
  });

  // An oversized body fails the webhook trigger itself, before any signature is checked.
  it('is neither recorded nor announced when a caller made the trigger fail', async () => {
    const before = await snapshot();
    const lastIntake = await lastExecutionId(INTAKE_WORKFLOW_ID);
    try {
      const response = await fetch(`${inject('stack').n8nUrl}/webhook/inquiry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: 'a'.repeat(2 * 1024 * 1024),
      });
      await response.body?.cancel();
      expect(response.status).toBe(500);

      // The error workflow does run; n8n keeps the failed execution itself.
      await handled(before, 1);
      expect(await failedSince(INTAKE_WORKFLOW_ID, lastIntake)).toHaveLength(1);
      expect(await rowsSince(before)).toEqual([]);
      expect(await alertsSent()).toEqual([]);
      await expectNoHandlerFailure(before);
    } finally {
      await forgetFailedIntakes();
    }
  });

  it(
    'is handled when a node throws',
    async () => {
      const before = await snapshot();
      try {
        // "Sign outbound" has no error output: without its credential it throws.
        await deleteCredential('fixwellCredHmacOp1');

        await send();
        await handled(before, 1);
      } finally {
        succeeded(await runScript(inject('stack').env, 'scripts/import-credentials.sh'));
      }

      const rows = await rowsSince(before);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        workflow_name: 'Inquiry intake',
        last_node: 'Sign outbound',
      });
      // Not the intake's own form, so what the message quotes is withheld.
      expect(rows[0]?.message).toBe(
        'Credential with ID [redacted] does not exist for type [redacted].',
      );
      expect((await failureAlerts()).map(({ body }) => body)).toEqual([
        alertFor(rows[0] as WorkflowFailure),
      ]);
    },
    SCRIPT_TIMEOUT_MS,
  );
});

describe('the error workflow when something it needs fails', () => {
  it('still records the failure when Slack refuses the alert, after one try', async () => {
    const before = await snapshot();
    await opsAppDown();
    await program({ service: 'slack', path: SLACK, status: 500, body: { ok: false } });
    // Newer rules win: the first call, the alert of the intake itself, is answered well.
    await program({ service: 'slack', path: SLACK, body: { ok: true }, times: 1 });

    await send();
    await handled(before, 1);

    // The intake's own alert was not the one refused, or the intake would have named Slack too.
    expect((await rowsSince(before)).map(({ message }) => message)).toEqual([OPS_APP_FAILURE]);
    expect(await failureAlerts()).toHaveLength(1);
    await expectNoHandlerFailure(before);
  });

  it('still sends the alert when the failure cannot be recorded', async () => {
    const before = await snapshot();
    await opsAppDown();
    await renameTable('workflow_failures', 'workflow_failures_away');
    try {
      await send();
      await handled(before, 1);
    } finally {
      await renameTable('workflow_failures_away', 'workflow_failures');
    }

    expect(await rowsSince(before)).toEqual([]);
    const alerts = await failureAlerts();
    expect(alerts).toHaveLength(1);
    expect(JSON.stringify(alerts[0]?.body)).toContain(OPS_APP_FAILURE);
    await expectNoHandlerFailure(before);
  });
});

// No error text of an upstream service reaches an error message of the intake, so a workflow made
// for this test, and removed by it, fails with a text of its own.
describe('an error message with contact details', () => {
  const ID = 'fixwellTestPii001';

  const node = (name: string, type: string, typeVersion: number, parameters: object): object => ({
    id: randomUUID(),
    name,
    type: `n8n-nodes-base.${type}`,
    typeVersion,
    position: [0, 0],
    parameters,
  });

  const workflow = {
    id: ID,
    name: 'Contact details test',
    nodes: [
      {
        ...node('Webhook', 'webhook', 2, { httpMethod: 'GET', path: ID, options: {} }),
        webhookId: randomUUID(),
      },
      node('Fail', 'stopAndError', 1, {
        errorMessage: 'Could not reach dana.reyes@example.com or +1 555 0142 about the tap',
      }),
    ],
    connections: { Webhook: { main: [[{ node: 'Fail', type: 'main', index: 0 }]] } },
    settings: { errorWorkflow: ERROR_WORKFLOW_ID, executionOrder: 'v1' },
  };

  const inN8n = async (command: string): Promise<string> =>
    succeeded(
      await compose(
        inject('stack').env,
        ['exec', '-T', 'n8n', 'sh', '-c', command],
        CLI_TIMEOUT_MS,
      ),
    );

  /** The workflow round-trip test expects the versioned workflows only. */
  async function remove(): Promise<void> {
    const call = async (method: string, path: string): Promise<number> => {
      const response = await fetch(`${inject('stack').n8nUrl}/rest/workflows/${ID}${path}`, {
        method,
        headers: { cookie: await ownerSession() },
      });
      await response.body?.cancel();
      return response.status;
    };
    await inN8n(`n8n unpublish:workflow --id=${ID}; rm -f /tmp/${ID}.json`);
    expect(await call('POST', '/archive')).toBe(200);
    // n8n applies the unpublish some seconds later and answers 409 until it has.
    await expect
      .poll(() => call('DELETE', ''), { timeout: WEBHOOK_TIMEOUT_MS, interval: 1_000 })
      .toBe(200);
  }

  it(
    'has them redacted in the row and in the alert',
    async () => {
      const before = await snapshot();
      // Base64, so that the file arrives as it is whatever the shell would make of it.
      const file = Buffer.from(JSON.stringify(workflow)).toString('base64');
      await inN8n(
        `echo ${file} | base64 -d > /tmp/${ID}.json && n8n import:workflow --input=/tmp/${ID}.json`,
      );
      try {
        await inN8n(`n8n publish:workflow --id=${ID}`);
        // Served some seconds after the publish. The first answer that is not 404 is the one run.
        await expect
          .poll(async () => (await fetch(`${inject('stack').n8nUrl}/webhook/${ID}`)).status, {
            timeout: WEBHOOK_TIMEOUT_MS,
            interval: 1_000,
          })
          .not.toBe(404);
        await handled(before, 1);
      } finally {
        await remove();
      }

      const message = 'Could not reach [redacted] or [redacted] about the tap';
      const rows = await rowsSince(before);
      expect(rows.map((row) => row.message)).toEqual([message]);
      expect(rows[0]).toMatchObject({ workflow_name: workflow.name, last_node: 'Fail' });
      expect((await failureAlerts()).map(({ body }) => body)).toEqual([
        alertFor(rows[0] as WorkflowFailure),
      ]);
    },
    2 * WEBHOOK_TIMEOUT_MS + 4 * CLI_TIMEOUT_MS,
  );
});

// Last in the file: it takes the task runner away.
describe('without the task runner', () => {
  const runners = async (action: 'stop' | 'start'): Promise<void> => {
    succeeded(await compose(inject('stack').env, [action, 'runners'], CLI_TIMEOUT_MS));
  };

  /** The health webhook answers from a Code node. */
  const codeRuns = (): Promise<void> => waitForHealthWebhook(inject('stack').n8nUrl);

  it(
    'still records and announces the failure, without its message',
    async () => {
      const before = await snapshot();
      try {
        await runners('stop');

        const answer = await postInquiry({ ...inquiry, id: randomUUID() }, { keepId: true });
        // The first Code node runs before any answer of the workflow, so n8n answers itself.
        expect(answer.status).toBe(500);
        expect(answer.json).toEqual({ message: 'Error in workflow' });

        // The run log answers for itself, and its request adds no row and no alert below.
        const started = Date.now();
        const runs = await fetch(
          `${inject('stack').n8nUrl}/webhook/runs?skill=n8n-ai-inquiry-triage`,
          { signal: AbortSignal.timeout(30_000) },
        );
        expect(runs.status).toBe(503);
        expect(await runs.text()).toBe('{"error":"temporarily_unavailable"}');
        expect(Date.now() - started).toBeLessThan(25_000);

        await handled(before, 1);
      } finally {
        await runners('start');
        await codeRuns();
      }

      const rows = await rowsSince(before);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        workflow_name: 'Inquiry intake',
        execution_id: String(await lastExecutionId(INTAKE_WORKFLOW_ID)),
        last_node: 'Read request',
        message: 'error details unavailable',
      });
      expect((await failureAlerts()).map(({ body }) => body)).toEqual([
        alertFor(rows[0] as WorkflowFailure),
      ]);
      await expectNoHandlerFailure(before);
    },
    2 * CLI_TIMEOUT_MS + 2 * WEBHOOK_TIMEOUT_MS,
  );
});
