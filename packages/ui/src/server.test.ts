import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { resolveUiPort, serveUi } from './server.ts';

describe('resolveUiPort', () => {
  it('defaults to 7420', () => {
    expect(resolveUiPort({})).toBe(7420);
  });
  it('reads RIGS_UI_PORT', () => {
    expect(resolveUiPort({ RIGS_UI_PORT: '8123' })).toBe(8123);
  });
  it('ignores a bad value', () => {
    expect(resolveUiPort({ RIGS_UI_PORT: 'abc' })).toBe(7420);
    expect(resolveUiPort({ RIGS_UI_PORT: '99999' })).toBe(7420);
  });
});

describe('serveUi', () => {
  it('listens on 127.0.0.1 and returns a JSON error when the daemon is down', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rig-ui-'));
    const server = serveUi({ socket: join(dir, 'missing.sock'), port: 0 });
    try {
      expect(server.hostname).toBe('127.0.0.1');
      const res = await fetch(`http://127.0.0.1:${server.port}/api/seats`);
      expect(res.status).toBe(502);
      expect(await res.json()).toHaveProperty('error');
      const page = await fetch(`http://127.0.0.1:${server.port}/`);
      expect(page.status).toBe(200);
    } finally {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const withServer = async (
  run: (ctx: { url: string; port: number; seen: Array<unknown> }) => Promise<void>,
  socketName = 'daemon.sock',
) => {
  const dir = mkdtempSync(join(tmpdir(), 'rig-ui-'));
  const seen: Array<unknown> = [];
  const socket = join(dir, socketName);
  const daemon =
    socketName === 'daemon.sock'
      ? Bun.serve({
          unix: socket,
          fetch: async (request) => {
            seen.push(await request.json());
            return Response.json({ id: 'm1', state: 'queued' });
          },
        })
      : undefined;
  const server = serveUi({ socket, port: 0 });
  try {
    await run({ url: `http://127.0.0.1:${server.port}/api/seats/a%40t/messages`, port: server.port ?? 0, seen });
  } finally {
    await server.stop(true);
    await daemon?.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
};
const post = (url: string, body: string, headers: Record<string, string> = {}) =>
  fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });

describe('POST /api/seats/:seat/messages', () => {
  it('relays the body to the daemon as user', async () => {
    await withServer(async ({ url, seen }) => {
      const res = await post(url, JSON.stringify({ body: 'hello' }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: 'm1', state: 'queued' });
      expect(seen).toEqual([{ from: 'user', to: 'a@t', body: 'hello' }]);
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    });
  });

  it('accepts a content type with parameters and a matching origin', async () => {
    await withServer(async ({ url, port, seen }) => {
      const res = await post(url, JSON.stringify({ body: 'hi' }), {
        'content-type': 'application/json; charset=utf-8',
        origin: `http://127.0.0.1:${port}`,
      });
      expect(res.status).toBe(200);
      expect(seen).toHaveLength(1);
    });
  });

  it('refuses a content type other than JSON with 415', async () => {
    await withServer(async ({ url, seen }) => {
      const res = await post(url, JSON.stringify({ body: 'hi' }), { 'content-type': 'text/plain' });
      expect(res.status).toBe(415);
      expect(await res.json()).toHaveProperty('error');
      expect(seen).toEqual([]);
    });
  });

  it('refuses another origin with 403', async () => {
    await withServer(async ({ url, seen }) => {
      const res = await post(url, JSON.stringify({ body: 'hi' }), { origin: 'http://evil.example' });
      expect(res.status).toBe(403);
      expect(await res.json()).toHaveProperty('error');
      expect(seen).toEqual([]);
    });
  });

  it('refuses a bad body with 400', async () => {
    await withServer(async ({ url, seen }) => {
      for (const bad of ['not json', '{}', JSON.stringify({ body: '' }), JSON.stringify({ body: '  \n ' })]) {
        const res = await post(url, bad);
        expect(res.status).toBe(400);
        expect(await res.json()).toHaveProperty('error');
      }
      expect(seen).toEqual([]);
    });
  });

  it('returns 502 when the daemon is down', async () => {
    await withServer(async ({ url }) => {
      const res = await post(url, JSON.stringify({ body: 'hi' }));
      expect(res.status).toBe(502);
      expect(await res.json()).toHaveProperty('error');
    }, 'missing.sock');
  });
});
