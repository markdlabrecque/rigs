import { daemon, daemonUsage } from './daemon.ts';
import { send, sendUsage } from './send.ts';

const main = async (argv: ReadonlyArray<string>, env: Readonly<Record<string, string | undefined>>) => {
  const [command, ...rest] = argv;
  if (command === 'send') {
    return send(rest, env);
  }
  if (command === 'daemon') {
    return daemon(rest, env);
  }
  process.stderr.write(`${sendUsage}\n${daemonUsage}\n`);
  return 2;
};

const start = async () => {
  process.exitCode = await main(process.argv.slice(2), process.env);
};

// No top-level await: it is not allowed in a bytecode-compiled binary.
queueMicrotask(() => {
  void start();
});
