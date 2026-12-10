import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteClient } from '@effect/sql-sqlite-bun';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer, Stream } from 'effect';
import { SqlClient } from 'effect/sql';
import { Inbox, InboxMigrations } from '@rigs/core';
import type { SeatEvent } from '@rigs/core';

import { DOORBELL_LINE, SeatFollower } from './events.ts';
import { sessionStart, startSeat } from './handlers.ts';
import { HostError, TerminalHost } from './host/index.ts';
import type { SeatStatus } from './host/index.ts';
import { LaunchConfig } from './runtime/claude-code.ts';

type Fate = 'live' | 'finished' | 'gone';

/** A host whose terminals can be changed between daemon builds. `later` feeds events after a restart. */
const makeHost = (
  fates: Map<string, Fate>,
  later: Map<string, Stream.Stream<SeatEvent>>,
  hcStatus: { value: string } = { value: 'working' },
  sent: Array<string> = [],
) =>
  TerminalHost.of({
    launch: () => Effect.succeed({ terminal: 't1' }),
    send: (_seat, text) => Effect.sync(() => void sent.push(text)),
    status: (seat): Effect.Effect<SeatStatus, HostError> => {
      const fate = fates.get(seat);
      if (fate === undefined || fate === 'gone') {
        return Effect.fail(new HostError({ message: 'no such terminal', kind: 'not_found' }));
      }
      return Effect.succeed({
        live: fate === 'live',
        turn: 1,
        status: hcStatus.value,
        pid: 1,
        exitCode: fate === 'finished' ? 3 : null,
      });
    },
    events: (seat) => later.get(seat) ?? Stream.empty,
    kill: () => Effect.void,
  });

const daemonLayer = (file: string, host: TerminalHost['Service']) =>
  SeatFollower.layer.pipe(
    Layer.provideMerge(Layer.succeed(TerminalHost, host)),
    Layer.provideMerge(
      Layer.succeed(LaunchConfig, {
        settingsFile: '/s.json',
        socket: '/r.sock',
        rigPath: '/bin/rig',
        env: {},
        settleTimeoutMillis: 0,
      }),
    ),
    Layer.provideMerge(Inbox.layer),
    Layer.provideMerge(InboxMigrations),
    Layer.provideMerge(SqliteClient.layer({ filename: file })),
  );

const snapshot = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const inbox = yield* Inbox;
  const seats = yield* inbox.seats();
  const sessions = yield* sql<{
    seat: string;
    claude_session_id: string | null;
    ended_at: number | null;
    exit_code: number | null;
  }>`SELECT seat, claude_session_id, ended_at, exit_code FROM sessions ORDER BY id`;
  return { seats, sessions };
});

const restart = (fate: Fate, later: Map<string, Stream.Stream<SeatEvent>> = new Map()) => {
  const dir = mkdtempSync(join(tmpdir(), 'rigs-restart-'));
  const file = join(dir, 'rigs.db');
  const fates = new Map<string, Fate>([['a', 'live']]);
  const host = makeHost(fates, later);
  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      yield* startSeat({ seat: 'a', cwd: '/w', team: 't', guidance: '' });
      yield* sessionStart('a', {
        session_id: 'claude-1',
        transcript_path: '/t',
        cwd: '/w',
        hook_event_name: 'SessionStart',
        source: 'startup',
      });
    }).pipe(Effect.provide(Layer.fresh(daemonLayer(file, host))));
    fates.set('a', fate);
    return yield* Effect.gen(function* () {
      const follower = yield* SeatFollower;
      yield* follower.reconcile;
      yield* Effect.sleep('50 millis');
      return yield* snapshot;
    }).pipe(Effect.provide(Layer.fresh(daemonLayer(file, host))));
  }).pipe(Effect.ensuring(Effect.sync(() => rmSync(dir, { recursive: true, force: true }))));
};

describe('restart', () => {
  it.live('keeps a live seat and its session', () =>
    restart('live').pipe(
      Effect.tap(({ seats, sessions }) =>
        Effect.sync(() => {
          expect(seats[0]).toMatchObject({ name: 'a', state: 'busy', cwd: '/w', runtime: 'claude-code' });
          expect(sessions).toEqual([{ seat: 'a', claude_session_id: 'claude-1', ended_at: null, exit_code: null }]);
        }),
      ),
    ),
  );

  it.live('follows a live seat again, so a later finished event closes its session', () =>
    restart('live', new Map([['a', Stream.make<Array<SeatEvent>>({ _tag: 'Finished', exitCode: 9 })]])).pipe(
      Effect.tap(({ seats, sessions }) =>
        Effect.sync(() => {
          expect(seats[0]?.state).toBe('dead');
          expect(sessions[0]).toMatchObject({ claude_session_id: 'claude-1', exit_code: 9 });
          expect(sessions[0]?.ended_at).not.toBeNull();
        }),
      ),
    ),
  );

  it.live('marks a finished seat dead with the exit code', () =>
    restart('finished').pipe(
      Effect.tap(({ seats, sessions }) =>
        Effect.sync(() => {
          expect(seats[0]).toMatchObject({ state: 'dead', cwd: '/w', runtime: 'claude-code' });
          expect(sessions[0]).toMatchObject({ claude_session_id: 'claude-1', exit_code: 3 });
          expect(sessions[0]?.ended_at).not.toBeNull();
        }),
      ),
    ),
  );

  it.live('marks a seat whose terminal is gone dead with a null exit code', () =>
    restart('gone').pipe(
      Effect.tap(({ seats, sessions }) =>
        Effect.sync(() => {
          expect(seats[0]?.state).toBe('dead');
          expect(sessions[0]).toMatchObject({ claude_session_id: 'claude-1', exit_code: null });
          expect(sessions[0]?.ended_at).not.toBeNull();
        }),
      ),
    ),
  );
});

/** Restarts a daemon whose seat `a` is busy with mail queued (or not), while hc reports `hc`. */
const reconcileBusy = (hc: string, withMail: boolean) => {
  const dir = mkdtempSync(join(tmpdir(), 'rigs-restart-'));
  const file = join(dir, 'rigs.db');
  const hcStatus = { value: 'working' };
  const sent: Array<string> = [];
  const host = makeHost(new Map<string, Fate>([['a', 'live']]), new Map(), hcStatus, sent);
  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      yield* startSeat({ seat: 'a', cwd: '/w', team: 't', guidance: '' });
      if (withMail) {
        const inbox = yield* Inbox;
        yield* inbox.send('a', 'b', 'hello');
      }
    }).pipe(Effect.provide(Layer.fresh(daemonLayer(file, host))));
    hcStatus.value = hc;
    return yield* Effect.gen(function* () {
      const follower = yield* SeatFollower;
      yield* follower.reconcile;
      yield* Effect.sleep('50 millis');
      const { seats } = yield* snapshot;
      return { state: seats[0]?.state, sent };
    }).pipe(Effect.provide(Layer.fresh(daemonLayer(file, host))));
  }).pipe(Effect.ensuring(Effect.sync(() => rmSync(dir, { recursive: true, force: true }))));
};

describe('reconcile of a seat still busy', () => {
  it.live('rings the doorbell when hc is idle and mail is queued', () =>
    reconcileBusy('idle', true).pipe(
      Effect.tap(({ state, sent }) =>
        Effect.sync(() => {
          expect(state).toBe('waking');
          expect(sent).toEqual([DOORBELL_LINE]);
        }),
      ),
    ),
  );

  it.live('makes the seat idle when hc is done and no mail is queued', () =>
    reconcileBusy('done', false).pipe(
      Effect.tap(({ state, sent }) =>
        Effect.sync(() => {
          expect(state).toBe('idle');
          expect(sent).toEqual([]);
        }),
      ),
    ),
  );

  it.live('blocks the seat when hc is blocked', () =>
    reconcileBusy('blocked', true).pipe(
      Effect.tap(({ state, sent }) =>
        Effect.sync(() => {
          expect(state).toBe('blocked');
          expect(sent).toEqual([]);
        }),
      ),
    ),
  );

  it.live('leaves the seat busy when hc is working', () =>
    reconcileBusy('working', true).pipe(
      Effect.tap(({ state, sent }) =>
        Effect.sync(() => {
          expect(state).toBe('busy');
          expect(sent).toEqual([]);
        }),
      ),
    ),
  );
});
