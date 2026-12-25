// A stand-in for the external APIs: records every request and answers from rules set by the tests.
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const MAX_TIMER_MS = 2 ** 31 - 1;
const SERVICE_PATTERN = /^[a-z][a-z0-9-]*$/;
const JSON_CONTENT_TYPE = /^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i;
const RULE_FIELDS = new Set([
  'service',
  'method',
  'path',
  'bodyContains',
  'status',
  'headers',
  'body',
  'delayMs',
  'times',
]);

interface RecordedRequest {
  id: string;
  at: string;
  service: string;
  method: string;
  path: string;
  query: Record<string, string | string[]>;
  headers: IncomingHttpHeaders;
  body: unknown;
}

/** A rule as the control API takes it. */
export interface RuleInput {
  service: string;
  method?: string;
  path?: string;
  /** Only a request whose body, as sent, holds this text. */
  bodyContains?: string;
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  delayMs?: number;
  times?: number;
}

interface Rule {
  id: string;
  service: string;
  method: string | undefined;
  path: string | undefined;
  bodyContains: string | undefined;
  status: number;
  headers: Record<string, string>;
  body: unknown;
  delayMs: number;
  times: number | undefined;
}

class InvalidRule extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIntegerBetween(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function parseHeaders(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (!isObject(value)) throw new InvalidRule('headers must be an object');
  return Object.fromEntries(
    Object.entries(value).map(([name, header]) => {
      if (typeof header !== 'string') throw new InvalidRule('header values must be strings');
      try {
        http.validateHeaderName(name);
        http.validateHeaderValue(name, header);
      } catch {
        throw new InvalidRule('headers contain an invalid name or value');
      }
      return [name.toLowerCase(), header];
    }),
  );
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new InvalidRule('body must be JSON');
  }
}

function parseRule(input: unknown): Rule {
  if (!isObject(input)) throw new InvalidRule('body must be a JSON object');
  // A misspelt field would otherwise silently widen or neuter the rule.
  const unknownField = Object.keys(input).find((key) => !RULE_FIELDS.has(key));
  if (unknownField !== undefined) throw new InvalidRule(`unknown field: ${unknownField}`);

  const { service, method, path, bodyContains } = input;
  const { status = 200, headers, body, delayMs = 0, times } = input;
  if (typeof service !== 'string' || !SERVICE_PATTERN.test(service)) {
    throw new InvalidRule('service must match ^[a-z][a-z0-9-]*$');
  }
  if (method !== undefined && (typeof method !== 'string' || method === '')) {
    throw new InvalidRule('method must be a non-empty string');
  }
  if (path !== undefined && (typeof path !== 'string' || !path.startsWith('/'))) {
    throw new InvalidRule('path must be a string starting with /');
  }
  if (bodyContains !== undefined && (typeof bodyContains !== 'string' || bodyContains === '')) {
    throw new InvalidRule('bodyContains must be a non-empty string');
  }
  if (!isIntegerBetween(status, 200, 599)) {
    throw new InvalidRule('status must be an integer from 200 to 599');
  }
  if (!isIntegerBetween(delayMs, 0, MAX_TIMER_MS)) {
    throw new InvalidRule('delayMs must be a non-negative integer');
  }
  if (times !== undefined && !isIntegerBetween(times, 1, Number.MAX_SAFE_INTEGER)) {
    throw new InvalidRule('times must be a positive integer');
  }

  return {
    id: randomUUID(),
    service,
    method: method?.toUpperCase(),
    path,
    bodyContains,
    status,
    headers: parseHeaders(headers),
    body: body === undefined ? { ok: true } : body,
    delayMs,
    times,
  };
}

function parseDefaultRule(input: RuleInput): Rule {
  if (input.times !== undefined) throw new InvalidRule('a default rule cannot have times');
  return parseRule(input);
}

function matches(rule: Rule, service: string, method: string, path: string, sent: string): boolean {
  return (
    (rule.bodyContains === undefined || sent.includes(rule.bodyContains)) &&
    rule.service === service &&
    (rule.method === undefined || rule.method === method) &&
    (rule.path === undefined || rule.path === path)
  );
}

/** Resolves to null when the body is over the limit. */
async function readBody(req: IncomingMessage, maxBytes: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep draining past the limit so the client can finish sending and read the 413.
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= maxBytes) chunks.push(chunk);
  }
  return size > maxBytes ? null : Buffer.concat(chunks).toString('utf8');
}

function parseBody(raw: string, contentType: string | undefined): unknown {
  if (raw === '') return null;
  if (contentType !== undefined && JSON_CONTENT_TYPE.test(contentType)) {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
}

function parseQuery(params: URLSearchParams): Record<string, string | string[]> {
  return Object.fromEntries(
    [...new Set(params.keys())].map((key) => {
      const values = params.getAll(key);
      const [first = ''] = values;
      return [key, values.length > 1 ? values : first];
    }),
  );
}

function send(
  res: ServerResponse,
  status: number,
  body?: unknown,
  headers: Record<string, string> = {},
): void {
  if (body === undefined) {
    res.writeHead(status, headers).end();
    return;
  }
  const contentType = headers['content-type'];
  // Lets a rule imitate a plain-text or HTML answer from an upstream.
  const raw =
    typeof body === 'string' && contentType !== undefined && !JSON_CONTENT_TYPE.test(contentType);
  res
    .writeHead(status, { 'content-type': 'application/json', ...headers })
    .end(raw ? body : JSON.stringify(body));
}

export function createMockApp(
  options: { maxBodyBytes?: number; maxRequests?: number; defaultRules?: RuleInput[] } = {},
): http.Server {
  // How many requests are kept; the oldest go first.
  const maxRequests = options.maxRequests ?? Infinity;
  if (maxRequests !== Infinity && !isIntegerBetween(maxRequests, 1, Number.MAX_SAFE_INTEGER)) {
    throw new Error('maxRequests must be a positive integer');
  }
  // Behind the programmed rules, and out of reach of the control API.
  const defaults = (options.defaultRules ?? []).map(parseDefaultRule);
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  let requests: RecordedRequest[] = [];
  let rules: Rule[] = []; // newest first

  function takeRule(service: string, method: string, path: string, sent: string): Rule | undefined {
    const rule = rules.find((r) => matches(r, service, method, path, sent));
    if (!rule) return defaults.find((r) => matches(r, service, method, path, sent));
    if (rule.times !== undefined) {
      rule.times -= 1;
      if (rule.times === 0) rules = rules.filter((r) => r !== rule);
    }
    return rule;
  }

  function control(res: ServerResponse, route: string, url: URL, raw: string): void {
    switch (route) {
      case 'GET /health':
        send(res, 200, { status: 'ok' });
        return;
      case 'GET /requests': {
        const service = url.searchParams.get('service');
        send(res, 200, {
          requests: service === null ? requests : requests.filter((r) => r.service === service),
        });
        return;
      }
      case 'POST /rules': {
        let rule: Rule;
        try {
          rule = parseRule(parseJson(raw));
        } catch (error) {
          if (!(error instanceof InvalidRule)) throw error;
          send(res, 400, { error: error.message });
          return;
        }
        rules.unshift(rule);
        send(res, 201, { id: rule.id });
        return;
      }
      case 'DELETE /state':
        requests = [];
        rules = [];
        send(res, 204);
        return;
      default:
        send(res, 404, { error: 'not found' });
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readBody(req, maxBodyBytes);
    if (raw === null) {
      send(res, 413, { error: 'body too large' });
      return;
    }

    // Concatenated, not resolved against a base: "//x" must stay a path, not become a host.
    const url = new URL(`http://mock${req.url ?? '/'}`);
    const [, service = '', rest = '/'] = /^\/([^/]*)(\/.*)?$/.exec(url.pathname) ?? [];
    const method = req.method ?? 'GET';

    if (service === '__control') {
      control(res, `${method} ${rest}`, url, raw);
      return;
    }
    if (!SERVICE_PATTERN.test(service)) {
      send(res, 404, { error: 'not found' });
      return;
    }

    requests.push({
      id: randomUUID(),
      at: new Date().toISOString(),
      service,
      method,
      path: rest,
      query: parseQuery(url.searchParams),
      headers: req.headers,
      body: parseBody(raw, req.headers['content-type']),
    });
    if (requests.length > maxRequests) requests.shift();

    const rule = takeRule(service, method, rest, raw);
    if (!rule) {
      send(res, 200, { ok: true });
      return;
    }
    if (rule.delayMs > 0) await sleep(rule.delayMs);
    send(res, rule.status, rule.body, rule.headers);
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      // An aborted upload or an unsendable response: drop this connection, keep serving.
      console.error('request failed:', error instanceof Error ? error.message : error);
      res.destroy();
    });
  });
}
