// scripts/n8n/migrate.cjs and reset.cjs, the two scripts that write to the application database,
// against a client that records its queries.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ROOT } from '../integration/env.ts';

interface QueryResult {
  rows: Record<string, unknown>[];
}

interface Client {
  query: (text: string, values?: unknown[]) => Promise<QueryResult>;
}

interface Settings {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}

interface Connection {
  connect: () => Promise<void>;
  end: () => Promise<void>;
}

const require = createRequire(import.meta.url);
const { migrate, settings, connect } = require('../../scripts/n8n/migrate.cjs') as {
  migrate: (client: Client, dir: string, log?: (line: string) => void) => Promise<string[]>;
  settings: (env: Record<string, string | undefined>) => Settings;
  connect: (
    Client: new (config: Settings) => Connection,
    config: Settings,
    options: { timeoutMs: number; delayMs: number },
  ) => Promise<Connection>;
};
const { reset } = require('../../scripts/n8n/reset.cjs') as {
  reset: (client: Client, dir: string, now: number) => Promise<void>;
};

interface Call {
  text: string;
  values: unknown[] | undefined;
}

/** `failOn`: a query containing it is rejected. `applied`: what schema_migrations holds. */
function stubClient({
  failOn,
  applied = [],
}: { failOn?: string; applied?: { version: string; checksum: string }[] } = {}): Client & {
  calls: Call[];
  texts: () => string[];
} {
  const calls: Call[] = [];
  return {
    calls,
    texts: () => calls.map((call) => call.text.trim()),
    query: (text, values) => {
      calls.push({ text, values });
      if (failOn !== undefined && text.includes(failOn)) {
        return Promise.reject(new Error('stub: syntax error'));
      }
      return Promise.resolve({ rows: text.startsWith('SELECT version') ? applied : [] });
    },
  };
}

/** The rows that `migrate` recorded, to hand them to the next run. */
const recorded = (client: { calls: Call[] }): { version: string; checksum: string }[] =>
  client.calls
    .filter((call) => call.text.startsWith('INSERT INTO schema_migrations'))
    .map((call) => ({ version: String(call.values?.[0]), checksum: String(call.values?.[1]) }));

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'fixwell-db-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const file = (name: string, content: string): void => {
  writeFileSync(join(directory, name), content);
};

describe('migrate', () => {
  beforeEach(() => {
    // Written out of order on purpose.
    file('002_second.sql', 'SELECT 2;\n');
    file('001_first.sql', 'SELECT 1;\n');
  });

  it('applies the files in name order, each inside its own transaction', async () => {
    const client = stubClient();
    const lines: string[] = [];

    const applied = await migrate(client, directory, (line) => lines.push(line));

    expect(applied).toEqual(['001_first.sql', '002_second.sql']);
    expect(lines).toEqual(['applied 001_first.sql', 'applied 002_second.sql']);
    const statements = client.texts().slice(2);
    const record = 'INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)';
    expect(statements).toEqual([
      ...['BEGIN', 'SELECT 1;', record, 'COMMIT'],
      ...['BEGIN', 'SELECT 2;', record, 'COMMIT'],
    ]);
    expect(recorded(client).map((row) => row.version)).toEqual(applied);
    expect(recorded(client).every((row) => /^[0-9a-f]{64}$/.test(row.checksum))).toBe(true);
  });

  it('rolls a failing file back and stops with its name', async () => {
    const client = stubClient({ failOn: 'SELECT 1;' });

    await expect(migrate(client, directory)).rejects.toThrow('001_first.sql');

    expect(client.texts().slice(2)).toEqual(['BEGIN', 'SELECT 1;', 'ROLLBACK']);
  });

  it('skips what is already applied', async () => {
    const first = stubClient();
    await migrate(first, directory);
    const client = stubClient({ applied: recorded(first) });
    const lines: string[] = [];

    expect(await migrate(client, directory, (line) => lines.push(line))).toEqual([]);

    expect(lines).toEqual(['up to date']);
    expect(client.texts()).not.toContain('BEGIN');
  });

  it('applies only the new file', async () => {
    const first = stubClient();
    await migrate(first, directory);
    file('003_third.sql', 'SELECT 3;\n');

    const client = stubClient({ applied: recorded(first) });

    expect(await migrate(client, directory)).toEqual(['003_third.sql']);
  });

  it('refuses an applied file that was changed, before anything else is applied', async () => {
    const first = stubClient();
    await migrate(first, directory);
    file('002_second.sql', 'SELECT 22;\n');
    file('003_third.sql', 'SELECT 3;\n');
    const client = stubClient({ applied: recorded(first) });

    await expect(migrate(client, directory)).rejects.toThrow(
      '002_second.sql was changed after it was applied',
    );

    expect(client.texts()).not.toContain('BEGIN');
  });

  // An older image, after a rollback, has fewer files than the database has rows.
  it('accepts a database that knows more migrations than the image', async () => {
    const first = stubClient();
    await migrate(first, directory);
    rmSync(join(directory, '002_second.sql'));

    expect(await migrate(stubClient({ applied: recorded(first) }), directory)).toEqual([]);
  });

  it('refuses a directory without migrations', async () => {
    rmSync(join(directory, '001_first.sql'));
    rmSync(join(directory, '002_second.sql'));
    const client = stubClient();

    await expect(migrate(client, directory)).rejects.toThrow('no migration');
    expect(client.calls).toEqual([]);
  });

  it('refuses a .sql file that does not follow the naming', async () => {
    file('3-third.sql', 'SELECT 3;\n');

    await expect(migrate(stubClient(), directory)).rejects.toThrow('3-third.sql');
  });
});

describe('connection settings', () => {
  it('default to the application database of the stack', () => {
    expect(settings({ APP_DB_PASSWORD: 'value-of-app' })).toMatchObject({
      host: 'postgres',
      port: 5432,
      database: 'fixwell',
      user: 'fixwell_app',
      password: 'value-of-app',
    });
  });

  it('can each be set', () => {
    const env = {
      APP_DB_HOST: 'db',
      APP_DB_PORT: '6000',
      APP_DB_NAME: 'other',
      APP_DB_USER: 'someone',
      APP_DB_PASSWORD: 'value-of-app',
    };

    expect(settings(env)).toMatchObject({
      host: 'db',
      port: 6000,
      database: 'other',
      user: 'someone',
    });
  });

  it.each(['migrate.cjs', 'reset.cjs'])(
    '%s exits 78 naming APP_DB_PASSWORD when it is missing',
    (script) => {
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [join(ROOT, 'scripts/n8n', script)],
        { env: { PATH: process.env['PATH'], APP_DB_PASSWORD: '' }, encoding: 'utf8' },
      );

      expect(status).toBe(78);
      expect(stdout).toBe('');
      expect(stderr).toBe('missing required variables: APP_DB_PASSWORD\n');
    },
  );
});

describe('connect', () => {
  const config = settings({ APP_DB_PASSWORD: 'value-of-app' });

  const failing = (times: number): { attempts: () => number; Client: new () => Connection } => {
    let attempts = 0;
    return {
      attempts: () => attempts,
      Client: class {
        connect(): Promise<void> {
          attempts += 1;
          return attempts > times ? Promise.resolve() : Promise.reject(new Error('not yet'));
        }
        end(): Promise<void> {
          return Promise.resolve();
        }
      },
    };
  };

  it('tries again until Postgres accepts the role', async () => {
    const { Client, attempts } = failing(2);

    await connect(Client, config, { timeoutMs: 10_000, delayMs: 1 });

    expect(attempts()).toBe(3);
  });

  it('gives up after the deadline with the last reason', async () => {
    const { Client } = failing(Infinity);

    await expect(connect(Client, config, { timeoutMs: 20, delayMs: 5 })).rejects.toThrow(
      /could not connect.*not yet/,
    );
  });
});

describe('reset', () => {
  const NOW = Date.parse('2026-12-24T12:00:00Z');

  const RUN = {
    minutes_ago: 90,
    event_ref: "0a1b2c3d'); DROP TABLE intake_runs; --",
    service_type: 'plumbing',
    urgency: 'soon',
    classification_source: 'model',
    masked_name: 'Dana R.',
    masked_email: 'd***@example.com',
    contact_ok: true,
    deal_ok: null,
    slack_ok: true,
    forward_ok: false,
    failed_steps: 'forward',
    duration_ms: 1200,
    result: 'error',
  };

  const FAILURE = {
    minutes_ago: 30,
    workflow_name: 'Inquiry intake',
    execution_id: '1001',
    last_node: 'Forward to ops app',
    message: 'The service was not able to process your request',
  };

  beforeEach(() => {
    file('intake_runs.json', JSON.stringify([RUN]));
    file('workflow_failures.json', JSON.stringify([FAILURE]));
  });

  it('empties the three tables and inserts the fixtures in one transaction', async () => {
    const client = stubClient();

    await reset(client, directory, NOW);

    const texts = client.texts();
    expect(texts[0]).toBe('BEGIN');
    expect(texts[1]).toBe(
      'TRUNCATE processed_events, intake_runs, workflow_failures RESTART IDENTITY',
    );
    expect(texts.at(-1)).toBe('COMMIT');
    expect(texts).toHaveLength(5);
  });

  it('passes every value as a parameter, with the time resolved from the offset', async () => {
    const client = stubClient();

    await reset(client, directory, NOW);

    const [run, failure] = client.calls.filter((call) => call.text.startsWith('INSERT'));
    expect(run?.text).toMatch(/^INSERT INTO intake_runs \(at, event_ref, [a-z_, ]+\) VALUES/);
    expect(run?.text).not.toContain('DROP');
    const { minutes_ago: runOffset, ...runColumns } = RUN;
    expect(run?.values).toEqual([new Date(NOW - runOffset * 60_000), ...Object.values(runColumns)]);
    expect(failure?.text).toMatch(/^INSERT INTO workflow_failures \(at, workflow_name, /);
    const { minutes_ago: failureOffset, ...failureColumns } = FAILURE;
    expect(failure?.values).toEqual([
      new Date(NOW - failureOffset * 60_000),
      ...Object.values(failureColumns),
    ]);
  });

  it('rolls back when a row is refused', async () => {
    const client = stubClient({ failOn: 'INSERT INTO workflow_failures' });

    await expect(reset(client, directory, NOW)).rejects.toThrow('stub');

    expect(client.texts().at(-1)).toBe('ROLLBACK');
  });

  it.each([
    ['an unknown column', { ...RUN, email: 'x@example.com' }],
    ['a missing column', { ...RUN, result: undefined }],
    ['a missing offset', { ...RUN, minutes_ago: undefined }],
  ])('refuses a fixture row with %s before touching the database', async (_, row) => {
    file('intake_runs.json', JSON.stringify([row]));
    const client = stubClient();

    await expect(reset(client, directory, NOW)).rejects.toThrow('intake_runs.json');
    expect(client.calls).toEqual([]);
  });

  // The committed demo data: what a visitor of the run log sees after a reset.
  it('has six masked runs covering the trades, results and sources, and one failure', () => {
    const read = (name: string): Record<string, string>[] =>
      JSON.parse(readFileSync(join(ROOT, 'db/fixtures', name), 'utf8')) as Record<string, string>[];
    const runs = read('intake_runs.json');
    const values = (key: string): Set<string | undefined> => new Set(runs.map((run) => run[key]));

    expect(runs).toHaveLength(6);
    expect([...values('service_type')]).toEqual(
      expect.arrayContaining(['plumbing', 'electrical', 'cleaning', 'appliance-repair']),
    );
    expect(values('result')).toEqual(new Set(['ok', 'error']));
    expect(values('classification_source')).toEqual(new Set(['model', 'fallback']));
    for (const run of runs) {
      expect(run['event_ref']).toMatch(/^[0-9a-f]{8}$/);
      expect(run['masked_name']).toMatch(/^[A-Z][a-z]+ [A-Z]\.$/);
      expect(run['masked_email']).toMatch(/^[a-z]\*\*\*@example\.com$/);
    }
    expect(read('workflow_failures.json')).toHaveLength(1);
  });
});
