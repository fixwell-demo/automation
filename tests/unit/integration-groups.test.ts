// CI runs the integration suite in groups on separate machines: a test file in no group would never
// run there, and nothing else would say so.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { ROOT } from '../integration/env.ts';

const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8');
const groups = JSON.parse(read('tests/integration/groups.json')) as Record<string, string[]>;
const ci = read('.github/workflows/ci.yml');

describe('the groups of the integration suite', () => {
  it('hold every test file on disk exactly once, and no other', () => {
    const onDisk = readdirSync(join(ROOT, 'tests/integration'), { recursive: true })
      .map((name) => `tests/integration/${String(name)}`)
      .filter((path) => path.endsWith('.test.ts'));

    // Sorted but not deduplicated: a file listed twice fails.
    expect(Object.values(groups).flat().sort()).toEqual(onDisk.sort());
  });

  // With no file to name, Vitest would run the whole suite.
  it('are none of them empty', () => {
    for (const [group, files] of Object.entries(groups)) {
      expect(files.length, group).toBeGreaterThan(0);
    }
  });

  it('are the ones the matrix of the CI job names', () => {
    const matrix = /^ {8}group: \[(.+)\]$/m.exec(ci)?.[1]?.split(', ');

    expect(matrix?.sort()).toEqual(Object.keys(groups).sort());
  });
});
