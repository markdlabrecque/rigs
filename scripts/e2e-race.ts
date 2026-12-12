#!/usr/bin/env bun
/**
 * End to end: the busy-to-idle race with two real seats. Runs against real Claude Code and hc, so it is not part of
 * `bun run check` or CI. Run it from the repository root (Linux: the hook wrapper uses GNU `date +%s%3N`):
 *
 *   CREW_CLAUDE=~/bin/claude-router bun scripts/e2e-race.ts
 *
 * Environment:
 *   CREW_CLAUDE            the command that starts Claude Code (default `claude`).
 *   CREW_E2E_TRUSTED_DIR   a folder already trusted in the seats' account (default: this repository).
 *   CREW_E2E_ROUNDS        how many race rounds to run (default 10).
 *
 * Seats are launched through a wrapper that adds `--permission-mode default` and allows only `sleep` and the
 * `crew-send` wrapper, so the race needs no prompts and the blocked case gets a reliable one. Hooks run through a
 * wrapper that logs every call's start and end time and whether it handed over mail.
 *
 * Checks:
 *   1. Race: seats `a` and `b` each run a turn of sleeps and `crew send`s to the other, while the script sends one
 *      more message at a random moment. Each round waits until both seats are idle with nothing queued. A message
 *      still queued when the seats have gone quiet is lost. Repeated CREW_E2E_ROUNDS times.
 *   2. Blocked: a message to a seat on a permission prompt stays queued and no doorbell is typed; it is delivered
 *      once the prompt is answered.
 *   3. Esc: a message waiting while a turn is interrupted with Esc is delivered by the doorbell.
 *   4. Done after Stop: seat `stopcheck` has a Stop hook that waits 5 s and blocks once. hc must not report `done`
 *      while a Stop hook is running.
 */
import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { hcName } from '../packages/core/src/seat.ts';
import { countOf, DOORBELL, log, makeHarness, sleep, stateOf } from './e2e-lib.ts';

const roundsText = process.env['CREW_E2E_ROUNDS'] ?? '10';
if (!/^[1-9]\d*$/.test(roundsText)) {
  throw new Error(`CREW_E2E_ROUNDS must be a positive whole number, got ${JSON.stringify(roundsText)}`);
}
const rounds = Number(roundsText);
const h = makeHarness({ name: 'race' });
const STOP_DELAY_S = 5;
const TEAM = 'race';
const A = `a@${TEAM}`;
const B = `b@${TEAM}`;
const STOPCHECK = `stopcheck@${TEAM}`;

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
const writeScript = (name: string, text: string): string => {
  const path = join(h.tempDir, name);
  writeFileSync(path, text);
  chmodSync(path, 0o755);
  return path;
};

// `crew send` with the daemon's socket, for the seats to call.
const sendScript = writeScript(
  'crew-send',
  `#!/bin/sh\nCREW_SOCKET=${shellQuote(h.socket)} exec ${shellQuote(h.crewBinary)} send "$@"\n`,
);

// The launcher wrapper: default permission mode, and only `sleep` and `crew-send` allowed without a prompt.
const launcher = writeScript(
  'claude-launch',
  `#!/bin/sh\nexec ${shellQuote(process.env['CREW_CLAUDE'] ?? 'claude')} "$@" --permission-mode default ` +
    `--allowedTools 'Bash(sleep:*)' ${shellQuote(`Bash(${sendScript}:*)`)}\n`,
);
h.env['CREW_CLAUDE'] = launcher;

// The hook wrapper: logs `<seat> <mode> <start ms> <end ms> <mail|empty|error|forced>` for every call. For the
// stopcheck seat, every Stop waits STOP_DELAY_S first and the first one blocks on its own.
const hookLog = join(h.tempDir, 'hooks.log');
const stopMark = join(h.tempDir, 'stop-blocked-once');
h.env['CREW_HOOK'] = writeScript(
  'crew-hook-timed',
  `#!/bin/sh
log=${shellQuote(hookLog)}
start=$(date +%s%3N)
input=$(cat)
if [ "$1" = stop ] && [ "$CREW_SEAT" = stopcheck@race ]; then
  sleep ${STOP_DELAY_S}
  if [ ! -e ${shellQuote(stopMark)} ]; then
    : > ${shellQuote(stopMark)}
    echo "$CREW_SEAT $1 $start $(date +%s%3N) forced" >> "$log"
    echo '{"decision":"block","reason":"[e2e] This stop was blocked once on purpose. Reply with the single word again."}'
    exit 0
  fi
fi
out=$(printf '%s' "$input" | ${shellQuote(h.hookBinary)} "$@")
code=$?
end=$(date +%s%3N)
if [ $code -ne 0 ]; then got=error; elif [ "$out" = '{}' ]; then got=empty; else got=mail; fi
echo "$CREW_SEAT $1 $start $end $got" >> "$log"
printf '%s\\n' "$out"
exit $code
`,
);

interface HookCall {
  readonly seat: string;
  readonly mode: string;
  readonly start: number;
  readonly end: number;
  readonly got: string;
}

const hookCalls = (): Array<HookCall> => {
  if (!existsSync(hookLog)) {
    return [];
  }
  return readFileSync(hookLog, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [seat = '', mode = '', start = '0', end = '0', got = ''] = line.split(' ');
      return { seat, mode, start: Number(start), end: Number(end), got };
    });
};

interface Message {
  readonly id: number;
  readonly seat: string;
  readonly sender: string;
  readonly body: string;
  readonly state: string;
}

let db: Database | undefined;
const database = (): Database => {
  db ??= new Database(join(h.stateDir, 'crew.db'));
  return db;
};
h.onCleanup(() => db?.close());
const messages = (): Array<Message> =>
  database().query<Message, []>('SELECT id, seat, sender, body, state FROM messages ORDER BY id').all();
const daemonState = (seat: string): string | undefined =>
  database().query<{ state: string }, [string]>('SELECT state FROM seats WHERE name = ?').get(seat)?.state;
const messageState = (body: string): string | undefined => messages().find((m) => m.body === body)?.state;

/** Types a prompt into a seat the way a person would (hc's `send`: paste, then Enter). */
const prompt = (seat: string, text: string) => h.run(['hc', 'send', hcName(seat), text]);
const sendAsUser = (seat: string, body: string) => h.run([h.crewBinary, 'send', seat, body]);

const isReady = (status: string | undefined) => status === 'idle' || status === 'done';

/** Both seats waiting for input, the daemon agreeing they are idle, and nothing queued for them. */
const quiet = async (seats: ReadonlyArray<string>): Promise<boolean> => {
  for (const seat of seats) {
    if (!isReady(await h.seatStatus(seat)) || daemonState(seat) !== 'idle') {
      return false;
    }
  }
  return !messages().some((m) => seats.includes(m.seat) && m.state === 'queued');
};

const randomInt = (max: number) => Math.floor(Math.random() * (max + 1));

const raceCase = async () => {
  const seats = [A, B] as const;
  // Ids of messages found still queued after a round. A set, so a message stuck across rounds counts once.
  const lostIds = new Set<number>();
  let missing = 0;
  let settledRounds = 0;
  const startedAt = Date.now();
  for (let round = 1; round <= rounds; round += 1) {
    const expected: Array<string> = [`r${round}-e2e`];
    const prompts = seats.map((seat) => {
      const other = seat === A ? B : A;
      const first = `r${round}-${seat}-1`;
      const second = `r${round}-${seat}-2`;
      expected.push(first, second);
      return prompt(
        seat,
        `Race round ${round}. Run these Bash commands one at a time, in order, each as its own tool call, with no ` +
          `commentary: \`sleep ${randomInt(3)}\`, then \`${sendScript} ${other} ${first}\`, then ` +
          `\`sleep ${randomInt(3)}\`, then \`${sendScript} ${other} ${second}\`. Then reply with the single word done. ` +
          `Messages from [crew] need no action: reply to them with the single word noted.`,
      );
    });
    await Promise.all(prompts);
    // One more message from outside, at a random moment of the round: mid-turn, at a turn end or after.
    await sleep(randomInt(20) * 1000);
    await sendAsUser(seats[randomInt(1)] ?? A, `r${round}-e2e`);

    const outcome = await h
      .until(`round ${round} to settle`, 240_000, async () => {
        const bodies = new Set(messages().map((m) => m.body));
        // Checked twice, a few seconds apart, so a doorbell between turns is not mistaken for quiet.
        if (expected.every((body) => bodies.has(body)) && (await quiet(seats))) {
          await sleep(3000);
          return (await quiet(seats)) ? 'settled' : undefined;
        }
        return undefined;
      })
      .catch(() => 'timeout');
    const queued = messages().filter((m) => m.state === 'queued');
    const bodies = new Set(messages().map((m) => m.body));
    const notSent = expected.filter((body) => !bodies.has(body));
    for (const m of queued) {
      lostIds.add(m.id);
    }
    missing += notSent.length;
    log(
      `round ${round}/${rounds}: ${outcome}, ${messages().length} messages so far, ` +
        `queued ${queued.map((m) => `${m.body}->${m.seat}`).join(' ') || 'none'}` +
        (notSent.length > 0 ? `, never sent ${notSent.join(' ')}` : ''),
    );
    if (outcome === 'timeout') {
      for (const seat of seats) {
        log(`${seat}: hc ${await h.seatStatus(seat)}, daemon ${daemonState(seat)}\n${await h.readPane(seat)}`);
      }
      break;
    }
    settledRounds += 1;
  }
  const lost = lostIds.size;
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  const delivered = hookCalls().filter((call) => (call.seat === A || call.seat === B) && call.got === 'mail');
  const byMode = (mode: string) => delivered.filter((call) => call.mode === mode).length;
  log(
    `race: ${settledRounds}/${rounds} rounds settled in ${seconds}s, ${messages().length} messages, ${lost} lost, ${missing} never sent; ` +
      `hook calls that carried mail: prompt-submit ${byMode('prompt-submit')}, ` +
      `post-tool-use ${byMode('post-tool-use')}, stop ${byMode('stop')}`,
  );
  h.check(settledRounds === rounds, `race: every round settled (${settledRounds}/${rounds})`);
  h.check(lost === 0, `race: zero lost messages over ${settledRounds} rounds`);
  h.check(missing === 0, 'race: the seats sent every message they were asked to');
};

const blockedCase = async () => {
  const seat = A;
  await h.waitReady(seat);
  await prompt(
    seat,
    // A Bash command outside the allowed list, so it asks. (Not Write: an account's own PreToolUse hooks may
    // refuse an edit before any prompt shows.)
    `Run the Bash command \`touch ${join(h.tempDir, 'blocked.txt')}\`, then reply with the single word done.`,
  );
  await h
    .until('seat a to show a permission prompt', 120_000, async () =>
      (await h.seatStatus(seat)) === 'blocked' ? true : undefined,
    )
    .catch(async (error: unknown) => {
      log(`pane at timeout:\n${await h.readPane(seat)}`);
      throw error;
    });
  const before = countOf(await h.readPane(seat), DOORBELL);
  await sendAsUser(seat, 'blocked-msg');
  await sleep(5000);
  h.check(daemonState(seat) === 'blocked', 'blocked: the daemon holds the seat as blocked');
  h.check(messageState('blocked-msg') === 'queued', 'blocked: the message stays queued');
  h.check(countOf(await h.readPane(seat), DOORBELL) === before, 'blocked: no doorbell was typed');

  await h.run(['hc', 'keys', hcName(seat), 'enter']);
  const state = await h
    .until('the blocked message to be delivered', 120_000, async () =>
      messageState('blocked-msg') === 'delivered' ? 'delivered' : undefined,
    )
    .catch(() => messageState('blocked-msg'));
  h.check(state === 'delivered', 'blocked: delivered once the prompt was answered');
  await h.waitReady(seat);
};

const escCase = async () => {
  const seat = A;
  await h.until('seat a to settle', 120_000, async () => ((await quiet([seat])) ? true : undefined));
  await prompt(seat, 'Run the Bash command `sleep 30`, then reply with the single word done.');
  await h.until('seat a to start sleep 30', 120_000, async () =>
    (await h.seatStatus(seat)) === 'working' && (await h.readPane(seat)).includes('sleep 30') ? true : undefined,
  );
  await sendAsUser(seat, 'esc-msg');
  await sleep(1000);
  h.check(messageState('esc-msg') === 'queued', 'esc: the message waits while the seat is busy');
  const escAt = Date.now();
  await h.run(['hc', 'keys', hcName(seat), 'esc']);
  const state = await h
    .until('the message to be delivered after Esc', 90_000, async () =>
      messageState('esc-msg') === 'delivered' ? 'delivered' : undefined,
    )
    .catch(async () => {
      log(`esc: hc ${await h.seatStatus(seat)}, daemon ${daemonState(seat)}\n${await h.readPane(seat)}`);
      return messageState('esc-msg');
    });
  h.check(state === 'delivered', 'esc: the message was delivered after the interrupted turn');
  const viaPrompt = hookCalls().some(
    (call) => call.seat === seat && call.mode === 'prompt-submit' && call.got === 'mail' && call.start >= escAt,
  );
  // Only the doorbell submits a prompt after Esc. Don't compare doorbell counts on the screen: after many rounds
  // the pane is full and an old doorbell line scrolls off as the new one appears.
  h.check(viaPrompt && (await h.readPane(seat)).includes(DOORBELL), 'esc: it came by the doorbell');
};

interface StatusEvent {
  readonly at: number;
  readonly state: string;
}

/** Follows hc's status events for a seat, stamping each with the time it was read. */
const recordStatuses = (seat: string) => {
  const events: Array<StatusEvent> = [];
  const proc = Bun.spawn(['hc', 'events', '--json', '--label', `crew-seat=${hcName(seat)}`], {
    env: h.env,
    stdout: 'pipe',
    stderr: 'ignore',
  });
  void (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of proc.stdout) {
      const at = Date.now();
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        try {
          // Each line is a JSON-RPC notification: `{"method":"event","params":{"type":"status","data":{…}}}`.
          const note: unknown = JSON.parse(line);
          const params = typeof note === 'object' && note !== null && 'params' in note ? note.params : undefined;
          const data = typeof params === 'object' && params !== null && 'data' in params ? params.data : undefined;
          const state = stateOf(data, true);
          if (state !== undefined) {
            events.push({ at, state });
          }
        } catch {
          // Not an event line.
        }
      }
    }
  })();
  return { events, stop: () => proc.kill() };
};

const doneAfterStopCase = async () => {
  const seat = STOPCHECK;
  await h.waitReady(seat);
  const recorder = recordStatuses(seat);
  await sleep(1000);
  await prompt(seat, 'Reply with the single word ready.');
  await h.until('both Stop hooks to finish and the seat to settle', 120_000, async () => {
    const stops = hookCalls().filter((call) => call.seat === seat && call.mode === 'stop');
    return stops.length >= 2 && isReady(await h.seatStatus(seat)) ? true : undefined;
  });
  await sleep(3000);
  recorder.stop();

  const stops = hookCalls().filter((call) => call.seat === seat && call.mode === 'stop');
  const firstStart = Math.min(...stops.map((call) => call.start));
  const lastEnd = Math.max(...stops.map((call) => call.end));
  const timeline = recorder.events.map((event) => `${event.state}@${event.at - firstStart}ms`).join(' ');
  log(
    `stopcheck: Stop hooks ${stops.map((call) => `${call.start - firstStart}-${call.end - firstStart}ms (${call.got})`).join(', ')}; ` +
      `statuses relative to the first Stop: ${timeline}`,
  );
  const early = recorder.events.filter((event) => event.state === 'done' && event.at < lastEnd);
  const after = recorder.events.find((event) => event.state === 'done' && event.at >= lastEnd);
  h.check(
    stops.some((call) => call.got === 'forced'),
    'done after Stop: the first Stop blocked the turn',
  );
  h.check(
    early.length === 0,
    `done after Stop: hc reported no done while a Stop hook ran (${early.length} early done event(s))`,
  );
  h.check(
    after !== undefined,
    `done after Stop: hc reported done ${after === undefined ? 'never' : `${after.at - lastEnd}ms`} after the last Stop hook ended`,
  );
};

await h.main(async () => {
  const started = await h.up(
    TEAM,
    ['a', 'b', 'stopcheck'].map((name) => ({ name, cwd: h.trustedDir })),
  );
  log(`crew up in ${h.trustedDir}: exit ${started.code} ${started.out}`);
  for (const seat of [A, B, STOPCHECK]) {
    await h.waitReady(seat);
  }
  log('seats are idle');
  await doneAfterStopCase();
  await raceCase();
  await blockedCase();
  await escCase();
});
