import { generateKeyPairSync } from 'node:crypto';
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
    expect(findings.find((f) => f.code === 'spf-lookups-within-limit')?.message).toContain('2 ');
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

  it('reads at most 50 terms', async () => {
    const terms = 'ip4:192.0.2.1 '.repeat(50);
    expect(failures(await spf(`v=spf1 ${terms}-all`))).toContain('spf-too-many-terms');
  });
});

describe('SPF include chains', () => {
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
    [1024, ['dkim-key-weak']],
  ])('judges an RSA key of %i bits', async (bits, expected) => {
    expect(await only(`p=${rsaKey(bits)}`)).toEqual(expected);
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
    const record = ' V = DMARC1 ;  P = Reject ; RUA = MAILTO:dmarc@Example.COM!10m ; new=1 ; ';
    expect(await only(record)).toEqual(['dmarc-policy-ok']);
  });

  const rua = 'rua=mailto:dmarc@example.com';

  it.each([
    [`v=DMARC1; p=reject; ${rua}; P=none`, 'dmarc-duplicate-tag'],
    [`v=DMARC1; ${rua}`, 'dmarc-policy-missing'],
    [`v=DMARC1; p=block; ${rua}`, 'dmarc-policy-invalid'],
    [`v=DMARC1; ${rua}; p=reject`, 'dmarc-policy-misplaced'],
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
    [`v=DMARC1; p=reject; pct=50; ${rua}`, 'dmarc-pct-partial'],
    [`v=DMARC1; p=reject; pct=200; ${rua}`, 'dmarc-pct-invalid'],
    ['v=DMARC1; p=reject', 'dmarc-no-aggregate-reports'],
    ['v=DMARC1; p=reject; rua=https://reports.example.com/in', 'dmarc-report-uri-not-mailto'],
  ])('warns about %j', async (record, code) => {
    const findings = await dmarc(record);
    expect(failures(findings)).toEqual([]);
    expect(codes(findings)).toContain(code);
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
