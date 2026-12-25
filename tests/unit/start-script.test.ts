// deploy/start.sh, the entrypoint of the deployed image, against stand-ins for `n8n` and for
// the base image's entrypoint.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ROOT, run, type Result } from '../integration/env.ts';

const N8N_STUB = `#!/bin/sh
printf 'n8n %s\\n' "$*" >>"$STUB_LOG"
# Which commands ran with key rotation off.
[ "\${N8N_ENV_FEAT_ENCRYPTION_KEY_ROTATION:-}" != false ] || printf '%s\\n' "$1" >>"$STUB_LOG.flag"
case "$1" in
  import:credentials)
    echo "$STUB_CREDENTIALS_OUTPUT"
    exit "$STUB_CREDENTIALS_EXIT"
    ;;
  import:workflow)
    echo "$STUB_IMPORT_OUTPUT"
    exit "$STUB_IMPORT_EXIT"
    ;;
  publish:workflow)
    if [ "\${2#--id=}" = "$STUB_PUBLISH_FAIL_ID" ]; then
      echo 'stub: publish refused'
      exit 1
    fi
    ;;
  unpublish:workflow)
    if [ "\${2#--id=}" = "$STUB_UNPUBLISH_FAIL_ID" ]; then
      echo 'stub: unpublish refused'
      exit 1
    fi
    ;;
  list:workflow)
    printf '%s\\n' "$STUB_ACTIVE"
    exit "$STUB_LIST_EXIT"
    ;;
  *)
    echo "stub: unexpected n8n command: $*" >&2
    exit 64
    ;;
esac
`;

// Stands in for the builder the in-container import script runs from /fixwell; the script itself
// is the real one. Its arguments, not its path, say what was asked. It also stands in for the
// migrator that start.sh runs from its own directory.
const NODE_STUB = `#!/bin/sh
case "$1" in
  */migrate.cjs)
    printf 'migrate\\n' >>"$STUB_LOG"
    [ "$STUB_MIGRATE_EXIT" = 0 ] || echo 'stub: cannot migrate' >&2
    exit "$STUB_MIGRATE_EXIT"
    ;;
  */settings.cjs)
    printf 'settings\\n' >>"$STUB_LOG"
    [ "$STUB_SETTINGS_EXIT" = 0 ] || echo 'stub: cannot write settings' >&2
    exit "$STUB_SETTINGS_EXIT"
    ;;
esac
case "$2" in
  --list) echo 'stubCredential01 (stub)' ;;
  --mask) cat ;;
  --configured)
    if [ "$3" = mailbox ]; then
      echo "$STUB_HAS_MAILBOX"
      exit "$STUB_HAS_MAILBOX_EXIT"
    fi
    echo "$STUB_HAS_GOOGLE"
    exit "$STUB_HAS_GOOGLE_EXIT"
    ;;
  *) echo '[]' ;;
esac
`;

const SERVER_STUB = `#!/bin/sh
printf 'server %s\\n' "$#" >>"$STUB_LOG"
`;

const FIRST = 'firstWorkflow001';
const SECOND = 'secondWorkflow02';
const MAILBOX = 'fixwellMailbox001';
const REPORT = 'fixwellReport0001';

const REQUIRED = [
  'DB_POSTGRESDB_PASSWORD',
  'N8N_ENCRYPTION_KEY',
  'N8N_RUNNERS_AUTH_TOKEN',
  'N8N_INSTANCE_OWNER_EMAIL',
  'N8N_INSTANCE_OWNER_PASSWORD_HASH',
  'INBOUND_HMAC_SECRET',
  'OPS_APP_HMAC_SECRET',
  'ANTHROPIC_API_KEY',
  'HUBSPOT_ACCESS_TOKEN',
  'SLACK_BOT_TOKEN',
  'APP_DB_PASSWORD',
];

const valueOf = (name: string): string => `value-of-${name}`;

describe('deploy/start.sh', { timeout: 30_000 }, () => {
  let directory: string;
  let workflows: string;
  let log: string;

  const addWorkflow = (fileName: string, content: unknown): void => {
    writeFileSync(join(workflows, fileName), `${JSON.stringify(content, null, 2)}\n`);
  };

  const start = (stub: Record<string, string> = {}): Promise<Result> =>
    run(
      'sh',
      [join(directory, 'start.sh')],
      {
        ...process.env,
        ...Object.fromEntries(REQUIRED.map((name) => [name, valueOf(name)])),
        PATH: `${directory}${delimiter}${process.env['PATH'] ?? ''}`,
        FIXWELL_WORKFLOWS_DIR: workflows,
        FIXWELL_SERVER: join(directory, 'server'),
        STUB_LOG: log,
        STUB_MIGRATE_EXIT: '0',
        STUB_CREDENTIALS_OUTPUT: 'stub: imported',
        STUB_CREDENTIALS_EXIT: '0',
        STUB_IMPORT_OUTPUT: 'stub: imported',
        STUB_IMPORT_EXIT: '0',
        STUB_PUBLISH_FAIL_ID: '',
        STUB_UNPUBLISH_FAIL_ID: '',
        STUB_LIST_EXIT: '0',
        STUB_HAS_MAILBOX: 'yes',
        STUB_HAS_MAILBOX_EXIT: '0',
        STUB_HAS_GOOGLE: 'yes',
        STUB_HAS_GOOGLE_EXIT: '0',
        STUB_SETTINGS_EXIT: '0',
        STUB_ACTIVE: `Acquiring database migration lock...\n${FIRST}\n${SECOND}`,
        ...stub,
      },
      20_000,
    );

  // The credentials file has a random name.
  const calls = (): string[] =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((call) => call.replace(/^(n8n import:credentials --input=).+$/, '$1<file>'));

  const IMPORT_CREDENTIALS = 'n8n import:credentials --input=<file>';

  const importCall = (): string => `n8n import:workflow --separate --input=${workflows}`;
  const publish = (id: string): string => `n8n publish:workflow --id=${id}`;
  const LIST_ACTIVE = 'n8n list:workflow --active=true --onlyId';

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'fixwell-start-'));
    workflows = join(directory, 'workflows');
    log = join(directory, 'calls.log');
    mkdirSync(workflows);
    writeFileSync(log, '');
    writeFileSync(join(directory, 'n8n'), N8N_STUB, { mode: 0o755 });
    writeFileSync(join(directory, 'server'), SERVER_STUB, { mode: 0o755 });
    writeFileSync(join(directory, 'node'), NODE_STUB, { mode: 0o755 });
    // Side by side, as in the image.
    copyFileSync(join(ROOT, 'deploy/start.sh'), join(directory, 'start.sh'));
    copyFileSync(join(ROOT, 'scripts/lib/workflow-ids.sh'), join(directory, 'workflow-ids.sh'));
    copyFileSync(
      join(ROOT, 'scripts/n8n/import-credentials-inner.sh'),
      join(directory, 'import-credentials-inner.sh'),
    );
    addWorkflow('first.json', { id: FIRST, name: 'First' });
    addWorkflow('second.json', { id: SECOND, name: 'Second' });
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('migrates, imports the credentials, publishes every workflow and starts the server', async () => {
    const result = await start();

    expect(result).toEqual({
      code: 0,
      stdout: `imported stubCredential01 (stub)\npublished ${FIRST}\npublished ${SECOND}\n`,
      stderr: '',
    });
    // The server gets no arguments: the base entrypoint then starts n8n.
    expect(calls()).toEqual([
      'migrate',
      'settings',
      IMPORT_CREDENTIALS,
      importCall(),
      LIST_ACTIVE,
      publish(FIRST),
      publish(SECOND),
      LIST_ACTIVE,
      'server 0',
    ]);
  });

  it.each(REQUIRED)('exits 78 naming %s when it is empty, and prints no value', async (name) => {
    const result = await start({ [name]: '' });

    expect(result.code).toBe(78);
    expect(result.stderr).toBe(`missing required variables: ${name}\n`);
    expect(result.stdout).toBe('');
    expect(calls()).toEqual([]);
  });

  it('names every missing variable at once', async () => {
    const result = await start(Object.fromEntries(REQUIRED.map((name) => [name, ''])));

    expect(result.code).toBe(78);
    expect(result.stderr).toBe(`missing required variables: ${REQUIRED.join(' ')}\n`);
  });

  it('imports nothing and starts no server when a migration fails', async () => {
    const result = await start({ STUB_MIGRATE_EXIT: '1' });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('stub: cannot migrate');
    expect(result.stderr).toContain('migrating the application database failed');
    expect(calls()).toEqual(['migrate']);
  });

  it('imports nothing and starts no server when the settings cannot be written', async () => {
    const result = await start({ STUB_SETTINGS_EXIT: '1' });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('stub: cannot write settings');
    expect(result.stderr).toContain('writing the settings failed');
    expect(calls()).toEqual(['migrate', 'settings']);
  });

  // Without it n8n cannot encrypt on a database that no server has started on.
  it('turns key rotation off for the credentials import and for nothing else', async () => {
    await start();

    expect(readFileSync(`${log}.flag`, 'utf8')).toBe('import:credentials\n');
  });

  it('imports no workflow and starts no server when the credentials import fails', async () => {
    const result = await start({
      STUB_CREDENTIALS_EXIT: '1',
      STUB_CREDENTIALS_OUTPUT: 'stub: no database',
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('stub: no database');
    expect(result.stderr).toContain('importing the credentials failed');
    expect(calls()).toEqual(['migrate', 'settings', IMPORT_CREDENTIALS]);
  });

  it('never starts the server when the import fails', async () => {
    const result = await start({ STUB_IMPORT_EXIT: '1', STUB_IMPORT_OUTPUT: 'stub: cannot parse' });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('import failed');
    expect(result.stderr).toContain('stub: cannot parse');
    expect(calls()).toEqual(['migrate', 'settings', IMPORT_CREDENTIALS, importCall()]);
  });

  it('names the id that could not be published', async () => {
    const result = await start({ STUB_PUBLISH_FAIL_ID: SECOND });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(`publishing ${SECOND} failed`);
    expect(calls()).toEqual([
      'migrate',
      'settings',
      IMPORT_CREDENTIALS,
      importCall(),
      LIST_ACTIVE,
      publish(FIRST),
      publish(SECOND),
    ]);
  });

  it('never starts the server when an id is not active', async () => {
    const result = await start({ STUB_ACTIVE: FIRST });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toBe(`not active after publishing: ${SECOND}\n`);
    expect(calls()).not.toContain('server 0');
  });

  it('names a file without a top-level id, before anything changes', async () => {
    addWorkflow('nameless.json', { name: 'Nameless' });

    const result = await start();

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('nameless.json: expected exactly one top-level "id" line');
    expect(calls()).toEqual([]);
  });

  describe('with a published workflow that is not among the files', () => {
    const GONE = 'goneWorkflow0003';
    const unpublish = `n8n unpublish:workflow --id=${GONE}`;
    const LINE = `unpublished: ${GONE} (not in the repository)\n`;
    const listed = `Acquiring database migration lock...\n${FIRST}\n${GONE}\n${SECOND}`;

    it('unpublishes it before publishing, says so, and starts the server', async () => {
      const result = await start({ STUB_ACTIVE: listed });

      expect(result).toEqual({
        code: 0,
        stdout: `imported stubCredential01 (stub)\n${LINE}published ${FIRST}\npublished ${SECOND}\n`,
        stderr: '',
      });
      expect(calls().slice(3)).toEqual([
        importCall(),
        LIST_ACTIVE,
        unpublish,
        publish(FIRST),
        publish(SECOND),
        LIST_ACTIVE,
        'server 0',
      ]);
    });

    it('never starts the server when it cannot be unpublished', async () => {
      const result = await start({ STUB_ACTIVE: listed, STUB_UNPUBLISH_FAIL_ID: GONE });

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(`unpublishing ${GONE} failed`);
      expect(result.stderr).toContain('stub: unpublish refused');
      expect(calls().slice(3)).toEqual([importCall(), LIST_ACTIVE, unpublish]);
    });

    it('never starts the server when the active workflows cannot be listed', async () => {
      const result = await start({ STUB_LIST_EXIT: '1', STUB_ACTIVE: 'stub: no database' });

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('listing the active workflows failed');
      expect(result.stderr).toContain('stub: no database');
      expect(calls().slice(3)).toEqual([importCall(), LIST_ACTIVE]);
    });
  });

  describe('with the mailbox workflow', () => {
    beforeEach(() => {
      addWorkflow('third.json', { id: MAILBOX, name: 'Mailbox intake' });
    });

    it('publishes it when a mailbox is configured', async () => {
      const result = await start({ STUB_ACTIVE: `${FIRST}\n${SECOND}\n${MAILBOX}` });

      expect(result.code).toBe(0);
      expect(result.stdout).toBe(
        `imported stubCredential01 (stub)\npublished ${FIRST}\npublished ${SECOND}\npublished ${MAILBOX}\n`,
      );
      expect(calls()).toContain(publish(MAILBOX));
    });

    it('imports but does not publish it without a mailbox, and says so', async () => {
      const result = await start({ STUB_HAS_MAILBOX: 'no' });

      expect(result).toEqual({
        code: 0,
        stdout: `imported stubCredential01 (stub)\npublished ${FIRST}\npublished ${SECOND}\nnot published: Mailbox intake (no mailbox configured)\n`,
        stderr: '',
      });
      expect(calls()).toEqual([
        'migrate',
        'settings',
        IMPORT_CREDENTIALS,
        importCall(),
        LIST_ACTIVE,
        publish(FIRST),
        publish(SECOND),
        LIST_ACTIVE,
        'server 0',
      ]);
    });

    it.each<Record<string, string>>([{ STUB_HAS_MAILBOX: '' }, { STUB_HAS_MAILBOX_EXIT: '1' }])(
      'changes no workflow when it cannot tell: %o',
      async (stub) => {
        const result = await start(stub);

        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain('could not tell whether a mailbox is configured');
        expect(calls()).not.toContain(importCall());
      },
    );
  });

  describe('with the nightly report workflow', () => {
    const LINE = 'not published: Nightly report (no Google sheet configured)';

    beforeEach(() => {
      addWorkflow('report.json', { id: REPORT, name: 'Nightly report' });
    });

    it('publishes it when a sheet is configured', async () => {
      const result = await start({ STUB_ACTIVE: `${FIRST}\n${SECOND}\n${REPORT}` });

      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`published ${REPORT}\n`);
      expect(calls()).toContain(publish(REPORT));
    });

    it('imports but does not publish it without a sheet, and says so', async () => {
      const result = await start({ STUB_HAS_GOOGLE: 'no' });

      expect(result).toEqual({
        code: 0,
        stdout: `imported stubCredential01 (stub)\npublished ${FIRST}\npublished ${SECOND}\n${LINE}\n`,
        stderr: '',
      });
      expect(calls()).not.toContain(publish(REPORT));
      expect(calls()).toContain('server 0');
    });

    it.each<Record<string, string>>([{ STUB_HAS_GOOGLE: '' }, { STUB_HAS_GOOGLE_EXIT: '1' }])(
      'changes nothing when it cannot tell: %o',
      async (stub) => {
        const result = await start(stub);

        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain('could not tell whether a Google sheet is configured');
        expect(calls()).toEqual([]);
      },
    );
  });

  it('refuses to start without workflow files', async () => {
    const result = await start({ FIXWELL_WORKFLOWS_DIR: join(directory, 'none') });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('no .json file in');
    expect(calls()).toEqual([]);
  });
});
