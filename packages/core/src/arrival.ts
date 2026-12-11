import type { SeatState } from './seat.ts';

/** What the daemon does when a message arrives, decided in the same transaction as the insert. */
export type ArrivalAction =
  | { readonly _tag: 'RingDoorbell'; readonly nextSeatState: 'waking' }
  | { readonly _tag: 'Hold'; readonly reason: HoldReason };

export type HoldReason =
  /** A hook will deliver it: PostToolUse during the turn, or Stop before it ends. */
  | 'busy'
  /** The doorbell is already ringing; UserPromptSubmit will attach this message too. */
  | 'waking'
  /** Never type into a seat waiting on a prompt; hooks deliver once it moves on. */
  | 'blocked'
  /** Queued until the seat is restored. */
  | 'dead'
  /** Mail to the person: there is no session to wake; the page lists it. */
  | 'person';

export const onMessageArrival = (seat: SeatState): ArrivalAction => {
  switch (seat) {
    case 'idle':
      return { _tag: 'RingDoorbell', nextSeatState: 'waking' };
    case 'busy':
    case 'waking':
    case 'blocked':
    case 'dead':
      return { _tag: 'Hold', reason: seat };
  }
};
