import { describe, expect, it } from 'vitest';

import {
  normalizeWorkflow,
  serializeWorkflow,
  workflowFileName,
} from '../../scripts/lib/workflow-files.ts';

const exported = {
  updatedAt: '2026-01-01T00:00:00.000Z',
  settings: { timezone: 'UTC', executionOrder: 'v1' },
  connections: { B: { main: [[{ type: 'main', node: 'A', index: 0 }]] }, A: {} },
  nodes: [
    { type: 't', name: 'B', parameters: { z: 1, a: { y: [3, 1, 2], b: null } } },
    { type: 't', name: 'A', parameters: {} },
  ],
  name: 'Sample',
  id: 'sample0000000001',
  shared: [{ role: 'owner' }],
  versionId: 'v',
  pinData: {},
};

describe('normalizeWorkflow', () => {
  it('keeps only the versioned top-level keys, in a fixed order', () => {
    expect(Object.keys(normalizeWorkflow(exported))).toEqual([
      'id',
      'name',
      'nodes',
      'connections',
      'settings',
    ]);
  });

  it('sorts nested keys at every depth and keeps array order', () => {
    const normalized = normalizeWorkflow(exported);

    expect(JSON.stringify(normalized.nodes)).toBe(
      '[{"name":"B","parameters":{"a":{"b":null,"y":[3,1,2]},"z":1},"type":"t"},' +
        '{"name":"A","parameters":{},"type":"t"}]',
    );
    expect(JSON.stringify(normalized.connections)).toBe(
      '{"A":{},"B":{"main":[[{"index":0,"node":"A","type":"main"}]]}}',
    );
    expect(Object.keys(normalized.settings)).toEqual(['executionOrder', 'timezone']);
  });

  it('is idempotent', () => {
    const once = serializeWorkflow(normalizeWorkflow(exported));

    expect(serializeWorkflow(normalizeWorkflow(JSON.parse(once)))).toBe(once);
  });

  it.each(['id', 'name', 'nodes', 'connections', 'settings'])('throws without %s', (key) => {
    const input = Object.fromEntries(Object.entries(exported).filter(([k]) => k !== key));

    expect(() => normalizeWorkflow(input)).toThrow(`"${key}"`);
  });

  it.each([
    ['id', 1],
    ['name', null],
    ['nodes', {}],
    ['connections', []],
    ['settings', 'v1'],
  ])('throws on an ill-typed %s', (key, value) => {
    expect(() => normalizeWorkflow({ ...exported, [key]: value })).toThrow(`"${key}"`);
  });

  it.each([null, [], 'text'])('throws on a non-object: %j', (input) => {
    expect(() => normalizeWorkflow(input)).toThrow(Error);
  });
});

describe('serializeWorkflow', () => {
  it('writes 2-space JSON with a trailing newline', () => {
    const normalized = normalizeWorkflow(exported);

    expect(serializeWorkflow(normalized)).toBe(`${JSON.stringify(normalized, null, 2)}\n`);
  });
});

describe('workflowFileName', () => {
  it.each([
    ['Inquiry intake', 'inquiry-intake.json'],
    ['Health', 'health.json'],
    ['  Nightly: Google Sheet (report)! ', 'nightly-google-sheet-report.json'],
    ['IMAP_intake v2', 'imap-intake-v2.json'],
  ])('slugs %j', (name, expected) => {
    expect(workflowFileName(name)).toBe(expected);
  });

  it.each(['', ' -- '])('throws when nothing is left of %j', (name) => {
    expect(() => workflowFileName(name)).toThrow(Error);
  });
});
