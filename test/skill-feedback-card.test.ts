import { describe, expect, it, vi } from 'vitest';
import { buildCanonicalFinalReplyCard, buildContextualReplyCard, buildMarkdownCard, buildReplyCardFooterElements } from '../src/im/lark/md-card.js';
import { buildFeedbackElement, containsFeedbackElement, renderFeedbackCard, stripFeedbackElements } from '../src/im/lark/skill-feedback-card.js';
import { composeFinalCardSections } from '../src/im/lark/final-card-sections.js';
import { buildOncallGroupColumn } from '../src/im/lark/oncall-group.js';
import { normalizeFeedbackPolicy } from '../src/services/feedback-policy.js';
import MarkdownIt from 'markdown-it';

const policy = normalizeFeedbackPolicy({
  enabled: true,
  negativeFollowup: { reasons: [{ key: 'missing_context', label: '缺少关键信息' }] },
});
const baseCard = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'final answer', feedback: { policy }, brand: 'botmux' }));

function visible(card: unknown): string { return JSON.stringify(card); }

describe('final answer feedback card state machine', () => {
  it.each(['canonical', 'contextual'])('uses content-sized flow columns for configured feedback labels in %s replies', kind => {
    const customPolicy = normalizeFeedbackPolicy({
      enabled: true,
      buttons: policy.buttons.map(option => ({ ...option, label: `${option.label}，这是较长的自定义反馈文案` })),
    });
    const feedback = { policy: customPolicy };
    const card = JSON.parse(kind === 'canonical'
      ? buildCanonicalFinalReplyCard({ markdown: 'answer', feedback })
      : buildContextualReplyCard({ title: 'reply', assistantText: 'answer', assistantLabel: 'assistant', feedback }));
    const row = card.body.elements.find((element: any) => element.element_id === 'botmux_feedback');
    expect(row).toMatchObject({ tag: 'column_set', flex_mode: 'flow' });
    expect(row.columns).toHaveLength(customPolicy.buttons.length);
    for (const [index, option] of customPolicy.buttons.entries()) {
      expect(row.columns[index]).toMatchObject({
        tag: 'column', width: 'auto',
        elements: [{
          tag: 'button', text: { content: option.label }, type: option.style, disabled: false,
          behaviors: [{ type: 'callback', value: { action: 'feedback_submit', result: option.key } }],
        }],
      });
    }
  });

  it.each([false, true])('retains flow layout through negative feedback updates with allowReselect=%s', allowReselect => {
    const customPolicy = normalizeFeedbackPolicy({
      enabled: true, allowReselect,
      negativeFollowup: { reasons: [
        { key: 'missing_context', label: '缺少必要的背景信息和上下文' },
        { key: 'not_actionable', label: '建议暂时无法直接执行' },
        { key: 'wrong_conclusion', label: '结论与实际情况不一致' },
      ] },
    });
    const negative = customPolicy.buttons.find(option => option.semantic === 'negative')!;
    const selectedReason = customPolicy.negativeFollowup.reasons[1];
    const state = { feedbackId: 'fb_flow', result: negative.key, reasonKey: selectedReason.key };
    const expanded = renderFeedbackCard(baseCard, customPolicy, state);
    const updated: any = renderFeedbackCard(expanded, customPolicy, { ...state, comment: 'details' });
    for (const card of [expanded, updated] as any[]) {
      const row = card.body.elements.find((element: any) => element.element_id === 'botmux_feedback');
      expect(row.flex_mode).toBe('flow');
      for (const column of row.columns) {
        expect(column.width).toBe('auto');
        expect(column.elements[0].disabled).toBe(!allowReselect);
      }
      const reasons = card.body.elements.find((element: any) => element.element_id === 'botmux_feedback_reasons');
      expect(reasons).toMatchObject({ tag: 'column_set', flex_mode: 'flow' });
      expect(reasons.columns).toHaveLength(customPolicy.negativeFollowup.reasons.length);
      for (const [index, reason] of customPolicy.negativeFollowup.reasons.entries()) {
        const selected = reason.key === selectedReason.key;
        expect(reasons.columns[index]).toMatchObject({
          tag: 'column', width: 'auto',
          elements: [{
            text: { content: selected ? `✓ ${reason.label}` : reason.label },
            type: selected ? 'primary' : 'default',
            behaviors: [{ type: 'callback', value: {
              action: 'feedback_reason', reason_key: reason.key, expected_feedback_id: state.feedbackId,
            } }],
          }],
        });
      }
    }
  });

  it('renders configured initial actions before the footer without internal levels', () => {
    expect(visible(baseCard)).toContain('结论可用');
    expect(visible(baseCard)).toContain('有效推进');
    const elements = baseCard.body.elements;
    expect(elements.findIndex((element: any) => element.element_id === 'botmux_feedback')).toBeLessThan(elements.findIndex((element: any) => element.element_id === 'botmux_reply_footer'));
    expect(visible(baseCard)).not.toMatch(/L0|L1|L2/);
  });

  it('keeps button components, shows the selected label, and locks re-selection by default', () => {
    const card = renderFeedbackCard(baseCard, policy, { result: 'conclusive_usable' });
    expect(visible(card)).toContain('已选择：**结论可用**');
    expect(visible(card)).toContain('"disabled":true');
    expect(visible(card)).not.toContain('missing_context');
    expect((card as any).body.elements.filter((element: any) => element.element_id === 'botmux_feedback')).toHaveLength(1);
  });

  it('keeps buttons enabled only when re-selection is configured', () => {
    const reselectPolicy = normalizeFeedbackPolicy({ enabled: true, allowReselect: true });
    const reselectBase = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'answer', feedback: { policy: reselectPolicy } }));
    const card = renderFeedbackCard(reselectBase, reselectPolicy, { result: 'conclusive_usable' });
    expect(visible(card)).toContain('已选择：**结论可用**');
    expect(visible(card)).toContain('"disabled":false');
  });

  it('preserves all non-feedback elements when the card has no footer', () => {
    const noFooter = structuredClone(baseCard);
    noFooter.body.elements = noFooter.body.elements.filter((element: any) =>
      element.element_id !== 'botmux_reply_footer' && element.tag !== 'hr');
    noFooter.body.elements.push({ tag: 'markdown', element_id: 'after_feedback', content: 'keep me' });
    const card = renderFeedbackCard(noFooter, policy, { result: 'conclusive_usable' });
    const elements = (card as any).body.elements;
    expect(elements).toContainEqual(expect.objectContaining({ element_id: 'after_feedback', content: 'keep me' }));
    expect(elements.filter((element: any) => element.element_id === 'botmux_feedback')).toHaveLength(1);
  });

  it('expands reasons and comment form for a negative choice', () => {
    const card = renderFeedbackCard(baseCard, policy, { result: 'incorrect' });
    expect(visible(card)).toContain('已选择：**结论有误**');
    expect(visible(card)).toContain('缺少关键信息');
    expect(visible(card)).toContain('可以补充哪里需要改进');
    expect(visible(card)).toContain('提交补充');
    expect(visible(card)).toContain('form_submit');
  });

  it('renders selected reason and completed comment without echoing text', () => {
    const card = renderFeedbackCard(baseCard, policy, { result: 'incorrect', reasonKey: 'missing_context', comment: 'private detail' });
    expect(visible(card)).toContain('✓ 缺少关键信息');
    expect(visible(card)).toContain('已补充说明');
    expect(visible(card)).not.toContain('private detail');
  });

  it('collapses negative follow-up after changing to positive', () => {
    const card = renderFeedbackCard(baseCard, policy, { result: 'conclusive_usable', reasonKey: 'missing_context', comment: 'old' });
    expect(visible(card)).not.toContain('缺少关键信息');
    expect(visible(card)).not.toContain('已补充说明');
  });

  it('ordinary markdown cards remain feedback-free', () => {
    expect(buildMarkdownCard('streaming or progress')).not.toContain('botmux_feedback');
  });

  it('restores rendered table cells to sendable text without changing other card content', () => {
    const renderedCell = (content: string) => ({
      id: 'rendered-cell',
      tag: 'markdown',
      property: {
        elements: [{ tag: 'plain_text', property: { content, textAlign: 'left' } }],
        markdownElements: [],
        originTag: 'lark_md',
      },
    });
    const platformCard = structuredClone(baseCard);
    const table = {
      tag: 'table',
      columns: [
        { name: 'psm', display_name: 'Service', data_type: 'lark_md' },
        { name: 'qps', display_name: 'Peak QPS', data_type: 'lark_md' },
        { name: 'count', display_name: 'Count', data_type: 'number' },
      ],
      rows: Array.from({ length: 33 }, (_, index) => ({
        psm: renderedCell(`service-${index}`),
        qps: renderedCell(`${index}.50`),
        count: index,
      })),
    };
    platformCard.body.elements.unshift(table);
    const before = structuredClone(platformCard);
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;

    expect(card.body.elements[0].rows).toEqual(Array.from({ length: 33 }, (_, index) => ({
      psm: `service-${index}`, qps: `${index}.50`, count: index,
    })));
    expect(card.body.elements[0].columns).toEqual(table.columns);
    expect(card.body.elements.find((element: any) => element.tag === 'markdown' && !element.element_id))
      .toEqual(before.body.elements.find((element: any) => element.tag === 'markdown' && !element.element_id));
    expect(card.body.elements.find((element: any) => element.element_id === 'botmux_reply_footer'))
      .toEqual(before.body.elements.find((element: any) => element.element_id === 'botmux_reply_footer'));
    expect(platformCard).toEqual(before);
  });

  it('normalizes nested text tables while preserving links, code, and typed cells', () => {
    const platformCard = structuredClone(baseCard);
    const options = [{ text: 'ready', color: 'green' }];
    const persons = ['ou_member'];
    platformCard.body.elements.unshift({
      tag: 'column_set',
      columns: [{ tag: 'column', elements: [{
        tag: 'table',
        columns: [
          { name: 'detail', display_name: 'Detail', data_type: 'markdown' },
          { name: 'literal', display_name: 'Literal', data_type: 'text' },
          { name: 'options', display_name: 'State', data_type: 'options' },
          { name: 'persons', display_name: 'Owner', data_type: 'persons' },
        ],
        rows: [{
          detail: { tag: 'markdown', property: {
            elements: [
              { tag: 'a', property: { href: 'https://example.com/report', content: 'Report' } },
              { tag: 'plain_text', property: { content: ' ' } },
              { tag: 'code_span', property: { content: 'default_pstream' } },
            ],
            markdownElements: [{ tag: 'plain_text', property: { content: 'duplicate metadata' } }],
          } },
          literal: 'unchanged',
          options,
          persons,
        }],
      }] }],
    });

    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    const row = card.body.elements[0].columns[0].elements[0].rows[0];
    expect(row).toEqual({
      detail: '[Report](https://example.com/report) `default_pstream`',
      literal: 'unchanged',
      options,
      persons,
    });
  });

  it('keeps plain-text columns literal and rendered markdown text non-interactive', () => {
    const platformCard = structuredClone(baseCard);
    platformCard.body.elements.unshift({
      tag: 'table',
      columns: [
        { name: 'text', data_type: 'text' },
        { name: 'markdown', data_type: 'lark_md' },
        { name: 'authored', data_type: 'markdown' },
      ],
      rows: [{
        text: { tag: 'markdown', property: { elements: [
          { tag: 'a', property: { href: 'https://example.com', content: 'Report' } },
          { tag: 'plain_text', property: { content: ' ' } },
          { tag: 'code_span', property: { content: 'default_pstream' } },
        ] } },
        markdown: { tag: 'plain_text', property: { content: '[literal](https://example.com) *not bold*' } },
        authored: '[Report](https://example.com)',
      }],
    });
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    const row = card.body.elements[0].rows[0];
    const parser = new MarkdownIt();
    expect(row.text).toBe('Report default_pstream');
    expect(parser.renderInline(row.markdown)).toBe('[literal](https://example.com) *not bold*');
    expect(parser.renderInline(row.authored)).toBe('<a href="https://example.com">Report</a>');
  });

  it('preserves rendered link labels and destinations containing markdown delimiters', () => {
    const platformCard = structuredClone(baseCard);
    platformCard.body.elements.unshift({
      tag: 'table',
      columns: [{ name: 'link', data_type: 'markdown' }],
      rows: [{ link: { tag: 'a', property: { content: 'Report [v1]', href: 'https://example.com/a)b' } } }],
    });
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    const tokens = new MarkdownIt().parseInline(card.body.elements[0].rows[0].link, {})[0].children!;
    expect(tokens.find(token => token.type === 'link_open')?.attrGet('href'))
      .toBe('https://example.com/a%29b');
    expect(tokens.find(token => token.type === 'text')?.content).toBe('Report [v1]');
    expect(tokens[tokens.length - 1].type).toBe('link_close');
  });

  it.each([' a ', '   ', '`value`'])('round-trips rendered code-span content %j', (content) => {
    const platformCard = structuredClone(baseCard);
    platformCard.body.elements.unshift({
      tag: 'table', columns: [{ name: 'code', data_type: 'lark_md' }],
      rows: [{ code: { tag: 'code_span', property: { content } } }],
    });
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    const tokens = new MarkdownIt().parseInline(card.body.elements[0].rows[0].code, {})[0].children!;
    expect(tokens.find(token => token.type === 'code_inline')?.content).toBe(content);
  });

  it('keeps table-shaped callback values and typed cells opaque', () => {
    const opaque = {
      tag: 'table', columns: [{ name: 'value', data_type: 'lark_md' }],
      rows: [{ value: { tag: 'plain_text', property: { content: 'business payload' } } }],
    };
    const platformCard = structuredClone(baseCard);
    platformCard.body.elements.unshift({
      tag: 'table', columns: [{ name: 'options', data_type: 'options' }],
      rows: [{ options: opaque }],
    });
    platformCard.body.elements.push({
      tag: 'button', text: { tag: 'plain_text', content: 'Business action' },
      behaviors: [{ type: 'callback', value: opaque }],
    });
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    expect(card.body.elements[0].rows[0].options).toEqual(opaque);
    expect(card.body.elements[card.body.elements.length - 1].behaviors[0].value).toEqual(opaque);
  });

  it('preserves literal entities and serializes nested link and code text exactly once', () => {
    const platformCard = structuredClone(baseCard);
    platformCard.body.elements.unshift({
      tag: 'table',
      columns: [
        { name: 'literal', data_type: 'lark_md' },
        { name: 'link', data_type: 'markdown' },
        { name: 'code', data_type: 'markdown' },
      ],
      rows: [{
        literal: { tag: 'plain_text', property: { content: '&copy; &amp; &#65;' } },
        link: { tag: 'a', property: {
          href: 'https://example.com/report',
          elements: [{ tag: 'plain_text', property: { content: 'Report [v1]' } }],
        } },
        code: { tag: 'code_span', property: {
          elements: [{ tag: 'plain_text', property: { content: 'default_pstream' } }],
        } },
      }],
    });
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    const row = card.body.elements[0].rows[0];
    const parser = new MarkdownIt();
    const tokens = (content: string) => parser.parseInline(content, {})[0].children!;
    expect(tokens(row.literal).map(token => token.content).join('')).toBe('&copy; &amp; &#65;');
    expect(tokens(row.link).find(token => token.type === 'text')?.content).toBe('Report [v1]');
    expect(tokens(row.code).find(token => token.type === 'code_inline')?.content).toBe('default_pstream');
  });

  it.each([
    'https://example.com/?x=1&copy;=2',
    'https://example.com/a&#65;b',
    'https://example.com/?x=1&y=2',
  ])('preserves rendered link destination %s', (href) => {
    const platformCard = structuredClone(baseCard);
    platformCard.body.elements.unshift({
      tag: 'table', columns: [{ name: 'link', data_type: 'lark_md' }],
      rows: [{ link: { tag: 'a', property: { content: 'Report', href } } }],
    });
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    const tokens = new MarkdownIt().parseInline(card.body.elements[0].rows[0].link, {})[0].children!;
    expect(tokens.find(token => token.type === 'link_open')?.attrGet('href')).toBe(href);
  });

  it('restores ordered, unordered, and nested lists from CardKit item nodes', () => {
    const platformCard = structuredClone(baseCard);
    platformCard.body.elements.unshift({
      tag: 'table', columns: [{ name: 'steps', data_type: 'markdown' }],
      rows: [{ steps: { tag: 'list', property: { items: [
        { elements: [{ tag: 'code_span', property: { content: 'a.ts' } }],
          level: 0, order: 1, type: 'ol' },
        { elements: [{ tag: 'plain_text', property: { content: 'nested item' } }],
          level: 1, type: 'ul' },
        { elements: [{ tag: 'plain_text', property: { content: 'next item' } }],
          level: 0, order: 2, type: 'ol' },
      ] } } }],
    });
    const before = structuredClone(platformCard);
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    const content = card.body.elements[0].rows[0].steps;
    expect(content).toBe('1. `a.ts`\n    - nested item\n2. next item');
    const tokens = new MarkdownIt().parse(content, {});
    expect(tokens.filter(token => token.type === 'ordered_list_open'))
      .toHaveLength(1);
    expect(tokens.filter(token => token.type === 'bullet_list_open'))
      .toHaveLength(1);
    expect(tokens.filter(token => token.type === 'list_item_open'))
      .toHaveLength(3);
    expect(platformCard).toEqual(before);
  });

  it.each([
    { url: { url: 'https://example.com/report?x=1&y=2' }, href: 'https://example.com/fallback' },
    { url: 'https://example.com/report?x=1&y=2', href: 'https://example.com/fallback' },
    { href: 'https://example.com/report?x=1&y=2' },
  ])('preserves CardKit link nodes and their URL precedence: %j', (destination) => {
    const platformCard = structuredClone(baseCard);
    platformCard.body.elements.unshift({
      tag: 'table',
      columns: [{ name: 'link', data_type: 'lark_md' }, { name: 'text', data_type: 'text' }],
      rows: [{
        link: { tag: 'link', property: { content: 'PR [925]', ...destination } },
        text: { tag: 'link', property: { content: 'PR [925]', ...destination } },
      }],
    });
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    const row = card.body.elements[0].rows[0];
    const tokens = new MarkdownIt().parseInline(row.link, {})[0].children!;
    expect(tokens.find(token => token.type === 'link_open')?.attrGet('href'))
      .toBe('https://example.com/report?x=1&y=2');
    expect(tokens.find(token => token.type === 'text')?.content).toBe('PR [925]');
    expect(row.text).toBe('PR [925]');
  });

  it.each([
    { attributes: ['bold'], expected: '<strong>important</strong>' },
    { attributes: ['italic'], expected: '<em>important</em>' },
    { attributes: ['bold', 'italic'], expected: '<em><strong>important</strong></em>' },
  ])('preserves CardKit plain-text emphasis %j', ({ attributes, expected }) => {
    const platformCard = structuredClone(baseCard);
    const styled = { tag: 'plain_text', property: {
      content: 'important', textStyle: { attributes },
    } };
    platformCard.body.elements.unshift({
      tag: 'table',
      columns: [{ name: 'markdown', data_type: 'markdown' }, { name: 'text', data_type: 'text' }],
      rows: [{ markdown: styled, text: styled }],
    });
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    const row = card.body.elements[0].rows[0];
    expect(new MarkdownIt().renderInline(row.markdown)).toBe(expected);
    expect(row.text).toBe('important');
  });

  it('warns about unrecognized text cell tags without logging cell content', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const platformCard = structuredClone(baseCard);
    const unknown = { tag: 'future_card_node', property: { secret: 'private answer content' } };
    platformCard.body.elements.unshift({
      tag: 'table', columns: [{ name: 'cell', data_type: 'lark_md' }],
      rows: [{ cell: unknown }],
    });
    try {
      const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
      expect(card.body.elements[0].rows[0].cell).toEqual(unknown);
      const logs = stderr.mock.calls.map(([message]) => String(message)).join('');
      expect(logs).toContain('[WARN]');
      expect(logs).toContain('future_card_node');
      expect(logs).not.toContain('private answer content');
    } finally {
      stderr.mockRestore();
    }
  });

  it('renders adjacent emphasized runs without exposing markdown delimiters', () => {
    const platformCard = structuredClone(baseCard);
    platformCard.body.elements.unshift({
      tag: 'table', columns: [{ name: 'detail', data_type: 'markdown' }],
      rows: [{ detail: { tag: 'markdown', property: { elements: [
        { tag: 'plain_text', property: { content: 'first', textStyle: { attributes: ['bold'] } } },
        { tag: 'plain_text', property: { content: 'second', textStyle: { attributes: ['bold'] } } },
      ] } } }],
    });
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    expect(new MarkdownIt().renderInline(card.body.elements[0].rows[0].detail))
      .toBe('<strong>firstsecond</strong>');
  });

  it('preserves mixed adjacent emphasis transitions without literal stars', () => {
    const platformCard = structuredClone(baseCard);
    platformCard.body.elements.unshift({
      tag: 'table', columns: [{ name: 'detail', data_type: 'markdown' }],
      rows: [{ detail: { tag: 'markdown', property: { elements: [
        { tag: 'plain_text', property: { content: 'first', textStyle: { attributes: ['bold'] } } },
        { tag: 'plain_text', property: { content: 'second', textStyle: { attributes: ['bold', 'italic'] } } },
        { tag: 'plain_text', property: { content: 'third', textStyle: { attributes: ['italic'] } } },
      ] } } }],
    });
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    expect(new MarkdownIt().renderInline(card.body.elements[0].rows[0].detail))
      .toBe('<strong>first</strong><em><strong>second</strong></em><em>third</em>');
  });

  it.each([
    ['a', 'b', 'c'],
    ['A.', 'B', 'C'],
    ['A', '.B', 'C'],
    ['A', 'B.', 'C'],
    ['A', '前😀', '重点'],
  ])('preserves text and per-character emphasis for every adjacent style transition: %j', (...contents) => {
    const styles = [[], ['bold'], ['italic'], ['bold', 'italic']];
    const platformCard = structuredClone(baseCard);
    const cases = styles.flatMap(first => styles.flatMap(second => styles.map(third => [first, second, third])));
    platformCard.body.elements.unshift({
      tag: 'table', columns: [{ name: 'detail', data_type: 'markdown' }],
      rows: cases.map(attributes => ({ detail: { tag: 'markdown', property: {
        elements: attributes.map((style, index) => ({
          tag: 'plain_text', property: { content: contents[index], textStyle: { attributes: style } },
        })),
      } } })),
    });
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    const parser = new MarkdownIt();
    for (const [index, row] of card.body.elements[0].rows.entries()) {
      const tokens = parser.parseInline(row.detail, {})[0].children!;
      const actual: Array<{ character: string; bold: boolean; italic: boolean }> = [];
      let bold = 0;
      let italic = 0;
      for (const token of tokens) {
        if (token.type === 'strong_open') bold++;
        if (token.type === 'strong_close') bold--;
        if (token.type === 'em_open') italic++;
        if (token.type === 'em_close') italic--;
        if (token.type === 'text') {
          for (const character of token.content) actual.push({ character, bold: bold > 0, italic: italic > 0 });
        }
      }
      expect(actual).toEqual(cases[index].flatMap((style: string[], position: number) =>
        Array.from(contents[position]).map(character => ({
          character, bold: style.includes('bold'), italic: style.includes('italic'),
        }))));
      if (contents[0] === 'a' && !cases[index].some(style => style.includes('bold') && style.includes('italic'))) {
        expect(row.detail).not.toMatch(/&#\d+;/);
      }
    }
  });

  it.each([
    { attributes: ['bold'], expected: '共 **19 处** 受影响' },
    { attributes: ['italic'], expected: '共 *19 处* 受影响' },
  ])('keeps ordinary styled text readable without numeric references: %j', ({ attributes, expected }) => {
    const platformCard = structuredClone(baseCard);
    platformCard.body.elements.unshift({
      tag: 'table', columns: [{ name: 'detail', data_type: 'lark_md' }],
      rows: [{ detail: { tag: 'markdown', property: { elements: [
        { tag: 'plain_text', property: { content: '共 ' } },
        { tag: 'plain_text', property: { content: '19 处', textStyle: { attributes } } },
        { tag: 'plain_text', property: { content: ' 受影响' } },
      ] } } }],
    });
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    expect(card.body.elements[0].rows[0].detail).toBe(expected);
  });

  it.each([
    { content: 'A.', before: '', after: 'B' },
    { content: '19)', before: '', after: '处' },
    { content: '前😀', before: '', after: '重点' },
    { content: '.B', before: 'A', after: '' },
  ])('preserves emphasis across punctuation boundaries: %j', ({ content, before, after }) => {
    const platformCard = structuredClone(baseCard);
    platformCard.body.elements.unshift({
      tag: 'table', columns: [{ name: 'detail', data_type: 'markdown' }],
      rows: [['bold'], ['italic']].map(attributes => ({ detail: {
        tag: 'markdown', property: { elements: [
          { tag: 'plain_text', property: { content: before } },
          { tag: 'plain_text', property: { content, textStyle: { attributes } } },
          { tag: 'plain_text', property: { content: after } },
        ] },
      } })),
    });
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    for (const [index, row] of card.body.elements[0].rows.entries()) {
      expect(new MarkdownIt().renderInline(row.detail))
        .toBe(index === 0 ? `${before}<strong>${content}</strong>${after}` : `${before}<em>${content}</em>${after}`);
    }
  });

  it.each(['ol', 'ul'])('retains block-level lists embedded in item elements: %s', (type) => {
    const platformCard = structuredClone(baseCard);
    platformCard.body.elements.unshift({
      tag: 'table', columns: [{ name: 'detail', data_type: 'lark_md' }],
      rows: [{ detail: { tag: 'list', property: { items: [
        { elements: [
          { tag: 'plain_text', property: { content: 'parent' } },
          { tag: 'list', property: { items: [
            { elements: [{ tag: 'plain_text', property: { content: 'child' } }],
              level: 0, order: 4, type },
          ] } },
        ], level: 0, order: 1, type: 'ol' },
      ] } } }],
    });
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    const tokens = new MarkdownIt().parse(card.body.elements[0].rows[0].detail, {});
    expect(tokens.filter(token => token.type === 'list_item_open').map(token => token.level))
      .toEqual([1, 3]);
    expect(tokens.filter(token => token.type === 'inline').map(token => token.content))
      .toEqual(['parent', 'child']);
    if (type === 'ol') {
      expect(tokens.filter(token => token.type === 'ordered_list_open').map(token => token.attrGet('start')))
        .toEqual([null, 4]);
    }
  });

  it.each([
    { levels: [0, 2], order: 1, itemLevels: [1, 3] },
    { levels: [0, 2], order: 100, itemLevels: [1, 3] },
    { levels: [0, 2, 3, 1], order: 1, itemLevels: [1, 3, 5, 3] },
    { levels: [2, 4, 0], order: 1, itemLevels: [1, 3, 1] },
  ])('derives skipped list levels from existing ancestors: %j', ({ levels, order, itemLevels }) => {
    const platformCard = structuredClone(baseCard);
    platformCard.body.elements.unshift({
      tag: 'table', columns: [{ name: 'detail', data_type: 'markdown' }],
      rows: [{ detail: { tag: 'list', property: { items: levels.map((level, index) => ({
        elements: [{ tag: 'plain_text', property: { content: `item ${index}` } }],
        level, order, type: level === 0 || index === 0 ? 'ol' : 'ul',
      })) } } }],
    });
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    const tokens = new MarkdownIt().parse(card.body.elements[0].rows[0].detail, {});
    expect(tokens.filter(token => token.type === 'list_item_open').map(token => token.level))
      .toEqual(itemLevels);
    expect(tokens.filter(token => token.type === 'inline').map(token => token.content))
      .toEqual(levels.map((_, index) => `item ${index}`));
  });

  it('retains nested-list hierarchy below a three-digit ordered parent', () => {
    const platformCard = structuredClone(baseCard);
    platformCard.body.elements.unshift({
      tag: 'table', columns: [{ name: 'detail', data_type: 'markdown' }],
      rows: [{ detail: { tag: 'list', property: { items: [
        { elements: [{ tag: 'plain_text', property: { content: 'parent' } }],
          level: 0, order: 100, type: 'ol' },
        { elements: [{ tag: 'plain_text', property: { content: 'child' } }],
          level: 1, type: 'ul' },
      ] } } }],
    });
    const card = renderFeedbackCard(platformCard, policy, { result: 'conclusive_usable' }) as any;
    const tokens = new MarkdownIt().parse(card.body.elements[0].rows[0].detail, {});
    expect(tokens.find(token => token.type === 'ordered_list_open')?.attrGet('start')).toBe(100);
    expect(tokens.filter(token => token.type === 'bullet_list_open')).toHaveLength(1);
    expect(tokens.filter(token => token.type === 'list_item_open')).toHaveLength(2);
  });
});

describe('feedback button alignment', () => {
  const reasons = [{ key: 'r1', label: '缺少信息' }, { key: 'r2', label: '结论错误' }];
  const buttons = [
    { key: 'up', label: '👍 有用', semantic: 'positive', style: 'primary' },
    { key: 'down', label: '👎 没用', semantic: 'negative', style: 'danger' },
  ];
  const make = (extra: Record<string, unknown> = {}) => normalizeFeedbackPolicy({
    enabled: true, visibleSemantics: ['positive', 'negative'], buttons, negativeFollowup: { reasons }, ...extra,
  });
  const feedbackElements = (card: any) => card.body.elements.filter((element: any) =>
    String(element.element_id ?? '').startsWith('botmux_feedback'));
  const negativeState = { feedbackId: 'fb_align', result: 'down' };
  const render = (policy: ReturnType<typeof make>, state: Record<string, unknown> = negativeState) => {
    const base = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'answer', feedback: { policy } }));
    return renderFeedbackCard(base, policy, state) as any;
  };

  it('aligns the initial row, both state rows and the status line to the right', () => {
    const align = 'right';
    const policy = make({ buttonAlign: align });
    const initial = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'answer', feedback: { policy } }));
    expect(feedbackElements(initial)[0]).toMatchObject({ element_id: 'botmux_feedback', horizontal_align: align });

    const byId = Object.fromEntries(feedbackElements(render(policy)).map((element: any) => [element.element_id, element]));
    expect(byId.botmux_feedback.horizontal_align).toBe(align);
    expect(byId.botmux_feedback_reasons.horizontal_align).toBe(align);
    expect(byId.botmux_feedback_status.text_align).toBe(align);
    // The comment form keeps its default layout.
    expect(byId.botmux_feedback_comment.elements.every((element: any) => !('horizontal_align' in element) && !('text_align' in element))).toBe(true);
    expect('horizontal_align' in byId.botmux_feedback_comment || 'text_align' in byId.botmux_feedback_comment).toBe(false);
  });

  it('emits no alignment properties when unset or left, byte for byte', () => {
    const unset = make();
    const left = make({ buttonAlign: 'left' });
    for (const state of [{}, negativeState, { ...negativeState, reasonKey: 'r1' }]) {
      const rendered = JSON.stringify(feedbackElements(render(unset, state)));
      expect(rendered).not.toContain('horizontal_align');
      expect(rendered).not.toContain('text_align');
      expect(JSON.stringify(feedbackElements(render(left, state)))).toBe(rendered);
    }
    expect(Object.keys(feedbackElements(render(unset))[0])).toEqual(['tag', 'element_id', 'flex_mode', 'horizontal_spacing', 'columns']);
    expect(Object.keys(feedbackElements(render(unset))[1])).toEqual(['tag', 'element_id', 'content']);
  });

  it('renders a policy snapshot stored before the field existed as left aligned', () => {
    const legacySnapshot = JSON.parse(JSON.stringify(make()));
    delete legacySnapshot.buttonAlign;
    const restored = normalizeFeedbackPolicy(legacySnapshot);
    const rendered = JSON.stringify(feedbackElements(render(restored)));
    expect(rendered).not.toContain('horizontal_align');
    expect(rendered).not.toContain('text_align');
    expect(rendered).toBe(JSON.stringify(feedbackElements(render(make()))));
  });

  it('keeps alignment when a card that already carries it is re-rendered', () => {
    const policy = make({ buttonAlign: 'right' });
    const once = render(policy);
    const twice = renderFeedbackCard(once, policy, { ...negativeState, reasonKey: 'r2' }) as any;
    const byId = Object.fromEntries(feedbackElements(twice).map((element: any) => [element.element_id, element]));
    expect(byId.botmux_feedback.horizontal_align).toBe('right');
    expect(byId.botmux_feedback_reasons.horizontal_align).toBe('right');
    expect(byId.botmux_feedback_status.text_align).toBe('right');
  });

  describe('single weighted column rows', () => {
    // A card whose feedback row is one full-width weighted column (flex_mode none).
    const weightedBase = (policy: ReturnType<typeof make>) => {
      const card = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'answer', feedback: { policy } }));
      const row = feedbackElements(card)[0];
      row.flex_mode = 'none';
      row.columns = [{ tag: 'column', width: 'weighted', weight: 1, elements: row.columns.flatMap((column: any) => column.elements) }];
      return card;
    };

    it('puts the alignment on the single column as well as the column set', () => {
      const policy = make({ buttonAlign: 'right' });
      const rendered = renderFeedbackCard(weightedBase(policy), policy, negativeState) as any;
      const byId = Object.fromEntries(feedbackElements(rendered).map((element: any) => [element.element_id, element]));
      expect(byId.botmux_feedback.flex_mode).toBe('none');
      expect(byId.botmux_feedback.horizontal_align).toBe('right');
      expect(byId.botmux_feedback.columns).toHaveLength(1);
      expect(byId.botmux_feedback.columns[0]).toMatchObject({ width: 'weighted', weight: 1, horizontal_align: 'right' });
      expect(byId.botmux_feedback.columns[0].elements).toHaveLength(policy.buttons.length);
    });

    it('leaves the single column untouched when unset or left', () => {
      const unset = make();
      const rendered = JSON.stringify(feedbackElements(renderFeedbackCard(weightedBase(unset), unset, negativeState)));
      expect(rendered).not.toContain('horizontal_align');
      const left = make({ buttonAlign: 'left' });
      expect(JSON.stringify(feedbackElements(renderFeedbackCard(weightedBase(left), left, negativeState)))).toBe(rendered);
      const column: any = (feedbackElements(renderFeedbackCard(weightedBase(unset), unset, negativeState))[0] as any).columns[0];
      expect(Object.keys(column)).toEqual(['tag', 'width', 'weight', 'elements']);
    });

    it('does not take the single-column branch once the on-call column is on the row', () => {
      const policy = make({ buttonAlign: 'right' });
      const base = weightedBase(policy);
      feedbackElements(base)[0].columns.push(buildOncallGroupColumn());
      const row: any = feedbackElements(renderFeedbackCard(base, policy, negativeState))[0];
      expect(row.flex_mode).toBe('flow');
      expect(row.horizontal_align).toBe('right');
      expect(row.columns.at(-1).element_id).toBe('botmux_oncall_group_column');
      expect(row.columns.slice(0, -1).every((column: any) => column.width === 'auto' && !('horizontal_align' in column))).toBe(true);
    });
  });

  describe('buttonPlacement footer (inline in footer row)', () => {
    const footerPolicy = make({ buttonPlacement: 'footer' });

    it.each(['canonical', 'contextual'] as const)('embeds small feedback buttons inside a stretch footer column_set in %s replies', kind => {
      const card = JSON.parse(kind === 'canonical'
        ? buildCanonicalFinalReplyCard({ markdown: 'answer', feedback: { policy: footerPolicy }, brand: 'botmux' })
        : buildContextualReplyCard({ title: 'reply', assistantText: 'answer', assistantLabel: 'assistant', feedback: { policy: footerPolicy }, brand: 'botmux' }));

      // No standalone top-level botmux_feedback above hr.
      expect(card.body.elements.some((el: any) => el.element_id === 'botmux_feedback')).toBe(false);
      const chromeRow = card.body.elements.find((el: any) => el.element_id === 'botmux_reply_actions');
      expect(chromeRow).toMatchObject({
        tag: 'column_set',
        element_id: 'botmux_reply_actions',
        flex_mode: 'stretch',
        horizontal_spacing: 'small',
      });
      expect(chromeRow.columns).toHaveLength(2);
      expect(chromeRow.columns[0]).toMatchObject({
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'center',
      });
      expect(chromeRow.columns[0].elements[0].element_id).toBe('botmux_reply_footer');
      expect(chromeRow.columns[1]).toMatchObject({
        tag: 'column',
        width: 'auto',
        vertical_align: 'center',
      });
      const nestedFeedback = chromeRow.columns[1].elements[0];
      expect(nestedFeedback).toMatchObject({
        tag: 'column_set',
        element_id: 'botmux_feedback',
        flex_mode: 'flow',
        horizontal_spacing: 'small',
      });
      for (const col of nestedFeedback.columns) {
        expect(col).toMatchObject({ tag: 'column', width: 'auto', vertical_align: 'center' });
        expect(col.elements[0].size).toBe('small');
      }
      expect(containsFeedbackElement(chromeRow)).toBe(true);
    });

    it('merges into an existing botmux_reply_actions row and upgrades flex_mode to stretch', () => {
      const card = JSON.parse(buildCanonicalFinalReplyCard({
        markdown: 'answer',
        feedback: { policy: footerPolicy },
        brand: 'botmux',
        cardActions: { larkAppId: 'cli_a', chatId: 'oc_1', rootId: 'om_r', sessionId: 's1' },
      }));
      const chromeRow = card.body.elements.find((el: any) => el.element_id === 'botmux_reply_actions');
      expect(chromeRow.flex_mode).toBe('stretch');
      expect(chromeRow.columns).toHaveLength(3);
      expect(chromeRow.columns[0].elements[0].element_id).toBe('botmux_reply_footer');
      expect(chromeRow.columns[1].elements[0].tag).toBe('overflow');
      expect(chromeRow.columns[2].elements[0].element_id).toBe('botmux_feedback');
    });

    it('keeps the proposal before a signature-less controls row when footer text is absent', () => {
      // Empty brand/recipient/usage yields no footer markdown element, but the
      // action control still builds the botmux_reply_actions chrome row.
      const elements = [
        { tag: 'markdown', content: 'answer' },
        ...buildReplyCardFooterElements({ brand: '', actionMenu: { tag: 'overflow', value: { action: 'reply_card_menu' } } }),
      ];
      const card: any = { schema: '2.0', body: { elements } };
      const proposal = { tag: 'column_set', element_id: 'botmux_completion_proposal', columns: [] };
      composeFinalCardSections(card, {
        completionProposal: proposal,
        feedback: buildFeedbackElement(footerPolicy),
        feedbackPlacement: footerPolicy.buttonPlacement,
      });
      const ids = card.body.elements.map((el: any) => el.element_id ?? el.tag);
      const proposalIndex = ids.indexOf('botmux_completion_proposal');
      const actionsIndex = ids.indexOf('botmux_reply_actions');
      expect(proposalIndex).toBe(1);
      expect(actionsIndex).toBe(3);
      expect(card.body.elements[proposalIndex + 1].tag).toBe('hr');
      const chromeRow = card.body.elements[actionsIndex];
      expect(chromeRow.columns.at(-1).elements[0].element_id).toBe('botmux_feedback');
    });

    it('falls back to standalone placement when the card has no footer', () => {
      const card = JSON.parse(buildCanonicalFinalReplyCard({
        markdown: 'answer',
        feedback: { policy: footerPolicy },
        presentation: { footerPreferences: { replyFooterEnabled: false } },
      }));
      expect(card.body.elements.some((el: any) => el.element_id === 'botmux_reply_actions')).toBe(false);
      const feedbackRow = card.body.elements.find((el: any) => el.element_id === 'botmux_feedback');
      expect(feedbackRow).toBeDefined();
      expect(feedbackRow.columns[0].elements[0].size).toBe('small');
    });

    it('re-composes idempotently without dropping the footer row', () => {
      const card = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'answer', feedback: { policy: footerPolicy }, brand: 'botmux' }));
      composeFinalCardSections(card, {
        feedback: buildFeedbackElement(footerPolicy),
        feedbackPlacement: footerPolicy.buttonPlacement,
      });
      const chromeRows = card.body.elements.filter((el: any) => el.element_id === 'botmux_reply_actions');
      expect(chromeRows).toHaveLength(1);
      expect(chromeRows[0].columns).toHaveLength(2);
      expect(chromeRows[0].columns[0].elements[0].element_id).toBe('botmux_reply_footer');
      expect(chromeRows[0].columns[1].elements[0].element_id).toBe('botmux_feedback');
    });

    it('updates inline buttons in place and renders post-click follow-up elements below the footer row', () => {
      const base = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'answer', feedback: { policy: footerPolicy }, brand: 'botmux' }));
      base.body.elements.find((el: any) => el.element_id === 'botmux_reply_actions').columns.push({
        ...buildOncallGroupColumn(),
        elements: [{ ...buildOncallGroupColumn().elements[0], behaviors: undefined }],
      });

      const afterNegative = renderFeedbackCard(base, footerPolicy, negativeState) as any;
      const chromeIndex = afterNegative.body.elements.findIndex((el: any) => el.element_id === 'botmux_reply_actions');
      expect(chromeIndex).toBeGreaterThanOrEqual(0);
      const chromeRow = afterNegative.body.elements[chromeIndex];
      const updatedButtons = chromeRow.columns[1].elements[0];
      expect(updatedButtons.element_id).toBe('botmux_feedback');
      expect(updatedButtons.columns.every((col: any) => col.elements[0].disabled === true && col.elements[0].size === 'small')).toBe(true);
      // Restores omitted on-call callback behaviors alongside inline feedback.
      expect(chromeRow.columns[2].elements[0].behaviors?.length).toBeGreaterThan(0);
      // Follow-up elements appear immediately after the footer chrome row.
      const trailingIds = afterNegative.body.elements.slice(chromeIndex + 1).map((el: any) => el.element_id);
      expect(trailingIds).toEqual(['botmux_feedback_status', 'botmux_feedback_reasons', 'botmux_feedback_comment']);

      // Re-rendering after reason + comment replaces trailing follow-ups without duplicating them.
      const afterComment = renderFeedbackCard(afterNegative, footerPolicy, { ...negativeState, reasonKey: 'r1', comment: 'details' }) as any;
      const chromeIndex2 = afterComment.body.elements.findIndex((el: any) => el.element_id === 'botmux_reply_actions');
      expect(afterComment.body.elements.slice(chromeIndex2 + 1).map((el: any) => el.element_id))
        .toEqual(['botmux_feedback_status', 'botmux_feedback_reasons', 'botmux_feedback_comment_done']);
    });

    it('strips inline feedback cleanly and unwraps a bare footer row', () => {
      const bare = JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'answer', feedback: { policy: footerPolicy }, brand: 'botmux' }));
      const strippedBare = stripFeedbackElements(bare.body.elements);
      expect(strippedBare.some((el: any) => el.element_id === 'botmux_reply_actions')).toBe(false);
      expect(strippedBare.at(-1)).toMatchObject({ tag: 'markdown', element_id: 'botmux_reply_footer' });

      const withMenu = JSON.parse(buildCanonicalFinalReplyCard({
        markdown: 'answer',
        feedback: { policy: footerPolicy },
        brand: 'botmux',
        cardActions: { larkAppId: 'cli_a', chatId: 'oc_1', rootId: 'om_r', sessionId: 's1' },
      }));
      const strippedMenu = stripFeedbackElements(withMenu.body.elements);
      const chromeRow = strippedMenu.find((el: any) => el.element_id === 'botmux_reply_actions');
      expect(chromeRow.columns).toHaveLength(2);
      expect(chromeRow.columns[0].elements[0].element_id).toBe('botmux_reply_footer');
      expect(chromeRow.columns[1].elements[0].tag).toBe('overflow');
    });

    it('keeps standalone and unset cards byte-for-byte free of size props', () => {
      const unset = make();
      const standalone = make({ buttonPlacement: 'standalone' });
      const cardUnset = buildCanonicalFinalReplyCard({ markdown: 'answer', feedback: { policy: unset }, brand: 'botmux' });
      const cardStandalone = buildCanonicalFinalReplyCard({ markdown: 'answer', feedback: { policy: standalone }, brand: 'botmux' });
      expect(cardStandalone).toBe(cardUnset);
      expect(cardUnset).not.toContain('"size":"small"');
    });
  });

  describe('buttonVariant plain (borderless icons)', () => {
    const plainPolicy = (extra: Record<string, unknown> = {}) => normalizeFeedbackPolicy({
      enabled: true, buttonVariant: 'plain', buttonPlacement: 'footer', visibleSemantics: ['positive', 'negative'],
      buttons: [
        { key: 'good', label: '好', semantic: 'positive', icon: 'thumbsup_outlined', color: 'green' },
        { key: 'bad', label: '不好', semantic: 'negative', icon: 'thumbdown_outlined', color: 'red' },
      ],
      negativeFollowup: { reasons: [{ key: 'r1', label: '缺信息' }] }, ...extra,
    });
    const render = (policy: ReturnType<typeof plainPolicy>) =>
      JSON.parse(buildCanonicalFinalReplyCard({ markdown: 'answer', feedback: { policy }, brand: 'botmux' }));
    const cells = (element: any) => element.columns.map((column: any) => column.elements[0]);
    const icon = (cell: any) => cell.elements.find((item: any) => item.icon)?.icon;
    const words = (cell: any) => cell.elements.map((item: any) => item.text.content).join('');

    it('puts icon-only cells on the signature line without letting the row wrap', () => {
      const row = render(plainPolicy()).body.elements.at(-1);
      expect(row).toMatchObject({ element_id: 'botmux_reply_actions', flex_mode: 'none' });
      expect(row.columns[0].elements[0].element_id).toBe('botmux_reply_footer');
      const feedback = row.columns[1].elements[0];
      expect(feedback).toMatchObject({ element_id: 'botmux_feedback', flex_mode: 'none' });
      expect(JSON.stringify(feedback)).not.toContain('"tag":"button"');
      expect(cells(feedback).map((cell: any) => cell.element_id)).toEqual(['botmux_act_fb_0', 'botmux_act_fb_1']);
      expect(cells(feedback).map((cell: any) => [icon(cell), words(cell), cell.hover_tips.content, cell.behaviors[0].value])).toEqual([
        [expect.objectContaining({ token: 'thumbsup_outlined', color: 'green' }), '', '好', { action: 'feedback_submit', result: 'good' }],
        [expect.objectContaining({ token: 'thumbdown_outlined', color: 'red' }), '', '不好', { action: 'feedback_submit', result: 'bad' }],
      ]);
    });

    it('keeps an existing controls row on one line', () => {
      const card = JSON.parse(buildCanonicalFinalReplyCard({
        markdown: 'answer', feedback: { policy: plainPolicy() }, brand: 'botmux',
        cardActions: { larkAppId: 'cli_a', chatId: 'oc_1', rootId: 'om_r', sessionId: 's1' },
      }));
      expect(card.body.elements.at(-1)).toMatchObject({ flex_mode: 'none', columns: { length: 3 } });
    });

    it('marks the choice and greys the rest, with no status line above the reasons', () => {
      const policy = plainPolicy();
      const clicked = renderFeedbackCard(render(policy), policy, { feedbackId: 'fb_1', result: 'bad' }) as any;
      const index = clicked.body.elements.findIndex((element: any) => element.element_id === 'botmux_reply_actions');
      const [good, bad] = cells(clicked.body.elements[index].columns[1].elements[0]);
      expect([words(good), icon(good).color, words(bad), icon(bad).color]).toEqual(['', 'grey', '✓', 'red']);
      // Locked, without `disabled`: a disabled container is covered by a grey block.
      for (const cell of [good, bad]) {
        expect(cell.behaviors).toEqual([]);
        expect('disabled' in cell).toBe(false);
      }
      expect(clicked.body.elements.slice(index + 1).map((element: any) => element.element_id))
        .toEqual(['botmux_feedback_reasons', 'botmux_feedback_comment']);
      expect(clicked.body.elements[index + 1].columns[0].elements[0]).toMatchObject({ tag: 'button', size: 'small' });
      // Redrawing a card that still has the line, or a second choice, leaves none behind.
      const again = renderFeedbackCard({ ...clicked, body: { elements: clicked.body.elements.toSpliced(index + 1, 0,
        { tag: 'markdown', element_id: 'botmux_feedback_status', content: '已选择：**不好**' }) } }, policy, { feedbackId: 'fb_1', result: 'good' }) as any;
      expect(again.body.elements).toHaveLength(index + 1);
    });

    it('keeps the status line when no button carries the ✓, and for bordered buttons', () => {
      const policy = plainPolicy();
      expect(JSON.stringify(renderFeedbackCard(render(policy), policy, { result: 'gone' }))).toContain('已选择：**gone**');
      const bordered = plainPolicy({ buttonVariant: 'button' });
      const clicked = JSON.stringify(renderFeedbackCard(render(bordered), bordered, { result: 'bad' }));
      expect(clicked).toContain('已选择：**不好**');
      const reasons = (renderFeedbackCard(render(bordered), bordered, { result: 'bad' }) as any).body.elements
        .find((element: any) => element.element_id === 'botmux_feedback_reasons');
      expect('size' in reasons.columns[0].elements[0]).toBe(false);
    });

    describe('signature after the card is read back', () => {
      const sent = (policy: ReturnType<typeof plainPolicy>) => JSON.parse(buildCanonicalFinalReplyCard({
        markdown: 'answer', feedback: { policy }, recipientOpenId: 'ou_1', brand: '',
      }));
      const footerOf = (card: any) => card.body.elements.find((element: any) => element.element_id === 'botmux_reply_actions').columns[0].elements[0];
      /** What Feishu returns: no text_size, recipients outside the grey font. */
      const readBack = (card: any) => {
        const footer = footerOf(card);
        delete footer.text_size;
        footer.content = footer.content.replace(/<at id=ou_1><\/at>/, "</font>$&<font color='grey'>");
        return card;
      };

      it('gets its size and color back', () => {
        const policy = plainPolicy({ negativeFollowup: { comment: { enabled: false } } });
        const original = structuredClone(footerOf(sent(policy)));
        const copy = readBack(sent(policy));
        expect(footerOf(copy)).not.toEqual(original);
        expect(footerOf(renderFeedbackCard(copy, policy, { result: 'bad' }))).toEqual(original);
      });

      it.each([
        ['unsigned', (footer: any) => { footer.content = '自己写的落款'; }],
        ['already sized', (footer: any) => { footer.text_size = 'normal'; }],
        ['not a footer', (footer: any) => { footer.element_id = 'mine'; }],
      ])('leaves a line alone when it is %s', (_name, change) => {
        const policy = plainPolicy({ negativeFollowup: { comment: { enabled: false } } });
        const copy = readBack(sent(policy));
        change(footerOf(copy));
        const before = structuredClone(footerOf(copy));
        expect(footerOf(renderFeedbackCard(copy, policy, { result: 'bad' }))).toEqual(before);
      });

      it('sizes the line but keeps its colors when it has one of its own', () => {
        const policy = plainPolicy({ negativeFollowup: { comment: { enabled: false } } });
        const copy = readBack(sent(policy));
        footerOf(copy).content += "<font color='red'>!</font>";
        const { content } = footerOf(copy);
        expect(footerOf(renderFeedbackCard(copy, policy, { result: 'bad' }))).toMatchObject({ text_size: 'notation', content });
      });

      it('does not touch a card with bordered buttons', () => {
        const policy = plainPolicy({ buttonVariant: 'button', negativeFollowup: { comment: { enabled: false } } });
        const copy = readBack(sent(policy));
        const before = structuredClone(footerOf(copy));
        expect(footerOf(renderFeedbackCard(copy, policy, { result: 'good' }))).toEqual(before);
      });
    });

    it('stays clickable after a choice when reselecting is allowed', () => {
      const policy = plainPolicy({ allowReselect: true });
      const [good] = cells(buildFeedbackElement(policy, { feedbackId: 'fb_1', result: 'bad' }));
      expect(good.behaviors[0].value).toEqual({ action: 'feedback_submit', result: 'good', expected_feedback_id: 'fb_1' });
    });

    it('shows the label when a button has no icon, and wraps on its own row', () => {
      const policy = normalizeFeedbackPolicy({ enabled: true, buttonVariant: 'plain', buttonAlign: 'right' });
      const element = buildFeedbackElement(policy, { result: 'incorrect' }) as any;
      expect(element).toMatchObject({ flex_mode: 'flow', horizontal_align: 'right' });
      expect(cells(element).map(words)).toEqual(['结论可用', '有效推进', '✓ 结论有误']);
    });

    it('does not change a card by icon or color alone', () => {
      const bordered = (buttons: unknown) => buildCanonicalFinalReplyCard({
        markdown: 'answer', brand: 'botmux', feedback: { policy: normalizeFeedbackPolicy({ enabled: true, visibleSemantics: ['positive', 'negative'], buttons }) },
      });
      const withIcons = plainPolicy().buttons;
      expect(bordered(withIcons)).toBe(bordered(withIcons.map(({ icon: _icon, color: _color, ...button }) => button)));
    });
  });
});
