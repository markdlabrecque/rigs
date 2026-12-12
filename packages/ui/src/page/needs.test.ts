import { describe, expect, it } from '@effect/vitest';
import type { PsResponse } from '@crew/api/schemas';
import type { UserMailResponse } from '../api.ts';
import { arrived, needsOf } from './needs.ts';

const inbox = { queued: 0, delivered: 0, claimed: 0, done: 0 };
type State = PsResponse['teams'][number]['seats'][number]['state'];
type Mail = typeof UserMailResponse.Type;

const seatsOf = (team: string | null, states: ReadonlyArray<State>): PsResponse['teams'][number] => ({
  team,
  seats: states.map((state, i) => ({ seat: `${team ?? 'loose'}-${i}`, state, inbox })),
});
const none: Mail = { messages: [] };

describe('needsOf', () => {
  it('counts a blocked seat', () => {
    const ps: PsResponse = { teams: [seatsOf('a', ['blocked'])] };
    expect(needsOf(ps, none)).toEqual([
      { kind: 'seat', key: 'seat:a-0:blocked', seat: 'a-0', team: 'a', state: 'blocked' },
    ]);
  });

  it('counts a blocked teamless seat but not a dead one', () => {
    const ps: PsResponse = { teams: [seatsOf(null, ['blocked', 'dead'])] };
    expect(needsOf(ps, none).map((n) => n.key)).toEqual(['seat:loose-0:blocked']);
  });

  it('counts a dead seat in a running team', () => {
    const ps: PsResponse = { teams: [seatsOf('a', ['dead', 'idle'])] };
    expect(needsOf(ps, none).map((n) => n.key)).toEqual(['seat:a-0:dead']);
  });

  it('ignores dead seats in an all-dead team', () => {
    const ps: PsResponse = { teams: [seatsOf('a', ['dead', 'dead'])] };
    expect(needsOf(ps, none)).toEqual([]);
  });

  it('ignores busy, idle and waking seats', () => {
    const ps: PsResponse = { teams: [seatsOf('a', ['busy', 'idle', 'waking'])] };
    expect(needsOf(ps, none)).toEqual([]);
  });

  it('lists undone mail oldest first, then seats in daemon order', () => {
    const ps: PsResponse = { teams: [seatsOf('a', ['blocked']), seatsOf('b', ['idle', 'blocked'])] };
    const mail: Mail = {
      messages: [
        { id: 9, sender: 'x', body: '', state: 'delivered' },
        { id: 3, sender: 'y', body: '', state: 'queued' },
        { id: 5, sender: 'z', body: '', state: 'done' },
      ],
    };
    expect(needsOf(ps, mail).map((n) => n.key)).toEqual(['mail:3', 'mail:9', 'seat:a-0:blocked', 'seat:b-1:blocked']);
    expect(needsOf(ps, mail)[0]).toEqual({ kind: 'mail', key: 'mail:3', id: 3, sender: 'y' });
  });

  it('gives a seat going blocked to dead a new key', () => {
    const blocked = needsOf({ teams: [seatsOf('a', ['blocked', 'idle'])] }, none);
    const dead = needsOf({ teams: [seatsOf('a', ['dead', 'idle'])] }, none);
    expect(blocked[0]?.key).not.toBe(dead[0]?.key);
  });
});

const need = (id: number) => ({ kind: 'mail' as const, key: `mail:${id}`, id, sender: 's' });

describe('arrived', () => {
  it('returns nothing on the first poll', () => {
    expect(arrived(undefined, [need(1)])).toEqual([]);
  });

  it('skips keys already seen', () => {
    expect(arrived(new Set(['mail:1']), [need(1), need(2)])).toEqual([need(2)]);
  });

  it('reports a key that left and came back', () => {
    const first = new Set(['mail:1']);
    const second = new Set<string>();
    expect(arrived(first, [])).toEqual([]);
    expect(arrived(second, [need(1)])).toEqual([need(1)]);
  });
});
