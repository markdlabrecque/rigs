import { resolveHcSession } from '@crew/api/schemas';
import { hcName } from '@crew/core';

export const attachUsage = 'usage: crew attach <seat>';

/** `crew attach <seat>`: runs `hc attach <seat>` on the terminal and resolves to hc's exit code. */
export const attach = async (args: ReadonlyArray<string>, env: Readonly<Record<string, string | undefined>>) => {
  const [seat] = args;
  if (seat === undefined) {
    process.stderr.write(`${attachUsage}\n`);
    return 2;
  }
  const session = resolveHcSession(env);
  try {
    const proc = Bun.spawn(['hc', 'attach', hcName(seat)], {
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
      env: { ...env, HC_SESSION: session },
    });
    return await proc.exited;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`crew: cannot run hc: ${reason}\n`);
    return 1;
  }
};
