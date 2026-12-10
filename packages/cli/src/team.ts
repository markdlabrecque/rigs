import { RigsApi } from '@rigs/api/http';
import { resolveSocketPath } from '@rigs/api/schemas';
import { loadTeamSpec } from '@rigs/core';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import type { HttpClient } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';

import { unixFetch } from './client.ts';

export const upUsage = 'usage: rig up <spec>';
export const downUsage = 'usage: rig down <team>';
export const psUsage = 'usage: rig ps';

type Env = Readonly<Record<string, string | undefined>>;

/** What a command prints, and the exit code it ends with. */
interface Outcome {
  readonly out: string;
  readonly err: string;
  readonly code: number;
}

const withDaemon = <A, E>(socket: string, effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
  effect.pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provide(Layer.succeed(FetchHttpClient.Fetch, unixFetch(socket))),
  );

const makeClient = HttpApiClient.make(RigsApi, { baseUrl: 'http://rigs' });

const finish = async (command: string, socket: string, run: () => Promise<Outcome>) => {
  try {
    const outcome = await run();
    process.stdout.write(outcome.out);
    process.stderr.write(outcome.err);
    return outcome.code;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`rig: ${command} failed (daemon socket ${socket}): ${reason}\n`);
    return 1;
  }
};

const up = (spec: string, socket: string) =>
  Effect.gen(function* () {
    const client = yield* makeClient;
    const decoded = yield* loadTeamSpec(spec).pipe(Effect.result);
    if (decoded._tag === 'Failure') {
      return { out: '', err: `rig: ${decoded.failure.message}\n`, code: 1 } satisfies Outcome;
    }
    const result = yield* client.teams.up({ payload: decoded.success }).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catchTags({
        TeamRunning: (e) =>
          Effect.succeed({
            ok: false as const,
            message: `team ${e.team} is already running (${e.seats.join(', ')}); run rig down ${e.team} first`,
          }),
        AccountNeedsLauncher: (e) => Effect.succeed({ ok: false as const, message: e.message }),
      }),
    );
    if (!result.ok) {
      return { out: '', err: `rig: up failed: ${result.message}\n`, code: 1 } satisfies Outcome;
    }
    const lines: Array<string> = [];
    const warnings: Array<string> = [];
    for (const seat of result.value.seats) {
      lines.push(`${seat.seat} ${seat.state}`);
      if (seat.state === 'blocked') {
        warnings.push(`rig: ${seat.seat} is blocked: trust the folder ${seat.cwd}`);
      }
    }
    return {
      out: lines.map((line) => `${line}\n`).join(''),
      err: warnings.map((line) => `${line}\n`).join(''),
      code: warnings.length > 0 ? 1 : 0,
    } satisfies Outcome;
  }).pipe((effect) => withDaemon(socket, effect));

/** `rig up <spec>`: resolves to the exit code. */
export const runUp = async (args: ReadonlyArray<string>, env: Env) => {
  const [spec] = args;
  if (spec === undefined) {
    process.stderr.write(`${upUsage}\n`);
    return 2;
  }
  const socket = resolveSocketPath(env);
  return finish('up', socket, () => Effect.runPromise(up(spec, socket)));
};

const down = (team: string, socket: string) =>
  withDaemon(
    socket,
    Effect.gen(function* () {
      const client = yield* makeClient;
      const stopped = yield* client.teams.down({ payload: { team } });
      const out =
        stopped.seats.length === 0
          ? `no seats running for team ${stopped.team}\n`
          : stopped.seats.map((seat) => `stopped ${seat}\n`).join('');
      return { out, err: '', code: 0 } satisfies Outcome;
    }),
  );

/** `rig down <team>`: resolves to the exit code. */
export const runDown = async (args: ReadonlyArray<string>, env: Env) => {
  const [team] = args;
  if (team === undefined) {
    process.stderr.write(`${downUsage}\n`);
    return 2;
  }
  const socket = resolveSocketPath(env);
  return finish('down', socket, () => Effect.runPromise(down(team, socket)));
};

const ps = (socket: string) =>
  withDaemon(
    socket,
    Effect.gen(function* () {
      const client = yield* makeClient;
      const { teams } = yield* client.seats.ps();
      const lines: Array<string> = [];
      for (const group of teams) {
        lines.push(`${group.team ?? '(no team)'}`);
        for (const seat of group.seats) {
          const { queued, delivered, claimed, done } = seat.inbox;
          lines.push(
            `  ${seat.seat} ${seat.state} queued=${queued} delivered=${delivered} claimed=${claimed} done=${done}`,
          );
        }
      }
      return { out: lines.map((line) => `${line}\n`).join(''), err: '', code: 0 } satisfies Outcome;
    }),
  );

/** `rig ps`: resolves to the exit code. */
export const runPs = async (_args: ReadonlyArray<string>, env: Env) => {
  const socket = resolveSocketPath(env);
  return finish('ps', socket, () => Effect.runPromise(ps(socket)));
};
