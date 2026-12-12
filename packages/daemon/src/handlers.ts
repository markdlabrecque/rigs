import { HttpApiBuilder } from 'effect/http-api';
import { Clock, Effect, Layer } from 'effect';
import { CrewApi } from '@crew/api/http';
import { AccountNeedsLauncher, InboxMessageNotFound, SeatNotFound, InboxWrongState } from '@crew/api/schemas';
import type {
  PostToolUseInput,
  DownRequest,
  InboxMessageRequest,
  SendRequest,
  SessionStartInput,
  StopInput,
  UpRequest,
} from '@crew/api/schemas';
import { Inbox } from '@crew/core';
import type { Account } from '@crew/core';
import type { MessageRow, SeatRow } from '@crew/core';

import { readFileSync } from 'node:fs';

import { buildGuidance } from './guidance.ts';
import { DOORBELL_LINE, SeatFollower } from './events.ts';

export { DOORBELL_LINE };
import { TerminalHost } from './host/index.ts';
import { claudeCodeArgv, LaunchConfig } from './runtime/claude-code.ts';

export const sendMessage = Effect.fn('handlers.send')(function* (request: SendRequest) {
  const inbox = yield* Inbox;
  const follower = yield* SeatFollower;
  const result = yield* inbox
    .send(request.to, request.from, request.body)
    .pipe(Effect.catchTag('SeatNotFound', (e) => Effect.fail(new SeatNotFound({ seat: e.seat }))));
  if (result.action._tag === 'RingDoorbell') {
    yield* follower.ring(request.to);
  }
  return { id: String(result.id), state: 'queued' as const };
});

const formatMail = (mail: ReadonlyArray<MessageRow>): string =>
  mail.map((message) => `[crew] Message ${message.id} from ${message.sender}:\n${message.body}`).join('\n\n');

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
  const recorded = yield* inbox.recordSession(seat, input.session_id, input.transcript_path);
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
  /** The Claude session to resume; when set, claude starts with `--resume <id>`. */
  readonly sessionId?: string | undefined;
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
      sessionId: request.sessionId,
    }),
  });
  yield* inbox.openSession(request.seat, launched.terminal);
  yield* follower.follow(request.seat);
  const timeout = config.settleTimeoutMillis ?? DEFAULT_SETTLE_TIMEOUT_MILLIS;
  const started = yield* Clock.currentTimeMillis;
  // The follower's subscription may not be live yet, so the first turn end can be missed: ask the host as well.
  yield* follower.sync(request.seat);
  let state = yield* inbox.seatState(request.seat);
  while (state === 'busy' && (yield* Clock.currentTimeMillis) - started < timeout) {
    yield* Effect.sleep(SETTLE_POLL);
    yield* follower.sync(request.seat);
    state = yield* inbox.seatState(request.seat);
  }
  return { seat: request.seat, state: state ?? ('idle' as const) };
});

/**
 * Starts a dead seat again with `--resume <sessionId>` using its stored cwd (or the fallback), account and guidance.
 * Returns the settled start result plus the cwd used.
 */
export const resumeSeat = Effect.fn('handlers.resumeSeat')(function* (
  row: SeatRow,
  team: string,
  sessionId: string,
  cwd: string,
) {
  const started = yield* startSeat({
    seat: row.name,
    cwd,
    team,
    account: row.account ?? undefined,
    guidance: row.guidance ?? '',
    sessionId,
  });
  return { ...started, cwd };
});

/**
 * Resumes every dead seat of a team whose latest session has a Claude session id and was not stopped by `crew down`.
 * A pinned seat without the launcher is skipped with a warning; a resume that ends dead is left dead. One seat's
 * failure never stops the rest.
 */
export const restoreSeats = Effect.fn('handlers.restoreSeats')(function* () {
  const inbox = yield* Inbox;
  const config = yield* LaunchConfig;
  for (const snapshot of yield* inbox.seats()) {
    if (snapshot.state !== 'dead' || snapshot.team === null) {
      continue;
    }
    const name = snapshot.name;
    yield* Effect.gen(function* () {
      // Re-read: earlier resumes can take minutes, and a crew up may have resumed this seat meanwhile.
      const row = yield* inbox.seat(name);
      if (row === undefined || row.state !== 'dead' || row.team === null) {
        return;
      }
      const team = row.team;
      if (row.cwd === null) {
        yield* Effect.logWarning(`not resuming ${row.name}: it has no stored cwd`);
        return;
      }
      const sessionId = yield* inbox.resumeSessionId(row.name);
      if (sessionId === undefined) {
        return;
      }
      if (row.account !== null && config.env['CREW_CLAUDE'] === undefined) {
        yield* Effect.logWarning(`not resuming ${row.name}: its account pin needs CREW_CLAUDE to be set`);
        return;
      }
      const resumed = yield* resumeSeat(row, team, sessionId, row.cwd);
      if (resumed.state === 'dead') {
        yield* Effect.logWarning(`resume of ${row.name} ended dead; it stays dead until crew up`);
        return;
      }
      yield* Effect.logInfo(`resumed ${row.name} (${resumed.state})`);
    }).pipe(Effect.catchCause((cause) => Effect.logWarning(`could not resume ${name}`, cause)));
  }
});

interface PlannedSeat {
  readonly address: string;
  readonly cwd: string;
  readonly account: Account | undefined;
  readonly guidanceFile: string;
  /** The seat's row when it is live. */
  readonly row: SeatRow | undefined;
  readonly resume: { readonly row: SeatRow; readonly sessionId: string } | undefined;
}

/**
 * Brings a team up from a decoded spec, seats in spec order, as `name@team`. A live seat (registered, not dead) is
 * left alone (`running`). A dead seat with a resumable session is started again with `--resume` using its stored cwd,
 * account and guidance (`resumed`); if that resume dies at once it is started fresh from the spec
 * (`fresh_after_failed_resume`). Any other seat starts fresh from the spec (`fresh`). Refuses, starting nothing, when a
 * seat to launch needs an account pin but there is no launcher.
 */
export const up = Effect.fn('handlers.up')(function* (spec: UpRequest) {
  const inbox = yield* Inbox;
  const config = yield* LaunchConfig;
  const rows = new Map((yield* inbox.seatsOfTeam(spec.team)).map((row): [string, SeatRow] => [row.name, row]));
  const planned: Array<PlannedSeat> = [];
  for (const seat of spec.seats) {
    const address = `${seat.name}@${spec.team}`;
    const row = rows.get(address);
    const live = row !== undefined && row.state !== 'dead';
    const sessionId = row !== undefined && !live ? yield* inbox.resumeSessionId(address) : undefined;
    const resume = row !== undefined && sessionId !== undefined ? { row, sessionId } : undefined;
    planned.push({
      address,
      cwd: seat.cwd,
      account: seat.account ?? spec.account,
      guidanceFile: seat.guidance,
      row: live ? row : undefined,
      resume,
    });
  }
  const pinned = planned.filter(
    (seat) =>
      seat.row === undefined &&
      (seat.resume === undefined ? seat.account : (seat.resume.row.account ?? undefined)) !== undefined,
  );
  if (pinned.length > 0 && config.env['CREW_CLAUDE'] === undefined) {
    return yield* new AccountNeedsLauncher({
      seats: pinned.map((seat) => seat.address),
      message:
        'an account pin needs CREW_CLAUDE (the launcher) to be set for the daemon: plain claude does not accept --work or --personal',
    });
  }
  const startFresh = (seat: PlannedSeat) =>
    Effect.gen(function* () {
      const roleText = yield* Effect.try({
        try: () => readFileSync(seat.guidanceFile, 'utf8'),
        catch: (error) => error,
      }).pipe(Effect.orDie);
      const guidance = buildGuidance({
        address: seat.address,
        teammates: planned.flatMap((other) => (other === seat ? [] : [other.address])),
        crewPath: config.crewPath,
        roleText,
      });
      return yield* startSeat({
        seat: seat.address,
        cwd: seat.cwd,
        team: spec.team,
        account: seat.account,
        guidance,
      });
    });
  const seats = [];
  for (const seat of planned) {
    if (seat.row !== undefined) {
      seats.push({
        seat: seat.address,
        state: seat.row.state,
        cwd: seat.row.cwd ?? seat.cwd,
        outcome: 'running' as const,
      });
      continue;
    }
    if (seat.resume !== undefined) {
      const { row, sessionId } = seat.resume;
      const resumed = yield* resumeSeat(row, spec.team, sessionId, row.cwd ?? seat.cwd);
      const cwd = resumed.cwd;
      if (resumed.state !== 'dead') {
        seats.push({ seat: resumed.seat, state: resumed.state, cwd, outcome: 'resumed' as const });
        continue;
      }
      const started = yield* startFresh(seat);
      seats.push({
        seat: started.seat,
        state: started.state,
        cwd: seat.cwd,
        outcome: 'fresh_after_failed_resume' as const,
      });
      continue;
    }
    const started = yield* startFresh(seat);
    seats.push({ seat: started.seat, state: started.state, cwd: seat.cwd, outcome: 'fresh' as const });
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
  const transcriptPath = yield* inbox.latestTranscriptPath(seat);
  return { seat: row.name, guidance: row.guidance, transcript_path: transcriptPath ?? null };
});

/** Every message to or from the team's seats, oldest first. */
export const teamMessages = Effect.fn('handlers.teamMessages')(function* (team: string) {
  const inbox = yield* Inbox;
  const rows = yield* inbox.teamMessages(team);
  return {
    messages: rows.map((row) => ({
      id: row.id,
      sender: row.sender,
      recipient: row.seat,
      body: row.body,
      state: row.state,
      created_at: row.created_at,
      delivered_at: row.delivered_at,
    })),
  };
});

// An unknown seat is a declared 404; other errors (host or database failures) become 500s.
const MessagesLive = HttpApiBuilder.group(CrewApi, 'messages', (handlers) =>
  handlers.handle('send', ({ payload }) =>
    sendMessage(payload).pipe(Effect.catchIf((e) => e._tag !== 'SeatNotFound', Effect.die)),
  ),
);
// Errors the API does not declare (database failures) become 500s.
const isUndeclared = <E extends { readonly _tag: string }>(
  error: E,
): error is Exclude<E, InboxMessageNotFound | InboxWrongState> =>
  error._tag !== 'InboxMessageNotFound' && error._tag !== 'InboxWrongState';
const InboxLive = HttpApiBuilder.group(CrewApi, 'inbox', (handlers) =>
  handlers
    .handle('list', ({ query }) => listInbox(query.seat).pipe(Effect.orDie))
    .handle('claim', ({ payload }) => claimMessage(payload).pipe(Effect.catchIf(isUndeclared, Effect.die)))
    .handle('done', ({ payload }) => doneMessage(payload).pipe(Effect.catchIf(isUndeclared, Effect.die))),
);
const HooksLive = HttpApiBuilder.group(CrewApi, 'hooks', (handlers) =>
  handlers
    .handle('promptSubmit', ({ query }) => promptSubmit(query.seat).pipe(Effect.orDie))
    .handle('postToolUse', ({ query, payload }) => postToolUse(query.seat, payload).pipe(Effect.orDie))
    .handle('sessionStart', ({ query, payload }) => sessionStart(query.seat, payload).pipe(Effect.orDie))
    .handle('stop', ({ query, payload }) => stop(query.seat, payload).pipe(Effect.orDie)),
);
const SeatsLive = HttpApiBuilder.group(CrewApi, 'seats', (handlers) =>
  handlers
    .handle('ps', () => ps().pipe(Effect.orDie))
    .handle('get', ({ params }) =>
      seatGuidance(params.seat).pipe(Effect.catchIf((e) => e._tag !== 'SeatNotFound', Effect.die)),
    ),
);

const TeamsLive = HttpApiBuilder.group(CrewApi, 'teams', (handlers) =>
  handlers
    .handle('up', ({ payload }) =>
      up(payload).pipe(
        Effect.catch((error) => (error._tag === 'AccountNeedsLauncher' ? Effect.fail(error) : Effect.die(error))),
      ),
    )
    .handle('down', ({ payload }) => down(payload).pipe(Effect.orDie))
    .handle('messages', ({ params }) => teamMessages(params.team).pipe(Effect.orDie)),
);

/** The API's handlers. Needs `Inbox`, `TerminalHost`, `SeatFollower` and `LaunchConfig`. */
export const HandlersLive = Layer.mergeAll(MessagesLive, InboxLive, HooksLive, SeatsLive, TeamsLive);
