/**
 * prompt-context-store.test.ts
 *
 * per-turn sidecar 的写入、turnId 权威绑定 claim/pop、前缀兜底、淘汰。
 * Run: pnpm vitest run test/prompt-context-store.test.ts
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// 每个用例独立 SESSION_DATA_DIR（config.session.dataDir 读 env）
let tmpRoot: string;
let prevDataDir: string | undefined;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'botmux-pctx-'));
  prevDataDir = process.env.SESSION_DATA_DIR;
  process.env.SESSION_DATA_DIR = tmpRoot;
});

afterEach(() => {
  if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevDataDir;
});

const {
  writePromptContext,
  claimPromptContext,
  claimPromptContextAmongTurns,
  claimPromptContextAmongTurnsCandidates,
  buildHookPromptKeyCandidates,
  fingerprintPromptText,
  prefixOf,
  removePromptContextDir,
  removePromptContextForTurn,
  rekeyPromptContext,
  rekeyPromptContextWithFallback,
  sessionRulesEnvelopeForTurn,
  withUndeliveredSessionRules,
} = await import('../src/services/prompt-context-store.js');

/** 测试辅助：模拟 hook 客户端——构造 raw + 一层 unwrapped 键候选，按 turnId
 *  走候选集原子 claim，与 runUserPromptHook 的请求/宿主消歧路径一致。 */
function claimByPrompt(sessionId: string, turnId: string, prompt: string): string | undefined {
  return claimPromptContextAmongTurnsCandidates(
    sessionId,
    [turnId],
    buildHookPromptKeyCandidates(prompt),
  )?.envelope;
}

describe('prompt-context-store', () => {
  it('写入后按相同 turnId + 文本 claim 回 envelope（消费后第二次为 undefined）', () => {
    writePromptContext('sess-1', 'turn-1', '<user_message>\n你好\n</user_message>', '<botmux_reminder>提醒</botmux_reminder>');
    expect(claimByPrompt('sess-1', 'turn-1', '<user_message>\n你好\n</user_message>'))
      .toBe('<botmux_reminder>提醒</botmux_reminder>');
    // 消费后：sidecar 已删除
    expect(claimByPrompt('sess-1', 'turn-1', '<user_message>\n你好\n</user_message>')).toBeUndefined();
  });

  it('指纹容忍空白差异（PTY 逐行写入 vs hook 看到的文本）', () => {
    const ptyText = '<user_message>\n第一行\n第二行\n</user_message>';
    writePromptContext('sess-2', 'turn-1', ptyText, 'ENV');
    // hook 侧看到的文本可能有额外空白/换行——normaliseForFingerprint 折叠后应仍命中
    expect(claimByPrompt('sess-2', 'turn-1', '<user_message> 第一行  第二行 </user_message>')).toBe('ENV');
  });

  it('不同 session 互不干扰', () => {
    writePromptContext('sess-a', 'turn-1', '相同内容', 'A');
    writePromptContext('sess-b', 'turn-1', '相同内容', 'B');
    expect(claimByPrompt('sess-a', 'turn-1', '相同内容')).toBe('A');
    expect(claimByPrompt('sess-b', 'turn-1', '相同内容')).toBe('B');
  });

  it('未命中返回 undefined（用户手输/inline 模式/session 无 sidecar）', () => {
    expect(claimByPrompt('sess-x', 'turn-1', '从未写过的内容')).toBeUndefined();
    writePromptContext('sess-3', 'turn-1', '内容', 'ENV');
    expect(claimByPrompt('sess-3', 'turn-1', '不同内容')).toBeUndefined();
    expect(claimByPrompt('别的session', 'turn-1', '内容')).toBeUndefined();
  });

  it('HIGH-1 根治：同正文不同 turnId 各自绑定，claim 按权威 turnId 精确取（不 FIFO 串轮）', () => {
    // 同一 session、两轮内容完全相同 → 各存一条 (fingerprint, turnId) 记录
    writePromptContext('sess-fifo', 'turn-A', '<user_message>\n相同\n</user_message>', 'ENV-轮A');
    writePromptContext('sess-fifo', 'turn-B', '<user_message>\n相同\n</user_message>', 'ENV-轮B');
    const files = readdirSync(join(tmpRoot, 'prompt-ctx', 'sess-fifo'));
    expect(files).toHaveLength(2);
    // 按权威 turnId claim：各得各的，不串轮
    expect(claimByPrompt('sess-fifo', 'turn-A', '<user_message>\n相同\n</user_message>')).toBe('ENV-轮A');
    expect(claimByPrompt('sess-fifo', 'turn-B', '<user_message>\n相同\n</user_message>')).toBe('ENV-轮B');
    // 已消费
    expect(claimByPrompt('sess-fifo', 'turn-A', '<user_message>\n相同\n</user_message>')).toBeUndefined();
  });

  it('HIGH-1 根治：某轮漏 claim 不污染后续轮（旧 FIFO 会串轮）', () => {
    // 轮 A 的 hook 崩了/没 claim；轮 B 同正文。轮 B claim 应得轮 B 的 envelope，
    // 不是轮 A 的旧 envelope（旧 FIFO 会按写入顺序把轮 A 的给轮 B）。
    writePromptContext('sess-miss', 'turn-A', '<user_message>\n相同\n</user_message>', 'ENV-轮A旧');
    writePromptContext('sess-miss', 'turn-B', '<user_message>\n相同\n</user_message>', 'ENV-轮B新');
    // 轮 A 没 claim，直接 claim 轮 B
    expect(claimByPrompt('sess-miss', 'turn-B', '<user_message>\n相同\n</user_message>')).toBe('ENV-轮B新');
    // 轮 A 的 envelope 仍在（孤儿，等 prune/TTL），但不会被轮 B 冒领
    expect(claimByPrompt('sess-miss', 'turn-A', '<user_message>\n相同\n</user_message>')).toBe('ENV-轮A旧');
  });

  it('turnId 不匹配时不返回（防跨轮冒领）', () => {
    writePromptContext('sess-t', 'turn-A', '内容', 'ENV-A');
    // 用错误的 turnId claim → 不返回
    expect(claimByPrompt('sess-t', 'turn-B', '内容')).toBeUndefined();
    // 正确的 turnId 仍能取到
    expect(claimByPrompt('sess-t', 'turn-A', '内容')).toBe('ENV-A');
  });

  it('sanitize 碰撞回归：含特殊字符的 turnId 不撞文件名（旧 lossy sanitize 会串轮）', () => {
    // 旧实现 sanitize 把非字母数字转 _：`turn/a` 和 `turn?a` 都变成 `turn_a`，
    // 后写覆盖前写，claim(`turn/a`) 取到 `turn?a` 的 envelope（跨轮串投）。
    // 现用全量 sha256(turnId) 做文件名键，两个 turnId 落不同文件，各取各的。
    writePromptContext('sess-col', 'turn/a', '<user_message>\n相同\n</user_message>', 'ENV-斜杠');
    writePromptContext('sess-col', 'turn?a', '<user_message>\n相同\n</user_message>', 'ENV-问号');
    const files = readdirSync(join(tmpRoot, 'prompt-ctx', 'sess-col'));
    expect(files).toHaveLength(2);
    expect(claimByPrompt('sess-col', 'turn/a', '<user_message>\n相同\n</user_message>')).toBe('ENV-斜杠');
    expect(claimByPrompt('sess-col', 'turn?a', '<user_message>\n相同\n</user_message>')).toBe('ENV-问号');
  });

  it('前缀兜底：尾部被 paste 污染（软换行变字面量）仍能命中（按 turnId 定域）', () => {
    const longLine = '这是一行足够长的内容，用来模拟把 Ink 顶进 paste 模式的那一行，超过三十个字符';
    const clean = `<user_message>\n${longLine}\n第二行\n第三行\n</user_message>`;
    writePromptContext('sess-paste', 'turn-1', clean, 'ENV');
    // hook 侧：首行之后的换行变成字面 \r（两字符），尾部全脏
    const corrupted = `<user_message>\n${longLine}\\r第二行\\r第三行\\r</user_message>`;
    expect(claimByPrompt('sess-paste', 'turn-1', corrupted)).toBe('ENV');
  });

  it('前缀兜底按 turnId 定域：同正文多轮各自 paste 污染不互相干扰', () => {
    // 两轮同正文（同 prefix），轮 A paste 污染。按 turnId 定域后各取各的，
    // 不存在"多条同前缀碰撞"（旧实现会因 2 条匹配而拒绝，双丢）。
    const longLine = '这是一行足够长的内容，用来模拟把 Ink 顶进 paste 模式的那一行，超过三十个字符';
    const clean = `<user_message>\n${longLine}\n第二行\n</user_message>`;
    writePromptContext('sess-pc', 'turn-A', clean, 'ENV-A');
    writePromptContext('sess-pc', 'turn-B', clean, 'ENV-B');
    const corrupted = `<user_message>\n${longLine}\\r第二行\\r</user_message>`;
    expect(claimByPrompt('sess-pc', 'turn-A', corrupted)).toBe('ENV-A');
    expect(claimByPrompt('sess-pc', 'turn-B', corrupted)).toBe('ENV-B');
  });

  it('候选集同指纹有多条时 fail-open，且不消费任何 sidecar', () => {
    const prompt = '<user_message>\n继续\n</user_message>';
    writePromptContext('sess-ambiguous', 'turn-A', prompt, 'ENV-A');
    writePromptContext('sess-ambiguous', 'turn-B', prompt, 'ENV-B');
    const fingerprint = fingerprintPromptText(prompt);
    const prefix = prefixOf(prompt);
    expect(claimPromptContextAmongTurns('sess-ambiguous', ['turn-running', 'turn-A', 'turn-B'], fingerprint, prefix))
      .toBeUndefined();
    expect(readdirSync(join(tmpRoot, 'prompt-ctx', 'sess-ambiguous'))).toHaveLength(2);
    // 歧义没有吞掉任何一轮；候选恢复唯一后仍各领各的。
    expect(claimPromptContextAmongTurns('sess-ambiguous', ['turn-A'], fingerprint, prefix))
      .toEqual({ turnId: 'turn-A', envelope: 'ENV-A' });
    expect(claimPromptContextAmongTurns('sess-ambiguous', ['turn-B'], fingerprint, prefix))
      .toEqual({ turnId: 'turn-B', envelope: 'ENV-B' });
  });

  it('候选集先做全局精确匹配，不让旧轮的前缀兜底抢走新轮精确命中', () => {
    const common = 'abcdefghijklmnopqrstuvwxyz一二三四五六七八九十';
    const promptA = `${common}-old-tail`;
    const promptB = `${common}-new-tail`;
    expect(prefixOf(promptA)).toBe(prefixOf(promptB));
    writePromptContext('sess-exact-first', 'turn-A', promptA, 'ENV-A');
    writePromptContext('sess-exact-first', 'turn-B', promptB, 'ENV-B');
    expect(claimPromptContextAmongTurns('sess-exact-first', ['turn-A', 'turn-B'],
      fingerprintPromptText(promptB), prefixOf(promptB)))
      .toEqual({ turnId: 'turn-B', envelope: 'ENV-B' });
    expect(claimByPrompt('sess-exact-first', 'turn-A', promptA)).toBe('ENV-A');
  });

  it('精确匹配为零时只允许全局唯一前缀匹配，多条同前缀同样不消费', () => {
    const common = 'abcdefghijklmnopqrstuvwxyz一二三四五六七八九十';
    const promptA = `${common}-old-tail`;
    const promptB = `${common}-new-tail`;
    writePromptContext('sess-prefix-ambiguous', 'turn-A', promptA, 'ENV-A');
    writePromptContext('sess-prefix-ambiguous', 'turn-B', promptB, 'ENV-B');
    const unmatchedFingerprint = fingerprintPromptText('paste-corrupted-tail');
    const prefix = prefixOf(promptB);
    expect(claimPromptContextAmongTurns('sess-prefix-ambiguous', ['turn-A', 'turn-B'], unmatchedFingerprint, prefix))
      .toBeUndefined();
    expect(readdirSync(join(tmpRoot, 'prompt-ctx', 'sess-prefix-ambiguous'))).toHaveLength(2);
    expect(claimPromptContextAmongTurns('sess-prefix-ambiguous', ['turn-B'], unmatchedFingerprint, prefix))
      .toEqual({ turnId: 'turn-B', envelope: 'ENV-B' });
    expect(claimByPrompt('sess-prefix-ambiguous', 'turn-A', promptA)).toBe('ENV-A');
  });

  it('removePromptContextForTurn 只删除指定轮次', () => {
    writePromptContext('sess-remove-turn', 'turn-A', 'A', 'ENV-A');
    writePromptContext('sess-remove-turn', 'turn-B', 'B', 'ENV-B');
    removePromptContextForTurn('sess-remove-turn', 'turn-A');
    expect(claimByPrompt('sess-remove-turn', 'turn-A', 'A')).toBeUndefined();
    expect(claimByPrompt('sess-remove-turn', 'turn-B', 'B')).toBe('ENV-B');
  });

  it('损坏的 sidecar 返回 undefined 而不是抛错', () => {
    writePromptContext('sess-4', 'turn-1', '内容', 'ENV');
    const dir = join(tmpRoot, 'prompt-ctx', 'sess-4');
    const file = readdirSync(dir).find((f) => f.startsWith(fingerprintPromptText('内容')))!;
    writeFileSync(join(dir, file), '{ not json');
    expect(claimByPrompt('sess-4', 'turn-1', '内容')).toBeUndefined();
  });

  it('淘汰：超过 100 个文件时最旧的被 prune（显式 mtime 确定性）', () => {
    const dir = join(tmpRoot, 'prompt-ctx', 'sess-6');
    const base = Date.now() - 200_000;
    for (let i = 0; i < 105; i++) {
      writePromptContext('sess-6', `turn-${i}`, `内容-${i}`, `ENV-${i}`);
      // 快写会落在同一 mtime（fs 精度限制），显式设置递增 mtime 使淘汰顺序确定
      const file = readdirSync(dir).find((f) => f.startsWith(fingerprintPromptText(`内容-${i}`)))!;
      utimesSync(join(dir, file), (base + i * 1000) / 1000, (base + i * 1000) / 1000);
    }
    // 再写一个触发 prune（106 个文件，淘汰最旧的 6 个）
    writePromptContext('sess-6', 'turn-trigger', '内容-trigger', 'ENV-trigger');
    const files = readdirSync(dir);
    expect(files.length).toBeLessThanOrEqual(100);
    // 最旧的被淘汰
    const oldestExists = readdirSync(dir).some((f) => f.startsWith(fingerprintPromptText('内容-0')));
    expect(oldestExists).toBe(false);
    // 批次内最新的仍在
    expect(claimByPrompt('sess-6', 'turn-104', '内容-104')).toBe('ENV-104');
  });

  it('prune 保护当前文件：即使 mtime 最旧也不淘汰刚写的', () => {
    const dir = join(tmpRoot, 'prompt-ctx', 'sess-7');
    const old = Date.now() - 100_000;
    // 写 105 个文件，mtime 都在过去
    for (let i = 0; i < 105; i++) {
      writePromptContext('sess-7', `turn-${i}`, `旧内容-${i}`, `ENV-${i}`);
      const file = readdirSync(dir).find((f) => f.startsWith(fingerprintPromptText(`旧内容-${i}`)))!;
      utimesSync(join(dir, file), old / 1000, old / 1000);
    }
    // 写第 106 个，mtime 也是过去（模拟时钟回拨/同 mtime）
    writePromptContext('sess-7', 'turn-current', '当前内容', 'ENV-current');
    const currentFile = readdirSync(dir).find((f) => f.startsWith(fingerprintPromptText('当前内容')))!;
    utimesSync(join(dir, currentFile), old / 1000, old / 1000);
    // 触发 prune
    writePromptContext('sess-7', 'turn-other', '另一个', 'ENV-other');
    // 当前文件（"另一个"）必须在
    const triggerExists = readdirSync(dir).some((f) => f.startsWith(fingerprintPromptText('另一个')));
    expect(triggerExists).toBe(true);
  });

  it('文件权限 0600 / 目录 0700', () => {
    writePromptContext('sess-8', 'turn-1', '内容', 'ENV');
    const dir = join(tmpRoot, 'prompt-ctx', 'sess-8');
    const file = readdirSync(dir).find((f) => f.startsWith(fingerprintPromptText('内容')))!;
    const dirMode = statSync(dir).mode & 0o777;
    const fileMode = statSync(join(dir, file)).mode & 0o777;
    expect(dirMode).toBe(0o700);
    expect(fileMode).toBe(0o600);
  });

  it('removePromptContextDir 删除整个 session 的 sidecar', () => {
    writePromptContext('sess-rm', 'turn-1', '内容1', 'ENV-1');
    writePromptContext('sess-rm', 'turn-2', '内容2', 'ENV-2');
    expect(readdirSync(join(tmpRoot, 'prompt-ctx', 'sess-rm'))).toHaveLength(2);
    removePromptContextDir('sess-rm');
    expect(existsSync(join(tmpRoot, 'prompt-ctx', 'sess-rm'))).toBe(false);
    // 幂等：再删不抛
    removePromptContextDir('sess-rm');
    // 不影响别的 session
    writePromptContext('sess-other', 'turn-1', 'x', 'Y');
    removePromptContextDir('sess-rm');
    expect(claimByPrompt('sess-other', 'turn-1', 'x')).toBe('Y');
  });

  it('rekeys a sidecar to the final PTY text when dispatch rewrites the prompt', () => {
    const assembled = '<shared_group_context>old background</shared_group_context>\n\n<user_message>\n任务\n</user_message>';
    const dispatched = '<user_message>\n任务\n</user_message>';
    writePromptContext('sess-1', 'turn-1', assembled, '<botmux_reminder>提醒</botmux_reminder>');
    expect(rekeyPromptContext('sess-1', 'turn-1', assembled, dispatched)).toBe(true);
    // The old key is gone; the final text claims the same envelope exactly once.
    expect(claimByPrompt('sess-1', 'turn-1', assembled)).toBeUndefined();
    expect(claimByPrompt('sess-1', 'turn-1', dispatched)).toBe('<botmux_reminder>提醒</botmux_reminder>');
    expect(claimByPrompt('sess-1', 'turn-1', dispatched)).toBeUndefined();
    // Unchanged text, another turn's sidecar, or a missing sidecar: nothing happens.
    writePromptContext('sess-1', 'turn-2', assembled, 'E2');
    expect(rekeyPromptContext('sess-1', 'turn-2', assembled, assembled)).toBe(false);
    expect(rekeyPromptContext('sess-1', 'turn-3', assembled, dispatched)).toBe(false);
    expect(claimByPrompt('sess-1', 'turn-2', assembled)).toBe('E2');
    // A sidecar written for a text the dispatcher never saw is still found by turnId.
    writePromptContext('sess-1', 'turn-4', 'builder text', 'E4');
    expect(rekeyPromptContext('sess-1', 'turn-4', 'something else', dispatched)).toBe(true);
    expect(claimByPrompt('sess-1', 'turn-4', dispatched)).toBe('E4');
  });

  it('claims when Claude Code hands the hook a <pasted_content>-wrapped multi-line paste', () => {
    const typed = '<role context="team" chat_id="oc_x">\n规则正文\n</role>\n\n@bot 验证下数据';
    const hookPrompt = `\n\n<pasted_content id="b8b1">\n${typed}\n</pasted_content id="b8b1">\n`;
    // 候选集：raw 是带壳原文键，第二个候选是脱一层传输壳后的逻辑正文键。
    const candidates = buildHookPromptKeyCandidates(hookPrompt);
    expect(candidates).toHaveLength(2);
    expect(candidates[0]!.fingerprint).toBe(fingerprintPromptText(hookPrompt));
    expect(candidates[1]!.fingerprint).toBe(fingerprintPromptText(typed));
    expect(candidates[1]!.prefix).toBe(prefixOf(typed));

    writePromptContext('sess-paste', 'turn-paste', typed, '<mentions><mention name="bot" /></mentions>');
    expect(claimByPrompt('sess-paste', 'turn-paste', hookPrompt)).toBe('<mentions><mention name="bot" /></mentions>');
  });

  it('keeps a mismatched-id wrapper as a single raw candidate', () => {
    const mismatched = '<pasted_content id="a">\nhello\n</pasted_content id="b">';
    const candidates = buildHookPromptKeyCandidates(mismatched);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.fingerprint).toBe(fingerprintPromptText(mismatched));
    expect(candidates[0]!.fingerprint).not.toBe(fingerprintPromptText('hello'));
  });

  it('write-side identity keeps a literal matching-id wrapper distinct from its inner text (cross-turn collision guard)', () => {
    // 用户真正输入的字面 <pasted_content> 元素是逻辑正文：写 sidecar / rekey /
    // WrittenInputLedger 的身份键不得剥壳，否则字面包装轮会与普通壳内正文轮撞键。
    const literal = '<pasted_content id="literal">\nfoo\n</pasted_content id="literal">';
    expect(fingerprintPromptText(literal)).not.toBe(fingerprintPromptText('foo'));
    expect(prefixOf(literal)).not.toBe(prefixOf('foo'));

    // 两条不同逻辑正文的 sidecar 都能写：rejectDuplicate 不得把后者误判为重复。
    expect(writePromptContext('sess-lit', 'turn-literal', literal, 'ENV-LITERAL', { rejectDuplicate: true })).toBe('written');
    expect(writePromptContext('sess-lit', 'turn-plain', 'foo', 'ENV-PLAIN', { rejectDuplicate: true })).toBe('written');

    // 字面轮的 hook 看到 Claude 再套的 outer 传输壳：候选集 raw 不命中、
    // unwrapped 候选等于字面原文键，领到自己的 envelope；普通 foo 轮各领各的。
    const outerWrapped = `\n\n<pasted_content id="outer1">\n${literal}\n</pasted_content id="outer1">\n`;
    expect(claimByPrompt('sess-lit', 'turn-literal', outerWrapped)).toBe('ENV-LITERAL');
    expect(claimByPrompt('sess-lit', 'turn-plain', 'foo')).toBe('ENV-PLAIN');
  });

  it('a literal wrapper received without an outer shell claims its own turn amid a plain inner-text turn', () => {
    // R3 P2 回归：旧版 Claude / 无 bracketed-paste 壳的输入把字面包装原文直接
    // 交给 hook。候选集必须让 raw 原文候选优先命中字面轮，而不是只用 unwrapped
    // 候选把它误当成内部 foo、领走同候选集里普通 foo 轮的 envelope。
    const literal = '<pasted_content id="literal">\nfoo\n</pasted_content id="literal">';
    writePromptContext('sess-r3', 'turn-literal', literal, 'ENV-LITERAL', { rejectDuplicate: true });
    writePromptContext('sess-r3', 'turn-plain', 'foo', 'ENV-PLAIN', { rejectDuplicate: true });

    const candidates = buildHookPromptKeyCandidates(literal);
    expect(candidates.map(c => c.fingerprint)).toEqual([
      fingerprintPromptText(literal), // raw 优先：字面原文身份
      fingerprintPromptText('foo'),   // unwrapped：剥一层后的内部正文身份
    ]);

    const claimed = claimPromptContextAmongTurnsCandidates(
      'sess-r3',
      ['turn-literal', 'turn-plain'],
      candidates,
    );
    expect(claimed).toEqual({ turnId: 'turn-literal', envelope: 'ENV-LITERAL' });

    // 字面轮只消费自己那条；普通 foo 轮的 sidecar 仍在，可被它自己的 raw 候选领取。
    const plainClaim = claimPromptContextAmongTurns(
      'sess-r3',
      ['turn-plain'],
      fingerprintPromptText('foo'),
      prefixOf('foo'),
    );
    expect(plainClaim).toEqual({ turnId: 'turn-plain', envelope: 'ENV-PLAIN' });
  });

  it('blocks an Up-arrow replay of a consumed literal wrapper from downgrading to a later plain turn (spent tombstone)', () => {
    // R4 复审 P2 完整序列：字面轮首次提交 raw 命中并消费（写墓碑）→ 普通 foo
    // 成为后续轮 → 重放旧字面正文时 raw 已 spent，不得经 unwrapped(foo) 候选
    // 消费普通轮 → 普通轮自己的真实提交仍成功。
    const literal = '<pasted_content id="literal">\nfoo\n</pasted_content id="literal">';
    const keys = buildHookPromptKeyCandidates(literal);

    writePromptContext('sess-replay', 'turn-old-literal', literal, 'ENV-OLD-LITERAL', { rejectDuplicate: true });
    expect(claimPromptContextAmongTurnsCandidates('sess-replay', ['turn-old-literal'], keys))
      .toEqual({ turnId: 'turn-old-literal', envelope: 'ENV-OLD-LITERAL' });

    writePromptContext('sess-replay', 'turn-new-plain', 'foo', 'ENV-NEW-PLAIN', { rejectDuplicate: true });

    // 重放请求的候选 turn 集只含当前普通轮（旧字面轮已不在权威/排队候选中）。
    const replay = claimPromptContextAmongTurnsCandidates('sess-replay', ['turn-new-plain'], keys);
    expect(replay).toBeUndefined();

    // 首次 claim 的 raw 身份墓碑落在 .spent/，且不被 sidecar 扫描当作 sidecar。
    const spentFiles = readdirSync(join(tmpRoot, 'prompt-ctx', 'sess-replay', '.spent'));
    expect(spentFiles).toEqual([`${fingerprintPromptText(literal)}.json`]);

    // 普通轮 sidecar 未被重放消费，其真实 raw 提交正常领取。
    const plain = claimPromptContextAmongTurns(
      'sess-replay',
      ['turn-new-plain'],
      fingerprintPromptText('foo'),
      prefixOf('foo'),
    );
    expect(plain).toEqual({ turnId: 'turn-new-plain', envelope: 'ENV-NEW-PLAIN' });
  });

  it('aligns fingerprinting with sanitizeClaudeInput for Claude-stripped invisible characters', () => {
    // Claude PTY write strips joiners, BOM and U+2060–U+2064 before typing;
    // without <user_message> leading user text starts at index 0, so both sides
    // must produce identical keys even when those characters occur mid-prompt.
    const rawFromFeishu = '\u200B👨\u200D👩\u200D👧\u200D👦 帮我\u2061看下\u2062这个\u2063报错\u2064\uFEFF';
    const sanitizedInClaude = rawFromFeishu.replace(/[\u200B-\u200D\u2060-\u2064\uFEFF]/g, '');
    expect(fingerprintPromptText(rawFromFeishu)).toBe(fingerprintPromptText(sanitizedInClaude));
    expect(prefixOf(rawFromFeishu)).toBe(prefixOf(sanitizedInClaude));

    writePromptContext('sess-zwj', 'turn-zwj', rawFromFeishu, '<sender name="User" />');
    expect(claimPromptContext(
      'sess-zwj',
      'turn-zwj',
      fingerprintPromptText(sanitizedInClaude),
      prefixOf(sanitizedInClaude),
    )).toBe('<sender name="User" />');
  });

  it('supports chained rekeys across group-context, LinkRef, and worker <botmux_skills> appends', () => {
    const step0 = '<shared_group_context>bg</shared_group_context>\n\n帮我查报错';
    const step1 = '帮我查报错';
    const step2 = '帮我查报错\n\n<botmux_link_refs>L1=https://example.test</botmux_link_refs>';
    const step3 = `${step2}\n\n<botmux_skills mode="priority">- deploy</botmux_skills>`;

    writePromptContext('sess-chain', 'turn-chain', step0, '<sender name="U" />');
    expect(rekeyPromptContext('sess-chain', 'turn-chain', step0, step1)).toBe(true);
    expect(rekeyPromptContext('sess-chain', 'turn-chain', step1, step2)).toBe(true);
    expect(rekeyPromptContext('sess-chain', 'turn-chain', step2, step3)).toBe(true);

    expect(claimPromptContext('sess-chain', 'turn-chain', fingerprintPromptText(step0))).toBeUndefined();
    expect(claimPromptContext('sess-chain', 'turn-chain', fingerprintPromptText(step1))).toBeUndefined();
    expect(claimPromptContext('sess-chain', 'turn-chain', fingerprintPromptText(step2))).toBeUndefined();
    expect(claimPromptContext('sess-chain', 'turn-chain', fingerprintPromptText(step3))).toBe('<sender name="U" />');
  });

  it('rekey 遇到另一轮同指纹时回退 inline，并保留另一轮 sidecar', () => {
    const shared = '相同正文';
    writePromptContext('sess-rekey-dup', 'turn-A', shared, 'ENV_A');
    writePromptContext('sess-rekey-dup', 'turn-B', '旧正文', 'ENV_B');
    const result = rekeyPromptContextWithFallback({
      sessionId: 'sess-rekey-dup', turnId: 'turn-B',
      previousPtyText: '旧正文', nextPtyText: shared, hookEnvelope: 'ENV_B',
    });
    expect(result.content).toBe('ENV_B\n\n相同正文');
    expect(result.hookEnvelope).toBeUndefined();
    expect(claimByPrompt('sess-rekey-dup', 'turn-A', shared)).toBe('ENV_A');
    expect(claimByPrompt('sess-rekey-dup', 'turn-B', '旧正文')).toBeUndefined();
  });

  it('rekey 写盘失败时用 payload 信封回退完整 inline', () => {
    const blocked = join(tmpRoot, 'not-a-directory');
    writeFileSync(blocked, 'x');
    process.env.SESSION_DATA_DIR = blocked;
    const result = rekeyPromptContextWithFallback({
      sessionId: 'sess-rekey-io', turnId: 'turn-io',
      previousPtyText: 'before', nextPtyText: 'after', hookEnvelope: 'ENV_IO',
    });
    expect(result.content).toBe('ENV_IO\n\nafter');
    expect(result.hookEnvelope).toBeUndefined();
  });

  it('rekey 正文未变但 sidecar 丢失时按最终正文重建', () => {
    const result = rekeyPromptContextWithFallback({
      sessionId: 'sess-rekey-missing', turnId: 'turn-missing',
      previousPtyText: 'same', nextPtyText: 'same', hookEnvelope: 'ENV_MISSING',
    });
    expect(result.hookEnvelope).toBe('ENV_MISSING');
    expect(claimByPrompt('sess-rekey-missing', 'turn-missing', 'same')).toBe('ENV_MISSING');
  });

  it('maintains single-sidecar-per-turn invariant when writePromptContext rebuilds the same turnId', () => {
    const prefix = '这是一个超过三十个字符的相同前缀用于验证重建替换逻辑';
    const first = `${prefix} 版本一`;
    const second = `${prefix} 版本二`;
    writePromptContext('sess-rebuild', 'turn-same', first, 'OLD_ENV');
    writePromptContext('sess-rebuild', 'turn-same', second, 'NEW_ENV');

    // Old file was unlinked on rebuild; prefix fallback and rekey see exactly 1 file.
    expect(claimPromptContext('sess-rebuild', 'turn-same', fingerprintPromptText(first))).toBeUndefined();
    expect(rekeyPromptContext('sess-rebuild', 'turn-same', second, `${second} tail`)).toBe(true);
    expect(claimByPrompt('sess-rebuild', 'turn-same', `${second} tail`)).toBe('NEW_ENV');
  });
});

describe('首轮 hook 没跑成时的固定声明', () => {
  const RULES = '<botmux_routing>规则</botmux_routing>\n\n<session_id>sess-1</session_id>';
  const REMINDER = '<botmux_reminder>提醒</botmux_reminder>';
  const claimNext = (turnId: string, fits: (envelope: string) => boolean = () => true) => {
    writePromptContext('sess-1', turnId, `正文 ${turnId}`, REMINDER);
    const claimed = claimPromptContextAmongTurnsCandidates('sess-1', [turnId], buildHookPromptKeyCandidates(`正文 ${turnId}`))!;
    return withUndeliveredSessionRules('sess-1', claimed, fits);
  };

  it('由下一轮带上，只补一次，且不重放首轮自己的上下文', () => {
    writePromptContext('sess-1', 'opening', '首轮', `${RULES}\n\n<sender name="A" />`);
    expect(claimNext('turn-2')).toBe(`${RULES}\n\n${REMINDER}`);
    expect(claimNext('turn-3')).toBe(REMINDER);
  });

  it('下一轮放不下就留给再下一轮', () => {
    writePromptContext('sess-1', 'opening', '首轮', RULES);
    expect(claimNext('turn-2', () => false)).toBe(REMINDER);
    expect(claimNext('turn-3')).toBe(`${RULES}\n\n${REMINDER}`);
  });

  it('首轮正常送达后不留下任何可补的东西；其他轮和其他会话的 sidecar 不会被当成规则', () => {
    writePromptContext('sess-1', 'opening', '首轮', RULES);
    const opening = claimPromptContextAmongTurnsCandidates('sess-1', ['opening'], buildHookPromptKeyCandidates('首轮'))!;
    expect(withUndeliveredSessionRules('sess-1', opening, () => true)).toBe(RULES);
    writePromptContext('sess-1', 'queued', '排队中', '<botmux_reminder>另一轮</botmux_reminder>');
    writePromptContext('sess-2', 'opening', '首轮', RULES.replace('sess-1', 'sess-2'));
    expect(claimNext('turn-2')).toBe(REMINDER);
  });

  it('只有首轮的 sidecar 被认作带规则', () => {
    writePromptContext('sess-1', 'opening', '首轮', RULES);
    writePromptContext('sess-1', 'turn-2', '第二轮', REMINDER);
    expect(sessionRulesEnvelopeForTurn('sess-1', 'opening', '首轮')).toBe(RULES);
    expect(sessionRulesEnvelopeForTurn('sess-1', 'turn-2', '第二轮')).toBeUndefined();
    expect(sessionRulesEnvelopeForTurn('sess-1', 'absent', '首轮')).toBeUndefined();
  });

  it('隔天才来的下一轮仍能补上；普通轮的过期上下文照常清理', () => {
    writePromptContext('sess-1', 'opening', '首轮', RULES);
    writePromptContext('sess-1', 'stale', '没提交的一轮', REMINDER);
    const dir = join(tmpRoot, 'prompt-ctx', 'sess-1');
    const twoDaysAgo = Date.now() / 1000 - 48 * 3600;
    for (const file of readdirSync(dir)) utimesSync(join(dir, file), twoDaysAgo, twoDaysAgo);
    expect(claimNext('turn-2')).toBe(`${RULES}\n\n${REMINDER}`);
    expect(readdirSync(dir).filter(file => file.endsWith('.json'))).toEqual([]);
  });
});
