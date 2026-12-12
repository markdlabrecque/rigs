import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@effect/vitest';
import { migrateStateDir } from './daemon.ts';

describe('migrateStateDir', () => {
  let xdg = '';
  beforeEach(() => {
    xdg = mkdtempSync(join(tmpdir(), 'crew-migrate-'));
  });
  afterEach(() => {
    rmSync(xdg, { recursive: true, force: true });
  });

  const seedOld = () => {
    mkdirSync(join(xdg, 'rigs'));
    for (const name of ['rigs.db', 'rigs.db-wal', 'rigs.db-shm', 'daemon.log']) {
      writeFileSync(join(xdg, 'rigs', name), name);
    }
  };

  it('moves the folder and renames the database files', () => {
    seedOld();
    const moved = migrateStateDir({ XDG_STATE_HOME: xdg });
    expect(moved).toEqual({ from: join(xdg, 'rigs'), to: join(xdg, 'crew') });
    expect(existsSync(join(xdg, 'rigs'))).toBe(false);
    for (const name of ['crew.db', 'crew.db-wal', 'crew.db-shm', 'daemon.log']) {
      expect(existsSync(join(xdg, 'crew', name))).toBe(true);
    }
    expect(existsSync(join(xdg, 'crew', 'rigs.db'))).toBe(false);
  });

  it('moves nothing when crew already exists', () => {
    seedOld();
    mkdirSync(join(xdg, 'crew'));
    expect(migrateStateDir({ XDG_STATE_HOME: xdg })).toBeUndefined();
    expect(existsSync(join(xdg, 'rigs', 'rigs.db'))).toBe(true);
  });

  it('moves nothing when CREW_STATE_DIR is set', () => {
    seedOld();
    expect(migrateStateDir({ XDG_STATE_HOME: xdg, CREW_STATE_DIR: join(xdg, 'x') })).toBeUndefined();
    expect(existsSync(join(xdg, 'rigs', 'rigs.db'))).toBe(true);
    expect(existsSync(join(xdg, 'crew'))).toBe(false);
  });

  it('does nothing when there is no old folder', () => {
    expect(migrateStateDir({ XDG_STATE_HOME: xdg })).toBeUndefined();
    expect(existsSync(join(xdg, 'crew'))).toBe(false);
  });
});
