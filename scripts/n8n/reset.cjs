// Empties the application tables and puts the demo rows of db/fixtures back. Runs inside the n8n
// container or the deployed image, with the connection settings of migrate.cjs. Run by
// scripts/reset-data.sh and by the `reset` service of deploy/compose.yml.
//
// A fixture row gives its time as `minutes_ago`, resolved when it is inserted. A session that holds
// one of the tables for more than 10 seconds makes the reset give up, with the data as it was.
'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const { run, transaction } = require('./migrate.cjs');

// SQLSTATE of the two ways a reset is cancelled.
const CANCELLED = {
  '55P03': 'the application tables are in use (lock timeout)',
  57014: 'the reset took too long (statement timeout)',
};

// The column names of the statements come from here, never from a fixture file.
const TABLES = [
  {
    table: 'intake_runs',
    columns: [
      'event_ref',
      'service_type',
      'urgency',
      'classification_source',
      'masked_name',
      'masked_email',
      'contact_ok',
      'deal_ok',
      'slack_ok',
      'forward_ok',
      'failed_steps',
      'duration_ms',
      'result',
      'channel',
    ],
  },
  {
    table: 'workflow_failures',
    columns: ['workflow_name', 'execution_id', 'last_node', 'message'],
  },
];

function readRows(dir, { table, columns }, now) {
  const file = `${table}.json`;
  return JSON.parse(readFileSync(join(dir, file), 'utf8')).map((row, index) => {
    const wanted = ['minutes_ago', ...columns];
    const keys = Object.keys(row);
    if (
      keys.length !== wanted.length ||
      !wanted.every((key) => keys.includes(key)) ||
      !(Number.isFinite(row.minutes_ago) && row.minutes_ago >= 0)
    ) {
      throw new Error(`${file}: row ${index + 1} must hold exactly ${wanted.join(', ')}`);
    }
    return [new Date(now - row.minutes_ago * 60_000), ...columns.map((column) => row[column])];
  });
}

async function reset(client, dir, now) {
  // Read and checked before the database is touched.
  const tables = TABLES.map((spec) => ({ ...spec, rows: readRows(dir, spec, now) }));
  await transaction(client, async () => {
    // Over the role's own timeouts, which are shorter: a held table ends in the lock timeout.
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query(
      'TRUNCATE processed_events, intake_runs, workflow_failures RESTART IDENTITY',
    );
    for (const { table, columns, rows } of tables) {
      const names = ['at', ...columns];
      const placeholders = names.map((_, index) => `$${index + 1}`).join(', ');
      const insert = `INSERT INTO ${table} (${names.join(', ')}) VALUES (${placeholders})`;
      for (const values of rows) await client.query(insert, values);
    }
  }).catch((error) => {
    if (!Object.hasOwn(CANCELLED, error.code)) throw error;
    throw new Error(`${CANCELLED[error.code]}: nothing was changed`, { cause: error });
  });
}

module.exports = { reset };
if (require.main === module) {
  run(async (client, db) => {
    await reset(client, join(db, 'fixtures'), Date.now());
    process.stdout.write('reset done\n');
  });
}
