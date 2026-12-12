import { describe, expect, it } from '@effect/vitest';

import { claudeCodeArgv } from './claude-code.ts';

const env = { CLAUDE_CONFIG_DIR: '/x', CLAUDECODE: '1', HOME: '/home/a', CREW_CLAUDE: '/bin/router' };

describe('claudeCodeArgv', () => {
  it('removes every CLAUDE* variable and keeps the rest', () => {
    const argv = claudeCodeArgv({ seat: 'dev', settingsFile: '/s.json', socket: '/run/r.sock', guidance: 'G', env });
    expect(argv).toEqual([
      'env',
      '-u',
      'CLAUDECODE',
      '-u',
      'CLAUDE_CONFIG_DIR',
      'CREW_SEAT=dev',
      'CREW_SOCKET=/run/r.sock',
      '/bin/router',
      '--settings',
      '/s.json',
      '--append-system-prompt',
      'G',
    ]);
    expect(argv).not.toContain('HOME');
  });

  it('defaults the launcher to claude', () => {
    expect(claudeCodeArgv({ seat: 'a', settingsFile: 's', socket: '/k', guidance: 'G', env: {} })).toEqual([
      'env',
      'CREW_SEAT=a',
      'CREW_SOCKET=/k',
      'claude',
      '--settings',
      's',
      '--append-system-prompt',
      'G',
    ]);
  });

  it('passes --work after the launcher for a work-pinned seat and still removes CLAUDE* variables', () => {
    expect(
      claudeCodeArgv({
        seat: 'dev',
        settingsFile: '/s.json',
        socket: '/run/r.sock',
        guidance: 'G',
        env,
        account: 'work',
      }),
    ).toEqual([
      'env',
      '-u',
      'CLAUDECODE',
      '-u',
      'CLAUDE_CONFIG_DIR',
      'CREW_SEAT=dev',
      'CREW_SOCKET=/run/r.sock',
      '/bin/router',
      '--work',
      '--settings',
      '/s.json',
      '--append-system-prompt',
      'G',
    ]);
  });

  it('passes --personal after the launcher for a personal-pinned seat and still removes CLAUDE* variables', () => {
    expect(
      claudeCodeArgv({
        seat: 'dev',
        settingsFile: '/s.json',
        socket: '/run/r.sock',
        guidance: 'G',
        env,
        account: 'personal',
      }),
    ).toEqual([
      'env',
      '-u',
      'CLAUDECODE',
      '-u',
      'CLAUDE_CONFIG_DIR',
      'CREW_SEAT=dev',
      'CREW_SOCKET=/run/r.sock',
      '/bin/router',
      '--personal',
      '--settings',
      '/s.json',
      '--append-system-prompt',
      'G',
    ]);
  });

  it('adds no account flag for an unpinned seat', () => {
    const argv = claudeCodeArgv({ seat: 'dev', settingsFile: '/s.json', socket: '/run/r.sock', guidance: 'G', env });
    expect(argv).not.toContain('--work');
    expect(argv).not.toContain('--personal');
  });

  it('adds --resume <id> after the account flag when a session id is given', () => {
    expect(
      claudeCodeArgv({
        seat: 'dev',
        settingsFile: '/s.json',
        socket: '/run/r.sock',
        guidance: 'G',
        env,
        account: 'work',
        sessionId: 'abc',
      }),
    ).toEqual([
      'env',
      '-u',
      'CLAUDECODE',
      '-u',
      'CLAUDE_CONFIG_DIR',
      'CREW_SEAT=dev',
      'CREW_SOCKET=/run/r.sock',
      '/bin/router',
      '--work',
      '--resume',
      'abc',
      '--settings',
      '/s.json',
      '--append-system-prompt',
      'G',
    ]);
  });

  it('adds no --resume without a session id', () => {
    expect(claudeCodeArgv({ seat: 'a', settingsFile: 's', socket: '/k', guidance: 'G', env: {} })).not.toContain(
      '--resume',
    );
  });

  it('passes the guidance with --append-system-prompt', () => {
    const argv = claudeCodeArgv({
      seat: 'dev@t',
      settingsFile: '/s.json',
      socket: '/k',
      env: {},
      guidance: 'You are dev@t. Teammates: qa@t. Role: write code.',
    });
    const at = argv.indexOf('--append-system-prompt');
    expect(argv[at + 1]).toContain('dev@t');
    expect(argv[at + 1]).toContain('qa@t');
    expect(argv[at + 1]).toContain('write code');
  });
});
