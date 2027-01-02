import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetForTest,
  registerAsk,
  setCanTalkChecker,
  setCardDispatcher,
} from '../src/core/ask-broker.js';
import type { AskQuestion, AskResult, PendingAsk } from '../src/core/ask-types.js';
import claude from '../src/core/ask-hook/claude-code.js';
import { PERMISSION_ALLOW_ALWAYS_KEY, PERMISSION_ALLOW_KEY, PERMISSION_DENY_KEY } from '../src/core/ask-hook/types.js';
import { normalizeCardData } from '../src/dashboard/session-history-structured.js';
import { setDefaultLocale, setPromptOverrideResolver, t, type Locale } from '../src/i18n/index.js';
import {
  askCardBodyHasControls,
  buildAskCard,
  buildPermissionAutoApproveDisabledCard,
  createLarkAskCardDispatcher,
  handleAskCardAction,
  renderAskCard,
} from '../src/im/lark/ask-card.js';
import { ASK_CARD_ELEMENT_LIMIT, countCardElements } from '../src/im/lark/ask-card-look.js';
import { buildTurnReplyAskElements } from '../src/im/lark/turn-reply-ask-elements.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from '../src/im/lark/turn-reply-card-size.js';
import type { TurnReplyCardRecord } from '../src/services/turn-reply-card.js';

type ReaderLocale = 'zh_cn' | 'en_us';

/** Simulate how a Feishu/Lark Card JSON 2.0 client resolves a single card for a reader's locale. */
function viewCardForReader(node: unknown, reader: ReaderLocale | 'fallback'): any {
  if (Array.isArray(node)) return node.map((item) => viewCardForReader(item, reader));
  if (!node || typeof node !== 'object') return node;
  const rec = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rec)) {
    if (key === 'i18n_content' || key === 'i18n_text_tag_list') continue;
    out[key] = viewCardForReader(value, reader);
  }
  if (reader !== 'fallback') {
    if (rec.i18n_content && typeof rec.i18n_content === 'object') {
      const map = rec.i18n_content as Record<string, unknown>;
      if (typeof map[reader] === 'string') out.content = map[reader];
    }
    if (rec.i18n_text_tag_list && typeof rec.i18n_text_tag_list === 'object') {
      const map = rec.i18n_text_tag_list as Record<string, unknown>;
      if (Array.isArray(map[reader])) out.text_tag_list = viewCardForReader(map[reader], reader);
    }
  }
  return out;
}

function allNodes(value: unknown): Array<Record<string, any>> {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(allNodes);
  return [value as Record<string, any>, ...Object.values(value).flatMap(allNodes)];
}

function visibleTexts(card: unknown): string[] {
  return allNodes(card)
    .filter((node) => (node.tag === 'plain_text' || node.tag === 'lark_md' || node.tag === 'markdown')
      && typeof node.content === 'string')
    .map((node) => node.content as string);
}

/** Validate Card JSON 2.0 multi-language structural rules across the entire card. */
function assertValidCard2I18nSchema(card: Record<string, any>): void {
  expect(card.schema).toBe('2.0');
  expect(card).not.toHaveProperty('i18n_elements');
  if (card.header) {
    if (card.header.title) expect(card.header.title).not.toHaveProperty('i18n');
    if (card.header.subtitle) expect(card.header.subtitle).not.toHaveProperty('i18n');
    // Card JSON 2.0 title spec: configure only one of text_tag_list or i18n_text_tag_list.
    expect(Boolean(card.header.text_tag_list && card.header.i18n_text_tag_list)).toBe(false);
  }
  for (const node of allNodes(card)) {
    if ('i18n_content' in node) {
      expect(['plain_text', 'lark_md', 'markdown']).toContain(node.tag);
      expect(typeof node.content).toBe('string');
      expect(typeof node.i18n_content.zh_cn).toBe('string');
      expect(typeof node.i18n_content.en_us).toBe('string');
      expect(node.i18n_content.zh_cn).not.toBe(node.i18n_content.en_us);
    }
  }
}

const makeAsk = (overrides: Partial<PendingAsk> = {}): PendingAsk => ({
  askId: 'ask-locale-1',
  nonce: 'nonce123',
  larkAppId: 'cli_locale',
  chatId: 'oc_locale',
  rootMessageId: 'om_root_locale',
  sessionId: 'sess-locale',
  originKind: 'hook',
  questions: [
    {
      prompt: 'Choose deployment track?',
      multiSelect: false,
      options: [
        { key: 'canary', label: 'Canary (Recommended)', description: 'Roll out 5% first' },
        { key: 'full', label: 'Full rollout' },
      ],
    },
    {
      prompt: 'Optional verifications',
      multiSelect: true,
      options: [
        { key: 'lint', label: 'Lint' },
        { key: 'smoke', label: 'Smoke' },
      ],
    },
  ],
  createdAt: 0,
  deadlineAt: 0,
  settled: false,
  dispatchUuid: 'ask-'.padEnd(44, '0'),
  ...overrides,
});

beforeEach(() => {
  setDefaultLocale('zh');
  _resetForTest();
  setCanTalkChecker(() => true);
});

afterEach(() => {
  setDefaultLocale('zh');
  setPromptOverrideResolver(undefined);
  _resetForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Ask card reader-locale i18n_content', () => {
  it.each(['zh', 'en'] as Locale[])(
    'same dispatched form card shows reader-locale prompts in zh_cn and en_us while keeping %s as default fallback',
    async (botDefaultLocale) => {
      setDefaultLocale(botDefaultLocale);
      const sentCards: string[] = [];
      const patchedCards: string[] = [];
      const dispatcher = createLarkAskCardDispatcher({
        replyMessage: (async (_app: string, _root: string, content: string, type: string) => {
          if (type === 'interactive') sentCards.push(content);
          return 'om_card_locale';
        }) as never,
        updateMessage: (async (_app: string, _msgId: string, content: string) => {
          patchedCards.push(content);
        }) as never,
      });
      setCardDispatcher(dispatcher);

      const waiting = registerAsk({
        larkAppId: 'cli_locale',
        chatId: 'oc_locale',
        rootMessageId: 'om_root_locale',
        sessionId: 'sess-locale',
        originKind: 'hook',
        timeoutMs: 60_000,
        questions: makeAsk().questions,
      });
      await vi.waitFor(() => expect(sentCards).toHaveLength(1));

      const pendingCard = JSON.parse(sentCards[0]!);
      assertValidCard2I18nSchema(pendingCard);

      const zhView = viewCardForReader(pendingCard, 'zh_cn');
      const enView = viewCardForReader(pendingCard, 'en_us');
      const fallbackView = viewCardForReader(pendingCard, 'fallback');

      // Header title & subtitle follow reader locale, while fallback matches bot locale.
      expect(zhView.header.title.content).toBe(t('card.ask.header.pending_many', { n: 2 }, 'zh'));
      expect(enView.header.title.content).toBe(t('card.ask.header.pending_many', { n: 2 }, 'en'));
      expect(fallbackView.header.title.content).toBe(t('card.ask.header.pending_many', { n: 2 }, botDefaultLocale));

      expect(zhView.header.subtitle.content).toBe(t('card.ask.header.subtitle_form', undefined, 'zh'));
      expect(enView.header.subtitle.content).toBe(t('card.ask.header.subtitle_form', undefined, 'en'));
      expect(fallbackView.header.subtitle.content).toBe(t('card.ask.header.subtitle_form', undefined, botDefaultLocale));

      // Eyebrows, recommended badge, placeholders, submit button, and footer follow reader locale.
      const zhText = visibleTexts(zhView).join('\n');
      const enText = visibleTexts(enView).join('\n');
      for (const key of [
        'card.ask.kind.single',
        'card.ask.how.single',
        'card.ask.kind.multi',
        'card.ask.how.multi',
        'card.ask.recommended',
        'card.ask.custom_placeholder',
        'card.ask.submit',
        'card.ask.footer.talk_members',
      ]) {
        expect(zhText).toContain(t(key, undefined, 'zh'));
        expect(enText).toContain(t(key, undefined, 'en'));
      }
      expect(zhText).toContain('截止 ');
      expect(enText).toContain('Due ');

      // Callbacks stay intact; submitting settles synchronously and produces a dual-locale terminal card.
      const submitBtn = allNodes(pendingCard).find((n) => n.tag === 'button' && n.form_action_type === 'submit')!;
      const cbValue = submitBtn.behaviors[0].value;
      expect(cbValue.action).toBe('ask_choice_submit');

      const settledCard = (await handleAskCardAction({
        operator: { open_id: 'ou_owner' },
        action: {
          value: cbValue,
          form_value: {
            opt_0_0: true,
            opt_0_1: false,
            custom_0: 'ship after canary',
            opt_1_0: false,
            opt_1_1: false,
            custom_1: '',
          },
        },
      })) as Record<string, any>;
      await waiting;

      assertValidCard2I18nSchema(settledCard);
      const settledZh = viewCardForReader(settledCard, 'zh_cn');
      const settledEn = viewCardForReader(settledCard, 'en_us');
      const settledFallback = viewCardForReader(settledCard, 'fallback');

      expect(settledZh.header.title.content).toBe(t('card.ask.header.answered', undefined, 'zh'));
      expect(settledEn.header.title.content).toBe(t('card.ask.header.answered', undefined, 'en'));
      expect(settledFallback.header.title.content).toBe(t('card.ask.header.answered', undefined, botDefaultLocale));

      const settledZhText = visibleTexts(settledZh).join('\n');
      const settledEnText = visibleTexts(settledEn).join('\n');
      expect(settledZhText).toContain(t('card.ask.note_line', { note: 'ship after canary' }, 'zh'));
      expect(settledEnText).toContain(t('card.ask.note_line', { note: 'ship after canary' }, 'en'));
      expect(settledZhText).toContain(t('card.ask.answer.none', undefined, 'zh'));
      expect(settledEnText).toContain(t('card.ask.answer.none', undefined, 'en'));
      expect(settledZhText).toContain('提交');
      expect(settledEnText).toContain('Submitted by');
      expect(patchedCards).toHaveLength(1);
      expect(JSON.parse(patchedCards[0]!)).toEqual(settledCard);
    },
  );

  it('localizes quick single-choice, empty-submit arm, input form, dropdown cancel, document, and diff cards', () => {
    // 1. Quick card (pending & comment-only settled & claimant_gone invalidated)
    const quickAsk = makeAsk({
      originKind: 'host_explicit',
      questions: [{ prompt: 'Ship now?', multiSelect: false, allowCustom: false, options: [
        { key: 'yes', label: 'Proceed (Recommended)' },
        { key: 'no', label: 'Hold' },
      ] }],
    });
    const quickPending = JSON.parse(buildAskCard(quickAsk));
    assertValidCard2I18nSchema(quickPending);
    expect(visibleTexts(viewCardForReader(quickPending, 'zh_cn')).join('\n')).toContain(t('card.ask.how.quick', undefined, 'zh'));
    expect(visibleTexts(viewCardForReader(quickPending, 'en_us')).join('\n')).toContain(t('card.ask.how.quick', undefined, 'en'));
    expect(visibleTexts(viewCardForReader(quickPending, 'en_us')).join('\n')).toContain(t('card.ask.custom_reply_hint', undefined, 'en'));

    const commentSettled = JSON.parse(buildAskCard(quickAsk, {
      kind: 'answered', answers: [[]], by: 'desktop', comment: 'wait until Friday', timedOut: false,
    }));
    assertValidCard2I18nSchema(commentSettled);
    expect(visibleTexts(viewCardForReader(commentSettled, 'zh_cn')).join('\n')).toContain(t('card.ask.custom_reply', undefined, 'zh'));
    expect(visibleTexts(viewCardForReader(commentSettled, 'en_us')).join('\n')).toContain(t('card.ask.custom_reply', undefined, 'en'));
    expect(visibleTexts(viewCardForReader(commentSettled, 'en_us')).join('\n')).toContain('wait until Friday');

    const claimantGone = JSON.parse(buildAskCard(quickAsk, {
      kind: 'invalidated', failureCode: 'claimant_gone', reason: 'cli exited', selected: null, by: null, comment: null, timedOut: false,
    }));
    assertValidCard2I18nSchema(claimantGone);
    expect(visibleTexts(viewCardForReader(claimantGone, 'en_us')).join('\n')).toContain(t('card.ask.invalidated_claimant_gone', undefined, 'en'));

    // 2. Armed empty-submit confirmation card
    const armedCard = JSON.parse(buildAskCard(makeAsk({ questions: [makeAsk().questions[1]!] }), undefined, { confirmEmptyArmed: true }));
    assertValidCard2I18nSchema(armedCard);
    expect(allNodes(viewCardForReader(armedCard, 'en_us')).find((n) => n.tag === 'button')!.text.content)
      .toBe(t('card.ask.submit_confirm_empty', undefined, 'en'));
    expect(visibleTexts(viewCardForReader(armedCard, 'en_us')).join('\n')).toContain(t('card.ask.empty_warning', undefined, 'en'));

    // 3. Plain input form (default placeholders, form instructions, disclaimer, settled timedOut/invalidated)
    const plainInputAsk = makeAsk({
      originKind: 'explicit',
      questions: [
        { prompt: 'Scope', multiSelect: false, options: [{ key: 'a', label: 'Alpha (Recommended)' }, { key: 'b', label: 'Beta' }] },
        { prompt: 'Days', multiSelect: false, options: [], input: { type: 'number', min: 1, max: 10 } },
        { prompt: 'Notes', multiSelect: false, options: [], input: { type: 'text', required: false } },
      ],
    });
    const plainInputPending = JSON.parse(buildAskCard(plainInputAsk));
    assertValidCard2I18nSchema(plainInputPending);
    const plainInputEn = viewCardForReader(plainInputPending, 'en_us');
    const plainInputZh = viewCardForReader(plainInputPending, 'zh_cn');
    expect(allNodes(plainInputEn).filter((n) => n.tag === 'input').map((i) => i.placeholder.content))
      .toEqual(['Enter a number', 'Enter your answer']);
    expect(allNodes(plainInputZh).filter((n) => n.tag === 'input').map((i) => i.placeholder.content))
      .toEqual(['请输入数值', '请输入内容']);
    expect(visibleTexts(plainInputEn).join('\n')).toContain('Answering does not grant business approval.');
    expect(visibleTexts(plainInputZh).join('\n')).toContain('作答不代表具备业务批准权。');

    const formTimedOut = JSON.parse(buildAskCard(plainInputAsk, { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true }));
    assertValidCard2I18nSchema(formTimedOut);
    expect(visibleTexts(viewCardForReader(formTimedOut, 'en_us')).join('\n')).toContain('Timed out — no approval was given.');
    expect(visibleTexts(viewCardForReader(formTimedOut, 'zh_cn')).join('\n')).toContain('等待已超时，未获得确认。');

    // 3b. Dropdown input form (Submit + Cancel buttons + select placeholder + recommended suffix)
    const dropdownAsk = { ...plainInputAsk, layout: 'dropdown' as const };
    const dropdownPending = JSON.parse(buildAskCard(dropdownAsk));
    assertValidCard2I18nSchema(dropdownPending);
    const dropdownEn = viewCardForReader(dropdownPending, 'en_us');
    const dropdownZh = viewCardForReader(dropdownPending, 'zh_cn');
    expect(allNodes(dropdownEn).filter((n) => n.tag === 'button').map((b) => b.text.content)).toEqual(['Submit', 'Cancel']);
    expect(allNodes(dropdownZh).filter((n) => n.tag === 'button').map((b) => b.text.content)).toEqual(['提交', '取消']);
    expect(allNodes(dropdownEn).find((n) => n.tag === 'select_static')!.placeholder.content).toBe(t('card.ask.pick_placeholder', undefined, 'en'));
    expect(allNodes(dropdownEn).find((n) => n.tag === 'select_static')!.options[0].text.content).toBe('Alpha · Recommended');
    expect(allNodes(dropdownZh).find((n) => n.tag === 'select_static')!.options[0].text.content).toBe('Alpha · 推荐');

    // 4. Document comment origin & Diff summary
    const docAsk = makeAsk({
      deliveryTarget: { kind: 'document-author', openId: 'ou_doc', turnId: 't1', fileToken: 'doc_123', commentId: 'cmt_456' },
      answererOpenId: 'ou_doc',
    });
    const docCard = JSON.parse(buildAskCard(docAsk));
    assertValidCard2I18nSchema(docCard);
    expect(visibleTexts(viewCardForReader(docCard, 'en_us')).join('\n'))
      .toContain(t('card.ask.document_origin', { document: 'doc_123', comment: 'cmt_456' }, 'en'));
    expect(visibleTexts(viewCardForReader(docCard, 'en_us')).join('\n'))
      .toContain(t('card.ask.document_reply_hint', undefined, 'en'));

    const diffAsk = makeAsk({
      originKind: 'host_explicit',
      questions: [{
        prompt: 'Approve patch?',
        multiSelect: false,
        allowCustom: false,
        options: [{ key: 'y', label: 'Yes' }, { key: 'n', label: 'No' }],
        diff: '--- a/demo.ts\n+++ b/demo.ts\n@@ -1 +1 @@\n-old\n+new\n',
      }],
    });
    const diffCard = JSON.parse(buildAskCard(diffAsk));
    assertValidCard2I18nSchema(diffCard);
    expect(visibleTexts(viewCardForReader(diffCard, 'en_us')).join('\n')).toContain('1 files · +1 / -1');
    expect(visibleTexts(viewCardForReader(diffCard, 'zh_cn')).join('\n')).toContain('共 1 个文件，+1 / -1');

    // 5. List fallback (too many options for controls -> text_reply subtitle + list_reply_hint)
    const manyQuestions: AskQuestion[] = Array.from({ length: 20 }, (_, i) => ({
      prompt: `Q${i + 1}`,
      multiSelect: false,
      options: Array.from({ length: 8 }, (_, j) => ({
        key: `k${j}`,
        label: j === 0 && i === 0 ? 'Top choice (Recommended)' : `Choice ${j + 1}`,
      })),
    }));
    const listCard = JSON.parse(buildAskCard(makeAsk({ questions: manyQuestions })));
    assertValidCard2I18nSchema(listCard);
    expect(viewCardForReader(listCard, 'en_us').header.subtitle.content).toBe(t('card.ask.header.subtitle_text_reply', undefined, 'en'));
    expect(viewCardForReader(listCard, 'zh_cn').header.subtitle.content).toBe(t('card.ask.header.subtitle_text_reply', undefined, 'zh'));
    expect(visibleTexts(viewCardForReader(listCard, 'en_us')).join('\n')).toContain(t('card.ask.list_reply_hint', undefined, 'en'));
    expect(visibleTexts(viewCardForReader(listCard, 'zh_cn')).join('\n')).toContain(t('card.ask.list_reply_hint', undefined, 'zh'));
    expect(visibleTexts(viewCardForReader(listCard, 'en_us')).join('\n')).toContain('Top choice <text_tag color=\'green\'>Recommended</text_tag>');
  });

  it('localizes custom shell status tags via i18n_text_tag_list and keeps Dashboard history header extraction working', () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 15, 14, 5).getTime() });
    const shellAsk = makeAsk({
      originKind: 'host_explicit',
      title: 'Release Gate',
      layout: 'row',
      timeoutDefaultKey: 'a',
      deadlineAt: new Date(2026, 11, 15, 14, 30).getTime(),
      createdAt: Date.now(),
      questions: [{
        prompt: 'Ship?',
        multiSelect: false,
        allowCustom: false,
        options: [{ key: 'a', label: 'Ship (Recommended)' }, { key: 'b', label: 'Skip' }],
      }],
    });

    const pending = JSON.parse(buildAskCard(shellAsk));
    assertValidCard2I18nSchema(pending);
    expect(pending.header.title).toEqual({ tag: 'plain_text', content: 'Release Gate' });
    expect(viewCardForReader(pending, 'en_us').body.elements.at(-1).content).toContain('Defaults to "Ship" on timeout');
    expect(viewCardForReader(pending, 'zh_cn').body.elements.at(-1).content).toContain('超时按「Ship」处理');

    const answered = JSON.parse(buildAskCard(shellAsk, {
      kind: 'answered', answers: [['b']], by: 'desktop', comment: null, timedOut: false,
    }));
    assertValidCard2I18nSchema(answered);
    expect(viewCardForReader(answered, 'zh_cn').header.text_tag_list[0].text.content).toBe(t('card.ask.header.tag_answered', undefined, 'zh'));
    expect(viewCardForReader(answered, 'en_us').header.text_tag_list[0].text.content).toBe(t('card.ask.header.tag_answered', undefined, 'en'));
    expect(viewCardForReader(answered, 'en_us').body.elements.at(-1).content).toContain('desktop · answered 14:05');
    expect(viewCardForReader(answered, 'zh_cn').body.elements.at(-1).content).toContain('desktop · 14:05 作答');

    // Dashboard history normalizer still reads the settled tag from i18n_text_tag_list (zh_cn and en_us-only).
    const normalized = normalizeCardData(answered, 'live');
    expect(normalized?.header?.title).toBe('Release Gate');
    expect(normalized?.header?.textTags).toEqual([{ text: t('card.ask.header.tag_answered', undefined, 'zh'), color: 'green' }]);
    const enOnlyTagsCard = {
      ...answered,
      header: { ...answered.header, i18n_text_tag_list: { en_us: answered.header.i18n_text_tag_list.en_us } },
    };
    expect(normalizeCardData(enOnlyTagsCard, 'live')?.header?.textTags)
      .toEqual([{ text: t('card.ask.header.tag_answered', undefined, 'en'), color: 'green' }]);

    const defaulted = JSON.parse(buildAskCard(shellAsk, {
      kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true, defaultApplied: true, answers: [['a']],
    }));
    assertValidCard2I18nSchema(defaulted);
    expect(viewCardForReader(defaulted, 'en_us').header.text_tag_list[0].text.content)
      .toBe(t('card.ask.header.tag_timed_out_default', undefined, 'en'));
    expect(viewCardForReader(defaulted, 'en_us').body.elements.at(-1).content)
      .toContain(t('card.ask.shell.timed_out_default', undefined, 'en'));
  });

  it('localizes hook permission settled headers, details, disable button, and post-disable terminal card', () => {
    const permQuestions = claude.parsePermissionRequest!({
      hook_event_name: 'PermissionRequest',
      permission_mode: 'bypassPermissions',
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf dist' },
    })!.questions;
    const permAsk = makeAsk({ originKind: 'hook', questions: permQuestions });

    const autoApproved = JSON.parse(buildAskCard(permAsk, {
      kind: 'answered', answers: [[PERMISSION_ALLOW_ALWAYS_KEY]], by: 'desktop', comment: null, timedOut: false,
    }));
    assertValidCard2I18nSchema(autoApproved);
    expect(viewCardForReader(autoApproved, 'zh_cn').header.title.content).toBe(t('card.ask.header.permission_allowed', undefined, 'zh'));
    expect(viewCardForReader(autoApproved, 'en_us').header.title.content).toBe(t('card.ask.header.permission_allowed', undefined, 'en'));
    expect(visibleTexts(viewCardForReader(autoApproved, 'en_us')).join('\n'))
      .toContain(t('card.ask.permission_auto_approve_enabled_detail', undefined, 'en'));
    expect(allNodes(viewCardForReader(autoApproved, 'en_us')).find((n) => n.tag === 'button')!.text.content)
      .toBe(t('card.ask.permission_disable_auto_approve_btn', undefined, 'en'));

    const denied = JSON.parse(buildAskCard(permAsk, {
      kind: 'answered', answers: [[PERMISSION_DENY_KEY]], by: 'desktop', comment: null, timedOut: false,
    }));
    expect(viewCardForReader(denied, 'en_us').header.title.content).toBe(t('card.ask.header.permission_denied', undefined, 'en'));

    const cliResolved = JSON.parse(buildAskCard(permAsk, {
      kind: 'invalidated', failureCode: 'cli_resolved', cliOutcome: 'terminal_allowed', reason: 'terminal', selected: null, by: null, comment: null, timedOut: false,
    }));
    assertValidCard2I18nSchema(cliResolved);
    expect(viewCardForReader(cliResolved, 'en_us').header.title.content).toBe(t('card.ask.cli_outcome.terminal_allowed', undefined, 'en'));
    expect(visibleTexts(viewCardForReader(cliResolved, 'en_us')).join('\n')).toContain(t('card.ask.cli_outcome.terminal_allowed.detail', undefined, 'en'));

    const disabled = JSON.parse(buildPermissionAutoApproveDisabledCard('zh', 'desktop', 'cli_locale'));
    assertValidCard2I18nSchema(disabled);
    expect(viewCardForReader(disabled, 'en_us').header.title.content).toBe(t('card.ask.header.permission_auto_approve_disabled', undefined, 'en'));
    expect(visibleTexts(viewCardForReader(disabled, 'en_us')).join('\n')).toContain(t('card.ask.permission_auto_approve_disabled_detail', undefined, 'en'));
    expect(visibleTexts(viewCardForReader(disabled, 'en_us')).join('\n')).toContain(t('card.ask.footer.disabled_by', { by: 'desktop' }, 'en'));
  });

  it('never translates or rewrites user/model custom text even when it exactly matches system labels', () => {
    const collidingAsk = makeAsk({
      originKind: 'host_explicit',
      title: '已提交',
      bodyMarkdown: '已失效',
      questions: [
        {
          prompt: '单选题 · 点一下即提交',
          multiSelect: false,
          options: [
            { key: 'submit', label: 'Submit', description: '提交' },
            { key: 'allow', label: 'Allow', description: '允许执行' },
            { key: 'rec_word', label: '推荐', description: 'Recommended' },
            { key: 'rec_marked', label: 'Submit (Recommended)', description: 'Cancel' },
          ],
        },
        {
          prompt: 'Submit',
          multiSelect: false,
          options: [],
          input: { type: 'text', placeholder: '请输入内容' },
        },
      ],
    });

    const pending = JSON.parse(buildAskCard(collidingAsk));
    assertValidCard2I18nSchema(pending);

    // Custom title, bodyMarkdown, question prompts, custom input placeholder: zero i18n_content!
    expect(pending.header.title).toEqual({ tag: 'plain_text', content: '已提交' });
    expect(pending.body.elements[0]).toEqual({ tag: 'markdown', content: '已失效' });

    const headings = allNodes(pending).filter((n) => n.text_size === 'heading');
    expect(headings.map((h) => h.content)).toEqual(['1\\. **单选题 · 点一下即提交**', '2\\. **Submit**']);
    for (const h of headings) expect(h).not.toHaveProperty('i18n_content');

    const inputEl = allNodes(pending).find((n) => n.tag === 'input' && n.name === 'q1')!;
    expect(inputEl.placeholder).toEqual({ tag: 'plain_text', content: '请输入内容' });

    // Non-recommended options whose labels match system words carry NO i18n_content at all.
    const checkerNodes = allNodes(pending).filter((n) => n.tag === 'checker');
    expect(checkerNodes[0]!.text).not.toHaveProperty('i18n_content');
    expect(checkerNodes[1]!.text).not.toHaveProperty('i18n_content');
    expect(checkerNodes[2]!.text).not.toHaveProperty('i18n_content');

    // Recommended option only translates the green badge; its own label "Submit" and description "Cancel" stay verbatim.
    expect(checkerNodes[3]!.text.i18n_content.zh_cn).toBe(`Submit <text_tag color='green'>推荐</text_tag>\n<font color='grey'>Cancel</font>`);
    expect(checkerNodes[3]!.text.i18n_content.en_us).toBe(`Submit <text_tag color='green'>Recommended</text_tag>\n<font color='grey'>Cancel</font>`);

    // Row-layout buttons with system-word labels carry NO i18n_content.
    const rowCard = JSON.parse(buildAskCard(makeAsk({
      originKind: 'host_explicit',
      layout: 'row',
      questions: [{
        prompt: 'Confirm?',
        multiSelect: false,
        allowCustom: false,
        options: [{ key: 'a', label: '提交' }, { key: 'b', label: '取消' }],
      }],
    })));
    for (const btn of allNodes(rowCard).filter((n) => n.tag === 'button')) {
      expect(btn.text).not.toHaveProperty('i18n_content');
    }

    // Settled user-written answer/note/comment/raw-reason stay verbatim in both zh_cn and en_us.
    const settled = JSON.parse(buildAskCard(makeAsk(), {
      kind: 'answered',
      answers: [['full'], []],
      customAnswers: [null, '未选择'],
      notes: ['提交', null],
      by: 'desktop',
      comment: '已超时',
      timedOut: false,
    }));
    assertValidCard2I18nSchema(settled);
    const zhSettled = visibleTexts(viewCardForReader(settled, 'zh_cn')).join('\n');
    const enSettled = visibleTexts(viewCardForReader(settled, 'en_us')).join('\n');
    expect(zhSettled).toContain('✓ Full rollout');
    expect(enSettled).toContain('✓ Full rollout');
    expect(zhSettled).toContain('✓ 未选择');
    expect(enSettled).toContain('✓ 未选择');
    expect(zhSettled).toContain(t('card.ask.note_line', { note: '提交' }, 'zh'));
    expect(enSettled).toContain(t('card.ask.note_line', { note: '提交' }, 'en'));
    expect(zhSettled).toContain(t('card.ask.supplement', { comment: '已超时' }, 'zh'));
    expect(enSettled).toContain(t('card.ask.supplement', { comment: '已超时' }, 'en'));

    // Raw invalidation reason without system failureCode carries no i18n_content.
    const rawInvalidated = JSON.parse(buildAskCard(makeAsk(), {
      kind: 'invalidated', reason: '已失效', selected: null, by: null, comment: null, timedOut: false,
    }));
    const reasonNode = allNodes(rawInvalidated).find((n) => n.tag === 'markdown' && n.content === '已失效')!;
    expect(reasonNode).not.toHaveProperty('i18n_content');
  });

  it('drops i18n_content before truncating user content or rejecting a borderline 30KB click-only/literal card', () => {
    // Construct a click-only literal card near 30KB where adding i18n_content would push over budget,
    // while the single-locale fallback fits whole without truncating any prompt or description.
    const baseAsk = (padLen: number): PendingAsk => makeAsk({
      originKind: 'host_explicit',
      allowTextReply: false,
      literalPrompt: true,
      questions: [{
        prompt: 'Confirm exact payload: ' + 'P'.repeat(padLen),
        multiSelect: false,
        allowCustom: false,
        options: [
          { key: 'a', label: 'Option A (Recommended)', description: 'D'.repeat(200) },
          { key: 'b', label: 'Option B', description: 'E'.repeat(200) },
        ],
      }],
    });
    const probe = renderAskCard(baseAsk(100));
    const withI18nBytes = turnReplyCardRequestBytes(probe.json, 'oc_locale', 'ask-'.padEnd(44, '0'));
    const withoutI18nBytes = turnReplyCardRequestBytes(
      JSON.stringify(viewCardForReader(JSON.parse(probe.json), 'fallback')),
      'oc_locale',
      'ask-'.padEnd(44, '0'),
    );
    const i18nOverhead = withI18nBytes - withoutI18nBytes;
    expect(i18nOverhead).toBeGreaterThan(200);

    // Choose pad length right inside the window: fits without i18n, exceeds 30KB with i18n.
    const targetPad = 100 + (TURN_REPLY_CARD_MAX_BYTES - withoutI18nBytes) - Math.floor(i18nOverhead / 2);
    const borderline = renderAskCard(baseAsk(targetPad));
    expect(borderline.fits).toBe(true);
    expect(borderline.promptTruncated).toBe(false);
    expect(borderline.descriptionsTruncated).toBe(false);
    expect(askCardBodyHasControls(borderline.json)).toBe(true);
    expect(turnReplyCardRequestBytes(borderline.json, 'oc_locale', 'ask-'.padEnd(44, '0'))).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    expect(countCardElements(JSON.parse(borderline.json))).toBeLessThanOrEqual(ASK_CARD_ELEMENT_LIMIT);
    expect(borderline.json).not.toContain('"i18n_content"');
  });

  it('localizes embedded asks inside turn reply cards and drops embedded i18n_content before truncating activity', () => {
    const inlineAsk = makeAsk({
      replyCardTarget: { turnId: 'turn-locale' },
      questions: [{
        prompt: 'Continue migration?',
        multiSelect: false,
        options: [{ key: 'y', label: 'Run (Recommended)' }, { key: 'n', label: 'Stop' }],
      }],
    });
    const makeRecord = (progress: string[]): TurnReplyCardRecord => ({
      larkAppId: 'cli_locale',
      sessionId: 'sess-locale',
      turnId: 'turn-locale',
      mode: 'unified',
      chatId: 'oc_locale',
      rootId: 'om_root_locale',
      version: 1,
      phase: 'working',
      createdAtMs: 1,
      progress,
      tools: [],
      activity: progress.map((text, idx) => ({ kind: 'progress', id: `progress:${idx}`, text })),
      asks: [{ ask: inlineAsk }],
    }) as TurnReplyCardRecord;

    const card = JSON.parse(buildTurnReplyCard(makeRecord(['Checking schema']), {
      showProcess: true, showToolResults: false, canStop: true, locale: 'zh',
    }));
    assertValidCard2I18nSchema(card);
    const zhText = visibleTexts(viewCardForReader(card, 'zh_cn')).join('\n');
    const enText = visibleTexts(viewCardForReader(card, 'en_us')).join('\n');
    expect(zhText).toContain('等待你确认');
    expect(enText).toContain('Waiting for your response');
    expect(zhText).toContain(t('card.ask.kind.single', undefined, 'zh'));
    expect(enText).toContain(t('card.ask.kind.single', undefined, 'en'));
    expect(zhText).toContain(t('card.ask.submit', undefined, 'zh'));
    expect(enText).toContain(t('card.ask.submit', undefined, 'en'));
    expect(enText).toContain(t('card.ask.custom_placeholder', undefined, 'en'));

    // Queued second pending ask localizes the pending-count notice too.
    const queuedCard = JSON.parse(buildTurnReplyCard(
      { ...makeRecord(['Checking schema']), asks: [{ ask: inlineAsk }, { ask: makeAsk({ askId: 'ask-locale-2' }) }] } as TurnReplyCardRecord,
      { showProcess: true, showToolResults: false, canStop: true, locale: 'zh' },
    ));
    assertValidCard2I18nSchema(queuedCard);
    expect(visibleTexts(viewCardForReader(queuedCard, 'zh_cn')).join('\n')).toContain('还有 1 个待回答请求');
    expect(visibleTexts(viewCardForReader(queuedCard, 'en_us')).join('\n')).toContain('1 more requests will appear after this one is answered.');

    // Embedded input form inside reply card also localizes placeholders, submit button, and disclaimer.
    const inlineFormAsk = makeAsk({
      originKind: 'explicit',
      replyCardTarget: { turnId: 'turn-locale-form' },
      questions: [{ prompt: 'Estimate', multiSelect: false, options: [], input: { type: 'number', min: 1, max: 5 } }],
    });
    const formCard = JSON.parse(buildTurnReplyCard(
      { ...makeRecord(['Checking']), turnId: 'turn-locale-form', asks: [{ ask: inlineFormAsk }] } as TurnReplyCardRecord,
      { showProcess: true, showToolResults: false, canStop: true, locale: 'zh' },
    ));
    assertValidCard2I18nSchema(formCard);
    expect(allNodes(viewCardForReader(formCard, 'en_us')).find((n) => n.tag === 'input')!.placeholder.content).toBe('Enter a number');
    expect(allNodes(viewCardForReader(formCard, 'zh_cn')).find((n) => n.tag === 'input')!.placeholder.content).toBe('请输入数值');
    expect(visibleTexts(viewCardForReader(formCard, 'en_us')).join('\n')).toContain('Answering does not grant business approval.');

    // Also verify buildTurnReplyAskElements supports includeI18n=false fallback cleanly.
    const plainEmbedded = buildTurnReplyAskElements({ ask: inlineAsk }, 'zh', ASK_CARD_ELEMENT_LIMIT, false);
    expect(JSON.stringify(plainEmbedded)).not.toContain('"i18n_content"');

    // Borderline 30KB reply card: embedded i18n_content drops BEFORE truncating activity.
    const probeReply = buildTurnReplyCard(makeRecord(['Step 0: ' + 'x'.repeat(100)]), {
      showProcess: true, showToolResults: false, canStop: true, locale: 'zh',
    });
    const replyWithI18nBytes = turnReplyCardRequestBytes(probeReply, 'oc_locale');
    const replyWithoutI18nBytes = turnReplyCardRequestBytes(
      JSON.stringify(viewCardForReader(JSON.parse(probeReply), 'fallback')),
      'oc_locale',
    );
    const embeddedOverhead = replyWithI18nBytes - replyWithoutI18nBytes;
    expect(embeddedOverhead).toBeGreaterThan(200);
    const targetStepLen = 100 + (TURN_REPLY_CARD_MAX_BYTES - replyWithoutI18nBytes) - Math.floor(embeddedOverhead / 2);
    const borderlineReply = buildTurnReplyCard(makeRecord(['Step 0: ' + 'x'.repeat(targetStepLen)]), {
      showProcess: true, showToolResults: false, canStop: true, locale: 'zh',
    });
    expect(turnReplyCardRequestBytes(borderlineReply, 'oc_locale')).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    expect(countCardElements(JSON.parse(borderlineReply))).toBeLessThanOrEqual(ASK_CARD_ELEMENT_LIMIT);
    expect(borderlineReply).not.toContain('"i18n_content"');
    expect(borderlineReply).not.toContain('已截断');
  });

  it('does not translate hook permission option keys/labels or alter allow/deny semantics', async () => {
    const permQuestions: AskQuestion[] = [{
      prompt: 'Approve command?',
      multiSelect: false,
      allowCustom: false,
      options: [
        { key: PERMISSION_ALLOW_KEY, label: '允许执行' },
        { key: PERMISSION_DENY_KEY, label: '拒绝' },
      ],
    }];
    const card = JSON.parse(buildAskCard(makeAsk({ originKind: 'hook', questions: permQuestions })));
    const rows = allNodes(card).filter((n) => n.tag === 'interactive_container');
    expect(rows.map((r) => r.behaviors[0].value)).toEqual([
      { action: 'ask_select', ask_id: 'ask-locale-1', nonce: 'nonce123', key: 'allow' },
      { action: 'ask_select', ask_id: 'ask-locale-1', nonce: 'nonce123', key: 'deny' },
    ]);
    // Option text itself stays verbatim; system prompt chrome around it localizes.
    expect(rows[0]!.elements[0]).toEqual({ tag: 'markdown', content: '允许执行' });
    expect(rows[1]!.elements[0]).toEqual({ tag: 'markdown', content: '拒绝' });
    expect(visibleTexts(viewCardForReader(card, 'en_us')).join('\n')).toContain(t('card.ask.permission_reply_hint', undefined, 'en'));
  });

  it('honors custom i18n prompt overrides per locale and omits i18n_content when zh and en resolve identically', () => {
    setPromptOverrideResolver((key, loc) => {
      if (key === 'card.ask.submit') return loc === 'en' ? 'Send Now' : '立即发送';
      if (key === 'card.ask.header.pending_many') return 'Shared Header';
      return undefined;
    });
    const card = JSON.parse(buildAskCard(makeAsk()));
    assertValidCard2I18nSchema(card);
    // Identical zh & en override -> plain content, no redundant i18n_content.
    expect(card.header.title).toEqual({ tag: 'plain_text', content: 'Shared Header' });
    // Distinct zh & en override -> localized i18n_content.
    const submitBtn = allNodes(card).find((n) => n.tag === 'button' && n.form_action_type === 'submit')!;
    expect(submitBtn.text).toEqual({
      tag: 'plain_text',
      content: '立即发送',
      i18n_content: { zh_cn: '立即发送', en_us: 'Send Now' },
    });
  });
});
