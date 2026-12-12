import { existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveHcSession, resolveSocketPath, resolveStateDir } from '@crew/api/schemas';

export const daemonUsage = 'usage: crew daemon <start|stop>';

type Env = Readonly<Record<string, string | undefined>>;

const START_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 10_000;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
};

/** The pid in the file, or undefined when the file is missing or unreadable. */
const readPid = (file: string): number | undefined => {
  if (!existsSync(file)) {
    return undefined;
  }
  const pid = Number.parseInt(readFileSync(file, 'utf8').trim(), 10);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
};

const waitFor = async (done: () => boolean, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (done()) {
      return true;
    }
    await sleep(50);
  }
  return done();
};

/** Runs `hc server start` in Crew's hc session (a no-op when running). Resolves to a failure reason, or undefined. */
const startHcCore = async (env: Env): Promise<string | undefined> => {
  try {
    const proc = Bun.spawn(['hc', 'server', 'start'], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...env, HC_SESSION: resolveHcSession(env) },
    });
    const [stderr, code] = await Promise.all([proc.stderr.text(), proc.exited, proc.stdout.text()]);
    if (code === 0) {
      return undefined;
    }
    const detail = stderr.trim();
    return detail === '' ? `hc exited with code ${code}` : `hc exited with code ${code}: ${detail}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

/**
 * Moves the old default state folder (`rigs`) to the new one (`crew`), renaming its database files, when
 * `CREW_STATE_DIR` is unset, the old folder exists and the new one doesn't. Returns the old and new paths when
 * it moved, else undefined.
 */
export const migrateStateDir = (env: Env): { readonly from: string; readonly to: string } | undefined => {
  if (env['CREW_STATE_DIR'] !== undefined) {
    return undefined;
  }
  const base = env['XDG_STATE_HOME'] ?? join(homedir(), '.local', 'state');
  const from = join(base, 'rigs');
  const to = join(base, 'crew');
  if (!existsSync(from) || existsSync(to)) {
    return undefined;
  }
  renameSync(from, to);
  for (const suffix of ['', '-wal', '-shm']) {
    const old = join(to, `rigs.db${suffix}`);
    if (existsSync(old)) {
      renameSync(old, join(to, `crew.db${suffix}`));
    }
  }
  return { from, to };
};

const start = async (env: Env) => {
  const moved = migrateStateDir(env);
  if (moved !== undefined) {
    process.stdout.write(`moved ${moved.from} to ${moved.to}\n`);
  }
  const stateDir = resolveStateDir(env);
  const pidFile = join(stateDir, 'daemon.pid');
  const existing = readPid(pidFile);
  if (existing !== undefined && isAlive(existing)) {
    process.stdout.write(`daemon already running (pid ${existing})\n`);
    return 0;
  }
  const hcFailure = await startHcCore(env);
  if (hcFailure !== undefined) {
    process.stderr.write(`crew: cannot start hc's core: ${hcFailure}\n`);
    return 1;
  }
  mkdirSync(stateDir, { recursive: true });
  const socket = resolveSocketPath(env);
  // A socket left by a crashed daemon would pass the wait below at once.
  rmSync(socket, { force: true });
  const log = openSync(join(stateDir, 'daemon.log'), 'a');
  const binary = env['CREW_DAEMON'] ?? 'crew-daemon';
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([binary], { detached: true, stdin: 'ignore', stdout: log, stderr: log, env: { ...env } });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`crew: cannot start ${binary}: ${reason}\n`);
    return 1;
  }
  child.unref();
  writeFileSync(pidFile, `${child.pid}\n`);
  const ready = await waitFor(() => existsSync(socket) || child.exitCode !== null, START_TIMEOUT_MS);
  if (child.exitCode !== null) {
    rmSync(pidFile, { force: true });
    process.stderr.write(`crew: daemon exited with code ${child.exitCode}; see ${join(stateDir, 'daemon.log')}\n`);
    return 1;
  }
  if (!ready) {
    process.stderr.write(`crew: daemon did not open ${socket} in time; see ${join(stateDir, 'daemon.log')}\n`);
    return 1;
  }
  process.stdout.write(`daemon started (pid ${child.pid})\n`);
  return 0;
};

const stop = async (env: Env) => {
  const pidFile = join(resolveStateDir(env), 'daemon.pid');
  const pid = readPid(pidFile);
  if (pid === undefined) {
    process.stderr.write('crew: daemon is not running\n');
    return 1;
  }
  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(`crew: cannot signal pid ${pid}: ${reason}\n`);
      return 1;
    }
    if (!(await waitFor(() => !isAlive(pid), STOP_TIMEOUT_MS))) {
      process.stderr.write(`crew: daemon (pid ${pid}) did not exit in time\n`);
      return 1;
    }
  }
  rmSync(pidFile, { force: true });
  process.stdout.write('daemon stopped\n');
  return 0;
};

/** `crew daemon <start|stop>`: resolves to the exit code. */
export const daemon = async (args: ReadonlyArray<string>, env: Env) => {
  const [action] = args;
  if (action === 'start') {
    return start(env);
  }
  if (action === 'stop') {
    return stop(env);
  }
  process.stderr.write(`${daemonUsage}\n`);
  return 2;
};
