import { describe, expect, it } from 'vitest';

import { redact } from '../integration/env.ts';

describe('redact', () => {
  // Regex metacharacters, as in a bcrypt hash. Not a real value.
  const value = 'pa$$.*+?^(word)[1]{2}|\\';
  const env = { POSTGRES_PASSWORD: value };

  it('masks a secret of the environment in a message', () => {
    expect(redact(`login with ${value} failed`, env)).toBe('login with *** failed');
  });

  it('masks every occurrence in multi-line output', () => {
    expect(redact(`first ${value}\nsecond\n${value} ${value}`, env)).toBe(
      'first ***\nsecond\n*** ***',
    );
  });

  it('masks the other values it is given', () => {
    expect(redact(`owner: ${value}`, {}, [value])).toBe('owner: ***');
  });

  it('leaves text alone when there is nothing to mask', () => {
    expect(redact('a $ b', { POSTGRES_PASSWORD: '' })).toBe('a $ b');
  });
});
