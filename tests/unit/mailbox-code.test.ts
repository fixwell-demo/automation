// The "Parse" node of the mailbox workflow, run as it is in the file, on the items that the nodes
// before it hand over.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

interface Node {
  name: string;
  parameters: {
    jsCode?: string;
    assignments?: { assignments: { name: string; value: string; type: string }[] };
  };
}

const file = resolve(import.meta.dirname, '../../workflows/mailbox-intake.json');
const { nodes } = JSON.parse(readFileSync(file, 'utf8')) as { nodes: Node[] };

const parametersOf = (name: string): Node['parameters'] => {
  const node = nodes.find((candidate) => candidate.name === name);
  if (node === undefined) throw new Error(`no node "${name}"`);
  return node.parameters;
};

interface Parsed {
  skip: boolean;
  reason?: string;
  started_at?: number;
  event?: {
    id: string;
    type: string;
    version: number;
    occurred_at: string;
    source: string;
    data: { name: string; email: string; phone: null; message: string; subject: string };
  };
}

type Json = Record<string, unknown>;

function parseAll(items: unknown[]): { json: Parsed; pairedItem: { item: number } }[] {
  const code = parametersOf('Parse').jsCode ?? '';
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the versioned code
  const node = new Function('$input', 'require', code) as (
    ...values: unknown[]
  ) => { json: Parsed; pairedItem: { item: number } }[];
  const $input = { all: () => items.map((json) => ({ json })) };
  return node($input, createRequire(import.meta.url));
}

const RECEIVED = Date.UTC(2026, 11, 25, 10, 0, 0);

/** What "Keep what the parser needs" gives for a plain mail. */
const mail = (changes: Json = {}): Json => ({
  from: '"Dana Reyes" <dana.reyes@example.com>',
  subject: 'Leak under the sink',
  text: 'The pipe under the sink is leaking.',
  html: '',
  message_id: '<first@example.com>',
  auto_submitted: '',
  precedence: '',
  list_id: '',
  received_at: RECEIVED,
  ...changes,
});

function parse(changes: Json = {}): Parsed {
  const [result] = parseAll([mail(changes)]);
  if (result === undefined) throw new Error('no result');
  return result.json;
}

function event(changes: Json = {}): NonNullable<Parsed['event']> {
  const parsed = parse(changes);
  if (parsed.event === undefined) throw new Error(`skipped: ${String(parsed.reason)}`);
  return parsed.event;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('a plain mail', () => {
  it('becomes the internal event', () => {
    expect(parse()).toEqual({
      skip: false,
      started_at: RECEIVED,
      event: {
        id: expect.stringMatching(UUID) as unknown,
        type: 'inquiry.email',
        version: 1,
        occurred_at: '2026-12-25T10:00:00.000Z',
        source: 'email',
        data: {
          name: 'Dana Reyes',
          email: 'dana.reyes@example.com',
          phone: null,
          message: 'Subject: Leak under the sink\n\nThe pipe under the sink is leaking.',
          subject: 'Leak under the sink',
        },
      },
    });
  });
});

describe('the sender', () => {
  it.each([
    ['"Reyes, Dana" <dana@example.com>', 'Dana Reyes', 'dana@example.com'],
    ['Reyes, Dana <dana@example.com>', 'Dana Reyes', 'dana@example.com'],
    ['"Reyes, Dana, Jr." <dana@example.com>', 'Dana Reyes Jr.', 'dana@example.com'],
    ["'Dana Reyes' <dana@example.com>", 'Dana Reyes', 'dana@example.com'],
    ['Dana Reyes <dana@example.com>', 'Dana Reyes', 'dana@example.com'],
    ['Dana Reyes (Home) <dreyes@example.com>', 'Dana Reyes', 'dreyes@example.com'],
    ['Dana Reyes [Home (old)] <dreyes@example.com>', 'Dana Reyes', 'dreyes@example.com'],
    ['"Dana \\"Danny\\" Reyes" <dana@example.com>', 'Dana Danny Reyes', 'dana@example.com'],
    ['Dana "Danny" Reyes <dana@example.com>', 'Dana Danny Reyes', 'dana@example.com'],
    ['Dana Rey\u200bes <dana@example.com>', 'Dana Reyes', 'dana@example.com'],
    ['Dana Rey\ufeffes <dana@example.com>', 'Dana Reyes', 'dana@example.com'],
    ['Zoë O’Marlowe-Quill <zoe@example.com>', 'Zoë O’Marlowe-Quill', 'zoe@example.com'],
    ['dana.reyes@example.com', 'dana.reyes', 'dana.reyes@example.com'],
    ['<dana.reyes@example.com>', 'dana.reyes', 'dana.reyes@example.com'],
    ['"" <dana@example.com>', 'dana', 'dana@example.com'],
    ['"other@example.com" <dana@example.com>', 'dana', 'dana@example.com'],
    ['(Home) <dana@example.com>', 'dana', 'dana@example.com'],
    ['Unit 12 <dana@example.com>', 'Unit', 'dana@example.com'],
    ['"---" <dana@example.com>', 'dana', 'dana@example.com'],
    ['Dana <dana@example.com>, Quill <quill@example.com>', 'Dana', 'dana@example.com'],
    ['Dana <dana@example.com> ; Quill <quill@example.com>', 'Dana', 'dana@example.com'],
    ['dana@example.com, Quill <quill@example.com>', 'dana', 'dana@example.com'],
    ['"<quill@example.com>" <dana@example.com>', 'dana', 'dana@example.com'],
    // A display name is decoded before it arrives, so it can look like an address of its own.
    ['quill@example.org <quill@example.org> <real@example.com>', 'real', 'real@example.com'],
    ['Dana <3 <dana@example.com>', 'Dana', 'dana@example.com'],
    ['5" pipe <dana@example.com>', 'pipe', 'dana@example.com'],
    ["dana.o'brien@example.com", "dana.o'brien", "dana.o'brien@example.com"],
    // Comments may follow the address.
    ['Dana Reyes <dana@example.com> (sent from phone)', 'Dana Reyes', 'dana@example.com'],
    ['<dana@example.com> (Dana Reyes)', 'Dana Reyes', 'dana@example.com'],
    ['dana@example.com (Dana Reyes)', 'Dana Reyes', 'dana@example.com'],
    ['dana@example.com (Reyes, Dana (Home))', 'Dana Reyes', 'dana@example.com'],
    ['Dana Reyes <dana@example.com> (a) (b)', 'Dana Reyes', 'dana@example.com'],
    ['dana@example.com (Dana) (Reyes)', 'Dana Reyes', 'dana@example.com'],
    ['Dana <dana@example.com> (was <quill@example.com>)', 'Dana', 'dana@example.com'],
    ['<dana@example.com> (quill@example.com)', 'dana', 'dana@example.com'],
    ['dana@example.com (Reyes, quill@example.com <quill@example.com>)', 'dana', 'dana@example.com'],
    ['Dana <dana@example.com> (x), Quill <quill@example.com>', 'Dana', 'dana@example.com'],
    ['dana@example.com (Dana Reyes), quill@example.com', 'Dana Reyes', 'dana@example.com'],
    // Words without a letter are no part of a name.
    ['Dana Reyes 555-0142 <dana@example.com>', 'Dana Reyes', 'dana@example.com'],
    ['Dana - Reyes <dana@example.com>', 'Dana Reyes', 'dana@example.com'],
    ["- . ' 555-0142 <dana@example.com>", 'dana', 'dana@example.com'],
  ])('%s is %s at %s', (from, name, email) => {
    expect(event({ from }).data).toMatchObject({ name, email });
  });

  it.each([
    '',
    'Dana Reyes',
    '"dana reyes"@example.com',
    'Dana <"dana reyes"@example.com>',
    'Dana <dană@example.com>',
    'Dana <dana@exämple.com>',
    'Dana <dana@localhost>',
    'Dana <.@example.com>',
    'Dana <a..b@example.com>',
    'Dana <.dana@example.com>',
    'Dana <dana.@example.com>',
    'Dana <dana@example.com> and more',
    'Dana <dana@@example.com>',
    'Dana <dana@example..com>',
    'Dana <dana@-example.com>',
    `Dana <${'d'.repeat(250)}@example.com>`,
    'undisclosed-recipients:;',
  ])('is refused without a usable address: %s', (from) => {
    expect(parse({ from })).toEqual({ skip: true, reason: 'no_sender' });
  });

  // One rule for both ways in: what the website form accepts, the mailbox takes.
  it('checks an address with the pattern of the website gate', () => {
    const patternIn = (workflowFile: string, node: string): string | undefined => {
      const path = resolve(import.meta.dirname, '../../workflows', workflowFile);
      const found = (JSON.parse(readFileSync(path, 'utf8')) as { nodes: Node[] }).nodes.find(
        ({ name }) => name === node,
      );
      return /const EMAIL =\s+(\/.+\/i);\n/.exec(found?.parameters.jsCode ?? '')?.[1];
    };
    const gate = patternIn('inquiry-intake.json', 'Validate');

    expect(gate).toBeDefined();
    expect(patternIn('mailbox-intake.json', 'Parse')).toBe(gate);
  });

  it('keeps at most 120 characters of the name', () => {
    expect(event({ from: `${'D'.repeat(300)} <dana@example.com>` }).data.name).toBe(
      'D'.repeat(120),
    );
    expect(event({ from: `${'d'.repeat(200)}@example.com` }).data.name).toBe('d'.repeat(120));
  });
});

describe('a mail that no person wrote', () => {
  it.each([
    { auto_submitted: 'auto-replied' },
    { auto_submitted: 'Auto-Generated' },
    { auto_submitted: 'auto-notified; owner-email="x@example.com"' },
    { precedence: 'bulk' },
    { precedence: 'Junk' },
    { precedence: ' LIST ' },
    { precedence: 'Auto_Reply' },
    { list_id: 'Northbay news <news.example.com>' },
    { from: 'Mail Delivery <MAILER-DAEMON@example.com>' },
    { from: 'PostMaster@example.com' },
    { from: 'no-reply@example.com' },
    { from: 'NoReply-billing@example.com' },
  ])('is skipped: %o', (changes) => {
    expect(parse(changes)).toEqual({ skip: true, reason: 'automatic' });
  });

  it.each([
    { auto_submitted: 'no' },
    { auto_submitted: 'No' },
    { precedence: 'first-class' },
    { from: 'reply-no@example.com' },
  ])('is not one with %o', (changes) => {
    expect(parse(changes).skip).toBe(false);
  });
});

const textOf = (changes: Json): string => event({ subject: 'S', ...changes }).data.message;

describe('the text', () => {
  it('is taken from the HTML when there is no plain text', () => {
    const html = `<!DOCTYPE html><html><head><style type="text/css">
      p { color: red }</style><SCRIPT>alert("hidden")</SCRIPT></head><body><!-- secret -->
      <div><p>The <b>tap <i>drips</i></b> &amp; the &quot;drain&quot; is &lt;slow&gt;.</p>
      <p>It&#39;s &amp;lt; a day&apos;s&nbsp;work.<br/>Thanks</p></div></body></html>`;

    expect(textOf({ text: '', html })).toBe(
      'Subject: S\n\nThe tap drips & the "drain" is <slow>.\n\nIt\'s &lt; a day\'s work.\nThanks',
    );
  });

  it('prefers the plain text', () => {
    expect(textOf({ text: 'Plain', html: '<p>Rich</p>' })).toBe('Subject: S\n\nPlain');
  });

  it('drops what an unclosed script or a cut tag would leave', () => {
    expect(textOf({ text: '', html: 'Leak<script>var a = 1;' })).toBe('Subject: S\n\nLeak');
    expect(textOf({ text: '', html: 'Leak <div class="never clo' })).toBe('Subject: S\n\nLeak');
  });

  it('drops quoted lines and collapses white space', () => {
    const text = '  The   tap\tdrips. \r\n\r\n\r\n\r\n> old mail\r\n  >> older\r\nBye';

    expect(textOf({ text })).toBe('Subject: S\n\nThe tap drips.\n\nBye');
  });

  it.each([
    { text: '' },
    { text: ' \n\t ' },
    { text: '> only\n> quoted lines' },
    { text: '', html: '<div><br></div>' },
    { text: '', html: '<style>p {}</style>' },
  ])('is skipped when nothing is left: %o', (changes) => {
    expect(parse(changes)).toEqual({ skip: true, reason: 'empty' });
  });

  it('is cut so that the message holds 2000 characters, the subject line first', () => {
    const message = textOf({ text: 'a'.repeat(5000) });

    expect(message).toHaveLength(2000);
    expect(message.startsWith('Subject: S\n\naaa')).toBe(true);
  });

  it('counts characters, not code units, and splits none', () => {
    const message = textOf({ text: '😀'.repeat(3000) });

    expect(Array.from(message)).toHaveLength(2000);
    expect(message).not.toMatch(/\p{Surrogate}/u);
  });

  it('has no control characters', () => {
    expect(textOf({ text: 'a\u0000b\u0007c' })).toBe('Subject: S\n\nabc');
  });

  it('keeps the subject line when the subject is empty', () => {
    expect(event({ subject: '' }).data).toMatchObject({
      subject: '',
      message: 'Subject: \n\nThe pipe under the sink is leaking.',
    });
  });

  it('puts the subject on one line', () => {
    expect(event({ subject: ' Two \r\n lines ' }).data.subject).toBe('Two lines');
  });
});

describe('the event id', () => {
  const sha = (value: string): string => createHash('sha256').update(value).digest('hex');

  it('is the same for the same Message-ID, whatever else differs', () => {
    expect(event({ subject: 'other' }).id).toBe(event().id);
    expect(event().id.slice(0, 8)).toBe(sha('<first@example.com>').slice(0, 8));
  });

  it('differs for another Message-ID', () => {
    expect(event({ message_id: '<second@example.com>' }).id).not.toBe(event().id);
  });

  it('comes from sender, subject and text without a Message-ID', () => {
    const without = { message_id: '' };
    const { id } = event(without);

    expect(id).toMatch(UUID);
    expect(event({ ...without, received_at: RECEIVED + 1000 }).id).toBe(id);
    for (const change of [{ from: 'quill@example.com' }, { subject: 'x' }, { text: 'x' }]) {
      expect(event({ ...without, ...change }).id).not.toBe(id);
    }
  });
});

describe('a hostile mail', () => {
  const HOSTILE: unknown[] = [
    null,
    undefined,
    7,
    '',
    true,
    [],
    {},
    { toString: null },
    'a'.repeat(100_000),
    '<'.repeat(40_000),
    '<script '.repeat(5000),
    '<!--'.repeat(10_000),
    'a@'.repeat(5000),
    '"'.repeat(500),
    `<${'a.'.repeat(120)}@${'a.'.repeat(120)}1>`,
    `${' '.repeat(40_000)}x`,
    '\u0000\u0001\u001b\u007f\u200b\u202e',
    '\ud800 lone \udfff',
    '__proto__',
    JSON.parse('{"__proto__": {"skip": false}}') as unknown,
  ];
  const FIELDS = Object.keys(mail());

  const wellFormed = (result: Parsed): void => {
    if (result.skip) {
      expect(typeof result.reason).toBe('string');
      return;
    }
    const { event: found, started_at } = result;
    expect(typeof started_at).toBe('number');
    expect(found?.id).toMatch(UUID);
    expect(found?.data.email).toMatch(/^[^\s<>"(),;:@]+@[A-Za-z0-9.-]+$/);
    expect(found?.data.name.length).toBeGreaterThan(0);
    expect(found?.data.message).not.toMatch(/\p{Surrogate}/u);
    expect(Array.from(found?.data.message ?? '').length).toBeLessThanOrEqual(2000);
    expect(JSON.stringify(found?.data)).not.toMatch(/\\u00[01]|\u007f/);
  };

  it('never makes the node throw', () => {
    const started = Date.now();
    for (const field of FIELDS) {
      for (const value of HOSTILE) {
        const changes = { [field]: value };
        // With plain text the HTML is not looked at.
        if (field === 'html') changes['text'] = '';
        wellFormed(parse(changes));
      }
    }
    for (const item of [...HOSTILE, Object.create(null) as unknown]) {
      for (const { json } of parseAll([item])) wellFormed(json);
    }
    // No pattern takes longer than linear.
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  // "From" is cut to 500 characters before; the longer one shows that nothing grows with a square.
  it.each([500, 20_000])('reads a From header of %i characters of "@" at once', (length) => {
    for (const from of ['@'.repeat(length), 'a@'.repeat(length / 2)]) {
      const started = performance.now();

      expect(parse({ from })).toEqual({ skip: true, reason: 'no_sender' });
      expect(performance.now() - started).toBeLessThan(50);
    }
  });

  it('does not affect the other items of its batch', () => {
    const throwing = {
      get from(): string {
        throw new Error('cannot be read');
      },
    };
    const results = parseAll([mail(), throwing, mail({ message_id: '<third@example.com>' })]);

    expect(results.map(({ pairedItem }) => pairedItem)).toEqual([
      { item: 0 },
      { item: 1 },
      { item: 2 },
    ]);
    expect(results[0]?.json).toEqual(parse());
    expect(results[1]?.json).toEqual({ skip: true, reason: 'unreadable' });
    expect(results[2]?.json).toEqual(parse({ message_id: '<third@example.com>' }));
  });
});

describe('"Keep what the parser needs"', () => {
  const assignments = (): { name: string; value: string }[] =>
    parametersOf('Keep what the parser needs').assignments?.assignments ?? [];

  function keep($json: unknown): Json {
    return Object.fromEntries(
      assignments().map(({ name, value }) => {
        const body = /^=\{\{([\s\S]*)\}\}$/.exec(value)?.[1] ?? '';
        // eslint-disable-next-line @typescript-eslint/no-implied-eval -- the versioned expression
        const run = new Function('$json', `return (${body})`) as (json: unknown) => unknown;
        return [name, run($json)];
      }),
    );
  }

  const long = 'x'.repeat(100_000);
  const item = {
    from: long,
    to: long,
    subject: long,
    textPlain: long,
    textHtml: long,
    metadata: {
      'message-id': long,
      'auto-submitted': long,
      precedence: long,
      'list-id': long,
      received: long,
    },
  };

  it('cuts every field, and hands over nothing else', () => {
    const lengths = Object.entries(keep(item)).map(([name, v]) => [name, String(v).length]);

    expect(Object.fromEntries(lengths)).toEqual({
      from: 500,
      subject: 300,
      text: 20_000,
      html: 0,
      message_id: 300,
      auto_submitted: 100,
      precedence: 100,
      list_id: 100,
      received_at: 13,
    });
  });

  it('keeps the HTML only without plain text', () => {
    expect(keep({ ...item, textPlain: '' })).toMatchObject({ text: '', html: 'x'.repeat(40_000) });
    expect(keep({ ...item, textPlain: ' \r\n' })).toMatchObject({ html: 'x'.repeat(40_000) });
  });

  it('gives empty strings for a mail with nothing in it', () => {
    expect(keep({})).toMatchObject({ from: '', subject: '', text: '', html: '', message_id: '' });
  });
});
