import { Clock, Context, Data, Effect, Layer, Schema } from 'effect';
import { SqlClient, SqlSchema } from 'effect/sql';

import { onMessageArrival } from '../arrival.ts';
import type { ArrivalAction } from '../arrival.ts';
import { MessageRow, SeatRow } from './schema.ts';
import type { SeatState } from '../seat.ts';

/** What hc told us about a seat, independent of hc's wire format. */
export const TurnStarted = Schema.TaggedStruct('TurnStarted', {});
export const Blocked = Schema.TaggedStruct('Blocked', {});
export const TurnEnded = Schema.TaggedStruct('TurnEnded', {});
export const Finished = Schema.TaggedStruct('Finished', {});
export const SeatEvent = Schema.Union([TurnStarted, Blocked, TurnEnded, Finished]);
export type SeatEvent = typeof SeatEvent.Type;

export class SeatNotFound extends Data.TaggedError('SeatNotFound')<{ readonly seat: string }> {}

const nextState = (event: SeatEvent): SeatState => {
  switch (event._tag) {
    case 'TurnStarted':
      return 'busy';
    case 'Blocked':
      return 'blocked';
    case 'TurnEnded':
      return 'idle';
    case 'Finished':
      return 'dead';
  }
};

export interface SendResult {
  readonly id: number;
  readonly action: ArrivalAction;
}

export class Inbox extends Context.Service<Inbox>()('rigs/core/inbox/Inbox', {
  make: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const findSeat = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: SeatRow,
      execute: (name) => sql`SELECT name, state, updated_at FROM seats WHERE name = ${name}`,
    });
    const queuedFor = SqlSchema.findAll({
      Request: Schema.String,
      Result: MessageRow,
      execute: (seat) => sql`
        SELECT id, seat, sender, body, state, created_at, delivered_at
        FROM messages WHERE seat = ${seat} AND state = 'queued' ORDER BY id
      `,
    });

    const insertMessage = SqlSchema.findOne({
      Request: Schema.Struct({
        seat: Schema.String,
        sender: Schema.String,
        body: Schema.String,
        now: Schema.Number,
      }),
      Result: Schema.Struct({ id: Schema.Number }),
      execute: (m) => sql`
        INSERT INTO messages (seat, sender, body, state, created_at)
        VALUES (${m.seat}, ${m.sender}, ${m.body}, 'queued', ${m.now}) RETURNING id
      `,
    });

    const setState = (name: string, state: SeatState, now: number) =>
      sql`UPDATE seats SET state = ${state}, updated_at = ${now} WHERE name = ${name}`;

    /** Adds a seat as idle, or puts an existing one back to idle. */
    const registerSeat = Effect.fn('Inbox.registerSeat')(function* (name: string) {
      const now = yield* Clock.currentTimeMillis;
      yield* sql`
        INSERT INTO seats (name, state, updated_at) VALUES (${name}, 'idle', ${now})
        ON CONFLICT (name) DO UPDATE SET state = 'idle', updated_at = excluded.updated_at
      `.pipe(sql.withTransaction);
    });

    /** Queues a message and decides in the same transaction whether to ring the seat's doorbell. */
    const send = Effect.fn('Inbox.send')(function* (seat: string, sender: string, body: string) {
      const now = yield* Clock.currentTimeMillis;
      return yield* Effect.gen(function* () {
        const row = yield* findSeat(seat);
        if (row._tag === 'None') {
          return yield* new SeatNotFound({ seat });
        }
        const inserted = yield* insertMessage({ seat, sender, body, now });
        const action = onMessageArrival(row.value.state);
        if (action._tag === 'RingDoorbell') {
          yield* setState(seat, action.nextSeatState, now);
        }
        const result: SendResult = { id: inserted.id, action };
        return result;
      }).pipe(sql.withTransaction);
    });

    /**
     * Applies an hc event to a seat. Repeating an event changes nothing. A turn end while the seat is waking repeats
     * the turn end that preceded the ring and leaves the seat waking (a waking seat that never starts its turn is
     * handled by the waking timeout in phase 1's second slice, not here). Returns the seat's new state.
     */
    const seatEvent = Effect.fn('Inbox.seatEvent')(function* (seat: string, event: SeatEvent) {
      const now = yield* Clock.currentTimeMillis;
      return yield* Effect.gen(function* () {
        const row = yield* findSeat(seat);
        if (row._tag === 'None') {
          return yield* new SeatNotFound({ seat });
        }
        if (event._tag === 'TurnEnded' && row.value.state === 'waking') {
          return row.value.state;
        }
        const next = nextState(event);
        if (row.value.state !== next) {
          yield* setState(seat, next, now);
        }
        return next;
      }).pipe(sql.withTransaction);
    });

    /** Hands over the seat's queued mail and marks it delivered. The seat's state is untouched. */
    const promptSubmitted = Effect.fn('Inbox.promptSubmitted')(function* (seat: string) {
      const now = yield* Clock.currentTimeMillis;
      return yield* Effect.gen(function* () {
        const mail = yield* queuedFor(seat);
        yield* sql`
          UPDATE messages SET state = 'delivered', delivered_at = ${now}
          WHERE seat = ${seat} AND state = 'queued'
        `;
        return mail.map((m) => ({ ...m, state: 'delivered' as const, delivered_at: now }));
      }).pipe(sql.withTransaction);
    });

    /** The seat's current state, if it is registered. */
    const seatState = Effect.fn('Inbox.seatState')(function* (seat: string) {
      const row = yield* findSeat(seat);
      return row._tag === 'None' ? undefined : row.value.state;
    });

    return { registerSeat, send, seatEvent, promptSubmitted, seatState };
  }),
}) {
  static readonly layer = Layer.effect(Inbox, Inbox.make);
}
