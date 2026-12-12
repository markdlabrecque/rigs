import {
  InboxListResponse,
  InboxMessageResponse,
  PsResponse,
  SendResponse,
  TeamMessagesResponse,
} from '@rigs/api/schemas';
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

/** `POST /api/seats/:seat/messages`: the text to send to the seat as `user`; empty or whitespace-only text is refused. */
export const SendToSeatRequest = Schema.Struct({
  body: Schema.String.check(Schema.makeFilter((text) => text.trim() !== '' || 'body must not be empty')),
});
export type SendToSeatRequest = typeof SendToSeatRequest.Type;

/** `POST /api/seats/:seat/messages`: the daemon's send response. */
export const SendToSeatResponse = SendResponse;

/** `GET /api/user/messages`: the daemon's inbox for `user` (delivered and claimed mail). */
export const UserMailResponse = InboxListResponse;

/** `POST /api/user/messages/:id/done`: the message after it is marked done. */
export const MarkDoneResponse = InboxMessageResponse;

/** Body of any failed route. */
export const ErrorResponse = Schema.Struct({ error: Schema.String });
export type ErrorResponse = typeof ErrorResponse.Type;
