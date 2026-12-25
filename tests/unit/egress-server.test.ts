import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SERVER = fileURLToPath(new URL('../../egress/src/server.ts', import.meta.url));
const WAIT_MS = 5000;

const children: ChildProcess[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  await Promise.all(
    servers.splice(0).map(async (server) => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    }),
  );
});

/** Starts the program with only the variables given, so none leaks in from this shell. */
function start(env: Record<string, string>, nodeArgs: string[] = []) {
  const child = spawn(process.execPath, [...nodeArgs, SERVER], { env, timeout: WAIT_MS });
  children.push(child);
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk: Buffer) => (output.stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output.stderr += chunk.toString()));
  const exit = new Promise<number | null>((resolve) => child.once('close', resolve));
  const printed = async (text: string): Promise<void> => {
    const deadline = Date.now() + WAIT_MS;
    while (!output.stdout.includes(text)) {
      if (Date.now() > deadline || child.exitCode !== null) {
        throw new Error(`"${text}" not printed: ${output.stdout}${output.stderr}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  return { child, output, exit, printed };
}

async function listen(server: net.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

/** PORT=0 would not do: the program prints the value it was given, not the port it got. */
async function freePort(): Promise<number> {
  const server = net.createServer();
  const port = await listen(server);
  server.close();
  await once(server, 'close');
  return port;
}

describe('the proxy program', () => {
  it('exits 78 and names the variable and the unknown service', async () => {
    const { output, exit } = start({ PORT: '0', EGRESS_LIVE: 'slak' });

    expect(await exit).toBe(78);
    expect(output.stderr).toContain('EGRESS_LIVE');
    expect(output.stderr).toContain('slak');
  });

  it('exits 78 for one Google service without the other', async () => {
    const { exit } = start({ PORT: '0', EGRESS_LIVE: 'google-oauth' });

    expect(await exit).toBe(78);
  });

  it('exits 78 for an unusable stand-in address without printing it', async () => {
    const { output, exit } = start({ PORT: '0', EGRESS_STANDIN_URL: 'not-a-url' });

    expect(await exit).toBe(78);
    expect(output.stderr).toContain('EGRESS_STANDIN_URL');
    expect(output.stdout + output.stderr).not.toContain('not-a-url');
  });

  it('starts with the services it was given and stops on SIGTERM', async () => {
    const seen: string[] = [];
    const standin = http.createServer((req, res) => {
      seen.push(req.url ?? '');
      res.writeHead(200).end();
    });
    servers.push(standin);
    const standinPort = await listen(standin);
    const port = await freePort();
    // Stands in for the network: a call to a real host arrives at the stand-in, naming the host.
    const noNetwork = `
      import http from 'node:http';
      import https from 'node:https';
      https.request = ({ hostname, path, method }) => http.request(
        { host: '127.0.0.1', port: ${String(standinPort)}, method, path: '/dialled/' + hostname + path });
    `;
    const { child, output, exit, printed } = start(
      {
        PORT: String(port),
        EGRESS_LIVE: 'slack,hubspot',
        EGRESS_STANDIN_URL: `http://127.0.0.1:${String(standinPort)}`,
      },
      ['--import', `data:text/javascript,${encodeURIComponent(noNetwork)}`],
    );
    await printed('listening');
    const base = `http://127.0.0.1:${String(port)}`;

    const health = await fetch(`${base}/healthz`);
    await fetch(`${base}/slack/api/chat.postMessage`, { method: 'POST', body: '{}' });
    await fetch(`${base}/anthropic/v1/messages`, { method: 'POST', body: '{}' });

    expect(output.stdout.split('\n')[0]).toBe(
      `egress listening on ${String(port)}, live: hubspot, slack`,
    );
    expect(health.status).toBe(200);
    expect(seen).toEqual(['/dialled/slack.com/api/chat.postMessage', '/anthropic/v1/messages']);
    child.kill('SIGTERM');
    expect(await exit).toBe(0);
  });
});
