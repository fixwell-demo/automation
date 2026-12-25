// Forwards the calls listed in routes.ts, to the real service or to its stand-in, and nothing else.
import http from 'node:http';
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeaders,
  RequestListener,
  ServerResponse,
} from 'node:http';
import https from 'node:https';
import { urlToHttpOptions } from 'node:url';

import { matchRoute, REAL_BASES } from './routes.ts';

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
/** How long an over-limit upload may go on after its 413 before the connection is closed. */
const DISCARD_MS = 500;

const REQUEST_HEADERS = [
  'content-type',
  'accept',
  'authorization',
  'x-api-key',
  'anthropic-version',
  'x-fixwell-event',
  'x-fixwell-delivery',
  'x-fixwell-timestamp',
  'x-fixwell-signature',
];
const RESPONSE_HEADERS = ['content-type', 'retry-after'];

export interface EgressOptions {
  live: Set<string>;
  standinUrl?: string;
  realBases?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  log?: (line: string) => void;
}

interface Answer {
  status: number;
  headers: OutgoingHttpHeaders;
  body: Buffer;
}

function local(status: number, value: unknown): Answer {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(value)),
  };
}

const refuse = (status: number, error: string): Answer => local(status, { error });

/** Closing the connection is what ends an upload that would otherwise be read for ever. */
function tooLarge(): Answer {
  const answer = refuse(413, 'body_too_large');
  return { ...answer, headers: { ...answer.headers, connection: 'close' } };
}

function pick(headers: IncomingHttpHeaders, names: readonly string[]): OutgoingHttpHeaders {
  return Object.fromEntries(
    names.flatMap((name) => {
      const value = headers[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

function badFraming(headers: IncomingHttpHeaders): boolean {
  const encoding = headers['transfer-encoding'];
  if (encoding === undefined) return false;
  // Both together: Node's parser normally answers 400 before the handler; this is the backstop.
  return headers['content-length'] !== undefined || encoding.toLowerCase() !== 'chunked';
}

/** Resolves to the answer to give when the body cannot be forwarded. */
function readBody(req: IncomingMessage): Promise<Buffer | Answer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const collect = (chunk: Buffer): void => {
      size += chunk.length;
      if (size <= MAX_REQUEST_BYTES) {
        chunks.push(chunk);
        return;
      }
      // With no listener left, the rest flows past without being kept.
      req.off('data', collect);
      req.resume();
      chunks.length = 0;
      resolve(tooLarge());
    };
    req.on('data', collect);
    req.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    // The client went away: a partial body must not be forwarded.
    req.on('error', () => {
      resolve(refuse(400, 'bad_request'));
    });
  });
}

/**
 * Closing while the client is still sending resets the connection, and the client loses the answer.
 * So the answer goes out at once, and the response ends (which closes) when the upload does, or soon.
 */
function sendBeforeClosing(
  req: IncomingMessage,
  res: ServerResponse,
  { status, headers, body }: Answer,
): void {
  res.writeHead(status, { ...headers, 'content-length': body.length });
  res.write(body);
  if (req.readableEnded) {
    res.end();
    return;
  }
  const timer = setTimeout(() => res.end(), DISCARD_MS);
  req.once('end', () => res.end());
  res.once('close', () => {
    clearTimeout(timer);
  });
}

/** The path is handed over as received: going through URL would re-encode parts of it. */
export function outboundOptions(
  url: URL,
  path: string,
  headers: OutgoingHttpHeaders,
): https.RequestOptions {
  return {
    ...urlToHttpOptions(url),
    path,
    method: 'POST',
    headers: { ...headers, host: url.host },
    agent: false,
    // Set here so that NODE_TLS_REJECT_UNAUTHORIZED cannot switch verification off.
    rejectUnauthorized: true,
  };
}

/** Nothing is written for this one: it only gives the log its status. */
const CALLER_GONE: Answer = { status: 499, headers: {}, body: Buffer.alloc(0) };

/** One request out, one answer back. The first outcome wins; later events change nothing. */
function callUpstream(
  url: URL,
  path: string,
  headers: OutgoingHttpHeaders,
  body: Buffer,
  timeoutMs: number,
  caller: ServerResponse,
): Promise<Answer> {
  return new Promise((resolve) => {
    const transport = url.protocol === 'https:' ? https : http;
    const outbound = transport.request(outboundOptions(url, path, headers));
    const finish = (answer: Answer): void => {
      clearTimeout(timer);
      resolve(answer);
      outbound.destroy();
    };
    const unreachable = (): void => {
      finish(refuse(502, 'upstream_unreachable'));
    };
    const timer = setTimeout(() => {
      finish(refuse(504, 'upstream_timeout'));
    }, timeoutMs);

    // A caller that gave up may try again: that call must not run next to this one.
    caller.once('close', () => {
      finish(CALLER_GONE);
    });

    outbound.on('error', unreachable);
    outbound.on('response', (response) => {
      const status = response.statusCode ?? 502;
      // Not a final HTTP answer the caller can use (below 100 or above 999 writeHead throws too).
      if (status < 200 || status > 599) {
        unreachable();
        return;
      }
      if (status >= 300 && status < 400) {
        finish(refuse(502, 'upstream_redirect'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) finish(refuse(502, 'upstream_too_large'));
        else chunks.push(chunk);
      });
      response.on('error', unreachable);
      response.on('end', () => {
        finish({
          status,
          headers: pick(response.headers, RESPONSE_HEADERS),
          body: Buffer.concat(chunks),
        });
      });
    });
    outbound.end(body);
  });
}

function send(res: ServerResponse, { status, headers, body }: Answer): void {
  res.writeHead(status, { ...headers, 'content-length': body.length }).end(body);
}

export function createEgressApp(options: EgressOptions): RequestListener {
  const { live, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const log = options.log ?? console.log;
  // Parsed here so that an unusable address fails at start, not on the first call.
  const parseBases = (bases: Readonly<Record<string, string>>) =>
    new Map(Object.entries(bases).map(([service, base]) => [service, new URL(base)]));
  const realBases = parseBases(options.realBases ?? REAL_BASES);
  const standin = options.standinUrl === undefined ? undefined : new URL(options.standinUrl);

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = Date.now();
    const method = req.method ?? '';
    const url = req.url ?? '';
    const route = matchRoute(method, url);
    const isLive = route !== null && live.has(route.service);
    // Only names from the route table: the request line can carry a query or a spreadsheet id.
    const name = route === null ? '- -' : `${route.service} ${route.label}`;
    const record = (answer: Answer, destination: string): void => {
      const took = String(Date.now() - started);
      log(`egress ${name} ${destination} ${String(answer.status)} ${took}ms`);
    };
    const reply = (answer: Answer, destination = '-'): void => {
      send(res, answer);
      record(answer, destination);
    };

    // Not logged: the container's health check asks every few seconds.
    if (method === 'GET' && url === '/healthz') {
      send(res, local(200, { ok: true }));
      return;
    }
    if (route === null) {
      reply(refuse(404, 'not_allowed'));
      return;
    }
    if (badFraming(req.headers)) {
      reply(refuse(400, 'bad_request'));
      return;
    }
    const base = isLive ? realBases.get(route.service) : standin;
    if (base === undefined) {
      reply(refuse(503, 'no_upstream'));
      return;
    }
    const body = await readBody(req);
    if (!Buffer.isBuffer(body)) {
      if (body.status === 413) {
        sendBeforeClosing(req, res, body);
        record(body, '-');
      } else reply(body);
      return;
    }
    const prefix = base.pathname.replace(/\/$/, '') + (isLive ? '' : `/${route.service}`);
    const headers = {
      ...pick(req.headers, REQUEST_HEADERS),
      'content-length': body.length,
      'user-agent': 'fixwell-egress',
    };
    const destination = isLive ? 'live' : 'standin';
    const path = prefix + route.path;
    const answer = await callUpstream(base, path, headers, body, timeoutMs, res);
    if (answer === CALLER_GONE) record(answer, destination);
    else reply(answer, destination);
  }

  return (req, res) => {
    handle(req, res).catch(() => {
      // The error is not logged: its message can quote a header value or the path.
      log('egress request failed');
      res.destroy();
    });
  };
}
