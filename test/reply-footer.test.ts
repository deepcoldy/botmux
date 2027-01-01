import { describe, it, expect } from 'vitest';
import { buildReplyCardFooter, buildReplyCardFooterElements, buildCanonicalFinalReplyCard, buildContextualReplyCard, buildMarkdownCard, buildBtwReplyCard, cardUsageFooterSegment, cardUsageRuntimeSegment, type CardUsageSnapshot } from '../src/im/lark/md-card.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { normalizeReplyCardRenderSnapshot } from '../src/cli/reply-card-render-normalize.js';
import { REPLY_CARD_FOOTER_MARKER } from '../src/im/lark/reply-card-footer-signature.js';
import { isUnsignedReplyFooterLine, measureReplyTiming, normalizeReplyFooterSessionName, replyFooterPresentation, REPLY_FOOTER_SESSION_NAME_DELIMITER, REPLY_FOOTER_SESSION_NAME_MAX_CHARS, stripReplyFooterSessionName, hasReplyFooterSessionName } from '../src/services/reply-card-render.js';
const D = REPLY_FOOTER_SESSION_NAME_DELIMITER;
import { normalizeCardUsageSnapshot } from '../src/cli/card-usage-normalize.js';
import { markGroupContextCardPurpose, projectGroupContextCard } from '../src/im/lark/group-context-card.js';
import { buildTurnTerminalFooterPatch } from '../src/im/lark/card-builder.js';
import { REPLY_FOOTER_KEYS, normalizeReplyFooter, projectSendUsageSnapshot, renderReplyFooterTemplate, replyFooterTemplateRequirements, selectFooterUsageFields } from '../src/services/reply-footer.js';
import { t } from '../src/i18n/index.js';

const facts: CardUsageSnapshot = {
  context: { usedTokens: 100, windowTokens: 1000 }, tokens: { in: 10, out: 20 },
  model: 'gpt-6.1-sol', reasoningEffort: 'medium', modelBackendVariant: 'max',
};
const opts = { brand: 'SIGNATURE', recipientOpenIds: ['ou_test'], executionDurationMs: 5000, waitingDurationMs: 1000, locale: 'en' as const };

describe('reply footer display policy', () => {
  it.each(['selected', 'last-execution'] as const)('hides only the %s qualifier across locales and model labels, including serialized retries', source => {
    for (const locale of ['zh', 'en'] as const) for (const mapped of [false, true]) {
      const usage: CardUsageSnapshot = { ...facts, reasoningEffortSource: source,
        ...(mapped ? { modelDisplayName: 'Friendly Model', modelDisplayNameModel: facts.model } : {}) };
      const original = structuredClone(usage);
      const suffix = t(source === 'selected' ? 'card.usage.effort_selected' : 'card.usage.effort_last_execution',
        { effort: '' }, locale).trim();
      const shown = buildReplyCardFooter({ ...opts, locale, usage });
      expect(shown?.content).toContain(suffix);
      const presentation = { footerPreferences: { replyFooterEffortSource: false } };
      const snapshot = normalizeReplyCardRenderSnapshot(JSON.parse(JSON.stringify({ usage, ...presentation })))!;
      expect(snapshot.footerPreferences.replyFooterEffortSource).toBe(false);
      const hidden = buildReplyCardFooter({ ...opts, locale, usage: snapshot.usage, presentation: snapshot });
      expect(hidden?.content).not.toContain(suffix);
      expect(hidden?.content).toContain(mapped ? 'Friendly' : facts.model!);
      expect(hidden?.content?.toLowerCase()).toContain('medium');
      expect(hidden?.content).toContain('SIGNATURE');
      expect(hidden?.content).toContain(cardUsageFooterSegment(usage, locale)!);
      expect(hidden?.content).toContain('ou_test');
      if (!mapped) expect(hidden?.content).toContain('Max');
      const restored = buildReplyCardFooter({ ...opts, locale, usage, presentation: { footerPreferences: { replyFooterEffortSource: true } } });
      expect(restored).toEqual(shown);
      expect(usage).toEqual(original);
      expect(snapshot.usage.reasoningEffortSource).toBe(source);
      for (const card of [
        buildCanonicalFinalReplyCard({ markdown: 'BODY', ...opts, locale, usage, presentation }),
        buildMarkdownCard('BODY', 'ou_test', 'SIGNATURE', locale, undefined, 'filesystem', usage, presentation),
      ]) {
        expect(card).toContain('BODY');
        expect(card).not.toContain(suffix);
        expect(card.toLowerCase()).toContain('medium');
      }
    }
  });

  it.each(['on', 'strict'] as const)('shows context sharing status %s on reply and live cards unless hidden', status => {
    for (const locale of ['zh', 'en'] as const) {
      const label = t(`card.context_sharing.${status}`, undefined, locale);
      const footer = (footerPreferences: object) => {
        // Frozen snapshots cross IPC as JSON before the send process renders them.
        const snapshot = normalizeReplyCardRenderSnapshot(JSON.parse(JSON.stringify(
          { usage: facts, footerPreferences, contextSharing: status })))!;
        return buildReplyCardFooter({ ...opts, locale, usage: snapshot.usage, presentation: snapshot })!.content;
      };
      const shown = footer({});
      expect(shown.split(' · ')).toContain(label);
      expect(shown).toContain(REPLY_CARD_FOOTER_MARKER);
      expect(shown.indexOf(label)).toBeLessThan(shown.indexOf('<at id=ou_test>'));
      expect(footer({ replyFooterContextSharing: false })).not.toContain(label);
      expect(footer({ replyFooterTemplate: '{model} | {contextSharing}' })).toContain(`| ${label}`);

      const live = (footerPreferences?: object) => buildStreamingCard('sid', 'om_root', '', 'title', '', 'idle', 'codex', 'hidden',
        undefined, undefined, undefined, undefined, locale, undefined, undefined, false, { ...facts, contextSharing: status },
        undefined, undefined, undefined, undefined, [], false, undefined, false, undefined, true, undefined, undefined, footerPreferences);
      expect(live()).toContain(label);
      expect(live({ replyFooterContextSharing: false })).not.toContain(label);
      expect(isUnsignedReplyFooterLine(`⏱ 5s · ${label}`)).toBe(true);
      expect(isUnsignedReplyFooterLine(label)).toBe(false);
    }
  });

  it('hides the off status on reply and live cards while keeping it in the frozen snapshot', () => {
    for (const locale of ['zh', 'en'] as const) {
      const label = t('card.context_sharing.off', undefined, locale);
      const snapshot = normalizeReplyCardRenderSnapshot(JSON.parse(JSON.stringify(
        { usage: facts, footerPreferences: {}, contextSharing: 'off' })))!;
      // 存储/IPC 仍保留 off（100% 向后兼容），只是渲染层不展示。
      expect(snapshot.contextSharing).toBe('off');
      const footer = buildReplyCardFooter({ ...opts, locale, usage: snapshot.usage, presentation: snapshot })!.content;
      expect(footer).not.toContain(label);
      expect(footer).not.toMatch(/漏读提示|Missed-msg hint/);
      const live = buildStreamingCard('sid', 'om_root', '', 'title', '', 'idle', 'codex', 'hidden',
        undefined, undefined, undefined, undefined, locale, undefined, undefined, false, { ...facts, contextSharing: 'off' },
        undefined, undefined, undefined, undefined, [], false, undefined, false, undefined, true, undefined, undefined, undefined);
      expect(live).not.toContain(label);
      expect(live).not.toMatch(/漏读提示|Missed-msg hint/);
    }
  });

  it('collapses an empty {contextSharing} template segment without residual separators or brackets', () => {
    const empty = { model: 'gpt-6.1-sol', contextSharing: null };
    expect(renderReplyFooterTemplate('{model} · {contextSharing}', empty)).toBe('gpt-6.1-sol');
    expect(renderReplyFooterTemplate('{contextSharing} · {model}', empty)).toBe('gpt-6.1-sol');
    expect(renderReplyFooterTemplate('({contextSharing})', empty)).toBeNull();
    expect(renderReplyFooterTemplate('[{contextSharing}] {model}', empty)).toBe('gpt-6.1-sol');
    expect(renderReplyFooterTemplate('{model} · {contextSharing}', {
      model: 'gpt-6.1-sol', contextSharing: '漏读提示：开',
    })).toBe('gpt-6.1-sol · 漏读提示：开');
  });

  it.each([
    ['zh', '漏读提示：开'],
    ['zh', '漏读提示：开（禁查历史）'],
    ['zh', '漏读提示：关'],
    ['zh', '上下文共享：开'],
    ['zh', '上下文共享：开（严格）'],
    ['zh', '上下文共享：关'],
    ['en', 'Missed-msg hint: on'],
    ['en', 'Missed-msg hint: on (no history)'],
    ['en', 'Missed-msg hint: off'],
    ['en', 'Context sharing: on'],
    ['en', 'Context sharing: on (strict)'],
    ['en', 'Context sharing: off'],
  ] as const)('recognizes the %s footer status line %j from new and legacy cards', (_locale, label) => {
    expect(isUnsignedReplyFooterLine(`⏱ 5s · ${label}`)).toBe(true);
    expect(isUnsignedReplyFooterLine(label)).toBe(false);
  });

  it('omits an unknown or absent context sharing status', () => {
    const shared = t('card.context_sharing.on', undefined, 'zh').split('：')[0]!;
    for (const contextSharing of [undefined, 'maybe', true]) {
      const snapshot = normalizeReplyCardRenderSnapshot({ usage: facts, footerPreferences: {}, contextSharing })!;
      expect(snapshot.contextSharing).toBeUndefined();
      expect(buildReplyCardFooter({ ...opts, locale: 'zh', usage: facts, presentation: snapshot })!.content).not.toContain(shared);
    }
  });

  it('does not invent an effort or leave source-only parentheses', () => {
    const usage: CardUsageSnapshot = { ...facts, reasoningEffort: undefined, reasoningEffortSource: 'selected' };
    expect(cardUsageRuntimeSegment(usage, 'zh', { showEffortSource: false })).toEqual(cardUsageRuntimeSegment(usage, 'zh'));
    expect(cardUsageRuntimeSegment({ ...usage, model: undefined }, 'zh', { showEffortSource: false })).toBeNull();
  });

  it('appends only the short session ID to each signed footer after a snapshot round trip', () => {
    const sessionId = 'a1b2c3d4-5678';
    const render = (presentation: ReturnType<typeof replyFooterPresentation>) => {
      const props = { brand: 'SIGNATURE', presentation };
      return [
        buildCanonicalFinalReplyCard({ ...props, markdown: 'BODY' }),
        buildContextualReplyCard({ ...props, title: 'TITLE', assistantLabel: 'BOT', assistantText: 'BODY' }),
        buildMarkdownCard('BODY', undefined, props.brand, 'en', undefined, 'filesystem', undefined, presentation),
        buildBtwReplyCard({ ...props, question: 'QUESTION', answer: 'BODY' }),
      ];
    };
    const defaults = replyFooterPresentation({}, sessionId);
    expect(defaults).toEqual({ footerPreferences: {} });
    expect(render(defaults)).toEqual(render({ footerPreferences: { replyFooterSession: false }, shortSessionId: 'a1b2c3d4' }));
    const presentation = replyFooterPresentation({ replyFooterSession: true }, sessionId);
    const serialized = JSON.stringify({ usage: facts, ...presentation });
    expect(serialized).not.toContain(sessionId);
    const snapshot = normalizeReplyCardRenderSnapshot(JSON.parse(serialized))!;
    expect(render(snapshot)).toEqual(render(presentation));
    for (const card of render(snapshot)) {
      const footer = JSON.parse(card).body.elements.find((e: any) => e.element_id === 'botmux_reply_footer');
      expect(footer.text_size).toBe('notation');
      expect(footer.content).toContain(REPLY_CARD_FOOTER_MARKER);
      expect(footer.content.replace(REPLY_CARD_FOOTER_MARKER, '')).toContain('SIGNATURE · sid: a1b2c3d4</font>');
    }
  });

  it('omits missing IDs without a dangling divider and allows a session-only footer', () => {
    const prefs = { replyFooterSession: true };
    for (const id of [undefined, '', null, 123, '   ', 'a b', 'a\u0000b', 'a\nb', 'id' + REPLY_CARD_FOOTER_MARKER, '<at>', '[x](y)', 'a\ud800']) {
      const presentation = replyFooterPresentation(prefs, id);
      expect(normalizeReplyCardRenderSnapshot({ usage: facts, footerPreferences: prefs, shortSessionId: id }))
        .not.toHaveProperty('shortSessionId');
      expect(buildReplyCardFooterElements({ brand: '', presentation })).toEqual([]);
      expect(buildReplyCardFooter({ ...opts, presentation })).toEqual(buildReplyCardFooter(opts));
    }
    const presentation = replyFooterPresentation(prefs, 'abc');
    expect(buildReplyCardFooter({ brand: '', presentation })?.content).toContain('sid: abc');
    expect(replyFooterPresentation(prefs, ' abc ').shortSessionId).toBe('abc');
    expect(replyFooterPresentation(prefs, '1234567😀').shortSessionId).toBe('1234567');
    expect(replyFooterPresentation(prefs, '123456😀z').shortSessionId).toBe('123456😀');
  });

  it('shows only the session name when there is one, freezing it across the IPC snapshot', () => {
    const prefs = { replyFooterSession: true };
    const presentation = replyFooterPresentation(prefs, 'a1b2c3d4-5678', '接口改造·v2');
    expect(presentation).toEqual({ footerPreferences: prefs, shortSessionId: 'a1b2c3d4', sessionName: '接口改造·v2' });
    const snapshot = normalizeReplyCardRenderSnapshot(JSON.parse(JSON.stringify({ usage: facts, ...presentation })))!;
    expect(snapshot.sessionName).toBe('接口改造·v2');
    const footer = buildReplyCardFooter({ ...opts, presentation: snapshot })!;
    const visible = footer.content.replace(REPLY_CARD_FOOTER_MARKER, '');
    expect(visible).toContain(` · ${D}接口改造·v2${D} · `);
    expect(visible).not.toContain('sid:');
    expect(visible.indexOf('接口改造·v2')).toBeLessThan(visible.indexOf('<at id=ou_test>'));
    // 有名字只显示名字；会话 ID 不合规、拿不到短 ID 时连名字也不显示（出口兜底要靠短 ID 换回）。
    expect(buildReplyCardFooter({ brand: '', presentation: replyFooterPresentation(prefs, undefined, '接口改造') })).toBeNull();
    const nameWithId = buildReplyCardFooter({ brand: '', presentation: snapshot })!;
    expect(nameWithId.content).toBe(`<font color='grey'>${D}接口改造·v2${D} ${REPLY_CARD_FOOTER_MARKER}</font>`);
    const compact = buildReplyCardFooter({ ...opts, presentation: { ...snapshot, footerPreferences: { ...prefs, replyFooterCompact: true } } })!;
    expect(compact.content).toContain(`${D}接口改造·v2${D}`);
    expect(compact.content).not.toContain('sid:');
    // 名字和短 ID 相同时只显示一次。
    const same = buildReplyCardFooter({ brand: '', presentation: replyFooterPresentation(prefs, 'a1b2c3d4-5678', 'a1b2c3d4') })!;
    expect(same.content).toBe(`<font color='grey'>sid: a1b2c3d4${REPLY_CARD_FOOTER_MARKER}</font>`);
  });

  it('falls back to the short ID when the session has no usable name', () => {
    const prefs = { replyFooterSession: true };
    for (const name of [undefined, null, '', '   ', 123, {}, '\u0000\u2063\n']) {
      const presentation = replyFooterPresentation(prefs, 'a1b2c3d4-5678', name);
      expect(presentation).not.toHaveProperty('sessionName');
      const content = buildReplyCardFooter({ ...opts, presentation })!.content.replace(REPLY_CARD_FOOTER_MARKER, '');
      expect(content).toContain(' · sid: a1b2c3d4 · ');
      expect(normalizeReplyCardRenderSnapshot({ usage: facts, footerPreferences: prefs, shortSessionId: 'a1b2c3d4', sessionName: name }))
        .not.toHaveProperty('sessionName');
    }
  });

  it('neutralizes Markdown, mentions, control characters and the footer marker in names', () => {
    const raw = `[点我](https://evil.example/x) <at id=ou_x></at> **粗** \`码\` _斜_ ~删~ # | !\\ a&b\n下一行\u0000${REPLY_CARD_FOOTER_MARKER}\u202e尾`;
    const name = normalizeReplyFooterSessionName(raw)!;
    expect(name).toBe('［点我］（https：//evil.example/x） ＜at id=ou＿…');
    expect(normalizeReplyFooterSessionName('<at id=ou_x></at> **粗**')).toBe('＜at id=ou＿x＞＜/at＞ ＊＊粗＊＊');
    const tail = normalizeReplyFooterSessionName(`｀码｀ _斜_ ~删~ # | !\\ a&b\n下一行\u0000${REPLY_CARD_FOOTER_MARKER}\u202e尾`);
    expect(tail).toBe('｀码｀ ＿斜＿ ～删～ ＃ ｜ ！＼ a＆b 下一行 尾');
    for (const forbidden of ['[', ']', '(', ')', '<', '>', '*', '`', '_', '~', '#', '|', '\\', '&', '\n', '\u0000', '\u202e', REPLY_CARD_FOOTER_MARKER, '://']) {
      expect(name).not.toContain(forbidden);
    }
    // 来自 IPC 的快照不可信，入口同样转义。
    const snapshot = normalizeReplyCardRenderSnapshot({ usage: facts, footerPreferences: { replyFooterSession: true }, sessionName: raw })!;
    expect(snapshot.sessionName).toBe(name);
    const footer = buildReplyCardFooter({ brand: '', presentation: { footerPreferences: { replyFooterSession: true }, shortSessionId: 'a1b2c3d4', sessionName: raw } })!;
    expect(footer.content).toBe(`<font color='grey'>${D}${name}${D} ${REPLY_CARD_FOOTER_MARKER}</font>`);
    expect(footer.content.split(REPLY_CARD_FOOTER_MARKER)).toHaveLength(2);
  });

  it('keeps a name-only footer apart from the signature so purpose markers and stripping round-trip', () => {
    const prefs = { replyFooterSession: true };
    const build = (name?: string) => buildCanonicalFinalReplyCard({ brand: '', markdown: '答复正文',
      presentation: replyFooterPresentation(prefs, 'a1b2c3d4-rest', name) });
    // 名字和签名之间隔一个空格，不连成 6 个 U+2063。
    expect(build('接口改造')).not.toMatch(/\u2063{5,7}/);
    for (const purpose of ['runtime', 'message', 'turn-message'] as const) {
      const named = markGroupContextCardPurpose(build('接口改造'), purpose);
      const plain = markGroupContextCardPurpose(build(), purpose);
      expect(projectGroupContextCard(named)?.kind).toBe(projectGroupContextCard(plain)?.kind);
      const stripped = stripReplyFooterSessionName(named, 'a1b2c3d4');
      expect(JSON.parse(stripped)).toEqual(JSON.parse(plain));
      expect(projectGroupContextCard(stripped)?.kind).toBe(projectGroupContextCard(plain)?.kind);
    }
    // 先去名再打用途标记，结果也一样。
    expect(JSON.parse(markGroupContextCardPurpose(stripReplyFooterSessionName(build('接口改造'), 'a1b2c3d4'), 'turn-message')))
      .toEqual(JSON.parse(markGroupContextCardPurpose(build(), 'turn-message')));
  });

  it('recognizes the name next to trailing invisible carriers and the legacy name-with-ID format', () => {
    const footer = (content: string) => JSON.stringify({ body: { elements: [{ tag: 'markdown', element_id: 'botmux_reply_footer', content }] } });
    const read = (card: string) => JSON.parse(card).body.elements[0].content as string;
    const carrier = '\u2063'.repeat(13);
    // 名字在页脚最后、后面紧跟上下文标记（12 个以上 U+2063）。
    expect(read(stripReplyFooterSessionName(footer(`<font color='grey'>ctx 1% ·${REPLY_CARD_FOOTER_MARKER} ${D}接口改造${D}${carrier}</font>`), 'a1b2c3d4')))
      .toBe(`<font color='grey'>ctx 1% ·${REPLY_CARD_FOOTER_MARKER} sid: a1b2c3d4${carrier}</font>`);
    // 名字后面还有收件人。
    expect(read(stripReplyFooterSessionName(footer(`<font color='grey'>ctx 1% ·${REPLY_CARD_FOOTER_MARKER} ${D}接口改造${D} · <at id=ou_x></at></font>`), 'a1b2c3d4')))
      .toBe(`<font color='grey'>ctx 1% ·${REPLY_CARD_FOOTER_MARKER} sid: a1b2c3d4 · <at id=ou_x></at></font>`);
    // 没给短 ID：名字连同前面的分隔符一起去掉。
    expect(read(stripReplyFooterSessionName(footer(`<font color='grey'>ctx 1% ·${REPLY_CARD_FOOTER_MARKER} ⏱ 3s · ${D}接口改造${D}</font>`))))
      .toBe(`<font color='grey'>ctx 1% ·${REPLY_CARD_FOOTER_MARKER} ⏱ 3s</font>`);
    // 旧格式自带短 ID，照旧换回。
    expect(read(stripReplyFooterSessionName(footer(`<font color='grey'>ctx 1% ·${REPLY_CARD_FOOTER_MARKER} ${D}接口改造${D} (sid: a1b2c3d4)</font>`), 'zzzzzzzz')))
      .toBe(`<font color='grey'>ctx 1% ·${REPLY_CARD_FOOTER_MARKER} sid: a1b2c3d4</font>`);
    // 签名标记和上下文标记本身不算会话名。
    const signedOnly = footer(`<font color='grey'>ctx 1% ·${REPLY_CARD_FOOTER_MARKER} sid: a1b2c3d4${carrier}</font>`);
    expect(stripReplyFooterSessionName(signedOnly, 'a1b2c3d4')).toBe(signedOnly);
  });

  it('does not mistake longer invisible prefixes for a moved footer signature', () => {
    const footer = (content: string) => JSON.stringify({ body: { elements: [{ tag: 'markdown', element_id: 'botmux_reply_footer', content }] } });
    for (const count of [5, 12]) {
      const content = `<font color='grey'>${'⁣'.repeat(count)}${D}接口改造${D}</font>`;
      // 5 个及更多 U+2063 是普通长分隔/上下文前缀，不是 purpose stamping
      // 产生的「4 个签名 + 2 个名字定界符」组合，不能据此去名。
      expect(stripReplyFooterSessionName(footer(content), 'a1b2c3d4')).toBe(footer(content));
    }
  });

  it('replaces only the footer session name with the short ID on outbound cards, leaving the body intact', () => {
    const prefs = { replyFooterSession: true };
    const presentation = replyFooterPresentation(prefs, 'a1b2c3d4-5678', '接口改造');
    const sid = replyFooterPresentation(prefs, 'a1b2c3d4-5678');
    for (const compactPrefs of [prefs, { ...prefs, replyFooterCompact: true }]) {
      const props = { brand: 'SIGNATURE', presentation: { ...presentation, footerPreferences: compactPrefs } };
      const withoutName = { brand: 'SIGNATURE', presentation: { ...sid, footerPreferences: compactPrefs } };
      const cards = [
        [buildCanonicalFinalReplyCard({ ...props, markdown: '正文提到接口改造' }), buildCanonicalFinalReplyCard({ ...withoutName, markdown: '正文提到接口改造' })],
        [buildBtwReplyCard({ ...props, question: 'Q', answer: 'A' }), buildBtwReplyCard({ ...withoutName, question: 'Q', answer: 'A' })],
        [buildMarkdownCard('正文', undefined, 'SIGNATURE', 'en', undefined, 'filesystem', undefined, props.presentation),
          buildMarkdownCard('正文', undefined, 'SIGNATURE', 'en', undefined, 'filesystem', undefined, withoutName.presentation)],
      ];
      for (const [named, plain] of cards) {
        expect(named).toContain('接口改造');
        expect(JSON.parse(stripReplyFooterSessionName(named, 'a1b2c3d4'))).toEqual(JSON.parse(plain));
        const bare = stripReplyFooterSessionName(named);
        expect(JSON.parse(bare)).not.toEqual(JSON.parse(named));
        expect(bare.match(/botmux_reply_footer[^}]*/)![0]).not.toContain('接口改造');
      }
    }
    // 没有会话名、不是卡片 JSON、正文里自带定界符的内容都原样返回。
    const plain = buildCanonicalFinalReplyCard({ brand: '', markdown: `正文 ${D}x${D} (sid: y)`, presentation: sid });
    expect(stripReplyFooterSessionName(plain)).toBe(plain);
    expect(stripReplyFooterSessionName(`text ${D}x${D} (sid: y)`)).toBe(`text ${D}x${D} (sid: y)`);
  });

  it('truncates long names by character without splitting surrogate pairs, idempotently', () => {
    const long = normalizeReplyFooterSessionName('名'.repeat(60))!;
    expect(Array.from(long)).toHaveLength(REPLY_FOOTER_SESSION_NAME_MAX_CHARS);
    expect(long.endsWith('…')).toBe(true);
    const emoji = normalizeReplyFooterSessionName('😀'.repeat(60))!;
    expect(Array.from(emoji)).toHaveLength(REPLY_FOOTER_SESSION_NAME_MAX_CHARS);
    expect(emoji).not.toMatch(/\p{Cs}/u);
    const exact = '名'.repeat(REPLY_FOOTER_SESSION_NAME_MAX_CHARS);
    expect(normalizeReplyFooterSessionName(exact)).toBe(exact);
    expect(normalizeReplyFooterSessionName(long)).toBe(long);
    expect(normalizeReplyFooterSessionName('a\ud800b')).toBe('a b');
  });

  it('omits the name when the session item or the whole footer is off', () => {
    const name = '接口改造·v2';
    for (const prefs of [{}, { replyFooterSession: false }]) {
      expect(replyFooterPresentation(prefs, 'a1b2c3d4', name)).toEqual({ footerPreferences: prefs });
      expect(normalizeReplyCardRenderSnapshot({ usage: facts, footerPreferences: prefs, sessionName: name }))
        .not.toHaveProperty('sessionName');
      // 即便调用方手搓了带名字的 presentation，渲染也只认开关。
      expect(buildReplyCardFooter({ ...opts, presentation: { footerPreferences: prefs, sessionName: name } })?.content)
        .not.toContain(name);
    }
    expect(buildReplyCardFooter({ ...opts, presentation: { footerPreferences: { replyFooterEnabled: false, replyFooterSession: true }, sessionName: name } }))
      .toBeNull();
  });

  it('master off removes every footer block and its divider, preserving body and runtime facts', () => {
    const usage = facts;
    const presentation = { footerPreferences: { replyFooterEnabled: false } };
    expect(buildReplyCardFooter({ ...opts, usage, presentation })).toBeNull();
    for (const card of [
      buildCanonicalFinalReplyCard({ markdown: 'BODY', ...opts, usage, presentation }),
      buildMarkdownCard('BODY', 'ou_test', 'SIGNATURE', 'en', undefined, 'filesystem', usage, presentation),
    ]) {
      expect(card).toContain('BODY');
      expect(card).not.toContain('botmux_reply_footer');
      expect(card).not.toContain('"tag":"hr"');
      expect(card).not.toContain('gpt-6.1-sol');
      expect(card).not.toContain('ou_test');
    }
    // Streaming formatter and accounting data remain usable.
    expect(cardUsageRuntimeSegment(usage)).toContain('gpt-6.1-sol');
    expect(usage.tokens).toEqual(facts.tokens);
  });

  it('independently hides brand, model/effort/variant, usage and footer notifications', () => {
    for (const [key, absent, present] of [
      ['replyFooterBrand', 'SIGNATURE', 'gpt-6.1-sol'],
      ['replyFooterModel', 'gpt-6.1-sol', 'SIGNATURE'],
      ['replyFooterUsage', '↑', 'gpt-6.1-sol'],
      ['replyFooterRecipients', '<at', 'SIGNATURE'],
    ] as const) {
      const footer = buildReplyCardFooter({ ...opts, usage: facts, presentation: { footerPreferences: { [key]: false } } });
      expect(footer?.content).not.toContain(absent);
      expect(footer?.content).toContain(present);
      if (key === 'replyFooterModel') {
        expect(footer?.content).not.toContain('medium');
        expect(footer?.content).not.toContain('Max');
      }
    }
  });

  it('omits the empty footer when all available blocks are disabled', () => {
    const replyFooter = { replyFooterBrand: false, replyFooterModel: false, replyFooterUsage: false, replyFooterRecipients: false };
    expect(buildReplyCardFooter({ brand: 'SIGNATURE', recipientOpenIds: ['ou_test'], usage: facts, presentation: { footerPreferences: replyFooter } })).toBeNull();
    expect(buildReplyCardFooter({ brand: '', usage: { context: null, tokens: null } })).toBeNull();
  });

  it('normalizes the independent render contract without contaminating usage facts', () => {
    const snapshot = normalizeReplyCardRenderSnapshot({ usage: facts, footerPreferences: { replyFooterEnabled: false, replyFooterModel: 'false', injected: false }, timing: { executionDurationMs: 5000, waitingDurationMs: -1, executionInProgress: true } });
    expect(snapshot?.footerPreferences).toEqual({ replyFooterEnabled: false });
    expect(snapshot?.timing).toEqual({ executionDurationMs: 5000, executionInProgress: true });
    expect(snapshot?.usage).not.toHaveProperty('replyFooter');
    expect(buildReplyCardFooter({ ...opts, usage: snapshot!.usage, presentation: JSON.parse(JSON.stringify(snapshot)) })).toBeNull();
    expect(normalizeCardUsageSnapshot({ ...facts, replyFooter: { replyFooterEnabled: false } })).not.toHaveProperty('replyFooter');
    expect(normalizeReplyCardRenderSnapshot({ footerPreferences: {} })).toBeNull();
    expect(REPLY_FOOTER_KEYS).toContain('replyFooterEnabled');
  });

  it('one composer applies the master to text, divider and voice actions', () => {
    const voiceButton = { tag: 'button', text: { tag: 'plain_text', content: 'VOICE' } };
    expect(buildReplyCardFooterElements({ ...opts, usage: facts, voiceButton, presentation: { footerPreferences: { replyFooterEnabled: false } } })).toEqual([]);
    expect(JSON.stringify(buildReplyCardFooterElements({ ...opts, usage: facts, voiceButton, presentation: { footerPreferences: { replyFooterVoice: false } } }))).not.toContain('VOICE');
    const voiceOnly = buildReplyCardFooterElements({ brand: '', voiceButton });
    expect(voiceOnly[0]).toEqual({ tag: 'hr' });
    expect(JSON.stringify(voiceOnly)).toContain('VOICE');
    expect(buildReplyCardFooterElements({ brand: '', voiceButton, presentation: { footerPreferences: { replyFooterVoice: false } } })).toEqual([]);
  });

  it('measures waiting separately and labels partial execution honestly', () => {
    expect(measureReplyTiming({ startedAtMs: 3000, receivedAtMs: 1000, nowMs: 8000, completed: false })).toEqual({ executionDurationMs: 5000, waitingDurationMs: 2000, executionInProgress: true });
    expect(measureReplyTiming({ nowMs: 8000, completed: false })).toBeUndefined();
    expect(measureReplyTiming({ startedAtMs: 9000, receivedAtMs: 1000, nowMs: 8000, completed: false })).toBeUndefined();
    const timing = measureReplyTiming({ startedAtMs: 3000, receivedAtMs: 1000, nowMs: 8000, completed: true, durationMs: 4000 });
    expect(timing).toEqual({ executionDurationMs: 4000, waitingDurationMs: 2000 });
    expect(buildReplyCardFooter({ brand: '', locale: 'en', presentation: { footerPreferences: {}, timing: { executionDurationMs: 5000, executionInProgress: true } } })?.content).toContain('Execution until reply 5.0s');
  });
});

describe('reply footer console entry', () => {
  const consoleUrl = 'https://m-example.botmux.example/';
  const presentation = { footerPreferences: {}, consoleUrl };

  it('keeps the console with a brand-only footer and canonical final card', () => {
    const zh = buildReplyCardFooter({ presentation, locale: 'zh' });
    expect(zh?.content).toContain(`](${consoleUrl})`);
    expect(zh?.content).toContain('[botmux]');
    const en = buildCanonicalFinalReplyCard({ markdown: 'ANSWER', presentation, locale: 'en' });
    expect(en).toContain(`](${consoleUrl})`);
    expect(en).toContain('ANSWER');
  });

  it('honors hidden signatures and does not duplicate an existing console link', () => {
    expect(buildReplyCardFooter({ brand: '', presentation })).toBeNull();
    expect(buildReplyCardFooter({ presentation: { ...presentation, footerPreferences: { replyFooterBrand: false } } })).toBeNull();
    expect(buildReplyCardFooter({ presentation: { ...presentation, footerPreferences: { replyFooterEnabled: false } } })).toBeNull();
    const existing = `[my bot](https://example.com) · [控制台](${consoleUrl})`;
    expect(buildReplyCardFooter({ brand: existing, presentation })?.content.split(consoleUrl)).toHaveLength(2);
  });

  it('hides only the platform console link when replyFooterConsole is off across locales, cards, and serialized retries', () => {
    for (const locale of ['zh', 'en'] as const) {
      const shown = buildReplyCardFooter({ ...opts, locale, usage: facts, presentation });
      expect(shown?.content).toContain(`](${consoleUrl})`);
      const hiddenPresentation = { footerPreferences: { replyFooterConsole: false }, consoleUrl };
      const snapshot = normalizeReplyCardRenderSnapshot(JSON.parse(JSON.stringify({ usage: facts, ...hiddenPresentation })))!;
      expect(snapshot.footerPreferences.replyFooterConsole).toBe(false);
      expect(snapshot.consoleUrl).toBe(consoleUrl);
      const hidden = buildReplyCardFooter({ ...opts, locale, usage: snapshot.usage, presentation: snapshot });
      expect(hidden?.content).not.toContain(consoleUrl);
      expect(hidden?.content).not.toContain('[控制台]');
      expect(hidden?.content).not.toContain('[Console]');
      expect(hidden?.content).toContain('SIGNATURE');
      expect(hidden?.content).toContain(facts.model!);
      expect(hidden?.content).toContain(cardUsageFooterSegment(facts, locale)!);
      expect(hidden?.content).toContain('ou_test');
      const restored = buildReplyCardFooter({
        ...opts,
        locale,
        usage: facts,
        presentation: { footerPreferences: { replyFooterConsole: true }, consoleUrl },
      });
      expect(restored).toEqual(shown);
      for (const card of [
        buildCanonicalFinalReplyCard({ markdown: 'ANSWER', ...opts, locale, usage: facts, presentation: hiddenPresentation }),
        buildMarkdownCard('ANSWER', 'ou_test', 'SIGNATURE', locale, undefined, 'filesystem', facts, hiddenPresentation),
      ]) {
        expect(card).toContain('ANSWER');
        expect(card).toContain('SIGNATURE');
        expect(card).not.toContain(consoleUrl);
        expect(card).not.toContain('[控制台]');
        expect(card).not.toContain('[Console]');
      }
    }
    const brandOnlyHidden = buildReplyCardFooter({
      brand: 'SIGNATURE',
      presentation: { footerPreferences: { replyFooterConsole: false }, consoleUrl },
      locale: 'zh',
    });
    expect(brandOnlyHidden?.content).toContain('SIGNATURE');
    expect(brandOnlyHidden?.content).not.toContain(consoleUrl);
    const customLinkBrand = `[my bot](${consoleUrl})`;
    const customKept = buildReplyCardFooter({
      brand: customLinkBrand,
      presentation: { footerPreferences: { replyFooterConsole: false }, consoleUrl },
      locale: 'zh',
    });
    expect(customKept?.content).toContain(customLinkBrand);
  });

  it('dedupes the same console entry written non-canonically in a custom brand', () => {
    const footer = buildReplyCardFooter({
      brand: '[my bot](https://M-EXAMPLE.Botmux.Example)',
      presentation: { footerPreferences: {}, consoleUrl: 'https://m-example.botmux.example/' },
    });
    // The brand keeps its original uppercase spelling; only the normalized
    // targets are compared, so the generated console link is dropped.
    expect(footer?.content.match(/m-example\.botmux\.example/gui)).toHaveLength(1);
    expect(footer?.content).not.toContain('[控制台]');
    expect(footer?.content).not.toContain('[Console]');
  });

  it('still adds the entry when a custom brand links elsewhere', () => {
    const footer = buildReplyCardFooter({
      brand: '[my bot](https://other.example.com/)',
      presentation,
    });
    expect(footer?.content).toContain(`](${consoleUrl})`);
    expect(footer?.content).toContain('other.example.com');
  });

  it('retains the host console URL through the serialized retry snapshot', () => {
    const snapshot = normalizeReplyCardRenderSnapshot(JSON.parse(JSON.stringify({ usage: facts, ...presentation })));
    expect(snapshot?.consoleUrl).toBe(consoleUrl);
    expect(buildReplyCardFooter({ presentation: snapshot!, locale: 'en' })?.content).toContain(`](${consoleUrl})`);
    expect(snapshot?.usage).not.toHaveProperty('consoleUrl');
  });

  it.each([
    'javascript:alert(1)', 'https://user:password@example.com/',
    'https://example.com/?t=secret', 'https://example.com/#secret',
    'https://example.com/) injected', 'https://example.com/\n<at id=ou_other></at>',
  ])('rejects credentials and markup in console entries: %s', consoleUrl => {
    expect(normalizeReplyCardRenderSnapshot({ usage: facts, footerPreferences: {}, consoleUrl })?.consoleUrl).toBeUndefined();
    expect(buildReplyCardFooter({ presentation: { footerPreferences: {}, consoleUrl } })?.content).not.toContain(consoleUrl);
  });
});

describe('compact reply layout', () => {
  const presentation = { footerPreferences: normalizeReplyFooter({ replyFooterCompact: true }), consoleUrl: 'https://example.org/' };
  const compact = { ...opts, presentation, brand: '✨ Powered by [Demo](https://example.org/demo)', executionDurationMs: 516300 };
  it('preserves both destinations, time and mention without redundant labels', () => {
    const line = buildReplyCardFooter({ ...compact, waitingDurationMs: 5000 })!.content;
    expect(line).toContain('✨ [Demo](https://example.org/demo)');
    expect(line).toContain('](https://example.org/)');
    expect(line).toContain('⏱ 8m36s · <at id=ou_test></at>');
    expect(line).not.toContain('5s');
    expect(buildReplyCardFooter({ ...compact, waitingDurationMs: 5001, executionDurationMs: 59999 })!.content)
      .toContain('⏳ 5s · ⏱ 1m');
    expect(buildReplyCardFooter({ ...compact, waitingDurationMs: 5001 })!.content).not.toContain('Waiting');
    // 标准页脚照旧用文字。
    expect(buildReplyCardFooter({ ...opts, waitingDurationMs: 5001, executionDurationMs: 59999 })!.content).not.toContain('⏳');
  });
  it('puts the session first only in the compact footer', () => {
    const M = REPLY_CARD_FOOTER_MARKER;
    const at = '<at id=ou_test></at>';
    const line = (replyFooterCompact: boolean, sessionName?: string, extra: object = {}) => buildReplyCardFooter({
      brand: '', recipientOpenIds: ['ou_test'], usage: { context: null, tokens: null, model: 'demo-model', reasoningEffort: 'medium' },
      waitingDurationMs: 5100, executionDurationMs: 485_000, locale: 'en',
      presentation: { footerPreferences: { replyFooterCompact, replyFooterSession: true }, shortSessionId: 'a1b2c3d4', sessionName }, ...extra,
    })!.content.replace(/<\/?font[^>]*>/g, '');
    expect(line(true, '接口改造')).toBe(`${D}接口改造${D} ·${M} **demo-model**\u00a0med · ⏳ 5s · ⏱ 8m5s · ${at}`);
    expect(line(true)).toBe(`sid: a1b2c3d4 ·${M} **demo-model**\u00a0med · ⏳ 5s · ⏱ 8m5s · ${at}`);
    expect(line(true, '接口改造', { brand: 'SIGNATURE' })).toMatch(new RegExp(`^${D}接口改造${D} ·${M} SIGNATURE · `));
    // 用量照开关显示，排在会话名之后。
    expect(line(true, '接口改造', { usage: facts })).toMatch(new RegExp(`^${D}接口改造${D} ·${M} Context 100/1K · \\*\\*gpt-6\\.1-sol`));
    // 标准页脚的顺序和内容不变。
    expect(line(false, '接口改造')).toBe(`**demo-model**\u00a0medium ·${M} Waiting 5.1s · Execution time 8m 5.0s · ${D}接口改造${D} · Sent to: ${at}`);
  });
  it('swaps or removes a leading session name without a stray divider or a lost signature', () => {
    const M = REPLY_CARD_FOOTER_MARKER;
    const card = (sessionName?: string, shortSessionId: string | undefined = 'a1b2c3d4', session = true) => buildCanonicalFinalReplyCard({
      brand: '', markdown: '正文', recipientOpenId: 'ou_test', executionDurationMs: 5000,
      presentation: { footerPreferences: { replyFooterCompact: true, replyFooterSession: session }, shortSessionId, sessionName },
    });
    const footerOf = (raw: string) => JSON.parse(raw).body.elements.find((e: any) => e.element_id === 'botmux_reply_footer').content;
    for (const stamp of [(raw: string) => raw, (raw: string) => markGroupContextCardPurpose(raw, 'message')]) {
      const named = stamp(card('接口 · 改造'));
      expect(JSON.parse(stripReplyFooterSessionName(named, 'a1b2c3d4'))).toEqual(JSON.parse(stamp(card())));
      const bare = footerOf(stripReplyFooterSessionName(named));
      expect(bare).not.toContain('改造');
      expect(bare).toContain(`<font color='grey'>${M} ⏱ 5s · <at id=ou_test></at>`);
    }
    const middle = JSON.stringify({ body: { elements: [{ element_id: 'botmux_reply_footer', content: `ctx 1% ·${M} ${D}接口改造${D} · ⏱ 3s · ${D}接口改造${D} · x` }] } });
    expect(JSON.parse(stripReplyFooterSessionName(middle)).body.elements[0].content).toBe(`ctx 1% ·${M} ⏱ 3s · x`);
  });
  it('abbreviates long effort levels only in the compact footer', () => {
    const compactPrefs = normalizeReplyFooter({ replyFooterCompact: true });
    const effortOf = (reasoningEffort: string, footerPreferences = compactPrefs, extra: object = {}) =>
      buildReplyCardFooter({ usage: { ...facts, reasoningEffort, reasoningEffortSource: undefined, ...extra }, presentation: { footerPreferences } })!.content;
    expect(effortOf('medium')).toMatch(/Max · med(?![a-z])/);
    expect(effortOf('medium')).not.toContain('medium');
    expect(effortOf('minimal')).toMatch(/· min(?![a-z])/);
    for (const kept of ['low', 'high', 'xhigh', 'max']) expect(effortOf(kept)).toContain(`Max · ${kept}`);
    expect(effortOf('medium', {})).toContain('Max · medium');
    // 映射过显示名的模型走「名字 (档位)」，缩写同样首字母大写。
    const mapped = { modelDisplayName: 'Demo Model', modelDisplayNameModel: facts.model };
    expect(effortOf('medium', compactPrefs, mapped)).toContain('(Med)');
    expect(effortOf('medium', {}, mapped)).toContain('(Medium)');
  });
  it('omits only normal completion and allows an authorization wait to be resolved', () => {
    const card = buildCanonicalFinalReplyCard({ ...compact, markdown: 'Answer' });
    const patch = { compact: true };
    expect(buildTurnTerminalFooterPatch(card, 'completed', 'en', patch)?.alreadyApplied).toBe(true);
    const wait = buildTurnTerminalFooterPatch(card, 'awaiting_authorization', 'en', patch)!;
    expect(wait.alreadyApplied).toBe(false);
    const waiting = JSON.parse(card);
    waiting.body.elements.at(-1).content = wait.content;
    const done = buildTurnTerminalFooterPatch(JSON.stringify(waiting), 'completed', 'en', patch)!;
    expect(done.alreadyApplied).toBe(false);
    expect(done.content).not.toContain(t('worker.turn_terminal_receipt.awaiting_authorization', undefined, 'en'));
  });
});

describe('reply footer tokens, custom template, and per-reply extra', () => {
  const tokenUsage: CardUsageSnapshot = {
    context: null,
    tokens: { in: 2_600_000, out: 12_700, cacheReadTokens: 2_450_000, cacheCreateTokens: 150_000 },
    turnTokens: { in: 120_000, out: 1_500 },
    cost: { amount: 0.93, currency: 'usd' },
    model: 'GPT-6.1-Sol',
    reasoningEffort: 'high',
    reasoningEffortSource: 'selected',
  };

  it('shows cumulative tokens and cache hit rate only when replyFooterTokens is enabled, omitting per-turn delta', () => {
    const defaultFooter = buildReplyCardFooter({
      brand: '', locale: 'zh', usage: tokenUsage, executionDurationMs: 405_800, waitingDurationMs: 9_800,
    })!;
    expect(defaultFooter.content).toContain('$0.93');
    expect(defaultFooter.content).not.toContain('累计');
    expect(defaultFooter.content).not.toContain('缓存命中');

    for (const locale of ['zh', 'en'] as const) {
      const prefs = { replyFooterTokens: true, replyFooterEffortSource: false };
      const snapshot = normalizeReplyCardRenderSnapshot(JSON.parse(JSON.stringify({
        usage: tokenUsage,
        footerPreferences: prefs,
        timing: { executionDurationMs: 405_800, waitingDurationMs: 9_800, executionInProgress: true },
      })))!;
      expect(snapshot.footerPreferences.replyFooterTokens).toBe(true);
      const footer = buildReplyCardFooter({ brand: '', locale, usage: snapshot.usage, presentation: snapshot })!;
      const visible = footer.content.replace(REPLY_CARD_FOOTER_MARKER, '');
      expect(visible).toContain('$0.93');
      expect(visible).toContain(`${t('card.usage.total', undefined, locale)} ↑2.6M ↓12.7K`);
      expect(visible).toContain(`${t('card.usage.cache_hit', undefined, locale)} 94%`);
      expect(visible).not.toContain(t('card.usage.turn', undefined, locale));
    }

    const hiddenByUsage = buildReplyCardFooter({
      brand: '', locale: 'zh', usage: tokenUsage,
      presentation: { footerPreferences: { replyFooterTokens: true, replyFooterUsage: false } },
    })!;
    expect(hiddenByUsage.content).not.toContain('累计');
    expect(hiddenByUsage.content).not.toContain('$0.93');
    expect(hiddenByUsage.content).toContain('GPT-6.1-Sol');

    expect(buildReplyCardFooter({
      brand: '', locale: 'zh', usage: tokenUsage,
      presentation: { footerPreferences: { replyFooterTokens: true, replyFooterEnabled: false } },
    })).toBeNull();
  });

  it('renders custom replyFooterTemplate with arbitrary order, separators, atomic placeholders, and {extra}', () => {
    const prefs = normalizeReplyFooter({
      replyFooterEffortSource: false,
      replyFooterTemplate: '{model} · {cost} · {tokensRaw} (缓存 {cacheHitPct}) · {waiting} · {duration} · {extra}',
    });
    const snapshot = normalizeReplyCardRenderSnapshot(JSON.parse(JSON.stringify({
      usage: tokenUsage,
      footerPreferences: prefs,
      footerExtra: '版本 18cfb7187b0c',
      timing: { executionDurationMs: 405_800, waitingDurationMs: 9_800, executionInProgress: true },
    })))!;
    expect(snapshot.footerPreferences.replyFooterTemplate).toBe(prefs.replyFooterTemplate);
    expect(snapshot.footerExtra).toBe('版本 18cfb7187b0c');

    const footer = buildReplyCardFooter({
      brand: 'IGNORED_BRAND',
      locale: 'zh',
      usage: snapshot.usage,
      recipientOpenIds: ['ou_owner'],
      presentation: snapshot,
    })!;
    const visible = footer.content.replace(REPLY_CARD_FOOTER_MARKER, '');
    expect(visible).toContain('**GPT-6.1-Sol** high · $0.93 · ↑2.6M ↓12.7K (缓存 94%) · 等待 9.8 秒 · 执行至回复 6 分 45.8 秒 · 版本 18cfb7187b0c');
    expect(visible).not.toContain('IGNORED_BRAND');
    expect(footer.content.indexOf(REPLY_CARD_FOOTER_MARKER)).toBeLessThan(footer.content.indexOf('<at id=ou_owner>'));
  });

  it('collapses empty segments and empty bracketed sub-clauses cleanly in replyFooterTemplate', () => {
    const noCacheUsage: CardUsageSnapshot = {
      context: null,
      tokens: { in: 50_000, out: 2_000 },
      model: 'GPT-6.1-Sol',
      reasoningEffort: 'high',
    };
    const prefs = normalizeReplyFooter({
      replyFooterTemplate: '{model} | {cost} | {tokensRaw} (缓存 {cacheHitPct}) | {waiting} | {duration} | {extra}',
    });
    const footer = buildReplyCardFooter({
      brand: '',
      locale: 'zh',
      usage: noCacheUsage,
      executionDurationMs: 5_000,
      presentation: { footerPreferences: prefs },
    })!;
    const visible = footer.content.replace(REPLY_CARD_FOOTER_MARKER, '');
    expect(visible).toBe("<font color='grey'>**GPT-6.1-Sol** high | ↑50K ↓2K | 执行耗时 5.0 秒</font>");
    expect(visible).not.toContain('缓存');
    expect(visible).not.toContain('| |');
  });

  it('sanitizes raw tags and marker characters in replyFooterTemplate and footerExtra, and strips {session} outside home', () => {
    const hostile = normalizeReplyFooter({
      replyFooterTemplate: `{model} · <at id=ou_evil></at>\n${REPLY_CARD_FOOTER_MARKER} · {session} · {extra}`,
    });
    expect(hostile.replyFooterTemplate).not.toContain('<at');
    expect(hostile.replyFooterTemplate).not.toContain(REPLY_CARD_FOOTER_MARKER);
    expect(hostile.replyFooterTemplate).not.toContain('\n');

    const presentation = replyFooterPresentation(hostile, 'a1b2c3d4-5678', '排查会话');
    const card = buildCanonicalFinalReplyCard({
      markdown: 'BODY',
      brand: '',
      locale: 'zh',
      usage: tokenUsage,
      presentation: { ...presentation, footerExtra: '<at id=ou_x></at> 版本 1' },
    });
    expect(card).not.toContain('<at id=ou_x>');
    expect(card).not.toContain('<at id=ou_evil>');
    expect(card).toContain('版本 1');

    const stripped = stripReplyFooterSessionName(card, 'a1b2c3d4');
    expect(stripped).toContain('sid: a1b2c3d4');
    expect(stripped).not.toContain('排查会话');

    // Per-reply footerExtra also works in the default footer (without a custom template).
    const defaultWithExtra = buildReplyCardFooter({
      brand: '',
      locale: 'zh',
      usage: { context: null, tokens: null, model: 'GPT-6.1-Sol' },
      presentation: { footerPreferences: {}, footerExtra: '版本 abc' },
    })!;
    expect(defaultWithExtra.content.replace(REPLY_CARD_FOOTER_MARKER, '')).toContain('版本 abc');
  });

  it('fails closed on adjacent duplicate {session} segments so the name never leaks outbound', () => {
    // Regression: `{session}{session}` renders two name segments with four
    // U+2063 between them; the structural regex used to miss the run and the
    // strip gate early-returned the card unchanged (P1 privacy leak).
    for (const template of ['{session}{session}', '{session}{session}{session}']) {
      const card = buildCanonicalFinalReplyCard({
        markdown: 'BODY',
        brand: '',
        locale: 'zh',
        usage: tokenUsage,
        presentation: replyFooterPresentation(
          normalizeReplyFooter({ replyFooterTemplate: template }),
          'a1b2c3d4-5678',
          '敏感会话名',
        ),
      });
      expect(hasReplyFooterSessionName(card)).toBe(true);
      expect(card).toContain('敏感会话名');

      const stripped = stripReplyFooterSessionName(card, 'a1b2c3d4');
      expect(stripped).not.toContain('敏感会话名');
      expect(stripped).toContain('sid: a1b2c3d4');
      // The adjacent run collapses to a single short id, not `sidsid`.
      expect(stripped).not.toContain('sid: a1b2c3d4sid:');
      const footer = JSON.parse(stripped).body.elements
        .find((e: any) => e.element_id === 'botmux_reply_footer')!.content as string;
      expect(footer.match(/sid: a1b2c3d4/g)).toHaveLength(1);

      // Without a fallback id the name is still removed (fail closed).
      const removed = stripReplyFooterSessionName(card);
      expect(removed).not.toContain('敏感会话名');
    }
  });

  it('preserves the signature and purpose carrier when stripping adjacent sessions AFTER stamping', () => {
    // Regression for the mark→strip order (the real outbound order): the purpose
    // stamp moves the 4-char signature to the front and appends a 12-char
    // runtime carrier. Stripping adjacent `{session}{session}` must collapse only
    // the name run and keep both carriers intact so projection still resolves.
    const invisibleRuns = (content: string): number[] =>
      (content.match(/⁣+/g) ?? []).map(run => Array.from(run).length);
    for (const template of ['{session}{session}', '{session}{session}{session}']) {
      const marked = markGroupContextCardPurpose(
        buildCanonicalFinalReplyCard({
          markdown: 'BODY',
          brand: '',
          locale: 'zh',
          usage: tokenUsage,
          presentation: replyFooterPresentation(
            normalizeReplyFooter({ replyFooterTemplate: template }),
            'a1b2c3d4-5678',
            '敏感会话名',
          ),
        }),
        'runtime',
      );

      for (const id of ['a1b2c3d4', undefined]) {
        const stripped = stripReplyFooterSessionName(marked, id);
        expect(stripped).not.toContain('敏感会话名');
        const footer = JSON.parse(stripped).body.elements
          .find((e: any) => e.element_id === 'botmux_reply_footer')!.content as string;
        // Exactly the moved 4-char signature and the 12-char runtime carrier.
        expect(invisibleRuns(footer)).toEqual([4, 12]);
        const projected = projectGroupContextCard(stripped);
        expect(projected?.kind).toBe('runtime');
        if (id) expect(footer).toContain('sid: a1b2c3d4');
      }
    }
  });

  it('classifies credits/extension as on-demand extras and projects them without context/quota', () => {
    expect(replyFooterTemplateRequirements('{credits} · {extension}').needsExtras).toBe(true);
    expect(replyFooterTemplateRequirements('{model} · {cost}').needsExtras).toBe(false);

    const full = {
      context: { usedTokens: 1, windowTokens: 2 },
      quota: { fiveHourPercent: 90 },
      tokens: { in: 10, out: 2 },
      cost: { amount: 1, currency: 'usd' },
      credits: 1.5,
      extensionSegments: ['team-pro'],
    };
    // Nothing requested: only an empty context marker.
    expect(selectFooterUsageFields(full, {})).toEqual({ context: null, tokens: null });
    // Extras requested: credits/extension retained, context/quota dropped.
    const extras = selectFooterUsageFields(full, { includeExtras: true });
    expect(extras.context).toBeNull();
    expect((extras as any).quota).toBeUndefined();
    expect(extras.credits).toBe(1.5);
    expect(extras.extensionSegments).toEqual(['team-pro']);
    // Tokens/cost gated independently.
    const gated = selectFooterUsageFields(full, { includeTokens: true, includeCost: true });
    expect(gated.tokens).toEqual({ in: 10, out: 2 });
    expect(gated.cost).toEqual({ amount: 1, currency: 'usd' });
    expect((gated as any).credits).toBeUndefined();
  });

  it('projects a legacy /usage IPC snapshot through the same gate while keeping runtime identity', () => {
    // Regression: a successful old-daemon `/usage` response (no /reply-render-
    // snapshot) used to be returned verbatim, bypassing extension merge and the
    // context/quota leak gate. The IPC transform must preserve identity but gate
    // hidden metrics exactly like the offline fallback.
    const legacy: any = {
      context: { usedTokens: 100, windowTokens: 1000, percentUsed: 10 },
      quota: { fiveHourPercent: 90 },
      tokens: { in: 10, out: 2 },
      cost: { amount: 0.93, currency: 'usd' },
      credits: 1.5,
      extensionSegments: ['team-pro'],
      model: 'gpt-5',
      reasoningEffort: 'high',
      reasoningEffortSource: 'selected',
      modelBackendVariant: 'max',
    };
    const runtime = { model: 'gpt-5', reasoningEffort: 'high' };

    // Default selective gate (streaming/off, no tokens/cost/extras requested).
    const stripped = projectSendUsageSnapshot(legacy, runtime, {
      fullUsage: false, includeTokens: false, includeCost: false, includeExtras: false,
    });
    expect(stripped.context).toBeNull();
    expect((stripped as any).quota).toBeUndefined();
    expect(stripped.tokens).toBeNull();
    expect((stripped as any).cost).toBeUndefined();
    expect((stripped as any).credits).toBeUndefined();
    expect((stripped as any).extensionSegments).toBeUndefined();
    // Runtime identity from the daemon snapshot survives.
    expect(stripped.model).toBe('gpt-5');
    expect((stripped as any).reasoningEffortSource).toBe('selected');
    expect((stripped as any).modelBackendVariant).toBe('max');

    // Extras requested keeps credits/extension but still hides context/quota.
    const extras = projectSendUsageSnapshot(legacy, runtime, {
      fullUsage: false, includeTokens: false, includeCost: false, includeExtras: true,
    });
    expect(extras.context).toBeNull();
    expect((extras as any).quota).toBeUndefined();
    expect(extras.credits).toBe(1.5);
    expect(extras.extensionSegments).toEqual(['team-pro']);

    // Full usage (usageDisplay=footer or template needsContext) passes through.
    const full = projectSendUsageSnapshot(legacy, runtime, {
      fullUsage: true, includeTokens: false, includeCost: false, includeExtras: false,
    });
    expect(full.context?.percentUsed).toBe(10);
    expect((full as any).quota.fiveHourPercent).toBe(90);
    expect(full.extensionSegments).toEqual(['team-pro']);
  });

  it('wires replyFooterQuotaRemaining and replyFooterQuotaReset through footer prefs, normalization, and template placeholders', () => {
    expect(REPLY_FOOTER_KEYS).toContain('replyFooterQuotaRemaining');
    expect(REPLY_FOOTER_KEYS).toContain('replyFooterQuotaReset');
    expect(normalizeReplyFooter({ replyFooterQuotaRemaining: true, replyFooterQuotaReset: true })).toEqual({
      replyFooterQuotaRemaining: true,
      replyFooterQuotaReset: true,
    });

    // Template placeholders requesting remaining quota or reset countdowns require context/quota fetch.
    expect(replyFooterTemplateRequirements('{model} · {quotaRemaining}').needsContext).toBe(true);
    expect(replyFooterTemplateRequirements('5h {quota5hPct}').needsContext).toBe(true);
    expect(replyFooterTemplateRequirements('5h剩 {quota5hRemainingPct}').needsContext).toBe(true);
    expect(replyFooterTemplateRequirements('7d {quota7dPct}').needsContext).toBe(true);
    expect(replyFooterTemplateRequirements('7天限额剩 {quota7dRemainingPct}').needsContext).toBe(true);
    expect(replyFooterTemplateRequirements('{quota} ({quota5hReset})').needsContext).toBe(true);
    expect(replyFooterTemplateRequirements('{quota} ({quota7dReset})').needsContext).toBe(true);

    const future5h = Date.now() + (4 * 60 + 15) * 60_000;
    const future7d = Date.now() + (2 * 24 + 3) * 3_600_000;
    const usageWithQuota: CardUsageSnapshot = {
      ...facts,
      quota: {
        contextPercent: 25,
        fiveHourPercent: 2,
        fiveHourResetsAtMs: future5h,
        sevenDayPercent: 83,
        sevenDayResetsAtMs: future7d,
      },
    };

    // Boolean toggles render remaining % + reset countdown in standard reply card footer.
    const zhFooter = buildReplyCardFooter({
      ...opts,
      locale: 'zh',
      usage: usageWithQuota,
      presentation: {
        footerPreferences: {
          replyFooterQuotaRemaining: true,
          replyFooterQuotaReset: true,
        },
      },
    });
    expect(zhFooter?.content).toContain('5h 剩98% (4h1');
    expect(zhFooter?.content).toContain('7d 剩17% (2d3h)');

    const enFooter = buildReplyCardFooter({
      ...opts,
      locale: 'en',
      usage: usageWithQuota,
      presentation: {
        footerPreferences: {
          replyFooterQuotaRemaining: true,
          replyFooterQuotaReset: true,
        },
      },
    });
    expect(enFooter?.content).toContain('5h 98% left (4h1');
    expect(enFooter?.content).toContain('7d 17% left (2d3h)');

    // Custom template can compose {quotaRemaining}, {quota5hReset}, and {quota7dReset} directly;
    // missing reset timestamps collapse optional brackets cleanly.
    const tplFooter = buildReplyCardFooter({
      ...opts,
      locale: 'zh',
      usage: {
        ...facts,
        quota: {
          fiveHourPercent: 2,
          sevenDayPercent: 83,
          sevenDayResetsAtMs: future7d,
        },
      },
      presentation: {
        footerPreferences: {
          replyFooterTemplate: '{quotaRemaining} (5h重置 {quota5hReset}) (周重置 {quota7dReset})',
        },
      },
    });
    expect(tplFooter?.content).toContain('5h 剩98% · 7d 剩17% (周重置 2d3h)');
    expect(tplFooter?.content).not.toContain('5h重置');

    // Granular per-window placeholders allow arbitrary custom wording per bucket.
    const customLabelFooter = buildReplyCardFooter({
      ...opts,
      locale: 'zh',
      usage: usageWithQuota,
      presentation: {
        footerPreferences: {
          replyFooterTemplate: '5h限额 剩{quota5hRemainingPct} ({quota5hReset}后重置) · 7天限额 剩{quota7dRemainingPct} ({quota7dReset}后重置)',
        },
      },
    });
    expect(customLabelFooter?.content).toContain('5h限额 剩98% (4h1');
    expect(customLabelFooter?.content).toContain('7天限额 剩17% (2d3h后重置)');
  });
});
