import type { PsResponse } from '@rigs/api/schemas';
import type { UserMailResponse } from '../api.ts';
import { runningTeams } from './teams.ts';

/** Something that waits on the person: an undone message to them, or a seat that is stuck. */
export type Need =
  | { readonly kind: 'mail'; readonly key: string; readonly id: number; readonly sender: string }
  | {
      readonly kind: 'seat';
      readonly key: string;
      readonly seat: string;
      readonly team: string | null;
      readonly state: 'blocked' | 'dead';
    };

/** Undone mail, oldest first, then blocked seats and dead seats of running teams, in the daemon's order. */
export const needsOf = (ps: PsResponse, mail: typeof UserMailResponse.Type): ReadonlyArray<Need> => {
  const running = new Set(runningTeams(ps));
  const mailNeeds = mail.messages
    .filter((message) => message.state !== 'done')
    .toSorted((a, b) => a.id - b.id)
    .map((message): Need => ({
      kind: 'mail',
      key: `mail:${message.id}`,
      id: message.id,
      sender: message.sender,
    }));
  const seatNeeds = ps.teams.flatMap((group) =>
    group.seats.flatMap((seat): ReadonlyArray<Need> => {
      const { state } = seat;
      if (state === 'blocked' || (state === 'dead' && group.team !== null && running.has(group.team))) {
        return [{ kind: 'seat', key: `seat:${seat.seat}:${state}`, seat: seat.seat, team: group.team, state }];
      }
      return [];
    }),
  );
  return [...mailNeeds, ...seatNeeds];
};

/** The needs of `current` that weren't in `previous`; none on the first poll. */
export const arrived = (previous: ReadonlySet<string> | undefined, current: ReadonlyArray<Need>): ReadonlyArray<Need> =>
  previous === undefined ? [] : current.filter((need) => !previous.has(need.key));
