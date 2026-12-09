import { describe, expect, it } from '@effect/vitest';
import { Schema } from 'effect';

import { onMessageArrival } from './arrival.ts';
import { SeatState } from './seat.ts';

describe('onMessageArrival', () => {
  it('rings the doorbell only for an idle seat, and marks it waking', () => {
    expect(onMessageArrival('idle')).toEqual({ _tag: 'RingDoorbell', nextSeatState: 'waking' });
  });

  it.each(['busy', 'waking', 'blocked', 'dead'] as const)('holds the message for a %s seat', (seat) => {
    expect(onMessageArrival(seat)).toEqual({ _tag: 'Hold', reason: seat });
  });
});

describe('SeatState', () => {
  it('rejects a state the daemon does not know', () => {
    expect(() => Schema.decodeUnknownSync(SeatState)('sleeping')).toThrow();
  });
});
