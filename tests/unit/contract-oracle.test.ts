import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';

import { isObject } from '../../scripts/lib/workflow-files.ts';
import { invalidCases, validCases } from '../helpers/inquiry-cases.ts';

// Breaks the contract one rule at a time and requires that some case notices each break.
// A validator that passes every case therefore cannot be missing any of these rules.

type Schema = Record<string, unknown>;

const contract = JSON.parse(
  readFileSync(new URL('../../contracts/inquiry.created.json', import.meta.url), 'utf8'),
) as Schema;

const annotations = ['$schema', '$id', 'title', 'description'];
const bounds = ['minLength', 'maxLength', 'minimum'];
const removable = ['additionalProperties', 'const', 'enum', 'type', 'format', ...bounds];
const known = [...annotations, ...removable, 'required', 'properties'];

interface Mutant {
  rule: string;
  label: string;
  schema: Schema;
}

const nodeAt = (schema: Schema, path: string[]): Schema =>
  path.reduce((node, key) => (node.properties as Record<string, Schema>)[key] as Schema, schema);

function mutantsOf(path: string[]): Mutant[] {
  const node = nodeAt(contract, path);
  const where = path.join('.') || '<root>';
  // A keyword this walker does not understand would otherwise go unchecked.
  const unknown = Object.keys(node).filter((key) => !known.includes(key));
  if (unknown.length > 0) throw new Error(`${where}: unhandled keyword ${unknown.join(', ')}`);

  const mutants: Mutant[] = [];
  const mutate = (rule: string, label: string, change: (target: Schema) => void): void => {
    const schema = structuredClone(contract);
    change(nodeAt(schema, path));
    mutants.push({ rule, label: `${where}: ${label}`, schema });
  };

  for (const keyword of removable) {
    if (keyword in node) {
      mutate(keyword, `no ${keyword}`, (target) => {
        Reflect.deleteProperty(target, keyword);
      });
    }
  }
  for (const keyword of ['required', 'enum', 'type']) {
    const members = node[keyword];
    if (!Array.isArray(members)) continue;
    for (const member of members as unknown[]) {
      mutate(`${keyword} member`, `${keyword} without ${JSON.stringify(member)}`, (target) => {
        target[keyword] = members.filter((other) => other !== member);
      });
    }
  }
  for (const keyword of bounds) {
    const bound = node[keyword];
    if (typeof bound !== 'number') continue;
    for (const step of [-1, 1]) {
      mutate(keyword, `${keyword} ${String(bound + step)}`, (target) => {
        target[keyword] = bound + step;
      });
    }
  }
  if (node.type === 'integer') {
    mutate('integer widened', 'type number', (target) => {
      target.type = 'number';
    });
  }

  const properties = isObject(node.properties) ? Object.keys(node.properties) : [];
  return [...mutants, ...properties.flatMap((key) => mutantsOf([...path, key]))];
}

// Per rule class. A change to the contract has to be repeated here on purpose, and a walker
// that stops generating a class cannot pass by having nothing left to kill.
const expectedCounts = {
  'required member': 12,
  additionalProperties: 2,
  const: 4,
  enum: 1,
  'enum member': 5,
  type: 12,
  'type member': 8,
  'integer widened': 1,
  minLength: 6,
  maxLength: 18,
  minimum: 3,
  format: 5,
};

const compile = (schema: Schema): ((value: unknown) => boolean) => {
  // Not strict: a mutant may hold, say, a maxLength without a type.
  const ajv = new Ajv2020({ strict: false });
  addFormats.default(ajv);
  const validate = ajv.compile(schema);
  return (value) => validate(value);
};

describe('the inquiry cases as an oracle for inquiry.created', () => {
  const events = [...validCases(), ...invalidCases()].map((c) => c.event);
  const real = compile(contract);
  const verdicts = events.map(real);

  it('notice every rule that is removed or relaxed', () => {
    const mutants = mutantsOf([]);
    const survivors = mutants
      .filter(({ schema }) => {
        const mutated = compile(schema);
        return events.every((event, index) => mutated(event) === verdicts[index]);
      })
      .map(({ label }) => label);

    const counts: Record<string, number> = {};
    for (const { rule } of mutants) counts[rule] = (counts[rule] ?? 0) + 1;
    expect(counts).toEqual(expectedCounts);
    expect(mutants).toHaveLength(77);
    expect(survivors, `no case notices:\n${survivors.join('\n')}`).toEqual([]);
  });
});
