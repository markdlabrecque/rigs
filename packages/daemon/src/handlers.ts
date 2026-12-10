import { HttpApiBuilder } from 'effect/http-api';
import { Clock, Effect, Layer } from 'effect';
import { RigsApi } from '@rigs/api/http';
import { AccountNeedsLauncher, TeamRunning } from '@rigs/api/schemas';
import type {
  PostToolUseInput,
  DownRequest,
  SendRequest,
  SessionStartInput,
  StartSeatRequest,
  StopInput,
  UpRequest,
} from '@rigs/api/schemas';
import { Inbox } from '@rigs/core';
import type { MessageRow } from '@rigs/core';

import { DOORBELL_LINE, SeatFollower } from './events.ts';

export { DOORBELL_LINE };
import { TerminalHost } from './host/index.ts';
import { claudeCodeArgv, LaunchConfig } from './runtime/claude-code.ts';

export const sendMessage = Effect.fn('handlers.send')(function* (request: SendRequest) {
  const inbox = yield* Inbox;
  const follower = yield* SeatFollower;
  const result = yield* inbox.send(request.to, request.from, request.body);
  if (result.action._tag === 'RingDoorbell') {
    yield* follower.ring(request.to);
  }
  return { id: String(result.id), state: 'queued' as const };
});

const formatMail = (mail: ReadonlyArray<MessageRow>): string =>
  mail.map((message) => `[rig] Message from ${message.sender}:\n${message.body}`).join('\n\n');

export const promptSubmit = Effect.fn('handlers.promptSubmit')(function* (seat: string) {
  const inbox = yield* Inbox;
  const mail = yield* inbox.promptSubmitted(seat);
  if (mail.length === 0) {
    return {};
  }
  return {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit' as const, additionalContext: formatMail(mail) },
  };
});

/** Mail for a busy seat, handed back to the PostToolUse hook as context. Never typed into the terminal. */
export const postToolUse = Effect.fn('handlers.postToolUse')(function* (seat: string, input: PostToolUseInput) {
  const inbox = yield* Inbox;
  const mail = yield* inbox.takeMail(seat, { kind: 'PostToolUse', promptId: input.prompt_id });
  if (mail.length === 0) {
    return {};
  }
  return {
    hookSpecificOutput: { hookEventName: 'PostToolUse' as const, additionalContext: formatMail(mail) },
  };
});

/** Mail for a seat about to stop: blocks the stop with the mail as the reason, up to the cap per prompt. */
export const stop = Effect.fn('handlers.stop')(function* (seat: string, input: StopInput) {
  const inbox = yield* Inbox;
  const mail = yield* inbox.takeMail(seat, { kind: 'Stop', promptId: input.prompt_id });
  if (mail.length === 0) {
    return {};
  }
  return { decision: 'block' as const, reason: formatMail(mail) };
});

/** Records the Claude session id on the seat's open session. A seat with no open session is logged and ignored. */
export const sessionStart = Effect.fn('handlers.sessionStart')(function* (seat: string, input: SessionStartInput) {
  const inbox = yield* Inbox;
  const recorded = yield* inbox.recordSessionId(seat, input.session_id);
  if (!recorded) {
    yield* Effect.logWarning(`SessionStart for ${seat} ignored: no open session`);
  }
  return {};
});

export const DEFAULT_SETTLE_TIMEOUT_MILLIS = 120_000;
const SETTLE_POLL = '250 millis';

/**
 * Registers the seat (busy), launches it, starts following its events and waits until it has settled: hc's first
 * idle or done moves it out of busy. Returns the settled state (idle, waking, blocked or dead), or the current state
 * on timeout. It never waits for a blocked seat to be unblocked.
 */
export const startSeat = Effect.fn('handlers.startSeat')(function* (request: StartSeatRequest) {
  const inbox = yield* Inbox;
  const host = yield* TerminalHost;
  const follower = yield* SeatFollower;
  const config = yield* LaunchConfig;
  yield* inbox.registerSeat(request.seat, {
    cwd: request.cwd,
    runtime: 'claude-code',
    team: request.team,
    account: request.account,
  });
  const launched = yield* host.launch({
    seat: request.seat,
    cwd: request.cwd,
    argv: claudeCodeArgv({
      seat: request.seat,
      settingsFile: config.settingsFile,
      socket: config.socket,
      env: config.env,
      account: request.account,
    }),
  });
  yield* inbox.openSession(request.seat, launched.terminal);
  yield* follower.follow(request.seat);
  const timeout = config.settleTimeoutMillis ?? DEFAULT_SETTLE_TIMEOUT_MILLIS;
  const started = yield* Clock.currentTimeMillis;
  // The follower's subscription may not be live yet, so the first turn end can be missed: ask the host as well.
  const syncFromHost = Effect.gen(function* () {
    const status = yield* host.status(request.seat);
    if (status.status === 'blocked') {
      yield* follower.apply(request.seat, { _tag: 'Blocked' });
    } else if (status.status === 'idle' || status.status === 'done') {
      yield* follower.apply(request.seat, { _tag: 'TurnEnded' });
    }
  });
  yield* syncFromHost;
  let state = yield* inbox.seatState(request.seat);
  while (state === 'busy' && (yield* Clock.currentTimeMillis) - started < timeout) {
    yield* Effect.sleep(SETTLE_POLL);
    yield* syncFromHost;
    state = yield* inbox.seatState(request.seat);
  }
  return { seat: request.seat, state: state ?? ('idle' as const) };
});

/**
 * Starts every seat of a decoded team spec, in order, as `name@team`. Refuses, starting nothing, when a seat needs an
 * account pin but there is no launcher, or when any seat of the team is registered and not dead.
 */
export const up = Effect.fn('handlers.up')(function* (spec: UpRequest) {
  const inbox = yield* Inbox;
  const config = yield* LaunchConfig;
  const planned = spec.seats.map((seat) => ({
    address: `${seat.name}@${spec.team}`,
    cwd: seat.cwd,
    account: seat.account ?? spec.account,
  }));
  const pinned = planned.filter((seat) => seat.account !== undefined);
  if (pinned.length > 0 && config.env['RIGS_CLAUDE'] === undefined) {
    return yield* new AccountNeedsLauncher({
      seats: pinned.map((seat) => seat.address),
      message:
        'an account pin needs RIGS_CLAUDE (the launcher) to be set for the daemon: plain claude does not accept --work or --personal',
    });
  }
  const running = (yield* inbox.seatsOfTeam(spec.team)).filter((row) => row.state !== 'dead');
  if (running.length > 0) {
    return yield* new TeamRunning({ team: spec.team, seats: running.map((row) => row.name) });
  }
  const seats = [];
  for (const seat of planned) {
    const started = yield* startSeat({
      seat: seat.address,
      cwd: seat.cwd,
      team: spec.team,
      account: seat.account,
    });
    seats.push({ seat: started.seat, state: started.state, cwd: seat.cwd });
  }
  return { team: spec.team, seats };
});

/**
 * Stops every live seat of a team: kills its terminal (a terminal the host no longer knows is fine), closes its open
 * sessions and marks it dead. Returns the seats it stopped; an unknown team gives an empty list.
 */
export const down = Effect.fn('handlers.down')(function* (request: DownRequest) {
  const inbox = yield* Inbox;
  const host = yield* TerminalHost;
  const stopped: Array<string> = [];
  for (const row of yield* inbox.seatsOfTeam(request.team)) {
    if (row.state === 'dead') {
      continue;
    }
    yield* host.kill(row.name).pipe(
      Effect.catchIf(
        (error) => error.kind === 'not_found',
        () => Effect.void,
      ),
    );
    yield* inbox.endSessions(row.name);
    stopped.push(row.name);
  }
  return { team: request.team, seats: stopped };
});

/** Every seat with its state and inbox counts by message state, grouped by team; teamless seats are one group. */
export const ps = Effect.fn('handlers.ps')(function* () {
  const inbox = yield* Inbox;
  const rows = yield* inbox.seats();
  const counts = yield* inbox.messageCounts();
  const groups = new Map<
    string | null,
    Array<{
      seat: string;
      state: (typeof rows)[number]['state'];
      inbox: Record<'queued' | 'delivered' | 'claimed' | 'done', number>;
    }>
  >();
  for (const row of rows) {
    const group = groups.get(row.team) ?? [];
    group.push({
      seat: row.name,
      state: row.state,
      inbox: counts[row.name] ?? { queued: 0, delivered: 0, claimed: 0, done: 0 },
    });
    groups.set(row.team, group);
  }
  return { teams: [...groups].map(([team, seats]) => ({ team, seats })) };
});

// Errors the API does not declare (unknown seat, host or database failures) become 500s.
const MessagesLive = HttpApiBuilder.group(RigsApi, 'messages', (handlers) =>
  handlers.handle('send', ({ payload }) => sendMessage(payload).pipe(Effect.orDie)),
);
const HooksLive = HttpApiBuilder.group(RigsApi, 'hooks', (handlers) =>
  handlers
    .handle('promptSubmit', ({ query }) => promptSubmit(query.seat).pipe(Effect.orDie))
    .handle('postToolUse', ({ query, payload }) => postToolUse(query.seat, payload).pipe(Effect.orDie))
    .handle('sessionStart', ({ query, payload }) => sessionStart(query.seat, payload).pipe(Effect.orDie))
    .handle('stop', ({ query, payload }) => stop(query.seat, payload).pipe(Effect.orDie)),
);
const SeatsLive = HttpApiBuilder.group(RigsApi, 'seats', (handlers) =>
  handlers
    .handle('start', ({ payload }) => startSeat(payload).pipe(Effect.orDie))
    .handle('ps', () => ps().pipe(Effect.orDie)),
);

const TeamsLive = HttpApiBuilder.group(RigsApi, 'teams', (handlers) =>
  handlers
    .handle('up', ({ payload }) =>
      up(payload).pipe(
        Effect.catch((error) =>
          error._tag === 'TeamRunning' || error._tag === 'AccountNeedsLauncher'
            ? Effect.fail(error)
            : Effect.die(error),
        ),
      ),
    )
    .handle('down', ({ payload }) => down(payload).pipe(Effect.orDie)),
);

/** The API's handlers. Needs `Inbox`, `TerminalHost`, `SeatFollower` and `LaunchConfig`. */
export const HandlersLive = Layer.mergeAll(MessagesLive, HooksLive, SeatsLive, TeamsLive);
