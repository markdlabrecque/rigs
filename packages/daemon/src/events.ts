import { Context, Deferred, Duration, Effect, Fiber, Layer, Queue, Scope, Stream } from 'effect';
import { Inbox } from '@crew/core';
import type { SeatEvent } from '@crew/core';

import { TerminalHost } from './host/index.ts';

/** The only text the doorbell types. It never carries a message body. */
export const DOORBELL_LINE = '[crew] You have new messages.';

/** hc statuses that mean the seat is waiting for input. */
const READY = new Set(['idle', 'done']);

/** How long a waking seat may go without starting a turn before it is put back to idle. */
export const DEFAULT_WAKING_TIMEOUT: Duration.Input = '30 seconds';

/** How long mail may stay delivered, unclaimed, before it is moved back to queued and the seat rung again. */
export const DEFAULT_REDELIVERY_TIMEOUT: Duration.Input = '10 minutes';

interface Tagged {
  readonly seat: string;
  readonly event: SeatEvent;
  readonly done?: Deferred.Deferred<void>;
}

interface Timeouts {
  readonly wakingTimeout: Duration.Input;
  readonly redeliveryTimeout: Duration.Input;
}

const makeFollower = ({ wakingTimeout, redeliveryTimeout }: Timeouts) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    const host = yield* TerminalHost;
    const queue = yield* Queue.unbounded<Tagged>();
    // Followers belong to the daemon, not to the request that started the seat.
    const scope = yield* Scope.Scope;
    const timers = new Map<string, Fiber.Fiber<void>>();

    /** Puts a seat that is still waking back to idle after the timeout, if its turn never started. */
    const watchWaking = (seat: string) =>
      Effect.gen(function* () {
        const previous = timers.get(seat);
        if (previous !== undefined) {
          timers.delete(seat);
          yield* Fiber.interrupt(previous);
        }
        const timer = yield* Effect.sleep(wakingTimeout).pipe(
          Effect.andThen(inbox.wakingTimedOut(seat)),
          Effect.asVoid,
          Effect.catch((error) => Effect.logWarning(`waking timeout for ${seat} failed: ${String(error)}`)),
          Effect.forkIn(scope),
        );
        timers.set(seat, timer);
      });

    /**
     * Types the doorbell if hc says the seat is waiting for input, and starts the waking timeout. A host failure is
     * logged: the mail is queued anyway.
     */
    const ring = (seat: string) =>
      Effect.gen(function* () {
        yield* watchWaking(seat);
        const status = yield* host.status(seat);
        if (status.live && status.status !== null && READY.has(status.status)) {
          yield* host.send(seat, DOORBELL_LINE);
        }
      }).pipe(Effect.catch((error) => Effect.logWarning(`doorbell for ${seat} failed: ${error.message}`)));

    yield* Stream.fromQueue(queue).pipe(
      Stream.runForEach(({ seat, event, done }) =>
        inbox.seatEvent(seat, event).pipe(
          Effect.flatMap((result) => (result.action?._tag === 'RingDoorbell' ? ring(seat) : Effect.void)),
          Effect.catch((error) => Effect.logWarning(`could not apply ${event._tag} to ${seat}: ${String(error)}`)),
          Effect.ensuring(done === undefined ? Effect.void : Deferred.succeed(done, undefined)),
        ),
      ),
      Effect.forkScoped,
    );

    // Stale delivered mail goes back to queued; the check runs at least once a minute.
    const redeliveryMillis = Duration.toMillis(redeliveryTimeout);
    const requeueAll = Effect.gen(function* () {
      const seats = yield* inbox.seats();
      yield* Effect.forEach(
        seats.filter((row) => row.state !== 'dead'),
        (row) =>
          inbox.requeueStale(row.name, redeliveryMillis).pipe(
            Effect.flatMap((result) => (result.action?._tag === 'RingDoorbell' ? ring(row.name) : Effect.void)),
            Effect.catch((error) => Effect.logWarning(`requeue for ${row.name} failed: ${String(error)}`)),
          ),
        { discard: true },
      );
    });
    yield* Effect.sleep(Duration.min(Duration.fromInputUnsafe(redeliveryTimeout), Duration.minutes(1))).pipe(
      Effect.andThen(requeueAll),
      Effect.catch((error) => Effect.logWarning(`requeue pass failed: ${String(error)}`)),
      Effect.forever,
      Effect.forkIn(scope),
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

    /**
     * Asks hc for the seat's status and applies it: `blocked` is `Blocked`, `idle` or `done` is `TurnEnded`, anything
     * else changes nothing. The follower's subscription may not be live yet, so a turn end can be missed.
     */
    const sync = (seat: string) =>
      Effect.gen(function* () {
        const status = yield* host.status(seat);
        if (status.status === 'blocked') {
          yield* apply(seat, { _tag: 'Blocked' });
        } else if (status.status === 'idle' || status.status === 'done') {
          yield* apply(seat, { _tag: 'TurnEnded' });
        }
      });

    /**
     * Checks every seat that is not dead against the host. A seat whose terminal is gone or no longer live is
     * finished, with the host's exit code if it gave one. A live seat is followed again, and one still busy is synced with
     * the host, since its turn may have ended while the daemon was down. Any
     * other host error is logged and the seat is left as it is.
     */
    const reconcile = Effect.gen(function* () {
      const seats = yield* inbox.seats();
      yield* Effect.forEach(
        seats.filter((row) => row.state !== 'dead'),
        (row) =>
          host.status(row.name).pipe(
            Effect.flatMap((status) =>
              status.live
                ? follow(row.name).pipe(Effect.andThen(row.state === 'busy' ? sync(row.name) : Effect.void))
                : apply(row.name, { _tag: 'Finished', exitCode: status.exitCode }),
            ),
            Effect.catchTag('HostError', (error) =>
              error.kind === 'not_found'
                ? apply(row.name, { _tag: 'Finished', exitCode: null })
                : Effect.logWarning(`could not reconcile ${row.name}: ${error.message}`),
            ),
          ),
        { discard: true },
      );
    });

    return { follow, apply, ring, sync, reconcile };
  });

/**
 * Follows seats' hc events and applies them through `Inbox.seatEvent`. Every seat's events go through one queue and
 * one consumer fiber, so they are applied one at a time, in the order they arrived. A turn end that leaves mail
 * waiting rings the doorbell, and every ring starts a timeout that puts the seat back to idle if no turn starts.
 */
export class SeatFollower extends Context.Service<SeatFollower>()('crew/daemon/SeatFollower', {
  make: makeFollower({ wakingTimeout: DEFAULT_WAKING_TIMEOUT, redeliveryTimeout: DEFAULT_REDELIVERY_TIMEOUT }),
}) {
  static readonly layer = Layer.effect(
    SeatFollower,
    makeFollower({ wakingTimeout: DEFAULT_WAKING_TIMEOUT, redeliveryTimeout: DEFAULT_REDELIVERY_TIMEOUT }),
  );
  /** The follower with chosen waking and redelivery timeouts. */
  static readonly layerWith = (options: Timeouts) => Layer.effect(SeatFollower, makeFollower(options));
}
