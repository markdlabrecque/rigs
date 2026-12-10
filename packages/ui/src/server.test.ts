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
