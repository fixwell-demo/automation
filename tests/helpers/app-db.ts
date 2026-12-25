// Reads and alters the application database of the test stack, over psql in the postgres container.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { inject } from 'vitest';

import { CLI_TIMEOUT_MS, compose, succeeded } from '../integration/env.ts';

export interface IntakeRun {
  id: number;
  at: string;
  event_ref: string;
  service_type: string;
  urgency: string;
  classification_source: string;
  masked_name: string;
  masked_email: string;
  contact_ok: boolean | null;
  deal_ok: boolean | null;
  slack_ok: boolean | null;
  forward_ok: boolean | null;
  failed_steps: string;
  duration_ms: number;
  result: string;
  channel: string;
}

export interface ProcessedEvent {
  event_id: string;
  first_seen_at: string;
}

// The values below are put into the SQL text, so only these forms are let through.
const HEX_AND_DASHES = /^[0-9a-f-]+$/;
const TABLE_NAME = /^[a-z_]+$/;
const WORKFLOW_ID = /^[A-Za-z0-9]+$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function checked(value: string, pattern: RegExp): string {
  if (!pattern.test(value)) throw new Error(`not usable in a query: ${value}`);
  return value;
}

/** Over TCP inside the container, where the loopback interface needs no password. */
async function psql(
  role: 'fixwell_app' | 'postgres',
  query: string,
  database: 'fixwell' | 'n8n' = 'fixwell',
): Promise<string> {
  const result = await compose(
    inject('stack').env,
    [
      ...['exec', '-T', 'postgres', 'psql', '-h', '127.0.0.1', '-v', 'ON_ERROR_STOP=1'],
      ...['-U', role, '-d', database, '-Atc', query],
    ],
    CLI_TIMEOUT_MS,
  );
  return succeeded(result).trim();
}

async function rows<Row>(query: string): Promise<Row[]> {
  const json = await psql(
    'fixwell_app',
    `SELECT coalesce(json_agg(found), '[]') FROM (${query}) AS found`,
  );
  return JSON.parse(json) as Row[];
}

/** The run log, oldest first; with `eventRef`, the rows of that event only. */
export function intakeRuns(eventRef?: string): Promise<IntakeRun[]> {
  const where =
    eventRef === undefined ? '' : `WHERE event_ref = '${checked(eventRef, HEX_AND_DASHES)}'`;
  return rows<IntakeRun>(`SELECT * FROM intake_runs ${where} ORDER BY id`);
}

export interface WorkflowFailure {
  id: number;
  at: string;
  workflow_name: string;
  execution_id: string;
  last_node: string;
  message: string;
}

/** The failures recorded by the error workflow, oldest first. */
export function workflowFailures(): Promise<WorkflowFailure[]> {
  return rows<WorkflowFailure>('SELECT * FROM workflow_failures ORDER BY id');
}

export interface DailyReport {
  /** YYYY-MM-DD, the UTC day reported. */
  day: string;
  at: string;
  result: string;
  failed_step: string;
  inquiries: number | null;
  duration_ms: number | null;
}

/** The nightly reports, the oldest day first. */
export function dailyReports(): Promise<DailyReport[]> {
  return rows<DailyReport>('SELECT * FROM daily_reports ORDER BY day');
}

/** Gives the claim on a day back; today's UTC date by default. */
export async function deleteDailyReport(
  day: string = new Date().toISOString().slice(0, 10),
): Promise<void> {
  await psql('fixwell_app', `DELETE FROM daily_reports WHERE day = '${checked(day, DAY)}'`);
}

/** Claims today (UTC) as a run that is still reporting would, so that no other one reports it. */
export function claimDay(): Promise<void> {
  return insert('daily_reports', [{ day: new Date().toISOString().slice(0, 10) }]);
}

/** Takes one setting away, and resolves with what puts it back. */
export async function removeSetting(key: string): Promise<() => Promise<void>> {
  const value = (await appSettings())[key];
  if (value === undefined) throw new Error(`no setting ${key}`);
  await psql('fixwell_app', `DELETE FROM app_settings WHERE key = ${literal(key)}`);
  return () => insert('app_settings', [{ key, value }]);
}

/** Replaces the value of a setting as no start would, and resolves with what puts it back. */
export async function replaceSetting(key: string, value: string): Promise<() => Promise<void>> {
  const restore = await removeSetting(key);
  await insert('app_settings', [{ key, value }]);
  return async () => {
    await removeSetting(key);
    await restore();
  };
}

/** The settings written at start, by key. */
export async function appSettings(): Promise<Record<string, string>> {
  const settings = await rows<{ key: string; value: string }>(
    'SELECT key, value FROM app_settings',
  );
  return Object.fromEntries(settings.map(({ key, value }) => [key, value]));
}

type Cell = string | number | boolean | null;

/** A literal for test constants: the values go into the SQL text. */
const literal = (value: Cell): string =>
  typeof value === 'string' ? `'${value.replaceAll("'", "''")}'` : String(value);

async function insert(table: string, rowsToAdd: Record<string, Cell>[]): Promise<void> {
  const [first] = rowsToAdd;
  if (first === undefined) return;
  const columns = Object.keys(first).map((column) => checked(column, TABLE_NAME));
  const values = rowsToAdd.map(
    (row) => `(${columns.map((column) => literal(row[column] ?? null)).join(', ')})`,
  );
  await psql(
    'fixwell_app',
    `INSERT INTO ${checked(table, TABLE_NAME)} (${columns.join(', ')}) VALUES ${values.join(', ')}`,
  );
}

/** A complete, masked row of a successful run; `changes` replaces columns. Test constants only. */
export function insertIntakeRuns(...changes: Partial<Omit<IntakeRun, 'id'>>[]): Promise<void> {
  return insert(
    'intake_runs',
    changes.map((change) => ({
      at: new Date().toISOString(),
      event_ref: '00000000',
      service_type: 'plumbing',
      urgency: 'routine',
      classification_source: 'model',
      masked_name: 'Test T.',
      masked_email: 't***@example.com',
      contact_ok: true,
      deal_ok: true,
      slack_ok: true,
      forward_ok: true,
      failed_steps: '',
      duration_ms: 1,
      result: 'ok',
      channel: 'form',
      ...change,
    })),
  );
}

/** Test constants only. */
export function insertFailure(row: Omit<WorkflowFailure, 'id'>): Promise<void> {
  return insert('workflow_failures', [row]);
}

export async function emptyRunLog(): Promise<void> {
  await psql('fixwell_app', 'TRUNCATE intake_runs, workflow_failures');
}

/**
 * Every execution of a workflow, from n8n's own database: the REST API does not list a successful
 * one that is not to be saved. n8n removes such a row at its next sweep, every 15 minutes, so the
 * count can drop while a test runs.
 */
export async function executionCount(workflowId: string): Promise<number> {
  const id = checked(workflowId, WORKFLOW_ID);
  const query = `SELECT count(*) FROM execution_entity WHERE "workflowId" = '${id}'`;
  return Number(await psql('postgres', query, 'n8n'));
}

/**
 * What n8n's database holds of the executions of a workflow, also of those it has deleted but not
 * yet pruned: the stored data as one text.
 */
export function storedExecutionData(workflowId: string): Promise<string> {
  const id = checked(workflowId, WORKFLOW_ID);
  return psql(
    'postgres',
    `SELECT coalesce(string_agg(d.data, ' '), '') FROM execution_data d
     JOIN execution_entity e ON e.id = d."executionId" WHERE e."workflowId" = '${id}'`,
    'n8n',
  );
}

/**
 * The id of the newest execution of a workflow that n8n's database still holds, or 0. Ids only
 * grow, so they tell runs apart also when n8n has removed older rows.
 */
export async function newestExecutionId(workflowId: string): Promise<number> {
  const id = checked(workflowId, WORKFLOW_ID);
  const query = `SELECT coalesce(max(id), 0) FROM execution_entity WHERE "workflowId" = '${id}'`;
  return Number(await psql('postgres', query, 'n8n'));
}

/** How many failed executions of a workflow newer than `after` there are, deleted ones included. */
export async function failedExecutionsSince(workflowId: string, after: number): Promise<number> {
  const id = checked(workflowId, WORKFLOW_ID);
  const query = `SELECT count(*) FROM execution_entity
    WHERE "workflowId" = '${id}' AND status = 'error' AND id > ${String(Math.trunc(after))}`;
  return Number(await psql('postgres', query, 'n8n'));
}

export async function processedEvent(id: string): Promise<ProcessedEvent | undefined> {
  const [found] = await rows<ProcessedEvent>(
    `SELECT * FROM processed_events WHERE event_id = '${checked(id, HEX_AND_DASHES)}'`,
  );
  return found;
}

export async function processedCount(): Promise<number> {
  return Number(await psql('fixwell_app', 'SELECT count(*) FROM processed_events'));
}

const LOCK_POLL_MS = 100;
const LOCK_TIMEOUT_MS = 10_000;

/**
 * Locks a table against everything from a superuser session, for `seconds` at the most. Resolves
 * once the lock is held, with what ends the session and so releases it.
 */
export async function lockTable(table: string, seconds: number): Promise<() => Promise<void>> {
  const name = checked(table, TABLE_NAME);
  // The session ends by itself after the sleep, which rolls the transaction back.
  const session = psql(
    'postgres',
    `BEGIN; LOCK TABLE ${name} IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(${String(seconds)})`,
  );
  // Ending it early makes psql fail; the failure is expected and handled by the caller of release.
  const ended = session.then(
    () => undefined,
    () => undefined,
  );
  const holders = `FROM pg_locks WHERE relation = '${name}'::regclass
    AND mode = 'AccessExclusiveLock' AND granted`;
  const release = async (): Promise<void> => {
    await psql('postgres', `SELECT pg_terminate_backend(pid) ${holders}`);
    await ended;
  };

  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while ((await psql('postgres', `SELECT count(*) ${holders}`)) === '0') {
    if (Date.now() >= deadline) {
      await release();
      throw new Error(`no lock on ${name} after ${String(LOCK_TIMEOUT_MS)} ms`);
    }
    await sleep(LOCK_POLL_MS);
  }
  return release;
}

/** What one statement returns in a session of the application role set to a time zone. */
export async function queryInTimeZone(zone: string, query: string): Promise<string> {
  const output = await psql('fixwell_app', `SET TIME ZONE ${literal(zone)}; ${query}`);
  // psql reports the first statement too.
  return output.replace(/^SET\n/, '');
}

/** Forgets the accepted emails, and with them what counts towards the hourly cap. */
export async function clearEmailEvents(): Promise<void> {
  await psql('fixwell_app', "DELETE FROM processed_events WHERE channel = 'email'");
}

/** As many emails accepted just now. */
export function insertEmailEvents(count: number): Promise<void> {
  return insert(
    'processed_events',
    Array.from({ length: count }, () => ({ event_id: randomUUID(), channel: 'email' })),
  );
}

export async function emailEventCount(): Promise<number> {
  const query = "SELECT count(*) FROM processed_events WHERE channel = 'email'";
  return Number(await psql('fixwell_app', query));
}

/**
 * Makes the database refuse the second email it is asked to record from now on, and no other: a
 * sequence counts the attempts, as a refused one leaves no row. Resolves with what undoes it.
 */
export async function refuseSecondEmail(): Promise<() => Promise<void>> {
  await psql(
    'fixwell_app',
    `CREATE SEQUENCE test_refusal;
     CREATE FUNCTION test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       IF NEW.channel = 'email' AND nextval('test_refusal') = 2 THEN
         RAISE EXCEPTION 'refused for a test';
       END IF;
       RETURN NEW;
     END $$;
     CREATE TRIGGER test_refuse BEFORE INSERT ON processed_events
       FOR EACH ROW EXECUTE FUNCTION test_refuse()`,
  );
  return async () => {
    await psql(
      'fixwell_app',
      `DROP TRIGGER test_refuse ON processed_events; DROP FUNCTION test_refuse();
       DROP SEQUENCE test_refusal`,
    );
  };
}

/**
 * Forgets the accepted website inquiries, and with them what counts towards the hourly cap; with
 * `ids`, only those of these events.
 */
export async function clearFormEvents(ids?: string[]): Promise<void> {
  const only =
    ids === undefined
      ? ''
      : ` AND event_id IN (${ids.map((id) => literal(checked(id, HEX_AND_DASHES))).join(', ')})`;
  await psql('fixwell_app', `DELETE FROM processed_events WHERE channel = 'form'${only}`);
}

/** Website inquiries with these event ids, accepted `minutesAgo` minutes ago. */
export function insertFormEvents(ids: string[], minutesAgo = 0): Promise<void> {
  const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
  return insert(
    'processed_events',
    ids.map((id) => ({ event_id: id, channel: 'form', first_seen_at: at })),
  );
}

/** As the superuser. Used to take a table away from the workflow, and to put it back. */
export async function renameTable(from: string, to: string): Promise<void> {
  await psql(
    'postgres',
    `ALTER TABLE ${checked(from, TABLE_NAME)} RENAME TO ${checked(to, TABLE_NAME)}`,
  );
}
