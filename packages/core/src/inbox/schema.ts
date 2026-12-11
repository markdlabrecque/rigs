import { Effect } from 'effect';
import { SqlClient } from 'effect/sql';
import { SqliteMigrator } from '@effect/sql-sqlite-bun';

import { MessageState, SeatRuntime, SeatState } from '../seat.ts';
import { Schema } from 'effect';
import { Account } from '../team-spec.ts';

/** A row of the `seats` table. `updated_at` is epoch milliseconds. */
export const SeatRow = Schema.Struct({
  name: Schema.String,
  state: SeatState,
  updated_at: Schema.Number,
  cwd: Schema.NullOr(Schema.String),
  runtime: Schema.NullOr(SeatRuntime),
  team: Schema.NullOr(Schema.String),
  account: Schema.NullOr(Account),
  guidance: Schema.NullOr(Schema.String),
});
export type SeatRow = typeof SeatRow.Type;

/** A row of the `messages` table. `delivered_at` is epoch milliseconds, null until delivered. */
export const MessageRow = Schema.Struct({
  id: Schema.Number,
  seat: Schema.String,
  sender: Schema.String,
  body: Schema.String,
  state: MessageState,
  created_at: Schema.Number,
  delivered_at: Schema.NullOr(Schema.Number),
});
export type MessageRow = typeof MessageRow.Type;

/** A row of the `sessions` table: one per Claude process. Times are epoch milliseconds. */
export const SessionRow = Schema.Struct({
  id: Schema.Number,
  seat: Schema.String,
  claude_session_id: Schema.NullOr(Schema.String),
  terminal: Schema.String,
  started_at: Schema.Number,
  ended_at: Schema.NullOr(Schema.Number),
  exit_code: Schema.NullOr(Schema.Number),
  stopped: Schema.NullOr(Schema.Number),
  transcript_path: Schema.NullOr(Schema.String),
});
export type SessionRow = typeof SessionRow.Type;

const createInbox = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE seats (
      name TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      seat TEXT NOT NULL REFERENCES seats (name),
      sender TEXT NOT NULL,
      body TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      delivered_at INTEGER
    )
  `;
  yield* sql`CREATE INDEX messages_by_seat_state ON messages (seat, state, id)`;
});

const createStopBlocks = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE stop_blocks (
      seat TEXT NOT NULL REFERENCES seats (name),
      prompt_id TEXT NOT NULL,
      blocks INTEGER NOT NULL,
      PRIMARY KEY (seat, prompt_id)
    )
  `;
});

const addSeatRecord = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE seats ADD COLUMN cwd TEXT`;
  yield* sql`ALTER TABLE seats ADD COLUMN runtime TEXT`;
});

const addSeatTeam = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE seats ADD COLUMN team TEXT`;
  yield* sql`ALTER TABLE seats ADD COLUMN account TEXT`;
});

const addSeatGuidance = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE seats ADD COLUMN guidance TEXT`;
});

const createSessions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      seat TEXT NOT NULL REFERENCES seats (name),
      claude_session_id TEXT,
      terminal TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      exit_code INTEGER
    )
  `;
});

const addSessionStopped = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE sessions ADD COLUMN stopped INTEGER`;
});

const addSessionTranscriptPath = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE sessions ADD COLUMN transcript_path TEXT`;
});

/** The inbox migrations by id; exported so a test can stop at an earlier version. */
export const inboxMigrationRecord = {
  '0001_create_inbox': createInbox,
  '0002_create_stop_blocks': createStopBlocks,
  '0003_seat_record': addSeatRecord,
  '0004_create_sessions': createSessions,
  '0005_seat_team': addSeatTeam,
  '0006_seat_guidance': addSeatGuidance,
  '0007_session_stopped': addSessionStopped,
  '0008_session_transcript_path': addSessionTranscriptPath,
};

/** Runs the inbox migrations; provide it above `Inbox.layer` so startup leaves a migrated database. */
export const InboxMigrations = SqliteMigrator.layer({ loader: SqliteMigrator.fromRecord(inboxMigrationRecord) });
