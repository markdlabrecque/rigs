import { describe, expect, it } from '@effect/vitest';
import { Schema } from 'effect';

import {
  HookInput,
  InboxListResponse,
  InboxMessageRequest,
  InboxWrongState,
  PostToolUseReply,
  resolveHcSession,
  resolveSocketPath,
  resolveStateDir,
  SessionStartInput,
  SessionStartReply,
  StopInput,
  StopReply,
  UserPromptSubmitInput,
  UserPromptSubmitReply,
} from './schemas.ts';

const base = { session_id: 's1', transcript_path: '/t.jsonl', cwd: '/w', prompt_id: 'p1' };

describe('resolveHcSession', () => {
  it('uses HC_SESSION, else crew', () => {
    expect(resolveHcSession({ HC_SESSION: 'x' })).toBe('x');
    expect(resolveHcSession({})).toBe('crew');
  });
});

describe('resolveSocketPath and resolveStateDir', () => {
  it('names the socket crew.sock and the state folder crew', () => {
    expect(resolveSocketPath({ CREW_SOCKET: '/s' })).toBe('/s');
    expect(resolveSocketPath({}).endsWith('/crew.sock')).toBe(true);
    expect(resolveStateDir({ XDG_STATE_HOME: '/x' })).toBe('/x/crew');
    expect(resolveStateDir({ CREW_STATE_DIR: '/d' })).toBe('/d');
  });
});

describe('hook inputs', () => {
  it('decodes UserPromptSubmit, ignoring extra fields', () => {
    const input = { ...base, hook_event_name: 'UserPromptSubmit', prompt: 'hi', permission_mode: 'default' };
    expect(Schema.decodeUnknownSync(UserPromptSubmitInput)(input).prompt_id).toBe('p1');
  });

  it('decodes PostToolUse through the union', () => {
    const input = { ...base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {}, tool_response: 'ok' };
    expect(Schema.decodeUnknownSync(HookInput)(input).hook_event_name).toBe('PostToolUse');
  });

  it('decodes SessionStart without prompt_id', () => {
    const { prompt_id: _omit, ...rest } = base;
    const input = { ...rest, hook_event_name: 'SessionStart', source: 'clear', model: 'x' };
    expect(Schema.decodeUnknownSync(SessionStartInput)(input).source).toBe('clear');
  });

  it('decodes Stop with stop_hook_active', () => {
    const input = { ...base, hook_event_name: 'Stop', stop_hook_active: true };
    expect(Schema.decodeUnknownSync(StopInput)(input).stop_hook_active).toBe(true);
  });

  it('rejects a missing prompt_id with a message naming the field', () => {
    const { prompt_id: _omit, ...rest } = base;
    const input = { ...rest, hook_event_name: 'Stop', stop_hook_active: false };
    expect(() => Schema.decodeUnknownSync(StopInput)(input)).toThrow(/prompt_id/);
  });

  it('rejects a wrong type', () => {
    const input = { ...base, hook_event_name: 'Stop', stop_hook_active: 'yes' };
    expect(() => Schema.decodeUnknownSync(StopInput)(input)).toThrow(/stop_hook_active/);
  });

  it('rejects an unknown event', () => {
    expect(() => Schema.decodeUnknownSync(HookInput)({ ...base, hook_event_name: 'Nope' })).toThrow(/hook_event_name/);
  });
});

describe('hook replies', () => {
  const block = { decision: 'block', reason: 'x' };
  const extra = { surprise: true };

  const describeReply = <S extends Schema.Codec<unknown, unknown>>(name: string, schema: S, valid: unknown) => {
    describe(name, () => {
      const decode = Schema.decodeUnknownSync(schema);
      const encode = Schema.encodeUnknownSync(schema);

      it('accepts {} and its own valid shape', () => {
        expect(decode({})).toEqual({});
        expect(decode(valid)).toEqual(valid);
        expect(encode({})).toEqual({});
        expect(encode(valid)).toEqual(valid);
      });

      it('rejects an unknown key', () => {
        expect(() => decode(extra)).toThrow(/surprise/);
        expect(() => encode(extra)).toThrow(/surprise/);
        expect(() => decode({ ...Object(valid), ...extra })).toThrow(/surprise/);
      });
    });
  };

  const promptReply = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'x' } };
  const toolReply = { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'x' } };
  describeReply('UserPromptSubmitReply', UserPromptSubmitReply, promptReply);
  describeReply('PostToolUseReply', PostToolUseReply, toolReply);
  it('SessionStartReply accepts {} and rejects unknown keys', () => {
    expect(Schema.decodeUnknownSync(SessionStartReply)({})).toEqual({});
    expect(() => Schema.decodeUnknownSync(SessionStartReply)({ surprise: 1 })).toThrow(/surprise/);
  });
  describeReply('StopReply', StopReply, block);

  // Claude Code reads `decision: "block"` on UserPromptSubmit as "erase the prompt", so it must never reach the wire.
  it('rejects a Stop-style block on UserPromptSubmit and PostToolUse replies', () => {
    for (const schema of [UserPromptSubmitReply, PostToolUseReply]) {
      expect(() => Schema.decodeUnknownSync(schema)(block)).toThrow(/decision/);
      expect(() => Schema.encodeUnknownSync(schema)(block)).toThrow(/decision/);
    }
  });

  it('rejects a reply tagged for another hook event', () => {
    expect(() => Schema.encodeUnknownSync(UserPromptSubmitReply)(toolReply)).toThrow(/hookEventName/);
  });
});

describe('inbox schemas', () => {
  it('decodes a claim request and rejects a non-numeric id', () => {
    expect(Schema.decodeUnknownSync(InboxMessageRequest)({ seat: 'a', id: 3 })).toEqual({ seat: 'a', id: 3 });
    expect(() => Schema.decodeUnknownSync(InboxMessageRequest)({ seat: 'a', id: '3' })).toThrow();
  });

  it('decodes a list response and rejects an unknown state', () => {
    const message = { id: 1, sender: 'b', body: 'hi', state: 'delivered' };
    expect(Schema.decodeUnknownSync(InboxListResponse)({ messages: [message] }).messages).toHaveLength(1);
    expect(() => Schema.decodeUnknownSync(InboxListResponse)({ messages: [{ ...message, state: 'x' }] })).toThrow();
  });

  it('builds the wrong-state error', () => {
    expect(new InboxWrongState({ id: 1, state: 'queued', expected: 'delivered' })._tag).toBe('InboxWrongState');
  });
});
