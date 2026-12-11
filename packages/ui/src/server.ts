import { makeClient, withDaemon } from '@rigs/api/client';
import { USER_SENDER } from '@rigs/api/schemas';
import { Effect, Schema } from 'effect';
import {
  ConversationResponse,
  MarkDoneResponse,
  MessagesResponse,
  SeatsResponse,
  SendToSeatRequest,
  SendToSeatResponse,
  UserMailResponse,
} from './api.ts';
import indexHtml from './page/index.html';
import { readTranscript } from './transcript.ts';

export const DEFAULT_UI_PORT = 7420;
const HOSTNAME = '127.0.0.1';

/** The port from `RIGS_UI_PORT` (an integer 0-65535), else 7420. */
export const resolveUiPort = (env: Readonly<Record<string, string | undefined>>) => {
  const raw = env['RIGS_UI_PORT'];
  if (raw === undefined || !/^\d+$/.test(raw.trim())) {
    return DEFAULT_UI_PORT;
  }
  const port = Number.parseInt(raw, 10);
  return port <= 65_535 ? port : DEFAULT_UI_PORT;
};

const errorResponse = (status: number, error: string) => Response.json({ error }, { status });

const decodeParam = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/** Refuses a request that isn't JSON (415) or that comes from another origin (403); undefined when it is fine. */
const checkRequest = (req: Request) => {
  const mediaType = (req.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    return errorResponse(415, 'content type must be application/json');
  }
  const origin = req.headers.get('origin');
  if (origin !== null) {
    let host: string | undefined;
    try {
      host = new URL(origin).host;
    } catch {
      host = undefined;
    }
    if (host === undefined || host !== req.headers.get('host')) {
      return errorResponse(403, 'origin not allowed');
    }
  }
  return undefined;
};

/** Runs a route's effect against the daemon; any failure becomes a JSON error rather than a crash. */
const relay = async <A, I>(
  socket: string,
  schema: Schema.Codec<A, I>,
  run: (client: Effect.Success<typeof makeClient>) => Effect.Effect<A, unknown, never>,
) => {
  try {
    const body = await Effect.runPromise(
      withDaemon(
        socket,
        Effect.gen(function* () {
          const client = yield* makeClient;
          const value = yield* run(client);
          return yield* Schema.encodeEffect(schema)(value);
        }),
      ),
    );
    return Response.json(body);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const tag = typeof error === 'object' && error !== null && '_tag' in error ? error._tag : undefined;
    return errorResponse(
      tag === 'SeatNotFound' || tag === 'InboxMessageNotFound' ? 404 : 502,
      reason === '' ? 'daemon request failed' : reason,
    );
  }
};

/** Serves the UI page and its JSON routes on 127.0.0.1, relaying to the daemon on `socket`. */
export const serveUi = (options: { socket: string; port: number }) => {
  const { socket } = options;
  return Bun.serve({
    hostname: HOSTNAME,
    port: options.port,
    routes: {
      '/': indexHtml,
      '/api/seats': () => relay(socket, SeatsResponse, (client) => client.seats.ps()),
      '/api/seats/:seat/conversation': (req) => {
        const seat = decodeParam(req.params.seat);
        return relay(socket, ConversationResponse, (client) =>
          Effect.gen(function* () {
            const found = yield* client.seats.get({ params: { seat } });
            const path = found.transcript_path;
            const entries = path === null ? [] : yield* readTranscript(path);
            return { seat, transcript_path: path, entries };
          }),
        );
      },
      '/api/teams/:team/messages': (req) => {
        const team = decodeParam(req.params.team);
        return relay(socket, MessagesResponse, (client) => client.teams.messages({ params: { team } }));
      },
      '/api/user/messages': () =>
        relay(socket, UserMailResponse, (client) => client.inbox.list({ query: { seat: USER_SENDER } })),
      '/api/user/messages/:id/done': {
        POST: (req) => {
          const refused = checkRequest(req);
          if (refused !== undefined) {
            return refused;
          }
          if (!/^\d+$/.test(req.params.id)) {
            return errorResponse(400, 'id must be an integer');
          }
          const id = Number.parseInt(req.params.id, 10);
          return relay(socket, MarkDoneResponse, (client) =>
            Effect.gen(function* () {
              yield* client.inbox
                .claim({ payload: { seat: USER_SENDER, id } })
                .pipe(
                  Effect.catchTag('InboxWrongState', (wrong) =>
                    wrong.state === 'claimed' ? Effect.void : Effect.fail(wrong),
                  ),
                );
              return yield* client.inbox.done({ payload: { seat: USER_SENDER, id } });
            }),
          );
        },
      },
      '/api/seats/:seat/messages': {
        POST: async (req) => {
          const seat = decodeParam(req.params.seat);
          const refused = checkRequest(req);
          if (refused !== undefined) {
            return refused;
          }
          let payload: SendToSeatRequest;
          try {
            payload = Schema.decodeUnknownSync(SendToSeatRequest)(await req.json());
          } catch (error) {
            return errorResponse(400, error instanceof Error ? error.message : 'invalid request body');
          }
          return relay(socket, SendToSeatResponse, (client) =>
            client.messages.send({ payload: { from: USER_SENDER, to: seat, body: payload.body } }),
          );
        },
      },
    },
    fetch: () => errorResponse(404, 'not found'),
  });
};
