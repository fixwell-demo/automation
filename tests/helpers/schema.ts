import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { SchemaObject } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

export function validator(
  schemaPath: string,
): (value: unknown) => { valid: boolean; errors: string[] } {
  // One instance per schema, so that two schemas with the same $id never collide.
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  // A CommonJS package: under "nodenext" the plugin function is typed as `.default`.
  addFormats.default(ajv);
  const validate = ajv.compile(JSON.parse(readFileSync(schemaPath, 'utf8')) as SchemaObject);

  return (value) => {
    const valid = validate(value);
    const errors = (validate.errors ?? []).map(
      (error) => `${error.instancePath} ${error.message ?? error.keyword}`,
    );
    return { valid, errors };
  };
}
