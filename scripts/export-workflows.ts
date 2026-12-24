// Usage: node scripts/export-workflows.ts [outDir=workflows]
// Exports every workflow of the running stack in normalised form, then lints the directory.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  isObject,
  normalizeWorkflow,
  serializeWorkflow,
  workflowFileName,
} from './lib/workflow-files.ts';
import { lintWorkflowSet } from './lib/workflow-lint.ts';

const ROOT = resolve(import.meta.dirname, '..');

/** Printed last, so that a failed cleanup never hides why the export itself failed. */
const cleanupFailures: string[] = [];

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function compose(...args: string[]): string {
  return execFileSync('docker', ['compose', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function inN8n(...command: string[]): string {
  return compose('exec', '-T', 'n8n', ...command);
}

/** File name to content, for every workflow in the running instance. */
function exportWorkflows(): Map<string, string> {
  const directory = inN8n('mktemp', '-d').trim();
  try {
    inN8n('n8n', 'export:workflow', '--all', '--separate', '--pretty', `--output=${directory}`);
    const exported = inN8n('ls', directory)
      .split('\n')
      .filter((name) => name.endsWith('.json'))
      .sort();

    const files = new Map<string, string>();
    for (const name of exported) {
      const raw: unknown = JSON.parse(inN8n('cat', `${directory}/${name}`));
      const archived = isObject(raw) && raw['isArchived'] === true;
      const workflow = normalizeWorkflow(raw);
      if (archived) {
        console.log(`skipped archived workflow "${workflow.name}"`);
        continue;
      }
      const fileName = workflowFileName(workflow.name);
      if (files.has(fileName)) {
        throw new Error(`two workflows map to ${fileName}: rename one of them`);
      }
      files.set(fileName, serializeWorkflow(workflow));
    }
    return files;
  } finally {
    try {
      inN8n('rm', '-rf', directory);
    } catch (error) {
      cleanupFailures.push(
        `could not remove ${directory} in the n8n container: ${messageOf(error)}`,
      );
    }
  }
}

function main(outDirectory: string): number {
  const running = compose('ps', '--status', 'running', '--services').split('\n');
  if (!running.includes('n8n')) {
    console.error('the stack is not running: start it with "npm run up"');
    return 1;
  }

  const files = exportWorkflows();
  mkdirSync(outDirectory, { recursive: true });
  for (const [fileName, text] of files) {
    const path = join(outDirectory, fileName);
    writeFileSync(path, text);
    console.log(`wrote ${path}`);
  }

  // The whole directory: a file left over from a renamed workflow shows up as a duplicate id.
  const findings = lintWorkflowSet(
    readdirSync(outDirectory)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((fileName) => ({ fileName, text: readFileSync(join(outDirectory, fileName), 'utf8') })),
  );
  for (const { file, rule, path, message } of findings) {
    console.error(`${file}: ${rule} at ${path}: ${message}`);
  }
  return findings.length > 0 ? 1 : 0;
}

try {
  const [argument] = process.argv.slice(2);
  process.exitCode = main(argument === undefined ? join(ROOT, 'workflows') : resolve(argument));
} catch (error) {
  console.error(messageOf(error));
  process.exitCode = 1;
}
for (const failure of cleanupFailures) console.error(failure);
