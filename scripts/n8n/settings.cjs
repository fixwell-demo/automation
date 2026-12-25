// Writes the settings a workflow cannot read from the environment into app_settings: those of the
// nightly report when its group of variables is set, and the address of the HubSpot record pages
// when it is; what is not set is removed. Runs inside the n8n container after migrate.cjs, with its
// connection settings. Run by scripts/migrate.sh and by deploy/start.sh. Idempotent.
//
// The Google values are checked as for the credential (build-credentials.cjs). None of the key is
// stored.
'use strict';

const { googleSettings } = require('./build-credentials.cjs');
const { run, transaction } = require('./migrate.cjs');

const GOOGLE_KEYS = ['google_service_account_email', 'google_sheet_id', 'google_sheet_range'];
const RECORDS_KEY = 'hubspot_records_url';

// The same pattern as in the node "Build alert" of the intake workflow.
const RECORDS_URL = /^https:\/\/app(-[a-z0-9]{1,20})?\.hubspot\.com\/contacts\/[0-9]{1,20}$/;

const UPSERT =
  'INSERT INTO app_settings (key, value) VALUES ($1, $2) ' +
  'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value';

/** The address of the record pages, or null. A value of blanks only counts as not set. */
function recordsUrl(env) {
  const value = env.HUBSPOT_RECORDS_URL;
  if (!value?.trim()) return null;
  if (!RECORDS_URL.test(value)) {
    throw new Error(
      'HUBSPOT_RECORDS_URL is not https://app.hubspot.com/contacts/<portal id> ' +
        '(or app-<region>) without a trailing slash',
    );
  }
  return value;
}

async function remove(client, keys) {
  const result = await client.query('DELETE FROM app_settings WHERE key = ANY($1::text[])', [keys]);
  return result.rowCount;
}

function googleLine(google, removed) {
  if (google !== null) {
    const [email, sheetId, range] = GOOGLE_KEYS;
    return (
      `settings: wrote ${email}, ${sheetId} (${google.sheetId.length} characters), ` +
      `${range} (${google.range})`
    );
  }
  return removed > 0
    ? `settings: removed ${GOOGLE_KEYS.join(', ')} (no Google sheet configured)`
    : 'settings: no Google sheet configured, no keys to remove';
}

function recordsLine(address, removed) {
  if (address !== null) return `settings: wrote ${RECORDS_KEY}`;
  return removed > 0
    ? `settings: removed ${RECORDS_KEY} (no HubSpot records address configured)`
    : 'settings: no HubSpot records address configured, no key to remove';
}

/** Resolves with the lines that say what was done. */
async function writeSettings(client, env) {
  // Checked before the database is touched.
  const google = googleSettings(env);
  const address = recordsUrl(env);
  let googleRemoved = 0;
  let recordsRemoved = 0;
  try {
    // As the migrator does: the role's own timeouts are meant for the workflows.
    await client.query('SET statement_timeout = 0');
    await client.query('SET lock_timeout = 0');
    await transaction(client, async () => {
      if (google === null) {
        googleRemoved = await remove(client, GOOGLE_KEYS);
      } else {
        const values = [google.email, google.sheetId, google.range];
        for (const [index, key] of GOOGLE_KEYS.entries()) {
          await client.query(UPSERT, [key, values[index]]);
        }
      }
      if (address === null) recordsRemoved = await remove(client, [RECORDS_KEY]);
      else await client.query(UPSERT, [RECORDS_KEY, address]);
    });
  } catch (error) {
    throw new Error(`could not write the settings: ${error.message}`, { cause: error });
  }

  return `${googleLine(google, googleRemoved)}\n${recordsLine(address, recordsRemoved)}`;
}

module.exports = { writeSettings };
if (require.main === module) {
  run(async (client) => {
    process.stdout.write(`${await writeSettings(client, process.env)}\n`);
  });
}
