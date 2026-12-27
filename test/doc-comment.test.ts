import { describe, expect, it } from 'vitest';

import {
  parseDocRef,
  chunkCommentText,
  DOC_COMMENT_MAX_CHARS,
  BOT_AUTHORED_MAX,
  markBotAuthoredReply,
  isBotAuthoredReply,
  hasBotSentinel,
  commentTriggerAllowed,
  polledReplyTriggerAllowed,
  BOT_REPLY_SENTINEL,
} from '../src/im/lark/doc-comment.js';

describe('parseDocRef', () => {
  it('parses a docx URL', () => {
    expect(parseDocRef('https://xxx.feishu.cn/docx/AbCd1234efGH5678ijKL')).toEqual({ kind: 'docx', token: 'AbCd1234efGH5678ijKL' });
  });
  it('parses a wiki URL', () => {
    expect(parseDocRef('https://xxx.feishu.cn/wiki/WnodeTOKEN1234567890')).toEqual({ kind: 'wiki', token: 'WnodeTOKEN1234567890' });
  });
  it('parses sheets / base / docs URLs', () => {
    expect(parseDocRef('https://x.feishu.cn/sheets/SHEETtoken1234567890')?.kind).toBe('sheets');
    expect(parseDocRef('https://x.feishu.cn/base/BASEtoken12345678901')?.kind).toBe('base');
    expect(parseDocRef('https://x.feishu.cn/docs/OLDdoctoken1234567890')?.kind).toBe('docs');
  });
  it('treats a bare long token as docx', () => {
    expect(parseDocRef('AbCd1234efGH5678ijKL')).toEqual({ kind: 'docx', token: 'AbCd1234efGH5678ijKL' });
  });
  it('returns null for unrecognizable input', () => {
    expect(parseDocRef('hello world')).toBeNull();
    expect(parseDocRef('short')).toBeNull();
  });
  it('ignores query strings and trailing path', () => {
    expect(parseDocRef('https://x.feishu.cn/docx/AbCd1234efGH5678ijKL?from=share')?.token).toBe('AbCd1234efGH5678ijKL');
  });
});

describe('chunkCommentText', () => {
  it('returns a single chunk when under the cap', () => {
    expect(chunkCommentText('hello')).toEqual(['hello']);
  });
  it('splits long text into multiple chunks under the cap', () => {
    const long = 'x'.repeat(DOC_COMMENT_MAX_CHARS * 2 + 100);
    const chunks = chunkCommentText(long);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(DOC_COMMENT_MAX_CHARS);
    expect(chunks.join('')).toBe(long);
  });
  it('prefers breaking on newline boundaries', () => {
    const head = 'a'.repeat(DOC_COMMENT_MAX_CHARS - 50);
    const tail = 'b'.repeat(200);
    const chunks = chunkCommentText(`${head}\n${tail}`);
    expect(chunks[0]).toBe(head);
  });
  it.each([0, -1, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.5, 2.5])(
    'rejects invalid max=%s with RangeError',
    (badMax) => {
      expect(() => chunkCommentText('hello world', badMax)).toThrow(RangeError);
      expect(() => chunkCommentText('', badMax)).toThrow(RangeError);
    },
  );
  it('never splits a UTF-16 emoji surrogate pair across hard-cut chunk boundaries', () => {
    // 4 ASCII chars + '😀' (2 code units at index 4..5) + 'ef' => cut=5 falls inside the surrogate pair
    const text = 'abcd😀ef';
    const chunks = chunkCommentText(text, 5);
    expect(chunks).toEqual(['abcd', '😀ef']);
    expect(chunks.join('')).toBe(text);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(5);
      // No lone high or low surrogates
      expect(chunk).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
  });
  it('never splits CJK Extension B surrogate pairs or dense emoji streams', () => {
    const text = '甲乙丙𠀀丁戊🚀🎉🔥✨🌟';
    const chunks = chunkCommentText(text, 5);
    expect(chunks.join('')).toBe(text);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(5);
      expect(chunk).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
  });
  it('handles max=1 with surrogate pairs without infinite loop or splitting', () => {
    const text = 'a😀b';
    const chunks = chunkCommentText(text, 1);
    expect(chunks).toEqual(['a', '😀', 'b']);
    expect(chunks.join('')).toBe(text);
  });
});

describe('bot-authored reply tracking (self-loop guard)', () => {
  it('marks and detects a reply id', () => {
    expect(isBotAuthoredReply('reply_xyz_unique_1')).toBe(false);
    markBotAuthoredReply('reply_xyz_unique_1');
    expect(isBotAuthoredReply('reply_xyz_unique_1')).toBe(true);
  });
  it('ignores empty ids', () => {
    markBotAuthoredReply('');
    expect(isBotAuthoredReply('')).toBe(false);
    expect(isBotAuthoredReply(undefined)).toBe(false);
  });
  it('deduplicates repeated ids without crowding out window and evicts oldest in FIFO order', () => {
    const prefix = 'fifo_dedup_reply_';
    for (let i = 0; i < BOT_AUTHORED_MAX; i += 1) {
      markBotAuthoredReply(`${prefix}${i}`);
    }
    expect(isBotAuthoredReply(`${prefix}0`)).toBe(true);
    expect(isBotAuthoredReply(`${prefix}${BOT_AUTHORED_MAX - 1}`)).toBe(true);

    // Repeating an already-tracked id more than BOT_AUTHORED_MAX times must not evict older ids
    for (let i = 0; i < BOT_AUTHORED_MAX + 50; i += 1) {
      markBotAuthoredReply(`${prefix}${BOT_AUTHORED_MAX - 1}`);
    }
    expect(isBotAuthoredReply(`${prefix}0`)).toBe(true);
    expect(isBotAuthoredReply(`${prefix}1`)).toBe(true);

    // One new unique id pushes the window over BOT_AUTHORED_MAX and evicts the oldest (fifo_dedup_reply_0)
    markBotAuthoredReply(`${prefix}${BOT_AUTHORED_MAX}`);
    expect(isBotAuthoredReply(`${prefix}0`)).toBe(false);
    expect(isBotAuthoredReply(`${prefix}1`)).toBe(true);
    expect(isBotAuthoredReply(`${prefix}${BOT_AUTHORED_MAX}`)).toBe(true);
  });
  it('detects the invisible sentinel in bot-authored text', () => {
    expect(hasBotSentinel(`some reply${BOT_REPLY_SENTINEL}`)).toBe(true);
    expect(hasBotSentinel('a normal user comment')).toBe(false);
    expect(hasBotSentinel(undefined)).toBe(false);
  });
});

describe('commentTriggerAllowed (mention-only trigger gate)', () => {
  const SELF = 'ou_selfbot';

  it("'all' mode triggers on any comment, regardless of mentions", () => {
    expect(commentTriggerAllowed('all', [], SELF)).toBe(true);
    expect(commentTriggerAllowed('all', ['ou_someone_else'], SELF)).toBe(true);
    // even when the bot's own open_id isn't known yet
    expect(commentTriggerAllowed('all', [], undefined)).toBe(true);
  });

  it("'mention-only' triggers when the comment @s this bot", () => {
    expect(commentTriggerAllowed('mention-only', [SELF], SELF)).toBe(true);
    expect(commentTriggerAllowed('mention-only', ['ou_other', SELF], SELF)).toBe(true);
  });

  it("'mention-only' does NOT trigger when the comment only @s other people (the reported bug)", () => {
    // 用户报的现象：评论只 @ 同事、没 @bot，却被触发。根因是早先信了事件级
    // is_mentioned（=「有任意 @」）。这里证明仅按正文 @person 列表判定后不再误触发。
    expect(commentTriggerAllowed('mention-only', ['ou_qiaoxiang'], SELF)).toBe(false);
    expect(commentTriggerAllowed('mention-only', ['ou_a', 'ou_b'], SELF)).toBe(false);
  });

  it("'mention-only' does NOT trigger when the comment @s nobody", () => {
    expect(commentTriggerAllowed('mention-only', [], SELF)).toBe(false);
  });

  it("'mention-only' drops conservatively when the bot's own open_id is unknown", () => {
    // 启动期 open_id 尚未探到：宁可漏触发也不误触发（调用方会先 await ensureBotOpenId）。
    expect(commentTriggerAllowed('mention-only', [SELF], undefined)).toBe(false);
    expect(commentTriggerAllowed('mention-only', [SELF], '')).toBe(false);
  });
});
describe('owner-mention 触发（替身语义）', () => {
  const SELF = 'ou_selfbot';
  const OWNER = 'ou_owner';

  it('WS 闸 commentTriggerAllowed：@ 了负责人或 @ 了本 bot 才放行', () => {
    expect(commentTriggerAllowed('owner-mention', [OWNER], SELF, OWNER)).toBe(true);
    expect(commentTriggerAllowed('owner-mention', [SELF], SELF, OWNER)).toBe(true);
    expect(commentTriggerAllowed('owner-mention', ['ou_other', OWNER], SELF, OWNER)).toBe(true);
  });

  it('WS 闸：没 @ 负责人/本 bot 的普通评论不放行；负责人缺失时保守拒绝', () => {
    expect(commentTriggerAllowed('owner-mention', ['ou_stranger'], SELF, OWNER)).toBe(false);
    expect(commentTriggerAllowed('owner-mention', [], SELF, OWNER)).toBe(false);
    expect(commentTriggerAllowed('owner-mention', [OWNER], SELF, undefined)).toBe(false);
  });

  it('轮询谓词 polledReplyTriggerAllowed：all 恒真、mention-only 不靠轮询恒假', () => {
    expect(polledReplyTriggerAllowed('all', [], SELF, OWNER)).toBe(true);
    expect(polledReplyTriggerAllowed('all', ['ou_x'], undefined, undefined)).toBe(true);
    expect(polledReplyTriggerAllowed('mention-only', [SELF], SELF, OWNER)).toBe(false);
    expect(polledReplyTriggerAllowed('mention-only', [OWNER], SELF, OWNER)).toBe(false);
  });

  it('轮询谓词 owner-mention：@负责人/@本bot 投递，普通评论不投递，缺 owner 保守不投递', () => {
    expect(polledReplyTriggerAllowed('owner-mention', [OWNER], SELF, OWNER)).toBe(true);
    expect(polledReplyTriggerAllowed('owner-mention', [SELF], SELF, OWNER)).toBe(true);
    expect(polledReplyTriggerAllowed('owner-mention', ['ou_coworker'], SELF, OWNER)).toBe(false);
    expect(polledReplyTriggerAllowed('owner-mention', [], SELF, OWNER)).toBe(false);
    expect(polledReplyTriggerAllowed('owner-mention', [OWNER], SELF, undefined)).toBe(false);
  });
});
