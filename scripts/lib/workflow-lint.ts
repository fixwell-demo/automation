// Rejects workflow files that are not in normalised form or that carry credentials,
// secrets or personal data. A finding is printed in public CI logs, so it never
// contains any part of the offending value.
import {
  isObject,
  normalizeWorkflow,
  serializeWorkflow,
  workflowFileName,
} from './workflow-files.ts';
import type { NormalizedWorkflow } from './workflow-files.ts';

export type Rule =
  | 'invalid-json'
  | 'not-normalized'
  | 'bad-id'
  | 'duplicate-id'
  | 'duplicate-name'
  | 'file-name'
  | 'embedded-credential'
  | 'secret-pattern'
  | 'literal-secret'
  | 'non-example-email';

export interface Finding {
  file: string;
  rule: Rule;
  path: string;
  message: string;
}

export interface WorkflowFile {
  fileName: string;
  text: string;
}

type Report = (rule: Rule, path: string, message: string) => void;

const ID_PATTERN = /^[A-Za-z0-9]{8,32}$/;
const SECRET_KEY = /password|passwd|secret|token|api[-_]?key|authorization|private[-_]?key/i;
// Names that match SECRET_KEY but hold a number of model tokens.
const TOKEN_COUNT_KEY = /^(max_tokens|maxTokens|max-tokens)$/i;
// Spaces are allowed because node names, which are keys under `connections`, usually have them.
// No "@", so an email address can never pass.
const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9 _-]{0,63}$/;
// The bounded local part keeps the scan linear. A longer one still matches by its tail.
const EMAIL = /[\p{L}\p{N}._%+-]{1,64}@((?:[\p{L}\p{N}-]+\.)+\p{L}{2,})/gu;
const SECRET_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ['Anthropic key', /sk-ant-[A-Za-z0-9_-]{8,}/],
  ['Slack token', /xox[abeprs]-[A-Za-z0-9-]{10,}/],
  ['HubSpot token', /pat-(na|eu)\d-[0-9a-f-]{20,}/],
  ['Google API key', /AIza[0-9A-Za-z_-]{35}/],
  ['Google OAuth token', /ya29\.[0-9A-Za-z_-]{20,}/],
  ['GitHub token', /gh[pousr]_[A-Za-z0-9]{36,}/],
  ['AWS access key', /AKIA[0-9A-Z]{16}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['JWT', /eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/],
  ['bearer token', /Bearer\s+[A-Za-z0-9._~+/-]{20,}/i],
  ['Slack webhook URL', /hooks\.slack\.com\/(services|workflows|triggers)\/[A-Za-z0-9/_-]{20,}/],
  ['Slack app token', /\bxapp-[A-Za-z0-9-]{10,}/],
];

function secretPatterns(value: string): string[] {
  return SECRET_PATTERNS.filter(([, pattern]) => pattern.test(value)).map(([name]) => name);
}

function hasForeignEmail(value: string): boolean {
  return [...value.matchAll(EMAIL)].some(([, domain]) => domain?.toLowerCase() !== 'example.com');
}

/**
 * A key or header name can itself be or hold the secret, so a finding repeats it only when it is
 * a plain name that matches no secret pattern.
 */
function printableKey(key: string): string {
  return PLAIN_NAME.test(key) && secretPatterns(key).length === 0 ? key : '[redacted]';
}

function childPath(path: string, key: string): string {
  const printable = printableKey(key);
  return path === '' ? printable : `${path}.${printable}`;
}

/** Calls `visit` for the value and everything below it. */
function walk(value: unknown, path: string, visit: (value: unknown, path: string) => void): void {
  visit(value, path);
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      walk(item, `${path}[${String(index)}]`, visit);
    });
  } else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) walk(item, childPath(path, key), visit);
  }
}

function checkStrings(document: unknown, report: Report): void {
  const check = (text: string, path: string): void => {
    for (const name of secretPatterns(text)) {
      report('secret-pattern', path, `matches the ${name} pattern`);
    }
    if (hasForeignEmail(text)) {
      report('non-example-email', path, 'email address outside example.com');
    }
  };
  walk(document, '', (value, path) => {
    if (typeof value === 'string') check(value, path || '$');
    else if (isObject(value)) {
      for (const key of Object.keys(value)) check(key, childPath(path, key));
    }
  });
}

function isLiteral(value: unknown): boolean {
  if (typeof value !== 'string' || value === '') return false;
  // Without "{{", n8n takes the text after "=" literally.
  return !(value.startsWith('=') && value.includes('{{'));
}

function isSecretName(name: string): boolean {
  return SECRET_KEY.test(name) && !TOKEN_COUNT_KEY.test(name);
}

function checkParameters(parameters: unknown, path: string, report: Report): void {
  const flag = (at: string, key: string): void => {
    report('literal-secret', at, `literal value under key "${printableKey(key)}"`);
  };
  walk(parameters, path, (value, at) => {
    if (!isObject(value)) return;
    for (const [key, item] of Object.entries(value)) {
      if (isSecretName(key) && isLiteral(item)) flag(childPath(at, key), key);
    }
    // n8n stores headers and query parameters as { name, value } pairs.
    const { name } = value;
    if (typeof name === 'string' && isSecretName(name) && isLiteral(value['value'])) {
      flag(childPath(at, 'value'), name);
    }
  });
}

function checkCredentials(credentials: unknown, path: string, report: Report): void {
  const flag = (at: string): void => {
    report(
      'embedded-credential',
      at,
      'a credential reference may hold only string "id" and "name"',
    );
  };
  if (credentials === undefined) return;
  if (!isObject(credentials)) {
    flag(path);
    return;
  }
  for (const [type, reference] of Object.entries(credentials)) {
    const isReference =
      isObject(reference) &&
      Object.keys(reference).every((key) => key === 'id' || key === 'name') &&
      typeof reference['id'] === 'string' &&
      typeof reference['name'] === 'string';
    if (!isReference) flag(childPath(path, type));
  }
}

interface Inspection {
  findings: Finding[];
  /** Absent when the file could not be normalised. */
  workflow?: NormalizedWorkflow;
}

function inspect({ fileName, text }: WorkflowFile): Inspection {
  const findings: Finding[] = [];
  const report: Report = (rule, path, message) => {
    findings.push({ file: fileName, rule, path, message });
  };

  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    // The parser's message quotes the text, so it is not passed on.
    report('invalid-json', '$', 'file is not valid JSON');
    return { findings };
  }

  let workflow: NormalizedWorkflow;
  try {
    workflow = normalizeWorkflow(document);
  } catch (error) {
    // Messages of normalizeWorkflow name keys only.
    const reason = error instanceof Error ? error.message : 'unknown error';
    report('not-normalized', '$', `cannot be normalised: ${reason}`);
    return { findings };
  }

  if (text !== serializeWorkflow(workflow)) {
    report('not-normalized', '$', 'file is not in normalised form');
  }
  if (!ID_PATTERN.test(workflow.id)) {
    report('bad-id', 'id', 'id must be 8 to 32 letters or digits');
  }
  let expectedName: string | undefined;
  try {
    expectedName = workflowFileName(workflow.name);
  } catch {
    expectedName = undefined;
  }
  if (fileName !== expectedName) {
    report('file-name', '$', 'file name does not match the workflow name');
  }

  // The parsed document, not the normalised one: dropped keys must be scanned too.
  checkStrings(document, report);
  workflow.nodes.forEach((node, index) => {
    if (!isObject(node)) return;
    const path = `nodes[${String(index)}]`;
    checkCredentials(node['credentials'], `${path}.credentials`, report);
    checkParameters(node['parameters'], `${path}.parameters`, report);
  });

  return { findings, workflow };
}

export function lintWorkflow(fileName: string, text: string): Finding[] {
  return inspect({ fileName, text }).findings;
}

export function lintWorkflowSet(files: WorkflowFile[]): Finding[] {
  const ids = new Set<string>();
  const names = new Set<string>();
  return files.flatMap((file) => {
    const { findings, workflow } = inspect(file);
    if (workflow === undefined) return findings;
    if (ids.has(workflow.id)) {
      findings.push({
        file: file.fileName,
        rule: 'duplicate-id',
        path: 'id',
        message: 'id is already used by another workflow file',
      });
    }
    if (names.has(workflow.name)) {
      findings.push({
        file: file.fileName,
        rule: 'duplicate-name',
        path: 'name',
        message: 'name is already used by another workflow file',
      });
    }
    ids.add(workflow.id);
    names.add(workflow.name);
    return findings;
  });
}
