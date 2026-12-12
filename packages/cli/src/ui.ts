import { resolveSocketPath } from '@crew/api/schemas';
import { resolveUiPort, serveUi } from '@crew/ui/server';

export const uiUsage = 'usage: crew ui';

/** `crew ui`: serves the UI on localhost until interrupted. Resolves to an exit code only on bad usage or failure. */
export const ui = async (args: ReadonlyArray<string>, env: Readonly<Record<string, string | undefined>>) => {
  if (args.length > 0) {
    process.stderr.write(`${uiUsage}\n`);
    return 2;
  }
  try {
    const server = serveUi({ socket: resolveSocketPath(env), port: resolveUiPort(env) });
    process.stdout.write(`crew ui: http://127.0.0.1:${server.port}\n`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`crew: cannot start the ui: ${reason}\n`);
    return 1;
  }
  // Bun.serve keeps the process alive; never resolve.
  return new Promise<number>(() => {});
};
