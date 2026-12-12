import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteClient } from '@effect/sql-sqlite-bun';
import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Fiber, Layer, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { BunHttpServer } from '@effect/platform-bun';
import { SqlClient } from 'effect/sql';
import { HttpRouter } from 'effect/http';
import { HttpApiBuilder } from 'effect/http-api';
import { CrewApi } from '@crew/api/http';
import { Inbox, InboxMigrations } from '@crew/core';
import type { SeatEvent } from '@crew/core';

import { SeatFollower } from './events.ts';
import {
  DOORBELL_LINE,
  claimMessage,
  doneMessage,
  down,
  HandlersLive,
  listInbox,
  postToolUse,
  ps,
  seatGuidance,
  teamMessages,
  promptSubmit,
  sendMessage,
  sessionStart,
  startSeat,
  stop,
  up,
} from './handlers.ts';
import { TerminalHost } from './host/index.ts';
import { HostError } from './host/index.ts';
import type { SeatStatus } from './host/index.ts';
import { LaunchConfig } from './runtime/claude-code.ts';
import { hookSettings } from './settings.ts';

const seatRecord = { cwd: '/w', runtime: 'claude-code' } as const;

const toolInput = {
  session_id: 's',
  transcript_path: '/t',
  cwd: '/w',
  prompt_id: 'p1',
  hook_event_name: 'PostToolUse' as const,
  tool_name: 'Bash',
  tool_input: {},
  tool_response: {},
};
const stopInput = { ...toolInput, hook_event_name: 'Stop' as const, stop_hook_active: false };

/** Registers a seat and settles it to idle, as hc's first idle event does. */
const registerIdle = (seat: string) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    yield* inbox.registerSeat(seat, seatRecord);
    yield* inbox.seatEvent(seat, { _tag: 'TurnEnded' });
  });

const makeFake = (
  status: string | null | (() => string | null),
  events: ReadonlyArray<SeatEvent> = [],
  stream?: Stream.Stream<SeatEvent>,
  launchEnv: Readonly<Record<string, string | undefined>> = { CREW_CLAUDE: '/bin/router' },
  killError?: HostError,
  settleMillis = 0,
) => {
  const sent: Array<string> = [];
  const killed: Array<string> = [];
  const launched: Array<string> = [];
  const argvs: Array<ReadonlyArray<string>> = [];
  const host = TerminalHost.of({
    launch: (options) =>
      Effect.sync(() => {
        launched.push(options.seat);
        argvs.push(options.argv);
        return { terminal: 't7' };
      }),
    send: (_seat, text) => Effect.sync(() => void sent.push(text)),
    status: (): Effect.Effect<SeatStatus, HostError> =>
      Effect.sync(() => ({
        live: true,
        turn: 1,
        status: typeof status === 'function' ? status() : status,
        pid: 1,
        exitCode: null,
      })),
    events: () => stream ?? Stream.fromIterable(events),
    kill: (seat) => (killError === undefined ? Effect.sync(() => void killed.push(seat)) : Effect.fail(killError)),
  });
  const layer = SeatFollower.layer.pipe(
    Layer.provideMerge(Layer.succeed(TerminalHost, host)),
    Layer.provideMerge(
      Layer.succeed(LaunchConfig, {
        settingsFile: '/s.json',
        socket: '/r.sock',
        crewPath: '/bin/crew',
        env: launchEnv,
        settleTimeoutMillis: settleMillis,
      }),
    ),
    Layer.provideMerge(Inbox.layer),
    Layer.provideMerge(InboxMigrations),
    Layer.provideMerge(SqliteClient.layer({ filename: ':memory:' })),
  );
  return { sent, killed, launched, argvs, layer };
};

describe('handlers', () => {
  it.effect('rings an idle seat once with the fixed line, never the body', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      yield* registerIdle('a');
      const sent = yield* sendMessage({ from: 'b', to: 'a', body: 'secret body' });
      expect(sent.state).toBe('queued');
      yield* sendMessage({ from: 'b', to: 'a', body: 'second' });
      expect(fake.sent).toEqual([DOORBELL_LINE]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('does not type when hc says the seat is working', () => {
    const fake = makeFake('working');
    return Effect.gen(function* () {
      yield* registerIdle('a');
      yield* sendMessage({ from: 'b', to: 'a', body: 'hi' });
      expect(fake.sent).toEqual([]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect.each(['busy', 'blocked'] as const)('does not type into a %s seat', (state) => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle('a');
      yield* inbox.seatEvent('a', state === 'busy' ? { _tag: 'TurnStarted' } : { _tag: 'Blocked' });
      yield* sendMessage({ from: 'b', to: 'a', body: 'hi' });
      expect(fake.sent).toEqual([]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('promptSubmit returns the queued mail once', () => {
    const fake = makeFake('working');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle('a');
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
      const result = yield* startSeat({ seat: 'a', cwd: '/tmp', team: 't', guidance: '' });
      expect(result).toEqual({ seat: 'a', state: 'blocked' });
      expect(fake.launched).toEqual(['a']);
      expect(fake.argvs).toEqual([
        [
          'env',
          'CREW_SEAT=a',
          'CREW_SOCKET=/r.sock',
          '/bin/router',
          '--settings',
          '/s.json',
          '--append-system-prompt',
          '',
        ],
      ]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.live('keeps a new seat busy until the first idle, then startSeat returns idle', () => {
    let turnEnded = false;
    const fake = makeFake(
      () => (turnEnded ? 'idle' : 'working'),
      [],
      Stream.fromEffect(
        Effect.sleep('600 millis').pipe(
          Effect.tap(() => Effect.sync(() => void (turnEnded = true))),
          Effect.as({ _tag: 'TurnEnded' }),
        ),
      ),
      undefined,
      undefined,
      10_000,
    );
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      const fiber = yield* Effect.forkChild(startSeat({ seat: 'a', cwd: '/tmp', team: 't', guidance: '' }));
      yield* Effect.sleep('300 millis');
      expect(yield* inbox.seatState('a')).toBe('busy');
      expect(fiber.pollUnsafe()).toBeUndefined();
      const result = yield* Fiber.join(fiber);
      expect(result).toEqual({ seat: 'a', state: 'idle' });
    }).pipe(Effect.provide(fake.layer));
  });

  it.live('settles a seat from hc status when the first idle event was missed', () => {
    const fake = makeFake('idle', [], Stream.never, undefined, undefined, 10_000);
    return Effect.gen(function* () {
      expect(yield* startSeat({ seat: 'a', cwd: '/tmp', team: 't', guidance: '' })).toEqual({
        seat: 'a',
        state: 'idle',
      });
    }).pipe(Effect.provide(fake.layer));
  });

  it.live('returns the current state when the seat does not settle in time', () => {
    const fake = makeFake(null, [], undefined, undefined, undefined, 300);
    return Effect.gen(function* () {
      expect(yield* startSeat({ seat: 'a', cwd: '/tmp', team: 't', guidance: '' })).toEqual({
        seat: 'a',
        state: 'busy',
      });
    }).pipe(Effect.provide(fake.layer));
  });

  it.live('queues a send made right after launch and rings when the first idle arrives', () => {
    let turnEnded = false;
    const fake = makeFake(
      () => (turnEnded ? 'idle' : 'working'),
      [],
      Stream.fromEffect(
        Effect.sleep('600 millis').pipe(
          Effect.tap(() => Effect.sync(() => void (turnEnded = true))),
          Effect.as({ _tag: 'TurnEnded' }),
        ),
      ),
      undefined,
      undefined,
      10_000,
    );
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      const fiber = yield* Effect.forkChild(startSeat({ seat: 'a', cwd: '/tmp', team: 't', guidance: '' }));
      yield* Effect.sleep('200 millis');
      yield* sendMessage({ from: 'b', to: 'a', body: 'early' });
      expect(fake.sent).toEqual([]);
      yield* Fiber.join(fiber);
      for (let i = 0; i < 50 && fake.sent.length === 0; i += 1) {
        yield* Effect.sleep('20 millis');
      }
      expect(fake.sent).toEqual([DOORBELL_LINE]);
      expect(yield* inbox.seatState('a')).toBe('waking');
      expect((yield* promptSubmit('a')).hookSpecificOutput?.additionalContext).toContain('early');
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('records the seat cwd and runtime', () => {
    const fake = makeFake(null);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* startSeat({ seat: 'a', cwd: '/tmp', team: 't', guidance: '' });
      expect(yield* sql`SELECT cwd, runtime FROM seats WHERE name = 'a'`).toEqual([
        { cwd: '/tmp', runtime: 'claude-code' },
      ]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('opens a session row per launch', () => {
    const fake = makeFake(null);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* startSeat({ seat: 'a', cwd: '/tmp', team: 't', guidance: '' });
      expect(yield* sql`SELECT seat, terminal, ended_at FROM sessions`).toEqual([
        { seat: 'a', terminal: 't7', ended_at: null },
      ]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('applies followed events to the inbox', () => {
    const fake = makeFake(null, [{ _tag: 'TurnStarted' }]);
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* startSeat({ seat: 'a', cwd: '/tmp', team: 't', guidance: '' });
      for (let i = 0; i < 50 && (yield* inbox.seatState('a')) !== 'busy'; i += 1) {
        yield* Effect.yieldNow;
      }
      expect(yield* inbox.seatState('a')).toBe('busy');
    }).pipe(Effect.provide(fake.layer));
  });

  it.live('keeps following events after the teams.up request has finished', () => {
    writeFileSync(join(tmpdir(), 'crew-http-guidance.md'), 'role');
    const fake = makeFake(
      null,
      [],
      Stream.fromEffect(Effect.sleep('100 millis').pipe(Effect.as({ _tag: 'TurnStarted' }))),
    );
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      const ApiLive = HttpApiBuilder.layer(CrewApi).pipe(Layer.provide(HandlersLive));
      const follower = yield* SeatFollower;
      const host = yield* TerminalHost;
      const services = Context.make(Inbox, inbox).pipe(
        Context.add(TerminalHost, host),
        Context.add(SeatFollower, follower),
        Context.add(LaunchConfig, {
          settingsFile: '/s.json',
          socket: '/r.sock',
          crewPath: '/bin/crew',
          env: {},
          settleTimeoutMillis: 0,
        }),
      );
      const web = HttpRouter.toWebHandler(ApiLive.pipe(Layer.provide(BunHttpServer.layerHttpServices)));
      const response = yield* Effect.promise(() =>
        web.handler(
          new Request('http://localhost/teams/up', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              team: 't',
              seats: [{ name: 'a', cwd: '/tmp', guidance: join(tmpdir(), 'crew-http-guidance.md') }],
            }),
          }),
          services,
        ),
      );
      expect(response.status).toBe(200);
      yield* Effect.sleep('400 millis');
      expect(yield* inbox.seatState('a@t')).toBe('busy');
      yield* Effect.promise(() => web.dispose());
    }).pipe(Effect.provide(fake.layer));
  });
});

describe('POST /messages', () => {
  it.effect('accepts mail to user, queued, and rings nothing', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      yield* registerIdle('a@t');
      const sent = yield* sendMessage({ from: 'a@t', to: 'user', body: 'question' });
      expect(sent.state).toBe('queued');
      expect(fake.sent).toEqual([]);
      expect(yield* (yield* Inbox).seatState('a@t')).toBe('idle');
      expect(yield* (yield* Inbox).seatState('user')).toBeUndefined();
    }).pipe(Effect.provide(fake.layer));
  });

  it.live('returns a declared 404 SeatNotFound for a seat that does not exist', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      expect(yield* Effect.flip(sendMessage({ from: 'user', to: 'nope@t', body: 'hi' }))).toMatchObject({
        _tag: 'SeatNotFound',
        seat: 'nope@t',
        message: 'no such seat: nope@t',
      });
      const inbox = yield* Inbox;
      const services = Context.make(Inbox, inbox).pipe(
        Context.add(TerminalHost, yield* TerminalHost),
        Context.add(SeatFollower, yield* SeatFollower),
        Context.add(LaunchConfig, {
          settingsFile: '/s.json',
          socket: '/r.sock',
          crewPath: '/bin/crew',
          env: {},
          settleTimeoutMillis: 0,
        }),
      );
      const ApiLive = HttpApiBuilder.layer(CrewApi).pipe(Layer.provide(HandlersLive));
      const web = HttpRouter.toWebHandler(ApiLive.pipe(Layer.provide(BunHttpServer.layerHttpServices)));
      const response = yield* Effect.promise(() =>
        web.handler(
          new Request('http://localhost/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ from: 'user', to: 'nope@t', body: 'hi' }),
          }),
          services,
        ),
      );
      expect(response.status).toBe(404);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({ _tag: 'SeatNotFound', seat: 'nope@t' });
      yield* Effect.promise(() => web.dispose());
    }).pipe(Effect.provide(fake.layer));
  });
});

describe('turn-end delivery', () => {
  it.effect('mail to a busy seat comes back through postToolUse and stop, never typed', () => {
    const fake = makeFake('working');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle('a');
      yield* inbox.seatEvent('a', { _tag: 'TurnStarted' });
      yield* sendMessage({ from: 'b', to: 'a', body: 'one' });
      expect(JSON.stringify(yield* postToolUse('a', toolInput))).toContain('one');
      yield* sendMessage({ from: 'b', to: 'a', body: 'two' });
      const reply = yield* stop('a', stopInput);
      expect(reply.decision).toBe('block');
      expect(reply.reason).toContain('two');
      expect(yield* stop('a', stopInput)).toEqual({});
      expect(fake.sent).toEqual([]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('stop blocks only up to the cap for one prompt', () => {
    const fake = makeFake('working');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle('a');
      yield* inbox.seatEvent('a', { _tag: 'TurnStarted' });
      let blocks = 0;
      for (let i = 0; i < 6; i += 1) {
        yield* sendMessage({ from: 'b', to: 'a', body: `m${i}` });
        if ((yield* stop('a', stopInput)).decision === 'block') {
          blocks += 1;
        }
      }
      expect(blocks).toBe(3);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('a turn end with mail waiting rings once', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      const follower = yield* SeatFollower;
      yield* registerIdle('a');
      yield* inbox.seatEvent('a', { _tag: 'TurnStarted' });
      yield* sendMessage({ from: 'b', to: 'a', body: 'hi' });
      yield* follower.apply('a', { _tag: 'TurnEnded' });
      yield* follower.apply('a', { _tag: 'TurnEnded' });
      expect(fake.sent).toEqual([DOORBELL_LINE]);
      expect(yield* inbox.seatState('a')).toBe('waking');
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('never rings a blocked seat', () => {
    const fake = makeFake('blocked');
    return Effect.gen(function* () {
      const follower = yield* SeatFollower;
      yield* registerIdle('a');
      yield* follower.apply('a', { _tag: 'Blocked' });
      yield* sendMessage({ from: 'b', to: 'a', body: 'hi' });
      yield* follower.apply('a', { _tag: 'TurnEnded' });
      expect(fake.sent).toEqual([]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('a waking seat whose turn never starts goes idle after the timeout', () => {
    const fake = makeFake('working');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle('a');
      yield* sendMessage({ from: 'b', to: 'a', body: 'hi' });
      expect(yield* inbox.seatState('a')).toBe('waking');
      yield* TestClock.adjust('29 seconds');
      expect(yield* inbox.seatState('a')).toBe('waking');
      yield* TestClock.adjust('2 seconds');
      expect(yield* inbox.seatState('a')).toBe('idle');
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('requeues delivered, unclaimed mail to an idle seat after the redelivery timeout and rings', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle('a');
      yield* sendMessage({ from: 'b', to: 'a', body: 'hi' });
      yield* inbox.promptSubmitted('a');
      yield* inbox.seatEvent('a', { _tag: 'TurnStarted' });
      yield* inbox.seatEvent('a', { _tag: 'TurnEnded' });
      expect(fake.sent).toEqual([DOORBELL_LINE]);
      yield* TestClock.adjust('9 minutes');
      expect(fake.sent).toEqual([DOORBELL_LINE]);
      yield* TestClock.adjust('1 minute');
      expect(fake.sent).toEqual([DOORBELL_LINE, DOORBELL_LINE]);
      expect(yield* inbox.seatState('a')).toBe('waking');
      const again = yield* inbox.promptSubmitted('a');
      expect(again.map((m) => m.body)).toEqual(['hi']);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('does not requeue claimed mail', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerIdle('a');
      const sent = yield* sendMessage({ from: 'b', to: 'a', body: 'hi' });
      yield* inbox.promptSubmitted('a');
      yield* inbox.claim('a', Number(sent.id));
      yield* inbox.seatEvent('a', { _tag: 'TurnStarted' });
      yield* inbox.seatEvent('a', { _tag: 'TurnEnded' });
      yield* TestClock.adjust('11 minutes');
      expect(fake.sent).toEqual([DOORBELL_LINE]);
      expect(yield* inbox.seatState('a')).toBe('idle');
    }).pipe(Effect.provide(fake.layer));
  });
});

const startInput = (id: string, source: string, transcriptPath = '/t') => ({
  session_id: id,
  transcript_path: transcriptPath,
  cwd: '/w',
  hook_event_name: 'SessionStart' as const,
  source,
});

describe('sessionStart', () => {
  it.effect('sets the session id on the open session and replaces it on a later start', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      const sql = yield* SqlClient.SqlClient;
      yield* registerIdle('a');
      yield* inbox.openSession('a', 't7');
      expect(yield* sessionStart('a', startInput('c1', 'startup'))).toEqual({});
      expect(yield* sql`SELECT claude_session_id, transcript_path FROM sessions`).toEqual([
        { claude_session_id: 'c1', transcript_path: '/t' },
      ]);
      yield* sessionStart('a', startInput('c2', 'clear', '/t2'));
      expect(yield* sql`SELECT claude_session_id, transcript_path FROM sessions`).toEqual([
        { claude_session_id: 'c2', transcript_path: '/t2' },
      ]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('ignores a seat with no open session', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      yield* registerIdle('a');
      expect(yield* sessionStart('a', startInput('c1', 'startup'))).toEqual({});
    }).pipe(Effect.provide(fake.layer));
  });
});

describe('hookSettings', () => {
  it('runs crew-hook for UserPromptSubmit with the socket', () => {
    const settings = hookSettings({ hookBinary: 'crew-hook', crewPath: '/bin/crew', socket: '/run/crew.sock' });
    expect(settings.hooks.UserPromptSubmit[0]?.hooks[0]?.command).toBe(
      "CREW_SOCKET='/run/crew.sock' 'crew-hook' prompt-submit",
    );
    expect(settings.hooks.PostToolUse[0]?.hooks[0]?.command).toMatch(/ post-tool-use$/);
    expect(settings.hooks.SessionStart[0]?.hooks[0]?.command).toMatch(/ session-start$/);
    expect(settings.hooks.Stop[0]?.hooks[0]?.command).toMatch(/ stop$/);
  });
});

const sessionFor = (seat: string, id: string | undefined) =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    yield* inbox.openSession(seat, 'term');
    if (id !== undefined) {
      yield* inbox.recordSession(seat, id, '/t');
    }
    yield* inbox.seatEvent(seat, { _tag: 'Finished', exitCode: 1 });
  });
const registerDead = (seat: string, cwd: string, guidance: string, account?: 'work' | 'personal') =>
  Effect.gen(function* () {
    const inbox = yield* Inbox;
    yield* inbox.registerSeat(seat, { cwd, runtime: 'claude-code', team: 't', account, guidance });
  });

describe('up', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-up-'));
  writeFileSync(join(dir, 'a.md'), 'Role of a.');
  writeFileSync(join(dir, 'b.md'), 'Role of b.');
  const spec = {
    team: 't',
    account: 'work' as const,
    seats: [
      { name: 'a', cwd: '/wa', guidance: join(dir, 'a.md') },
      { name: 'b', cwd: '/wb', guidance: join(dir, 'b.md'), account: 'personal' as const },
    ],
  };

  it.effect('refuses a pinned account when CREW_CLAUDE is unset, before any launch', () => {
    const fake = makeFake('idle', [], undefined, {});
    return Effect.gen(function* () {
      const error = yield* Effect.flip(up(spec));
      expect(error._tag).toBe('AccountNeedsLauncher');
      expect(error.message).toContain('CREW_CLAUDE');
      expect(fake.launched).toEqual([]);
      expect(yield* (yield* Inbox).seats()).toEqual([]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('starts every seat as name@team with the account override winning', () => {
    const fake = makeFake('working');
    return Effect.gen(function* () {
      const result = yield* up(spec);
      expect(result).toEqual({
        team: 't',
        seats: [
          { seat: 'a@t', state: 'busy', cwd: '/wa', outcome: 'fresh' },
          { seat: 'b@t', state: 'busy', cwd: '/wb', outcome: 'fresh' },
        ],
      });
      expect(fake.launched).toEqual(['a@t', 'b@t']);
      expect(fake.argvs.map((argv) => argv.slice(0, -1))).toEqual([
        [
          'env',
          'CREW_SEAT=a@t',
          'CREW_SOCKET=/r.sock',
          '/bin/router',
          '--work',
          '--settings',
          '/s.json',
          '--append-system-prompt',
        ],
        [
          'env',
          'CREW_SEAT=b@t',
          'CREW_SOCKET=/r.sock',
          '/bin/router',
          '--personal',
          '--settings',
          '/s.json',
          '--append-system-prompt',
        ],
      ]);
      const promptA = fake.argvs[0]?.at(-1) ?? '';
      expect(promptA).toContain('a@t');
      expect(promptA).toContain('b@t');
      expect(promptA).toContain('/bin/crew send');
      expect(promptA.endsWith('Role of a.')).toBe(true);
      expect((yield* (yield* Inbox).seatsOfTeam('t')).map((row) => row.guidance)).toEqual([
        promptA,
        fake.argvs[1]?.at(-1),
      ]);
      const rows = yield* (yield* Inbox).seatsOfTeam('t');
      expect(rows.map((row) => [row.name, row.account])).toEqual([
        ['a@t', 'work'],
        ['b@t', 'personal'],
      ]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('reports a seat on the trust dialog as blocked', () => {
    const fake = makeFake('blocked');
    return Effect.gen(function* () {
      const result = yield* up(spec);
      expect(result.seats.map((seat) => seat.state)).toEqual(['blocked', 'blocked']);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('leaves a fully live team alone', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      yield* up(spec);
      const again = yield* up(spec);
      expect(again.seats.map((seat) => seat.outcome)).toEqual(['running', 'running']);
      expect(again.seats.map((seat) => seat.cwd)).toEqual(['/wa', '/wb']);
      expect(fake.launched).toEqual(['a@t', 'b@t']);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('resumes a crashed seat with its stored cwd, account and guidance, leaving the live one', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* registerDead('a@t', '/stored', 'stored guidance', 'personal');
      yield* sessionFor('a@t', 'c1');
      yield* registerDead('b@t', '/wb', 'g');
      const result = yield* up(spec);
      expect(result.seats.map((seat) => [seat.seat, seat.outcome])).toEqual([
        ['a@t', 'resumed'],
        ['b@t', 'running'],
      ]);
      expect(result.seats[0]?.cwd).toBe('/stored');
      expect(fake.launched).toEqual(['a@t']);
      const argv = fake.argvs[0] ?? [];
      expect(argv).toContain('--personal');
      expect(argv.slice(argv.indexOf('--resume'), argv.indexOf('--resume') + 2)).toEqual(['--resume', 'c1']);
      expect(argv.at(-1)).toBe('stored guidance');
      expect((yield* inbox.seat('a@t'))?.guidance).toBe('stored guidance');
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('starts fresh after crew down, and for a seat without a row or a session id', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      yield* up(spec);
      yield* down({ team: 't' });
      const result = yield* up(spec);
      expect(result.seats.map((seat) => seat.outcome)).toEqual(['fresh', 'fresh']);
      expect(fake.argvs.slice(2).every((argv) => !argv.includes('--resume'))).toBe(true);
      expect(fake.argvs[2]?.at(-1)).toContain('Role of a.');
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('starts fresh for a dead seat with no session id', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      yield* registerDead('a@t', '/wa', 'g');
      yield* sessionFor('a@t', undefined);
      const result = yield* up(spec);
      expect(result.seats.map((seat) => seat.outcome)).toEqual(['fresh', 'fresh']);
    }).pipe(Effect.provide(fake.layer));
  });

  it.live('starts fresh from the spec when the resume dies at once', () => {
    const fake = makeFake('working', [{ _tag: 'Finished', exitCode: 1 }], undefined, undefined, undefined, 500);
    return Effect.gen(function* () {
      yield* registerDead('a@t', '/stored', 'old', 'personal');
      yield* sessionFor('a@t', 'c1');
      const result = yield* up({ ...spec, seats: spec.seats.slice(0, 1) });
      expect(result.seats[0]?.outcome).toBe('fresh_after_failed_resume');
      expect(fake.launched).toEqual(['a@t', 'a@t']);
      expect(fake.argvs[0]).toContain('--resume');
      expect(fake.argvs[1]).not.toContain('--resume');
      expect(fake.argvs[1]?.at(-1)).toContain('Role of a.');
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('checks the launcher only for seats it will launch, with the account each launches with', () => {
    const fake = makeFake('idle', [], undefined, {});
    return Effect.gen(function* () {
      yield* registerDead('a@t', '/wa', 'g');
      yield* sessionFor('a@t', 'c1');
      yield* registerDead('b@t', '/wb', 'g');
      yield* sessionFor('b@t', undefined);
      const error = yield* Effect.flip(up(spec));
      expect(error._tag).toBe('AccountNeedsLauncher');
      expect(error._tag === 'AccountNeedsLauncher' ? error.seats : []).toEqual(['b@t']);
    }).pipe(Effect.provide(fake.layer));
  });
});

const seatIn = (team: string | undefined) => ({ ...seatRecord, team });

describe('down and ps', () => {
  it.effect('kills the team seats, marks them dead and ends their sessions', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a@t', seatIn('t'));
      yield* inbox.registerSeat('b@t', seatIn('t'));
      yield* inbox.registerSeat('c@u', seatIn('u'));
      yield* inbox.openSession('a@t', 't1');
      yield* inbox.openSession('c@u', 't2');
      const result = yield* down({ team: 't' });
      expect(result).toEqual({ team: 't', seats: ['a@t', 'b@t'] });
      expect(fake.killed).toEqual(['a@t', 'b@t']);
      expect(yield* inbox.seatState('a@t')).toBe('dead');
      expect(yield* inbox.seatState('b@t')).toBe('dead');
      expect(yield* inbox.seatState('c@u')).not.toBe('dead');
      const sql = yield* SqlClient.SqlClient;
      const open = yield* sql<{ seat: string }>`SELECT seat FROM sessions WHERE ended_at IS NULL`;
      expect(open.map((row) => row.seat)).toEqual(['c@u']);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('ignores a not_found host error but still marks the seat dead', () => {
    const fake = makeFake('idle', [], undefined, undefined, new HostError({ message: 'gone', kind: 'not_found' }));
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a@t', seatIn('t'));
      expect(yield* down({ team: 't' })).toEqual({ team: 't', seats: ['a@t'] });
      expect(yield* inbox.seatState('a@t')).toBe('dead');
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('returns an empty list for an unknown team', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      expect(yield* down({ team: 'nope' })).toEqual({ team: 'nope', seats: [] });
      expect(fake.killed).toEqual([]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('ps groups seats by team with inbox counts', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a@t', seatIn('t'));
      yield* inbox.registerSeat('solo', seatIn(undefined));
      yield* inbox.seatEvent('a@t', { _tag: 'TurnStarted' });
      yield* sendMessage({ from: 'x', to: 'a@t', body: 'hi' });
      const result = yield* ps();
      expect(result.teams).toEqual([
        {
          team: 't',
          seats: [{ seat: 'a@t', state: 'busy', inbox: { queued: 1, delivered: 0, claimed: 0, done: 0 } }],
        },
        {
          team: null,
          seats: [{ seat: 'solo', state: 'busy', inbox: { queued: 0, delivered: 0, claimed: 0, done: 0 } }],
        },
      ]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('returns the stored guidance and fails for an unknown seat', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a@t', { ...seatIn('t'), guidance: 'be kind' });
      yield* inbox.registerSeat('solo', seatIn(undefined));
      expect(yield* seatGuidance('a@t')).toEqual({ seat: 'a@t', guidance: 'be kind', transcript_path: null });
      expect(yield* seatGuidance('solo')).toEqual({ seat: 'solo', guidance: null, transcript_path: null });
      yield* inbox.openSession('a@t', 't7');
      yield* sessionStart('a@t', startInput('c1', 'startup', '/x.jsonl'));
      expect(yield* seatGuidance('a@t')).toEqual({ seat: 'a@t', guidance: 'be kind', transcript_path: '/x.jsonl' });
      expect(yield* Effect.flip(seatGuidance('nope'))).toMatchObject({ _tag: 'SeatNotFound', seat: 'nope' });
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('lists a team message log', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a@t', seatIn('t'));
      yield* inbox.registerSeat('z@u', seatIn('u'));
      const sent = yield* sendMessage({ from: 'user', to: 'a@t', body: 'hi' });
      yield* sendMessage({ from: 'user', to: 'z@u', body: 'no' });
      const { messages } = yield* teamMessages('t');
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        id: Number(sent.id),
        sender: 'user',
        recipient: 'a@t',
        body: 'hi',
        delivered_at: null,
      });
      expect((yield* teamMessages('nope')).messages).toEqual([]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('lists seat mail to user in the team log', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      const inbox = yield* Inbox;
      yield* inbox.registerSeat('a@t', seatIn('t'));
      yield* sendMessage({ from: 'a@t', to: 'user', body: 'done' });
      const { messages } = yield* teamMessages('t');
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ sender: 'a@t', recipient: 'user', body: 'done' });
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('puts the message id in delivered mail', () => {
    const fake = makeFake('idle');
    return Effect.gen(function* () {
      yield* registerIdle('a');
      const sent = yield* sendMessage({ from: 'b@t', to: 'a', body: 'hello' });
      const reply = yield* promptSubmit('a');
      expect(reply.hookSpecificOutput?.additionalContext).toBe(`[crew] Message ${sent.id} from b@t:\nhello`);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('lists, claims and finishes a message', () => {
    const fake = makeFake('working');
    return Effect.gen(function* () {
      yield* registerIdle('a');
      const sent = yield* sendMessage({ from: 'b', to: 'a', body: 'hi' });
      const id = Number(sent.id);
      expect(yield* listInbox('a')).toEqual({ messages: [{ id, sender: 'b', body: 'hi', state: 'delivered' }] });
      expect(yield* claimMessage({ seat: 'a', id })).toEqual({ id, state: 'claimed' });
      expect((yield* listInbox('a')).messages[0]?.state).toBe('claimed');
      expect(yield* doneMessage({ seat: 'a', id })).toEqual({ id, state: 'done' });
      expect((yield* listInbox('a')).messages).toEqual([]);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect('maps core errors to API errors', () => {
    const fake = makeFake('working');
    return Effect.gen(function* () {
      yield* registerIdle('a');
      const sent = yield* sendMessage({ from: 'b', to: 'a', body: 'hi' });
      const id = Number(sent.id);
      yield* listInbox('a');
      const unknown = yield* Effect.flip(claimMessage({ seat: 'a', id: 999 }));
      expect(unknown._tag).toBe('InboxMessageNotFound');
      const early = yield* Effect.flip(doneMessage({ seat: 'a', id }));
      expect(early).toMatchObject({ _tag: 'InboxWrongState', state: 'delivered', expected: 'claimed' });
    }).pipe(Effect.provide(fake.layer));
  });
});
