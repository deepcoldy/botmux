import { describe, expect, it } from 'vitest';
import {
  isRuntimeOnlyLegacyCard,
  markGroupContextCardPurpose,
  projectGroupContextCard,
} from '../src/im/lark/group-context-card.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { buildCanonicalFinalReplyCard, buildImageCardElements, REPLY_CARD_FOOTER_MARKER } from '../src/im/lark/md-card.js';
import { extractCardContent, extractResources } from '../src/im/lark/message-parser.js';
import { stampBotmuxCallbackMarkers } from '../src/im/lark/callback-button-marker.js';
import { t } from '../src/i18n/index.js';
import { hasReplyFooterSessionName, replyFooterPresentation, stripReplyFooterSessionName } from '../src/services/reply-card-render.js';
import type { TurnReplyCardRecord } from '../src/services/turn-reply-card.js';

const presentation = { showProcess: true, showToolResults: true, canStop: true, showLiveUsage: true };
function record(extra: Partial<TurnReplyCardRecord> = {}): TurnReplyCardRecord {
  return {
    larkAppId: 'app_test', sessionId: 'session', turnId: 'turn', mode: 'unified',
    chatId: 'chat', rootId: 'root', version: 1, phase: 'working', createdAtMs: 1,
    progress: ['PROGRESS_PRIVATE'], tools: [{ id: 'tool', name: 'Read', subject: 'TOOL_PRIVATE', result: 'RESULT_PRIVATE' }],
    activity: [{ kind: 'thinking', id: 'thought', text: 'THINKING_PRIVATE' }, { kind: 'tool', id: 'tool' },
      { kind: 'progress', id: 'progress', text: 'PROGRESS_PRIVATE' }],
    usage: { context: { usedTokens: 1234, windowTokens: 10000 }, tokens: { in: 222, out: 333 } },
    ...extra,
  };
}

/** The list API drops IDs and flattens markdown/widgets into paragraphs. */
function simplified(raw: string): string {
  const card = JSON.parse(raw);
  const elements: any[][] = [];
  function visit(node: any): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node.tag === 'markdown') elements.push([{ tag: 'text', text: node.content.replace(/<\/?font[^>]*>/g, '') }]);
    if (node.tag === 'button') elements.push([{ tag: 'button', text: node.text.content }]);
    if (node.tag === 'img') elements.push([{ tag: 'img', image_key: node.img_key }]);
    for (const key of ['elements', 'columns']) visit(node[key]);
  }
  visit(card.body?.elements ?? card.elements);
  return JSON.stringify({ ...(card.header?.title?.content ? { title: card.header.title.content } : {}), elements });
}

function conversation(raw: string) {
  const projected = projectGroupContextCard(raw);
  expect(projected?.kind).toBe('conversation');
  if (projected?.kind !== 'conversation') throw Error('expected a conversation projection');
  return { ...projected, text: extractCardContent(projected.content), resources: extractResources('interactive', projected.content) };
}

describe('group-context card projection', () => {
  it.each(['queued', 'working', 'failed', 'completed', 'cancelled'] as const)(
    'excludes actual %s producer cards without a formal answer, in both API representations', phase => {
      const raw = buildTurnReplyCard(record({ phase }), presentation);
      expect(projectGroupContextCard(raw)).toEqual({ kind: 'runtime' });
      expect(projectGroupContextCard(simplified(raw))).toEqual({ kind: 'runtime' });
    },
  );

  it.each(['working', 'completed', 'failed'] as const)(
    'stamps a %s turn status card on its usage row instead of appending a marker-only footer', phase => {
      const raw = buildTurnReplyCard(record({ phase }), presentation);
      const card = JSON.parse(raw);
      const ids = card.body.elements.map((e: any) => e.element_id);
      expect(ids).toContain('botmux_turn_usage');
      const marker = '\u2063'.repeat(12);
      // No element may carry only the invisible marker.
      const bare = (JSON.stringify(card).match(/"content":"(?:<font[^>]*>)?\u2063+(?:<\/font>)?"/g) ?? []);
      expect(bare).toEqual([]);
      const usage = card.body.elements.find((e: any) => e.element_id === 'botmux_turn_usage');
      expect(usage.content.endsWith(marker)).toBe(true);
      expect(usage.content.slice(0, -marker.length)).not.toBe('');
      expect(projectGroupContextCard(raw)).toEqual({ kind: 'runtime' });
      expect(projectGroupContextCard(simplified(raw))).toEqual({ kind: 'runtime' });
    });

  it('falls back to the last runtime row when a turn card has no usage row, and still avoids a bare footer', () => {
    const raw = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '✅ **已完成**' },
      { tag: 'markdown', element_id: 'botmux_turn_progress_0', content: 'PROGRESS_ROW' },
    ] } });
    const stamped = markGroupContextCardPurpose(raw, 'runtime');
    const elements = JSON.parse(stamped).body.elements;
    expect(elements).toHaveLength(2);
    expect(elements[0].content).toBe('✅ **已完成**');
    expect(elements[1].content).toBe(`PROGRESS_ROW${'\u2063'.repeat(12)}`);
    expect(markGroupContextCardPurpose(stamped, 'runtime')).toBe(stamped);
    expect(projectGroupContextCard(stamped)).toEqual({ kind: 'runtime' });
  });

  it.each(['completed', 'cancelled', 'failed'] as const)(
    'adds no blank row under a %s turn card whose only row is its status line', phase => {
      const raw = buildTurnReplyCard(record({ phase, usage: undefined, progress: [], tools: [], activity: [], externalFinal: true }), presentation);
      const rows = JSON.parse(raw).body.elements;
      expect(rows.map((e: any) => e.element_id)).toEqual(['botmux_turn_status']);
      expect(rows[0].content).toMatch(/^\S+ \*\*[^*]+\*\*\u2063{12}$/);
      expect(markGroupContextCardPurpose(raw, 'runtime')).toBe(raw);
      expect(projectGroupContextCard(raw)).toEqual({ kind: 'runtime' });
      expect(projectGroupContextCard(simplified(raw))).toEqual({ kind: 'runtime' });
    });

  it('adds no blank row under a status line followed only by non-Markdown rows', () => {
    const status = '✅ **已完成 · 77.6s**';
    const rows = [
      { tag: 'markdown', element_id: 'botmux_turn_status', content: status },
      { tag: 'hr', element_id: 'botmux_turn_plan_hr' },
      { tag: 'markdown', element_id: 'botmux_turn_plan', content: '3/3' },
      { tag: 'collapsible_panel', element_id: 'botmux_turn_process', elements: [{ tag: 'markdown', content: 'PROCESS' }] },
    ];
    const stamped = markGroupContextCardPurpose({ schema: '2.0', body: { elements: rows } }, 'runtime');
    expect(stamped.body.elements.map((e: any) => e.element_id)).toEqual(rows.map(e => e.element_id));
    expect(stamped.body.elements[0].content).toBe(`${status}${'\u2063'.repeat(12)}`);
    expect(projectGroupContextCard(JSON.stringify(stamped))).toEqual({ kind: 'runtime' });
  });

  it('moves the marker off the status row once another runtime row exists', () => {
    const status = { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中**' };
    const stamped = JSON.parse(markGroupContextCardPurpose(JSON.stringify({ schema: '2.0', body: { elements: [status] } }), 'runtime'));
    expect(stamped.body.elements).toHaveLength(1);
    stamped.body.elements.push({ tag: 'markdown', element_id: 'botmux_turn_usage', content: 'USAGE' });
    const marker = '\u2063'.repeat(12);
    expect(markGroupContextCardPurpose(stamped, 'runtime').body.elements.map((e: any) => e.content))
      .toEqual([status.content, `USAGE${marker}`]);
  });

  it('keeps the marker-only footer for cards with no usable carrier at all', () => {
    const stamped = JSON.parse(markGroupContextCardPurpose(JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'div', text: { tag: 'plain_text', content: 'Unsupported shape' } },
    ] } }), 'runtime'));
    expect(stamped.body.elements.at(-1).element_id).toBe('botmux_reply_footer');
  });

  it('shares a final published while working and retains custom body IDs, layout, and images', () => {
    const final = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'FINAL_PUBLIC' }));
    final.header = { title: { tag: 'plain_text', content: 'Custom title' }, template: 'green' };
    final.body.elements.unshift({ tag: 'column_set', element_id: 'author_layout', columns: [{ tag: 'column', width: 'weighted', elements: [
      { tag: 'markdown', element_id: 'author_text', content: 'FINAL_CUSTOM' },
      { tag: 'img', element_id: 'author_image', img_key: 'img_final', alt: { tag: 'plain_text', content: 'Final image' } },
    ] }] });
    const raw = buildTurnReplyCard(record({ finalCard: JSON.stringify(final) }), presentation);
    const projected = conversation(raw);
    expect(projected.turnReply).toBe(true);
    expect(projected.text).toContain('FINAL_PUBLIC');
    expect(projected.text).toContain('FINAL_CUSTOM');
    expect(projected.text).not.toMatch(/PRIVATE|处理中|1234|222|333|停止/);
    expect(projected.resources.map(resource => resource.key)).toEqual(['img_final']);
    expect(JSON.parse(projected.content).header).toEqual(final.header);
    expect(JSON.parse(projected.content).body.elements[0]).toEqual(final.body.elements[0]);
    expect(JSON.parse(raw).body.elements).toContainEqual(final.body.elements[0]);
    expect(projectGroupContextCard(simplified(raw))).toEqual({ kind: 'unresolved' });
  });

  it('strips structured plan activity runtime nodes when sharing a final while working', () => {
    const final = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'FINAL_PUBLIC' }));
    const raw = buildTurnReplyCard(record({ finalCard: JSON.stringify(final) }), presentation);
    const card = JSON.parse(raw);
    for (const elementId of ['botmux_turn_plan_activity', 'botmux_stream_plan_activity']) {
      card.body.elements.unshift({
        tag: 'column_set', element_id: elementId, flex_mode: 'none',
        columns: [{ tag: 'column', width: 'weighted', elements: [
          { tag: 'markdown', content: "▶ 当前" },
          { tag: 'div', text: { tag: 'plain_text', content: '运行测试' } },
        ] }],
      });
    }
    const projected = conversation(JSON.stringify(card));
    expect(projected.text).toContain('FINAL_PUBLIC');
    expect(projected.text).not.toContain('运行测试');
    // The runtime node must also be absent from the projected card body itself,
    // not only from the text extracted by the downstream parser.
    expect(projected.content).not.toContain('botmux_turn_plan_activity');
    expect(projected.content).not.toContain('botmux_stream_plan_activity');
    expect(projected.content).not.toContain('运行测试');
  });

  it('removes runtime images and any premerged text before generic text/resource extraction', () => {
    const raw = JSON.parse(buildTurnReplyCard(record({ finalCard: buildCanonicalFinalReplyCard({ markdown: 'FINAL_PUBLIC' }) }), presentation));
    const process = raw.body.elements.find((element: any) => element.element_id === 'botmux_turn_process');
    expect(process).toBeDefined();
    process.elements.push({ tag: 'img', img_key: 'img_tool_private' });
    raw.__botmux_card_text__ = 'STALE_MERGED_PRIVATE';
    const projected = conversation(JSON.stringify(raw));
    expect(projected.text).toContain('FINAL_PUBLIC');
    expect(projected.text).not.toContain('PRIVATE');
    expect(projected.resources).toEqual([]);
    expect(projected.content).not.toContain('__botmux_card_text__');
  });

  it('retains question prompts and option labels after callback stamping without controls or process', () => {
    const raw = buildTurnReplyCard(record({ asks: [{ ask: {
      askId: 'ask', nonce: 'SECRET_NONCE', larkAppId: 'app_test', chatId: 'chat', rootMessageId: 'root', sessionId: 'session',
      createdAt: 1, deadlineAt: 100000, settled: false,
      questions: [{ prompt: 'PUBLIC_QUESTION?', multiSelect: true, options: [{ key: 'yes', label: 'PUBLIC_YES' }, { key: 'no', label: 'PUBLIC_NO' }] }],
    } }] }), presentation);
    const projected = conversation(stampBotmuxCallbackMarkers(raw));
    expect(projected.text).toContain('PUBLIC_QUESTION?');
    expect(projected.text).toContain('PUBLIC_YES');
    expect(projected.text).toContain('PUBLIC_NO');
    expect(projected.content).not.toMatch(/PRIVATE|SECRET_NONCE|ask_submit|ask_toggle|stop_turn|button|deadline/);
    expect(projected.text).not.toMatch(/提交|截止|等待你确认/);
    expect(projectGroupContextCard(simplified(raw))).toEqual({ kind: 'unresolved' });
  });

  it('renders synthetic multi-question numbers without the display-only escaped dot', () => {
    const raw = buildTurnReplyCard(record({ asks: [{ ask: {
      askId: 'ask', nonce: 'SECRET_NONCE', larkAppId: 'app_test', chatId: 'chat', rootMessageId: 'root', sessionId: 'session',
      createdAt: 1, deadlineAt: 100000, settled: false,
      questions: [
        { prompt: 'Q_ONE', multiSelect: false, options: [{ key: 'yes', label: 'PUBLIC_YES' }, { key: 'no', label: 'PUBLIC_NO' }] },
        { prompt: 'Q_TWO', multiSelect: false, options: [{ key: 'go', label: 'PUBLIC_GO' }, { key: 'stop', label: 'PUBLIC_STOP' }] },
      ],
    } }] }), presentation);
    const projected = conversation(stampBotmuxCallbackMarkers(raw));
    expect(projected.text).toContain('1. Q_ONE');
    expect(projected.text).toContain('2. Q_TWO');
    expect(projected.text).not.toContain('\\.');
    expect(projected.text).toContain('PUBLIC_YES');
    expect(projected.text).toContain('PUBLIC_STOP');
  });

  it('stamps standalone progress and messages with an invisible purpose that survives Format A', () => {
    const raw = buildCanonicalFinalReplyCard({ markdown: 'Completed is an ordinary answer' });
    const runtime = markGroupContextCardPurpose(raw, 'runtime');
    expect(projectGroupContextCard(runtime)).toEqual({ kind: 'runtime' });
    expect(projectGroupContextCard(simplified(runtime))).toEqual({ kind: 'runtime' });
    const message = markGroupContextCardPurpose(raw, 'message');
    expect(conversation(message).turnReply).toBe(false);
    expect(conversation(simplified(message)).text).toBe('Completed is an ordinary answer');
    expect(extractCardContent(message)).toBe('Completed is an ordinary answer');
    const parsed = JSON.parse(raw);
    const copy = structuredClone(parsed);
    markGroupContextCardPurpose(parsed, 'runtime');
    expect(parsed).toEqual(copy);
    expect(markGroupContextCardPurpose(message, 'message')).toBe(message);
    expect(projectGroupContextCard(markGroupContextCardPurpose(runtime, 'message'))?.kind).toBe('conversation');
  });

  it.each([
    ['custom brand only', { brand: 'Acme' }],
    ['default brand with recipient', { recipientOpenId: 'ou_owner' }],
  ])('keeps the footer signature distinct from its purpose carrier: %s', (_label, options) => {
    const once = markGroupContextCardPurpose(buildCanonicalFinalReplyCard({ markdown: '正文内容', ...options }), 'message');
    const footer = JSON.parse(once).body.elements.find((el: any) => el.element_id === 'botmux_reply_footer');
    const runs = () => [...(footer.content as string).matchAll(/\u2063{4,}/g)].map(match => match[0].length);
    expect(runs()).toEqual([REPLY_CARD_FOOTER_MARKER.length, 13]);
    expect(markGroupContextCardPurpose(once, 'message')).toBe(once);
    const runtime = markGroupContextCardPurpose(once, 'runtime');
    const runtimeFooter = JSON.parse(runtime).body.elements.find((el: any) => el.element_id === 'botmux_reply_footer');
    expect([...(runtimeFooter.content as string).matchAll(/\u2063{4,}/g)].map(match => match[0].length))
      .toEqual([REPLY_CARD_FOOTER_MARKER.length, 12]);
    expect(markGroupContextCardPurpose(runtime, 'runtime')).toBe(runtime);
  });

  it.each([
    ['name last, standard footer', { compact: false, execution: 5000 }],
    ['compact footer', { compact: true, execution: 5000 }],
    ['name only', { compact: true }],
  ])('keeps the purpose and the session-name delimiters through repeated stamping: %s', (_label, { compact, execution }) => {
    const build = (name?: string) => buildCanonicalFinalReplyCard({ markdown: '正文内容', brand: '', presentation: {
      ...replyFooterPresentation({ replyFooterSession: true, replyFooterCompact: compact }, 'a1b2c3d4', name),
      ...(execution ? { timing: { executionDurationMs: execution } } : {}),
    } });
    const once = markGroupContextCardPurpose(build('接口改造'), 'message');
    expect(projectGroupContextCard(once)?.kind).toBe('conversation');
    expect(markGroupContextCardPurpose(once, 'message')).toBe(once);
    // 换一种标记重复打标，结果和直接打这种标记一致；名字仍能换回短 ID。
    const restamped = markGroupContextCardPurpose(once, 'turn-message');
    expect(restamped).toBe(markGroupContextCardPurpose(build('接口改造'), 'turn-message'));
    expect(hasReplyFooterSessionName(restamped)).toBe(true);
    expect(JSON.parse(stripReplyFooterSessionName(restamped, 'a1b2c3d4')))
      .toEqual(JSON.parse(markGroupContextCardPurpose(build(), 'turn-message')));
  });

  describe('cards stamped before the carrier was kept apart from the session name', () => {
    const run = (count: number) => '\u2063'.repeat(count);
    const card = (content: string) => JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', content: '正文内容' },
      { tag: 'markdown', element_id: 'botmux_reply_footer', text_size: 'notation', content: `<font color='grey'>${content}</font>` },
    ] } });
    const footerOf = (raw: string) => JSON.parse(raw).body.elements[1].content.replace(/<\/?font[^>]*>/g, '');

    it('swaps the name of a name-only footer that was signed twice', () => {
      const old = card(`${run(10)}接口改造${run(2)} ${run(13)}`);
      expect(hasReplyFooterSessionName(old)).toBe(true);
      expect(footerOf(stripReplyFooterSessionName(old, 'a1b2c3d4'))).toBe(`${run(4)}sid: a1b2c3d4${run(13)}`);
      const restamped = markGroupContextCardPurpose(old, 'turn-message');
      expect(footerOf(restamped)).toBe(`${run(6)}接口改造${run(2)} ${run(14)}`);
      expect(markGroupContextCardPurpose(restamped, 'turn-message')).toBe(restamped);
      expect(footerOf(stripReplyFooterSessionName(restamped, 'a1b2c3d4'))).toBe(`${run(4)}sid: a1b2c3d4${run(14)}`);
    });

    it.each([
      ['stamped once as progress', 14, 12], ['stamped once as message', 15, 13], ['stamped once as turn message', 16, 14],
      ['closing delimiter already lost, progress', 12, 12], ['closing delimiter already lost, message', 13, 13],
    ])('restores the closing delimiter of a trailing name: %s', (_label, joined, purpose) => {
      const old = card(`⏱ 5s ·${run(4)} ${run(2)}接口改造${run(joined)}`);
      expect(footerOf(stripReplyFooterSessionName(old, 'a1b2c3d4'))).toBe(`⏱ 5s ·${run(4)} sid: a1b2c3d4${run(purpose)}`);
      for (const [next, length] of [['message', 13], ['turn-message', 14]] as const) {
        const restamped = markGroupContextCardPurpose(old, next);
        expect(footerOf(restamped)).toBe(`⏱ 5s ·${run(4)} ${run(2)}接口改造${run(2)} ${run(length)}`);
        const away = stripReplyFooterSessionName(restamped, 'a1b2c3d4');
        expect(footerOf(away)).toBe(`⏱ 5s ·${run(4)} sid: a1b2c3d4${run(length)}`);
        expect(projectGroupContextCard(away)?.kind).toBe(next === 'message' ? 'conversation' : 'unresolved');
      }
    });
  });

  it('keeps the purpose of a compact footer that only carries a recipient', () => {
    const card = buildCanonicalFinalReplyCard({ markdown: '正文内容', brand: '', recipientOpenId: 'ou_owner',
      presentation: { footerPreferences: { replyFooterCompact: true } } });
    for (const [purpose, length, kind] of [['message', 13, 'conversation'], ['runtime', 12, 'runtime'], ['turn-message', 14, 'unresolved']] as const) {
      const marked = markGroupContextCardPurpose(card, purpose);
      const footer = JSON.parse(marked).body.elements.find((el: any) => el.element_id === 'botmux_reply_footer');
      expect([...(footer.content as string).matchAll(/\u2063+/g)].map(match => match[0].length)).toEqual([REPLY_CARD_FOOTER_MARKER.length, length]);
      expect(projectGroupContextCard(marked)?.kind).toBe(kind);
      expect(markGroupContextCardPurpose(marked, purpose)).toBe(marked);
    }
  });

  it('inlines a standalone purpose marker without adding a blank footer row', () => {
    const raw = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', content: 'PUBLIC_PROGRESS' },
    ] } });
    const runtime = markGroupContextCardPurpose(raw, 'runtime');
    const runtimeCard = JSON.parse(runtime);
    expect(runtimeCard.body.elements).toHaveLength(1);
    expect(runtimeCard.body.elements[0].content).toBe(`PUBLIC_PROGRESS${'\u2063'.repeat(12)}`);
    expect(extractCardContent(runtime)).toBe('PUBLIC_PROGRESS');
    expect(projectGroupContextCard(runtime)).toEqual({ kind: 'runtime' });
    expect(projectGroupContextCard(simplified(runtime))).toEqual({ kind: 'runtime' });

    const message = markGroupContextCardPurpose(runtime, 'message');
    const messageCard = JSON.parse(message);
    expect(messageCard.body.elements).toHaveLength(1);
    expect(messageCard.body.elements[0].content).toBe(`PUBLIC_PROGRESS${'\u2063'.repeat(13)}`);
    expect(conversation(message).text).toBe('PUBLIC_PROGRESS');
    expect(conversation(simplified(message)).text).toBe('PUBLIC_PROGRESS');
  });

  it.each(['runtime', 'message', 'turn-message'] as const)('carries %s on existing image/table content without a Footer', purpose => {
    for (const body of ['![Preview](img_v3_purpose)', '| A | B |\n| --- | --- |\n| 1 | 2 |']) {
      const original = { schema: '2.0', body: { elements: buildImageCardElements(body, [], undefined, undefined, 'medium') } };
      const saved = structuredClone(original);
      const marked = markGroupContextCardPurpose(original, purpose);
      expect(original).toEqual(saved);
      expect(marked.body.elements).toHaveLength(saved.body.elements.length);
      expect(JSON.stringify(marked)).not.toContain('botmux_reply_footer');
      expect(markGroupContextCardPurpose(marked, purpose)).toEqual(marked);
      expect(projectGroupContextCard(JSON.stringify(marked))?.kind).toBe(purpose === 'runtime' ? 'runtime' : purpose === 'message' ? 'conversation' : 'unresolved');
      if (body.startsWith('!')) {
        // The list API drops image alt; it must request structured B rather
        // than accidentally sharing runtime images as conversation.
        expect(projectGroupContextCard(simplified(JSON.stringify(marked)), { botmuxSender: true })).toEqual({ kind: 'unresolved' });
      } else {
        const table = marked.body.elements[0];
        const flattened = JSON.stringify({ elements: [[{ tag: 'text', text: `A B\n${table.rows[0].c0} ${table.rows[0].c1}` }]] });
        expect(projectGroupContextCard(flattened)?.kind).toBe(purpose === 'runtime' ? 'runtime' : purpose === 'message' ? 'conversation' : 'unresolved');
        expect(extractCardContent(flattened)).not.toContain('\u2063');
      }
      const message = markGroupContextCardPurpose(marked, 'message');
      const projection = conversation(JSON.stringify(message));
      expect(projection.text).not.toContain('\u2063');
      expect(extractCardContent(JSON.stringify(message))).not.toContain('\u2063');
      expect(projection.content).not.toContain('\u2063');
      expect(projection.resources.map(resource => resource.key)).toEqual(body.startsWith('!') ? ['img_v3_purpose'] : []);
      if (body.startsWith('!')) expect(projection.text).toContain('Preview');
      else expect(projection.text).toContain('| A | B |');
    }
  });

  describe.each(['image-first', 'table-first'])('%s mixed media', order => {
    it.each(['runtime', 'message', 'turn-message'] as const)('retains %s after the list API drops image alt', purpose => {
      const image = '![Preview](img_v3_mixed)';
      const table = '| A | B |\n| --- | --- |\n| 1 | 2 |';
      const body = order === 'image-first' ? `${image}\n\n${table}` : `${table}\n\n${image}`;
      const marked = markGroupContextCardPurpose({ schema: '2.0', body: {
        elements: buildImageCardElements(body, [], undefined, undefined, 'medium'),
      } }, purpose);
      const flat: any[][] = [];
      const visit = (node: any): void => {
        if (Array.isArray(node)) { node.forEach(visit); return; }
        if (!node || typeof node !== 'object') return;
        if (node.tag === 'img') flat.push([{ tag: 'img', image_key: node.img_key }]);
        if (node.tag === 'table') flat.push([{ tag: 'text', text: `A B\n${node.rows[0].c0} ${node.rows[0].c1}` }]);
        visit(node.elements); visit(node.columns);
      };
      visit(marked.body.elements);
      const raw = JSON.stringify({ elements: flat });
      expect(projectGroupContextCard(raw)?.kind).toBe(purpose === 'runtime' ? 'runtime' : purpose === 'message' ? 'conversation' : 'unresolved');
      expect(JSON.stringify(marked)).not.toContain('botmux_reply_footer');
      if (purpose === 'message') {
        const projected = conversation(raw);
        expect(projected.resources.map(resource => resource.key)).toEqual(['img_v3_mixed']);
        expect(projected.text).toContain('1 2');
        expect(projected.text).not.toContain('\u2063');
      }
    });
  });

  it('replaces an older image purpose when switching mixed cards to a table carrier', () => {
    const card = { schema: '2.0', body: { elements: [
      { tag: 'img', img_key: 'img_v3_old', alt: { tag: 'plain_text', content: `Preview${'\u2063'.repeat(12)}` } },
      { tag: 'table', columns: [{ name: 'c0', display_name: 'A', data_type: 'lark_md' }], rows: [{ c0: 'Public' }] },
    ] } };
    const next = markGroupContextCardPurpose(card, 'message');
    expect(next.body.elements[0].alt?.content).toBe('Preview');
    expect(projectGroupContextCard(JSON.stringify(next))?.kind).toBe('conversation');
    expect(markGroupContextCardPurpose(next, 'message')).toEqual(next);
    expect(JSON.stringify(card)).toContain('\u2063');
  });

  it('keeps unmarked image lists on the ordinary parsing path without producer evidence', () => {
    const raw = JSON.stringify({ elements: [[{ tag: 'img', image_key: 'img_v3_external' }]] });
    expect(projectGroupContextCard(raw)).toBeUndefined();
  });

  describe.each([undefined, 'Sales'])('native chart title=%s', title => {
    it.each(['runtime', 'message', 'turn-message'] as const)('carries %s without adding a Footer or changing chart data', purpose => {
      const fence = '```vega-lite\n' + JSON.stringify({ ...(title ? { title } : {}),
        data: { values: [{ category: 'A', value: 1 }, { category: 'B', value: 2 }] },
        mark: 'bar', encoding: { x: { field: 'category' }, y: { field: 'value' } },
      }) + '\n```';
      const original = { schema: '2.0', body: { elements: buildImageCardElements(fence, []) } };
      const snapshot = structuredClone(original);
      const marked = markGroupContextCardPurpose(original, purpose);
      expect(original).toEqual(snapshot);
      expect(marked.body.elements.map((node: any) => node.tag)).toEqual(['chart']);
      expect(marked.body.elements[0].chart_spec).toEqual(snapshot.body.elements[0].chart_spec);
      expect(JSON.stringify(marked)).not.toContain('botmux_reply_footer');
      expect(markGroupContextCardPurpose(marked, purpose)).toEqual(marked);
      expect(projectGroupContextCard(JSON.stringify(marked))?.kind).toBe(purpose === 'runtime' ? 'runtime' : purpose === 'message' ? 'conversation' : 'unresolved');
      const message = markGroupContextCardPurpose(marked, 'message');
      const projected = conversation(JSON.stringify(message));
      expect(projected.text).toContain('| A | 1 |');
      expect(projected.text).toContain('| B | 2 |');
      if (title) expect(projected.text).toContain(title);
      expect(projected.text).not.toContain('botmux_group_context_chart');
      expect(projected.text).not.toContain('\u2063');
    });
  });

  it('keeps unmarked structured image cards on the ordinary parsing path', () => {
    expect(projectGroupContextCard(JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'img', img_key: 'img_v3_unmarked', alt: { tag: 'plain_text', content: 'Preview' } },
    ] } }))).toBeUndefined();
  });

  it('strips an inline purpose marker from a promoted heading in both API shapes', () => {
    const raw = JSON.stringify({
      schema: '2.0',
      body: { elements: buildImageCardElements('# 通知标题\n\n请查收附件', []) },
    });
    const assertCleanHeading = (content: string, atx: boolean) => {
      const text = extractCardContent(content);
      expect(text).toContain(atx ? '# 通知标题' : '通知标题');
      expect(text).toContain('请查收附件');
      expect(text).not.toContain('\u2063');
    };

    const runtime = markGroupContextCardPurpose(raw, 'runtime');
    assertCleanHeading(runtime, true);
    assertCleanHeading(simplified(runtime), false);
    expect(projectGroupContextCard(runtime)).toEqual({ kind: 'runtime' });
    expect(projectGroupContextCard(simplified(runtime))).toEqual({ kind: 'runtime' });

    const message = markGroupContextCardPurpose(raw, 'message');
    assertCleanHeading(message, true);
    assertCleanHeading(simplified(message), false);
    expect(conversation(message).turnReply).toBe(false);
    expect(conversation(simplified(message)).turnReply).toBe(false);

    const turnMessage = buildTurnReplyCard(record({ finalCard: raw }), presentation);
    assertCleanHeading(turnMessage, true);
    expect(conversation(turnMessage).turnReply).toBe(true);
    expect(projectGroupContextCard(simplified(turnMessage))).toEqual({ kind: 'unresolved' });
  });

  it('leaves ordinary author and third-party cards unclassified even when they contain status words', () => {
    for (const raw of [buildCanonicalFinalReplyCard({ markdown: 'Working; Completed; 正在处理' }),
      JSON.stringify({ title: 'Working', elements: [[{ tag: 'text', text: 'Completed' }]] }), '{']) {
      expect(projectGroupContextCard(raw)).toBeUndefined();
    }
  });

  it('extracts legacy final bodies only when their canonical footer establishes the final-card boundary', () => {
    const final = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'LEGACY_FINAL' }));
    final.body.elements.unshift({ tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中**' });
    final.body.elements.splice(2, 0, { tag: 'collapsible_panel', header: { title: { tag: 'plain_text', content: '📋 执行过程' } },
      elements: [{ tag: 'markdown', content: 'LEGACY_PRIVATE' }, { tag: 'img', img_key: 'img_tool' }] });
    const projected = conversation(JSON.stringify(final));
    expect(projected.text).toBe('LEGACY_FINAL');
    expect(projected.resources).toEqual([]);
    expect(projected.turnReply).toBe(true);
  });

  it('treats uncertain legacy status bodies as unresolved instead of sharing progress', () => {
    const raw = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '✅ **已完成**' },
      { tag: 'markdown', content: 'May be progress, may be a final' },
    ] } });
    expect(projectGroupContextCard(raw)).toEqual({ kind: 'unresolved' });
  });

  it('retains a verified legacy question prefix and options while excluding deadline and tool output', () => {
    // Frozen copy of what the embedded Ask looked like before role IDs (cards already in chat history).
    const button = (label: string, value: Record<string, string>, type = 'default') => ({ tag: 'column', width: 'auto', elements: [{
      tag: 'button', text: { tag: 'plain_text', content: label }, type,
      behaviors: [{ type: 'callback', value: { ...value, ask_id: 'legacy_ask', nonce: 'NONCE' } }],
    }] });
    const options = (i: number, labels: string[]) => ({ tag: 'column_set', flex_mode: 'flow', columns: labels.map((label, j) =>
      button(label, { action: 'ask_toggle', key: 'ab'[j]!, question_index: String(i) })) });
    const legacyAsk = [
      { tag: 'markdown', content: 'LEGACY_QUESTION_ONE?' }, options(0, ['ONE_A', 'ONE_B']),
      { tag: 'markdown', content: 'LEGACY_QUESTION_TWO?' }, options(1, ['TWO_A', 'TWO_B']),
      { tag: 'column_set', flex_mode: 'flow', columns: [button('提交', { action: 'ask_submit' }, 'primary')] },
      { tag: 'markdown', text_size: 'notation', content: '💬 选项都不合适？直接在话题里回复你的答案即可。\n截止: 1969/12/31 16:01:40\n本群可对话成员' },
    ];
    const raw = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '🙋 **等待你确认**' },
      ...legacyAsk,
      { tag: 'collapsible_panel', header: { title: { tag: 'plain_text', content: '📋 执行过程' } },
        elements: [{ tag: 'markdown', content: 'TOOL_PRIVATE' }] },
    ] } });
    const projected = conversation(stampBotmuxCallbackMarkers(raw));
    for (const text of ['LEGACY_QUESTION_ONE?', 'LEGACY_QUESTION_TWO?', 'ONE_A', 'ONE_B', 'TWO_A', 'TWO_B']) expect(projected.text).toContain(text);
    expect(projected.content).not.toMatch(/PRIVATE|NONCE|button|ask_submit|截止/);
    const withFinal = JSON.parse(raw);
    withFinal.body.elements.push(...JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'SEPARATE_FINAL' })).body.elements);
    const both = conversation(JSON.stringify(withFinal));
    expect(both.text).toContain('SEPARATE_FINAL');
    expect(both.text).toContain('LEGACY_QUESTION_TWO?');
    expect(both.content).not.toMatch(/PRIVATE|NONCE|button|ask_submit|截止/);
  });

  it('does not infer a legacy final from a malformed status identity or marker-only footer', () => {
    const final = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'Could be anything' }));
    final.body.elements.unshift({ tag: 'markdown', element_id: 'botmux_turn_status', content: 'My custom title' });
    expect(projectGroupContextCard(JSON.stringify(final))).toEqual({ kind: 'unresolved' });
    final.body.elements[0].content = '✅ **已完成**';
    final.body.elements.at(-1).content = "<font color='grey'>\u2063\u2063\u2063\u2063</font>";
    expect(projectGroupContextCard(JSON.stringify(final))).toEqual({ kind: 'unresolved' });
  });

  it('does not remove meaningful author field values from a formal answer', () => {
    const final = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'Answer' }));
    final.body.elements.unshift({ tag: 'markdown', element_id: 'custom', property: { value: 'author-value', content: 'PUBLIC_FIELD' } });
    const raw = buildTurnReplyCard(record({ finalCard: JSON.stringify(final) }), presentation);
    expect(JSON.parse(conversation(raw).content).body.elements[0]).toEqual(final.body.elements[0]);
  });

  it('projects the actual card inside a user_dsl wrapper before the generic parser unwraps it', () => {
    const runtime = buildTurnReplyCard(record(), presentation);
    const wrap = (raw: string) => JSON.stringify({ user_dsl: raw, elements: [[{ tag: 'text', text: 'OUTER_PRIVATE' }]], __botmux_card_text__: 'MERGED_PRIVATE' });
    expect(projectGroupContextCard(wrap(runtime))).toEqual({ kind: 'runtime' });
    const raw = buildTurnReplyCard(record({ finalCard: buildCanonicalFinalReplyCard({ markdown: 'INNER_FINAL' }) }), presentation);
    const projected = conversation(wrap(raw));
    expect(projected.text).toBe('INNER_FINAL');
    expect(projected.content).not.toMatch(/PRIVATE|user_dsl/);
  });

  it('retains a final answer after Lark normalizes markdown into property trees', () => {
    const card = JSON.parse(buildTurnReplyCard(record({ finalCard: buildCanonicalFinalReplyCard({ markdown: 'NORMALIZED_FINAL' }) }), presentation));
    for (const element of card.body.elements) {
      if (element.tag !== 'markdown') continue;
      element.property = { elements: [{ tag: 'plain_text', property: { content: element.content, textAlign: 'left' } }], markdownElements: [], originTag: 'lark_md' };
      delete element.content;
    }
    expect(conversation(JSON.stringify(card)).text).toBe('NORMALIZED_FINAL');
  });

  it.each([false, true])('retains legacy final text after status/footer normalization with plain rendered text=%s', plain => {
    const card = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'LEGACY_NORMALIZED_FINAL' }));
    card.body.elements.unshift({ tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 1.0s**' });
    card.body.elements.push({ tag: 'collapsible_panel', header: { title: { tag: 'plain_text', content: '📋 Activity (1 tool call)' } },
      elements: [{ tag: 'markdown', content: 'PRIVATE_PROCESS' }, { tag: 'img', img_key: 'img_tool' }] });
    for (const element of card.body.elements) {
      if (element.tag !== 'markdown') continue;
      const text = plain ? element.content.replace(/<[^>]+>/g, '').replace(/\*\*/g, '') : element.content;
      element.property = { elements: [{ tag: 'plain_text', property: { content: text } }], markdownElements: [], originTag: 'lark_md' };
      delete element.content;
      delete element.text_size;
    }
    const projected = conversation(JSON.stringify(card));
    expect(projected.text).toBe('LEGACY_NORMALIZED_FINAL');
    expect(projected.resources).toEqual([]);
    expect(projected.turnReply).toBe(true);
    const footer = card.body.elements.find((element: any) => element.element_id === 'botmux_reply_footer');
    footer.property.elements[0].property.content = '\u2063'.repeat(4);
    expect(projectGroupContextCard(JSON.stringify(card))).toEqual({ kind: 'unresolved' });
  });

  it.each([false, true])('excludes legacy English counted activity panels with normalized title=%s', normalized => {
    const final = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'PUBLIC_FINAL' }));
    final.body.elements.unshift({ tag: 'markdown', element_id: 'botmux_turn_status', content: '✅ **Completed**' });
    final.body.elements.push({ tag: 'collapsible_panel', header: { title: { tag: 'plain_text',
      ...(normalized ? { property: { content: '📋 Activity (1 tool call)' } } : { content: '📋 Activity (1 tool call)' }) } },
      elements: [{ tag: 'markdown', content: 'PRIVATE_OUTPUT' }, { tag: 'img', img_key: 'img_tool' }] });
    const projected = conversation(JSON.stringify(final));
    expect(projected.text).toBe('PUBLIC_FINAL');
    expect(projected.resources).toEqual([]);
  });

  it('retains an author link-button destination as text while excluding its interactive control', () => {
    const final = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'PUBLIC_FINAL' }));
    final.body.elements.push({ tag: 'button', element_id: 'author_link', text: { tag: 'plain_text', content: 'Read the report' },
      behaviors: [{ type: 'open_url', default_url: 'https://example.com/report' }] });
    const raw = buildTurnReplyCard(record({ finalCard: JSON.stringify(final) }), presentation);
    const projected = conversation(raw);
    expect(projected.text).toContain('[Read the report](https://example.com/report)');
    expect(projected.content).not.toContain('"tag":"button"');
  });

  it('does not interpret callback payload text as a rendered purpose marker', () => {
    const plain = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'AUTHOR_TEXT' }));
    plain.body.elements.push({ tag: 'button', text: { tag: 'plain_text', content: 'Action' },
      behaviors: [{ type: 'callback', value: { text: '\u2063'.repeat(12) } }] });
    expect(projectGroupContextCard(JSON.stringify(plain))).toBeUndefined();
  });

  it('tolerates malformed JSON values and callback shapes', () => {
    for (const raw of ['null', '[]', '1', '{']) {
      expect(markGroupContextCardPurpose(raw, 'runtime')).toBe(raw);
      expect(projectGroupContextCard(raw)).toBeUndefined();
    }
    const final = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'PUBLIC_FINAL' }));
    final.body.elements.push({ tag: 'button', text: 'Malformed', behaviors: {} });
    const raw = buildTurnReplyCard(record({ finalCard: JSON.stringify(final) }), presentation);
    expect(conversation(raw).text).toBe('PUBLIC_FINAL');
  });

  it('uses the explicit options region after normalized B strips callback metadata', () => {
    const card = JSON.parse(buildTurnReplyCard(record({ asks: [{ ask: {
      askId: 'ask', nonce: 'NONCE', larkAppId: 'app_test', chatId: 'chat', rootMessageId: 'root', sessionId: 'session',
      createdAt: 1, deadlineAt: 100000, settled: false,
      questions: [{ prompt: 'PUBLIC_QUESTION?', multiSelect: false, options: [{ key: 'yes', label: 'PUBLIC_YES' }, { key: 'no', label: 'PUBLIC_NO' }] }],
    } }] }), presentation));
    const all = (node: any): any[] => node && typeof node === 'object' ? [node, ...Object.values(node).flatMap(all)] : [];
    const regions = all(card).filter(node => node.element_id?.startsWith?.('botmux_turn_options_'));
    expect(regions).toHaveLength(2);
    for (const region of regions) {
      delete region.behaviors;
      for (const node of all(region)) {
        if (node.tag === 'markdown') { node.property = { content: node.content }; delete node.content; }
        if (node.tag === 'checker') node.text = { tag: 'plain_text', property: { content: node.text.content } };
      }
    }
    const projected = conversation(JSON.stringify(card));
    expect(projected.text).toContain('PUBLIC_YES');
    expect(projected.text).toContain('PUBLIC_NO');
  });

  it('keeps progress heading hierarchy in ordinary history while excluding it from shared context', () => {
    const raw = buildTurnReplyCard(record({ progress: ['# Checking the build'], activity: [], tools: [] }), presentation);
    expect(extractCardContent(raw)).toContain('# Checking the build');
    expect(projectGroupContextCard(raw)).toEqual({ kind: 'runtime' });
  });
});

describe('isRuntimeOnlyLegacyCard (progress counting)', () => {
  const card = (elements: unknown[]) => JSON.stringify({ schema: '2.0', body: { elements } });
  it('recognizes status + process-only legacy cards', () => {
    expect(isRuntimeOnlyLegacyCard(card([
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' },
      { tag: 'div', element_id: 'botmux_turn_process', elements: [
        { tag: 'markdown', content: 'PROCESS_LOG' }, { tag: 'img', img_key: 'p' },
      ] },
    ]))).toBe(true);
  });
  it('recognizes pure desktop runtime status cards with action buttons', () => {
    expect(isRuntimeOnlyLegacyCard(card([
      { tag: 'markdown', content: '[卡片: 🖥️ Codex · task — 工作中]' },
      { tag: 'column_set', columns: [{ elements: [{ tag: 'button', text: { content: '打开 Web 终端' } }] }] },
    ]))).toBe(true);
  });
  it('does not treat a status line followed by authored reply as runtime-only', () => {
    expect(isRuntimeOnlyLegacyCard(card([
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' },
      { tag: 'markdown', content: 'PUBLIC_PEER_REPLY' },
    ]))).toBe(false);
  });
  it('does not treat an authored image beside process as runtime-only', () => {
    expect(isRuntimeOnlyLegacyCard(card([
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' },
      { tag: 'div', element_id: 'botmux_turn_process', elements: [{ tag: 'markdown', content: 'LOG' }] },
      { tag: 'img', img_key: 'authored' },
    ]))).toBe(false);
  });
  it('does not claim runtime-only for an unmarked ordinary card', () => {
    expect(isRuntimeOnlyLegacyCard(card([{ tag: 'markdown', content: 'hello' }]))).toBe(false);
  });
});

describe('isRuntimeOnlyLegacyCard authored-content matrix (round 4)', () => {
  const card = (elements: unknown[], header?: unknown) => JSON.stringify({ schema: '2.0', header, body: { elements } });
  const status = { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' };
  const expectAuthored = (name: string, raw: string) => it(`${name} is not runtime-only`, () => {
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(false);
  });
  expectAuthored('desktopInlineReply', card([
    { tag: 'markdown', content: '[卡片: 🖥️ Codex · task — 工作中]\nPUBLIC_PEER_REPLY' },
  ]));
  expectAuthored('authoredNote', card([
    status,
    { tag: 'note', elements: [{ tag: 'plain_text', content: 'PUBLIC_PEER_REPLY' }] },
  ]));
  expectAuthored('authoredTable', card([
    status,
    { tag: 'table', columns: [{ name: 'c', data_type: 'text' }], rows: [{ c: 'PUBLIC_TABLE' }] },
  ]));
  expectAuthored('authoredChart', card([
    status,
    { tag: 'chart', chart_spec: '{"series":[]}', content: 'PUBLIC_CHART' },
  ]));
  expectAuthored('authoredUnknownWidget', card([
    status,
    { tag: 'custom_widget', widget_type: 'x', text: 'PUBLIC_WIDGET' },
  ]));
  expectAuthored('authoredDiv', card([
    status,
    { tag: 'div', text: { content: 'PUBLIC_DIV' } },
  ]));
  it('recognizes production header-title desktop card with button-only body', () => {
    const raw = card(
      [{ tag: 'column_set', columns: [{ elements: [{ tag: 'button', text: { content: '打开 Web 终端' } }] }] }],
      { title: { tag: 'plain_text', content: '🖥️ Codex · task — 工作中' } },
    );
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(true);
  });
});

describe('isRuntimeOnlyLegacyCard unknown container own-text (round 5 correction)', () => {
  it('does not let runtime button children hide authored text on the container', () => {
    const raw = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' },
      { tag: 'custom_widget', text: 'PUBLIC_PEER_REPLY', elements: [{ tag: 'button', text: { content: 'x' } }] },
    ] } });
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(false);
  });
});

describe('isRuntimeOnlyLegacyCard own/children/property (round 6)', () => {
  const card = (elements: unknown[], header?: unknown) => JSON.stringify({ schema: '2.0', header, body: { elements } });
  const reply = { tag: 'markdown', content: 'PUBLIC_PEER_REPLY' };
  const pureStatus = '💭 **处理中 · 12.0s**';
  it('pure-status own text still vetoes when a child has a reply', () => {
    expect(isRuntimeOnlyLegacyCard(card([
      { tag: 'custom_widget', text: pureStatus, elements: [reply] },
    ]))).toBe(false);
  });
  it('does not return true for a textless div whose elements carry a reply', () => {
    expect(isRuntimeOnlyLegacyCard(card([{ tag: 'div', elements: [reply] }]))).toBe(false);
  });
  it.each([
    ['property.content', { tag: 'markdown', property: { content: 'PUBLIC_PROPERTY' } }],
    ['property.elements', { tag: 'markdown', property: { elements: [reply] } }],
    ['unknown property container', { tag: 'custom_widget', property: { content: 'PUBLIC_PC' }, elements: [{ tag: 'button' }] }],
  ])('treats %s as authored', (_name, element) => {
    expect(isRuntimeOnlyLegacyCard(card([element]))).toBe(false);
  });
  it('still skips a pure status leaf and a process-only container', () => {
    expect(isRuntimeOnlyLegacyCard(card([{ tag: 'markdown', content: pureStatus }]))).toBe(true);
    expect(isRuntimeOnlyLegacyCard(card([
      { tag: 'markdown', element_id: 'botmux_turn_status', content: pureStatus },
      { tag: 'div', element_id: 'botmux_turn_process', elements: [{ tag: 'markdown', content: 'LOG' }] },
    ]))).toBe(true);
  });
});

describe('isRuntimeOnlyLegacyCard property status signal (round 7)', () => {
  const card = (elements: unknown[]) => JSON.stringify({ schema: '2.0', body: { elements } });
  const pureStatus = '💭 **处理中 · 12.0s**';
  it('recognizes a pure status nested under property.elements as a signal leaf', () => {
    expect(isRuntimeOnlyLegacyCard(card([
      { tag: 'markdown', property: { elements: [{ tag: 'markdown', content: pureStatus }] } },
    ]))).toBe(true);
  });
  it('recognizes that property status plus runtime buttons as runtime-only', () => {
    expect(isRuntimeOnlyLegacyCard(card([
      { tag: 'markdown', property: { elements: [{ tag: 'markdown', content: pureStatus }] } },
      { tag: 'button' },
    ]))).toBe(true);
  });
});

describe('isRuntimeOnlyLegacyCard nested text.property (round 8)', () => {
  const card = (elements: unknown[]) => JSON.stringify({ schema: '2.0', body: { elements } });
  const reply = { tag: 'markdown', content: 'PUBLIC_PEER_REPLY' };
  it.each([
    ['text.property.content', { tag: 'div', text: { tag: 'plain_text', property: { content: 'PUBLIC_NESTED' } } }],
    ['text.property.elements', { tag: 'div', text: { tag: 'plain_text', property: { elements: [reply] } } }],
    ['property.text.property', { tag: 'x', property: { text: { property: { content: 'PUBLIC_DEEP' } } } }],
  ])('treats nested %s authored text as not runtime-only', (_name, element) => {
    expect(isRuntimeOnlyLegacyCard(card([element]))).toBe(false);
  });
  it('recognizes a deep nested pure status as runtime signal', () => {
    const ps = '💭 **处理中 · 12.0s**';
    expect(isRuntimeOnlyLegacyCard(card([
      { tag: 'div', text: { tag: 'plain_text', property: { content: ps } } },
    ]))).toBe(true);
  });
});

describe('isRuntimeOnlyLegacyCard recursive normalization (round 9)', () => {
  const card = (elements: unknown[], header?: unknown) => JSON.stringify({ schema: '2.0', header, body: { elements } });
  const reply = { tag: 'markdown', content: 'PUBLIC_PEER_REPLY' };
  const ps = '💭 **处理中 · 12.0s**';
  it('flattens nested Format A element arrays and still finds authored reply', () => {
    expect(isRuntimeOnlyLegacyCard(card([
      { tag: 'markdown', element_id: 'botmux_turn_status', content: ps },
      { tag: 'div', elements: [[reply]] },
    ]))).toBe(false);
  });
  it('recognizes a status under div.text.property.elements', () => {
    expect(isRuntimeOnlyLegacyCard(card([
      { tag: 'div', text: { tag: 'plain_text', property: { elements: [{ tag: 'markdown', content: ps }] } } },
    ]))).toBe(true);
  });
  it('recognizes a bold-normalized status without ** markers', () => {
    expect(isRuntimeOnlyLegacyCard(card([
      { tag: 'markdown', property: { content: '💭 处理中 · 12.0s' }, textStyle: { attributes: ['bold'] } },
    ]))).toBe(true);
  });
  it('fails closed on depth beyond the limit instead of treating unknown as empty', () => {
    let deep: unknown = { content: ps };
    for (let i = 0; i < 12; i += 1) deep = { property: deep };
    expect(isRuntimeOnlyLegacyCard(card([deep]))).toBe(false);
  });
});

describe('isRuntimeOnlyLegacyCard conservative leaves (round 10)', () => {
  const card = (elements: unknown[], header?: unknown) => JSON.stringify({ schema: '2.0', header, body: { elements } });
  const status = { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' };
  it.each([
    ['authoredCustomTitle', card([status, { tag: 'custom_widget', title: 'PUBLIC_PEER_REPLY' }])],
    ['authoredHeaderTitle', card([status], { title: 'PUBLIC_PEER_REPLY' })],
    ['plainWorkingReply', card([{ tag: 'markdown', content: 'Working' }])],
    ['plainCompletedReply', card([{ tag: 'markdown', content: 'Completed' }])],
    ['unknownEmptyLeaf', card([status, { tag: 'custom_widget', widget_type: 'x' }])],
  ])('%s is fail-closed (not runtime-only)', (_name, raw) => {
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(false);
  });
});

describe('isRuntimeOnlyLegacyCard control evidence and icon pairing (round 11)', () => {
  const card = (elements: unknown[]) => JSON.stringify({ schema: '2.0', body: { elements } });
  it('does not treat a generic author-link button alone as runtime', () => {
    expect(isRuntimeOnlyLegacyCard(card([
      { tag: 'button', text: { content: 'Read the report' } },
    ]))).toBe(false);
  });
  it.each([
    ['✅ Working', '✅'],
    ['💭 Completed', '💭'],
  ])('rejects mismatched icon/label pair %s', (text) => {
    expect(isRuntimeOnlyLegacyCard(card([{ tag: 'markdown', content: text }]))).toBe(false);
  });
  it('accepts correctly paired icon/label statuses without ** markers', () => {
    expect(isRuntimeOnlyLegacyCard(card([{ tag: 'markdown', content: '✅ 已完成 · 12.0s' }]))).toBe(true);
    expect(isRuntimeOnlyLegacyCard(card([{ tag: 'markdown', content: '💭 处理中 · 12.0s' }]))).toBe(true);
  });
});

describe('isRuntimeOnlyLegacyCard mixed status + button veto (round 12)', () => {
  const card = (elements: unknown[]) => JSON.stringify({ schema: '2.0', body: { elements } });
  const status = { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' };
  it('vetoes a status card containing an author-link button', () => {
    expect(isRuntimeOnlyLegacyCard(card([
      status,
      { tag: 'button', text: { content: 'Read the report' }, url: 'https://example.com/r' },
    ]))).toBe(false);
  });
  it('vetoes a status card containing an unknown labeled action button', () => {
    expect(isRuntimeOnlyLegacyCard(card([
      status,
      { tag: 'button', text: { content: 'Read the report' } },
    ]))).toBe(false);
  });
  it('keeps desktop runtime action buttons neutral alongside a status', () => {
    expect(isRuntimeOnlyLegacyCard(card([
      { tag: 'markdown', content: '[卡片: 🖥️ C — 工作中]' },
      { tag: 'column_set', columns: [{ elements: [{ tag: 'button', text: { content: '打开 Web 终端' } }] }] },
    ]))).toBe(true);
  });
});

describe('isRuntimeOnlyLegacyCard desktop action with link (round 13)', () => {
  const card = (elements: unknown[]) => JSON.stringify({ schema: '2.0', body: { elements } });
  it.each([
    ['desktopHeaderRuntimeLink', { header: { title: { content: '🖥️ C — 工作中' } }, body: { elements: [
      { tag: 'column_set', columns: [{ elements: [{ tag: 'button', text: { content: '打开 Web 终端' }, url: 'https://terminal.example' }] }] }] } }],
    ['desktopBodyRuntimeLink', { body: { elements: [
      { tag: 'markdown', content: '[卡片: 🖥️ C — 工作中]' },
      { tag: 'column_set', columns: [{ elements: [{ tag: 'button', text: { content: '打开 Web 终端' }, url: 'https://terminal.example' }] }] }] } }],
  ])('%s stays runtime-only despite open_url', (_name, raw) => {
    expect(isRuntimeOnlyLegacyCard(JSON.stringify(raw))).toBe(true);
  });
});

describe('isRuntimeOnlyLegacyCard desktop action provenance (round 14)', () => {
  const button = (content: string, url?: string) => ({
    tag: 'button', text: { content }, ...(url ? { url } : {}),
  });
  const cardWith = (elements: unknown[], header?: unknown) =>
    JSON.stringify(header ? { schema: '2.0', header, body: { elements } } : { schema: '2.0', body: { elements } });

  it.each([
    ['bare same-label button is an authored report link', [
      { tag: 'markdown', content: '报告已生成，点击查看' },
      { tag: 'column_set', columns: [{ elements: [button('打开 Web 终端', 'https://report.example.com/r')] }] },
    ], undefined],
    ['bare same-label button alone carries the report href', [
      button('打开 Web 终端', 'https://report.example.com/r'),
    ], undefined],
    ['generic status plus bare same-label href and another authored link', [
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' },
      button('打开 Web 终端', 'https://report.example.com/r'),
      button('查看报告', 'https://report.example.com/r2'),
    ], undefined],
  ])('%s stays authored (not runtime-only)', (_name, elements, header) => {
    expect(isRuntimeOnlyLegacyCard(cardWith(elements, header))).toBe(false);
  });

  it.each([
    ['🖥️ 打开 Web 终端', '🖥️ 打开 Web 终端', '🖥️ Codex — 工作中', 'header'],
    ['🖥️ Open Web Terminal', '🖥️ Open Web Terminal', '[卡片: 🖥️ Codex — Working]', 'body'],
    ['🖥️ 打开可操作 Web 终端', '🖥️ 打开可操作 Web 终端', '[卡片: 🖥️ Codex · task — 工作中]', 'body'],
  ])('accepts production emoji-prefixed action %s with open_url', (_name, label, status, placement) => {
    const action = { tag: 'column_set', columns: [{ elements: [button(label, 'https://terminal.example')] }] };
    const raw = placement === 'header'
      ? cardWith([action], { title: { content: status } })
      : cardWith([{ tag: 'markdown', content: status }, action]);
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(true);
  });

  it('does not trust an emoji-prefixed known action when the card has no runtime signal', () => {
    expect(isRuntimeOnlyLegacyCard(cardWith([
      { tag: 'column_set', columns: [{ elements: [button('🖥️ 打开 Web 终端', 'https://terminal.example')] }] },
    ]))).toBe(false);
  });

  it('accepts a bare production label when the card carries real desktop status provenance', () => {
    expect(isRuntimeOnlyLegacyCard(cardWith([
      { tag: 'markdown', content: '[卡片: 🖥️ Codex · task — 工作中]' },
      { tag: 'column_set', columns: [{ elements: [button('打开 Web 终端', 'https://terminal.example')] }] },
    ]))).toBe(true);
  });

  it('does not let a bare known label launder an author href under a generic status', () => {
    // The exact sameLabelAuthorLink attack shape: one status line plus a single
    // button that reuses the production label but points at an authored report.
    expect(isRuntimeOnlyLegacyCard(cardWith([
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' },
      { tag: 'column_set', columns: [{ elements: [button('打开 Web 终端', 'https://report.example.com/r')] }] },
    ]))).toBe(false);
  });

  it('keeps the href veto for an emoji-prefixed known label without desktop provenance', () => {
    // Copying the production emoji label is still label-only evidence: under a
    // generic status the button points at an authored report, not the terminal.
    expect(isRuntimeOnlyLegacyCard(cardWith([
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' },
      { tag: 'column_set', columns: [{ elements: [button('🖥️ 打开 Web 终端', 'https://report.example.com/r')] }] },
    ]))).toBe(false);
  });
});

describe('isRuntimeOnlyLegacyCard provenance is structural, not whole-JSON (round 15)', () => {
  const genericStatus = { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' };

  it.each([
    ['provenanceInUrl', {
      tag: 'button', text: { content: '打开 Web 终端' },
      url: 'https://report.example.com/r?note=🖥️fake—工作中',
    }],
    ['provenanceMarkerInUrl', {
      tag: 'button', text: { content: '打开 Web 终端' },
      url: 'https://report.example.com/r?ref=[卡片: 🖥️',
    }],
    ['provenanceInMultiUrl', {
      tag: 'button', text: { content: '打开 Web 终端' },
      multi_url: { url: 'https://report.example.com/r?x=🖥️fake—工作中' },
    }],
    ['provenanceInBehavior', {
      tag: 'button', text: { content: '打开 Web 终端' },
      behaviors: [{ type: 'open_url', default_url: 'https://report.example.com/r?x=[卡片: 🖥️' }],
    }],
    ['provenanceInCallbackValue', {
      tag: 'button', text: { content: '打开 Web 终端' },
      value: { action: 'open_report', note: '[卡片: 🖥️ C — 工作中]' },
    }],
  ])('does not grant desktop trust from marker in %s', (_name, action) => {
    const raw = JSON.stringify({ schema: '2.0', body: { elements: [genericStatus, action] } });
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(false);
  });

  it('still trusts a canonical marker in an actual body status node', () => {
    const raw = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', content: '[卡片: 🖥️ C — 工作中]' },
      { tag: 'button', text: { content: '打开 Web 终端' }, url: 'https://terminal.example' },
    ] } });
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(true);
  });
});

describe('isRuntimeOnlyLegacyCard runtime-id href veto + i18n action coverage (round 16)', () => {
  const status = { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' };

  it.each([
    ['exact probe: botmux_turn_control + Read report url', 'botmux_turn_control', 'Read report', 'https://report.example/r'],
    ['control id with canonical terminal label + report url', 'botmux_turn_control', '打开 Web 终端', 'https://report.example/r'],
  ])('does not let runtime element_id %s prune an author href', (_name, elementId, label, url) => {
    const raw = JSON.stringify({ schema: '2.0', body: { elements: [
      status,
      { tag: 'button', element_id: elementId, text: { content: label }, url },
    ] } });
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(false);
  });

  it('still prunes a runtime-id callback control without a destination', () => {
    const raw = JSON.stringify({ schema: '2.0', body: { elements: [
      status,
      { tag: 'button', element_id: 'botmux_turn_control', text: { content: '停止' }, behaviors: [{ type: 'callback', value: { action: 'stop_turn' } }] },
    ] } });
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(true);
  });

  it.each([
    ['productionEnWritable', 'en', 'card.btn.open_writable_terminal', { multi_url: { url: 'https://t.example' } }],
    ['productionEnGetWrite', 'en', 'card.btn.get_write_link', { value: { action: 'get_write_link' } }],
    ['productionZhClose', 'zh', 'card.btn.close_session', { value: { action: 'close_session' } }],
    ['productionEnClose', 'en', 'card.btn.close_session', { value: { action: 'close_session' } }],
    ['productionZhGetWrite', 'zh', 'card.btn.get_write_link', { value: { action: 'get_write_link' } }],
    ['productionZhWritable', 'zh', 'card.btn.open_writable_terminal', { url: 'https://w.example' }],
  ] as const)('covers %s from the real i18n table in a desktop card', (_name, locale, key, extra) => {
    const label = t(key, undefined, locale);
    expect(label).toMatch(/Web Terminal|Web 终端|Write Link|获取操作链接|关闭会话|Close Session/);
    const raw = JSON.stringify({ schema: '2.0', header: { title: { content: locale === 'en' ? '🖥️ C — Working' : '🖥️ C — 工作中' } },
      body: { elements: [{ tag: 'button', text: { content: label }, ...extra }] } });
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(true);
  });

  it('keeps a canonical close label with a report href outside provenance authored', () => {
    const raw = JSON.stringify({ schema: '2.0', body: { elements: [
      status,
      { tag: 'button', text: { content: t('card.btn.close_session', undefined, 'en') }, url: 'https://report.example/r' },
    ] } });
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(false);
  });

  it.each([
    ['bare zh close', '关闭会话'],
    ['bare en close', 'Close Session'],
    ['bare en get-write', 'Get Write Link'],
    ['bare en writable', 'Open Writable Web Terminal'],
  ])('recognizes legacy bare canonical action %s in a desktop card', (_name, label) => {
    const raw = JSON.stringify({ schema: '2.0', header: { title: { content: '🖥️ C — Working' } },
      body: { elements: [{ tag: 'button', text: { content: label }, value: { action: 'runtime_control' } }] } });
    expect(isRuntimeOnlyLegacyCard(raw)).toBe(true);
  });
});
