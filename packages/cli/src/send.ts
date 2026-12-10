import { resolveSocketPath, USER_SENDER } from '@rigs/api/schemas';
import { Effect } from 'effect';

import { makeClient, withDaemon } from '@rigs/api/client';

export const sendUsage = 'usage: rig send <seat> <text>';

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

/** `rig send <seat> <text...>`: resolves to the exit code. */
export const send = async (args: ReadonlyArray<string>, env: Readonly<Record<string, string | undefined>>) => {
  const [seat, ...words] = args;
  if (seat === undefined || words.length === 0) {
    process.stderr.write(`${sendUsage}\n`);
    return 2;
  }
  const socket = resolveSocketPath(env);
  const from = env['RIGS_SEAT'] ?? USER_SENDER;
  try {
    process.stdout.write(`${await Effect.runPromise(sendMessage(socket, from, seat, words.join(' ')))}\n`);
    return 0;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`rig: send failed (daemon socket ${socket}): ${reason}\n`);
    return 1;
  }
};
