import { resolveSocketPath } from '@crew/api/schemas';
import { loadTeamSpec } from '@crew/core';
import type { TeamSpecOverrides } from '@crew/core';
import { Effect } from 'effect';

import { makeClient, withDaemon } from '@crew/api/client';

export const upUsage = 'usage: crew up <spec> [--cwd <folder>] [--team <name>]';
export const downUsage = 'usage: crew down <team>';
export const psUsage = 'usage: crew ps [--seat <seat>]';

type Env = Readonly<Record<string, string | undefined>>;

/** What a command prints, and the exit code it ends with. */
interface Outcome {
  readonly out: string;
  readonly err: string;
  readonly code: number;
}

const finish = async (command: string, socket: string, run: () => Promise<Outcome>) => {
  try {
    const outcome = await run();
    process.stdout.write(outcome.out);
    process.stderr.write(outcome.err);
    return outcome.code;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`crew: ${command} failed (daemon socket ${socket}): ${reason}\n`);
    return 1;
  }
};

const up = (spec: string, overrides: TeamSpecOverrides, socket: string) =>
  Effect.gen(function* () {
    const client = yield* makeClient;
    const decoded = yield* loadTeamSpec(spec, overrides).pipe(Effect.result);
    if (decoded._tag === 'Failure') {
      return { out: '', err: `crew: ${decoded.failure.message}\n`, code: 1 } satisfies Outcome;
    }
    const result = yield* client.teams.up({ payload: decoded.success }).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catchTags({
        AccountNeedsLauncher: (e) => Effect.succeed({ ok: false as const, message: e.message }),
      }),
    );
    if (!result.ok) {
      return { out: '', err: `crew: up failed: ${result.message}\n`, code: 1 } satisfies Outcome;
    }
    const lines: Array<string> = [];
    const warnings: Array<string> = [];
    const notes: Array<string> = [];
    const { seats } = result.value;
    if (seats.every((seat) => seat.outcome === 'running')) {
      return {
        out: `team ${result.value.team} is already running; nothing changed\n`,
        err: '',
        code: 0,
      } satisfies Outcome;
    }
    for (const seat of seats) {
      lines.push(`${seat.seat} ${seat.state} ${seat.outcome}`);
      if (seat.outcome === 'fresh_after_failed_resume') {
        notes.push(`crew: ${seat.seat} could not resume; started fresh`);
      }
      if (seat.state === 'blocked') {
        warnings.push(`crew: ${seat.seat} is blocked: trust the folder ${seat.cwd}`);
      }
    }
    return {
      out: lines.map((line) => `${line}\n`).join(''),
      err: [...notes, ...warnings].map((line) => `${line}\n`).join(''),
      code: warnings.length > 0 ? 1 : 0,
    } satisfies Outcome;
  }).pipe((effect) => withDaemon(socket, effect));

/** `crew up <spec>`: resolves to the exit code. */
export const runUp = async (args: ReadonlyArray<string>, env: Env) => {
  let cwd: string | undefined;
  let team: string | undefined;
  const positional: Array<string> = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) {
      break;
    }
    if (arg === '--cwd' || arg === '--team') {
      const value = args[++i];
      if (value === undefined) {
        process.stderr.write(`${upUsage}\n`);
        return 2;
      }
      if (arg === '--cwd') {
        cwd = value;
      } else {
        team = value;
      }
    } else if (arg.startsWith('--')) {
      process.stderr.write(`${upUsage}\n`);
      return 2;
    } else {
      positional.push(arg);
    }
  }
  const [spec] = positional;
  if (spec === undefined || positional.length > 1) {
    process.stderr.write(`${upUsage}\n`);
    return 2;
  }
  const overrides = { cwd, team } satisfies TeamSpecOverrides;
  const socket = resolveSocketPath(env);
  return finish('up', socket, () => Effect.runPromise(up(spec, overrides, socket)));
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

/** `crew down <team>`: resolves to the exit code. */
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

const seatGuidance = (seat: string, socket: string) =>
  withDaemon(
    socket,
    Effect.gen(function* () {
      const client = yield* makeClient;
      return yield* client.seats.get({ params: { seat } }).pipe(
        Effect.map(({ guidance }) => {
          const text = guidance ?? '';
          const out = text === '' || text.endsWith('\n') ? text : `${text}\n`;
          return { out, err: '', code: 0 } satisfies Outcome;
        }),
        Effect.catchTag('SeatNotFound', (e) =>
          Effect.succeed({ out: '', err: `crew: unknown seat ${e.seat}\n`, code: 1 } satisfies Outcome),
        ),
      );
    }),
  );

/** `crew ps [--seat <seat>]`: resolves to the exit code. */
export const runPs = async (args: ReadonlyArray<string>, env: Env) => {
  const socket = resolveSocketPath(env);
  const flag = args.indexOf('--seat');
  if (flag !== -1) {
    const seat = args[flag + 1];
    if (seat === undefined) {
      process.stderr.write(`${psUsage}\n`);
      return 2;
    }
    return finish('ps', socket, () => Effect.runPromise(seatGuidance(seat, socket)));
  }
  return finish('ps', socket, () => Effect.runPromise(ps(socket)));
};
