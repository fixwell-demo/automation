import { createMockApp } from './app.ts';
import { defaultRules } from './defaults.ts';

// `||` so that an empty PORT also means the default.
const rawPort = process.env['PORT'] || '8080';
const port = Number(rawPort);
if (!/^\d+$/.test(rawPort) || port > 65535) {
  console.error(`PORT must be a number from 0 to 65535, got "${rawPort}"`);
  process.exit(1);
}
const server = createMockApp({ defaultRules });

server.listen(port, '0.0.0.0', () => {
  console.log(`mock server listening on ${String(port)}`);
});

process.on('SIGTERM', () => {
  // Exit explicitly: a pending delayed response would otherwise hold the process open.
  server.close(() => process.exit(0));
  server.closeAllConnections();
});
