// scripts/n8n/build-credentials.cjs: what goes into `n8n import:credentials`.
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync, verify, sign } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

interface Credential {
  id: string;
  name: string;
  type: string;
  data: Record<string, unknown>;
}

interface Group {
  name: string;
  required: string[];
  defaults: Record<string, string>;
  workflow: string;
}

const { buildCredentials, googleSettings, OPTIONAL_GROUPS } = createRequire(import.meta.url)(
  '../../scripts/n8n/build-credentials.cjs',
) as {
  buildCredentials: (env: Record<string, string | undefined>) => Credential[];
  googleSettings: (env: Record<string, string | undefined>) => Record<string, string> | null;
  OPTIONAL_GROUPS: Group[];
};

const SCRIPT = join(resolve(import.meta.dirname, '../..'), 'scripts/n8n/build-credentials.cjs');

// Recognisable stand-ins, not real values.
const ENV = {
  INBOUND_HMAC_SECRET: 'value-of-inbound',
  OPS_APP_HMAC_SECRET: 'value-of-ops',
  ANTHROPIC_API_KEY: 'value-of-claude',
  HUBSPOT_ACCESS_TOKEN: 'value-of-hubspot',
  SLACK_BOT_TOKEN: 'value-of-slack',
  APP_DB_PASSWORD: 'value-of-app-db',
};

const LISTING = `fixwellCredHmacIn1 (crypto)
fixwellCredHmacOp1 (crypto)
fixwellCredClaude1 (anthropicApi)
fixwellCredHubspt1 (hubspotAppToken)
fixwellCredSlack01 (slackApi)
fixwellCredAppDb01 (postgres)
`;

const LEFT_OUT =
  'left out fixwellCredImap001 (imap): IMAP_HOST, IMAP_USER and IMAP_PASSWORD are not set\n';

const GOOGLE_LEFT_OUT =
  'left out fixwellCredGoogle1 (jwtAuth): GOOGLE_SERVICE_ACCOUNT_EMAIL, ' +
  'GOOGLE_SERVICE_ACCOUNT_KEY_B64 and GOOGLE_SHEET_ID are not set\n';

// Made at run time: no key is kept in the repository.
const keyPair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const base64 = (text: string): string => Buffer.from(text).toString('base64');
const rsaKey = (modulusLength: number): string =>
  generateKeyPairSync('rsa', {
    modulusLength,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }).privateKey;

const GOOGLE = {
  GOOGLE_SERVICE_ACCOUNT_EMAIL: 'reports@example.com',
  GOOGLE_SERVICE_ACCOUNT_KEY_B64: base64(keyPair.privateKey),
  GOOGLE_SHEET_ID: 'invented_Sheet-id_1',
};

/** What of the key must never be printed: the variable, and every line of the key itself. */
const keyParts = (): string[] => [
  GOOGLE.GOOGLE_SERVICE_ACCOUNT_KEY_B64,
  ...keyPair.privateKey.split('\n').filter((line) => line && !line.startsWith('-----')),
];

const MAILBOX = {
  IMAP_HOST: 'imap.example.com',
  IMAP_USER: 'intake',
  IMAP_PASSWORD: 'value-of-mailbox',
};

describe('buildCredentials', () => {
  it('maps each variable to its credential id, type, name and field', () => {
    expect(buildCredentials(ENV)).toEqual([
      {
        id: 'fixwellCredHmacIn1',
        name: 'Website inbound HMAC',
        type: 'crypto',
        data: { hmacSecret: 'value-of-inbound' },
      },
      {
        id: 'fixwellCredHmacOp1',
        name: 'Ops app outbound HMAC',
        type: 'crypto',
        data: { hmacSecret: 'value-of-ops' },
      },
      {
        id: 'fixwellCredClaude1',
        name: 'Claude API',
        type: 'anthropicApi',
        data: { apiKey: 'value-of-claude', url: 'http://egress:8080/anthropic' },
      },
      {
        id: 'fixwellCredHubspt1',
        name: 'HubSpot private app',
        type: 'hubspotAppToken',
        data: { appToken: 'value-of-hubspot' },
      },
      {
        id: 'fixwellCredSlack01',
        name: 'Slack bot',
        type: 'slackApi',
        data: { accessToken: 'value-of-slack' },
      },
      {
        id: 'fixwellCredAppDb01',
        name: 'Fixwell app database',
        type: 'postgres',
        data: {
          host: 'postgres',
          port: 5432,
          database: 'fixwell',
          user: 'fixwell_app',
          password: 'value-of-app-db',
          ssl: 'disable',
          allowUnauthorizedCerts: false,
          maxConnections: 5,
          sshTunnel: false,
        },
      },
    ]);
  });

  it.each(Object.keys(ENV))('names %s when it is empty or unset, and no value', (variable) => {
    for (const value of ['', undefined]) {
      let message = '';
      try {
        buildCredentials({ ...ENV, [variable]: value });
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message).toContain(variable);
      expect(message).not.toContain('value-of-');
    }
  });
});

describe('the optional mailbox credential', () => {
  const mailbox = (variables: Record<string, string>): Credential | undefined =>
    buildCredentials({ ...ENV, ...variables }).find((c) => c.id === 'fixwellCredImap001');

  it.each<Record<string, string>>([{}, { IMAP_HOST: '', IMAP_USER: '', IMAP_PASSWORD: '' }])(
    'is left out when the group is %j',
    (variables) => {
      expect(buildCredentials({ ...ENV, ...variables })).toEqual(buildCredentials(ENV));
      expect(mailbox(variables)).toBeUndefined();
    },
  );

  it('comes after the others, on TLS port 993 by default', () => {
    const credentials = buildCredentials({ ...ENV, ...MAILBOX, IMAP_PORT: '', IMAP_SECURE: '' });

    expect(credentials.slice(0, -1)).toEqual(buildCredentials(ENV));
    expect(credentials.at(-1)).toEqual({
      id: 'fixwellCredImap001',
      name: 'Fixwell mailbox',
      type: 'imap',
      data: {
        user: 'intake',
        password: 'value-of-mailbox',
        host: 'imap.example.com',
        port: 993,
        secure: true,
        allowUnauthorizedCerts: false,
      },
    });
  });

  it('takes the port and the plain connection of the local mail server', () => {
    const data = mailbox({ ...MAILBOX, IMAP_PORT: '3143', IMAP_SECURE: 'false' })?.data;

    expect(data).toMatchObject({ port: 3143, secure: false, allowUnauthorizedCerts: false });
  });

  it.each(['1', '65535'])('accepts port %s', (port) => {
    expect(mailbox({ ...MAILBOX, IMAP_PORT: port })?.data['port']).toBe(Number(port));
  });

  it.each(['0', '65536', '-1', '99.5', '1e3', ' 993', 'imaps'])('refuses port %j', (port) => {
    expect(() => mailbox({ ...MAILBOX, IMAP_PORT: port })).toThrow(
      'IMAP_PORT is not an integer from 1 to 65535',
    );
  });

  it.each(['TRUE', 'yes', '0'])('refuses IMAP_SECURE %j', (secure) => {
    expect(() => mailbox({ ...MAILBOX, IMAP_SECURE: secure })).toThrow(
      'IMAP_SECURE is not true or false',
    );
  });

  it('is left out when all three are blank', () => {
    const blank = { IMAP_HOST: '   ', IMAP_USER: ' ', IMAP_PASSWORD: '\t \n' };

    expect(mailbox(blank)).toBeUndefined();
    const output = execFileSync(process.execPath, [SCRIPT, '--list'], {
      env: { PATH: process.env['PATH'], ...ENV, ...blank },
      encoding: 'utf8',
    });
    expect(output).toBe(`${LISTING}${LEFT_OUT}${GOOGLE_LEFT_OUT}`);
  });

  it('stores the host and the login trimmed, the password exactly as given', () => {
    const data = mailbox({
      IMAP_HOST: ' imap.example.com\n',
      IMAP_USER: '\tintake ',
      IMAP_PASSWORD: ' value-of-mailbox ',
    })?.data;

    expect(data).toMatchObject({
      host: 'imap.example.com',
      user: 'intake',
      password: ' value-of-mailbox ',
    });
  });

  // A typo must not wait for the day the mailbox is configured.
  it('checks the port and the flag without a mailbox too', () => {
    expect(() => mailbox({ IMAP_PORT: 'imaps' })).toThrow('IMAP_PORT');
    expect(() => mailbox({ IMAP_SECURE: 'yes' })).toThrow('IMAP_SECURE');
  });
});

describe('build-credentials.cjs as a script', () => {
  const env = { PATH: process.env['PATH'], ...ENV };

  it('prints the credentials as JSON', () => {
    const output = execFileSync(process.execPath, [SCRIPT], { env, encoding: 'utf8' });

    expect(JSON.parse(output)).toEqual(buildCredentials(ENV));
  });

  it('lists ids and types only, without needing any variable', () => {
    const output = execFileSync(process.execPath, [SCRIPT, '--list'], {
      env: { PATH: process.env['PATH'] },
      encoding: 'utf8',
    });

    expect(output).toBe(`${LISTING}${LEFT_OUT}${GOOGLE_LEFT_OUT}`);
  });

  it('lists the mailbox credential as created when the group is set, without a value', () => {
    const output = execFileSync(process.execPath, [SCRIPT, '--list'], {
      env: { ...env, ...MAILBOX },
      encoding: 'utf8',
    });

    expect(output).toBe(`${LISTING}fixwellCredImap001 (imap)\n${GOOGLE_LEFT_OUT}`);
  });

  // The publish scripts ask this, so that they and the credentials cannot disagree.
  it.each([
    ['yes', MAILBOX],
    ['no', {}],
    ['no', { IMAP_HOST: ' ', IMAP_USER: '', IMAP_PASSWORD: '\t' }],
    ['no', { ...MAILBOX, IMAP_PASSWORD: ' ' }],
  ])('answers "%s" to --configured mailbox for %o', (answer, variables) => {
    const output = execFileSync(process.execPath, [SCRIPT, '--configured', 'mailbox'], {
      env: { PATH: process.env['PATH'], ...variables },
      encoding: 'utf8',
    });

    expect(output).toBe(`${answer}\n`);
  });

  it('masks the mailbox password, and not the host or the login', () => {
    const output = execFileSync(process.execPath, [SCRIPT, '--mask'], {
      env: { ...env, ...MAILBOX },
      encoding: 'utf8',
      input: 'intake at imap.example.com used value-of-mailbox\n',
    });

    expect(output).toBe('intake at imap.example.com used [masked]\n');
  });

  it.each([
    [{ IMAP_HOST: 'imap.example.com' }, 'IMAP_USER, IMAP_PASSWORD'],
    [{ IMAP_PASSWORD: 'value-of-mailbox' }, 'IMAP_HOST, IMAP_USER'],
    [{ ...MAILBOX, IMAP_USER: '' }, 'IMAP_USER'],
    [{ ...MAILBOX, IMAP_HOST: '   ' }, 'IMAP_HOST'],
  ])('fails on a partly set mailbox group %j, naming %s and no value', (mailbox, missing) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT], {
      env: { ...env, ...mailbox },
      encoding: 'utf8',
    });

    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toBe(
      `${missing} not set or empty: set all of IMAP_HOST, IMAP_USER and IMAP_PASSWORD, or none\n`,
    );
  });

  it('masks the secrets in the text on its standard input', () => {
    const output = execFileSync(process.execPath, [SCRIPT, '--mask'], {
      env,
      encoding: 'utf8',
      input: `bad value value-of-slack and ${Object.values(ENV).join(' ')}\n`,
    });

    expect(output).toBe(
      'bad value [masked] and [masked] [masked] [masked] [masked] [masked] [masked]\n',
    );
  });

  const masked = (secrets: Partial<typeof ENV>, input: string): string =>
    execFileSync(process.execPath, [SCRIPT, '--mask'], {
      env: { ...env, ...secrets },
      encoding: 'utf8',
      input,
    });

  it('masks a secret also in the form it takes inside JSON', () => {
    const secret = 'quote"back\\slash';
    const input = `${secret} ${JSON.stringify({ apiKey: secret })}\n`;

    expect(masked({ ANTHROPIC_API_KEY: secret }, input)).toBe('[masked] {"apiKey":"[masked]"}\n');
  });

  it('masks the whole of a secret that begins with another one', () => {
    const secrets = { INBOUND_HMAC_SECRET: 'abc', OPS_APP_HMAC_SECRET: 'abcTAIL' };

    expect(masked(secrets, 'abcTAIL abc\n')).toBe('[masked] [masked]\n');
  });

  it('leaves the text alone when a secret is empty', () => {
    expect(masked({ SLACK_BOT_TOKEN: '' }, 'nothing secret\n')).toBe('nothing secret\n');
  });

  it('fails on a missing variable, naming it and printing nothing else', () => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT], {
      env: { ...env, SLACK_BOT_TOKEN: '' },
      encoding: 'utf8',
    });

    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toBe('SLACK_BOT_TOKEN is not set or empty\n');
  });
});

describe('the optional Google service-account credential', () => {
  const google = (variables: Record<string, string>): Credential | undefined =>
    buildCredentials({ ...ENV, ...variables }).find((c) => c.id === 'fixwellCredGoogle1');

  const run = (args: string[], variables: Record<string, string>, input?: string) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      env: { PATH: process.env['PATH'], ...ENV, ...variables },
      encoding: 'utf8',
      ...(input === undefined ? {} : { input }),
    });

  it.each<Record<string, string>>([
    {},
    {
      GOOGLE_SERVICE_ACCOUNT_EMAIL: ' ',
      GOOGLE_SERVICE_ACCOUNT_KEY_B64: '',
      GOOGLE_SHEET_ID: '\t\n',
    },
  ])('is left out when the group is %j', (variables) => {
    expect(buildCredentials({ ...ENV, ...variables })).toEqual(buildCredentials(ENV));
    expect(googleSettings(variables)).toBeNull();
  });

  it('holds the decoded key and the public key derived from it', () => {
    expect(google(GOOGLE)).toEqual({
      id: 'fixwellCredGoogle1',
      name: 'Google service account',
      type: 'jwtAuth',
      data: {
        keyType: 'pemKey',
        privateKey: keyPair.privateKey,
        publicKey: keyPair.publicKey,
        algorithm: 'RS256',
      },
    });
    const data = google(GOOGLE)?.data as { privateKey: string; publicKey: string };
    const signature = sign('sha256', Buffer.from('x'), data.privateKey);
    expect(verify('sha256', Buffer.from('x'), data.publicKey, signature)).toBe(true);
  });

  it('comes after the mailbox', () => {
    const ids = buildCredentials({ ...ENV, ...MAILBOX, ...GOOGLE }).map((c) => c.id);

    expect(ids.slice(-2)).toEqual(['fixwellCredImap001', 'fixwellCredGoogle1']);
  });

  it('gives the settings trimmed, with the default range', () => {
    const variables = {
      ...GOOGLE,
      GOOGLE_SERVICE_ACCOUNT_EMAIL: ' reports@example.com\n',
      GOOGLE_SHEET_ID: ' invented_Sheet-id_1 ',
    };

    expect(googleSettings({ ...variables, GOOGLE_SHEET_RANGE: ' ' })).toEqual({
      email: 'reports@example.com',
      sheetId: 'invented_Sheet-id_1',
      range: 'Daily!A:K',
    });
    expect(googleSettings({ ...variables, GOOGLE_SHEET_RANGE: "'My Sheet'!A:K" })).toMatchObject({
      range: "'My Sheet'!A:K",
    });
  });

  it.each(['a', 'a'.repeat(200)])('accepts the sheet id %s', (id) => {
    expect(googleSettings({ ...GOOGLE, GOOGLE_SHEET_ID: id })?.['sheetId']).toBe(id);
  });

  it.each([
    [{ GOOGLE_SERVICE_ACCOUNT_EMAIL: 'x@example.com' }, 'KEY_B64, GOOGLE_SHEET_ID'],
    [{ ...GOOGLE, GOOGLE_SERVICE_ACCOUNT_KEY_B64: ' ' }, 'KEY_B64'],
    [{ ...GOOGLE, GOOGLE_SHEET_ID: '' }, 'SHEET_ID'],
  ])('fails on a partly set group, naming what is missing: %#', (variables, missing) => {
    const names = missing
      .split(', ')
      .map((name) =>
        name.startsWith('GOOGLE')
          ? name
          : name === 'SHEET_ID'
            ? 'GOOGLE_SHEET_ID'
            : `GOOGLE_SERVICE_ACCOUNT_${name}`,
      );

    const { status, stdout, stderr } = run([], variables);

    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toBe(
      `${names.join(', ')} not set or empty: set all of GOOGLE_SERVICE_ACCOUNT_EMAIL, ` +
        'GOOGLE_SERVICE_ACCOUNT_KEY_B64 and GOOGLE_SHEET_ID, or none\n',
    );
  });

  const ecKey = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }).privateKey;

  it.each([
    ['GOOGLE_SERVICE_ACCOUNT_EMAIL', 'not-an-address'],
    ['GOOGLE_SERVICE_ACCOUNT_EMAIL', 'two words@example.com'],
    ['GOOGLE_SERVICE_ACCOUNT_KEY_B64', base64('not a key')],
    ['GOOGLE_SERVICE_ACCOUNT_KEY_B64', base64(keyPair.publicKey)],
    ['GOOGLE_SERVICE_ACCOUNT_KEY_B64', base64(ecKey)],
    ['GOOGLE_SERVICE_ACCOUNT_KEY_B64', base64(keyPair.privateKey.slice(0, 200))],
    ['GOOGLE_SHEET_ID', 'a/b'],
    ['GOOGLE_SHEET_ID', 'a'.repeat(201)],
    ['GOOGLE_SHEET_RANGE', 'a'.repeat(101)],
    ['GOOGLE_SHEET_RANGE', 'Daily\u0007!A:K'],
  ])('refuses a bad %s, naming it and printing no value', (variable, value) => {
    const { status, stdout, stderr } = run([], { ...GOOGLE, [variable]: value });

    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toMatch(new RegExp(`^${variable} is not [^\n]*\n$`));
    expect(stderr).not.toContain(value);
  });

  // A typo must not wait for the day the sheet is configured.
  it('checks the range without the group too', () => {
    expect(() => google({ GOOGLE_SHEET_RANGE: 'a'.repeat(101) })).toThrow('GOOGLE_SHEET_RANGE');
  });

  it('is listed, and answers --configured google', () => {
    expect(run(['--list'], GOOGLE).stdout).toBe(
      `${LISTING}${LEFT_OUT}fixwellCredGoogle1 (jwtAuth)\n`,
    );
    expect(run(['--configured', 'google'], GOOGLE).stdout).toBe('yes\n');
    expect(run(['--configured', 'google'], {}).stdout).toBe('no\n');
    expect(run(['--configured', 'google'], { ...GOOGLE, GOOGLE_SHEET_ID: ' ' }).stdout).toBe(
      'no\n',
    );
  });

  it.each([[['--configured']], [['--configured', 'nothing']], [['--has-mailbox-typo']]])(
    'answers nothing to %j',
    (args) => {
      const { status, stdout } = run(args, {});

      expect(status).not.toBe(0);
      expect(stdout).toBe('');
    },
  );

  it('masks the variable, the decoded key and each of its lines', () => {
    const wrapped = (keyPair.privateKey.match(/[^\n]+/g) ?? []).join(' | ');
    const input = [
      ...keyParts(),
      keyPair.privateKey,
      JSON.stringify({ privateKey: keyPair.privateKey }),
      wrapped,
    ].join('\n');

    const { stdout } = run(['--mask'], GOOGLE, input);

    for (const part of keyParts()) expect(stdout.includes(part)).toBe(false);
    expect(stdout).toContain('[masked]');
  });

  it('does not treat what is no key as lines of one', () => {
    const { stdout } = run(
      ['--mask'],
      { ...GOOGLE, GOOGLE_SERVICE_ACCOUNT_KEY_B64: base64('e') },
      'nothing secret here\n',
    );

    expect(stdout).toBe('nothing secret here\n');
  });
});

describe('the optional groups', () => {
  it('names, per group, the variables and the workflow it gates', () => {
    expect(
      OPTIONAL_GROUPS.map(({ name, required, defaults, workflow }) => ({
        name,
        required,
        defaults,
        workflow,
      })),
    ).toEqual([
      {
        name: 'mailbox',
        required: ['IMAP_HOST', 'IMAP_USER', 'IMAP_PASSWORD'],
        defaults: { IMAP_PORT: '993', IMAP_SECURE: 'true' },
        workflow: 'fixwellMailbox001',
      },
      {
        name: 'google',
        required: [
          'GOOGLE_SERVICE_ACCOUNT_EMAIL',
          'GOOGLE_SERVICE_ACCOUNT_KEY_B64',
          'GOOGLE_SHEET_ID',
        ],
        defaults: { GOOGLE_SHEET_RANGE: 'Daily!A:K' },
        workflow: 'fixwellReport0001',
      },
    ]);
  });
});

// n8n signs through a library that refuses a shorter RS256 key, at night, long after the start.
describe('the size of the service account key', () => {
  const withKey = (modulusLength: number) => ({
    ...ENV,
    ...GOOGLE,
    GOOGLE_SERVICE_ACCOUNT_KEY_B64: base64(rsaKey(modulusLength)),
  });

  it('refuses 1024 bits, naming the minimum and not the key', () => {
    expect(() => buildCredentials(withKey(1024))).toThrow(
      'GOOGLE_SERVICE_ACCOUNT_KEY_B64 is not a base64-encoded RSA private key in PEM form of at least 2048 bits',
    );
  });

  it('takes 2048 bits', () => {
    expect(buildCredentials(withKey(2048)).map(({ id }) => id)).toContain('fixwellCredGoogle1');
  });
});

// Two files hold the ids of the workflows that only a configured installation publishes.
describe('the gated workflows', () => {
  it('are the same for the shell scripts and for the credential builder', () => {
    const inShell = execFileSync(
      'sh',
      ['-c', '. scripts/lib/workflow-ids.sh && printf "%s\\n" "$GATED_WORKFLOWS"'],
      { cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8' },
    )
      .split('\n')
      .filter(Boolean);
    const inBuilder = OPTIONAL_GROUPS.map(({ name, workflow }) => `${workflow} ${name}`);

    expect(
      {
        missingFromWorkflowIdsSh: inBuilder.filter((entry) => !inShell.includes(entry)),
        missingFromBuildCredentialsCjs: inShell.filter((entry) => !inBuilder.includes(entry)),
      },
      'scripts/lib/workflow-ids.sh and scripts/n8n/build-credentials.cjs differ ("<id> <group>")',
    ).toEqual({ missingFromWorkflowIdsSh: [], missingFromBuildCredentialsCjs: [] });
  });
});
