// Reads and alters the application database of the test stack, over psql in the postgres container.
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
}

export interface ProcessedEvent {
  event_id: string;
  first_seen_at: string;
}

// The values below are put into the SQL text, so only these forms are let through.
const HEX_AND_DASHES = /^[0-9a-f-]+$/;
const TABLE_NAME = /^[a-z_]+$/;

function checked(value: string, pattern: RegExp): string {
  if (!pattern.test(value)) throw new Error(`not usable in a query: ${value}`);
  return value;
}

/** Over TCP inside the container, where the loopback interface needs no password. */
async function psql(role: 'fixwell_app' | 'postgres', query: string): Promise<string> {
  const result = await compose(
    inject('stack').env,
    [
      ...['exec', '-T', 'postgres', 'psql', '-h', '127.0.0.1', '-v', 'ON_ERROR_STOP=1'],
      ...['-U', role, '-d', 'fixwell', '-Atc', query],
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

export async function processedEvent(id: string): Promise<ProcessedEvent | undefined> {
  const [found] = await rows<ProcessedEvent>(
    `SELECT * FROM processed_events WHERE event_id = '${checked(id, HEX_AND_DASHES)}'`,
  );
  return found;
}

export async function processedCount(): Promise<number> {
  return Number(await psql('fixwell_app', 'SELECT count(*) FROM processed_events'));
}

/** As the superuser. Used to take a table away from the workflow, and to put it back. */
export async function renameTable(from: string, to: string): Promise<void> {
  await psql(
    'postgres',
    `ALTER TABLE ${checked(from, TABLE_NAME)} RENAME TO ${checked(to, TABLE_NAME)}`,
  );
}
