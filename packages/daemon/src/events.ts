import { Context, Deferred, Effect, Layer, Queue, Scope, Stream } from 'effect';
import { Inbox } from '@rigs/core';
import type { SeatEvent } from '@rigs/core';

import { TerminalHost } from './host/index.ts';

interface Tagged {
  readonly seat: string;
  readonly event: SeatEvent;
  readonly done?: Deferred.Deferred<void>;
}

/**
 * Follows seats' hc events and applies them through `Inbox.seatEvent`. Every seat's events go through one queue and
 * one consumer fiber, so they are applied one at a time, in the order they arrived.
 */
export class SeatFollower extends Context.Service<SeatFollower>()('rigs/daemon/SeatFollower', {
  make: Effect.gen(function* () {
    const inbox = yield* Inbox;
    const host = yield* TerminalHost;
    const queue = yield* Queue.unbounded<Tagged>();
    // Followers belong to the daemon, not to the request that started the seat.
    const scope = yield* Scope.Scope;

    yield* Stream.fromQueue(queue).pipe(
      Stream.runForEach(({ seat, event, done }) =>
        inbox.seatEvent(seat, event).pipe(
          Effect.asVoid,
          Effect.catch((error) => Effect.logWarning(`could not apply ${event._tag} to ${seat}: ${String(error)}`)),
          Effect.ensuring(done === undefined ? Effect.void : Deferred.succeed(done, undefined)),
        ),
      ),
      Effect.forkScoped,
    );

    /** Starts following a seat's events in the background, for as long as the daemon runs. */
    const follow = (seat: string) =>
      host.events(seat).pipe(
        Stream.runForEach((event) => Queue.offer(queue, { seat, event })),
        Effect.catch((error) => Effect.logWarning(`event stream for ${seat} ended: ${error.message}`)),
        Effect.forkIn(scope),
        Effect.asVoid,
      );

    /** Applies an event through the same queue, so it stays in order with followed events. Waits until applied. */
    const apply = (seat: string, event: SeatEvent) =>
      Effect.gen(function* () {
        const done = yield* Deferred.make<void>();
        yield* Queue.offer(queue, { seat, event, done });
        yield* Deferred.await(done);
      });

    return { follow, apply };
  }),
}) {
  static readonly layer = Layer.effect(SeatFollower, SeatFollower.make);
}
