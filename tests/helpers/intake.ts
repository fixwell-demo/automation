// Posts to the inquiry webhook of the test stack, and reads what the mock services received.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { inject } from 'vitest';

import { WEBHOOK_TIMEOUT_MS } from '../integration/env.ts';
import {
  ERROR_WORKFLOW_ID,
  failedSince,
  IDLE_TIMEOUT_MS,
  INTAKE_WORKFLOW_ID,
  latestExecution,
  waitForIdle,
} from './executions.ts';
import { signedHeaders, sign } from './signing.ts';

export interface PostOptions {
  secret?: string;
  timestamp?: number | string;
  /** Sent instead of the computed signature header. */
  signature?: string;
  headers?: Record<string, string>;
  omitHeaders?: string[];
  /** Without it an object with a well-formed id is sent with a new one. */
  keepId?: boolean;
  /** How long to wait for the answer. */
  timeoutMs?: number;
}

export interface Answer {
  status: number;
  json: unknown;
  text: string;
  /** The Retry-After header of the answer. */
  retryAfter: string | null;
}

export interface MockRequest {
  service: string;
  method: string;
  path: string;
  headers: Record<string, string | undefined>;
  body: unknown;
}

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const REQUEST_TIMEOUT_MS = 30_000;

export const inboundSecret = (): string => inject('stack').env['INBOUND_HMAC_SECRET'] ?? '';

/**
 * The stack remembers every accepted id for as long as it runs, so a fixed id from the case table
 * would be answered as a duplicate by the second test that sends it.
 */
export function withFreshId(event: unknown): unknown {
  if (typeof event !== 'object' || event === null || !('id' in event)) return event;
  return typeof event.id === 'string' && UUID.test(event.id)
    ? { ...event, id: randomUUID() }
    : event;
}

/** A string or bytes are sent as they are; anything else as JSON. */
export async function postInquiry(body: unknown, options: PostOptions = {}): Promise<Answer> {
  let raw: string | Uint8Array<ArrayBuffer>;
  if (typeof body === 'string' || body instanceof Uint8Array) {
    raw = body as string | Uint8Array<ArrayBuffer>;
  } else {
    raw = JSON.stringify(options.keepId === true ? body : withFreshId(body));
  }
  const secret = options.secret ?? inboundSecret();
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const headers: Record<string, string> = {
    ...signedHeaders({ secret, event: 'inquiry.created', rawBody: '' }),
    'X-Fixwell-Timestamp': String(timestamp),
    // Bytes cannot be signed here: the caller passes their signature.
    'X-Fixwell-Signature':
      options.signature ?? sign(secret, timestamp, typeof raw === 'string' ? raw : ''),
    ...options.headers,
  };
  for (const name of options.omitHeaders ?? []) Reflect.deleteProperty(headers, name);

  const response = await fetch(`${inject('stack').n8nUrl}/webhook/inquiry`, {
    method: 'POST',
    headers,
    body: raw,
    signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, json, text, retryAfter: response.headers.get('retry-after') };
}

// The workflow calls the services after it has answered, so the functions below first wait until
// no execution is left: otherwise a request could be read too early, or arrive after a reset.
// A failed intake execution is followed by one of the error workflow, which n8n starts some time
// after it has saved the failure: idle workflows do not say that it has run. So for every intake
// execution that failed since the mock was last emptied, its alert is waited for.

/** The newest intake execution listed when the mock was last emptied; unset before the first time. */
let emptiedAt: number | undefined;

async function recorded(service?: string): Promise<MockRequest[]> {
  const query = service === undefined ? '' : `?service=${encodeURIComponent(service)}`;
  const response = await fetch(`${inject('stack').mocksUrl}/__control/requests${query}`);
  return ((await response.json()) as { requests: MockRequest[] }).requests;
}

const isFailureAlert = ({ service, body }: MockRequest): boolean =>
  service === 'slack' && (body as { channel?: unknown } | null)?.channel === '#automation-alerts';

async function waitForAlerts(executionIds: string[]): Promise<void> {
  const deadline = Date.now() + IDLE_TIMEOUT_MS;
  for (;;) {
    const sent = (await recorded('slack'))
      .filter(isFailureAlert)
      .map(({ body }) => JSON.stringify(body));
    const missing = executionIds.filter(
      (id) => !sent.some((alert) => alert.includes(`"Execution: ${id}"`)),
    );
    if (missing.length === 0) return;
    if (Date.now() >= deadline) throw new Error(`no alert for execution ${missing.join(', ')}`);
    await sleep(100);
  }
}

const newestIntake = async (): Promise<number> =>
  Number((await latestExecution(INTAKE_WORKFLOW_ID))?.id ?? 0);

async function waitForWorkflows(): Promise<void> {
  await waitForIdle(INTAKE_WORKFLOW_ID);
  if (emptiedAt !== undefined) {
    try {
      await waitForAlerts(await failedSince(INTAKE_WORKFLOW_ID, emptiedAt));
    } catch (error) {
      // Reported once: every later wait would otherwise be for the same missing alert.
      emptiedAt = await newestIntake();
      throw error;
    }
  }
  await waitForIdle(ERROR_WORKFLOW_ID);
}

/** The alerts that have arrived by now, without waiting for any. */
export async function alertsSent(): Promise<MockRequest[]> {
  return (await recorded('slack')).filter(isFailureAlert);
}

/** For failed intake executions that are not to be announced: no alert is waited for them. */
export async function forgetFailedIntakes(): Promise<void> {
  await waitForIdle(INTAKE_WORKFLOW_ID);
  emptiedAt = await newestIntake();
}

/** What the intake workflow sent: the alerts of the error workflow are left out. */
export async function mockRequests(service?: string): Promise<MockRequest[]> {
  await waitForWorkflows();
  return (await recorded(service)).filter((request) => !isFailureAlert(request));
}

/** The alerts of the error workflow. */
export async function failureAlerts(): Promise<MockRequest[]> {
  await waitForWorkflows();
  return (await recorded('slack')).filter(isFailureAlert);
}

let listening = false;

/**
 * The global setup waits for the health workflow only, and the server can start serving the intake
 * one a little later. Until then it answers 404; afterwards this unsigned request gets a 401.
 */
async function waitForInquiryWebhook(): Promise<void> {
  const deadline = Date.now() + WEBHOOK_TIMEOUT_MS;
  while (!listening) {
    const { status } = await postInquiry('{}', {
      omitHeaders: ['X-Fixwell-Signature'],
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    listening = status !== 404;
    if (!listening) {
      if (Date.now() >= deadline) throw new Error('the inquiry webhook is not served');
      await sleep(500);
    }
  }
}

export async function resetMock(): Promise<void> {
  await waitForInquiryWebhook();
  await waitForWorkflows();
  const response = await fetch(`${inject('stack').mocksUrl}/__control/state`, {
    method: 'DELETE',
  });
  if (response.status !== 204) throw new Error(`mock reset: status ${String(response.status)}`);
  emptiedAt = await newestIntake();
}
