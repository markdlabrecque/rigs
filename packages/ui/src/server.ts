import { makeClient, withDaemon } from '@rigs/api/client';
import { Effect, Schema } from 'effect';
import { ConversationResponse, MessagesResponse, SeatsResponse } from './api.ts';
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
    return errorResponse(tag === 'SeatNotFound' ? 404 : 502, reason === '' ? 'daemon request failed' : reason);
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
    },
    fetch: () => errorResponse(404, 'not found'),
  });
};
