import { describe, expect, it } from '@effect/vitest';
import { seatNotice, sendNote } from './notice.ts';

describe('seatNotice', () => {
  it('tells how to answer a blocked seat', () => {
    expect(seatNotice('team-a-1', 'blocked')).toBe(
      'Waiting on a prompt in its terminal. Answer it with `crew attach team-a-1` (Ctrl+\\ to detach).',
    );
  });
  it('tells how to bring back a dead seat', () => {
    expect(seatNotice('team-a-1', 'dead')).toBe(
      "Not running. Bring it back with `crew up <spec>`, using the team's spec file.",
    );
  });
  it('is empty for busy, idle and waking', () => {
    expect(seatNotice('s', 'busy')).toBeUndefined();
    expect(seatNotice('s', 'idle')).toBeUndefined();
    expect(seatNotice('s', 'waking')).toBeUndefined();
  });
});

describe('sendNote', () => {
  it('says a blocked seat will wait', () => {
    expect(sendNote('blocked')).toBe('This seat is blocked: the message will wait until it is unblocked.');
  });
  it('says a dead seat will wait', () => {
    expect(sendNote('dead')).toBe('This seat is dead: the message will wait until it is brought back.');
  });
  it('is empty for busy, idle and waking', () => {
    expect(sendNote('busy')).toBeUndefined();
    expect(sendNote('idle')).toBeUndefined();
    expect(sendNote('waking')).toBeUndefined();
  });
});
