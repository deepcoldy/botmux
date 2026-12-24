import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCodexSessionRules, sessionDeclaredInRollout, sessionRulesIn } from '../src/services/codex-session-rules.js';

const rules = (session: string, note = 'rules') =>
  `<botmux_routing>\n${note}\n</botmux_routing>\n\n<session_id>${session}</session_id>`;
const record = (role: string, text: string) => ({
  type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] },
});

let dir: string;
let rollout: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-session-rules-'));
  rollout = join(dir, 'rollout.jsonl');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const write = (...lines: unknown[]) =>
  writeFileSync(rollout, lines.map(line => (typeof line === 'string' ? line : JSON.stringify(line)) + '\n').join(''));

describe('sessionRulesIn', () => {
  it('cuts the declarations out of an envelope and leaves the per-turn blocks behind', () => {
    const envelope = `${rules('s1')}\n\n<sender name="A" />\n\n<session_id>later</session_id>`;
    expect(sessionRulesIn(envelope)).toBe(rules('s1'));
    expect(sessionRulesIn(envelope, 's1')).toBe(rules('s1'));
    expect(sessionRulesIn(envelope, 's2')).toBeUndefined();
  });

  it('does not take text that merely mentions a session id, or a per-turn envelope without one', () => {
    expect(sessionRulesIn('看下 <session_id>s1</session_id> 这个会话')).toBeUndefined();
    expect(sessionRulesIn('<botmux_reminder>提醒</botmux_reminder>')).toBeUndefined();
    expect(sessionRulesIn('')).toBeUndefined();
  });
});

describe('declarations kept in a Codex rollout', () => {
  it('returns the newest copy, past later turns that carry none', () => {
    write(
      { type: 'session_meta', payload: { id: 'native' } },
      record('developer', `${rules('s1', 'old')}\n\n<sender name="A" />`),
      record('developer', rules('s1', 'new')),
      record('user', '继续'),
      record('developer', '<botmux_reminder>提醒</botmux_reminder>'),
    );
    expect(readCodexSessionRules(rollout)).toBe(rules('s1', 'new'));
  });

  it('only believes the record a hook leaves, not the same text typed, printed or answered', () => {
    write(
      record('user', rules('s1')),
      record('assistant', rules('s1')),
      { type: 'response_item', payload: { type: 'function_call_output', output: rules('s1') } },
      { type: 'event_msg', payload: { type: 'message', role: 'developer', content: [{ text: rules('s1') }] } },
      `{"type":"response_item","payload":{"role":"developer","text":"<session_id>s1</session_id>`,
    );
    expect(readCodexSessionRules(rollout)).toBeUndefined();
    expect(sessionDeclaredInRollout(rollout)).toBeUndefined();
  });

  it('restores the copy a native fork inherited; a session that opens in the fork takes it over', () => {
    write(record('developer', rules('source')), record('user', 'in the fork'));
    expect(readCodexSessionRules(rollout)).toBe(rules('source'));
    expect(sessionDeclaredInRollout(rollout)).toBe('source');
    write(record('developer', rules('source')), record('developer', rules('fork')));
    expect(sessionDeclaredInRollout(rollout)).toBe('fork');
  });

  it('finds the declarations of a long conversation from its very first turn', () => {
    const filler = record('assistant', 'x'.repeat(64 * 1024));
    write(record('developer', rules('s1')), ...Array.from({ length: 48 }, () => filler));
    expect(readCodexSessionRules(rollout)).toBe(rules('s1'));
  });

  it('has no answer for a missing rollout', () => {
    expect(readCodexSessionRules(join(dir, 'absent.jsonl'))).toBeUndefined();
    expect(sessionDeclaredInRollout(join(dir, 'absent.jsonl'))).toBeUndefined();
  });
});
