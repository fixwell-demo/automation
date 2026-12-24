// Applies db/migrations to the application database. Runs inside the n8n container, so: CommonJS,
// Node built-ins and n8n's own modules only. Run by scripts/migrate.sh and by deploy/start.sh.
//
// Each file runs in a transaction of its own and is recorded in schema_migrations with a checksum:
// a file that was changed after it was applied is refused.
//
// APP_DB_PASSWORD is required; APP_DB_HOST, APP_DB_PORT, APP_DB_NAME and APP_DB_USER have
// defaults. No value is ever printed. FIXWELL_DB_DIR is where the db/ directory is (default /db).
'use strict';

const { createHash } = require('node:crypto');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const PG = '/usr/local/lib/node_modules/n8n/node_modules/pg';
const MIGRATION = /^\d{3}_[a-z0-9_]+\.sql$/;
const CONNECT_TIMEOUT_MS = 60_000;

const CREATE_LEDGER = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version text PRIMARY KEY,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
)`;

function readMigrations(dir) {
  const names = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  if (names.length === 0) throw new Error(`no migration in ${dir}`);
  return names.map((name) => {
    if (!MIGRATION.test(name)) throw new Error(`${name}: a migration is named NNN_<name>.sql`);
    const sql = readFileSync(join(dir, name), 'utf8');
    return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  });
}

/** Runs `task` in a transaction. */
async function transaction(client, task) {
  await client.query('BEGIN');
  try {
    await task();
    await client.query('COMMIT');
  } catch (error) {
    // The connection may be what failed: the first error is the one to report.
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

/** Resolves with the names of the files applied now. */
async function migrate(client, dir, log = () => {}) {
  const migrations = readMigrations(dir);
  await client.query(CREATE_LEDGER);
  const { rows } = await client.query('SELECT version, checksum FROM schema_migrations');
  const applied = new Map(rows.map((row) => [row.version, row.checksum]));

  // All of them first: a changed file stops the run before anything else is applied.
  for (const { name, checksum } of migrations) {
    if (applied.has(name) && applied.get(name) !== checksum) {
      throw new Error(`${name} was changed after it was applied; add a new migration instead`);
    }
  }

  const pending = migrations.filter(({ name }) => !applied.has(name));
  for (const { name, sql, checksum } of pending) {
    try {
      await transaction(client, async () => {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [
          name,
          checksum,
        ]);
      });
    } catch (error) {
      throw new Error(`${name} failed: ${error.message}`, { cause: error });
    }
    log(`applied ${name}`);
  }
  if (pending.length === 0) log('up to date');
  return pending.map(({ name }) => name);
}

function settings(env) {
  return {
    host: env.APP_DB_HOST || 'postgres',
    port: Number(env.APP_DB_PORT || 5432),
    database: env.APP_DB_NAME || 'fixwell',
    user: env.APP_DB_USER || 'fixwell_app',
    password: env.APP_DB_PASSWORD,
    connectionTimeoutMillis: 5_000,
  };
}

// At container start Postgres may not accept the role yet.
async function connect(Client, config, { timeoutMs = CONNECT_TIMEOUT_MS, delayMs = 1_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // A client that failed to connect cannot be used again.
    const client = new Client(config);
    try {
      await client.connect();
      return client;
    } catch (error) {
      await client.end().catch(() => {});
      if (Date.now() >= deadline) {
        throw new Error(`could not connect to the database: ${error.message}`, { cause: error });
      }
      await sleep(delayMs);
    }
  }
}

/** The command line of a script that works on the application database. */
async function run(task) {
  if (!process.env.APP_DB_PASSWORD) {
    process.stderr.write('missing required variables: APP_DB_PASSWORD\n');
    process.exitCode = 78;
    return;
  }
  try {
    const { Client } = require(PG);
    const client = await connect(Client, settings(process.env));
    try {
      await task(client, process.env.FIXWELL_DB_DIR || '/db');
    } finally {
      await client.end();
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { migrate, settings, connect, transaction, run };
if (require.main === module) {
  run((client, db) =>
    migrate(client, join(db, 'migrations'), (line) => process.stdout.write(`${line}\n`)),
  );
}
