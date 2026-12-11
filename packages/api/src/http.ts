import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import { Schema } from 'effect';

import {
  SendRequest,
  SendResponse,
  AccountNeedsLauncher,
  DownRequest,
  DownResponse,
  InboxListResponse,
  InboxMessageNotFound,
  InboxMessageRequest,
  InboxMessageResponse,
  InboxWrongState,
  PsResponse,
  SeatGuidanceResponse,
  TeamMessagesResponse,
  SeatNotFound,
  UpRequest,
  UpResponse,
  PostToolUseInput,
  PostToolUseReply,
  SessionStartInput,
  SessionStartReply,
  StopInput,
  StopReply,
  UserPromptSubmitInput,
  UserPromptSubmitReply,
} from './schemas.ts';

export const MessagesGroup = HttpApiGroup.make('messages').add(
  HttpApiEndpoint.post('send', '/messages', { payload: SendRequest, success: SendResponse, error: SeatNotFound }),
);

export const InboxGroup = HttpApiGroup.make('inbox').add(
  HttpApiEndpoint.get('list', '/inbox', { query: { seat: Schema.String }, success: InboxListResponse }),
  HttpApiEndpoint.post('claim', '/inbox/claim', {
    payload: InboxMessageRequest,
    success: InboxMessageResponse,
    error: [InboxMessageNotFound, InboxWrongState],
  }),
  HttpApiEndpoint.post('done', '/inbox/done', {
    payload: InboxMessageRequest,
    success: InboxMessageResponse,
    error: [InboxMessageNotFound, InboxWrongState],
  }),
);

export const HooksGroup = HttpApiGroup.make('hooks').add(
  HttpApiEndpoint.post('promptSubmit', '/hooks/prompt-submit', {
    query: { seat: Schema.String },
    payload: UserPromptSubmitInput,
    success: UserPromptSubmitReply,
  }),
  HttpApiEndpoint.post('postToolUse', '/hooks/post-tool-use', {
    query: { seat: Schema.String },
    payload: PostToolUseInput,
    success: PostToolUseReply,
  }),
  HttpApiEndpoint.post('stop', '/hooks/stop', {
    query: { seat: Schema.String },
    payload: StopInput,
    success: StopReply,
  }),
  HttpApiEndpoint.post('sessionStart', '/hooks/session-start', {
    query: { seat: Schema.String },
    payload: SessionStartInput,
    success: SessionStartReply,
  }),
);

export const SeatsGroup = HttpApiGroup.make('seats').add(
  HttpApiEndpoint.get('ps', '/seats', { success: PsResponse }),
  HttpApiEndpoint.get('get', '/seats/:seat', {
    params: { seat: Schema.String },
    success: SeatGuidanceResponse,
    error: SeatNotFound,
  }),
);

export const TeamsGroup = HttpApiGroup.make('teams').add(
  HttpApiEndpoint.post('up', '/teams/up', {
    payload: UpRequest,
    success: UpResponse,
    error: AccountNeedsLauncher,
  }),
  HttpApiEndpoint.post('down', '/teams/down', { payload: DownRequest, success: DownResponse }),
  HttpApiEndpoint.get('messages', '/teams/:team/messages', {
    params: { team: Schema.String },
    success: TeamMessagesResponse,
  }),
);

export const RigsApi = HttpApi.make('rigs')
  .add(MessagesGroup)
  .add(InboxGroup)
  .add(HooksGroup)
  .add(SeatsGroup)
  .add(TeamsGroup);
