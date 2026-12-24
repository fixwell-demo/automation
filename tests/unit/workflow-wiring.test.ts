// How the nodes of the versioned workflows are joined, and settings other parts depend on.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

interface Node {
  name: string;
  type: string;
  typeVersion?: number;
  onError?: string;
  disabled?: boolean;
  parameters: { conditions?: { combinator: string; conditions: Condition[] } };
}

interface Condition {
  leftValue: string;
  operator: { type: string; operation: string };
}

interface Workflow {
  nodes: Node[];
  connections: Record<string, { main: { node: string }[][] } | undefined>;
  settings: { errorWorkflow?: string; callerPolicy?: string; callerIds?: string };
}

const workflow = (file: string): Workflow =>
  JSON.parse(
    readFileSync(resolve(import.meta.dirname, '../../workflows', `${file}.json`), 'utf8'),
  ) as Workflow;

/** The nodes each output of a node leads to. */
const outputs = ({ connections }: Workflow, name: string): string[][] =>
  (connections[name]?.main ?? []).map((targets) => targets.map((target) => target.node));

const nodeNamed = ({ nodes }: Workflow, name: string): Node | undefined =>
  nodes.find((node) => node.name === name);

describe('the front of the inquiry intake', () => {
  const GATE = 'Plain request?';
  const intake = workflow('inquiry-intake');

  it('lets nothing past the webhook but through the check for a plain request', () => {
    expect(outputs(intake, 'Webhook')).toEqual([[GATE]]);
    expect(outputs(intake, GATE)).toEqual([['Keep headers and raw body'], ['Respond 401']]);
    // A main-process node, or the item would reach the task runner to be checked.
    expect(nodeNamed(intake, GATE)?.type).toBe('n8n-nodes-base.if');
  });

  it('has no Code node that the webhook reaches another way', () => {
    const reached = new Set<string>();
    const queue = ['Webhook'];
    for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
      if (name === GATE || reached.has(name)) continue;
      reached.add(name);
      queue.push(...outputs(intake, name).flat());
    }

    const code = [...reached].filter(
      (name) => nodeNamed(intake, name)?.type === 'n8n-nodes-base.code',
    );
    expect(code).toEqual([]);
  });

  /** Whether the conditions of the node, as they are in the file, let the item continue. */
  function continues(headers: Record<string, string> | undefined, binary?: object): boolean {
    const { combinator, conditions } = nodeNamed(intake, GATE)?.parameters.conditions ?? {
      combinator: '',
      conditions: [],
    };
    expect(combinator).toBe('and');
    // One expression: n8n resolves every condition of a node before it combines them.
    expect(conditions).toHaveLength(1);
    return conditions.every(({ leftValue, operator }) => {
      const body = /^=\{\{([\s\S]*)\}\}$/.exec(leftValue)?.[1] ?? '';
      // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the versioned expression
      const run = new Function('$json', '$binary', `return (${body})`) as (
        ...values: unknown[]
      ) => unknown;
      expect(operator.type).toBe('boolean');
      return run({ headers }, binary) === (operator.operation === 'true');
    });
  }

  // A node that is switched off hands its input on, and one that fails without this setting fails
  // the execution. With it, an If node sends the item to its false output.
  it('cannot be passed by failing or by being switched off', () => {
    const gate = nodeNamed(intake, GATE);

    expect(gate?.onError).toBe('continueRegularOutput');
    expect(gate?.disabled).toBeFalsy();
  });

  const raw = { data: { mimeType: 'application/json' } };

  // Listing the names of very large parts is more than the expression engine has memory for.
  it('does not look at the binary properties of a multipart request', () => {
    const untouchable = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('the keys were listed');
        },
      },
    );

    expect(continues({ 'content-type': 'multipart/form-data; boundary=x' }, untouchable)).toBe(
      false,
    );
  });

  it.each<[string, Record<string, string> | undefined, object | undefined]>([
    ['a JSON request', { 'content-type': 'application/json' }, raw],
    ['a request without a content type', {}, raw],
    ['an item without headers', undefined, raw],
    ['an item without binary data', { 'content-type': 'application/json' }, undefined],
  ])('continues with %s', (_name, headers, binary) => {
    expect(continues(headers, binary)).toBe(true);
  });

  it.each<[string, string, object]>([
    ['a form with a file called data', 'multipart/form-data; boundary=x', raw],
    ['a form without files', 'multipart/form-data; boundary=x', {}],
    ['capitals and spaces', '  Multipart/Form-Data; boundary=x', raw],
    ['another multipart type', 'multipart/mixed; boundary=x', raw],
    ['another binary property', 'application/json', { ...raw, other: {} }],
    ['only another binary property', 'application/json', { other: {} }],
  ])('refuses %s', (_name, contentType, binary) => {
    expect(continues({ 'content-type': contentType }, binary)).toBe(false);
  });
});

describe('the entry of the mailbox workflow', () => {
  const intake = workflow('inquiry-intake');
  const TRIGGER = 'From the mailbox workflow';

  it('takes what it is sent to "Mask", behind the gate', () => {
    expect(nodeNamed(intake, TRIGGER)).toMatchObject({
      type: 'n8n-nodes-base.executeWorkflowTrigger',
      typeVersion: 1.1,
      parameters: { inputSource: 'passthrough' },
    });
    expect(outputs(intake, TRIGGER)).toEqual([['Mask']]);
    const feeding = Object.keys(intake.connections).filter((name) =>
      outputs(intake, name).flat().includes('Mask'),
    );
    expect(feeding.sort()).toEqual([TRIGGER, 'Respond 202']);
  });

  it('is open to the mailbox workflow only', () => {
    expect(intake.settings).toMatchObject({
      callerPolicy: 'workflowsFromAList',
      callerIds: 'fixwellMailbox001',
    });
  });

  it('forwards to the ops app, or goes straight to "Finish"', () => {
    const decision = 'Forward to the ops app?';

    expect(nodeNamed(intake, decision)?.type).toBe('n8n-nodes-base.if');
    expect(outputs(intake, 'Check Slack answer')).toEqual([[decision]]);
    expect(outputs(intake, decision)).toEqual([['Build event'], ['Finish']]);
  });
});

describe('what the error workflow depends on', () => {
  it.each(['inquiry-intake', 'runs'])('is named as the error workflow of %s', (file) => {
    expect(workflow(file).settings.errorWorkflow).toBe('fixwellErrors0001');
  });

  // Its own failures, and those of a request anybody can repeat, must not start it.
  it.each(['error-handler', 'health'])('is not named by %s', (file) => {
    expect(workflow(file).settings.errorWorkflow).toBeUndefined();
  });

  // It keeps quiet about a failure of the node called "Webhook", which a caller can provoke.
  it.each(['inquiry-intake', 'runs'])('finds the trigger of %s under its name', (file) => {
    const triggers = workflow(file).nodes.filter((node) => node.type === 'n8n-nodes-base.webhook');

    expect(triggers.map((node) => node.name)).toEqual(['Webhook']);
  });
});

describe('the run log when a Code node fails', () => {
  const runs = workflow('runs');

  it.each(['Check skill', 'Format', 'Read intake runs', 'Read email runs', 'Read failures'])(
    'answers 503 from "%s"',
    (name) => {
      expect(nodeNamed(runs, name)?.onError).toBe('continueErrorOutput');
      expect(outputs(runs, name)[1]).toEqual(['Respond 503']);
    },
  );
});

describe('the health workflow', () => {
  it('drops the request before its Code node', () => {
    const health = workflow('health');

    expect(outputs(health, 'Webhook')).toEqual([['Keep nothing of the request']]);
    expect(outputs(health, 'Keep nothing of the request')).toEqual([['Status']]);
    expect(nodeNamed(health, 'Keep nothing of the request')?.disabled).toBeFalsy();
  });
});
