import { Schema } from 'effect';

/**
 * A seat's delivery state, as reported by hc's turn and status events (never read from the screen).
 *
 * - `busy`: a turn is running; hooks deliver mail.
 * - `idle`: hc reported the turn ended and the seat is waiting for input.
 * - `waking`: the doorbell has been rung and its turn hasn't started yet.
 * - `blocked`: waiting on a permission prompt or question.
 * - `dead`: the seat's process is gone.
 */
export const SeatState = Schema.Literals(['busy', 'idle', 'waking', 'blocked', 'dead']);
export type SeatState = typeof SeatState.Type;

/** The agent runtime a seat runs. */
export const SeatRuntime = Schema.Literal('claude-code');
export type SeatRuntime = typeof SeatRuntime.Type;

/** The person watching: the sender of mail from outside a seat, and an address seats can send to. It has no seat row. */
export const USER_ADDRESS = 'user';

/** hc names allow no `@`, so a seat address `name@team` goes to hc as `name.team`. */
export const hcName = (seat: string): string => seat.replaceAll('@', '.');

/** `delivered` means the text reached the agent; `done` means the agent handled it. */
export const MessageState = Schema.Literals(['queued', 'delivered', 'claimed', 'done']);
export type MessageState = typeof MessageState.Type;
