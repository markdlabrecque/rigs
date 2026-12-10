import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * The hook settings every seat is launched with (`claude --settings <file>`): `UserPromptSubmit`,
 * `PostToolUse`, `SessionStart` and `Stop` run `rig-hook` in the matching mode; the seat may run `rig send` and `rig inbox` without a prompt. The socket goes in the command because the seat's environment is the terminal host's,
 * not the daemon's.
 */
export const hookSettings = (options: {
  readonly hookBinary: string;
  readonly rigPath: string;
  readonly socket: string;
}) => {
  const entry = (mode: string) => [
    {
      hooks: [
        {
          type: 'command',
          command: `RIGS_SOCKET=${shellQuote(options.socket)} ${shellQuote(options.hookBinary)} ${mode}`,
        },
      ],
    },
  ];
  return {
    permissions: { allow: [`Bash(${options.rigPath} send:*)`, `Bash(${options.rigPath} inbox:*)`] },
    hooks: {
      UserPromptSubmit: entry('prompt-submit'),
      PostToolUse: entry('post-tool-use'),
      SessionStart: entry('session-start'),
      Stop: entry('stop'),
    },
  };
};

/** Writes the hook settings under the daemon's state folder, never into an account's settings. Returns the path. */
export const writeHookSettings = (
  stateDir: string,
  options: { readonly hookBinary: string; readonly rigPath: string; readonly socket: string },
): string => {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'hook-settings.json');
  writeFileSync(path, `${JSON.stringify(hookSettings(options), null, 2)}\n`);
  return path;
};
