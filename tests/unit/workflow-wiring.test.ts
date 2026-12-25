// How the nodes of the versioned workflows are joined, and settings other parts depend on.
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { testCopyOf } from '../helpers/report.ts';

interface Node {
  name: string;
  type: string;
  typeVersion?: number;
  credentials?: object;
  position?: number[];
  onError?: string;
  disabled?: boolean;
  alwaysOutputData?: boolean;
  parameters: {
    conditions?: { combinator: string; conditions: Condition[] };
    jsCode?: string;
    query?: string;
  };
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

describe('the gate of the inquiry intake', () => {
  const intake = workflow('inquiry-intake');
  const CAP = 'Over the cap?';

  const parametersOf = (name: string): Record<string, unknown> =>
    nodeNamed(intake, name)?.parameters ?? {};

  /** The value of the one strict boolean condition of an If node, for an item. */
  function condition(name: string, $json: unknown): unknown {
    const { options, conditions } = nodeNamed(intake, name)?.parameters.conditions as unknown as {
      options: { typeValidation: string };
      conditions: Condition[];
    };
    expect(options.typeValidation).toBe('strict');
    expect(conditions).toHaveLength(1);
    expect(conditions[0]?.operator).toMatchObject({ type: 'boolean', operation: 'true' });
    const body = /^=\{\{([\s\S]*)\}\}$/.exec(conditions[0]?.leftValue ?? '')?.[1] ?? '';
    // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the versioned expression
    return (new Function('$json', `return (${body})`) as (json: unknown) => unknown)($json);
  }

  /** The node at which an item that leaves "Record event id" by its first output ends up. */
  function answer(item: unknown): string {
    let name = 'New event?';
    while (nodeNamed(intake, name)?.type === 'n8n-nodes-base.if') {
      const next = outputs(intake, name)[condition(name, item) === true ? 0 : 1];
      expect(next).toHaveLength(1);
      name = next?.[0] ?? '';
    }
    return name;
  }

  it('records the id under a cap of 60 an hour, with a constant statement', () => {
    expect(parametersOf('Record event id')).toEqual({
      resource: 'database',
      operation: 'executeQuery',
      query:
        "WITH recent AS (SELECT count(*) AS n FROM processed_events WHERE channel = 'form' AND first_seen_at > now() - interval '1 hour'), known AS (SELECT 1 FROM processed_events WHERE event_id = $1), ins AS (INSERT INTO processed_events (event_id) SELECT $1 FROM recent WHERE recent.n < $2 AND NOT EXISTS (SELECT 1 FROM known) ON CONFLICT DO NOTHING RETURNING event_id) SELECT EXISTS (SELECT 1 FROM ins) AS inserted, EXISTS (SELECT 1 FROM known) AS known, (SELECT n >= $2 FROM recent) AS capped",
      options: {
        connectionTimeout: 5,
        queryReplacement: "={{ [$json.event.id.toLowerCase().replace(/^urn:uuid:/, ''), 60] }}",
      },
    });
  });

  it('asks three questions of the answer, one node after the other', () => {
    expect(outputs(intake, 'Record event id')).toEqual([['New event?'], ['Respond 503']]);
    expect(outputs(intake, 'New event?')).toEqual([['Accepted event'], [CAP]]);
    expect(outputs(intake, CAP)).toEqual([['Respond 429'], ['Known event?']]);
    expect(outputs(intake, 'Known event?')).toEqual([['Respond 200 duplicate'], ['Respond 503']]);
    expect(nodeNamed(intake, CAP)?.type).toBe('n8n-nodes-base.if');
    for (const name of ['Respond 429', 'Respond 200 duplicate', 'Respond 503']) {
      expect(outputs(intake, name)).toEqual([]);
    }
  });

  const row = (inserted: boolean, known: boolean, capped: boolean): object => ({
    inserted,
    known,
    capped,
  });

  it.each<[string, object, string]>([
    ['a new event', row(true, false, false), 'Accepted event'],
    ['a known event', row(false, true, false), 'Respond 200 duplicate'],
    ['a known event at the cap', row(false, true, true), 'Respond 200 duplicate'],
    ['a new event at the cap', row(false, false, true), 'Respond 429'],
    ['the loser of two at the same moment', row(false, false, false), 'Respond 200 duplicate'],
  ])('answers %s', (_name, item, node) => {
    expect(answer(item)).toBe(node);
  });

  // What a Postgres node that failed as a whole hands on, and other shapes without the answer.
  it.each<[string, object]>([
    ['its own input', { event: { id: 'x' } }],
    ['nothing', {}],
    ['a bare success', { success: true }],
    ['words for booleans', { inserted: 'false', known: 'false', capped: 'true' }],
    ['no "known"', { inserted: false, capped: true }],
    ['no "capped"', { inserted: false, known: true }],
    ['no "inserted"', { known: false, capped: true }],
  ])('answers 503 to an item with %s', (_name, item) => {
    expect(answer(item)).toBe('Respond 503');
  });

  it('refuses over the cap with a fixed body and says when to come back', () => {
    expect(nodeNamed(intake, 'Respond 429')).toMatchObject({
      type: 'n8n-nodes-base.respondToWebhook',
      typeVersion: 1.5,
    });
    expect(parametersOf('Respond 429')).toEqual({
      respondWith: 'json',
      responseBody: '{"error":"too_many_inquiries"}',
      options: {
        responseCode: 429,
        responseHeaders: { entries: [{ name: 'Retry-After', value: '600' }] },
      },
    });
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

describe('the deal link of the alert', () => {
  const intake = workflow('inquiry-intake');
  const READ = 'Read records address';

  it('reads the setting behind the join of both entries and before the alert', () => {
    expect(outputs(intake, 'Mask')).toEqual([[READ]]);
    expect(outputs(intake, READ)).toEqual([['Build Claude request']]);
    // No way to the alert but through "Mask".
    const reached = new Set<string>();
    const queue = ['Webhook', 'From the mailbox workflow'];
    for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
      if (name === READ || reached.has(name)) continue;
      reached.add(name);
      queue.push(...outputs(intake, name).flat());
    }
    expect(reached).not.toContain('Build alert');
  });

  // Without the setting, or without the database, the alert goes out without the button.
  it('cannot fail the run or end it', () => {
    expect(nodeNamed(intake, READ)).toMatchObject({
      type: 'n8n-nodes-base.postgres',
      alwaysOutputData: true,
      onError: 'continueRegularOutput',
      credentials: { postgres: { id: 'fixwellCredAppDb01' } },
    });
    expect(nodeNamed(intake, READ)?.parameters.query).toBe(
      "SELECT value FROM app_settings WHERE key = 'hubspot_records_url'",
    );
  });

  it('has no address of its own in the code', () => {
    expect(nodeNamed(intake, 'Build alert')?.parameters.jsCode).not.toContain(
      'app.hubspot.com/contacts/0',
    );
  });
});

describe('what the error workflow depends on', () => {
  it.each(['inquiry-intake', 'mailbox-intake', 'nightly-report', 'runs'])(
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

  it.each([
    'Check skill',
    'Format',
    'Read intake runs',
    'Read email runs',
    'Read failures',
    'Read reports',
  ])('answers 503 from "%s"', (name) => {
    expect(nodeNamed(runs, name)?.onError).toBe('continueErrorOutput');
    expect(outputs(runs, name)[1]).toEqual(['Respond 503']);
  });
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

  it('reads the daily reports for the report route', () => {
    expect(outputs(runs, 'Route')[routes.indexOf('report')]).toEqual(['Read reports']);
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

describe('the nightly report', () => {
  const file = 'nightly-report';
  const report = (): Workflow => workflow(file);
  const STOPS = ['Stop: token', 'Stop: append', 'Stop: database'];
  // The Set nodes that keep fixed fields only, ahead of everything else on a failure path.
  const REDUCERS = [
    'Keep token failure',
    'Keep append failure',
    'Keep database failure',
    'Drop the answers',
  ];
  const CLAIMED_DAY = "={{ $('Claim the day').first().json.day }}";

  const parametersOf = (name: string): Record<string, unknown> =>
    nodeNamed(report(), name)?.parameters ?? {};

  /** The value of an expression of the workflow, with what it refers to replaced. */
  function evaluate(expression: string, scope: Record<string, unknown>): unknown {
    const body = /^=\{\{([\s\S]*)\}\}$/.exec(expression)?.[1];
    if (body === undefined) throw new Error(`not one expression: ${expression}`);
    // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the versioned expression
    const run = new Function(...Object.keys(scope), `return (${body})`) as (
      ...values: unknown[]
    ) => unknown;
    return run(...Object.values(scope));
  }

  function condition(name: string, $json: unknown): unknown {
    const { options, conditions } = nodeNamed(report(), name)?.parameters.conditions as unknown as {
      options: { typeValidation: string };
      conditions: Condition[];
    };
    expect(options.typeValidation).toBe('strict');
    expect(conditions).toHaveLength(1);
    expect(conditions[0]?.operator).toMatchObject({ type: 'boolean', operation: 'true' });
    return evaluate(conditions[0]?.leftValue ?? '', { $json });
  }

  it('has no Code node, and nothing disabled', () => {
    const { nodes } = report();

    expect(nodes.map((node) => node.type)).not.toContain('n8n-nodes-base.code');
    expect(nodes.filter((node) => node.disabled)).toEqual([]);
  });

  it('is joined in one chain, with a way out of every step', () => {
    const wiring = Object.fromEntries(
      report().nodes.map(({ name }) => [name, outputs(report(), name)]),
    );

    expect(wiring).toEqual({
      'Every night': [['Claim the day']],
      'Claim the day': [['New day?'], ['Stop: database']],
      'New day?': [['Read figures'], ['Already reported?']],
      'Already reported?': [[], ['Stop: database']],
      'Read figures': [['Figures read?'], ['Keep database failure']],
      'Figures read?': [['Sign assertion'], ['Keep database failure']],
      'Sign assertion': [['Assertion signed?'], ['Keep token failure']],
      'Assertion signed?': [['Get access token'], ['Keep token failure']],
      'Get access token': [['Token received?'], ['Keep token failure']],
      'Token received?': [['Append row'], ['Keep token failure']],
      'Append row': [['Row appended?'], ['Keep append failure']],
      'Row appended?': [['Mark done'], ['Keep append failure']],
      'Mark done': [['Marked?'], ['Drop the answers']],
      'Marked?': [[], ['Drop the answers']],
      'Keep token failure': [['Mark failed: token']],
      'Keep append failure': [['Mark failed: append']],
      'Keep database failure': [['Mark failed: database']],
      'Drop the answers': [['Stop: database']],
      'Mark failed: token': [['Stop: token']],
      'Mark failed: append': [['Stop: append']],
      'Mark failed: database': [['Stop: database']],
      'Stop: token': [],
      'Stop: append': [],
      'Stop: database': [],
    });
  });

  it('ends quietly only on a day that is plainly claimed already', () => {
    expect(condition('New day?', { claimed: true })).toBe(true);
    for (const item of [{ claimed: false }, { claimed: 'true' }, {}]) {
      expect(condition('New day?', item)).toBe(false);
    }
    expect(condition('Already reported?', { claimed: false })).toBe(true);
    for (const item of [{ claimed: 'false' }, { success: true }, {}]) {
      expect(condition('Already reported?', item)).toBe(false);
    }
  });

  it('goes on only with the figures and all three settings', () => {
    const figures = {
      inquiries: 0,
      service_account_email: 'reports@example.com',
      sheet_id: 'sheet',
      sheet_range: 'Daily!A:K',
    };

    expect(condition('Figures read?', figures)).toBe(true);
    for (const key of ['service_account_email', 'sheet_id', 'sheet_range']) {
      expect(condition('Figures read?', { ...figures, [key]: null })).toBe(false);
      expect(condition('Figures read?', { ...figures, [key]: '' })).toBe(false);
    }
    // The input, passed on by a node that failed as a whole.
    expect(condition('Figures read?', { claimed: true, day: '2026-01-01' })).toBe(false);
  });

  // A JWT node that fails as a whole, its credential missing, hands its input on.
  it('asks for a token only with an assertion', () => {
    expect(condition('Assertion signed?', { token: 'signed' })).toBe(true);
    for (const item of [{ token: '' }, { token: 1 }, { inquiries: 0, sheet_id: 'sheet' }, {}]) {
      expect(condition('Assertion signed?', item)).toBe(false);
    }
  });

  // A Postgres node that fails as a whole hands its input on: here the answer of the sheet.
  it('ends quietly only on a plain success of the last statement', () => {
    expect(condition('Marked?', { success: true })).toBe(true);
    for (const item of [{ success: 'true' }, { statusCode: 200, body: {} }, {}]) {
      expect(condition('Marked?', item)).toBe(false);
    }
  });

  it('follows no redirect, which would send the assertion or the token on', () => {
    for (const name of ['Get access token', 'Append row']) {
      expect(parametersOf(name)).toMatchObject({
        options: { redirect: { redirect: { followRedirects: false } } },
      });
    }
  });

  it('goes on only with a token, and only with one appended row', () => {
    const token = { statusCode: 200, body: { access_token: 'mock-access-token' } };

    expect(condition('Token received?', token)).toBe(true);
    for (const item of [
      { statusCode: 400, body: token.body },
      { statusCode: 200, body: {} },
      { statusCode: 200, body: { access_token: '' } },
      { statusCode: 200, body: 'mock-access-token' },
      { statusCode: 200 },
      {},
    ]) {
      expect(condition('Token received?', item)).toBe(false);
    }

    const appended = { statusCode: 200, body: { updates: { updatedRows: 1 } } };
    expect(condition('Row appended?', appended)).toBe(true);
    for (const item of [
      { statusCode: 403, body: appended.body },
      { statusCode: 200, body: { updates: { updatedRows: 0 } } },
      { statusCode: 200, body: { updates: { updatedRows: '1' } } },
      { statusCode: 200, body: {} },
      { statusCode: 200 },
      {},
    ]) {
      expect(condition('Row appended?', item)).toBe(false);
    }
  });

  it('lets no answer, token or assertion reach a Stop node', () => {
    const sources = report().nodes.filter(({ type }) =>
      ['n8n-nodes-base.httpRequest', 'n8n-nodes-base.jwt'].includes(type),
    );
    expect(sources).toHaveLength(3);

    const reached = new Set<string>();
    const queue = sources.map(({ name }) => name);
    for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
      if (reached.has(name)) continue;
      reached.add(name);
      if (!REDUCERS.includes(name)) queue.push(...outputs(report(), name).flat());
    }
    expect([...reached].filter((name) => STOPS.includes(name))).toEqual([]);
    // "Keep database failure" follows a database node only.
    expect([...reached].filter((name) => REDUCERS.includes(name)).sort()).toEqual([
      'Drop the answers',
      'Keep append failure',
      'Keep token failure',
    ]);
  });

  it.each<[string, string | undefined]>([
    ['Keep token failure', 'token'],
    ['Keep append failure', 'append'],
    ['Keep database failure', 'database'],
    ['Drop the answers', undefined],
  ])('keeps only fixed fields in "%s"', (name, step) => {
    expect(nodeNamed(report(), name)?.type).toBe('n8n-nodes-base.set');
    const parameters = parametersOf(name) as {
      includeOtherFields?: boolean;
      assignments: { assignments: { name: string; value: string }[] };
    };

    expect(parameters.includeOtherFields).toBe(false);
    expect(
      parameters.assignments.assignments.map(({ name: field, value }) => [field, value]),
    ).toEqual([['day', CLAIMED_DAY], ...(step === undefined ? [] : [['step', step]])]);
  });

  it.each(['token', 'append', 'database'])('ends a failure with a fixed message: %s', (step) => {
    expect(nodeNamed(report(), `Stop: ${step}`)?.type).toBe('n8n-nodes-base.stopAndError');
    expect(parametersOf(`Stop: ${step}`)).toEqual({
      errorMessage: `nightly report failed: ${step}`,
    });
  });

  it('calls both services with a full answer, two tries and a way out', () => {
    const requests = report().nodes.filter((node) => node.type === 'n8n-nodes-base.httpRequest');
    expect(requests.map(({ name }) => name)).toEqual(['Get access token', 'Append row']);

    for (const node of requests) {
      expect(node).toMatchObject({
        typeVersion: 4.5,
        retryOnFail: true,
        maxTries: 2,
        onError: 'continueErrorOutput',
        parameters: {
          method: 'POST',
          options: {
            timeout: 10_000,
            response: { response: { fullResponse: true, neverError: true } },
          },
        },
      });
      expect(node.credentials).toBeUndefined();
    }
  });

  it('asks for a token with the assertion, as a form', () => {
    expect(parametersOf('Get access token')).toMatchObject({
      url: 'http://egress:8080/google-oauth/token',
      contentType: 'form-urlencoded',
      bodyParameters: {
        parameters: [
          { name: 'grant_type', value: 'urn:ietf:params:oauth:grant-type:jwt-bearer' },
          { name: 'assertion', value: '={{ $json.token }}' },
        ],
      },
    });
  });

  it('signs the five claims of a token request that lasts five minutes', () => {
    const node = nodeNamed(report(), 'Sign assertion');
    expect(node).toMatchObject({
      type: 'n8n-nodes-base.jwt',
      onError: 'continueErrorOutput',
      parameters: { operation: 'sign', useJson: true },
      credentials: { jwtAuth: { id: 'fixwellCredGoogle1' } },
    });
    let now = 1_800_000_000_999;
    const clock = { now: () => (now += 1_000) };
    const claims = evaluate(String(parametersOf('Sign assertion')['claimsJson']), {
      $json: { service_account_email: 'reports@example.com' },
      Date: clock,
    });

    expect(JSON.parse(String(claims))).toEqual({
      iss: 'reports@example.com',
      scope: 'https://www.googleapis.com/auth/spreadsheets',
      aud: 'https://oauth2.googleapis.com/token',
      iat: 1_800_000_001,
      exp: 1_800_000_301,
    });
  });

  it('puts the encoded sheet id and range into the path of the append', () => {
    const url = String(parametersOf('Append row')['url']);
    const figures = { sheet_id: 'a/b?c#d', sheet_range: "'Daily figures'!A:K" };
    const $ = (name: string): unknown => {
      expect(name).toBe('Read figures');
      return { first: () => ({ json: figures }) };
    };

    expect(url.startsWith('=')).toBe(true);
    const built = url
      .slice(1)
      .replace(/\{\{([\s\S]*?)\}\}/g, (_, body: string) => String(evaluate(`={{${body}}}`, { $ })));

    expect(built).toBe(
      "http://egress:8080/google-sheets/v4/spreadsheets/a%2Fb%3Fc%23d/values/'Daily%20figures'!A%3AK:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS",
    );
    expect(parametersOf('Append row')).toMatchObject({
      sendHeaders: true,
      headerParameters: {
        parameters: [{ name: 'Authorization', value: '=Bearer {{ $json.body.access_token }}' }],
      },
      contentType: 'json',
      specifyBody: 'json',
    });
  });

  it('appends the day and the ten figures, in the order of the columns', () => {
    const columns = [
      'day',
      'inquiries',
      'form',
      'email',
      'emergency',
      'soon',
      'routine',
      'fallback',
      'with_failed_step',
      'failures',
      'avg_duration_ms',
    ];
    const figures = {
      sheet_id: 'not part of the row',
      ...Object.fromEntries(columns.map((column, index) => [column, index])),
    };
    const body = evaluate(String(parametersOf('Append row')['jsonBody']), {
      $: () => ({ first: () => ({ json: figures }) }),
    });

    expect(JSON.parse(String(body))).toEqual({ values: [columns.map((_, index) => index)] });
  });

  const statement = (name: string): { query: string; replacement: string | undefined } => {
    const { query, options } = parametersOf(name) as {
      query: string;
      options: { queryReplacement?: string };
    };
    return { query, replacement: options.queryReplacement };
  };

  it('claims the day and marks it with constant statements', () => {
    expect(statement('Claim the day')).toEqual({
      query:
        "WITH ins AS (INSERT INTO daily_reports (day) VALUES ((now() AT TIME ZONE 'UTC')::date) ON CONFLICT DO NOTHING RETURNING day) SELECT EXISTS (SELECT 1 FROM ins) AS claimed, (now() AT TIME ZONE 'UTC')::date::text AS day",
      replacement: undefined,
    });
    expect(statement('Mark done')).toEqual({
      query:
        "UPDATE daily_reports SET result = 'ok', inquiries = $2, duration_ms = (extract(epoch FROM now() - at) * 1000)::integer WHERE day = $1",
      replacement:
        "={{ [$('Claim the day').first().json.day, $('Read figures').first().json.inquiries] }}",
    });
    for (const step of ['token', 'append', 'database']) {
      expect(statement(`Mark failed: ${step}`)).toEqual({
        query:
          "UPDATE daily_reports SET result = 'error', failed_step = $2, duration_ms = (extract(epoch FROM now() - at) * 1000)::integer WHERE day = $1",
        replacement: '={{ [$json.day, $json.step] }}',
      });
      expect(nodeNamed(report(), `Mark failed: ${step}`)?.onError).toBe('continueRegularOutput');
    }
  });

  it('reads the figures with one constant statement', () => {
    const { query, replacement } = statement('Read figures');

    expect(query).toMatch(/^WITH /);
    expect(query).not.toMatch(/\{\{|\$\d|;/);
    expect(replacement).toBeUndefined();
  });

  it('uses the app database for every statement', () => {
    const queries = report().nodes.filter((node) => node.type === 'n8n-nodes-base.postgres');

    expect(queries).toHaveLength(6);
    for (const node of queries) {
      expect(node.credentials).toEqual({
        postgres: { id: 'fixwellCredAppDb01', name: 'Fixwell app database' },
      });
    }
  });

  it('runs at 23:50, and stores nothing of a run', () => {
    expect(nodeNamed(report(), 'Every night')).toMatchObject({
      type: 'n8n-nodes-base.scheduleTrigger',
      parameters: { rule: { interval: [{ field: 'cronExpression', expression: '50 23 * * *' }] } },
    });
    expect(report().settings).toEqual({
      errorWorkflow: 'fixwellErrors0001',
      executionOrder: 'v1',
      executionTimeout: 120,
      saveDataErrorExecution: 'none',
      saveDataSuccessExecution: 'none',
      saveManualExecutions: false,
      timezone: 'UTC',
    });
    expect((report() as Workflow & { id: string }).id).toBe('fixwellReport0001');
  });

  it('is copied for the tests with another id, name and schedule, and nothing else', () => {
    const committed = readFileSync(
      resolve(import.meta.dirname, '../../workflows', `${file}.json`),
      'utf8',
    );
    const original = JSON.parse(committed) as Workflow & { id: string; name: string };
    const copy = JSON.parse(testCopyOf(committed)) as Workflow & { id: string; name: string };
    const trigger = original.nodes.findIndex((node) => node.name === 'Every night');

    expect(copy.id).toBe('fixwellReportTest1');
    expect(copy.name).toBe('Nightly report (test copy)');
    expect(copy.nodes[trigger]?.parameters).toEqual({
      rule: { interval: [{ field: 'seconds', secondsInterval: 10 }] },
    });
    expect({
      ...copy,
      id: original.id,
      name: original.name,
      nodes: copy.nodes.map((node, index) =>
        index === trigger ? { ...node, parameters: original.nodes[trigger]?.parameters } : node,
      ),
    }).toEqual(original);
  });
});
