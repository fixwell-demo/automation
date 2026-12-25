// The throwaway Compose stack of the integration tests: its environment and how to drive it.
import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { hash } from 'bcryptjs';

export const ROOT = resolve(import.meta.dirname, '../..');

const N8N_PORT = '15678';
const MOCKS_PORT = '18089';
const MAIL_SMTP_PORT = '13025';
const MAIL_API_PORT = '18090';
const MAIL_IMAP_PORT = '13143';

export const N8N_URL = `http://127.0.0.1:${N8N_PORT}`;
export const MOCKS_URL = `http://127.0.0.1:${MOCKS_PORT}`;
export const MAIL_API_URL = `http://127.0.0.1:${MAIL_API_PORT}`;
/** Login of the mailbox; its address is this at example.com. */
export const IMAP_USER = 'intake';

// Deadlines of the slow operations. A test running several needs a timeout covering their sum.
export const SCRIPT_TIMEOUT_MS = 180_000;
export const CLI_TIMEOUT_MS = 60_000;
export const WEBHOOK_TIMEOUT_MS = 90_000;

/** What the global setup hands to the test files. */
export interface Stack {
  /** Variables for every `docker compose` call. They hold secrets: never log or write them. */
  env: Record<string, string>;
  n8nUrl: string;
  mocksUrl: string;
  mailApiUrl: string;
  ownerEmail: string;
  ownerPassword: string;
  /** PEM. Verifies what the Google service account of the stack signs. */
  googlePublicKey: string;
}

declare module 'vitest' {
  export interface ProvidedContext {
    stack: Stack;
  }
}

const secret = (): string => randomBytes(24).toString('hex');

const SECRET_VARIABLES = [
  'POSTGRES_PASSWORD',
  'DB_POSTGRESDB_PASSWORD',
  'N8N_ENCRYPTION_KEY',
  'N8N_RUNNERS_AUTH_TOKEN',
  'N8N_INSTANCE_OWNER_PASSWORD_HASH',
  'INBOUND_HMAC_SECRET',
  'OPS_APP_HMAC_SECRET',
  'ANTHROPIC_API_KEY',
  'HUBSPOT_ACCESS_TOKEN',
  'SLACK_BOT_TOKEN',
  'APP_DB_PASSWORD',
  'IMAP_PASSWORD',
  'GOOGLE_SERVICE_ACCOUNT_KEY_B64',
];

/** Masks the secrets of `env`, and any `others`, in text that may end up in the test output. */
export function redact(text: string, env: NodeJS.ProcessEnv, others: string[] = []): string {
  return [...SECRET_VARIABLES.map((name) => env[name]), ...others].reduce<string>(
    (masked, value) => (value ? masked.replaceAll(value, '***') : masked),
    text,
  );
}

/** Fresh secrets on every call: the global setup calls it once per run. */
export async function createStack(): Promise<Stack> {
  const ownerEmail = 'owner@example.com';
  const ownerPassword = secret();
  const google = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    env: {
      COMPOSE_PROJECT_NAME: 'fixwell-automation-test',
      COMPOSE_SUBNET: '10.213.179.0/24',
      N8N_HOST_PORT: N8N_PORT,
      MOCKS_HOST_PORT: MOCKS_PORT,
      // The second file publishes IMAP, which only the tests read from the host.
      COMPOSE_FILE: 'compose.yml:tests/integration/compose.test.yml',
      MAIL_SMTP_HOST_PORT: MAIL_SMTP_PORT,
      MAIL_API_HOST_PORT: MAIL_API_PORT,
      MAIL_IMAP_HOST_PORT: MAIL_IMAP_PORT,
      N8N_SECURE_COOKIE: 'false',
      POSTGRES_PASSWORD: secret(),
      DB_POSTGRESDB_PASSWORD: secret(),
      N8N_ENCRYPTION_KEY: secret(),
      N8N_RUNNERS_AUTH_TOKEN: secret(),
      // Set explicitly so that a local .env cannot change who the tests log in as.
      N8N_INSTANCE_OWNER_EMAIL: ownerEmail,
      N8N_INSTANCE_OWNER_PASSWORD_HASH: await hash(ownerPassword, 10),
      INBOUND_HMAC_SECRET: secret(),
      OPS_APP_HMAC_SECRET: secret(),
      ANTHROPIC_API_KEY: secret(),
      HUBSPOT_ACCESS_TOKEN: secret(),
      // An invented portal id: the address goes into a button of the alert and is never called.
      HUBSPOT_RECORDS_URL: 'https://app-eu1.hubspot.com/contacts/12345678',
      SLACK_BOT_TOKEN: secret(),
      APP_DB_PASSWORD: secret(),
      // The local mail server, which is started with this login.
      IMAP_HOST: 'mail',
      IMAP_PORT: '3143',
      IMAP_SECURE: 'false',
      IMAP_USER,
      IMAP_PASSWORD: secret(),
      // An invented service account and sheet: the mock server answers.
      GOOGLE_SERVICE_ACCOUNT_EMAIL: 'fixwell-reports@example.com',
      GOOGLE_SERVICE_ACCOUNT_KEY_B64: Buffer.from(google.privateKey).toString('base64'),
      GOOGLE_SHEET_ID: 'invented-sheet_id-for-tests',
      // The default, whatever the shell that runs the tests has set.
      GOOGLE_SHEET_RANGE: '',
    },
    n8nUrl: N8N_URL,
    mocksUrl: MOCKS_URL,
    mailApiUrl: MAIL_API_URL,
    ownerEmail,
    ownerPassword,
    googlePublicKey: google.publicKey,
  };
}

export function composeEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...overrides };
}

export interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Resolves with the exit code; rejects only if the command could not run to its end.
 * Secrets of `env` are masked in the output and in the error.
 */
export function run(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 120_000,
): Promise<Result> {
  return new Promise((done, reject) => {
    const child = execFile(
      file,
      args,
      { cwd: ROOT, env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const output = { stdout: redact(stdout, env), stderr: redact(stderr, env) };
        if (error === null) done({ code: 0, ...output });
        else if (typeof error.code === 'number') done({ code: error.code, ...output });
        else {
          const message = `${file} ${args.join(' ')} did not finish: ${error.message}`;
          reject(new Error(redact(message, env)));
        }
      },
    );
    // Closed, or `docker compose exec` would wait for input.
    child.stdin?.end();
  });
}

export function compose(
  env: Record<string, string>,
  args: string[],
  timeoutMs?: number,
): Promise<Result> {
  return run('docker', ['compose', ...args], composeEnv(env), timeoutMs);
}

export function runScript(env: Record<string, string>, script: string): Promise<Result> {
  return run('sh', [script], composeEnv(env), SCRIPT_TIMEOUT_MS);
}

/** Returns the standard output of a command that has to succeed. */
export function succeeded({ code, stdout, stderr }: Result): string {
  if (code !== 0) throw new Error(`exit code ${String(code)}\n${stdout}${stderr}`);
  return stdout;
}

export interface WorkflowFile {
  fileName: string;
  id: string;
  text: string;
}

export function workflowFiles(directory = join(ROOT, 'workflows')): WorkflowFile[] {
  return readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((fileName) => {
      const text = readFileSync(join(directory, fileName), 'utf8');
      return { fileName, id: (JSON.parse(text) as { id: string }).id, text };
    });
}

/**
 * n8n applies a publish or unpublish asynchronously: waits until the health webhook answers 200
 * (`served`) or 404 (`gone`). Any other status is taken as not settled yet.
 */
export async function waitForHealthWebhook(
  n8nUrl: string,
  state: 'served' | 'gone' = 'served',
): Promise<void> {
  const wanted = state === 'served' ? 200 : 404;
  const deadline = Date.now() + WEBHOOK_TIMEOUT_MS;
  let last = 'no answer';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${n8nUrl}/webhook/health`, {
        signal: AbortSignal.timeout(5_000),
      });
      await response.body?.cancel();
      if (response.status === wanted) return;
      last = `status ${String(response.status)}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(1_000);
  }
  throw new Error(
    `/webhook/health not ${state} after ${String(WEBHOOK_TIMEOUT_MS)} ms, last: ${last}`,
  );
}
