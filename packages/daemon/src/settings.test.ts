import { describe, expect, it } from '@effect/vitest';

import { hookSettings } from './settings.ts';

describe('hookSettings permissions', () => {
  it('allows exactly rig send and rig inbox', () => {
    const settings = hookSettings({ hookBinary: 'rig-hook', rigPath: '/opt/rig', socket: '/run/rigs.sock' });
    expect(settings.permissions.allow).toEqual(['Bash(/opt/rig send:*)', 'Bash(/opt/rig inbox:*)']);
  });
});
