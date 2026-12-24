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

    expect(output).toBe(LISTING);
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
