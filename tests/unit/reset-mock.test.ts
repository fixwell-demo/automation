// The mock reset of the integration tests, when an alert it waits for never arrives.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetMock } from '../helpers/intake.ts';

/** The ids of the failed intake executions the stand-in n8n holds. */
const FAILED = [5];

vi.mock('vitest', async (original) => ({
  ...(await original<typeof import('vitest')>()),
  inject: () => ({ n8nUrl: 'http://n8n.invalid', mocksUrl: 'http://mocks.invalid', env: {} }),
}));

let newest = 1;

vi.mock('../helpers/executions.ts', () => ({
  // No time at all, so that the wait gives up after one look.
  IDLE_TIMEOUT_MS: 0,
  INTAKE_WORKFLOW_ID: 'intake',
  ERROR_WORKFLOW_ID: 'errors',
  waitForIdle: () => Promise.resolve(),
  latestExecution: () => Promise.resolve({ id: String(newest) }),
  failedSince: (_workflow: string, id: number) =>
    Promise.resolve(FAILED.filter((failed) => failed > id).map(String)),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a mock reset that waits for an alert in vain', () => {
  it('fails once, and does not wait for the same alert again', async () => {
    // No alert ever: the mock holds no request. Everything else it answers well.
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      if (url.includes('/webhook/')) return Promise.resolve(new Response('', { status: 401 }));
      if (init?.method === 'DELETE') return Promise.resolve(new Response(null, { status: 204 }));
      return Promise.resolve(Response.json({ requests: [] }));
    });
    await resetMock();
    newest = 5;

    await expect(resetMock()).rejects.toThrow('no alert for execution 5');
    await expect(resetMock()).resolves.toBeUndefined();
  });
});
