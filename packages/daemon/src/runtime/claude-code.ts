import { Context } from 'effect';

/**
 * The argv that starts a seat's Claude Code: `env` removes every CLAUDE* variable (so the seat is not treated as
 * nested in, or pinned to the account of, whatever started the core), sets CREW_SEAT and CREW_SOCKET, then runs the launcher.
 * `env` execs its command, so the terminal's program is claude itself.
 */
export const claudeCodeArgv = (options: {
  readonly seat: string;
  readonly settingsFile: string;
  /** The daemon's socket, exported to the seat as CREW_SOCKET so `crew` finds the daemon. */
  readonly socket: string;
  /** The environment the seat would inherit. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The account the seat is pinned to; when set, the launcher gets `--work` or `--personal`. */
  readonly account?: 'work' | 'personal' | undefined;
  /** The seat's guidance, appended to Claude's system prompt. */
  readonly guidance: string;
  /** The Claude session to resume; when set, the argv gets `--resume <id>`. */
  readonly sessionId?: string | undefined;
}): ReadonlyArray<string> => {
  const claudeVars = Object.keys(options.env)
    .filter((name) => name.startsWith('CLAUDE'))
    .toSorted();
  const launcher = options.env['CREW_CLAUDE'] ?? 'claude';
  return [
    'env',
    ...claudeVars.flatMap((name) => ['-u', name]),
    `CREW_SEAT=${options.seat}`,
    `CREW_SOCKET=${options.socket}`,
    launcher,
    ...(options.account === undefined ? [] : [`--${options.account}`]),
    ...(options.sessionId === undefined ? [] : ['--resume', options.sessionId]),
    '--settings',
    options.settingsFile,
    '--append-system-prompt',
    options.guidance,
  ];
};

export interface LaunchConfigShape {
  /** The crew hook settings file, passed to claude as `--settings`. */
  readonly settingsFile: string;
  /** The daemon's socket path, set as CREW_SOCKET in the seat. */
  readonly socket: string;
  /** Absolute path of the `crew` binary, which the seat is allowed to run for send and inbox. */
  readonly crewPath: string;
  /** The environment the seat would inherit; its CLAUDE* variables are removed. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** How long `startSeat` waits for a new seat to settle (leave busy), in ms. Default 120000. */
  readonly settleTimeoutMillis?: number;
}

/** What the daemon needs, besides the seat, to build a claude-code launch argv. */
export class LaunchConfig extends Context.Service<LaunchConfig, LaunchConfigShape>()(
  'crew/daemon/runtime/LaunchConfig',
) {}
