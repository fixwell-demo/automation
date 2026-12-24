// Usage: node scripts/lint-workflows.ts [dir=workflows]
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { lintWorkflowSet } from './lib/workflow-lint.ts';

function main(directory: string): number {
  const files = readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((fileName) => ({ fileName, text: readFileSync(join(directory, fileName), 'utf8') }));

  // An empty directory means a wrong path or lost files, not a clean result.
  if (files.length === 0) {
    console.error(`no .json file in ${directory}`);
    return 1;
  }

  const findings = lintWorkflowSet(files);
  for (const { file, rule, path, message } of findings) {
    console.error(`${file}: ${rule} at ${path}: ${message}`);
  }
  if (findings.length > 0) return 1;

  console.log(`${String(files.length)} workflow file(s) clean`);
  return 0;
}

try {
  process.exitCode = main(process.argv[2] ?? 'workflows');
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
