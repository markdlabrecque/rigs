import { describe, expect, it } from '@effect/vitest';
import type { PsResponse } from '@crew/api/schemas';
import { runningTeams } from './teams.ts';

const inbox = { queued: 0, delivered: 0, claimed: 0, done: 0 };

describe('runningTeams', () => {
  it('keeps named teams with a live seat', () => {
    const ps: PsResponse = {
      teams: [
        {
          team: 'a',
          seats: [
            { seat: 'a-1', state: 'dead', inbox },
            { seat: 'a-2', state: 'idle', inbox },
          ],
        },
        { team: 'b', seats: [{ seat: 'b-1', state: 'dead', inbox }] },
        { team: null, seats: [{ seat: 'loose', state: 'busy', inbox }] },
        { team: 'c', seats: [] },
      ],
    };
    expect(runningTeams(ps)).toEqual(['a']);
  });
});
