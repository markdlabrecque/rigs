import { describe, expect, it } from '@effect/vitest';

import { buildGuidance } from './guidance.ts';

describe('buildGuidance', () => {
  it('gives the address, teammates, rig usage, then the role text', () => {
    const text = buildGuidance({
      address: 'dev@t',
      teammates: ['qa@t', 'ops@t'],
      rigPath: '/bin/rig',
      roleText: 'Write code.',
    });
    expect(text).toContain('dev@t');
    expect(text).toContain('qa@t, ops@t');
    expect(text).toContain('/bin/rig send');
    expect(text).toContain('/bin/rig inbox claim <id>');
    expect(text).toContain('/bin/rig inbox done <id>');
    expect(text).toContain('Claim every message you receive');
    expect(text).toContain('A message can arrive more than once; ignore an id you have already handled.');
    expect(text).toContain('`user` is the person watching. Mail from `user` comes from them; answer it in your reply.');
    expect(text).toContain('/bin/rig send user <message>');
    expect(text).not.toContain('do not `rig send` to `user`');
    expect(text.endsWith('Write code.')).toBe(true);
  });

  it('says so when there are no teammates', () => {
    expect(buildGuidance({ address: 'a@t', teammates: [], rigPath: '/r', roleText: 'x' })).toContain('no teammates');
  });
});
