import { Context, Data } from 'effect';
import type { Effect, Stream } from 'effect';
import type { SeatEvent } from '@crew/core';

/** A terminal host call failed: the socket, the host's own error, or a reply that did not decode. */
export class HostError extends Data.TaggedError('HostError')<{
  readonly message: string;
  /** hc's stable `data.kind` (`not_found`, `blocked`, ...), when the host sent one. */
  readonly kind?: string;
}> {}

export interface LaunchOptions {
  readonly seat: string;
  readonly cwd: string;
  /** The program to run in the terminal. */
  readonly argv: ReadonlyArray<string>;
}

export interface SeatStatus {
  /** False once the program has ended. */
  readonly live: boolean;
  /** The host's turn counter. */
  readonly turn: number;
  /** The program's own word (`idle`, `working`, `done`, `blocked`), if it ever said. */
  readonly status: string | null;
  readonly pid: number | null;
  /** The program's exit code once it has ended, when the host reports one. */
  readonly exitCode: number | null;
}

/** Where seats run. hc is the first implementation; the Herdr fallback must supply the same events. */
export interface TerminalHostShape {
  /** Runs the given argv in a new terminal in cwd, labelled so `events` can find it. */
  readonly launch: (options: LaunchOptions) => Effect.Effect<{ readonly terminal: string }, HostError>;
  /** Types one line into the seat. Never conditional: the host refuses a blocked seat itself. */
  readonly send: (seat: string, text: string) => Effect.Effect<void, HostError>;
  readonly status: (seat: string) => Effect.Effect<SeatStatus, HostError>;
  /** Turn and finish events for the seat with this label, in order, without duplicates. */
  readonly events: (seat: string) => Stream.Stream<SeatEvent, HostError>;
  readonly kill: (seat: string) => Effect.Effect<void, HostError>;
}

export class TerminalHost extends Context.Service<TerminalHost, TerminalHostShape>()('rigs/daemon/host/TerminalHost') {}
