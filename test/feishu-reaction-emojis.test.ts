import { describe, expect, it } from 'vitest';
import {
  FEISHU_REACTION_EMOJIS,
  feishuReactionDocsUrl,
  feishuReactionEmojiLabel,
  getRecommendedFeishuReactionEmojis,
  lookupFeishuReactionEmoji,
  suggestFeishuReactionEmojiCase,
} from '../src/core/feishu-reaction-emojis.js';
import { PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE } from '../src/core/personal-substitute-config.js';
import { parseReactionEmoji } from '../src/core/reaction-emoji.js';

describe('Feishu reaction emoji catalog', () => {
  it('provides 35 to 50 unique official emoji codes compatible with both validators', () => {
    expect(FEISHU_REACTION_EMOJIS.length).toBeGreaterThanOrEqual(35);
    expect(FEISHU_REACTION_EMOJIS.length).toBeLessThanOrEqual(50);

    const exactCodes = new Set<string>();
    const lowerCodes = new Set<string>();
    for (const entry of FEISHU_REACTION_EMOJIS) {
      expect(exactCodes.has(entry.code), `duplicate code ${entry.code}`).toBe(false);
      expect(lowerCodes.has(entry.code.toLowerCase()), `case collision ${entry.code}`).toBe(false);
      exactCodes.add(entry.code);
      lowerCodes.add(entry.code.toLowerCase());

      expect(entry.zh.trim().length, `empty zh label for ${entry.code}`).toBeGreaterThan(0);
      expect(entry.en.trim().length, `empty en label for ${entry.code}`).toBeGreaterThan(0);
      expect(
        PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE.test(entry.code),
        `${entry.code} must satisfy PERSONAL_SUBSTITUTE_REACTION_EMOJI_RE`,
      ).toBe(true);
      expect(
        parseReactionEmoji(entry.code),
        `${entry.code} must satisfy parseReactionEmoji`,
      ).toEqual({ ok: true, value: entry.code });
    }
  });

  it('performs strictly case-sensitive lookup and excludes non-existent codes', () => {
    expect(lookupFeishuReactionEmoji('Get')).toMatchObject({ code: 'Get', zh: '收到' });
    expect(lookupFeishuReactionEmoji(' OnIt ')).toMatchObject({ code: 'OnIt', zh: '处理中' });
    expect(lookupFeishuReactionEmoji('GoGoGo')).toMatchObject({ code: 'GoGoGo', zh: '冲鸭' });
    expect(lookupFeishuReactionEmoji('DONE')).toMatchObject({ code: 'DONE', zh: '完成' });
    expect(lookupFeishuReactionEmoji('CheckMark')).toMatchObject({ code: 'CheckMark' });
    expect(lookupFeishuReactionEmoji('Fire')).toMatchObject({ code: 'Fire' });
    expect(lookupFeishuReactionEmoji('ThumbsDown')).toMatchObject({ code: 'ThumbsDown' });
    expect(lookupFeishuReactionEmoji('GLANCE')).toMatchObject({ code: 'GLANCE', zh: '偷看 / 瞟一眼', en: 'Glance', glyph: '😒' });
    expect(lookupFeishuReactionEmoji('ERROR')).toMatchObject({ code: 'ERROR', zh: '呃 / 黑线', en: 'Errr', glyph: '😅' });

    // Wrong case must never match exact lookup.
    for (const wrongCase of ['get', 'GET', 'onit', 'ONIT', 'done', 'Done', 'gogogo', 'FIRE', 'THUMBSDOWN', 'checkmark']) {
      expect(lookupFeishuReactionEmoji(wrongCase), `expected miss for ${wrongCase}`).toBeUndefined();
    }
    // Non-official Feishu codes must not appear in the catalog.
    for (const invalid of ['', '   ', 'EYES', 'Eyes', 'FutureReaction']) {
      expect(lookupFeishuReactionEmoji(invalid), `expected miss for ${invalid}`).toBeUndefined();
    }
  });

  it('suggests canonical casing only when exact lookup misses and case-insensitive lookup hits', () => {
    expect(suggestFeishuReactionEmojiCase('get')?.code).toBe('Get');
    expect(suggestFeishuReactionEmojiCase('done')?.code).toBe('DONE');
    expect(suggestFeishuReactionEmojiCase('onit')?.code).toBe('OnIt');
    expect(suggestFeishuReactionEmojiCase('gogogo')?.code).toBe('GoGoGo');
    expect(suggestFeishuReactionEmojiCase('FIRE')?.code).toBe('Fire');
    expect(suggestFeishuReactionEmojiCase('checkmark')?.code).toBe('CheckMark');
    expect(suggestFeishuReactionEmojiCase('thumbsdown')?.code).toBe('ThumbsDown');

    // Exact matches and unknown codes produce no correction suggestion.
    expect(suggestFeishuReactionEmojiCase('Get')).toBeUndefined();
    expect(suggestFeishuReactionEmojiCase('DONE')).toBeUndefined();
    expect(suggestFeishuReactionEmojiCase('Fire')).toBeUndefined();
    expect(suggestFeishuReactionEmojiCase('FutureReaction')).toBeUndefined();
    expect(suggestFeishuReactionEmojiCase('')).toBeUndefined();
  });

  it('returns ordered role-specific quick-pick recommendations', () => {
    const processingCodes = getRecommendedFeishuReactionEmojis('processing').map(entry => entry.code);
    for (const required of ['Get', 'OnIt', 'GoGoGo', 'Typing', 'OK']) {
      expect(processingCodes).toContain(required);
    }

    const doneCodes = getRecommendedFeishuReactionEmojis('done').map(entry => entry.code);
    for (const required of ['DONE', 'THUMBSUP', 'CheckMark', 'OK', 'THANKS']) {
      expect(doneCodes).toContain(required);
    }

    const entry = lookupFeishuReactionEmoji('OnIt')!;
    expect(feishuReactionEmojiLabel(entry, 'zh')).toBe('处理中');
    expect(feishuReactionEmojiLabel(entry, 'en')).toBe('On it');
  });

  it('formats the official Feishu emoji reference URL by locale', () => {
    expect(feishuReactionDocsUrl('zh')).toBe(
      'https://open.feishu.cn/document/server-docs/im-v1/message-reaction/emojis-introduce?lang=zh-CN',
    );
    expect(feishuReactionDocsUrl('en')).toBe(
      'https://open.feishu.cn/document/server-docs/im-v1/message-reaction/emojis-introduce?lang=en-US',
    );
  });
});
