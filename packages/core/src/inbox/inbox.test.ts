import { SqliteClient } from '@effect/sql-sqlite-bun';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';

import { Inbox } from './inbox.ts';
import type { SeatEvent } from './inbox.ts';
import { InboxMigrations } from './schema.ts';

const TestLayer = Inbox.layer.pipe(
  Layer.provideMerge(InboxMigrations),
  Layer.provideMerge(SqliteClient.layer({ filename: ':memory:' })),
);

const turnStarted: SeatEvent = { _tag: 'TurnStarted' };
const blocked: SeatEvent = { _tag: 'Blocked' };
const turnEnded: SeatEvent = { _tag: 'TurnEnded' };
const finished: SeatEvent = { _tag: 'Finished' };

const prepare = (inbox: Inbox['Service'], state: 'busy' | 'waking' | 'blocked' | 'dead') => {
  switch (state) {
    case 'busy':
      return inbox.seatEvent('a', turnStarted);
    case 'blocked':
      return inbox.seatEvent('a', blocked);
    case 'dead':
      return inbox.seatEvent('a', finished);
    case 'waking':
      return inbox.send('a', 'b', 'first');
  }
};

describe('Inbox', () => {
  it.effect('rings the doorbell for an idle seat and leaves it waking', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a');
      const result = yield* inbox.send('a', 'b', 'hi');
      expect(result.action).toEqual({ _tag: 'RingDoorbell', nextSeatState: 'waking' });
      expect(yield* inbox.seatState('a')).toBe('waking');
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect.each(['busy', 'waking', 'blocked', 'dead'] as const)('holds mail for a %s seat', (state) =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a');
      yield* prepare(inbox, state);
      const result = yield* inbox.send('a', 'b', 'second');
      expect(result.action).toEqual({ _tag: 'Hold', reason: state });
      expect(yield* inbox.seatState('a')).toBe(state);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('fails to send to an unknown seat', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const error = yield* Effect.flip(inbox.send('nobody', 'b', 'hi'));
      expect(error._tag).toBe('SeatNotFound');
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('maps each hc event to a seat state', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a');
      yield* inbox.send('a', 'b', 'hi');
      expect(yield* inbox.seatState('a')).toBe('waking');
      expect(yield* inbox.seatEvent('a', turnStarted)).toBe('busy');
      expect(yield* inbox.seatEvent('a', blocked)).toBe('blocked');
      expect(yield* inbox.seatEvent('a', turnStarted)).toBe('busy');
      expect(yield* inbox.seatEvent('a', turnEnded)).toBe('idle');
      expect(yield* inbox.seatEvent('a', finished)).toBe('dead');
      expect(yield* inbox.seatState('a')).toBe('dead');
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('treats a duplicate turn end as a no-op', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a');
      yield* inbox.seatEvent('a', turnStarted);
      yield* inbox.seatEvent('a', turnEnded);
      yield* inbox.seatEvent('a', turnEnded);
      expect(yield* inbox.seatState('a')).toBe('idle');
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('keeps a waking seat waking on a repeated turn end', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a');
      const rung = yield* inbox.send('a', 'b', 'first');
      expect(rung.action._tag).toBe('RingDoorbell');
      expect(yield* inbox.seatEvent('a', turnEnded)).toBe('waking');
      expect(yield* inbox.seatState('a')).toBe('waking');
      const second = yield* inbox.send('a', 'b', 'second');
      expect(second.action).toEqual({ _tag: 'Hold', reason: 'waking' });
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('promptSubmitted returns waiting mail once and keeps the seat state', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a');
      yield* inbox.send('a', 'b', 'one');
      yield* inbox.send('a', 'c', 'two');
      const first = yield* inbox.promptSubmitted('a');
      expect(first.map((m) => [m.sender, m.body, m.state])).toEqual([
        ['b', 'one', 'delivered'],
        ['c', 'two', 'delivered'],
      ]);
      expect(yield* inbox.seatState('a')).toBe('waking');
      expect(yield* inbox.promptSubmitted('a')).toEqual([]);
      yield* inbox.seatEvent('a', turnStarted);
      yield* inbox.promptSubmitted('a');
      expect(yield* inbox.seatState('a')).toBe('busy');
    }).pipe(Effect.provide(TestLayer)),
  );
});
