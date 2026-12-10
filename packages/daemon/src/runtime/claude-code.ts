import { Context } from 'effect';

/**
 * The argv that starts a seat's Claude Code: `env` removes every CLAUDE* variable (so the seat is not treated as
 * nested in, or pinned to the account of, whatever started the core), sets RIGS_SEAT, then runs the launcher.
 * `env` execs its command, so the terminal's program is claude itself.
 */
export const claudeCodeArgv = (options: {
  readonly seat: string;
  readonly settingsFile: string;
  /** The environment the seat would inherit. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The account the seat is pinned to; when set, the launcher gets `--work` or `--personal`. */
  readonly account?: 'work' | 'personal' | undefined;
}): ReadonlyArray<string> => {
  const claudeVars = Object.keys(options.env)
    .filter((name) => name.startsWith('CLAUDE'))
    .toSorted();
  const launcher = options.env['RIGS_CLAUDE'] ?? 'claude';
  return [
    'env',
    ...claudeVars.flatMap((name) => ['-u', name]),
    `RIGS_SEAT=${options.seat}`,
    launcher,
    ...(options.account === undefined ? [] : [`--${options.account}`]),
    '--settings',
    options.settingsFile,
  ];
};

export interface LaunchConfigShape {
  /** The rigs hook settings file, passed to claude as `--settings`. */
  readonly settingsFile: string;
  /** The environment the seat would inherit; its CLAUDE* variables are removed. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** How long `startSeat` waits for a new seat to settle (leave busy), in ms. Default 120000. */
  readonly settleTimeoutMillis?: number;
}

/** What the daemon needs, besides the seat, to build a claude-code launch argv. */
export class LaunchConfig extends Context.Service<LaunchConfig, LaunchConfigShape>()(
  'rigs/daemon/runtime/LaunchConfig',
) {}
