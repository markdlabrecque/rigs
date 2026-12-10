import { describe, expect, it } from '@effect/vitest';

import { claudeCodeArgv } from './claude-code.ts';

const env = { CLAUDE_CONFIG_DIR: '/x', CLAUDECODE: '1', HOME: '/home/a', RIGS_CLAUDE: '/bin/router' };

describe('claudeCodeArgv', () => {
  it('removes every CLAUDE* variable and keeps the rest', () => {
    const argv = claudeCodeArgv({ seat: 'dev', settingsFile: '/s.json', socket: '/run/r.sock', env });
    expect(argv).toEqual([
      'env',
      '-u',
      'CLAUDECODE',
      '-u',
      'CLAUDE_CONFIG_DIR',
      'RIGS_SEAT=dev',
      'RIGS_SOCKET=/run/r.sock',
      '/bin/router',
      '--settings',
      '/s.json',
    ]);
    expect(argv).not.toContain('HOME');
  });

  it('defaults the launcher to claude', () => {
    expect(claudeCodeArgv({ seat: 'a', settingsFile: 's', socket: '/k', env: {} })).toEqual([
      'env',
      'RIGS_SEAT=a',
      'RIGS_SOCKET=/k',
      'claude',
      '--settings',
      's',
    ]);
  });

  it('passes --work after the launcher for a work-pinned seat and still removes CLAUDE* variables', () => {
    expect(
      claudeCodeArgv({ seat: 'dev', settingsFile: '/s.json', socket: '/run/r.sock', env, account: 'work' }),
    ).toEqual([
      'env',
      '-u',
      'CLAUDECODE',
      '-u',
      'CLAUDE_CONFIG_DIR',
      'RIGS_SEAT=dev',
      'RIGS_SOCKET=/run/r.sock',
      '/bin/router',
      '--work',
      '--settings',
      '/s.json',
    ]);
  });

  it('passes --personal after the launcher for a personal-pinned seat and still removes CLAUDE* variables', () => {
    expect(
      claudeCodeArgv({ seat: 'dev', settingsFile: '/s.json', socket: '/run/r.sock', env, account: 'personal' }),
    ).toEqual([
      'env',
      '-u',
      'CLAUDECODE',
      '-u',
      'CLAUDE_CONFIG_DIR',
      'RIGS_SEAT=dev',
      'RIGS_SOCKET=/run/r.sock',
      '/bin/router',
      '--personal',
      '--settings',
      '/s.json',
    ]);
  });

  it('adds no account flag for an unpinned seat', () => {
    const argv = claudeCodeArgv({ seat: 'dev', settingsFile: '/s.json', socket: '/run/r.sock', env });
    expect(argv).not.toContain('--work');
    expect(argv).not.toContain('--personal');
  });
});
