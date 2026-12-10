#!/usr/bin/env bun
/**
 * End to end: mail that is delivered but never claimed is handed to the seat again after the redelivery timeout,
 * and mail the seat claims is not. Runs against real Claude Code and hc, so it is not part of `bun run check` or
 * CI. Run it from the repository root:
 *
 *   bun scripts/e2e-redeliver.ts
 *
 * Environment:
 *   RIGS_CLAUDE            the command that starts Claude Code (default `claude`); use `~/bin/claude-router`.
 *   RIGS_E2E_TRUSTED_DIR   a folder already trusted in the seat's account (default: this repository).
 *
 * It starts an hc core and the daemon (with RIGS_REDELIVERY_TIMEOUT_MS=20000) in a temporary HC_SESSION and state
 * folder, starts one seat, then checks that:
 *   1. a message the seat answers but does not claim shows up in the pane (`[rig] Message <id>`) at least twice, and
 *   2. a message the seat claims shows up exactly once, even after the timeout has passed.
 */
import { countOf, log, makeHarness, sleep } from './e2e-lib.ts';

const REDELIVERY_MS = 20_000;

const h = makeHarness({ name: 'redeliver' });
h.env['RIGS_REDELIVERY_TIMEOUT_MS'] = String(REDELIVERY_MS);

const seat = 'redeliver@redeliver';

/** Sends `body` to the seat and returns the message id printed by `rig send` (`<id> <state>`). */
const send = async (body: string) => {
  const sent = await h.run([h.rigBinary, 'send', seat, body]);
  log(`rig send: ${sent}`);
  const id = sent.split(/\s+/)[0];
  if (id === undefined || id === '') {
    throw new Error(`rig send printed no message id: ${sent}`);
  }
  return id;
};

/** Waits until `text` is in the seat's pane, logging the pane if it never shows. */
const waitFor = (what: string, timeoutMs: number, probe: (pane: string) => boolean) =>
  h
    .until(what, timeoutMs, async () => {
      const pane = await h.readPane(seat);
      return probe(pane) ? pane : undefined;
    })
    .catch(async (error: unknown) => {
      log(`pane at timeout:\n${await h.readPane(seat)}`);
      throw error;
    });

await h.main(async () => {
  const started = await h.up('redeliver', [{ name: 'redeliver', cwd: h.trustedDir }]);
  log(`rig up in ${h.trustedDir}: exit ${started.code} ${started.out}`);
  await h.waitReady(seat);
  log('seat is idle');

  // Message 1: answered but never claimed, so the daemon requeues it and hands it over again.
  const unclaimedMark = `SEEN${Math.floor(Math.random() * 1e6)}`;
  const unclaimedId = await send(
    `Reply with one line and nothing else: ${unclaimedMark}. Do NOT run rig inbox claim or rig inbox done for this message.`,
  );
  const unclaimedHeader = `[rig] Message ${unclaimedId}`;
  await waitFor(`the reply ${unclaimedMark}`, 180_000, (pane) => countOf(pane, unclaimedMark) >= 2);
  const first = countOf(await h.readPane(seat), unclaimedHeader);
  log(`header seen ${first} time(s) before the timeout`);
  const again = await waitFor(
    `${unclaimedHeader} to be handed over again`,
    REDELIVERY_MS * 4 + 120_000,
    (pane) => countOf(pane, unclaimedHeader) >= 2,
  );
  h.check(
    countOf(again, unclaimedHeader) >= 2,
    'an unclaimed message is handed to the seat again after the redelivery timeout',
  );

  // Message 2: claimed by the seat, so it must not come back.
  const claimedMark = `CLAIMED${Math.floor(Math.random() * 1e6)}`;
  const claimedId = await send(
    `First run rig inbox claim <id> for this message (the id is in the "[rig] Message" line), ` +
      `then reply with one line and nothing else: ${claimedMark}.`,
  );
  const claimedHeader = `[rig] Message ${claimedId}`;
  await waitFor(`the reply ${claimedMark}`, 180_000, (pane) => countOf(pane, claimedMark) >= 2);
  log(`waiting ${(REDELIVERY_MS * 2) / 1000}s past the timeout`);
  await sleep(REDELIVERY_MS * 2);
  const claimedCount = countOf(await h.readPane(seat), claimedHeader);
  h.check(claimedCount === 1, `a claimed message is not handed over again (header seen ${claimedCount} time(s))`);
});
