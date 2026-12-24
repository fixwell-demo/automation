// The application database of the stack: what the role script and the migrations made, who may
// connect to what, and the reset. Its n8n credential is checked in credentials.test.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, inject, it } from 'vitest';

import { CLI_TIMEOUT_MS, compose, ROOT, runScript, succeeded, type Result } from './env.ts';

const { env } = inject('stack');

/** Over TCP inside the postgres container, where the loopback interface needs no password. */
const psql = (role: string, database: string, query: string): Promise<Result> =>
  compose(
    env,
    [
      ...['exec', '-T', 'postgres', 'psql', '-h', '127.0.0.1', '-v', 'ON_ERROR_STOP=1'],
      ...['-U', role, '-d', database, '-Atc', query],
    ],
    CLI_TIMEOUT_MS,
  );

const lines = async (query: string): Promise<string[]> =>
  succeeded(await psql('fixwell_app', 'fixwell', query))
    .split('\n')
    .filter(Boolean);

const fixture = (table: string): Record<string, unknown>[] =>
  JSON.parse(readFileSync(join(ROOT, 'db/fixtures', `${table}.json`), 'utf8')) as Record<
    string,
    unknown
  >[];

describe('application database', { timeout: 4 * CLI_TIMEOUT_MS }, () => {
  it('has the columns of the three tables, with their types and defaults', async () => {
    const columns = await lines(`
      SELECT concat_ws(' ', table_name, column_name, data_type,
        CASE is_nullable WHEN 'NO' THEN 'not-null' ELSE 'null' END, column_default)
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name <> 'schema_migrations'
      ORDER BY table_name, ordinal_position`);

    const at = 'at timestamp with time zone not-null now()';
    const run = (column: string): string => `intake_runs ${column}`;
    const failure = (column: string): string => `workflow_failures ${column}`;
    expect(columns).toEqual([
      run("id bigint not-null nextval('intake_runs_id_seq'::regclass)"),
      run(at),
      run('event_ref text not-null'),
      run('service_type text not-null'),
      run('urgency text not-null'),
      run('classification_source text not-null'),
      run('masked_name text not-null'),
      run('masked_email text not-null'),
      run('contact_ok boolean null'),
      run('deal_ok boolean null'),
      run('slack_ok boolean null'),
      run('forward_ok boolean null'),
      run("failed_steps text not-null ''::text"),
      run('duration_ms integer not-null'),
      run('result text not-null'),
      run("channel text not-null 'form'::text"),
      'processed_events event_id text not-null',
      'processed_events first_seen_at timestamp with time zone not-null now()',
      "processed_events channel text not-null 'form'::text",
      failure("id bigint not-null nextval('workflow_failures_id_seq'::regclass)"),
      failure(at),
      failure('workflow_name text not-null'),
      failure('execution_id text not-null'),
      failure('last_node text not-null'),
      failure('message text not-null'),
    ]);
  });

  it('has their keys, checks and indexes', async () => {
    const constraints = await lines(`
      SELECT conrelid::regclass || ' ' || pg_get_constraintdef(oid)
      FROM pg_constraint
      WHERE connamespace = 'public'::regnamespace AND contype IN ('p', 'c')
        AND conrelid::regclass::text <> 'schema_migrations'
      ORDER BY 1`);
    const indexes = await lines(`
      SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND indexname LIKE '%\\_at\\_idx' ORDER BY 1`);

    const channel = "CHECK ((channel = ANY (ARRAY['form'::text, 'email'::text])))";
    expect(constraints).toEqual([
      `intake_runs ${channel}`,
      'intake_runs CHECK ((duration_ms >= 0))',
      "intake_runs CHECK ((result = ANY (ARRAY['ok'::text, 'error'::text])))",
      'intake_runs PRIMARY KEY (id)',
      `processed_events ${channel}`,
      'processed_events PRIMARY KEY (event_id)',
      'workflow_failures PRIMARY KEY (id)',
    ]);
    expect(indexes).toEqual([
      'CREATE INDEX intake_runs_at_idx ON public.intake_runs USING btree (at DESC)',
      'CREATE INDEX workflow_failures_at_idx ON public.workflow_failures USING btree (at DESC)',
    ]);
  });

  it('is owned by a role without any other rights', async () => {
    const role = await lines(`
      SELECT concat_ws(' ', rolsuper, rolcreatedb, rolcreaterole, rolcanlogin)
      FROM pg_roles WHERE rolname = current_user`);
    const owner = await lines(
      "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'fixwell'",
    );

    expect(role).toEqual(['f f f t']);
    expect(owner).toEqual(['fixwell_app']);
  });

  it.each([
    ['fixwell_app', 'n8n'],
    ['n8n', 'fixwell'],
  ])('does not let %s connect to the %s database', async (role, database) => {
    const result = await psql(role, database, 'SELECT 1');

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(`permission denied for database "${database}"`);
  });

  it('is left as it is by a second migration run', async () => {
    const ledger = 'SELECT version, checksum, applied_at FROM schema_migrations ORDER BY 1';
    const before = await lines(ledger);

    const result = await runScript(env, 'scripts/migrate.sh');

    expect(result).toMatchObject({ code: 0, stdout: 'up to date\n' });
    expect(await lines(ledger)).toEqual(before);
    expect(before.map((line) => line.split('|')[0])).toEqual([
      '001_application_tables.sql',
      '002_app_role_timeouts.sql',
      '003_channel.sql',
    ]);
  });

  it('is reset to exactly the fixture rows, and again', async () => {
    succeeded(
      await psql(
        'fixwell_app',
        'fixwell',
        `INSERT INTO processed_events (event_id) VALUES ('left-over');
         INSERT INTO workflow_failures (workflow_name, execution_id, last_node, message)
         VALUES ('left-over', 'left-over', 'left-over', 'left-over')`,
      ),
    );
    const contents = async (): Promise<string[][]> => [
      await lines('SELECT event_id FROM processed_events'),
      // The age in whole minutes, which the few seconds since the reset do not change.
      await lines(`
        SELECT concat_ws(' ', id, floor(extract(epoch FROM now() - at) / 60), event_ref,
          service_type, result, channel)
        FROM intake_runs ORDER BY id`),
      await lines(`
        SELECT concat_ws(' ', id, floor(extract(epoch FROM now() - at) / 60), execution_id)
        FROM workflow_failures ORDER BY id`),
    ];
    const expected = [
      [],
      fixture('intake_runs').map((row, index) =>
        ['minutes_ago', 'event_ref', 'service_type', 'result', 'channel'].reduce(
          (line, key) => `${line} ${String(row[key])}`,
          String(index + 1),
        ),
      ),
      fixture('workflow_failures').map((row, index) =>
        [index + 1, row['minutes_ago'], row['execution_id']].join(' '),
      ),
    ];

    for (const run of ['first', 'second']) {
      const result = await runScript(env, 'scripts/reset-data.sh');

      expect(result, run).toMatchObject({ code: 0, stdout: 'reset done\n' });
      expect(await contents(), run).toEqual(expected);
    }
  });
});
