import type { PsResponse } from '@crew/api/schemas';

/** Names of the teams with at least one seat that isn't dead, in the order the daemon listed them. */
export const runningTeams = (ps: PsResponse): ReadonlyArray<string> =>
  ps.teams.flatMap((group) =>
    group.team !== null && group.seats.some((seat) => seat.state !== 'dead') ? [group.team] : [],
  );
