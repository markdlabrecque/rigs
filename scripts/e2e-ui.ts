#!/usr/bin/env bun
/**
 * End to end: `crew ui` over a running two-seat team. Runs against real Claude Code and hc, so it is not part of
 * `bun run check` or CI. Run it from the repository root:
 *
 *   CREW_CLAUDE=~/bin/claude-router bun scripts/e2e-ui.ts
 *
 * Environment:
 *   CREW_CLAUDE            the command that starts Claude Code (default `claude`).
 *   CREW_E2E_TRUSTED_DIR   a folder already trusted in the seat's account (default: this repository).
 *
 * It starts a two-seat team, starts `crew ui` on a free port and checks that:
 *   1. `/` returns HTML,
 *   2. `/api/seats` lists both seats, and their states change while they work (busy, then idle again),
 *   3. one seat mails the other and `/api/teams/<team>/messages` lists that message,
 *   4. the receiving seat's `/api/seats/<seat>/conversation` includes its reply, carrying a marker only the
 *      message can produce,
 *   5. with both seats idle, a POST to `/api/seats/<seat>/messages` (the page's send box) is listed in the team log
 *      from `user`, wakes the seat (it shows busy or waking), and the seat's reply, carrying a fresh marker,
 *      appears in its conversation; both seats are idle at the end,
 *   6. a seat asked to `crew send user <marker>` shows up in `/api/user/messages`; POST done removes it.
 */
import { Schema } from 'effect';

import { SendResponse } from '../packages/api/src/schemas.ts';
import { hcName } from '../packages/core/src/seat.ts';
import {
  ConversationResponse,
  MarkDoneResponse,
  MessagesResponse,
  SeatsResponse,
  UserMailResponse,
} from '../packages/ui/src/api.ts';
import { log, makeHarness } from './e2e-lib.ts';

const h = makeHarness({ name: 'ui' });

const team = 'duo';
const seatA = `alpha@${team}`;
const seatB = `beta@${team}`;
const rand = () => Math.floor(Math.random() * 1e9);

/** Finds a free TCP port by binding port 0 and releasing it. */
const freePort = (): number => {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') });
  const { port } = probe;
  void probe.stop(true);
  if (port === undefined) {
    throw new Error('no free port');
  }
  return port;
};

const getJson = async <A, I>(base: string, path: string, schema: Schema.Codec<A, I>): Promise<A> => {
  const response = await fetch(`${base}${path}`);
  if (!response.ok) {
    throw new Error(`GET ${path} returned ${response.status}`);
  }
  return Schema.decodeUnknownSync(schema)(await response.json());
};

const postJson = async <A, I>(base: string, path: string, body: unknown, schema: Schema.Codec<A, I>): Promise<A> => {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`POST ${path} returned ${response.status}`);
  }
  return Schema.decodeUnknownSync(schema)(await response.json());
};

/** The state of each seat in a `/api/seats` body, by address. */
const statesOf = (body: typeof SeatsResponse.Type): Map<string, string> =>
  new Map(body.teams.flatMap((group) => group.seats.map((entry) => [entry.seat, entry.state] as const)));

const seatsNow = (base: string) => getJson(base, '/api/seats', SeatsResponse);

await h.main(async () => {
  const up = await h.up(team, [
    { name: 'alpha', cwd: h.trustedDir },
    { name: 'beta', cwd: h.trustedDir },
  ]);
  log(`crew up: ${up.out}`);
  await h.waitReady(seatA);
  await h.waitReady(seatB);

  const port = freePort();
  const base = `http://127.0.0.1:${port}`;
  const ui = Bun.spawn([h.crewBinary, 'ui'], {
    cwd: h.root,
    env: { ...h.env, CREW_UI_PORT: String(port) },
    stdout: 'inherit',
    stderr: 'inherit',
  });
  h.onCleanup(() => ui.kill());

  const page = await h.until('crew ui to answer on /', 30_000, async () => {
    try {
      return await fetch(`${base}/`);
    } catch {
      return undefined;
    }
  });
  const html = await page.text();
  h.check(
    page.ok && (page.headers.get('content-type') ?? '').includes('text/html') && html.includes('<'),
    'GET / returns HTML',
  );

  const initial = statesOf(await seatsNow(base));
  h.check(
    initial.has(seatA) && initial.has(seatB),
    `/api/seats lists both seats (${[...initial].map(([s, v]) => `${s}=${v}`).join(', ')})`,
  );
  h.check(initial.get(seatA) === 'idle' && initial.get(seatB) === 'idle', '/api/seats shows both seats idle at first');

  // Seat A is asked (from outside the team) to mail seat B, which replies with a marker built from the message.
  const marker = `UI${rand()}`;
  const reply = `REPLY-${marker}`;
  const ask =
    `Use the crew send command to send ${seatB} this message: Reply with one line and nothing else: ` +
    `the text REPLY- immediately followed by ${marker}`;
  const sent = await h.run([h.crewBinary, 'send', seatA, ask]);
  log(`crew send: ${sent}`);

  // The states change as the seats work: some seat shows busy, and both come back to idle.
  const sawBusy = await h
    .until('a seat to show busy in /api/seats', 120_000, async () => {
      const states = statesOf(await seatsNow(base));
      return [...states.values()].some((state) => state === 'busy' || state === 'waking') ? true : undefined;
    })
    .catch(() => false);
  h.check(sawBusy === true, '/api/seats shows a seat busy while it works');

  const logged = await h.until(`the message to ${seatB} in the team log`, 180_000, async () => {
    const body = await getJson(base, `/api/teams/${team}/messages`, MessagesResponse);
    return body.messages.find((m) => m.sender === seatA && m.recipient === seatB && m.body.includes(marker));
  });
  h.check(logged !== undefined, `the team log lists the message from ${seatA} to ${seatB}`);

  const conversationPath = `/api/seats/${encodeURIComponent(seatB)}/conversation`;
  const hasReply = (body: ConversationResponse) =>
    body.entries.some((e) => e.kind === 'assistant' && e.text.includes(reply));
  await h
    .until(`${seatB}'s reply ${reply} in its conversation`, 180_000, async () => {
      // The conversation can answer 502 while the seat is mid-turn; keep polling.
      const body = await getJson(base, conversationPath, ConversationResponse).catch(() => undefined);
      return body !== undefined && hasReply(body) ? body : undefined;
    })
    .then(() => h.check(true, `${seatB}'s conversation includes its reply`))
    .catch(async (error: unknown) => {
      log(`pane at timeout:\n${await h.readPane(hcName(seatB))}`);
      throw error;
    });

  await h.waitReady(seatA);
  await h.waitReady(seatB);
  const final = statesOf(await seatsNow(base));
  h.check(
    final.get(seatA) === 'idle' && final.get(seatB) === 'idle',
    `/api/seats shows both seats idle again (${[...final].map(([s, v]) => `${s}=${v}`).join(', ')})`,
  );

  // Slice B: send through the page's route to an idle seat; the doorbell wakes it and its reply shows up.
  await h.waitReady(seatB);
  const marker2 = `UI${rand()}`;
  const reply2 = `REPLY2-${marker2}`;
  const sendResult = await postJson(
    base,
    `/api/seats/${encodeURIComponent(seatB)}/messages`,
    { body: `Reply with one line and nothing else: the text REPLY2- immediately followed by ${marker2}` },
    SendResponse,
  );
  h.check(sendResult.id.length > 0, `POST /api/seats/${seatB}/messages returns a SendResponse (${sendResult.state})`);

  const userLogged = await h.until(`the user's message to ${seatB} in the team log`, 60_000, async () => {
    const body = await getJson(base, `/api/teams/${team}/messages`, MessagesResponse);
    return body.messages.find((m) => m.sender === 'user' && m.recipient === seatB && m.body.includes(marker2));
  });
  h.check(userLogged !== undefined, `the team log lists the message from user to ${seatB}`);

  const woke = await h
    .until(`${seatB} to leave idle in /api/seats`, 60_000, async () => {
      const state = statesOf(await seatsNow(base)).get(seatB);
      return state === 'busy' || state === 'waking' ? true : undefined;
    })
    .catch(() => false);
  h.check(woke === true, `/api/seats shows ${seatB} busy or waking after the send`);

  await h
    .until(`${seatB}'s reply ${reply2} in its conversation`, 180_000, async () => {
      // The conversation can answer 502 while the seat is mid-turn; keep polling.
      const body = await getJson(base, conversationPath, ConversationResponse).catch(() => undefined);
      return body?.entries.some((e) => e.kind === 'assistant' && e.text.includes(reply2)) === true ? body : undefined;
    })
    .then(() => h.check(true, `${seatB}'s conversation includes the reply to the page's message`))
    .catch(async (error: unknown) => {
      log(`pane at timeout:\n${await h.readPane(hcName(seatB))}`);
      throw error;
    });

  await h.waitReady(seatA);
  await h.waitReady(seatB);
  const end = statesOf(await seatsNow(base));
  h.check(end.get(seatA) === 'idle' && end.get(seatB) === 'idle', '/api/seats shows both seats idle at the end');

  // Mail to the person: a seat sends to `user`, the page's route lists it, and Done removes it.
  const marker3 = `UIMAIL${rand()}`;
  await h.run([h.crewBinary, 'send', seatA, `Use the crew send command to send user this message: ${marker3}`]);
  const mail = await h.until(`${marker3} in /api/user/messages`, 180_000, async () => {
    const body = await getJson(base, '/api/user/messages', UserMailResponse);
    return body.messages.find((m) => m.body.includes(marker3));
  });
  h.check(mail.sender === seatA, `/api/user/messages lists the mail from ${seatA}`);
  const done = await postJson(base, `/api/user/messages/${mail.id}/done`, {}, MarkDoneResponse);
  h.check(done.state === 'done', 'POST done marks the message done');
  const after = await getJson(base, '/api/user/messages', UserMailResponse);
  h.check(!after.messages.some((m) => m.id === mail.id), '/api/user/messages no longer lists the done mail');
  ui.kill();
});
