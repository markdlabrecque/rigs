#!/usr/bin/env bun
/**
 * End to end: `crew send` wakes an idle seat. Runs against real Claude Code and hc, so it is not part of
 * `bun run check` or CI. Run it from the repository root:
 *
 *   bun scripts/e2e-wake.ts
 *
 * Environment:
 *   CREW_CLAUDE            the command that starts Claude Code (default `claude`); use `~/bin/claude-router`.
 *   CREW_E2E_TRUSTED_DIR   a folder already trusted in the seat's account (default: this repository).
 *
 * It starts an hc core and the daemon in a temporary HC_SESSION and state folder, then checks that:
 *   1. a message sent to an idle seat rings the doorbell and arrives in the seat's next turn, and
 *   2. a seat started in an untrusted folder is reported as blocked (the trust dialog) instead of hanging.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DOORBELL, log, makeHarness } from './e2e-lib.ts';

const h = makeHarness({ name: 'e2e' });
// Under the home folder, not /tmp: Claude Code shows no trust dialog for a folder under /tmp.
const untrustedDir = mkdtempSync(join(process.env['HOME'] ?? tmpdir(), '.crew-e2e-untrusted-'));
h.onCleanup(() => rmSync(untrustedDir, { recursive: true, force: true }));

const seat = 'wake@e2e';
const locked = 'untrusted@locked';

const wakeCase = async () => {
  const started = await h.up('e2e', [{ name: 'wake', cwd: h.trustedDir }]);
  log(`crew up in ${h.trustedDir}: exit ${started.code} ${started.out}`);
  await h.waitReady(seat);
  log('seat is idle');

  // The marker only exists once the seat joins the two parts, so seeing it proves the body arrived.
  const partA = `WAKE${Math.floor(Math.random() * 1e6)}`;
  const partB = `OK${Math.floor(Math.random() * 1e6)}`;
  const body = `Reply with one line and nothing else: "${partA}" and "${partB}" joined with no space and no quotes.`;
  const sent = await h.run([h.crewBinary, 'send', seat, body]);
  log(`crew send: ${sent}`);

  const marker = `${partA}${partB}`;
  const pane = await h
    .until(`the marker ${marker} in the seat's reply`, 180_000, async () => {
      const text = await h.readPane(seat);
      return text.includes(marker) ? text : undefined;
    })
    .catch(async (error: unknown) => {
      log(`pane at timeout:\n${await h.readPane(seat)}`);
      throw error;
    });
  h.check(pane.includes(DOORBELL), 'the doorbell line was typed into the pane');
  h.check(true, 'the message arrived in the seat’s next turn (marker found in its reply)');
};

const untrustedCase = async () => {
  await h.up('locked', [{ name: 'untrusted', cwd: untrustedDir }]);
  // The trust dialog appears a moment after launch; the seat must report it rather than wait for an idle that never comes.
  const status = await h
    .until('the untrusted seat to report blocked', 60_000, async () => {
      const current = await h.seatStatus(locked);
      return current === 'blocked' ? current : undefined;
    })
    .catch(async (error: unknown) => {
      log(`pane at timeout:\n${await h.readPane(locked)}`);
      throw error;
    });
  h.check(status === 'blocked', 'an untrusted folder reports blocked (the trust dialog), not a hang');
  h.check(/trust/i.test(await h.readPane(locked)), 'the blocked seat shows the trust dialog');
};

await h.main(async () => {
  await wakeCase();
  await untrustedCase();
});
