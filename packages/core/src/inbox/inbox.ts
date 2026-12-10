import { Clock, Context, Data, Effect, Layer, Schema } from 'effect';
import { SqlClient, SqlSchema } from 'effect/sql';

import { onMessageArrival } from '../arrival.ts';
import type { ArrivalAction } from '../arrival.ts';
import { MessageRow, SeatRow } from './schema.ts';
import type { SeatRuntime, SeatState } from '../seat.ts';

/** What hc told us about a seat, independent of hc's wire format. */
export const TurnStarted = Schema.TaggedStruct('TurnStarted', {});
export const Blocked = Schema.TaggedStruct('Blocked', {});
export const TurnEnded = Schema.TaggedStruct('TurnEnded', {});
export const Finished = Schema.TaggedStruct('Finished', { exitCode: Schema.NullOr(Schema.Number) });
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

/** Most times Stop may block one prompt's turn to hand over mail. */
export const STOP_BLOCK_CAP = 3;

export interface TakeMailRequest {
  readonly kind: 'PostToolUse' | 'Stop';
  readonly promptId: string;
}

export interface SeatEventResult {
  readonly state: SeatState;
  /** `RingDoorbell` when a turn end left mail waiting and the seat is now waking; otherwise undefined. */
  readonly action: ArrivalAction | undefined;
}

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
      execute: (name) => sql`SELECT name, state, updated_at, cwd, runtime FROM seats WHERE name = ${name}`,
    });
    const listSeats = SqlSchema.findAll({
      Request: Schema.Void,
      Result: SeatRow,
      execute: () => sql`SELECT name, state, updated_at, cwd, runtime FROM seats ORDER BY name`,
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
    const registerSeat = Effect.fn('Inbox.registerSeat')(function* (
      name: string,
      record: { readonly cwd: string; readonly runtime: SeatRuntime },
    ) {
      const now = yield* Clock.currentTimeMillis;
      yield* sql`
        INSERT INTO seats (name, state, updated_at, cwd, runtime)
        VALUES (${name}, 'idle', ${now}, ${record.cwd}, ${record.runtime})
        ON CONFLICT (name) DO UPDATE SET
          state = 'idle', updated_at = excluded.updated_at, cwd = excluded.cwd, runtime = excluded.runtime
      `.pipe(sql.withTransaction);
    });

    /** Opens a session row for a Claude process just launched in `terminal`. */
    const openSession = Effect.fn('Inbox.openSession')(function* (seat: string, terminal: string) {
      const now = yield* Clock.currentTimeMillis;
      yield* sql`
        INSERT INTO sessions (seat, terminal, started_at) VALUES (${seat}, ${terminal}, ${now})
      `;
    });

    /** Sets the Claude session id on the seat's open session, replacing an older one. Returns whether a row changed. */
    const recordSessionId = Effect.fn('Inbox.recordSessionId')(function* (seat: string, sessionId: string) {
      const changed = yield* sql<{ id: number }>`
        UPDATE sessions SET claude_session_id = ${sessionId}
        WHERE seat = ${seat} AND ended_at IS NULL
        RETURNING id
      `;
      return changed.length > 0;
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
     * Applies an hc event to a seat. Repeating an event changes nothing. A turn end with mail waiting sets the seat
     * waking and returns `RingDoorbell`; a turn end while the seat is already waking repeats the one that preceded
     * the ring, so it leaves the seat waking and rings nothing.
     */
    const seatEvent = Effect.fn('Inbox.seatEvent')(function* (seat: string, event: SeatEvent) {
      const now = yield* Clock.currentTimeMillis;
      return yield* Effect.gen(function* () {
        const row = yield* findSeat(seat);
        if (row._tag === 'None') {
          return yield* new SeatNotFound({ seat });
        }
        if (event._tag === 'TurnEnded') {
          if (row.value.state === 'waking') {
            const waking: SeatEventResult = { state: 'waking', action: undefined };
            return waking;
          }
          if (row.value.state !== 'dead') {
            const mail = yield* queuedFor(seat);
            if (mail.length > 0) {
              yield* setState(seat, 'waking', now);
              const rung: SeatEventResult = {
                state: 'waking',
                action: { _tag: 'RingDoorbell', nextSeatState: 'waking' },
              };
              return rung;
            }
          }
        }
        if (event._tag === 'Finished') {
          yield* sql`
            UPDATE sessions SET ended_at = ${now}, exit_code = ${event.exitCode}
            WHERE seat = ${seat} AND ended_at IS NULL
          `;
        }
        const next = nextState(event);
        if (row.value.state !== next) {
          yield* setState(seat, next, now);
        }
        const result: SeatEventResult = { state: next, action: undefined };
        return result;
      }).pipe(sql.withTransaction);
    });

    /** Moves a seat that is still waking back to idle. Returns whether it did. */
    const wakingTimedOut = Effect.fn('Inbox.wakingTimedOut')(function* (seat: string) {
      const now = yield* Clock.currentTimeMillis;
      return yield* Effect.gen(function* () {
        const row = yield* findSeat(seat);
        if (row._tag === 'None') {
          return yield* new SeatNotFound({ seat });
        }
        if (row.value.state !== 'waking') {
          return false;
        }
        yield* setState(seat, 'idle', now);
        return true;
      }).pipe(sql.withTransaction);
    });

    /**
     * Hands over queued mail for a PostToolUse or Stop hook and marks it delivered. Never changes the seat's state.
     * Stop refuses (returns nothing, leaves the mail queued) once it has blocked STOP_BLOCK_CAP times for the same
     * prompt; the turn end then rings the doorbell for what is left.
     */
    const takeMail = Effect.fn('Inbox.takeMail')(function* (seat: string, request: TakeMailRequest) {
      const now = yield* Clock.currentTimeMillis;
      return yield* Effect.gen(function* () {
        const mail = yield* queuedFor(seat);
        if (mail.length === 0) {
          return [];
        }
        if (request.kind === 'Stop') {
          const counted = yield* sql<{ blocks: number }>`
            SELECT blocks FROM stop_blocks WHERE seat = ${seat} AND prompt_id = ${request.promptId}
          `;
          const blocks = counted[0]?.blocks ?? 0;
          if (blocks >= STOP_BLOCK_CAP) {
            return [];
          }
          yield* sql`
            INSERT INTO stop_blocks (seat, prompt_id, blocks) VALUES (${seat}, ${request.promptId}, 1)
            ON CONFLICT (seat, prompt_id) DO UPDATE SET blocks = blocks + 1
          `;
        }
        yield* sql`
          UPDATE messages SET state = 'delivered', delivered_at = ${now}
          WHERE seat = ${seat} AND state = 'queued'
        `;
        return mail.map((m) => ({ ...m, state: 'delivered' as const, delivered_at: now }));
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

    /** Every seat row, oldest name first. */
    const seats = Effect.fn('Inbox.seats')(function* () {
      return yield* listSeats();
    });

    return {
      seats,
      registerSeat,
      openSession,
      recordSessionId,
      send,
      seatEvent,
      wakingTimedOut,
      takeMail,
      promptSubmitted,
      seatState,
    };
  }),
}) {
  static readonly layer = Layer.effect(Inbox, Inbox.make);
}
