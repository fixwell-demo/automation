// What deploy/compose.yml and the deploy job promise about the public run log and about the size of
// the temporary directory of n8n.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { ROOT } from '../integration/env.ts';

const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8');
const deploy = read('deploy/compose.yml');
const ci = read('.github/workflows/ci.yml');

/** The `traefik.*` labels of the deploy file, by key. */
const labels = new Map(
  [...deploy.matchAll(/^ {6}- (traefik\.[^=]+)=(.*)$/gm)].map((match) => [
    match[1] ?? '',
    match[2] ?? '',
  ]),
);

const router = (name: string, setting: string): string | undefined =>
  labels.get(`traefik.http.routers.${name}.${setting}`);

const rateLimit = (name: string, setting: string): string | undefined =>
  labels.get(`traefik.http.middlewares.${name}.ratelimit.${setting}`);

describe('the router of the run log', () => {
  it('matches the run log on the public host', () => {
    expect(router('automation-runs', 'rule')).toBe(
      'Host(`flows.fixwelldemo.com`) && PathPrefix(`/webhook/runs`)',
    );
  });

  // Traefik ranks routers by the length of the rule, and the server's policy allows no `priority`.
  it('wins over the router of the other webhooks', () => {
    expect(router('automation-runs', 'rule')?.length).toBeGreaterThan(
      router('automation', 'rule')?.length ?? Infinity,
    );
  });

  it.each(['entrypoints', 'tls'])('has the %s of the other router', (setting) => {
    expect(router('automation-runs', setting)).toBe(router('automation', setting));
  });

  it('goes to the same service', () => {
    expect(router('automation-runs', 'service')).toBe('automation');
  });

  it('has a tighter rate limit of its own, per visitor', () => {
    expect(router('automation-runs', 'middlewares')).toBe('automation-runs');
    expect(rateLimit('automation-runs', 'average')).toBe('2');
    expect(rateLimit('automation-runs', 'burst')).toBe('10');
    expect(rateLimit('automation-runs', 'sourcecriterion.ipstrategy.depth')).toBe('1');
  });

  it('leaves the limit of the other webhooks as it was', () => {
    expect(router('automation', 'rule')).toBe(
      'Host(`flows.fixwelldemo.com`) && PathPrefix(`/webhook/`)',
    );
    expect(router('automation', 'middlewares')).toBe('automation-webhooks');
    expect(rateLimit('automation-webhooks', 'average')).toBe('5');
    expect(rateLimit('automation-webhooks', 'burst')).toBe('20');
  });
});

describe('the temporary directory of n8n', () => {
  it('has a size', () => {
    const start = deploy.indexOf('\n  automation:\n');
    const service = deploy.slice(start, deploy.indexOf('\n  egress:\n'));

    expect(service).toMatch(/^ {6}- \/tmp:size=64m$/m);
  });
});

describe('the check of the run log after a deploy', () => {
  const step = /- name: Check that the run log is public[\s\S]*?(?=\n {6}- name:|$)/.exec(ci)?.[0];

  it('asks the public address as the hub does', () => {
    expect(step).toContain(
      'https://flows.fixwelldemo.com/webhook/runs?skill=n8n-ai-inquiry-triage',
    );
    expect(step).toContain("-H 'Origin: https://fixwelldemo.com'");
  });

  it('checks the list and the CORS header, within three minutes', () => {
    expect(step).toContain(`jq -e '.runs | type == "array"'`);
    expect(step).toContain(
      "'^access-control-allow-origin: https://fixwelldemo\\.com[[:space:]]*$'",
    );
    expect(step).toContain('--max-time 10');
    expect(step).toContain('SECONDS + 180');
  });

  // Each of the three has to hold, and running out of time has to fail the job.
  it('waits for a 200 and all of it, and fails otherwise', () => {
    expect(step).toMatch(/until \[ "\$\(curl [\s\S]*?-w '%\{http_code\}' "\$url"\)" = 200 \] &&\n/);
    expect(step).toMatch(/jq -e [^\n]* >\/dev\/null &&\n\s+grep -qi /);
    expect(step).toMatch(/if \[ "\$SECONDS" -ge "\$deadline" \]; then\n[^\n]*\n\s+exit 1\n\s+fi\n/);
  });
});

describe('the smoke test of the deployed image without a mailbox', () => {
  const smoke = read('scripts/deploy-smoke.sh');
  const NAME = 'assert_mailbox_workflow_is_left_unpublished';
  const body = new RegExp(`^${NAME}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, 'm').exec(smoke)?.[0];

  it('runs the check', () => {
    expect(smoke).toMatch(new RegExp(`^${NAME}$`, 'm'));
  });

  it('wants the workflow imported, not active, and the others active', () => {
    expect(body).toContain('n8n list:workflow --onlyId');
    expect(body).toContain('n8n list:workflow --active=true --onlyId');
    expect(body).toContain('fixwellMailbox001');
    for (const id of ['Errors0001', 'Health0001', 'Intake0001', 'Runs000001']) {
      expect(body).toContain(`fixwell${id}`);
    }
  });

  it('wants both lines of the start', () => {
    expect(body).toContain("'not published: Mailbox intake (no mailbox configured)'");
    expect(body).toContain("'left out fixwellCredImap001 (imap)'");
  });
});

describe('the smoke test of the deployed image without a Google sheet', () => {
  const smoke = read('scripts/deploy-smoke.sh');
  const NAME = 'assert_report_workflow_is_left_unpublished';
  const body = new RegExp(`^${NAME}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, 'm').exec(smoke)?.[0];

  it('runs the check', () => {
    expect(smoke).toMatch(new RegExp(`^${NAME}$`, 'm'));
  });

  it('wants the workflow imported, not active, and the start to say why', () => {
    expect(body).toContain('n8n list:workflow --onlyId');
    expect(body).toContain('n8n list:workflow --active=true --onlyId');
    expect(body).toContain('fixwellReport0001');
    for (const line of [
      'not published: Nightly report (no Google sheet configured)',
      'left out fixwellCredGoogle1 (jwtAuth)',
      'settings: no Google sheet configured, no keys to remove',
    ]) {
      expect(body).toContain(line);
    }
  });

  it('compares the report days of the run log with the fixtures after the reset', () => {
    expect(smoke).toContain('require("./db/fixtures/daily_reports.json")');
    expect(smoke).toMatch(/^ {2}wait_for_run_log google-workspace-apis report-fixtures$/m);
  });
});

describe('the smoke test of the deployed image with a workflow that is not in the repository', () => {
  const smoke = read('scripts/deploy-smoke.sh');
  const bodyOf = (name: string): string | undefined =>
    new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, 'm').exec(smoke)?.[0];

  it('publishes it before the restart and checks it after', () => {
    expect(smoke).toMatch(
      /^publish_stale_workflow\nstep 'restart of automation'\n[\s\S]*?^compose restart automation\nwait_for_webhooks\n[\s\S]*?^assert_stale_workflow_is_unpublished$/m,
    );
  });

  it('adds a webhook through the n8n CLI and waits until it answers', () => {
    const body = bodyOf('publish_stale_workflow');

    expect(body).toContain('n8n import:workflow');
    expect(body).toContain('n8n publish:workflow');
    expect(body).toContain('get /webhook/stale-check');
    expect(smoke).toContain('"path":"stale-check"');
  });

  it('wants it unpublished, said so, kept and no longer answering', () => {
    const body = bodyOf('assert_stale_workflow_is_unpublished');

    expect(body).toContain('"unpublished: $stale_id (not in the repository)"');
    expect(body).toContain('n8n list:workflow --active=true --onlyId');
    expect(body).toContain('n8n list:workflow --onlyId');
    expect(body).toContain('is not registered');
  });
});

/** One service of the deploy file, without its comment lines. */
const serviceBlock = (name: string): string => {
  const lines = deploy.split('\n');
  const start = lines.indexOf(`  ${name}:`, lines.indexOf('services:'));
  if (start === -1) throw new Error(`no service ${name}`);
  const end = lines.findIndex((line, index) => index > start && /^ {0,2}[^ #]/.test(line));
  return lines
    .slice(start, end === -1 ? undefined : end)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
};

/** Every name under `services:`, so that a service added later is looked at too. */
const serviceNames = (): string[] => {
  const section = /^services:\n([\s\S]*?)(?=^[a-z])/m.exec(deploy)?.[1] ?? '';
  return [...section.matchAll(/^ {2}([^ #][^:]*):/gm)].map((match) => match[1] ?? '');
};

describe('the outbound calls of the deployment', () => {
  it('the egress service runs the forwarding proxy', () => {
    const egress = serviceBlock('egress');

    expect(egress).toContain("entrypoint: ['node', '/fixwell/egress/server.ts']");
    expect(egress).toContain('EGRESS_LIVE: ${EGRESS_LIVE:-}');
    expect(egress).toContain('EGRESS_STANDIN_URL: http://mock:8080');
    expect(egress).toMatch(/test: .*http:\/\/127\.0\.0\.1:8080\/healthz /);
    expect(egress).toContain('read_only: true');
    expect(egress).not.toMatch(/^ {4}ports:/m);
  });

  it('the mock is reachable from the proxy only', () => {
    const mock = serviceBlock('mock');

    expect(mock).toContain('networks: [standin]');
    expect(mock).toContain("entrypoint: ['node', '/fixwell/mock/server.ts']");
    expect(mock).not.toMatch(/^ {4}ports:/m);
    expect(serviceBlock('egress')).toContain('networks: [internal, standin]');
    const others = serviceNames().filter((name) => !['egress', 'mock'].includes(name));
    expect(others).toContain('automation');
    for (const other of others) {
      expect(serviceBlock(other)).not.toContain('standin');
    }
    expect(deploy).toMatch(/^networks:\n(?: {2}.*\n)*? {2}standin:\n {4}internal: true$/m);
  });

  it('the image carries the proxy', () => {
    expect(read('deploy/Dockerfile')).toContain(
      'COPY --chmod=755 egress/src/*.ts /fixwell/egress/',
    );
    expect(read('.dockerignore')).toContain('!egress/src/*.ts');
  });
});
