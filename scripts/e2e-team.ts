#!/usr/bin/env bun
/**
 * End to end: a team through `crew daemon`, `crew up`, `crew ps`, `crew send` and `crew down`. Runs against real Claude
 * Code and hc, so it is not part of `bun run check` or CI. Run it from the repository root:
 *
 *   CREW_CLAUDE=~/bin/claude-router bun scripts/e2e-team.ts
 *
 * Environment:
 *   CREW_CLAUDE            the command that starts Claude Code (default `claude`).
 *   CREW_E2E_TRUSTED_DIR   a folder already trusted in the seat's account (default: this repository).
 *
 * It checks that:
 *   1. `crew daemon start`, then `crew up` on a two-seat spec in the trusted folder, then `crew ps` shows both idle
 *      with no waiting,
 *   2. `crew send` from one seat (CREW_SEAT set to its address) to the other is delivered,
 *   3. `crew down` stops both and `crew ps` shows them dead, and `crew daemon stop` ends the daemon,
 *   4. `crew up` on a spec with a seat in an untrusted folder exits non-zero, reports the seat blocked, and `crew ps`
 *      shows it blocked.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { hcName } from '../packages/core/src/seat.ts';
import { log, makeHarness } from './e2e-lib.ts';

const h = makeHarness({ name: 'team', startDaemon: false });
// Under the home folder, not /tmp: Claude Code shows no trust dialog for a folder under /tmp.
const untrustedDir = mkdtempSync(join(process.env['HOME'] ?? tmpdir(), '.crew-e2e-untrusted-'));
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

/** Runs a `crew` command that may exit non-zero, returning its code and output. */
const crew = async (args: ReadonlyArray<string>, extraEnv: Record<string, string> = {}) => {
  const proc = Bun.spawn([h.crewBinary, ...args], {
    cwd: h.root,
    env: { ...h.env, ...extraEnv },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out: out.trim(), err: err.trim() };
};

const psLine = async (address: string): Promise<string | undefined> => {
  const { out } = await crew(['ps']);
  return out.split('\n').find((line) => line.trim().startsWith(`${address} `));
};

const hasState = async (address: string, state: string) => ((await psLine(address)) ?? '').includes(` ${state} `);

const teamCase = async () => {
  const started = await crew(['daemon', 'start']);
  h.check(started.code === 0, `crew daemon start exits 0 (${started.out || started.err})`);

  const spec = writeSpec('team.yaml', 'duo', [
    { name: 'alpha', cwd: h.trustedDir },
    { name: 'beta', cwd: h.trustedDir },
  ]);
  const seatA = 'alpha@duo';
  const seatB = 'beta@duo';
  h.trackSeat(hcName(seatA));
  h.trackSeat(hcName(seatB));
  const up = await crew(['up', spec]);
  log(`crew up: ${up.out} ${up.err}`);
  h.check(up.code === 0, 'crew up exits 0 for a team in the trusted folder');

  // crew up waits for each seat to settle, so ps already shows both idle and a send is delivered at once.
  const listing = await crew(['ps']);
  h.check(
    (await hasState(seatA, 'idle')) && (await hasState(seatB, 'idle')),
    `crew ps shows both seats idle right after crew up (${listing.out.replaceAll('\n', ' | ')})`,
  );

  const marker = `TEAM${Math.floor(Math.random() * 1e9)}`;
  const sent = await crew(['send', seatB, `Reply with one line and nothing else: ${marker}`], { CREW_SEAT: seatA });
  h.check(sent.code === 0, `crew send from ${seatA} to ${seatB} succeeds (${sent.out || sent.err})`);
  await h
    .until(`the marker ${marker} in ${seatB}'s pane`, 180_000, async () =>
      (await h.readPane(hcName(seatB))).includes(marker) ? true : undefined,
    )
    .catch(async (error: unknown) => {
      log(`pane at timeout:\n${await h.readPane(hcName(seatB))}`);
      throw error;
    });
  h.check(true, 'the message was delivered to the other seat');

  const down = await crew(['down', 'duo']);
  log(`crew down: ${down.out}`);
  h.check(down.code === 0, 'crew down exits 0');
  const after = await crew(['ps']);
  h.check(
    (await hasState(seatA, 'dead')) && (await hasState(seatB, 'dead')),
    `crew ps shows both seats dead after crew down (${after.out.replaceAll('\n', ' | ')})`,
  );

  const stopped = await crew(['daemon', 'stop']);
  h.check(stopped.code === 0, `crew daemon stop exits 0 (${stopped.out || stopped.err})`);
  const gone = await crew(['ps']);
  h.check(gone.code !== 0, 'the daemon no longer answers after crew daemon stop');
};

const untrustedCase = async () => {
  const started = await crew(['daemon', 'start']);
  h.check(started.code === 0, 'crew daemon start exits 0 for the untrusted case');
  const spec = writeSpec('untrusted.yaml', 'locked', [{ name: 'gate', cwd: untrustedDir }]);
  h.trackSeat('gate.locked');
  const up = await crew(['up', spec]);
  log(`crew up (untrusted): exit ${up.code} ${up.out} ${up.err}`);
  h.check(up.code !== 0, 'crew up exits non-zero for a seat in an untrusted folder');
  h.check(up.out.includes('blocked') || up.err.includes('blocked'), 'crew up reports the seat blocked');
  h.check(await hasState('gate@locked', 'blocked'), 'crew ps shows the untrusted seat blocked');
  await crew(['down', 'locked']);
  await crew(['daemon', 'stop']);
};

await h.main(async () => {
  await teamCase();
  await untrustedCase();
});
