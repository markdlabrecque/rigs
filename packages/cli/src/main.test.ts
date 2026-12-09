import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@effect/vitest';

const main = join(import.meta.dirname, 'main.ts');

const runRig = async (args: ReadonlyArray<string>, env: Record<string, string>) => {
  const proc = Bun.spawn(['bun', main, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { PATH: process.env['PATH'] ?? '', ...env },
  });
  const [stdout, stderr, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  return { stdout, stderr, code };
};

describe('rig send', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rig-cli-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('exits non-zero with a clear error when the daemon socket is missing', async () => {
    const result = await runRig(['send', 'b', 'hello'], { RIGS_SOCKET: join(dir, 'missing.sock') });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/send failed \(daemon socket .*missing\.sock\)/);
  });

  it('prints usage without a seat and text', async () => {
    const result = await runRig(['send', 'b'], {});
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/usage: rig send/);
  });

  it('posts the message and prints the id and state', async () => {
    const seen: Array<unknown> = [];
    const socket = join(dir, 'fake.sock');
    const server = Bun.serve({
      unix: socket,
      fetch: async (request) => {
        seen.push(await request.json());
        return Response.json({ id: 'm1', state: 'queued' });
      },
    });
    try {
      const result = await runRig(['send', 'b', 'hello', 'there'], { RIGS_SOCKET: socket, RIGS_SEAT: 'a' });
      expect(result.stderr).toBe('');
      expect(result.stdout).toBe('m1 queued\n');
      expect(seen).toEqual([{ from: 'a', to: 'b', body: 'hello there' }]);
    } finally {
      await server.stop(true);
    }
  });
});
