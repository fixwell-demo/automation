import { once } from 'node:events';
import http from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { createEgressApp, outboundOptions } from '../../egress/src/app.ts';
import type { EgressOptions } from '../../egress/src/app.ts';
import { matchRoute, parseLive, REAL_BASES, SERVICES } from '../../egress/src/routes.ts';

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

type Answer = (res: http.ServerResponse) => void;

const MIB = 1024 * 1024;
const APPEND = '/v4/spreadsheets/sheet_1-A/values/Daily!A%3AK:append';

const servers: Server[] = [];

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  servers.push(server);
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  server.close();
  await once(server, 'close');
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(close));
});

const answerOk: Answer = (res) => {
  res.writeHead(200, { 'content-type': 'application/json' }).end('{"from":"upstream"}');
};

async function upstream(answer: Answer = answerOk) {
  const seen: Seen[] = [];
  const port = await listen(
    http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks),
        });
        answer(res);
      });
    }),
  );
  return { seen, port, url: `http://127.0.0.1:${String(port)}` };
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = http.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  await close(server);
  return address.port;
}

function basesAt(url: string): Record<string, string> {
  return Object.fromEntries(SERVICES.map((service) => [service, url]));
}

async function proxy(options: Partial<EgressOptions> = {}): Promise<number> {
  return listen(
    http.createServer(
      createEgressApp({ live: new Set(SERVICES), log: () => undefined, ...options }),
    ),
  );
}

/** Not fetch: the path and the headers have to go out exactly as written here. */
function send(
  port: number,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
    agent?: http.Agent;
  } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'POST',
        headers: options.headers,
        agent: options.agent ?? false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
}

/** For a request the node:http client would not write. Resolves once the proxy closes. */
function sendRaw(port: number, request: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(request));
    let received = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      received += chunk;
    });
    socket.on('error', reject);
    socket.on('end', () => {
      const [head = '', body = ''] = received.split('\r\n\r\n');
      const status = /^HTTP\/1\.1 (\d{3})/.exec(head)?.[1];
      if (status === undefined) reject(new Error('closed without a status line'));
      else resolve({ status: Number(status), body });
    });
  });
}

/** Sends a chunked body that never ends. Resolves with what came back once the proxy closes. */
function sendEndless(port: number): Promise<string> {
  return new Promise((resolve) => {
    let received = '';
    const chunk = `10000\r\n${'a'.repeat(0x10000)}\r\n`;
    let timer: NodeJS.Timeout | undefined;
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        'POST /slack/api/chat.postMessage HTTP/1.1\r\nHost: egress\r\n' +
          'Transfer-Encoding: chunked\r\n\r\n',
      );
      timer = setInterval(() => socket.write(chunk), 1);
    });
    socket.setEncoding('utf8');
    socket.on('data', (data: string) => {
      received += data;
    });
    // Writing to a connection the proxy has closed fails: that is the expected end.
    socket.on('error', () => undefined);
    socket.on('close', () => {
      clearInterval(timer);
      resolve(received);
    });
  });
}

const json = (body: string): unknown => JSON.parse(body) as unknown;

describe('forwarding', () => {
  it('forwards an allowed call to the real host when the service is live', async () => {
    const real = await upstream();
    const port = await proxy({ live: new Set(['slack']), realBases: basesAt(real.url) });

    const reply = await send(port, '/slack/api/chat.postMessage', {
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-token-1' },
      body: '{"text":"hello"}',
    });

    expect(real.seen).toHaveLength(1);
    expect(real.seen[0]?.method).toBe('POST');
    expect(real.seen[0]?.url).toBe('/api/chat.postMessage');
    expect(real.seen[0]?.body).toEqual(Buffer.from('{"text":"hello"}'));
    expect(real.seen[0]?.headers.authorization).toBe('Bearer test-token-1');
    expect(real.seen[0]?.headers['user-agent']).toBe('fixwell-egress');
    expect(reply.status).toBe(200);
    expect(reply.body).toBe('{"from":"upstream"}');
  });

  it('sends a service that is not live to the stand-in with its prefix', async () => {
    const real = await upstream();
    const standin = await upstream();
    const port = await proxy({
      live: new Set(),
      standinUrl: standin.url,
      realBases: basesAt(real.url),
    });

    const reply = await send(port, '/slack/api/chat.postMessage', { body: '{}' });

    expect(reply.status).toBe(200);
    expect(standin.seen.map((r) => [r.method, r.url])).toEqual([
      ['POST', '/slack/api/chat.postMessage'],
    ]);
    expect(real.seen).toEqual([]);
  });

  it('answers 503 for a service that is not live when there is no stand-in', async () => {
    const real = await upstream();
    const port = await proxy({ live: new Set(), realBases: basesAt(real.url) });

    const reply = await send(port, '/slack/api/chat.postMessage', { body: '{}' });

    expect(reply.status).toBe(503);
    expect(reply.headers['content-type']).toBe('application/json');
    expect(json(reply.body)).toEqual({ error: 'no_upstream' });
    expect(real.seen).toEqual([]);
  });

  it('passes the query of a sheet append on and refuses a query elsewhere', async () => {
    const real = await upstream();
    const port = await proxy({ realBases: basesAt(real.url) });
    const target = `${APPEND}?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

    const appended = await send(port, `/google-sheets${target}`, { body: '{}' });
    const refused = await send(port, '/slack/api/chat.postMessage?x=1', { body: '{}' });

    expect(appended.status).toBe(200);
    expect(refused.status).toBe(404);
    expect(real.seen.map((r) => r.url)).toEqual([target]);
  });

  it('sends only the allowed headers upstream', async () => {
    const real = await upstream();
    const port = await proxy({ realBases: basesAt(real.url) });
    const allowed = {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: 'Bearer test-token-1',
      'x-api-key': 'test-key-1',
      'anthropic-version': '2026-10-21',
      'x-fixwell-event': 'inquiry.created',
      'x-fixwell-delivery': 'delivery-1',
      'x-fixwell-timestamp': '1766620800',
      'x-fixwell-signature': 'test-signature-1',
    };

    await send(port, '/anthropic/v1/messages', {
      headers: {
        ...allowed,
        cookie: 'a=1',
        'x-forwarded-for': '203.0.113.9',
        'x-evil': '1',
      },
      body: '{}',
    });

    expect(real.seen[0]?.headers).toEqual({
      ...allowed,
      host: `127.0.0.1:${String(real.port)}`,
      'content-length': '2',
      'user-agent': 'fixwell-egress',
      connection: 'close',
    });
  });

  it('passes on only content-type and retry-after from the answer', async () => {
    const real = await upstream((res) => {
      res
        .writeHead(429, {
          'content-type': 'text/plain',
          'retry-after': '7',
          'set-cookie': 'a=1',
          'x-other': '1',
        })
        .end('slow down');
    });
    const port = await proxy({ realBases: basesAt(real.url) });

    const reply = await send(port, '/slack/api/chat.postMessage', { body: '{}' });

    expect(reply.status).toBe(429);
    expect(reply.body).toBe('slow down');
    expect(reply.headers['content-type']).toBe('text/plain');
    expect(reply.headers['retry-after']).toBe('7');
    expect(reply.headers['set-cookie']).toBeUndefined();
    expect(reply.headers['x-other']).toBeUndefined();
  });

  it('answers the health check itself', async () => {
    const real = await upstream();
    const port = await proxy({ realBases: basesAt(real.url) });

    const health = await send(port, '/healthz', { method: 'GET' });
    const posted = await send(port, '/healthz');

    expect(health.status).toBe(200);
    expect(json(health.body)).toEqual({ ok: true });
    expect(posted.status).toBe(404);
    expect(real.seen).toEqual([]);
  });
});

describe('refusals', () => {
  async function both() {
    const real = await upstream();
    const standin = await upstream();
    const port = await proxy({
      live: new Set(['slack', 'hubspot', 'google-oauth', 'google-sheets']),
      standinUrl: standin.url,
      realBases: basesAt(real.url),
    });
    return { port, seen: () => [...real.seen, ...standin.seen] };
  }

  it.each([
    'GET /slack/api/chat.postMessage',
    'POST /slack/api/users.list',
    'POST /unknown/x',
    'POST /__control/requests',
    'GET /__control/requests',
    'POST /slack/api/../api/chat.postMessage',
    'POST /hubspot/crm/v3/objects/deals%2f..',
    'POST /hubspot/crm/v3/objects/deals%2F',
    'POST /slack/api/chat.postMessage%2e',
    'POST /slack/api\\chat.postMessage',
    'POST //203.0.113.9/slack/api/chat.postMessage',
    'POST http://203.0.113.9/slack/api/chat.postMessage',
    'POST /google-sheets/v4/spreadsheets/a/values/b:append/../../x',
    'POST /google-sheets/v4/spreadsheets/a/b/values/c:append',
    'POST /',
    'POST /slack',
    // Only the sheet range lets "." and "%" through, so only here is the trick check what refuses.
    ...['a..b', '%2e', '%2E%2E', '%2F', '%2f', '%5c', '%5C'].map(
      (range) => `POST /google-sheets/v4/spreadsheets/a/values/${range}:append`,
    ),
  ])('refuses %s without calling out', async (line) => {
    const { port, seen } = await both();
    const [method = '', path = ''] = line.split(' ');

    const reply = await send(port, path, { method });

    expect(reply.status).toBe(404);
    expect(json(reply.body)).toEqual({ error: 'not_allowed' });
    expect(seen()).toEqual([]);
  });

  it('refuses a body over one mebibyte', async () => {
    const { port, seen } = await both();

    const over = await send(port, '/slack/api/chat.postMessage', {
      body: Buffer.alloc(MIB + 1, 'a'),
    });
    const chunked = await send(port, '/slack/api/chat.postMessage', {
      headers: { 'transfer-encoding': 'chunked' },
      body: Buffer.alloc(MIB + 1, 'a'),
    });

    expect(over.status).toBe(413);
    expect(json(over.body)).toEqual({ error: 'body_too_large' });
    expect(chunked.status).toBe(413);
    expect(seen()).toEqual([]);

    const exact = await send(port, '/slack/api/chat.postMessage', { body: Buffer.alloc(MIB, 'a') });
    expect(exact.status).toBe(200);
    expect(seen().map((r) => r.body.length)).toEqual([MIB]);
  });

  it('gets the 413 to a client that is still sending a large body', async () => {
    const { port, seen } = await both();
    const agent = new http.Agent({ keepAlive: true });
    const body = Buffer.alloc(8 * MIB, 'a');

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const reply = await send(port, '/slack/api/chat.postMessage', { body, agent });

      expect(reply.status).toBe(413);
      expect(json(reply.body)).toEqual({ error: 'body_too_large' });
    }
    agent.destroy();
    expect(seen()).toEqual([]);
  });

  it('cuts off an upload that goes on past the limit', { timeout: 3000 }, async () => {
    const { port, seen } = await both();
    const started = Date.now();

    const received = await sendEndless(port);

    expect(received).toMatch(/^HTTP\/1\.1 413 /);
    expect(received.toLowerCase()).toContain('connection: close');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(seen()).toEqual([]);
  });

  it("leaves a length with a transfer encoding to the parser's bare 400", async () => {
    const { port, seen } = await both();

    const reply = await sendRaw(
      port,
      'POST /slack/api/chat.postMessage HTTP/1.1\r\nHost: egress\r\n' +
        'Content-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n',
    );

    expect(reply).toEqual({ status: 400, body: '' });
    expect(seen()).toEqual([]);
  });

  it('refuses a transfer encoding other than chunked', async () => {
    const { port, seen } = await both();

    const reply = await sendRaw(
      port,
      'POST /slack/api/chat.postMessage HTTP/1.1\r\nHost: egress\r\nConnection: close\r\n' +
        'Transfer-Encoding: gzip, chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n',
    );

    expect(reply.status).toBe(400);
    expect(json(reply.body)).toEqual({ error: 'bad_request' });
    expect(seen()).toEqual([]);
  });
});

describe('the sheet range', () => {
  const append = (id: string, range: string) =>
    `/google-sheets/v4/spreadsheets/${id}/values/${range}:append`;

  it.each([
    ['a tab name with a space and brackets', 'i'.repeat(200), 'Report%20(2026)!A%3AK'],
    ['the other characters encodeURIComponent leaves', 'a', "it's*~!A1"],
    ['an encoded accented letter', 'a', '%C3%A9!A1'],
    ['300 characters', 'a', 'r'.repeat(300)],
  ])('forwards %s', async (_name, id, range) => {
    const real = await upstream();
    const port = await proxy({ realBases: basesAt(real.url) });

    const reply = await send(port, append(id, range), { body: '{}' });

    expect(reply.status).toBe(200);
    expect(real.seen.map((r) => `/google-sheets${r.url}`)).toEqual([append(id, range)]);
  });

  it.each([
    ['a 201-character id', 'i'.repeat(201), 'A1'],
    ['a 301-character range', 'a', 'r'.repeat(301)],
  ])('refuses %s', async (_name, id, range) => {
    const real = await upstream();
    const port = await proxy({ realBases: basesAt(real.url) });

    const reply = await send(port, append(id, range), { body: '{}' });

    expect(reply.status).toBe(404);
    expect(real.seen).toEqual([]);
  });
});

describe('upstream failures', () => {
  const call = (port: number) => send(port, '/slack/api/chat.postMessage', { body: '{}' });

  async function against(answer: Answer, options: Partial<EgressOptions> = {}): Promise<Reply> {
    const real = await upstream(answer);
    return call(await proxy({ realBases: basesAt(real.url), ...options }));
  }

  it('turns a redirect into 502 and drops the location', async () => {
    const reply = await against((res) => {
      res.writeHead(302, { location: 'http://203.0.113.9/' }).end();
    });

    expect(reply.status).toBe(502);
    expect(json(reply.body)).toEqual({ error: 'upstream_redirect' });
    expect(reply.headers.location).toBeUndefined();
  });

  it('answers 502 when the upstream is unreachable', async () => {
    const url = `http://127.0.0.1:${String(await closedPort())}`;

    const reply = await call(await proxy({ realBases: basesAt(url) }));

    expect(reply.status).toBe(502);
    expect(json(reply.body)).toEqual({ error: 'upstream_unreachable' });
  });

  it('answers 502 when the upstream drops the connection in its answer', async () => {
    const reply = await against((res) => {
      res.writeHead(200, { 'content-length': '100' });
      res.write('half', () => res.destroy());
    });

    expect(reply.status).toBe(502);
    expect(json(reply.body)).toEqual({ error: 'upstream_unreachable' });
  });

  it.each(['099 Odd', '600 Odd'])('answers 502 for an upstream status of %s', async (line) => {
    const server = net.createServer((socket) => {
      socket.on('data', () => socket.end(`HTTP/1.1 ${line}\r\nContent-Length: 0\r\n\r\n`));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const lines: string[] = [];
    const url = `http://127.0.0.1:${String(address.port)}`;

    const reply = await call(
      await proxy({ realBases: basesAt(url), log: (entry) => lines.push(entry) }),
    );
    server.close();

    expect(reply.status).toBe(502);
    expect(json(reply.body)).toEqual({ error: 'upstream_unreachable' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('slack post-message live 502');
  });

  it('verifies the certificate of an https base whatever the environment says', () => {
    const options = outboundOptions(new URL('https://slack.com'), '/api/x', {});

    expect(options.rejectUnauthorized).toBe(true);
    expect(options.path).toBe('/api/x');
  });

  it('speaks TLS to an https base', async () => {
    const real = await upstream();
    const url = `https://127.0.0.1:${String(real.port)}`;

    const reply = await call(await proxy({ realBases: basesAt(url) }));

    expect(reply.status).toBe(502);
    expect(json(reply.body)).toEqual({ error: 'upstream_unreachable' });
    expect(real.seen).toEqual([]);
  });

  it('answers 504 when the upstream does not answer in time', async () => {
    const started = Date.now();

    const reply = await against(() => undefined, { timeoutMs: 200 });

    expect(reply.status).toBe(504);
    expect(json(reply.body)).toEqual({ error: 'upstream_timeout' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('answers 504 when the upstream stops in the middle of its answer', async () => {
    const reply = await against(
      (res) => {
        res.writeHead(200, { 'content-length': '100' });
        res.write('a'.repeat(50));
      },
      { timeoutMs: 200 },
    );

    expect(reply.status).toBe(504);
    expect(json(reply.body)).toEqual({ error: 'upstream_timeout' });
  });

  it('answers 502 for an answer over four mebibytes', async () => {
    const reply = await against((res) => {
      res.writeHead(200);
      res.write(Buffer.alloc(4 * MIB, 'a'));
      res.end('a');
    });

    expect(reply.status).toBe(502);
    expect(json(reply.body)).toEqual({ error: 'upstream_too_large' });
  });
});

describe('the log', () => {
  it('never writes a token, a query or a body to the log', async () => {
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const real = await upstream();
    const silent = await upstream(() => undefined);
    const gone = `http://127.0.0.1:${String(await closedPort())}`;
    const forwarding = await proxy({ realBases: basesAt(real.url), log });
    const failing = await proxy({ realBases: basesAt(gone), log });
    const waiting = await proxy({ realBases: basesAt(silent.url), timeoutMs: 100, log });
    const secrets = {
      headers: { authorization: 'Bearer secret-token-xyz', 'x-api-key': 'secret-key-xyz' },
      body: 'assertion=secret-assertion-xyz',
    };
    const sheet =
      '/google-sheets/v4/spreadsheets/secretSheetId123/values/A1:append?valueInputOption=RAW';
    const slack = '/slack/api/chat.postMessage';

    const statuses = [
      (await send(forwarding, slack, secrets)).status,
      (await send(forwarding, sheet, secrets)).status,
      (await send(forwarding, `${slack}?valueInputOption=secret-token-xyz`, secrets)).status,
      (await send(failing, sheet, secrets)).status,
      (await send(waiting, sheet, secrets)).status,
    ];

    expect(statuses).toEqual([200, 200, 404, 502, 504]);
    expect(lines).toHaveLength(5);
    for (const part of ['slack', 'post-message', 'live', '200']) expect(lines[0]).toContain(part);
    expect(lines[2]).toContain('egress - - - 404 ');
    for (const secret of [
      'secret-token-xyz',
      'secret-key-xyz',
      'secret-assertion-xyz',
      'secretSheetId123',
      'valueInputOption',
    ]) {
      expect(lines.join('\n')).not.toContain(secret);
    }
  });
});

describe('a caller that gives up', () => {
  it('has its outside call dropped and one 499 line in the log', async () => {
    let dropped: (at: number) => void = () => undefined;
    const upstreamClosed = new Promise<number>((resolve) => {
      dropped = resolve;
    });
    const real = await upstream((res) => {
      const late = setTimeout(() => res.writeHead(200).end(), 1000);
      res.socket?.once('close', () => {
        clearTimeout(late);
        dropped(Date.now());
      });
    });
    const lines: string[] = [];
    const port = await proxy({ realBases: basesAt(real.url), log: (line) => lines.push(line) });
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/google-sheets/v4/spreadsheets/secretSheetId123/values/A1:append?valueInputOption=RAW',
      headers: { authorization: 'Bearer secret-token-xyz' },
      agent: false,
    });
    req.on('error', () => undefined);
    req.end('assertion=secret-assertion-xyz');

    await new Promise((resolve) => setTimeout(resolve, 100));
    const left = Date.now();
    req.destroy();

    expect((await upstreamClosed) - left).toBeLessThan(500);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lines.map((line) => line.replace(/ \d+ms$/, ''))).toEqual([
      'egress google-sheets values-append live 499',
    ]);
  });
});

describe('the destination in the log', () => {
  it('is left out when nothing was called', async () => {
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const real = await upstream();
    const live = await proxy({ realBases: basesAt(real.url), log });
    const nowhere = await proxy({ live: new Set(), log });
    const slack = '/slack/api/chat.postMessage';

    await send(live, slack, { body: Buffer.alloc(MIB + 1, 'a') });
    await send(live, slack, { headers: { 'transfer-encoding': 'gzip, chunked' }, body: '{}' });
    await send(nowhere, slack, { body: '{}' });

    expect(lines.map((line) => line.replace(/ \d+ms$/, ''))).toEqual([
      'egress slack post-message - 413',
      'egress slack post-message - 400',
      'egress slack post-message - 503',
    ]);
  });

  it('has no line for a health check', async () => {
    const lines: string[] = [];
    const port = await proxy({ log: (line) => lines.push(line) });

    await send(port, '/healthz', { method: 'GET' });
    expect(lines).toEqual([]);

    await send(port, '/healthz');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('404');
  });
});

describe('parseLive', () => {
  it.each([undefined, ''])('reads %o as nothing live', (value) => {
    expect(parseLive(value)).toEqual(new Set());
  });

  it('trims the names', () => {
    expect(parseLive(' slack , hubspot ')).toEqual(new Set(['slack', 'hubspot']));
  });

  it('refuses an unknown name', () => {
    expect(() => parseLive('slak')).toThrow(/EGRESS_LIVE.*slak/);
  });

  it('refuses one Google service without the other', () => {
    expect(() => parseLive('google-oauth')).toThrow('EGRESS_LIVE');
    expect(() => parseLive('google-sheets')).toThrow('EGRESS_LIVE');
    expect(parseLive('google-sheets,google-oauth')).toEqual(
      new Set(['google-oauth', 'google-sheets']),
    );
  });
});

describe('the route table', () => {
  it.each([
    ['anthropic', 'messages', '/v1/messages'],
    ['hubspot', 'contacts-upsert', '/crm/v3/objects/contacts/batch/upsert'],
    ['hubspot', 'deals-create', '/crm/v3/objects/deals'],
    ['slack', 'post-message', '/api/chat.postMessage'],
    ['ops-app', 'automation-webhook', '/api/webhooks/automation'],
    ['google-oauth', 'token', '/token'],
    ['google-sheets', 'values-append', `${APPEND}?valueInputOption=RAW`],
  ])('matchRoute knows %s %s', (service, label, path) => {
    expect(matchRoute('POST', `/${service}${path}`)).toEqual({ service, label, path });
  });

  it('lists the six services with their real bases', () => {
    expect(SERVICES).toEqual([
      'anthropic',
      'hubspot',
      'slack',
      'ops-app',
      'google-oauth',
      'google-sheets',
    ]);
    expect(REAL_BASES).toEqual({
      anthropic: 'https://api.anthropic.com',
      hubspot: 'https://api.hubapi.com',
      slack: 'https://slack.com',
      'ops-app': 'https://app.fixwelldemo.com',
      'google-oauth': 'https://oauth2.googleapis.com',
      'google-sheets': 'https://sheets.googleapis.com',
    });
  });

  it.each(['/slack/api/chat.postMessage#x', `/google-sheets${APPEND}?a=1#x`, '/slack/%5Cx'])(
    'matchRoute refuses %s',
    (url) => {
      expect(matchRoute('POST', url)).toBeNull();
    },
  );
});
