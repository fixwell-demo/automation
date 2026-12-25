// Turns environment variables into the input of `n8n import:credentials`. Runs inside the n8n
// container, so: CommonJS, Node built-ins only. The ids are fixed: workflows refer to them.
//
//   node build-credentials.cjs         the credentials as JSON (secret: only ever into a file)
//   node build-credentials.cjs --list  "<id> (<type>)" per credential, no values; a credential that
//                                      is not created gets a line starting with "left out"
//   node build-credentials.cjs --mask  standard input with the secret values masked
//   node build-credentials.cjs --configured <group>
//                                      "yes" or "no": whether the credential of an optional group
//                                      (mailbox, google) is created, for the scripts that publish
//                                      the workflows
'use strict';

const { Buffer } = require('node:buffer');
const { createPrivateKey, createPublicKey } = require('node:crypto');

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

// A value of blanks only, as a stray line in .env gives, counts as not set.
const isSet = (value) => Boolean(value?.trim());

const isConfigured = (group, env) => group.required.every((variable) => isSet(env[variable]));

/** "A, B and C". */
const listed = (names) => `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/** Whether the group is set. Some of its variables without the others is a mistake. */
function wanted(group, env) {
  const missing = group.required.filter((variable) => !isSet(env[variable]));
  if (missing.length === group.required.length) return false;
  if (missing.length > 0) {
    throw new Error(
      `${missing.join(', ')} not set or empty: set all of ${listed(group.required)}, or none`,
    );
  }
  return true;
}

/** An optional variable of the group, or its default. */
const optional = (group, env, variable) =>
  isSet(env[variable]) ? env[variable] : group.defaults[variable];

/** The mailbox credential's data, or null. The port and the flag are checked either way. */
function mailboxData(env) {
  const port = env.IMAP_PORT || MAILBOX.defaults.IMAP_PORT;
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('IMAP_PORT is not an integer from 1 to 65535');
  }
  const secure = env.IMAP_SECURE || MAILBOX.defaults.IMAP_SECURE;
  if (secure !== 'true' && secure !== 'false') throw new Error('IMAP_SECURE is not true or false');

  if (!wanted(MAILBOX, env)) return null;
  return {
    user: env.IMAP_USER.trim(),
    password: env.IMAP_PASSWORD,
    host: env.IMAP_HOST.trim(),
    port: Number(port),
    secure: secure === 'true',
    allowUnauthorizedCerts: false,
  };
}

const decodeKey = (value) => Buffer.from(value.trim(), 'base64').toString('utf8');

const MIN_KEY_BITS = 2048;

/** The decoded key and the public key that belongs to it. No error of it may name the key. */
function keyPair(value) {
  const privateKey = decodeKey(value);
  try {
    const key = createPrivateKey(privateKey);
    // The credential signs with RS256, and n8n's signing library refuses a key under 2048 bits.
    if (key.asymmetricKeyType !== 'rsa') throw new Error('not RSA');
    if (key.asymmetricKeyDetails.modulusLength < MIN_KEY_BITS) throw new Error('too short');
    const publicKey = createPublicKey(key).export({ type: 'spki', format: 'pem' });
    return { privateKey, publicKey };
  } catch {
    // Without the cause: it may quote the input.
    throw new Error(
      'GOOGLE_SERVICE_ACCOUNT_KEY_B64 is not a base64-encoded RSA private key in PEM form ' +
        `of at least ${MIN_KEY_BITS} bits`,
    );
  }
}

/**
 * The group of the nightly report, checked: what goes into the credential and into the settings
 * table (settings.cjs), or null. The range is checked either way.
 */
function readGoogle(env) {
  const range = optional(GOOGLE, env, 'GOOGLE_SHEET_RANGE').trim();
  if (range.length > 100 || /\p{Cc}/u.test(range)) {
    throw new Error('GOOGLE_SHEET_RANGE is not 1 to 100 characters without control characters');
  }

  if (!wanted(GOOGLE, env)) return null;
  const email = env.GOOGLE_SERVICE_ACCOUNT_EMAIL.trim();
  if (!/^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u.test(email)) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_EMAIL is not an email address');
  }
  const sheetId = env.GOOGLE_SHEET_ID.trim();
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(sheetId)) {
    throw new Error('GOOGLE_SHEET_ID is not 1 to 200 letters, digits, - or _');
  }
  return { email, sheetId, range, ...keyPair(env.GOOGLE_SERVICE_ACCOUNT_KEY_B64) };
}

function googleSettings(env) {
  const google = readGoogle(env);
  return google && { email: google.email, sheetId: google.sheetId, range: google.range };
}

function googleData(env) {
  const google = readGoogle(env);
  if (google === null) return null;
  const { privateKey, publicKey } = google;
  return { keyType: 'pemKey', privateKey, publicKey, algorithm: 'RS256' };
}

// What is masked: the base64 value as given (and its long parts, if it holds white space), the
// decoded key and every whole line of it. A piece cut or wrapped in another way is not recognised.
function keyForms(value) {
  if (!value) return [];
  const decoded = decodeKey(value);
  // Anything but a key would decode to fragments that occur everywhere.
  const lines = decoded.includes('-----BEGIN ')
    ? [decoded, ...decoded.split(/\r?\n/).filter((line) => line && !line.startsWith('-----'))]
    : [];
  return [value.trim(), ...value.split(/\s+/).filter((part) => part.length >= 16), ...lines];
}

// Optional, unlike those above: a group is made when all of `required` is set and left out when
// none of it is. `workflow` is published only with it (scripts/lib/workflow-ids.sh holds the same
// ids).
const MAILBOX = {
  name: 'mailbox',
  required: ['IMAP_HOST', 'IMAP_USER', 'IMAP_PASSWORD'],
  defaults: { IMAP_PORT: '993', IMAP_SECURE: 'true' },
  credential: { id: 'fixwellCredImap001', name: 'Fixwell mailbox', type: 'imap' },
  workflow: 'fixwellMailbox001',
  data: mailboxData,
  secrets: (env) => [env.IMAP_PASSWORD],
};

const GOOGLE = {
  name: 'google',
  required: ['GOOGLE_SERVICE_ACCOUNT_EMAIL', 'GOOGLE_SERVICE_ACCOUNT_KEY_B64', 'GOOGLE_SHEET_ID'],
  defaults: { GOOGLE_SHEET_RANGE: 'Daily!A:K' },
  credential: { id: 'fixwellCredGoogle1', name: 'Google service account', type: 'jwtAuth' },
  workflow: 'fixwellReport0001',
  data: googleData,
  secrets: (env) => keyForms(env.GOOGLE_SERVICE_ACCOUNT_KEY_B64),
};

const OPTIONAL_GROUPS = [MAILBOX, GOOGLE];

function buildOptional(env) {
  return OPTIONAL_GROUPS.flatMap((group) => {
    const data = group.data(env);
    return data === null ? [] : [{ ...group.credential, data }];
  });
}

function buildCredentials(env) {
  const required = CREDENTIALS.map(({ id, name, type, variable, data }) => {
    const value = env[variable];
    if (!value) throw new Error(`${variable} is not set or empty`);
    return { id, name, type, data: data(value) };
  });
  return [...required, ...buildOptional(env)];
}

// Each value both as it is and as it reads inside JSON, the longest first: a value that is part of
// another one would otherwise leave the rest of that one behind.
function mask(text, env) {
  const forms = [
    ...CREDENTIALS.map(({ variable }) => env[variable]),
    ...OPTIONAL_GROUPS.flatMap((group) => group.secrets(env)),
  ]
    .filter(Boolean)
    .flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]);
  return forms
    .sort((a, b) => b.length - a.length)
    .reduce((masked, form) => masked.replaceAll(form, '[masked]'), text);
}

function main(mode, groupName) {
  if (mode === '--list') {
    for (const { id, type } of CREDENTIALS) process.stdout.write(`${id} (${type})\n`);
    for (const group of OPTIONAL_GROUPS) {
      const line = `${group.credential.id} (${group.credential.type})`;
      process.stdout.write(
        isConfigured(group, process.env)
          ? `${line}\n`
          : `left out ${line}: ${listed(group.required)} are not set\n`,
      );
    }
  } else if (mode === '--configured') {
    const group = OPTIONAL_GROUPS.find(({ name }) => name === groupName);
    if (group === undefined) {
      process.stderr.write('--configured takes the name of an optional group\n');
      process.exitCode = 1;
      return;
    }
    process.stdout.write(isConfigured(group, process.env) ? 'yes\n' : 'no\n');
  } else if (mode === '--mask') {
    process.stdout.write(mask(require('node:fs').readFileSync(0, 'utf8'), process.env));
  } else if (mode !== undefined) {
    process.stderr.write(`unknown option: ${mode}\n`);
    process.exitCode = 1;
  } else {
    try {
      process.stdout.write(JSON.stringify(buildCredentials(process.env)));
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    }
  }
}

module.exports = { buildCredentials, googleSettings, OPTIONAL_GROUPS };
if (require.main === module) main(process.argv[2], process.argv[3]);
