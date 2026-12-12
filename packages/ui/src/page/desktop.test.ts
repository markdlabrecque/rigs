import { describe, expect, it } from '@effect/vitest';
import type { UserMailResponse } from '../api.ts';
import { notificationOf, targetOf } from './desktop.ts';

type Mail = typeof UserMailResponse.Type;

describe('notificationOf', () => {
  it('names a blocked seat and tells how to answer it', () => {
    const n = notificationOf({ kind: 'seat', key: 'k', seat: 'a-0', team: 'a', state: 'blocked' }, { messages: [] });
    expect(n.title).toBe('a-0 is blocked');
    expect(n.body).toContain('rig attach a-0');
  });

  it('names a dead seat', () => {
    const n = notificationOf({ kind: 'seat', key: 'k', seat: 'a-0', team: 'a', state: 'dead' }, { messages: [] });
    expect(n.title).toBe('a-0 is dead');
    expect(n.body).toContain('rig up');
  });

  it('uses the sender and the first line of the mail', () => {
    const mail = { messages: [{ id: 7, sender: 'lead', body: 'first\nsecond', state: 'queued' }] } as unknown as Mail;
    expect(notificationOf({ kind: 'mail', key: 'mail:7', id: 7, sender: 'lead' }, mail)).toEqual({
      title: 'Mail from lead',
      body: 'first',
    });
  });
});

describe('targetOf', () => {
  it('points at the mail or the seat', () => {
    expect(targetOf({ kind: 'mail', key: 'k', id: 3, sender: 's' })).toEqual({ kind: 'mail', id: 3 });
    expect(targetOf({ kind: 'seat', key: 'k', seat: 'x', team: null, state: 'dead' })).toEqual({
      kind: 'seat',
      seat: 'x',
    });
  });
});
