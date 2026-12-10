/**
 * Shared setup for the end-to-end scripts (`e2e-wake.ts`, `e2e-race.ts`). They run against real Claude Code and
 * hc, so none of this is part of `bun run check` or CI.
 *
 * A harness owns a temporary folder with the daemon's state, its socket and a private HC_SESSION. `start()` builds
 * `rig` and `rig-hook`, starts an hc core and the daemon; `finish()` kills the seats, stops both and removes the
 * folder, then exits non-zero if any check failed.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export type Env = Record<string, string>;

/** The fixed line the daemon types to wake an idle seat. */
export const DOORBELL = '[rig] You have new messages.';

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
  /** Set to false when the script starts the daemon itself (with `rig daemon start`). Default true. */
  readonly startDaemon?: boolean;
}) => {
  const root = resolve(import.meta.dir, '..');
  const tempDir = mkdtempSync(join(tmpdir(), `rigs-${options.name}-`));
  const stateDir = join(tempDir, 'state');
  mkdirSync(stateDir, { recursive: true });
  const socket = join(tempDir, 'rigs.sock');
  const session = `rigs-${options.name}-${process.pid}`;
  const trustedDir = process.env['RIGS_E2E_TRUSTED_DIR'] ?? root;
  const hookBinary = join(root, 'packages/hooks/dist/rig-hook');
  const rigBinary = join(root, 'packages/cli/dist/rig');
  const daemonBinary = join(root, 'packages/daemon/dist/rigs-daemon');
  const seats = new Set<string>();
  const cleanups: Array<() => void> = [];
  const failures: Array<string> = [];
  let daemon: ReturnType<typeof Bun.spawn> | undefined;

  const env: Env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  env['HC_SESSION'] = session;
  env['RIGS_SOCKET'] = socket;
  env['RIGS_STATE_DIR'] = stateDir;
  env['RIG_HOOK'] = hookBinary;
  env['RIG_BIN'] = rigBinary;
  env['RIGS_DAEMON'] = daemonBinary;

  const run = async (cmd: ReadonlyArray<string>, runOptions: { cwd?: string; allowFail?: boolean } = {}) => {
    const proc = Bun.spawn([...cmd], { cwd: runOptions.cwd ?? root, env, stdout: 'pipe', stderr: 'pipe' });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    if (code !== 0 && runOptions.allowFail !== true) {
      throw new Error(`${cmd.join(' ')} exited ${code}: ${err.trim() || out.trim()}`);
    }
    return out.trim();
  };

  /** hc's status for the seat (`idle`, `working`, `done`, `blocked`), or undefined if it has none. */
  const seatStatus = async (seat: string): Promise<string | undefined> => {
    const text = await run(['hc', 'get', seat, '--json'], { allowFail: true });
    try {
      return stateOf(JSON.parse(text), true);
    } catch {
      return undefined;
    }
  };

  const readPane = (seat: string) => run(['hc', 'read', seat, '--lines', '200'], { allowFail: true });

  /** Starts a seat through the daemon and returns the state it reported. */
  const startSeat = async (seat: string, cwd: string): Promise<{ seat: string; state: string }> => {
    seats.add(seat);
    const response = await fetch('http://rigs/seats', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ seat, cwd }),
      unix: socket,
    });
    if (!response.ok) {
      throw new Error(`POST /seats failed: ${response.status} ${await response.text()}`);
    }
    const reply: unknown = await response.json();
    const state = stateOf(reply, false);
    if (state === undefined) {
      throw new Error(`unexpected POST /seats reply: ${JSON.stringify(reply)}`);
    }
    return { seat, state };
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

  const check = (ok: boolean, what: string) => {
    log(`${ok ? 'PASS' : 'FAIL'}: ${what}`);
    if (!ok) {
      failures.push(what);
    }
  };

  /** Prints the versions, builds the binaries, starts the hc core and the daemon. */
  const start = async () => {
    log(`claude: ${await run([process.env['RIGS_CLAUDE'] ?? 'claude', '--version'])}`);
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
      await run([rigBinary, 'daemon', 'stop'], { allowFail: true });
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
    rigBinary,
    daemonBinary,
    env,
    run,
    until,
    seatStatus,
    readPane,
    startSeat,
    waitReady,
    check,
    /** Registers a seat address started outside `startSeat` (for example by `rig up`) so cleanup kills it. */
    trackSeat: (seat: string) => seats.add(seat),
    /** Registers an extra cleanup step, run after the seats and servers stop. */
    onCleanup: (step: () => void) => cleanups.push(step),
    main,
  };
};

export type Harness = ReturnType<typeof makeHarness>;
