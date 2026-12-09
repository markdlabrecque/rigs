import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@effect/vitest';

const main = join(import.meta.dirname, 'main.ts');

const goodInput = {
  session_id: 's1',
  transcript_path: '/t.jsonl',
  cwd: '/w',
  prompt_id: 'p1',
  hook_event_name: 'UserPromptSubmit',
  prompt: 'hi',
};

const runHook = async (args: ReadonlyArray<string>, stdin: string, env: Record<string, string>) => {
  const proc = Bun.spawn(['bun', main, ...args], {
    stdin: new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
    env: { PATH: process.env['PATH'] ?? '', ...env },
  });
  const [stdout, stderr, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  return { stdout, stderr, code };
};

describe('rig-hook', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rig-hook-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails clearly on an unknown event', async () => {
    const result = await runHook(['nope'], '{}', { RIGS_SEAT: 'a' });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/unknown event "nope"/);
  });

  it('fails clearly on input that is not JSON', async () => {
    const result = await runHook(['prompt-submit'], 'not json', { RIGS_SEAT: 'a' });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/not valid JSON/);
  });

  it('fails clearly on input missing a field', async () => {
    const { prompt_id: _omit, ...rest } = goodInput;
    const result = await runHook(['prompt-submit'], JSON.stringify(rest), { RIGS_SEAT: 'a' });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/invalid UserPromptSubmit input[\s\S]*prompt_id/);
  });

  it('fails clearly without RIGS_SEAT', async () => {
    const result = await runHook(['prompt-submit'], JSON.stringify(goodInput), {});
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/RIGS_SEAT/);
  });

  it('fails clearly when the daemon socket is missing', async () => {
    const result = await runHook(['prompt-submit'], JSON.stringify(goodInput), {
      RIGS_SEAT: 'a',
      RIGS_SOCKET: join(dir, 'missing.sock'),
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/cannot reach the daemon/);
  });

  it('posts the input with the seat and prints the reply', async () => {
    const reply = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'from b' } };
    const seen: Array<{ url: string; body: unknown }> = [];
    const socket = join(dir, 'fake.sock');
    const server = Bun.serve({
      unix: socket,
      fetch: async (request) => {
        seen.push({ url: new URL(request.url).pathname + new URL(request.url).search, body: await request.json() });
        return Response.json(reply);
      },
    });
    try {
      const result = await runHook(['prompt-submit'], JSON.stringify({ ...goodInput, extra: 1 }), {
        RIGS_SEAT: 'seat-a',
        RIGS_SOCKET: socket,
      });
      expect(result.stderr).toBe('');
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(reply);
      expect(seen).toEqual([{ url: '/hooks/prompt-submit?seat=seat-a', body: goodInput }]);
    } finally {
      await server.stop(true);
    }
  });

  it('bundles without effect/http or effect/http-api', async () => {
    const built = await Bun.build({ entrypoints: [main], target: 'bun' });
    expect(built.success).toBe(true);
    const text = (await Promise.all(built.outputs.map((output) => output.text()))).join('\n');
    expect(text).not.toMatch(/HttpApi|HttpClient|HttpRouter|FetchHttpClient/);
  });
});
