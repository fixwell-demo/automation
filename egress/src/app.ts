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
  return headers['content-length'] !== undefined || encoding.toLowerCase() !== 'chunked';
}

/** Resolves to the answer to give when the body cannot be forwarded. */
function readBody(req: IncomingMessage): Promise<Buffer | Answer> {
  return new Promise((resolve) => {
    let chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_REQUEST_BYTES) {
        chunks.push(chunk);
        return;
      }
      // Answer now; the rest is read and thrown away so the client can receive the 413.
      chunks = [];
      resolve(refuse(413, 'body_too_large'));
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    // The client went away: a partial body must not be forwarded.
    req.on('error', () => {
      resolve(refuse(400, 'bad_request'));
    });
  });
}

/** One request out, one answer back. The first outcome wins; later events change nothing. */
function callUpstream(
  url: URL,
  path: string,
  headers: OutgoingHttpHeaders,
  body: Buffer,
  timeoutMs: number,
): Promise<Answer> {
  return new Promise((resolve) => {
    const transport = url.protocol === 'https:' ? https : http;
    // The path is handed over as received: going through URL would re-encode parts of it.
    const outbound = transport.request({
      ...urlToHttpOptions(url),
      path,
      method: 'POST',
      headers: { ...headers, host: url.host },
      agent: false,
    });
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

    outbound.on('error', unreachable);
    outbound.on('response', (response) => {
      const status = response.statusCode ?? 502;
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
        if (!response.complete) {
          unreachable();
          return;
        }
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
    const name =
      route === null ? '- - -' : `${route.service} ${route.label} ${isLive ? 'live' : 'standin'}`;
    const reply = (answer: Answer): void => {
      send(res, answer);
      log(`egress ${name} ${String(answer.status)} ${String(Date.now() - started)}ms`);
    };

    if (method === 'GET' && url === '/healthz') {
      reply(local(200, { ok: true }));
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
      reply(body);
      return;
    }
    const prefix = base.pathname.replace(/\/$/, '') + (isLive ? '' : `/${route.service}`);
    const headers = {
      ...pick(req.headers, REQUEST_HEADERS),
      'content-length': body.length,
      'user-agent': 'fixwell-egress',
    };
    reply(await callUpstream(base, prefix + route.path, headers, body, timeoutMs));
  }

  return (req, res) => {
    handle(req, res).catch(() => {
      // The error is not logged: its message can quote a header value or the path.
      log('egress request failed');
      res.destroy();
    });
  };
}
