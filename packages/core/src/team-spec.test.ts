import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';

import { loadTeamSpec } from './team-spec.ts';

const setup = (yaml: string, guidance = true): string => {
  const dir = mkdtempSync(join(tmpdir(), 'team-spec-'));
  mkdirSync(join(dir, 'guidance'));
  if (guidance) {
    writeFileSync(join(dir, 'guidance', 'lead.md'), 'lead');
  }
  const file = join(dir, 'team.yaml');
  writeFileSync(file, yaml);
  return file;
};

const valid = `
team: demo
account: work
seats:
  - name: lead
    cwd: ./repo
    guidance: guidance/lead.md
  - name: dev
    cwd: /abs/repo
    guidance: guidance/lead.md
    account: personal
`;

const failure = (file: string) => Effect.runPromise(Effect.flip(loadTeamSpec(file)));

describe('loadTeamSpec', () => {
  it('decodes a valid spec and resolves relative paths', async () => {
    const file = setup(valid);
    const dir = file.slice(0, -'/team.yaml'.length);
    const spec = await Effect.runPromise(loadTeamSpec(file));
    expect(spec.team).toBe('demo');
    expect(spec.seats[0]?.cwd).toBe(join(dir, 'repo'));
    expect(spec.seats[0]?.guidance).toBe(join(dir, 'guidance', 'lead.md'));
    expect(spec.seats[1]?.cwd).toBe('/abs/repo');
    expect(spec.seats[1]?.account).toBe('personal');
  });

  it('rejects a seat without a name', async () => {
    const err = await failure(setup('team: t\nseats:\n  - cwd: .\n    guidance: guidance/lead.md\n'));
    expect(err._tag).toBe('TeamSpecError');
    expect(err.message).toContain('name');
  });

  it('rejects an unknown account', async () => {
    const err = await failure(setup(valid.replace('work', 'weekend')));
    expect(err.message).toContain('account');
  });

  it('rejects a missing guidance file', async () => {
    const err = await failure(setup(valid, false));
    expect(err.message).toContain('guidance file not found');
    expect(err.message).toContain('lead.md');
  });

  it('rejects names hc cannot take', async () => {
    for (const bad of ['de@mo', 'de.mo', 'Demo', '-demo']) {
      expect((await failure(setup(valid.replace('demo', bad)))).message).toContain('a-z 0-9');
    }
    expect((await failure(setup(valid.replace('name: dev', 'name: d.v')))).message).toContain('a-z 0-9');
  });

  it('rejects a seat address longer than 32 characters', async () => {
    const long = 'x'.repeat(30);
    const err = await failure(setup(valid.replace('name: dev', `name: ${long}`)));
    expect(err.message).toContain('longer than 32');
  });

  it('rejects duplicate seat names', async () => {
    expect((await failure(setup(valid.replace('name: dev', 'name: lead')))).message).toContain('unique');
  });

  it('--team replaces the spec team', async () => {
    const spec = await Effect.runPromise(loadTeamSpec(setup(valid), { team: 'foo' }));
    expect(spec.team).toBe('foo');
    expect(spec.seats).toHaveLength(2);
  });

  it('--cwd sets every seat cwd, absolute or relative to the current folder', async () => {
    const file = setup(valid);
    const abs = await Effect.runPromise(loadTeamSpec(file, { cwd: '/some/where' }));
    expect(abs.seats.map((seat) => seat.cwd)).toEqual(['/some/where', '/some/where']);
    const rel = await Effect.runPromise(loadTeamSpec(file, { cwd: 'sub/dir' }));
    expect(rel.seats.map((seat) => seat.cwd)).toEqual([join(process.cwd(), 'sub/dir'), join(process.cwd(), 'sub/dir')]);
  });

  it('applies both overrides together', async () => {
    const spec = await Effect.runPromise(loadTeamSpec(setup(valid), { cwd: '/w', team: 'foo' }));
    expect(spec.team).toBe('foo');
    expect(spec.seats.every((seat) => seat.cwd === '/w')).toBe(true);
  });

  it('rejects an invalid team override', async () => {
    const file = setup(valid);
    const bad = await Effect.runPromise(Effect.flip(loadTeamSpec(file, { team: 'Bad.Team' })));
    expect(bad.message).toContain('a-z 0-9');
    const long = await Effect.runPromise(Effect.flip(loadTeamSpec(file, { team: 'x'.repeat(30) })));
    expect(long.message).toContain('longer than 32');
  });

  it('reports YAML parse errors', async () => {
    const err = await failure(setup('team: [unclosed'));
    expect(err.message).toContain('invalid YAML');
  });
});
