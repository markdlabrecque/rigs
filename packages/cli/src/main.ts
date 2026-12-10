import { RigsApi } from '@rigs/api/http';
import { resolveSocketPath } from '@rigs/api/schemas';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

const usage = 'usage: rig send <seat> <text>';

/** A `fetch` that talks to the daemon's Unix socket whatever the URL says. */
const unixFetch = (socket: string): typeof fetch =>
  Object.assign((input: string | Request | URL, init?: RequestInit) => fetch(input, { ...init, unix: socket }), {
    preconnect: fetch.preconnect,
  });

/** Sends `text` to `seat` through the daemon on `socket`, resolving to the printed line. */
const send = (socket: string, from: string, to: string, body: string) =>
  Effect.gen(function* () {
    const client = yield* HttpApiClient.make(RigsApi, { baseUrl: 'http://rigs' });
    const sent = yield* client.messages.send({ payload: { from, to, body } });
    return `${sent.id} ${sent.state}`;
  }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provide(Layer.succeed(FetchHttpClient.Fetch, unixFetch(socket))),
  );

const main = async (argv: ReadonlyArray<string>, env: Readonly<Record<string, string | undefined>>) => {
  const [command, seat, ...words] = argv;
  if (command !== 'send' || seat === undefined || words.length === 0) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }
  const socket = resolveSocketPath(env);
  const from = env['RIGS_SEAT'] ?? 'user';
  try {
    process.stdout.write(`${await Effect.runPromise(send(socket, from, seat, words.join(' ')))}\n`);
    return 0;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`rig: send failed (daemon socket ${socket}): ${reason}\n`);
    return 1;
  }
};

const start = async () => {
  process.exitCode = await main(process.argv.slice(2), process.env);
};

// No top-level await: it is not allowed in a bytecode-compiled binary.
queueMicrotask(() => {
  void start();
});
