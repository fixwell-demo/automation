import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { sign, signedHeaders } from '../helpers/signing.ts';

// Not a secret: a repeated character, fixed so that the vector is reproducible.
const key = 'k'.repeat(32);
const rawBody = '{"type":"inquiry.created","note":"café"}';
const timestamp = 1_798_106_400;

const expected = (stamp: number | string, body: string): string =>
  `sha256=${createHmac('sha256', key)
    .update(`${String(stamp)}.${body}`, 'utf8')
    .digest('hex')}`;

describe('sign', () => {
  it('is the HMAC-SHA256 of "<timestamp>.<raw body>" in lowercase hex', () => {
    const signature = sign(key, timestamp, rawBody);

    expect(signature).toBe(expected(timestamp, rawBody));
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
  });

  it('matches a vector computed outside Node', () => {
    // printf '%s' '1766570000.{"a":1}' | openssl dgst -sha256 -hmac 'test-signing-key'
    const expectedDigest = 'c1ffe85ccf4c272442f0874ededb1f5f1390d43094f2fcb469224ff17f48ce66';

    expect(sign('test-signing-key', 1_766_570_000, '{"a":1}')).toBe(`sha256=${expectedDigest}`);
  });

  it('signs a timestamp given as text exactly as written', () => {
    expect(sign(key, String(timestamp), rawBody)).toBe(sign(key, timestamp, rawBody));
    expect(sign(key, ' 1', rawBody)).toBe(expected(' 1', rawBody));
  });

  it('changes with the key, the timestamp and the body', () => {
    const signature = sign(key, timestamp, rawBody);

    expect(sign('j'.repeat(32), timestamp, rawBody)).not.toBe(signature);
    expect(sign(key, timestamp + 1, rawBody)).not.toBe(signature);
    expect(sign(key, timestamp, `${rawBody} `)).not.toBe(signature);
  });
});

describe('signedHeaders', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns the delivery headers for the given values', () => {
    const deliveryId = '0b6f3c1e-8a2d-4f57-9c31-5e7a1d4b2f90';

    expect(
      signedHeaders({ secret: key, event: 'inquiry.created', rawBody, timestamp, deliveryId }),
    ).toEqual({
      'Content-Type': 'application/json',
      'X-Fixwell-Event': 'inquiry.created',
      'X-Fixwell-Delivery': deliveryId,
      'X-Fixwell-Timestamp': String(timestamp),
      'X-Fixwell-Signature': expected(timestamp, rawBody),
    });
  });

  it('defaults to the current unix time in seconds and a new delivery id', () => {
    vi.useFakeTimers({ now: timestamp * 1000 + 999 });
    const options = { secret: key, event: 'inquiry.created', rawBody };

    const first = signedHeaders(options);
    const second = signedHeaders(options);

    expect(first['X-Fixwell-Timestamp']).toBe(String(timestamp));
    expect(first['X-Fixwell-Signature']).toBe(expected(timestamp, rawBody));
    expect(first['X-Fixwell-Delivery']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(second['X-Fixwell-Delivery']).not.toBe(first['X-Fixwell-Delivery']);
  });
});
