import { resolveSocketPath, USER_SENDER } from '@crew/api/schemas';
import { Effect } from 'effect';

import { makeClient, withDaemon } from '@crew/api/client';

export const sendUsage = 'usage: crew send <seat> <text>';

/** Sends `text` to `seat` through the daemon on `socket`, resolving to the printed line. */
const sendMessage = (socket: string, from: string, to: string, body: string) =>
  withDaemon(
    socket,
    Effect.gen(function* () {
      const client = yield* makeClient;
      const sent = yield* client.messages.send({ payload: { from, to, body } });
      return `${sent.id} ${sent.state}`;
    }),
  );

/** `crew send <seat> <text...>`: resolves to the exit code. */
export const send = async (args: ReadonlyArray<string>, env: Readonly<Record<string, string | undefined>>) => {
  const [seat, ...words] = args;
  if (seat === undefined || words.length === 0) {
    process.stderr.write(`${sendUsage}\n`);
    return 2;
  }
  const socket = resolveSocketPath(env);
  const from = env['CREW_SEAT'] ?? USER_SENDER;
  try {
    const outcome = await Effect.runPromise(
      sendMessage(socket, from, seat, words.join(' ')).pipe(
        Effect.map((line) => ({ out: `${line}\n`, err: '', code: 0 })),
        Effect.catchTag('SeatNotFound', (e) =>
          Effect.succeed({ out: '', err: `crew: send failed: ${e.message}\n`, code: 1 }),
        ),
      ),
    );
    process.stdout.write(outcome.out);
    process.stderr.write(outcome.err);
    return outcome.code;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`crew: send failed (daemon socket ${socket}): ${reason}\n`);
    return 1;
  }
};
