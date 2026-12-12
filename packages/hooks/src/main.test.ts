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

describe('crew-hook', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crew-hook-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails clearly on an unknown event', async () => {
    const result = await runHook(['nope'], '{}', { CREW_SEAT: 'a' });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/unknown event "nope"/);
  });

  it('fails clearly on input that is not JSON', async () => {
    const result = await runHook(['prompt-submit'], 'not json', { CREW_SEAT: 'a' });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/not valid JSON/);
  });

  it('fails clearly on input missing a field', async () => {
    const { prompt_id: _omit, ...rest } = goodInput;
    const result = await runHook(['prompt-submit'], JSON.stringify(rest), { CREW_SEAT: 'a' });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/invalid UserPromptSubmit input[\s\S]*prompt_id/);
  });

  it('fails clearly without CREW_SEAT', async () => {
    const result = await runHook(['prompt-submit'], JSON.stringify(goodInput), {});
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/CREW_SEAT/);
  });

  it('fails clearly when the daemon socket is missing', async () => {
    const result = await runHook(['prompt-submit'], JSON.stringify(goodInput), {
      CREW_SEAT: 'a',
      CREW_SOCKET: join(dir, 'missing.sock'),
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
        CREW_SEAT: 'seat-a',
        CREW_SOCKET: socket,
      });
      expect(result.stderr).toBe('');
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(reply);
      expect(seen).toEqual([{ url: '/hooks/prompt-submit?seat=seat-a', body: goodInput }]);
    } finally {
      await server.stop(true);
    }
  });

  it('forwards post-tool-use and stop and prints the daemon reply', async () => {
    const base = { session_id: 's', transcript_path: '/t', cwd: '/w', prompt_id: 'p1' };
    const inputs = {
      'post-tool-use': {
        ...base,
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: {},
        tool_response: {},
      },
      stop: { ...base, hook_event_name: 'Stop', stop_hook_active: false },
    };
    const replies = {
      'post-tool-use': { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'mail' } },
      stop: { decision: 'block', reason: 'mail' },
    };
    const paths: Array<string> = [];
    const socket = join(dir, 'fake2.sock');
    const server = Bun.serve({
      unix: socket,
      fetch: (request) => {
        const url = new URL(request.url);
        paths.push(url.pathname + url.search);
        return Response.json(url.pathname === '/hooks/stop' ? replies.stop : replies['post-tool-use']);
      },
    });
    try {
      for (const mode of ['post-tool-use', 'stop'] as const) {
        const result = await runHook([mode], JSON.stringify(inputs[mode]), { CREW_SEAT: 'a', CREW_SOCKET: socket });
        expect(result.stderr).toBe('');
        expect(JSON.parse(result.stdout)).toEqual(replies[mode]);
      }
      expect(paths).toEqual(['/hooks/post-tool-use?seat=a', '/hooks/stop?seat=a']);
    } finally {
      await server.stop(true);
    }
  });

  it('forwards session-start and prints {}', async () => {
    const input = {
      session_id: 's',
      transcript_path: '/t',
      cwd: '/w',
      hook_event_name: 'SessionStart',
      source: 'startup',
    };
    const paths: Array<string> = [];
    const socket = join(dir, 'fake3.sock');
    const server = Bun.serve({
      unix: socket,
      fetch: (request) => {
        const url = new URL(request.url);
        paths.push(url.pathname + url.search);
        return Response.json({});
      },
    });
    try {
      const result = await runHook(['session-start'], JSON.stringify(input), { CREW_SEAT: 'a', CREW_SOCKET: socket });
      expect(result.stderr).toBe('');
      expect(result.stdout.trim()).toBe('{}');
      expect(paths).toEqual(['/hooks/session-start?seat=a']);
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
