/**
 * Shared setup for the end-to-end scripts (`e2e-wake.ts`, `e2e-race.ts`). They run against real Claude Code and
 * hc, so none of this is part of `bun run check` or CI.
 *
 * A harness owns a temporary folder with the daemon's state, its socket and a private HC_SESSION. `start()` builds
 * `crew` and `crew-hook`, starts an hc core and the daemon; `finish()` kills the seats, stops both and removes the
 * folder, then exits non-zero if any check failed.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { hcName } from '../packages/core/src/seat.ts';

export type Env = Record<string, string>;

/** The fixed line the daemon types to wake an idle seat. */
export const DOORBELL = '[crew] You have new messages.';

/** Reads `value.status.state` (hc's terminal facts) or `value.state` (the daemon's reply) when it is a string. */
export const stateOf = (value: unknown, viaStatus: boolean): string | undefined => {
  let node = value;
  if (viaStatus) {
    node = typeof node === 'object' && node !== null && 'status' in node ? node.status : undefined;
  }
  return typeof node === 'object' && node !== null && 'state' in node && typeof node.state === 'string'
    ? node.state
    : undefined;
};

export const sleep = (ms: number) => Bun.sleep(ms);

export const log = (message: string) => {
  process.stdout.write(`[${new Date().toTimeString().slice(0, 8)}] ${message}\n`);
};

/** Counts the times `needle` appears in `text`. */
export const countOf = (text: string, needle: string): number => text.split(needle).length - 1;

/** Matches `left-right` in a reply, allowing spaces around the dash (Claude sometimes writes `ACK - 12`). */
export const dashed = (left: string, right: string | number) => new RegExp(`${left}\\s*-\\s*${right}`);

/** Polls `probe` every 500 ms until it returns a value, or fails after `timeoutMs`. */
export const until = async <T>(what: string, timeoutMs: number, probe: () => Promise<T | undefined>): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs / 1000}s waiting for ${what}`);
    }
    await sleep(500);
  }
};

export const makeHarness = (options: {
  readonly name: string;
  /** Set to false when the script starts the daemon itself (with `crew daemon start`). Default true. */
  readonly startDaemon?: boolean;
}) => {
  const root = resolve(import.meta.dir, '..');
  const tempDir = mkdtempSync(join(tmpdir(), `crew-${options.name}-`));
  const stateDir = join(tempDir, 'state');
  mkdirSync(stateDir, { recursive: true });
  const socket = join(tempDir, 'crew.sock');
  const session = `crew-${options.name}-${process.pid}`;
  const trustedDir = process.env['CREW_E2E_TRUSTED_DIR'] ?? root;
  const hookBinary = join(root, 'packages/hooks/dist/crew-hook');
  const crewBinary = join(root, 'packages/cli/dist/crew');
  const daemonBinary = join(root, 'packages/daemon/dist/crew-daemon');
  const seats = new Set<string>();
  const cleanups: Array<() => void> = [];
  const failures: Array<string> = [];
  let daemon: ReturnType<typeof Bun.spawn> | undefined;

  const env: Env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  env['HC_SESSION'] = session;
  env['CREW_SOCKET'] = socket;
  env['CREW_STATE_DIR'] = stateDir;
  env['CREW_HOOK'] = hookBinary;
  env['CREW_BIN'] = crewBinary;
  env['CREW_DAEMON'] = daemonBinary;

  const run = async (cmd: ReadonlyArray<string>, runOptions: { cwd?: string; allowFail?: boolean } = {}) => {
    const proc = Bun.spawn([...cmd], { cwd: runOptions.cwd ?? root, env, stdout: 'pipe', stderr: 'pipe' });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    if (code !== 0 && runOptions.allowFail !== true) {
      throw new Error(`${cmd.join(' ')} exited ${code}: ${err.trim() || out.trim()}`);
    }
    return out.trim();
  };

  /** hc's status for the seat address (`idle`, `working`, `done`, `blocked`), or undefined if it has none. */
  const seatStatus = async (seat: string): Promise<string | undefined> => {
    const text = await run(['hc', 'get', hcName(seat), '--json'], { allowFail: true });
    try {
      return stateOf(JSON.parse(text), true);
    } catch {
      return undefined;
    }
  };

  const readPane = (seat: string) => run(['hc', 'read', hcName(seat), '--lines', '200'], { allowFail: true });

  /**
   * Writes a team spec (one guidance file shared by every seat) to the temp folder and runs `crew up` on it. The
   * seats are `name@team`, tracked for cleanup. Returns the exit code and output; `crew up` exits non-zero when a
   * seat comes up blocked, which is not an error here.
   */
  const up = async (
    team: string,
    teamSeats: ReadonlyArray<{ readonly name: string; readonly cwd: string }>,
  ): Promise<{ code: number; out: string }> => {
    const guidance = join(tempDir, 'guidance.md');
    writeFileSync(guidance, 'You are a test seat. Follow the instructions in messages you receive.\n');
    const lines = [`team: ${team}`, 'seats:'];
    for (const seat of teamSeats) {
      lines.push(
        `  - name: ${seat.name}`,
        `    cwd: ${JSON.stringify(seat.cwd)}`,
        `    guidance: ${JSON.stringify(guidance)}`,
      );
      seats.add(hcName(`${seat.name}@${team}`));
    }
    const spec = join(tempDir, `team-${team}.yaml`);
    writeFileSync(spec, `${lines.join('\n')}\n`);
    const proc = Bun.spawn([crewBinary, 'up', spec], { cwd: root, env, stdout: 'pipe', stderr: 'pipe' });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, out: `${out.trim()} ${err.trim()}`.trim() };
  };

  /** Waits until hc reports the seat waiting for input; fails at once if it is blocked. */
  const waitReady = async (seat: string, timeoutMs = 120_000) => {
    await until(`${seat} to report idle`, timeoutMs, async () => {
      const status = await seatStatus(seat);
      if (status === 'blocked') {
        throw new Error(`seat ${seat} is blocked, is ${trustedDir} trusted?\n${await readPane(seat)}`);
      }
      return status === 'idle' || status === 'done' ? status : undefined;
    });
  };

  /** Waits until the seat's pane holds `needle`, failing at once if the seat is blocked. Dumps the pane on failure. */
  const waitPane = async (seat: string, needle: string | RegExp, timeoutMs = 180_000) => {
    try {
      await until(`${String(needle)} in the pane of ${seat}`, timeoutMs, async () => {
        if ((await seatStatus(seat)) === 'blocked') {
          throw new Error(`seat ${seat} is blocked (a permission prompt?)\n${await readPane(seat)}`);
        }
        const pane = await readPane(seat);
        return (typeof needle === 'string' ? pane.includes(needle) : needle.test(pane)) ? true : undefined;
      });
    } catch (error) {
      log(`pane of ${seat}:\n${await readPane(seat)}`);
      throw error;
    }
  };

  const check = (ok: boolean, what: string) => {
    log(`${ok ? 'PASS' : 'FAIL'}: ${what}`);
    if (!ok) {
      failures.push(what);
    }
  };

  /** Prints the versions, builds the binaries, starts the hc core and the daemon. */
  const start = async () => {
    log(`claude: ${await run([process.env['CREW_CLAUDE'] ?? 'claude', '--version'])}`);
    log(`hc: ${await run(['hc', '--version'])}`);
    log(`bun: ${Bun.version}`);
    log(`HC_SESSION=${session} state=${stateDir}`);

    await run(['bun', 'run', 'build'], { cwd: join(root, 'packages/hooks') });
    await run(['bun', 'run', 'build'], { cwd: join(root, 'packages/cli') });
    await run(['bun', 'run', 'build'], { cwd: join(root, 'packages/daemon') });
    await run(['hc', 'server', 'start']);

    if (options.startDaemon === false) {
      return;
    }
    daemon = Bun.spawn(['bun', join(root, 'packages/daemon/src/main.ts')], {
      env,
      stdout: 'inherit',
      stderr: 'inherit',
    });
    await until('the daemon socket', 30_000, async () => (existsSync(socket) ? true : undefined));
    await sleep(500);
  };

  const cleanup = async () => {
    for (const seat of seats) {
      await run(['hc', 'kill', seat], { allowFail: true });
    }
    daemon?.kill();
    if (options.startDaemon === false) {
      await run([crewBinary, 'daemon', 'stop'], { allowFail: true });
    }
    await run(['hc', 'server', 'stop'], { allowFail: true });
    for (const extra of cleanups) {
      extra();
    }
    rmSync(tempDir, { recursive: true, force: true });
  };

  /** Runs `body` after `start()`, always cleans up, prints the verdict and exits. */
  const main = async (body: () => Promise<void>): Promise<never> => {
    try {
      await start();
      await body();
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
      log(`ERROR: ${failures.at(-1)}`);
    } finally {
      await cleanup();
    }
    log(failures.length === 0 ? 'all checks passed' : `${failures.length} failure(s)`);
    process.exit(failures.length === 0 ? 0 : 1);
  };

  return {
    root,
    tempDir,
    stateDir,
    socket,
    session,
    trustedDir,
    hookBinary,
    crewBinary,
    daemonBinary,
    env,
    run,
    until,
    seatStatus,
    readPane,
    up,
    waitReady,
    waitPane,
    check,
    /** Registers a seat address started outside `up` (as its hc name, `hcName(address)`) so cleanup kills it. */
    trackSeat: (seat: string) => seats.add(seat),
    /** Registers an extra cleanup step, run after the seats and servers stop. */
    onCleanup: (step: () => void) => cleanups.push(step),
    main,
  };
};

export type Harness = ReturnType<typeof makeHarness>;
