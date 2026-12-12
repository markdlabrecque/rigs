import {
  PostToolUseInput,
  PostToolUseReply,
  resolveSocketPath,
  SessionStartInput,
  SessionStartReply,
  StopInput,
  StopReply,
  UserPromptSubmitInput,
  UserPromptSubmitReply,
} from '@crew/api/schemas';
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
    throw new HookError(`crew-hook: ${what} is not valid JSON: ${describeError(error)}`, { cause: error });
  }
  try {
    return Schema.decodeUnknownSync(schema)(parsed);
  } catch (error) {
    throw new HookError(`crew-hook: invalid ${what}: ${describeError(error)}`, { cause: error });
  }
};

/** Posts the hook input to the daemon for `path` and prints the validated reply. */
const forward = async (
  options: {
    readonly path: string;
    readonly input: Schema.Codec<unknown, unknown>;
    readonly reply: Schema.Codec<unknown, unknown>;
    readonly name: string;
  },
  stdin: string,
  env: Env,
): Promise<string> => {
  const seat = env['CREW_SEAT'];
  if (seat === undefined || seat === '') {
    throw new HookError('crew-hook: CREW_SEAT is not set');
  }
  const input = decodeJsonWith(options.input, stdin, `${options.name} input`);
  const socket = resolveSocketPath(env);
  let response: Response;
  try {
    response = await fetch(`http://crew${options.path}?seat=${encodeURIComponent(seat)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      unix: socket,
    });
  } catch (error) {
    throw new HookError(`crew-hook: cannot reach the daemon at ${socket}: ${describeError(error)}`, { cause: error });
  }
  const text = await response.text();
  if (!response.ok) {
    throw new HookError(`crew-hook: daemon replied ${response.status}: ${text}`);
  }
  return JSON.stringify(decodeJsonWith(options.reply, text, 'daemon reply'));
};

const MODES = {
  'prompt-submit': {
    path: '/hooks/prompt-submit',
    input: UserPromptSubmitInput,
    reply: UserPromptSubmitReply,
    name: 'UserPromptSubmit',
  },
  'post-tool-use': {
    path: '/hooks/post-tool-use',
    input: PostToolUseInput,
    reply: PostToolUseReply,
    name: 'PostToolUse',
  },
  'session-start': {
    path: '/hooks/session-start',
    input: SessionStartInput,
    reply: SessionStartReply,
    name: 'SessionStart',
  },
  stop: { path: '/hooks/stop', input: StopInput, reply: StopReply, name: 'Stop' },
} as const;

const run = async (argv: ReadonlyArray<string>, env: Env): Promise<string> => {
  const event = argv[0];
  if (event === 'prompt-submit' || event === 'post-tool-use' || event === 'session-start' || event === 'stop') {
    return forward(MODES[event], await Bun.stdin.text(), env);
  }
  throw new HookError(
    `crew-hook: unknown event ${event === undefined ? '(none)' : `"${event}"`}; expected prompt-submit, post-tool-use, session-start or stop`,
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
