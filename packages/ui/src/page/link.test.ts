import { describe, expect, it } from '@effect/vitest';
import { hashOf, parseHash } from './link.ts';

describe('hashOf', () => {
  it('encodes a seat and a mail id', () => {
    expect(hashOf({ kind: 'seat', seat: 'a b/c' })).toBe('#seat=a%20b%2Fc');
    expect(hashOf({ kind: 'mail', id: 12 })).toBe('#mail=12');
  });
});

describe('parseHash', () => {
  it('reverses hashOf', () => {
    expect(parseHash(hashOf({ kind: 'seat', seat: 'a b/c' }))).toEqual({ kind: 'seat', seat: 'a b/c' });
    expect(parseHash(hashOf({ kind: 'mail', id: 7 }))).toEqual({ kind: 'mail', id: 7 });
  });
  it('returns undefined for anything else', () => {
    for (const hash of ['', '#', '#seat=', '#mail=', '#mail=x', '#mail=-1', '#mail=1a', '#other=1', '#seat=%E0%A4%A']) {
      expect(parseHash(hash)).toBeUndefined();
    }
  });
});
