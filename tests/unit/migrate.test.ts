// scripts/n8n/migrate.cjs and reset.cjs, the two scripts that write to the application database,
// against a client that records its queries.
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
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
  on: (event: 'error', listener: (error: Error) => void) => unknown;
  connect: () => Promise<void>;
  end: () => Promise<void>;
  listenerCount?: (event: 'error') => number;
}

const require = createRequire(import.meta.url);
const { migrate, settings, connect } = require('../../scripts/n8n/migrate.cjs') as {
  migrate: (client: Client, dir: string, log?: (line: string) => void) => Promise<string[]>;
  settings: (env: Record<string, string | undefined>) => Settings;
  connect: (
    // `never`: a stand-in need not take the settings.
    Client: new (config: never) => Connection,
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
    const statements = client.texts().slice(5, -1);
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

    expect(client.texts().slice(5, -1)).toEqual(['BEGIN', 'SELECT 1;', 'ROLLBACK']);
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

  it('holds an advisory lock around the whole run', async () => {
    const client = stubClient();

    await migrate(client, directory);

    const lock = client.calls[2];
    expect(lock?.text).toBe('SELECT pg_advisory_lock($1)');
    expect(client.calls.at(-1)?.text).toBe('SELECT pg_advisory_unlock($1)');
    expect(lock?.values).toHaveLength(1);
    expect(client.calls.at(-1)?.values).toEqual(lock?.values);
  });

  // The role has short timeouts, meant for the workflows: they would cancel a long migration, and
  // a second run waiting for the lock.
  it('turns the timeouts of the role off before anything else', async () => {
    const client = stubClient();

    await migrate(client, directory);

    expect(client.texts().slice(0, 3)).toEqual([
      'SET statement_timeout = 0',
      'SET lock_timeout = 0',
      'SELECT pg_advisory_lock($1)',
    ]);
  });

  it('applies a file numbered 000 to an empty database', async () => {
    file('000_zero.sql', 'SELECT 0;\n');

    expect(await migrate(stubClient(), directory)).toEqual([
      '000_zero.sql',
      '001_first.sql',
      '002_second.sql',
    ]);
  });

  it('releases the lock when a file fails', async () => {
    const client = stubClient({ failOn: 'SELECT 1;' });

    await expect(migrate(client, directory)).rejects.toThrow('001_first.sql');

    expect(client.texts().at(-1)).toBe('SELECT pg_advisory_unlock($1)');
  });

  it('refuses two files with the same number', async () => {
    file('002_other.sql', 'SELECT 4;\n');
    const client = stubClient();

    await expect(migrate(client, directory)).rejects.toThrow(
      '002_other.sql and 002_second.sql have the same number',
    );
    expect(client.calls).toEqual([]);
  });

  it.each([
    ['lower than', '003_third.sql'],
    ['the same as', '002_renamed.sql'],
  ])('refuses a late file with a number %s an applied one', async (_, appliedName) => {
    const first = stubClient();
    await migrate(first, directory);
    // The database knows 001 and a later or renamed file, but not 002_second.sql.
    const applied = recorded(first).map((row) =>
      row.version === '002_second.sql' ? { ...row, version: appliedName } : row,
    );
    const client = stubClient({ applied });

    await expect(migrate(client, directory)).rejects.toThrow('002_second.sql is not applied');

    expect(client.texts()).not.toContain('BEGIN');
  });

  it('reports a connection lost mid-query as a failure of the file', async () => {
    class Dropping extends EventEmitter {
      connect(): Promise<void> {
        return Promise.resolve();
      }
      end(): Promise<void> {
        return Promise.resolve();
      }
      query(text: string): Promise<QueryResult> {
        if (text !== 'SELECT 1;\n') return Promise.resolve({ rows: [] });
        // Throws here and now if nothing listens, and that error would be the one reported.
        this.emit('error', new Error('emitted: socket closed'));
        return Promise.reject(new Error('Connection terminated unexpectedly'));
      }
    }
    const config = settings({ APP_DB_PASSWORD: 'value-of-app' });
    const client = await connect(Dropping, config, { timeoutMs: 0, delayMs: 0 });

    expect(client.listenerCount?.('error')).toBeGreaterThan(0);
    await expect(migrate(client as Connection & Client, directory)).rejects.toThrow(
      '001_first.sql failed: Connection terminated unexpectedly',
    );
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

  it.each(['migrate.cjs', 'reset.cjs', 'settings.cjs'])(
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
      Client: class extends EventEmitter {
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

  it.each([
    ['28P01', 'password authentication failed'],
    ['3D000', 'database "fixwell" does not exist'],
  ])('gives up at once on %s', async (code, message) => {
    let attempts = 0;
    class Refusing extends EventEmitter {
      connect(): Promise<void> {
        attempts += 1;
        return Promise.reject(Object.assign(new Error(message), { code }));
      }
      end(): Promise<void> {
        return Promise.resolve();
      }
    }

    await expect(connect(Refusing, config, { timeoutMs: 10_000, delayMs: 1 })).rejects.toThrow(
      message,
    );
    expect(attempts).toBe(1);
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
    channel: 'form',
  };

  const FAILURE = {
    minutes_ago: 30,
    workflow_name: 'Inquiry intake',
    execution_id: '1001',
    last_node: 'Forward to ops app',
    message: 'The service was not able to process your request',
  };

  const REPORT = {
    minutes_ago: 1440,
    result: 'ok',
    failed_step: '',
    inquiries: 7,
    duration_ms: 900,
  };

  beforeEach(() => {
    file('intake_runs.json', JSON.stringify([RUN]));
    file('workflow_failures.json', JSON.stringify([FAILURE]));
    file('daily_reports.json', JSON.stringify([REPORT]));
  });

  it('empties the four tables and inserts the fixtures in one transaction', async () => {
    const client = stubClient();

    await reset(client, directory, NOW);

    const texts = client.texts();
    expect(texts.slice(0, 4)).toEqual([
      'BEGIN',
      "SET LOCAL lock_timeout = '10s'",
      "SET LOCAL statement_timeout = '30s'",
      'TRUNCATE processed_events, intake_runs, workflow_failures, daily_reports RESTART IDENTITY',
    ]);
    expect(texts.at(-1)).toBe('COMMIT');
    expect(texts).toHaveLength(8);
    // The settings come from the environment at start, not from the fixtures.
    expect(texts.join(' ')).not.toContain('app_settings');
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

  it('gives a report the UTC day of its time', async () => {
    const client = stubClient();

    await reset(client, directory, NOW);

    const report = client.calls.find((call) => call.text.startsWith('INSERT INTO daily_reports'));
    expect(report?.text).toMatch(
      /^INSERT INTO daily_reports \(at, day, result, failed_step, inquiries, duration_ms\) VALUES/,
    );
    expect(report?.values).toEqual([
      new Date('2026-12-23T12:00:00Z'),
      '2026-12-23',
      'ok',
      '',
      7,
      900,
    ]);
  });

  // The workflow claims today: a demo row for today would keep it from running.
  it('has four demo days in the past, three reported and one failed', () => {
    const rows = JSON.parse(
      readFileSync(join(ROOT, 'db/fixtures/daily_reports.json'), 'utf8'),
    ) as (typeof REPORT)[];

    expect(rows).toHaveLength(4);
    // Whole days, so that the time of the reset never moves a row to another day.
    expect(rows.map((row) => row.minutes_ago)).toEqual([1, 2, 3, 4].map((days) => days * 1440));
    expect(rows.filter((row) => row.result === 'ok')).toHaveLength(3);
    for (const row of rows) {
      expect(['ok', 'error']).toContain(row.result);
      if (row.result === 'ok') expect(row.failed_step).toBe('');
      else expect(['token', 'append', 'database']).toContain(row.failed_step);
      if (row.result === 'ok') expect(row.inquiries).toBeGreaterThan(0);
      expect(row.duration_ms).toBeGreaterThan(0);
    }
    expect(rows.find((row) => row.result === 'error')?.failed_step).toBe('append');
  });

  it.each([
    ['55P03', 'canceling statement due to lock timeout', 'in use (lock timeout)'],
    ['57014', 'canceling statement due to statement timeout', 'too long (statement timeout)'],
  ])('explains SQLSTATE %s and rolls back', async (code, message, explanation) => {
    const texts: string[] = [];
    const client: Client = {
      query: (text) => {
        texts.push(text);
        if (!text.startsWith('TRUNCATE')) return Promise.resolve({ rows: [] });
        return Promise.reject(Object.assign(new Error(message), { code }));
      },
    };

    const failure = reset(client, directory, NOW);

    await expect(failure).rejects.toThrow(explanation);
    await expect(failure).rejects.toThrow('nothing was changed');
    expect(texts.at(-1)).toBe('ROLLBACK');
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
  it('has eight masked runs covering the trades, results, sources and channels, and two failures', () => {
    const read = (name: string): Record<string, string>[] =>
      JSON.parse(readFileSync(join(ROOT, 'db/fixtures', name), 'utf8')) as Record<string, string>[];
    const runs = read('intake_runs.json');
    const values = (key: string): Set<string | undefined> => new Set(runs.map((run) => run[key]));

    expect(runs).toHaveLength(8);
    expect(runs.filter((run) => run['channel'] === 'email')).toHaveLength(2);
    expect(runs.filter((run) => run['channel'] === 'form')).toHaveLength(6);
    expect(
      runs
        .filter((run) => run['channel'] === 'email')
        .map((run) => run['classification_source'])
        .sort(),
    ).toEqual(['fallback', 'model']);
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
    expect(read('workflow_failures.json')).toHaveLength(2);
  });

  // The rows are public in the run log: they show only what the intake workflow can write.
  it('has fixtures that the intake workflow could have recorded', () => {
    const read = (name: string): Record<string, unknown>[] =>
      JSON.parse(readFileSync(join(ROOT, 'db/fixtures', name), 'utf8')) as Record<
        string,
        unknown
      >[];
    const STEPS = ['hubspot_contact', 'hubspot_deal', 'slack', 'ops_app', 'run_log'];
    const runs = read('intake_runs.json');

    for (const run of runs) {
      const failed = String(run['failed_steps']);
      const steps = failed === '' ? [] : failed.split(',');
      expect(STEPS).toEqual(expect.arrayContaining(steps));
      expect(run['contact_ok']).toBe(!steps.includes('hubspot_contact'));
      // Without a contact no deal is attempted.
      expect(run['deal_ok']).toBe(
        run['contact_ok'] === true ? !steps.includes('hubspot_deal') : null,
      );
      // A failed contact means that the deal is skipped, not that it failed.
      expect(steps.includes('hubspot_contact') && steps.includes('hubspot_deal')).toBe(false);
      expect(run['deal_ok'] === null).toBe(run['contact_ok'] === false);
      expect(run['slack_ok']).toBe(!steps.includes('slack'));
      expect(['form', 'email']).toContain(run['channel']);
      // An email is not forwarded to the ops app.
      if (run['channel'] === 'email') {
        expect(run['forward_ok']).toBeNull();
        expect(steps).not.toContain('ops_app');
        // It comes without a selected service.
        if (run['classification_source'] === 'fallback') expect(run['service_type']).toBe('other');
      } else {
        expect(run['forward_ok']).toBe(!steps.includes('ops_app'));
      }
      expect(run['result']).toBe(steps.length === 0 ? 'ok' : 'error');
      // "Read classification" never gives a fallback another urgency.
      if (run['classification_source'] === 'fallback') expect(run['urgency']).toBe('routine');
    }

    // A run that failed ends in "Stop with failures", which the error workflow records: one row for
    // each, at the time of its run, and no other.
    const failures = read('workflow_failures.json');
    const expected = runs
      .filter((run) => run['result'] === 'error')
      .map((run) => ({
        minutes_ago: run['minutes_ago'],
        workflow_name: 'Inquiry intake',
        last_node: 'Stop with failures',
        message: `intake completed with failures: ${String(run['failed_steps']).split(',').join(', ')}`,
      }));
    expect(
      failures.map(({ execution_id, ...row }) => {
        expect(execution_id).toMatch(/^[0-9]+$/);
        return row;
      }),
    ).toEqual(expected);
    expect(new Set(failures.map((row) => row['execution_id'])).size).toBe(failures.length);
  });
});
