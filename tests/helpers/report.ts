// A copy of the nightly report that fires every few seconds, published in the test stack for as
// long as a test file needs it. The committed workflow runs once a night, which no test waits for.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { inject } from 'vitest';

import { normalizeWorkflow, serializeWorkflow } from '../../scripts/lib/workflow-files.ts';
import { CLI_TIMEOUT_MS, compose, succeeded } from '../integration/env.ts';
import { dailyReports } from './app-db.ts';
import { ownerSession, REPORT_TEST_WORKFLOW_ID, waitForIdle } from './executions.ts';

const WORKFLOW_FILE = new URL('../../workflows/nightly-report.json', import.meta.url);

export const TEST_COPY_NAME = 'Nightly report (test copy)';
export const FIRING_INTERVAL_SECONDS = 10;
const FIRING_TIMEOUT_MS = 30_000;
// The first firing also waits for the server to apply the publish, 11 to 13 seconds.
const FIRST_FIRING_TIMEOUT_MS = 60_000;
const POLL_MS = 500;
const COPY_PATH = '/tmp/nightly-report-test.json';

/** The text of the committed workflow with another id, name and schedule. */
export function testCopyOf(text: string): string {
  const workflow = normalizeWorkflow(JSON.parse(text) as unknown);
  const nodes = workflow.nodes as { type: string; parameters: object }[];
  return serializeWorkflow({
    ...workflow,
    id: REPORT_TEST_WORKFLOW_ID,
    name: TEST_COPY_NAME,
    nodes: nodes.map((node) =>
      node.type === 'n8n-nodes-base.scheduleTrigger'
        ? {
            ...node,
            parameters: {
              rule: {
                interval: [{ field: 'seconds', secondsInterval: FIRING_INTERVAL_SECONDS }],
              },
            },
          }
        : node,
    ),
  });
}

async function inN8n(...command: string[]): Promise<string> {
  return succeeded(
    await compose(inject('stack').env, ['exec', '-T', 'n8n', ...command], CLI_TIMEOUT_MS),
  );
}

let firstFiringDeadline = 0;

/**
 * Imports and publishes the copy. The CLI's list of active workflows reads the database, which the
 * publish has already changed: the running server applies it 11 to 13 seconds later, and so this
 * resolves before the copy can fire. nextFiring() allows for it.
 */
export async function startTestCopy(): Promise<void> {
  const copy = Buffer.from(testCopyOf(readFileSync(WORKFLOW_FILE, 'utf8'))).toString('base64');
  await inN8n('sh', '-c', `printf %s ${copy} | base64 -d > ${COPY_PATH}`);
  await inN8n('n8n', 'import:workflow', `--input=${COPY_PATH}`);
  await inN8n('rm', COPY_PATH);
  await inN8n('n8n', 'publish:workflow', `--id=${REPORT_TEST_WORKFLOW_ID}`);
  const deadline = Date.now() + FIRING_TIMEOUT_MS;
  while (!(await activeWorkflows()).includes(REPORT_TEST_WORKFLOW_ID)) {
    if (Date.now() >= deadline) throw new Error('the test copy is not active');
    await sleep(POLL_MS);
  }
  firstFiringDeadline = Date.now() + FIRST_FIRING_TIMEOUT_MS;
}

async function owner(path: string, method = 'POST'): Promise<void> {
  const response = await fetch(`${inject('stack').n8nUrl}/rest/workflows/${path}`, {
    method,
    headers: { cookie: await ownerSession() },
  });
  await response.body?.cancel();
  if (response.status !== 200) {
    throw new Error(`${method} ${path}: status ${String(response.status)}`);
  }
}

/**
 * Deactivates and deletes the copy, through the running server, so that its schedule is gone when
 * this resolves (the CLI's unpublish is applied some seconds later). n8n deletes only a workflow
 * that is archived. Every step is attempted; the first failure is thrown.
 */
export async function stopTestCopy(): Promise<void> {
  const failures: unknown[] = [];
  for (const step of [
    () => owner(`${REPORT_TEST_WORKFLOW_ID}/deactivate`),
    () => waitForIdle(REPORT_TEST_WORKFLOW_ID),
    () => owner(`${REPORT_TEST_WORKFLOW_ID}/archive`),
    () => owner(REPORT_TEST_WORKFLOW_ID, 'DELETE'),
  ]) {
    await step().catch((error: unknown) => failures.push(error));
  }
  if (failures.length > 0) throw failures[0];
}

export async function activeWorkflows(): Promise<string[]> {
  return (await inN8n('n8n', 'list:workflow', '--active=true', '--onlyId')).split('\n');
}

/**
 * Waits for what the next firing does with today's day when nothing claims it: the row is there and
 * no longer pending. Call it after giving the day back.
 */
export async function nextFiring(): Promise<void> {
  const today = new Date().toISOString().slice(0, 10);
  const started = Date.now();
  const deadline = Math.max(started + FIRING_TIMEOUT_MS, firstFiringDeadline);
  for (;;) {
    const row = (await dailyReports()).find(({ day }) => day === today);
    if (row !== undefined && row.result !== 'pending') return;
    if (Date.now() >= deadline) {
      throw new Error(`no report after ${String(Date.now() - started)} ms`);
    }
    await sleep(POLL_MS);
  }
}
