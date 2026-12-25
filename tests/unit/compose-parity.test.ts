// deploy/compose.yml runs n8n as compose.yml does. A setting added to one of the two files has to
// reach the other, or be listed here with the reason why it differs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { ROOT } from '../integration/env.ts';

/**
 * The `environment:` block of one service. Not a YAML parser: it reads the one shape the two files
 * use, `KEY: value` lines at six spaces, and throws on anything else.
 */
function environment(text: string, service: string): Map<string, string> {
  const lines = text.split('\n');
  const services = lines.indexOf('services:');
  if (services === -1) throw new Error('no services block');
  const start = lines.indexOf(`  ${service}:`, services);
  if (start === -1) throw new Error(`no service ${service}`);
  const end = lines.findIndex((line, index) => index > start && /^ {0,2}[^ #]/.test(line));
  const block = lines.slice(start + 1, end === -1 ? undefined : end);

  const header = block.indexOf('    environment:');
  if (header === -1) throw new Error(`${service}: no environment block`);
  const variables = new Map<string, string>();
  for (const line of block.slice(header + 1)) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    // The next key of the service.
    if (/^ {4}[a-z_]+:/.test(line)) break;
    const [, key, raw] = /^ {6}([A-Z][A-Z0-9_]*): (\S.*)$/.exec(line) ?? [];
    // A quoted string, or a plain one without what would give it another meaning.
    const value =
      /^'([^']*)'$/.exec(raw ?? '')?.[1] ?? /^(?!['"[{&*|>])((?!\s#).)+$/.exec(raw ?? '')?.[0];
    if (key === undefined || value === undefined || variables.has(key)) {
      throw new Error(`${service}: cannot read the environment line "${line}"`);
    }
    // `${NAME:?message}` passes on the same value as `${NAME}`. The local stack stops in Compose
    // when NAME is missing; the server's policy check needs the deploy file to read without it,
    // and deploy/start.sh does the stopping there.
    variables.set(key, value.replace(/^\$\{([A-Z0-9_]+):\?[^}]*\}$/, '$${$1}'));
  }
  return variables;
}

const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8');
const local = read('compose.yml');
const deploy = read('deploy/compose.yml');

const STACKS = [
  {
    local: 'n8n',
    deploy: 'automation',
    differences: {
      N8N_INSTANCE_OWNER_EMAIL: 'the local stack has a default address, the server has none',
      N8N_SECURE_COOKIE: 'off for local http; the deployment keeps the default, which is on',
      N8N_PROXY_HOPS: 'no proxy locally; Cloudflare and Traefik in the deployment',
      N8N_WEBHOOK_URL: 'the public address in the deployment',
    },
    deployOnly: {
      N8N_EDITOR_BASE_URL: 'the public address; the local editor is at the default one',
    },
  },
  {
    local: 'runners',
    deploy: 'runners',
    differences: {
      N8N_RUNNERS_TASK_BROKER_URI: 'the n8n service is called `automation` in the deployment',
    },
    deployOnly: {},
  },
];

describe.each(STACKS)('$deploy in deploy/compose.yml', (stack) => {
  const ours = environment(local, stack.local);
  const theirs = environment(deploy, stack.deploy);
  const differences = Object.keys(stack.differences);

  it(`has every setting of ${stack.local} in compose.yml, with the same value`, () => {
    const shared = [...ours].filter(([key]) => !differences.includes(key));

    expect(shared.length).toBeGreaterThan(0);
    expect(Object.fromEntries(shared.map(([key]) => [key, theirs.get(key)]))).toEqual(
      Object.fromEntries(shared),
    );
  });

  it('has no setting of its own beyond the listed ones', () => {
    expect([...theirs.keys()].filter((key) => !ours.has(key))).toEqual(
      Object.keys(stack.deployOnly),
    );
  });

  it('lists as different only what does differ', () => {
    expect(differences.filter((key) => ours.get(key) === theirs.get(key))).toEqual([]);
  });
});

describe('the environment reader', () => {
  const file = (line: string): string =>
    ['services:', '  app:', '    environment:', line, '    mem_limit: 1m', ''].join('\n');

  it('reads quoted, plain and required values', () => {
    const lines = [
      "      A: 'x y'",
      '      # note',
      '      B: http://b:1/',
      '      C: ${C:?set C}',
    ];

    expect([...environment(file(lines.join('\n')), 'app')]).toEqual([
      ['A', 'x y'],
      ['B', 'http://b:1/'],
      ['C', '${C}'],
    ]);
  });

  it.each([
    '      - A=b',
    '      <<: *environment',
    '      A: b # note',
    '      A: "b"',
    '      A: |',
    '      A:',
    '        A: b',
    "      A: 'b'\n      A: 'c'",
  ])('refuses %j', (line) => {
    expect(() => environment(file(line), 'app')).toThrow('cannot read');
  });
});
