import { describe, expect, it } from 'vitest';
import { CARD_UPGRADE_FALLBACK, isUpgradeFallbackCardContent } from '../src/im/lark/message-parser.js';

const marker = CARD_UPGRADE_FALLBACK;

describe('isUpgradeFallbackCardContent', () => {
  it('recognizes a marker-only Schema 2.0 placeholder', () => {
    const card = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: marker }] } });
    expect(isUpgradeFallbackCardContent(card)).toBe(true);
  });

  it('treats a bare alt-less image line plus the notice as the placeholder', () => {
    const card = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'img', img_key: 'img_v3_x' }, { tag: 'markdown', content: marker }] },
    });
    expect(isUpgradeFallbackCardContent(card)).toBe(true);
  });

  it('recognizes a user_dsl-wrapped placeholder by unwrapping the inner card (R6-1)', () => {
    const inner = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: marker }] } });
    const wrapped = JSON.stringify({ user_dsl: inner });
    expect(isUpgradeFallbackCardContent(wrapped)).toBe(true);
    // A wrapped real card is still not a placeholder.
    const realInner = JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: '发布步骤：构建、灰度' }] },
    });
    expect(isUpgradeFallbackCardContent(JSON.stringify({ user_dsl: realInner }))).toBe(false);
  });

  it('decodes unicode-escaped marker text before classifying (R8-3)', () => {
    // Raw card JSON whose notice is encoded with standard \uXXXX escapes.
    const escaped = '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"\\u8bf7\\u5347\\u7ea7\\u81f3\\u6700\\u65b0\\u7248\\u672c\\u5ba2\\u6237\\u7aef"}]}}';
    expect(escaped).toContain('\\u8bf7');
    expect(isUpgradeFallbackCardContent(escaped)).toBe(true);
  });

  it('recognizes the established fixed suffix template (repo fixtures)', () => {
    expect(isUpgradeFallbackCardContent('请升级至最新版本客户端，以查看内容')).toBe(true);
    expect(isUpgradeFallbackCardContent('请升级至最新版本客户端，以查看内容。')).toBe(true);
    // Attached media prefix on the same line, as group-context's canonical guard.
    expect(isUpgradeFallbackCardContent('[图片 1] 请升级至最新版本客户端，以查看内容')).toBe(true);
    // Independent bare image line plus the suffixed notice.
    const card = JSON.stringify({
      schema: '2.0',
      body: {
        elements: [
          { tag: 'img', img_key: 'img_v3_x' },
          { tag: 'markdown', content: '请升级至最新版本客户端，以查看内容' },
        ],
      },
    });
    expect(isUpgradeFallbackCardContent(card)).toBe(true);
  });

  it('does not swallow a real single-line card that starts with the notice phrase', () => {
    const sentence = `${marker}后，可在历史页查看审批详情与发布人`;
    expect(isUpgradeFallbackCardContent(sentence)).toBe(false);
    const card = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: sentence }] } });
    expect(isUpgradeFallbackCardContent(card)).toBe(false);
  });

  it('keeps a rich release card that merely quotes the notice', () => {
    const card = JSON.stringify({
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '发布单 #123' } },
      body: {
        elements: [
          { tag: 'markdown', content: '发布步骤：构建、灰度、全量' },
          { tag: 'markdown', content: `旧客户端会显示「${marker}」，但本卡有真实步骤。` },
        ],
      },
    });
    expect(isUpgradeFallbackCardContent(card)).toBe(false);
  });

  it('returns false for unrelated content', () => {
    expect(isUpgradeFallbackCardContent('{"schema":"2.0","body":{"elements":[]}}')).toBe(false);
    expect(isUpgradeFallbackCardContent('普通文本')).toBe(false);
  });
});
