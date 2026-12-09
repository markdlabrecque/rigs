#!/usr/bin/env bun
/**
 * End to end: `rig send` wakes an idle seat. Runs against real Claude Code and hc, so it is not part of
 * `bun run check` or CI. Run it from the repository root:
 *
 *   bun scripts/e2e-wake.ts
 *
 * Environment:
 *   RIGS_CLAUDE            the command that starts Claude Code (default `claude`); use `~/bin/claude-router`.
 *   RIGS_E2E_TRUSTED_DIR   a folder already trusted in the seat's account (default: this repository).
 *
 * It starts an hc core and the daemon in a temporary HC_SESSION and state folder, then checks that:
 *   1. a message sent to an idle seat rings the doorbell and arrives in the seat's next turn, and
 *   2. a seat started in an untrusted folder is reported as blocked (the trust dialog) instead of hanging.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

type Env = Record<string, string>;

const root = resolve(import.meta.dir, '..');
const tempDir = mkdtempSync(join(tmpdir(), 'rigs-e2e-'));
const stateDir = join(tempDir, 'state');
mkdirSync(stateDir, { recursive: true });
const socket = join(tempDir, 'rigs.sock');
const session = `rigs-e2e-${process.pid}`;
const trustedDir = process.env['RIGS_E2E_TRUSTED_DIR'] ?? root;
// Under the home folder, not /tmp: Claude Code shows no trust dialog for a folder under /tmp.
const untrustedDir = mkdtempSync(join(process.env['HOME'] ?? tmpdir(), '.rigs-e2e-untrusted-'));
const hookBinary = join(root, 'packages/hooks/dist/rig-hook');
const rigBinary = join(root, 'packages/cli/dist/rig');
const DOORBELL = '[rig] You have new messages.';

const env: Env = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);
env['HC_SESSION'] = session;
env['RIGS_SOCKET'] = socket;
env['RIGS_STATE_DIR'] = stateDir;
env['RIG_HOOK'] = hookBinary;

const log = (message: string) => {
  process.stdout.write(`[${new Date().toTimeString().slice(0, 8)}] ${message}\n`);
};

const sleep = (ms: number) => Bun.sleep(ms);

const run = async (cmd: ReadonlyArray<string>, options: { cwd?: string; allowFail?: boolean } = {}) => {
  const proc = Bun.spawn([...cmd], { cwd: options.cwd ?? root, env, stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  if (code !== 0 && options.allowFail !== true) {
    throw new Error(`${cmd.join(' ')} exited ${code}: ${err.trim() || out.trim()}`);
  }
  return out.trim();
};

const until = async <T>(what: string, timeoutMs: number, probe: () => Promise<T | undefined>): Promise<T> => {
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

/** Reads `value.status.state` (hc's terminal facts) or `value.state` (the daemon's reply) when it is a string. */
const stateOf = (value: unknown, viaStatus: boolean): string | undefined => {
  let node = value;
  if (viaStatus) {
    node = typeof node === 'object' && node !== null && 'status' in node ? node.status : undefined;
  }
  return typeof node === 'object' && node !== null && 'state' in node && typeof node.state === 'string'
    ? node.state
    : undefined;
};

const seatStatus = async (seat: string): Promise<string | undefined> => {
  const text = await run(['hc', 'get', seat, '--json'], { allowFail: true });
  try {
    return stateOf(JSON.parse(text), true);
  } catch {
    return undefined;
  }
};

const readPane = (seat: string) => run(['hc', 'read', seat, '--lines', '200'], { allowFail: true });

const startSeat = async (seat: string, cwd: string): Promise<{ seat: string; state: string }> => {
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

const failures: Array<string> = [];
const check = (ok: boolean, what: string) => {
  log(`${ok ? 'PASS' : 'FAIL'}: ${what}`);
  if (!ok) {
    failures.push(what);
  }
};

let daemon: ReturnType<typeof Bun.spawn> | undefined;

const cleanup = async () => {
  for (const seat of ['wake', 'untrusted']) {
    await run(['hc', 'kill', seat], { allowFail: true });
  }
  daemon?.kill();
  await run(['hc', 'server', 'stop'], { allowFail: true });
  rmSync(tempDir, { recursive: true, force: true });
  rmSync(untrustedDir, { recursive: true, force: true });
};

const wakeCase = async () => {
  const started = await startSeat('wake', trustedDir);
  log(`seat wake started in ${trustedDir}: ${started.state}`);
  await until('the seat to report idle', 120_000, async () => {
    const status = await seatStatus('wake');
    if (status === 'blocked') {
      throw new Error(`seat is blocked, is ${trustedDir} trusted?\n${await readPane('wake')}`);
    }
    return status === 'idle' || status === 'done' ? status : undefined;
  });
  log('seat is idle');

  // The marker only exists once the seat joins the two parts, so seeing it proves the body arrived.
  const partA = `WAKE${Math.floor(Math.random() * 1e6)}`;
  const partB = `OK${Math.floor(Math.random() * 1e6)}`;
  const body = `Reply with one line and nothing else: "${partA}" and "${partB}" joined with no space and no quotes.`;
  const sent = await run([rigBinary, 'send', 'wake', body]);
  log(`rig send: ${sent}`);

  const marker = `${partA}${partB}`;
  const pane = await until(`the marker ${marker} in the seat's reply`, 180_000, async () => {
    const text = await readPane('wake');
    return text.includes(marker) ? text : undefined;
  }).catch(async (error: unknown) => {
    log(`pane at timeout:\n${await readPane('wake')}`);
    throw error;
  });
  check(pane.includes(DOORBELL), 'the doorbell line was typed into the pane');
  check(true, 'the message arrived in the seat’s next turn (marker found in its reply)');
};

const untrustedCase = async () => {
  await startSeat('untrusted', untrustedDir);
  // The trust dialog appears a moment after launch; the seat must report it rather than wait for an idle that never comes.
  const status = await until('the untrusted seat to report blocked', 60_000, async () => {
    const current = await seatStatus('untrusted');
    return current === 'blocked' ? current : undefined;
  }).catch(async (error: unknown) => {
    log(`pane at timeout:\n${await readPane('untrusted')}`);
    throw error;
  });
  check(status === 'blocked', 'an untrusted folder reports blocked (the trust dialog), not a hang');
  check(/trust/i.test(await readPane('untrusted')), 'the blocked seat shows the trust dialog');
};

const main = async () => {
  log(`claude: ${await run([env['RIGS_CLAUDE'] ?? 'claude', '--version'])}`);
  log(`hc: ${await run(['hc', '--version'])}`);
  log(`bun: ${Bun.version}`);
  log(`HC_SESSION=${session} state=${stateDir}`);

  await run(['bun', 'run', 'build'], { cwd: join(root, 'packages/hooks') });
  await run(['bun', 'run', 'build'], { cwd: join(root, 'packages/cli') });
  await run(['hc', 'server', 'start']);

  daemon = Bun.spawn(['bun', join(root, 'packages/daemon/src/main.ts')], { env, stdout: 'inherit', stderr: 'inherit' });
  await until('the daemon socket', 30_000, async () => (existsSync(socket) ? true : undefined));
  await sleep(500);

  await wakeCase();
  await untrustedCase();
};

try {
  await main();
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
  log(`ERROR: ${failures.at(-1)}`);
} finally {
  await cleanup();
}

log(failures.length === 0 ? 'all checks passed' : `${failures.length} failure(s)`);
process.exit(failures.length === 0 ? 0 : 1);
