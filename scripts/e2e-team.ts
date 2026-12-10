#!/usr/bin/env bun
/**
 * End to end: a team through `rig daemon`, `rig up`, `rig ps`, `rig send` and `rig down`. Runs against real Claude
 * Code and hc, so it is not part of `bun run check` or CI. Run it from the repository root:
 *
 *   RIGS_CLAUDE=~/bin/claude-router bun scripts/e2e-team.ts
 *
 * Environment:
 *   RIGS_CLAUDE            the command that starts Claude Code (default `claude`).
 *   RIGS_E2E_TRUSTED_DIR   a folder already trusted in the seat's account (default: this repository).
 *
 * It checks that:
 *   1. `rig daemon start`, then `rig up` on a two-seat spec in the trusted folder, then `rig ps` shows both idle,
 *   2. `rig send` from one seat (RIGS_SEAT set to its address) to the other is delivered,
 *   3. `rig down` stops both and `rig ps` shows them dead, and `rig daemon stop` ends the daemon,
 *   4. `rig up` on a spec with a seat in an untrusted folder ends with the seat blocked in `rig ps`, not a hang.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { log, makeHarness } from './e2e-lib.ts';

const h = makeHarness({ name: 'team', startDaemon: false });
// Under the home folder, not /tmp: Claude Code shows no trust dialog for a folder under /tmp.
const untrustedDir = mkdtempSync(join(process.env['HOME'] ?? tmpdir(), '.rigs-e2e-untrusted-'));
h.onCleanup(() => rmSync(untrustedDir, { recursive: true, force: true }));

const specDir = join(h.tempDir, 'specs');
mkdirSync(specDir, { recursive: true });
const guidance = join(specDir, 'guidance.md');
writeFileSync(guidance, 'You are a test seat. Follow the instructions in messages you receive.\n');

const writeSpec = (file: string, team: string, seats: ReadonlyArray<{ name: string; cwd: string }>) => {
  const lines = [`team: ${team}`, 'seats:'];
  for (const seat of seats) {
    lines.push(
      `  - name: ${seat.name}`,
      `    cwd: ${JSON.stringify(seat.cwd)}`,
      `    guidance: ${JSON.stringify(guidance)}`,
    );
  }
  const path = join(specDir, file);
  writeFileSync(path, `${lines.join('\n')}\n`);
  return path;
};

/** Runs a `rig` command that may exit non-zero, returning its code and output. */
const rig = async (args: ReadonlyArray<string>, extraEnv: Record<string, string> = {}) => {
  const proc = Bun.spawn([h.rigBinary, ...args], {
    cwd: h.root,
    env: { ...h.env, ...extraEnv },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out: out.trim(), err: err.trim() };
};

// hc names use '.' where the address has '@'.
const hcName = (seat: string) => seat.replaceAll('@', '.');

const psLine = async (address: string): Promise<string | undefined> => {
  const { out } = await rig(['ps']);
  return out.split('\n').find((line) => line.trim().startsWith(`${address} `));
};

const hasState = async (address: string, state: string) => ((await psLine(address)) ?? '').includes(` ${state} `);

const teamCase = async () => {
  const started = await rig(['daemon', 'start']);
  h.check(started.code === 0, `rig daemon start exits 0 (${started.out || started.err})`);

  const spec = writeSpec('team.yaml', 'duo', [
    { name: 'alpha', cwd: h.trustedDir },
    { name: 'beta', cwd: h.trustedDir },
  ]);
  const seatA = 'alpha@duo';
  const seatB = 'beta@duo';
  h.trackSeat(hcName(seatA));
  h.trackSeat(hcName(seatB));
  const up = await rig(['up', spec]);
  log(`rig up: ${up.out} ${up.err}`);
  h.check(up.code === 0, 'rig up exits 0 for a team in the trusted folder');

  await h.until('both seats to show idle in rig ps', 120_000, async () =>
    (await hasState(seatA, 'idle')) && (await hasState(seatB, 'idle')) ? true : undefined,
  );
  h.check(true, 'rig ps shows both seats idle');
  // rig ps shows the daemon's view; wait until Claude Code itself is waiting for input before sending.
  await h.waitReady(hcName(seatA));
  await h.waitReady(hcName(seatB));

  const marker = `TEAM${Math.floor(Math.random() * 1e9)}`;
  const sent = await rig(['send', seatB, `Reply with one line and nothing else: ${marker}`], { RIGS_SEAT: seatA });
  h.check(sent.code === 0, `rig send from ${seatA} to ${seatB} succeeds (${sent.out || sent.err})`);
  await h
    .until(`the marker ${marker} in ${seatB}'s pane`, 180_000, async () =>
      (await h.readPane(hcName(seatB))).includes(marker) ? true : undefined,
    )
    .catch(async (error: unknown) => {
      log(`pane at timeout:\n${await h.readPane(hcName(seatB))}`);
      throw error;
    });
  h.check(true, 'the message was delivered to the other seat');

  const down = await rig(['down', 'duo']);
  log(`rig down: ${down.out}`);
  h.check(down.code === 0, 'rig down exits 0');
  const after = await rig(['ps']);
  h.check(
    (await hasState(seatA, 'dead')) && (await hasState(seatB, 'dead')),
    `rig ps shows both seats dead after rig down (${after.out.replaceAll('\n', ' | ')})`,
  );

  const stopped = await rig(['daemon', 'stop']);
  h.check(stopped.code === 0, `rig daemon stop exits 0 (${stopped.out || stopped.err})`);
  const gone = await rig(['ps']);
  h.check(gone.code !== 0, 'the daemon no longer answers after rig daemon stop');
};

const untrustedCase = async () => {
  const started = await rig(['daemon', 'start']);
  h.check(started.code === 0, 'rig daemon start exits 0 for the untrusted case');
  const spec = writeSpec('untrusted.yaml', 'locked', [{ name: 'gate', cwd: untrustedDir }]);
  h.trackSeat('gate.locked');
  const up = await rig(['up', spec]);
  log(`rig up (untrusted): exit ${up.code} ${up.out} ${up.err}`);
  // Right after launch the trust dialog may not be up yet, so rig up can still say idle; the follower marks it blocked.
  await h.until('the untrusted seat to show blocked in rig ps', 60_000, async () =>
    (await hasState('gate@locked', 'blocked')) ? true : undefined,
  );
  h.check(true, 'an untrusted folder shows the seat blocked in rig ps, not a hang');
  await rig(['down', 'locked']);
  await rig(['daemon', 'stop']);
};

await h.main(async () => {
  await teamCase();
  await untrustedCase();
});
