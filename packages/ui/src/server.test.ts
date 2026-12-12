import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { InboxMessageRequest } from '@crew/api/schemas';
import { Schema } from 'effect';
import { resolveUiPort, serveUi } from './server.ts';

describe('resolveUiPort', () => {
  it('defaults to 7420', () => {
    expect(resolveUiPort({})).toBe(7420);
  });
  it('reads CREW_UI_PORT', () => {
    expect(resolveUiPort({ CREW_UI_PORT: '8123' })).toBe(8123);
  });
  it('ignores a bad value', () => {
    expect(resolveUiPort({ CREW_UI_PORT: 'abc' })).toBe(7420);
    expect(resolveUiPort({ CREW_UI_PORT: '99999' })).toBe(7420);
  });
});

describe('serveUi', () => {
  it('listens on 127.0.0.1 and returns a JSON error when the daemon is down', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-ui-'));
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
  const dir = mkdtempSync(join(tmpdir(), 'crew-ui-'));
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

  it('passes a seat name with an encoded percent sign to the daemon once decoded', async () => {
    await withServer(async ({ port, seen }) => {
      const res = await post(
        `http://127.0.0.1:${port}/api/seats/a%2541%40t/messages`,
        JSON.stringify({ body: 'hello' }),
      );
      expect(res.status).toBe(200);
      expect(seen).toEqual([{ from: 'user', to: 'a%41@t', body: 'hello' }]);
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

const withInbox = async (
  run: (ctx: { base: string; port: number; calls: Array<string> }) => Promise<void>,
  states: Record<number, string> = { 7: 'delivered' },
) => {
  const dir = mkdtempSync(join(tmpdir(), 'crew-ui-'));
  const socket = join(dir, 'daemon.sock');
  const calls: Array<string> = [];
  const state = { ...states };
  const daemon = Bun.serve({
    unix: socket,
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      if (request.method === 'GET' && path === '/inbox') {
        calls.push(`list ${new URL(request.url).searchParams.get('seat')}`);
        return Response.json({ messages: [{ id: 7, sender: 'a@t', body: 'hi', state: 'delivered' }] });
      }
      const payload = Schema.decodeUnknownSync(InboxMessageRequest)(await request.json());
      const current = state[payload.id];
      if (current === undefined) {
        return Response.json({ _tag: 'InboxMessageNotFound', seat: payload.seat, id: payload.id }, { status: 404 });
      }
      calls.push(`${path} ${payload.seat} ${payload.id}`);
      const next = path === '/inbox/claim' ? 'claimed' : 'done';
      state[payload.id] = next;
      return Response.json({ id: payload.id, state: next });
    },
  });
  const server = serveUi({ socket, port: 0 });
  try {
    await run({ base: `http://127.0.0.1:${server.port}`, port: server.port ?? 0, calls });
  } finally {
    await server.stop(true);
    await daemon.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
};

describe('user mail routes', () => {
  it('lists the mail to user', async () => {
    await withInbox(async ({ base, calls }) => {
      const res = await fetch(`${base}/api/user/messages`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ messages: [{ id: 7, sender: 'a@t', body: 'hi', state: 'delivered' }] });
      expect(calls).toEqual(['list user']);
    });
  });

  it('returns 502 listing when the daemon is down', async () => {
    await withServer(async ({ port }) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/user/messages`);
      expect(res.status).toBe(502);
    }, 'missing.sock');
  });

  it('claims then marks done', async () => {
    await withInbox(async ({ base, calls }) => {
      const res = await post(`${base}/api/user/messages/7/done`, '{}');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: 7, state: 'done' });
      expect(calls).toEqual(['/inbox/claim user 7', '/inbox/done user 7']);
    });
  });

  it('returns 404 for an unknown id', async () => {
    await withInbox(async ({ base }) => {
      const res = await post(`${base}/api/user/messages/99/done`, '{}');
      expect(res.status).toBe(404);
    });
  });

  it('refuses a bad id with 400 and another origin with 403', async () => {
    await withInbox(async ({ base, calls }) => {
      expect((await post(`${base}/api/user/messages/abc/done`, '{}')).status).toBe(400);
      expect((await post(`${base}/api/user/messages/7/done`, '{}', { origin: 'http://evil.example' })).status).toBe(
        403,
      );
      expect(calls).toEqual([]);
    });
  });
});
