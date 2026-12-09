import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * The hook settings every seat is launched with (`claude --settings <file>`): `UserPromptSubmit` runs
 * `rig-hook prompt-submit`. The socket goes in the command because the seat's environment is the terminal host's,
 * not the daemon's.
 */
export const hookSettings = (options: { readonly hookBinary: string; readonly socket: string }) => ({
  hooks: {
    UserPromptSubmit: [
      {
        hooks: [
          {
            type: 'command',
            command: `RIGS_SOCKET=${shellQuote(options.socket)} ${shellQuote(options.hookBinary)} prompt-submit`,
          },
        ],
      },
    ],
  },
});

/** Writes the hook settings under the daemon's state folder, never into an account's settings. Returns the path. */
export const writeHookSettings = (
  stateDir: string,
  options: { readonly hookBinary: string; readonly socket: string },
): string => {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'hook-settings.json');
  writeFileSync(path, `${JSON.stringify(hookSettings(options), null, 2)}\n`);
  return path;
};
