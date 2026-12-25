import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createMockApp } from '../../mocks/src/app.ts';
import { defaultRules } from '../../mocks/src/defaults.ts';

interface RecordedRequest {
  id: string;
  at: string;
  service: string;
  method: string;
  path: string;
  query: Record<string, string | string[]>;
  headers: Record<string, string>;
  body: unknown;
}

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return `http://127.0.0.1:${String(address.port)}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  server.close();
  await once(server, 'close');
}

describe('the bound on recorded requests', () => {
  it('keeps the newest requests and drops the oldest first', async () => {
    const server = createMockApp({ maxRequests: 2 });
    const base = await listen(server);
    try {
      for (const path of ['one', 'two', 'three']) await fetch(`${base}/slack/${path}`);

      const res = await fetch(`${base}/__control/requests`);
      const { requests } = (await res.json()) as { requests: RecordedRequest[] };

      expect(requests.map((request) => request.path)).toEqual(['/two', '/three']);
    } finally {
      await close(server);
    }
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses %s as a bound', (maxRequests) => {
    expect(() => createMockApp({ maxRequests })).toThrow('maxRequests');
  });
});

describe('mock server', () => {
  let server: Server;
  let base: string;

  const addRule = (rule: unknown): Promise<Response> =>
    fetch(`${base}/__control/rules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(rule),
    });

  const recorded = async (filter = ''): Promise<RecordedRequest[]> => {
    const res = await fetch(`${base}/__control/requests${filter}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { requests: RecordedRequest[] }).requests;
  };

  beforeAll(async () => {
    server = createMockApp();
    base = await listen(server);
  });

  afterAll(async () => {
    await close(server);
  });

  beforeEach(async () => {
    await fetch(`${base}/__control/state`, { method: 'DELETE' });
  });

  it('records method, path, query, headers and JSON body', async () => {
    await fetch(`${base}/hubspot/crm/v3/objects/contacts?limit=1&tag=a&tag=b`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer test-value' },
      body: JSON.stringify({ email: 'ada@example.com' }),
    });

    const [request, ...rest] = await recorded();

    expect(rest).toEqual([]);
    expect(request).toMatchObject({
      service: 'hubspot',
      method: 'POST',
      path: '/crm/v3/objects/contacts',
      query: { limit: '1', tag: ['a', 'b'] },
      headers: { authorization: 'Bearer test-value', 'content-type': 'application/json' },
      body: { email: 'ada@example.com' },
    });
    expect(request?.id).toEqual(expect.any(String));
    expect(new Date(request?.at ?? '').toISOString()).toBe(request?.at);
  });

  it('records a non-JSON body as a string', async () => {
    await fetch(`${base}/slack/hook`, { method: 'POST', body: 'plain text' });
    await fetch(`${base}/slack/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    await fetch(`${base}/slack/hook`);

    expect((await recorded()).map((r) => r.body)).toEqual(['plain text', '{not json', null]);
  });

  it('answers 200 {"ok":true} by default', async () => {
    const res = await fetch(`${base}/google/sheets`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('applies a rule with times: 1 once, then returns the default', async () => {
    const created = await addRule({
      service: 'llm',
      method: 'POST',
      path: '/v1/messages',
      status: 503,
      headers: { 'retry-after': '1' },
      body: { error: 'overloaded' },
      times: 1,
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ id: expect.any(String) as string });

    const call = (): Promise<Response> => fetch(`${base}/llm/v1/messages`, { method: 'POST' });
    const first = await call();
    const second = await call();

    expect(first.status).toBe(503);
    expect(first.headers.get('retry-after')).toBe('1');
    expect(await first.json()).toEqual({ error: 'overloaded' });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true });
  });

  it('applies a rule with times: 2 to exactly two requests', async () => {
    await addRule({ service: 'slack', status: 503, times: 2 });

    const statuses: number[] = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await fetch(`${base}/slack/x`)).status);

    expect(statuses).toEqual([503, 503, 200]);
  });

  it('records a bare /<service> with path /', async () => {
    await fetch(`${base}/slack`);

    expect(await recorded()).toMatchObject([{ service: 'slack', path: '/' }]);
  });

  it('sends a string body raw when the rule sets a non-JSON content type', async () => {
    await addRule({ service: 'slack', headers: { 'content-type': 'text/plain' }, body: 'ok' });

    const res = await fetch(`${base}/slack/x`);

    expect(res.headers.get('content-type')).toBe('text/plain');
    expect(await res.text()).toBe('ok');
  });

  it.each([
    ['no content type', {}],
    ['a JSON content type', { 'content-type': 'application/problem+json' }],
  ])('JSON-encodes a string body with %s', async (_name, headers) => {
    await addRule({ service: 'slack', headers, body: 'ok' });

    expect(await (await fetch(`${base}/slack/x`)).text()).toBe('"ok"');
  });

  it('only matches a rule on its service, method and exact path', async () => {
    await addRule({ service: 'slack', method: 'POST', path: '/a', status: 500 });

    expect((await fetch(`${base}/hubspot/a`, { method: 'POST' })).status).toBe(200);
    expect((await fetch(`${base}/slack/a`)).status).toBe(200);
    expect((await fetch(`${base}/slack/a/b`, { method: 'POST' })).status).toBe(200);
    expect((await fetch(`${base}/slack/a`, { method: 'POST' })).status).toBe(500);
  });

  it('matches a rule with bodyContains only on a body that holds the text', async () => {
    await addRule({ service: 'slack', bodyContains: 'quill@example.com', status: 503 });

    const post = async (body: string): Promise<number> => {
      const response = await fetch(`${base}/slack/x`, { method: 'POST', body });
      await response.body?.cancel();
      return response.status;
    };

    expect(await post('{"email":"dana@example.com"}')).toBe(200);
    expect(await post('{"email":"quill@example.com"}')).toBe(503);
  });

  it('lets the newest matching rule win', async () => {
    await addRule({ service: 'slack', status: 500 });
    await addRule({ service: 'slack', status: 429 });

    expect((await fetch(`${base}/slack/anything`)).status).toBe(429);
  });

  it('delays the response by delayMs', async () => {
    await addRule({ service: 'google', delayMs: 150 });

    const started = performance.now();
    const res = await fetch(`${base}/google/slow`);

    expect(res.status).toBe(200);
    expect(performance.now() - started).toBeGreaterThanOrEqual(140);
  });

  it('filters recorded requests by service, in arrival order', async () => {
    await fetch(`${base}/slack/1`);
    await fetch(`${base}/hubspot/2`);
    await fetch(`${base}/slack/3`);

    expect((await recorded('?service=slack')).map((r) => r.path)).toEqual(['/1', '/3']);
    expect((await recorded()).map((r) => r.path)).toEqual(['/1', '/2', '/3']);
  });

  it('clears requests and rules on DELETE /__control/state', async () => {
    await addRule({ service: 'slack', status: 500 });
    await fetch(`${base}/slack/x`);

    const res = await fetch(`${base}/__control/state`, { method: 'DELETE' });

    expect(res.status).toBe(204);
    expect(await recorded()).toEqual([]);
    expect((await fetch(`${base}/slack/x`)).status).toBe(200);
  });

  it.each([
    ['missing service', {}],
    ['reserved service', { service: '__control' }],
    ['bad method', { service: 'slack', method: 5 }],
    ['relative path', { service: 'slack', path: 'x' }],
    ['bad status', { service: 'slack', status: 99 }],
    ['bad header value', { service: 'slack', headers: { 'x-a': 'a\r\nb' } }],
    ['bad header name', { service: 'slack', headers: { 'a b': 'c' } }],
    ['negative delay', { service: 'slack', delayMs: -1 }],
    ['huge delay', { service: 'slack', delayMs: 2 ** 31 }],
    ['zero times', { service: 'slack', times: 0 }],
    ['fractional times', { service: 'slack', times: 1.5 }],
    ['unknown field', { service: 'slack', stauts: 500 }],
    ['not an object', [1]],
    ['null', null],
  ])('rejects an invalid rule: %s', async (_name, rule) => {
    const res = await addRule(rule);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: expect.any(String) as string });
  });

  it('rejects a rule that is not JSON', async () => {
    const res = await fetch(`${base}/__control/rules`, { method: 'POST', body: '{oops' });

    expect(res.status).toBe(400);
  });

  it.each(['/', '/UPPER/x', '/__control/nope', '/__control'])(
    'answers 404 for %s',
    async (path) => {
      const res = await fetch(`${base}${path}`);

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: expect.any(String) as string });
      expect(await recorded()).toEqual([]);
    },
  );

  it('reports health', async () => {
    const res = await fetch(`${base}/__control/health`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  describe('body limit', () => {
    let small: Server;
    let smallBase: string;

    beforeAll(async () => {
      small = createMockApp({ maxBodyBytes: 16 });
      smallBase = await listen(small);
    });

    afterAll(async () => {
      await close(small);
    });

    it.each([
      ['with a declared length', (): RequestInit['body'] => 'x'.repeat(17)],
      ['sent in chunks', (): RequestInit['body'] => new Blob(['x'.repeat(100_000)]).stream()],
    ])('answers 413 and records nothing for a body %s', async (_name, body) => {
      const res = await fetch(`${smallBase}/slack/big`, {
        method: 'POST',
        body: body(),
        duplex: 'half',
      });

      expect(res.status).toBe(413);
      const list = await fetch(`${smallBase}/__control/requests`);
      expect(await list.json()).toEqual({ requests: [] });
    });

    it('accepts a body at the limit', async () => {
      const res = await fetch(`${smallBase}/slack/ok`, { method: 'POST', body: 'x'.repeat(16) });

      expect(res.status).toBe(200);
    });
  });

  it('applies the 1 MiB default limit', async () => {
    const res = await fetch(`${base}/slack/big`, {
      method: 'POST',
      body: 'x'.repeat(1024 * 1024 + 1),
    });

    expect(res.status).toBe(413);
    expect(await recorded()).toEqual([]);
  });
});

const APPENDED = {
  spreadsheetId: 'mock-spreadsheet-id',
  tableRange: 'Daily!A1:K1',
  updates: {
    spreadsheetId: 'mock-spreadsheet-id',
    updatedRange: 'Daily!A2:K2',
    updatedRows: 1,
    updatedColumns: 11,
    updatedCells: 11,
  },
};

const DEFAULT_ANSWERS = [
  [
    '/anthropic/v1/messages',
    200,
    {
      id: 'msg_mock',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-5-5',
      content: [
        {
          type: 'text',
          text: '{"service_type":"plumbing","urgency":"soon","summary":"Demo classification from the mock"}',
        },
      ],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  ],
  [
    '/hubspot/crm/v3/objects/contacts/batch/upsert',
    200,
    { status: 'COMPLETE', results: [{ id: '9001', properties: {}, new: true }] },
  ],
  ['/hubspot/crm/v3/objects/deals', 201, { id: '7001', properties: {} }],
  [
    '/slack/api/chat.postMessage',
    200,
    { ok: true, channel: 'C0000000001', ts: '1766570000.000100' },
  ],
  ['/ops-app/api/webhooks/automation', 202, { status: 'accepted' }],
  [
    '/google-oauth/token',
    200,
    {
      access_token: 'mock-access-token',
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'https://www.googleapis.com/auth/spreadsheets',
    },
  ],
  // Any spreadsheet id and any range.
  ['/google-sheets/v4/spreadsheets/one-id/values/Daily%21A%3AK:append', 200, APPENDED],
  [
    '/google-sheets/v4/spreadsheets/other_ID/values/%27My%20Sheet%27%21A%3AK:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS',
    200,
    APPENDED,
  ],
] as const;

describe('mock server default rules', () => {
  let server: Server;
  let base: string;

  const post = (path: string): Promise<Response> => fetch(`${base}${path}`, { method: 'POST' });

  const addRule = async (rule: unknown): Promise<void> => {
    const res = await fetch(`${base}/__control/rules`, {
      method: 'POST',
      body: JSON.stringify(rule),
    });
    expect(res.status).toBe(201);
  };

  const reset = async (): Promise<void> => {
    const res = await fetch(`${base}/__control/state`, { method: 'DELETE' });
    expect(res.status).toBe(204);
  };

  beforeAll(async () => {
    server = createMockApp({ defaultRules });
    base = await listen(server);
  });

  afterAll(async () => {
    await close(server);
  });

  beforeEach(reset);

  it.each(DEFAULT_ANSWERS)('answers POST %s like the real service', async (path, status, body) => {
    // Twice: a default is never consumed.
    for (let i = 0; i < 2; i += 1) {
      const res = await post(path);

      expect(res.status).toBe(status);
      expect(await res.json()).toEqual(body);
    }
  });

  it('records a request answered by a default', async () => {
    await post('/slack/api/chat.postMessage');

    const res = await fetch(`${base}/__control/requests?service=slack`);

    expect(await res.json()).toMatchObject({ requests: [{ path: '/api/chat.postMessage' }] });
  });

  it('lets a programmed rule win, even a catch-all one', async () => {
    await addRule({ service: 'hubspot', status: 500 });

    expect((await post('/hubspot/crm/v3/objects/deals')).status).toBe(500);
  });

  it('falls back to the default once a times-limited rule is used up', async () => {
    await addRule({ service: 'ops-app', status: 503, times: 1 });

    expect((await post('/ops-app/api/webhooks/automation')).status).toBe(503);
    expect((await post('/ops-app/api/webhooks/automation')).status).toBe(202);
  });

  it('keeps the defaults through a reset, which drops the programmed rules', async () => {
    await addRule({ service: 'hubspot', status: 500 });

    await reset();

    expect((await post('/hubspot/crm/v3/objects/deals')).status).toBe(201);
  });

  it('keeps the generic answer for any other request', async () => {
    for (const res of [
      await fetch(`${base}/slack/api/chat.postMessage`),
      await post('/hubspot/crm/v3/objects/contacts'),
    ]) {
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }
  });

  it('refuses a default with times', () => {
    expect(() => createMockApp({ defaultRules: [{ service: 'slack', times: 1 }] })).toThrow(
      'times',
    );
  });

  it('refuses an invalid default', () => {
    expect(() => createMockApp({ defaultRules: [{ service: 'Slack' }] })).toThrow('service');
  });
});
