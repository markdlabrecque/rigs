#!/usr/bin/env bun
/**
 * End to end: the desktop app starts a down daemon, shows a running team and quits cleanly, on Linux under
 * Hyprland. Runs against real Claude Code, hc, Hyprland and a display, so it is not part of `bun run check` or CI.
 * Build the app first (`bun run build` in packages/app), then run from the repository root, in a Hyprland session:
 *
 *   CREW_CLAUDE=~/bin/claude-router bun scripts/e2e-app.ts
 *
 * Environment:
 *   CREW_CLAUDE            the command that starts Claude Code (default `claude`).
 *   CREW_E2E_TRUSTED_DIR   a folder already trusted in the seat's account (default: this repository).
 *
 * It uses its own temporary state folder, socket and private HC_SESSION, never HC_SESSION=crew, and checks that:
 *   1. with a two-seat team up, the daemon can be stopped,
 *   2. launching the app binary starts the daemon (the pid file names a live process, the socket exists),
 *   3. the app prints its `crew ui: http://...` line and that server's /api/seats lists both seats live,
 *   4. a screenshot of the app window is saved (its path is printed; it is removed with the temp folder unless
 *      CREW_E2E_KEEP_SHOT names a file to copy it to),
 *   5. closing the window (`hyprctl dispatch closewindow pid:<app pid>`) hides it: the app and its `crew ui` keep
 *      running, then quitting through the tray menu (see e2e-tray.ts) makes the app exit and leaves no `crew ui`
 *      child behind,
 *   6. the daemon is still running.
 * Needs a StatusNotifierItem tray host for the quit step. The Mac half is the owner's manual step in docs/app.md.
 */
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Schema } from 'effect';

import { SeatsResponse } from '../packages/ui/src/api.ts';
import { log, makeHarness } from './e2e-lib.ts';
import { makeTray } from './e2e-tray-lib.ts';

const h = makeHarness({ name: 'app', startDaemon: false });
const { findItem, quitFromTray, hyprClose } = makeTray(h);

const team = 'duo';
const seatA = `alpha@${team}`;
const seatB = `beta@${team}`;
const appBinary = join(h.root, 'packages/app/src-tauri/target/release/crew-app');

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const daemonPid = (): number | undefined => {
  try {
    const pid = Number.parseInt(readFileSync(join(h.stateDir, 'daemon.pid'), 'utf8'), 10);
    return Number.isNaN(pid) ? undefined : pid;
  } catch {
    return undefined;
  }
};

/** The children of `pid` that run `crew ui`, found through pgrep and /proc. */
const uiChildren = async (pid: number): Promise<ReadonlyArray<number>> => {
  const out = await h.run(['pgrep', '-P', String(pid)], { allowFail: true });
  return out
    .split('\n')
    .map((line) => Number.parseInt(line, 10))
    .filter((child) => {
      if (Number.isNaN(child)) {
        return false;
      }
      try {
        return readFileSync(`/proc/${child}/cmdline`, 'utf8').split('\0').includes('ui');
      } catch {
        return false;
      }
    });
};

const Clients = Schema.Array(
  Schema.Struct({
    pid: Schema.Number,
    at: Schema.Tuple([Schema.Number, Schema.Number]),
    size: Schema.Tuple([Schema.Number, Schema.Number]),
  }),
);

const clientOf = async (pid: number) => {
  const text = await h.run(['hyprctl', 'clients', '-j'], { allowFail: true });
  try {
    return Schema.decodeUnknownSync(Clients)(JSON.parse(text)).find((c) => c.pid === pid);
  } catch {
    return undefined;
  }
};

/** Reads `stream` until a line starting with `prefix` appears, and returns that line. */
const lineWith = async (stream: ReadableStream<Uint8Array>, prefix: string, timeoutMs: number): Promise<string> => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + timeoutMs;
  const expired = Bun.sleep(timeoutMs).then(() => undefined);
  while (Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), expired]);
    if (chunk === undefined) {
      break;
    }
    if (chunk.done) {
      break;
    }
    text += decoder.decode(chunk.value);
    const found = text.split('\n').find((line) => line.startsWith(prefix));
    if (found !== undefined) {
      reader.releaseLock();
      return found.trim();
    }
  }
  throw new Error(`the app did not print a line starting with ${JSON.stringify(prefix)}; got: ${text}`);
};

await h.main(async () => {
  if (!existsSync(appBinary)) {
    throw new Error(`${appBinary} is missing: run \`bun run build\` in packages/app`);
  }
  log(`crew daemon start: ${await h.run([h.crewBinary, 'daemon', 'start'])}`);
  const up = await h.up(team, [
    { name: 'alpha', cwd: h.trustedDir },
    { name: 'beta', cwd: h.trustedDir },
  ]);
  log(`crew up: ${up.out}`);
  await h.waitReady(seatA);
  await h.waitReady(seatB);

  await h.run([h.crewBinary, 'daemon', 'stop']);
  await h.until('the daemon to stop', 30_000, async () =>
    existsSync(join(h.stateDir, 'daemon.pid')) || existsSync(h.socket) ? undefined : true,
  );
  h.check(true, 'the daemon is stopped with the team up (pid file and socket gone)');

  const app = Bun.spawn([appBinary], { cwd: h.root, env: h.env, stdout: 'pipe', stderr: 'inherit' });
  h.onCleanup(() => app.kill());
  const line = await lineWith(app.stdout, 'crew ui: ', 120_000);
  log(line);

  const pid = daemonPid();
  h.check(pid !== undefined && alive(pid), `the app started the daemon (pid file names live process ${pid})`);
  h.check(existsSync(h.socket), 'the daemon socket exists');

  const children = await uiChildren(app.pid);
  h.check(children.length > 0, `the app has a crew ui child (${children.join(', ')})`);

  const base = line.slice('crew ui: '.length).trim();
  const response = await fetch(`${base}/api/seats`);
  const seats = Schema.decodeUnknownSync(SeatsResponse)(await response.json());
  const found = seats.teams.flatMap((group) => group.seats);
  const live = (address: string) => {
    const entry = found.find((s) => s.seat === address);
    return entry !== undefined && entry.state !== 'dead';
  };
  h.check(
    live(seatA) && live(seatB),
    `${base}/api/seats lists both seats live (${found.map((s) => `${s.seat}=${s.state}`).join(', ')})`,
  );

  const client = await h.until('the app window in hyprctl clients', 30_000, () => clientOf(app.pid));
  await Bun.sleep(3000);
  const shot = join(h.tempDir, 'app-window.png');
  const [x, y] = client.at;
  const [w, hh] = client.size;
  await h.run(['grim', '-g', `${x},${y} ${w}x${hh}`, shot]);
  h.check(existsSync(shot), `screenshot of the app window saved: ${shot}`);
  const keep = process.env['CREW_E2E_KEEP_SHOT'];
  if (keep !== undefined && keep !== '') {
    copyFileSync(shot, keep);
    log(`screenshot copied to ${keep}`);
  }

  // Closing the window hides it: the app, its crew ui child and its tray item stay.
  await hyprClose(app.pid);
  await Bun.sleep(3000);
  h.check(alive(app.pid), 'the app is still running after the window closed');
  h.check(children.every(alive), 'the crew ui child is still running after the window closed');
  const gone = await clientOf(app.pid);
  h.check(gone === undefined, 'the window is gone from hyprctl clients');

  // Quitting is through the tray menu.
  const item = await h.until('the app tray item in the StatusNotifierWatcher', 30_000, () => findItem(app.pid));
  await quitFromTray(item);
  const code = await Promise.race([app.exited, Bun.sleep(30_000).then(() => undefined)]);
  h.check(code !== undefined, `the app exited after tray Quit (exit ${code})`);
  await Bun.sleep(1000);
  h.check(
    children.every((child) => !alive(child)),
    'no crew ui child of the app is left',
  );
  const after = daemonPid();
  h.check(after !== undefined && alive(after), 'the daemon is still running');
});
