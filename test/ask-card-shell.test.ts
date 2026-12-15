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
import { createAskPersistStore } from '../src/core/ask-persist-store.js';
import { isAskResult, type AskQuestion, type AskResult, type CreateAskInput, type PendingAsk } from '../src/core/ask-types.js';
import { askCardBodyHasControls, buildAskCard, buildPermissionAutoApproveDisabledCard, handleAskCardAction } from '../src/im/lark/ask-card.js';
import { quickRow, submittedByLine } from '../src/im/lark/ask-card-look.js';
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
    const prompt = all(card).findIndex(n => n.content === '按哪个范围跑？');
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

  it('the --timeout-default option is the filled button and the footer says what happens on timeout', () => {
    const card = render(ask({ layout: 'row', timeoutDefaultKey: 'b', deadlineAt: 0 }));
    expect(buttons(card).map(b => b.type)).toEqual(['primary_filled', 'primary_filled', 'default']);
    expect(card.body.elements.at(-1).content).toContain(t('card.ask.footer.timeout_default', { option: '平销7天+查配置' }));
  });

  it.each([
    ['five options', question({ options: 'abcde'.split('').map(key => ({ key, label: key })) })],
    ['a label over 12 characters', question({ options: [{ key: 'a', label: '一二三四五六七八九十一二三' }, { key: 'b', label: 'B' }] })],
    ['an option description', question({ options: [{ key: 'a', label: 'A', description: '说明' }, { key: 'b', label: 'B' }] })],
    ['own-answer input (not one-click)', question({ allowCustom: undefined })],
  ])('falls back to the vertical layout for %s', (_name, q) => {
    const card = render(ask({ layout: 'row', questions: [q] }));
    expect(all(card).some(n => n.tag === 'column_set' && n.flex_mode === 'flow')).toBe(false);
    expect(buildAskCard(ask({ layout: 'row', questions: [q] }))).toBe(buildAskCard(ask({ questions: [q] })));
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

  it('answered: the title stays, the colour turns green and the buttons become 「✓ option」', () => {
    const card = render(ask({ title: '[待确认] 范围', template: 'orange', layout: 'row' }), answered);
    expect(card.header).toMatchObject({ template: 'green', title: { content: '[待确认] 范围' } });
    expect(buttons(card)).toHaveLength(0);
    expect(all(card).some(n => n.tag === 'markdown' && n.content === '✓ 平销7天+查配置')).toBe(true);
  });

  it('timeout with the default applied: grey, 「· 已超时」 after the title, and the default named as not chosen', () => {
    const card = render(ask({ title: '[待确认] 范围', layout: 'row', timeoutDefaultKey: 'a' }), defaulted);
    expect(card.header).toMatchObject({ template: 'grey',
      title: { content: t('card.ask.header.titled_status', { title: '[待确认] 范围', status: t('card.ask.header.timed_out') }) } });
    expect(JSON.stringify(card)).toContain(t('card.ask.timed_out_default', { option: '最近7天+查配置' }));
    expect(buttons(card)).toHaveLength(0);
  });

  it('a plain timeout keeps today\'s wording when no title was set', () => {
    expect(render(ask(), plainTimeout).header.title.content).toBe(t('card.ask.header.timed_out'));
    expect(JSON.stringify(render(ask({ timeoutDefaultKey: 'a' }), plainTimeout))).not.toContain(t('card.ask.timed_out_default', { option: '最近7天+查配置' }));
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
    expect(store.list()[0]).toMatchObject({ timeoutDefaultKey: 'b', title: '[待确认] 范围', template: 'orange', bodyMarkdown: '正文', layout: 'row' });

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
