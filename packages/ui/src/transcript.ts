import { Effect, Option, Schema } from 'effect';

export type TranscriptEntry =
  | { readonly kind: 'user'; readonly timestamp: string; readonly text: string }
  | { readonly kind: 'assistant'; readonly timestamp: string; readonly text: string }
  | {
      readonly kind: 'tool_use';
      readonly timestamp: string;
      readonly tool: string;
      readonly input: string;
    }
  | { readonly kind: 'tool_result'; readonly timestamp: string; readonly text: string };

export class TranscriptReadError extends Schema.TaggedError<TranscriptReadError>()('TranscriptReadError', {
  path: Schema.String,
  message: Schema.String,
}) {}

const TextBlock = Schema.Struct({ type: Schema.Literal('text'), text: Schema.String });
const ToolUseBlock = Schema.Struct({
  type: Schema.Literal('tool_use'),
  name: Schema.String,
  input: Schema.Unknown,
});
const ToolResultBlock = Schema.Struct({
  type: Schema.Literal('tool_result'),
  content: Schema.optional(Schema.Unknown),
});
const Block = Schema.Union([TextBlock, ToolUseBlock, ToolResultBlock]);

const Record = Schema.Struct({
  type: Schema.Literals(['user', 'assistant']),
  timestamp: Schema.String,
  message: Schema.Struct({
    content: Schema.Union([Schema.String, Schema.Array(Schema.Unknown)]),
  }),
});

const decodeRecord = Schema.decodeUnknownOption(Record);
const decodeBlock = Schema.decodeUnknownOption(Block);

const toText = (value: unknown): string => {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map((part: unknown) => {
        const block = Schema.decodeUnknownOption(TextBlock)(part);
        return Option.isSome(block) ? block.value.text : '';
      })
      .filter((s) => s !== '')
      .join('\n');
  }
  return '';
};

const summarize = (input: unknown): string => {
  const json = JSON.stringify(input) ?? '';
  return json.length > 200 ? `${json.slice(0, 200)}…` : json;
};

const entriesOf = (line: string): ReadonlyArray<TranscriptEntry> => {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return [];
  }
  const decoded = decodeRecord(json);
  if (Option.isNone(decoded)) {
    return [];
  }
  const { type, timestamp, message } = decoded.value;
  if (typeof message.content === 'string') {
    return [{ kind: type, timestamp, text: message.content }];
  }
  const entries: Array<TranscriptEntry> = [];
  for (const raw of message.content) {
    const block = decodeBlock(raw);
    if (Option.isNone(block)) {
      continue;
    }
    const b = block.value;
    if (b.type === 'text') {
      entries.push({ kind: type, timestamp, text: b.text });
    } else if (b.type === 'tool_use') {
      entries.push({ kind: 'tool_use', timestamp, tool: b.name, input: summarize(b.input) });
    } else {
      entries.push({ kind: 'tool_result', timestamp, text: toText(b.content) });
    }
  }
  return entries;
};

/** Reads a Claude Code transcript JSONL file, read-only. Bad or unknown lines are skipped. */
export const readTranscript = (path: string): Effect.Effect<ReadonlyArray<TranscriptEntry>, TranscriptReadError> =>
  Effect.tryPromise({
    try: () => Bun.file(path).text(),
    catch: (cause) =>
      new TranscriptReadError({
        path,
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  }).pipe(
    Effect.map((text) =>
      text
        .split('\n')
        .filter((line) => line.trim() !== '')
        .flatMap(entriesOf),
    ),
  );
