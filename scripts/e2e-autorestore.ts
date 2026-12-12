#!/usr/bin/env bun
/**
 * End to end: a two-seat team comes back when the daemon starts, with no `rig up`. Runs against real Claude Code
 * and hc, so it is not part of `bun run check` or CI. Run it from the repository root:
 *
 *   RIGS_CLAUDE=~/bin/claude-router bun scripts/e2e-autorestore.ts
 *
 * Environment:
 *   RIGS_CLAUDE            the command that starts Claude Code (default `claude`).
 *   RIGS_E2E_TRUSTED_DIR   a folder already trusted in the seat's account (default: this repository).
 *
 * It uses its own temporary state folder and a private HC_SESSION, never HC_SESSION=rigs. Two cases:
 *   1. `rig daemon start`, a two-seat team, each seat told a random codeword. `hc server stop` ends the core while
 *      the daemon runs; once `rig ps` shows both seats dead, each gets one `rig send` (queued), the daemon is
 *      stopped and started again. Without `rig up`, both seats come back live and each replies to its queued
 *      message with its codeword and a marker only that message can produce.
 *   2. `rig down` the team, stop the daemon and the core, `rig daemon start`: both seats stay dead.
 */

import { hcName } from '../packages/core/src/seat.ts';
import { log, makeHarness, sleep } from './e2e-lib.ts';

const h = makeHarness({ name: 'autorestore', startDaemon: false });

const team = 'pair';
const names = ['alpha', 'beta'] as const;
const addr = (name: string) => `${name}@${team}`;
const rand = () => Math.floor(Math.random() * 1e9);

const rig = (...args: ReadonlyArray<string>) => h.run([h.rigBinary, ...args], { allowFail: true });

/** The state `rig ps` shows for each of the team's seats (`dead`, `idle`, ...). */
const states = async (): Promise<Record<string, string | undefined>> => {
  const text = await rig('ps');
  return Object.fromEntries(names.map((name) => [name, new RegExp(`^\\s+${addr(name)} (\\S+)`, 'm').exec(text)?.[1]]));
};

const allIn = (found: Record<string, string | undefined>, dead: boolean) =>
  names.every((name) => found[name] !== undefined && (found[name] === 'dead') === dead);

const waitStates = (what: string, dead: boolean, timeoutMs: number) =>
  h.until(what, timeoutMs, async () => (allIn(await states(), dead) ? true : undefined));

await h.main(async () => {
  log(`rig daemon start: ${await rig('daemon', 'start')}`);

  const words = new Map<string, string>();
  for (const name of names) {
    words.set(name, `CODEWORD${rand()}`);
    h.trackSeat(hcName(addr(name)));
  }
  const first = await h.up(
    team,
    names.map((name) => ({ name, cwd: h.trustedDir })),
  );
  log(`rig up: exit ${first.code} ${first.out}`);
  h.check(first.code === 0, 'rig up exits 0 (no seat blocked)');
  for (const name of names) {
    await h.waitReady(addr(name));
  }
  for (const name of names) {
    const n = rand();
    const sent = await rig(
      'send',
      addr(name),
      `Remember this codeword: ${words.get(name)}. Reply with one line only: the word ACK, a dash, then ${n}.`,
    );
    log(`rig send: ${sent}`);
    // Known flake (rigs-ult): this wait can time out with delivery working. In a reproduced run the doorbell rang
    // at +1.4 s, the message was done and the turn over at +9.8 s, but Claude wrote `ACK - <n>`, spaces around the
    // dash, so the `ACK-<n>` needle never matched. The cause is the reply's format, not Rigs or start-up.
    await h.waitPane(addr(name), `ACK-${n}`);
    await h.waitReady(addr(name));
  }

  // Case 1: the core goes away under a running daemon, then the daemon restarts.
  log(`hc server stop: ${await h.run(['hc', 'server', 'stop'], { allowFail: true })}`);
  await waitStates('both seats to show dead in rig ps', true, 120_000);
  h.check(true, 'rig ps shows both seats dead after the core stopped');

  const markers = new Map<string, number>();
  for (const name of names) {
    const marker = rand();
    markers.set(name, marker);
    const held = await rig(
      'send',
      addr(name),
      `Reply with one line only: the codeword I told you, a dash, then ${marker}.`,
    );
    log(`rig send to dead ${addr(name)}: ${held}`);
    h.check(/\bqueued\b/.test(held), `a message to dead ${addr(name)} is queued`);
  }
  log(`rig daemon stop: ${await rig('daemon', 'stop')}`);
  log(`rig daemon start: ${await rig('daemon', 'start')}`);
  await waitStates('both seats to be live again, without rig up', false, 180_000);
  h.check(true, 'rig daemon start brought both seats back (rig ps shows them live)');
  for (const name of names) {
    const needle = `${words.get(name)}-${markers.get(name)}`;
    let ok = true;
    await h.waitPane(addr(name), needle, 240_000).catch(() => {
      ok = false;
    });
    h.check(ok, `${addr(name)} replied to its queued message with its codeword and the marker`);
  }
  for (const name of names) {
    await h.waitReady(addr(name));
  }

  // Case 2: a team taken down stays down.
  log(`rig down: ${await rig('down', team)}`);
  await waitStates('both seats to show dead after rig down', true, 60_000);
  log(`rig daemon stop: ${await rig('daemon', 'stop')}`);
  await h.run(['hc', 'server', 'stop'], { allowFail: true });
  log(`rig daemon start: ${await rig('daemon', 'start')}`);
  await sleep(10_000);
  const after = await states();
  h.check(allIn(after, true), `both seats stay dead after rig down and a daemon start (${JSON.stringify(after)})`);
});
