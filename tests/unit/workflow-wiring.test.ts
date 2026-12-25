// How the nodes of the versioned workflows are joined, and settings other parts depend on.
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

interface Node {
  name: string;
  type: string;
  typeVersion?: number;
  credentials?: object;
  position?: number[];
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
    // True for a form inquiry, and true is what forwards.
    const [condition] = nodeNamed(intake, decision)?.parameters.conditions?.conditions ?? [];
    expect(condition?.leftValue).toBe("={{ $json.channel === 'form' }}");
    expect(condition?.operator).toMatchObject({ type: 'boolean', operation: 'true' });
  });
});

describe('what the error workflow depends on', () => {
  it.each(['inquiry-intake', 'mailbox-intake', 'runs'])(
    'is named as the error workflow of %s',
    (file) => {
      expect(workflow(file).settings.errorWorkflow).toBe('fixwellErrors0001');
    },
  );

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

describe('the routes of the run log', () => {
  interface Rule {
    conditions: { conditions: { rightValue: string }[] };
  }
  const runs = workflow('runs');
  const parameters = nodeNamed(runs, 'Route')?.parameters as unknown as {
    options: { fallbackOutput?: string };
    rules: { values: Rule[] };
  };
  const routes = parameters.rules.values.map((rule) => rule.conditions.conditions[0]?.rightValue);

  it('reads the email runs for the email route', () => {
    expect(outputs(runs, 'Route')[routes.indexOf('email')]).toEqual(['Read email runs']);
  });

  it('answers 503 on the fallback, which follows the last rule', () => {
    expect(parameters.options.fallbackOutput).toBe('extra');
    expect(outputs(runs, 'Route')).toHaveLength(routes.length + 1);
    expect(outputs(runs, 'Route').at(-1)).toEqual(['Respond 503']);
  });
});

describe('the health workflow', () => {
  it('drops the request before its Code node', () => {
    const health = workflow('health');

    expect(outputs(health, 'Webhook')).toEqual([['Keep nothing of the request']]);
    expect(outputs(health, 'Keep nothing of the request')).toEqual([['Status']]);
    expect(nodeNamed(health, 'Keep nothing of the request')?.disabled).toBeFalsy();
  });
});

describe('the mailbox intake', () => {
  const mailbox = (): Workflow => workflow('mailbox-intake');
  const STOP = 'Stop: mail not processed';
  const KNOWN = 'Known or over the cap?';
  const CHAIN = ['Mail', 'Small enough?', 'Keep what the parser needs', 'Parse'];

  const parametersOf = (name: string): Record<string, unknown> =>
    nodeNamed(mailbox(), name)?.parameters ?? {};

  /** The value of the one boolean condition of an If node, for an item. */
  function condition(name: string, $json: unknown): unknown {
    const conditions = nodeNamed(mailbox(), name)?.parameters.conditions?.conditions ?? [];
    expect(conditions).toHaveLength(1);
    expect(conditions[0]?.operator).toMatchObject({ type: 'boolean', operation: 'true' });
    const body = /^=\{\{([\s\S]*)\}\}$/.exec(conditions[0]?.leftValue ?? '')?.[1] ?? '';
    // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the versioned expression
    return (new Function('$json', `return (${body})`) as (json: unknown) => unknown)($json);
  }

  it('bounds a mail in the main process before any Code node sees it', () => {
    for (let index = 0; index + 1 < CHAIN.length; index += 1) {
      expect(outputs(mailbox(), CHAIN[index] ?? '')[0]).toEqual([CHAIN[index + 1]]);
    }
    expect(nodeNamed(mailbox(), 'Small enough?')?.type).toBe('n8n-nodes-base.if');
    expect(nodeNamed(mailbox(), 'Keep what the parser needs')?.type).toBe('n8n-nodes-base.set');

    const reached = new Set<string>();
    const queue = ['Mail'];
    for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
      if (name === 'Keep what the parser needs' || reached.has(name)) continue;
      reached.add(name);
      queue.push(...outputs(mailbox(), name).flat());
    }
    expect([...reached].sort()).toEqual(['Mail', 'Small enough?']);
  });

  it('goes on to the pipeline through the gate, and ends on every other output', () => {
    expect(Object.keys(mailbox().connections).sort()).toEqual(
      [
        ...CHAIN,
        'Inquiry?',
        'Record event id',
        'Accepted?',
        KNOWN,
        'Hand over',
        'Run the pipeline',
      ].sort(),
    );
    expect(outputs(mailbox(), 'Mail')).toEqual([['Small enough?']]);
    expect(outputs(mailbox(), 'Small enough?')).toEqual([['Keep what the parser needs']]);
    expect(outputs(mailbox(), 'Parse')).toEqual([['Inquiry?']]);
    expect(outputs(mailbox(), 'Inquiry?')).toEqual([['Record event id']]);
    expect(outputs(mailbox(), 'Record event id')).toEqual([['Accepted?'], [STOP]]);
    expect(outputs(mailbox(), 'Accepted?')).toEqual([['Hand over'], [KNOWN]]);
    expect(outputs(mailbox(), KNOWN)).toEqual([[], [STOP]]);
    expect(outputs(mailbox(), 'Hand over')).toEqual([['Run the pipeline']]);
    expect(outputs(mailbox(), 'Run the pipeline')).toEqual([[], [STOP]]);
    expect(outputs(mailbox(), STOP)).toEqual([]);
  });

  // Those mails are marked read already: the failed execution is what says that they are lost.
  it('fails the execution for a mail it could not record or hand over, after the others', () => {
    expect(nodeNamed(mailbox(), STOP)).toMatchObject({
      type: 'n8n-nodes-base.stopAndError',
      parameters: { errorMessage: 'mail could not be recorded or handed over' },
    });
    // n8n runs the branches of a node from the top of the canvas down.
    const height = (name: string): number => nodeNamed(mailbox(), name)?.position?.[1] ?? NaN;
    for (const node of mailbox().nodes) {
      if (node.name !== STOP) expect(height(node.name)).toBeLessThan(height(STOP));
    }
  });

  it('has the error handling it needs, and nothing disabled', () => {
    const onError = mailbox().nodes.flatMap((node) =>
      node.onError ? [[node.name, node.onError]] : [],
    );

    expect(Object.fromEntries(onError)).toEqual({
      'Small enough?': 'continueRegularOutput',
      'Record event id': 'continueErrorOutput',
      'Run the pipeline': 'continueErrorOutput',
    });
    expect(mailbox().nodes.filter((node) => node.disabled)).toEqual([]);
    expect(mailbox().settings).toEqual({
      errorWorkflow: 'fixwellErrors0001',
      executionOrder: 'v1',
      executionTimeout: 300,
      saveDataErrorExecution: 'all',
      saveDataSuccessExecution: 'none',
    });
  });

  // A Postgres node that fails as a whole hands its input on as if it had succeeded.
  it('ends quietly only on a plain "not inserted", and fails without a true or false', () => {
    expect(nodeNamed(mailbox(), KNOWN)?.type).toBe('n8n-nodes-base.if');
    for (const name of ['Accepted?', KNOWN]) {
      expect(nodeNamed(mailbox(), name)?.parameters.conditions).toMatchObject({
        options: { typeValidation: 'strict' },
      });
    }
    expect(condition(KNOWN, { inserted: false })).toBe(true);
    for (const item of [
      { inserted: true },
      { inserted: 'false' },
      { skip: false, event: {} },
      {},
    ]) {
      expect(condition(KNOWN, item)).toBe(false);
    }

    const sources = Object.keys(mailbox().connections).flatMap((name) =>
      outputs(mailbox(), name).flatMap((targets, output) =>
        targets.includes(STOP) ? [`${name} ${String(output)}`] : [],
      ),
    );
    expect(sources.sort()).toEqual([`${KNOWN} 1`, 'Record event id 1', 'Run the pipeline 1']);
  });

  it('reads every unread mail of the inbox and marks it read', () => {
    expect(nodeNamed(mailbox(), 'Mail')).toMatchObject({
      type: 'n8n-nodes-base.emailReadImap',
      typeVersion: 2.2,
      credentials: { imap: { id: 'fixwellCredImap001', name: 'Fixwell mailbox' } },
    });
    expect(parametersOf('Mail')).toEqual({
      mailbox: 'INBOX',
      postProcessAction: 'read',
      format: 'simple',
      downloadAttachments: false,
      options: {
        // The server leaves out larger mails: the trigger holds whole mails in memory.
        customEmailConfig: '["UNSEEN",["SMALLER",2000000]]',
        trackLastMessageId: false,
      },
    });
  });

  it('records the id under a cap of 20 an hour, one statement for each mail', () => {
    expect(parametersOf('Record event id')).toEqual({
      resource: 'database',
      operation: 'executeQuery',
      query:
        "WITH recent AS (SELECT count(*) AS n FROM processed_events WHERE channel = 'email' AND first_seen_at > now() - interval '1 hour'), ins AS (INSERT INTO processed_events (event_id, channel) SELECT $1, 'email' FROM recent WHERE recent.n < $2 ON CONFLICT DO NOTHING RETURNING event_id) SELECT EXISTS (SELECT 1 FROM ins) AS inserted, (SELECT n FROM recent) AS recent",
      options: {
        connectionTimeout: 5,
        queryBatching: 'independently',
        queryReplacement: '={{ [$json.event.id, 20] }}',
      },
    });
  });

  // One item a call: the pipeline reads the first item of a call only, and would drop the rest.
  it('calls the pipeline once for each mail, without waiting for it', () => {
    expect(nodeNamed(mailbox(), 'Run the pipeline')).toMatchObject({
      type: 'n8n-nodes-base.executeWorkflow',
      typeVersion: 1.3,
    });
    expect(parametersOf('Run the pipeline')).toEqual({
      source: 'database',
      workflowId: { __rl: true, value: 'fixwellIntake0001', mode: 'id' },
      mode: 'each',
      options: { waitForSubWorkflow: false },
    });
  });

  // A call by any other id is refused without a trace: the caller succeeds, the mail is read.
  it('has the one id that the pipeline accepts calls from', () => {
    const { id } = mailbox() as Workflow & { id: string };

    expect(workflow('inquiry-intake').settings.callerIds).toBe(id);
  });

  it('continues only what was parsed and newly recorded', () => {
    expect(condition('Inquiry?', { skip: false })).toBe(true);
    for (const item of [{ skip: true }, {}]) expect(condition('Inquiry?', item)).toBe(false);
    expect(condition('Accepted?', { inserted: true })).toBe(true);
    for (const item of [{ inserted: false }, { inserted: 'true' }, { success: true }]) {
      expect(condition('Accepted?', item)).toBe(false);
    }
  });

  const half = 'a'.repeat(100_000);

  it.each([
    ['a small mail', { textPlain: 'Leak', textHtml: '<p>Leak</p>' }, true],
    ['a mail at the bound', { textPlain: half, textHtml: half }, true],
    ['a mail over the bound', { textPlain: half, textHtml: `${half}a` }, false],
    ['a large plain text', { textPlain: 'a'.repeat(300_000) }, false],
    ['a mail with no text fields', {}, true],
    ['a mail with null fields', { textPlain: null, textHtml: null }, true],
  ])('decides on the size of %s', (_case, item, expected) => {
    expect(condition('Small enough?', item)).toBe(expected);
  });
});

describe('the order of publishing', () => {
  const directory = resolve(import.meta.dirname, '../../workflows');
  // Code-unit order, as the shell's glob gives it in the container.
  const files = readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort();

  interface Call {
    type: string;
    parameters: { workflowId?: { value: string } };
  }
  const read = (file: string): { id: string; nodes: Call[] } =>
    JSON.parse(readFileSync(resolve(directory, file), 'utf8')) as { id: string; nodes: Call[] };

  const calls = files.flatMap((caller) =>
    read(caller)
      .nodes.filter((node) => node.type === 'n8n-nodes-base.executeWorkflow')
      .map((node) => ({
        caller,
        called:
          files.find((file) => read(file).id === node.parameters.workflowId?.value) ?? 'missing',
      })),
  );

  it('has a call to look at', () => {
    expect(calls).toContainEqual({ caller: 'mailbox-intake.json', called: 'inquiry-intake.json' });
  });

  it('puts every called workflow before its caller', () => {
    for (const { caller, called } of calls) {
      expect(files, `${caller} calls a workflow that has no file`).toContain(called);
      expect(
        files.indexOf(called),
        `${called} must sort before ${caller}: workflows are published in file-name order, and n8n refuses to publish a workflow whose called workflow is not published yet`,
      ).toBeLessThan(files.indexOf(caller));
    }
  });
});
