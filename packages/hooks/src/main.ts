import { resolveSocketPath, UserPromptSubmitInput, UserPromptSubmitReply } from '@rigs/api/schemas';
import { Schema } from 'effect';

type Env = Readonly<Record<string, string | undefined>>;

/** Thrown for any failure that should print a message and exit non-zero. */
class HookError extends Error {}

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Decodes JSON text with `schema`, turning any failure into a `HookError` that names `what`. */
const decodeJsonWith = <S extends Schema.Codec<unknown, unknown>>(schema: S, text: string, what: string): S['Type'] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new HookError(`rig-hook: ${what} is not valid JSON: ${describeError(error)}`, { cause: error });
  }
  try {
    return Schema.decodeUnknownSync(schema)(parsed);
  } catch (error) {
    throw new HookError(`rig-hook: invalid ${what}: ${describeError(error)}`, { cause: error });
  }
};

const promptSubmit = async (stdin: string, env: Env): Promise<string> => {
  const seat = env['RIGS_SEAT'];
  if (seat === undefined || seat === '') {
    throw new HookError('rig-hook: RIGS_SEAT is not set');
  }
  const input = decodeJsonWith(UserPromptSubmitInput, stdin, 'UserPromptSubmit input');
  const socket = resolveSocketPath(env);
  let response: Response;
  try {
    response = await fetch(`http://rigs/hooks/prompt-submit?seat=${encodeURIComponent(seat)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      unix: socket,
    });
  } catch (error) {
    throw new HookError(`rig-hook: cannot reach the daemon at ${socket}: ${describeError(error)}`, { cause: error });
  }
  const text = await response.text();
  if (!response.ok) {
    throw new HookError(`rig-hook: daemon replied ${response.status}: ${text}`);
  }
  return JSON.stringify(decodeJsonWith(UserPromptSubmitReply, text, 'daemon reply'));
};

const run = async (argv: ReadonlyArray<string>, env: Env): Promise<string> => {
  const event = argv[0];
  if (event === 'prompt-submit') {
    return promptSubmit(await Bun.stdin.text(), env);
  }
  throw new HookError(
    `rig-hook: unknown event ${event === undefined ? '(none)' : `"${event}"`}; expected prompt-submit`,
  );
};

const start = async () => {
  try {
    process.stdout.write(`${await run(process.argv.slice(2), process.env)}\n`);
  } catch (error) {
    process.stderr.write(`${describeError(error)}\n`);
    process.exitCode = 1;
  }
};

// No top-level await: it is not allowed in a bytecode-compiled binary.
queueMicrotask(() => {
  void start();
});
