import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

import { normalizeWorkflow, serializeWorkflow } from '../../scripts/lib/workflow-files.ts';
import { lintWorkflow, lintWorkflowSet } from '../../scripts/lib/workflow-lint.ts';
import type { Finding } from '../../scripts/lib/workflow-lint.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));

const base = {
  id: 'sample0000000001',
  name: 'Sample',
  nodes: [] as unknown[],
  connections: {},
  settings: { executionOrder: 'v1' },
};

const text = (overrides: Partial<typeof base> = {}): string =>
  serializeWorkflow(normalizeWorkflow({ ...base, ...overrides }));

const withParameters = (parameters: unknown): string =>
  text({ nodes: [{ name: 'Node', parameters }] });

const lint = (content: string, fileName = 'sample.json'): Finding[] =>
  lintWorkflow(fileName, content);

const rules = (findings: Finding[]): string[] => findings.map((f) => f.rule);

// Assembled at run time so that no committed file holds a string a secret scanner would flag.
const fakes: [string, string][] = [
  ['Anthropic key', 'sk-' + 'ant-' + '0'.repeat(12)],
  ['Slack token', 'xox' + 'b-' + '0'.repeat(24)],
  ['HubSpot token', 'pat-' + 'eu1-' + '0'.repeat(24)],
  ['Google API key', 'AI' + 'za' + '0'.repeat(35)],
  ['Google OAuth token', 'ya' + '29.' + '0'.repeat(24)],
  ['GitHub token', 'gh' + 'p_' + '0'.repeat(36)],
  ['AWS access key', 'AK' + 'IA' + '0'.repeat(16)],
  ['private key', '-----BEGIN ' + 'RSA PRIVATE' + ' KEY-----'],
  ['JWT', ['ey' + 'J' + '0'.repeat(10), 'ey' + 'J' + '0'.repeat(10), '0'.repeat(10)].join('.')],
  ['bearer token', 'Bear' + 'er ' + '0'.repeat(24)],
  [
    'Slack webhook URL',
    ['https://hooks.slack', '.com/services/T000/B000/', '0'.repeat(24)].join(''),
  ],
  ['Slack app token', 'xa' + 'pp-' + '1-' + '0'.repeat(24)],
];

describe('lintWorkflow', () => {
  it('accepts a clean workflow', () => {
    expect(lint(text())).toEqual([]);
  });

  it('reports only invalid-json for unparsable text', () => {
    const token = 'xox' + 'b-' + '0'.repeat(24);
    const findings = lint(`{ ${token}`, 'Wrong Name.json');

    expect(findings).toEqual([
      {
        file: 'Wrong Name.json',
        rule: 'invalid-json',
        path: '$',
        message: 'file is not valid JSON',
      },
    ]);
    expect(JSON.stringify(findings)).not.toContain(token);
  });

  it.each([
    ['reformatted', JSON.stringify(base)],
    ['extra top-level key', `${JSON.stringify({ ...base, pinData: {} }, null, 2)}\n`],
    ['missing newline', text().trimEnd()],
  ])('reports not-normalized: %s', (_name, content) => {
    expect(rules(lint(content))).toEqual(['not-normalized']);
  });

  it('stops at not-normalized when the workflow cannot be normalised', () => {
    const findings = lint(JSON.stringify({ id: 'x' }), 'other.json');

    expect(rules(findings)).toEqual(['not-normalized']);
    expect(findings[0]?.path).toBe('$');
    expect(findings[0]?.message).toContain('"name"');
  });

  it.each(['short', 'has-a-dash-in-it', 'a'.repeat(33)])('reports bad-id for %s', (id) => {
    expect(rules(lint(text({ id })))).toEqual(['bad-id']);
  });

  it.each(['Sample.json', 'other.json'])('reports file-name for %s', (fileName) => {
    expect(rules(lint(text(), fileName))).toEqual(['file-name']);
  });

  it('reports file-name when the name has no usable characters', () => {
    expect(rules(lint(text({ name: '!!' })))).toEqual(['file-name']);
  });

  it('allows a credential reference', () => {
    const node = { credentials: { httpHeaderAuth: { id: '1', name: 'HubSpot' } } };

    expect(lint(text({ nodes: [node] }))).toEqual([]);
  });

  it.each([
    ['extra field', { httpHeaderAuth: { id: '1', name: 'x', data: 'planted-value' } }],
    ['not an object', { httpHeaderAuth: 'planted-value' }],
    ['an array', { httpHeaderAuth: [] }],
    ['object as name', { httpHeaderAuth: { id: '1', name: { data: 'planted-value' } } }],
    ['object as id', { httpHeaderAuth: { id: { data: 'planted-value' }, name: 'x' } }],
    ['missing name', { httpHeaderAuth: { id: '1' } }],
  ])('reports embedded-credential: %s', (_name, credentials) => {
    const findings = lint(text({ nodes: [{ credentials }] }));

    expect(rules(findings)).toEqual(['embedded-credential']);
    expect(findings[0]?.path).toBe('nodes[0].credentials.httpHeaderAuth');
    expect(JSON.stringify(findings)).not.toContain('planted');
  });

  it.each(fakes)('reports secret-pattern for a %s', (name, secret) => {
    const findings = lint(withParameters({ text: `before ${secret}` }));

    expect(findings).toEqual([
      {
        file: 'sample.json',
        rule: 'secret-pattern',
        path: 'nodes[0].parameters.text',
        message: `matches the ${name} pattern`,
      },
    ]);
  });

  it('scans object keys, without repeating the key in the finding', () => {
    const secret = 'xox' + 'b-' + '0'.repeat(24);
    const findings = lint(text({ settings: { executionOrder: 'v1', [secret]: 'a' } }));

    expect(rules(findings)).toEqual(['secret-pattern']);
    expect(JSON.stringify(findings)).not.toContain(secret);
  });

  it('keeps a secret key out of the findings below it', () => {
    const secret = 'xox' + 'b-' + '0'.repeat(24);
    const findings = lint(withParameters({ [`token ${secret}`]: 'planted-value' }));

    expect(rules(findings).sort()).toEqual(['literal-secret', 'secret-pattern']);
    expect(JSON.stringify(findings)).not.toContain(secret);
    expect(JSON.stringify(findings)).not.toContain('planted');
  });

  it('does not contain a planted bearer token in the finding', () => {
    const token = 'planted' + '7'.repeat(24);
    const findings = lint(withParameters({ text: `${'Bear' + 'er'} ${token}` }));

    expect(rules(findings)).toEqual(['secret-pattern']);
    expect(JSON.stringify(findings)).not.toContain(token.slice(0, 8));
  });

  it.each(['services', 'workflows', 'triggers'])(
    'flags a Slack %s webhook URL in a url parameter and in jsCode',
    (kind) => {
      const url = ['https://hooks.slack', `.com/${kind}/T000/B000/`, '0'.repeat(24)].join('');

      for (const parameters of [{ url }, { jsCode: `await fetch('${url}');` }]) {
        const findings = lint(withParameters(parameters));

        expect(rules(findings)).toEqual(['secret-pattern']);
        expect(JSON.stringify(findings)).not.toContain('hooks.slack');
      }
    },
  );

  it('flags a Slack app token in a url parameter and in jsCode', () => {
    const token = 'xa' + 'pp-' + '1-' + '0'.repeat(24);

    for (const parameters of [
      { url: `https://example.com/?t=${token}` },
      { jsCode: `const t = '${token}';` },
    ]) {
      expect(rules(lint(withParameters(parameters)))).toEqual(['secret-pattern']);
    }
  });

  it('does not take the end of an ordinary word for a Slack app token', () => {
    const value = 'linux' + 'app-deployment-guide-2026';

    expect(lint(withParameters({ text: value }))).toEqual([]);
  });

  it.each(['bear' + 'er', 'BEAR' + 'ER'])('flags a %s token whatever its case', (scheme) => {
    const jsCode = `const h = '${scheme} ${'0'.repeat(24)}';`;

    expect(rules(lint(withParameters({ jsCode })))).toEqual(['secret-pattern']);
  });

  it.each([
    ['name/value pair max_tokens', { name: 'max_tokens', value: '1024' }],
    ['name/value pair Max-Tokens', { name: 'Max-Tokens', value: '1024' }],
    ['parameter key maxTokens', { maxTokens: '1024' }],
  ])('allows a token count: %s', (_name, parameters) => {
    expect(lint(withParameters(parameters))).toEqual([]);
  });

  it.each(['access_token', 'max_tokens_secret'])('still rejects a literal %s', (name) => {
    const findings = lint(withParameters({ name, value: 'abc' + 'planted' }));

    expect(rules(findings)).toEqual(['literal-secret']);
  });

  it('shows a node name with spaces in a finding path', () => {
    const connections = { 'Verify signature': { note: 'bob@not-example.test' } };

    expect(lint(text({ connections }))[0]?.path).toBe('connections.Verify signature.note');
  });

  it('does not echo a name that is not a plain identifier', () => {
    const name = 'Authorization: Basic ' + 'dXNlcjpw' + 'YXNz';
    const findings = lint(withParameters({ name, value: 'planted-value' }));

    expect(findings).toEqual([
      {
        file: 'sample.json',
        rule: 'literal-secret',
        path: 'nodes[0].parameters.value',
        message: 'literal value under key "[redacted]"',
      },
    ]);
    expect(JSON.stringify(findings)).not.toContain('dXNlcjpw' + 'YXNz');
  });

  it('does not echo a key that is not a plain identifier', () => {
    const key = 'token: ' + 'dXNlcjpw' + 'YXNz';
    const findings = lint(withParameters({ [key]: 'planted-value' }));

    expect(findings[0]?.path).toBe('nodes[0].parameters.[redacted]');
    expect(JSON.stringify(findings)).not.toContain('dXNlcjpw' + 'YXNz');
  });

  it.each([
    'password',
    'passwd',
    'clientSecret',
    'token',
    'apiKey',
    'x-api_key',
    'Authorization',
    'private-key',
  ])('reports literal-secret under key %s', (key) => {
    const findings = lint(withParameters({ options: { [key]: 'planted-value' } }));

    expect(findings).toEqual([
      {
        file: 'sample.json',
        rule: 'literal-secret',
        path: `nodes[0].parameters.options.${key}`,
        message: `literal value under key "${key}"`,
      },
    ]);
  });

  it('reports literal-secret for a name/value header without repeating the value', () => {
    const value = 'abc' + 'planted'.repeat(3);
    const findings = lint(
      text({
        nodes: [
          {},
          { parameters: { headerParameters: { parameters: [{ name: 'Authorization', value }] } } },
        ],
      }),
    );

    expect(findings).toEqual([
      {
        file: 'sample.json',
        rule: 'literal-secret',
        path: 'nodes[1].parameters.headerParameters.parameters[0].value',
        message: 'literal value under key "Authorization"',
      },
    ]);
    expect(JSON.stringify(findings)).not.toContain('planted');
  });

  it.each([
    ['a header value', (value: string) => ({ name: 'Authorization', value: `=Basic ${value}` })],
    ['a value under a secret key', (value: string) => ({ token: `=${value}` })],
  ])('reports literal-secret for "=" text without braces in %s', (_name, parameters) => {
    const value = 'abc' + 'planted'.repeat(3);
    const findings = lint(withParameters(parameters(value)));

    expect(rules(findings)).toEqual(['literal-secret']);
    expect(JSON.stringify(findings)).not.toContain(value);
  });

  it.each([
    ['expression under a secret key', { token: '={{ $env.X }}' }],
    ['expression in a name/value pair', { name: 'Authorization', value: '={{ $env.X }}' }],
    ['expression with leading text', { name: 'Authorization', value: '=Bearer {{ $json.t }}' }],
    ['empty value', { token: '' }],
    ['non-string value', { token: false }],
    ['ordinary name/value pair', { name: 'Accept', value: 'application/json' }],
  ])('allows an %s', (_name, parameters) => {
    expect(lint(withParameters(parameters))).toEqual([]);
  });

  it('looks for literal secrets only inside node parameters', () => {
    expect(lint(text({ settings: { executionOrder: 'v1', ...{ token: 'abc' } } }))).toEqual([]);
  });

  it('reports non-example-email without repeating the address', () => {
    const findings = lint(withParameters({ to: 'ada@example.com, bob@not-example.test' }));

    expect(rules(findings)).toEqual(['non-example-email']);
    expect(JSON.stringify(findings)).not.toContain('not-example');
    expect(JSON.stringify(findings)).not.toContain('bob');
  });

  it.each(['ada@EXAMPLE.com', 'Write to ada@example.com.', '@n8n/n8n-nodes-langchain.agent'])(
    'allows %j',
    (value) => {
      expect(lint(withParameters({ value }))).toEqual([]);
    },
  );

  it.each(['bob@mail.example.com', 'bob@example.com.not-example.test'])('rejects %j', (value) => {
    expect(rules(lint(withParameters({ value })))).toEqual(['non-example-email']);
  });

  it('flags a foreign address with a local part longer than 64 characters', () => {
    const value = `${'a'.repeat(100)}@not-example.test`;

    expect(rules(lint(withParameters({ value })))).toEqual(['non-example-email']);
  });

  it.each([
    ['without an @', 'a'.repeat(200_000)],
    ['ending in an address', `${'a'.repeat(200_000)}@example.com`],
  ])('lints a long run %s quickly', (_name, value) => {
    const content = withParameters({ value });

    const started = performance.now();
    const findings = lint(content);

    expect(performance.now() - started).toBeLessThan(1000);
    expect(findings).toEqual([]);
  });

  it('returns every finding', () => {
    const content = withParameters({ token: 'abc', to: 'bob@not-example.test' });

    expect(rules(lint(content, 'other.json')).sort()).toEqual([
      'file-name',
      'literal-secret',
      'non-example-email',
    ]);
  });
});

describe('lintWorkflowSet', () => {
  it('reports duplicate-id on the later file', () => {
    const findings = lintWorkflowSet([
      { fileName: 'sample.json', text: text() },
      { fileName: 'second.json', text: text({ name: 'Second' }) },
    ]);

    expect(findings).toEqual([
      {
        file: 'second.json',
        rule: 'duplicate-id',
        path: 'id',
        message: expect.any(String) as string,
      },
    ]);
  });

  it('reports duplicate-name on every later file', () => {
    const findings = lintWorkflowSet(
      ['sample0000000001', 'sample0000000002', 'sample0000000003'].map((id) => ({
        fileName: 'sample.json',
        text: text({ id }),
      })),
    );

    expect(rules(findings)).toEqual(['duplicate-name', 'duplicate-name']);
  });

  it('includes the findings of each file', () => {
    expect(rules(lintWorkflowSet([{ fileName: 'a.json', text: '{' }]))).toEqual(['invalid-json']);
  });
});

describe('the committed workflows', () => {
  const directory = join(root, 'workflows');
  const files = readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .map((fileName) => ({ fileName, text: readFileSync(join(directory, fileName), 'utf8') }));

  it('include health.json and lint clean', () => {
    expect(files.map((f) => f.fileName)).toContain('health.json');
    expect(lintWorkflowSet(files)).toEqual([]);
  });
});

describe('lint-workflows CLI', () => {
  const temporary: string[] = [];

  const directoryWith = (files: Record<string, string>): string => {
    const directory = mkdtempSync(join(tmpdir(), 'workflow-lint-'));
    temporary.push(directory);
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(directory, name), content);
    }
    return directory;
  };

  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['scripts/lint-workflows.ts', ...args], {
      cwd: root,
      encoding: 'utf8',
    });

  afterAll(() => {
    for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
  });

  it('exits 0 with a count on the default directory', () => {
    const result = run();

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/\d+ workflow file/);
    expect(result.stderr).toBe('');
  });

  it('exits 1 and prints each finding for a bad file', () => {
    const result = run(directoryWith({ 'sample.json': text(), 'bad.json': '{' }));

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/^bad\.json: invalid-json at \$: .+\n$/);
    expect(result.stdout).toBe('');
  });

  it.each([
    ['an empty directory', () => directoryWith({})],
    ['a directory without .json files', () => directoryWith({ 'notes.txt': 'x' })],
    ['a missing directory', () => join(directoryWith({}), 'missing')],
  ])('exits 1 on %s', (_name, directory) => {
    const result = run(directory());

    expect(result.status).toBe(1);
    expect(result.stderr).not.toBe('');
  });
});
