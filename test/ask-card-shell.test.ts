/**
 * Custom card shell for explicit asks: `--title`, `--template`, `--body-file`, `--layout row`
 * and `--timeout-default`. Covers argument parsing, the daemon body validator, card
 * rendering (pending and settled), the submitted-by footer, and the broker's timeout default
 * (including persistence across a restart). Everything is stubbed: no daemon, no Feishu.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AskArgsError, parseAskBodyMarkdown, parseAskLayout, parseAskTemplate, parseAskTimeoutDefault, parseAskTitle, stripAskBodyMentions,
} from '../src/core/ask-args.js';
import { parseAskBody } from '../src/core/ask-api.js';
import {
  _allAskIds, _resetForTest, getAskSnapshot, registerAsk, registerHostAsk, restorePersistedAsks, setAskPersistStore, setCanTalkChecker,
  setCardDispatcher, submitCustomReply,
} from '../src/core/ask-broker.js';
import {
  ASK_PERSIST_VERSION, ASK_PERSIST_VERSION_WITH_DIFF, ASK_PERSIST_VERSION_WITH_SHELL, askPersistVersionForQuestions, createAskPersistStore,
} from '../src/core/ask-persist-store.js';
import {
  EXPLICIT_RECEIPT_VERSION, EXPLICIT_RECEIPT_VERSION_WITH_DIFF, EXPLICIT_RECEIPT_VERSION_WITH_SHELL, explicitReceiptVersionForInput,
} from '../src/core/explicit-ask-continuation.js';
import { isAskResult, type AskQuestion, type AskResult, type CreateAskInput, type PendingAsk } from '../src/core/ask-types.js';
import { askCardBodyHasControls, buildAskCard, buildPermissionAutoApproveDisabledCard, handleAskCardAction } from '../src/im/lark/ask-card.js';
import { askActorText, quickRow, shellSettledFooterLine, submittedByLine } from '../src/im/lark/ask-card-look.js';
import { setDefaultLocale, t } from '../src/i18n/index.js';

const all = (value: unknown): any[] => value && typeof value === 'object' ? [value, ...Object.values(value).flatMap(all)] : [];
const buttons = (card: unknown) => all(card).filter(n => n.tag === 'button');
const callbackOf = (node: any) => node.behaviors?.find((b: any) => b.type === 'callback')?.value;

const dirs: string[] = [];
beforeEach(() => { setDefaultLocale('zh'); _resetForTest(); });
afterEach(() => {
  vi.useRealTimers();
  _resetForTest();
  setAskPersistStore(null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const options = [{ key: 'a', label: '最近7天+查配置（推荐）' }, { key: 'b', label: '平销7天+查配置' }, { key: 'c', label: '最近7天' }];
const question = (over: Partial<AskQuestion> = {}): AskQuestion => ({ prompt: '按哪个范围跑？', multiSelect: false, allowCustom: false, options, ...over });
const ask = (over: Partial<PendingAsk> = {}): PendingAsk => ({
  askId: 'ask-shell', nonce: 'nonce-1', larkAppId: 'cli_shell', chatId: 'oc_shell', rootMessageId: 'om_root', sessionId: 'sess',
  originKind: 'host_explicit', questions: [question()], createdAt: 0, deadlineAt: 0, settled: false, ...over,
});
const render = (value: PendingAsk, result?: AskResult) => JSON.parse(buildAskCard(value, result));

describe('ask args: card shell flags', () => {
  it('accepts only the Feishu header colours for --template', () => {
    expect(parseAskTemplate('wathet')).toBe('wathet');
    expect(parseAskTemplate(undefined)).toBeUndefined();
    for (const bad of ['', 'Blue', 'pink', 'red;']) expect(() => parseAskTemplate(bad)).toThrow(AskArgsError);
  });

  it('bounds --title to 60 characters of one line and rejects a blank one', () => {
    expect(parseAskTitle('  [待确认]\n双列大卡  ')).toBe('[待确认] 双列大卡');
    expect(parseAskTitle('题'.repeat(60))).toBe('题'.repeat(60));
    expect(() => parseAskTitle('题'.repeat(61))).toThrow(/60/);
    expect(() => parseAskTitle('\u0000\t ')).toThrow(AskArgsError);
  });

  it('only knows --layout row', () => {
    expect(parseAskLayout('row')).toBe('row');
    expect(() => parseAskLayout('column')).toThrow(AskArgsError);
  });

  it('requires --timeout-default to name an --options key, single choice and a finite timeout', () => {
    const context = { options, multiSelect: false, timeoutMs: 30_000 };
    expect(parseAskTimeoutDefault('a', context)).toBe('a');
    expect(() => parseAskTimeoutDefault('z', context)).toThrow(/--options/);
    expect(() => parseAskTimeoutDefault('a', { ...context, timeoutMs: 0 })).toThrow(/--timeout 0/);
    expect(() => parseAskTimeoutDefault('a', { ...context, multiSelect: true })).toThrow(/--multi/);
    expect(() => parseAskTimeoutDefault('a', { ...context, options: undefined })).toThrow(/--questions-file/);
  });

  describe('malicious --body-file content', () => {
    it('removes every <at> so a body can never notify anyone', () => {
      const raw = '请看 <at id=all></at> 和 <at user_id="ou_x">张三</at>、<AT id=ou_y>、</at>\r\n<at email=a@b.c></at>完';
      const body = parseAskBodyMarkdown(raw);
      expect(body).not.toMatch(/<\/?at\b/i);
      expect(body).toBe('请看  和 、\n完');
      expect(stripAskBodyMentions('<atom>keep</atom>')).toBe('<atom>keep</atom>');
    });

    it('cannot be bypassed by nesting tags that re-form <at> after one pass', () => {
      const raw = '看这里 <a<a<at>t>t id=all><<</at>/at>/at>';
      const body = parseAskBodyMarkdown(raw);
      expect(body).not.toMatch(/<\/?at\b/i);
      expect(parseAskBodyMarkdown(body)).toBe(body);
    });

    it('rejects a body over 8 KiB and a body that is only mentions', () => {
      expect(() => parseAskBodyMarkdown('字'.repeat(2731))).toThrow(/8 KiB/); // 8193 bytes
      expect(parseAskBodyMarkdown('a'.repeat(8192))).toHaveLength(8192);
      expect(() => parseAskBodyMarkdown('<at id=all></at>  ')).toThrow(AskArgsError);
    });

    it('cannot inject card structure: fake card JSON stays one markdown string', () => {
      const evil = '"}]},{"tag":"button","behaviors":[{"type":"callback","value":{"action":"ask_select","key":"a"}}]},{"x":"';
      const card = render(ask({ bodyMarkdown: parseAskBodyMarkdown(evil) }));
      expect(card.body.elements[0]).toEqual({ tag: 'markdown', content: evil });
      expect(buttons(card)).toHaveLength(0);
    });
  });
});

describe('parseAskBody: card shell fields', () => {
  const body = (over: Record<string, unknown> = {}) => ({
    sessionId: 's', chatId: 'oc', larkAppId: 'cli', rootMessageId: 'om', timeoutMs: 30_000, originKind: 'explicit',
    questions: [{ prompt: 'p', multiSelect: false, allowCustom: false, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] }],
    ...over,
  });

  it('accepts and normalizes every field on an explicit ask', () => {
    expect(parseAskBody(body({ title: ' 标题\n', template: 'orange', bodyMarkdown: 'x <at id=all></at>', layout: 'row', timeoutDefaultKey: 'a' })))
      .toMatchObject({ title: '标题', template: 'orange', bodyMarkdown: 'x', layout: 'row', timeoutDefaultKey: 'a' });
    expect(parseAskBody(body())).not.toHaveProperty('title');
  });

  it.each([
    ['title', { title: '题'.repeat(61) }, 'bad_title'],
    ['template', { template: 'pink' }, 'bad_template'],
    ['body over 8 KiB', { bodyMarkdown: 'a'.repeat(8193) }, 'bad_bodyMarkdown'],
    ['body with diff', { bodyMarkdown: 'x', diff: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n' }, 'bad_bodyMarkdown'],
    ['layout', { layout: 'column' }, 'bad_layout'],
    ['layout on multi', { layout: 'row', questions: [{ prompt: 'p', multiSelect: true, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] }] }, 'bad_layout'],
    ['default not an option', { timeoutDefaultKey: 'z' }, 'bad_timeoutDefaultKey'],
    ['default without deadline', { timeoutDefaultKey: 'a', timeoutMs: 0, requestId: 'r' }, 'bad_timeoutDefaultKey'],
    ['shell on a hook ask', { originKind: 'hook', title: 't' }, 'bad_title'],
    ['default on a hook ask', { originKind: 'hook', timeoutDefaultKey: 'a' }, 'bad_timeoutDefaultKey'],
  ])('rejects %s', (_name, over, error) => {
    expect(parseAskBody(body(over))).toEqual({ error });
  });
});

describe('card shell rendering', () => {
  it('changes nothing when no shell field is set', () => {
    expect(buildAskCard(ask({ title: undefined }))).toBe(buildAskCard(ask()));
  });

  it('puts the title and colour in the header and the body above the question', () => {
    const card = render(ask({ title: '[待确认] 双列大卡', template: 'wathet', bodyMarkdown: '**方案**\n- 第一条' }));
    expect(card.header).toMatchObject({ title: { tag: 'plain_text', content: '[待确认] 双列大卡' }, template: 'wathet' });
    const body = card.body.elements.findIndex((e: any) => e.content === '**方案**\n- 第一条');
    const prompt = all(card).findIndex(n => n.content === '**按哪个范围跑？**');
    const bodyNode = all(card).indexOf(card.body.elements[body]);
    expect(body).toBe(0);
    expect(prompt).toBeGreaterThan(bodyNode);
    expect(JSON.stringify(card)).not.toContain('<at');
  });

  it('--layout row draws one row of buttons that answer like the quick rows', () => {
    const value = ask({ layout: 'row' });
    const json = buildAskCard(value);
    const card = JSON.parse(json);
    const row = all(card).find(n => n.tag === 'column_set' && n.flex_mode === 'flow');
    expect(row.columns).toHaveLength(3);
    const btns = buttons(card);
    expect(btns.map(b => b.text.content)).toEqual(['最近7天+查配置', '平销7天+查配置', '最近7天']);
    expect(btns.map(b => b.type)).toEqual(['primary_filled', 'default', 'default']);
    btns.forEach((b, i) => {
      expect(callbackOf(b)).toEqual(callbackOf(quickRow('', { action: 'ask_select', ask_id: value.askId, nonce: value.nonce, key: options[i]!.key })));
    });
    expect(all(card).some(n => n.tag === 'interactive_container')).toBe(false);
    expect(askCardBodyHasControls(json)).toBe(true);
    // The row is the last thing before the footer.
    expect(card.body.elements.at(-2)).toBe(row);
  });

  it('the --timeout-default option is not filled; only the footer says what happens on timeout', () => {
    const card = render(ask({ layout: 'row', timeoutDefaultKey: 'b', deadlineAt: 0 }));
    expect(buttons(card).map(b => b.type)).toEqual(['primary_filled', 'default', 'default']);
    expect(card.body.elements.at(-1).content).toContain(t('card.ask.footer.timeout_default', { option: '平销7天+查配置' }));
  });

  it('a shell card has one footer line: default, short deadline, reply hint; no 💬 and no 「本群可对话成员可答」', () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 15, 14, 0).getTime() });
    const deadlineAt = new Date(2026, 11, 15, 14, 30).getTime();
    const footer = render(ask({ layout: 'row', timeoutDefaultKey: 'b', deadlineAt, createdAt: Date.now() })).body.elements.at(-1);
    expect(footer.text_size).toBe('notation');
    expect(footer.content).toBe(`<font color='grey'>${[
      t('card.ask.footer.timeout_default', { option: '平销7天+查配置' }),
      t('card.ask.footer.deadline', { deadline: '14:30' }),
    ].join(' · ')}</font><font color='grey'> · ${t('card.ask.footer.reply_in_topic')}</font>`);
    expect(footer.content).not.toContain('💬');
    expect(footer.content).not.toContain(t('card.ask.footer.talk_members'));
    // Without a default the line starts at the deadline; a deadline on another day keeps its date.
    const tomorrow = render(ask({ title: '题', deadlineAt: deadlineAt + 86_400_000, createdAt: Date.now() })).body.elements.at(-1).content as string;
    expect(tomorrow.startsWith(`<font color='grey'>${t('card.ask.footer.deadline', { deadline: '' })}12月16日`)).toBe(true);
    expect(tomorrow.split('\n')).toHaveLength(1);
  });

  it('--body-file: the question is bold, and a rule separates the body from a question outside a grey block', () => {
    const row = render(ask({ bodyMarkdown: '正文', layout: 'row' }));
    expect(row.body.elements.slice(0, 3).map((e: any) => e.tag)).toEqual(['markdown', 'hr', 'markdown']);
    expect(row.body.elements[2].content).toBe('**按哪个范围跑？**');
    const vertical = render(ask({ bodyMarkdown: '正文' }));
    expect(vertical.body.elements[1]).toMatchObject({ tag: 'column_set', background_style: 'qblock' });
    expect(all(vertical).some(n => n.tag === 'hr')).toBe(false);
    expect(all(vertical).some(n => n.content === '**按哪个范围跑？**')).toBe(true);
    // Without --body-file the question stays regular weight.
    expect(all(render(ask({ title: '题' }))).some(n => n.content === '按哪个范围跑？')).toBe(true);
  });

  it.each([
    ['five options', question({ options: 'abcde'.split('').map(key => ({ key, label: key })) })],
    ['a label over 12 characters', question({ options: [{ key: 'a', label: '一二三四五六七八九十一二三' }, { key: 'b', label: 'B' }] })],
    ['an option description', question({ options: [{ key: 'a', label: 'A', description: '说明' }, { key: 'b', label: 'B' }] })],
    ['own-answer input (not one-click)', question({ allowCustom: undefined })],
  ])('falls back to the vertical layout for %s', (_name, q) => {
    const card = render(ask({ layout: 'row', questions: [q] }));
    expect(all(card).some(n => n.tag === 'column_set' && n.flex_mode === 'flow')).toBe(false);
    // Same card as without --layout, except the one-line shell footer.
    const plainCard = render(ask({ questions: [q] }));
    expect({ ...card, body: { ...card.body, elements: card.body.elements.slice(0, -1) } })
      .toEqual({ ...plainCard, body: { ...plainCard.body, elements: plainCard.body.elements.slice(0, -1) } });
  });

  it('a click on a row button answers and returns the settled card synchronously', async () => {
    let sent: PendingAsk | undefined;
    setCardDispatcher({ async send(value) { sent = value; return { messageId: 'om_card' }; } });
    setCanTalkChecker(() => true);
    const answer = registerAsk({ larkAppId: 'cli_shell', chatId: 'oc_shell', rootMessageId: 'om_root', sessionId: 'sess', timeoutMs: 60_000,
      originKind: 'explicit', questions: [question()], layout: 'row', title: '[待确认] 范围' });
    await vi.waitFor(() => expect(sent).toBeDefined());
    const btn = buttons(render(sent!))[1];
    const response = await handleAskCardAction({ operator: { open_id: 'ou_someone' }, action: { value: callbackOf(btn) } }) as any;
    expect(response.header).toMatchObject({ template: 'green', title: { content: '[待确认] 范围' } });
    expect((await answer)).toMatchObject({ kind: 'answered', answers: [['b']] });
  });
});

describe('settled card shell', () => {
  const answered: AskResult = { kind: 'answered', answers: [['b']], by: 'desktop', comment: null, timedOut: false };
  const defaulted: AskResult = { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true, defaultApplied: true, answers: [['a']] };
  const plainTimeout: AskResult = { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true };

  const tag = (text: string, color: string) => [{ tag: 'text_tag', text: { tag: 'plain_text', content: text }, color }];
  const i18nTag = (key: string, color: string) => ({
    zh_cn: tag(t(key, undefined, 'zh'), color),
    en_us: tag(t(key, undefined, 'en'), color),
  });
  const invalidated = (reason: string, failureCode?: any): AskResult =>
    ({ kind: 'invalidated', reason, ...(failureCode ? { failureCode } : {}), selected: null, by: null, comment: null, timedOut: false });

  it('answered: the title stays, green with an 「已答」 tag, and the buttons become 「✓ option」', () => {
    const card = render(ask({ title: '[待确认] 范围', template: 'orange', layout: 'row' }), answered);
    expect(card.header).toMatchObject({ template: 'green', title: { content: '[待确认] 范围' },
      i18n_text_tag_list: i18nTag('card.ask.header.tag_answered', 'green') });
    expect(card.header).not.toHaveProperty('text_tag_list');
    expect(buttons(card)).toHaveLength(0);
    expect(all(card).some(n => n.tag === 'markdown' && n.content === '✓ 平销7天+查配置')).toBe(true);
  });

  it('answered footer: who and when, no deadline and no 「可答」 wording', () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 15, 9, 5).getTime() });
    const footer = render(ask({ title: '题', deadlineAt: Date.now() + 60_000 }), answered).body.elements.at(-1).content as string;
    expect(footer).toBe(`<font color='grey'>${t('card.ask.footer.answered_by_at', { by: 'desktop', time: '09:05' })}</font>`);
    expect(footer).not.toContain(t('card.ask.footer.deadline', { deadline: '' }));
    const cache = (_appId: string, openId: string) => openId === 'ou_cached' ? '李四' : undefined;
    const now = new Date(2026, 11, 15, 9, 5).getTime();
    expect(shellSettledFooterLine(ask(), { ...answered, by: 'ou_cached' }, 'zh', now, cache)).toContain(t('card.ask.footer.answered_by_at', { by: '李四', time: '09:05' }));
    // No local name: the native <person> tag lets Feishu name a current-app id (as the submitted-by footer).
    const unknown = shellSettledFooterLine(ask(), { ...answered, by: 'ou_nobody' }, 'zh', now, cache);
    expect(unknown).toContain("<person id='ou_nobody'");
    expect(unknown).toContain('09:05');
    expect(shellSettledFooterLine(ask(), { ...answered, by: '' }, 'zh', now, cache)).toBe(`<font color='grey'>${t('card.ask.footer.answered_at', { time: '09:05' })}</font>`);
  });

  it('timeout with the default applied: title unchanged, neutral tag, 「⏱ option」 where an answer goes, then the not-chosen note', () => {
    const card = render(ask({ title: '[待确认] 范围', layout: 'row', timeoutDefaultKey: 'a' }), defaulted);
    expect(card.header).toMatchObject({ template: 'grey', title: { content: '[待确认] 范围' },
      i18n_text_tag_list: i18nTag('card.ask.header.tag_timed_out_default', 'neutral') });
    expect(card.header).not.toHaveProperty('text_tag_list');
    const els = card.body.elements;
    expect(els.at(-2)).toEqual({
      tag: 'markdown',
      content: `⏱ 最近7天+查配置 <text_tag color='green'>${t('card.ask.recommended', undefined, 'zh')}</text_tag>`,
      i18n_content: {
        zh_cn: `⏱ 最近7天+查配置 <text_tag color='green'>${t('card.ask.recommended', undefined, 'zh')}</text_tag>`,
        en_us: `⏱ 最近7天+查配置 <text_tag color='green'>${t('card.ask.recommended', undefined, 'en')}</text_tag>`,
      },
    });
    expect(els.at(-1)).toMatchObject({ text_size: 'notation', content: `<font color='grey'>${t('card.ask.shell.timed_out_default')}</font>` });
    expect(buttons(card)).toHaveLength(0);
  });

  it('a plain timeout: grey 「已超时」 tag with a title, today\'s wording without one', () => {
    expect(render(ask({ title: '题' }), plainTimeout).header).toMatchObject({ title: { content: '题' },
      i18n_text_tag_list: i18nTag('card.ask.header.timed_out', 'neutral') });
    expect(render(ask(), plainTimeout).header.title.content).toBe(t('card.ask.header.timed_out'));
    expect(render(ask(), plainTimeout).header).not.toHaveProperty('text_tag_list');
    expect(render(ask(), plainTimeout).header).not.toHaveProperty('i18n_text_tag_list');
    expect(render(ask({ timeoutDefaultKey: 'a' }), plainTimeout).body.elements.at(-1).content).not.toContain(t('card.ask.footer.talk_members'));
  });

  it.each([
    ['claimant_gone as the reason', invalidated('claimant_gone'), 'card.ask.shell.invalidated_claimant_gone'],
    ['claimant_gone as the failure code', invalidated('hook gone', 'claimant_gone'), 'card.ask.shell.invalidated_claimant_gone'],
    ['any other reason', invalidated('internal: dispatcher reset 0x1f'), 'card.ask.shell.invalidated'],
  ])('invalidated (%s): grey 「已失效」 tag, no result line, only the reason in plain words', (_name, result, key) => {
    const card = render(ask({ title: '题', layout: 'row' }), result);
    expect(card.header).toMatchObject({ title: { content: '题' }, i18n_text_tag_list: i18nTag('card.ask.header.invalidated', 'neutral') });
    const json = JSON.stringify(card);
    expect(json).not.toContain('claimant_gone');
    expect(json).not.toContain('0x1f');
    expect(card.body.elements.at(-1).content).toBe(`<font color='grey'>${t(key)}</font>`);
    expect(card.body.elements.filter((e: any) => e.tag === 'markdown' && /^[✓⏱]/.test(e.content))).toHaveLength(0);
  });

  it('a card without any shell field keeps the internal reason wording and the permission footer', () => {
    const json = buildAskCard(ask(), invalidated('hook gone', 'claimant_gone'));
    expect(json).toContain(t('card.ask.invalidated_claimant_gone').slice(0, 10));
    expect(json).toContain(t('card.ask.footer.talk_members'));
  });

  it('--timeout-default without --title: the default header title gets the 「按默认处理」 tag', () => {
    const card = render(ask({ timeoutDefaultKey: 'a' }), defaulted);
    expect(card.header).toMatchObject({ template: 'grey', title: { content: t('card.ask.header.timed_out') },
      i18n_text_tag_list: i18nTag('card.ask.header.tag_timed_out_default', 'neutral') });
    expect(card.header).not.toHaveProperty('text_tag_list');
    // A plain timeout of the same card has no tag.
    expect(render(ask({ timeoutDefaultKey: 'a' }), plainTimeout).header).not.toHaveProperty('text_tag_list');
    expect(render(ask({ timeoutDefaultKey: 'a' }), plainTimeout).header).not.toHaveProperty('i18n_text_tag_list');
  });
});

describe('input form with a card shell', () => {
  const textQuestion = question({ prompt: '补充说明？', options: [], input: { type: 'text' } });
  const formAsk = (over: Partial<PendingAsk> = {}) => ask({ questions: [textQuestion], ...over });
  const formOf = (card: any) => card.body.elements.find((e: any) => e.tag === 'form');

  it('pending: the question is bold with --body-file and the footer is the one shell line', () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 15, 14, 0).getTime() });
    const deadlineAt = new Date(2026, 11, 15, 14, 30).getTime();
    const card = render(formAsk({ bodyMarkdown: '正文', deadlineAt, createdAt: Date.now() }));
    expect(all(formOf(card)).some(n => n.content === '**补充说明？**')).toBe(true);
    const footer = card.body.elements.at(-1);
    expect(footer.text_size).toBe('notation');
    expect(footer.content).toBe(`<font color='grey'>${t('card.ask.footer.deadline', { deadline: '14:30' })}</font>`);
    // Without any shell field the form keeps its regular question and its instruction lines.
    const plainCard = render(formAsk({ deadlineAt, createdAt: Date.now() }));
    expect(all(formOf(plainCard)).some(n => n.content === '补充说明？')).toBe(true);
    expect(plainCard.body.elements.at(-1).content).not.toBe(footer.content);
  });

  it('settled: bold question, shell footer, no body detail line', () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 15, 9, 5).getTime() });
    const done: AskResult = { kind: 'answered', answers: [['写好了']], by: 'desktop', comment: null, timedOut: false };
    const card = render(formAsk({ title: '题', bodyMarkdown: '正文', deadlineAt: Date.now() + 60_000 }), done);
    expect(all(card).some(n => n.content === '**补充说明？**')).toBe(true);
    expect(card.body.elements.at(-1).content)
      .toBe(`<font color='grey'>${t('card.ask.footer.answered_by_at', { by: 'desktop', time: '09:05' })}</font>`);
    const plainTimeout: AskResult = { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true };
    const timedOut = render(formAsk({ title: '题', deadlineAt: Date.now() + 60_000 }), plainTimeout);
    expect(JSON.stringify(timedOut)).not.toContain('等待已超时，未获得确认。');
    expect(timedOut.body.elements.at(-1).content).not.toContain('作答不代表具备业务批准权。');
  });
});

describe('askActorText', () => {
  it('cuts a long name on a code point, never leaving half an emoji', () => {
    const text = askActorText(`${'a'.repeat(27)}😀tail`);
    expect(text).toBe(`${'a'.repeat(27)}…`);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text)).toBe(false);
    expect(askActorText(`${'a'.repeat(26)}😀tail`)).toBe(`${'a'.repeat(26)}😀…`);
    expect(askActorText('短名')).toBe('短名');
  });
});

describe('submitted-by and disabled-by footers name the actor', () => {
  // Stands in for the bot's local identity cache (it knows one person).
  const cache = (_appId: string, openId: string) => openId === 'ou_cached' ? '李四' : undefined;
  const footer = (by: string, over: Partial<PendingAsk> = {}) => submittedByLine(by, ask(over), 'zh', cache);
  const personTag = (by: string) => `<person id='${by}' show_name=true show_avatar=false style='normal'></person>`;

  it.each([
    ['the --answerer-label of the designated answerer', 'ou_answerer', { answererOpenId: 'ou_answerer', answererLabel: '张三' }, '张三'],
    ['a name from the local identity cache', 'ou_cached', {}, '李四'],
  ])('%s', (_name, by, over, name) => {
    const line = footer(by, over);
    expect(line).not.toContain('<person');
    expect(line).not.toContain('由  提交');
    expect(line).not.toContain(by);
    expect(line).toContain(t('card.ask.footer.submitted_by', { by: name }));
  });

  it('an unknown ou_ keeps the native <person> tag so a current-app id still renders its name', () => {
    const by = 'ou_unknown';
    const line = footer(by);
    expect(line).toContain(personTag(by));
    expect(line).not.toContain('由  提交');
  });

  it('the real footer path uses <person> for an id the cache does not know', () => {
    const content = JSON.parse(buildAskCard(ask(), { kind: 'answered', answers: [['a']], by: 'ou_nobody_knows', comment: null, timedOut: false })).body.elements.at(-1).content as string;
    expect(content).toContain(personTag('ou_nobody_knows'));
  });

  it.each([
    ['ou_unknown', 'person'],
    ['desktop', 'text'],
  ])('disabled by %s', (by, kind) => {
    const content = JSON.parse(buildPermissionAutoApproveDisabledCard('zh', by, 'cli_shell')).body.elements.at(-1).content as string;
    if (kind === 'person') {
      expect(content).toContain(personTag(by));
      expect(content).not.toContain('由  关闭');
    } else {
      expect(content).toContain(t('card.ask.footer.disabled_by', { by }));
      expect(content).not.toContain('<person');
    }
  });
});

describe('broker: --timeout-default', () => {
  const input = (over: Partial<CreateAskInput> = {}): CreateAskInput => ({
    larkAppId: 'cli_shell', chatId: 'oc_shell', rootMessageId: 'om_root', sessionId: 'sess', timeoutMs: 1_000,
    originKind: 'explicit', questions: [question()], ...over,
  });
  beforeEach(() => {
    setCardDispatcher({ async send() { return { messageId: 'om_card' }; } });
    setCanTalkChecker(() => true);
  });

  it('settles a deadline with the preset key as a timedOut result marked defaultApplied', async () => {
    vi.useFakeTimers();
    const answer = registerAsk(input({ timeoutDefaultKey: 'c' }));
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await answer;
    expect(result).toEqual({ kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true, defaultApplied: true, answers: [['c']] });
    expect(isAskResult(result, 1)).toBe(true);
    expect(isAskResult({ ...result, answers: [['c', 'a']] }, 1)).toBe(false);
    expect(isAskResult({ ...result, defaultApplied: undefined }, 1)).toBe(false);
  });

  it('without a default the timeout result is exactly what it was', async () => {
    vi.useFakeTimers();
    const answer = registerAsk(input());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await answer).toEqual({ kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true });
  });

  it('typing in the topic by someone other than --answerer is not an answer; the default still applies later', async () => {
    vi.useFakeTimers();
    const answer = registerAsk(input({ answererOpenId: 'ou_answerer', timeoutDefaultKey: 'a', questions: [question({ allowCustom: undefined })] }));
    await vi.advanceTimersByTimeAsync(0);
    const askId = _allAskIds()[0]!;
    expect(submitCustomReply({ askId, by: 'ou_other', text: '就按 b 跑' })).toBe('unauthorized');
    expect(getAskSnapshot(askId)?.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await answer).toMatchObject({ kind: 'timedOut', defaultApplied: true, answers: [['a']] });
  });

  it('the answerer typing in the topic is an answer and wins over the default', async () => {
    const answer = registerAsk(input({ answererOpenId: 'ou_answerer', timeoutDefaultKey: 'a', questions: [question({ allowCustom: undefined })] }));
    await Promise.resolve();
    expect(submitCustomReply({ askId: _allAskIds()[0]!, by: 'ou_answerer', text: '第一行\n第二行' })).toBe('accepted');
    expect(await answer).toMatchObject({ kind: 'answered', by: 'ou_answerer', comment: '第一行\n第二行' });
  });

  it('a re-registration with the same requestId but a different shell is refused, not joined', async () => {
    void registerAsk(input({ requestId: 'same-1', title: '[待确认] 范围' }));
    await Promise.resolve();
    expect(await registerAsk(input({ requestId: 'same-1', title: '[待确认] 另一个' })))
      .toMatchObject({ kind: 'invalidated', reason: expect.stringContaining('identity mismatch') });
    expect(await registerAsk(input({ requestId: 'same-1', title: '[待确认] 范围', timeoutDefaultKey: 'a' })))
      .toMatchObject({ kind: 'invalidated', reason: expect.stringContaining('identity mismatch') });
  });

  it('keeps the shell and the default across a daemon restart and still applies the default', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ask-shell-restart-')); dirs.push(dir);
    const store = createAskPersistStore(dir);
    setAskPersistStore(store);
    let sent: PendingAsk | undefined;
    setCardDispatcher({ async send(value) { sent = value; return { messageId: 'om_card' }; } });
    void registerHostAsk(input({ originKind: 'host_explicit', requestId: 'restart-1', timeoutMs: 60_000, timeoutDefaultKey: 'b',
      title: '[待确认] 范围', template: 'orange', bodyMarkdown: '正文', layout: 'row' }));
    await vi.waitFor(() => expect(sent?.cardMessageId ?? store.list()[0]?.cardMessageId).toBeDefined());
    expect(store.list()[0]).toMatchObject({ v: ASK_PERSIST_VERSION_WITH_SHELL, timeoutDefaultKey: 'b', title: '[待确认] 范围', template: 'orange',
      bodyMarkdown: '正文', layout: 'row' });

    _resetForTest();
    setAskPersistStore(store);
    const deadline = store.list()[0]!.deadlineAt;
    vi.useFakeTimers({ now: deadline - 10 });
    expect(restorePersistedAsks(Date.now(), 'cli_shell')).toBe(1);
    const askId = store.list()[0]!.askId;
    expect(getAskSnapshot(askId)).toMatchObject({ timeoutDefaultKey: 'b', title: '[待确认] 范围', layout: 'row' });
    await vi.advanceTimersByTimeAsync(10);
    expect(getAskSnapshot(askId)?.result).toEqual({ kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true,
      defaultApplied: true, answers: [['b']] });
  });

  it('picks the persisted and receipt schema version from diff and shell fields', () => {
    const diff = question({ diff: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n' });
    const base = input();
    expect([ASK_PERSIST_VERSION, ASK_PERSIST_VERSION_WITH_DIFF, ASK_PERSIST_VERSION_WITH_SHELL]).toEqual([2, 3, 4]);
    expect([EXPLICIT_RECEIPT_VERSION, EXPLICIT_RECEIPT_VERSION_WITH_DIFF, EXPLICIT_RECEIPT_VERSION_WITH_SHELL]).toEqual([1, 2, 3]);
    expect(askPersistVersionForQuestions([question()])).toBe(2);
    expect(askPersistVersionForQuestions([question()], {})).toBe(2);
    expect(askPersistVersionForQuestions([diff])).toBe(3);
    for (const shell of [{ title: '题' }, { template: 'orange' as const }, { bodyMarkdown: '正文' }, { layout: 'row' as const }, { timeoutDefaultKey: 'a' }]) {
      expect(askPersistVersionForQuestions([question()], shell)).toBe(4);
      expect(askPersistVersionForQuestions([diff], shell)).toBe(4);
      expect(explicitReceiptVersionForInput({ ...base, ...shell })).toBe(3);
      expect(explicitReceiptVersionForInput({ ...base, ...shell, questions: [diff] })).toBe(3);
    }
    expect(explicitReceiptVersionForInput(base)).toBe(1);
    expect(explicitReceiptVersionForInput({ ...base, questions: [diff] })).toBe(2);
  });

  it('stamps shell records v4 so a build reading only v2/v3 reaps them, while ordinary records stay v2', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ask-shell-version-')); dirs.push(dir);
    const store = createAskPersistStore(dir);
    setAskPersistStore(store);
    void registerHostAsk(input({ originKind: 'host_explicit', requestId: 'shell-v', timeoutMs: 60_000, bodyMarkdown: '正文', timeoutDefaultKey: 'b' }));
    void registerHostAsk(input({ originKind: 'host_explicit', requestId: 'plain-v', timeoutMs: 60_000 }));
    await vi.waitFor(() => expect(store.list()).toHaveLength(2));
    const onDisk = () => readdirSync(dir).filter(name => /^[0-9a-f]{64}\.json$/.test(name))
      .map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')) as { requestId: string; v: number });
    const shellRecord = onDisk().find(r => r.requestId === 'shell-v')!;
    expect(shellRecord.v).toBe(4);
    expect(onDisk().find(r => r.requestId === 'plain-v')!.v).toBe(2);
    // The restore gate of the build before this change accepts exactly v2 and v3.
    const olderBuildRestores = (v: number) => v === 2 || v === 3;
    expect(olderBuildRestores(shellRecord.v)).toBe(false);
    // The same kind of gate in this build reaps an unknown version.
    const file = readdirSync(dir).filter(name => /^[0-9a-f]{64}\.json$/.test(name))
      .find(name => JSON.parse(readFileSync(join(dir, name), 'utf8')).requestId === 'shell-v')!;
    writeFileSync(join(dir, file), JSON.stringify({ ...shellRecord, v: askPersistVersionForQuestions([question()], { layout: 'dropdown' }) + 1 }));
    expect(store.list().map(r => r.requestId)).toEqual(['plain-v']);
    expect(readdirSync(dir)).not.toContain(file);
  });

  it('a persisted record whose question lost its options falls back to a plain timeout instead of throwing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ask-shell-corrupt-')); dirs.push(dir);
    const store = createAskPersistStore(dir);
    setAskPersistStore(store);
    void registerHostAsk(input({ originKind: 'host_explicit', requestId: 'corrupt-1', timeoutMs: 60_000, timeoutDefaultKey: 'b' }));
    await vi.waitFor(() => expect(store.list()[0]).toBeDefined());
    // Simulate a hand-edited / partially written record: the top-level questions array is
    // present (so list() accepts it) but the sole question no longer carries options.
    const file = readdirSync(dir).find(name => /^[0-9a-f]{64}\.json$/.test(name));
    expect(file).toBeTruthy();
    const recordPath = join(dir, file!);
    const record = JSON.parse(readFileSync(recordPath, 'utf8'));
    delete record.questions[0]!.options;
    writeFileSync(recordPath, JSON.stringify(record));

    _resetForTest();
    setAskPersistStore(store);
    vi.useFakeTimers({ now: record.deadlineAt - 10 });
    expect(restorePersistedAsks(Date.now(), 'cli_shell')).toBe(1);
    const askId = store.list()[0]!.askId;
    // Advancing fires the deadline timer; with the guard it must not throw (an uncaught timer
    // throw can crash-loop the daemon on restart) and the ask settles as a plain timeout.
    await vi.advanceTimersByTimeAsync(10);
    expect(getAskSnapshot(askId)?.result).toEqual({ kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true });
  });
});
