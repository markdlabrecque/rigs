import { homedir } from 'node:os';
import { Effect, Schema, SchemaGetter } from 'effect';
import { TeamSpec, USER_ADDRESS } from '@crew/core';

/** Fields every Claude Code hook input carries. Unknown extra fields are ignored when decoding. */
const hookBase = {
  session_id: Schema.String,
  transcript_path: Schema.String,
  cwd: Schema.String,
  /** Per-turn id, present on every hook input. */
  prompt_id: Schema.String,
};

export const UserPromptSubmitInput = Schema.Struct({
  ...hookBase,
  hook_event_name: Schema.Literal('UserPromptSubmit'),
  prompt: Schema.String,
});
export type UserPromptSubmitInput = typeof UserPromptSubmitInput.Type;

export const PostToolUseInput = Schema.Struct({
  ...hookBase,
  hook_event_name: Schema.Literal('PostToolUse'),
  tool_name: Schema.String,
  tool_input: Schema.Unknown,
  tool_response: Schema.Unknown,
  tool_use_id: Schema.optionalKey(Schema.String),
});
export type PostToolUseInput = typeof PostToolUseInput.Type;

export const StopInput = Schema.Struct({
  ...hookBase,
  hook_event_name: Schema.Literal('Stop'),
  /** True when a Stop hook has already blocked once in this turn. */
  stop_hook_active: Schema.Boolean,
});
export type StopInput = typeof StopInput.Type;

/** SessionStart input. Carries no `prompt_id`: it fires before any turn. */
export const SessionStartInput = Schema.Struct({
  session_id: Schema.String,
  transcript_path: Schema.String,
  cwd: Schema.String,
  hook_event_name: Schema.Literal('SessionStart'),
  /** Why the session started: `startup`, `resume`, `clear` or `compact`. */
  source: Schema.String,
});
export type SessionStartInput = typeof SessionStartInput.Type;

export const HookInput = Schema.Union([UserPromptSubmitInput, PostToolUseInput, StopInput]);
export type HookInput = typeof HookInput.Type;

/**
 * Wraps a reply struct so unknown keys are an error on decode and on encode. Effect Schema strips them by default,
 * and has no schema-level switch for `onExcessProperty`, so the inner struct is run with it set to `error`.
 */
const strictReply = <S extends Schema.Codec<unknown, unknown>>(inner: S) => {
  // A declared (opaque) target, so the target side neither strips unknown keys nor pre-empts the inner codec's
  // error message. The getters below do the real validation, so the guard only narrows the type.
  const target = Schema.declare((input: unknown): input is S['Type'] => typeof input === 'object' && input !== null);
  return Schema.Unknown.pipe(
    Schema.decodeTo(target, {
      decode: SchemaGetter.transformEffect((input: unknown, options) =>
        Schema.decodeUnknownEffect(inner)(input, { ...options, onExcessProperty: 'error' }).pipe(
          Effect.mapError((error) => error.issue),
        ),
      ),
      encode: SchemaGetter.transformEffect((input: unknown, options) =>
        Schema.encodeUnknownEffect(inner)(input, { ...options, onExcessProperty: 'error' }).pipe(
          Effect.mapError((error) => error.issue),
        ),
      ),
    }),
  );
};

/** Reply for `UserPromptSubmit`: context added to the agent's turn, or `{}` to add nothing. Unknown keys are rejected. */
export const UserPromptSubmitReply = strictReply(
  Schema.Struct({
    hookSpecificOutput: Schema.optionalKey(
      Schema.Struct({
        hookEventName: Schema.Literal('UserPromptSubmit'),
        additionalContext: Schema.String,
      }),
    ),
  }),
);
export type UserPromptSubmitReply = typeof UserPromptSubmitReply.Type;

/** Reply for `PostToolUse`: context added to the agent's turn, or `{}` to add nothing. Unknown keys are rejected. */
export const PostToolUseReply = strictReply(
  Schema.Struct({
    hookSpecificOutput: Schema.optionalKey(
      Schema.Struct({
        hookEventName: Schema.Literal('PostToolUse'),
        additionalContext: Schema.String,
      }),
    ),
  }),
);
export type PostToolUseReply = typeof PostToolUseReply.Type;

/** Reply for `Stop`: `{decision:'block', reason}` to continue the turn, or `{}` to let it end. Unknown keys are rejected. */
export const StopReply = strictReply(
  Schema.Struct({
    decision: Schema.optionalKey(Schema.Literal('block')),
    reason: Schema.optionalKey(Schema.String),
  }),
);
export type StopReply = typeof StopReply.Type;

/** Reply for `SessionStart`: always `{}`. Unknown keys are rejected. */
export const SessionStartReply = strictReply(Schema.Record(Schema.String, Schema.Never));
export type SessionStartReply = typeof SessionStartReply.Type;

/** The person, as sender (crew send without CREW_SEAT, and the crew ui page) and as address. */
export const USER_SENDER = USER_ADDRESS;

export const SendRequest = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  body: Schema.String,
});
export type SendRequest = typeof SendRequest.Type;

export const SendResponse = Schema.Struct({
  id: Schema.String,
  state: Schema.Literals(['queued', 'delivered', 'claimed', 'done']),
});
export type SendResponse = typeof SendResponse.Type;

/** `POST /teams/up` takes the decoded team spec, with paths already resolved. */
export const UpRequest = TeamSpec;
export type UpRequest = typeof UpRequest.Type;

export const UpResponse = Schema.Struct({
  team: Schema.String,
  seats: Schema.Array(
    Schema.Struct({
      /** The seat's address, `name@team`. */
      seat: Schema.String,
      state: Schema.Literals(['busy', 'idle', 'waking', 'blocked', 'dead']),
      cwd: Schema.String,
      /** What `up` did: left a live seat, resumed or freshly started a dead one, or started fresh after a failed resume. */
      outcome: Schema.Literals(['resumed', 'fresh', 'fresh_after_failed_resume', 'running']),
    }),
  ),
});
export type UpResponse = typeof UpResponse.Type;

export const DownRequest = Schema.Struct({ team: Schema.String });
export type DownRequest = typeof DownRequest.Type;

export const DownResponse = Schema.Struct({
  team: Schema.String,
  /** The seats `down` stopped, by address. Empty for an unknown team. */
  seats: Schema.Array(Schema.String),
});
export type DownResponse = typeof DownResponse.Type;

const MessageStateSchema = Schema.Literals(['queued', 'delivered', 'claimed', 'done']);

/** `GET /teams/:team/messages`: every message to or from the team's seats, oldest first. */
export const TeamMessagesResponse = Schema.Struct({
  messages: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      sender: Schema.String,
      recipient: Schema.String,
      body: Schema.String,
      state: MessageStateSchema,
      created_at: Schema.Number,
      delivered_at: Schema.NullOr(Schema.Number),
    }),
  ),
});
export type TeamMessagesResponse = typeof TeamMessagesResponse.Type;

/** `GET /inbox`: the seat's delivered and claimed mail, oldest first. Queued mail is marked delivered by the call. */
export const InboxListResponse = Schema.Struct({
  messages: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      sender: Schema.String,
      body: Schema.String,
      state: MessageStateSchema,
    }),
  ),
});
export type InboxListResponse = typeof InboxListResponse.Type;

/** Body of `POST /inbox/claim` and `POST /inbox/done`: one of the seat's messages. */
export const InboxMessageRequest = Schema.Struct({ seat: Schema.String, id: Schema.Number });
export type InboxMessageRequest = typeof InboxMessageRequest.Type;

/** The message after `claim` or `done`. */
export const InboxMessageResponse = Schema.Struct({ id: Schema.Number, state: MessageStateSchema });
export type InboxMessageResponse = typeof InboxMessageResponse.Type;

const SeatStateSchema = Schema.Literals(['busy', 'idle', 'waking', 'blocked', 'dead']);

/** `GET /seats`: every seat, grouped by team. Seats with no team are in the group whose `team` is null. */
export const PsResponse = Schema.Struct({
  teams: Schema.Array(
    Schema.Struct({
      team: Schema.NullOr(Schema.String),
      seats: Schema.Array(
        Schema.Struct({
          seat: Schema.String,
          state: SeatStateSchema,
          inbox: Schema.Struct({
            queued: Schema.Number,
            delivered: Schema.Number,
            claimed: Schema.Number,
            done: Schema.Number,
          }),
        }),
      ),
    }),
  ),
});
export type PsResponse = typeof PsResponse.Type;

/** A seat's stored guidance; null when the seat has none. */
export const SeatGuidanceResponse = Schema.Struct({
  seat: Schema.String,
  guidance: Schema.NullOr(Schema.String),
  transcript_path: Schema.NullOr(Schema.String),
});
export type SeatGuidanceResponse = typeof SeatGuidanceResponse.Type;

/** The seat is not registered. */
export class SeatNotFound extends Schema.TaggedError<SeatNotFound>()(
  'SeatNotFound',
  { seat: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message() {
    return `no such seat: ${this.seat}`;
  }
}

/** `up` needs an account pin, which only the launcher (`CREW_CLAUDE`) understands. Nothing was started. */
export class AccountNeedsLauncher extends Schema.TaggedError<AccountNeedsLauncher>()(
  'AccountNeedsLauncher',
  { seats: Schema.Array(Schema.String), message: Schema.String },
  { httpApiStatus: 400 },
) {}

/** The id is unknown, or the message belongs to another seat. */
export class InboxMessageNotFound extends Schema.TaggedError<InboxMessageNotFound>()(
  'InboxMessageNotFound',
  { seat: Schema.String, id: Schema.Number },
  { httpApiStatus: 404 },
) {}

/** The message is not in the state the move needs (`claim` needs delivered, `done` needs claimed). */
export class InboxWrongState extends Schema.TaggedError<InboxWrongState>()(
  'InboxWrongState',
  { id: Schema.Number, state: MessageStateSchema, expected: MessageStateSchema },
  { httpApiStatus: 409 },
) {}

/**
 * Where the daemon listens: `CREW_SOCKET` if set, else `crew.sock` under `XDG_RUNTIME_DIR`, else under `/tmp`.
 * Takes the environment as a parameter so callers and tests control it.
 */
export const resolveSocketPath = (env: Readonly<Record<string, string | undefined>>): string => {
  const explicit = env['CREW_SOCKET'];
  if (explicit !== undefined && explicit !== '') {
    return explicit;
  }
  const runtimeDir = env['XDG_RUNTIME_DIR'];
  return `${runtimeDir !== undefined && runtimeDir !== '' ? runtimeDir : '/tmp'}/crew.sock`;
};

/** The hc session Crew's seats live in: `HC_SESSION` if set, else `crew`, never the person's default session. */
export const resolveHcSession = (env: Readonly<Record<string, string | undefined>>): string =>
  env['HC_SESSION'] ?? 'crew';

/**
 * The folder for daemon state (database, pid file, log): `CREW_STATE_DIR` if set, else `crew` under
 * `XDG_STATE_HOME`, else `~/.local/state/crew`.
 */
export const resolveStateDir = (env: Readonly<Record<string, string | undefined>>): string => {
  const explicit = env['CREW_STATE_DIR'];
  if (explicit !== undefined) {
    return explicit;
  }
  const stateHome = env['XDG_STATE_HOME'];
  return `${stateHome !== undefined ? stateHome : `${homedir()}/.local/state`}/crew`;
};
