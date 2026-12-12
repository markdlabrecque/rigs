import { Clock, Context, Data, Effect, Layer, Schema } from 'effect';
import { SqlClient, SqlSchema } from 'effect/sql';

import { onMessageArrival } from '../arrival.ts';
import type { ArrivalAction } from '../arrival.ts';
import { MessageRow, SeatRow } from './schema.ts';
import { MessageState, USER_ADDRESS } from '../seat.ts';
import type { SeatRuntime, SeatState } from '../seat.ts';
import type { Account } from '../team-spec.ts';

/** What hc told us about a seat, independent of hc's wire format. */
export const TurnStarted = Schema.TaggedStruct('TurnStarted', {});
export const Blocked = Schema.TaggedStruct('Blocked', {});
export const TurnEnded = Schema.TaggedStruct('TurnEnded', {});
export const Finished = Schema.TaggedStruct('Finished', { exitCode: Schema.NullOr(Schema.Number) });
export const SeatEvent = Schema.Union([TurnStarted, Blocked, TurnEnded, Finished]);
export type SeatEvent = typeof SeatEvent.Type;

export class SeatNotFound extends Data.TaggedError('SeatNotFound')<{ readonly seat: string }> {}

/** The id is unknown, or the message belongs to another seat (the two are not told apart). */
export class MessageNotFound extends Data.TaggedError('MessageNotFound')<{
  readonly seat: string;
  readonly id: number;
}> {}

export class WrongMessageState extends Data.TaggedError('WrongMessageState')<{
  readonly id: number;
  readonly state: MessageState;
  readonly expected: MessageState;
}> {}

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

export interface RequeueResult {
  readonly requeued: number;
  /** `RingDoorbell` when mail was requeued for an idle seat, which is now waking; otherwise undefined or `Hold`. */
  readonly action: ArrivalAction | undefined;
}

export class Inbox extends Context.Service<Inbox>()('crew/core/inbox/Inbox', {
  make: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const findSeat = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: SeatRow,
      execute: (name) =>
        sql`SELECT name, state, updated_at, cwd, runtime, team, account, guidance FROM seats WHERE name = ${name}`,
    });
    const listSeats = SqlSchema.findAll({
      Request: Schema.Void,
      Result: SeatRow,
      execute: () =>
        sql`SELECT name, state, updated_at, cwd, runtime, team, account, guidance FROM seats ORDER BY name`,
    });
    const listTeamSeats = SqlSchema.findAll({
      Request: Schema.String,
      Result: SeatRow,
      execute: (team) =>
        sql`SELECT name, state, updated_at, cwd, runtime, team, account, guidance FROM seats WHERE team = ${team} ORDER BY name`,
    });
    const listTeamMessages = SqlSchema.findAll({
      Request: Schema.String,
      Result: MessageRow,
      execute: (team) => sql`
        SELECT m.id, m.seat, m.sender, m.body, m.state, m.created_at, m.delivered_at
        FROM messages m
        WHERE m.seat IN (SELECT name FROM seats WHERE team = ${team})
          OR m.sender IN (SELECT name FROM seats WHERE team = ${team})
        ORDER BY m.id
      `,
    });
    const countRows = SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ seat: Schema.String, state: MessageState, n: Schema.Number }),
      execute: () => sql`SELECT seat, state, COUNT(*) AS n FROM messages GROUP BY seat, state`,
    });
    const queuedFor = SqlSchema.findAll({
      Request: Schema.String,
      Result: MessageRow,
      execute: (seat) => sql`
        SELECT id, seat, sender, body, state, created_at, delivered_at
        FROM messages WHERE seat = ${seat} AND state = 'queued' ORDER BY id
      `,
    });

    const openMailFor = SqlSchema.findAll({
      Request: Schema.String,
      Result: MessageRow,
      execute: (seat) => sql`
        SELECT id, seat, sender, body, state, created_at, delivered_at
        FROM messages WHERE seat = ${seat} AND state IN ('delivered', 'claimed') ORDER BY id
      `,
    });
    const findMessage = SqlSchema.findOneOption({
      Request: Schema.Struct({ seat: Schema.String, id: Schema.Number }),
      Result: MessageRow,
      execute: (m) => sql`
        SELECT id, seat, sender, body, state, created_at, delivered_at
        FROM messages WHERE id = ${m.id} AND seat = ${m.seat}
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

    const latestSession = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({ stopped: Schema.NullOr(Schema.Number) }),
      execute: (seat) => sql`SELECT stopped FROM sessions WHERE seat = ${seat} ORDER BY id DESC LIMIT 1`,
    });
    const latestSessionWithId = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({ claude_session_id: Schema.String }),
      execute: (seat) => sql`
        SELECT claude_session_id FROM sessions
        WHERE seat = ${seat} AND claude_session_id IS NOT NULL ORDER BY id DESC LIMIT 1
      `,
    });
    const latestSessionWithTranscript = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({ transcript_path: Schema.String }),
      execute: (seat) => sql`
        SELECT transcript_path FROM sessions
        WHERE seat = ${seat} AND transcript_path IS NOT NULL ORDER BY id DESC LIMIT 1
      `,
    });

    const setState = (name: string, state: SeatState, now: number) =>
      sql`UPDATE seats SET state = ${state}, updated_at = ${now} WHERE name = ${name}`;

    /** Adds a seat as busy (just launched, not yet settled), or puts an existing one back to busy. */
    const registerSeat = Effect.fn('Inbox.registerSeat')(function* (
      name: string,
      record: {
        readonly cwd: string;
        readonly runtime: SeatRuntime;
        readonly team?: string | undefined;
        readonly account?: Account | undefined;
        readonly guidance?: string | undefined;
      },
    ) {
      const now = yield* Clock.currentTimeMillis;
      yield* sql`
        INSERT INTO seats (name, state, updated_at, cwd, runtime, team, account, guidance)
        VALUES (${name}, 'busy', ${now}, ${record.cwd}, ${record.runtime}, ${record.team ?? null}, ${record.account ?? null}, ${record.guidance ?? null})
        ON CONFLICT (name) DO UPDATE SET
          state = 'busy', updated_at = excluded.updated_at, cwd = excluded.cwd, runtime = excluded.runtime,
          team = COALESCE(excluded.team, team), account = COALESCE(excluded.account, account),
          guidance = COALESCE(excluded.guidance, guidance)
      `.pipe(sql.withTransaction);
    });

    /** Opens a session row for a Claude process just launched in `terminal`. */
    const openSession = Effect.fn('Inbox.openSession')(function* (seat: string, terminal: string) {
      const now = yield* Clock.currentTimeMillis;
      yield* sql`
        INSERT INTO sessions (seat, terminal, started_at) VALUES (${seat}, ${terminal}, ${now})
      `;
    });

    /** Sets the Claude session id and transcript path on the seat's open session, replacing older ones. Returns whether a row changed. */
    const recordSession = Effect.fn('Inbox.recordSession')(function* (
      seat: string,
      sessionId: string,
      transcriptPath: string,
    ) {
      const changed = yield* sql<{ id: number }>`
        UPDATE sessions SET claude_session_id = ${sessionId}, transcript_path = ${transcriptPath}
        WHERE seat = ${seat} AND ended_at IS NULL
        RETURNING id
      `;
      return changed.length > 0;
    });

    /** Queues a message and decides in the same transaction whether to ring the seat's doorbell. */
    const send = Effect.fn('Inbox.send')(function* (seat: string, sender: string, body: string) {
      const now = yield* Clock.currentTimeMillis;
      return yield* Effect.gen(function* () {
        if (seat === USER_ADDRESS) {
          const toPerson = yield* insertMessage({ seat, sender, body, now });
          const personResult: SendResult = { id: toPerson.id, action: { _tag: 'Hold', reason: 'person' } };
          return personResult;
        }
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
     * Moves the seat's delivered mail that is at least `timeoutMillis` old back to queued, then applies
     * `onMessageArrival` as `send` does. Changes nothing when no mail was stale.
     */
    const requeueStale = Effect.fn('Inbox.requeueStale')(function* (seat: string, timeoutMillis: number) {
      const now = yield* Clock.currentTimeMillis;
      return yield* Effect.gen(function* () {
        const row = yield* findSeat(seat);
        if (row._tag === 'None') {
          return yield* new SeatNotFound({ seat });
        }
        const moved = yield* sql<{ id: number }>`
          UPDATE messages SET state = 'queued', delivered_at = NULL
          WHERE seat = ${seat} AND state = 'delivered' AND delivered_at <= ${now - timeoutMillis}
          RETURNING id
        `;
        if (moved.length === 0) {
          const none: RequeueResult = { requeued: 0, action: undefined };
          return none;
        }
        const action = onMessageArrival(row.value.state);
        if (action._tag === 'RingDoorbell') {
          yield* setState(seat, action.nextSeatState, now);
        }
        const result: RequeueResult = { requeued: moved.length, action };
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

    /** Marks the seat's queued mail delivered and returns its delivered and claimed mail (not done), oldest first. */
    const listMail = Effect.fn('Inbox.listMail')(function* (seat: string) {
      const now = yield* Clock.currentTimeMillis;
      return yield* Effect.gen(function* () {
        yield* sql`
          UPDATE messages SET state = 'delivered', delivered_at = ${now}
          WHERE seat = ${seat} AND state = 'queued'
        `;
        return yield* openMailFor(seat);
      }).pipe(sql.withTransaction);
    });

    const transition = (seat: string, id: number, from: MessageState, to: MessageState) =>
      Effect.gen(function* () {
        const row = yield* findMessage({ seat, id });
        if (row._tag === 'None') {
          return yield* new MessageNotFound({ seat, id });
        }
        if (row.value.state !== from) {
          return yield* new WrongMessageState({ id, state: row.value.state, expected: from });
        }
        yield* sql`UPDATE messages SET state = ${to} WHERE id = ${id} AND seat = ${seat}`;
        return { ...row.value, state: to };
      }).pipe(sql.withTransaction);

    /** Moves one of the seat's delivered messages to claimed. */
    const claim = Effect.fn('Inbox.claim')(function* (seat: string, id: number) {
      return yield* transition(seat, id, 'delivered', 'claimed');
    });

    /** Moves one of the seat's claimed messages to done. */
    const done = Effect.fn('Inbox.done')(function* (seat: string, id: number) {
      return yield* transition(seat, id, 'claimed', 'done');
    });

    /** The seat's current state, if it is registered. */
    const seatState = Effect.fn('Inbox.seatState')(function* (seat: string) {
      const row = yield* findSeat(seat);
      return row._tag === 'None' ? undefined : row.value.state;
    });

    /** One seat's row, if it is registered. */
    const seat = Effect.fn('Inbox.seat')(function* (name: string) {
      const row = yield* findSeat(name);
      return row._tag === 'None' ? undefined : row.value;
    });

    /** Every seat row, oldest name first. */
    const seats = Effect.fn('Inbox.seats')(function* () {
      return yield* listSeats();
    });

    /** The seat rows of one team, by name. */
    const seatsOfTeam = Effect.fn('Inbox.seatsOfTeam')(function* (team: string) {
      return yield* listTeamSeats(team);
    });

    /** Every message to or from a seat of the team, oldest first. Unknown teams give none. */
    const teamMessages = Effect.fn('Inbox.teamMessages')(function* (team: string) {
      return yield* listTeamMessages(team);
    });

    /** Per seat, how many messages are in each state; zero when none. Seats without messages are included. */
    const messageCounts = Effect.fn('Inbox.messageCounts')(function* () {
      const [seatRows, rows] = yield* Effect.all([listSeats(), countRows()]);
      const counts: Record<string, Record<MessageState, number>> = {};
      for (const seat of seatRows) {
        counts[seat.name] = { queued: 0, delivered: 0, claimed: 0, done: 0 };
      }
      for (const row of rows) {
        const entry = (counts[row.seat] ??= { queued: 0, delivered: 0, claimed: 0, done: 0 });
        entry[row.state] = row.n;
      }
      return counts;
    });

    /**
     * Closes the seat's open sessions, marks its latest session stopped (even when a Finished event already
     * ended it, as happens when down kills the terminal first) and marks the seat dead, in one transaction.
     */
    const endSessions = Effect.fn('Inbox.endSessions')(function* (seat: string) {
      const now = yield* Clock.currentTimeMillis;
      return yield* Effect.gen(function* () {
        const row = yield* findSeat(seat);
        if (row._tag === 'None') {
          return yield* new SeatNotFound({ seat });
        }
        yield* sql`UPDATE sessions SET ended_at = ${now}, stopped = 1 WHERE seat = ${seat} AND ended_at IS NULL`;
        yield* sql`UPDATE sessions SET stopped = 1 WHERE id = (SELECT MAX(id) FROM sessions WHERE seat = ${seat})`;
        yield* setState(seat, 'dead', now);
      }).pipe(sql.withTransaction);
    });

    /**
     * The Claude session id to resume for a seat: undefined when its latest session was stopped by `down`,
     * else the id of the most recent session that recorded one (undefined when none did or the seat is unknown).
     */
    const resumeSessionId = Effect.fn('Inbox.resumeSessionId')(function* (seat: string) {
      const latest = yield* latestSession(seat);
      if (latest._tag === 'None' || latest.value.stopped === 1) {
        return undefined;
      }
      const withId = yield* latestSessionWithId(seat);
      return withId._tag === 'None' ? undefined : withId.value.claude_session_id;
    });

    /** The transcript path of the seat's newest session that has one. */
    const latestTranscriptPath = Effect.fn('Inbox.latestTranscriptPath')(function* (seat: string) {
      const row = yield* latestSessionWithTranscript(seat);
      return row._tag === 'None' ? undefined : row.value.transcript_path;
    });

    return {
      latestTranscriptPath,
      resumeSessionId,
      seatsOfTeam,
      teamMessages,
      messageCounts,
      endSessions,
      seats,
      seat,
      registerSeat,
      openSession,
      recordSession,
      send,
      requeueStale,
      seatEvent,
      wakingTimedOut,
      takeMail,
      promptSubmitted,
      listMail,
      claim,
      done,
      seatState,
    };
  }),
}) {
  static readonly layer = Layer.effect(Inbox, Inbox.make);
}
