// The mail server of the test stack: sends over SMTP and reads the mailbox back.
//
// GreenMail creates an account for any recipient, so a test that sends elsewhere than to
// MAILBOX_ADDRESS is not refused: it just never sees the mail.
import { randomUUID } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import { inject } from 'vitest';

import { IMAP_USER } from '../integration/env.ts';

export interface Account {
  address: string;
  login: string;
  password: string;
}

/**
 * A second mailbox, which n8n does not read: GreenMail makes it on the first delivery, with the
 * address as login and password.
 */
export const SPARE_ACCOUNT: Account = {
  address: 'spare@example.com',
  login: 'spare@example.com',
  password: 'spare@example.com',
};

/** The address of the mailbox the test stack is configured with: the only one tests send to. */
export const MAILBOX_ADDRESS = `${IMAP_USER}@example.com`;

export interface Mail {
  /** `address` or `Name <address>`. */
  from: string;
  to: string;
  subject: string;
  text?: string;
  html?: string;
  /** Appended after the other headers. Names and values are written as they are: ASCII only. */
  headers?: Record<string, string>;
  /** With its angle brackets. Generated when missing. */
  messageId?: string;
}

export interface MailboxMessage {
  /** IMAP UID, as the string the API gives. It keeps rising across purges. */
  uid: string;
  /** Decoded; null for a message without the header. */
  subject: string | null;
  messageId: string | null;
}

const TIMEOUT_MS = 10_000;

const stack = () => inject('stack');

const noLineBreak = (value: string, what: string): string => {
  if (/[\r\n]/.test(value)) throw new Error(`${what}: line break`);
  return value;
};

const isAscii = (value: string): boolean => /^[ -~]*$/.test(value);

/** RFC 2047: words of at most 75 characters, never splitting a character. */
function encodedWords(value: string): string {
  const chunks = [''];
  for (const character of value) {
    const last = chunks.at(-1) ?? '';
    // 45 bytes are 60 characters of base64, 72 with the frame.
    if (Buffer.byteLength(last + character) > 45) chunks.push(character);
    else chunks[chunks.length - 1] = last + character;
  }
  return chunks
    .map((chunk) => `=?UTF-8?B?${Buffer.from(chunk).toString('base64')}?=`)
    .join('\r\n ');
}

function parseAddress(value: string): { name: string; address: string } {
  const [, name, address] = /^(.*)<([^<>]*)>\s*$/.exec(value) ?? [];
  if (address === undefined) return { name: '', address: value.trim() };
  return { name: (name ?? '').trim().replace(/^"(.*)"$/, '$1'), address: address.trim() };
}

function addressHeader(value: string): string {
  const { name, address } = parseAddress(value);
  if (name === '') return address;
  if (!isAscii(name)) return `${encodedWords(name)} <${address}>`;
  // RFC 5322: anything beyond atoms and spaces has to be quoted.
  const plain = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~ -]+$/.test(name);
  return `${plain ? name : `"${name.replace(/["\\]/g, '\\$&')}"`} <${address}>`;
}

interface Part {
  headers: string[];
  lines: string[];
}

/** One text part: base64, so that any content and line length survives. */
function textPart(subtype: 'plain' | 'html', content: string): Part {
  const encoded = Buffer.from(content.replace(/\r\n|\r|\n/g, '\r\n')).toString('base64');
  return {
    headers: [`Content-Type: text/${subtype}; charset=utf-8`, 'Content-Transfer-Encoding: base64'],
    lines: encoded.match(/.{1,76}/g) ?? [''],
  };
}

function body({ text, html }: Mail): Part {
  if (html === undefined) return textPart('plain', text ?? '');
  if (text === undefined) return textPart('html', html);
  const boundary = `fixwell-${randomUUID()}`;
  const lines = [textPart('plain', text), textPart('html', html)].flatMap((part) => [
    `--${boundary}`,
    ...part.headers,
    '',
    ...part.lines,
  ]);
  return {
    headers: [`Content-Type: multipart/alternative; boundary="${boundary}"`],
    lines: [...lines, `--${boundary}--`],
  };
}

/** The message as it goes over the wire, before dot-stuffing. */
export function buildMessage(mail: Mail): { message: string; messageId: string } {
  const messageId = noLineBreak(mail.messageId ?? `<${randomUUID()}@example.com>`, 'messageId');
  const subject = noLineBreak(mail.subject, 'subject');
  const extra = Object.entries(mail.headers ?? {}).map(([name, value]) =>
    noLineBreak(`${name}: ${value}`, `header ${name}`),
  );
  const content = body(mail);
  const lines = [
    `From: ${addressHeader(noLineBreak(mail.from, 'from'))}`,
    `To: ${addressHeader(noLineBreak(mail.to, 'to'))}`,
    `Subject: ${isAscii(subject) ? subject : encodedWords(subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    ...content.headers,
    ...extra,
    '',
    ...content.lines,
  ];
  return { message: `${lines.join('\r\n')}\r\n`, messageId };
}

/** RFC 5321: a line of DATA that starts with a dot gets another one. */
export function dotStuff(message: string): string {
  return message.replace(/^\./gm, '..');
}

/** A line-based connection: `read` resolves with the next line that the server sends. */
function lineSocket(port: number): { socket: Socket; read: () => Promise<string> } {
  const socket = connect({ host: '127.0.0.1', port });
  socket.setTimeout(TIMEOUT_MS, () => {
    socket.destroy(new Error(`no answer from port ${String(port)} in ${String(TIMEOUT_MS)} ms`));
  });

  const lines: string[] = [];
  let buffered = '';
  let failure: Error | undefined;
  let wake = (): void => undefined;
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    const pieces = (buffered + chunk).split('\r\n');
    buffered = pieces.pop() ?? '';
    lines.push(...pieces);
    wake();
  });
  socket.on('error', (error) => {
    failure = error;
    wake();
  });
  socket.on('close', () => {
    failure ??= new Error(`port ${String(port)} closed the connection`);
    wake();
  });

  const read = async (): Promise<string> => {
    for (;;) {
      const line = lines.shift();
      if (line !== undefined) return line;
      if (failure !== undefined) throw failure;
      await new Promise<void>((resolve) => (wake = resolve));
    }
  };
  return { socket, read };
}

/** Sends one message over plain SMTP, without authentication. Rejects with the server's reply. */
export async function sendMail(mail: Mail): Promise<{ messageId: string }> {
  const { message, messageId } = buildMessage(mail);
  const { socket, read } = lineSocket(Number(stack().env['MAIL_SMTP_HOST_PORT']));

  const expect = async (code: number, after: string): Promise<void> => {
    let line = await read();
    // "250-..." announces more lines of the same reply.
    while (line[3] === '-') line = await read();
    if (!line.startsWith(`${String(code)} `)) throw new Error(`SMTP ${after}: ${line}`);
  };
  const command = async (text: string, code: number): Promise<void> => {
    socket.write(`${text}\r\n`);
    await expect(code, text.split(' ')[0] ?? text);
  };

  try {
    await expect(220, 'greeting');
    await command('EHLO tests.example.com', 250);
    await command(`MAIL FROM:<${parseAddress(mail.from).address}>`, 250);
    await command(`RCPT TO:<${parseAddress(mail.to).address}>`, 250);
    await command('DATA', 354);
    socket.write(`${dotStuff(message)}.\r\n`);
    await expect(250, 'message');
    await command('QUIT', 221);
  } finally {
    socket.destroy();
  }
  return { messageId };
}

const apiUrl = (path: string): string => `${stack().mailApiUrl}/api${path}`;

async function api(path: string, method = 'GET'): Promise<unknown> {
  const response = await fetch(apiUrl(path), { method, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`mail API ${method} ${path}: ${String(response.status)}`);
  }
  return response.json();
}

const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** Every message in the inbox, read or not. The API does not say which: see `unseenCount`. */
export async function mailboxMessages(address = MAILBOX_ADDRESS): Promise<MailboxMessage[]> {
  const answer = await api(`/user/${encodeURIComponent(address)}/messages/`);
  if (!Array.isArray(answer)) throw new Error('mail API: the messages are not a list');
  return answer.map((entry: unknown) => {
    const { uid, subject, 'Message-ID': messageId } = entry as Record<string, unknown>;
    if (typeof uid !== 'string') throw new Error('mail API: a message without a uid');
    return { uid, subject: stringOrNull(subject), messageId: stringOrNull(messageId) };
  });
}

/** Removes every message of every mailbox. The accounts stay. */
export async function purgeMailbox(): Promise<void> {
  await api('/mail/purge', 'POST');
}

/** Logs in to the inbox over IMAP, runs the commands and returns their untagged lines. */
async function inInbox(commands: string[], account?: Account): Promise<string[]> {
  const { env } = stack();
  const { login, password } = account ?? {
    login: env['IMAP_USER'] ?? '',
    password: env['IMAP_PASSWORD'] ?? '',
  };
  const { socket, read } = lineSocket(Number(env['MAIL_IMAP_HOST_PORT']));
  const quoted = (value: string): string => `"${value.replace(/["\\]/g, '\\$&')}"`;

  /** Returns the untagged lines of the answer. The command is not repeated in the error. */
  const command = async (tag: string, text: string): Promise<string[]> => {
    socket.write(`${tag} ${text}\r\n`);
    const untagged: string[] = [];
    for (;;) {
      const line = await read();
      if (line.startsWith(`${tag} OK`)) return untagged;
      if (line.startsWith(`${tag} `)) {
        throw new Error(`IMAP ${text.split(' ')[0] ?? ''}: ${line}`);
      }
      untagged.push(line);
    }
  };

  try {
    await read();
    await command('a1', `LOGIN ${quoted(login)} ${quoted(password)}`);
    await command('a2', 'SELECT INBOX');
    const untagged: string[] = [];
    for (const [index, text] of commands.entries()) {
      untagged.push(...(await command(`b${String(index)}`, text)));
    }
    await command('a4', 'LOGOUT');
    return untagged;
  } finally {
    socket.destroy();
  }
}

/** How many messages of the inbox are not marked as read, asked over IMAP. */
export async function unseenCount(account?: Account): Promise<number> {
  const lines = await inInbox(['SEARCH UNSEEN'], account);
  const found = lines.find((line) => line.startsWith('* SEARCH'));
  if (found === undefined) throw new Error('IMAP SEARCH: no result line');
  return found.split(' ').slice(2).filter(Boolean).length;
}

/**
 * Marks every message of the inbox as read, as another mail client would. Unlike a purge, this
 * takes nothing away: a client that is connected would not learn that messages are gone, and then
 * misses the next ones.
 */
export async function markAllRead(): Promise<void> {
  await inInbox(['STORE 1:* +FLAGS (\\Seen)']);
}
