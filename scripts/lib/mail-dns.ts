// Checks a sending domain's SPF (RFC 7208), DKIM (RFC 6376, 8301, 8463) and DMARC (RFC 9989,
// with 9990 and 9991 for the reports; they replace RFC 7489) records. DNS answers are untrusted: what is parsed, followed and queried is bounded, and every
// pattern here is linear on the longest record that is read.
import { createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { isIPv6 } from 'node:net';

export const FINDING_CODES = {
  'lookup-failed': 'fail',
  'record-too-long': 'fail',
  'deadline-reached': 'fail',
  'spf-missing': 'fail',
  'spf-multiple-records': 'fail',
  'spf-syntax': 'fail',
  'spf-unknown-mechanism': 'fail',
  'spf-duplicate-modifier': 'fail',
  'spf-too-many-terms': 'fail',
  'spf-all-fail': 'pass',
  'spf-softfail': 'warn',
  'spf-neutral-all': 'fail',
  'spf-pass-all': 'fail',
  'spf-include-matches-all': 'warn',
  'spf-no-all': 'fail',
  'spf-ignored-terms': 'warn',
  'spf-ptr': 'warn',
  'spf-macro-not-evaluated': 'warn',
  'spf-redirect-macro': 'fail',
  'spf-invalid-target': 'fail',
  'spf-target-not-a-name': 'warn',
  'spf-too-many-lookups': 'fail',
  'spf-lookups-within-limit': 'pass',
  'spf-too-many-void-lookups': 'fail',
  'spf-include-loop': 'fail',
  'spf-include-too-deep': 'fail',
  'spf-include-no-record': 'fail',
  'spf-redirect-no-record': 'fail',
  'spf-include-found': 'pass',
  'spf-include-not-authorised': 'fail',
  'spf-include-missing': 'fail',
  'dkim-not-checked': 'fail',
  'dkim-skipped': 'warn',
  'dkim-missing': 'fail',
  'dkim-multiple-records': 'fail',
  'dkim-syntax': 'fail',
  'dkim-duplicate-tag': 'fail',
  'dkim-bad-version': 'fail',
  'dkim-unknown-key-type': 'fail',
  'dkim-service-not-email': 'fail',
  'dkim-hash-not-allowed': 'fail',
  'dkim-key-missing': 'fail',
  'dkim-revoked': 'fail',
  'dkim-invalid-base64': 'fail',
  'dkim-invalid-key': 'fail',
  'dkim-key-too-short': 'fail',
  'dkim-key-weak': 'warn',
  'dkim-key-large': 'warn',
  'dkim-testing': 'warn',
  'dkim-key-ok': 'pass',
  'dmarc-missing': 'fail',
  'dmarc-multiple-records': 'fail',
  'dmarc-duplicate-tag': 'fail',
  'dmarc-syntax': 'warn',
  'dmarc-leading-space': 'warn',
  'dmarc-policy-missing': 'fail',
  'dmarc-policy-invalid': 'fail',
  'dmarc-policy-misplaced': 'warn',
  'dmarc-policy-treated-as-none': 'warn',
  'dmarc-test-mode': 'warn',
  'dmarc-policy-weak': 'fail',
  'dmarc-policy-monitor-only': 'warn',
  'dmarc-policy-ok': 'pass',
  'dmarc-subdomain-policy-invalid': 'fail',
  'dmarc-subdomain-policy-weak': 'fail',
  'dmarc-subdomain-policy-weaker': 'warn',
  'dmarc-subdomain-policy-ignored': 'warn',
  'dmarc-nonexistent-policy-invalid': 'fail',
  'dmarc-nonexistent-policy-weak': 'fail',
  'dmarc-nonexistent-policy-weaker': 'warn',
  'dmarc-pct-removed': 'warn',
  'dmarc-no-aggregate-reports': 'warn',
  'dmarc-report-uri-invalid': 'fail',
  'dmarc-report-uri-not-mailto': 'warn',
  'dmarc-too-many-report-uris': 'warn',
  'dmarc-external-report-not-authorised': 'warn',
} as const;

export type FindingCode = keyof typeof FINDING_CODES;
export type Level = 'pass' | 'warn' | 'fail';
export type Check = 'spf' | 'dkim' | 'dmarc';
export type Policy = 'none' | 'quarantine' | 'reject';

export interface Finding {
  check: Check;
  name: string;
  level: Level;
  code: FindingCode;
  message: string;
  record?: string;
}

/** Each record is one TXT record with its strings already joined (RFC 7208 section 3.3). */
export type LookupResult =
  | { status: 'ok'; records: string[] }
  | { status: 'nodata' }
  | { status: 'nxdomain' }
  | { status: 'error'; reason: string };

export type Lookup = (name: string, type: 'TXT') => Promise<LookupResult>;

export interface CheckOptions {
  domain: string;
  dkimSelectors: readonly string[];
  /** Without selectors, DKIM counts as a failure unless this is set. */
  noDkim?: boolean;
  /** Required of the envelope sender's name: mailFrom when given, otherwise the domain. */
  spfIncludes?: readonly string[];
  mailFrom?: string;
  requirePolicy?: Policy;
  /** After this long no lookup is started or waited for, and the result is unknown. */
  deadlineMs?: number;
}

export interface Summary {
  pass: number;
  warn: number;
  fail: number;
  /** A lookup failed or the deadline was reached, so the result is unknown. */
  incomplete: boolean;
}

const MAX_RECORD = 4096;
const MAX_RECORD_SHOWN = 300;
const MAX_TERMS = 300;
const MAX_DEPTH = 10;
const LOOKUP_LIMIT = 10; // RFC 7208 section 4.6.4
const VOID_LIMIT = 2; // RFC 7208 section 4.6.4
const MAX_FOLLOWED = 20;
const MAX_REPORT_URIS = 10;
const MAX_FAILED_LOOKUPS = 3; // per SPF chain
const DEFAULT_DEADLINE_MS = 30_000;

const SPF_VERSION = /^v=spf1(?: |$)/i;
// RFC 9989 section 4.8: the value "DMARC1" is case-sensitive, the tag name is not.
const DMARC_VERSION = /^[ \t]*[vV][ \t]*=[ \t]*DMARC1[ \t]*(?:;|$)/;
// RFC 9990 section 4: an authorisation, and here a parent's record, has to start with "v".
const DMARC_AT_START = /^[vV][ \t]*=[ \t]*DMARC1[ \t]*(?:;|$)/;
const DMARC_NO_SEMICOLON = /^[ \t]*[vV][ \t]*=[ \t]*DMARC1[ \t]/;

type Report = (
  check: Check,
  code: FindingCode,
  name: string,
  message: string,
  record?: string,
) => void;

/** Returns the TXT records at a name, or undefined after reporting why the answer is unknown. */
type Query = (check: Check, name: string) => Promise<string[] | undefined>;

export const normaliseName = (name: string): string =>
  (name.endsWith('.') ? name.slice(0, -1) : name).toLowerCase();

export function isDnsName(name: string): boolean {
  const bare = name.endsWith('.') ? name.slice(0, -1) : name;
  return (
    bare.length <= 253 && bare.split('.').every((label) => /^[A-Za-z0-9_-]{1,63}$/.test(label))
  );
}

const quote = (text: string): string => `"${text.length > 40 ? `${text.slice(0, 40)}...` : text}"`;

const shown = (record: string): string =>
  record.length > MAX_RECORD_SHOWN ? `${record.slice(0, MAX_RECORD_SHOWN - 3)}...` : record;

const isSpace = (character: string | undefined): boolean =>
  character === ' ' || character === '\t' || character === '\r' || character === '\n';

/** A loop, because an end-anchored pattern for trailing space is quadratic. */
function trimSpace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isSpace(text[start])) start += 1;
  while (end > start && isSpace(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

function tooLong(check: Check, name: string, record: string, report: Report): boolean {
  if (record.length <= MAX_RECORD) return false;
  report(
    check,
    'record-too-long',
    name,
    `the record is longer than ${String(MAX_RECORD)} characters and was not parsed`,
    record,
  );
  return true;
}

// ---------------------------------------------------------------------------------------------
// SPF
// ---------------------------------------------------------------------------------------------

type Qualifier = '+' | '-' | '?' | '~';
type Mechanism = 'all' | 'include' | 'a' | 'mx' | 'ptr' | 'ip4' | 'ip6' | 'exists';

type Term =
  | { kind: 'mechanism'; name: Mechanism; qualifier: Qualifier; target?: string; text: string }
  | { kind: 'modifier'; name: string; target: string; text: string };

type TermError = 'spf-syntax' | 'spf-unknown-mechanism';

const MECHANISMS: readonly string[] = [
  'all',
  'include',
  'a',
  'mx',
  'ptr',
  'ip4',
  'ip6',
  'exists',
] satisfies Mechanism[];

/** RFC 7208 section 7.1, macro-string. The letters c, r and t are allowed in "exp" text only. */
function isMacroString(text: string): boolean {
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code < 0x21 || code > 0x7e) return false;
    if (code !== 0x25) {
      index += 1;
      continue;
    }
    const next = text[index + 1];
    if (next === '%' || next === '_' || next === '-') {
      index += 2;
      continue;
    }
    const end = text.indexOf('}', index + 2);
    if (next !== '{' || end === -1) return false;
    if (!/^[slodiphv][0-9]*r?[.\-+,/_=]*$/i.test(text.slice(index + 2, end))) return false;
    index = end + 1;
  }
  return true;
}

/** RFC 7208 section 7.1, domain-spec: a macro-string that ends in a top label or a macro. */
function isDomainSpec(text: string): boolean {
  if (text === '' || !isMacroString(text)) return false;
  if (text.endsWith('}') || /%[%_-]$/.test(text)) return true;
  const bare = text.endsWith('.') ? text.slice(0, -1) : text;
  const dot = bare.lastIndexOf('.');
  const top = bare.slice(dot + 1);
  return (
    dot !== -1 &&
    /^[A-Za-z0-9-]+$/.test(top) &&
    !top.startsWith('-') &&
    !top.endsWith('-') &&
    !/^[0-9]+$/.test(top)
  );
}

function isNetwork(value: string, family: 4 | 6): boolean {
  const slash = value.indexOf('/');
  const address = slash === -1 ? value : value.slice(0, slash);
  if (slash !== -1) {
    const prefix = value.slice(slash + 1);
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(prefix)) return false;
    if (Number(prefix) > (family === 4 ? 32 : 128)) return false;
  }
  if (family === 6) return !address.includes('%') && isIPv6(address);
  const parts = address.split('.');
  return (
    parts.length === 4 &&
    parts.every((part) => /^(?:0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255)
  );
}

/** RFC 7208 section 5.6, dual-cidr-length. Returns the text before it, or undefined. */
function stripDualCidr(text: string): string | undefined {
  const match = /(?:\/([0-9]{1,3}))?(?:\/\/([0-9]{1,3}))?$/.exec(text);
  const valid = (value: string | undefined, maximum: number): boolean =>
    value === undefined || (String(Number(value)) === value && Number(value) <= maximum);
  if (match === null) return text;
  if (!valid(match[1], 32) || !valid(match[2], 128)) return undefined;
  return text.slice(0, match.index);
}

/** One term of RFC 7208 section 12. */
function parseTerm(text: string): Term | TermError {
  const modifier = /^([A-Za-z][A-Za-z0-9._-]*)=(.*)$/s.exec(text);
  if (modifier !== null) {
    const name = (modifier[1] ?? '').toLowerCase();
    const target = modifier[2] ?? '';
    const known = name === 'redirect' || name === 'exp';
    if (known ? !isDomainSpec(target) : !isMacroString(target)) return 'spf-syntax';
    return { kind: 'modifier', name, target, text };
  }

  const match = /^([+?~-]?)([A-Za-z][A-Za-z0-9._-]*)([:/].*)?$/s.exec(text);
  if (match === null) return 'spf-syntax';
  const qualifier = (match[1] === '' ? '+' : match[1]) as Qualifier;
  const name = (match[2] ?? '').toLowerCase();
  if (!MECHANISMS.includes(name)) return 'spf-unknown-mechanism';
  const mechanism = name as Mechanism;
  const rest = match[3] ?? '';
  const argument = rest.startsWith(':') ? rest.slice(1) : undefined;
  const built = (target?: string): Term => ({
    kind: 'mechanism',
    name: mechanism,
    qualifier,
    text,
    ...(target === undefined ? {} : { target }),
  });

  switch (mechanism) {
    case 'all':
      return rest === '' ? built() : 'spf-syntax';
    case 'include':
    case 'exists':
      return argument !== undefined && isDomainSpec(argument) ? built(argument) : 'spf-syntax';
    case 'ptr':
      if (rest === '') return built();
      return argument !== undefined && isDomainSpec(argument) ? built(argument) : 'spf-syntax';
    case 'ip4':
    case 'ip6':
      return argument !== undefined && isNetwork(argument, mechanism === 'ip4' ? 4 : 6)
        ? built(argument)
        : 'spf-syntax';
    case 'a':
    case 'mx': {
      const before = stripDualCidr(rest);
      if (before === undefined) return 'spf-syntax';
      if (before === '') return built();
      return before.startsWith(':') && isDomainSpec(before.slice(1))
        ? built(before.slice(1))
        : 'spf-syntax';
    }
  }
}

interface SpfState {
  lookups: number;
  voids: number;
  /** Following stopped at MAX_FOLLOWED lookups. */
  stopped: boolean;
  /** Part of the chain was not read, so nothing is claimed about the whole of it. */
  incomplete: boolean;
  /** A term was not counted or not followed, so the number of lookups is not known. */
  inexact: boolean;
  /** Lookups in the chain that had no answer. */
  failed: number;
  /** Names that an include or redirect in the chain points at. */
  reached: Set<string>;
  /** The reached names with a pass at every include on the way. */
  authorised: Set<string>;
}

interface SpfNode {
  name: string;
  record: string;
  /** True for the checked record and what it redirects to: their "all" is the domain's verdict. */
  decides: boolean;
  /** False behind an include that is not a pass: matching here lets no host through. */
  authorises: boolean;
  /** The names from the checked one down to this one. */
  path: readonly string[];
}

function selectSpf(records: string[]): string[] {
  return records.filter((record) => SPF_VERSION.test(record));
}

const NO_SPF_CODE = {
  include: 'spf-include-no-record',
  redirect: 'spf-redirect-no-record',
} as const;

/** What an include that matches every host does to them, when it is not a pass. */
const MATCHES_ALL = {
  '-': ['spf-all-fail', 'fails, as with -all'],
  '~': ['spf-softfail', 'softfails, as with ~all'],
  '?': ['spf-neutral-all', 'is neutral, as with ?all'],
} as const;

function verdict(node: SpfNode, qualifier: Qualifier, report: Report): void {
  const say = (code: FindingCode, message: string): void => {
    report('spf', code, node.name, message, node.record);
  };
  if (qualifier === '+' && node.authorises) {
    say('spf-pass-all', 'the record ends in +all, which lets any host send as the domain');
  } else if (qualifier === '+') {
    // RFC 7208 section 5.2: the include matches every host and gives it the include's result.
    say(
      'spf-include-matches-all',
      'the record ends in +all behind an include that is not a pass, so that include matches every host',
    );
  } else if (!node.decides) {
    return;
  } else if (qualifier === '-') {
    say('spf-all-fail', 'hosts that are not listed fail (-all)');
  } else if (qualifier === '~') {
    say('spf-softfail', 'hosts that are not listed only softfail (~all)');
  } else {
    say('spf-neutral-all', 'the record ends in ?all, which says nothing about other hosts');
  }
}

function parseSpf(node: SpfNode, state: SpfState, report: Report): Term[] | undefined {
  const say = (code: FindingCode, message: string): void => {
    report('spf', code, node.name, message, node.record);
  };
  const texts = node.record
    .slice('v=spf1'.length)
    .split(' ')
    .filter((text) => text !== '');
  if (texts.length > MAX_TERMS) {
    say('spf-too-many-terms', `the record has more than ${String(MAX_TERMS)} terms`);
    return undefined;
  }
  const terms: Term[] = [];
  const modifiers = new Set<string>();
  for (const text of texts) {
    const term = parseTerm(text);
    // What a dropped term would have cost is not counted.
    if (typeof term === 'string') state.inexact = true;
    if (term === 'spf-syntax') {
      say(term, `${quote(text)} is not valid SPF syntax`);
    } else if (term === 'spf-unknown-mechanism') {
      say(term, `${quote(text)} is not an SPF mechanism`);
    } else if (term.kind === 'modifier' && (term.name === 'redirect' || term.name === 'exp')) {
      // RFC 7208 section 6
      if (modifiers.has(term.name)) {
        state.inexact = true;
        say('spf-duplicate-modifier', `"${term.name}" appears more than once`);
      } else {
        modifiers.add(term.name);
        terms.push(term);
      }
    } else {
      terms.push(term);
    }
  }
  return terms;
}

/**
 * Returns the result every host is sure to get from the record, if a term of it matches them all:
 * "all", an include of a record that passes every host, or the same through "redirect".
 */
async function walkSpf(
  node: SpfNode,
  state: SpfState,
  query: Query,
  report: Report,
): Promise<Qualifier | undefined> {
  const say = (code: FindingCode, message: string): void => {
    report('spf', code, node.name, message, node.record);
  };
  const terms = parseSpf(node, state, report);
  if (terms === undefined) {
    state.incomplete = true;
    return undefined;
  }

  /** Counts a term that queries DNS; false once no more of them are followed. */
  const count = (): boolean => {
    if (state.lookups >= MAX_FOLLOWED) {
      state.stopped = true;
      state.incomplete = true;
    } else state.lookups += 1;
    return !state.stopped;
  };
  const macro = (term: Term): boolean => {
    if (term.target?.includes('%{') !== true) return false;
    say(
      'spf-macro-not-evaluated',
      `macros are not evaluated: ${quote(term.text)} was not followed`,
    );
    return true;
  };

  const follow = async (
    kind: 'include' | 'redirect',
    term: Term,
  ): Promise<Qualifier | undefined> => {
    const target = normaliseName(term.target ?? '');
    const passes = term.kind === 'modifier' || term.qualifier === '+';
    const authorises = node.authorises && passes;
    state.reached.add(target);
    if (authorises) state.authorised.add(target);
    if (!count()) return undefined;
    if (term.target?.includes('%{') === true) {
      state.inexact = true;
      // Without the target of the redirect that decides, nothing says how other hosts fare.
      if (kind === 'redirect' && node.decides) {
        say(
          'spf-redirect-macro',
          'the redirect target contains a macro, which this script does not expand: check the record by other means',
        );
      } else macro(term);
      return undefined;
    }
    if (!isDnsName(target)) {
      state.incomplete = true;
      say('spf-invalid-target', `${quote(term.text)} does not name a DNS name`);
      return undefined;
    }
    if (node.path.includes(target)) {
      say('spf-include-loop', `${quote(term.text)} leads back to a record already being evaluated`);
      return undefined;
    }
    if (node.path.length > MAX_DEPTH) {
      state.incomplete = true;
      say('spf-include-too-deep', `the chain is more than ${String(MAX_DEPTH)} records deep`);
      return undefined;
    }
    if (state.failed >= MAX_FAILED_LOOKUPS) {
      state.incomplete = true;
      return undefined;
    }
    const records = await query('spf', target);
    if (records === undefined) {
      state.failed += 1;
      state.incomplete = true;
      return undefined;
    }
    if (records.length === 0) state.voids += 1;
    const [record, ...others] = selectSpf(records);
    if (record === undefined) {
      report('spf', NO_SPF_CODE[kind], target, `the ${kind} target has no SPF record`);
    } else if (others.length > 0) {
      state.incomplete = true;
      report(
        'spf',
        'spf-multiple-records',
        target,
        'the name has more than one SPF record',
        record,
      );
    } else if (tooLong('spf', target, record, report)) {
      state.incomplete = true;
    } else {
      const decides = kind === 'redirect' && node.decides;
      return walkSpf(
        { name: target, record, decides, authorises, path: [...node.path, target] },
        state,
        query,
        report,
      );
    }
    return undefined;
  };

  // RFC 7208 sections 5.1 and 6.1: nothing after "all" is tested, and it disables "redirect".
  const allAt = terms.findIndex((term) => term.kind === 'mechanism' && term.name === 'all');
  const redirect = terms.find((term) => term.kind === 'modifier' && term.name === 'redirect');
  const tested = allAt === -1 ? terms : terms.slice(0, allAt + 1);
  const ignored =
    allAt !== -1 &&
    (redirect !== undefined || terms.slice(allAt + 1).some((term) => term.kind === 'mechanism'));
  if (ignored) say('spf-ignored-terms', 'mechanisms after "all", and any redirect, are ignored');

  // RFC 7208 section 4.8: receivers differ on a target that is not a name.
  const checkName = (term: Term): void => {
    const { target } = term;
    if (target !== undefined && !target.includes('%') && !isDnsName(target)) {
      say(
        'spf-target-not-a-name',
        `${quote(term.text)} does not name a DNS name, which some receivers treat as an error`,
      );
    }
  };

  // Set by the first term that matches every host.
  let everyone: Qualifier | undefined;
  for (const term of tested) {
    if (state.stopped) return everyone;
    if (term.kind !== 'mechanism') continue;
    switch (term.name) {
      case 'all':
        // After an include that matches every host, "all" is never reached.
        if (everyone === undefined) verdict(node, term.qualifier, report);
        everyone ??= term.qualifier;
        break;
      case 'include':
        // RFC 7208 section 5.2: a pass for every host makes the include match every host.
        if ((await follow('include', term)) !== '+' || everyone !== undefined) break;
        everyone = term.qualifier;
        // A pass for every host is reported on the included record.
        if (everyone !== '+' && node.decides) {
          const [code, effect] = MATCHES_ALL[everyone];
          say(code, `every host that reaches ${quote(term.text)} ${effect}`);
        }
        break;
      case 'ptr':
        say('spf-ptr', 'the "ptr" mechanism is slow and unreliable and should not be published');
        count();
        if (!macro(term)) checkName(term);
        break;
      case 'a':
      case 'mx':
      case 'exists':
        count();
        if (!macro(term)) checkName(term);
        break;
      case 'ip4':
      case 'ip6':
        break;
    }
  }

  if (allAt !== -1 || state.stopped) return everyone;
  if (redirect !== undefined) {
    const redirected = await follow('redirect', redirect);
    return everyone ?? redirected;
  }
  if (node.decides && everyone === undefined) {
    say('spf-no-all', 'the record has neither "all" nor "redirect", so other hosts are neutral');
  }
  return everyone;
}

async function checkSpf(
  name: string,
  required: readonly string[],
  query: Query,
  report: Report,
): Promise<void> {
  const records = await query('spf', name);
  if (records === undefined) return;
  const [record, ...others] = selectSpf(records);
  if (record === undefined) {
    report('spf', 'spf-missing', name, 'no TXT record begins with v=spf1');
  } else if (others.length > 0) {
    report('spf', 'spf-multiple-records', name, 'the name has more than one SPF record', record);
    return;
  } else if (tooLong('spf', name, record, report)) {
    return;
  }

  const state: SpfState = {
    lookups: 0,
    voids: 0,
    stopped: false,
    incomplete: false,
    inexact: false,
    failed: 0,
    reached: new Set(),
    authorised: new Set(),
  };
  if (record !== undefined) {
    const root = { name, record, decides: true, authorises: true, path: [name] };
    await walkSpf(root, state, query, report);
    if (state.voids > VOID_LIMIT) {
      report(
        'spf',
        'spf-too-many-void-lookups',
        name,
        `more than ${String(VOID_LIMIT)} lookups in the chain return nothing`,
        record,
      );
    }
    if (state.lookups > LOOKUP_LIMIT) {
      const total = `${state.stopped ? 'more than ' : ''}${String(state.lookups)}`;
      report(
        'spf',
        'spf-too-many-lookups',
        name,
        `the chain needs ${total} DNS lookups and the limit is ${String(LOOKUP_LIMIT)}`,
        record,
      );
    } else if (!state.incomplete && !state.inexact) {
      report(
        'spf',
        'spf-lookups-within-limit',
        name,
        `${String(state.lookups)} of ${String(LOOKUP_LIMIT)} DNS lookups used`,
      );
    }
  }

  for (const include of required.map(normaliseName)) {
    if (state.authorised.has(include)) {
      report('spf', 'spf-include-found', name, `${include} is in the include chain`);
    } else if (state.reached.has(include)) {
      // With part of the chain unread, another path to it may authorise it.
      if (state.incomplete) continue;
      report(
        'spf',
        'spf-include-not-authorised',
        name,
        `${include} is reached only through an include that is not a pass (-, ~ or ?), so its hosts are not authorised by that path`,
      );
    } else if (!state.incomplete) {
      report(
        'spf',
        'spf-include-missing',
        name,
        `${include} is not in the include chain of ${name}`,
      );
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Tag lists (RFC 6376 section 3.2), used by DKIM and DMARC
// ---------------------------------------------------------------------------------------------

interface TagList {
  tags: { name: string; value: string }[];
  /** How many parts are not a tag. */
  malformed: number;
}

function parseTags(record: string): TagList {
  const parts = record.split(';').map(trimSpace);
  // One trailing semicolon is allowed.
  if (parts.length > 1 && parts.at(-1) === '') parts.pop();
  const list: TagList = { tags: [], malformed: 0 };
  for (const part of parts) {
    const equals = part.indexOf('=');
    const name = trimSpace(part.slice(0, Math.max(equals, 0)));
    if (/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
      list.tags.push({ name, value: trimSpace(part.slice(equals + 1)) });
    } else {
      list.malformed += 1;
    }
  }
  return list;
}

function duplicated(names: string[]): string | undefined {
  const seen = new Set<string>();
  return names.find((name) => {
    if (seen.has(name)) return true;
    seen.add(name);
    return false;
  });
}

// ---------------------------------------------------------------------------------------------
// DKIM
// ---------------------------------------------------------------------------------------------

function loadRsa(key: Buffer): KeyObject | undefined {
  // Published keys are SubjectPublicKeyInfo; RFC 6376 section 3.6.1 names RSAPublicKey.
  for (const type of ['spki', 'pkcs1'] as const) {
    try {
      const loaded = createPublicKey({ key, format: 'der', type });
      if (loaded.asymmetricKeyType === 'rsa') return loaded;
    } catch {
      // Not this encoding.
    }
  }
  return undefined;
}

type Say = (code: FindingCode, message: string) => void;

/** The DER that precedes the 32 key bytes in an Ed25519 SubjectPublicKeyInfo (RFC 8410). */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function checkKey(type: string, value: string, say: Say): void {
  const text = value.replace(/[ \t\r\n]+/g, '');
  if (text === '') {
    say('dkim-revoked', 'the key is revoked (p is empty)');
    return;
  }
  const padded = text.endsWith('=');
  if (
    !/^[A-Za-z0-9+/]+={0,2}$/.test(text) ||
    text.length % 4 === 1 ||
    (padded && text.length % 4)
  ) {
    say('dkim-invalid-base64', 'p is not valid base64');
    return;
  }
  const key = Buffer.from(text, 'base64');
  if (type === 'ed25519') {
    // RFC 8463 section 4.2: the raw 32-byte key
    if (key.length === 32) say('dkim-key-ok', 'Ed25519 public key');
    else if (key.length === 44 && key.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) {
      say(
        'dkim-invalid-key',
        'p is a SubjectPublicKeyInfo: publish only the raw 32 bytes of the key',
      );
    } else say('dkim-invalid-key', 'p is not a 32-byte Ed25519 key');
    return;
  }
  const bits = loadRsa(key)?.asymmetricKeyDetails?.modulusLength;
  if (bits === undefined) {
    say('dkim-invalid-key', 'p is not an RSA public key');
  } else if (bits < 1024) {
    // RFC 8301 section 3.2
    say('dkim-key-too-short', `the RSA key has ${String(bits)} bits and 1024 is the minimum`);
  } else if (bits < 2048) {
    say('dkim-key-weak', `the RSA key has ${String(bits)} bits and 2048 is recommended`);
  } else if (bits > 4096) {
    say(
      'dkim-key-large',
      `the RSA key has ${String(bits)} bits and verifiers only have to support up to 4096`,
    );
  } else {
    say('dkim-key-ok', `RSA public key of ${String(bits)} bits`);
  }
}

/** RFC 6376 section 3.6.1. */
function checkDkimRecord(name: string, record: string, report: Report): void {
  const say: Say = (code, message) => {
    report('dkim', code, name, message, record);
  };
  const { tags, malformed } = parseTags(record);
  if (malformed > 0) {
    say('dkim-syntax', 'the record is not a list of tag=value pairs');
    return;
  }
  const repeated = duplicated(tags.map((tag) => tag.name));
  if (repeated !== undefined) {
    say('dkim-duplicate-tag', `the tag ${quote(repeated)} appears more than once`);
    return;
  }
  const values = new Map(tags.map((tag) => [tag.name, tag.value]));
  const list = (tag: string): string[] | undefined =>
    values
      .get(tag)
      ?.split(':')
      .map((item) => trimSpace(item).toLowerCase());

  const version = values.get('v');
  if (version !== undefined && (version !== 'DKIM1' || tags[0]?.name !== 'v')) {
    say('dkim-bad-version', 'v must be the first tag and exactly DKIM1');
    return;
  }
  const type = values.get('k')?.toLowerCase() ?? 'rsa';
  if (type !== 'rsa' && type !== 'ed25519') {
    say('dkim-unknown-key-type', `the key type ${quote(type)} is not rsa or ed25519`);
    return;
  }
  const services = list('s');
  if (services !== undefined && !services.some((item) => item === '*' || item === 'email')) {
    say('dkim-service-not-email', 's does not include email, so the key is not used for mail');
    return;
  }
  // RFC 8301 section 3.1: sha1 is no longer accepted.
  if (list('h')?.includes('sha256') === false) {
    say('dkim-hash-not-allowed', 'h does not allow sha256');
    return;
  }
  const key = values.get('p');
  if (key === undefined) {
    say('dkim-key-missing', 'the record has no p tag');
    return;
  }
  if (list('t')?.includes('y') === true) {
    say('dkim-testing', 'the domain says it is only testing DKIM (t=y)');
  }
  checkKey(type, key, say);
}

async function checkDkim(name: string, query: Query, report: Report): Promise<void> {
  const records = await query('dkim', name);
  if (records === undefined) return;
  const [record, ...others] = records;
  if (record === undefined) {
    report('dkim', 'dkim-missing', name, 'there is no DKIM key record');
  } else if (others.length > 0) {
    report('dkim', 'dkim-multiple-records', name, 'the name has more than one TXT record', record);
  } else if (!tooLong('dkim', name, record, report)) {
    checkDkimRecord(name, record, report);
  }
}

// ---------------------------------------------------------------------------------------------
// DMARC
// ---------------------------------------------------------------------------------------------

const POLICIES = ['none', 'quarantine', 'reject'];

/** Naive: a public suffix of two labels, such as co.uk, is not recognised. */
const organisationalDomain = (name: string): string => name.split('.').slice(-2).join('.');

/** RFC 9989 sections 4.6 and 4.8: the domain reports are mailed to, or why there is none. */
function reportDomain(uri: string): { domain: string } | 'invalid' | 'not-mailto' {
  let address = uri;
  const bang = address.lastIndexOf('!');
  if (bang !== -1 && /^[0-9]+[kmgt]?$/i.test(address.slice(bang + 1))) {
    address = address.slice(0, bang);
  }
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(address)?.[1];
  if (scheme === undefined || /[ \t\r\n!]/.test(address)) return 'invalid';
  if (scheme.toLowerCase() !== 'mailto') return 'not-mailto';
  const [mailbox = ''] = address.slice(scheme.length + 1).split('?');
  let decoded: string;
  try {
    decoded = decodeURIComponent(mailbox);
  } catch {
    return 'invalid';
  }
  const at = decoded.lastIndexOf('@');
  const domain = normaliseName(decoded.slice(at + 1));
  return at > 0 && domain.includes('.') && isDnsName(domain) ? { domain } : 'invalid';
}

async function checkReportAddresses(
  policyDomain: string,
  values: Map<string, string>,
  record: string,
  query: Query,
  report: Report,
): Promise<void> {
  const name = `_dmarc.${policyDomain}`;
  const say: Say = (code, message) => {
    report('dmarc', code, name, message, record);
  };
  const external = new Set<string>();
  for (const tag of ['rua', 'ruf']) {
    const uris = values.get(tag)?.split(',').map(trimSpace) ?? [];
    if (uris.length > MAX_REPORT_URIS) {
      say(
        'dmarc-too-many-report-uris',
        `only the first ${String(MAX_REPORT_URIS)} addresses of ${tag} were checked`,
      );
    }
    for (const uri of uris.slice(0, MAX_REPORT_URIS)) {
      const target = reportDomain(uri);
      if (target === 'invalid') {
        say('dmarc-report-uri-invalid', `${tag}: ${quote(uri)} is not a usable mailto: URI`);
      } else if (target === 'not-mailto') {
        say(
          'dmarc-report-uri-not-mailto',
          `${tag}: ${quote(uri)} is not mailto:, and receivers only have to support mailto:`,
        );
      } else if (organisationalDomain(target.domain) !== organisationalDomain(policyDomain)) {
        external.add(target.domain);
      }
    }
  }

  // RFC 9990 section 4, which RFC 9991 section 5 applies to ruf.
  for (const destination of external) {
    const authorisation = `${policyDomain}._report._dmarc.${destination}`;
    const records = isDnsName(authorisation) ? await query('dmarc', authorisation) : [];
    if (records === undefined) continue;
    if (!records.some((answer) => DMARC_AT_START.test(answer))) {
      const there =
        records.length > 0 ? ': a record exists there but does not start with v=DMARC1' : '';
      report(
        'dmarc',
        'dmarc-external-report-not-authorised',
        authorisation,
        `${destination} has not authorised these reports${there} (organisational domains are compared by their last two labels)`,
      );
    }
  }
}

/** "sp" and "np": the policy tags for subdomains, which are judged alike. */
const SUBDOMAIN_TAGS = {
  sp: {
    invalid: 'dmarc-subdomain-policy-invalid',
    weak: 'dmarc-subdomain-policy-weak',
    weaker: 'dmarc-subdomain-policy-weaker',
  },
  np: {
    invalid: 'dmarc-nonexistent-policy-invalid',
    weak: 'dmarc-nonexistent-policy-weak',
    weaker: 'dmarc-nonexistent-policy-weaker',
  },
} as const;

const rank = (policy: string): number => POLICIES.indexOf(policy);

/** RFC 9989 section 4.7, "t": in test mode a policy is applied one level below. */
const applied = (policy: string, testing: boolean): string =>
  testing ? (POLICIES[Math.max(rank(policy) - 1, 0)] ?? policy) : policy;

/** The parent names of the DNS tree walk, longest first: at most seven (RFC 9989 section 4.10). */
function parentsOf(domain: string): string[] {
  const labels = domain.split('.');
  const longest = Math.min(labels.length - 1, 7);
  return Array.from({ length: longest }, (_, index) => labels.slice(index - longest).join('.'));
}

interface Organisational {
  domain: string;
  /** What says so, to be read in a finding. */
  reason: string;
}

/**
 * The organisational domain of a name whose own record has no "psd" tag (RFC 9989 section 4.10.2),
 * or undefined when a parent could not be asked. It is the name itself when no parent publishes a
 * record.
 */
async function organisationalDomainOf(
  domain: string,
  query: Query,
): Promise<Organisational | undefined> {
  let found: Organisational = { domain, reason: 'no parent domain publishes a record' };
  for (const parent of parentsOf(domain)) {
    const answers = await query('dmarc', `_dmarc.${parent}`);
    if (answers === undefined) return undefined;
    // Several records at one name are all discarded.
    const [record, ...others] = answers.filter((answer) => DMARC_AT_START.test(answer));
    if (record === undefined || others.length > 0 || record.length > MAX_RECORD) continue;
    const psd = parseTags(record)
      .tags.find((tag) => tag.name.toLowerCase() === 'psd')
      ?.value.toLowerCase();
    const publishes = { domain: parent, reason: `${parent} publishes a record of its own` };
    if (psd === 'n') return publishes;
    // The organisational domain is one label below a public suffix.
    if (psd === 'y') {
      const labels = parent.split('.').length + 1;
      const below = domain.split('.').slice(-labels).join('.');
      return { domain: below, reason: `${parent} is a public suffix (psd=y)` };
    }
    found = publishes;
  }
  return found;
}

/** The policy tags p, sp and np of a record (RFC 9989 sections 4.7 and 4.10.1). */
async function checkPolicies(
  domain: string,
  values: Map<string, string>,
  required: Policy,
  query: Query,
  say: Say,
): Promise<void> {
  const value = (tag: string): string | undefined => values.get(tag)?.toLowerCase();
  const policy = value('p');
  const invalid: { code: FindingCode; problem: string }[] = [];
  if (policy === undefined) {
    invalid.push({ code: 'dmarc-policy-missing', problem: 'there is no p tag' });
  } else if (rank(policy) === -1) {
    invalid.push({ code: 'dmarc-policy-invalid', problem: 'p is not none, quarantine or reject' });
  }
  for (const tag of ['sp', 'np'] as const) {
    const declared = value(tag);
    if (declared !== undefined && rank(declared) === -1) {
      const problem = `${tag} is not none, quarantine or reject`;
      invalid.push({ code: SUBDOMAIN_TAGS[tag].invalid, problem });
    }
  }

  // RFC 9989 section 4.10.1: one missing or invalid tag decides what happens to the whole record.
  if (invalid.length > 0) {
    const reportable = (values.get('rua')?.split(',') ?? []).some(
      (uri) => reportDomain(trimSpace(uri)) !== 'invalid',
    );
    for (const { code, problem } of invalid) {
      if (!reportable) {
        say(code, `${problem}, and without a usable rua receivers apply no DMARC at all`);
      } else if (required === 'none') {
        say('dmarc-policy-treated-as-none', `${problem}, so receivers act as p=none`);
      } else {
        say(code, `${problem}, so receivers act as p=none, weaker than the required ${required}`);
      }
    }
    if (reportable && required === 'none') {
      say('dmarc-policy-monitor-only', 'p=none only monitors: failing mail is delivered as usual');
    }
    return;
  }
  if (policy === undefined) return;

  const testing = value('t') === 'y';
  const effective = applied(policy, testing);
  if (testing) {
    say(
      'dmarc-test-mode',
      `the record is in test mode (t=y), so the effective policy is p=${effective}`,
    );
  }
  const declared = testing ? `p=${policy} in test mode applies as ${effective}` : `p=${policy}`;
  if (rank(effective) < rank(required)) {
    say('dmarc-policy-weak', `${declared}, weaker than the required ${required}`);
  } else if (effective === 'none') {
    say('dmarc-policy-monitor-only', 'p=none only monitors: failing mail is delivered as usual');
  } else {
    say('dmarc-policy-ok', `the policy is ${declared}`);
  }

  const others = (['sp', 'np'] as const).flatMap((tag) => {
    const other = value(tag);
    if (other === undefined) return [];
    const lowered = applied(other, testing);
    const text = testing ? `${tag}=${other} in test mode applies as ${lowered}` : `${tag}=${other}`;
    const weak = rank(lowered) < rank(required);
    return [{ tag, text, weak, weaker: rank(lowered) < rank(effective) }];
  });

  // Receivers leave a record's sp and np unused when the organisational domain is above its name
  // (RFC 9989 sections 4.10.1 and 4.10.2). With "psd" the record is taken at its word.
  const psd = value('psd');
  let above: Organisational | undefined;
  let note = '';
  const ask = domain.split('.').length > 2 && psd !== 'n' && psd !== 'y';
  if (ask && others.some((other) => other.weak)) {
    const organisational = await organisationalDomainOf(domain, query);
    if (organisational === undefined) return;
    if (organisational.domain === domain) {
      note = `; ${organisational.reason}, so receivers apply it`;
    } else above = organisational;
  }

  for (const { tag, text, weak, weaker } of others) {
    if (above !== undefined && (weak || weaker)) {
      say(
        'dmarc-subdomain-policy-ignored',
        `${text}, but receivers ignore ${tag} here: ${above.reason}, so the organisational domain is ${above.domain}`,
      );
    } else if (weak) {
      say(SUBDOMAIN_TAGS[tag].weak, `${text}, weaker than the required ${required}${note}`);
    } else if (weaker) {
      say(SUBDOMAIN_TAGS[tag].weaker, `${text}, weaker than p`);
    }
  }
}

async function checkDmarcRecord(
  domain: string,
  record: string,
  required: Policy,
  query: Query,
  report: Report,
): Promise<void> {
  const name = `_dmarc.${domain}`;
  const say: Say = (code, message) => {
    report('dmarc', code, name, message, record);
  };
  if (isSpace(record[0])) {
    say(
      'dmarc-leading-space',
      'the record starts with white space, which the grammar does not allow',
    );
  }
  const list = parseTags(record);
  if (list.malformed > 0) say('dmarc-syntax', 'a part of the record is not a tag and is ignored');
  const tags = list.tags.map((tag) => ({ name: tag.name.toLowerCase(), value: tag.value }));
  const repeated = duplicated(tags.map((tag) => tag.name));
  if (repeated !== undefined) {
    say('dmarc-duplicate-tag', `the tag ${quote(repeated)} appears more than once`);
    return;
  }
  const values = new Map(tags.map((tag) => [tag.name, tag.value]));

  if (values.has('p') && tags[1]?.name !== 'p') {
    say(
      'dmarc-policy-misplaced',
      'p is not the tag right after v: allowed now, but the older standard required it there',
    );
  }
  await checkPolicies(domain, values, required, query, say);

  // RFC 9989 appendices A.6 and C.5.2 removed pct, rf and ri. Only pct ever changed the policy.
  const percent = values.get('pct');
  if (percent !== undefined && percent !== '100') {
    say(
      'dmarc-pct-removed',
      'pct is no longer part of the standard: newer receivers ignore it, older ones may not',
    );
  }

  if (!values.has('rua')) {
    say('dmarc-no-aggregate-reports', 'there is no rua, so no aggregate reports are sent');
  }
  await checkReportAddresses(domain, values, record, query, report);
}

async function checkDmarc(
  domain: string,
  required: Policy,
  query: Query,
  report: Report,
): Promise<void> {
  const name = `_dmarc.${domain}`;
  const records = await query('dmarc', name);
  if (records === undefined) return;
  const [record, ...others] = records.filter((answer) => DMARC_VERSION.test(answer));
  if (record === undefined) {
    const semicolon = records.some((answer) => DMARC_NO_SEMICOLON.test(answer))
      ? '; a record begins with v=DMARC1 but has no semicolon after it'
      : '';
    // RFC 9989 section 4.10.1 would go on to the organisational domain.
    const note =
      domain.split('.').length > 2
        ? '; a record at the organisational domain is not looked up by this script'
        : '';
    report('dmarc', 'dmarc-missing', name, `no TXT record begins with v=DMARC1${semicolon}${note}`);
  } else if (others.length > 0) {
    report('dmarc', 'dmarc-multiple-records', name, 'the name has more than one DMARC record');
  } else if (!tooLong('dmarc', name, record, report)) {
    await checkDmarcRecord(domain, record, required, query, report);
  }
}

// ---------------------------------------------------------------------------------------------

interface Deadline {
  /** On the clock of performance.now(). */
  ends: number;
  ms: number;
}

/** The answer, or undefined once the deadline has passed; no lookup is started after it. */
async function before(
  deadline: Deadline,
  lookup: () => Promise<LookupResult>,
): Promise<LookupResult | undefined> {
  const remaining = deadline.ends - performance.now();
  if (remaining <= 0) return undefined;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<undefined>((done) => {
    timer = setTimeout(() => {
      done(undefined);
    }, remaining);
  });
  try {
    return await Promise.race([lookup(), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** One part of the run: collects its own findings, so that parts can run side by side. */
async function part(
  lookup: Lookup,
  deadline: Deadline,
  run: (query: Query, report: Report) => Promise<void> | void,
): Promise<Finding[]> {
  // Keyed, so that a record evaluated twice does not report twice.
  const findings = new Map<string, Finding>();
  const report: Report = (check, code, name, message, record) => {
    findings.set(JSON.stringify([check, code, name, message]), {
      check,
      name,
      level: FINDING_CODES[code],
      code,
      message,
      ...(record === undefined ? {} : { record: shown(record) }),
    });
  };
  const answers = new Map<string, Promise<LookupResult | undefined>>();
  const query: Query = async (check, name) => {
    const answer = answers.get(name) ?? before(deadline, () => lookup(name, 'TXT'));
    answers.set(name, answer);
    const result = await answer;
    if (result === undefined) {
      report(
        check,
        'deadline-reached',
        name,
        `the deadline of ${String(deadline.ms)} ms was reached before ${name} was answered`,
      );
      return undefined;
    }
    if (result.status === 'ok') return result.records;
    if (result.status !== 'error') return [];
    report(
      check,
      'lookup-failed',
      name,
      `the TXT lookup for ${name} failed (${result.reason}), so the result is unknown`,
    );
    return undefined;
  };
  await run(query, report);
  return [...findings.values()];
}

export async function checkMailDns(options: CheckOptions, lookup: Lookup): Promise<Finding[]> {
  const domain = normaliseName(options.domain);
  // SPF is evaluated for the envelope sender's domain, so the includes are expected there.
  const sender = normaliseName(options.mailFrom ?? domain);
  const spfNames = new Set([domain, sender]);
  const selectors = new Set(options.dkimSelectors.map(normaliseName));

  const ms = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const deadline: Deadline = { ends: performance.now() + ms, ms };

  const parts = [...spfNames].map((name) =>
    part(lookup, deadline, (query, report) =>
      checkSpf(name, name === sender ? (options.spfIncludes ?? []) : [], query, report),
    ),
  );
  for (const selector of selectors) {
    const name = `${selector}._domainkey.${domain}`;
    parts.push(part(lookup, deadline, (query, report) => checkDkim(name, query, report)));
  }
  if (selectors.size === 0) {
    parts.push(
      part(lookup, deadline, (_query, report) => {
        const name = `_domainkey.${domain}`;
        if (options.noDkim === true) {
          report('dkim', 'dkim-skipped', name, 'DKIM was not checked, as asked');
        } else {
          report('dkim', 'dkim-not-checked', name, 'DKIM was not checked: no selector was given');
        }
      }),
    );
  }
  parts.push(
    part(lookup, deadline, (query, report) =>
      checkDmarc(domain, options.requirePolicy ?? 'quarantine', query, report),
    ),
  );
  return (await Promise.all(parts)).flat();
}

export function summarise(findings: readonly Finding[]): Summary {
  const count = (level: Level): number =>
    findings.filter((finding) => finding.level === level).length;
  return {
    pass: count('pass'),
    warn: count('warn'),
    fail: count('fail'),
    incomplete: findings.some(
      (finding) => finding.code === 'lookup-failed' || finding.code === 'deadline-reached',
    ),
  };
}
