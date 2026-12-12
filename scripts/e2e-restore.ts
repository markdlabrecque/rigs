#!/usr/bin/env bun
/**
 * End to end: a real seat survives a crash, a daemon restart and a reboot-like loss of hc's core. Runs against
 * real Claude Code and hc, so it is not part of `bun run check` or CI. Run it from the repository root:
 *
 *   CREW_CLAUDE=~/bin/claude-router bun scripts/e2e-restore.ts
 *
 * Environment:
 *   CREW_CLAUDE            the command that starts Claude Code (default `claude`).
 *   CREW_E2E_TRUSTED_DIR   a folder already trusted in the seat's account (default: this repository).
 *
 * `crew daemon start` and a one-seat `crew up`; the seat is told a random codeword. Then:
 *   1. the seat's claude process is killed with the daemon still running. The script waits for `crew ps` to show
 *      the seat `dead`. A message sent with `crew send` to the dead seat is held (`queued`). `crew up` says
 *      `resumed`, the seat still knows the codeword and replies to the held message,
 *   2. the daemon is stopped, `hc server stop` ends the core, `crew daemon start` brings the core back. The daemon
 *      resumes seats on start (#41), so the script waits for `crew ps` to show the seat not dead. `crew up` then
 *      says `already running; nothing changed` and the seat still knows the codeword.
 * After each `crew up`, `crew ps --seat` shows the same folder and guidance as before. Auto-restore delivering
 * queued mail is covered by e2e-autorestore.ts.
 */

import { hcName } from '../packages/core/src/seat.ts';
import { dashed, log, makeHarness, stateOf } from './e2e-lib.ts';

const h = makeHarness({ name: 'restore', startDaemon: false });

const team = 'solo';
const seat = `keeper@${team}`;
// The guidance `h.up` writes for every seat.
const role = 'You are a test seat. Follow the instructions in messages you receive.';
const rand = () => Math.floor(Math.random() * 1e9);

const crew = (...args: ReadonlyArray<string>) => h.run([h.crewBinary, ...args], { allowFail: true });

/** Sends the codeword and waits for the seat to acknowledge it and finish the turn. */
const tell = async (word: string) => {
  const n = rand();
  const sent = await crew(
    'send',
    seat,
    `Remember this codeword: ${word}. Reply with one line only: the word ACK, a dash, then ${n}.`,
  );
  log(`crew send: ${sent}`);
  await h.waitPane(seat, dashed('ACK', n));
  await h.waitReady(seat);
};

/** Asks for the codeword and checks the reply holds it. The question never holds `TAG=word`, only the reply does. */
const recall = async (word: string, label: string) => {
  const tag = `RECALL${rand()}`;
  await crew('send', seat, `Reply with one line only, ${tag}= followed by the codeword I told you.`);
  let ok = true;
  await h.waitPane(seat, `${tag}=${word}`, 240_000).catch(() => {
    ok = false;
  });
  h.check(ok, `${label}: the seat's reply holds the codeword`);
  await h.waitReady(seat);
};

/** Stored folder and guidance as `crew ps --seat` shows them. */
const stored = (text: string) => ({ cwd: text.includes(h.trustedDir), guidance: text.includes(role) });

/** The seat's state in `crew ps` (`live`, `dead`, ...), or undefined when it isn't listed. */
const seatState = async (): Promise<string | undefined> =>
  new RegExp(`^\\s+${seat} (\\S+)`, 'm').exec(await crew('ps'))?.[1];

const restoreUp = async (label: string, expected: string) => {
  const up = await h.up(team, [{ name: 'keeper', cwd: h.trustedDir }]);
  log(`crew up (${label}): exit ${up.code} ${up.out}`);
  h.check(up.out.includes(expected), `${label}: crew up says ${expected}`);
  await h.waitReady(seat);
  const ps = await crew('ps', '--seat', seat);
  const now = stored(ps);
  h.check(
    now.cwd && now.guidance,
    `${label}: crew ps --seat shows the same folder and guidance (${JSON.stringify(now)})`,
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
  const started = await crew('daemon', 'start');
  log(`crew daemon start: ${started}`);

  const word = `CODEWORD${rand()}`;
  h.trackSeat(hcName(seat));
  const first = await h.up(team, [{ name: 'keeper', cwd: h.trustedDir }]);
  log(`crew up: exit ${first.code} ${first.out}`);
  h.check(first.code === 0, 'crew up exits 0 (no seat blocked)');
  await h.waitReady(seat);
  const before = stored(await crew('ps', '--seat', seat));
  h.check(
    before.cwd && before.guidance,
    `crew ps --seat shows the folder and guidance before the crash (${JSON.stringify(before)})`,
  );
  await tell(word);

  // Case 1: the claude process dies; the daemon keeps running.
  const pid = await hcPid();
  if (pid === undefined) {
    throw new Error('hc reports no pid for the seat');
  }
  log(`killing claude, pid ${pid}`);
  await h.run(['pkill', '-KILL', '-P', String(pid)], { allowFail: true });
  await h.run(['kill', '-KILL', String(pid)], { allowFail: true });
  await h.until('hc to report the seat not live', 60_000, async () =>
    (await hcState()) === 'live' ? undefined : true,
  );
  await h.until('crew ps to show the seat dead', 60_000, async () =>
    (await seatState()) === 'dead' ? true : undefined,
  );
  // Mail sent while the seat is dead is accepted and held, then arrives once `crew up` resumes the seat.
  const dead = rand();
  const held = await crew('send', seat, `Reply with one line only: the word DEAD, a dash, then ${dead}.`);
  log(`crew send to the dead seat: ${held}`);
  h.check(/\bqueued\b/.test(held), 'a message to the dead seat is accepted and held (queued)');
  await restoreUp('after a crash', 'resumed');
  let arrived = true;
  await h.waitPane(seat, dashed('DEAD', dead), 240_000).catch(() => {
    arrived = false;
  });
  h.check(arrived, 'the message sent to the dead seat arrives after crew up resumes it');
  await h.waitReady(seat);
  await recall(word, 'after a crash');

  // Case 2: the daemon and hc's core both go away, as in a reboot.
  log(`crew daemon stop: ${await crew('daemon', 'stop')}`);
  await h.run(['hc', 'server', 'stop'], { allowFail: true });
  log(`crew daemon start: ${await crew('daemon', 'start')}`);
  await h.until('crew ps to show the seat not dead', 180_000, async () => {
    const state = await seatState();
    return state !== undefined && state !== 'dead' ? true : undefined;
  });
  await h.waitReady(seat);
  await restoreUp('after the daemon and hc core restart', 'already running; nothing changed');
  await recall(word, 'after the daemon and hc core restart');
});
