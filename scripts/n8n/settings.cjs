// Writes the settings a workflow cannot read from the environment into app_settings: those of the
// nightly report when its group of variables is set; without the group they are removed. Runs
// inside the n8n container after migrate.cjs, with its connection settings. Run by
// scripts/migrate.sh and by deploy/start.sh. Idempotent.
//
// The values are checked as for the credential (build-credentials.cjs). None of the key is stored.
'use strict';

const { googleSettings } = require('./build-credentials.cjs');
const { run, transaction } = require('./migrate.cjs');

const KEYS = ['google_service_account_email', 'google_sheet_id', 'google_sheet_range'];

const UPSERT =
  'INSERT INTO app_settings (key, value) VALUES ($1, $2) ' +
  'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value';

/** Resolves with the line that says what was done. */
async function writeSettings(client, env) {
  // Checked before the database is touched.
  const google = googleSettings(env);
  let removed = 0;
  try {
    // As the migrator does: the role's own timeouts are meant for the workflows.
    await client.query('SET statement_timeout = 0');
    await client.query('SET lock_timeout = 0');
    await transaction(client, async () => {
      if (google === null) {
        const result = await client.query('DELETE FROM app_settings WHERE key = ANY($1::text[])', [
          KEYS,
        ]);
        removed = result.rowCount;
        return;
      }
      const values = [google.email, google.sheetId, google.range];
      for (const [index, key] of KEYS.entries()) {
        await client.query(UPSERT, [key, values[index]]);
      }
    });
  } catch (error) {
    throw new Error(`could not write the settings: ${error.message}`, { cause: error });
  }

  if (google !== null) {
    const [email, sheetId, range] = KEYS;
    return (
      `settings: wrote ${email}, ${sheetId} (${google.sheetId.length} characters), ` +
      `${range} (${google.range})`
    );
  }
  return removed > 0
    ? `settings: removed ${KEYS.join(', ')} (no Google sheet configured)`
    : 'settings: no Google sheet configured, no keys to remove';
}

module.exports = { writeSettings };
if (require.main === module) {
  run(async (client) => {
    process.stdout.write(`${await writeSettings(client, process.env)}\n`);
  });
}
