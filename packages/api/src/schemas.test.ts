import { describe, expect, it } from '@effect/vitest';
import { Schema } from 'effect';

import { HookInput, StopInput, UserPromptSubmitInput, UserPromptSubmitReply } from './schemas.ts';

const base = { session_id: 's1', transcript_path: '/t.jsonl', cwd: '/w', prompt_id: 'p1' };

describe('hook inputs', () => {
  it('decodes UserPromptSubmit, ignoring extra fields', () => {
    const input = { ...base, hook_event_name: 'UserPromptSubmit', prompt: 'hi', permission_mode: 'default' };
    expect(Schema.decodeUnknownSync(UserPromptSubmitInput)(input).prompt_id).toBe('p1');
  });

  it('decodes PostToolUse through the union', () => {
    const input = { ...base, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {}, tool_response: 'ok' };
    expect(Schema.decodeUnknownSync(HookInput)(input).hook_event_name).toBe('PostToolUse');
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
  // Claude Code reads `decision: "block"` on UserPromptSubmit as "erase the prompt", so it must never reach the wire.
  it('does not let a Stop-style block through a UserPromptSubmit reply', () => {
    const encoded = Schema.encodeUnknownSync(UserPromptSubmitReply)({ decision: 'block', reason: 'x' });
    expect(encoded).not.toHaveProperty('decision');
  });

  it('rejects a reply tagged for another hook event', () => {
    const reply = { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'x' } };
    expect(() => Schema.encodeUnknownSync(UserPromptSubmitReply)(reply)).toThrow(/hookEventName/);
  });
});
