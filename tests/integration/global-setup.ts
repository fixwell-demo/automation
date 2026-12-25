// Starts the Compose stack once for the integration project and removes it afterwards.
// KEEP_STACK=1 leaves it running; the next run replaces it.
import type { TestProject } from 'vitest/node';

import {
  compose,
  createStack,
  redact,
  runScript,
  succeeded,
  waitForHealthWebhook,
  type Stack,
} from './env.ts';

async function down({ env }: Stack): Promise<void> {
  // `--rmi local`: only images Compose built for this project without a custom tag (the mocks).
  succeeded(await compose(env, ['down', '-v', '--remove-orphans', '--rmi', 'local']));
}

async function printLogs({ env, ownerPassword }: Stack): Promise<void> {
  const { stdout, stderr } = await compose(env, ['logs', '--tail', '80']);
  // In case a service echoes its configuration.
  console.error(redact(`${stdout}${stderr}`, env, [ownerPassword]));
}

/** For an error on its way to the test output. */
function redactError(error: unknown, { env, ownerPassword }: Stack): Error {
  const clean = (text: string): string => redact(text, env, [ownerPassword]);
  if (!(error instanceof Error)) return new Error(clean(String(error)));
  error.message = clean(error.message);
  if (error.stack !== undefined) error.stack = clean(error.stack);
  return error;
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const stack = await createStack();
  // A kept or crashed run holds the ports and a database made with other passwords.
  await down(stack);

  try {
    // The first run pulls the images.
    succeeded(await compose(stack.env, ['up', '-d', '--build', '--wait'], 600_000));
    succeeded(await runScript(stack.env, 'scripts/migrate.sh'));
    succeeded(await runScript(stack.env, 'scripts/import-credentials.sh'));
    succeeded(await runScript(stack.env, 'scripts/import-workflows.sh'));
    await waitForHealthWebhook(stack.n8nUrl);
  } catch (error) {
    // Neither step may hide why the setup failed.
    await printLogs(stack).catch(console.error);
    await down(stack).catch(console.error);
    throw redactError(error, stack);
  }

  project.provide('stack', stack);

  return async () => {
    if (process.env['KEEP_STACK'] !== '1') await down(stack);
  };
}
