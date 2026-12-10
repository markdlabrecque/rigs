import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteClient } from '@effect/sql-sqlite-bun';
import { SqlClient } from 'effect/sql';
import { afterAll, describe, expect, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';

import { Inbox } from './inbox.ts';
import { InboxMigrations } from './schema.ts';

const seatRecord = { cwd: '/w', runtime: 'claude-code' } as const;

const ITERATIONS = 40;
const OPS = 30;

/** Deterministic pseudo-random numbers, so a failure can be replayed. */
const rng = (seed: number) => () => {
  seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296;
  return seed / 4_294_967_296;
};

const dir = mkdtempSync(join(tmpdir(), 'rigs-race-'));
const TestLayer = Inbox.layer.pipe(
  Layer.provideMerge(InboxMigrations),
  Layer.provideMerge(SqliteClient.layer({ filename: join(dir, 'race.db') })),
);

describe('Inbox races', () => {
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.effect('leaves no mail queued on an idle seat after concurrent sends and turn ends', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const sql = yield* SqlClient.SqlClient;
      for (let i = 0; i < ITERATIONS; i++) {
        const random = rng(i + 1);
        const seat = `seat${i}`;
        yield* inbox.registerSeat(seat, seatRecord);
        yield* inbox.seatEvent(seat, { _tag: 'TurnStarted' });
        let sent = 0;
        const ops = Array.from({ length: OPS }, (_, n) => {
          const r = random();
          if (r < 0.4) {
            sent++;
            return inbox.send(seat, 'x', `m${n}`).pipe(Effect.asVoid);
          }
          if (r < 0.65) {
            return inbox.seatEvent(seat, { _tag: 'TurnEnded' }).pipe(Effect.asVoid);
          }
          if (r < 0.85) {
            return inbox.seatEvent(seat, { _tag: 'TurnStarted' }).pipe(Effect.asVoid);
          }
          if (r < 0.92) {
            return inbox.takeMail(seat, { kind: 'PostToolUse', promptId: 'p' }).pipe(Effect.asVoid);
          }
          return inbox.promptSubmitted(seat).pipe(Effect.asVoid);
        });
        yield* Effect.all(ops, { concurrency: 'unbounded' });
        // End the turn: whatever is still queued must now have a doorbell rung (waking) or be delivered.
        yield* inbox.seatEvent(seat, { _tag: 'TurnEnded' });
        const state = yield* inbox.seatState(seat);
        const queued = yield* sql<{ n: number }>`
          SELECT count(*) AS n FROM messages WHERE seat = ${seat} AND state = 'queued'
        `;
        const total = yield* sql<{ n: number }>`SELECT count(*) AS n FROM messages WHERE seat = ${seat}`;
        expect(total[0]?.n).toBe(sent);
        if (state === 'idle') {
          expect(queued[0]?.n).toBe(0);
        } else {
          expect(state).toBe('waking');
        }
      }
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('rings exactly once for mail queued while busy, however sends and turn ends interleave', () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      for (let i = 0; i < ITERATIONS; i++) {
        const seat = `ring${i}`;
        yield* inbox.registerSeat(seat, seatRecord);
        yield* inbox.seatEvent(seat, { _tag: 'TurnStarted' });
        const results = yield* Effect.all(
          [
            ...Array.from({ length: 5 }, (_, n) => inbox.send(seat, 'x', `m${n}`).pipe(Effect.map((r) => r.action))),
            ...Array.from({ length: 3 }, () =>
              inbox.seatEvent(seat, { _tag: 'TurnEnded' }).pipe(Effect.map((r) => r.action)),
            ),
          ],
          { concurrency: 'unbounded' },
        );
        const rings = results.filter((a) => a?._tag === 'RingDoorbell').length;
        expect(rings).toBe(1);
        expect(yield* inbox.seatState(seat)).toBe('waking');
      }
    }).pipe(Effect.provide(TestLayer)),
  );
});
