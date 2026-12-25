// The credentials that scripts/import-credentials.sh creates, and the outbound address rule of
// the workflows that will use them.
import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, inject, it } from 'vitest';

import { ownerSession } from '../helpers/executions.ts';
import { CLI_TIMEOUT_MS, compose, runScript, succeeded, type Result } from './env.ts';

const { env, n8nUrl, mocksUrl, googlePublicKey } = inject('stack');

const EXPECTED = [
  ['fixwellCredAppDb01', 'postgres', 'Fixwell app database'],
  ['fixwellCredClaude1', 'anthropicApi', 'Claude API'],
  ['fixwellCredGoogle1', 'jwtAuth', 'Google service account'],
  ['fixwellCredHmacIn1', 'crypto', 'Website inbound HMAC'],
  ['fixwellCredHmacOp1', 'crypto', 'Ops app outbound HMAC'],
  ['fixwellCredHubspt1', 'hubspotAppToken', 'HubSpot private app'],
  ['fixwellCredImap001', 'imap', 'Fixwell mailbox'],
  ['fixwellCredSlack01', 'slackApi', 'Slack bot'],
] as const;

// [credential id, field of its data, variable the value comes from]
const SECRET_FIELDS = [
  ['fixwellCredHmacIn1', 'hmacSecret', 'INBOUND_HMAC_SECRET'],
  ['fixwellCredHmacOp1', 'hmacSecret', 'OPS_APP_HMAC_SECRET'],
  ['fixwellCredClaude1', 'apiKey', 'ANTHROPIC_API_KEY'],
  ['fixwellCredHubspt1', 'appToken', 'HUBSPOT_ACCESS_TOKEN'],
  ['fixwellCredSlack01', 'accessToken', 'SLACK_BOT_TOKEN'],
  ['fixwellCredAppDb01', 'password', 'APP_DB_PASSWORD'],
  ['fixwellCredImap001', 'password', 'IMAP_PASSWORD'],
] as const;

interface Exported {
  id: string;
  type: string;
  name: string;
  /** Field name to the SHA-256 of its value. */
  data: Record<string, string>;
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

const inN8n = (args: string[], flags: string[] = []): Promise<Result> =>
  compose(env, ['exec', '-T', ...flags, 'n8n', ...args], CLI_TIMEOUT_MS);

// Runs in the container, so that the decrypted values never leave it.
const HASH_EXPORT = `
const { createHash } = require('node:crypto');
const list = JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8'));
const hash = (value) => createHash('sha256').update(String(value)).digest('hex');
console.log(JSON.stringify(list.map(({ id, type, name, data }) => ({
  id, type, name,
  data: Object.fromEntries(Object.entries(data).map(([key, value]) => [key, hash(value)])),
}))));
`;

async function exportCredentials(): Promise<Exported[]> {
  const file = '/tmp/credentials-export.json';
  try {
    succeeded(
      await inN8n([
        'sh',
        '-c',
        `umask 077; n8n export:credentials --all --decrypted --output=${file}`,
      ]),
    );
    const output = succeeded(await inN8n(['node', '-e', HASH_EXPORT, file]));
    return (JSON.parse(output) as Exported[]).sort((a, b) => a.id.localeCompare(b.id));
  } finally {
    succeeded(await inN8n(['rm', '-f', file]));
  }
}

const identity = ({ id, type, name }: Exported): string[] => [id, type, name];

describe('credentials', { timeout: 4 * CLI_TIMEOUT_MS }, () => {
  // Imported once by the global setup.
  it('holds exactly the eight, each with the value of its variable', async () => {
    const credentials = await exportCredentials();

    expect(credentials.map(identity)).toEqual(EXPECTED);
    for (const [id, field, variable] of SECRET_FIELDS) {
      const data = credentials.find((c) => c.id === id)?.data;
      // Hashes only: a failure must not print a value.
      expect(data?.[field] === sha256(env[variable] ?? ''), `${id} ${field}`).toBe(true);
    }
    const claude = credentials.find((c) => c.id === 'fixwellCredClaude1');
    expect(claude?.data['url']).toBe(sha256('http://egress:8080/anthropic'));
    const google = credentials.find((c) => c.id === 'fixwellCredGoogle1');
    const privateKey = Buffer.from(env['GOOGLE_SERVICE_ACCOUNT_KEY_B64'] ?? '', 'base64');
    expect(google?.data).toMatchObject({
      keyType: sha256('pemKey'),
      privateKey: sha256(privateKey.toString('utf8')),
      publicKey: sha256(googlePublicKey),
      algorithm: sha256('RS256'),
    });
    const mailbox = credentials.find((c) => c.id === 'fixwellCredImap001');
    expect(mailbox?.data).toMatchObject({
      user: sha256('intake'),
      host: sha256('mail'),
      port: sha256('3143'),
      secure: sha256('false'),
      allowUnauthorizedCerts: sha256('false'),
    });
  });

  it('updates them in place on a second import, without printing a value', async () => {
    const result = await runScript(env, 'scripts/import-credentials.sh');

    expect(result.code).toBe(0);
    // run() replaces any generated secret in the output with ***.
    expect(`${result.stdout}${result.stderr}`).not.toContain('***');
    expect(result.stdout.trim().split('\n').sort()).toEqual(
      EXPECTED.map(([id, type]) => `imported ${id} (${type})`),
    );
    expect((await exportCredentials()).map(identity)).toEqual(EXPECTED);
  });
});

describe('a malformed credentials file', { timeout: 4 * CLI_TIMEOUT_MS }, () => {
  // What scripts/n8n/import-credentials-inner.sh relies on to notice a failed import.
  it('makes the import exit with an error and changes nothing', async () => {
    const file = '/tmp/credentials-malformed.json';
    let result: Result;
    try {
      succeeded(await inN8n(['sh', '-c', `printf '{' >${file}`]));
      result = await inN8n(['n8n', 'import:credentials', `--input=${file}`]);
    } finally {
      succeeded(await inN8n(['rm', '-f', file]));
    }

    expect(result.code).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain(
      'An error occurred while importing credentials',
    );
    expect((await exportCredentials()).map(identity)).toEqual(EXPECTED);
  });
});

/** A manual trigger followed by one GET: not committed, it exists for the length of a test. */
function probeWorkflow(id: string, url: string): string {
  return JSON.stringify([
    {
      id,
      name: 'Throwaway SSRF probe',
      nodes: [
        {
          id: '00000000-0000-4000-8000-000000000001',
          name: 'Start',
          type: 'n8n-nodes-base.manualTrigger',
          typeVersion: 1,
          position: [0, 0],
          parameters: {},
        },
        {
          id: '00000000-0000-4000-8000-000000000002',
          name: 'Call',
          type: 'n8n-nodes-base.httpRequest',
          typeVersion: 4.5,
          position: [220, 0],
          parameters: { url, options: { timeout: 10_000 } },
        },
      ],
      connections: { Start: { main: [[{ node: 'Call', type: 'main', index: 0 }]] } },
      settings: { executionOrder: 'v1' },
    },
  ]);
}

// The CLI cannot delete a workflow; the REST API can, once it is archived.
async function deleteWorkflow(id: string): Promise<void> {
  const cookie = await ownerSession();

  for (const [method, path] of [
    ['POST', `/rest/workflows/${id}/archive`],
    ['DELETE', `/rest/workflows/${id}`],
  ] as const) {
    const response = await fetch(`${n8nUrl}${path}`, { method, headers: { cookie } });
    await response.body?.cancel();
    expect(response.status, `${method} ${path}`).toBe(200);
  }
}

/** Imports the probe, executes it in a CLI process and removes it again. */
async function probe(id: string, url: string): Promise<Result> {
  succeeded(
    await inN8n([
      'sh',
      '-c',
      'printf %s "$1" >/tmp/probe.json && n8n import:workflow --input=/tmp/probe.json',
      'sh',
      probeWorkflow(id, url),
    ]),
  );
  try {
    // The server in this container already holds the default task broker port.
    return await inN8n(['n8n', 'execute', `--id=${id}`], ['-e', 'N8N_RUNNERS_BROKER_PORT=5690']);
  } finally {
    await deleteWorkflow(id);
  }
}

describe('outbound requests of a workflow', { timeout: 4 * CLI_TIMEOUT_MS }, () => {
  beforeAll(async () => {
    const response = await fetch(`${mocksUrl}/__control/state`, { method: 'DELETE' });
    expect(response.status).toBe(204);
  });

  it('reach the egress host', async () => {
    succeeded(await probe('ssrfProbeAllowed1', 'http://egress:8080/ssrf-probe/x'));

    const response = await fetch(`${mocksUrl}/__control/requests?service=ssrf-probe`);
    expect(await response.json()).toMatchObject({ requests: [{ method: 'GET', path: '/x' }] });
  });

  it('are refused for any other private address', async () => {
    const result = await probe('ssrfProbeRefused1', 'http://postgres:5432/');

    expect(result.code).not.toBe(0);
    // The words of the guard, not those of a failed connection to a port that does not speak HTTP.
    const output = `${result.stdout}${result.stderr}`;
    expect(output).toContain(
      'The request was blocked because it resolves to a restricted IP address',
    );
    expect(output).toContain('Server-Side Request Forgery (SSRF)');
  });
});
