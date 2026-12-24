// scripts/n8n/build-credentials.cjs: what goes into `n8n import:credentials`.
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

interface Credential {
  id: string;
  name: string;
  type: string;
  data: Record<string, unknown>;
}

const { buildCredentials } = createRequire(import.meta.url)(
  '../../scripts/n8n/build-credentials.cjs',
) as { buildCredentials: (env: Record<string, string | undefined>) => Credential[] };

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
    expect(output).toBe(`${LISTING}${LEFT_OUT}`);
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

    expect(output).toBe(`${LISTING}${LEFT_OUT}`);
  });

  it('lists the mailbox credential as created when the group is set, without a value', () => {
    const output = execFileSync(process.execPath, [SCRIPT, '--list'], {
      env: { ...env, ...MAILBOX },
      encoding: 'utf8',
    });

    expect(output).toBe(`${LISTING}fixwellCredImap001 (imap)\n`);
  });

  // The publish scripts ask this, so that they and the credentials cannot disagree.
  it.each([
    ['yes', MAILBOX],
    ['no', {}],
    ['no', { IMAP_HOST: ' ', IMAP_USER: '', IMAP_PASSWORD: '\t' }],
    ['no', { ...MAILBOX, IMAP_PASSWORD: ' ' }],
  ])('answers "%s" to --has-mailbox for %o', (answer, variables) => {
    const output = execFileSync(process.execPath, [SCRIPT, '--has-mailbox'], {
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
