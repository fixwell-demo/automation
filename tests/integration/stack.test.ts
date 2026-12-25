import { beforeEach, describe, expect, inject, it } from 'vitest';

import { ownerLogin } from '../helpers/executions.ts';
import { compose, succeeded } from './env.ts';

const { env, n8nUrl, mocksUrl, ownerPassword } = inject('stack');

const SERVICES = ['mail', 'mocks', 'n8n', 'postgres', 'runners'];
// Below the test timeout, so that a hanging command is named in the failure.
const QUICK_TIMEOUT_MS = 30_000;

interface Container {
  Service: string;
  Publishers: { URL: string; PublishedPort: number }[] | null;
}

async function publishedPorts(): Promise<{ service: string; host: string; port: number }[]> {
  const output = succeeded(await compose(env, ['ps', '--format', 'json'], QUICK_TIMEOUT_MS)).trim();
  // One object per line; older Compose releases print a single array.
  const containers = (
    output.startsWith('[')
      ? JSON.parse(output)
      : output.split('\n').map((line) => JSON.parse(line) as unknown)
  ) as Container[];
  expect(containers.map((c) => c.Service).sort()).toEqual(SERVICES);

  return containers.flatMap((c) =>
    (c.Publishers ?? [])
      // Exposed but unpublished ports are listed with port 0.
      .filter((p) => p.PublishedPort > 0)
      .map((p) => ({ service: c.Service, host: p.URL, port: p.PublishedPort })),
  );
}

async function ownerCookie(): Promise<string> {
  const response = await ownerLogin();
  expect(response.status).toBe(200);
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ');
}

// Longer than the wait of a login that n8n refuses for coming too soon after others.
describe('n8n', { timeout: 90_000 }, () => {
  it('is healthy', async () => {
    expect((await fetch(`${n8nUrl}/healthz`)).status).toBe(200);
  });

  it('refuses the internal REST API without a session', async () => {
    expect((await fetch(`${n8nUrl}/rest/workflows`)).status).toBe(401);
  });

  // n8n keeps the /api/v1 routes registered whatever its settings: these pin what they do switch
  // off. A deployment has to close /api at the reverse proxy.
  it.each(['/api/v1/docs', '/api/v1/docs/'])(
    'does not serve the API documentation page at %s',
    async (path) => {
      expect((await fetch(`${n8nUrl}${path}`, { redirect: 'manual' })).status).toBe(404);
    },
  );

  it('does not let even the owner manage API keys', async () => {
    const headers = { cookie: await ownerCookie() };

    // The session itself is good, so the 404 is not an authentication failure.
    expect((await fetch(`${n8nUrl}/rest/workflows`, { headers })).status).toBe(200);
    expect((await fetch(`${n8nUrl}/rest/api-keys`, { headers })).status).toBe(404);
  });

  it('refuses the public API without credentials', async () => {
    expect((await fetch(`${n8nUrl}/api/v1/workflows`)).status).toBe(401);
  });

  // No setting of n8n 3.7.6 turns this off. A change here means the README needs another look.
  it('still serves the raw OpenAPI document', async () => {
    const response = await fetch(`${n8nUrl}/api/v1/openapi.yml`);
    await response.body?.cancel();

    expect(response.status).toBe(200);
  });

  it('logs the owner in with the configured password', async () => {
    expect((await ownerLogin()).status).toBe(200);
  });

  it('rejects a wrong owner password', async () => {
    expect((await ownerLogin(`${ownerPassword}x`)).status).toBe(401);
  });

  // Needs the import, the publish and the Code node running on the external runner.
  it('does not serve the editor page on the bare webhook path', async () => {
    const response = await fetch(`${n8nUrl}/webhook/`, { redirect: 'manual' });
    expect(response.status).toBe(404);
    // n8n's own 404 here is a small HTML error page, so the content type says nothing.
    const body = await response.text();
    expect(body).not.toContain('__n8nSettings');
    expect(body).not.toContain('n8n.io - Workflow Automation');
  });

  it('answers the health webhook', async () => {
    const response = await fetch(`${n8nUrl}/webhook/health`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', service: 'fixwell-automation' });
  });
});

describe('mock services', () => {
  beforeEach(async () => {
    const response = await fetch(`${mocksUrl}/__control/state`, { method: 'DELETE' });
    expect(response.status).toBe(204);
  });

  it('is healthy', async () => {
    const response = await fetch(`${mocksUrl}/__control/health`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('records a request for the test to read back', async () => {
    const contact = { properties: { email: 'ada@example.com' } };
    await fetch(`${mocksUrl}/hubspot/crm/v3/objects/contacts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(contact),
    });

    const response = await fetch(`${mocksUrl}/__control/requests?service=hubspot`);

    expect(await response.json()).toMatchObject({
      requests: [
        { service: 'hubspot', method: 'POST', path: '/crm/v3/objects/contacts', body: contact },
      ],
    });
  });
});

describe('containers', () => {
  it('connects n8n with a database role that is not a superuser', async () => {
    const output = succeeded(
      await compose(
        env,
        [
          ...['exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-Atc'],
          "select rolsuper from pg_roles where rolname='n8n'",
        ],
        QUICK_TIMEOUT_MS,
      ),
    );

    expect(output.trim()).toBe('f');
  });

  it.each(SERVICES)('runs %s as a non-root user', async (service) => {
    const uid = succeeded(
      await compose(env, ['exec', '-T', service, 'id', '-u'], QUICK_TIMEOUT_MS),
    ).trim();

    expect(uid).toMatch(/^[1-9]\d*$/);
  });

  it('publishes ports on the loopback interface only, and none for Postgres', async () => {
    const ports = await publishedPorts();

    expect(new Set(ports.map((p) => p.host))).toEqual(new Set(['127.0.0.1']));
    expect(new Set(ports.map((p) => `${p.service}:${String(p.port)}`))).toEqual(
      // The last one, IMAP, is published by tests/integration/compose.test.yml only.
      new Set(['n8n:15678', 'mocks:18089', 'mail:13025', 'mail:18090', 'mail:13143']),
    );
  });
});
