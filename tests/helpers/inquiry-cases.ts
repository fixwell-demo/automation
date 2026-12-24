import { readdirSync, readFileSync } from 'node:fs';

// The inquiry.created cases: the committed fixture files plus one-change variants of
// valid-plumbing.json. Together they tell apart any validator that drops or loosens a
// rule of contracts/inquiry.created.json (tests/unit/contract-oracle.test.ts).

export interface ValidCase {
  name: string;
  event: unknown;
}

export interface InvalidCase extends ValidCase {
  /** The JSON Schema keyword the event breaks. */
  rule: string;
  /** JSON pointer of the only place where the event differs from valid-plumbing.json. */
  path: string;
}

type Json = Record<string, unknown>;

interface Event extends Json {
  data: Json;
}

const fixtures = new URL('../fixtures/inquiries/', import.meta.url);

const fileNames = (directory: URL): string[] =>
  readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .sort();

const load = (directory: URL, name: string): unknown =>
  JSON.parse(readFileSync(new URL(`${name}.json`, directory), 'utf8')) as unknown;

// What each file under invalid/ breaks.
const fileRules: Record<string, [rule: string, path: string]> = {
  'bad-email': ['format', '/data/email'],
  'bad-occurred-at': ['format', '/occurred_at'],
  'bad-preferred-date': ['format', '/data/preferred_date'],
  'bad-service-enum': ['enum', '/data/service'],
  'bad-uuid': ['format', '/id'],
  'consent-false': ['const', '/data/consent'],
  'empty-message': ['minLength', '/data/message'],
  'extra-data-key': ['additionalProperties', '/data/priority'],
  'extra-top-level-key': ['additionalProperties', '/priority'],
  'inquiry-id-zero': ['minimum', '/data/inquiry_id'],
  'message-too-long': ['maxLength', '/data/message'],
  'missing-required-email': ['required', '/data/email'],
  'name-too-long': ['maxLength', '/data/name'],
  'phone-wrong-type': ['type', '/data/phone'],
  'wrong-type-const': ['const', '/type'],
  'wrong-version': ['const', '/version'],
};

const plumbing = (): Event => load(fixtures, 'valid-plumbing') as Event;

/** valid-plumbing.json with the value at a JSON pointer replaced; '' replaces the whole event. */
const withValue = (path: string, value: unknown): unknown => {
  if (path === '') return value;
  const event = plumbing();
  const keys = path.slice(1).split('/');
  const last = keys.pop() ?? '';
  const parent = keys.reduce<Json>((node, key) => node[key] as Json, event);
  parent[last] = value;
  return event;
};

const without = (path: string): unknown => {
  const event = plumbing();
  const [first = '', second] = path.slice(1).split('/');
  const parent: Json = second === undefined ? event : event.data;
  Reflect.deleteProperty(parent, second ?? first);
  return event;
};

const emailOfLength = (length: number): string => {
  const domain = '@example.com';
  return `${'a'.repeat(length - domain.length)}${domain}`;
};

const urlOfLength = (length: number): string => {
  const origin = 'https://site.fixwelldemo.com/';
  return `${origin}${'a'.repeat(length - origin.length)}`;
};

// Outside the basic multilingual plane: one code point, two UTF-16 code units.
const wrench = '\u{1F527}';

const requiredPaths = [
  '/id',
  '/type',
  '/version',
  '/occurred_at',
  '/source',
  '/data',
  '/data/inquiry_id',
  '/data/name',
  '/data/service',
  '/data/message',
  '/data/consent',
];

const replacements: [name: string, rule: string, path: string, value: unknown][] = [
  ['top-level-array', 'type', '', []],
  ['top-level-string', 'type', '', 'inquiry.created'],
  ['data-array', 'type', '/data', []],
  ['data-null', 'type', '/data', null],
  ['id-number', 'type', '/id', 7],
  ['occurred-at-number', 'type', '/occurred_at', 1_797_844_500],
  ['name-number', 'type', '/data/name', 7],
  ['email-number', 'type', '/data/email', 7],
  ['message-number', 'type', '/data/message', 7],
  ['service-number', 'enum', '/data/service', 7],
  ['preferred-date-number', 'type', '/data/preferred_date', 20_261_228],
  ['postcode-number', 'type', '/data/postcode', 7],
  ['page-url-number', 'type', '/data/page_url', 7],
  ['inquiry-id-fraction', 'type', '/data/inquiry_id', 1.5],
  ['inquiry-id-string', 'type', '/data/inquiry_id', '1'],
  ['consent-string', 'const', '/data/consent', 'true'],
  ['version-string', 'const', '/version', '1'],
  ['wrong-source', 'const', '/source', 'automation'],
  ['name-empty', 'minLength', '/data/name', ''],
  ['email-too-long', 'maxLength', '/data/email', emailOfLength(255)],
  ['phone-too-long', 'maxLength', '/data/phone', '5'.repeat(41)],
  ['postcode-too-long', 'maxLength', '/data/postcode', 'N'.repeat(17)],
  ['page-url-too-long', 'maxLength', '/data/page_url', urlOfLength(301)],
  ['page-url-relative', 'format', '/data/page_url', '/contact/'],
  ['page-url-with-space', 'format', '/data/page_url', 'https://site.fixwelldemo.com/a b'],
  ['occurred-at-without-zone', 'format', '/occurred_at', '2026-12-21T09:15:00'],
  ['occurred-at-date-only', 'format', '/occurred_at', '2026-12-21'],
  ['preferred-date-impossible', 'format', '/data/preferred_date', '2026-02-30'],
  ['preferred-date-day-first', 'format', '/data/preferred_date', '21/12/2026'],
  ['uuid-too-short', 'format', '/id', '7d1f3a5c-9b24-4e6d-8a10-00000000001'],
  ['uuid-non-hex', 'format', '/id', '7d1f3a5c-9b24-4e6d-8a10-00000000000g'],
  ['email-without-domain', 'format', '/data/email', 'dana.reyes@'],
];

export function invalidCases(): InvalidCase[] {
  const directory = new URL('invalid/', fixtures);
  const files = fileNames(directory).map((name) => {
    const broken = fileRules[name];
    if (broken === undefined) throw new Error(`no rule recorded for invalid/${name}.json`);
    const [rule, path] = broken;
    return { name, rule, path, event: load(directory, name) };
  });
  const missing = requiredPaths.map((path) => ({
    name: `missing-required-${path.slice(1).replaceAll('/', '-').replaceAll('_', '-')}`,
    rule: 'required',
    path,
    event: without(path),
  }));
  const replaced = replacements.map(([name, rule, path, value]) => ({
    name,
    rule,
    path,
    event: withValue(path, value),
  }));
  return [...files, ...missing, ...replaced];
}

const limits: [name: string, path: string, value: unknown][] = [
  ['name-at-min-length', '/data/name', 'D'],
  ['message-at-min-length', '/data/message', '?'],
  ['name-at-max-length', '/data/name', 'D'.repeat(120)],
  ['email-at-max-length', '/data/email', emailOfLength(254)],
  ['phone-at-max-length', '/data/phone', '5'.repeat(40)],
  ['message-at-max-length', '/data/message', 'm'.repeat(2000)],
  ['postcode-at-max-length', '/data/postcode', 'N'.repeat(16)],
  ['page-url-at-max-length', '/data/page_url', urlOfLength(300)],
  ['name-at-max-length-non-bmp', '/data/name', wrench.repeat(120)],
  ['message-at-max-length-non-bmp', '/data/message', wrench.repeat(2000)],
  ['inquiry-id-at-minimum', '/data/inquiry_id', 1],
  ['service-plumbing', '/data/service', 'plumbing'],
  ['service-electrical', '/data/service', 'electrical'],
  ['service-cleaning', '/data/service', 'cleaning'],
  ['service-appliance-repair', '/data/service', 'appliance-repair'],
  ['service-other', '/data/service', 'other'],
  ['occurred-at-with-offset', '/occurred_at', '2026-12-21T11:15:00+02:00'],
  ['occurred-at-with-fraction', '/occurred_at', '2026-12-21T09:15:00.123Z'],
];

const optionalKeys = ['phone', 'preferred_date', 'postcode', 'page_url'];

export function validCases(): ValidCase[] {
  const files = fileNames(fixtures).map((name) => ({ name, event: load(fixtures, name) }));
  const optional = optionalKeys.flatMap((key) => {
    const name = key.replaceAll('_', '-');
    return [
      { name: `${name}-null`, event: withValue(`/data/${key}`, null) },
      { name: `${name}-absent`, event: without(`/data/${key}`) },
    ];
  });
  const atLimits = limits.map(([name, path, value]) => ({ name, event: withValue(path, value) }));
  // The receiver treats `id` as an idempotency key, so every accepted case needs its own.
  const generated = [...atLimits, ...optional].map(({ name, event }, index) => ({
    name,
    event: {
      ...(event as Event),
      id: `7d1f3a5c-9b24-4e6d-8a10-${String(1000 + index).padStart(12, '0')}`,
    },
  }));
  return [...files, ...generated];
}
