import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, inject, it, onTestFailed } from 'vitest';

import {
  CLI_TIMEOUT_MS,
  compose,
  composeEnv,
  run,
  runScript,
  SCRIPT_TIMEOUT_MS,
  succeeded,
  waitForHealthWebhook,
  WEBHOOK_TIMEOUT_MS,
  workflowFiles,
} from './env.ts';

const { env, n8nUrl } = inject('stack');

const inN8n = (...command: string[]): ReturnType<typeof compose> =>
  compose(env, ['exec', '-T', 'n8n', ...command], CLI_TIMEOUT_MS);

const EXPORT_TIMEOUT_MS = 120_000;
// Unpublish and list, one script run, and the webhook disappearing and coming back.
const REPUBLISH_TIMEOUT_MS = 2 * CLI_TIMEOUT_MS + SCRIPT_TIMEOUT_MS + 2 * WEBHOOK_TIMEOUT_MS;

describe('workflow export and import', () => {
  let directory: string;

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'fixwell-export-'));
  });

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it(
    'exports files identical to the versioned ones',
    async () => {
      succeeded(
        await run(
          process.execPath,
          ['scripts/export-workflows.ts', directory],
          composeEnv(env),
          EXPORT_TIMEOUT_MS,
        ),
      );

      const content = (path?: string): [string, string][] =>
        workflowFiles(path).map(({ fileName, text }) => [fileName, text]);
      // Listed by name on purpose: a workflow that appears or disappears has to be named here.
      expect(content().map(([fileName]) => fileName)).toEqual([
        'error-handler.json',
        'health.json',
        'inquiry-intake.json',
        'mailbox-intake.json',
        'nightly-report.json',
        'runs.json',
      ]);
      expect(content(directory)).toEqual(content());
    },
    EXPORT_TIMEOUT_MS + 10_000,
  );

  it(
    'publishes an unpublished workflow again on re-import, without duplicating it',
    async () => {
      // The other tests need the webhook, whatever happens here.
      onTestFailed(async () => {
        succeeded(await runScript(env, 'scripts/import-workflows.sh'));
        await waitForHealthWebhook(n8nUrl);
      }, SCRIPT_TIMEOUT_MS + WEBHOOK_TIMEOUT_MS);

      const health = workflowFiles().find(({ fileName }) => fileName === 'health.json');
      succeeded(await inN8n('n8n', 'unpublish:workflow', `--id=${health?.id ?? ''}`));
      // Otherwise the registration from the global setup could answer for the new publish.
      await waitForHealthWebhook(n8nUrl, 'gone');

      succeeded(await runScript(env, 'scripts/import-workflows.sh'));

      const listed = succeeded(await inN8n('n8n', 'list:workflow'))
        .split('\n')
        // The CLI mixes log lines into the list.
        .flatMap((line) => /^([A-Za-z0-9]{8,32})\|/.exec(line)?.[1] ?? []);
      expect(listed.sort()).toEqual(
        workflowFiles()
          .map(({ id }) => id)
          .sort(),
      );
      // The error workflow has no webhook to ask: the active list says it is published.
      const active = succeeded(await inN8n('n8n', 'list:workflow', '--active=true', '--onlyId'));
      for (const { id } of workflowFiles()) expect(active.split('\n')).toContain(id);
      await waitForHealthWebhook(n8nUrl);
    },
    REPUBLISH_TIMEOUT_MS + CLI_TIMEOUT_MS + 10_000,
  );

  // The import script relies on a failed import having a non-zero exit code.
  it(
    'gets a non-zero exit code from n8n for a malformed workflow file',
    async () => {
      const path = '/tmp/broken.json';
      succeeded(await inN8n('sh', '-c', `printf '{' > ${path}`));
      try {
        const { code, stdout, stderr } = await inN8n('n8n', 'import:workflow', `--input=${path}`);

        expect(code).not.toBe(0);
        // The import itself failed, on the content of the file.
        expect(`${stdout}${stderr}`).toContain('An error occurred while importing workflows');
        expect(`${stdout}${stderr}`).toContain('in JSON at position 1');
      } finally {
        succeeded(await inN8n('rm', '-f', path));
      }
    },
    3 * CLI_TIMEOUT_MS + 10_000,
  );
});
