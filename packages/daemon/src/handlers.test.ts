import { SqliteClient } from '@effect/sql-sqlite-bun';
import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Stream } from 'effect';
import { BunHttpServer } from '@effect/platform-bun';
import { HttpRouter } from 'effect/http';
import { HttpApiBuilder } from 'effect/http-api';
import { RigsApi } from '@rigs/api/http';
import { Inbox, InboxMigrations } from '@rigs/core';
import type { SeatEvent } from '@rigs/core';

import { SeatFollower } from './events.ts';
import { DOORBELL_LINE, HandlersLive, promptSubmit, sendMessage, startSeat } from './handlers.ts';
import { TerminalHost } from './host/index.ts';
import type { HostError, SeatStatus } from './host/index.ts';
import { hookSettings } from './settings.ts';

const makeFake = (status: string | null, events: ReadonlyArray<SeatEvent> = [], stream?: Stream.Stream<SeatEvent>) => {
  const sent: Array<string> = [];
  const launched: Array<string> = [];
  const host = TerminalHost.of({
    launch: (options) => Effect.sync(() => void launched.push(options.seat)),
    send: (_seat, text) => Effect.sync(() => void sent.push(text)),
    status: (): Effect.Effect<SeatStatus, HostError> => Effect.succeed({ live: true, turn: 1, status, pid: 1 }),
    events: () => stream ?? Stream.fromIterable(events),
    kill: () => Effect.void,
  });
  const layer = SeatFollower.layer.pipe(
    Layer.provideMerge(Layer.succeed(TerminalHost, host)),
    Layer.provideMerge(Inbox.layer),
    Layer.provideMerge(InboxMigrations),
    Layer.provideMerge(SqliteClient.layer({ filename: ':memory:' })),
  );
  return { sent, launched, layer };
};

describe('handlers', () => {
  it.effect('rings an idle seat once with the fixed line, never the body', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a');
      const sent = yield* sendMessage({ from: 'b', to: 'a', body: 'secret body' });
      expect(sent.state).toBe('queued');
      yield* sendMessage({ from: 'b', to: 'a', body: 'second' });
      expect(fake.sent).toEqual([DOORBELL_LINE]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('does not type when hc says the seat is working', () => {
    const fake = makeFake('working');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a');
      yield* sendMessage({ from: 'b', to: 'a', body: 'hi' });
      expect(fake.sent).toEqual([]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect.each(['busy', 'blocked'] as const)('does not type into a %s seat', (state) => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a');
      yield* inbox.seatEvent('a', state === 'busy' ? { _tag: 'TurnStarted' } : { _tag: 'Blocked' });
      yield* sendMessage({ from: 'b', to: 'a', body: 'hi' });
      expect(fake.sent).toEqual([]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('promptSubmit returns the queued mail once', () => {
    const fake = makeFake('working');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a');
      yield* inbox.seatEvent('a', { _tag: 'TurnStarted' });
      yield* sendMessage({ from: 'b', to: 'a', body: 'hello there' });
      const reply = yield* promptSubmit('a');
      expect(JSON.stringify(reply)).toContain('hello there');
      expect(yield* promptSubmit('a')).toEqual({});
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('reports a seat blocked at launch as blocked', () => {
    const fake = makeFake('blocked');
    return Effect.gen(function* () {
      const result = yield* startSeat({ seat: 'a', cwd: '/tmp' });
      expect(result).toEqual({ seat: 'a', state: 'blocked' });
      expect(fake.launched).toEqual(['a']);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('applies followed events to the inbox', () => {
    const fake = makeFake(null, [{ _tag: 'TurnStarted' }]);
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* startSeat({ seat: 'a', cwd: '/tmp' });
      for (let i = 0; i < 50 && (yield* inbox.seatState('a')) !== 'busy'; i += 1) {
        yield* Effect.yieldNow;
      }
      expect(yield* inbox.seatState('a')).toBe('busy');
    }).pipe(Effect.provide(fake.layer));
  });

  it.live('keeps following events after the seats.start request has finished', () => {
    const fake = makeFake(
      null,
      [],
      Stream.fromEffect(Effect.sleep('100 millis').pipe(Effect.as({ _tag: 'TurnStarted' }))),
    );
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      const ApiLive = HttpApiBuilder.layer(RigsApi).pipe(Layer.provide(HandlersLive));
      const follower = yield* SeatFollower;
      const host = yield* TerminalHost;
      const services = Context.make(Inbox, inbox).pipe(
        Context.add(TerminalHost, host),
        Context.add(SeatFollower, follower),
      );
      const web = HttpRouter.toWebHandler(ApiLive.pipe(Layer.provide(BunHttpServer.layerHttpServices)));
      const response = yield* Effect.promise(() =>
        web.handler(
          new Request('http://localhost/seats', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ seat: 'a', cwd: '/tmp' }),
          }),
          services,
        ),
      );
      expect(response.status).toBe(200);
      yield* Effect.sleep('400 millis');
      expect(yield* inbox.seatState('a')).toBe('busy');
      yield* Effect.promise(() => web.dispose());
    }).pipe(Effect.provide(fake.layer));
  });
});

describe('hookSettings', () => {
  it('runs rig-hook for UserPromptSubmit with the socket', () => {
    const settings = hookSettings({ hookBinary: 'rig-hook', socket: '/run/rigs.sock' });
    expect(settings.hooks.UserPromptSubmit[0]?.hooks[0]?.command).toBe(
      "RIGS_SOCKET='/run/rigs.sock' 'rig-hook' prompt-submit",
    );
  });
});
