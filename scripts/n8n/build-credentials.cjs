// Turns environment variables into the input of `n8n import:credentials`. Runs inside the n8n
// container, so: CommonJS, Node built-ins only. The ids are fixed: workflows refer to them.
//
//   node build-credentials.cjs         the credentials as JSON (secret: only ever into a file)
//   node build-credentials.cjs --list  "<id> (<type>)" per credential, no values; a credential that
//                                      is not created gets a line starting with "left out"
//   node build-credentials.cjs --mask  standard input with the secret values masked
//   node build-credentials.cjs --has-mailbox
//                                      "yes" or "no": whether the mailbox credential is created,
//                                      for the scripts that publish the workflows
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

// Optional, unlike those above: made when all of `group` is set, left out when none of it is.
const MAILBOX = {
  id: 'fixwellCredImap001',
  name: 'Fixwell mailbox',
  type: 'imap',
  group: ['IMAP_HOST', 'IMAP_USER', 'IMAP_PASSWORD'],
  secret: 'IMAP_PASSWORD',
};

const GROUP = 'IMAP_HOST, IMAP_USER and IMAP_PASSWORD';

// A value of blanks only, as a stray line in .env gives, counts as not set.
const isSet = (value) => Boolean(value?.trim());

const hasMailbox = (env) => MAILBOX.group.every((variable) => isSet(env[variable]));

/** The mailbox credential, or nothing. The port and the flag are checked either way. */
function buildMailbox(env) {
  const port = env.IMAP_PORT || '993';
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('IMAP_PORT is not an integer from 1 to 65535');
  }
  const secure = env.IMAP_SECURE || 'true';
  if (secure !== 'true' && secure !== 'false') throw new Error('IMAP_SECURE is not true or false');

  const missing = MAILBOX.group.filter((variable) => !isSet(env[variable]));
  if (missing.length === MAILBOX.group.length) return [];
  if (missing.length > 0) {
    throw new Error(`${missing.join(', ')} not set or empty: set all of ${GROUP}, or none`);
  }
  const { id, name, type } = MAILBOX;
  const data = {
    user: env.IMAP_USER.trim(),
    password: env.IMAP_PASSWORD,
    host: env.IMAP_HOST.trim(),
    port: Number(port),
    secure: secure === 'true',
    allowUnauthorizedCerts: false,
  };
  return [{ id, name, type, data }];
}

function buildCredentials(env) {
  const required = CREDENTIALS.map(({ id, name, type, variable, data }) => {
    const value = env[variable];
    if (!value) throw new Error(`${variable} is not set or empty`);
    return { id, name, type, data: data(value) };
  });
  return [...required, ...buildMailbox(env)];
}

// Each value both as it is and as it reads inside JSON, the longest first: a value that is part of
// another one would otherwise leave the rest of that one behind.
function mask(text, env) {
  const forms = [...CREDENTIALS.map(({ variable }) => variable), MAILBOX.secret]
    .map((variable) => env[variable])
    .filter(Boolean)
    .flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]);
  return forms
    .sort((a, b) => b.length - a.length)
    .reduce((masked, form) => masked.replaceAll(form, '[masked]'), text);
}

function main(mode) {
  if (mode === '--list') {
    for (const { id, type } of CREDENTIALS) process.stdout.write(`${id} (${type})\n`);
    const mailbox = `${MAILBOX.id} (${MAILBOX.type})`;
    process.stdout.write(
      hasMailbox(process.env) ? `${mailbox}\n` : `left out ${mailbox}: ${GROUP} are not set\n`,
    );
  } else if (mode === '--has-mailbox') {
    process.stdout.write(hasMailbox(process.env) ? 'yes\n' : 'no\n');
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
