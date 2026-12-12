import { SqliteClient, SqliteMigrator } from '@effect/sql-sqlite-bun';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { SqlClient } from 'effect/sql';

import { Inbox, STOP_BLOCK_CAP } from './inbox.ts';
import type { SeatEvent } from './inbox.ts';
import { InboxMigrations, inboxMigrationRecord } from './schema.ts';

const TestLayer = Inbox.layer.pipe(
  Layer.provideMerge(InboxMigrations),
  Layer.provideMerge(SqliteClient.layer({ filename: ':memory:' })),
);

const seatRecord = { cwd: '/w', runtime: 'claude-code' } as const;

const turnStarted: SeatEvent = { _tag: 'TurnStarted' };
const blocked: SeatEvent = { _tag: 'Blocked' };
const turnEnded: SeatEvent = { _tag: 'TurnEnded' };
const finished: SeatEvent = { _tag: 'Finished', exitCode: 0 };

/** Registers a seat, which starts busy, and settles it to idle as hc's first idle event does. */
const registerIdle = (inbox: Inbox['Service'], name: string) =>
  inbox.registerSeat(name, seatRecord).pipe(Effect.andThen(inbox.seatEvent(name, turnEnded)));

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

const states = (inbox: Inbox['Service'], seat: string) => inbox.messageCounts().pipe(Effect.map((c) => c[seat]));

describe('Inbox', () => {
  it.effect('accepts mail to user with no seat row and walks it through the states', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const sql = yield* SqlClient.SqlClient;
      const sent = yield* inbox.send('user', 'a', 'hello');
      expect(sent.action).toEqual({ _tag: 'Hold', reason: 'person' });
      expect(yield* sql`SELECT name FROM seats`).toEqual([]);
      const mail = yield* inbox.listMail('user');
      expect(mail.map((m) => [m.id, m.state])).toEqual([[sent.id, 'delivered']]);
      expect((yield* inbox.claim('user', sent.id)).state).toBe('claimed');
      expect((yield* inbox.done('user', sent.id)).state).toBe('done');
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('registers a seat as busy, holds mail, and rings on the first turn end', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a', seatRecord);
      expect(yield* inbox.seatState('a')).toBe('busy');
      const sent = yield* inbox.send('a', 'b', 'hi');
      expect(sent.action).toEqual({ _tag: 'Hold', reason: 'busy' });
      const ended = yield* inbox.seatEvent('a', turnEnded);
      expect(ended.action).toEqual({ _tag: 'RingDoorbell', nextSeatState: 'waking' });
      yield* inbox.registerSeat('a', seatRecord);
      expect(yield* inbox.seatState('a')).toBe('busy');
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('closes the open session when the seat finishes, once', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const sql = yield* SqlClient.SqlClient;
      yield* registerIdle(inbox, 'a');
      yield* inbox.openSession('a', 't7');
      const open = yield* sql`SELECT terminal, ended_at, exit_code FROM sessions WHERE seat = 'a'`;
      expect(open).toEqual([{ terminal: 't7', ended_at: null, exit_code: null }]);
      yield* inbox.seatEvent('a', { _tag: 'Finished', exitCode: 3 });
      const closed = yield* sql<{ ended_at: number; exit_code: number }>`
        SELECT ended_at, exit_code FROM sessions WHERE seat = 'a'
      `;
      expect(closed[0]?.exit_code).toBe(3);
      expect(closed[0]?.ended_at).toBeTypeOf('number');
      yield* inbox.seatEvent('a', { _tag: 'Finished', exitCode: 9 });
      expect(yield* sql`SELECT exit_code FROM sessions WHERE seat = 'a'`).toEqual([{ exit_code: 3 }]);
      expect(yield* inbox.seatState('a')).toBe('dead');
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('records the session id on the open session only', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const sql = yield* SqlClient.SqlClient;
      yield* registerIdle(inbox, 'a');
      expect(yield* inbox.recordSession('a', 'c1', '/t1')).toBe(false);
      yield* inbox.openSession('a', 't7');
      expect(yield* inbox.recordSession('a', 'c1', '/t1')).toBe(true);
      expect(yield* inbox.recordSession('a', 'c2', '/t2')).toBe(true);
      yield* inbox.seatEvent('a', { _tag: 'Finished', exitCode: 0 });
      expect(yield* inbox.recordSession('a', 'c3', '/t3')).toBe(false);
      expect(yield* sql`SELECT claude_session_id FROM sessions`).toEqual([{ claude_session_id: 'c2' }]);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('rings the doorbell for an idle seat and leaves it waking', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle(inbox, 'a');
      const result = yield* inbox.send('a', 'b', 'hi');
      expect(result.action).toEqual({ _tag: 'RingDoorbell', nextSeatState: 'waking' });
      expect(yield* inbox.seatState('a')).toBe('waking');
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect.each(['busy', 'waking', 'blocked', 'dead'] as const)('holds mail for a %s seat', (state) =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle(inbox, 'a');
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
      yield* registerIdle(inbox, 'a');
      yield* inbox.send('a', 'b', 'hi');
      expect(yield* inbox.seatState('a')).toBe('waking');
      expect((yield* inbox.seatEvent('a', turnStarted)).state).toBe('busy');
      expect((yield* inbox.seatEvent('a', blocked)).state).toBe('blocked');
      expect((yield* inbox.seatEvent('a', turnStarted)).state).toBe('busy');
      yield* inbox.promptSubmitted('a');
      expect((yield* inbox.seatEvent('a', turnEnded)).state).toBe('idle');
      expect((yield* inbox.seatEvent('a', finished)).state).toBe('dead');
      expect(yield* inbox.seatState('a')).toBe('dead');
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('treats a duplicate turn end as a no-op', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle(inbox, 'a');
      yield* inbox.seatEvent('a', turnStarted);
      yield* inbox.seatEvent('a', turnEnded);
      yield* inbox.seatEvent('a', turnEnded);
      expect(yield* inbox.seatState('a')).toBe('idle');
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('keeps a waking seat waking on a repeated turn end', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle(inbox, 'a');
      const rung = yield* inbox.send('a', 'b', 'first');
      expect(rung.action._tag).toBe('RingDoorbell');
      expect((yield* inbox.seatEvent('a', turnEnded)).state).toBe('waking');
      expect(yield* inbox.seatState('a')).toBe('waking');
      const second = yield* inbox.send('a', 'b', 'second');
      expect(second.action).toEqual({ _tag: 'Hold', reason: 'waking' });
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('promptSubmitted returns waiting mail once and keeps the seat state', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle(inbox, 'a');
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

  it.effect('rings the doorbell once on a turn end with mail waiting', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle(inbox, 'a');
      yield* inbox.seatEvent('a', turnStarted);
      yield* inbox.send('a', 'b', 'hi');
      const ended = yield* inbox.seatEvent('a', turnEnded);
      expect(ended.action).toEqual({ _tag: 'RingDoorbell', nextSeatState: 'waking' });
      expect(yield* inbox.seatState('a')).toBe('waking');
      expect((yield* inbox.seatEvent('a', turnEnded)).action).toBeUndefined();
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('takeMail delivers without changing state', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle(inbox, 'a');
      yield* inbox.seatEvent('a', turnStarted);
      yield* inbox.send('a', 'b', 'one');
      const got = yield* inbox.takeMail('a', { kind: 'PostToolUse', promptId: 'p' });
      expect(got.map((m) => m.body)).toEqual(['one']);
      expect(yield* inbox.seatState('a')).toBe('busy');
      expect(yield* inbox.takeMail('a', { kind: 'PostToolUse', promptId: 'p' })).toEqual([]);
      expect((yield* inbox.seatEvent('a', turnEnded)).action).toBeUndefined();
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('Stop stops blocking past the cap for the same prompt', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle(inbox, 'a');
      yield* inbox.seatEvent('a', turnStarted);
      for (let i = 0; i < STOP_BLOCK_CAP; i++) {
        yield* inbox.send('a', 'b', `m${i}`);
        expect(yield* inbox.takeMail('a', { kind: 'Stop', promptId: 'p' })).toHaveLength(1);
      }
      yield* inbox.send('a', 'b', 'late');
      expect(yield* inbox.takeMail('a', { kind: 'Stop', promptId: 'p' })).toEqual([]);
      expect(yield* inbox.takeMail('a', { kind: 'Stop', promptId: 'q' })).toHaveLength(1);
      yield* inbox.send('a', 'b', 'later');
      expect((yield* inbox.seatEvent('a', turnEnded)).action?._tag).toBe('RingDoorbell');
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('wakingTimedOut only moves a waking seat to idle', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle(inbox, 'a');
      expect(yield* inbox.wakingTimedOut('a')).toBe(false);
      yield* inbox.send('a', 'b', 'hi');
      expect(yield* inbox.wakingTimedOut('a')).toBe(true);
      expect(yield* inbox.seatState('a')).toBe('idle');
      yield* inbox.seatEvent('a', turnStarted);
      expect(yield* inbox.wakingTimedOut('a')).toBe(false);
      expect(yield* inbox.seatState('a')).toBe('busy');
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('stores cwd and runtime, and updates them when a seat registers again', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const sql = yield* SqlClient.SqlClient;
      yield* registerIdle(inbox, 'a');
      yield* inbox.registerSeat('a', { cwd: '/other', runtime: 'claude-code' });
      expect(yield* sql`SELECT cwd, runtime FROM seats WHERE name = 'a'`).toEqual([
        { cwd: '/other', runtime: 'claude-code' },
      ]);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('migrates a database at 0004 and keeps its seats', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const {
        '0005_seat_team': _team,
        '0006_seat_guidance': _guidance,
        '0007_session_stopped': _stopped,
        '0008_session_transcript_path': _transcript,
        ...upTo4
      } = inboxMigrationRecord;
      yield* SqliteMigrator.run({ loader: SqliteMigrator.fromRecord(upTo4) });
      yield* sql`INSERT INTO seats (name, state, updated_at, cwd, runtime) VALUES ('old', 'idle', 5, '/w', 'claude-code')`;
      yield* SqliteMigrator.run({ loader: SqliteMigrator.fromRecord(inboxMigrationRecord) });
      const inbox = yield* Inbox;
      expect(yield* inbox.seats()).toEqual([
        {
          name: 'old',
          state: 'idle',
          updated_at: 5,
          cwd: '/w',
          runtime: 'claude-code',
          team: null,
          account: null,
          guidance: null,
        },
      ]);
    }).pipe(Effect.provide(Inbox.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ':memory:' }))))),
  );

  it.effect('lists the messages to or from a team, oldest first', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a', { ...seatRecord, team: 't1' });
      yield* inbox.registerSeat('b', { ...seatRecord, team: 't1' });
      yield* inbox.registerSeat('c', { ...seatRecord, team: 't2' });
      yield* inbox.registerSeat('d', { ...seatRecord, team: 't2' });
      yield* inbox.send('a', 'user', 'm1');
      yield* inbox.send('c', 'd', 'other team');
      yield* inbox.send('c', 'a', 'from t1 to t2');
      yield* inbox.send('b', 'c', 'm3');
      const rows = yield* inbox.teamMessages('t1');
      expect(rows.map((r) => [r.seat, r.sender, r.body])).toEqual([
        ['a', 'user', 'm1'],
        ['c', 'a', 'from t1 to t2'],
        ['b', 'c', 'm3'],
      ]);
      expect(rows.map((r) => r.id)).toEqual(rows.map((r) => r.id).toSorted((x, y) => x - y));
      expect((yield* inbox.teamMessages('t2')).map((r) => r.body)).toEqual(['other team', 'from t1 to t2', 'm3']);
      expect(yield* inbox.teamMessages('none')).toEqual([]);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('stores team and account and lists a team', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a', { ...seatRecord, team: 't1', account: 'work' });
      yield* inbox.registerSeat('b', { ...seatRecord, team: 't1' });
      yield* inbox.registerSeat('c', { ...seatRecord, team: 't2' });
      yield* inbox.registerSeat('d', seatRecord);
      yield* inbox.registerSeat('a', { ...seatRecord, team: 't1' });
      const rows = yield* inbox.seatsOfTeam('t1');
      expect(rows.map((r) => [r.name, r.team, r.account])).toEqual([
        ['a', 't1', 'work'],
        ['b', 't1', null],
      ]);
      expect(yield* inbox.seatsOfTeam('none')).toEqual([]);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('counts messages per seat and state, zero when none', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const sql = yield* SqlClient.SqlClient;
      yield* registerIdle(inbox, 'a');
      yield* inbox.registerSeat('b', seatRecord);
      yield* inbox.send('a', 'x', '1');
      yield* inbox.send('a', 'x', '2');
      yield* sql`UPDATE messages SET state = 'done' WHERE id = 1`;
      expect(yield* inbox.messageCounts()).toEqual({
        a: { queued: 1, delivered: 0, claimed: 0, done: 1 },
        b: { queued: 0, delivered: 0, claimed: 0, done: 0 },
      });
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('ends sessions: closes open rows and marks the seat dead', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const sql = yield* SqlClient.SqlClient;
      yield* registerIdle(inbox, 'a');
      yield* inbox.openSession('a', 't1');
      yield* inbox.endSessions('a');
      const rows = yield* sql<{ ended_at: number | null }>`SELECT ended_at FROM sessions WHERE seat = 'a'`;
      expect(rows[0]?.ended_at).toBeTypeOf('number');
      expect(yield* inbox.seatState('a')).toBe('dead');
      const missing = yield* Effect.flip(inbox.endSessions('zz'));
      expect(missing._tag).toBe('SeatNotFound');
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('migrates a database at 0006 and adds the stopped column', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const {
        '0007_session_stopped': _stopped,
        '0008_session_transcript_path': _transcript,
        ...upTo6
      } = inboxMigrationRecord;
      yield* SqliteMigrator.run({ loader: SqliteMigrator.fromRecord(upTo6) });
      yield* sql`INSERT INTO seats (name, state, updated_at) VALUES ('old', 'idle', 5)`;
      yield* sql`INSERT INTO sessions (seat, claude_session_id, terminal, started_at) VALUES ('old', 'c1', 't', 1)`;
      yield* SqliteMigrator.run({ loader: SqliteMigrator.fromRecord(inboxMigrationRecord) });
      expect(yield* sql`SELECT claude_session_id, stopped FROM sessions`).toEqual([
        { claude_session_id: 'c1', stopped: null },
      ]);
      const inbox = yield* Inbox;
      expect(yield* inbox.resumeSessionId('old')).toBe('c1');
    }).pipe(Effect.provide(Inbox.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ':memory:' }))))),
  );

  it.effect('migrates a database at 0007 and adds the transcript_path column', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { '0008_session_transcript_path': _transcript, ...upTo7 } = inboxMigrationRecord;
      yield* SqliteMigrator.run({ loader: SqliteMigrator.fromRecord(upTo7) });
      yield* sql`INSERT INTO seats (name, state, updated_at) VALUES ('old', 'idle', 5)`;
      yield* sql`INSERT INTO sessions (seat, claude_session_id, terminal, started_at) VALUES ('old', 'c1', 't', 1)`;
      yield* SqliteMigrator.run({ loader: SqliteMigrator.fromRecord(inboxMigrationRecord) });
      expect(yield* sql`SELECT claude_session_id, transcript_path FROM sessions`).toEqual([
        { claude_session_id: 'c1', transcript_path: null },
      ]);
      const inbox = yield* Inbox;
      expect(yield* inbox.latestTranscriptPath('old')).toBeUndefined();
    }).pipe(Effect.provide(Inbox.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ':memory:' }))))),
  );

  describe('resumeSessionId', () => {
    it.effect('returns the id after a crash, undefined when the crashed session has none', () =>
      Effect.gen(function* () {
        const inbox = yield* Inbox;
        yield* registerIdle(inbox, 'a');
        yield* inbox.openSession('a', 't1');
        yield* inbox.recordSession('a', 'c1', '/t1');
        yield* inbox.seatEvent('a', finished);
        expect(yield* inbox.resumeSessionId('a')).toBe('c1');
        yield* registerIdle(inbox, 'b');
        yield* inbox.openSession('b', 't2');
        yield* inbox.seatEvent('b', finished);
        expect(yield* inbox.resumeSessionId('b')).toBeUndefined();
      }).pipe(Effect.provide(TestLayer)),
    );

    it.effect('falls back to an older session id when the latest has none', () =>
      Effect.gen(function* () {
        const inbox = yield* Inbox;
        const sql = yield* SqlClient.SqlClient;
        yield* registerIdle(inbox, 'a');
        yield* inbox.openSession('a', 't1');
        yield* inbox.recordSession('a', 'c1', '/t1');
        yield* sql`UPDATE sessions SET ended_at = 2 WHERE seat = 'a'`;
        yield* inbox.openSession('a', 't2');
        expect(yield* inbox.resumeSessionId('a')).toBe('c1');
      }).pipe(Effect.provide(TestLayer)),
    );

    it.effect('is undefined after down, and for an unknown seat', () =>
      Effect.gen(function* () {
        const inbox = yield* Inbox;
        const sql = yield* SqlClient.SqlClient;
        yield* registerIdle(inbox, 'a');
        yield* inbox.openSession('a', 't1');
        yield* inbox.recordSession('a', 'c1', '/t1');
        yield* inbox.endSessions('a');
        expect(yield* inbox.resumeSessionId('a')).toBeUndefined();
        expect(yield* sql`SELECT stopped FROM sessions`).toEqual([{ stopped: 1 }]);
        expect(yield* inbox.resumeSessionId('zz')).toBeUndefined();
      }).pipe(Effect.provide(TestLayer)),
    );

    it.effect('is undefined after down even when Finished arrived first', () =>
      Effect.gen(function* () {
        const inbox = yield* Inbox;
        yield* registerIdle(inbox, 'a');
        yield* inbox.openSession('a', 't1');
        yield* inbox.recordSession('a', 'c1', '/t1');
        yield* inbox.seatEvent('a', finished);
        expect(yield* inbox.resumeSessionId('a')).toBe('c1');
        yield* inbox.endSessions('a');
        expect(yield* inbox.resumeSessionId('a')).toBeUndefined();
      }).pipe(Effect.provide(TestLayer)),
    );

    it.effect('leaves stopped null on a Finished event', () =>
      Effect.gen(function* () {
        const inbox = yield* Inbox;
        const sql = yield* SqlClient.SqlClient;
        yield* registerIdle(inbox, 'a');
        yield* inbox.openSession('a', 't1');
        yield* inbox.seatEvent('a', finished);
        expect(yield* sql`SELECT stopped FROM sessions`).toEqual([{ stopped: null }]);
      }).pipe(Effect.provide(TestLayer)),
    );
  });

  it.effect('migrates a phase 1 database without losing rows', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const {
        '0003_seat_record': _seat,
        '0004_create_sessions': _sessions,
        '0005_seat_team': _team,
        '0006_seat_guidance': _guidance,
        '0007_session_stopped': _stopped,
        '0008_session_transcript_path': _transcript,
        ...phase1
      } = inboxMigrationRecord;
      yield* SqliteMigrator.run({ loader: SqliteMigrator.fromRecord(phase1) });
      yield* sql`INSERT INTO seats (name, state, updated_at) VALUES ('old', 'busy', 5)`;
      yield* sql`INSERT INTO messages (seat, sender, body, state, created_at) VALUES ('old', 'x', 'hi', 'queued', 6)`;
      yield* SqliteMigrator.run({ loader: SqliteMigrator.fromRecord(inboxMigrationRecord) });
      expect(yield* sql`SELECT name, state, cwd, runtime, team, account FROM seats`).toEqual([
        { name: 'old', state: 'busy', cwd: null, runtime: null, team: null, account: null },
      ]);
      expect(yield* sql`SELECT body FROM messages`).toEqual([{ body: 'hi' }]);
      const inbox = yield* Inbox;
      expect(yield* inbox.seatState('old')).toBe('busy');
    }).pipe(Effect.provide(Inbox.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ':memory:' }))))),
  );

  it.effect('listMail marks queued mail delivered and lists delivered and claimed, not done', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle(inbox, 'a');
      const one = yield* inbox.send('a', 'b', 'one');
      const two = yield* inbox.send('a', 'b', 'two');
      yield* inbox.send('a', 'b', 'three');
      const first = yield* inbox.listMail('a');
      expect(first.map((m) => [m.body, m.state])).toEqual([
        ['one', 'delivered'],
        ['two', 'delivered'],
        ['three', 'delivered'],
      ]);
      yield* inbox.claim('a', one.id);
      yield* inbox.claim('a', two.id);
      yield* inbox.done('a', two.id);
      const again = yield* inbox.listMail('a');
      expect(again.map((m) => [m.body, m.state])).toEqual([
        ['one', 'claimed'],
        ['three', 'delivered'],
      ]);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('claim then done move a message along, and each refuses the wrong state', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle(inbox, 'a');
      const sent = yield* inbox.send('a', 'b', 'one');
      const early = yield* Effect.flip(inbox.claim('a', sent.id));
      expect(early).toMatchObject({ _tag: 'WrongMessageState', state: 'queued', expected: 'delivered' });
      yield* inbox.listMail('a');
      const notClaimed = yield* Effect.flip(inbox.done('a', sent.id));
      expect(notClaimed).toMatchObject({ _tag: 'WrongMessageState', state: 'delivered', expected: 'claimed' });
      expect((yield* inbox.claim('a', sent.id)).state).toBe('claimed');
      const twice = yield* Effect.flip(inbox.claim('a', sent.id));
      expect(twice).toMatchObject({ _tag: 'WrongMessageState', state: 'claimed' });
      expect((yield* inbox.done('a', sent.id)).state).toBe('done');
      const after = yield* Effect.flip(inbox.done('a', sent.id));
      expect(after).toMatchObject({ _tag: 'WrongMessageState', state: 'done' });
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('refuses another seat message and an unknown id with the same error', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle(inbox, 'a');
      yield* registerIdle(inbox, 'c');
      const sent = yield* inbox.send('a', 'b', 'one');
      yield* inbox.listMail('a');
      const other = yield* Effect.flip(inbox.claim('c', sent.id));
      expect(other).toMatchObject({ _tag: 'MessageNotFound', seat: 'c', id: sent.id });
      const unknown = yield* Effect.flip(inbox.done('a', 999));
      expect(unknown).toMatchObject({ _tag: 'MessageNotFound', seat: 'a', id: 999 });
      expect((yield* inbox.claim('a', sent.id)).state).toBe('claimed');
    }).pipe(Effect.provide(TestLayer)),
  );

  describe('requeueStale', () => {
    it.effect('requeues old delivered mail, rings an idle seat, and hands it over again', () =>
      Effect.gen(function* () {
        const inbox = yield* Inbox;
        const sql = yield* SqlClient.SqlClient;
        yield* registerIdle(inbox, 'a');
        yield* inbox.send('a', 'b', 'one');
        yield* inbox.promptSubmitted('a');
        yield* inbox.seatEvent('a', turnStarted);
        yield* inbox.seatEvent('a', turnEnded);
        yield* TestClock.adjust('30 seconds');
        const result = yield* inbox.requeueStale('a', 30_000);
        expect(result.requeued).toBe(1);
        expect(result.action).toEqual({ _tag: 'RingDoorbell', nextSeatState: 'waking' });
        expect(yield* inbox.seatState('a')).toBe('waking');
        expect(yield* sql`SELECT state, delivered_at FROM messages`).toEqual([{ state: 'queued', delivered_at: null }]);
        const again = yield* inbox.promptSubmitted('a');
        expect(again.map((m) => m.body)).toEqual(['one']);
      }).pipe(Effect.provide(TestLayer)),
    );

    it.effect('leaves younger delivered mail and changes nothing when none is stale', () =>
      Effect.gen(function* () {
        const inbox = yield* Inbox;
        yield* registerIdle(inbox, 'a');
        yield* inbox.send('a', 'b', 'one');
        yield* inbox.promptSubmitted('a');
        yield* inbox.seatEvent('a', turnStarted);
        yield* inbox.seatEvent('a', turnEnded);
        yield* TestClock.adjust('29 seconds');
        const result = yield* inbox.requeueStale('a', 30_000);
        expect(result).toEqual({ requeued: 0, action: undefined });
        expect(yield* inbox.seatState('a')).toBe('idle');
        expect(yield* states(inbox, 'a')).toMatchObject({ delivered: 1, queued: 0 });
      }).pipe(Effect.provide(TestLayer)),
    );

    it.effect('never moves claimed, done or queued mail', () =>
      Effect.gen(function* () {
        const inbox = yield* Inbox;
        yield* registerIdle(inbox, 'a');
        const one = yield* inbox.send('a', 'b', 'one');
        const two = yield* inbox.send('a', 'b', 'two');
        yield* inbox.promptSubmitted('a');
        yield* inbox.claim('a', one.id);
        yield* inbox.claim('a', two.id);
        yield* inbox.done('a', two.id);
        yield* inbox.seatEvent('a', turnEnded);
        yield* inbox.send('a', 'b', 'three');
        yield* TestClock.adjust('1 hour');
        const result = yield* inbox.requeueStale('a', 1000);
        expect(result).toEqual({ requeued: 0, action: undefined });
        expect(yield* states(inbox, 'a')).toEqual({ queued: 1, delivered: 0, claimed: 1, done: 1 });
      }).pipe(Effect.provide(TestLayer)),
    );

    it.effect.each(['busy', 'blocked', 'dead', 'waking'] as const)('holds a %s seat', (state) =>
      Effect.gen(function* () {
        const inbox = yield* Inbox;
        yield* registerIdle(inbox, 'a');
        yield* inbox.send('a', 'b', 'one');
        yield* inbox.promptSubmitted('a');
        yield* inbox.seatEvent('a', turnEnded);
        yield* prepare(inbox, state);
        yield* TestClock.adjust('1 minute');
        const before = yield* inbox.seatState('a');
        const result = yield* inbox.requeueStale('a', 1000);
        expect(result.requeued).toBe(1);
        expect(result.action?._tag).toBe('Hold');
        expect(yield* inbox.seatState('a')).toBe(before);
        expect(before).toBe(state);
      }).pipe(Effect.provide(TestLayer)),
    );

    it.effect("leaves another seat's mail alone", () =>
      Effect.gen(function* () {
        const inbox = yield* Inbox;
        yield* registerIdle(inbox, 'a');
        yield* registerIdle(inbox, 'c');
        yield* inbox.send('c', 'b', 'one');
        yield* inbox.promptSubmitted('c');
        yield* inbox.seatEvent('c', turnEnded);
        yield* TestClock.adjust('1 minute');
        expect(yield* inbox.requeueStale('a', 1000)).toEqual({ requeued: 0, action: undefined });
        expect(yield* states(inbox, 'c')).toMatchObject({ delivered: 1, queued: 0 });
      }).pipe(Effect.provide(TestLayer)),
    );

    it.effect('fails with SeatNotFound for an unknown seat', () =>
      Effect.gen(function* () {
        const inbox = yield* Inbox;
        const error = yield* Effect.flip(inbox.requeueStale('nobody', 1000));
        expect(error._tag).toBe('SeatNotFound');
      }).pipe(Effect.provide(TestLayer)),
    );
  });
});
