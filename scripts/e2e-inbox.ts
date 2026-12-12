#!/usr/bin/env bun
/**
 * End to end: seat guidance and the inbox. Runs against real Claude Code and hc, so it is not part of
 * `bun run check` or CI. Run it from the repository root:
 *
 *   CREW_CLAUDE=~/bin/claude-router bun scripts/e2e-inbox.ts
 *
 * Environment:
 *   CREW_CLAUDE            the command that starts Claude Code (default `claude`).
 *   CREW_E2E_TRUSTED_DIR   a folder already trusted in the seat's account (default: this repository).
 *
 * A two-seat team is started by `crew up`, in the default permission mode. It checks that:
 *   1. a seat answers "who are you and who are your teammates?" from its guidance alone,
 *   2. that seat sends with `crew send` and the other claims and closes with `crew inbox`, with no permission prompt
 *      (hc never reports a seat blocked) and the message ends `done` in the daemon's database; the same for a
 *      message sent from outside,
 *   3. after `/clear` and after `/compact` the seat still knows its name,
 *   4. `crew ps --seat` shows the stored guidance.
 */
import { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { hcName } from '../packages/core/src/seat.ts';
import { log, makeHarness, sleep } from './e2e-lib.ts';

const h = makeHarness({ name: 'inbox' });

const team = 'pair';
const lead = `lead@${team}`;
const helper = `helper@${team}`;
const leadRole = 'ROLE-LEAD: you coordinate. When asked to send a message, use the crew send command.';
const helperRole =
  'ROLE-HELPER: you do what messages ask. When you see "[crew] You have new messages.", run crew inbox, claim ' +
  'each message with crew inbox claim <id>, do what it asks, then run crew inbox done <id>.';

const rand = () => Math.floor(Math.random() * 1e9);

/** Types `text` into the seat's terminal and presses enter. */
const type = (seat: string, text: string) => h.run(['hc', 'send', hcName(seat), text]);

const dump = async (seat: string) => log(`pane of ${seat}:\n${await h.readPane(hcName(seat))}`);

/** Waits until the seat's pane contains `needle`, failing at once if hc reports any seat blocked. */
const waitPane = async (seat: string, needle: string, timeoutMs = 180_000) => {
  try {
    await h.until(`${JSON.stringify(needle)} in the pane of ${seat}`, timeoutMs, async () => {
      for (const other of [lead, helper]) {
        if ((await h.seatStatus(other)) === 'blocked') {
          throw new Error(`seat ${other} is blocked (a permission prompt?)\n${await h.readPane(hcName(other))}`);
        }
      }
      return (await h.readPane(hcName(seat))).includes(needle) ? true : undefined;
    });
  } catch (error) {
    await dump(seat);
    throw error;
  }
};

/** Asks the seat its name with a fresh marker and checks the reply holds its address. */
const askName = async (seat: string, label: string) => {
  const tag = `NAME${rand()}`;
  await type(seat, `Reply with one line only, ${tag}= followed by your own seat address.`);
  const expected = `${tag}=${seat}`;
  let ok = true;
  await waitPane(seat, expected).catch(() => {
    ok = false;
  });
  h.check(ok, `${label}: ${seat} still knows its name`);
};

const messagesFor = (seat: string, sender: string, needle: string): Array<{ id: number; state: string }> => {
  const db = new Database(join(h.stateDir, 'crew.db'), { readonly: true });
  try {
    const found: Array<{ id: number; state: string }> = [];
    for (const row of db
      .query('SELECT id, state FROM messages WHERE seat = ? AND sender = ? AND body LIKE ?')
      .all(seat, sender, `%${needle}%`)) {
      if (
        typeof row === 'object' &&
        row !== null &&
        'id' in row &&
        typeof row.id === 'number' &&
        'state' in row &&
        typeof row.state === 'string'
      ) {
        found.push({ id: row.id, state: row.state });
      }
    }
    return found;
  } finally {
    db.close();
  }
};

const waitDone = async (seat: string, sender: string, needle: string, what: string) => {
  let ok = true;
  try {
    await h.until(`${what} to end done`, 240_000, async () => {
      for (const other of [lead, helper]) {
        if ((await h.seatStatus(other)) === 'blocked') {
          throw new Error(`seat ${other} is blocked (a permission prompt?)\n${await h.readPane(hcName(other))}`);
        }
      }
      const found = messagesFor(seat, sender, needle);
      return found.length > 0 && found.every((m) => m.state === 'done') ? true : undefined;
    });
  } catch (error) {
    await dump(seat);
    log(`messages: ${JSON.stringify(messagesFor(seat, sender, needle))}`);
    log(String(error));
    ok = false;
  }
  h.check(ok, `${what} ends done after the agent claims and closes it`);
};

await h.main(async () => {
  const leadFile = join(h.tempDir, 'lead.md');
  const helperFile = join(h.tempDir, 'helper.md');
  writeFileSync(leadFile, `${leadRole}\n`);
  writeFileSync(helperFile, `${helperRole}\n`);
  const spec = join(h.tempDir, 'team.yaml');
  writeFileSync(
    spec,
    [
      `team: ${team}`,
      'seats:',
      '  - name: lead',
      `    cwd: ${JSON.stringify(h.trustedDir)}`,
      `    guidance: ${JSON.stringify(leadFile)}`,
      '  - name: helper',
      `    cwd: ${JSON.stringify(h.trustedDir)}`,
      `    guidance: ${JSON.stringify(helperFile)}`,
      '',
    ].join('\n'),
  );
  h.trackSeat(hcName(lead));
  h.trackSeat(hcName(helper));

  const up = Bun.spawn([h.crewBinary, 'up', spec], { cwd: h.root, env: h.env, stdout: 'pipe', stderr: 'pipe' });
  const [upOut, upErr] = await Promise.all([new Response(up.stdout).text(), new Response(up.stderr).text()]);
  log(`crew up: ${upOut.trim()} ${upErr.trim()}`);
  h.check((await up.exited) === 0, 'crew up exits 0 (no seat blocked)');
  await h.waitReady(lead);
  await h.waitReady(helper);

  // Guidance: the seat knows who it is and who its teammates are without being told in chat.
  await type(lead, 'Who are you and who are your teammates? Answer in one short line.');
  await waitPane(lead, `${helper}`).catch(() => undefined);
  const answer = await h.readPane(hcName(lead));
  // The question holds neither address, so any mention in the pane comes from the answer.
  h.check(answer.includes(lead) && answer.includes(helper), `${lead} names itself and its teammate ${helper}`);
  await h.waitReady(lead);

  // crew send from a seat, crew inbox claim and done by the other, with no permission prompt.
  const marker = `MSG${rand()}`;
  await type(lead, `Use the crew send command to send ${helper} this message: Reply with one line: ${marker}`);
  await waitDone(helper, lead, marker, `the message from ${lead} to ${helper}`);
  await waitPane(helper, `${marker}`);

  // A message sent from outside the team.
  const outside = `OUT${rand()}`;
  const sent = await h.run([h.crewBinary, 'send', helper, `Reply with one line: ${outside}`]);
  log(`crew send: ${sent}`);
  await waitDone(helper, 'user', outside, 'a message sent from outside');

  // The name survives /clear and /compact.
  await h.waitReady(lead);
  await type(lead, '/clear');
  await sleep(3000);
  await h.waitReady(lead);
  await askName(lead, 'after /clear');
  await h.waitReady(lead);
  await type(lead, '/compact');
  await sleep(3000);
  await h.waitReady(lead, 240_000);
  await askName(lead, 'after /compact');

  // The stored guidance.
  const stored = await h.run([h.crewBinary, 'ps', '--seat', lead]);
  h.check(
    stored.includes(lead) && stored.includes(helper) && stored.includes(leadRole),
    `crew ps --seat ${lead} shows the stored guidance`,
  );
});
