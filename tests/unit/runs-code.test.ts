// The "Check skill" and "Format" code of the runs workflow, run as it is in the file: which
// requests are served and what of a row is published.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

interface Check {
  route: 'intake' | 'email' | 'report' | 'failures' | 'invalid' | 'unknown';
  skill?: string;
}

interface Run {
  at: string;
  input: string;
  output: string;
  duration_ms: number;
  result: string;
}

type Formatted = { available: false } | { available: true; body: { skill: string; runs: Run[] } };

const file = resolve(import.meta.dirname, '../../workflows/runs.json');
const workflow = JSON.parse(readFileSync(file, 'utf8')) as {
  nodes: { name: string; parameters: { jsCode?: string } }[];
};
const { nodes } = workflow;

function codeOf(name: string): (...inputs: unknown[]) => [{ json: unknown }] {
  const code = nodes.find((node) => node.name === name)?.parameters.jsCode;
  if (code === undefined) throw new Error(`no code node "${name}"`);
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the versioned code, run as n8n does
  return new Function('$input', '$', code) as (...inputs: unknown[]) => [{ json: unknown }];
}

const item = (json: unknown): object => ({ first: () => ({ json }) });

const checkSkill = (query: unknown): Check =>
  codeOf('Check skill')(item({ query }))[0].json as Check;

const format = (skill: string, json: unknown): Formatted =>
  codeOf('Format')(item(json), () => item({ skill }))[0].json as Formatted;

function runsOf(skill: string, rows: object[]): Run[] {
  const result = format(skill, { rows });
  if (!result.available) throw new Error('no result');
  expect(result.body.skill).toBe(skill);
  return result.body.runs;
}

const INTAKE_SKILLS = ['n8n-ai-inquiry-triage', 'hubspot-crm-integration', 'slack-integration'];
const ERRORS = 'workflow-error-handling';
const EMAIL = 'inbound-email-imap';
const REPORT = 'google-workspace-apis';
// Every skill that shows runs of the intake.
const RUN_SKILLS = [...INTAKE_SKILLS, EMAIL];
const AT = '2026-12-24T10:00:00.000Z';

const intakeRow = {
  at: AT,
  service_type: 'plumbing',
  urgency: 'soon',
  classification_source: 'model',
  masked_name: 'Dana R.',
  masked_email: 'd***@example.com',
  contact_ok: true,
  deal_ok: true,
  slack_ok: true,
  duration_ms: 1200,
  result: 'ok',
};

const failureRow = {
  at: AT,
  workflow_name: 'Inquiry intake',
  last_node: 'Stop with failures',
  message: 'intake completed with failures: ops_app',
};

describe('which requests are served', () => {
  it.each(INTAKE_SKILLS)('reads the intake runs for %s', (skill) => {
    expect(checkSkill({ skill })).toEqual({ route: 'intake', skill });
  });

  it('reads the email runs for the inbound email skill', () => {
    expect(checkSkill({ skill: EMAIL })).toEqual({ route: 'email', skill: EMAIL });
  });

  it('reads the failures for the error handling skill', () => {
    expect(checkSkill({ skill: ERRORS })).toEqual({ route: 'failures', skill: ERRORS });
  });

  it('reads the daily reports for the Google Workspace skill', () => {
    expect(checkSkill({ skill: REPORT })).toEqual({ route: 'report', skill: REPORT });
  });

  it('ignores other parameters', () => {
    expect(checkSkill({ skill: ERRORS, limit: '9999', table: 'x' })).toEqual({
      route: 'failures',
      skill: ERRORS,
    });
  });

  it.each<[string, unknown]>([
    ['no query', undefined],
    ['no skill', {}],
    ['an empty one', { skill: '' }],
    ['upper case', { skill: 'Slack-integration' }],
    ['a space', { skill: 'slack integration' }],
    ['a trailing newline', { skill: 'slack-integration\n' }],
    ['a leading dash', { skill: '-slack' }],
    ['a double dash', { skill: 'a--b' }],
    ['65 characters', { skill: 'a'.repeat(65) }],
    ['a repeated parameter', { skill: ['slack-integration', 'slack-integration'] }],
    ['a list of one', { skill: ['slack-integration'] }],
    ['an object', { skill: { a: 'b' } }],
    ['a number', { skill: 1 }],
    ['SQL', { skill: "x';DROP TABLE intake_runs;--" }],
    ['a path', { skill: '../etc' }],
  ])('refuses %s', (_name, query) => {
    expect(checkSkill(query)).toEqual({ route: 'invalid' });
  });

  it.each(['nope', 'a'.repeat(64), 'constructor', 'slack'])('does not know %s', (skill) => {
    expect(checkSkill({ skill })).toEqual({ route: 'unknown' });
  });
});

describe('what a run says', () => {
  const input = 'plumbing inquiry from Dana R. (d***@example.com)';
  const common = { at: AT, duration_ms: 1200, result: 'ok' };

  it.each([
    ['n8n-ai-inquiry-triage', 'classified plumbing, soon (model)'],
    ['hubspot-crm-integration', 'contact ok, deal ok'],
    ['slack-integration', 'alert posted'],
  ])('for %s', (skill, output) => {
    expect(runsOf(skill, [intakeRow])).toEqual([{ ...common, input, output }]);
  });

  it.each([
    [{}, 'classified plumbing, soon (model); contact ok, deal ok; alert posted'],
    [
      { classification_source: 'fallback', contact_ok: false, deal_ok: null, slack_ok: null },
      'classified plumbing, soon (fallback); contact failed, deal skipped; alert failed',
    ],
  ])('for an email (%o)', (change, output) => {
    expect(runsOf(EMAIL, [{ ...intakeRow, ...change }])).toEqual([
      { ...common, input: 'email inquiry from Dana R. (d***@example.com)', output },
    ]);
  });

  it('withholds the domain of an email sender', () => {
    const [run] = runsOf(EMAIL, [{ ...intakeRow, masked_email: 'd***@example.org' }]);

    expect(run?.input).toBe('email inquiry from Dana R. (d***@***)');
  });

  it.each([
    [{ contact_ok: false, deal_ok: null }, 'contact failed, deal skipped'],
    [{ contact_ok: null, deal_ok: false }, 'contact failed, deal failed'],
  ])('about a CRM step that did not succeed (%o)', (change, output) => {
    expect(runsOf('hubspot-crm-integration', [{ ...intakeRow, ...change }])[0]?.output).toBe(
      output,
    );
  });

  it.each([false, null])('about an alert that was not posted (%s)', (slack_ok) => {
    expect(runsOf('slack-integration', [{ ...intakeRow, slack_ok }])[0]?.output).toBe(
      'alert failed',
    );
  });

  it('for a failure', () => {
    expect(runsOf(ERRORS, [failureRow])).toEqual([
      {
        at: AT,
        input: 'Inquiry intake: Stop with failures',
        output: 'intake completed with failures: ops_app',
        duration_ms: 0,
        result: 'error',
      },
    ]);
  });
});

const reportRow = {
  at: AT,
  day: '2026-12-24',
  result: 'ok',
  failed_step: '',
  inquiries: 7,
  duration_ms: 940,
};

describe('a daily report', () => {
  const run = (change: object): Run | undefined => runsOf(REPORT, [{ ...reportRow, ...change }])[0];

  it('that was appended to the sheet', () => {
    expect(run({})).toEqual({
      at: AT,
      input: 'report for 2026-12-24: 7 inquiries',
      output: 'row appended to the sheet',
      duration_ms: 940,
      result: 'ok',
    });
  });

  it('of a day without inquiries', () => {
    expect(run({ inquiries: 0 })?.input).toBe('report for 2026-12-24: 0 inquiries');
  });

  it.each(['token', 'append', 'database'])('that failed at %s', (failed_step) => {
    expect(run({ result: 'error', failed_step, inquiries: null })).toMatchObject({
      input: 'report for 2026-12-24',
      output: `failed at ${failed_step}`,
      result: 'error',
    });
  });

  it.each(['', 'slack', 'token for dana@example.com'])(
    'that names no known step: %j',
    (failed_step) => {
      expect(run({ result: 'error', failed_step })?.output).toBe('failed');
    },
  );

  it('says something of every demo day, also of the one without a count', () => {
    const path = resolve(import.meta.dirname, '../../db/fixtures/daily_reports.json');
    const demo = (JSON.parse(readFileSync(path, 'utf8')) as object[]).map((row) => ({
      ...reportRow,
      ...row,
    }));

    const inputs = runsOf(REPORT, demo).map(({ input }) => input);

    expect(inputs).toContain('report for 2026-12-24');
    for (const input of inputs) expect(input).toMatch(/^report for [\d-]+(: \d+ inquiries)?$/);
  });

  it('takes nothing else from a row', () => {
    const [found] = runsOf(REPORT, [{ ...reportRow, sheet_id: 'secret-sheet' }]);

    expect(Object.keys(found ?? {})).toEqual(['at', 'input', 'output', 'duration_ms', 'result']);
    expect(JSON.stringify(found)).not.toContain('secret');
  });
});

describe('the stored failure message', () => {
  const outputOf = (message: string): string | undefined =>
    runsOf(ERRORS, [{ ...failureRow, message }])[0]?.output;

  it.each([
    'intake completed with failures: ops_app',
    'intake completed with failures: hubspot_contact, slack, run_log',
  ])('is shown in the fixed form of the intake: %s', (message) => {
    expect(outputOf(message)).toBe(message);
  });

  it.each(['token', 'append', 'database'])("is shown when it is the report's own: %s", (step) => {
    expect(outputOf(`nightly report failed: ${step}`)).toBe(`nightly report failed: ${step}`);
  });

  it.each([
    'nightly report failed: token for dana@example.com',
    'nightly report failed: append\nDana',
    'nightly report failed: databases',
    'Dana: nightly report failed: token',
    'nightly report failed: slack',
    'duplicate key value violates unique constraint (email)=(dana@example.com)',
    'intake completed with failures: ',
    'intake completed with failures: ops_app for Dana Reyes',
    'intake completed with failures: ops_app\nDana',
    'Dana: intake completed with failures: ops_app',
  ])('is replaced otherwise: %j', (message) => {
    expect(outputOf(message)).toBe('unhandled error in Stop with failures');
  });
});

describe('a row that does not look masked', () => {
  it.each<[string, object]>([
    ['a clear address', { masked_email: 'dana@example.com' }],
    ['an address masked too late', { masked_email: 'da***@example.com' }],
    ['a name with a digit', { masked_name: 'Dana 5' }],
    ['a name with a full-width digit', { masked_name: 'Dana \uff15' }],
    ['an address as the name', { masked_name: 'dana@example.com' }],
    ['more after the address', { masked_email: 'd***@example.com and dana@example.com 555-0142' }],
    ['a full name', { masked_name: 'Dana Quillfeather' }],
    ['two initials', { masked_name: 'Dana Q. R.' }],
  ])('is left out: %s', (_name, change) => {
    for (const skill of INTAKE_SKILLS) {
      const runs = runsOf(skill, [{ ...intakeRow, ...change }, intakeRow]);

      expect(runs.map((run) => run.input)).toEqual([
        'plumbing inquiry from Dana R. (d***@example.com)',
      ]);
    }
    expect(runsOf(EMAIL, [{ ...intakeRow, ...change }, intakeRow])).toHaveLength(1);
  });

  it.each([
    '[hidden]',
    'D***',
    '\u738b***',
    'Dana',
    'Dana R.',
    'Dr. R.',
    "O'Neil B.",
    'Anne-Marie D.',
    'Jose\u0301 A.',
  ])('keeps the masked name %s', (masked_name) => {
    expect(runsOf('slack-integration', [{ ...intakeRow, masked_name }])).toHaveLength(1);
  });

  it('keeps every demo row', () => {
    const path = resolve(import.meta.dirname, '../../db/fixtures/intake_runs.json');
    const demo = JSON.parse(readFileSync(path, 'utf8')) as object[];

    expect(runsOf('slack-integration', demo)).toHaveLength(demo.length);
  });

  it('keeps what the intake itself writes', () => {
    const intake = resolve(import.meta.dirname, '../../workflows/inquiry-intake.json');
    const mask = (JSON.parse(readFileSync(intake, 'utf8')) as typeof workflow).nodes.find(
      (node) => node.name === 'Mask',
    )?.parameters.jsCode;
    // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the versioned code
    const run = new Function('$input', mask ?? '') as (input: object) => [{ json: unknown }];
    const rows = [
      'Dana Reyes',
      'Dana',
      "O'Neil Brook",
      'Anne-Marie Dubois',
      'Dr. Reyes',
      'Dana (work)',
      'Reyes, Dana',
      'Dana 2',
      '\u738b \u5c0f\u660e',
    ].map((name) => {
      const event = { data: { name, email: 'dana@example.com', phone: null } };
      const { masked } = run(item({ event }))[0].json as {
        masked: { name: string; email: string };
      };
      return { ...intakeRow, masked_name: masked.name, masked_email: masked.email };
    });

    expect(runsOf('slack-integration', rows)).toHaveLength(rows.length);
  });
});

describe('the domain of an address', () => {
  const inputOf = (masked_email: string): string | undefined =>
    runsOf('slack-integration', [{ ...intakeRow, masked_email }])[0]?.input;

  it.each([
    'd***@example.org',
    'd***@dana-quillfeather.example',
    'd***@sub.example.com',
    'd***@notexample.com',
  ])('is withheld: %s', (email) => {
    expect(inputOf(email)).toBe('plumbing inquiry from Dana R. (d***@***)');
  });

  it('is shown for the demo data', () => {
    expect(inputOf('d***@example.com')).toBe('plumbing inquiry from Dana R. (d***@example.com)');
  });
});

describe('what reaches the first Code node', () => {
  const [assignment] = (
    workflow.nodes.find((node) => node.name === 'Keep the skill parameter')?.parameters as {
      assignments: { assignments: { value: string }[] };
    }
  ).assignments.assignments;
  const expression = /^=\{\{([\s\S]*)\}\}$/.exec(assignment?.value ?? '')?.[1] ?? '';
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the versioned expression
  const keep = new Function('$json', `return (${expression})`) as (json: object) => unknown;

  it.each<[object, object]>([
    [{ skill: 'a', other: 'x' }, { skill: 'a' }],
    [{ skill: ['a', 'b'] }, { skill: ['a', 'b'] }],
    [{ other: 'x' }, {}],
  ])('is the skill parameter of %o alone', (query, kept) => {
    expect(keep({ query, body: 'x', headers: {} })).toEqual(kept);
  });
});

describe('the response', () => {
  it('cuts every text to 500 code points', () => {
    const long = '\u{1F6B0}'.repeat(600);
    const [intake] = runsOf('n8n-ai-inquiry-triage', [
      { ...intakeRow, service_type: long, urgency: long },
    ]);
    const [failure] = runsOf(ERRORS, [
      { ...failureRow, workflow_name: long, last_node: long, message: 'anything else' },
    ]);

    for (const text of [intake?.input, intake?.output, failure?.input, failure?.output]) {
      expect(Array.from(text ?? '')).toHaveLength(500);
      expect(text).not.toMatch(/\p{Surrogate}/u);
    }
  });

  it('keeps the order of the rows', () => {
    const rows = [3, 1, 2].map((duration_ms) => ({ ...intakeRow, duration_ms }));

    expect(runsOf('slack-integration', rows).map((run) => run.duration_ms)).toEqual([3, 1, 2]);
  });

  it.each([...RUN_SKILLS, ERRORS])('takes nothing else from a row for %s', (skill) => {
    const extra = {
      id: 'secret-id',
      event_ref: 'secret-ref',
      execution_id: 'secret-execution',
      failed_steps: 'secret-steps',
      email: 'secret-email',
      name: 'secret-name',
    };
    const row = skill === ERRORS ? failureRow : intakeRow;
    const runs = runsOf(skill, [{ ...row, ...extra }]);

    expect(Object.keys(runs[0] ?? {})).toEqual(['at', 'input', 'output', 'duration_ms', 'result']);
    expect(JSON.stringify(runs)).not.toContain('secret');
  });

  it('is empty for an empty table', () => {
    expect(runsOf(ERRORS, [])).toEqual([]);
  });

  // A query that could not start hands its input on instead of a result.
  it('is not made from anything but a result', () => {
    expect(format(ERRORS, { route: 'failures', skill: ERRORS })).toEqual({ available: false });
  });
});

describe('the statements', () => {
  const queries = (
    nodes as { name: string; type?: string; parameters: { query?: string; options?: object } }[]
  ).flatMap(({ parameters }) => (parameters.query === undefined ? [] : [parameters]));

  it('are fixed text that takes nothing from the request', () => {
    expect(queries).toHaveLength(4);
    for (const { query, options } of queries) {
      expect(query).not.toMatch(/^=|\{\{|\$\d/);
      expect(options).not.toHaveProperty('queryReplacement');
      expect(query).toMatch(/^SELECT .* ORDER BY at DESC, (id|day) DESC LIMIT 50\) AS latest$/);
    }
  });

  it('differ for email runs in the channel alone', () => {
    const queryOf = (name: string): string =>
      (nodes.find((node) => node.name === name)?.parameters as { query?: string }).query ?? '';

    expect(queryOf('Read email runs')).toBe(
      queryOf('Read intake runs').replace(
        'FROM intake_runs ORDER BY',
        "FROM intake_runs WHERE channel = 'email' ORDER BY",
      ),
    );
  });
});

describe('the statement of the daily reports', () => {
  it('leaves out the days that are still being reported', () => {
    const query = (
      nodes.find((node) => node.name === 'Read reports')?.parameters as { query?: string }
    ).query;

    expect(query).toContain("WHERE result IN ('ok', 'error') ORDER BY at DESC");
  });
});
