import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { readTranscript } from './transcript.ts';

// Tested against Claude Code 2.1.341 (`claude --version`). The transcript format is not a public contract.
const fixture = new URL('./fixtures/transcript.jsonl', import.meta.url).pathname;

describe('readTranscript', () => {
  it('returns user, assistant, tool use and tool result entries in order', async () => {
    const entries = await Effect.runPromise(readTranscript(fixture));
    expect(entries.map((e) => e.kind)).toEqual(['user', 'assistant', 'tool_use', 'tool_result', 'assistant']);
    expect(entries[0]).toEqual({
      kind: 'user',
      timestamp: '2026-12-07T13:40:00.000Z',
      text: 'Please list the files in the project folder.',
    });
    expect(entries[2]).toMatchObject({ tool: 'Bash', timestamp: '2026-12-07T13:40:02.000Z' });
    expect(entries[2]).toMatchObject({ input: expect.stringContaining('ls') });
    expect(entries[3]).toMatchObject({ text: 'README.md\nsrc' });
  });

  it('fails with a typed error for a missing file', async () => {
    const error = await Effect.runPromise(Effect.flip(readTranscript('/nonexistent/transcript.jsonl')));
    expect(error._tag).toBe('TranscriptReadError');
  });

  it('leaves the file unchanged', async () => {
    const before = await Bun.file(fixture).text();
    const mtime = (await Bun.file(fixture).stat()).mtimeMs;
    await Effect.runPromise(readTranscript(fixture));
    expect(await Bun.file(fixture).text()).toBe(before);
    expect((await Bun.file(fixture).stat()).mtimeMs).toBe(mtime);
  });
});
