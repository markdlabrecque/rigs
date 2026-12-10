import { Effect, Layer, Option, Result, Schema, Stream } from 'effect';
import { Blocked, Finished, TurnEnded, TurnStarted } from '@rigs/core';
import type { SeatEvent } from '@rigs/core';

import { connect } from './hc-rpc.ts';
import type { HcConnection } from './hc-rpc.ts';
import { HostError, TerminalHost } from './terminal-host.ts';
import type { SeatStatus } from './terminal-host.ts';

/** Every seat's terminal carries this label, set to the seat's hc name, so a subscription can find it. */
export const SEAT_LABEL = 'rigs-seat';

/** hc names allow no `@`, so a seat address `name@team` goes to hc as `name.team`. */
export const hcName = (seat: string): string => seat.replaceAll('@', '.');

/** `$XDG_RUNTIME_DIR/herdr-core/<HC_SESSION>.sock`. */
export const hcSocketPath = (env: Readonly<Record<string, string | undefined>>): string => {
  const runtime = env['XDG_RUNTIME_DIR'] ?? `/run/user/${process.getuid?.() ?? 0}`;
  return `${runtime}/herdr-core/${env['HC_SESSION'] ?? 'default'}.sock`;
};

const HcEvent = Schema.Struct({
  type: Schema.String,
  data: Schema.optional(Schema.Unknown),
});

const StatusData = Schema.Struct({
  status: Schema.optional(Schema.NullOr(Schema.Struct({ state: Schema.String }))),
});

const TerminalFacts = Schema.Struct({
  state: Schema.String,
  turn: Schema.optional(Schema.Number),
  pid: Schema.optional(Schema.NullOr(Schema.Number)),
  exit_code: Schema.optional(Schema.NullOr(Schema.Number)),
  status: Schema.optional(Schema.NullOr(Schema.Struct({ state: Schema.String }))),
});

const RunReply = Schema.Struct({ address: Schema.String });
const FinishedData = Schema.Struct({ exit_code: Schema.optional(Schema.NullOr(Schema.Number)) });

const decodeEvent = Schema.decodeUnknownOption(HcEvent);
const decodeFinishedData = Schema.decodeUnknownOption(FinishedData);
const decodeStatusData = Schema.decodeUnknownOption(StatusData);

/**
 * Maps one hc event to what the inbox cares about. `working` starts a turn, `done` and `idle` end it, `blocked` is
 * a prompt, `finished` is the process ending. `idle` counts because Esc takes a seat from `working` to `idle` with
 * no `done`, and that turn end must still ring for waiting mail. The usual `done` then `idle` doesn't end a turn
 * twice: repeats of the same event are dropped, and a turn end on a waking seat changes nothing. `error`, `turn`
 * and the rest carry no news: the turn counter moves with `done`, so reading `turn` too would end each turn twice.
 */
export const toSeatEvent = (params: unknown): SeatEvent | undefined => {
  const event = decodeEvent(params);
  if (event._tag === 'None') {
    return undefined;
  }
  const { type, data } = event.value;
  if (type === 'finished') {
    return Finished.make({ exitCode: Option.getOrUndefined(decodeFinishedData(data))?.exit_code ?? null });
  }
  if (type !== 'status') {
    return undefined;
  }
  const status = decodeStatusData(data);
  if (status._tag === 'None') {
    return undefined;
  }
  const state = status.value.status?.state;
  if (state === 'working') {
    return TurnStarted.make({});
  }
  if (state === 'done' || state === 'idle') {
    return TurnEnded.make({});
  }
  if (state === 'blocked') {
    return Blocked.make({});
  }
  return undefined;
};

/** Drops an event that repeats the one before it (a second `done`, a second `finished`). */
const withoutRepeats = (events: Stream.Stream<SeatEvent, HostError>): Stream.Stream<SeatEvent, HostError> =>
  Stream.unwrap(
    Effect.sync(() => {
      let last: SeatEvent['_tag'] | undefined;
      return events.pipe(
        Stream.filter((event) => {
          if (event._tag === last) {
            return false;
          }
          last = event._tag;
          return true;
        }),
      );
    }),
  );

export interface HcOptions {
  readonly socketPath: string;
}

const hello = (connection: HcConnection) => connection.call('hello', { generation: 1 });

const decodeFacts = (value: unknown) =>
  Schema.decodeUnknownEffect(TerminalFacts)(value).pipe(
    Effect.mapError((error) => new HostError({ message: `unexpected terminal.get reply: ${error.message}` })),
  );

const decodeRunReply = (value: unknown) =>
  Schema.decodeUnknownEffect(RunReply)(value).pipe(
    Effect.map((reply) => ({ terminal: reply.address })),
    Effect.mapError((error) => new HostError({ message: `unexpected terminal.run reply: ${error.message}` })),
  );

export const makeHcHost = (options: HcOptions) =>
  Effect.gen(function* () {
    const main = yield* connect(options.socketPath);
    yield* hello(main);

    const launch: TerminalHost['Service']['launch'] = (launchOptions) =>
      main
        .call('terminal.run', {
          argv: launchOptions.argv,
          cwd: launchOptions.cwd,
          name: hcName(launchOptions.seat),
          labels: { [SEAT_LABEL]: hcName(launchOptions.seat) },
          no_parent: true,
          no_notify: true,
        })
        .pipe(Effect.flatMap(decodeRunReply));

    const send: TerminalHost['Service']['send'] = (seat, text) =>
      main.call('terminal.send', { terminal: hcName(seat), text }).pipe(Effect.asVoid);

    const status: TerminalHost['Service']['status'] = (seat) =>
      main.call('terminal.get', { terminal: hcName(seat) }).pipe(
        Effect.flatMap(decodeFacts),
        Effect.map((facts): SeatStatus => ({
          live: facts.state === 'live',
          turn: facts.turn ?? 0,
          status: facts.status?.state ?? null,
          pid: facts.pid ?? null,
          exitCode: facts.exit_code ?? null,
        })),
      );

    const kill: TerminalHost['Service']['kill'] = (seat) =>
      main.call('terminal.kill', { terminal: hcName(seat) }).pipe(Effect.asVoid);

    // A terminal filter needs an existing terminal, so filter on the label set at launch. Events flood a
    // connection, so each subscription gets its own.
    const events: TerminalHost['Service']['events'] = (seat) =>
      withoutRepeats(
        Stream.unwrap(
          Effect.gen(function* () {
            const connection = yield* connect(options.socketPath);
            yield* hello(connection);
            yield* connection.call('events.subscribe', { labels: { [SEAT_LABEL]: hcName(seat) } });
            return connection.notifications.pipe(
              Stream.filter((note) => note.method === 'event'),
              Stream.filterMap((note) => {
                const event = toSeatEvent(note.params);
                return event === undefined ? Result.fail(note) : Result.succeed(event);
              }),
            );
          }),
        ),
      );

    return TerminalHost.of({ launch, send, status, events, kill });
  });

export const HcTerminalHost = (options: HcOptions) => Layer.effect(TerminalHost, makeHcHost(options));
