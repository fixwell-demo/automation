// The mail server of the stack, through the helpers that the other tests use.
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, inject, it } from 'vitest';

import {
  mailboxMessages,
  purgeMailbox,
  sendMail,
  SPARE_ACCOUNT,
  unseenCount,
} from '../helpers/mail.ts';
import { compose, succeeded } from './env.ts';

const { env, mailApiUrl } = inject('stack');

const send = (subject: string): Promise<{ messageId: string }> =>
  sendMail({
    from: 'Dana Reyes <dana@example.com>',
    // Not the mailbox of the intake, which n8n reads as soon as a mail is there.
    to: SPARE_ACCOUNT.address,
    subject,
    text: 'The kitchen tap drips.',
  });

describe('the mail server', () => {
  beforeEach(purgeMailbox);

  it('lists a mail that was sent to the mailbox, unread', async () => {
    const subject = `Robinet stricat în bucătărie ${randomUUID()}`;

    const { messageId } = await send(subject);

    expect(await mailboxMessages(SPARE_ACCOUNT.address)).toEqual([
      { uid: expect.stringMatching(/^\d+$/) as unknown, subject, messageId },
    ]);
    expect(await unseenCount(SPARE_ACCOUNT)).toBe(1);
  });

  it('counts every unread mail and is empty after a purge', async () => {
    await send('first');
    await send('second');
    expect(await unseenCount(SPARE_ACCOUNT)).toBe(2);

    await purgeMailbox();

    expect(await mailboxMessages(SPARE_ACCOUNT.address)).toEqual([]);
    expect(await unseenCount(SPARE_ACCOUNT)).toBe(0);
  });

  it('asks for a password', async () => {
    const response = await fetch(`${mailApiUrl}/api/configuration`);

    expect(await response.json()).toMatchObject({ authenticationDisabled: false });
  });

  it('is reached by n8n under the name of its credential', async () => {
    const script = `
      const socket = require('node:net').connect(3143, 'mail');
      socket.setTimeout(5000, () => process.exit(1));
      socket.once('data', (data) => { process.stdout.write(String(data)); process.exit(0); });`;

    const greeting = succeeded(await compose(env, ['exec', '-T', 'n8n', 'node', '-e', script]));

    expect(greeting).toMatch(/^\* OK /);
  });
});
