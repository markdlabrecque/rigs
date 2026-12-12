import { describe, expect, it } from '@effect/vitest';

import { hookSettings } from './settings.ts';

describe('hookSettings permissions', () => {
  it('allows exactly crew send and crew inbox', () => {
    const settings = hookSettings({ hookBinary: 'crew-hook', crewPath: '/opt/crew', socket: '/run/crew.sock' });
    expect(settings.permissions.allow).toEqual(['Bash(/opt/crew send:*)', 'Bash(/opt/crew inbox:*)']);
  });
});
