// Usage: node scripts/check-mail-dns.ts --domain <name> [options], see USAGE below.
// Exit codes: 0 no failure, 1 at least one failure, 2 usage error, 3 the result is unknown
// (a lookup failed for another reason than "no such name" or "no data").
import { Resolver } from 'node:dns/promises';
import { isIP, isIPv6 } from 'node:net';
import { parseArgs } from 'node:util';

import { checkMailDns, isDnsName, normaliseName, summarise } from './lib/mail-dns.ts';
import type { CheckOptions, Finding, Lookup, Summary } from './lib/mail-dns.ts';

const USAGE = `usage: node scripts/check-mail-dns.ts --domain <name>
  [--dkim-selector <s>]... [--no-dkim] [--spf-include <domain>]... [--mail-from <name>]
  [--require-policy none|quarantine|reject] [--resolver <ip[:port]>]... [--timeout <ms>] [--json]`;

const MAX_TIMEOUT_MS = 60_000;
const MAX_SHOWN = 300;

interface Command {
  options: CheckOptions;
  resolvers: string[];
  timeout: number;
  json: boolean;
}

/**
 * An address, or address:port with an IPv6 address in brackets. Checked here because Node 22
 * aborts the process, instead of throwing, for a port out of range.
 */
function isResolver(value: string): boolean {
  if (value.includes('%')) return false;
  if (isIP(value) !== 0) return true;
  const match = /^(?:\[([^\]]*)\]|([0-9.]+))(?::([0-9]{1,5}))?$/.exec(value);
  if (match === null) return false;
  const [, v6, v4, port = '53'] = match;
  const address = v6 === undefined ? isIP(v4 ?? '') === 4 : isIPv6(v6);
  return address && Number(port) >= 1 && Number(port) <= 65_535;
}

/** Throws an Error whose message says what is wrong with the arguments. */
function parse(args: string[]): Command {
  const { values } = parseArgs({
    args,
    options: {
      domain: { type: 'string' },
      'dkim-selector': { type: 'string', multiple: true, default: [] },
      'no-dkim': { type: 'boolean', default: false },
      'spf-include': { type: 'string', multiple: true, default: [] },
      'mail-from': { type: 'string' },
      'require-policy': { type: 'string', default: 'quarantine' },
      resolver: { type: 'string', multiple: true, default: [] },
      timeout: { type: 'string', default: '5000' },
      json: { type: 'boolean', default: false },
    },
  });
  const dnsName = (option: string, value: string): string => {
    if (!isDnsName(value)) throw new Error(`--${option} is not a DNS name`);
    return value;
  };

  const { domain, timeout } = values;
  const mailFrom = values['mail-from'];
  const requirePolicy = values['require-policy'];
  const selectors = values['dkim-selector'];
  if (domain === undefined) throw new Error('--domain is required');
  if (requirePolicy !== 'none' && requirePolicy !== 'quarantine' && requirePolicy !== 'reject') {
    throw new Error('--require-policy must be none, quarantine or reject');
  }
  if (values['no-dkim'] && selectors.length > 0) {
    throw new Error('--no-dkim and --dkim-selector exclude each other');
  }
  if (!/^[1-9][0-9]*$/.test(timeout) || Number(timeout) > MAX_TIMEOUT_MS) {
    throw new Error(`--timeout must be from 1 to ${String(MAX_TIMEOUT_MS)} milliseconds`);
  }

  if (!values.resolver.every(isResolver)) throw new Error('--resolver must be ip or ip:port');

  return {
    options: {
      domain: normaliseName(dnsName('domain', domain)),
      dkimSelectors: selectors.map((value) => dnsName('dkim-selector', value)),
      noDkim: values['no-dkim'],
      spfIncludes: values['spf-include'].map((value) => dnsName('spf-include', value)),
      requirePolicy,
      ...(mailFrom === undefined ? {} : { mailFrom: dnsName('mail-from', mailFrom) }),
    },
    resolvers: values.resolver,
    timeout: Number(timeout),
    json: values.json,
  };
}

/** The system's resolvers unless servers are given. CNAMEs are followed by the resolver. */
function dnsLookup(servers: string[], timeout: number): Lookup {
  // One try, so that the timeout is what the option says.
  const resolver = new Resolver({ timeout, tries: 1 });
  if (servers.length > 0) resolver.setServers(servers);
  return async (name) => {
    try {
      const records = await resolver.resolveTxt(name);
      return { status: 'ok', records: records.map((strings) => strings.join('')) };
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : 'unknown error';
      if (code === 'ENODATA') return { status: 'nodata' };
      if (code === 'ENOTFOUND') return { status: 'nxdomain' };
      return { status: 'error', reason: code };
    }
  };
}

/** Text from DNS is printed as data: nothing in it may reach the terminal as a control. */
function printable(text: string): string {
  const escaped = text.replace(/[^\x20-\x7e]/gu, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code > 0xff ? `\\u{${code.toString(16)}}` : `\\x${code.toString(16).padStart(2, '0')}`;
  });
  return escaped.length > MAX_SHOWN ? `${escaped.slice(0, MAX_SHOWN - 3)}...` : escaped;
}

function table(findings: Finding[], summary: Summary): string {
  const rows = findings.map(({ check, name, level, message, record }) => [
    check,
    printable(name),
    level,
    // The record is what has to be changed, so it is shown where something has to be.
    level === 'pass' || record === undefined
      ? printable(message)
      : `${printable(message)}  [record: ${printable(record)}]`,
  ]);
  const all = [['check', 'name', 'level', 'message'], ...rows];
  const widths = [0, 1, 2].map((column) => Math.max(...all.map((row) => row[column]?.length ?? 0)));
  const lines = all.map((row) =>
    row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join('  '),
  );
  const incomplete = summary.incomplete ? ' (result incomplete: a DNS lookup failed)' : '';
  const counts = `pass: ${String(summary.pass)}, warn: ${String(summary.warn)}, fail: ${String(summary.fail)}`;
  return [...lines, `${counts}${incomplete}`].join('\n');
}

async function main(args: string[]): Promise<number> {
  let command: Command;
  let lookup: Lookup;
  try {
    command = parse(args);
    lookup = dnsLookup(command.resolvers, command.timeout);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    console.error(USAGE);
    return 2;
  }

  const findings = await checkMailDns(command.options, lookup);
  const summary = summarise(findings);
  console.log(
    command.json
      ? JSON.stringify({ domain: command.options.domain, findings, summary }, null, 2)
      : table(findings, summary),
  );
  if (summary.incomplete) return 3;
  return summary.fail > 0 ? 1 : 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 3;
}
