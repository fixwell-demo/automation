// deploy/start.sh, the entrypoint of the deployed image, against stand-ins for `n8n` and for
// the base image's entrypoint.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ROOT, run, type Result } from '../integration/env.ts';

const N8N_STUB = `#!/bin/sh
printf 'n8n %s\\n' "$*" >>"$STUB_LOG"
case "$1" in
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
  list:workflow) printf '%s\\n' "$STUB_ACTIVE" ;;
  *)
    echo "stub: unexpected n8n command: $*" >&2
    exit 64
    ;;
esac
`;

const SERVER_STUB = `#!/bin/sh
printf 'server %s\\n' "$#" >>"$STUB_LOG"
`;

const FIRST = 'firstWorkflow001';
const SECOND = 'secondWorkflow02';

const REQUIRED = [
  'DB_POSTGRESDB_PASSWORD',
  'N8N_ENCRYPTION_KEY',
  'N8N_RUNNERS_AUTH_TOKEN',
  'N8N_INSTANCE_OWNER_EMAIL',
  'N8N_INSTANCE_OWNER_PASSWORD_HASH',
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
        STUB_IMPORT_OUTPUT: 'stub: imported',
        STUB_IMPORT_EXIT: '0',
        STUB_PUBLISH_FAIL_ID: '',
        STUB_ACTIVE: `Acquiring database migration lock...\n${FIRST}\n${SECOND}`,
        ...stub,
      },
      20_000,
    );

  const calls = (): string[] => readFileSync(log, 'utf8').split('\n').filter(Boolean);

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
    // Side by side, as in the image.
    copyFileSync(join(ROOT, 'deploy/start.sh'), join(directory, 'start.sh'));
    copyFileSync(join(ROOT, 'scripts/lib/workflow-ids.sh'), join(directory, 'workflow-ids.sh'));
    addWorkflow('first.json', { id: FIRST, name: 'First' });
    addWorkflow('second.json', { id: SECOND, name: 'Second' });
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('imports, publishes and confirms every workflow, then starts the server', async () => {
    const result = await start();

    expect(result).toEqual({
      code: 0,
      stdout: `published ${FIRST}\npublished ${SECOND}\n`,
      stderr: '',
    });
    // The server gets no arguments: the base entrypoint then starts n8n.
    expect(calls()).toEqual([
      importCall(),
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

  it('never starts the server when the import fails', async () => {
    const result = await start({ STUB_IMPORT_EXIT: '1', STUB_IMPORT_OUTPUT: 'stub: cannot parse' });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('import failed');
    expect(result.stderr).toContain('stub: cannot parse');
    expect(calls()).toEqual([importCall()]);
  });

  it('names the id that could not be published', async () => {
    const result = await start({ STUB_PUBLISH_FAIL_ID: SECOND });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(`publishing ${SECOND} failed`);
    expect(calls()).toEqual([importCall(), publish(FIRST), publish(SECOND)]);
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

  it('refuses to start without workflow files', async () => {
    const result = await start({ FIXWELL_WORKFLOWS_DIR: join(directory, 'none') });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('no .json file in');
    expect(calls()).toEqual([]);
  });
});
