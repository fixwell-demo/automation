// Posts to the inquiry webhook of the test stack, and reads what the mock services received.
import { randomUUID } from 'node:crypto';
import { inject } from 'vitest';

import type {} from '../integration/env.ts';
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
}

export interface MockRequest {
  service: string;
  method: string;
  path: string;
  body: unknown;
}

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const REQUEST_TIMEOUT_MS = 30_000;

export const inboundSecret = (): string => inject('stack').env['INBOUND_HMAC_SECRET'] ?? '';

/**
 * n8n remembers every accepted id for the life of the stack, so a fixed id from the case table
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
  return { status: response.status, json, text };
}

export async function mockRequests(service?: string): Promise<MockRequest[]> {
  const query = service === undefined ? '' : `?service=${encodeURIComponent(service)}`;
  const response = await fetch(`${inject('stack').mocksUrl}/__control/requests${query}`);
  return ((await response.json()) as { requests: MockRequest[] }).requests;
}

export async function resetMock(): Promise<void> {
  const response = await fetch(`${inject('stack').mocksUrl}/__control/state`, {
    method: 'DELETE',
  });
  if (response.status !== 204) throw new Error(`mock reset: status ${String(response.status)}`);
}
