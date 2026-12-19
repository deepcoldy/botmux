import { describe, expect, it } from 'vitest';
import { editFailedPrompt } from '../src/services/failed-prompt-edit.js';
import { appendFailedPromptActions, buildFailedPromptEditCard, FAILED_PROMPT_CARD_MAX_CHARS, MAX_FAILED_PROMPT_CHARS, truncateFailedPromptForCard } from '../src/im/lark/failed-prompt-card.js';
import type { FailedTurnRecord } from '../src/types.js';
const record: FailedTurnRecord = { turnId: 'failed', userPrompt: 'Original prompt',
  cliInput: '<sender>frozen identity</sender>\n<user_message>Original prompt</user_message>\n<attachments hint="original"><image n="1" path="/fixture/photo.png" /><file n="1" path="/fixture/notes.txt" /></attachments>',
  failedAt: '2026-11-25T00:00:00Z', retryCount: 0, status: 'failed', directFailure: true,
  traexPromptCheckpoint: { sessionId: 'native', offset: 123, prefixHash: 'a'.repeat(64) },
  attachments: [{ type: 'image', path: '/fixture/photo.png', name: 'photo.png', resourceKey: 'img_original' },
    { type: 'file', path: '/fixture/notes.txt', name: 'notes.txt' }] };
describe('edit failed prompt', () => {
  it('keeps the frozen identity and original image when text is edited', () => {
    const edited = editFailedPrompt({ ...record, isFollowUp: true }, 'New <sender> & text', true)!;
    expect(edited.isFollowUp).toBe(true);
    expect(edited.content).toContain('<sender>frozen identity</sender>');
    expect(edited.content).toContain('New &lt;sender&gt; &amp; text');
    expect(edited.content).toContain('path="/fixture/photo.png"');
    expect(edited.attachments).toHaveLength(2);
    expect(record.userPrompt).toBe('Original prompt');
  });
  it('removes selected image hints and replay metadata while keeping files', () => {
    const edited = editFailedPrompt(record, 'New text', false)!;
    expect(edited.content).not.toContain('<image');
    expect(edited.content).toContain('/fixture/notes.txt');
    expect(edited.attachments?.map(a => a.type)).toEqual(['file']);
  });
  it('rejects ambiguous envelopes and unsupported structured image removal', () => {
    expect(editFailedPrompt({ ...record, cliInput: '<user_message>a</user_message><user_message>b</user_message>' }, 'x', true)).toBeUndefined();
    expect(editFailedPrompt({ ...record, codexAppInput: { text: 'original' } as any }, 'x', false)).toBeUndefined();
  });
});
describe('failed prompt cards', () => {
  const base = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', element_id: 'botmux_reply_footer', content: 'signature' }] } });
  const render = (over: Partial<FailedTurnRecord> = {}) => JSON.parse(appendFailedPromptActions(base, {
    record: { ...record, ...over }, cliId: 'traex', localOwnedSession: true, turnId: 'failed', rootId: 'root', sessionId: 'session', locale: 'en' }));
  it('renders the saved prompt and image with Retry and Edit pinned to this failure', () => {
    const card = render(); const json = JSON.stringify(card);
    expect(json).toContain('Retry'); expect(json).toContain('Edit prompt'); expect(json).toContain('img_original');
    expect(json).toContain('signature'); expect(json).toContain('"turn_id":"failed"');
    expect(json).toContain('"mode":"resend"');
  });
  it('offers Continue with a side-effect explanation when proof is absent', () => {
    const json = JSON.stringify(render({ directFailure: undefined, traexPromptCheckpoint: undefined }));
    expect(json).toContain('Continue from current state');
    expect(json).not.toContain('Edit prompt'); expect(json).not.toContain('"mode":"resend"');
  });
  it('prefills the editor, defaults to keep, and only submits on explicit retry', () => {
    const card = JSON.parse(buildFailedPromptEditCard(record, { rootId: 'root', sessionId: 'session' }, 'en'));
    const form = card.body.elements.find((e: any) => e.tag === 'form');
    expect(form.elements[0].default_value).toBe('Original prompt');
    expect(form.elements[1].initial_option).toBe('keep');
    expect(form.elements[2]).toMatchObject({ action_type: 'form_submit', behaviors: [{ value: { action: 'retry_edited_prompt', turn_id: 'failed' } }] });
  });
  it('does not attach controls to a different turn or unowned session', () => {
    for (const over of [{ turnId: 'other' }, { localOwnedSession: false }, { cliId: 'codex' }]) {
      expect(appendFailedPromptActions(base, { record, cliId: 'traex', localOwnedSession: true, turnId: 'failed', rootId: 'root', sessionId: 'session', ...over })).toBe(base);
    }
  });
});
describe('failed prompt edit card Feishu input limit', () => {
  const ids = { rootId: 'root', sessionId: 'session' };
  const renderCard = (userPrompt: string, locale?: 'en' | 'zh') =>
    JSON.parse(buildFailedPromptEditCard({ ...record, userPrompt }, ids, locale));
  const inputOf = (card: any) => card.body.elements.find((e: any) => e.tag === 'form').elements
    .find((e: any) => e.name === 'failed_prompt');
  const markdownsOf = (card: any): string[] =>
    card.body.elements.filter((e: any) => e.tag === 'markdown').map((e: any) => e.content);

  it('keeps the persistence cap above the platform card cap instead of collapsing them', () => {
    // 飞书 input 硬上限 1000 是平台协议值；持久化/原样重试上限必须更大，
    // 二者不能被合并成同一个常量（card-handler 提交校验仍用持久化上限）。
    expect(FAILED_PROMPT_CARD_MAX_CHARS).toBe(1_000);
    expect(MAX_FAILED_PROMPT_CHARS).toBeGreaterThan(FAILED_PROMPT_CARD_MAX_CHARS);
  });

  it('sets max_length to an integer within the Feishu 1..1000 range', () => {
    for (const locale of ['en', 'zh'] as const) {
      const input = inputOf(renderCard('Original prompt', locale));
      expect(Number.isInteger(input.max_length)).toBe(true);
      expect(input.max_length).toBeGreaterThanOrEqual(1);
      expect(input.max_length).toBeLessThanOrEqual(1_000);
    }
  });

  it('leaves a prompt at or below 1000 code points untouched and shows no truncation notice', () => {
    for (const prompt of ['Original prompt', 'a'.repeat(1_000), '😀'.repeat(500) + 'a'.repeat(500)]) {
      const card = renderCard(prompt, 'en');
      expect(inputOf(card).default_value).toBe(prompt);
      expect(markdownsOf(card).some(c => /1000|truncat/i.test(c))).toBe(false);
    }
  });

  it('truncates an over-long prompt by code points without splitting a surrogate pair', () => {
    // 第 1000 个 code point 恰好是 emoji：按 UTF-16 码元 slice(0,1000) 会留下
    // 一个孤立高代理项；正确实现必须保留完整 emoji。
    const prompt = 'a'.repeat(999) + '😀' + 'b'.repeat(100); // 1100 code points / 1101 UTF-16 units
    const card = renderCard(prompt, 'en');
    const value = inputOf(card).default_value as string;
    expect(Array.from(value)).toHaveLength(1_000);
    expect(value).toBe('a'.repeat(999) + '😀');
    // 不允许任何孤立代理项。
    expect(value).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it('counts emoji as one code point when truncating', () => {
    const card = renderCard('😀'.repeat(1_001), 'en');
    const value = inputOf(card).default_value as string;
    expect(Array.from(value)).toHaveLength(1_000);
    expect(value).toBe('😀'.repeat(1_000));
  });

  it('shows the truncation notice in both locales with the code-point total and cap', () => {
    const prompt = 'a'.repeat(999) + '😀' + 'b'.repeat(100);
    const enMarkdowns = markdownsOf(renderCard(prompt, 'en'));
    expect(enMarkdowns.some(c => /1100 characters/.test(c) && /first 1000 characters/i.test(c))).toBe(true);
    const zhMarkdowns = markdownsOf(renderCard(prompt, 'zh'));
    expect(zhMarkdowns.some(c => c.includes('1100') && c.includes('截断') && c.includes('前 1000 个字符'))).toBe(true);
  });

  it('exposes a pure code-point truncation seam with boundary semantics', () => {
    expect(truncateFailedPromptForCard('a'.repeat(1_000))).toMatchObject({ truncated: false, totalCodePoints: 1_000 });
    const over = truncateFailedPromptForCard('a'.repeat(1_001));
    expect(over.truncated).toBe(true);
    expect(Array.from(over.value)).toHaveLength(1_000);
    const emoji = truncateFailedPromptForCard('😀'.repeat(1_001));
    expect(emoji.value).toBe('😀'.repeat(1_000));
  });
});
