import { attach, attachUsage } from './attach.ts';
import { daemon, daemonUsage } from './daemon.ts';
import { inbox, inboxUsage } from './inbox.ts';
import { send, sendUsage } from './send.ts';
import { ui, uiUsage } from './ui.ts';
import { downUsage, psUsage, runDown, runPs, runUp, upUsage } from './team.ts';

const main = async (argv: ReadonlyArray<string>, env: Readonly<Record<string, string | undefined>>) => {
  const [command, ...rest] = argv;
  if (command === 'send') {
    return send(rest, env);
  }
  if (command === 'inbox') {
    return inbox(rest, env);
  }
  if (command === 'daemon') {
    return daemon(rest, env);
  }
  if (command === 'up') {
    return runUp(rest, env);
  }
  if (command === 'down') {
    return runDown(rest, env);
  }
  if (command === 'ps') {
    return runPs(rest, env);
  }
  if (command === 'attach') {
    return attach(rest, env);
  }
  if (command === 'ui') {
    return ui(rest, env);
  }
  process.stderr.write(
    [sendUsage, inboxUsage, upUsage, downUsage, psUsage, attachUsage, uiUsage, daemonUsage]
      .map((line) => `${line}\n`)
      .join(''),
  );
  return 2;
};

const start = async () => {
  process.exitCode = await main(process.argv.slice(2), process.env);
};

// No top-level await: it is not allowed in a bytecode-compiled binary.
queueMicrotask(() => {
  void start();
});
