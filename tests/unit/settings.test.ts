// scripts/n8n/settings.cjs: the settings a workflow reads from the application database, against a
// client that records its queries.
import { generateKeyPairSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

interface Client {
  query: (text: string, values?: unknown[]) => Promise<{ rowCount?: number }>;
}

const { writeSettings } = createRequire(import.meta.url)('../../scripts/n8n/settings.cjs') as {
  writeSettings: (client: Client, env: Record<string, string | undefined>) => Promise<string>;
};

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const GOOGLE = {
  GOOGLE_SERVICE_ACCOUNT_EMAIL: 'reports@example.com',
  GOOGLE_SERVICE_ACCOUNT_KEY_B64: Buffer.from(privateKey).toString('base64'),
  GOOGLE_SHEET_ID: 'invented-sheet',
};

const KEYS = ['google_service_account_email', 'google_sheet_id', 'google_sheet_range'];

function stubClient({ failOn, deleted = 0 }: { failOn?: string; deleted?: number } = {}) {
  const calls: { text: string; values: unknown[] | undefined }[] = [];
  const client: Client = {
    query: (text, values) => {
      calls.push({ text, values });
      if (failOn !== undefined && text.startsWith(failOn)) {
        return Promise.reject(new Error('stub: no such table'));
      }
      return Promise.resolve({ rowCount: text.startsWith('DELETE') ? deleted : 1 });
    },
  };
  return { client, calls, texts: () => calls.map((call) => call.text) };
}

const UPSERT =
  'INSERT INTO app_settings (key, value) VALUES ($1, $2) ' +
  'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value';

describe('writeSettings', () => {
  it('writes the three keys with parameters, in one transaction', async () => {
    const { client, calls } = stubClient();

    const line = await writeSettings(client, GOOGLE);

    expect(calls).toEqual([
      { text: 'SET statement_timeout = 0', values: undefined },
      { text: 'SET lock_timeout = 0', values: undefined },
      { text: 'BEGIN', values: undefined },
      { text: UPSERT, values: [KEYS[0], 'reports@example.com'] },
      { text: UPSERT, values: [KEYS[1], 'invented-sheet'] },
      { text: UPSERT, values: [KEYS[2], 'Daily!A:K'] },
      { text: 'COMMIT', values: undefined },
    ]);
    expect(line).toBe(
      'settings: wrote google_service_account_email, google_sheet_id (14 characters), ' +
        'google_sheet_range (Daily!A:K)',
    );
  });

  it.each([
    [3, `settings: removed ${KEYS.join(', ')} (no Google sheet configured)`],
    [0, 'settings: no Google sheet configured, no keys to remove'],
  ])('deletes exactly those keys without the group (%i there)', async (deleted, expected) => {
    const { client, calls } = stubClient({ deleted });

    const line = await writeSettings(client, { GOOGLE_SHEET_RANGE: 'Daily!A:K' });

    expect(calls.slice(2)).toEqual([
      { text: 'BEGIN', values: undefined },
      { text: 'DELETE FROM app_settings WHERE key = ANY($1::text[])', values: [KEYS] },
      { text: 'COMMIT', values: undefined },
    ]);
    expect(line).toBe(expected);
  });

  it.each([
    { ...GOOGLE, GOOGLE_SHEET_ID: '' },
    { ...GOOGLE, GOOGLE_SHEET_ID: 'a/b' },
  ])('refuses a bad group before the database is touched: %#', async (env) => {
    const { client, calls } = stubClient();

    await expect(writeSettings(client, env)).rejects.toThrow('GOOGLE_SHEET_ID');
    expect(calls).toEqual([]);
  });

  it('rolls back and says what failed on a database error', async () => {
    const { client, texts } = stubClient({ failOn: 'INSERT' });

    await expect(writeSettings(client, GOOGLE)).rejects.toThrow(
      'could not write the settings: stub: no such table',
    );
    expect(texts().at(-1)).toBe('ROLLBACK');
  });
});
