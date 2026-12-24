// The "Check skill" and "Format" code of the runs workflow, run as it is in the file: which
// requests are served and what of a row is published.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

interface Check {
  route: 'intake' | 'failures' | 'invalid' | 'unknown';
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
const { nodes } = JSON.parse(readFileSync(file, 'utf8')) as {
  nodes: { name: string; parameters: { jsCode?: string } }[];
};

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

  it('reads the failures for the error handling skill', () => {
    expect(checkSkill({ skill: ERRORS })).toEqual({ route: 'failures', skill: ERRORS });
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

describe('the stored failure message', () => {
  const outputOf = (message: string): string | undefined =>
    runsOf(ERRORS, [{ ...failureRow, message }])[0]?.output;

  it.each([
    'intake completed with failures: ops_app',
    'intake completed with failures: hubspot_contact, slack, run_log',
  ])('is shown in the fixed form of the intake: %s', (message) => {
    expect(outputOf(message)).toBe(message);
  });

  it.each([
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
  ])('is left out: %s', (_name, change) => {
    for (const skill of INTAKE_SKILLS) {
      const runs = runsOf(skill, [{ ...intakeRow, ...change }, intakeRow]);

      expect(runs.map((run) => run.input)).toEqual([
        'plumbing inquiry from Dana R. (d***@example.com)',
      ]);
    }
  });

  it.each(['[hidden]', 'D***', '\u738b***'])('keeps the masked name %s', (masked_name) => {
    expect(runsOf('slack-integration', [{ ...intakeRow, masked_name }])).toHaveLength(1);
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

  it.each([...INTAKE_SKILLS, ERRORS])('takes nothing else from a row for %s', (skill) => {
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
    expect(queries).toHaveLength(2);
    for (const { query, options } of queries) {
      expect(query).not.toMatch(/^=|\{\{|\$\d/);
      expect(options).not.toHaveProperty('queryReplacement');
      expect(query).toMatch(/^SELECT .* ORDER BY at DESC, id DESC LIMIT 50\) AS latest$/);
    }
  });
});
