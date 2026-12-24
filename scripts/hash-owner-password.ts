// Usage: node scripts/hash-owner-password.ts
// Reads the owner password (hidden prompt, or the first line of piped input) and prints
// the .env line holding its bcrypt hash.
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';

import { hash } from 'bcryptjs';

const MIN_LENGTH = 12;
// bcrypt ignores everything after this.
const MAX_BYTES = 72;
const COST = 10;

function readHidden(): Promise<string> {
  const { stdin, stderr } = process;
  // Raw mode before the prompt: anything typed or pasted earlier would be echoed.
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stderr.write('Owner password: ');

  return new Promise((done) => {
    let typed: string[] = [];
    const restore = (): void => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stderr.write('\n');
    };
    const onData = (chunk: string): void => {
      // Arrow keys and the like arrive as escape sequences.
      for (const char of stripVTControlCharacters(chunk)) {
        // Ctrl+C and Ctrl+D both cancel.
        if (char === '\u0003' || char === '\u0004') {
          restore();
          process.exit(130);
        } else if (char === '\r' || char === '\n') {
          restore();
          done(typed.join(''));
          return;
        } else if (char === '\u007f' || char === '\b') {
          typed = typed.slice(0, -1);
        } else if (char >= ' ') {
          typed.push(char);
        }
      }
    };
    stdin.on('data', onData);
  });
}

async function readFirstLine(): Promise<string> {
  for await (const line of createInterface({ input: process.stdin })) return line;
  return '';
}

async function main(): Promise<number> {
  const password = process.stdin.isTTY ? await readHidden() : await readFirstLine();
  if (Array.from(password).length < MIN_LENGTH) {
    console.error(`the password needs at least ${String(MIN_LENGTH)} characters`);
    return 1;
  }
  if (Buffer.byteLength(password, 'utf8') > MAX_BYTES) {
    console.error(`the password may be at most ${String(MAX_BYTES)} bytes long`);
    return 1;
  }
  // Single-quoted: Compose would otherwise interpolate the "$" signs of the hash.
  console.log(`N8N_INSTANCE_OWNER_PASSWORD_HASH='${await hash(password, COST)}'`);
  return 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
