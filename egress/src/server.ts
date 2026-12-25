import http from 'node:http';

import { createEgressApp } from './app.ts';
import { parseLive, SERVICES } from './routes.ts';

// `||` so that an empty PORT also means the default.
const rawPort = process.env['PORT'] || '8080';
const port = Number(rawPort);
if (!/^\d+$/.test(rawPort) || port > 65535) {
  console.error(`PORT must be a number from 0 to 65535, got "${rawPort}"`);
  process.exit(1);
}

function configure(): { live: Set<string>; app: http.RequestListener } {
  try {
    const live = parseLive(process.env['EGRESS_LIVE']);
    const standinUrl = process.env['EGRESS_STANDIN_URL'] || undefined;
    if (
      standinUrl !== undefined &&
      !(/^https?:\/\//.test(standinUrl) && URL.canParse(standinUrl))
    ) {
      throw new Error('EGRESS_STANDIN_URL must be an http or https address');
    }
    const app = createEgressApp({ live, ...(standinUrl === undefined ? {} : { standinUrl }) });
    return { live, app };
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    // EX_CONFIG: restarting will not help.
    process.exit(78);
  }
}

const { live, app } = configure();
const server = http.createServer(app);

server.listen(port, '0.0.0.0', () => {
  const names = SERVICES.filter((service) => live.has(service)).join(', ') || 'none';
  console.log(`egress listening on ${String(port)}, live: ${names}`);
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  server.closeAllConnections();
});
