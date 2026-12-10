import { HttpApiBuilder } from 'effect/http-api';
import { Clock, Effect, Layer } from 'effect';
import { RigsApi } from '@rigs/api/http';
import {
  AccountNeedsLauncher,
  InboxMessageNotFound,
  SeatNotFound,
  InboxWrongState,
  TeamRunning,
} from '@rigs/api/schemas';
import type {
  PostToolUseInput,
  DownRequest,
  InboxMessageRequest,
  SendRequest,
  SessionStartInput,
  StopInput,
  UpRequest,
} from '@rigs/api/schemas';
import { Inbox } from '@rigs/core';
import type { Account } from '@rigs/core';
import type { MessageRow } from '@rigs/core';

import { readFileSync } from 'node:fs';

import { buildGuidance } from './guidance.ts';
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
  mail.map((message) => `[rig] Message ${message.id} from ${message.sender}:\n${message.body}`).join('\n\n');

/** The seat's delivered and claimed mail, oldest first. Queued mail becomes delivered. */
export const listInbox = Effect.fn('handlers.listInbox')(function* (seat: string) {
  const inbox = yield* Inbox;
  const mail = yield* inbox.listMail(seat);
  return {
    messages: mail.map((message) => ({
      id: message.id,
      sender: message.sender,
      body: message.body,
      state: message.state,
    })),
  };
});

/** Moves one of the seat's delivered messages to claimed. */
export const claimMessage = Effect.fn('handlers.claim')(function* (request: InboxMessageRequest) {
  const inbox = yield* Inbox;
  const row = yield* inbox.claim(request.seat, request.id).pipe(
    Effect.catchTags({
      MessageNotFound: (error) => Effect.fail(new InboxMessageNotFound({ seat: error.seat, id: error.id })),
      WrongMessageState: (error) =>
        Effect.fail(new InboxWrongState({ id: error.id, state: error.state, expected: error.expected })),
    }),
  );
  return { id: row.id, state: row.state };
});

/** Moves one of the seat's claimed messages to done. */
export const doneMessage = Effect.fn('handlers.done')(function* (request: InboxMessageRequest) {
  const inbox = yield* Inbox;
  const row = yield* inbox.done(request.seat, request.id).pipe(
    Effect.catchTags({
      MessageNotFound: (error) => Effect.fail(new InboxMessageNotFound({ seat: error.seat, id: error.id })),
      WrongMessageState: (error) =>
        Effect.fail(new InboxWrongState({ id: error.id, state: error.state, expected: error.expected })),
    }),
  );
  return { id: row.id, state: row.state };
});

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

interface StartSeatInput {
  readonly seat: string;
  readonly cwd: string;
  readonly team: string;
  readonly account?: Account | undefined;
  /** The built guidance text, passed to claude with --append-system-prompt. */
  readonly guidance: string;
}

/**
 * Registers the seat (busy), launches it, starts following its events and waits until it has settled: hc's first
 * idle or done moves it out of busy. Returns the settled state (idle, waking, blocked or dead), or the current state
 * on timeout. It never waits for a blocked seat to be unblocked.
 */
export const startSeat = Effect.fn('handlers.startSeat')(function* (request: StartSeatInput) {
  const inbox = yield* Inbox;
  const host = yield* TerminalHost;
  const follower = yield* SeatFollower;
  const config = yield* LaunchConfig;
  yield* inbox.registerSeat(request.seat, {
    cwd: request.cwd,
    runtime: 'claude-code',
    team: request.team,
    account: request.account,
    guidance: request.guidance,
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
      guidance: request.guidance,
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
    guidanceFile: seat.guidance,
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
    const roleText = yield* Effect.try({
      try: () => readFileSync(seat.guidanceFile, 'utf8'),
      catch: (error) => error,
    }).pipe(Effect.orDie);
    const guidance = buildGuidance({
      address: seat.address,
      teammates: planned.filter((other) => other !== seat).map((other) => other.address),
      rigPath: config.rigPath,
      roleText,
    });
    const started = yield* startSeat({
      seat: seat.address,
      cwd: seat.cwd,
      team: spec.team,
      account: seat.account,
      guidance,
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

/** The seat's stored guidance. An unknown seat fails with SeatNotFound. */
export const seatGuidance = Effect.fn('handlers.seatGuidance')(function* (seat: string) {
  const inbox = yield* Inbox;
  const row = yield* inbox.seat(seat);
  if (row === undefined) {
    return yield* new SeatNotFound({ seat });
  }
  return { seat: row.name, guidance: row.guidance };
});

// Errors the API does not declare (unknown seat, host or database failures) become 500s.
const MessagesLive = HttpApiBuilder.group(RigsApi, 'messages', (handlers) =>
  handlers.handle('send', ({ payload }) => sendMessage(payload).pipe(Effect.orDie)),
);
// Errors the API does not declare (database failures) become 500s.
const isUndeclared = <E extends { readonly _tag: string }>(
  error: E,
): error is Exclude<E, InboxMessageNotFound | InboxWrongState> =>
  error._tag !== 'InboxMessageNotFound' && error._tag !== 'InboxWrongState';
const InboxLive = HttpApiBuilder.group(RigsApi, 'inbox', (handlers) =>
  handlers
    .handle('list', ({ query }) => listInbox(query.seat).pipe(Effect.orDie))
    .handle('claim', ({ payload }) => claimMessage(payload).pipe(Effect.catchIf(isUndeclared, Effect.die)))
    .handle('done', ({ payload }) => doneMessage(payload).pipe(Effect.catchIf(isUndeclared, Effect.die))),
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
    .handle('ps', () => ps().pipe(Effect.orDie))
    .handle('get', ({ params }) =>
      seatGuidance(params.seat).pipe(Effect.catchIf((e) => e._tag !== 'SeatNotFound', Effect.die)),
    ),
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
export const HandlersLive = Layer.mergeAll(MessagesLive, InboxLive, HooksLive, SeatsLive, TeamsLive);
