#!/usr/bin/env bun
/**
 * End to end: the desktop app's tray item, close-to-tray and notifications, on Linux under Hyprland with a
 * StatusNotifierItem tray host running (Omarchy's shell or Waybar's `tray` module). Runs against real Claude Code,
 * hc, Hyprland, the session bus and a display, so it is not part of `bun run check` or CI. It pops real
 * notifications on the screen. Build the app first (`bun run build` in packages/app), then run from the repository
 * root:
 *
 *   CREW_CLAUDE=~/bin/claude-router bun scripts/e2e-tray.ts
 *
 * The seat's account must not auto-approve `touch` (an account with `defaultMode: auto` may run it without a
 * prompt, and then the check times out waiting for one); a launcher that adds `--permission-mode default` does.
 *
 * Environment:
 *   CREW_CLAUDE            the command that starts Claude Code (default `claude`).
 *   CREW_E2E_TRUSTED_DIR   a folder already trusted in the seat's account (default: this repository).
 *
 * It uses its own temporary state folder, socket, team and private HC_SESSION, never HC_SESSION=crew, and checks:
 *   1. the app's tray item is registered with the StatusNotifierWatcher (matched by the app's pid),
 *   2. closing the window (`hyprctl dispatch closewindow pid:<app pid>`) leaves the app and its tray item running,
 *   3. a seat hitting a permission prompt raises exactly one Notify call from the app (watched with dbus-monitor)
 *      and changes the tray item's icon,
 *   4. a seat's `crew send user` raises exactly one more,
 *   5. after the prompt is answered and the mail is marked done, the icon is back,
 *   6. tray Quit (the item's com.canonical.dbusmenu `Event`) exits the app, leaves no `crew ui` behind and leaves
 *      the daemon running.
 * Clicking a notification is not checked here; see docs/app.md.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Schema } from 'effect';

import { hcName } from '../packages/core/src/seat.ts';
import { UserMailResponse } from '../packages/ui/src/api.ts';
import { log, makeHarness, sleep } from './e2e-lib.ts';
import { makeTray } from './e2e-tray-lib.ts';

const h = makeHarness({ name: 'tray', startDaemon: false });
const { namesOf, findItem, iconOf, quitFromTray, hyprClose } = makeTray(h);

const team = 'duo';
const seatA = `alpha@${team}`;
const seatB = `beta@${team}`;
const appBinary = join(h.root, 'packages/app/src-tauri/target/release/rigs-app');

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

/** Reads `stream` until a line starting with `prefix` appears, and returns that line. */
const lineWith = async (stream: ReadableStream<Uint8Array>, prefix: string, timeoutMs: number): Promise<string> => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + timeoutMs;
  const expired = Bun.sleep(timeoutMs).then(() => undefined);
  while (Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), expired]);
    if (chunk === undefined || chunk.done) {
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

/** Notify calls seen on the session bus, in order: the sender and the line's text. */
const notifies: Array<{ sender: string; line: string }> = [];
const monitor = Bun.spawn(['dbus-monitor', '--session', "interface='org.freedesktop.Notifications',member='Notify'"], {
  env: h.env,
  stdout: 'pipe',
  stderr: 'ignore',
});
h.onCleanup(() => monitor.kill());
const decoder = new TextDecoder();
let rest = '';
void monitor.stdout.pipeTo(
  new WritableStream<Uint8Array>({
    write: (chunk) => {
      rest += decoder.decode(chunk);
      const lines = rest.split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        if (line.startsWith('method call') && line.includes('member=Notify')) {
          notifies.push({ sender: /sender=(\S+)/.exec(line)?.[1] ?? '', line });
        }
      }
    },
  }),
);

/** How many Notify calls came from the app so far. */
const notifyCount = async (pid: number): Promise<number> => {
  const mine = new Set(await namesOf(pid));
  return notifies.filter((n) => mine.has(n.sender)).length;
};

/** Waits `ms`, then returns how many Notify calls the app has made. Used to show a count stays exact. */
const settledCount = async (pid: number, ms: number) => {
  await sleep(ms);
  return notifyCount(pid);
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

  const app = Bun.spawn([appBinary], { cwd: h.root, env: h.env, stdout: 'pipe', stderr: 'inherit' });
  h.onCleanup(() => app.kill());
  const line = await lineWith(app.stdout, 'crew ui: ', 120_000);
  log(line);
  const base = line.slice('crew ui: '.length).trim();
  const children = await uiChildren(app.pid);
  h.check(children.length > 0, `the app has a crew ui child (${children.join(', ')})`);

  // 1. The tray item.
  const item = await h.until('the app tray item in the StatusNotifierWatcher', 60_000, () => findItem(app.pid));
  h.check(true, `the app's tray item is registered (${item.service}${item.path})`);
  const idle = await iconOf(item);
  h.check((await notifyCount(app.pid)) === 0, 'no notification yet while nothing needs the person');

  // 2. Close the window: the app and the tray stay.
  await hyprClose(app.pid);
  await sleep(3000);
  h.check(alive(app.pid), 'the app is still running after the window closed');
  h.check((await findItem(app.pid)) !== undefined, 'the tray item is still registered after the window closed');
  h.check(children.every(alive), 'the crew ui child is still running after the window closed');

  // 3. A permission prompt: one notification, and the icon changes.
  await h.run([
    'hc',
    'send',
    hcName(seatA),
    // A Bash command outside the allowed list, so it asks. (Not Write: an account's own PreToolUse hooks may
    // refuse an edit before any prompt shows.)
    `Run the Bash command \`touch ${join(h.tempDir, 'blocked.txt')}\`, then reply with the single word done.`,
  ]);
  await h
    .until('seat alpha to show a permission prompt', 120_000, async () =>
      (await h.seatStatus(seatA)) === 'blocked' ? true : undefined,
    )
    .catch(async (error: unknown) => {
      log(`pane at timeout:\n${await h.readPane(seatA)}`);
      throw error;
    });
  await h.until('one Notify call from the app', 60_000, async () =>
    (await notifyCount(app.pid)) >= 1 ? true : undefined,
  );
  const blockedCount = await settledCount(app.pid, 8000);
  h.check(blockedCount === 1, `a permission prompt raised exactly one notification (${blockedCount})`);
  const attention = await h.until('the tray icon to change', 30_000, async () => {
    const now = await iconOf(item);
    return now === idle ? undefined : now;
  });
  h.check(attention !== idle, 'the tray icon changed for the permission prompt');

  // 4. Mail to the person: exactly one more.
  await h.run([
    'hc',
    'send',
    hcName(seatB),
    'Use the crew send command to send user this message: tray-mail from beta',
  ]);
  const mail = await h.until('the mail to the person', 120_000, async () => {
    const response = await fetch(`${base}/api/user/messages`);
    const body = Schema.decodeUnknownSync(UserMailResponse)(await response.json());
    return body.messages.length > 0 ? body.messages : undefined;
  });
  log(`mail to user: ${mail.map((m) => `#${m.id} from ${m.sender} (${m.state})`).join(', ')}`);
  await h.until('a second Notify call from the app', 60_000, async () =>
    (await notifyCount(app.pid)) >= 2 ? true : undefined,
  );
  const mailCount = await settledCount(app.pid, 8000);
  h.check(mailCount === 2, `mail to the person raised exactly one more notification (${mailCount} in all)`);

  // 5. Handle both: the icon goes back.
  await h.run(['hc', 'keys', hcName(seatA), 'enter']);
  await h.waitReady(seatA);
  for (const message of mail) {
    const done = await fetch(`${base}/api/user/messages/${message.id}/done`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    h.check(done.ok, `mail #${message.id} marked done (HTTP ${done.status})`);
  }
  const back = await h
    .until('the tray icon to go back', 60_000, async () => ((await iconOf(item)) === idle ? true : undefined))
    .catch(() => false);
  h.check(back === true, 'the tray icon is back after the prompt was answered and the mail marked done');
  h.check((await notifyCount(app.pid)) === 2, 'handling both raised no further notification');

  // 6. Quit from the tray menu.
  await quitFromTray(item);
  const code = await Promise.race([app.exited, Bun.sleep(30_000).then(() => undefined)]);
  h.check(code !== undefined, `the app exited after tray Quit (exit ${code})`);
  await sleep(1000);
  h.check(
    children.every((child) => !alive(child)),
    'no crew ui child of the app is left',
  );
  const after = daemonPid();
  h.check(after !== undefined && alive(after), 'the daemon is still running');
  const ps = await h.run([h.crewBinary, 'ps'], { allowFail: true });
  h.check(ps.includes('alpha'), 'the daemon still answers `crew ps`');
});
