import { PsResponse, TeamMessagesResponse } from '@rigs/api/schemas';
import { Schema } from 'effect';

/** One entry of a seat's conversation, as `readTranscript` returns it. */
export const TranscriptEntrySchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('user'), timestamp: Schema.String, text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('assistant'), timestamp: Schema.String, text: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal('tool_use'),
    timestamp: Schema.String,
    tool: Schema.String,
    input: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal('tool_result'), timestamp: Schema.String, text: Schema.String }),
]);

/** `GET /api/seats`: the daemon's `GET /seats`. */
export const SeatsResponse = PsResponse;

/** `GET /api/seats/:seat/conversation`: the seat's transcript; no entries when it has no transcript yet. */
export const ConversationResponse = Schema.Struct({
  seat: Schema.String,
  transcript_path: Schema.NullOr(Schema.String),
  entries: Schema.Array(TranscriptEntrySchema),
});
export type ConversationResponse = typeof ConversationResponse.Type;

/** `GET /api/teams/:team/messages`: the daemon's team message log. */
export const MessagesResponse = TeamMessagesResponse;

/** Body of any failed route. */
export const ErrorResponse = Schema.Struct({ error: Schema.String });
export type ErrorResponse = typeof ErrorResponse.Type;
