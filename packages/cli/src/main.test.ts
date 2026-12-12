import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@effect/vitest';
import { Schema } from 'effect';

const main = join(import.meta.dirname, 'main.ts');

const runCrew = async (args: ReadonlyArray<string>, env: Record<string, string>) => {
  const proc = Bun.spawn(['bun', main, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { PATH: process.env['PATH'] ?? '', ...env },
  });
  const [stdout, stderr, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  return { stdout, stderr, code };
};

describe('crew send', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crew-cli-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('exits non-zero with a clear error when the daemon socket is missing', async () => {
    const result = await runCrew(['send', 'b', 'hello'], { CREW_SOCKET: join(dir, 'missing.sock') });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/send failed \(daemon socket .*missing\.sock\)/);
  });

  it('prints usage without a seat and text', async () => {
    const result = await runCrew(['send', 'b'], {});
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/usage: crew send/);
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
      const result = await runCrew(['send', 'b', 'hello', 'there'], { CREW_SOCKET: socket, CREW_SEAT: 'a' });
      expect(result.stderr).toBe('');
      expect(result.stdout).toBe('m1 queued\n');
      expect(seen).toEqual([{ from: 'a', to: 'b', body: 'hello there' }]);
    } finally {
      await server.stop(true);
    }
  });
});

describe('crew send to an unknown seat', () => {
  it('prints no such seat and exits non-zero', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-cli-'));
    const socket = join(dir, 'fake.sock');
    const server = Bun.serve({
      unix: socket,
      fetch: () => Response.json({ _tag: 'SeatNotFound', seat: 'nope' }, { status: 404 }),
    });
    try {
      const result = await runCrew(['send', 'nope', 'hello'], { CREW_SOCKET: socket });
      expect(result.code).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('crew: send failed: no such seat: nope\n');
    } finally {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('crew daemon', () => {
  let dir = '';
  let env = { CREW_STATE_DIR: '', CREW_SOCKET: '', CREW_DAEMON: '', PATH: '', HC_LOG: '' };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crew-cli-'));
    const standIn = join(dir, 'fake-daemon.ts');
    writeFileSync(
      standIn,
      "#!/usr/bin/env bun\nBun.serve({ unix: process.env['CREW_SOCKET'] ?? '', fetch: () => new Response('ok') });\nconsole.log('stand-in up');\n",
    );
    chmodSync(standIn, 0o755);
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const hc = join(bin, 'hc');
    writeFileSync(hc, '#!/bin/sh\necho "$HC_SESSION $@" >> "$HC_LOG"\nexit "${HC_EXIT:-0}"\n');
    chmodSync(hc, 0o755);
    env = {
      CREW_STATE_DIR: join(dir, 'state'),
      CREW_SOCKET: join(dir, 'crew.sock'),
      CREW_DAEMON: standIn,
      PATH: `${bin}:${process.env['PATH'] ?? ''}`,
      HC_LOG: join(dir, 'hc.log'),
    };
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

  it('start writes the pid file and logs; a second start reports the running daemon; stop signals and removes the file', async () => {
    const started = await runCrew(['daemon', 'start'], env);
    expect(started.stderr).toBe('');
    expect(started.code).toBe(0);
    const pidFile = join(dir, 'state', 'daemon.pid');
    const pid = Number.parseInt(readFileSync(pidFile, 'utf8'), 10);
    expect(pid).toBeGreaterThan(0);
    expect(existsSync(env['CREW_SOCKET'] ?? '')).toBe(true);

    const again = await runCrew(['daemon', 'start'], env);
    expect(again.code).toBe(0);
    expect(again.stderr).toBe('');
    expect(again.stdout).toMatch(/already running/);
    expect(Number.parseInt(readFileSync(pidFile, 'utf8'), 10)).toBe(pid);

    const stopped = await runCrew(['daemon', 'stop'], env);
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
    writeFileSync(env['CREW_SOCKET'] ?? '', '');
    const began = Date.now();
    const result = await runCrew(['daemon', 'start'], { ...env, CREW_DAEMON: failing });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/exited with code 3/);
    expect(Date.now() - began).toBeLessThan(8000);
    expect(existsSync(join(dir, 'state', 'daemon.pid'))).toBe(false);
  });

  it('start runs hc server start in the crew session before the daemon', async () => {
    const started = await runCrew(['daemon', 'start'], env);
    expect(started.code).toBe(0);
    expect(readFileSync(env.HC_LOG, 'utf8')).toBe('crew server start\n');
    await runCrew(['daemon', 'stop'], env);
    rmSync(env.HC_LOG);
    const custom = await runCrew(['daemon', 'start'], { ...env, HC_SESSION: 'other' });
    expect(custom.code).toBe(0);
    expect(readFileSync(env.HC_LOG, 'utf8')).toBe('other server start\n');
  });

  it('start reports a failing hc and does not start the daemon', async () => {
    const result = await runCrew(['daemon', 'start'], { ...env, HC_EXIT: '1' });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^crew: cannot start hc's core: /);
    expect(existsSync(join(dir, 'state', 'daemon.pid'))).toBe(false);
    expect(existsSync(env.CREW_SOCKET)).toBe(false);
  });

  it('start reports a missing hc', async () => {
    const only = join(dir, 'only-bun');
    mkdirSync(only);
    symlinkSync(process.execPath, join(only, 'bun'));
    const result = await runCrew(['daemon', 'start'], { ...env, PATH: only });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^crew: cannot start hc's core: /);
    expect(existsSync(join(dir, 'state', 'daemon.pid'))).toBe(false);
  });

  it('stop without a pid file says the daemon is not running', async () => {
    const result = await runCrew(['daemon', 'stop'], env);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/not running/);
  });
});

interface Reply {
  readonly body: unknown;
  readonly status?: number;
}

const serve = (socket: string, seen: Array<string>, routes: ReadonlyMap<string, Reply>) =>
  Bun.serve({
    unix: socket,
    fetch: async (request) => {
      const route = `${request.method} ${new URL(request.url).pathname}`;
      seen.push(request.method === 'POST' ? `${route} ${await request.text()}` : route);
      const reply = routes.get(route);
      return Response.json(reply?.body ?? {}, { status: reply === undefined ? 404 : (reply.status ?? 200) });
    },
  });

describe('crew inbox', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crew-cli-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists id, sender, state and body for the seat', async () => {
    const socket = join(dir, 'fake.sock');
    const seen: Array<string> = [];
    const server = serve(
      socket,
      seen,
      new Map([
        ['GET /inbox', { body: { messages: [{ id: 4, sender: 'b@t', state: 'delivered', body: 'hi\nthere' }] } }],
      ]),
    );
    try {
      const result = await runCrew(['inbox'], { CREW_SOCKET: socket, CREW_SEAT: 'a@t' });
      expect(result.stdout).toBe('4 b@t delivered hi there\n');
      expect(result.code).toBe(0);
      expect(seen).toEqual(['GET /inbox']);
    } finally {
      await server.stop(true);
    }
  });

  it('claim and done print the new state', async () => {
    const socket = join(dir, 'fake.sock');
    const seen: Array<string> = [];
    const server = serve(
      socket,
      seen,
      new Map([
        ['POST /inbox/claim', { body: { id: 4, state: 'claimed' } }],
        ['POST /inbox/done', { body: { id: 4, state: 'done' } }],
      ]),
    );
    try {
      const env = { CREW_SOCKET: socket, CREW_SEAT: 'a@t' };
      const claimed = await runCrew(['inbox', 'claim', '4'], env);
      const done = await runCrew(['inbox', 'done', '4'], env);
      expect(claimed.stdout).toBe('4 claimed\n');
      expect(done.stdout).toBe('4 done\n');
      expect(seen).toEqual(['POST /inbox/claim {"seat":"a@t","id":4}', 'POST /inbox/done {"seat":"a@t","id":4}']);
    } finally {
      await server.stop(true);
    }
  });

  it('prints API errors on one line and exits 1', async () => {
    const socket = join(dir, 'fake.sock');
    const server = serve(
      socket,
      [],
      new Map([
        ['POST /inbox/claim', { status: 404, body: { _tag: 'InboxMessageNotFound', seat: 'a@t', id: 9 } }],
        [
          'POST /inbox/done',
          { status: 409, body: { _tag: 'InboxWrongState', id: 4, state: 'delivered', expected: 'claimed' } },
        ],
      ]),
    );
    try {
      const env = { CREW_SOCKET: socket, CREW_SEAT: 'a@t' };
      const missing = await runCrew(['inbox', 'claim', '9'], env);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toBe('crew: inbox: no message 9 for a@t\n');
      const wrong = await runCrew(['inbox', 'done', '4'], env);
      expect(wrong.code).toBe(1);
      expect(wrong.stderr).toBe('crew: inbox: message 4 is delivered, expected claimed\n');
    } finally {
      await server.stop(true);
    }
  });

  it('exits 1 when CREW_SEAT is unset', async () => {
    const result = await runCrew(['inbox'], { CREW_SOCKET: join(dir, 'none.sock') });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/CREW_SEAT is not set/);
  });

  it('exits 2 with the usage line on bad usage', async () => {
    for (const args of [
      ['inbox', 'claim'],
      ['inbox', 'done', 'x'],
      ['inbox', 'bogus'],
      ['inbox', 'claim', '1', '2'],
    ]) {
      const result = await runCrew(args, { CREW_SEAT: 'a@t' });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('usage: crew inbox');
    }
  });
});

const reply = (outcome: string) =>
  new Map([['POST /teams/up', { body: { team: 't', seats: [{ seat: 'a@t', state: 'idle', cwd: '/wa', outcome }] } }]]);

describe('crew up, down, ps', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crew-cli-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('up prints each seat and exits non-zero with the folder to trust when one is blocked', async () => {
    writeFileSync(join(dir, 'a.md'), 'guide');
    writeFileSync(
      join(dir, 'team.yaml'),
      'team: t\nseats:\n  - name: a\n    cwd: ./wa\n    guidance: a.md\n  - name: b\n    cwd: ./wb\n    guidance: a.md\n',
    );
    const socket = join(dir, 'fake.sock');
    const seen: Array<string> = [];
    const server = serve(
      socket,
      seen,
      new Map([
        [
          'POST /teams/up',
          {
            body: {
              team: 't',
              seats: [
                { seat: 'a@t', state: 'idle', cwd: join(dir, 'wa'), outcome: 'fresh' },
                { seat: 'b@t', state: 'blocked', cwd: join(dir, 'wb'), outcome: 'resumed' },
              ],
            },
          },
        ],
      ]),
    );
    try {
      const result = await runCrew(['up', join(dir, 'team.yaml')], { CREW_SOCKET: socket });
      expect(result.stdout).toBe('a@t idle fresh\nb@t blocked resumed\n');
      expect(result.stderr).toContain(`trust the folder ${join(dir, 'wb')}`);
      expect(result.code).not.toBe(0);
      expect(seen).toHaveLength(1);
    } finally {
      await server.stop(true);
    }
  });

  it('up says so when every seat is already running, and notes a failed resume', async () => {
    writeFileSync(join(dir, 'a.md'), 'guide');
    writeFileSync(join(dir, 'team.yaml'), 'team: t\nseats:\n  - name: a\n    cwd: ./wa\n    guidance: a.md\n');
    const socket = join(dir, 'fake.sock');
    for (const [outcome, out, err] of [
      ['running', 'team t is already running; nothing changed\n', ''],
      [
        'fresh_after_failed_resume',
        'a@t idle fresh_after_failed_resume\n',
        'crew: a@t could not resume; started fresh\n',
      ],
    ] as const) {
      const server = serve(socket, [], reply(outcome));
      try {
        const result = await runCrew(['up', join(dir, 'team.yaml')], { CREW_SOCKET: socket });
        expect(result.stdout).toBe(out);
        expect(result.stderr).toBe(err);
        expect(result.code).toBe(0);
      } finally {
        await server.stop(true);
      }
    }
  });

  it('up with a bad spec prints the message and does not call the daemon', async () => {
    const socket = join(dir, 'fake.sock');
    const seen: Array<string> = [];
    const server = serve(socket, seen, new Map());
    try {
      const result = await runCrew(['up', join(dir, 'missing.yaml')], { CREW_SOCKET: socket });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/cannot read team spec/);
      expect(seen).toEqual([]);
    } finally {
      await server.stop(true);
    }
  });

  it('up with --cwd and --team sends the overridden team and cwd, the same each time', async () => {
    writeFileSync(join(dir, 'a.md'), 'guide');
    writeFileSync(
      join(dir, 'team.yaml'),
      'team: t\nseats:\n  - name: a\n    cwd: ./wa\n    guidance: a.md\n  - name: b\n    cwd: ./wb\n    guidance: a.md\n',
    );
    const socket = join(dir, 'fake.sock');
    const seen: Array<string> = [];
    const server = serve(socket, seen, reply('fresh'));
    try {
      const env = { CREW_SOCKET: socket };
      await runCrew(['up', '--cwd', dir, join(dir, 'team.yaml'), '--team', 'foo'], env);
      await runCrew(['up', join(dir, 'team.yaml'), '--cwd', dir, '--team', 'foo'], env);
      expect(seen).toHaveLength(2);
      expect(seen[1]).toBe(seen[0]);
      const body = Schema.decodeUnknownSync(
        Schema.Struct({ team: Schema.String, seats: Schema.Array(Schema.Struct({ cwd: Schema.String })) }),
      )(JSON.parse((seen[0] ?? '').slice('POST /teams/up '.length)));
      expect(body.team).toBe('foo');
      expect(body.seats.map((seat) => seat.cwd)).toEqual([dir, dir]);
    } finally {
      await server.stop(true);
    }
  });

  it('up with bad flags prints usage and exits 2', async () => {
    for (const args of [['up', 'x.yaml', '--team'], ['up', 'x.yaml', '--bogus'], ['up', '--cwd', 'd'], ['up']]) {
      const result = await runCrew(args, {});
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('usage: crew up <spec> [--cwd <folder>] [--team <name>]');
    }
  });

  it('down prints the stopped seats', async () => {
    const socket = join(dir, 'fake.sock');
    const seen: Array<string> = [];
    const server = serve(socket, seen, new Map([['POST /teams/down', { body: { team: 't', seats: ['a@t', 'b@t'] } }]]));
    try {
      const result = await runCrew(['down', 't'], { CREW_SOCKET: socket });
      expect(result.stdout).toBe('stopped a@t\nstopped b@t\n');
      expect(result.code).toBe(0);
      expect(seen).toEqual(['POST /teams/down {"team":"t"}']);
    } finally {
      await server.stop(true);
    }
  });

  it('ps prints seats grouped by team with message counts', async () => {
    const socket = join(dir, 'fake.sock');
    const inbox = { queued: 1, delivered: 2, claimed: 3, done: 4 };
    const server = serve(
      socket,
      [],
      new Map([
        [
          'GET /seats',
          {
            body: {
              teams: [
                { team: 't', seats: [{ seat: 'a@t', state: 'idle', inbox }] },
                { team: null, seats: [{ seat: 'x', state: 'dead', inbox }] },
              ],
            },
          },
        ],
      ]),
    );
    try {
      const result = await runCrew(['ps'], { CREW_SOCKET: socket });
      expect(result.stdout).toBe(
        't\n  a@t idle queued=1 delivered=2 claimed=3 done=4\n(no team)\n  x dead queued=1 delivered=2 claimed=3 done=4\n',
      );
      expect(result.code).toBe(0);
    } finally {
      await server.stop(true);
    }
  });

  it('ps --seat prints the stored guidance', async () => {
    const socket = join(dir, 'fake.sock');
    const seen: Array<string> = [];
    const server = serve(
      socket,
      seen,
      new Map([['GET /seats/a%40t', { body: { seat: 'a@t', guidance: 'be kind\nand brief', transcript_path: null } }]]),
    );
    try {
      const result = await runCrew(['ps', '--seat', 'a@t'], { CREW_SOCKET: socket });
      expect(result.stdout).toBe('be kind\nand brief\n');
      expect(result.code).toBe(0);
      expect(seen).toEqual(['GET /seats/a%40t']);
    } finally {
      await server.stop(true);
    }
  });

  it('ps --seat prints an error and exits 1 for an unknown seat', async () => {
    const socket = join(dir, 'fake.sock');
    const server = serve(
      socket,
      [],
      new Map([['GET /seats/nope', { status: 404, body: { _tag: 'SeatNotFound', seat: 'nope' } }]]),
    );
    try {
      const result = await runCrew(['ps', '--seat', 'nope'], { CREW_SOCKET: socket });
      expect(result.stderr).toBe('crew: unknown seat nope\n');
      expect(result.stdout).toBe('');
      expect(result.code).toBe(1);
    } finally {
      await server.stop(true);
    }
  });

  it('attach runs hc with HC_SESSION and returns its exit code', async () => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const hc = join(bin, 'hc');
    writeFileSync(hc, '#!/bin/sh\necho "$HC_SESSION $@"\nexit 7\n');
    chmodSync(hc, 0o755);
    const result = await runCrew(['attach', 'a@t'], { PATH: `${bin}:${process.env['PATH'] ?? ''}` });
    expect(result.stdout).toBe('crew attach a.t\n');
    expect(result.code).toBe(7);
  });

  it('prints every command in usage', async () => {
    const result = await runCrew([], {});
    for (const word of ['send', 'inbox', 'up', 'down', 'ps', 'attach', 'ui', 'daemon']) {
      expect(result.stderr).toContain(`crew ${word}`);
    }
  });
});

describe('crew ui', () => {
  it('prints usage and exits 2 given any argument', async () => {
    const result = await runCrew(['ui', 'extra'], {});
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('usage: crew ui');
  });
});
