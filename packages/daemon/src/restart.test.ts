import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteClient } from '@effect/sql-sqlite-bun';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer, Stream } from 'effect';
import { SqlClient } from 'effect/sql';
import { Inbox, InboxMigrations } from '@crew/core';
import type { SeatEvent } from '@crew/core';

import { DOORBELL_LINE, SeatFollower } from './events.ts';
import { down, restoreSeats, sessionStart, startSeat } from './handlers.ts';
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
  launches: Array<{ seat: string; cwd: string; argv: ReadonlyArray<string> }> = [],
  afterLaunch: Fate = 'live',
  onKill: { run: Effect.Effect<unknown> } = { run: Effect.void },
) =>
  TerminalHost.of({
    launch: (request) =>
      Effect.sync(() => {
        launches.push({ seat: request.seat, cwd: request.cwd, argv: request.argv });
        fates.set(request.seat, afterLaunch);
        return { terminal: 't1' };
      }),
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
    kill: () => Effect.suspend(() => onKill.run).pipe(Effect.asVoid),
  });

const daemonLayer = (
  file: string,
  host: TerminalHost['Service'],
  env: Readonly<Record<string, string | undefined>> = {},
) =>
  SeatFollower.layer.pipe(
    Layer.provideMerge(Layer.succeed(TerminalHost, host)),
    Layer.provideMerge(
      Layer.succeed(LaunchConfig, {
        settingsFile: '/s.json',
        socket: '/r.sock',
        crewPath: '/bin/crew',
        env,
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
  const dir = mkdtempSync(join(tmpdir(), 'crew-restart-'));
  const file = join(dir, 'crew.db');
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
  const dir = mkdtempSync(join(tmpdir(), 'crew-restart-'));
  const file = join(dir, 'crew.db');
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

interface RestoreOptions {
  readonly fate: Fate;
  readonly stopped?: boolean;
  readonly finishedBeforeDown?: boolean;
  readonly account?: 'work' | 'personal';
  readonly launcher?: boolean;
  readonly failResume?: boolean;
  readonly mail?: boolean;
}

/** Runs a daemon that started seat `a@t`, then a restarted daemon that reconciles and restores seats. */
const restore = (options: RestoreOptions) => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-restart-'));
  const file = join(dir, 'crew.db');
  const fates = new Map<string, Fate>([['a@t', 'live']]);
  const hcStatus = { value: 'working' };
  const sent: Array<string> = [];
  const launches: Array<{ seat: string; cwd: string; argv: ReadonlyArray<string> }> = [];
  const later = new Map<string, Stream.Stream<SeatEvent>>();
  const onKill = { run: Effect.void as Effect.Effect<unknown> };
  const host = makeHost(fates, later, hcStatus, sent, launches, 'live', onKill);
  const env = options.launcher === false ? {} : { CREW_CLAUDE: '/bin/launcher' };
  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      yield* startSeat({ seat: 'a@t', cwd: '/w', team: 't', account: options.account, guidance: 'be a' });
      yield* sessionStart('a@t', {
        session_id: 'claude-1',
        transcript_path: '/t',
        cwd: '/w',
        hook_event_name: 'SessionStart',
        source: 'startup',
      });
      if (options.finishedBeforeDown === true) {
        // Killing the terminal makes its Finished event reach the inbox before down closes the sessions.
        const inbox = yield* Inbox;
        onKill.run = inbox.seatEvent('a@t', { _tag: 'Finished', exitCode: 129 }).pipe(Effect.orDie);
      }
      if (options.stopped === true) {
        yield* down({ team: 't' });
      }
      if (options.mail === true) {
        const inbox = yield* Inbox;
        yield* inbox.send('a@t', 'b@t', 'hello');
      }
    }).pipe(Effect.provide(Layer.fresh(daemonLayer(file, host, env))));
    fates.set('a@t', options.fate);
    hcStatus.value = options.mail === true ? 'idle' : 'working';
    launches.length = 0;
    if (options.failResume === true) {
      later.set('a@t', Stream.make<Array<SeatEvent>>({ _tag: 'Finished', exitCode: 1 }));
    }
    sent.length = 0;
    return yield* Effect.gen(function* () {
      const follower = yield* SeatFollower;
      yield* follower.reconcile;
      yield* restoreSeats();
      yield* Effect.sleep('50 millis');
      const { seats } = yield* snapshot;
      return { state: seats[0]?.state, launches, sent };
    }).pipe(Effect.provide(Layer.fresh(daemonLayer(file, host, env))));
  }).pipe(Effect.ensuring(Effect.sync(() => rmSync(dir, { recursive: true, force: true }))));
};

describe('restoring seats on start', () => {
  it.live('resumes a seat that is gone, with its stored cwd, account and guidance', () =>
    restore({ fate: 'gone', account: 'work' }).pipe(
      Effect.tap(({ state, launches }) =>
        Effect.sync(() => {
          expect(launches).toHaveLength(1);
          expect(launches[0]?.cwd).toBe('/w');
          expect(launches[0]?.argv).toEqual(
            expect.arrayContaining(['/bin/launcher', '--work', '--resume', 'claude-1', 'be a']),
          );
          expect(state).not.toBe('dead');
        }),
      ),
    ),
  );

  it.live('resumes a seat that finished earlier', () =>
    restore({ fate: 'finished' }).pipe(
      Effect.tap(({ launches }) =>
        Effect.sync(() => {
          expect(launches).toHaveLength(1);
          expect(launches[0]?.argv).toEqual(expect.arrayContaining(['--resume', 'claude-1']));
        }),
      ),
    ),
  );

  it.live('leaves a seat stopped by crew down dead', () =>
    restore({ fate: 'gone', stopped: true }).pipe(
      Effect.tap(({ state, launches }) =>
        Effect.sync(() => {
          expect(launches).toEqual([]);
          expect(state).toBe('dead');
        }),
      ),
    ),
  );

  it.live('leaves a seat dead when its Finished event arrived before crew down', () =>
    restore({ fate: 'gone', stopped: true, finishedBeforeDown: true }).pipe(
      Effect.tap(({ state, launches }) =>
        Effect.sync(() => {
          expect(launches).toEqual([]);
          expect(state).toBe('dead');
        }),
      ),
    ),
  );

  it.live('follows a live seat without launching it again', () =>
    restore({ fate: 'live' }).pipe(
      Effect.tap(({ state, launches }) =>
        Effect.sync(() => {
          expect(launches).toEqual([]);
          expect(state).toBe('busy');
        }),
      ),
    ),
  );

  it.live('leaves a pinned seat dead when there is no launcher', () =>
    restore({ fate: 'gone', account: 'work', launcher: false }).pipe(
      Effect.tap(({ state, launches }) =>
        Effect.sync(() => {
          expect(launches).toEqual([]);
          expect(state).toBe('dead');
        }),
      ),
    ),
  );

  it.live('leaves a seat dead when its resume ends dead', () =>
    restore({ fate: 'gone', failResume: true }).pipe(
      Effect.tap(({ state, launches }) =>
        Effect.sync(() => {
          expect(launches).toHaveLength(1);
          expect(state).toBe('dead');
        }),
      ),
    ),
  );

  it.live('rings the doorbell for mail queued for a restored seat', () =>
    restore({ fate: 'gone', mail: true }).pipe(
      Effect.tap(({ sent }) =>
        Effect.sync(() => {
          expect(sent).toEqual([DOORBELL_LINE]);
        }),
      ),
    ),
  );
});
