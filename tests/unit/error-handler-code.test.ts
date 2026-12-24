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
  slack_message: { channel: string; text: string; blocks: unknown[] };
}

const file = resolve(import.meta.dirname, '../../workflows/error-handler.json');
const { nodes } = JSON.parse(readFileSync(join(file), 'utf8')) as {
  nodes: { name: string; parameters: { jsCode?: string } }[];
};
const code = nodes.find((node) => node.name === 'Describe failure')?.parameters.jsCode ?? '';
// eslint-disable-next-line @typescript-eslint/no-implied-eval -- the versioned code, run as n8n does
const run = new Function('$input', code) as (input: object) => [{ json: Failure }];

const describeFailure = (item: object): Failure => run({ first: () => ({ json: item }) })[0].json;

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
    expect(JSON.stringify(result.slack_message)).toContain('"Execution: none"');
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
    const { text } = describeFailure(failed({ message: '<!channel> & more' })).slack_message;

    expect(text).toContain('&lt;!channel&gt; &amp; more');
  });
});
