import { RigsApi } from '@rigs/api/http';
import { resolveSocketPath } from '@rigs/api/schemas';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

import { unixFetch } from './client.ts';

export const inboxUsage = 'usage: rig inbox [claim <id> | done <id>]';

interface Outcome {
  readonly out: string;
  readonly err: string;
}

const oneLine = (text: string) => text.replaceAll(/\s+/g, ' ').trim();

const run = (socket: string, seat: string, verb: 'list' | 'claim' | 'done', id: number) =>
  Effect.gen(function* () {
    const client = yield* HttpApiClient.make(RigsApi, { baseUrl: 'http://rigs' });
    if (verb === 'list') {
      const { messages } = yield* client.inbox.list({ query: { seat } });
      return { out: messages.map((m) => `${m.id} ${m.sender} ${m.state} ${oneLine(m.body)}\n`).join(''), err: '' };
    }
    const moved = yield* client.inbox[verb]({ payload: { seat, id } });
    return { out: `${moved.id} ${moved.state}\n`, err: '' };
  }).pipe(
    Effect.catchTags({
      InboxMessageNotFound: (e) =>
        Effect.succeed<Outcome>({ out: '', err: `rig: inbox: no message ${e.id} for ${e.seat}\n` }),
      InboxWrongState: (e) =>
        Effect.succeed<Outcome>({
          out: '',
          err: `rig: inbox: message ${e.id} is ${e.state}, expected ${e.expected}\n`,
        }),
    }),
    Effect.provide(FetchHttpClient.layer),
    Effect.provide(Layer.succeed(FetchHttpClient.Fetch, unixFetch(socket))),
  );

/** `rig inbox [claim <id> | done <id>]`: resolves to the exit code. */
export const inbox = async (args: ReadonlyArray<string>, env: Readonly<Record<string, string | undefined>>) => {
  const [verb, rawId, ...extra] = args;
  let parsed: { verb: 'list' | 'claim' | 'done'; id: number } | undefined;
  if (verb === undefined && rawId === undefined) {
    parsed = { verb: 'list', id: 0 };
  } else if ((verb === 'claim' || verb === 'done') && rawId !== undefined && extra.length === 0) {
    const id = Number(rawId);
    parsed = /^\d+$/.test(rawId) && Number.isSafeInteger(id) ? { verb, id } : undefined;
  }
  if (parsed === undefined) {
    process.stderr.write(`${inboxUsage}\n`);
    return 2;
  }
  const seat = env['RIGS_SEAT'];
  if (seat === undefined || seat === '') {
    process.stderr.write('rig: inbox: RIGS_SEAT is not set; run it from a seat\n');
    return 1;
  }
  const socket = resolveSocketPath(env);
  try {
    const outcome = await Effect.runPromise(run(socket, seat, parsed.verb, parsed.id));
    process.stdout.write(outcome.out);
    process.stderr.write(outcome.err);
    return outcome.err === '' ? 0 : 1;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`rig: inbox failed (daemon socket ${socket}): ${reason}\n`);
    return 1;
  }
};
