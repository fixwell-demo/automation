// scripts/check-mail-dns.ts as a child process, against a DNS server on the loopback address.
import { generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startFakeDns, type FakeDns, type Zone } from '../helpers/fake-dns.ts';
import { run, type Result } from '../integration/env.ts';

const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .publicKey.export({ format: 'der', type: 'spki' })
  .toString('base64');
const ED25519 = generateKeyPairSync('ed25519')
  .publicKey.export({ format: 'der', type: 'spki' })
  .subarray(-32)
  .toString('base64');

const DMARC = 'v=DMARC1; p=reject; rua=mailto:dmarc@example.com';

const domain = (name: string, spf: string, dmarc: string): Zone => ({
  [`${name} TXT`]: { txt: ['unrelated-verification=1', spf] },
  [`_dmarc.${name} TXT`]: { txt: [dmarc] },
});

const ZONE: Zone = {
  ...domain('example.com', 'v=spf1 include:_spf.example.net -all', DMARC),
  '_spf.example.net TXT': { txt: [['v=spf1 ip4:192.0.2.0/24 ', '-all']] },
  'rsa1._domainkey.example.com TXT': { txt: [`v=DKIM1; k=rsa; p=${RSA}`] },
  'ed1._domainkey.example.com TXT': { cname: 'ed1.keys.example.net' },
  'ed1.keys.example.net TXT': { txt: [`v=DKIM1; k=ed25519; p=${ED25519}`] },

  ...domain('monitor.example.org', 'v=spf1 -all', 'v=DMARC1; p=none; rua=mailto:a@example.org'),
  ...domain('soft.example.org', 'v=spf1 -all', 'v=DMARC1; p=quarantine; rua=mailto:a@example.org'),
  ...domain('escape.example.org', 'v=spf1 \x1b[31m\x07\xff -all', DMARC),

  'silent.example.org TXT': 'silent',
  '_dmarc.silent.example.org TXT': 'silent',
  'broken.example.org TXT': 'servfail',
  '_dmarc.broken.example.org TXT': { txt: [] },
};

describe('check-mail-dns.ts', { timeout: 30_000 }, () => {
  let dns: FakeDns;

  beforeAll(async () => {
    dns = await startFakeDns(ZONE);
  });

  afterAll(async () => {
    await dns.close();
  });

  const script = (args: string[]): Promise<Result> =>
    run(process.execPath, ['scripts/check-mail-dns.ts', ...args], process.env, 15_000);

  const check = (name: string, ...args: string[]): Promise<Result> =>
    script(['--domain', name, '--resolver', `127.0.0.1:${String(dns.port)}`, ...args]);

  interface Report {
    domain: string;
    findings: { code: string; level: string; name: string; message: string; record?: string }[];
    summary: { pass: number; warn: number; fail: number; incomplete: boolean };
  }

  const json = async (name: string, ...args: string[]): Promise<Result & { report: Report }> => {
    const result = await check(name, '--json', ...args);
    return { ...result, report: JSON.parse(result.stdout) as Report };
  };

  it('exits 0 for a good domain and ends with the summary', async () => {
    const { code, stdout, stderr } = await check(
      'example.com',
      '--dkim-selector',
      'rsa1',
      '--dkim-selector',
      'ed1',
      '--spf-include',
      '_spf.example.net',
    );
    expect(stderr).toBe('');
    expect(code).toBe(0);
    const lines = stdout.trimEnd().split('\n');
    expect(lines.at(-1)).toBe('pass: 6, warn: 0, fail: 0');
    expect(lines[0]).toMatch(/^check +name +level +message$/);
    expect(lines).toHaveLength(8);
    expect(stdout).toMatch(/dkim +ed1\._domainkey\.example\.com +pass +Ed25519 public key/);
  });

  it('prints one JSON document and nothing else with --json', async () => {
    const { code, stderr, report } = await json('Example.COM.', '--dkim-selector', 'rsa1');
    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(Object.keys(report)).toEqual(['domain', 'findings', 'summary']);
    expect(report.domain).toBe('example.com');
    expect(report.summary).toEqual({ pass: 4, warn: 0, fail: 0, incomplete: false });
  });

  it('checks the mail-from name', async () => {
    const { code, report } = await json(
      'example.com',
      '--no-dkim',
      '--mail-from',
      'soft.example.org',
    );
    expect(code).toBe(0);
    expect(report.findings.filter((f) => f.name === 'soft.example.org')).not.toEqual([]);
  });

  it('exits 1 for p=none, and names the failing code', async () => {
    const { code, report } = await json('monitor.example.org', '--no-dkim');
    expect(code).toBe(1);
    expect(report.findings.filter((f) => f.level === 'fail').map((f) => f.code)).toEqual([
      'dmarc-policy-weak',
    ]);
  });

  it('accepts p=none with --require-policy none, with a warning', async () => {
    const { code, report } = await json(
      'monitor.example.org',
      '--no-dkim',
      '--require-policy',
      'none',
    );
    expect(code).toBe(0);
    expect(report.findings.map((f) => f.code)).toContain('dmarc-policy-monitor-only');
  });

  it('accepts quarantine by default and not with --require-policy reject', async () => {
    expect((await check('soft.example.org', '--no-dkim')).code).toBe(0);
    const strict = await check('soft.example.org', '--no-dkim', '--require-policy', 'reject');
    expect(strict.code).toBe(1);
  });

  it('counts an unchecked DKIM as a failure', async () => {
    const { code, stdout } = await check('example.com');
    expect(code).toBe(1);
    expect(stdout).toContain('DKIM was not checked');
  });

  it('exits 3 soon after a server that stays silent', async () => {
    const started = performance.now();
    const { code, stdout } = await check('silent.example.org', '--no-dkim', '--timeout', '300');
    expect(code).toBe(3);
    expect(performance.now() - started).toBeLessThan(5000);
    expect(stdout).toContain('ETIMEOUT');
    expect(stdout.trimEnd().split('\n').at(-1)).toBe(
      'pass: 0, warn: 1, fail: 2 (result incomplete: a DNS lookup failed)',
    );
  });

  it('exits 3, not 1, when a lookup fails beside real failures', async () => {
    const { code, report } = await json('broken.example.org');
    expect(code).toBe(3);
    expect(report.findings.map((f) => f.code)).toEqual([
      'lookup-failed',
      'dkim-not-checked',
      'dmarc-missing',
    ]);
    expect(report.findings[0]?.message).toContain('ESERVFAIL');
    expect(report.summary.incomplete).toBe(true);
  });

  it('prints control characters in a record as escapes', async () => {
    const { code, stdout } = await check('escape.example.org', '--no-dkim');
    expect(code).toBe(1);
    expect(stdout).toContain('\\x1b[31m\\x07\\xff');
    // Printable ASCII and line breaks only.
    expect(stdout).toMatch(/^[\n\x20-\x7e]*$/);
  });

  it('keeps control characters out of the JSON text too', async () => {
    const { stdout, report } = await json('escape.example.org', '--no-dkim');
    expect(stdout).toMatch(/^[\n\x20-\x7e\x80-\uffff]*$/);
    expect(report.findings[0]?.record).toContain('\x1b[31m');
  });

  const usageErrors: [string, string[]][] = [
    ['no --domain', []],
    ['an unknown option', ['--domain', 'example.com', '--verbose']],
    ['a stray argument', ['--domain', 'example.com', 'extra']],
    ['a domain that is not a name', ['--domain', 'exa mple.com']],
    ['a selector that is not a name', ['--domain', 'example.com', '--dkim-selector', 'a/b']],
    ['an include that is not a name', ['--domain', 'example.com', '--spf-include', '']],
    ['a mail-from that is not a name', ['--domain', 'example.com', '--mail-from', 'a@b']],
    ['an unknown policy', ['--domain', 'example.com', '--require-policy', 'monitor']],
    ['a timeout of zero', ['--domain', 'example.com', '--timeout', '0']],
    ['a timeout that is not a number', ['--domain', 'example.com', '--timeout', '1s']],
    ['a resolver that is not an address', ['--domain', 'example.com', '--resolver', 'dns.test']],
    ['a resolver port above 65535', ['--domain', 'example.com', '--resolver', '127.0.0.1:99999']],
    ['a resolver port of zero', ['--domain', 'example.com', '--resolver', '[::1]:0']],
    ['a bracketed IPv4 resolver', ['--domain', 'example.com', '--resolver', '[127.0.0.1]:53']],
    ['a selector and --no-dkim', ['--domain', 'example.com', '--dkim-selector', 's', '--no-dkim']],
  ];

  it.each(usageErrors)('exits 2 with a usage line for %s', async (_case, args) => {
    const { code, stdout, stderr } = await script(args);
    expect(code).toBe(2);
    expect(stdout).toBe('');
    expect(stderr).toContain('usage: node scripts/check-mail-dns.ts --domain <name>');
  });
});
