import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import { Schema } from 'effect';

import {
  SendRequest,
  SendResponse,
  StartSeatRequest,
  StartSeatResponse,
  UserPromptSubmitInput,
  UserPromptSubmitReply,
} from './schemas.ts';

export const MessagesGroup = HttpApiGroup.make('messages').add(
  HttpApiEndpoint.post('send', '/messages', { payload: SendRequest, success: SendResponse }),
);

export const HooksGroup = HttpApiGroup.make('hooks').add(
  HttpApiEndpoint.post('promptSubmit', '/hooks/prompt-submit', {
    query: { seat: Schema.String },
    payload: UserPromptSubmitInput,
    success: UserPromptSubmitReply,
  }),
);

export const SeatsGroup = HttpApiGroup.make('seats').add(
  HttpApiEndpoint.post('start', '/seats', { payload: StartSeatRequest, success: StartSeatResponse }),
);

export const RigsApi = HttpApi.make('rigs').add(MessagesGroup).add(HooksGroup).add(SeatsGroup);
