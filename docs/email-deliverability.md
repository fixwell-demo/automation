# Sending domain records

## What it does

`scripts/check-mail-dns.ts` reads the SPF, DKIM and DMARC records of a sending domain from DNS
and reports what is missing, broken or weaker than asked. It only makes DNS queries: it sends no
mail and makes no HTTP requests.

No mail provider has been set up for the demo's domain. This document describes the check and a
template for the records, not records that exist.

## The three records

A receiving mail server looks at two sender addresses: the envelope sender, given while the mail
is transferred and used for bounces, and the `From` header the reader sees. The two can be on
different domains.

- **SPF** lists the servers that may send mail for the envelope sender's domain. The receiver
  compares the address of the connecting server with that list.
- **DKIM** is a signature the sending server adds to a mail. The receiver verifies it with the
  public key published in DNS under a selector, a name that the signature points to.
- **DMARC** belongs to the `From` domain. A mail passes when SPF or DKIM passes for a domain that
  aligns with it. The record says what the receiver should do with mail that does not (`none`,
  `quarantine` or `reject`) and where to send reports.

The script checks DMARC against RFC 9989 and RFC 9990 (with RFC 9991 for failure reports), which
replace RFC 7489.

## Records a sending domain needs

The names and values come from the mail provider that sends for the domain. The values below are
placeholders: `sel1` is an invented selector and `_spf.example.net` stands for the name a
provider asks you to include.

| Name                            | Type             | Example value                                                  | Where the real value comes from                                     |
| ------------------------------- | ---------------- | -------------------------------------------------------------- | ------------------------------------------------------------------- |
| `example.com`                   | TXT              | `v=spf1 include:_spf.example.net -all`                         | the provider's SPF include                                          |
| `sel1._domainkey.example.com`   | TXT (or a CNAME) | `v=DKIM1; k=rsa; p=<public key>`                               | the provider's selector and key, or the CNAME target it asks for    |
| `_dmarc.example.com`            | TXT              | `v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@example.com` | your own policy and report mailbox                                  |
| `bounce.example.com` (optional) | TXT              | `v=spf1 include:_spf.example.net -all`                         | the provider, when it uses its own envelope sender name (see below) |

Providers commonly send with an envelope sender on a subdomain, such as `bounce.example.com`.
That name then needs the SPF record that includes the provider, and `--mail-from` checks it. The
script still checks SPF at `--domain` too, so that name needs a record of its own. A domain whose
own name is never used as an envelope sender can publish `v=spf1 -all` there. The provider may ask
for other records at the subdomain; the script checks only the SPF one.

When reports go to another domain, that domain has to authorise them with a TXT record. For
reports about `example.com` sent to an address at `example.org`:

| Name                                     | Type | Value      |
| ---------------------------------------- | ---- | ---------- |
| `example.com._report._dmarc.example.org` | TXT  | `v=DMARC1` |

## Running the check

It needs Node 22.18 or newer. It does not need Docker.

```sh
npm run dns:check -- --domain <name> [options]
```

or `node scripts/check-mail-dns.ts --domain <name> [options]`. Use the second form with `--json`
when another program reads the output, because `npm run` prints its own lines first.

| Option                     | Repeatable | Meaning                                                                                            |
| -------------------------- | ---------- | -------------------------------------------------------------------------------------------------- |
| `--domain <name>`          | no         | the domain to check; required                                                                      |
| `--dkim-selector <s>`      | yes        | check the DKIM key at `<s>._domainkey.<domain>`                                                    |
| `--no-dkim`                | flag       | do not check DKIM; cannot be combined with `--dkim-selector`                                       |
| `--spf-include <domain>`   | yes        | require this name in the `include`/`redirect` chain of the envelope sender's SPF record            |
| `--mail-from <name>`       | no         | a second name whose SPF record is checked, the envelope sender; `--spf-include` then applies to it |
| `--require-policy <value>` | no         | weakest DMARC policy accepted: `none`, `quarantine` (default) or `reject`                          |
| `--resolver <ip[:port]>`   | yes        | DNS server to ask (default: the system's); write an IPv6 address with a port as `[address]:port`   |
| `--timeout <ms>`           | no         | per query, 1 to 60000 (default 5000); each query is tried once                                     |
| `--deadline <ms>`          | no         | for the whole run, 1 to 600000 (default 30000)                                                     |
| `--json`                   | flag       | print JSON instead of the table                                                                    |

Without `--dkim-selector` and without `--no-dkim`, the unchecked DKIM counts as a failure.

Giving `--domain`, `--mail-from`, `--require-policy`, `--timeout` or `--deadline` more than once is
a usage error. So is a value that is not a DNS name (no URL or address; an internationalised name
in its `xn--` form), and a domain too long for the names that are looked up under it.

With several `--resolver` options, a further server is asked when one does not answer. An error
answer such as SERVFAIL is final: the next server is not asked.

Examples:

```sh
npm run dns:check -- --domain example.com --dkim-selector sel1 --spf-include _spf.example.net

npm run dns:check -- --domain example.com --dkim-selector sel1 \
  --mail-from bounce.example.com --spf-include _spf.example.net --require-policy reject

npm run dns:check -- --domain example.com --no-dkim --require-policy none --json
```

### Output

The table has one line per finding and ends with a summary. A `warn` or `fail` line also shows the
record, when the finding has one. An illustration with made-up records:

```text
check  name                         level  message
spf    example.com                  warn   hosts that are not listed only softfail (~all)  [record: v=spf1 include:_spf.example.net ~all]
spf    example.com                  pass   1 of 10 DNS lookups used
spf    example.com                  pass   _spf.example.net is in the include chain
dkim   sel1._domainkey.example.com  pass   RSA public key of 2048 bits
dmarc  _dmarc.example.com           fail   p=none, weaker than the required quarantine  [record: v=DMARC1; p=none; rua=mailto:dmarc-reports@example.com]
pass: 3, warn: 1, fail: 1
```

When a lookup failed, the summary line ends with `(result incomplete: a DNS lookup failed)`. When
the deadline was reached without a failed lookup, it ends with
`(result incomplete: the deadline was reached)`. In JSON, `summary.incomplete` covers both.

`--json` prints one object with `domain`, `findings` and `summary`. Shortened to two findings of
the same run:

```json
{
  "domain": "example.com",
  "findings": [
    {
      "check": "spf",
      "name": "example.com",
      "level": "warn",
      "code": "spf-softfail",
      "message": "hosts that are not listed only softfail (~all)",
      "record": "v=spf1 include:_spf.example.net ~all"
    },
    {
      "check": "spf",
      "name": "example.com",
      "level": "pass",
      "code": "spf-lookups-within-limit",
      "message": "1 of 10 DNS lookups used"
    }
  ],
  "summary": {
    "pass": 3,
    "warn": 1,
    "fail": 1,
    "incomplete": false
  }
}
```

Not every finding has a `record`, and a passing one can have one.

## Exit codes

| Code | Meaning                                                                                                                           |
| ---- | --------------------------------------------------------------------------------------------------------------------------------- |
| 0    | no failure (there may be warnings)                                                                                                |
| 1    | at least one failure                                                                                                              |
| 2    | usage error                                                                                                                       |
| 3    | the result is unknown: a lookup failed (for example a timeout or SERVFAIL), the deadline was reached, or the script itself failed |

A lookup that answers "no such name" or "no data" is not a failed lookup: the record is missing.
3 wins over 1, so an incomplete run exits 3 even when it also has failures. Treat 3 as unknown and
run the check again.

## What is checked

Each finding has a code with a fixed level.

### Any of the three

| Code               | Level | Meaning                                                                  |
| ------------------ | ----- | ------------------------------------------------------------------------ |
| `lookup-failed`    | fail  | a DNS lookup failed, so the result is unknown                            |
| `record-too-long`  | fail  | a record is over 4,096 characters and was not parsed                     |
| `deadline-reached` | fail  | the deadline passed before a name was answered, so the result is unknown |

### SPF

Checked at `--domain` and, when given, at `--mail-from`. The rules follow RFC 7208.

| Code                        | Level | Meaning                                                                                                                                       |
| --------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `spf-missing`               | fail  | no TXT record begins with `v=spf1` (section 4.5)                                                                                              |
| `spf-multiple-records`      | fail  | the name has more than one SPF record (sections 3.2, 4.5)                                                                                     |
| `spf-syntax`                | fail  | a term is not valid SPF syntax (sections 4.6, 12)                                                                                             |
| `spf-unknown-mechanism`     | fail  | a term is not an SPF mechanism; unknown modifiers are ignored (sections 4.6, 5)                                                               |
| `spf-duplicate-modifier`    | fail  | `redirect` or `exp` appears more than once (section 6)                                                                                        |
| `spf-too-many-terms`        | fail  | a record has more than 300 terms and is not evaluated (a limit of this script)                                                                |
| `spf-all-fail`              | pass  | the record ends the evaluation with `-all` (section 5.1)                                                                                      |
| `spf-softfail`              | warn  | it uses `~all` (section 5.1)                                                                                                                  |
| `spf-neutral-all`           | fail  | it uses `?all` (section 5.1)                                                                                                                  |
| `spf-pass-all`              | fail  | `+all` or a bare `all`: it lets any host send; also in an included record when every `include` on the way is a pass (`+`) (sections 5.1, 5.2) |
| `spf-include-matches-all`   | warn  | `+all` behind an `include` that is not a pass: that `include` matches every host, and nothing after it is reached (section 5.2)               |
| `spf-no-all`                | fail  | there is neither `all` nor `redirect` (sections 5.1, 6.1)                                                                                     |
| `spf-ignored-terms`         | warn  | mechanisms after `all`, or a `redirect` beside it, are ignored (sections 5.1, 6.1)                                                            |
| `spf-ptr`                   | warn  | the `ptr` mechanism is used (section 5.5)                                                                                                     |
| `spf-macro-not-evaluated`   | warn  | a term with a macro is counted as a lookup and not followed                                                                                   |
| `spf-invalid-target`        | fail  | an `include` or `redirect` target is not a DNS name that can be queried                                                                       |
| `spf-target-not-a-name`     | warn  | the target of `a`, `mx`, `ptr` or `exists` is not a DNS name; some receivers treat that as an error (section 4.8)                             |
| `spf-lookups-within-limit`  | pass  | the chain needs at most 10 DNS lookups (section 4.6.4)                                                                                        |
| `spf-too-many-lookups`      | fail  | the chain needs more than 10 (section 4.6.4)                                                                                                  |
| `spf-too-many-void-lookups` | fail  | more than 2 `include` or `redirect` lookups return nothing (section 4.6.4)                                                                    |
| `spf-include-loop`          | fail  | an `include` or `redirect` leads back to a record already being evaluated                                                                     |
| `spf-include-too-deep`      | fail  | a chain has more than 10 `include` or `redirect` steps (a limit of this script)                                                               |
| `spf-include-no-record`     | fail  | an `include` target has no SPF record (section 5.2)                                                                                           |
| `spf-redirect-no-record`    | fail  | a `redirect` target has no SPF record (section 6.1)                                                                                           |
| `spf-include-found`         | pass  | a name given with `--spf-include` is in the chain                                                                                             |
| `spf-include-missing`       | fail  | a name given with `--spf-include` is not in the chain                                                                                         |

The verdict on `all` comes from the checked record, or from the record it redirects to. The `all`
of an included record only matters when it is `+all`.

When part of a chain was not read (a failed lookup, the deadline, a limit, or a record that cannot
be evaluated), the script claims nothing about the whole chain: it reports neither
`spf-lookups-within-limit` nor `spf-include-missing`. A macro does not count as such a case, so a
required include that is not found still fails.

### DKIM

Checked at `<selector>._domainkey.<domain>` for each selector. CNAMEs are followed by the
resolver, and the strings of one TXT record are joined. The rules follow RFC 6376, with the key
rules of RFC 8301 and RFC 8463. A record is checked until the first rule that rejects it.

| Code                     | Level | Meaning                                                                                      |
| ------------------------ | ----- | -------------------------------------------------------------------------------------------- |
| `dkim-not-checked`       | fail  | no selector was given                                                                        |
| `dkim-skipped`           | warn  | `--no-dkim` was given                                                                        |
| `dkim-missing`           | fail  | there is no TXT record at the selector                                                       |
| `dkim-multiple-records`  | fail  | there is more than one (RFC 6376 section 3.6.2.2)                                            |
| `dkim-syntax`            | fail  | the record is not a list of `tag=value` pairs (RFC 6376 section 3.2)                         |
| `dkim-duplicate-tag`     | fail  | a tag appears more than once (RFC 6376 section 3.2)                                          |
| `dkim-bad-version`       | fail  | `v` is present and is not the first tag or not exactly `DKIM1` (section 3.6.1)               |
| `dkim-unknown-key-type`  | fail  | `k` is neither `rsa` (the default) nor `ed25519`                                             |
| `dkim-service-not-email` | fail  | `s` lists neither `email` nor `*` (RFC 6376 section 3.6.1)                                   |
| `dkim-hash-not-allowed`  | fail  | `h` does not allow `sha256` (RFC 8301 section 3.1)                                           |
| `dkim-key-missing`       | fail  | there is no `p` tag                                                                          |
| `dkim-revoked`           | fail  | `p` is empty (RFC 6376 section 3.6.1)                                                        |
| `dkim-invalid-base64`    | fail  | `p` is not valid base64                                                                      |
| `dkim-invalid-key`       | fail  | `p` is not a public key of the stated type (Ed25519: the raw 32 bytes, RFC 8463 section 4.2) |
| `dkim-key-too-short`     | fail  | the RSA key is under 1024 bits (RFC 8301 section 3.2)                                        |
| `dkim-key-weak`          | warn  | the RSA key is 1024 to 2047 bits (RFC 8301 section 3.2)                                      |
| `dkim-key-large`         | warn  | the RSA key is over 4096 bits, more than verifiers have to support                           |
| `dkim-testing`           | warn  | `t=y`: the domain says it is testing DKIM                                                    |
| `dkim-key-ok`            | pass  | an RSA key of 2048 to 4096 bits, or an Ed25519 key                                           |

### DMARC

Checked at `_dmarc.<domain>`. A record counts when it begins with `v=DMARC1`. Section numbers are
those of RFC 9989 unless another RFC is named.

| Code                                   | Level | Meaning                                                                                                                      |
| -------------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------- |
| `dmarc-missing`                        | fail  | no TXT record begins with `v=DMARC1` followed by a semicolon or the end (sections 4.7, 4.8)                                  |
| `dmarc-multiple-records`               | fail  | the name has more than one (section 4.10)                                                                                    |
| `dmarc-duplicate-tag`                  | fail  | a tag appears more than once (RFC 6376 section 3.2)                                                                          |
| `dmarc-syntax`                         | warn  | a part of the record is not a tag and is ignored (section 4.8)                                                               |
| `dmarc-leading-space`                  | warn  | the record starts with white space, which the grammar does not allow                                                         |
| `dmarc-policy-missing`                 | fail  | there is no `p` tag, and it matters (see below) (section 4.10.1)                                                             |
| `dmarc-policy-invalid`                 | fail  | `p` is not `none`, `quarantine` or `reject` (section 4.10.1)                                                                 |
| `dmarc-policy-misplaced`               | warn  | `p` is not the tag right after `v`; allowed now, required by the older standard                                              |
| `dmarc-policy-treated-as-none`         | warn  | `p` is missing or a policy tag is invalid, receivers act as `p=none`, and `--require-policy none` allows it (section 4.10.1) |
| `dmarc-test-mode`                      | warn  | `t=y`: the message names the effective `p` (section 4.7)                                                                     |
| `dmarc-policy-weak`                    | fail  | the effective `p` is weaker than `--require-policy`                                                                          |
| `dmarc-policy-monitor-only`            | warn  | the effective policy is `none`, accepted because `--require-policy none` was given                                           |
| `dmarc-policy-ok`                      | pass  | the effective `p` is `quarantine` or `reject` and meets `--require-policy`                                                   |
| `dmarc-subdomain-policy-invalid`       | fail  | `sp` is not `none`, `quarantine` or `reject` (section 4.10.1)                                                                |
| `dmarc-subdomain-policy-weak`          | fail  | the effective `sp` is weaker than `--require-policy`                                                                         |
| `dmarc-subdomain-policy-weaker`        | warn  | `sp` meets `--require-policy` but is weaker than `p`                                                                         |
| `dmarc-subdomain-policy-ignored`       | warn  | a weak or weaker `sp` or `np` on a subdomain's record, where receivers ignore it (section 4.7)                               |
| `dmarc-nonexistent-policy-invalid`     | fail  | `np`, the policy for subdomains that do not exist, is not `none`, `quarantine` or `reject`                                   |
| `dmarc-nonexistent-policy-weak`        | fail  | the effective `np` is weaker than `--require-policy`                                                                         |
| `dmarc-nonexistent-policy-weaker`      | warn  | `np` meets `--require-policy` but is weaker than `p`                                                                         |
| `dmarc-pct-removed`                    | warn  | `pct` is present and not `100`; newer receivers ignore it, older ones may not (appendix A.6)                                 |
| `dmarc-no-aggregate-reports`           | warn  | there is no `rua`                                                                                                            |
| `dmarc-report-uri-invalid`             | fail  | a `rua` or `ruf` address is not a URI, or is a `mailto:` without a usable address                                            |
| `dmarc-report-uri-not-mailto`          | warn  | a report address is a URI of another kind (section 4.7)                                                                      |
| `dmarc-too-many-report-uris`           | warn  | `rua` or `ruf` lists more than 10 addresses; only the first 10 are checked                                                   |
| `dmarc-external-report-not-authorised` | warn  | reports go to another organisational domain that has not authorised them (RFC 9990 section 4, RFC 9991 section 5)            |

How the policy tags are judged:

- **Test mode.** With `t=y`, `p`, `sp` and `np` apply one level lower (`reject` as `quarantine`,
  `quarantine` as `none`), and `--require-policy` is judged against that effective policy.
- **Missing or invalid tags.** When `p` is missing, or `p`, `sp` or `np` is invalid, receivers act
  as `p=none` if the record has a usable `rua`, and otherwise apply no DMARC at all. Without a
  usable `rua` the finding fails whatever is required. With one, it fails unless
  `--require-policy none` was given. No other policy finding is made for such a record.
- **Subdomain records.** On the record of a name with more than two labels, receivers ignore `sp`
  and `np`, so a weak one only warns. With `psd=n` the record declares its name the organisational
  domain, and `sp` and `np` are judged as usual. An invalid value is judged as described above.
- **Removed tags.** `pct`, `rf` and `ri` are not part of the current standard. `pct` other than
  `100` warns; `pct=100`, `rf` and `ri` are passed over silently.

## How strict it is

`--require-policy` sets the weakest effective DMARC policy that passes, for `p`, `sp` and `np`:

| Value                  | effective `none` | effective `quarantine` | effective `reject` |
| ---------------------- | ---------------- | ---------------------- | ------------------ |
| `none`                 | warn             | pass                   | pass               |
| `quarantine` (default) | fail             | pass                   | pass               |
| `reject`               | fail             | fail                   | pass               |

A warning does not change the exit code. It marks something that works but is weaker than it
could be, or that a receiver ignores:

- `~all` asks receivers to treat other hosts with suspicion, not to fail them.
- A 1024-bit RSA key is still accepted by RFC 8301, which recommends 2048.
- `p=none`, when allowed, only monitors: failing mail is delivered as usual.
- A report address that is not `mailto:` is allowed by RFC 9989, but receivers only have to
  support `mailto:`. A record whose only report address is of another kind still passes, so
  check that the reports arrive.

The script has no other strictness options.

## What it does not check

Exit 0 means the published records look right. It does not mean that mail from the domain is
signed, aligned or delivered.

- It reads DNS only and sends no mail. It never sees a signature or a connecting server, and it
  does not check that the sender holds the private key for a published DKIM key.
- Alignment: whether the `From` domain of the mail you send aligns with the SPF and DKIM domains.
  The `adkim` and `aspf` tags, which set how strict alignment is, are not judged; neither is `fo`.
- DKIM: only the selectors you give, and not whether they are the ones the provider signs with.
- SPF macros are not expanded. An `include` with a macro only warns: its lookup is counted and the
  record behind it is not read.
- The addresses behind `a`, `mx`, `ptr` and `exists`. Those terms are counted, but their names are
  not looked up, so their empty answers and the separate limits for `mx` and `ptr` are not
  checked. The text behind `exp` is not fetched.
- How wide the `ip4` and `ip6` ranges are. A record that authorises every address, such as
  `ip4:0.0.0.0/0` or two `/1` networks, passes.
- The DMARC record of the organisational domain: there is no fallback and no DNS tree walk. For a
  subdomain without its own record the script reports `dmarc-missing`, although a receiver would
  look further up.
- Public suffixes. The organisational domain is taken to be the last two labels, and a name with
  more than two labels is treated as a subdomain. Under a suffix such as `co.uk` that is wrong: a
  report address at another organisation under the same suffix is not noticed as external, and the
  record of a domain such as `example.co.uk` is treated as a subdomain's, so a weak `sp` or `np`
  only warns.
- A different report address named in an authorisation record: only its `v=DMARC1` is checked.
- DNS as others see it. The answers are those of one resolver at one moment, without DNSSEC
  validation.
- Reputation, blocklists, BIMI, MTA-STS, TLS reporting, the provider's own domain verification and
  reverse DNS.

## Limits on DNS answers

The answers come from whoever controls the domain, or a domain it includes, so what is read and
followed is bounded:

| What                                                           | Limit                    |
| -------------------------------------------------------------- | ------------------------ |
| Length of a record that is parsed                              | 4,096 characters         |
| Terms in one SPF record                                        | 300                      |
| `include`/`redirect` chain                                     | 10 steps                 |
| DNS-querying SPF terms followed, for one checked name          | 20                       |
| Report addresses checked in each of `rua` and `ruf`            | 10                       |
| Failed lookups after which an SPF chain is followed no further | 3                        |
| Time for the whole run                                         | 30,000 ms (`--deadline`) |

The limit of 10 lookups that receivers apply is reported separately; the script reads on up to 20
so that it can say how far over a record is.

Record text is data. A record is cut to 300 characters, and a term or address quoted inside a
message to 40. The table prints every character outside printable ASCII as an escape such as
`\x1b` and cuts each name, message and record to 300 characters. `--json` writes every character
from DEL (U+007F) up as `\uXXXX` and leaves JSON encoding to escape the control characters below
`0x20`, so its output is printable ASCII and line breaks.

## Tests

- `tests/unit/mail-dns.test.ts`: the rules, against an in-memory lookup.
- `tests/unit/mail-dns-cli.test.ts`: the command line, run as a child process: output, options and
  exit codes.
- `tests/helpers/fake-dns.ts`: the small DNS server on the loopback address that the command line
  tests query.

The tests never query real DNS, and they generate their keys when they run.
