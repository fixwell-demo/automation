import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { checkMailDns, FINDING_CODES, summarise } from '../../scripts/lib/mail-dns.ts';
import type {
  CheckOptions,
  Finding,
  FindingCode,
  Lookup,
  LookupResult,
} from '../../scripts/lib/mail-dns.ts';

const DOMAIN = 'example.com';
const SELECTOR = 'mail2026';
const DKIM_NAME = `${SELECTOR}._domainkey.${DOMAIN}`;
const DMARC_NAME = `_dmarc.${DOMAIN}`;

/** Generated at test time, so that no key material is committed. */
const rsaKey = (modulusLength: number, type: 'spki' | 'pkcs1' = 'spki'): string =>
  generateKeyPairSync('rsa', { modulusLength })
    .publicKey.export({ format: 'der', type })
    .toString('base64');

const RSA_2048 = rsaKey(2048);

/** A public key with a modulus of exactly `bits` bits. It is not a product of primes. */
const modulusKey = (bits: number): string => {
  const n = randomBytes(Math.ceil(bits / 8));
  const top = (bits - 1) % 8;
  n[0] = (1 << top) | ((n[0] ?? 0) & ((1 << top) - 1));
  n[n.length - 1] = (n.at(-1) ?? 0) | 1;
  return createPublicKey({
    key: { kty: 'RSA', n: n.toString('base64url'), e: 'AQAB' },
    format: 'jwk',
  })
    .export({ format: 'der', type: 'spki' })
    .toString('base64');
};
const ED25519 = generateKeyPairSync('ed25519')
  .publicKey.export({ format: 'der', type: 'spki' })
  .subarray(-32)
  .toString('base64');

const SPF_GOOD = 'v=spf1 include:_spf.example.net -all';
const DMARC_GOOD = 'v=DMARC1; p=reject; rua=mailto:dmarc@example.com';

type Zone = Record<string, string[] | LookupResult>;

const zoneWith = (overrides: Zone = {}): Zone => ({
  [DOMAIN]: [SPF_GOOD],
  '_spf.example.net': ['v=spf1 ip4:192.0.2.0/24 -all'],
  [DKIM_NAME]: [`v=DKIM1; k=rsa; p=${RSA_2048}`],
  [DMARC_NAME]: [DMARC_GOOD],
  ...overrides,
});

const lookupIn =
  (zone: Zone, asked: string[] = []): Lookup =>
  (name) => {
    asked.push(name);
    const entry = zone[name.toLowerCase()];
    if (entry === undefined) return Promise.resolve({ status: 'nxdomain' });
    return Promise.resolve(Array.isArray(entry) ? { status: 'ok', records: entry } : entry);
  };

const seen = new Set<FindingCode>();

async function check(
  overrides: Zone = {},
  options: Partial<CheckOptions> = {},
  asked: string[] = [],
): Promise<Finding[]> {
  const findings = await checkMailDns(
    { domain: DOMAIN, dkimSelectors: [SELECTOR], ...options },
    lookupIn(zoneWith(overrides), asked),
  );
  for (const { code } of findings) seen.add(code);
  return findings;
}

const codes = (findings: Finding[]): FindingCode[] => findings.map((f) => f.code);
const failures = (findings: Finding[]): FindingCode[] =>
  codes(findings.filter((f) => f.level === 'fail'));

const spf = (record: string, overrides: Zone = {}, options: Partial<CheckOptions> = {}) =>
  check({ [DOMAIN]: [record], ...overrides }, options);
const dkim = (record: string) => check({ [DKIM_NAME]: [record] });
const dmarc = (record: string, overrides: Zone = {}, options: Partial<CheckOptions> = {}) =>
  check({ [DMARC_NAME]: [record], ...overrides }, options);

/** `count` includes in a row: example.com -> i1 -> i2 -> ... */
const chain = (count: number): Zone => {
  const zone: Zone = { [DOMAIN]: ['v=spf1 include:i1.example.net -all'] };
  for (let i = 1; i <= count; i += 1) {
    const next = i === count ? 'ip4:192.0.2.1' : `include:i${String(i + 1)}.example.net`;
    zone[`i${String(i)}.example.net`] = [`v=spf1 ${next} -all`];
  }
  return zone;
};

describe('a domain that passes', () => {
  it('reports only passes', async () => {
    const findings = await check({}, { spfIncludes: ['_SPF.Example.NET.'] });
    expect(findings.filter((f) => f.level !== 'pass')).toEqual([]);
    expect(codes(findings)).toEqual([
      'spf-all-fail',
      'spf-lookups-within-limit',
      'spf-include-found',
      'dkim-key-ok',
      'dmarc-policy-ok',
    ]);
    expect(summarise(findings)).toEqual({ pass: 5, warn: 0, fail: 0, incomplete: false });
  });

  it('gives each finding its check, DNS name and record', async () => {
    const findings = await check();
    expect(findings.map((f) => [f.check, f.name])).toEqual([
      ['spf', DOMAIN],
      ['spf', DOMAIN],
      ['dkim', DKIM_NAME],
      ['dmarc', DMARC_NAME],
    ]);
    expect(findings[0]?.record).toBe(SPF_GOOD);
    expect(findings[2]?.record).toHaveLength(300);
  });
});

describe('SPF records', () => {
  it('fails when there is none', async () => {
    const findings = await check({ [DOMAIN]: ['site-verification=abc', 'v=spf10 -all'] });
    expect(failures(findings)).toContain('spf-missing');
  });

  it('treats no data like no name', async () => {
    const findings = await check({ [DOMAIN]: { status: 'nodata' } });
    expect(failures(findings)).toEqual(['spf-missing']);
  });

  it('fails when there are several, whatever their case', async () => {
    const findings = await check({ [DOMAIN]: ['v=spf1 -all', 'V=SPF1 ~all'] });
    expect(failures(findings)).toEqual(['spf-multiple-records']);
  });

  it('reads mixed case and extra spaces', async () => {
    const findings = await spf('V=Spf1   INCLUDE:_spf.EXAMPLE.net    -ALL  ');
    expect(failures(findings)).toEqual([]);
  });

  it.each([
    'ip4:192.0.2',
    'ip4:192.0.2.256',
    'ip4:192.0.2.0/33',
    'ip4:192.0.2.0/08',
    'ip4',
    'ip6:192.0.2.1',
    'ip6:2001:db8::/129',
    'ip6:fe80::1%eth0',
    'include',
    'include:',
    'include:localhost',
    'exists',
    'all:example.net',
    'a:',
    'a/33',
    'a//129',
    'mx:example.net/x',
    'ptr/24',
    'redirect=',
    'a:%(ir).example.net',
    'x=%',
    '-redirect=example.net',
    '1abc=x',
    'ip4:192.0.2.1\tip4:192.0.2.2',
  ])('rejects the syntax of %j', async (term) => {
    expect(failures(await spf(`v=spf1 ${term} -all`))).toContain('spf-syntax');
  });

  it.each([
    'ip4:192.0.2.1',
    'ip4:192.0.2.0/0',
    'ip6:2001:db8::cd30/128',
    'a',
    '+a/24',
    'a//64',
    'a:mail.example.net/24//64',
    '?mx:example.net.',
    'exp=why.example.net',
    'unknown.mod_x=anything%_here',
    'unknown=',
  ])('accepts %j', async (term) => {
    expect(failures(await spf(`v=spf1 ${term} -all`))).toEqual([]);
  });

  it('rejects an unknown mechanism', async () => {
    expect(failures(await spf('v=spf1 ipv4:192.0.2.1 -all'))).toEqual(['spf-unknown-mechanism']);
  });

  it('rejects a repeated modifier', async () => {
    const findings = await spf('v=spf1 exp=a.example.net exp=b.example.net -all');
    expect(failures(findings)).toEqual(['spf-duplicate-modifier']);
  });

  it.each([
    ['-all', 'spf-all-fail', 'pass'],
    ['~all', 'spf-softfail', 'warn'],
    ['?all', 'spf-neutral-all', 'fail'],
    ['+all', 'spf-pass-all', 'fail'],
    ['all', 'spf-pass-all', 'fail'],
    ['ip4:192.0.2.1', 'spf-no-all', 'fail'],
  ])('judges a record ending in %s', async (term, code, level) => {
    const findings = await spf(`v=spf1 ${term}`);
    expect(findings.find((f) => f.code === code)?.level).toBe(level);
  });

  it('takes the verdict of the redirect target', async () => {
    const overrides = { '_r.example.net': ['v=spf1 ip4:192.0.2.1 ~all'] };
    const findings = await spf('v=spf1 redirect=_r.example.net', overrides);
    expect(codes(findings)).toContain('spf-softfail');
    expect(codes(findings)).not.toContain('spf-no-all');
  });

  it('ignores redirect and later mechanisms once there is an all', async () => {
    const asked: string[] = [];
    const findings = await check(
      { [DOMAIN]: ['v=spf1 redirect=gone.example.net -all include:late.example.net'] },
      {},
      asked,
    );
    expect(failures(findings)).toEqual([]);
    expect(codes(findings)).toContain('spf-ignored-terms');
    expect(asked).not.toContain('gone.example.net');
    expect(asked).not.toContain('late.example.net');
  });

  it('fails an included record that lets everyone pass', async () => {
    const findings = await check({ '_spf.example.net': ['v=spf1 +all'] });
    expect(failures(findings)).toEqual(['spf-pass-all']);
    expect(findings.find((f) => f.code === 'spf-pass-all')?.name).toBe('_spf.example.net');
  });

  it('warns about ptr', async () => {
    expect(codes(await spf('v=spf1 ptr -all'))).toContain('spf-ptr');
  });

  it('counts a macro term without following it', async () => {
    const asked: string[] = [];
    const findings = await check(
      { [DOMAIN]: ['v=spf1 include:%{d}.example.net exists:%{ir}.example.net -all'] },
      {},
      asked,
    );
    expect(failures(findings)).toEqual([]);
    expect(codes(findings).filter((c) => c === 'spf-macro-not-evaluated')).toHaveLength(2);
    // What the included name costs is not known.
    expect(codes(findings)).not.toContain('spf-lookups-within-limit');
    expect(asked.filter((name) => name.includes('%'))).toEqual([]);
  });

  it('does not query a target that is not a DNS name', async () => {
    const asked: string[] = [];
    const label = 'a'.repeat(64);
    const findings = await check(
      { [DOMAIN]: [`v=spf1 include:${label}.example.net -all`] },
      {},
      asked,
    );
    expect(failures(findings)).toEqual(['spf-invalid-target']);
    expect(asked.filter((name) => name.startsWith(label))).toEqual([]);
  });

  it.each([
    [51, []],
    [300, []],
    [301, ['spf-too-many-terms']],
  ])('judges a record of %i terms', async (count, expected) => {
    const terms = 'ip4:1.2.3.4 '.repeat(count - 1);
    const findings = await spf(`v=spf1 ${terms}-all`);
    expect(failures(findings)).toEqual(expected);
  });

  it('claims no lookup count and no missing include for a record it did not read', async () => {
    const terms = 'ip4:1.2.3.4 '.repeat(300);
    const findings = await spf(`v=spf1 ${terms}-all`, {}, { spfIncludes: ['_spf.example.net'] });
    expect(codes(findings.filter((f) => f.check === 'spf'))).toEqual(['spf-too-many-terms']);
  });

  it.each([
    ['over-long', `v=spf1 ${'x'.repeat(4096)}`, 'record-too-long'],
    ['of over 300 terms', `v=spf1 ${'ip4:1.2.3.4 '.repeat(301)}`, 'spf-too-many-terms'],
  ])('does the same when an included record is %s', async (_case, record, code) => {
    const findings = await check(
      { '_spf.example.net': [record] },
      { spfIncludes: ['_x.example.net'] },
    );
    expect(codes(findings.filter((f) => f.check === 'spf'))).toEqual([code, 'spf-all-fail']);
  });

  it('reads a record of 4,096 characters and not one of 4,097', async () => {
    const record = (length: number): string => `v=spf1${' '.repeat(length - 10)}-all`;
    expect(failures(await spf(record(4096)))).toEqual([]);
    expect(failures(await spf(record(4097)))).toEqual(['record-too-long']);
  });

  it.each([
    'a:nope..example.net',
    `mx:${'a'.repeat(70)}.example.net`,
    'exists:nope..example.net',
    'ptr:nope..example.net',
  ])('warns that %j does not name a DNS name', async (term) => {
    const findings = await spf(`v=spf1 ${term} -all`);
    expect(failures(findings)).toEqual([]);
    expect(codes(findings)).toContain('spf-target-not-a-name');
  });

  it('counts ptr as a lookup', async () => {
    const findings = await spf('v=spf1 ptr -all');
    const count = findings.find((f) => f.code === 'spf-lookups-within-limit');
    expect(count?.message).toBe('1 of 10 DNS lookups used');
  });

  it('says that a redirect beside all is ignored', async () => {
    const findings = await spf('v=spf1 -all redirect=_spf.example.net');
    expect(codes(findings)).toContain('spf-ignored-terms');
  });
});

describe('SPF include chains', () => {
  it('takes no verdict from a redirect inside an include', async () => {
    const findings = await check({
      '_spf.example.net': ['v=spf1 redirect=_r.example.net'],
      '_r.example.net': ['v=spf1 ip4:192.0.2.1 ~all'],
    });
    expect(codes(findings)).not.toContain('spf-softfail');
    expect(failures(findings)).toEqual([]);
  });

  it.each(['-', '~'])(
    'only warns about +all behind %sinclude, which authorises nobody',
    async (qualifier) => {
      const findings = await spf(`v=spf1 ${qualifier}include:_all.example.net -all`, {
        '_all.example.net': ['v=spf1 +all'],
      });
      expect(failures(findings)).toEqual([]);
      expect(codes(findings)).toContain('spf-include-matches-all');
    },
  );

  const everyone = { '_all.example.net': ['v=spf1 +all'] };

  it.each([
    ['v=spf1 ?include:_all.example.net -all', everyone],
    ['v=spf1 ?include:_all.example.net ~all', everyone],
    ['v=spf1 ?include:_all.example.net', everyone],
    [
      'v=spf1 ?include:_a.example.net -all',
      { ...everyone, '_a.example.net': ['v=spf1 redirect=_all.example.net'] },
    ],
    [
      'v=spf1 ?include:_a.example.net -all',
      { ...everyone, '_a.example.net': ['v=spf1 include:_all.example.net -all'] },
    ],
    [
      'v=spf1 redirect=_a.example.net',
      { ...everyone, '_a.example.net': ['v=spf1 ?include:_all.example.net -all'] },
    ],
  ])('judges %j like ?all', async (record, zone) => {
    const findings = await spf(record, zone);
    expect(failures(findings)).toEqual(['spf-neutral-all']);
    expect(codes(findings)).not.toContain('spf-all-fail');
    expect(codes(findings)).not.toContain('spf-softfail');
  });

  it.each([
    ['~', 'spf-softfail', 'softfails, as with ~all'],
    ['-', 'spf-all-fail', 'fails, as with -all'],
  ])('says what %sinclude of a match-all record does to every host', async (q, code, text) => {
    const findings = await spf(`v=spf1 ${q}include:_all.example.net -all`, everyone);
    const own = findings.filter((f) => f.check === 'spf' && f.name === DOMAIN);
    expect(codes(own).filter((c) => c !== 'spf-lookups-within-limit')).toEqual([code]);
    expect(own[0]?.message).toContain(text);
    expect(failures(findings)).toEqual([]);
  });

  it('makes no claim about -all behind an include that passes every host', async () => {
    const findings = await spf('v=spf1 include:_all.example.net -all', everyone);
    expect(failures(findings)).toEqual(['spf-pass-all']);
    expect(codes(findings)).not.toContain('spf-all-fail');
  });

  it.each([
    // The included record answers neutral, which does not match: -all is still reached.
    ['v=spf1 include:_a.example.net -all', 'v=spf1 ?include:_all.example.net -all'],
    // An earlier term already matches every host.
    ['v=spf1 -include:_all.example.net ?include:_all.example.net -all', 'v=spf1 -all'],
  ])('finds no neutral verdict in %j', async (record, other) => {
    const findings = await spf(record, { ...everyone, '_a.example.net': [other] });
    expect(codes(findings)).not.toContain('spf-neutral-all');
    expect(codes(findings)).toContain('spf-all-fail');
  });

  it('cannot judge a deciding redirect that has a macro', async () => {
    const findings = await spf('v=spf1 redirect=%{d}._spf.example.net');
    expect(codes(findings)).toEqual(expect.arrayContaining(['spf-redirect-macro']));
    expect(failures(findings)).toEqual(['spf-redirect-macro']);
    expect(findings.filter((f) => f.check === 'spf' && f.level === 'pass')).toEqual([]);
    expect(findings.find((f) => f.code === 'spf-redirect-macro')?.message).toContain('macro');
  });

  it('only warns about a macro in a redirect inside an include', async () => {
    const findings = await check({
      '_spf.example.net': ['v=spf1 redirect=%{d}._spf.example.net'],
    });
    expect(failures(findings)).toEqual([]);
    expect(codes(findings)).toContain('spf-macro-not-evaluated');
  });

  it('only notes a redirect with a macro that all disables', async () => {
    const findings = await spf('v=spf1 -all redirect=%{d}._spf.example.net');
    expect(failures(findings)).toEqual([]);
    expect(codes(findings)).toContain('spf-lookups-within-limit');
  });

  it.each([
    'v=spf1 include:%{d}.example.net -all',
    'v=spf1 include:localhost -all',
    'v=spf1 ipv4:192.0.2.1 -all',
    'v=spf1 exp=a.example.net exp=b.example.net -all',
  ])('claims no lookup count for %j', async (record) => {
    expect(codes(await spf(record))).not.toContain('spf-lookups-within-limit');
  });

  it('still counts a mechanism whose macro is not followed', async () => {
    const findings = await spf('v=spf1 exists:%{ir}.example.net -all');
    const count = findings.find((f) => f.code === 'spf-lookups-within-limit');
    expect(count?.message).toBe('1 of 10 DNS lookups used');
  });

  it('still fails too many lookups when the count is not exact', async () => {
    const terms = 'a:h.example.net '.repeat(11);
    const findings = await spf(`v=spf1 ${terms}include:%{d}.example.net -all`);
    expect(failures(findings)).toEqual(['spf-too-many-lookups']);
  });

  it.each(['-', '~', '?'])(
    'does not count %sinclude as authorising the expected provider',
    async (qualifier) => {
      const findings = await spf(
        `v=spf1 ${qualifier}include:_spf.example.net -all`,
        {},
        { spfIncludes: ['_spf.example.net'] },
      );
      expect(failures(findings)).toEqual(['spf-include-not-authorised']);
      const failure = findings.find((f) => f.code === 'spf-include-not-authorised');
      expect(failure?.message).toContain('not authorised');
    },
  );

  it('asks for a pass at every include on the way to the expected one', async () => {
    const zone = { '_a.example.net': ['v=spf1 include:_spf.example.net -all'] };
    const options = { spfIncludes: ['_spf.example.net'] };
    const behind = await spf('v=spf1 ~include:_a.example.net -all', zone, options);
    expect(failures(behind)).toEqual(['spf-include-not-authorised']);
    const both = await spf(
      'v=spf1 ~include:_a.example.net +include:_spf.example.net -all',
      zone,
      options,
    );
    expect(codes(both)).toContain('spf-include-found');
    expect(failures(both)).toEqual([]);
  });

  it.each([
    ['an include that is not a DNS name', `v=spf1 include:${'a'.repeat(64)}.example.net -all`],
    ['a name with several records', 'v=spf1 include:_two.example.net -all'],
  ])('claims neither a count nor a missing include past %s', async (_case, record) => {
    const findings = await spf(
      record,
      { '_two.example.net': ['v=spf1 -all', 'v=spf1 ~all'] },
      { spfIncludes: ['_x.example.net'] },
    );
    expect(codes(findings)).not.toContain('spf-lookups-within-limit');
    expect(codes(findings)).not.toContain('spf-include-missing');
  });

  it('claims no missing include past the depth limit', async () => {
    const findings = await check(chain(11), { spfIncludes: ['_x.example.net'] });
    expect(codes(findings)).toContain('spf-include-too-deep');
    expect(codes(findings)).not.toContain('spf-include-missing');
  });

  it('carries the include qualifier down the chain', async () => {
    const findings = await spf('v=spf1 -include:_a.example.net -all', {
      '_a.example.net': ['v=spf1 include:_b.example.net -all'],
      '_b.example.net': ['v=spf1 +all'],
    });
    expect(codes(findings)).not.toContain('spf-pass-all');
    expect(codes(findings)).toContain('spf-include-matches-all');
  });

  it('stops following a chain after three failed lookups', async () => {
    const asked: string[] = [];
    const names = ['f1', 'f2', 'f3', 'f4', 'f5'].map((n) => `${n}.example.net`);
    const broken: LookupResult = { status: 'error', reason: 'ETIMEOUT' };
    const zone: Zone = {
      [DOMAIN]: [`v=spf1 ${names.map((n) => `include:${n}`).join(' ')} -all`],
    };
    for (const name of names) zone[name] = broken;
    const findings = await check(zone, { spfIncludes: ['_x.example.net'] }, asked);
    expect(asked.filter((name) => name.startsWith('f'))).toEqual(names.slice(0, 3));
    expect(codes(findings.filter((f) => f.check === 'spf'))).toEqual([
      'lookup-failed',
      'lookup-failed',
      'lookup-failed',
      'spf-all-fail',
    ]);
    expect(summarise(findings).incomplete).toBe(true);
  });

  it('claims no missing include after stopping at twenty lookups', async () => {
    const terms = 'a:h.example.net '.repeat(20);
    // The expected include is one level below the record that is not read.
    const findings = await spf(
      `v=spf1 ${terms}include:_w.example.net -all`,
      { '_w.example.net': ['v=spf1 include:_spf.example.net -all'] },
      { spfIncludes: ['_spf.example.net'] },
    );
    expect(codes(findings)).toContain('spf-too-many-lookups');
    expect(codes(findings)).not.toContain('spf-include-missing');
  });

  it('fails a loop', async () => {
    const findings = await check({ '_spf.example.net': [`v=spf1 include:${DOMAIN} -all`] });
    expect(failures(findings)).toEqual(['spf-include-loop']);
  });

  it('fails a redirect to itself', async () => {
    const findings = await spf(`v=spf1 redirect=${DOMAIN}`);
    expect(failures(findings)).toEqual(['spf-include-loop']);
  });

  it('allows the same record to be included twice', async () => {
    const findings = await spf('v=spf1 include:_spf.example.net include:_spf.example.net -all');
    expect(failures(findings)).toEqual([]);
  });

  it('allows ten lookups', async () => {
    const findings = await check(chain(10));
    expect(failures(findings)).toEqual([]);
  });

  it('fails a chain deeper than ten', async () => {
    const findings = await check(chain(11));
    expect(failures(findings)).toEqual(
      expect.arrayContaining(['spf-include-too-deep', 'spf-too-many-lookups']),
    );
  });

  it('counts lookups hidden across includes', async () => {
    const findings = await spf('v=spf1 a mx include:_many.example.net -all', {
      '_many.example.net': [`v=spf1 ${'a:h.example.net '.repeat(8)}-all`],
    });
    expect(failures(findings)).toEqual(['spf-too-many-lookups']);
  });

  it('stops following after twenty lookups', async () => {
    const asked: string[] = [];
    const wide: Zone = {
      [DOMAIN]: [
        `v=spf1 ${Array.from({ length: 40 }, (_, i) => `include:w${String(i)}.example.net`).join(' ')} -all`,
      ],
    };
    for (let i = 0; i < 40; i += 1) wide[`w${String(i)}.example.net`] = ['v=spf1 -all'];
    const findings = await check(wide, {}, asked);
    expect(failures(findings)).toEqual(['spf-too-many-lookups']);
    expect(asked.filter((name) => name.startsWith('w'))).toHaveLength(20);
  });

  it('fails an include whose target does not exist or has no SPF record', async () => {
    const findings = await spf('v=spf1 include:gone.example.net include:other.example.net -all', {
      'other.example.net': ['some other text'],
    });
    expect(failures(findings)).toEqual(['spf-include-no-record', 'spf-include-no-record']);
  });

  it('fails a redirect without a record', async () => {
    const findings = await spf('v=spf1 redirect=gone.example.net');
    expect(failures(findings)).toEqual(['spf-redirect-no-record']);
  });

  it('fails a third void lookup', async () => {
    const findings = await spf(
      'v=spf1 include:v1.example.net include:v2.example.net include:v3.example.net -all',
    );
    expect(failures(findings)).toContain('spf-too-many-void-lookups');
  });

  it('allows two void lookups', async () => {
    const findings = await spf('v=spf1 include:v1.example.net include:v2.example.net -all');
    expect(failures(findings)).not.toContain('spf-too-many-void-lookups');
  });

  it('fails several records at an included name', async () => {
    const findings = await check({ '_spf.example.net': ['v=spf1 -all', 'v=spf1 ~all'] });
    expect(findings.find((f) => f.code === 'spf-multiple-records')?.name).toBe('_spf.example.net');
  });

  it('finds a required include deeper in the chain, through redirect too', async () => {
    const findings = await spf(
      'v=spf1 redirect=_r.example.net',
      { '_r.example.net': ['v=spf1 include:_spf.example.net -all'] },
      { spfIncludes: ['_spf.example.net'] },
    );
    expect(codes(findings)).toContain('spf-include-found');
  });

  it('fails a required include that is not in the chain', async () => {
    const findings = await check({}, { spfIncludes: ['_spf.example.org'] });
    expect(failures(findings)).toEqual(['spf-include-missing']);
  });

  const sender = 'bounce.example.com';
  const withInclude = ['v=spf1 include:_spf.example.net -all'];
  const without = ['v=spf1 -all'];
  const expected = { mailFrom: sender, spfIncludes: ['_spf.example.net'] };

  it('requires the includes of the mail-from name, not of the domain', async () => {
    const findings = await check({ [DOMAIN]: without, [sender]: withInclude }, expected);
    expect(failures(findings)).toEqual([]);
    expect(findings.filter((f) => f.code === 'spf-include-found').map((f) => f.name)).toEqual([
      sender,
    ]);
  });

  it('is not satisfied by the domain when a mail-from name is given', async () => {
    const findings = await check({ [DOMAIN]: withInclude, [sender]: without }, expected);
    const failed = findings.filter((f) => f.level === 'fail');
    expect(failed.map((f) => [f.code, f.name])).toEqual([['spf-include-missing', sender]]);
    expect(failed[0]?.message).toContain(sender);
  });

  it('checks the mail-from name the same way', async () => {
    const findings = await check(
      { 'bounce.example.com': ['v=spf1 include:_spf.example.net +all'] },
      { mailFrom: 'bounce.example.com', spfIncludes: ['_spf.example.net'] },
    );
    const own = findings.filter((f) => f.name === 'bounce.example.com');
    expect(codes(own)).toEqual(['spf-pass-all', 'spf-lookups-within-limit', 'spf-include-found']);
  });
});

describe('DKIM key records', () => {
  const only = async (record: string): Promise<FindingCode[]> =>
    codes((await dkim(record)).filter((f) => f.check === 'dkim'));

  it('fails when there is none', async () => {
    const findings = await check({ [DKIM_NAME]: { status: 'nodata' } });
    expect(failures(findings)).toEqual(['dkim-missing']);
  });

  it('fails when no selector is given, unless DKIM is switched off', async () => {
    expect(failures(await check({}, { dkimSelectors: [] }))).toEqual(['dkim-not-checked']);
    const skipped = await check({}, { dkimSelectors: [], noDkim: true });
    expect(failures(skipped)).toEqual([]);
    expect(codes(skipped)).toContain('dkim-skipped');
  });

  it('checks every selector', async () => {
    const findings = await check({}, { dkimSelectors: [SELECTOR, 'other'] });
    expect(findings.find((f) => f.code === 'dkim-missing')?.name).toBe(
      'other._domainkey.example.com',
    );
  });

  it('fails several records', async () => {
    const findings = await check({ [DKIM_NAME]: [`p=${RSA_2048}`, `p=${ED25519}`] });
    expect(failures(findings)).toEqual(['dkim-multiple-records']);
  });

  it('passes a key with no v or k tag, folded white space and a trailing semicolon', async () => {
    const folded = `${RSA_2048.slice(0, 100)} \r\n\t${RSA_2048.slice(100)}`;
    expect(await only(` p = ${folded} ;`)).toEqual(['dkim-key-ok']);
  });

  it('accepts the RSAPublicKey form that RFC 6376 describes', async () => {
    expect(await only(`p=${rsaKey(2048, 'pkcs1')}`)).toEqual(['dkim-key-ok']);
  });

  it('passes an Ed25519 key', async () => {
    expect(await only(`v=DKIM1; k=ed25519; p=${ED25519}`)).toEqual(['dkim-key-ok']);
  });

  it.each([
    [512, ['dkim-key-too-short']],
    [1023, ['dkim-key-too-short']],
    [1024, ['dkim-key-weak']],
    [2047, ['dkim-key-weak']],
    [2048, ['dkim-key-ok']],
    [4096, ['dkim-key-ok']],
    [4097, ['dkim-key-large']],
    [8192, ['dkim-key-large']],
  ])('judges an RSA key of %i bits', async (bits, expected) => {
    expect(await only(`p=${modulusKey(bits)}`)).toEqual(expected);
  });

  it.each([
    ['v=DKIM1; p=', 'dkim-revoked'],
    ['v=DKIM1; k=rsa', 'dkim-key-missing'],
    ['p=not*base64', 'dkim-invalid-base64'],
    ['p=abcde', 'dkim-invalid-base64'],
    ['p=aGVsbG8gd29ybGQ=', 'dkim-invalid-key'],
    [`k=rsa; p=${ED25519}`, 'dkim-invalid-key'],
    [`k=ed25519; p=${RSA_2048}`, 'dkim-invalid-key'],
    [`k=ec; p=${ED25519}`, 'dkim-unknown-key-type'],
    [`p=${RSA_2048}; v=DKIM1`, 'dkim-bad-version'],
    [`v=DKIM1.0; p=${RSA_2048}`, 'dkim-bad-version'],
    [`v=dkim1; p=${RSA_2048}`, 'dkim-bad-version'],
    [`v=DKIM1; s=other; p=${RSA_2048}`, 'dkim-service-not-email'],
    [`v=DKIM1; h=sha1; p=${RSA_2048}`, 'dkim-hash-not-allowed'],
    [`v=DKIM1; p=${RSA_2048}; p=${RSA_2048}`, 'dkim-duplicate-tag'],
    ['just some text', 'dkim-syntax'],
    [`v=DKIM1;; p=${RSA_2048}`, 'dkim-syntax'],
  ])('rejects %j', async (record, code) => {
    expect(await only(record)).toContain(code);
    expect(failures(await dkim(record))).toContain(code);
  });

  it('asks for the raw bytes of an Ed25519 key published as SubjectPublicKeyInfo', async () => {
    const spki = generateKeyPairSync('ed25519')
      .publicKey.export({ format: 'der', type: 'spki' })
      .toString('base64');
    const [finding] = (await dkim(`k=ed25519; p=${spki}`)).filter((f) => f.check === 'dkim');
    expect(finding?.code).toBe('dkim-invalid-key');
    expect(finding?.message).toContain('raw 32 bytes');
  });

  it('accepts s=*', async () => {
    expect(await only(`s=*; p=${RSA_2048}`)).toEqual(['dkim-key-ok']);
  });

  it('keeps tag names case-sensitive', async () => {
    expect(await only(`P=${RSA_2048}`)).toEqual(['dkim-key-missing']);
  });

  it('accepts service and hash lists that include what is needed', async () => {
    const record = `v=DKIM1; s=other : email; h=sha1 : sha256; p=${RSA_2048}`;
    expect(await only(record)).toEqual(['dkim-key-ok']);
  });

  it('warns about testing mode', async () => {
    expect(await only(`t=s:y; p=${RSA_2048}`)).toEqual(['dkim-testing', 'dkim-key-ok']);
  });
});

describe('DMARC records', () => {
  const only = async (...args: Parameters<typeof dmarc>): Promise<FindingCode[]> =>
    codes((await dmarc(...args)).filter((f) => f.check === 'dmarc'));

  it('fails when there is none', async () => {
    const findings = await check({ [DMARC_NAME]: ['v=dmarc1; p=reject', 'p=reject'] });
    expect(failures(findings)).toEqual(['dmarc-missing']);
  });

  it('fails when there are several', async () => {
    const findings = await check({ [DMARC_NAME]: [DMARC_GOOD, 'v=DMARC1; p=none'] });
    expect(failures(findings)).toEqual(['dmarc-multiple-records']);
  });

  it('reads mixed case, white space and unknown tags', async () => {
    const record = 'V = DMARC1 ;  P = Reject ; RUA = MAILTO:dmarc@Example.COM!10m ; new=1 ; ';
    expect(await only(record)).toEqual(['dmarc-policy-ok']);
  });

  const rua = 'rua=mailto:dmarc@example.com';

  it.each([
    [`v=DMARC1; p=reject; ${rua}; P=none`, 'dmarc-duplicate-tag'],
    [`v=DMARC1; ${rua}`, 'dmarc-policy-missing'],
    [`v=DMARC1; p=block; ${rua}`, 'dmarc-policy-invalid'],
    [`v=DMARC1; p=reject; np=bogus; ${rua}`, 'dmarc-nonexistent-policy-invalid'],
    [`v=DMARC1; p=reject; np=none; ${rua}`, 'dmarc-nonexistent-policy-weak'],
    ['v=DMARC1; p=block', 'dmarc-policy-invalid'],
    ['v=DMARC1; p=reject; sp=maybe', 'dmarc-subdomain-policy-invalid'],
    [`v=DMARC1; p=none; ${rua}`, 'dmarc-policy-weak'],
    [`v=DMARC1; p=reject; sp=maybe; ${rua}`, 'dmarc-subdomain-policy-invalid'],
    [`v=DMARC1; p=reject; sp=none; ${rua}`, 'dmarc-subdomain-policy-weak'],
    ['v=DMARC1; p=reject; rua=dmarc@example.com', 'dmarc-report-uri-invalid'],
    ['v=DMARC1; p=reject; rua=mailto:nobody', 'dmarc-report-uri-invalid'],
    ['v=DMARC1; p=reject; rua=mailto:a@exa mple.com', 'dmarc-report-uri-invalid'],
    [`v=DMARC1; p=reject; ${rua}; ruf=mailto:%zz@example.com`, 'dmarc-report-uri-invalid'],
  ])('fails %j', async (record, code) => {
    expect(failures(await dmarc(record))).toContain(code);
  });

  it.each([
    [`v=DMARC1; p=reject; ${rua}; nonsense`, 'dmarc-syntax'],
    [`v=DMARC1; p=reject; sp=quarantine; ${rua}`, 'dmarc-subdomain-policy-weaker'],
    [`v=DMARC1; p=reject; pct=50; ${rua}`, 'dmarc-pct-removed'],
    [`v=DMARC1; p=reject; pct=0; ${rua}`, 'dmarc-pct-removed'],
    [`v=DMARC1; p=reject; pct=200; ${rua}`, 'dmarc-pct-removed'],
    [`v=DMARC1; p=reject; np=quarantine; ${rua}`, 'dmarc-nonexistent-policy-weaker'],
    [`v=DMARC1; ${rua}; p=reject`, 'dmarc-policy-misplaced'],
    [` v=DMARC1; p=reject; ${rua}`, 'dmarc-leading-space'],
    ['v=DMARC1; p=reject', 'dmarc-no-aggregate-reports'],
    ['v=DMARC1; p=reject; rua=https://reports.example.com/in', 'dmarc-report-uri-not-mailto'],
  ])('warns about %j', async (record, code) => {
    const findings = await dmarc(record);
    expect(failures(findings)).toEqual([]);
    expect(codes(findings)).toContain(code);
  });

  it('still judges and reports a p that is not right after v', async () => {
    expect(await only(`v=DMARC1; ${rua}; p=reject`)).toEqual([
      'dmarc-policy-misplaced',
      'dmarc-policy-ok',
    ]);
    expect(await only(`v=DMARC1; ${rua}; p=none`)).toContain('dmarc-policy-weak');
  });

  it('says nothing about pct=100 or the other removed tags', async () => {
    const record = `v=DMARC1; p=reject; pct=100; rf=afrf; ri=3600; ${rua}`;
    expect(await only(record)).toEqual(['dmarc-policy-ok']);
  });

  it('mentions a missing semicolon after v=DMARC1', async () => {
    const findings = await dmarc('v=DMARC1 p=reject');
    const missing = findings.find((f) => f.code === 'dmarc-missing');
    expect(missing?.message).toContain('semicolon');
  });

  it.each([
    ['reject', 'reject', 'dmarc-policy-weak', 'quarantine'],
    ['quarantine', 'quarantine', 'dmarc-policy-weak', 'none'],
  ] as const)(
    'judges p=%s in test mode one level lower',
    async (policy, requirePolicy, code, effective) => {
      const findings = await dmarc(`v=DMARC1; p=${policy}; t=y; ${rua}`, {}, { requirePolicy });
      expect(failures(findings)).toEqual([code]);
      const warning = findings.find((f) => f.code === 'dmarc-test-mode');
      expect(warning?.level).toBe('warn');
      expect(warning?.message).toContain(`p=${effective}`);
    },
  );

  it('passes p=reject in test mode where quarantine is required', async () => {
    const record = `v=DMARC1; p=reject; t=Y; ${rua}`;
    expect(await only(record)).toEqual(['dmarc-test-mode', 'dmarc-policy-ok']);
    expect(await only(`v=DMARC1; p=reject; t=n; ${rua}`)).toEqual(['dmarc-policy-ok']);
  });

  it.each([
    ['sp', 'dmarc-subdomain-policy-weak'],
    ['np', 'dmarc-nonexistent-policy-weak'],
  ])('lowers %s in test mode too', async (tag, code) => {
    const findings = await dmarc(`v=DMARC1; p=reject; ${tag}=quarantine; t=y; ${rua}`);
    expect(failures(findings)).toEqual([code]);
  });

  it.each([
    [`v=DMARC1; ${rua}`, 'no p'],
    [`v=DMARC1; p=block; ${rua}`, 'invalid p'],
    [`v=DMARC1; p=reject; sp=bogus; ${rua}`, 'invalid sp'],
    [`v=DMARC1; p=reject; np=bogus; ${rua}`, 'invalid np'],
  ])('acts as p=none on %j, as receivers do (%s)', async (record) => {
    const strict = await only(record);
    expect(strict).not.toContain('dmarc-policy-ok');
    expect(failures(await dmarc(record))).toHaveLength(1);
    const relaxed = await dmarc(record, {}, { requirePolicy: 'none' });
    expect(failures(relaxed)).toEqual([]);
    expect(codes(relaxed.filter((f) => f.check === 'dmarc'))).toEqual([
      'dmarc-policy-treated-as-none',
      'dmarc-policy-monitor-only',
    ]);
  });

  it.each(['v=DMARC1', 'v=DMARC1; p=block', 'v=DMARC1; p=reject; np=x; rua=nonsense'])(
    'fails %j even when none is required: receivers apply no DMARC',
    async (record) => {
      const findings = await dmarc(record, {}, { requirePolicy: 'none' });
      expect(failures(findings)).not.toEqual([]);
      expect(codes(findings)).not.toContain('dmarc-policy-treated-as-none');
    },
  );

  const atSubdomain = (record: string, zone: Zone = {}, asked: string[] = []) =>
    check(
      { '_dmarc.mail.example.com': [record], 'mail.example.com': ['v=spf1 -all'], ...zone },
      { domain: 'mail.example.com', noDkim: true, dkimSelectors: [] },
      asked,
    );

  const parent = { '_dmarc.example.com': ['v=DMARC1; p=reject'] };

  it.each(['sp=none', 'np=none'])(
    'only warns about %s below a parent that publishes a record',
    async (tag) => {
      const findings = await atSubdomain(`v=DMARC1; p=reject; ${tag}; ${rua}`, parent);
      expect(failures(findings)).toEqual([]);
      const ignored = findings.find((f) => f.code === 'dmarc-subdomain-policy-ignored');
      expect(ignored?.message).toContain('ignore');
      expect(ignored?.message).toContain('example.com publishes');
    },
  );

  it.each([
    ['sp=none', 'dmarc-subdomain-policy-weak'],
    ['np=none', 'dmarc-nonexistent-policy-weak'],
  ])('fails %s on three labels when no parent publishes a record', async (tag, code) => {
    const domain = 'example.co.uk';
    const asked: string[] = [];
    const findings = await check(
      { [`_dmarc.${domain}`]: [`v=DMARC1; p=reject; ${tag}; ${rua}`] },
      { domain },
      asked,
    );
    const failed = findings.filter((f) => f.check === 'dmarc' && f.level === 'fail');
    expect(codes(failed)).toEqual([code]);
    expect(failed[0]?.message).toContain('no parent domain publishes a record');
    expect(asked.filter((n) => n.startsWith('_dmarc.'))).toEqual([
      '_dmarc.example.co.uk',
      '_dmarc.co.uk',
      '_dmarc.uk',
    ]);
  });

  it.each([
    ['two records', ['v=DMARC1; p=reject', 'v=DMARC1; p=none']],
    ['a record that does not start with v', [' v=DMARC1; p=reject']],
  ])('does not count %s at the parent', async (_case, records) => {
    const findings = await atSubdomain(`v=DMARC1; p=reject; sp=none; ${rua}`, {
      '_dmarc.example.com': records,
    });
    expect(failures(findings)).toEqual(['dmarc-subdomain-policy-weak']);
  });

  it('says unknown when a parent cannot be asked', async () => {
    const findings = await atSubdomain(`v=DMARC1; p=reject; sp=none; ${rua}`, {
      '_dmarc.example.com': { status: 'error', reason: 'ESERVFAIL' },
    });
    expect(failures(findings)).toEqual(['lookup-failed']);
    expect(codes(findings)).not.toContain('dmarc-subdomain-policy-ignored');
    expect(summarise(findings).incomplete).toBe(true);
  });

  it.each(['psd=y', 'psd=n'])('judges sp on a record with %s without asking', async (psd) => {
    const asked: string[] = [];
    const findings = await atSubdomain(
      `v=DMARC1; p=reject; sp=none; ${psd}; ${rua}`,
      parent,
      asked,
    );
    expect(failures(findings)).toEqual(['dmarc-subdomain-policy-weak']);
    expect(asked).not.toContain('_dmarc.example.com');
  });

  it('applies sp directly below a public suffix', async () => {
    const findings = await atSubdomain(`v=DMARC1; p=reject; sp=none; ${rua}`, {
      '_dmarc.example.com': ['v=DMARC1; p=reject; psd=y'],
    });
    expect(failures(findings)).toEqual(['dmarc-subdomain-policy-weak']);
    const failed = findings.find((f) => f.code === 'dmarc-subdomain-policy-weak');
    expect(failed?.message).toContain('public suffix');
  });

  it('stops the walk at a parent that says it is the organisational domain', async () => {
    const asked: string[] = [];
    const findings = await atSubdomain(
      `v=DMARC1; p=reject; sp=none; ${rua}`,
      { '_dmarc.example.com': ['v=DMARC1; p=reject; psd=n'] },
      asked,
    );
    expect(codes(findings)).toContain('dmarc-subdomain-policy-ignored');
    expect(asked).not.toContain('_dmarc.com');
  });

  it('ignores sp further below a public suffix', async () => {
    const domain = 'a.mail.example.com';
    const findings = await check(
      {
        [`_dmarc.${domain}`]: [`v=DMARC1; p=reject; sp=none; ${rua}`],
        '_dmarc.example.com': ['v=DMARC1; p=reject; psd=y'],
      },
      { domain },
    );
    const ignored = findings.find((f) => f.code === 'dmarc-subdomain-policy-ignored');
    expect(ignored?.message).toContain('mail.example.com');
  });

  it('asks no parent when nothing is weaker than required', async () => {
    const asked: string[] = [];
    await atSubdomain(`v=DMARC1; p=reject; sp=quarantine; ${rua}`, {}, asked);
    expect(asked).not.toContain('_dmarc.example.com');
  });

  it('asks at most seven parents, as the tree walk does', async () => {
    const labels = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'mail', 'example', 'com'];
    const domain = labels.join('.');
    const asked: string[] = [];
    await check(
      { [`_dmarc.${domain}`]: [`v=DMARC1; p=reject; sp=none; ${rua}`] },
      { domain },
      asked,
    );
    expect(asked.filter((n) => n.startsWith('_dmarc.'))).toEqual(
      [13, 7, 6, 5, 4, 3, 2, 1].map((n) => `_dmarc.${labels.slice(-n).join('.')}`),
    );
  });

  it('keeps an invalid sp on a subdomain a failure', async () => {
    const findings = await atSubdomain(`v=DMARC1; p=reject; sp=bogus; ${rua}`);
    expect(failures(findings)).toEqual(['dmarc-subdomain-policy-invalid']);
  });

  it('judges sp on a subdomain that declares itself the organisational domain', async () => {
    const findings = await atSubdomain(`v=DMARC1; p=reject; sp=none; psd=n; ${rua}`);
    expect(failures(findings)).toEqual(['dmarc-subdomain-policy-weak']);
  });

  it('cannot authorise reports when the name to ask would be too long', async () => {
    const domain = `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.example.com`;
    const host = `${'d'.repeat(40)}.example.org`;
    const asked: string[] = [];
    const findings = await check(
      { [`_dmarc.${domain}`]: [`v=DMARC1; p=reject; rua=mailto:a@${host}`] },
      { domain },
      asked,
    );
    expect(codes(findings)).toContain('dmarc-external-report-not-authorised');
    expect(asked.filter((name) => name.includes('_report'))).toEqual([]);
  });

  it('judges the policy against the required one', async () => {
    const record = `v=DMARC1; p=quarantine; ${rua}`;
    expect(await only(record)).toEqual(['dmarc-policy-ok']);
    expect(await only(record, {}, { requirePolicy: 'reject' })).toEqual(['dmarc-policy-weak']);
  });

  it('only warns about p=none when none is what is required', async () => {
    const findings = await dmarc(`v=DMARC1; p=none; ${rua}`, {}, { requirePolicy: 'none' });
    expect(failures(findings)).toEqual([]);
    const warning = findings.find((f) => f.code === 'dmarc-policy-monitor-only');
    expect(warning?.level).toBe('warn');
    expect(warning?.message).toContain('only monitors');
  });

  it('passes an enforcing policy when none is required', async () => {
    const record = `v=DMARC1; p=quarantine; ${rua}`;
    expect(await only(record, {}, { requirePolicy: 'none' })).toEqual(['dmarc-policy-ok']);
  });

  it.each([
    ['example.com', false],
    ['mail.example.com', true],
  ])('says for %s whether another record was not looked up: %s', async (domain, said) => {
    const asked: string[] = [];
    const findings = await check(
      { [`_dmarc.${domain}`]: { status: 'nxdomain' } },
      { domain },
      asked,
    );
    const missing = findings.find((f) => f.code === 'dmarc-missing');
    expect(missing?.message.includes('organisational domain is not looked up')).toBe(said);
    expect(asked.filter((name) => name.startsWith('_dmarc.'))).toEqual([`_dmarc.${domain}`]);
  });

  const external = 'v=DMARC1; p=reject; rua=mailto:in@reports.example.org';
  const authorisation = `${DOMAIN}._report._dmarc.reports.example.org`;

  it('warns when another domain has not authorised the reports', async () => {
    const findings = await dmarc(external, { [authorisation]: ['something else'] });
    const warning = findings.find((f) => f.code === 'dmarc-external-report-not-authorised');
    expect(warning?.level).toBe('warn');
    expect(warning?.name).toBe(authorisation);
    expect(warning?.message).toContain('last two labels');
  });

  it.each([[' v=DMARC1'], ['v=DMARC2'], ['something else']])(
    'does not take %j as an authorisation, and says a record is there',
    async (record) => {
      const findings = await dmarc(external, { [authorisation]: [record] });
      const warning = findings.find((f) => f.code === 'dmarc-external-report-not-authorised');
      expect(warning?.message).toContain('does not start with v=DMARC1');
    },
  );

  it('accepts an authorisation record', async () => {
    const findings = await dmarc(external, { [authorisation]: ['v=DMARC1'] });
    expect(codes(findings)).not.toContain('dmarc-external-report-not-authorised');
  });

  it('asks for no authorisation within one organisational domain', async () => {
    const asked: string[] = [];
    await check(
      { [DMARC_NAME]: ['v=DMARC1; p=reject; rua=mailto:in@reports.example.com'] },
      {},
      asked,
    );
    expect(asked.filter((name) => name.includes('_report'))).toEqual([]);
  });

  it('looks up at most ten report addresses per tag', async () => {
    const asked: string[] = [];
    const uris = Array.from({ length: 30 }, (_, i) => `mailto:a@r${String(i)}.example.org`);
    const findings = await check(
      { [DMARC_NAME]: [`v=DMARC1; p=reject; rua=${uris.join(',')}`] },
      {},
      asked,
    );
    expect(codes(findings)).toContain('dmarc-too-many-report-uris');
    expect(asked.filter((name) => name.includes('_report'))).toHaveLength(10);
  });
});

describe('failed lookups', () => {
  const broken: LookupResult = { status: 'error', reason: 'ESERVFAIL' };

  it.each([
    ['spf', DOMAIN],
    ['spf', '_spf.example.net'],
    ['dkim', DKIM_NAME],
    ['dmarc', DMARC_NAME],
  ])('says unknown, not missing: %s at %s', async (area, name) => {
    const findings = await check({ [name]: broken }, { spfIncludes: ['_x.example.org'] });
    const own = findings.filter((f) => f.check === area && f.level === 'fail');
    expect(codes(own)).toEqual(['lookup-failed']);
    expect(own[0]?.name).toBe(name);
    expect(own[0]?.message).toContain('ESERVFAIL');
    expect(summarise(findings).incomplete).toBe(true);
  });

  it('says unknown when the authorisation record cannot be read', async () => {
    const name = `${DOMAIN}._report._dmarc.example.org`;
    const findings = await dmarc('v=DMARC1; p=reject; rua=mailto:a@example.org', {
      [name]: broken,
    });
    expect(codes(findings)).toContain('lookup-failed');
    expect(codes(findings)).not.toContain('dmarc-external-report-not-authorised');
  });
});

describe('the deadline', () => {
  const slow =
    (ms: number, asked: string[]): Lookup =>
    async (name) => {
      asked.push(name);
      await new Promise((done) => setTimeout(done, ms));
      return lookupIn(zoneWith())(name, 'TXT');
    };

  it('ends the run as unknown and starts no lookup after it', async () => {
    const asked: string[] = [];
    const started = performance.now();
    const findings = await checkMailDns(
      { domain: DOMAIN, dkimSelectors: [SELECTOR], deadlineMs: 50 },
      slow(400, asked),
    );
    for (const { code } of findings) seen.add(code);
    expect(performance.now() - started).toBeLessThan(300);
    expect(codes(findings)).toEqual(['deadline-reached', 'deadline-reached', 'deadline-reached']);
    expect(findings[0]?.message).toContain('50 ms');
    expect(summarise(findings).incomplete).toBe(true);
    // The include is never asked for: the record that names it did not arrive in time.
    expect(asked).not.toContain('_spf.example.net');
  });

  it('keeps what arrived in time', async () => {
    const asked: string[] = [];
    const findings = await checkMailDns(
      { domain: DOMAIN, dkimSelectors: [SELECTOR], deadlineMs: 150 },
      slow(100, asked),
    );
    expect(codes(findings)).toEqual([
      'deadline-reached',
      'spf-all-fail',
      'dkim-key-ok',
      'dmarc-policy-ok',
    ]);
    expect(findings[0]?.name).toBe('_spf.example.net');
  });
});

describe('the deadline guard', () => {
  it('starts no lookup after the deadline', async () => {
    const asked: string[] = [];
    const answer = lookupIn(zoneWith(), asked);
    // The first answer is there at once, but only after the deadline has gone by.
    const late: Lookup = (name, type) => {
      const until = performance.now() + 40;
      while (performance.now() < until);
      return answer(name, type);
    };
    await checkMailDns({ domain: DOMAIN, dkimSelectors: [SELECTOR], deadlineMs: 20 }, late);
    expect(asked).toEqual([DOMAIN]);
  });
});

describe('an internal error', () => {
  it('is passed to the caller, not turned into a finding', async () => {
    const broken: Lookup = () => Promise.reject(new Error('boom'));
    await expect(checkMailDns({ domain: DOMAIN, dkimSelectors: [] }, broken)).rejects.toThrow(
      'boom',
    );
  });
});

describe('hostile answers', () => {
  const huge = 'x'.repeat(60_000);

  it('does not parse an over-long record', async () => {
    const findings = await check({
      [DOMAIN]: [`v=spf1 ${huge}`],
      [DKIM_NAME]: [`p=${huge}`],
      [DMARC_NAME]: [`v=DMARC1; p=${huge}`],
    });
    expect(codes(findings)).toEqual(['record-too-long', 'record-too-long', 'record-too-long']);
    expect(findings.every((f) => (f.record?.length ?? 0) <= 300)).toBe(true);
  });

  it('ignores a long record that is not one it reads', async () => {
    const findings = await check({ [DOMAIN]: [huge, SPF_GOOD] });
    expect(failures(findings)).toEqual([]);
  });

  it('keeps messages short when a record has thousands of bad terms', async () => {
    const findings = await spf(`v=spf1 ${'y:'.repeat(2000)} ${'z '.repeat(40)}`);
    expect(findings.every((f) => f.message.length < 250)).toBe(true);
    expect(findings.length).toBeLessThan(70);
  });

  const fill = (prefix: string, unit: string): string =>
    (prefix + unit.repeat(4096)).slice(0, 4096);

  it.each([';', '=', ' ', 'include:', ' ;', 'a=;', '/', '%', ',', 'mailto:', 'a.', '\t'])(
    'handles 4,096 characters of %j quickly',
    async (unit) => {
      const zone: Zone = {
        [DOMAIN]: [fill('v=spf1 ', unit)],
        [DKIM_NAME]: [fill('v=DKIM1; p=', unit)],
        [DMARC_NAME]: [fill('v=DMARC1; p=reject; rua=', unit)],
      };
      const tails: Zone = {
        [DOMAIN]: [`${fill('v=spf1 a', unit).slice(0, 4095)}!`],
        [DKIM_NAME]: [`${fill('p', unit).slice(0, 4095)}!`],
        [DMARC_NAME]: [`${fill('v', unit).slice(0, 4095)}!`],
      };
      const started = performance.now();
      await check(zone);
      await check(tails);
      expect(performance.now() - started).toBeLessThan(100);
    },
  );
});

describe('finding codes', () => {
  // Must stay last: it looks at what every test above produced.
  it('each is produced by at least one test', () => {
    expect([...seen].sort()).toEqual(Object.keys(FINDING_CODES).sort());
  });
});
