// scripts/import-credentials.sh against a stand-in for `docker`: the script it runs in the
// container is run for real, with a stand-in for `n8n`.
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ROOT, run, type Result } from '../integration/env.ts';

const DOCKER_STUB = `#!/bin/sh
printf '%s\\n' "$*" >>"$STUB_LOG"
if [ "$*" != 'compose exec -T n8n sh /fixwell/import-credentials-inner.sh' ]; then
  echo "stub: unexpected call: $*" >&2
  exit 64
fi
sed "s#/fixwell/#$STUB_SCRIPTS/#g" "$STUB_SCRIPTS/import-credentials-inner.sh" | sh -s
`;

// Records the file it was given; on failure it echoes the content, as a worst case.
const N8N_STUB = `#!/bin/sh
printf 'n8n %s\\n' "$1" >>"$STUB_LOG"
file=\${2#--input=}
printf '%s' "$file" >"$STUB_LOG.input"
ls -l "$file" | cut -c1-10 >"$STUB_LOG.mode"
if [ "$STUB_IMPORT_EXIT" != 0 ]; then
  echo 'stub: import refused'
  cat "$file"
fi
exit "$STUB_IMPORT_EXIT"
`;

// Recognisable stand-ins, not real values.
const SECRETS = {
  INBOUND_HMAC_SECRET: 'value-of-inbound',
  OPS_APP_HMAC_SECRET: 'value-of-ops',
  ANTHROPIC_API_KEY: 'value-of-claude',
  HUBSPOT_ACCESS_TOKEN: 'value-of-hubspot',
  SLACK_BOT_TOKEN: 'value-of-slack',
  APP_DB_PASSWORD: 'value-of-app-db',
};

describe('import-credentials.sh', { timeout: 30_000 }, () => {
  let directory: string;
  let log: string;

  const importCredentials = (stub: Record<string, string> = {}): Promise<Result> =>
    run(
      'sh',
      ['scripts/import-credentials.sh'],
      {
        ...process.env,
        ...SECRETS,
        // A mailbox set in the shell that runs the tests must not change what is printed.
        IMAP_HOST: '',
        IMAP_USER: '',
        IMAP_PASSWORD: '',
        IMAP_PORT: '',
        IMAP_SECURE: '',
        GOOGLE_SERVICE_ACCOUNT_EMAIL: '',
        GOOGLE_SERVICE_ACCOUNT_KEY_B64: '',
        GOOGLE_SHEET_ID: '',
        GOOGLE_SHEET_RANGE: '',
        PATH: `${directory}${delimiter}${process.env['PATH'] ?? ''}`,
        STUB_LOG: log,
        STUB_SCRIPTS: join(ROOT, 'scripts/n8n'),
        STUB_IMPORT_EXIT: '0',
        ...stub,
      },
      20_000,
    );

  const inputFile = (): string => readFileSync(`${log}.input`, 'utf8');

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'fixwell-credentials-'));
    log = join(directory, 'calls.log');
    writeFileSync(log, '');
    writeFileSync(join(directory, 'docker'), DOCKER_STUB, { mode: 0o755 });
    writeFileSync(join(directory, 'n8n'), N8N_STUB, { mode: 0o755 });
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('imports from a private temporary file, removes it and prints ids and types', async () => {
    const result = await importCredentials();

    // Exact output: run() would turn a leaked value into ***.
    expect(result).toEqual({
      code: 0,
      stdout: [
        'imported fixwellCredHmacIn1 (crypto)',
        'imported fixwellCredHmacOp1 (crypto)',
        'imported fixwellCredClaude1 (anthropicApi)',
        'imported fixwellCredHubspt1 (hubspotAppToken)',
        'imported fixwellCredSlack01 (slackApi)',
        'imported fixwellCredAppDb01 (postgres)',
        'left out fixwellCredImap001 (imap): IMAP_HOST, IMAP_USER and IMAP_PASSWORD are not set',
        'left out fixwellCredGoogle1 (jwtAuth): GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_SERVICE_ACCOUNT_KEY_B64 and GOOGLE_SHEET_ID are not set',
        '',
      ].join('\n'),
      stderr: '',
    });
    expect(readFileSync(`${log}.mode`, 'utf8').trim()).toBe('-rw-------');
    expect(existsSync(inputFile())).toBe(false);
  });

  it('creates the mailbox credential when its variables are set', async () => {
    const result = await importCredentials({
      IMAP_HOST: 'imap.example.com',
      IMAP_USER: 'intake',
      IMAP_PASSWORD: 'value-of-mailbox',
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('\nimported fixwellCredImap001 (imap)\n');
    expect(result.stdout).not.toContain('left out fixwellCredImap001');
  });

  it('propagates a failed import, masked, and still removes the file', async () => {
    const result = await importCredentials({ STUB_IMPORT_EXIT: '3' });

    expect(result.code).toBe(3);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('stub: import refused');
    expect(result.stderr).toContain('"hmacSecret":"[masked]"');
    // run() turns a secret that got through into ***, so this covers every one of them.
    expect(`${result.stdout}${result.stderr}`).not.toContain('***');
    expect(existsSync(inputFile())).toBe(false);
  });

  it('keeps the Google key out of the output of a failed import, line by line', async () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const encoded = Buffer.from(privateKey).toString('base64');

    const result = await importCredentials({
      STUB_IMPORT_EXIT: '3',
      GOOGLE_SERVICE_ACCOUNT_EMAIL: 'reports@example.com',
      GOOGLE_SERVICE_ACCOUNT_KEY_B64: encoded,
      GOOGLE_SHEET_ID: 'invented-sheet',
    });

    expect(result.code).toBe(3);
    expect(result.stderr).toContain('"privateKey":"[masked]"');
    const output = `${result.stdout}${result.stderr}`;
    const lines = privateKey.split('\n').filter((line) => line && !line.startsWith('-----'));
    expect(lines.length).toBeGreaterThan(20);
    // Booleans: a failure must not print the key.
    expect([encoded, ...lines].filter((part) => output.includes(part)).length).toBe(0);
  });

  it('stops before the import when a variable is empty', async () => {
    const result = await importCredentials({ HUBSPOT_ACCESS_TOKEN: '' });

    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('HUBSPOT_ACCESS_TOKEN is not set or empty\n');
    expect(readFileSync(log, 'utf8')).not.toContain('n8n import:credentials');
  });
});
