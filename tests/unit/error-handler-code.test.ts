// The "Describe failure" code of the error workflow, run as it is in the file: what it takes from
// the item of the Error Trigger and what it does to the error message.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

interface Failure {
  workflow_name: string;
  workflow_id: string;
  execution_id: string;
  last_node: string;
  message: string;
}

const file = resolve(import.meta.dirname, '../../workflows/error-handler.json');
const { nodes } = JSON.parse(readFileSync(join(file), 'utf8')) as {
  nodes: {
    name: string;
    parameters: {
      jsCode?: string;
      jsonBody?: string;
      assignments?: { assignments: { name: string; value: string }[] };
    };
  }[];
};
const parameters = (name: string) => nodes.find((node) => node.name === name)?.parameters;
const code = parameters('Describe failure')?.jsCode ?? '';
// eslint-disable-next-line @typescript-eslint/no-implied-eval -- the versioned code, run as n8n does
const run = new Function('$input', code) as (input: object) => [{ json: Failure }];

const describeFailure = (item: object): Failure => run({ first: () => ({ json: item }) })[0].json;

/** An expression of the file, evaluated with the names n8n gives it. */
function evaluate(expression: string, names: Record<string, unknown>): unknown {
  const body = /^=\{\{([\s\S]*)\}\}$/.exec(expression)?.[1] ?? '';
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the versioned expression
  const value = new Function(...Object.keys(names), `return (${body})`) as (
    ...values: unknown[]
  ) => unknown;
  return value(...Object.values(names));
}

/**
 * What "Failure details" passes on. `json` is the item it receives, `item` that of the Error
 * Trigger.
 */
function detailsOf(json: object, item: object): Record<string, unknown> {
  const $ = (): object => ({ first: () => ({ json: item }) });
  const assignments = parameters('Failure details')?.assignments?.assignments ?? [];
  return Object.fromEntries(
    assignments.map(({ name, value }) => [name, evaluate(value, { $json: json, $ })]),
  );
}

const alertOf = (failure: object): { text: string; blocks: unknown[] } =>
  JSON.parse(evaluate(parameters('Alert Slack')?.jsonBody ?? '', { $json: failure }) as string) as {
    text: string;
    blocks: unknown[];
  };

const workflow = { id: 'fixwellIntake0001', name: 'Inquiry intake' };

/** An item as n8n 3.7.6 emits it for a failed execution. */
const failed = (error: object): object => ({
  workflow,
  execution: {
    id: '41',
    url: 'http://localhost:5678/workflow/fixwellIntake0001/executions/41',
    error,
    lastNodeExecuted: 'Sign outbound',
    mode: 'webhook',
    executionContext: { secret: 'context-value' },
  },
});

const messageOf = (message: unknown): string => describeFailure(failed({ message })).message;

describe('what the error workflow takes from a failure', () => {
  it('is the names, the execution id and the message, and nothing else', () => {
    const result = describeFailure(
      failed({
        name: 'NodeOperationError',
        message: 'Something broke',
        stack: 'Error: Something broke\n    at run (/app/stack-value.js:1:1)',
        description: 'description-value',
        context: { itemIndex: 'context-value' },
        node: { parameters: { jsCode: 'parameter-value' } },
        messages: ['upstream-value'],
      }),
    );

    expect(result).toMatchObject({
      workflow_name: 'Inquiry intake',
      workflow_id: 'fixwellIntake0001',
      execution_id: '41',
      last_node: 'Sign outbound',
      message: 'Something broke',
    });
    expect(JSON.stringify(result)).not.toMatch(/-value|http|NodeOperationError|at run/);
  });

  it('has an empty execution id and an unknown node for a trigger that failed', () => {
    const result = describeFailure({
      workflow,
      trigger: { error: { message: 'Mailbox not reachable' }, mode: 'trigger' },
    });

    expect(result).toMatchObject({
      execution_id: '',
      last_node: 'unknown',
      message: 'Mailbox not reachable',
    });
    expect(JSON.stringify(alertOf(result))).toContain('"Execution: none"');
  });

  it('redacts addresses and numbers, and removes control characters', () => {
    expect(messageOf('No answer from dana.reyes@example.com (555-0188)\r\n\tat\u0000 all')).toBe(
      'No answer from [redacted] ([redacted]) at all',
    );
  });

  it('cuts the message to 300 code points', () => {
    expect(messageOf('\u{1F6B0}'.repeat(301))).toBe('\u{1F6B0}'.repeat(300));
  });

  it('withholds a message too long to redact', () => {
    expect(messageOf('a'.repeat(10_001))).toBe('[redacted]');
  });

  it.each<[string, unknown]>([
    ['no message', undefined],
    ['an empty one', ''],
    ['blank space only', ' \n '],
    ['one that is not text', { detail: 'x' }],
  ])('says so for %s', (_name, message) => {
    expect(messageOf(message)).toBe('no message');
  });

  it('cannot mention anyone through the fallback text', () => {
    const { text } = alertOf(describeFailure(failed({ message: '<!channel> & more' })));

    expect(text).toContain('&lt;!channel&gt; &amp; more');
  });
});

describe('a message that may quote what a customer typed', () => {
  it.each<[string, string, string]>([
    [
      'double quotes',
      'invalid input syntax for type integer: "Dana Reyes"',
      'invalid input syntax for type integer: [redacted]',
    ],
    [
      'a parse error',
      'Unexpected token \'M\', "My kitchen"... is not valid JSON',
      'Unexpected token [redacted], [redacted]... is not valid JSON',
    ],
    ['an escaped quote', 'value "the \\"big\\" tap" refused', 'value [redacted] refused'],
    ['single quotes', "no column 'Dana Reyes' here", 'no column [redacted] here'],
    ['an apostrophe inside them', "name 'O'Neil' refused", 'name [redacted] refused'],
    ['backticks', 'near `my tap\nleaks`: syntax', 'near [redacted]: syntax'],
  ])('loses what it holds between %s', (_name, message, expected) => {
    expect(messageOf(message)).toBe(expected);
  });

  it('keeps apostrophes inside words', () => {
    const message = "O'Neil's tap isn't fixed, and the plumbers' van didn't come";

    expect(messageOf(message)).toBe(message);
  });

  it('keeps the message of the intake as it is', () => {
    const message = 'intake completed with failures: hubspot_contact, slack, ops_app';

    expect(messageOf(message)).toBe(message);
  });

  it('has an address inside a URL redacted', () => {
    expect(messageOf('GET /contacts?email=dana.reyes%40example.com failed')).toBe(
      'GET [redacted] failed',
    );
  });
});

describe('what is recorded and announced', () => {
  const error = { message: 'Task request timed out', stack: 'stack-value' };
  const items: [string, object][] = [
    ['a failed execution', failed(error)],
    ['a failed trigger', { workflow, trigger: { error, mode: 'trigger' } }],
  ];

  it.each(items)('is what "Describe failure" made of %s', (_name, item) => {
    expect(detailsOf(describeFailure(item), item)).toEqual(describeFailure(item));
  });

  // Without the task runner n8n passes the item of the trigger on; a failure of the code itself
  // leaves an item with an error.
  it.each(items)('has no error message when %s was not described', (_name, item) => {
    for (const received of [item, { error: 'x', message: 'upstream-value' }]) {
      expect(detailsOf(received, item)).toEqual({
        ...describeFailure(item),
        message: 'error details unavailable',
      });
    }
  });
});

// The check runs in the main process, before anything that needs the task runner.
describe('a failure of the webhook trigger', () => {
  const condition = (
    parameters('Not a webhook failure?') as unknown as {
      conditions: { conditions: { leftValue: string; rightValue: string }[] };
    }
  ).conditions.conditions[0];

  /** Whether the item goes on to be recorded and announced. */
  const goesOn = (item: object): boolean =>
    evaluate(condition?.leftValue ?? '', { $json: item }) !== condition?.rightValue;

  it('goes no further', () => {
    expect(goesOn({ workflow, execution: { lastNodeExecuted: 'Webhook' } })).toBe(false);
  });

  it.each<[string, object]>([
    ['another node', { workflow, execution: { lastNodeExecuted: 'Read request' } }],
    ['an unknown node', { workflow, execution: {} }],
    ['a trigger without an execution', { workflow, trigger: { error: {} } }],
  ])('is not what %s is', (_name, item) => {
    expect(goesOn(item)).toBe(true);
  });
});
