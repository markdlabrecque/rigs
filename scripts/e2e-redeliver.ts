#!/usr/bin/env bun
/**
 * End to end: mail that is delivered but never claimed is handed to the seat again after the redelivery timeout,
 * and mail the seat claims is not. Runs against real Claude Code and hc, so it is not part of `bun run check` or
 * CI. Run it from the repository root:
 *
 *   bun scripts/e2e-redeliver.ts
 *
 * Environment:
 *   CREW_CLAUDE            the command that starts Claude Code (default `claude`); use `~/bin/claude-router`.
 *   CREW_E2E_TRUSTED_DIR   a folder already trusted in the seat's account (default: this repository).
 *
 * It starts an hc core and the daemon (with CREW_REDELIVERY_TIMEOUT_MS=20000) in a temporary HC_SESSION and state
 * folder, starts one seat, then checks that:
 *   1. a message the seat answers but does not claim is handed over again: the database shows it delivered again
 *      (delivered_at later than the first delivery), and the seat's reply shows up in the pane a second time.
 *      The seat guidance says to ignore an id already handled, so this message tells the seat to reply on every
 *      delivery; and
 *   2. a message the seat claims is not: its reply shows up exactly once after the timeout has passed, and the
 *      database never has it back in `queued`.
 * Claude Code does not render hook context in the pane, so deliveries are counted by the seat's replies. Each reply
 * marker is built from two parts the seat must join, so the message body can never match it.
 */
import { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { countOf, log, makeHarness, sleep } from './e2e-lib.ts';

const REDELIVERY_MS = 20_000;

const h = makeHarness({ name: 'redeliver' });
h.env['CREW_REDELIVERY_TIMEOUT_MS'] = String(REDELIVERY_MS);

const seat = 'redeliver@redeliver';

/** Sends `body` to the seat and returns the message id printed by `crew send` (`<id> <state>`). */
const send = async (body: string) => {
  const sent = await h.run([h.crewBinary, 'send', seat, body]);
  log(`crew send: ${sent}`);
  const id = sent.split(/\s+/)[0];
  if (id === undefined || id === '') {
    throw new Error(`crew send printed no message id: ${sent}`);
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

interface Row {
  readonly state: string;
  readonly delivered_at: number | null;
}

let db: Database | undefined;
h.onCleanup(() => db?.close());
const row = (id: string): Row | undefined => {
  db ??= new Database(join(h.stateDir, 'crew.db'));
  return db.query<Row, [number]>('SELECT state, delivered_at FROM messages WHERE id = ?').get(Number(id)) ?? undefined;
};

/** A marker the seat has to build by joining two parts, and the body text asking for it. */
const makeMarker = (prefix: string, rule: string) => {
  const partA = `${prefix}${Math.floor(Math.random() * 1e6)}`;
  const partB = `OK${Math.floor(Math.random() * 1e6)}`;
  const ask = `Reply with one line and nothing else: "${partA}" and "${partB}" joined with no space and no quotes. ${rule}`;
  return { marker: `${partA}${partB}`, ask };
};

await h.main(async () => {
  const started = await h.up('redeliver', [{ name: 'redeliver', cwd: h.trustedDir }]);
  log(`crew up in ${h.trustedDir}: exit ${started.code} ${started.out}`);
  await h.waitReady(seat);
  log('seat is idle');

  // Message 1: answered but never claimed, so the daemon requeues it and hands it over again.
  const unclaimed = makeMarker(
    'SEEN',
    'Do NOT run crew inbox claim or crew inbox done for this message. Reply every time this message reaches you, even if you have answered it before.',
  );
  const unclaimedId = await send(unclaimed.ask);
  await waitFor('the first reply', 180_000, (pane) => countOf(pane, unclaimed.marker) >= 1);
  const firstDelivery = row(unclaimedId)?.delivered_at ?? undefined;
  log(`first reply seen; message ${unclaimedId} delivered_at ${firstDelivery}`);
  const redeliveryTimeoutMs = REDELIVERY_MS * 4 + 120_000;
  await h.until(`the database to show message ${unclaimedId} delivered again`, redeliveryTimeoutMs, async () => {
    const current = row(unclaimedId)?.delivered_at;
    return firstDelivery !== undefined && current !== null && current !== undefined && current > firstDelivery
      ? current
      : undefined;
  });
  log(`message ${unclaimedId} delivered again`);
  const again = await waitFor(
    `message ${unclaimedId} to be handed over again`,
    redeliveryTimeoutMs,
    (pane) => countOf(pane, unclaimed.marker) >= 2,
  );
  h.check(
    countOf(again, unclaimed.marker) >= 2,
    'an unclaimed message is handed to the seat again after the redelivery timeout (second reply)',
  );
  const after = row(unclaimedId);
  h.check(
    firstDelivery !== undefined &&
      after?.delivered_at !== null &&
      after?.delivered_at !== undefined &&
      after.delivered_at > firstDelivery &&
      (after.state === 'delivered' || after.state === 'queued'),
    `the database shows message ${unclaimedId} delivered again (delivered_at ${firstDelivery} -> ${after?.delivered_at}, ${after?.state})`,
  );

  // Message 2: claimed by the seat, so it must not come back.
  const claimed = makeMarker(
    'CLAIMED',
    'Before replying, run crew inbox claim with the id from the "[crew] Message" line of this message.',
  );
  const claimedId = await send(claimed.ask);
  await waitFor('the claimed message reply', 180_000, (pane) => countOf(pane, claimed.marker) >= 1);
  log(`waiting ${(REDELIVERY_MS * 2) / 1000}s past the timeout`);
  const states = new Set<string>();
  for (let waited = 0; waited < REDELIVERY_MS * 2; waited += 1000) {
    states.add(row(claimedId)?.state ?? 'missing');
    await sleep(1000);
  }
  states.add(row(claimedId)?.state ?? 'missing');
  const claimedCount = countOf(await h.readPane(seat), claimed.marker);
  h.check(claimedCount === 1, `a claimed message is not handed over again (reply seen ${claimedCount} time(s))`);
  const last = row(claimedId)?.state;
  h.check(
    (last === 'claimed' || last === 'done') && !states.has('queued'),
    `the database has message ${claimedId} claimed or done and never requeued (states seen: ${[...states].join(', ')})`,
  );
});
