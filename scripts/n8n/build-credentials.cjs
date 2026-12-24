// Turns environment variables into the input of `n8n import:credentials`. Runs inside the n8n
// container, so: CommonJS, Node built-ins only. The ids are fixed: workflows refer to them.
//
//   node build-credentials.cjs         the credentials as JSON (secret: only ever into a file)
//   node build-credentials.cjs --list  "<id> (<type>)" per credential, no values
//   node build-credentials.cjs --mask  standard input with the secret values masked
'use strict';

const CREDENTIALS = [
  {
    id: 'fixwellCredHmacIn1',
    name: 'Website inbound HMAC',
    type: 'crypto',
    variable: 'INBOUND_HMAC_SECRET',
    data: (hmacSecret) => ({ hmacSecret }),
  },
  {
    id: 'fixwellCredHmacOp1',
    name: 'Ops app outbound HMAC',
    type: 'crypto',
    variable: 'OPS_APP_HMAC_SECRET',
    data: (hmacSecret) => ({ hmacSecret }),
  },
  {
    id: 'fixwellCredClaude1',
    name: 'Claude API',
    type: 'anthropicApi',
    variable: 'ANTHROPIC_API_KEY',
    data: (apiKey) => ({ apiKey, url: 'http://egress:8080/anthropic' }),
  },
  {
    id: 'fixwellCredHubspt1',
    name: 'HubSpot private app',
    type: 'hubspotAppToken',
    variable: 'HUBSPOT_ACCESS_TOKEN',
    data: (appToken) => ({ appToken }),
  },
  {
    id: 'fixwellCredSlack01',
    name: 'Slack bot',
    type: 'slackApi',
    variable: 'SLACK_BOT_TOKEN',
    data: (accessToken) => ({ accessToken }),
  },
  {
    id: 'fixwellCredAppDb01',
    name: 'Fixwell app database',
    type: 'postgres',
    variable: 'APP_DB_PASSWORD',
    data: (password) => ({
      host: 'postgres',
      port: 5432,
      database: 'fixwell',
      user: 'fixwell_app',
      password,
      ssl: 'disable',
      allowUnauthorizedCerts: false,
      maxConnections: 5,
      sshTunnel: false,
    }),
  },
];

function buildCredentials(env) {
  return CREDENTIALS.map(({ id, name, type, variable, data }) => {
    const value = env[variable];
    if (!value) throw new Error(`${variable} is not set or empty`);
    return { id, name, type, data: data(value) };
  });
}

// Each value both as it is and as it reads inside JSON, the longest first: a value that is part of
// another one would otherwise leave the rest of that one behind.
function mask(text, env) {
  const forms = CREDENTIALS.map(({ variable }) => env[variable])
    .filter(Boolean)
    .flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]);
  return forms
    .sort((a, b) => b.length - a.length)
    .reduce((masked, form) => masked.replaceAll(form, '[masked]'), text);
}

function main(mode) {
  if (mode === '--list') {
    for (const { id, type } of CREDENTIALS) process.stdout.write(`${id} (${type})\n`);
  } else if (mode === '--mask') {
    process.stdout.write(mask(require('node:fs').readFileSync(0, 'utf8'), process.env));
  } else {
    try {
      process.stdout.write(JSON.stringify(buildCredentials(process.env)));
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    }
  }
}

module.exports = { buildCredentials };
if (require.main === module) main(process.argv[2]);
