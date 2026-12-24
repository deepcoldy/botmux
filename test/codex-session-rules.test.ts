import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installHook } from '../src/adapters/hook-installer.js';
import {
  keepSessionRules, keptSessionRules, readCodexSessionRules, sessionDeclaredInRollout, sessionRulesAfterCompaction,
  sessionRulesIn, withSessionRules,
} from '../src/services/codex-session-rules.js';

const rules = (session: string, note = 'rules') =>
  `<botmux_routing>\n${note}\n</botmux_routing>\n\n<session_id>${session}</session_id>`;
const record = (role: string, text: string) => ({
  type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] },
});

let dir: string;
let rollout: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-session-rules-'));
  rollout = join(dir, 'rollout-2026-12-24T10-00-00-s.jsonl');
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

  const all = ['<botmux_routing>r</botmux_routing>', '<botmux_builtin_skills>\ns\n</botmux_builtin_skills>',
    '<identity>\n  <name>B</name>\n</identity>', '<botmux_formatting>f</botmux_formatting>'];
  const id = '<session_id>s1</session_id>';

  it('takes every declaration block, and any of them may be absent', () => {
    for (const blocks of [all, all.slice(1), all.slice(0, 1), [all[0]!, '<botmux_ask>a</botmux_ask>', all[2]!], []]) {
      const text = [...blocks, id].join('\n\n');
      expect(sessionRulesIn(text)).toBe(text);
      expect(sessionRulesIn(`${text}\n\n<sender name="A" />`)).toBe(text);
    }
  });

  it.each([
    ['a per-turn block whose text quotes the tag', `<botmux_reminder>保留字 ${id}</botmux_reminder>`],
    ['a per-turn block in front', `<botmux_reminder>提醒</botmux_reminder>\n\n${id}`],
    ['a per-turn block in between', `${all[0]}\n\n<whiteboard>w</whiteboard>\n\n${id}`],
    ['the tag quoted inside a declaration block', `<botmux_routing>见 ${id}</botmux_routing>`],
    ['blocks out of order', `${all[2]}\n\n${all[0]}\n\n${id}`],
    ['a repeated block', `${all[0]}\n\n${all[0]}\n\n${id}`],
    ['the tag not alone in its block', `${all[0]}\n\n${id} 之后`],
  ])('is not fooled by %s', (_label, text) => {
    expect(sessionRulesIn(text)).toBeUndefined();
  });
});

describe('declarations kept in a Codex rollout', () => {
  it('returns the newest copy, past later turns that carry none', async () => {
    write(
      { type: 'session_meta', payload: { id: 'native' } },
      record('developer', `${rules('s1', 'old')}\n\n<sender name="A" />`),
      record('developer', rules('s1', 'new')),
      record('user', '继续'),
      record('developer', '<botmux_reminder>提醒</botmux_reminder>'),
    );
    expect(await readCodexSessionRules(rollout)).toBe(rules('s1', 'new'));
  });

  it('is not hidden by a later per-turn envelope that quotes the tag', async () => {
    const reminder = '<botmux_reminder>保留字 <session_id>s1</session_id></botmux_reminder>';
    write(record('developer', rules('s1')), record('user', '继续'), record('developer', reminder));
    expect(await readCodexSessionRules(rollout)).toBe(rules('s1'));
    expect(sessionDeclaredInRollout(rollout)).toBe('s1');
  });

  it('only believes the record a hook leaves, not the same text typed, printed or answered', async () => {
    write(
      record('user', rules('s1')),
      record('assistant', rules('s1')),
      { type: 'response_item', payload: { type: 'function_call_output', output: rules('s1') } },
      { type: 'event_msg', payload: { type: 'message', role: 'developer', content: [{ text: rules('s1') }] } },
      `{"type":"response_item","payload":{"role":"developer","text":"<session_id>s1</session_id>`,
    );
    expect(await readCodexSessionRules(rollout)).toBeUndefined();
    expect(sessionDeclaredInRollout(rollout)).toBeUndefined();
  });

  it('restores the copy a native fork inherited; a session that opens in the fork takes it over', async () => {
    write(record('developer', rules('source')), record('user', 'in the fork'));
    expect(await readCodexSessionRules(rollout)).toBe(rules('source'));
    expect(sessionDeclaredInRollout(rollout)).toBe('source');
    write(record('developer', rules('source')), record('developer', rules('fork')));
    expect(sessionDeclaredInRollout(rollout)).toBe('fork');
  });

  it('tells declarations made since a moment from older ones', () => {
    const at = (time: string, session: string) => ({ ...record('developer', rules(session)), timestamp: time });
    const since = Date.parse('2026-12-24T10:00:00.000Z');
    write(at('2026-12-24T09:59:59.999Z', 'source'));
    expect(sessionDeclaredInRollout(rollout, since)).toBeUndefined();
    write(at('2026-12-24T09:00:00.000Z', 'source'), at('2026-12-24T10:00:00.000Z', 'mine'));
    expect(sessionDeclaredInRollout(rollout, since)).toBe('mine');
    write(record('developer', rules('undated')));
    expect(sessionDeclaredInRollout(rollout, since)).toBeUndefined();
  });

  describe('of a native fork, whose rollout only points at its source', () => {
    const sid = (n: number) => `01a2a88b-0000-7000-8000-00000000000${n}`;
    type Base = { thread_id: string; end_byte_offset: number };
    const file = (n: number, name: string, base: Base | undefined, ...lines: unknown[]): Base => {
      const day = join(dir, 'sessions', '2026', '12', '24');
      mkdirSync(day, { recursive: true });
      rollout = join(day, `rollout-2026-12-24T10-00-0${n}-${name}.jsonl`);
      write({ type: 'session_meta', payload: { id: name.split('_')[0], ...(base ? { history_base: base } : {}) } }, ...lines);
      return { thread_id: name.split('_').at(-1)!, end_byte_offset: statSync(rollout).size };
    };
    const thread = (n: number, base: Base | undefined, ...lines: unknown[]) => file(n, sid(n), base, ...lines);
    /** Esc Esc: the same conversation goes on in a new file, named after both ids. */
    const rewound = (n: number, base: Base, ...lines: unknown[]) => file(n, `${sid(1)}_${sid(n)}`, base, ...lines);

    it('follows the chain to the nearest declarations', async () => {
      const source = thread(1, undefined, record('developer', rules('source')));
      const fork = thread(2, source, record('user', 'in the fork'));
      expect(await readCodexSessionRules(rollout)).toBe(rules('source'));
      thread(3, fork, record('user', 'fork of the fork'));
      expect(await readCodexSessionRules(rollout)).toBe(rules('source'));
      // What the source declared is not evidence that the fork is the source's.
      expect(sessionDeclaredInRollout(rollout)).toBeUndefined();
      thread(3, fork, record('developer', rules('own')));
      expect(await readCodexSessionRules(rollout)).toBe(rules('own'));
    });

    // Whichever of the conversation's files a directory listing happens to name first.
    it.each([1, 9])('follows a conversation through its own rewinds, and a fork of the rewound one (%i)', async started => {
      const first = file(started, sid(1), undefined, record('developer', rules('source')));
      const once = rewound(2, first, record('user', 'edited'));
      expect(await readCodexSessionRules(rollout)).toBe(rules('source'));
      const twice = rewound(3, once, record('user', 'edited again'));
      expect(await readCodexSessionRules(rollout)).toBe(rules('source'));
      thread(4, twice, record('user', 'in the fork'));
      expect(await readCodexSessionRules(rollout)).toBe(rules('source'));
    });

    it('does not count what a rewind cut off as still in the conversation', async () => {
      const ask = () => withSessionRules({
        sessionId: 's1', rolloutPath: rollout, cwd: undefined, prompt: '继续', claimed: undefined, kept: rules('s1'), nested: false,
      });
      const beforeOpening = thread(1, undefined);
      const afterOpening = thread(1, undefined, record('developer', rules('s1')), record('user', '首轮'));
      rewound(2, afterOpening);
      expect(await ask()).toBeUndefined();
      rewound(2, beforeOpening);
      expect(await ask()).toBe(rules('s1'));
    });

    it('ignores what the source received after the fork point', async () => {
      const forkPoint = thread(1, undefined, record('developer', rules('source', 'before')));
      thread(1, undefined, record('developer', rules('source', 'before')), record('developer', rules('source', 'after')));
      thread(2, forkPoint);
      expect(await readCodexSessionRules(rollout)).toBe(rules('source', 'before'));
    });

    it('finds a source that was archived since', async () => {
      const source = thread(1, undefined, record('developer', rules('source')));
      mkdirSync(join(dir, 'archived_sessions'));
      renameSync(rollout, join(dir, 'archived_sessions', `rollout-2026-12-24T10-00-01-${sid(1)}.jsonl`));
      thread(2, source, record('user', 'in the fork'));
      expect(await readCodexSessionRules(rollout)).toBe(rules('source'));
    });

    it('gives up on a missing source or a loop', async () => {
      thread(2, { thread_id: sid(9), end_byte_offset: 1 });
      expect(await readCodexSessionRules(rollout)).toBeUndefined();
      thread(2, { thread_id: sid(2), end_byte_offset: 1 });
      expect(await readCodexSessionRules(rollout)).toBeUndefined();
    });
  });

  it('finds the declarations of a long conversation from its very first turn', async () => {
    const filler = record('assistant', 'x'.repeat(64 * 1024));
    write(record('developer', rules('s1')), ...Array.from({ length: 48 }, () => filler));
    expect(await readCodexSessionRules(rollout)).toBe(rules('s1'));
  });

  it('has no answer for a missing rollout', async () => {
    expect(await readCodexSessionRules(join(dir, 'absent.jsonl'))).toBeUndefined();
    expect(sessionDeclaredInRollout(join(dir, 'absent.jsonl'))).toBeUndefined();
  });
});

describe('what a hook adds to a prompt', () => {
  const REMINDER = '<botmux_reminder>提醒</botmux_reminder>';
  const meta = (payload = {}) => ({ type: 'session_meta', payload: { id: 'native', ...payload } });
  const ask = (input: Partial<Parameters<typeof withSessionRules>[0]> = {}) => withSessionRules({
    sessionId: 's1', rolloutPath: rollout, cwd: undefined, prompt: '继续', claimed: REMINDER, kept: rules('s1'), nested: false, ...input,
  });
  const compacted = (...replacement_history: unknown[]) => ({ type: 'compacted', payload: { message: '', replacement_history } });

  it('leaves everything but a Codex session with declarations to its claim', async () => {
    write(meta());
    expect(await ask({ kept: undefined })).toBe(REMINDER);
    expect(await ask({ kept: undefined, claimed: undefined })).toBeUndefined();
    expect(await ask({ rolloutPath: join(dir, '6d0f8a0e.jsonl') })).toBe(REMINDER);
    expect(await ask({ rolloutPath: undefined })).toBe(REMINDER);
  });

  it('puts the declarations first while the conversation lacks its own', async () => {
    const whole = `${rules('s1')}\n\n${REMINDER}`;
    expect(await ask()).toBe(whole); // no file yet
    write(meta());
    expect(await ask()).toBe(whole);
    write(meta(), record('developer', rules('another')), record('assistant', rules('s1')), record('user', `看下 ${rules('s1')}`));
    expect(await ask()).toBe(whole);
    // The opening's own context holds them already, possibly an older build of them.
    expect(await ask({ claimed: `${rules('s1', 'old')}\n\n${REMINDER}` })).toBe(whole);
    expect(await ask({ claimed: whole, kept: undefined })).toBe(whole);
  });

  it.each([
    ['a hook brought them', [record('developer', `${rules('s1')}\n\n<sender name="A" />`)], '继续'],
    ['a retry typed them in front of its text', [record('user', `${rules('s1')}\n\n重试`)], '继续'],
    ['this very message has them in front', [], `${rules('s1')}\n\n重试`],
  ])('does not repeat them once %s', async (_label, lines, prompt) => {
    write(meta(), ...lines, record('user', '之后的一轮'));
    expect(await ask({ prompt })).toBe(REMINDER);
    expect(await ask({ prompt, claimed: undefined })).toBeUndefined();
    expect(await ask({ prompt, claimed: `${rules('s1')}\n\n${REMINDER}` })).toBe(REMINDER);
    expect(await ask({ prompt, claimed: `${rules('s1')}\n\n${REMINDER}`, kept: undefined })).toBe(REMINDER);
    expect(await ask({ prompt, claimed: rules('s1') })).toBeUndefined();
  });

  it('counts only what a compaction left', async () => {
    write(meta(), record('developer', rules('s1')), compacted({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '首轮' }] }));
    expect(await ask({ claimed: undefined })).toBe(rules('s1'));
    write(meta(), compacted({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `${rules('s1')}\n\n重试` }] }));
    expect(await ask({ claimed: undefined })).toBeUndefined();
    write(meta(), record('developer', rules('s1')), compacted(), record('developer', rules('s1')));
    expect(await ask({ claimed: undefined })).toBeUndefined();
  });

  it('sends the claim alone when both do not fit, and the declarations with a later turn', async () => {
    write(meta());
    const large = `<whiteboard>${'x'.repeat(9_950)}</whiteboard>`;
    expect(await ask({ claimed: large })).toBe(large);
    expect(await ask()).toContain(rules('s1'));
  });

  it('repeats after a compaction what it dropped, as current as there is', async () => {
    const after = (kept?: string) => sessionRulesAfterCompaction(rollout, 's1', kept);
    write(meta(), record('developer', rules('s1', 'old')), compacted());
    expect(await after(rules('s1'))).toBe(rules('s1'));
    expect(await after()).toBe(rules('s1', 'old'));
    // Typed ones are kept by the compaction itself, next to a fork source's that are not.
    const typed = { type: 'message', role: 'user', content: [{ type: 'input_text', text: `${rules('s1')}\n\n重试` }] };
    write(meta(), record('developer', rules('source')), record('user', `${rules('s1')}\n\n重试`), compacted(typed));
    expect(await after()).toBeUndefined();
    expect(await after(rules('s1'))).toBeUndefined();
    // A subagent or a nested Codex never had any.
    write(meta(), record('user', '任务'), compacted());
    expect(await after(rules('s1'))).toBeUndefined();
  });

  it('gives a prompt nothing was claimed for the declarations only if it is the session\'s own', async () => {
    write(meta());
    expect(await ask({ claimed: undefined })).toBe(rules('s1'));
    expect(await ask({ claimed: undefined, nested: true })).toBeUndefined();
    write(meta({ source: { subagent: { thread_spawn: {} } } }));
    expect(await ask({ claimed: undefined })).toBeUndefined();
  });

  it('leaves them to the hook that claimed the context when Codex runs two', async () => {
    const home = join(dir, 'home');
    const codexHome = join(home, 'bot-codex');
    mkdirSync(join(codexHome, 'sessions'), { recursive: true });
    mkdirSync(join(home, '.codex'));
    const rolloutPath = join(codexHome, 'sessions', 'rollout-2026-12-24T10-00-00-s.jsonl');
    writeFileSync(rolloutPath, `${JSON.stringify(meta())}\n`);
    const both = async (cwd: string) => [
      await ask({ rolloutPath, cwd, claimed: undefined }), await ask({ rolloutPath, cwd }),
    ];
    const whole = `${rules('s1')}\n\n${REMINDER}`;
    expect(await both(home)).toEqual([rules('s1'), whole]);
    installHook('codex', { configPath: join(home, '.codex', 'hooks.json'), format: 'codex-hooks', userPromptSubmitCommand: 'botmux user-prompt-hook' }, 'botmux hook codex');
    expect(await both(home)).toEqual([undefined, whole]);
    expect(await both(codexHome)).toEqual([rules('s1'), whole]);
    // Codex's own home, which it loads once.
    symlinkSync(join(home, '.codex'), join(dir, 'same'));
    const own = join(dir, 'same', 'sessions', 'rollout-2026-12-24T10-00-00-s.jsonl');
    mkdirSync(join(dir, 'same', 'sessions'));
    writeFileSync(own, `${JSON.stringify(meta())}\n`);
    expect(await ask({ rolloutPath: own, cwd: home, claimed: undefined })).toBe(rules('s1'));
  });
});

it('says so when the declarations could not be kept: they must stay visible then', () => {
  expect(keptSessionRules('s1', dir)).toBeUndefined();
  expect(keepSessionRules('s1', rules('s1'), dir)).toBe(true);
  expect(keptSessionRules('s1', dir)).toBe(rules('s1'));
  expect(keepSessionRules('s1', undefined, dir)).toBe(true);
  expect(keptSessionRules('s1', dir)).toBeUndefined();
  writeFileSync(join(dir, 'not-a-directory'), '');
  expect(keepSessionRules('s1', rules('s1'), join(dir, 'not-a-directory'))).toBe(false);
});
