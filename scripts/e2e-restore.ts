#!/usr/bin/env bun
/**
 * End to end: a real seat survives a crash, a daemon restart and a reboot-like loss of hc's core. Runs against
 * real Claude Code and hc, so it is not part of `bun run check` or CI. Run it from the repository root:
 *
 *   RIGS_CLAUDE=~/bin/claude-router bun scripts/e2e-restore.ts
 *
 * Environment:
 *   RIGS_CLAUDE            the command that starts Claude Code (default `claude`).
 *   RIGS_E2E_TRUSTED_DIR   a folder already trusted in the seat's account (default: this repository).
 *
 * `rig daemon start` and a one-seat `rig up`; the seat is told a random codeword. Then:
 *   1. the seat's claude process is killed, the daemon is stopped and started, `rig up` says `resumed`, and the
 *      seat still knows the codeword. A message sent with `rig send` while the seat is dead is held, and the
 *      resumed seat replies to it,
 *   2. the daemon is stopped, `hc server stop` ends the core, `rig daemon start` brings the core back, `rig up`
 *      says `resumed`, and the seat still knows the codeword.
 * After each `rig up`, `rig ps --seat` shows the same folder and guidance as before.
 */

import { hcName } from '../packages/core/src/seat.ts';
import { log, makeHarness, stateOf } from './e2e-lib.ts';

const h = makeHarness({ name: 'restore', startDaemon: false });

const team = 'solo';
const seat = `keeper@${team}`;
// The guidance `h.up` writes for every seat.
const role = 'You are a test seat. Follow the instructions in messages you receive.';
const rand = () => Math.floor(Math.random() * 1e9);

const rig = (...args: ReadonlyArray<string>) => h.run([h.rigBinary, ...args], { allowFail: true });

const dump = async () => log(`pane of ${seat}:\n${await h.readPane(hcName(seat))}`);

/** Waits until the seat's pane holds `needle`, failing at once if the seat is blocked. */
const waitPane = async (needle: string, timeoutMs = 180_000) => {
  try {
    await h.until(`${JSON.stringify(needle)} in the pane of ${seat}`, timeoutMs, async () => {
      if ((await h.seatStatus(seat)) === 'blocked') {
        throw new Error(`seat ${seat} is blocked (a permission prompt?)\n${await h.readPane(hcName(seat))}`);
      }
      return (await h.readPane(hcName(seat))).includes(needle) ? true : undefined;
    });
  } catch (error) {
    await dump();
    throw error;
  }
};

/** Sends the codeword and waits for the seat to acknowledge it and finish the turn. */
const tell = async (word: string) => {
  const n = rand();
  const sent = await rig(
    'send',
    seat,
    `Remember this codeword: ${word}. Reply with one line only: the word ACK, a dash, then ${n}.`,
  );
  log(`rig send: ${sent}`);
  await waitPane(`ACK-${n}`);
  await h.waitReady(seat);
};

/** Asks for the codeword and checks the reply holds it. The question never holds `TAG=word`, only the reply does. */
const recall = async (word: string, label: string) => {
  const tag = `RECALL${rand()}`;
  await rig('send', seat, `Reply with one line only, ${tag}= followed by the codeword I told you.`);
  let ok = true;
  await waitPane(`${tag}=${word}`, 240_000).catch(() => {
    ok = false;
  });
  h.check(ok, `${label}: the seat's reply holds the codeword`);
  await h.waitReady(seat);
};

/** Stored folder and guidance as `rig ps --seat` shows them. */
const stored = (text: string) => ({ cwd: text.includes(h.trustedDir), guidance: text.includes(role) });

const restoreUp = async (label: string) => {
  const up = await h.up(team, [{ name: 'keeper', cwd: h.trustedDir }]);
  log(`rig up (${label}): exit ${up.code} ${up.out}`);
  h.check(up.out.includes('resumed'), `${label}: rig up says resumed`);
  await h.waitReady(seat);
  const ps = await rig('ps', '--seat', seat);
  const now = stored(ps);
  h.check(
    now.cwd && now.guidance,
    `${label}: rig ps --seat shows the same folder and guidance (${JSON.stringify(now)})`,
  );
};

/** hc's process id for the seat's terminal, or undefined. */
const hcPid = async (): Promise<number | undefined> => {
  const text = await h.run(['hc', 'get', hcName(seat), '--json'], { allowFail: true });
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && 'pid' in parsed && typeof parsed.pid === 'number'
      ? parsed.pid
      : undefined;
  } catch {
    return undefined;
  }
};

/** hc's terminal state for the seat (`live`, `finished`, ...). */
const hcState = async (): Promise<string | undefined> => {
  const text = await h.run(['hc', 'get', hcName(seat), '--json'], { allowFail: true });
  try {
    return stateOf(JSON.parse(text), false);
  } catch {
    return undefined;
  }
};

await h.main(async () => {
  const started = await rig('daemon', 'start');
  log(`rig daemon start: ${started}`);

  const word = `CODEWORD${rand()}`;
  h.trackSeat(hcName(seat));
  const first = await h.up(team, [{ name: 'keeper', cwd: h.trustedDir }]);
  log(`rig up: exit ${first.code} ${first.out}`);
  h.check(first.code === 0, 'rig up exits 0 (no seat blocked)');
  await h.waitReady(seat);
  const before = stored(await rig('ps', '--seat', seat));
  h.check(
    before.cwd && before.guidance,
    `rig ps --seat shows the folder and guidance before the crash (${JSON.stringify(before)})`,
  );
  await tell(word);

  // Case 1: the claude process dies and the daemon restarts.
  const pid = await hcPid();
  if (pid === undefined) {
    throw new Error('hc reports no pid for the seat');
  }
  log(`killing claude, pid ${pid}`);
  await h.run(['pkill', '-KILL', '-P', String(pid)], { allowFail: true });
  await h.run(['kill', '-KILL', String(pid)], { allowFail: true });
  await h.until('hc to report the seat finished', 60_000, async () =>
    (await hcState()) === 'live' ? undefined : true,
  );
  log(`rig daemon stop: ${await rig('daemon', 'stop')}`);
  log(`rig daemon start: ${await rig('daemon', 'start')}`);
  // Mail sent while the seat is dead is accepted and held, then arrives once `rig up` resumes the seat.
  const dead = rand();
  const held = await rig('send', seat, `Reply with one line only: the word DEAD, a dash, then ${dead}.`);
  log(`rig send to the dead seat: ${held}`);
  h.check(/\bqueued\b/.test(held), 'a message to the dead seat is accepted and held (queued)');
  await restoreUp('after a crash and daemon restart');
  let arrived = true;
  await waitPane(`DEAD-${dead}`, 240_000).catch(() => {
    arrived = false;
  });
  h.check(arrived, 'the message sent to the dead seat arrives after rig up resumes it');
  await h.waitReady(seat);
  await recall(word, 'after a crash and daemon restart');

  // Case 2: the daemon and hc's core both go away, as in a reboot.
  log(`rig daemon stop: ${await rig('daemon', 'stop')}`);
  await h.run(['hc', 'server', 'stop'], { allowFail: true });
  log(`rig daemon start: ${await rig('daemon', 'start')}`);
  await restoreUp('after the daemon and hc core restart');
  await recall(word, 'after the daemon and hc core restart');
});
