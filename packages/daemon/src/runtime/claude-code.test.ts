import { describe, expect, it } from '@effect/vitest';

import { claudeCodeArgv } from './claude-code.ts';

const env = { CLAUDE_CONFIG_DIR: '/x', CLAUDECODE: '1', HOME: '/home/a', RIGS_CLAUDE: '/bin/router' };

describe('claudeCodeArgv', () => {
  it('removes every CLAUDE* variable and keeps the rest', () => {
    const argv = claudeCodeArgv({ seat: 'dev', settingsFile: '/s.json', env });
    expect(argv).toEqual([
      'env',
      '-u',
      'CLAUDECODE',
      '-u',
      'CLAUDE_CONFIG_DIR',
      'RIGS_SEAT=dev',
      '/bin/router',
      '--settings',
      '/s.json',
    ]);
    expect(argv).not.toContain('HOME');
  });

  it('defaults the launcher to claude', () => {
    expect(claudeCodeArgv({ seat: 'a', settingsFile: 's', env: {} })).toEqual([
      'env',
      'RIGS_SEAT=a',
      'claude',
      '--settings',
      's',
    ]);
  });
});
