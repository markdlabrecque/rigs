import type { PsResponse } from '@crew/api/schemas';

export type SeatState = PsResponse['teams'][number]['seats'][number]['state'];

/** The notice shown above the conversation of a seat that needs a person's attention. */
export const seatNotice = (seat: string, state: SeatState): string | undefined => {
  switch (state) {
    case 'blocked':
      return `Waiting on a prompt in its terminal. Answer it with \`crew attach ${seat}\` (Ctrl+\\ to detach).`;
    case 'dead':
      return "Not running. Bring it back with `crew up <spec>`, using the team's spec file.";
    case 'busy':
    case 'idle':
    case 'waking':
      return undefined;
  }
};

/** The note shown above the Send button when the message cannot be delivered yet. */
export const sendNote = (state: SeatState): string | undefined => {
  switch (state) {
    case 'blocked':
      return 'This seat is blocked: the message will wait until it is unblocked.';
    case 'dead':
      return 'This seat is dead: the message will wait until it is brought back.';
    case 'busy':
    case 'idle':
    case 'waking':
      return undefined;
  }
};
