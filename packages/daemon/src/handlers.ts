import { HttpApiBuilder } from 'effect/http-api';
import { Effect, Layer } from 'effect';
import { RigsApi } from '@rigs/api/http';
import type { SendRequest, StartSeatRequest } from '@rigs/api/schemas';
import { Inbox } from '@rigs/core';
import type { MessageRow } from '@rigs/core';

import { SeatFollower } from './events.ts';
import { TerminalHost } from './host/index.ts';

/** The only text the doorbell types. It never carries a message body. */
export const DOORBELL_LINE = '[rig] You have new messages.';

/** hc statuses that mean the seat is waiting for input. */
const READY = new Set(['idle', 'done']);

/** Types the doorbell if hc says the seat is waiting for input. A host failure is logged: the mail is queued anyway. */
const ringDoorbell = (seat: string) =>
  Effect.gen(function* () {
    const host = yield* TerminalHost;
    const status = yield* host.status(seat);
    if (status.live && status.status !== null && READY.has(status.status)) {
      yield* host.send(seat, DOORBELL_LINE);
    }
  }).pipe(Effect.catch((error) => Effect.logWarning(`doorbell for ${seat} failed: ${error.message}`)));

export const sendMessage = Effect.fn('handlers.send')(function* (request: SendRequest) {
  const inbox = yield* Inbox;
  const result = yield* inbox.send(request.to, request.from, request.body);
  if (result.action._tag === 'RingDoorbell') {
    yield* ringDoorbell(request.to);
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

/**
 * Registers the seat, launches it and starts following its events. A seat that is already blocked at launch (the
 * trust dialog) is reported as blocked; the daemon does not wait for it.
 */
export const startSeat = Effect.fn('handlers.startSeat')(function* (request: StartSeatRequest) {
  const inbox = yield* Inbox;
  const host = yield* TerminalHost;
  const follower = yield* SeatFollower;
  yield* inbox.registerSeat(request.seat);
  yield* host.launch({ seat: request.seat, cwd: request.cwd });
  yield* follower.follow(request.seat);
  const status = yield* host.status(request.seat);
  if (status.status === 'blocked') {
    yield* inbox.seatEvent(request.seat, { _tag: 'Blocked' });
  }
  const state = yield* inbox.seatState(request.seat);
  return { seat: request.seat, state: state ?? ('idle' as const) };
});

// Errors the API does not declare (unknown seat, host or database failures) become 500s.
const MessagesLive = HttpApiBuilder.group(RigsApi, 'messages', (handlers) =>
  handlers.handle('send', ({ payload }) => sendMessage(payload).pipe(Effect.orDie)),
);
const HooksLive = HttpApiBuilder.group(RigsApi, 'hooks', (handlers) =>
  handlers.handle('promptSubmit', ({ query }) => promptSubmit(query.seat).pipe(Effect.orDie)),
);
const SeatsLive = HttpApiBuilder.group(RigsApi, 'seats', (handlers) =>
  handlers.handle('start', ({ payload }) => startSeat(payload).pipe(Effect.orDie)),
);

/** The API's handlers. Needs `Inbox`, `TerminalHost` and `SeatFollower`. */
export const HandlersLive = Layer.mergeAll(MessagesLive, HooksLive, SeatsLive);
