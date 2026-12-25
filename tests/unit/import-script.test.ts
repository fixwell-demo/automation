// The failure paths of scripts/import-workflows.sh, against a stand-in for `docker`.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { run, type Result } from '../integration/env.ts';

// The id listing that the script sends into the container is run for real, with /workflows
// pointing at a fixture directory. Every n8n command is answered from STUB_* variables.
const DOCKER_STUB = `#!/bin/sh
printf '%s\\n' "$*" >>"$STUB_LOG"
if [ "$1 $2 $3 $4" != 'compose exec -T n8n' ]; then
  echo "stub: unexpected call: $*" >&2
  exit 64
fi
shift 4
case "$*" in
  'sh -s')
    # An exec that succeeds and prints nothing.
    [ -z "$STUB_LIST_EMPTY" ] || exit 0
    sed "s#/workflows#$STUB_WORKFLOWS#g" | sh -s
    ;;
  'node /fixwell/build-credentials.cjs --configured mailbox')
    echo "$STUB_HAS_MAILBOX"
    exit "$STUB_HAS_MAILBOX_EXIT"
    ;;
  'node /fixwell/build-credentials.cjs --configured google')
    echo "$STUB_HAS_GOOGLE"
    exit "$STUB_HAS_GOOGLE_EXIT"
    ;;
  'n8n import:workflow --separate --input=/workflows')
    echo "$STUB_IMPORT_OUTPUT"
    exit "$STUB_IMPORT_EXIT"
    ;;
  'n8n publish:workflow --id='*)
    if [ "\${3#--id=}" = "$STUB_PUBLISH_FAIL_ID" ]; then
      echo 'stub: publish refused'
      exit 1
    fi
    ;;
  'n8n unpublish:workflow --id='*)
    if [ "\${3#--id=}" = "$STUB_UNPUBLISH_FAIL_ID" ]; then
      echo "\${STUB_UNPUBLISH_FAIL_OUTPUT:-stub: unpublish refused}"
      exit 1
    fi
    ;;
  'n8n list:workflow --active=true --onlyId')
    printf '%s\\n' "$STUB_ACTIVE"
    exit "$STUB_LIST_EXIT"
    ;;
  *)
    echo "stub: unexpected n8n command: $*" >&2
    exit 64
    ;;
esac
`;

const FIRST = 'firstWorkflow001';
const SECOND = 'secondWorkflow02';
const MAILBOX = 'fixwellMailbox001';
const REPORT = 'fixwellReport0001';

const LIST_IDS = 'compose exec -T n8n sh -s';
const HAS_MAILBOX = 'compose exec -T n8n node /fixwell/build-credentials.cjs --configured mailbox';
const HAS_GOOGLE = 'compose exec -T n8n node /fixwell/build-credentials.cjs --configured google';
const IMPORT = 'compose exec -T n8n n8n import:workflow --separate --input=/workflows';
const publish = (id: string): string => `compose exec -T n8n n8n publish:workflow --id=${id}`;
const LIST_ACTIVE = 'compose exec -T n8n n8n list:workflow --active=true --onlyId';

// Each test runs a shell script, and one of them waits for its deadline.
describe('import-workflows.sh', { timeout: 30_000 }, () => {
  let directory: string;
  let workflows: string;
  let log: string;

  const addWorkflow = (fileName: string, content: unknown): void => {
    writeFileSync(join(workflows, fileName), `${JSON.stringify(content, null, 2)}\n`);
  };

  const addBoth = (): void => {
    addWorkflow('first.json', { id: FIRST, name: 'First' });
    addWorkflow('second.json', { id: SECOND, name: 'Second' });
  };

  const importWorkflows = (stub: Record<string, string> = {}): Promise<Result> =>
    run(
      'sh',
      ['scripts/import-workflows.sh'],
      {
        ...process.env,
        PATH: `${directory}${delimiter}${process.env['PATH'] ?? ''}`,
        PUBLISH_TIMEOUT_SECONDS: '10',
        STUB_LOG: log,
        STUB_WORKFLOWS: workflows,
        STUB_LIST_EMPTY: '',
        STUB_IMPORT_OUTPUT: 'stub: imported',
        STUB_IMPORT_EXIT: '0',
        STUB_PUBLISH_FAIL_ID: '',
        STUB_UNPUBLISH_FAIL_ID: '',
        STUB_LIST_EXIT: '0',
        STUB_HAS_MAILBOX: 'yes',
        STUB_HAS_MAILBOX_EXIT: '0',
        STUB_HAS_GOOGLE: 'yes',
        STUB_HAS_GOOGLE_EXIT: '0',
        STUB_ACTIVE: `${FIRST}\n${SECOND}`,
        ...stub,
      },
      20_000,
    );

  const calls = (): string[] => readFileSync(log, 'utf8').split('\n').filter(Boolean);

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'fixwell-import-'));
    workflows = join(directory, 'workflows');
    log = join(directory, 'calls.log');
    mkdirSync(workflows);
    writeFileSync(log, '');
    writeFileSync(join(directory, 'docker'), DOCKER_STUB, { mode: 0o755 });
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('imports, publishes every id and confirms them', async () => {
    addBoth();

    const result = await importWorkflows();

    expect(result).toEqual({
      code: 0,
      stdout: `published ${FIRST}\npublished ${SECOND}\n`,
      stderr: '',
    });
    expect(calls()).toEqual([
      LIST_IDS,
      IMPORT,
      LIST_ACTIVE,
      publish(FIRST),
      publish(SECOND),
      LIST_ACTIVE,
    ]);
  });

  it('ignores the log lines around the active ids', async () => {
    addBoth();

    const result = await importWorkflows({
      STUB_ACTIVE: [
        'Acquiring database migration lock...',
        FIRST,
        '[license SDK] Skipping renewal on init: license cert is not initialized',
        SECOND,
      ].join('\n'),
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`published ${FIRST}\npublished ${SECOND}\n`);
  });

  it('stops when the import fails', async () => {
    addBoth();

    const result = await importWorkflows({
      STUB_IMPORT_EXIT: '1',
      STUB_IMPORT_OUTPUT: 'stub: cannot parse',
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('import failed');
    expect(result.stderr).toContain('stub: cannot parse');
    expect(calls()).toEqual([LIST_IDS, IMPORT]);
  });

  it('names the id that could not be published', async () => {
    addBoth();

    const result = await importWorkflows({ STUB_PUBLISH_FAIL_ID: SECOND });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(`publishing ${SECOND} failed`);
    expect(result.stderr).toContain('stub: publish refused');
    expect(result.stdout).toBe('');
  });

  it('gives up on an id that never becomes active, and names it', async () => {
    addBoth();
    const started = Date.now();

    const result = await importWorkflows({ STUB_ACTIVE: FIRST, PUBLISH_TIMEOUT_SECONDS: '2' });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toBe(`not active after 2s: ${SECOND}\n`);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  describe('with a published workflow that is not among the files', () => {
    const GONE = 'goneWorkflow0003';
    // An id that n8n takes from an imported file, unlike those it makes itself.
    const BY_HAND = 'made-by_hand';
    const unpublish = (id: string): string =>
      `compose exec -T n8n n8n unpublish:workflow --id=${id}`;
    const line = (id: string): string => `unpublished: ${id} (not in the repository)\n`;
    const listed = ['Acquiring database migration lock...', FIRST, GONE, SECOND, BY_HAND].join(
      '\n',
    );

    beforeEach(addBoth);

    it('unpublishes it before publishing, and says so', async () => {
      const result = await importWorkflows({ STUB_ACTIVE: listed });

      expect(result).toEqual({
        code: 0,
        stdout: `${line(GONE)}${line(BY_HAND)}published ${FIRST}\npublished ${SECOND}\n`,
        stderr: '',
      });
      expect(calls()).toEqual([
        LIST_IDS,
        IMPORT,
        LIST_ACTIVE,
        unpublish(GONE),
        unpublish(BY_HAND),
        publish(FIRST),
        publish(SECOND),
        LIST_ACTIVE,
      ]);
    });

    it('does not count one that is in the files and left unpublished', async () => {
      addWorkflow('third.json', { id: MAILBOX, name: 'Mailbox intake' });

      const result = await importWorkflows({
        STUB_HAS_MAILBOX: 'no',
        STUB_ACTIVE: `${FIRST}\n${SECOND}\n${MAILBOX}`,
      });

      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain('unpublished:');
      expect(calls()).not.toContain(unpublish(MAILBOX));
    });

    it('publishes nothing when it cannot be unpublished', async () => {
      const result = await importWorkflows({
        STUB_ACTIVE: listed,
        STUB_UNPUBLISH_FAIL_ID: GONE,
      });

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(`unpublishing ${GONE} failed`);
      expect(result.stderr).toContain('stub: unpublish refused');
      expect(result.stdout).toBe('');
      expect(calls()).toEqual([LIST_IDS, IMPORT, LIST_ACTIVE, unpublish(GONE)]);
    });

    it('says that a listed line may not be an id when n8n has no such workflow', async () => {
      const result = await importWorkflows({
        STUB_ACTIVE: `done\n${FIRST}\n${SECOND}`,
        STUB_UNPUBLISH_FAIL_ID: 'done',
        STUB_UNPUBLISH_FAIL_OUTPUT: 'Workflow "done" not found.',
      });

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('unpublishing done failed: n8n has no workflow with this id');
      expect(result.stderr).toContain('may contain a line that is not an id');
      expect(result.stderr).toContain('Workflow "done" not found.');
      expect(calls()).toEqual([LIST_IDS, IMPORT, LIST_ACTIVE, unpublish('done')]);
    });

    it('publishes nothing when the active workflows cannot be listed', async () => {
      const result = await importWorkflows({
        STUB_LIST_EXIT: '1',
        STUB_ACTIVE: 'stub: no database',
      });

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('listing the active workflows failed');
      expect(result.stderr).toContain('stub: no database');
      expect(calls()).toEqual([LIST_IDS, IMPORT, LIST_ACTIVE]);
    });
  });

  describe('with the mailbox workflow', () => {
    beforeEach(() => {
      addBoth();
      addWorkflow('third.json', { id: MAILBOX, name: 'Mailbox intake' });
    });

    it('publishes it when a mailbox is configured', async () => {
      const result = await importWorkflows({ STUB_ACTIVE: `${FIRST}\n${SECOND}\n${MAILBOX}` });

      expect(result).toEqual({
        code: 0,
        stdout: `published ${FIRST}\npublished ${SECOND}\npublished ${MAILBOX}\n`,
        stderr: '',
      });
      expect(calls()).toEqual([
        LIST_IDS,
        HAS_MAILBOX,
        IMPORT,
        LIST_ACTIVE,
        publish(FIRST),
        publish(SECOND),
        publish(MAILBOX),
        LIST_ACTIVE,
      ]);
    });

    it('imports but does not publish it without a mailbox, and says so', async () => {
      const result = await importWorkflows({ STUB_HAS_MAILBOX: 'no' });

      expect(result).toEqual({
        code: 0,
        stdout: `published ${FIRST}\npublished ${SECOND}\nnot published: Mailbox intake (no mailbox configured)\n`,
        stderr: '',
      });
      expect(calls()).not.toContain(publish(MAILBOX));
    });

    it.each<Record<string, string>>([{ STUB_HAS_MAILBOX: '' }, { STUB_HAS_MAILBOX_EXIT: '1' }])(
      'changes no workflow when it cannot tell: %o',
      async (stub) => {
        const result = await importWorkflows(stub);

        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain('could not tell whether a mailbox is configured');
        expect(calls()).toEqual([LIST_IDS, HAS_MAILBOX]);
      },
    );
  });

  describe('with the nightly report workflow', () => {
    const LINE = 'not published: Nightly report (no Google sheet configured)';

    beforeEach(() => {
      addBoth();
      addWorkflow('report.json', { id: REPORT, name: 'Nightly report' });
    });

    it('publishes it when a sheet is configured', async () => {
      const result = await importWorkflows({ STUB_ACTIVE: `${FIRST}\n${SECOND}\n${REPORT}` });

      expect(result).toEqual({
        code: 0,
        stdout: `published ${FIRST}\npublished ${REPORT}\npublished ${SECOND}\n`,
        stderr: '',
      });
      expect(calls()).toEqual([
        LIST_IDS,
        HAS_GOOGLE,
        IMPORT,
        LIST_ACTIVE,
        publish(FIRST),
        publish(REPORT),
        publish(SECOND),
        LIST_ACTIVE,
      ]);
    });

    it('imports but does not publish it without a sheet, and says so', async () => {
      const result = await importWorkflows({ STUB_HAS_GOOGLE: 'no' });

      expect(result).toEqual({
        code: 0,
        stdout: `published ${FIRST}\npublished ${SECOND}\n${LINE}\n`,
        stderr: '',
      });
      expect(calls()).not.toContain(publish(REPORT));
    });

    it('leaves out both gated workflows when neither is configured', async () => {
      addWorkflow('mailbox.json', { id: MAILBOX, name: 'Mailbox intake' });

      const result = await importWorkflows({ STUB_HAS_GOOGLE: 'no', STUB_HAS_MAILBOX: 'no' });

      expect(result).toEqual({
        code: 0,
        stdout: `published ${FIRST}\npublished ${SECOND}\nnot published: Mailbox intake (no mailbox configured)\n${LINE}\n`,
        stderr: '',
      });
      expect(calls().slice(0, 4)).toEqual([LIST_IDS, HAS_MAILBOX, HAS_GOOGLE, IMPORT]);
    });

    it.each<Record<string, string>>([{ STUB_HAS_GOOGLE: 'maybe' }, { STUB_HAS_GOOGLE_EXIT: '1' }])(
      'changes no workflow when it cannot tell: %o',
      async (stub) => {
        const result = await importWorkflows(stub);

        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain('could not tell whether a Google sheet is configured');
        expect(calls()).toEqual([LIST_IDS, HAS_GOOGLE]);
      },
    );
  });

  it('refuses to run without workflow files', async () => {
    const result = await importWorkflows();

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(`no .json file in ${workflows}`);
    expect(result.stderr).toContain('could not read the workflow ids');
    expect(calls()).toEqual([LIST_IDS]);
  });

  it('stops before the import when no id is listed', async () => {
    addBoth();

    const result = await importWorkflows({ STUB_LIST_EMPTY: '1' });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('no workflow ids were read');
    expect(calls()).toEqual([LIST_IDS]);
  });

  it('names a file without a top-level id', async () => {
    addWorkflow('first.json', { id: FIRST, name: 'First' });
    addWorkflow('nameless.json', { name: 'Nameless', nodes: [{ id: SECOND }] });

    const result = await importWorkflows();

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('nameless.json: expected exactly one top-level "id" line');
    expect(calls()).toEqual([LIST_IDS]);
  });

  it.each(['08', '0', 'abc'])('rejects PUBLISH_TIMEOUT_SECONDS=%s up front', async (timeout) => {
    addBoth();

    const result = await importWorkflows({ PUBLISH_TIMEOUT_SECONDS: timeout });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('PUBLISH_TIMEOUT_SECONDS must be a positive integer');
    expect(calls()).toEqual([]);
  });
});
