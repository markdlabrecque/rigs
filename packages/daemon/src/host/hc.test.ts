import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@effect/vitest';
import { Effect, Schema, Stream } from 'effect';

import { hcSocketPath, makeHcHost, toSeatEvent } from './hc.ts';
import type { Json } from './hc-rpc.ts';
import { buildLaunchArgv } from './launch.ts';

const RequestSchema = Schema.Struct({
  id: Schema.Number,
  method: Schema.String,
  params: Schema.Record(Schema.String, Schema.Json),
});
type Request = typeof RequestSchema.Type;

const parseRequest = (line: string): Request => Schema.decodeUnknownSync(Schema.fromJsonString(RequestSchema))(line);

/** A JSON-RPC server on a Unix socket that records requests and answers from `replies`. */
const startFake = (dir: string, replies: Record<string, Json>, pushed: ReadonlyArray<Json> = []) => {
  const path = join(dir, 'fake.sock');
  const requests: Array<Request> = [];
  const listener = Bun.listen<{ buffer: string }>({
    unix: path,
    socket: {
      open: (socket) => {
        socket.data = { buffer: '' };
      },
      data: (socket, chunk) => {
        socket.data.buffer += chunk.toString();
        const lines = socket.data.buffer.split('\n');
        socket.data.buffer = lines.pop() ?? '';
        for (const line of lines) {
          const request = parseRequest(line);
          requests.push(request);
          socket.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: replies[request.method] ?? {} })}\n`,
          );
          if (request.method === 'events.subscribe') {
            for (const params of pushed) {
              socket.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'event', params })}\n`);
            }
            socket.end();
          }
        }
      },
    },
  });
  return { path, requests, stop: () => listener.stop(true) };
};

const status = (state: string) => ({ terminal: 't1', type: 'status', data: { status: { state } } });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rigs-hc-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const env = { CLAUDE_CONFIG_DIR: '/x', CLAUDECODE: '1', HOME: '/home/a', RIGS_CLAUDE: '/bin/router' };

describe('HcTerminalHost', () => {
  it.effect('says hello, launches with labels and no parent notes, and types without a condition', () =>
    Effect.gen(function* () {
      const fake = startFake(dir, { 'terminal.get': { state: 'live', turn: 3, pid: 42, status: { state: 'idle' } } });
      yield* Effect.addFinalizer(() => Effect.sync(fake.stop));
      const host = yield* makeHcHost({ socketPath: fake.path, settingsFile: '/s.json', env });
      yield* host.launch({ seat: 'dev', cwd: '/work' });
      yield* host.send('dev', 'You have new messages.');
      const seatStatus = yield* host.status('dev');
      yield* host.kill('dev');

      expect(fake.requests.map((r) => r.method)).toEqual([
        'hello',
        'terminal.run',
        'terminal.send',
        'terminal.get',
        'terminal.kill',
      ]);
      expect(fake.requests[0]?.params).toEqual({ generation: 1 });
      const run = fake.requests[1]?.params;
      expect(run).toMatchObject({
        cwd: '/work',
        name: 'dev',
        labels: { 'rigs-seat': 'dev' },
        no_parent: true,
        no_notify: true,
      });
      expect(run?.['argv']).toEqual(buildLaunchArgv({ seat: 'dev', settingsFile: '/s.json', env }));
      expect(fake.requests[2]?.params).toEqual({ terminal: 'dev', text: 'You have new messages.' });
      expect(fake.requests[2]?.params).not.toHaveProperty('if');
      expect(seatStatus).toEqual({ live: true, turn: 3, status: 'idle', pid: 42 });
    }).pipe(Effect.scoped),
  );

  it.effect('subscribes by label and decodes events, dropping the done and idle that repeat a turn end', () =>
    Effect.gen(function* () {
      const fake = startFake(dir, {}, [
        status('idle'),
        status('working'),
        { terminal: 't1', type: 'turn', data: { turn: 1 } },
        status('blocked'),
        status('working'),
        status('done'),
        status('done'),
        status('idle'),
        { terminal: 't1', type: 'finished', data: { exit_code: null, signal: 9 } },
      ]);
      yield* Effect.addFinalizer(() => Effect.sync(fake.stop));
      const host = yield* makeHcHost({ socketPath: fake.path, settingsFile: '/s.json', env });
      const events = yield* host.events('dev').pipe(Stream.runCollect);

      expect(events.map((e) => e._tag)).toEqual([
        'TurnEnded',
        'TurnStarted',
        'Blocked',
        'TurnStarted',
        'TurnEnded',
        'Finished',
      ]);
      const subscribe = fake.requests.find((r) => r.method === 'events.subscribe');
      expect(subscribe?.params).toEqual({ labels: { 'rigs-seat': 'dev' } });
    }).pipe(Effect.scoped),
  );

  it.effect('ends the turn when Esc takes a seat from working to idle', () =>
    Effect.gen(function* () {
      const fake = startFake(dir, {}, [status('working'), status('idle')]);
      yield* Effect.addFinalizer(() => Effect.sync(fake.stop));
      const host = yield* makeHcHost({ socketPath: fake.path, settingsFile: '/s.json', env });
      const events = yield* host.events('dev').pipe(Stream.runCollect);
      expect(events.map((e) => e._tag)).toEqual(['TurnStarted', 'TurnEnded']);
    }).pipe(Effect.scoped),
  );

  it.effect('ends the turn once when done is followed by idle', () =>
    Effect.gen(function* () {
      const fake = startFake(dir, {}, [status('working'), status('done'), status('idle')]);
      yield* Effect.addFinalizer(() => Effect.sync(fake.stop));
      const host = yield* makeHcHost({ socketPath: fake.path, settingsFile: '/s.json', env });
      const events = yield* host.events('dev').pipe(Stream.runCollect);
      expect(events.map((e) => e._tag)).toEqual(['TurnStarted', 'TurnEnded']);
    }).pipe(Effect.scoped),
  );

  it.effect('fails with the host error kind', () =>
    Effect.gen(function* () {
      const path = join(dir, 'err.sock');
      const listener = Bun.listen<undefined>({
        unix: path,
        socket: {
          data: (socket, chunk) => {
            const request = parseRequest(chunk.toString());
            const error =
              request.method === 'hello' ? undefined : { code: -32_000, message: 'blocked', data: { kind: 'blocked' } };
            socket.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: request.id, ...(error ? { error } : { result: {} }) })}\n`,
            );
          },
        },
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => listener.stop(true)));
      const host = yield* makeHcHost({ socketPath: path, settingsFile: '/s.json', env });
      const failure = yield* host.send('dev', 'hi').pipe(Effect.flip);
      expect(failure.kind).toBe('blocked');
    }).pipe(Effect.scoped),
  );
});

describe('toSeatEvent', () => {
  it('ends a turn on done and on idle', () => {
    expect(toSeatEvent(status('done'))?._tag).toBe('TurnEnded');
    expect(toSeatEvent(status('idle'))?._tag).toBe('TurnEnded');
  });

  it('ignores statuses and event types with no news', () => {
    expect(toSeatEvent(status('error'))).toBeUndefined();
    expect(toSeatEvent({ type: 'title', data: {} })).toBeUndefined();
    expect(toSeatEvent('nonsense')).toBeUndefined();
  });
});

describe('buildLaunchArgv', () => {
  it('removes every CLAUDE* variable and keeps the rest', () => {
    const argv = buildLaunchArgv({ seat: 'dev', settingsFile: '/s.json', env });
    expect(argv).toEqual([
      'env',
      '-u',
      'CLAUDECODE',
      '-u',
      'CLAUDE_CONFIG_DIR',
      'RIGS_SEAT=dev',
      '/bin/router',
      '--settings',
      '/s.json',
    ]);
    expect(argv).not.toContain('HOME');
  });

  it('defaults the launcher to claude', () => {
    expect(buildLaunchArgv({ seat: 'a', settingsFile: 's', env: {} })).toEqual([
      'env',
      'RIGS_SEAT=a',
      'claude',
      '--settings',
      's',
    ]);
  });
});

describe('hcSocketPath', () => {
  it('uses the runtime dir and session', () => {
    expect(hcSocketPath({ XDG_RUNTIME_DIR: '/run/u', HC_SESSION: 'rigs' })).toBe('/run/u/herdr-core/rigs.sock');
  });
});
