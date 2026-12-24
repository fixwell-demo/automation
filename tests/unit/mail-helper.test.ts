// The message builder of tests/helpers/mail.ts: what the mail server is given.
import { describe, expect, it } from 'vitest';

import { buildMessage, dotStuff, type Mail } from '../helpers/mail.ts';

const MAIL: Mail = {
  from: 'Ada Lovelace <ada@example.com>',
  to: 'intake@example.com',
  subject: 'Leaking tap',
  text: 'The kitchen tap drips.',
};

/** Header lines, unfolded, and the body of a message or of a MIME part. */
function parse(message: string): { headers: Map<string, string>; body: string } {
  const split = message.indexOf('\r\n\r\n');
  const lines = message
    .slice(0, split)
    .replace(/\r\n(?=[ \t])/g, '')
    .split('\r\n');
  const headers = new Map(
    lines.map((line) => {
      const colon = line.indexOf(': ');
      return [line.slice(0, colon), line.slice(colon + 2)];
    }),
  );
  return { headers, body: message.slice(split + 4) };
}

const decode = (body: string): string => Buffer.from(body, 'base64').toString('utf8');

/** RFC 2047 encoded words; the space between two adjacent ones is not part of the text. */
const decodeWords = (value: string): string =>
  value
    .replace(/(\?=)\s+(?==\?)/g, '$1')
    .replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_, word: string) => decode(word));

describe('buildMessage', () => {
  it('writes the headers of a plain text message', () => {
    const { message, messageId } = buildMessage(MAIL);
    const { headers, body } = parse(message);

    expect(headers.get('From')).toBe('Ada Lovelace <ada@example.com>');
    expect(headers.get('To')).toBe('intake@example.com');
    expect(headers.get('Subject')).toBe('Leaking tap');
    expect(headers.get('Message-ID')).toBe(messageId);
    expect(messageId).toMatch(/^<[0-9a-f-]+@example\.com>$/);
    expect(Number.isNaN(Date.parse(headers.get('Date') ?? ''))).toBe(false);
    expect(headers.get('MIME-Version')).toBe('1.0');
    expect(headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(headers.get('Content-Transfer-Encoding')).toBe('base64');
    expect(decode(body)).toBe(MAIL.text);
  });

  it('gives every message a Message-ID of its own, and keeps a given one', () => {
    expect(buildMessage(MAIL).messageId).not.toBe(buildMessage(MAIL).messageId);

    const given = buildMessage({ ...MAIL, messageId: '<same@example.com>' });

    expect(given.messageId).toBe('<same@example.com>');
    expect(parse(given.message).headers.get('Message-ID')).toBe('<same@example.com>');
  });

  it('ends every line with CRLF, whatever the input used', () => {
    const { message } = buildMessage({ ...MAIL, text: 'one\ntwo\r\nthree\rfour' });

    expect(message.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    expect(message.endsWith('\r\n')).toBe(true);
    expect(decode(parse(message).body)).toBe('one\r\ntwo\r\nthree\r\nfour');
  });

  it('keeps long and non-ASCII text intact in lines of at most 76 characters', () => {
    const text = `Überschwemmung: ${'ș'.repeat(400)}`;
    const { body } = parse(buildMessage({ ...MAIL, text }).message);

    expect(body.split('\r\n').every((line) => line.length <= 76)).toBe(true);
    expect(decode(body)).toBe(text);
  });

  it('encodes a non-ASCII subject and display name, in words of at most 75 characters', () => {
    const subject = `Robinet stricat în bucătărie ${'ș'.repeat(60)} 🚰`;
    const { message } = buildMessage({ ...MAIL, subject, from: 'Zoë Müller <zoe@example.com>' });
    const { headers } = parse(message);
    const words = message.match(/=\?UTF-8\?B\?[^?]*\?=/g) ?? [];

    expect(words.length).toBeGreaterThan(2);
    expect(words.every((word) => word.length <= 75)).toBe(true);
    expect(message.split('\r\n').every((line) => /^[ -~]*$/.test(line))).toBe(true);
    expect(decodeWords(headers.get('Subject') ?? '')).toBe(subject);
    expect(decodeWords(headers.get('From') ?? '')).toBe('Zoë Müller <zoe@example.com>');
  });

  it('quotes a display name that has a comma', () => {
    const { headers } = parse(
      buildMessage({ ...MAIL, from: '"Reyes, Dana" <dana@example.com>' }).message,
    );

    expect(headers.get('From')).toBe('"Reyes, Dana" <dana@example.com>');
  });

  it('writes HTML alone as text/html', () => {
    const { headers, body } = parse(
      buildMessage({ from: MAIL.from, to: MAIL.to, subject: 's', html: '<p>hi</p>' }).message,
    );

    expect(headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(decode(body)).toBe('<p>hi</p>');
  });

  it('writes text and HTML as multipart/alternative, the text first', () => {
    const { headers, body } = parse(buildMessage({ ...MAIL, html: '<p>drips</p>' }).message);
    const boundary = /^multipart\/alternative; boundary="([^"]+)"$/.exec(
      headers.get('Content-Type') ?? '',
    )?.[1];
    expect(boundary).toBeDefined();

    const pieces = body.split(`--${boundary ?? ''}`);
    expect(pieces).toHaveLength(4);
    expect(pieces[3]).toBe('--\r\n');
    const parts = pieces.slice(1, 3).map((part) => parse(part.slice(2)));
    expect(parts.map((part) => part.headers.get('Content-Type'))).toEqual([
      'text/plain; charset=utf-8',
      'text/html; charset=utf-8',
    ]);
    expect(parts.map((part) => decode(part.body))).toEqual([MAIL.text, '<p>drips</p>']);
  });

  it('appends extra headers', () => {
    const { headers } = parse(
      buildMessage({ ...MAIL, headers: { 'Auto-Submitted': 'auto-replied' } }).message,
    );

    expect(headers.get('Auto-Submitted')).toBe('auto-replied');
    expect([...headers.keys()].at(-1)).toBe('Auto-Submitted');
  });

  it.each([
    { subject: 'a\r\nBcc: eve@example.com' },
    { from: 'a@example.com\r\n' },
    { to: 'A <a@example.com\nRCPT>' },
    { messageId: '<a\n@example.com>' },
    { headers: { 'X-Note': 'a\nb' } },
  ])('refuses a line break in %j', (change) => {
    expect(() => buildMessage({ ...MAIL, ...change })).toThrow('line break');
  });
});

describe('dotStuff', () => {
  it('doubles a dot at the start of a line only', () => {
    expect(dotStuff('.a\r\nb.c\r\n.\r\n..d\r\n')).toBe('..a\r\nb.c\r\n..\r\n...d\r\n');
  });
});
