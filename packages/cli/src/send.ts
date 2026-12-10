import { RigsApi } from '@rigs/api/http';
import { resolveSocketPath } from '@rigs/api/schemas';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

import { unixFetch } from './client.ts';

export const sendUsage = 'usage: rig send <seat> <text>';

/** Sends `text` to `seat` through the daemon on `socket`, resolving to the printed line. */
const sendMessage = (socket: string, from: string, to: string, body: string) =>
  Effect.gen(function* () {
    const client = yield* HttpApiClient.make(RigsApi, { baseUrl: 'http://rigs' });
    const sent = yield* client.messages.send({ payload: { from, to, body } });
    return `${sent.id} ${sent.state}`;
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provide(Layer.succeed(FetchHttpClient.Fetch, unixFetch(socket))),
  );

/** `rig send <seat> <text...>`: resolves to the exit code. */
export const send = async (args: ReadonlyArray<string>, env: Readonly<Record<string, string | undefined>>) => {
  const [seat, ...words] = args;
  if (seat === undefined || words.length === 0) {
    process.stderr.write(`${sendUsage}\n`);
    return 2;
  }
  const socket = resolveSocketPath(env);
  const from = env['RIGS_SEAT'] ?? 'user';
  try {
    process.stdout.write(`${await Effect.runPromise(sendMessage(socket, from, seat, words.join(' ')))}\n`);
    return 0;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`rig: send failed (daemon socket ${socket}): ${reason}\n`);
    return 1;
  }
};
