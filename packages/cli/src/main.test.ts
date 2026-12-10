import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

describe('rig daemon', () => {
  let dir = '';
  let env = { RIGS_STATE_DIR: '', RIGS_SOCKET: '', RIGS_DAEMON: '' };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rig-cli-'));
    const standIn = join(dir, 'fake-daemon.ts');
    writeFileSync(
      standIn,
      "#!/usr/bin/env bun\nBun.serve({ unix: process.env['RIGS_SOCKET'] ?? '', fetch: () => new Response('ok') });\nconsole.log('stand-in up');\n",
    );
    chmodSync(standIn, 0o755);
    env = { RIGS_STATE_DIR: join(dir, 'state'), RIGS_SOCKET: join(dir, 'rigs.sock'), RIGS_DAEMON: standIn };
  });
  afterEach(() => {
    const pidFile = join(dir, 'state', 'daemon.pid');
    if (existsSync(pidFile)) {
      try {
        process.kill(Number.parseInt(readFileSync(pidFile, 'utf8'), 10), 'SIGKILL');
      } catch {
        // already gone
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('start writes the pid file and logs; a second start refuses; stop signals and removes the file', async () => {
    const started = await runRig(['daemon', 'start'], env);
    expect(started.stderr).toBe('');
    expect(started.code).toBe(0);
    const pidFile = join(dir, 'state', 'daemon.pid');
    const pid = Number.parseInt(readFileSync(pidFile, 'utf8'), 10);
    expect(pid).toBeGreaterThan(0);
    expect(existsSync(env['RIGS_SOCKET'] ?? '')).toBe(true);

    const again = await runRig(['daemon', 'start'], env);
    expect(again.code).not.toBe(0);
    expect(again.stderr).toMatch(/already running/);

    const stopped = await runRig(['daemon', 'stop'], env);
    expect(stopped.stderr).toBe('');
    expect(stopped.code).toBe(0);
    expect(existsSync(pidFile)).toBe(false);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(readFileSync(join(dir, 'state', 'daemon.log'), 'utf8')).toMatch(/stand-in up/);
  });

  it('start fails fast and leaves no pid file when the daemon exits, even with a leftover socket file', async () => {
    const failing = join(dir, 'failing-daemon.ts');
    writeFileSync(failing, "#!/usr/bin/env bun\nconsole.log('boom');\nprocess.exit(3);\n");
    chmodSync(failing, 0o755);
    writeFileSync(env['RIGS_SOCKET'] ?? '', '');
    const began = Date.now();
    const result = await runRig(['daemon', 'start'], { ...env, RIGS_DAEMON: failing });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/exited with code 3/);
    expect(Date.now() - began).toBeLessThan(8000);
    expect(existsSync(join(dir, 'state', 'daemon.pid'))).toBe(false);
  });

  it('stop without a pid file says the daemon is not running', async () => {
    const result = await runRig(['daemon', 'stop'], env);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/not running/);
  });
});
