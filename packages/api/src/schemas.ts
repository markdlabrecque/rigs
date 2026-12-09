import { Schema } from 'effect';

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

export const HookInput = Schema.Union([UserPromptSubmitInput, PostToolUseInput, StopInput]);
export type HookInput = typeof HookInput.Type;

/** Reply for `UserPromptSubmit` and `PostToolUse`: context added to the agent's turn. */
export const HookContextReply = Schema.Struct({
  hookSpecificOutput: Schema.Struct({
    hookEventName: Schema.Literals(['UserPromptSubmit', 'PostToolUse']),
    additionalContext: Schema.String,
  }),
});
export type HookContextReply = typeof HookContextReply.Type;

/** Reply for `Stop`: block to continue the turn with `reason`, or an empty object to let it end. */
export const StopReply = Schema.Union([
  Schema.Struct({ decision: Schema.Literal('block'), reason: Schema.String }),
  Schema.Struct({}),
]);
export type StopReply = typeof StopReply.Type;

/** A reply to any hook; an empty object means "nothing to add". */
export const HookReply = Schema.Union([HookContextReply, StopReply]);
export type HookReply = typeof HookReply.Type;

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

export const StartSeatRequest = Schema.Struct({
  seat: Schema.String,
  cwd: Schema.String,
});
export type StartSeatRequest = typeof StartSeatRequest.Type;

export const StartSeatResponse = Schema.Struct({
  seat: Schema.String,
  state: Schema.Literals(['busy', 'idle', 'waking', 'blocked', 'dead']),
});
export type StartSeatResponse = typeof StartSeatResponse.Type;
