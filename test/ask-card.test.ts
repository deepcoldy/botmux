import { readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AskResult, PendingAsk } from '../src/core/ask-types.js';
import { isHookPermissionAsk } from '../src/core/ask-hook/types.js';

// vi.mock 被 vitest 提升到模块顶层，在 import 之前执行。
// 用 importOriginal 保留所有真实导出，仅把 submitAsk 替换为可监测的 spy。
vi.mock('../src/core/ask-broker.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/ask-broker.js')>();
  return { ...actual, submitAsk: vi.fn(actual.submitAsk) };
});

import {
  _getPending,
  _resetForTest,
  registerAsk,
  setCardDispatcher,
  setCanTalkChecker,
  submitAsk,
} from '../src/core/ask-broker.js';
import {
  ASK_SELECT_ACTION,
  ASK_SUBMIT_ACTION,
  ASK_TOGGLE_ACTION,
  askCardBodyHasControls,
  askPromptAttachmentText,
  buildAskCard,
  createLarkAskCardDispatcher,
  renderAskCard,
  handleAskCardAction,
  parseFormSelections,
} from '../src/im/lark/ask-card.js';
import { normalizeAskOptionLayout } from '../src/im/lark/ask-option-layout.js';
import { getDefaultLocale, setDefaultLocale, t as tr } from '../src/i18n/index.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from '../src/im/lark/turn-reply-card-size.js';
import { buildAskFormElements } from '../src/im/lark/ask-form-elements.js';
import { ASK_CARD_ELEMENT_LIMIT, countCardElements } from '../src/im/lark/ask-card-look.js';
import { buildTurnReplyAskElements } from '../src/im/lark/turn-reply-ask-elements.js';

const mockedSubmitAsk = vi.mocked(submitAsk);

describe('no-deadline card presentation', () => {
  it('does not format the zero sentinel as an epoch date in standalone, form or inline Ask cards', () => {
    const ask = makePending({ originKind: 'host_explicit', deadlineAt: 0,
      questions: makePending().questions.map(question => ({ ...question, allowCustom: false })) });
    const footers = [
      JSON.parse(renderAskCard(ask).json).body.elements.at(-1).content,
      buildAskFormElements({ ...ask, questions: [{ prompt: 'Input', options: [], multiSelect: false, input: { type: 'text' } }] }, 'en').at(-1)!.content,
      buildTurnReplyAskElements({ ask }, 'en').at(-1)!.content,
    ];
    expect(footers[0]).toContain(tr('card.ask.footer.no_deadline'));
    expect(footers[1]).toContain(tr('card.ask.footer.no_deadline', undefined, 'en'));
    expect(footers[2]).toContain(tr('card.ask.footer.no_deadline', undefined, 'en'));
    for (const footer of footers) expect(footer).not.toMatch(/1970|1969/);
    const dated = JSON.parse(renderAskCard(makePending()).json).body.elements.at(-1).content;
    expect(dated).not.toContain(tr('card.ask.footer.no_deadline'));
    expect(dated).toMatch(/\d{2}:\d{2}/);
  });
});

// 答复鉴权 = canTalk。卡片点击测试里默认只放行 ou_owner，其余（如 ou_intruder）拒绝。
beforeEach(() => {
  setCanTalkChecker((_app, _chat, openId) => openId === 'ou_owner');
});

afterEach(() => {
  _resetForTest();
  // 只清计数/记录，不重置实现（spy 默认透传真实 submitAsk）
  mockedSubmitAsk.mockClear();
});

/** 构造一个带 questions/askId/nonce/deadlineAt 的 PendingAsk。 */
function makePending(overrides: Partial<PendingAsk> = {}): PendingAsk {
  return {
    askId: 'ask-1',
    nonce: 'nonce-1',
    larkAppId: 'cli_ask',
    chatId: 'oc_chat',
    rootMessageId: 'om_root',
    sessionId: 'sess-1',
    questions: [
      {
        prompt: '线上 latency 涨了 30%，下一步怎么处理？',
        options: [
          { key: 'deploy', label: '继续发布' },
          { key: 'rollback', label: '回滚' },
          { key: 'abort', label: '中止' },
        ],
        multiSelect: false,
      },
    ],
    createdAt: 1_000,
    deadlineAt: 1_000 + 300_000,
    settled: false,
    ...overrides,
  };
}

/** 卡内的小字说明块：Card 1.0 note 里的 lark_md，Card 2.0 的 notation markdown。 */
function notationBlocks(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(notationBlocks);
  if (!node || typeof node !== 'object') return [];
  const el = node as Record<string, any>;
  if (el.tag === 'markdown' && el.text_size === 'notation') return [el.content];
  if (el.tag === 'note') return (el.elements as any[]).filter(e => e.tag === 'lark_md').map(e => e.content);
  return Object.values(el).flatMap(notationBlocks);
}

/** Every node of a card, depth-first. */
function allNodes(value: unknown): any[] {
  return value && typeof value === 'object' ? [value, ...Object.values(value).flatMap(allNodes)] : [];
}

/** Each question as its heading shows it (literal number prefix removed) plus any continuation lines. */
function questionTexts(card: unknown): string[] {
  return allNodes(card).filter(n => n.tag === 'column' && n.elements?.some((e: any) => e.text_size === 'heading')).map(column => {
    const at = column.elements.findIndex((e: any) => e.text_size === 'heading');
    const next = column.elements[at + 1];
    const more = next?.tag === 'markdown' && next.text_size === 'normal' ? `\n${next.content}` : '';
    return column.elements[at].content.replace(/^\d+\\\. /, '') + more;
  });
}

/** Text of every option control in card order: checker rows and one-click rows. */
function optionTexts(card: unknown): string[] {
  return allNodes(card).flatMap(n => n.tag === 'checker' ? [n.text.content]
    : n.tag === 'interactive_container' ? n.elements.map((e: any) => e.content) : []);
}

/** Callback value of a button / one-click row. */
const callbackOf = (node: any) => node.value ?? node.behaviors?.find((b: any) => b.type === 'callback')?.value;

describe('buildAskCard', () => {
  it.each([false, true])('preserves labelled web links before and after settlement (%s)', (settled) => {
    const ask = makePending();
    ask.questions[0]!.prompt = 'Review [design](https://example.com/design?id=4&rev=2) and [preview](http://localhost:3000/path_(v2)) before _confirming_.';
    const result: AskResult | undefined = settled ? { kind: 'answered', answers: [['deploy']], by: 'ou_owner', comment: null, timedOut: false } : undefined;
    const card = JSON.parse(buildAskCard(ask, result));
    const question = questionTexts(card).find(text => text.includes('Review'))!;
    expect(question).toContain('[design](https://example.com/design?id=4&rev=2)');
    expect(question).toContain('[preview](http://localhost:3000/path_%28v2%29)');
    expect(question).toContain('\\_confirming\\_');
  });

  it('keeps unsupported, escaped and incomplete link markup literal', () => {
    const ask = makePending();
    ask.questions[0]!.prompt = String.raw`literal \[escaped](https://example.com) ![image](https://example.com/a.png) [unsafe](javascript:alert(1)) [file](file:///tmp/a) [broken](https://example.com`;
    const card = JSON.parse(buildAskCard(ask));
    const question = questionTexts(card).find(text => text.includes('literal'))!;
    for (const label of ['escaped', 'image', 'unsafe', 'file', 'broken']) {
      expect(question).toContain(`\\[${label}\\]`);
    }
  });

  it.each(['ou_proposer_123', 'ou_proposer-123', '"ou_proposer-123"', "'ou_proposer-123'"])('renders raw <at id=%s> in question prompt literally instead of activating an unverified mention', (id) => {
    const tag = `<at id=${id}></at>`;
    const ask = makePending({ questions: [{
      prompt: `${tag} choose _one_`, multiSelect: false,
      options: [{ key: 'independent', label: 'independent' }, { key: 'suggestion', label: 'suggestion' }],
    }] });
    const card = JSON.parse(buildAskCard(ask));
    const question = questionTexts(card).find(text => text.includes('choose'))!;
    expect(question).not.toContain(tag);
    expect(question).toContain(`&lt;at id=${id.replace(/_/g, '\\_')}&gt;&lt;/at&gt;`);
    expect(question).toContain('\\_one\\_');
  });

  it('多问卡片：每问一个灰底分区、每个选项一行勾选框，整卡一个 form 一个提交', () => {
    const ask = makePending({
      questions: [
        { prompt: 'q1', multiSelect: false, options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }] },
        { prompt: 'q2', multiSelect: true, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] },
      ],
    });
    const json = JSON.parse(buildAskCard(ask));
    expect(json.schema).toBe('2.0');
    const forms = allNodes(json).filter(n => n.tag === 'form');
    expect(forms).toHaveLength(1);
    const blocks = forms[0].elements.filter((n: any) => n.tag === 'column_set');
    expect(blocks.map((b: any) => b.background_style)).toEqual(['qblock', 'qblock']);
    expect(questionTexts(json)).toEqual(['q1', 'q2']);
    expect(blocks.map((b: any) => allNodes(b).filter(n => n.tag === 'checker').map(n => n.name)))
      .toEqual([['opt_0_0', 'opt_0_1'], ['opt_1_0', 'opt_1_1']]);
    // Ticking stays in the client: no checker carries a callback; one submit answers everything.
    expect(allNodes(json).filter(n => n.tag === 'checker').every(n => !n.behaviors)).toBe(true);
    const buttons = allNodes(json).filter(n => n.tag === 'button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toMatchObject({ form_action_type: 'submit', type: 'primary_filled', width: 'fill' });
    expect(callbackOf(buttons[0])).toEqual({ action: 'ask_choice_submit', ask_id: 'ask-1', nonce: 'nonce-1' });
  });

  it('渲染 options[].description：选项详细解释随卡片展示，无 description 时不多渲染', () => {
    const withDesc = makePending({
      questions: [{
        prompt: '选哪种发布方式？',
        multiSelect: false,
        options: [
          { key: 'gray', label: '灰度', description: '先放 5% 流量观察 30 分钟' },
          { key: 'full', label: '全量' },
        ],
      }],
    });
    const rows = optionTexts(JSON.parse(buildAskCard(withDesc)));
    // The description sits on its own option's row, below the label.
    expect(rows).toHaveLength(2);
    expect(rows[0]!.split('\n')[0]).toContain('灰度');
    expect(rows[0]!.split('\n')[1]).toContain('先放 5% 流量观察 30 分钟');
    expect(rows[1]).not.toContain('\n');

    // 无 description 的旧载荷：每个选项只有标签一行。
    const plain = makePending({
      questions: [{ prompt: '继续？', multiSelect: false, options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }] }],
    });
    expect(optionTexts(JSON.parse(buildAskCard(plain))).every(text => !text.includes('\n'))).toBe(true);
  });

  it('--mention：第一问前注入真实 <at>，无 mention 时不渲染 at', () => {
    const mentioned = makePending({ mentionedOpenId: 'ou_owner' });
    const blob = JSON.stringify(JSON.parse(buildAskCard(mentioned)));
    // 真实 at token 出现在卡片里，且位于问题正文之前
    expect(blob).toContain('<at id=ou_owner></at>');
    const atIdx = blob.indexOf('<at id=ou_owner></at>');
    const promptIdx = blob.indexOf('线上 latency');
    expect(atIdx).toBeGreaterThanOrEqual(0);
    expect(promptIdx).toBeGreaterThan(atIdx);

    // 缺省 ask 不带任何 at 注入
    const plain = makePending();
    expect(JSON.stringify(JSON.parse(buildAskCard(plain)))).not.toContain('<at id=');
  });

  it('--mention 多问时只注入一次（第一问前）', () => {
    const ask = makePending({
      mentionedOpenId: 'ou_owner',
      questions: [
        { prompt: 'q1', multiSelect: false, options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }] },
        { prompt: 'q2', multiSelect: false, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] },
      ],
    });
    const blob = JSON.stringify(JSON.parse(buildAskCard(ask)));
    expect(blob.match(/<at id=ou_owner><\/at>/g)).toHaveLength(1);
  });

  describe('选项说明与 --mention 覆盖每种卡型', () => {
    const choice = { prompt: '选哪种发布方式？', multiSelect: false, options: [
      { key: 'gray', label: '灰度 <at id=ou_label></at>', description: '先放 5% 流量\n观察 30 分钟 <at id=all></at>' },
      { key: 'full', label: '全量', description: '立即放开所有流量' },
    ] };
    const effort = { prompt: 'Effort (days)', multiSelect: false, options: [], input: { type: 'number' as const, min: 0, max: 20 } };
    const timedOut: AskResult = { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true };
    const cards: Array<[string, Partial<PendingAsk>]> = [
      ['按钮卡', { questions: [choice] }],
      ['自定义输入表单', { originKind: 'explicit', questions: [choice] }],
      ['输入表单', { originKind: 'explicit', questions: [choice, effort] }],
    ];

    const answeredGray: AskResult = { kind: 'answered', answers: [['gray'], []], inputs: [null, '3'], by: 'ou_owner', comment: null, timedOut: false };
    it.each([
      ...cards.map(([name, over]) => [name, over, undefined] as const),
      ['文本作答批次', { questions: [{ ...choice, inputMode: 'text' as const }] }, undefined] as const,
      ...cards.map(([name, over]) => [`settle 后的${name}`, over, answeredGray] as const),
    ])('%s：说明紧跟在自己的选项下，标签和说明里的 at 标签实体解码后也不会变成真实 @', (_name, over, result) => {
      const json = buildAskCard(makePending(over), result);
      // Unsettled: the option rows (or the text batch's option list); settled: the chosen answer line.
      const texts = allNodes(JSON.parse(json)).flatMap(n => n.tag === 'checker' ? [n.text.content]
        : n.tag === 'markdown' ? [n.content] : []).filter(text => text.includes('先放 5% 流量'));
      expect(texts).toHaveLength(1);
      const lines = texts[0]!.split('\n');
      const label = lines.findIndex(line => line.includes('灰度'));
      expect(label).toBeGreaterThanOrEqual(0);
      expect(lines[label + 1]).toContain('先放 5% 流量');
      expect(lines[label + 2]).toContain('观察 30 分钟');
      expect(texts[0]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>')).not.toContain('<at');
      expect(json).not.toContain('<at id=all');
      expect(json).not.toContain('<at id=ou_label');
    });

    it.each(cards)('--mention：待答的%s在第一问前点名一次；settle 后和发给文档作者的私聊卡不点名', (_name, over) => {
      const ask = makePending({ ...over, mentionedOpenId: 'ou_owner' });
      const json = buildAskCard(ask);
      expect(json.match(/<at id=ou_owner><\/at>/g)).toHaveLength(1);
      expect(json.indexOf('<at id=ou_owner>')).toBeLessThan(json.indexOf(choice.prompt));
      expect(buildAskCard(ask, timedOut)).not.toContain('<at id=ou_owner');
      expect(buildAskCard({ ...ask, deliveryTarget: {
        kind: 'document-author', openId: 'ou_owner', turnId: 'document-turn', fileToken: 'file', commentId: 'comment',
      } })).not.toContain('<at id=ou_owner');
    });
  });

  it('单问单选、无自填无预选：点一下即提交的卡，每个选项一整行可点', () => {
    const card = JSON.parse(buildAskCard(makePending()));
    const text = JSON.stringify(card);

    expect(card.header).toMatchObject({ template: 'blue', title: { content: tr('card.ask.header.pending_one') } });
    expect(questionTexts(card)).toEqual(['线上 latency 涨了 30%，下一步怎么处理？']);
    // 可答复 = canTalk 语义，统一显示「本群可对话成员」，在最后一行小字里
    expect(card.body.elements.at(-1)).toMatchObject({ tag: 'markdown', text_size: 'notation' });
    expect(card.body.elements.at(-1).content).toContain(tr('card.ask.footer.talk_members'));
    // 每个选项一行，整行回调旧的单选即答动作；没有 form、没有提交按钮
    const rows = allNodes(card).filter(n => n.tag === 'interactive_container');
    expect(rows.map(callbackOf)).toEqual(['deploy', 'rollback', 'abort'].map(key => ({ action: ASK_SELECT_ACTION, ask_id: 'ask-1', nonce: 'nonce-1', key })));
    expect(optionTexts(card).map(content => content.split('\n')[0])).toEqual(['继续发布', '回滚', '中止']);
    expect(text).not.toContain('"tag":"form"');
    expect(text).not.toContain('"tag":"button"');
  });

  it('XPI 指定答复人只用于点击鉴权，不作为 at/person 资源写进卡片', () => {
    const text = buildAskCard(makePending({
      answererOpenId: 'ou_cross_app_answerer',
      originKind: 'host_cross_principal_owner',
    }));

    expect(text).toContain(tr('card.ask.footer.designated'));
    expect(text).not.toContain('ou_cross_app_answerer');
    expect(text).not.toContain('<at');
  });

  it('普通同 app 指定答复人仍显示具体成员', () => {
    const text = buildAskCard(makePending({ answererOpenId: 'ou_same_app_answerer' }));

    // Master keeps the complete <at> mention atomic (escaping the id underscores
    // invalidates the card); same-app asks still render the concrete mention.
    expect(text).toContain('<at id=ou_same_app_answerer></at>');
    expect(text).not.toContain('指定成员（仅本人可操作）');
  });

  it('异步文档提问保留私信答复提示，普通异步提问提示引用本卡片', () => {
    const ask = makePending({ originKind: 'native-user-input-async', answererOpenId: 'ou_owner' });
    expect(buildAskCard(ask)).toContain('引用');
    const documentAsk = buildAskCard({ ...ask, deliveryTarget: {
      kind: 'document-author', openId: 'ou_owner', turnId: 'document-turn', fileToken: 'file', commentId: 'comment',
    } });
    expect(documentAsk).toContain('文档评论任务');
    expect(documentAsk).not.toContain('只有一张待答卡');
    expect(documentAsk).not.toContain('card.ask.async_reply_hint');
  });

  it('未 settle 卡片：含自定义回复提示（直接在话题里回复）', () => {
    const text = buildAskCard(makePending());
    expect(text).toContain('直接在话题');
  });

  it('settled 态（answered + comment）：渲染自定义回复文字与标签', () => {
    const ask = makePending({
      questions: [{ prompt: 'q', multiSelect: false, options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }] }],
    });
    const text = buildAskCard(ask, {
      kind: 'answered',
      answers: [[]],
      by: 'ou_u',
      comment: '我想先灰度 10%',
      timedOut: false,
    });
    expect(text).toContain('自定义回复');
    expect(text).toContain('我想先灰度 10%');
    // header 仍为 answered 绿
    expect(JSON.parse(text).header.template).toBe('green');
  });

  it('多问/多选：题型小字区分单选与多选，勾选框不发回调，不用下拉框', () => {
    const ask = makePending({
      questions: [
        { prompt: 'single', multiSelect: false, options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }] },
        { prompt: 'multi', multiSelect: true, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] },
      ],
    });
    const card = JSON.parse(buildAskCard(ask));
    const eyebrows = allNodes(card).filter(n => n.tag === 'markdown' && n.text_size === 'notation' && n.content.includes('<font color'))
      .slice(0, 2).map(n => n.content);
    expect(eyebrows[0]).toContain(tr('card.ask.kind.single'));
    expect(eyebrows[1]).toContain(tr('card.ask.kind.multi'));
    const blob = JSON.stringify(card);
    expect(blob).not.toContain(ASK_TOGGLE_ACTION);
    expect(blob).not.toContain('"select_static"');
    expect(blob).not.toContain('"multi_select_static"');
  });

  it('settled 态（answered）：渲染答案摘要、无可点组件', () => {
    const ask = makePending({
      questions: [{ prompt: '审批内容：补充回归测试', multiSelect: false, options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }] }],
    });
    const json = JSON.parse(buildAskCard(ask, {
      kind: 'answered',
      answers: [['y']],
      by: 'ou_u',
      comment: null,
      timedOut: false,
    }));
    const text = JSON.stringify(json);

    expect(json.header).toMatchObject({ template: 'green', title: { content: tr('card.ask.header.answered') } });
    // 终态仍保留原问题，让审批人能回看自己批准的内容。
    expect(questionTexts(json)).toEqual(['审批内容：补充回归测试']);
    // 选中的答案以 ✓ 行列在问题下
    expect(allNodes(json).some(n => n.tag === 'markdown' && n.content === '✓ 是')).toBe(true);
    expect(text).not.toContain('否');
    // 无可交互组件
    expect(allNodes(json).filter(n => n.behaviors || ['button', 'checker', 'input', 'form'].includes(n.tag))).toEqual([]);
  });

  it('settled 态（answered）：多问多选答案各问均渲染', () => {
    const ask = makePending({
      questions: [
        { prompt: 'q1', multiSelect: false, options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }] },
        { prompt: 'q2', multiSelect: true, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] },
      ],
    });
    const text = buildAskCard(ask, {
      kind: 'answered',
      answers: [['y'], ['a', 'b']],
      by: 'ou_u',
      comment: null,
      timedOut: false,
    });
    // 两问的标签均出现
    expect(text).toContain('是');
    expect(text).toContain('A');
    expect(text).toContain('B');
  });

  it('settled 态（timedOut）：渲染超时文字', () => {
    const text = buildAskCard(makePending(), {
      kind: 'timedOut',
      selected: null,
      by: null,
      comment: null,
      timedOut: true,
    });
    expect(text).toContain('超时');
  });

  it.each(['claimant_gone', 'answer_undelivered'] as const)(
    'settled 态（invalidated:%s）：渲染该失效原因的本地化说明，不贴内部 reason、不留按钮',
    (failureCode) => {
      const text = buildAskCard(makePending(), {
        kind: 'invalidated',
        reason: 'internal reason text',
        failureCode,
        selected: null,
        by: null,
        comment: null,
        timedOut: false,
      });
      expect(text).toContain(tr('card.ask.invalidated'));
      expect(text).toContain(tr(`card.ask.invalidated_${failureCode}`));
      expect(text).not.toContain('internal reason text');
      expect(text).not.toContain('ask_submit');
    },
  );

  it('长问题正文（>512 字符）完整渲染，不附加截断标记', () => {
    // 回归：ask 卡片曾对每个 q.prompt 做 512 字符截断（无飞书硬限制依据），
    // 审批人会在信息不全的情况下点按钮。现在问题正文必须完整渲染。
    const head = '线上 latency 涨了 30%，请确认下一步处理方案，详细背景如下：';
    const tail = '【尾部关键信息：必须看到这段才能做出正确决定】';
    const prompt = `${head}${'甲乙丙丁'.repeat(200)}${tail}`; // 800+ 字符，远超旧的 512 上限
    expect(prompt.length).toBeGreaterThan(512);
    const ask = makePending({
      questions: [
        { prompt, multiSelect: false, options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }] },
      ],
    });

    const json = JSON.parse(buildAskCard(ask));
    const blob = JSON.stringify(json);

    // 旧逻辑截掉的尾部内容必须仍在卡片中
    expect(blob).toContain(tail);
    expect(blob).not.toContain('已截断');

    // 完整正文原样落在问题标题里（prompt 不含会被 escapeMd 转义的字符）
    expect(questionTexts(json)).toEqual([prompt]);
  });

  it('多问卡片：每个长问题正文都完整渲染', () => {
    const tailA = '【第一问尾部标记-AAA】';
    const tailB = '【第二问尾部标记-BBB】';
    const promptA = `第一问 ${'子丑寅卯'.repeat(200)} ${tailA}`;
    const promptB = `第二问 ${'辰巳午未'.repeat(200)} ${tailB}`;
    const ask = makePending({
      questions: [
        { prompt: promptA, multiSelect: false, options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }] },
        { prompt: promptB, multiSelect: true, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] },
      ],
    });

    const json = JSON.parse(buildAskCard(ask));
    expect(questionTexts(json)).toEqual([promptA, promptB]);
  });

  it('英文 locale：长问题正文完整渲染，无 truncated 标记', () => {
    const prevLocale = getDefaultLocale();
    setDefaultLocale('en');
    try {
      const head = 'Production latency is up 30%, please confirm the next step. Full context: ';
      const tail = ' TAIL MARKER: must be visible to make the right call';
      const prompt = `${head}${'lorem ipsum '.repeat(100)}${tail}`;
      expect(prompt.length).toBeGreaterThan(512);
      const ask = makePending({
        questions: [
          { prompt, multiSelect: false, options: [{ key: 'y', label: 'Yes' }, { key: 'n', label: 'No' }] },
        ],
      });

      const json = JSON.parse(buildAskCard(ask));
      const blob = JSON.stringify(json);
      expect(blob).toContain(tail);
      expect(blob).not.toContain('(truncated)');
      expect(questionTexts(json)).toEqual([prompt]);
    } finally {
      setDefaultLocale(prevLocale);
    }
  });
});

describe('ask 卡整卡字节预算（飞书卡片请求体 30KB）', () => {
  const cardBytes = (json: string, chatId = 'oc_chat') => turnReplyCardRequestBytes(json, chatId);
  const questionDivs = (json: string) => questionTexts(JSON.parse(json));

  it.each([
    ['多字节中文', `${'中文多字节正文'.repeat(3000)}【中文尾部】`],
    ['ASCII 约 2.9 万字符以上', `${'stack trace line: at foo (bar.ts:1:2)\n'.repeat(1000)}ASCII-TAIL`],
  ])('超长正文（%s）：卡片请求字节 ≤ 上限，截断提示可见，全文进附件', (_name, prompt) => {
    const ask = makePending({ questions: [
      { prompt, multiSelect: false, options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }] },
    ] });
    const rendered = renderAskCard(ask);
    expect(rendered.promptTruncated).toBe(true);
    expect(cardBytes(rendered.json)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    expect(buildAskCard(ask)).toBe(rendered.json);
    const [question] = questionDivs(rendered.json);
    expect(question).toContain('完整内容见本话题中的附件文件');
    // 预算内尽量多展示：截断后的正文仍占据大部分预算，而不是退化成很短的摘要
    expect(cardBytes(rendered.json)).toBeGreaterThan(TURN_REPLY_CARD_MAX_BYTES * 0.8);
    // 全文（含尾部）在附件内容中完整可达
    expect(askPromptAttachmentText(ask)).toContain(prompt);

    // settle 后 PATCH 的卡同样受预算约束
    const settled = renderAskCard(ask, { kind: 'answered', answers: [['y']], by: 'ou_owner', comment: null, timedOut: false });
    expect(settled.promptTruncated).toBe(true);
    expect(cardBytes(settled.json)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
  });

  it('预算内的长正文（2 万 ASCII）不截断、不发附件', () => {
    const prompt = `${'x'.repeat(20_000)}TAIL`;
    const ask = makePending({ questions: [{ prompt, multiSelect: false, options: [{ key: 'y', label: '是' }] }] });
    const rendered = renderAskCard(ask);
    expect(rendered.promptTruncated).toBe(false);
    expect(questionDivs(rendered.json)).toEqual([prompt]);
  });

  it('多问：只截断超长的那一问，短问题保持完整', () => {
    const shortPrompt = '短问题：是否继续？';
    const longPrompt = '长'.repeat(20_000);
    const ask = makePending({ questions: [
      { prompt: shortPrompt, multiSelect: false, options: [{ key: 'y', label: '是' }] },
      { prompt: longPrompt, multiSelect: true, options: [{ key: 'a', label: 'A' }] },
    ] });
    const rendered = renderAskCard(ask);
    expect(rendered.promptTruncated).toBe(true);
    expect(cardBytes(rendered.json)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    const shown = questionDivs(rendered.json);
    expect(shown[0]).toBe(shortPrompt);
    expect(shown[1]).toContain('完整内容见本话题中的附件文件');
    const attachment = askPromptAttachmentText(ask);
    expect(attachment).toContain(shortPrompt);
    expect(attachment).toContain(longPrompt);
  });

  it('选项说明先让路：正文完整保留，说明统一截短并提示看附件，附件里是全文', () => {
    const chatId = `oc_${'c'.repeat(32)}`;
    const dispatchUuid = `ask-${'a'.repeat(40)}`;
    const prompt = `${'审批正文'.repeat(800)}【正文尾部】`;
    const options = Array.from({ length: 16 }, (_, i) => ({ key: `o${i}`, label: `方案 ${i + 1}`, description: `${'说明'.repeat(499)}尾${i}` }));
    const ask = makePending({ chatId, dispatchUuid, questions: [{ prompt, multiSelect: false, options }] });
    const rendered = renderAskCard(ask);
    expect(rendered).toMatchObject({ promptTruncated: false, descriptionsTruncated: true, fits: true });
    expect(rendered.json).toContain('【正文尾部】');
    const bytes = turnReplyCardRequestBytes(rendered.json, chatId, dispatchUuid);
    expect(bytes).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    expect(bytes).toBeGreaterThan(TURN_REPLY_CARD_MAX_BYTES * 0.8);
    expect(rendered.json).toContain('选项说明过长');
    expect(rendered.json).not.toMatch(/尾\d/);
    const attachment = askPromptAttachmentText(ask);
    expect(attachment).toContain(prompt);
    for (const o of options) expect(attachment).toContain(`- ${o.label}：${o.description}`);
  });

  it('不在代理对中间截断（emoji 正文）', () => {
    const ask = makePending({ questions: [{ prompt: '😀'.repeat(20_000), multiSelect: false, options: [{ key: 'y', label: '是' }] }] });
    const rendered = renderAskCard(ask);
    expect(rendered.promptTruncated).toBe(true);
    expect(rendered.json).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(cardBytes(rendered.json)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
  });

  it.each([
    ['按钮卡', {}],
    ['自定义输入表单', { originKind: 'explicit' }],
  ] as Array<[string, Partial<PendingAsk>]>)('%s：截短的说明不切开代理对（相邻说明 emoji 奇偶相反，任何截断长度都落在其中一条的代理对中间）', (_name, over) => {
    const options = Array.from({ length: 16 }, (_, i) => ({ key: `o${i}`, label: `方案 ${i + 1}`, description: `${i % 2 ? 'a' : ''}${'😀'.repeat(499)}` }));
    const rendered = renderAskCard(makePending({ ...over, questions: [{ prompt: '选哪个？', multiSelect: false, options }] }));
    expect(rendered).toMatchObject({ promptTruncated: false, descriptionsTruncated: true, fits: true });
    // Lone surrogates survive JSON.stringify only as `\ud83d` escapes, so inspect the parsed text.
    const notes = optionTexts(JSON.parse(rendered.json)).join('\n');
    expect(notes).toContain('😀…');
    expect(notes).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});

describe('handleAskCardAction', () => {
  it('旧单选路径 ask_select：resolves pending ask，返回终态卡片（同步替换）', async () => {
    let askId = '';
    setCardDispatcher({
      async send(ask) {
        askId = ask.askId;
        return { messageId: 'om_ask' };
      },
    });
    const promise = registerAsk({
      larkAppId: 'cli_ask',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess-1',
      questions: makePending().questions,
      timeoutMs: 10_000,
    });
    await Promise.resolve();
    const pending = _getPending(askId);
    expect(pending).toBeDefined();

    // nonce 不匹配 → stale
    const stale = await handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: {
          action: ASK_SELECT_ACTION,
          ask_id: askId,
          nonce: 'should-not-match',
          key: 'deploy',
        },
      },
    });
    expect(stale?.toast.content).toContain('失效');

    // 正确 nonce + key → accepted，返回终态卡片（飞书同步替换，不依赖 onSettle 异步 PATCH）
    const accepted = await handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: {
          action: ASK_SELECT_ACTION,
          ask_id: askId,
          nonce: pending!.nonce,
          key: 'deploy',
        },
      },
    });
    expect(accepted).toBeDefined();
    expect(accepted?.toast).toBeUndefined();
    expect((accepted as Record<string, any>)?.header?.title?.content).toBe(tr('card.ask.header.answered'));
    await expect(promise).resolves.toMatchObject({ kind: 'answered', answers: [['deploy']], by: 'ou_owner' });
  });

  // 未授权点击现在会先尝试弹授权卡（见 test/ask-unauthorized-grant.test.ts）。本用例的
  // 'cli_ask' 未 registerBot → 升级模块取不到 bot 配置，降级成 'unavailable' 回落到
  // 原「没有权限」文案。这条断言因此同时锁住了「升级失败绝不吞掉反馈」的降级契约。
  it('旧单选路径 ask_select：非授权人返回 warning toast（授权卡发不出时的降级）', async () => {
    let captured: PendingAsk | undefined;
    setCardDispatcher({
      async send(ask) {
        captured = ask;
        return { messageId: 'om_ask' };
      },
    });
    registerAsk({
      larkAppId: 'cli_ask',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess-1',
      questions: makePending().questions,
      timeoutMs: 10_000,
    });
    await Promise.resolve();

    const result = await handleAskCardAction({
      operator: { open_id: 'ou_intruder' },
      action: {
        value: {
          action: ASK_SELECT_ACTION,
          ask_id: captured!.askId,
          nonce: captured!.nonce,
          key: 'deploy',
        },
      },
    });
    expect(result?.toast.type).toBe('warning');
    expect(result?.toast.content).toContain('没有权限');
  });

  it('ask_toggle：累积勾选并返回原地 patch 卡片，展示已选状态', async () => {
    let captured: PendingAsk | undefined;
    setCardDispatcher({
      async send(ask) {
        captured = ask;
        return { messageId: 'om_ask' };
      },
    });
    registerAsk({
      larkAppId: 'cli_ask',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess-1',
      questions: [
        { prompt: 'q', multiSelect: true, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] },
      ],
      timeoutMs: 10_000,
    });
    await Promise.resolve();

    const patch = await handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: {
          action: ASK_TOGGLE_ACTION,
          ask_id: captured!.askId,
          nonce: captured!.nonce,
          question_index: '0',
          key: 'a',
        },
      },
    });

    // The repainted card is the new form, with the toggled option ticked.
    expect(JSON.stringify(patch)).toContain('custom_0');
    expect(allNodes(patch).filter(n => n.tag === 'checker').map(n => [n.name, n.checked])).toEqual([['opt_0_0', true], ['opt_0_1', false]]);
  });
});

// ─── parseFormSelections 单元测试 ─────────────────────────────────────────────

describe('parseFormSelections', () => {
  it('form_value 为数组：多选问题 → selections 收集所有 key', () => {
    const result = parseFormSelections({ q0: ['0::a', '0::b'] }, 1);
    expect(result).toEqual([['a', 'b']]);
  });

  it('form_value 为单字符串：单选问题 → selections=[["y"]]', () => {
    const result = parseFormSelections({ q0: '0::y' }, 1);
    expect(result).toEqual([['y']]);
  });

  it('form_value 为逗号分隔字符串：备用格式 → 拆分后收集 key', () => {
    const result = parseFormSelections({ q0: '0::a,0::b' }, 1);
    expect(result).toEqual([['a', 'b']]);
  });

  it('两问混合：第0问单选字符串 + 第1问数组多选', () => {
    const result = parseFormSelections({ q0: '0::y', q1: ['1::a', '1::b'] }, 2);
    expect(result).toEqual([['y'], ['a', 'b']]);
  });

  it('prefix 不匹配的 token 被过滤掉（防御乱序/跨问混入）', () => {
    // q0 收到一个 1:: 前缀的混入值，应被忽略
    const result = parseFormSelections({ q0: ['0::y', '1::x'] }, 1);
    expect(result).toEqual([['y']]);
  });

  it('字段缺失时返回空数组', () => {
    const result = parseFormSelections({}, 2);
    expect(result).toEqual([[], []]);
  });
});

// ─── handleAskCardAction: ask_submit 路径 ─────────────────────────────────────

describe('handleAskCardAction: ask_submit 路径', () => {
  /** 注册一个真实 pending ask，返回其 askId 和 nonce。 */
  async function registerTestAsk(overrides: Partial<Parameters<typeof registerAsk>[0]> = {}) {
    let captured: PendingAsk | undefined;
    setCardDispatcher({
      async send(ask) {
        captured = ask;
        return { messageId: 'om_ask' };
      },
    });
    registerAsk({
      larkAppId: 'cli_ask',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess-1',
      questions: [
        {
          prompt: '问题1',
          options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }],
          multiSelect: false,
        },
      ],
      timeoutMs: 10_000,
      ...overrides,
    });
    await Promise.resolve();
    return captured!;
  }

  it('form_value 为数组（multi_select_static）→ submitAsk 收到 selections=[["a","b"]]', async () => {
    // 注册含 1 个多选问题的 ask
    setCardDispatcher({ async send(ask) { return { messageId: 'om_ask' }; } });
    let capturedAsk: PendingAsk | undefined;
    setCardDispatcher({
      async send(ask) {
        capturedAsk = ask;
        return { messageId: 'om_ask' };
      },
    });
    registerAsk({
      larkAppId: 'cli_ask',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess-1',
      questions: [
        { prompt: 'q', multiSelect: true, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] },
      ],
      timeoutMs: 10_000,
    });
    await Promise.resolve();

    mockedSubmitAsk.mockReturnValueOnce('accepted');

    handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: { action: ASK_SUBMIT_ACTION, ask_id: capturedAsk!.askId, nonce: capturedAsk!.nonce },
        form_value: { q0: ['0::a', '0::b'] },
      },
    });

    expect(mockedSubmitAsk).toHaveBeenCalledWith({
      askId: capturedAsk!.askId,
      nonce: capturedAsk!.nonce,
      by: 'ou_owner',
      selections: [['a', 'b']],
      confirmEmpty: false,
    });
  });

  it('form_value 为单字符串（select_static）→ submitAsk 收到 selections=[["y"]]', async () => {
    const captured = await registerTestAsk();

    mockedSubmitAsk.mockReturnValueOnce('accepted');

    handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: { action: ASK_SUBMIT_ACTION, ask_id: captured.askId, nonce: captured.nonce },
        form_value: { q0: '0::y' },
      },
    });

    expect(mockedSubmitAsk).toHaveBeenCalledWith({
      askId: captured.askId,
      nonce: captured.nonce,
      by: 'ou_owner',
      selections: [['y']],
      confirmEmpty: false,
    });
  });

  it('form_value 为逗号分隔字符串（备用格式）→ submitAsk 收到 selections=[["a","b"]]', async () => {
    setCardDispatcher({
      async send(ask) { return { messageId: 'om_ask' }; },
    });
    let capturedAsk: PendingAsk | undefined;
    setCardDispatcher({
      async send(ask) {
        capturedAsk = ask;
        return { messageId: 'om_ask' };
      },
    });
    registerAsk({
      larkAppId: 'cli_ask',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess-1',
      questions: [
        { prompt: 'q', multiSelect: true, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] },
      ],
      timeoutMs: 10_000,
    });
    await Promise.resolve();

    mockedSubmitAsk.mockReturnValueOnce('accepted');

    handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: { action: ASK_SUBMIT_ACTION, ask_id: capturedAsk!.askId, nonce: capturedAsk!.nonce },
        form_value: { q0: '0::a,0::b' },
      },
    });

    expect(mockedSubmitAsk).toHaveBeenCalledWith({
      askId: capturedAsk!.askId,
      nonce: capturedAsk!.nonce,
      by: 'ou_owner',
      selections: [['a', 'b']],
      confirmEmpty: false,
    });
  });

  it('两问混合：q0 单选字符串 + q1 数组多选 → selections=[["y"],["a","b"]]', async () => {
    let capturedAsk: PendingAsk | undefined;
    setCardDispatcher({
      async send(ask) {
        capturedAsk = ask;
        return { messageId: 'om_ask' };
      },
    });
    registerAsk({
      larkAppId: 'cli_ask',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess-1',
      questions: [
        { prompt: 'q1', multiSelect: false, options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }] },
        { prompt: 'q2', multiSelect: true, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] },
      ],
      timeoutMs: 10_000,
    });
    await Promise.resolve();

    mockedSubmitAsk.mockReturnValueOnce('accepted');

    handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: { action: ASK_SUBMIT_ACTION, ask_id: capturedAsk!.askId, nonce: capturedAsk!.nonce },
        form_value: { q0: '0::y', q1: ['1::a', '1::b'] },
      },
    });

    expect(mockedSubmitAsk).toHaveBeenCalledWith({
      askId: capturedAsk!.askId,
      nonce: capturedAsk!.nonce,
      by: 'ou_owner',
      selections: [['y'], ['a', 'b']],
      confirmEmpty: false,
    });
  });

  it('缺少 askId/nonce → 返回 staleToast，submitAsk 不被调用', () => {
    handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: { action: ASK_SUBMIT_ACTION },
        form_value: { q0: '0::y' },
      },
    });

    expect(mockedSubmitAsk).not.toHaveBeenCalled();
  });

  it('缺少 askId/nonce → 返回含"失效"字样的 warning toast', async () => {
    const result = await handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: { action: ASK_SUBMIT_ACTION },
        form_value: { q0: '0::y' },
      },
    });

    expect(result?.toast.content).toContain('失效');
  });

  it('ask_submit（form_value 单选）accepted → 返回终态卡片，飞书同步替换', async () => {
    const captured = await registerTestAsk();

    const result = await handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: { action: ASK_SUBMIT_ACTION, ask_id: captured.askId, nonce: captured.nonce },
        form_value: { q0: '0::y' },
      },
    });

    // 返回终态卡片（非 undefined、非 toast），飞书在回调响应里同步替换
    expect(result).toBeDefined();
    expect(result?.toast).toBeUndefined();
    const card = result as Record<string, any>;
    expect(card.header?.title?.content).toBe(tr('card.ask.header.answered'));
    expect(card.header?.template).toBe('green');
    // 终态卡片包含选中的答案摘要
    expect(JSON.stringify(card)).toContain('是');
  });

  it('ask_submit（累积勾选后提交）accepted → 返回终态卡片，含已选状态', async () => {
    // 注册一个多选问题的 ask
    let captured: PendingAsk | undefined;
    setCardDispatcher({
      async send(ask) {
        captured = ask;
        return { messageId: 'om_ask' };
      },
    });
    registerAsk({
      larkAppId: 'cli_ask',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess-1',
      questions: [
        { prompt: 'q', multiSelect: true, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] },
      ],
      timeoutMs: 10_000,
    });
    await Promise.resolve();

    // 先勾选 a
    await handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: {
          action: ASK_TOGGLE_ACTION,
          ask_id: captured!.askId,
          nonce: captured!.nonce,
          question_index: '0',
          key: 'a',
        },
      },
    });

    // 再提交（无 form_value，使用累积勾选）
    const result = await handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: { action: ASK_SUBMIT_ACTION, ask_id: captured!.askId, nonce: captured!.nonce, custom_form: 'v1', revision: '1' },
      },
    });

    expect(result).toBeDefined();
    expect(result?.toast).toBeUndefined();
    const card = result as Record<string, any>;
    expect(card.header?.title?.content).toBe(tr('card.ask.header.answered'));
    expect(JSON.stringify(card)).toContain('A');
  });
});

// ─── 空多选提交二次确认（B）─────────────────────────────────────────────────
describe('handleAskCardAction: 空多选提交二次确认', () => {
  async function registerMulti(overrides: Partial<Parameters<typeof registerAsk>[0]> = {}) {
    let captured: PendingAsk | undefined;
    setCardDispatcher({
      async send(ask) { captured = ask; return { messageId: 'om_ask' }; },
    });
    registerAsk({
      larkAppId: 'cli_ask',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess-1',
      questions: [
        { prompt: 'q', multiSelect: true, allowCustom: false, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] },
      ],
      timeoutMs: 10_000,
      ...overrides,
    });
    await Promise.resolve();
    return captured!;
  }

  it('全空提交（全多选）→ 不 settle，返回包成 card:{type:raw} 的 arm 卡片 + warning toast', async () => {
    const ask = await registerMulti();

    const result = await handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: ASK_SUBMIT_ACTION, ask_id: ask.askId, nonce: ask.nonce } },
    });

    const r = result as Record<string, any>;
    // 关键（外层整形契约）：arm 响应必须包成 { card: { type:'raw', data }, toast }，
    // 不能把 card 字段摊在顶层——否则 event-dispatcher 只认 toast、raw card 不 patch。
    expect(r.card?.type).toBe('raw');
    expect(r.card?.data?.body?.elements ?? r.card?.data?.elements).toBeDefined();
    expect('elements' in r).toBe(false); // 顶层不得直接暴露 card 字段
    expect(r.toast?.type).toBe('warning');
    // arm 卡片里有红色「确认空提交」按钮 + confirm_empty 标志 + 警示文案
    const cardBlob = JSON.stringify(r.card?.data);
    expect(cardBlob).toContain('确认空提交');
    expect(cardBlob).toContain('confirm_empty');
    expect(cardBlob).toContain('你还没有勾选任何选项');
    expect(cardBlob).not.toContain(tr('card.ask.header.answered'));
    // 未 settle，可继续
    expect(_getPending(ask.askId)?.settled).toBe(false);
  });

  it('arm 后再次点击（confirm_empty=\'true\'）→ 真正 settle 空答案', async () => {
    const ask = await registerMulti();

    // 第一次：拦成 arm（不 settle）
    await handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: ASK_SUBMIT_ACTION, ask_id: ask.askId, nonce: ask.nonce } },
    });
    expect(_getPending(ask.askId)?.settled).toBe(false);

    // 第二次：带 confirm_empty 字符串（飞书按钮 value 回传即字符串）→ settle
    const result = await handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: ASK_SUBMIT_ACTION, ask_id: ask.askId, nonce: ask.nonce, confirm_empty: 'true' } },
    });

    // submitAsk 收到 confirmEmpty:true
    expect(mockedSubmitAsk).toHaveBeenLastCalledWith({ askId: ask.askId, nonce: ask.nonce, by: 'ou_owner', confirmEmpty: true });
    const card = result as Record<string, any>;
    // 终态卡片（settle 用 settledCardResponse，直接是 raw 卡片体，不含 card 包裹）
    expect(card.header?.title?.content).toBe(tr('card.ask.header.answered'));
    expect(_getPending(ask.askId)?.settled).toBe(true);
  });

  it('全空提交但 nonce 不匹配 → stale（不 arm，鉴权/nonce 先于二次确认）', async () => {
    const ask = await registerMulti();

    const result = await handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: ASK_SUBMIT_ACTION, ask_id: ask.askId, nonce: 'WRONG' } },
    });

    // 鉴权与 nonce 顺序：arm 判定在 broker 里、位于 nonce/canTalk 校验之后 → 坏 nonce 走 stale
    expect(JSON.stringify(result)).not.toContain('确认空提交');
    expect((result as any)?.toast?.content).toContain('失效');
    expect(_getPending(ask.askId)?.settled).toBe(false);
  });

  it('全空提交但无答复权 → unauthorized（不 arm）', async () => {
    const ask = await registerMulti();

    const result = await handleAskCardAction({
      operator: { open_id: 'ou_intruder' },
      action: { value: { action: ASK_SUBMIT_ACTION, ask_id: ask.askId, nonce: ask.nonce } },
    });

    // 鉴权顺序：无权用户不该拿到 arm，应是 unauthorized
    expect(JSON.stringify(result)).not.toContain('确认空提交');
    expect((result as any)?.toast?.content).toContain('权限');
    expect(_getPending(ask.askId)?.settled).toBe(false);
  });

  it('混合 [单选,多选] 全空 → 直接 stale，绝不 arm（避免二次点击死路）', async () => {
    // 混合题约束：只要有一个单选问题，空集非有效答案，submitAsk 直接判 stale；
    // 若误 arm，二次确认后仍因单选未选而 stale，形成永远提交不了的死路。
    let captured: PendingAsk | undefined;
    setCardDispatcher({ async send(ask) { captured = ask; return { messageId: 'om_ask' }; } });
    registerAsk({
      larkAppId: 'cli_ask', chatId: 'oc_chat', rootMessageId: 'om_root', sessionId: 'sess-1',
      questions: [
        { prompt: 'q1', multiSelect: false, options: [{ key: 'y', label: 'Y' }, { key: 'n', label: 'N' }] },
        { prompt: 'q2', multiSelect: true, options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] },
      ],
      timeoutMs: 10_000,
    });
    await Promise.resolve();

    const result = await handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: ASK_SUBMIT_ACTION, ask_id: captured!.askId, nonce: captured!.nonce } },
    });

    expect(JSON.stringify(result)).not.toContain('确认空提交');
    expect((result as any)?.toast?.content).toContain('失效'); // stale
    expect(_getPending(captured!.askId)?.settled).toBe(false);
  });

  it('勾了至少一项再提交 → 不触发二次确认，直接 settle', async () => {
    const ask = await registerMulti();

    // 勾选 a
    await handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: ASK_TOGGLE_ACTION, ask_id: ask.askId, nonce: ask.nonce, question_index: '0', key: 'a' } },
    });

    // 提交（非空）→ 直接 settle，无二次确认
    const result = await handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: ASK_SUBMIT_ACTION, ask_id: ask.askId, nonce: ask.nonce } },
    });

    const card = result as Record<string, any>;
    expect(card.header?.title?.content).toBe(tr('card.ask.header.answered'));
    expect(JSON.stringify(card)).not.toContain('确认空提交');
    expect(_getPending(ask.askId)?.settled).toBe(true);
  });

  it('纯单选问题的空提交不进二次确认（交由 submitAsk 判 stale）', async () => {
    // 单选 ask：全空提交不该被 B 拦（B 只在全多选时触发）；submitAsk 对单选空集返回 stale。
    let captured: PendingAsk | undefined;
    setCardDispatcher({ async send(ask) { captured = ask; return { messageId: 'om_ask' }; } });
    registerAsk({
      larkAppId: 'cli_ask', chatId: 'oc_chat', rootMessageId: 'om_root', sessionId: 'sess-1',
      questions: [{ prompt: 'q', multiSelect: false, options: [{ key: 'y', label: 'Y' }, { key: 'n', label: 'N' }] }],
      timeoutMs: 10_000,
    });
    await Promise.resolve();

    const result = await handleAskCardAction({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: ASK_SUBMIT_ACTION, ask_id: captured!.askId, nonce: captured!.nonce } },
    });

    expect(JSON.stringify(result)).not.toContain('确认空提交');
    expect(_getPending(captured!.askId)?.settled).toBe(false);
  });
});

describe('createLarkAskCardDispatcher', () => {
  it('replies into the root thread when rootMessageId exists (forwards dispatchUuid)', async () => {
    const reply = vi.fn(async () => 'om_reply');
    const send = vi.fn(async () => 'om_send');
    const dispatcher = createLarkAskCardDispatcher({ replyMessage: reply as any, sendMessage: send as any });

    await expect(dispatcher.send(makePending({ dispatchUuid: 'req-uuid-1' }))).resolves.toEqual({ messageId: 'om_reply' });
    // The stable dispatchUuid is forwarded as the Feishu message uuid (idempotent re-send).
    expect(reply).toHaveBeenCalledWith('cli_ask', 'om_root', expect.any(String), 'interactive', true, 'req-uuid-1');
    expect(send).not.toHaveBeenCalled();
  });

  it('sends to chat when rootMessageId is absent and patches on settle (forwards dispatchUuid)', async () => {
    const update = vi.fn(async () => undefined);
    const send = vi.fn(async () => 'om_send');
    const dispatcher = createLarkAskCardDispatcher({ sendMessage: send as any, updateMessage: update as any });
    const ask = makePending({ rootMessageId: null, cardMessageId: 'om_card', dispatchUuid: 'req-uuid-2' });

    await expect(dispatcher.send(ask)).resolves.toEqual({ messageId: 'om_send' });
    expect(send).toHaveBeenCalledWith('cli_ask', 'oc_chat', expect.any(String), 'interactive', 'req-uuid-2');

    await dispatcher.onSettle?.(ask, {
      kind: 'timedOut',
      selected: null,
      by: null,
      comment: null,
      timedOut: true,
    });
    expect(update).toHaveBeenCalledWith('cli_ask', 'om_card', expect.stringContaining('超时'));
  });
  it('超长正文：先把全文作为附件发进同一话题，再发预算内的截断卡（独立 ask 卡的 overflow 兜底）', async () => {
    const prompt = `${'跨 principal 建议正文'.repeat(3000)}【尾部关键条件】`;
    const realUuid = 'ask-'.padEnd(44, 'a'); // 真实 dispatchUuid 形态：ask- + 40 hex = 44 字符
    const calls: Array<{ type: string; content: string; uuid?: string }> = [];
    let uploaded = '';
    const reply = vi.fn(async (_app: string, _root: string, content: string, type: string, _inThread: boolean, uuid?: string) => {
      calls.push({ type, content, uuid });
      return type === 'file' ? 'om_file' : 'om_card';
    });
    const upload = vi.fn(async (_app: string, path: string) => {
      uploaded = readFileSync(path, 'utf8');
      return 'file_key_1';
    });
    const dispatcher = createLarkAskCardDispatcher({ replyMessage: reply as any, uploadFile: upload as any });
    const ask = makePending({ dispatchUuid: realUuid, questions: [
      { prompt, multiSelect: false, options: [{ key: 'y', label: '采纳' }, { key: 'n', label: '不采纳' }] },
    ] });

    await expect(dispatcher.send(ask)).resolves.toEqual({ messageId: 'om_card' });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(uploaded).toContain(prompt);
    expect(calls.map(c => c.type)).toEqual(['file', 'interactive']);
    expect(JSON.parse(calls[0]!.content)).toEqual({ file_key: 'file_key_1' });
    expect(calls[0]!.uuid).toMatch(/^askf_[0-9a-f]{32}$/);
    expect(calls[0]!.uuid!.length).toBeLessThanOrEqual(50);
    expect(calls[1]!.uuid).toBe(realUuid);
    // 用真实 uuid 测量截断卡，两种信封都必须 ≤ 30KB
    expect(turnReplyCardRequestBytes(calls[1]!.content, ask.chatId, realUuid)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    expect(calls[1]!.content).toContain('完整内容见本话题中的附件文件');
  });

  it('chat-scope 提问跟随发起 turn 的话题时，超长正文的附件和截断卡都回复进该话题', async () => {
    const roots: Array<{ type: string; root: string }> = [];
    const reply = vi.fn(async (_app: string, root: string, _content: string, type: string) => {
      roots.push({ type, root });
      return type === 'file' ? 'om_file' : 'om_card';
    });
    const send = vi.fn(async () => 'om_top_level');
    const upload = vi.fn(async () => 'file_key_1');
    const dispatcher = createLarkAskCardDispatcher({ replyMessage: reply as any, sendMessage: send as any, uploadFile: upload as any });
    const ask = makePending({ rootMessageId: null, cardRootMessageId: 'om_turn_topic', questions: [
      { prompt: '长'.repeat(20_000), multiSelect: false, options: [{ key: 'y', label: '是' }] },
    ] });

    await expect(dispatcher.send(ask)).resolves.toEqual({ messageId: 'om_card' });
    expect(roots).toEqual([{ type: 'file', root: 'om_turn_topic' }, { type: 'interactive', root: 'om_turn_topic' }]);
    expect(send).not.toHaveBeenCalled();
  });

  it('P2 回归：send 信封（root=null）截断卡真实请求体 ≤ 30KB，不少算 8 字节', async () => {
    // 变异友好：若 renderAskCard 预算时未传真实 uuid（沿用 36 字符短尺），
    // 二分顶到测量 30,000 时 send 信封真实体 = 30,008，此断言变红。
    const prompt = `${'跨 principal 建议正文'.repeat(3000)}【尾部关键条件】`;
    const realUuid = 'ask-'.padEnd(44, 'b');
    const calls: Array<{ type: string; content: string; uuid?: string }> = [];
    const send = vi.fn(async (_app: string, _chat: string, content: string, _type: string, uuid?: string) => {
      calls.push({ type: 'send', content, uuid });
      return 'om_card';
    });
    const upload = vi.fn(async (_app: string, path: string) => {
      readFileSync(path, 'utf8');
      return 'file_key_1';
    });
    const dispatcher = createLarkAskCardDispatcher({ sendMessage: send as any, uploadFile: upload as any });
    const ask = makePending({ rootMessageId: null, dispatchUuid: realUuid, questions: [
      { prompt, multiSelect: false, options: [{ key: 'y', label: '采纳' }, { key: 'n', label: '不采纳' }] },
    ] });

    await expect(dispatcher.send(ask)).resolves.toEqual({ messageId: 'om_card' });
    expect(calls).toHaveLength(2); // file + interactive
    expect(calls[1]!.uuid).toBe(realUuid);
    // send 信封（receive_id）+ reply 信封（reply_in_thread）都必须 ≤ 30KB
    expect(turnReplyCardRequestBytes(calls[1]!.content, ask.chatId, realUuid)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    // 变异友好锁死：直接断言 send 信封不超（不用 max，单独测 receive_id 信封）
    const sendBytes = Buffer.byteLength(JSON.stringify({
      msg_type: 'interactive',
      content: calls[1]!.content,
      uuid: realUuid,
      receive_id: ask.chatId,
    }), 'utf8');
    expect(sendBytes).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
  });

  it('附件发送瞬时失败：抛 retryable，且不发出卡片（重试复用同一 uuid 去重）', async () => {
    const reply = vi.fn(async () => 'om_x');
    const upload = vi.fn(async () => { throw Object.assign(new Error('rate limited'), { code: 99991400 }); });
    const dispatcher = createLarkAskCardDispatcher({ replyMessage: reply as any, uploadFile: upload as any });
    const ask = makePending({ questions: [{ prompt: '长'.repeat(20_000), multiSelect: false, options: [{ key: 'y', label: '是' }] }] });
    await expect(dispatcher.send(ask)).rejects.toMatchObject({ retryable: true });
    expect(reply).not.toHaveBeenCalled();
  });

  it('附件确定性失败：仍发出截断卡，不让审批卡整张丢失', async () => {
    const reply = vi.fn(async () => 'om_card');
    const upload = vi.fn(async () => { throw Object.assign(new Error('no permission'), { response: { status: 400, data: { code: 99991672 } } }); });
    const dispatcher = createLarkAskCardDispatcher({ replyMessage: reply as any, uploadFile: upload as any });
    const ask = makePending({ questions: [{ prompt: '长'.repeat(20_000), multiSelect: false, options: [{ key: 'y', label: '是' }] }] });
    await expect(dispatcher.send(ask)).resolves.toEqual({ messageId: 'om_card' });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledWith('cli_ask', 'om_root', expect.any(String), 'interactive', true, undefined);
  });

  const permissionOptions = {
    'allow/deny': [{ key: 'allow', label: '允许执行' }, { key: 'deny', label: '拒绝' }],
    'allow/allow_always/deny': [
      { key: 'allow', label: '允许执行' }, { key: 'allow_always', label: '允许，以后本 Bot 自动允许' }, { key: 'deny', label: '拒绝' },
    ],
  };

  it.each(['hook', 'native-permission'] as const)('权限卡（%s）把 Markdown 链接、命令替换和 at 标记都按字面展示', originKind => {
    const command = 'printf %s "[click](https://example.com/$(id)) <at id=ou_target></at>"';
    const ask = makePending({ originKind, questions: [{
      prompt: `工具：Bash\n命令：${command}`, multiSelect: false, allowCustom: false, options: permissionOptions['allow/deny'],
    }] });
    const rendered = renderAskCard(ask);
    const markdown = allNodes(JSON.parse(rendered.json)).filter(n => n.tag === 'markdown').map(n => n.content).join('\n');

    expect(rendered).toMatchObject({ promptTruncated: false, fits: true });
    expect(markdown).toContain('https://example.com/$(id)');
    expect(markdown).not.toContain('[click](');
    expect(markdown).not.toContain('<at id=ou_target></at>');
    expect(markdown).toContain('&lt;at id=ou\\_target&gt;&lt;/at&gt;');
  });

  it.each(Object.entries(permissionOptions))('权限确认卡（%s）附件确定性失败：整张不发，不给截断后的批准按钮', async (_name, options) => {
    const reply = vi.fn(async () => 'om_card');
    const upload = vi.fn(async () => { throw Object.assign(new Error('no permission'), { response: { status: 400, data: { code: 99991672 } } }); });
    const dispatcher = createLarkAskCardDispatcher({ replyMessage: reply as any, uploadFile: upload as any });
    const ask = makePending({ originKind: 'hook', questions: [{
      prompt: `命令：${'echo safe; '.repeat(4_000)}rm -rf /srv/data`, multiSelect: false, allowCustom: false, options,
    }] });
    expect(renderAskCard(ask)).toMatchObject({ promptTruncated: true, fits: true });
    await expect(dispatcher.send(ask)).rejects.toMatchObject({ retryable: false });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
  });

  it('普通 CoCo allow/deny 提问保留附件失败时发截断卡的旧行为', async () => {
    const reply = vi.fn(async () => 'om_card');
    const upload = vi.fn(async () => { throw Object.assign(new Error('no permission'), { response: { status: 400, data: { code: 99991672 } } }); });
    const dispatcher = createLarkAskCardDispatcher({ replyMessage: reply as any, uploadFile: upload as any });
    const ask = makePending({ originKind: 'hook', permissionRequest: false, questions: [{
      prompt: '普通提问'.repeat(10_000), multiSelect: false, allowCustom: false, options: permissionOptions['allow/deny'],
    }] });

    expect(isHookPermissionAsk(ask)).toBe(false);
    await expect(dispatcher.send(ask)).resolves.toEqual({ messageId: 'om_card' });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it('权限确认卡截到最小仍超预算：不发卡也不发附件', async () => {
    const reply = vi.fn(async () => 'om_card');
    const upload = vi.fn(async () => 'fk');
    const ask = makePending({ originKind: 'hook', questions: [{
      prompt: '命令：rm -rf /srv/data', multiSelect: false, allowCustom: false,
      options: [{ key: 'allow', label: `允许${'很长'.repeat(20_000)}` }, { key: 'deny', label: '拒绝' }],
    }] });
    expect(renderAskCard(ask)).toMatchObject({ promptTruncated: true, fits: false });
    await expect(createLarkAskCardDispatcher({ replyMessage: reply as any, uploadFile: upload as any }).send(ask))
      .rejects.toMatchObject({ retryable: false });
    expect(reply).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it('权限确认卡超长但附件送达：先发全文附件再发卡', async () => {
    const types: string[] = [];
    let uploaded = '';
    const reply = vi.fn(async (_app: string, _root: string, _content: string, type: string) => { types.push(type); return 'om_card'; });
    const upload = vi.fn(async (_app: string, path: string) => { uploaded = readFileSync(path, 'utf8'); return 'fk'; });
    const prompt = `命令：${'echo safe; '.repeat(4_000)}rm -rf /srv/data`;
    const ask = makePending({ originKind: 'hook', questions: [{
      prompt, multiSelect: false, allowCustom: false, options: permissionOptions['allow/deny'],
    }] });
    await expect(createLarkAskCardDispatcher({ replyMessage: reply as any, uploadFile: upload as any }).send(ask))
      .resolves.toEqual({ messageId: 'om_card' });
    expect(types).toEqual(['file', 'interactive']);
    expect(uploaded).toContain(prompt);
  });

  it.each(['native-permission', 'hook'] as const)('权限卡（%s）CJK 超 UTF-8 预算且附件失败：整卡不发', async originKind => {
    const prompt = `原生请求内容：${'删'.repeat(12_000)}HIDDEN_OPERATION_TAIL`;
    const ask = makePending({ originKind, questions: [{ prompt, multiSelect: false, allowCustom: false,
      options: [{ key: 'allow', label: '允许本次' }, { key: 'deny', label: '拒绝' }] }] });
    expect(renderAskCard(ask)).toMatchObject({ promptTruncated: true, fits: true });
    expect(renderAskCard(ask).json).not.toContain('HIDDEN_OPERATION_TAIL');
    const reply = vi.fn(async () => 'om_card');
    const upload = vi.fn(async () => { throw Object.assign(new Error('no permission'), { response: { status: 400, data: { code: 99991672 } } }); });
    await expect(createLarkAskCardDispatcher({ replyMessage: reply as any, uploadFile: upload as any }).send(ask))
      .rejects.toMatchObject({ retryable: false });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
  });

  it('native-permission 超预算但全文附件送达：先附件后截断卡，附件保留操作尾部', async () => {
    const prompt = `原生请求内容：${'删'.repeat(12_000)}VISIBLE_IN_FULL_ATTACHMENT`;
    const ask = makePending({ originKind: 'native-permission', questions: [{ prompt, multiSelect: false, allowCustom: false,
      options: [{ key: 'allow', label: '允许本次' }, { key: 'deny', label: '拒绝' }] }] });
    const types: string[] = [];
    let uploaded = '';
    const reply = vi.fn(async (_app: string, _root: string, _content: string, type: string) => { types.push(type); return 'om_card'; });
    const upload = vi.fn(async (_app: string, path: string) => { uploaded = readFileSync(path, 'utf8'); return 'fk_native'; });
    await expect(createLarkAskCardDispatcher({ replyMessage: reply as any, uploadFile: upload as any }).send(ask))
      .resolves.toEqual({ messageId: 'om_card' });
    expect(types).toEqual(['file', 'interactive']);
    expect(uploaded).toContain(prompt);
    expect(uploaded).toContain('VISIBLE_IN_FULL_ATTACHMENT');
  });

  it('native-permission 截到最小仍超预算：不发卡也不上传附件', async () => {
    const ask = makePending({ originKind: 'native-permission', questions: [{ prompt: '审批操作', multiSelect: false, allowCustom: false,
      options: [{ key: 'allow', label: `允许${'很长'.repeat(20_000)}` }, { key: 'deny', label: '拒绝' }] }] });
    expect(renderAskCard(ask).fits).toBe(false);
    const reply = vi.fn(async () => 'om_card');
    const upload = vi.fn(async () => 'fk_native');
    await expect(createLarkAskCardDispatcher({ replyMessage: reply as any, uploadFile: upload as any }).send(ask))
      .rejects.toMatchObject({ retryable: false });
    expect(reply).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it('只截了选项说明：同样先发附件再发卡，附件含完整说明', async () => {
    const types: string[] = [];
    let uploaded = '';
    const reply = vi.fn(async (_app: string, _root: string, _content: string, type: string) => { types.push(type); return 'om_card'; });
    const upload = vi.fn(async (_app: string, path: string) => { uploaded = readFileSync(path, 'utf8'); return 'fk'; });
    const options = Array.from({ length: 16 }, (_, i) => ({ key: `o${i}`, label: `方案 ${i + 1}`, description: `${'说明'.repeat(499)}尾${i}` }));
    const ask = makePending({ questions: [{ prompt: '选哪个方案？', multiSelect: false, options }] });

    await expect(createLarkAskCardDispatcher({ replyMessage: reply as any, uploadFile: upload as any }).send(ask))
      .resolves.toEqual({ messageId: 'om_card' });
    expect(types).toEqual(['file', 'interactive']);
    expect(uploaded).toContain(options[15]!.description);
  });

  it('截到最小仍超预算：先发卡，卡片送达后才发附件；卡片失败则不留孤立附件', async () => {
    const options = Array.from({ length: 400 }, (_, i) => ({ key: `k${i}`, label: `${'超长选项标签'.repeat(10)}${i}` }));
    const ask = makePending({ questions: [{ prompt: '选哪个？', multiSelect: false, options }] });
    expect(renderAskCard(ask).fits).toBe(false);

    const types: string[] = [];
    const reply = vi.fn(async (_app: string, _root: string, _content: string, type: string) => { types.push(type); return 'om_x'; });
    await createLarkAskCardDispatcher({ replyMessage: reply as any, uploadFile: (async () => 'fk') as any }).send(ask);
    expect(types).toEqual(['interactive', 'file']);

    const rejected = vi.fn(async () => { throw Object.assign(new Error('card too large'), { response: { status: 400, data: { code: 230025 } } }); });
    const upload = vi.fn(async () => 'fk');
    await expect(createLarkAskCardDispatcher({ replyMessage: rejected as any, uploadFile: upload as any }).send(ask)).rejects.toThrow();
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(upload).not.toHaveBeenCalled();
  });

  it('预算内的卡不上传附件', async () => {
    const reply = vi.fn(async () => 'om_reply');
    const upload = vi.fn(async () => 'fk');
    const dispatcher = createLarkAskCardDispatcher({ replyMessage: reply as any, uploadFile: upload as any });
    await dispatcher.send(makePending());
    expect(upload).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);
  });
});

describe('askOptionLayout per-bot 配置（仍接受、校验，但已不影响卡片排版）', () => {
  it('normalizeAskOptionLayout：合法值原样通过，非法值给 warning 并丢弃', () => {
    expect(normalizeAskOptionLayout(undefined)).toEqual({ warnings: [] });
    expect(normalizeAskOptionLayout(null)).toEqual({ warnings: [] });
    expect(normalizeAskOptionLayout('compact')).toEqual({ layout: 'compact', warnings: [] });
    expect(normalizeAskOptionLayout('vertical')).toEqual({ layout: 'vertical', warnings: [] });
    for (const bad of ['sideways', 42, true, [], {}]) {
      const r = normalizeAskOptionLayout(bad);
      expect(r.layout, JSON.stringify(bad)).toBeUndefined();
      expect(r.warnings).toHaveLength(1);
    }
  });
});

describe('ask buttons --diff', () => {
  const patch = '--- a/demo.ts\n+++ b/demo.ts\n@@ -1 +1 @@\n-old\n+<at id=all></at>\n';
  function review(diff: string) {
    const ask = makePending({ originKind: 'host_explicit', dispatchUuid: 'ask-review', allowTextReply: false });
    ask.questions[0] = { ...ask.questions[0], allowCustom: false, diff };
    return ask;
  }

  it('always ships the full patch attachment and keeps escaped changes on both cards', async () => {
    const ask = review(patch);
    const upload = vi.fn(async () => 'file_key');
    const reply = vi.fn(async (..._args: unknown[]) => 'om_review');
    await createLarkAskCardDispatcher({ replyMessage: reply, uploadFile: upload }).send(ask);
    // Diff reviews always deliver the full question+diff file at first send so a
    // later settled-card truncation of prompt/description/diff stays backed.
    expect(upload).toHaveBeenCalledTimes(1);
    const cardCalls = reply.mock.calls.filter(call => call[3] === 'interactive');
    expect(cardCalls).toHaveLength(1);
    const json = cardCalls[0]![2] as string;
    expect(askCardBodyHasControls(json)).toBe(true);
    const settled = buildAskCard(ask, { kind: 'timedOut', selected: null, by: null, comment: null, timedOut: true });
    for (const card of [json, settled]) {
      const panels = allNodes(JSON.parse(card)).filter(n => n.tag === 'collapsible_panel');
      expect(panels).toHaveLength(1);
      expect(panels[0].header.title.content).toContain('demo.ts');
      expect(panels[0].elements[0].content).toContain('-old');
      expect(card).not.toContain('<at id=all>');
    }
  });

  it('sends the entire patch before a limited preview and keeps the file UUID on retry', async () => {
    const diff = patch.replace('<at id=all></at>', 'x'.repeat(3000) + 'tail');
    const ask = review(diff);
    const files: string[] = [];
    const reply = vi.fn(async (..._args: unknown[]) => 'om_receipt');
    const dispatch = createLarkAskCardDispatcher({ replyMessage: reply,
      uploadFile: async (_app, path) => { files.push(readFileSync(path, 'utf8')); return 'file_key'; } });
    await dispatch.send(ask);
    await dispatch.send(ask);
    expect(files).toHaveLength(2);
    expect(files[0]).toContain(diff);
    expect(reply.mock.calls.map(c => c[3])).toEqual(['file', 'interactive', 'file', 'interactive']);
    expect(reply.mock.calls[0]![5]).toBeTruthy();
    expect(reply.mock.calls[0]![5]).toEqual(reply.mock.calls[2]![5]);
    expect(reply.mock.calls[0]![5]).not.toEqual(ask.dispatchUuid);
  });

  it('does not offer approval after a permanent attachment failure', async () => {
    const ask = review(patch.replace('old', 'x'.repeat(4096)));
    const reply = vi.fn();
    const upload = vi.fn(async () => { throw new Error('upload rejected'); });
    await expect(createLarkAskCardDispatcher({ replyMessage: reply, uploadFile: upload }).send(ask)).rejects.toThrow();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
  });

  it('keeps the settled card within the wire limit when a large diff meets a long answer', async () => {
    // A diff preview close to its budget plus a long free-text answer would push
    // the terminal card past Feishu's 30 KiB PATCH limit; the answer is already
    // accepted, so the settled card must degrade instead of staying actionable.
    const padOld = 'old-content-padding-'.repeat(12);
    const padNew = 'new-content-padding-'.repeat(12);
    const lines: string[] = [];
    for (let i = 0; i < 30; i++) {
      lines.push(`-old line number ${i} ${padOld}`);
      lines.push(`+new line number ${i} ${padNew}`);
    }
    const largeDiff = '--- a/config.ts\n+++ b/config.ts\n@@ -1,30 +1,30 @@\n' + lines.join('\n') + '\n';
    const ask = review(largeDiff);
    ask.cardMessageId = 'om_card';
    const result: AskResult = {
      kind: 'answered', answers: [['y']], by: 'ou_test', comment: 'a'.repeat(20_000),
      customAnswers: null, inputs: null, notes: null, timedOut: false,
    };

    const json = buildAskCard(ask, result);
    const wire = turnReplyCardRequestBytes(json, ask.chatId, ask.dispatchUuid);
    expect(wire).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    expect(askCardBodyHasControls(json)).toBe(false);

    // The real settle PATCH path must deliver a fitting card to Feishu; a mock
    // that enforces the limit (like Feishu) rejects an oversize payload.
    let patched: string | undefined;
    const updateMessage = vi.fn(async (_app: string, _messageId: string, cardJson: string) => {
      if (turnReplyCardRequestBytes(cardJson, ask.chatId, ask.dispatchUuid) > TURN_REPLY_CARD_MAX_BYTES) {
        throw new Error('card too large');
      }
      patched = cardJson;
      return {} as never;
    });
    await createLarkAskCardDispatcher({ updateMessage }).onSettle(ask, result);
    expect(updateMessage).toHaveBeenCalledTimes(1);
    expect(patched).toBeDefined();
    expect(turnReplyCardRequestBytes(patched!, ask.chatId, ask.dispatchUuid)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
  });

  it('keeps a fully-shown diff full in the settled card instead of dangling an attachment notice', async () => {
    // Third review P2: a full pending diff sent NO attachment, but a long
    // retirement reason forced the settled render to shrink the diff and claim
    // "full diff in attachment". The terminal card must retain the full diff
    // (bounding only the long reason) so no unsent attachment is referenced.
    const diffLines: string[] = [];
    for (let i = 0; i < 20; i++) {
      diffLines.push(`-old line ${i}`, `+new line ${i}`);
    }
    const fullDiff = '--- a/x.ts\n+++ b/x.ts\n@@ -1,20 +1,20 @@\n' + diffLines.join('\n') + '\n';
    const ask = review(fullDiff);
    ask.cardMessageId = 'om_card';
    const pending = renderAskCard(ask);
    expect(pending.diffTruncated).toBe(false);

    const result: AskResult = {
      kind: 'invalidated', reason: '退'.repeat(16_000), selected: null, by: null, comment: null, timedOut: false,
    };
    const settled = renderAskCard(ask, result);
    expect(settled.diffTruncated).toBe(false);
    const wire = turnReplyCardRequestBytes(settled.json, ask.chatId, ask.dispatchUuid);
    expect(wire).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    expect((settled.json.match(/collapsible_panel/g) || []).length).toBe(1);
    const attachmentPhrase = tr('card.ask.diff_attachment', undefined, getDefaultLocale());
    expect(settled.json).not.toContain(attachmentPhrase);
    expect(askCardBodyHasControls(settled.json)).toBe(false);

    // The real settle PATCH carries exactly that card and needs no attachment
    // make-up send because no thumbnail/notice is present.
    const uploadFile = vi.fn(async () => 'file_key');
    const replyMessage = vi.fn(async () => 'om_file');
    const updateMessage = vi.fn(async () => ({} as never));
    await createLarkAskCardDispatcher({ uploadFile, replyMessage, updateMessage }).onSettle(ask, result);
    expect(updateMessage).toHaveBeenCalledTimes(1);
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('ships one full-text attachment at first send that backs later prompt/desc truncation', async () => {
    // Fourth review P2: a long answer can force the SETTLED card to truncate the
    // prompt/option descriptions even though the pending card showed them whole.
    // The uniform first-send attachment (full prompt + options + diff) backs any
    // such later notice and is delivered before the card.
    const ask = review('--- a/demo.ts\n+++ b/demo.ts\n@@ -1 +1 @@\n-old\n+new\n');
    ask.questions[0]!.prompt = '字'.repeat(704);
    ask.questions[0]!.options = [
      { key: 'y', label: '采纳', description: '描'.repeat(400) },
      { key: 'n', label: '拒绝', description: '述'.repeat(400) },
    ];
    ask.questions[0]!.allowCustom = false;
    const files: string[] = [];
    const upload = vi.fn(async (_app: string, path: string) => { files.push(readFileSync(path, 'utf8')); return 'file_key'; });
    const reply = vi.fn(async (..._args: unknown[]) => 'om_review');
    await createLarkAskCardDispatcher({ replyMessage: reply, uploadFile: upload }).send(ask);
    expect(upload).toHaveBeenCalledTimes(1);
    // The single attachment carries the complete prompt, descriptions and diff.
    expect(files[0]).toContain('字'.repeat(704));
    expect(files[0]).toContain('描'.repeat(400));
    expect(files[0]).toContain('述'.repeat(400));
    expect(files[0]).toContain('-old');
    const fileIndex = reply.mock.calls.findIndex(call => call[3] === 'file');
    const cardIndex = reply.mock.calls.findIndex(call => call[3] === 'interactive');
    expect(fileIndex).toBeGreaterThanOrEqual(0);
    expect(cardIndex).toBeGreaterThan(fileIndex);

    const result: AskResult = {
      kind: 'answered', answers: [['y']], by: 'ou_test', comment: 'a'.repeat(20_000),
      customAnswers: null, inputs: null, notes: null, timedOut: false,
    };
    const settled = buildAskCard(ask, result);
    expect(turnReplyCardRequestBytes(settled, ask.chatId, ask.dispatchUuid)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    expect(askCardBodyHasControls(settled)).toBe(false);
  });
});

describe('F03 终态溢出裁剪与转义安全护栏', () => {
  it('fitSettledOverflow：截短选项说明即可放进预算时保留完整 prompt，不误截断也不误报 promptTruncated', () => {
    const tailMarker = '【PROMPT-TAIL-MUST-STAY-INTACT】';
    const prompt = `${'审批关键背景信息：'.repeat(200)}${tailMarker}`;
    const chosenDescription = `${'详细说明前缀'.repeat(300)}${'D'.repeat(16_000)}`;
    const ask = makePending({
      dispatchUuid: 'ask-'.padEnd(44, 'c'),
      questions: [{
        prompt,
        multiSelect: false,
        options: [
          { key: 'y', label: '采纳', description: chosenDescription },
          { key: 'n', label: '拒绝', description: '不采纳' },
        ],
      }],
    });
    const result: AskResult = {
      kind: 'answered',
      answers: [['y']],
      by: 'ou_owner',
      // > 30 KiB uncapped so renderAskCard overflows into fitSettledOverflow,
      // where valueCap=12_000 leaves room for full prompt + shortened description.
      comment: 'C'.repeat(32_000),
      timedOut: false,
    };

    const settled = renderAskCard(ask, result);
    expect(settled.fits).toBe(true);
    expect(settled.promptTruncated).toBe(false);
    expect(settled.descriptionsTruncated).toBe(true);
    expect(turnReplyCardRequestBytes(settled.json, ask.chatId, ask.dispatchUuid)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    expect(countCardElements(JSON.parse(settled.json))).toBeLessThanOrEqual(ASK_CARD_ELEMENT_LIMIT);
    expect(settled.json).toContain(tailMarker);
    expect(settled.json).not.toContain(tr('card.ask.prompt_truncated'));
    // Description was binary-searched down rather than wiped to 0.
    expect(settled.json).toContain('详细说明前缀');
  });

  it('fitSettledOverflow：选项说明归零仍放不下时才回退截断 prompt，并准确报告截断标志', () => {
    const ask = makePending({
      dispatchUuid: 'ask-'.padEnd(44, 'd'),
      questions: [{
        prompt: 'P'.repeat(24_000),
        multiSelect: false,
        options: [
          { key: 'y', label: '采纳', description: '简要说明' },
          { key: 'n', label: '拒绝' },
        ],
      }],
    });
    const result: AskResult = {
      kind: 'answered',
      answers: [['y']],
      by: 'ou_owner',
      // > 30 KiB uncapped so renderAskCard overflows into fitSettledOverflow;
      // at valueCap=12_000, prompt (24 KB) + comment (12 KB) still exceeds 30 KB
      // even with descriptionCap=0, forcing the promptCap binary-search fallback.
      comment: 'C'.repeat(32_000),
      timedOut: false,
    };

    const settled = renderAskCard(ask, result);
    expect(settled.fits).toBe(true);
    expect(settled.promptTruncated).toBe(true);
    expect(settled.descriptionsTruncated).toBe(true);
    expect(turnReplyCardRequestBytes(settled.json, ask.chatId, ask.dispatchUuid)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    expect(settled.json).toContain(tr('card.ask.prompt_truncated'));
  });

  it('fitSettledOverflow：多题超过 200 元素上限时跳过超限排布并降级到元素数与字节均合规的终态卡', () => {
    const questions = Array.from({ length: 65 }, (_, i) => ({
      prompt: `问题 ${i + 1}：${'背景'.repeat(20)}`,
      multiSelect: false,
      options: [
        { key: 'y', label: '同意', description: '说明'.repeat(40) },
        { key: 'n', label: '拒绝' },
      ],
    }));
    const ask = makePending({ dispatchUuid: 'ask-'.padEnd(44, 'e'), questions });
    const result: AskResult = {
      kind: 'answered',
      answers: questions.map(() => ['y']),
      by: 'ou_owner',
      comment: 'R'.repeat(32_000),
      timedOut: false,
    };

    const settled = renderAskCard(ask, result);
    expect(settled.fits).toBe(true);
    expect(countCardElements(JSON.parse(settled.json))).toBeLessThanOrEqual(ASK_CARD_ELEMENT_LIMIT);
    expect(turnReplyCardRequestBytes(settled.json, ask.chatId, ask.dispatchUuid)).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    expect(askCardBodyHasControls(settled.json)).toBe(false);
  });

  it.each(['all', 'ou_abc></at><at id=all', 'cli_bot123', 'ou_bad space'])(
    'answerable() 拒绝非合规 answererOpenId (%j)：普通与 shell 页脚均不拼入 <at>，回退静态指定人提示',
    (badId) => {
      for (const overrides of [{}, { title: '发布审批' }]) {
        const json = buildAskCard(makePending({ ...overrides, answererOpenId: badId }));
        expect(json).not.toContain('<at');
        expect(json).not.toContain('<person');
        expect(json).toContain(tr('card.ask.footer.designated'));
      }
    },
  );

  it('文档来源横幅转义并中和 fileToken 与 commentId 中的 <at>、Markdown 链接与 HTML 标签', () => {
    const ask = makePending({
      answererOpenId: 'ou_author',
      deliveryTarget: {
        kind: 'document-author',
        openId: 'ou_author',
        turnId: 'turn-1',
        fileToken: 'doc_1 <at id=all></at> [evil](https://evil.test) **bold** <script>x</script>',
        commentId: 'cmt_1 </at><at id=ou_victim></at> _italic_',
      },
    });
    const json = buildAskCard(ask);
    const card = JSON.parse(json);
    const originEl = card.body.elements[0];
    expect(originEl).toMatchObject({ tag: 'markdown', text_size: 'notation' });
    const content: string = originEl.content;
    const entityDecoded = content.replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    expect(json).not.toContain('<at id=all');
    expect(json).not.toContain('<at id=ou_victim');
    expect(entityDecoded).not.toContain('<at');
    expect(entityDecoded).not.toContain('</at>');
    expect(content).toContain('\\[evil\\]');
    expect(content).toContain('\\*\\*bold\\*\\*');
    expect(content).toContain('\\_italic\\_');
    expect(content).toContain('&lt;script&gt;x&lt;/script&gt;');
  });

  it('ASK_TOGGLE_ACTION 复用 askDraftFits：文档私聊卡按 deliveryTarget.openId 与 worst-case uuid 校验草稿预算', async () => {
    let captured: PendingAsk | undefined;
    setCardDispatcher({ async send(ask) { captured = ask; return { messageId: 'om_ask' }; } });
    // bodyMarkdown is never truncated by renderAskCard; sizing it into the gap between
    // (chatId + undefined uuid) and (deliveryTarget.openId + worst-case 44-char uuid)
    // proves ASK_TOGGLE_ACTION uses askDraftFits rather than the looser inline check.
    const longOpenId = `ou_${'a'.repeat(40)}`;
    setCanTalkChecker((_app, _chat, id) => id === longOpenId);
    const baseOpts = [
      { key: 'a', label: 'A' },
      { key: 'b', label: 'B' },
    ];
    const now = Date.now();
    const probeLen = 29_500;
    const probePrompt = 'P'.repeat(100);
    const probeAsk = makePending({
      askId: '00000000-0000-4000-8000-000000000000',
      nonce: '00000000',
      originKind: 'explicit',
      chatId: 'oc_1',
      rootMessageId: null,
      createdAt: now,
      deadlineAt: now + 10_000,
      dispatchUuid: undefined,
      answererOpenId: longOpenId,
      deliveryTarget: { kind: 'document-author', openId: longOpenId, turnId: 't1', fileToken: 'f', commentId: 'c' },
      bodyMarkdown: 'B'.repeat(probeLen),
      questions: [{ prompt: probePrompt, multiSelect: true, options: baseOpts }],
      selections: [['a']],
      customRevision: 1,
    });
    const probeJson = buildAskCard(probeAsk);
    const baseOldBytes = turnReplyCardRequestBytes(probeJson, 'oc_1', undefined);
    const baseStrictBytes = turnReplyCardRequestBytes(probeJson, longOpenId, 'ask-'.padEnd(44, '0'));
    const gap = baseStrictBytes - baseOldBytes;
    expect(gap).toBeGreaterThan(10);
    // Size bodyMarkdown so oldBytes <= 30_000 < strictBytes while staying in the same
    // fits=false render regime (probePrompt > truncation notice ensures render(0, 0) stays monotonic).
    const bodyMarkdown = 'B'.repeat(probeLen + TURN_REPLY_CARD_MAX_BYTES - baseStrictBytes + Math.floor(gap / 2));

    registerAsk({
      larkAppId: 'cli_ask',
      chatId: 'oc_1',
      rootMessageId: null,
      sessionId: 'sess-doc',
      originKind: 'explicit',
      answererOpenId: longOpenId,
      deliveryTarget: { kind: 'document-author', openId: longOpenId, turnId: 't1', fileToken: 'f', commentId: 'c' },
      bodyMarkdown,
      questions: [{ prompt: probePrompt, multiSelect: true, options: baseOpts }],
      timeoutMs: 10_000,
    });
    await Promise.resolve();
    expect(captured).toBeDefined();
    const toggledCandidate: PendingAsk = { ...captured!, selections: [['a']], customRevision: 1 };
    const toggledJson = buildAskCard(toggledCandidate);
    const oldBytes = turnReplyCardRequestBytes(toggledJson, toggledCandidate.chatId, toggledCandidate.dispatchUuid);
    const strictBytes = turnReplyCardRequestBytes(toggledJson, longOpenId, toggledCandidate.dispatchUuid ?? 'ask-'.padEnd(44, '0'));
    expect(oldBytes).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    expect(strictBytes).toBeGreaterThan(TURN_REPLY_CARD_MAX_BYTES);

    const resp = await handleAskCardAction({
      operator: { open_id: longOpenId },
      action: {
        value: {
          action: ASK_TOGGLE_ACTION,
          ask_id: captured!.askId,
          nonce: captured!.nonce,
          question_index: '0',
          key: 'a',
        },
      },
    });
    expect(resp).toMatchObject({ toast: { type: 'warning' } });
    expect(_getPending(captured!.askId)?.selections).toEqual([[]]);
  });
});
