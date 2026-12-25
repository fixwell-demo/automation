// Reads the executions of a workflow over the REST API the editor uses, as the owner.
//
// The intake workflow keeps only failed executions: one that is running is listed, one that
// succeeds disappears, one that fails stays with status "error". So an execution has ended well
// when nothing is active any more and no new failed one appeared.
import { setTimeout as sleep } from 'node:timers/promises';
import { inject } from 'vitest';

import type {} from '../integration/env.ts';

export const INTAKE_WORKFLOW_ID = 'fixwellIntake0001';
export const ERROR_WORKFLOW_ID = 'fixwellErrors0001';
export const RUNS_WORKFLOW_ID = 'fixwellRuns000001';
export const HEALTH_WORKFLOW_ID = 'fixwellHealth0001';
export const MAILBOX_WORKFLOW_ID = 'fixwellMailbox001';
export const REPORT_WORKFLOW_ID = 'fixwellReport0001';
/** The copy of the nightly report that the tests publish for a while, see report.ts. */
export const REPORT_TEST_WORKFLOW_ID = 'fixwellReportTest1';

const ACTIVE = ['new', 'running', 'waiting'];
// Longer than a pipeline whose every external call is retried.
export const IDLE_TIMEOUT_MS = 60_000;
const POLL_MS = 100;

export interface Execution {
  id: string;
  workflowId: string;
  status: string;
  startedAt: string | null;
  stoppedAt: string | null;
}

let session: Promise<string> | undefined;

// n8n takes five logins a minute for one account, and all test files use the same one.
const LOGIN_WAIT_MS = 70_000;
const LOGIN_POLL_MS = 5_000;

/** One login as the owner. An answer of "too many attempts" is waited out. */
export async function ownerLogin(password = inject('stack').ownerPassword): Promise<Response> {
  const { n8nUrl, ownerEmail } = inject('stack');
  const deadline = Date.now() + LOGIN_WAIT_MS;
  for (;;) {
    const response = await fetch(`${n8nUrl}/rest/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ emailOrLdapLoginId: ownerEmail, password }),
    });
    if (response.status !== 429 || Date.now() >= deadline) return response;
    await response.body?.cancel();
    await sleep(LOGIN_POLL_MS);
  }
}

async function cookieOfNewSession(): Promise<string> {
  const response = await ownerLogin();
  await response.body?.cancel();
  if (response.status !== 200) throw new Error(`owner login: status ${String(response.status)}`);
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ');
}

/** The cookie of the owner. Logs in once per test file. */
export function ownerSession(): Promise<string> {
  session ??= cookieOfNewSession();
  return session;
}

/** The `data` member of the answer. */
async function get(path: string): Promise<unknown> {
  const response = await fetch(`${inject('stack').n8nUrl}${path}`, {
    headers: { cookie: await ownerSession() },
  });
  if (response.status !== 200) throw new Error(`GET ${path}: status ${String(response.status)}`);
  return ((await response.json()) as { data: unknown }).data;
}

async function executions(workflowId: string, status?: string[]): Promise<Execution[]> {
  const filter = JSON.stringify({ workflowId, ...(status === undefined ? {} : { status }) });
  const data = await get(`/rest/executions?filter=${encodeURIComponent(filter)}&limit=50`);
  return (data as { results: Execution[] }).results;
}

/** The newest execution n8n still has: a running or a failed one, never a successful one. */
export async function latestExecution(workflowId: string): Promise<Execution | undefined> {
  const all = await executions(workflowId);
  return all.sort((a, b) => Number(b.id) - Number(a.id))[0];
}

export function activeExecutions(workflowId: string): Promise<Execution[]> {
  return executions(workflowId, ACTIVE);
}

/** The ids of the failed executions of a workflow that are newer than `id`. */
export async function failedSince(workflowId: string, id: number): Promise<string[]> {
  const failed = await executions(workflowId, ['error']);
  return failed.filter((execution) => Number(execution.id) > id).map((execution) => execution.id);
}

/** Resolves once no execution of the workflow is queued or running. */
export async function waitForIdle(workflowId: string): Promise<void> {
  const deadline = Date.now() + IDLE_TIMEOUT_MS;
  while ((await activeExecutions(workflowId)).length > 0) {
    if (Date.now() >= deadline) {
      throw new Error(`${workflowId} still running after ${String(IDLE_TIMEOUT_MS)} ms`);
    }
    await sleep(POLL_MS);
  }
}

/** The error message of a failed execution. */
export async function executionError(id: string): Promise<string> {
  const { data } = (await get(`/rest/executions/${id}`)) as { data: string };
  // The "flatted" format: a table of values in which objects refer to each other by index.
  const table = JSON.parse(data) as unknown[];
  const member = (value: unknown, key: string): unknown => {
    const reference = (value as Record<string, unknown> | undefined)?.[key];
    return table[Number(reference)];
  };
  const message = member(member(member(table[0], 'resultData'), 'error'), 'message');
  if (typeof message !== 'string') throw new Error(`execution ${id} has no error message`);
  return message;
}

/** Leaves every node that uses the credential to fail before it does anything. */
export async function deleteCredential(id: string): Promise<void> {
  const response = await fetch(`${inject('stack').n8nUrl}/rest/credentials/${id}`, {
    method: 'DELETE',
    headers: { cookie: await ownerSession() },
  });
  await response.body?.cancel();
  if (response.status !== 200) {
    throw new Error(`delete of ${id}: status ${String(response.status)}`);
  }
}
