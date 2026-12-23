/**
 * groupOwnerNotice=false 时私聊建专属群开场消息的文本矩阵（纯函数，无 mock）。
 *
 * 守卫的不变量：
 *  1. 默认 / groupOwnerNotice=true：开场消息逐字保持历史形态 —— `📥 <at …></at> …`，
 *     仍走 sg.intro / sg.intro_forwarded 旧键（文案不钉死，钉的是键选择与 @ 结构）。
 *  2. groupOwnerNotice=false：开场消息**仍然生成**（它的 id 是首轮群内回复锚点），
 *     但全文绝不出现 `<at user_id=`；改用无主语的被动句式，中英文都自然。
 *  3. forwarded 与 inline fallback（含无文本占位）两条分支 × zh/en 全覆盖。
 *
 * 这个文件不依赖任何 vi.mock，因此同一份用例在 vitest 与 `bun test` 下都能跑。
 *
 * Run:
 *   bunx vitest run test/session-group-birth-intro.test.ts
 *   bun test test/session-group-birth-intro.test.ts
 */
import { describe, it, expect } from 'vitest';
import { buildSessionGroupIntroText } from '../src/core/session-group-birth.js';
import { t } from '../src/i18n/index.js';
import type { Locale } from '../src/i18n/index.js';

const OWNER = 'ou_sender_123';
const EXCERPT = '帮我修一下登录超时的 bug';

describe.each(['zh', 'en'] as Locale[])('buildSessionGroupIntroText (%s)', (locale) => {
  describe('mentionOwner=true（默认 / 显式开启）', () => {
    it('forwarded 分支保持历史 @ 前缀与旧文案键', () => {
      const text = buildSessionGroupIntroText({
        locale,
        senderOpenId: OWNER,
        mentionOwner: true,
        forwarded: true,
      });
      expect(text).toBe(
        `📥 <at user_id="${OWNER}"></at> ${t('sg.intro_forwarded', undefined, locale)}`,
      );
      expect(text).toContain(`<at user_id="${OWNER}"></at>`);
    });

    it('inline 分支保持历史 @ 前缀、旧文案键与摘录拼接', () => {
      const text = buildSessionGroupIntroText({
        locale,
        senderOpenId: OWNER,
        mentionOwner: true,
        forwarded: false,
        excerpt: EXCERPT,
      });
      expect(text).toBe(
        `📥 <at user_id="${OWNER}"></at> ${t('sg.intro', undefined, locale)}\n${EXCERPT}`,
      );
      expect(text.startsWith(`📥 <at user_id="${OWNER}"></at> `)).toBe(true);
    });

    it('inline 无文本时沿用 sg.intro_no_text 占位', () => {
      const text = buildSessionGroupIntroText({
        locale,
        senderOpenId: OWNER,
        mentionOwner: true,
        forwarded: false,
      });
      expect(text).toContain(t('sg.intro_no_text', undefined, locale));
      expect(text).toContain(`<at user_id="${OWNER}"></at>`);
    });
  });

  describe('mentionOwner=false（groupOwnerNotice: false）', () => {
    it('forwarded 分支：无任何 at 标签，使用无 @ 文案键', () => {
      const text = buildSessionGroupIntroText({
        locale,
        senderOpenId: OWNER,
        mentionOwner: false,
        forwarded: true,
      });
      expect(text).toBe(`📥 ${t('sg.intro_forwarded_no_mention', undefined, locale)}`);
      expect(text).not.toContain('<at');
      expect(text).not.toContain('user_id=');
      expect(text).not.toContain(OWNER);
      // 消息本体仍在（锚点不能丢），不是空串或只剩 emoji。
      expect(text.length).toBeGreaterThan('📥 '.length);
      expect(text.trim()).not.toBe('📥');
    });

    it('inline 分支：无 at 标签，无 @ 引导句 + 摘录完整保留', () => {
      const text = buildSessionGroupIntroText({
        locale,
        senderOpenId: OWNER,
        mentionOwner: false,
        forwarded: false,
        excerpt: EXCERPT,
      });
      expect(text).toBe(`📥 ${t('sg.intro_no_mention', undefined, locale)}\n${EXCERPT}`);
      expect(text).not.toContain('<at');
      expect(text).not.toContain('user_id=');
      expect(text).toContain(EXCERPT);
    });

    it('inline 无文本时仍保留非文本占位句', () => {
      const text = buildSessionGroupIntroText({
        locale,
        senderOpenId: OWNER,
        mentionOwner: false,
        forwarded: false,
      });
      expect(text).not.toContain('<at');
      expect(text).toContain(t('sg.intro_no_text', undefined, locale));
    });

    it('文案首词不依赖被去掉的 @ 主语：英文必须是大写被动句而非小写动词开头', () => {
      const text = buildSessionGroupIntroText({
        locale,
        mentionOwner: false,
        forwarded: locale === 'en',
        excerpt: EXCERPT,
      });
      const body = text.replace(/^📥\s*/, '');
      if (locale === 'en') {
        expect(body).toMatch(/^This conversation was started/);
        expect(body).not.toMatch(/^started this conversation/);
      } else {
        expect(body).toContain('本次会话由私聊发起');
      }
    });
  });

  it('mentionOwner=true 但缺少 open id 时降级为纯文本，绝不产出 user_id="undefined"', () => {
    const text = buildSessionGroupIntroText({
      locale,
      mentionOwner: true,
      forwarded: true,
    });
    expect(text).not.toContain('<at');
    expect(text).not.toContain('undefined');
  });
});

describe('buildSessionGroupIntroText 内联摘录上限', () => {
  // 行为契约：摘录按码点截断到历史上限 500，且 astral 字符（代理对）不被切开。
  function excerptOf(text: string): string {
    const nl = text.indexOf('\n');
    return nl === -1 ? '' : text.slice(nl + 1);
  }

  it('600 个 ASCII 码点截到 500', () => {
    const text = buildSessionGroupIntroText({
      locale: 'zh', mentionOwner: false, forwarded: false, excerpt: 'a'.repeat(600),
    });
    const excerpt = excerptOf(text);
    expect(Array.from(excerpt)).toHaveLength(500);
    expect(excerpt).toBe('a'.repeat(500));
  });

  it('500 个码点不截断，501 个截到 500', () => {
    const at500 = excerptOf(buildSessionGroupIntroText({
      locale: 'en', mentionOwner: true, forwarded: false, excerpt: 'b'.repeat(500),
    }));
    const at501 = excerptOf(buildSessionGroupIntroText({
      locale: 'en', mentionOwner: true, forwarded: false, excerpt: 'b'.repeat(501),
    }));
    expect(Array.from(at500)).toHaveLength(500);
    expect(Array.from(at501)).toHaveLength(500);
  });

  it('600 个 emoji（每字符一个码点/两个 UTF-16 单元）截断后无孤立代理', () => {
    const text = buildSessionGroupIntroText({
      locale: 'zh', mentionOwner: false, forwarded: false, excerpt: '😀'.repeat(600),
    });
    const excerpt = excerptOf(text);
    expect(Array.from(excerpt)).toHaveLength(500);
    // 没有孤立高/低代理项：每个码点都能被 Array.from 还原成完整 emoji。
    expect(excerpt).toBe('😀'.repeat(500));
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(excerpt)).toBe(false);
  });
});
