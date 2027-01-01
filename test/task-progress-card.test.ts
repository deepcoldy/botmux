import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import MarkdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { extractInteractiveCardReplyText } from '../src/im/lark/card-reply-text.js';
import { projectGroupContextCard } from '../src/im/lark/group-context-card.js';
import { createReplyCard, type CardUsageSnapshot } from '../src/im/lark/md-card.js';
import {
  buildTaskProgressElements,
  codexProgressSummary,
  sanitizeChildLinkUrl,
  TASK_PROGRESS_STREAM_ELEMENT_ID,
  TASK_PROGRESS_TURN_ELEMENT_ID,
} from '../src/im/lark/task-progress-elements.js';
import { NEXT_STEP_ELEMENT_ID } from '../src/im/lark/next-step-card.js';
import { TURN_RECAP_ELEMENT_ID } from '../src/im/lark/turn-recap-card.js';
import { buildTurnReplyCard, keepPublishedTaskProgress } from '../src/im/lark/turn-reply-card.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from '../src/im/lark/turn-reply-card-size.js';
import { containsLarkAtTag } from '../src/services/send-policy.js';
import type { SessionTaskProgressSnapshot } from '../src/services/session-task-progress.js';
import type { TodoItem } from '../src/services/todo-state.js';
import { TurnReplyCardStore, type TurnReplyCardRecord } from '../src/services/turn-reply-card.js';

function sampleRunningProgress(): SessionTaskProgressSnapshot {
  return {
    todos: {
      total: 4,
      done: 2,
      remaining: 2,
      hasInProgress: true,
      items: [
        { status: 'completed', text: '解析飞书卡片与 Transcript 结构' },
        { status: 'completed', text: '实现增量游标旁路提取' },
        { status: 'in_progress', text: '接入流式卡与统一回复卡渲染' },
        { status: 'pending', text: '运行回归单测并提交 PR' },
      ],
    },
    children: [
      {
        kind: 'subtopic',
        id: 'om_child_1',
        title: '子话题验收回归',
        assignee: 'Code Reviewer',
        state: 'running',
        todos: { done: 2, total: 3 },
        url: 'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_1&open_thread_id=omt_1',
      },
      {
        kind: 'subagent',
        id: 'sub_1',
        title: '排查历史卡片兼容边界',
        assignee: 'research',
        state: 'done',
      },
    ],
  };
}

function sampleSettledProgress(): SessionTaskProgressSnapshot {
  return {
    todos: {
      total: 4,
      done: 4,
      remaining: 0,
      hasInProgress: false,
      items: [
        { status: 'completed', text: '解析飞书卡片与 Transcript 结构' },
        { status: 'completed', text: '实现增量游标旁路提取' },
        { status: 'completed', text: '接入流式卡与统一回复卡渲染' },
        { status: 'completed', text: '运行回归单测并提交 PR' },
      ],
    },
    children: [
      {
        kind: 'subtopic',
        id: 'om_child_1',
        title: '子话题验收回归',
        assignee: 'Code Reviewer',
        state: 'done',
        todos: { done: 3, total: 3 },
        url: 'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_1&open_thread_id=omt_1',
      },
    ],
  };
}

function makeTurnRecord(overrides: Partial<TurnReplyCardRecord> = {}): TurnReplyCardRecord {
  return {
    larkAppId: 'cli_test',
    sessionId: 'sess_1',
    turnId: 'om_turn_1',
    mode: 'unified',
    chatId: 'oc_chat_1',
    rootId: 'om_root_1',
    phase: 'working',
    createdAtMs: 1_700_000_000_000,
    startedAtMs: 1_700_000_000_000,
    progress: ['正在执行重构任务…'],
    tools: [],
    ...overrides,
  };
}

describe('buildTaskProgressElements minimalist rendering', () => {
  it('renders clean inline typography with at most one text_tag, no strikethroughs, and child tree rows', () => {
    const elements = buildTaskProgressElements(sampleRunningProgress(), {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      collapsed: false,
      includeLeadingDivider: true,
      locale: 'zh',
    });

    expect(elements).toHaveLength(2);
    expect(elements[0]).toMatchObject({ tag: 'hr', element_id: `${TASK_PROGRESS_TURN_ELEMENT_ID}_hr` });
    const md = elements[1] as { tag: string; element_id: string; content: string };
    expect(md.tag).toBe('markdown');
    expect(md.element_id).toBe(TASK_PROGRESS_TURN_ELEMENT_ID);

    // At most 1 <text_tag> in the entire block, zero strikethroughs
    const tagMatches = md.content.match(/<text_tag\b/g) ?? [];
    expect(tagMatches).toHaveLength(1);
    expect(md.content).toContain("进行中 · 2/4");
    expect(md.content).not.toContain('~~');

    // Step symbols & child tree hierarchy
    expect(md.content).toContain("<font color='green'>✓</font> <font color='grey'>解析飞书卡片与 Transcript 结构</font>");
    expect(md.content).toContain("<font color='blue'>●</font> **接入流式卡与统一回复卡渲染**");
    expect(md.content).toContain("<font color='grey'>○ 运行回归单测并提交 PR</font>");
    expect(md.content).toContain('├─');
    expect(md.content).toContain('[子话题验收回归](https://applink.feishu.cn/client/thread/open?open_chat_id=oc_1&open_thread_id=omt_1)');
    expect(md.content).toContain('Code Reviewer');
    expect(md.content).toContain('2/3');
    expect(md.content).toContain('└─');
    expect(md.content).toContain('排查历史卡片兼容边界');
  });

  it('folds early completed steps when total > 6 while preserving immediate context before active step', () => {
    const manySteps: SessionTaskProgressSnapshot = {
      todos: {
        total: 8,
        done: 5,
        remaining: 3,
        hasInProgress: true,
        items: [
          { status: 'completed', text: '步骤 1' },
          { status: 'completed', text: '步骤 2' },
          { status: 'completed', text: '步骤 3' },
          { status: 'completed', text: '步骤 4' },
          { status: 'completed', text: '步骤 5（紧邻上下文）' },
          { status: 'in_progress', text: '步骤 6（当前执行）' },
          { status: 'pending', text: '步骤 7' },
          { status: 'pending', text: '步骤 8' },
        ],
      },
      children: [],
    };

    const elements = buildTaskProgressElements(manySteps, {
      elementId: TASK_PROGRESS_STREAM_ELEMENT_ID,
      collapsed: false,
      locale: 'zh',
    });
    const md = elements[0] as { content: string };
    expect(md.content).toContain('已完成前 4 步');
    expect(md.content).not.toContain('步骤 1');
    expect(md.content).toContain('步骤 5（紧邻上下文）');
    expect(md.content).toContain('步骤 6（当前执行）');
  });

  it('renders a collapsed 1-line grey-50 collapsible_panel when settled and collapsed=true', () => {
    const elements = buildTaskProgressElements(sampleSettledProgress(), {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      collapsed: true,
      locale: 'zh',
    });

    expect(elements).toHaveLength(1);
    const panel = elements[0] as Record<string, any>;
    expect(panel.tag).toBe('collapsible_panel');
    expect(panel.element_id).toBe(TASK_PROGRESS_TURN_ELEMENT_ID);
    expect(panel.expanded).toBe(false);
    expect(panel.header?.title?.content).toContain('任务进度');
    expect(panel.header?.title?.content).toContain('4/4');
    expect(panel.elements?.[0]?.content).toContain('子话题验收回归');
  });
});

describe('embedded task progress in Unified Reply Card & Streaming Card', () => {
  it('embeds inline progress while working, auto-collapses when completed with finalCard, and stays invisible to history/quote extractors', () => {
    // 1. Default omitted
    const withoutProgress = JSON.parse(buildTurnReplyCard(makeTurnRecord(), {
      showProcess: true,
      showToolResults: false,
      canStop: true,
    }));
    expect(JSON.stringify(withoutProgress)).not.toContain(TASK_PROGRESS_TURN_ELEMENT_ID);

    // 2. Working -> inline expanded
    const workingRaw = buildTurnReplyCard(makeTurnRecord(), {
      showProcess: true,
      showToolResults: false,
      canStop: true,
      taskProgress: sampleRunningProgress(),
    });
    const workingCard = JSON.parse(workingRaw);
    const workingPlan = workingCard.body.elements.find((e: any) => e.element_id === TASK_PROGRESS_TURN_ELEMENT_ID);
    expect(workingPlan?.tag).toBe('markdown');
    expect(workingPlan?.content).toContain('接入流式卡与统一回复卡渲染');

    // 3. Settled completed finalCard -> auto-collapsed collapsible_panel
    const finalAnswerCard = JSON.stringify(createReplyCard([
      { tag: 'markdown', content: '最终结论：已完成全部改造并通过验证。' },
      { tag: 'markdown', element_id: 'botmux_reply_footer', text_size: 'notation', content: "<font color='grey'>Bot Signature</font>" },
    ]));
    const settledRaw = buildTurnReplyCard(
      makeTurnRecord({
        phase: 'completed',
        durationMs: 12_400,
        finalCard: finalAnswerCard,
        finalText: '最终结论：已完成全部改造并通过验证。',
      }),
      {
        showProcess: true,
        showToolResults: false,
        canStop: false,
        taskProgress: sampleSettledProgress(),
      },
    );
    const settledCard = JSON.parse(settledRaw);
    const settledPlan = settledCard.body.elements.find((e: any) => e.element_id === TASK_PROGRESS_TURN_ELEMENT_ID);
    expect(settledPlan?.tag).toBe('collapsible_panel');
    expect(settledPlan?.expanded).toBe(false);

    // History & quote extractors strip task progress completely
    const projected = projectGroupContextCard(settledRaw, { botmuxSender: true });
    expect(JSON.stringify(projected)).not.toContain('子话题验收回归');
    expect(JSON.stringify(projected)).not.toContain(TASK_PROGRESS_TURN_ELEMENT_ID);

    const replyText = extractInteractiveCardReplyText(settledCard);
    expect(replyText).toContain('最终结论：已完成全部改造并通过验证。');
    expect(replyText).not.toContain('子话题验收回归');
    expect(replyText).not.toContain('解析飞书卡片与 Transcript 结构');
  });

  it.each([
    ['cancelled'],
    ['failed'],
    ['ambiguous'],
    ['superseded'],
  ] as const)('terminal %s tag leads with the same phase label as the card status line', (phase) => {
    const progress = sampleRunningProgress();
    progress.children = [];
    const render = (locale: 'zh' | 'en') => {
      const card = JSON.parse(buildTurnReplyCard(makeTurnRecord({ phase }), {
        showProcess: true, showToolResults: false, canStop: false, taskProgress: progress, locale,
      }));
      const status = card.body.elements.find((e: any) => e.element_id === 'botmux_turn_status')?.content ?? '';
      const plan = card.body.elements.find((e: any) => e.element_id === TASK_PROGRESS_TURN_ELEMENT_ID).content.split('\n')[0];
      const statusLabel = status.match(/\*\*([^*]+)\*\*/)?.[1]?.trim() ?? '';
      const tag = plan.match(/<text_tag color='([a-z]+)'>([\s\S]*?)<\/text_tag>/);
      return { statusLabel, color: tag?.[1] ?? '', tagText: tag?.[2] ?? '' };
    };
    for (const locale of ['zh', 'en'] as const) {
      const { statusLabel, color, tagText } = render(locale);
      expect(statusLabel).toBeTruthy();
      expect(color).toBe('neutral');
      // The tag state follows the same phase label the card header already shows.
      expect(tagText.startsWith(`${statusLabel} · `)).toBe(true);
      expect(tagText).toContain('2/4');
    }
  });

  it('completed with unfinished steps renders a neutral ended tag instead of the live blue tag', () => {
    const progress = sampleRunningProgress();
    progress.children = [];
    for (const locale of ['zh', 'en'] as const) {
      const card = JSON.parse(buildTurnReplyCard(makeTurnRecord({ phase: 'completed' }), {
        showProcess: true, showToolResults: false, canStop: false, taskProgress: progress, locale,
      }));
      const statusLabel = (card.body.elements.find((e: any) => e.element_id === 'botmux_turn_status')?.content ?? '').match(/\*\*([^*]+)\*\*/)?.[1]?.trim() ?? '';
      const plan = card.body.elements.find((e: any) => e.element_id === TASK_PROGRESS_TURN_ELEMENT_ID).content.split('\n')[0];
      expect(plan).toContain("<text_tag color='neutral'>");
      expect(plan).not.toContain("color='blue'");
      expect(plan).toContain('2/4');
      // The header says "completed"; the progress tag separately says the turn ended
      // while steps remain, so its leading label is not the header's completion word.
      const tagLabel = plan.match(/<text_tag color='neutral'>([^·]+?)\s*·/)?.[1]?.trim() ?? '';
      expect(tagLabel).toBeTruthy();
      expect(tagLabel).not.toBe(statusLabel);
    }
  });

  it('keeps the live working tag blue while the turn is not terminal', () => {
    const progress = sampleRunningProgress();
    progress.children = [];
    const card = JSON.parse(buildTurnReplyCard(makeTurnRecord({ phase: 'working' }), {
      showProcess: true, showToolResults: false, canStop: false, taskProgress: progress,
    }));
    const plan = card.body.elements.find((e: any) => e.element_id === TASK_PROGRESS_TURN_ELEMENT_ID).content.split('\n')[0];
    expect(plan).toContain("<text_tag color='blue'>");
    expect(plan).toContain('2/4');
  });

  it('keeps the reported-subtask aggregate in the terminal tag and collapsed title', () => {
    // Unfinished steps plus a subtask that already reported back.
    const overlap: SessionTaskProgressSnapshot = {
      todos: {
        total: 4, done: 2, remaining: 2, hasInProgress: true,
        items: [
          { status: 'completed', text: 'a' }, { status: 'completed', text: 'b' },
          { status: 'in_progress', text: 'c' }, { status: 'pending', text: 'd' },
        ],
      },
      children: [
        { kind: 'subagent', id: 'reported_1', title: '已回报子任务', state: 'reported' },
      ],
    };
    const tag = (turnEnd?: { label?: string }, collapsed = false) => {
      const [element] = buildTaskProgressElements(overlap, {
        elementId: TASK_PROGRESS_TURN_ELEMENT_ID, turnEnd, collapsed,
      }) as any[];
      return collapsed ? element.header.title.content : element.content.split('\n')[0];
    };
    // Baseline aggregate the terminal composition must preserve.
    expect(tag(undefined)).toContain('步骤 2/4 · 已回报 · 1/1');
    // Ordinary completion and an explicit stop both prefix the end label but keep the result.
    for (const turnEnd of [{}, { label: '已停止' }]) {
      const expanded = tag(turnEnd);
      expect(expanded).toContain("<text_tag color='neutral'>");
      expect(expanded).toContain('步骤 2/4 · 已回报 · 1/1');
      const collapsedTitle = tag(turnEnd, true);
      expect(collapsedTitle).toContain('步骤 2/4 · 已回报 · 1/1');
    }
  });

  it('names how the turn ended, and keeps real outcomes', () => {
    const tag = (progress: SessionTaskProgressSnapshot, turnEnd?: { label?: string }, locale: 'zh' | 'en' = 'zh', collapsed = false) => {
      const [element] = buildTaskProgressElements(progress, { elementId: TASK_PROGRESS_TURN_ELEMENT_ID, turnEnd, locale, collapsed }) as any[];
      return collapsed ? element.header.title.content : element.content.split('\n')[0].replace('**任务进度** ', '').replace('**Task Progress** ', '');
    };
    const running = sampleRunningProgress();
    const childrenOnly = { ...running, todos: null };
    // An ordinary completion can leave subagents running: that label stays as it was.
    expect(tag(childrenOnly, {})).toBe(tag(childrenOnly));
    expect(tag(running, {})).toBe("<text_tag color='neutral'>本轮已结束 · 2/4</text_tag>");
    expect(tag(childrenOnly, { label: '已停止' })).toBe("<text_tag color='neutral'>已停止 · 1/2</text_tag>");
    expect(tag(running, { label: '已停止' }, 'zh', true)).toBe('任务进度（已停止 · 2/4）');
    // The ratio is the part that is unfinished.
    const stepsDone = { ...running, todos: { ...running.todos!, done: 4, remaining: 0 } };
    expect(tag(stepsDone, { label: '已停止' })).toBe("<text_tag color='neutral'>已停止 · 1/2</text_tag>");
    // Everything done, or something failed: that outcome outlives the turn state.
    expect(tag(sampleSettledProgress(), { label: '已停止' })).toBe("<text_tag color='green'>已完成 · 4/4</text_tag>");
    const failed = { ...running, children: [{ ...running.children[0]!, state: 'failed' as const }] };
    expect(tag(failed, { label: '已停止' })).toBe("<text_tag color='red'>存在异常 · 2/4</text_tag>");
  });

  it('drops task progress gracefully instead of exceeding TURN_REPLY_CARD_MAX_BYTES on near-full cards', () => {
    const hugeParagraph = '这是一段接近卡片容量上限的长答复正文。'.repeat(500);
    const nearFullFinal = JSON.stringify(createReplyCard([
      { tag: 'markdown', content: hugeParagraph },
    ]));
    const raw = buildTurnReplyCard(
      makeTurnRecord({
        phase: 'completed',
        finalCard: nearFullFinal,
        finalText: hugeParagraph,
      }),
      {
        showProcess: false,
        showToolResults: false,
        canStop: false,
        taskProgress: sampleRunningProgress(),
      },
    );
    expect(turnReplyCardRequestBytes(raw, 'oc_chat_1')).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
  });

  it('prefers structured plan states and ignores public narration in reminders', () => {
    const progress = sampleRunningProgress();
    const plan = codexProgressSummary(progress.todos, ['unrelated narration'], true)!;
    expect(plan).toContain('2/4');
    expect(plan).toContain('运行回归单测并提交 PR');
    expect(plan).not.toContain('unrelated narration');
    expect(codexProgressSummary(null, [], true)).toBeUndefined();
  });

  it('uses the latest public update verbatim for reminder summaries without classifying prose', () => {
    expect(codexProgressSummary(null, ['earlier step', '测试已通过。'], false)).toBe('测试已通过。');
    expect(codexProgressSummary(null, ['earlier step', '已修复部署失败。'], false)).toBe('已修复部署失败。');
    const notes = [
      '```sh\ncat ignored\n```',
      '正在验证 <at id="all"></at> ![img](img_untrusted) http://localhost:5555/path?key=private',
    ];
    const latest = codexProgressSummary(null, notes, false)!;
    expect(latest).toContain('正在验证');
    expect(latest).not.toMatch(/<at|img_untrusted|private|localhost/);
    const long = codexProgressSummary(null, ['🚀'.repeat(5000)], false)!;
    expect(Array.from(long).length).toBeLessThanOrEqual(81);
    expect(long).not.toMatch(/[\uD800-\uDFFF]/u);
  });

  it('shows the latest public update verbatim and folds older updates on both live cards', () => {
    const notes = ['oldest', 'fixed playback', 'validated changes', 'running tests'];
    const stream = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', 'codex-app', 'hidden',
      'nonce', undefined, false, false, 'zh', undefined, undefined, false, { context: null, tokens: null, commentary: notes }));
    const unified = JSON.parse(buildTurnReplyCard(makeTurnRecord({ progress: notes }), {
      showProcess: true, showToolResults: false, canStop: true, codexSummary: true, locale: 'zh',
    }));
    for (const elements of [stream.elements, unified.body.elements]) {
      const visible = JSON.stringify(elements.filter((e: any) => e.expanded !== false));
      expect(visible).toContain('running tests');
      expect(visible).not.toContain('oldest');
      expect(visible).not.toMatch(/任务总结|⚠ 阻碍|✓ 进展|✓ 结果|○ 下一步/);
      expect(JSON.stringify(elements)).toContain('oldest');
    }
    const streamFold = stream.elements.find((e: any) =>
      e.tag === 'collapsible_panel' && e.header?.title?.content === '此前进展');
    expect(JSON.stringify(streamFold)).toContain('validated changes');
    const process = unified.body.elements.find((e: any) => e.element_id === 'botmux_turn_process');
    expect(JSON.stringify(process)).toContain('validated changes');
  });

  it('displays reported regression prose verbatim without semantic rows', () => {
    const update = '没有通知提示时，仍单独显示「已指派」、合并、超时发送和取消的定向用例已通过。';
    const notes = ['开始。', update];
    const stream = JSON.stringify(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', 'codex-app', 'hidden',
      'nonce', undefined, false, false, 'zh', undefined, undefined, false, { context: null, tokens: null, commentary: notes }));
    const unified = JSON.stringify(buildTurnReplyCard(makeTurnRecord({ progress: notes }), {
      showProcess: true, showToolResults: false, canStop: true, codexSummary: true, locale: 'zh',
    }));
    for (const card of [stream, unified]) {
      expect(card).toContain(update);
      expect(card).not.toMatch(/任务总结|⚠ 阻碍|✓ 进展|✓ 结果|○ 下一步/);
    }
    expect(codexProgressSummary(null, notes, false)).toBe(update);
  });

  it.each(['codex-app', 'codex', 'traex', 'claude-code'] as const)(
    'renders structured %s tool activity as current without parsing prose', cli => {
      const notes = ['已复现问题。', '正在查阅代码。'];
      const usage = { context: null, tokens: null, commentary: notes, toolActivity: 'test' as const };
      const stream = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', cli, 'hidden',
        'nonce', undefined, false, false, 'zh', undefined, undefined, false, usage));
      const unified = JSON.parse(buildTurnReplyCard(makeTurnRecord({ progress: notes }), {
        showProcess: true, showToolResults: false, canStop: true, codexSummary: true, locale: 'zh', toolActivity: 'test',
      }));
      for (const elements of [stream.elements, unified.body.elements]) {
        const activity = elements.find((e: any) => e.element_id?.endsWith('_plan_activity'));
        expect(activity).toBeDefined();
        expect(activity.columns[1].elements[0].text).toEqual({ tag: 'plain_text', content: '运行测试' });
        expect(JSON.stringify(activity.columns[0])).toContain('▶ 当前');
        const visible = JSON.stringify(elements.filter((e: any) => e.expanded !== false));
        expect(visible).toContain('正在查阅代码');
        expect(visible).not.toMatch(/任务总结|⚠ 阻碍|✓ 进展|○ 下一步/);
      }
    });

  it('excludes the structured activity row from card reply-text extraction on both cards', () => {
    const notes = ['已复现问题。', '正在查阅代码。'];
    const usage = { context: null, tokens: null, commentary: notes, toolActivity: 'test' as const };
    const stream = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', 'codex-app', 'hidden',
      'nonce', undefined, false, false, 'zh', undefined, undefined, false, usage));
    const unified = JSON.parse(buildTurnReplyCard(makeTurnRecord({ progress: notes }), {
      showProcess: true, showToolResults: false, canStop: true, codexSummary: true, locale: 'zh', toolActivity: 'test',
    }));
    for (const card of [stream, unified]) {
      const text = extractInteractiveCardReplyText(card) ?? '';
      // The latest public note stays readable; only the fixed activity chrome is stripped.
      expect(text).toContain('正在查阅代码');
      expect(text).not.toContain('运行测试');
      expect(text).not.toContain('▶ 当前');
    }
  });

  it('neutralizes native at-tag variants in the visible latest-progress body', () => {
    const variants = [
      '正在检查 <at id="all"></at> 全员',
      '斜杠形式 <at/id=all> 全员',
      '自闭合 <at/> 全员',
      '大写换行 <AT\nid=all> 全员',
      '普通标签 <atlas> 保留',
    ];
    for (const latest of variants) {
      const notes = ['已复现问题。', latest];
      const cardFor = (codexSummary: boolean) => JSON.parse(buildTurnReplyCard(makeTurnRecord({ progress: notes }), {
        showProcess: true, showToolResults: false, canStop: true, codexSummary, locale: 'zh',
        ...(codexSummary ? { toolActivity: 'test' as const } : {}),
      }));
      for (const codexSummary of [true, false]) {
        const card = cardFor(codexSummary);
        const body = card.body.elements.find((e: any) =>
          typeof e.content === 'string' && String(e.element_id ?? '').startsWith('botmux_turn_progress_'));
        expect(body, `progress body carrier for ${latest} codexSummary=${codexSummary}`).toBeDefined();
        // Ordinary text and the mention label stay visible; native tag syntax is inert.
        const expected = latest.includes('<atlas') ? '<atlas>' : '全员';
        expect(body.content).toContain(expected);
        expect(body.content).not.toMatch(/<\/?at(?:\s|>|\/)/i);
      }
    }
  });

  it('keeps dynamic prose literal and strips image syntax on the live card', () => {
    const notes = ['已复现问题。', '正在核对 [详情](https://example.com) <at id="all">所有人</at> ![image](img_bad)。'];
    const card = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', 'codex', 'hidden',
      'nonce', undefined, false, false, 'zh', undefined, undefined, false, { context: null, tokens: null, commentary: notes }));
    const plain = card.elements.find((e: any) => e.tag === 'div' && e.text?.tag === 'plain_text');
    expect(plain.text.content).toContain('核对 [详情](https://example.com)');
    expect(plain.text.content).toContain('<at id="all">所有人</at>');
    expect(JSON.stringify(card)).not.toContain('img_bad');
  });

  it('folds tool details once a structured activity row is visible and preserves the fallback', () => {
    const record = makeTurnRecord({ progress: ['已复现问题。'], tools: [{ id: 't', name: 'shell', subject: 'debug-command' }] });
    const render = (codexSummary: boolean) => JSON.parse(buildTurnReplyCard(record, {
      showProcess: true, showToolResults: false, canStop: true, codexSummary, toolActivity: 'test',
    })).body.elements;
    const main = (elements: any[]) => JSON.stringify(elements.filter(e => e.expanded !== false));
    expect(main(render(true))).toContain('运行测试');
    expect(main(render(true))).not.toContain('debug-command');
    expect(JSON.stringify(render(true))).toContain('debug-command');
    expect(main(render(false))).toContain('debug-command');
  });

  it('respects native waits and hides structured activity during a user wait', () => {
    const card = (reason: 'user_input' | 'tool') => {
      const usage = { context: null, tokens: null, commentary: ['已复现问题。', '正在查阅代码。'], toolActivity: 'test' as const };
      return JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', 'traex', 'hidden',
        'nonce', undefined, false, false, 'zh', undefined, undefined, false, usage, undefined, undefined,
        { waiting: { reason, sinceMs: 1, observedAtMs: 3001, elapsedSeconds: 3 } }));
    };
    const visible = (elements: any[]) => JSON.stringify(elements.filter((e: any) => e.expanded !== false));
    expect(visible(card('tool').elements)).toContain('运行测试');
    expect(visible(card('user_input').elements)).not.toMatch(/▶ 当前|运行测试/);
    expect(visible(card('user_input').elements)).toContain('正在查阅代码');
  });

  it('renders a single structured activity without an empty heading or visibility leaks', () => {
    const render = (cli: 'codex' | 'traex' | 'antigravity', status: 'working' | 'idle') =>
      buildStreamingCard('s', 'om_root', '', 'task', '', status, cli, 'hidden', 'nonce', undefined, false, false,
        'en', undefined, undefined, false, { context: null, tokens: null, toolActivity: 'test' });
    expect(render('codex', 'working')).toContain('Running tests');
    expect(render('traex', 'working')).toContain('Running tests');
    expect(render('traex', 'working')).not.toContain('Latest progress');
    expect(render('antigravity', 'working')).not.toContain('Running tests');
    expect(render('codex', 'idle')).not.toContain('Running tests');
    for (const hidden of [{ showProcess: false }, { showTools: false }, { codexSummary: false }]) {
      const raw = buildTurnReplyCard(makeTurnRecord({ progress: [] }), { showProcess: true, showToolResults: false,
        canStop: true, codexSummary: true, locale: 'en', toolActivity: 'test', ...hidden });
      expect(raw).not.toContain('Running tests');
    }
  });

  it('keeps a latest note visible exactly once when no plan exists', () => {
    const notes = ['initial observation', 'second observation'];
    const card = JSON.parse(buildTurnReplyCard(makeTurnRecord({ progress: notes }), {
      showProcess: true, showToolResults: false, canStop: true, codexSummary: true, locale: 'en',
    }));
    expect(JSON.stringify(card.body.elements).match(/second observation/g)).toHaveLength(1);
    expect(JSON.stringify(card.body.elements)).toContain('initial observation');
  });

  it('leaves other CLIs, hidden progress and disabled summaries without structured activity rows', () => {
    const progress = ['构建已通过。', '正在检查部署。'];
    const stream = buildStreamingCard('s', 'om_root', '', 'task', '', 'working', 'antigravity', 'hidden',
      'nonce', undefined, false, false, 'zh', undefined, undefined, false, { context: null, tokens: null, commentary: progress, toolActivity: 'test' });
    expect(stream).toContain('最新进展');
    expect(stream).toContain('正在检查部署');
    expect(stream).not.toContain('_plan_activity');
    expect(stream).not.toContain('运行测试');
    for (const [showProcess, codexSummary] of [[false, true], [true, false]]) {
      const card = buildTurnReplyCard(makeTurnRecord({ progress }), {
        showProcess: !!showProcess, showToolResults: false, canStop: true, codexSummary, locale: 'zh', toolActivity: 'test',
      });
      expect(card).not.toContain('_plan_activity');
      expect(card).not.toContain('运行测试');
    }
  });

  it('keeps subtask-only progress separate from public updates and out of quoted context', () => {
    const taskProgress = { ...sampleRunningProgress(), todos: null };
    const notes = ['old milestone', 'visible milestone'];
    const stream = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', 'codex-app', 'hidden',
      'nonce', undefined, false, false, 'en', undefined, undefined, false, { context: null, tokens: null, commentary: notes, taskProgress }));
    const unified = JSON.parse(buildTurnReplyCard(makeTurnRecord({ progress: notes }), {
      showProcess: true, showToolResults: false, canStop: true, codexSummary: true, locale: 'en', taskProgress,
    }));
    for (const elements of [stream.elements, unified.body.elements]) {
      const ids = elements.map((e: any) => e.element_id).filter(Boolean);
      expect(new Set(ids).size).toBe(ids.length);
      expect(JSON.stringify(elements)).toContain('visible milestone');
      expect(JSON.stringify(elements)).toContain('子话题验收回归');
    }
    const projected = projectGroupContextCard(JSON.stringify(unified), { botmuxSender: true });
    expect(JSON.stringify(projected) ?? '').not.toContain('visible milestone');
  });

  it('keeps the unified stage notation alongside raw latest progress', () => {
    const record = makeTurnRecord({
      progress: ['已复现排队问题。我会先排查依赖。', '重跑请求被拒绝，我正在核对。'],
      stage: 'model_running',
    });
    const unified = JSON.parse(buildTurnReplyCard(record, {
      showProcess: true, showToolResults: false, canStop: true, codexSummary: true, locale: 'zh',
    }));
    const ids = (unified.body.elements as Array<{ element_id?: string }>)
      .map(element => element.element_id)
      .filter((id): id is string => typeof id === 'string');
    expect(ids).toContain('botmux_turn_stage');
    expect(ids.some(id => id.startsWith('botmux_turn_progress_'))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect(JSON.stringify(unified.body.elements)).toContain('重跑请求被拒绝，我正在核对');
    expect(JSON.stringify(unified.body.elements)).not.toContain('_summary');
  });

  it('retains completed rows in the expanded long plan and flags failed subtasks in its header', () => {
    const progress = sampleRunningProgress();
    progress.children[0].state = 'failed';
    const items = Array.from({ length: 8 }, (_, n) => ({ text: 'step-' + n,
      status: n < 6 ? 'completed' as const : 'pending' as const }));
    progress.todos = { items, total: 8, done: 6, remaining: 2, hasInProgress: false };
    const elements = buildTaskProgressElements(progress, {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID, codexSummary: true,
    });
    const panel = elements.find((el: any) => el.tag === 'collapsible_panel') as any;
    expect(JSON.stringify(panel.elements)).toContain('step-0');
    expect(panel.header.title.content).toContain('✕');
  });

  it.each(['codex', 'codex-app', 'traex'] as const)('keeps the current %s step and next action visible on both live cards', cli => {
    const taskProgress = sampleRunningProgress();
    taskProgress.children = [];
    const backlog = Array.from({ length: 30 }, (_, i) => ({ status: 'pending' as const, text: 'later-' + i }));
    taskProgress.todos!.items.push(...backlog);
    taskProgress.todos!.total += backlog.length;
    taskProgress.todos!.remaining += backlog.length;
    const notes = ['正在查找配置。'];
    const stream = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', cli, 'hidden',
      'nonce', undefined, false, false, 'zh', undefined, undefined, false,
      { context: null, tokens: null, taskProgress, commentary: notes, toolActivity: 'ci' }));
    const unified = JSON.parse(buildTurnReplyCard(makeTurnRecord({ progress: notes }), {
      showProcess: true, showToolResults: false, canStop: true, taskProgress, codexSummary: true, toolActivity: 'ci',
    }));
    for (const elements of [stream.elements, unified.body.elements]) {
      const visible = JSON.stringify(elements.filter((e: any) => e.expanded !== false));
      expect(visible).not.toMatch(/查找配置|核对 CI/);
      expect(JSON.stringify(elements)).toContain('查找配置');
      expect(visible).toContain('2/34');
      expect(visible).toContain('实现增量游标旁路提取');
      expect(visible).toContain('接入流式卡与统一回复卡渲染');
      expect(visible).toContain('运行回归单测并提交 PR');
      expect(visible).not.toContain('later-29');
      expect(JSON.stringify(elements)).toContain('later-29');
    }
  });

  it('embeds task progress inside buildStreamingCard when usage.taskProgress is present and omits when absent', () => {
    const baseUsage: CardUsageSnapshot = {
      context: { usedTokens: 24_000, windowTokens: 200_000, percentUsed: 12 },
      tokens: { in: 30_000, out: 4_000 },
    };
    const withoutPlan = JSON.parse(
      buildStreamingCard('sess_1', 'om_root_1', '', '测试任务', '', 'working', 'codex', 'hidden', 'nonce1', undefined, false, false, 'zh', undefined, undefined, false, baseUsage),
    );
    expect(JSON.stringify(withoutPlan)).not.toContain(TASK_PROGRESS_STREAM_ELEMENT_ID);

    const withPlanWorking = JSON.parse(
      buildStreamingCard('sess_1', 'om_root_1', '', '测试任务', '', 'working', 'codex', 'hidden', 'nonce1', undefined, false, false, 'zh', undefined, undefined, false, {
        ...baseUsage,
        taskProgress: sampleRunningProgress(),
      }),
    );
    const streamPlanEl = withPlanWorking.elements.find((e: any) => e.element_id === TASK_PROGRESS_STREAM_ELEMENT_ID);
    expect(streamPlanEl?.tag).toBe('markdown');
    expect(streamPlanEl?.content).toContain('接入流式卡与统一回复卡渲染');
    expect(streamPlanEl?.content).toContain('子话题验收回归');

    const withPlanIdle = JSON.parse(
      buildStreamingCard('sess_1', 'om_root_1', '', '测试任务', '', 'idle', 'codex', 'hidden', 'nonce1', undefined, false, false, 'zh', undefined, undefined, false, {
        ...baseUsage,
        taskProgress: sampleSettledProgress(),
      }),
    );
    const idlePlanEl = withPlanIdle.elements.find((e: any) => e.element_id === TASK_PROGRESS_STREAM_ELEMENT_ID);
    expect(idlePlanEl?.tag).toBe('collapsible_panel');
    expect(idlePlanEl?.expanded).toBe(false);
  });

  it('collapses idle Antigravity child reports into a receipt count', () => {
    const taskProgress: SessionTaskProgressSnapshot = {
      todos: null,
      children: [
        { kind: 'subagent', id: 'one', title: 'Overview', state: 'reported' },
        { kind: 'subagent', id: 'two', title: 'Comparison', state: 'reported' },
      ],
    };
    const card = JSON.parse(buildStreamingCard(
      'sess_1', 'om_root_1', '', '测试任务', '', 'idle', 'antigravity', 'hidden', 'nonce1',
      undefined, false, false, 'zh', undefined, undefined, false, { context: null, tokens: null, taskProgress },
    ));
    const panel = card.elements.find((element: any) => element.element_id === TASK_PROGRESS_STREAM_ELEMENT_ID);
    expect(panel).toMatchObject({ tag: 'collapsible_panel', expanded: false });
    expect(panel.header.title.content).toContain('2/2');
    expect(panel.elements[0].content).toContain('Comparison');
  });

  it('renders the Antigravity receipt count and status color in both card schemas', () => {
    const reportedOnly: SessionTaskProgressSnapshot = {
      todos: null,
      children: [
        { kind: 'subagent', id: 'one', title: 'Overview', state: 'reported' },
        { kind: 'subagent', id: 'two', title: 'Comparison', state: 'reported' },
      ],
    };

    // Card 2.0 unified reply card uses a neutral text_tag for settled receipts.
    const v2 = buildTaskProgressElements(reportedOnly, {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      collapsed: false,
      locale: 'zh',
      schemaVersion: '2.0',
    });
    const v2Markdown = v2.find((element) => element.tag === 'markdown') as { content: string };
    expect(v2Markdown.content.split('\n')[0]).toMatch(/<text_tag color='neutral'>[^<]*2\/2<\/text_tag>/);
    expect(v2Markdown.content).toContain("<font color='grey'>✓</font>");
    expect(v2Markdown.content).toContain('Overview');

    // Card 1.0 streaming card uses the v1-safe font-colored header.
    const v1 = buildTaskProgressElements(reportedOnly, {
      elementId: TASK_PROGRESS_STREAM_ELEMENT_ID,
      collapsed: false,
      locale: 'zh',
      schemaVersion: '1.0',
    });
    const v1Markdown = v1.find((element) => element.tag === 'markdown') as { content: string };
    expect(v1Markdown.content.split('\n')[0]).toMatch(/<font color='grey'>[^<]*2\/2<\/font>/);

    // English locale preserves the same receipt count and color.
    const en = buildTaskProgressElements(reportedOnly, {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      collapsed: false,
      locale: 'en',
      schemaVersion: '2.0',
    });
    const enMarkdown = en.find((element) => element.tag === 'markdown') as { content: string };
    expect(enMarkdown.content.split('\n')[0]).toMatch(/<text_tag color='neutral'>[^<]*2\/2<\/text_tag>/);

    // One receipt plus one still-running child: the tag stays blue and the
    // ratio counts only settled (reported) rows.
    const mixed: SessionTaskProgressSnapshot = {
      todos: null,
      children: [
        { kind: 'subagent', id: 'one', title: 'Overview', state: 'reported' },
        { kind: 'subagent', id: 'two', title: 'Comparison', state: 'running' },
      ],
    };
    const mixedElements = buildTaskProgressElements(mixed, {
      elementId: TASK_PROGRESS_STREAM_ELEMENT_ID,
      collapsed: false,
      locale: 'zh',
      schemaVersion: '1.0',
    });
    const mixedMarkdown = mixedElements.find((element) => element.tag === 'markdown') as { content: string };
    expect(mixedMarkdown.content.split('\n')[0]).toMatch(/<font color='blue'>[^<]*1\/2<\/font>/);
  });

  it('keeps child receipts neutral when every plan step is complete', () => {
    const taskProgress: SessionTaskProgressSnapshot = {
      todos: sampleSettledProgress().todos,
      children: [{ kind: 'subagent', id: 'one', title: 'Image generation', state: 'reported' }],
    };
    const expanded = buildTaskProgressElements(taskProgress, {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      collapsed: false,
      locale: 'zh',
      schemaVersion: '2.0',
    });
    const summary = (expanded[0]?.content as string).split('\n')[0];
    expect(summary).toMatch(/<text_tag color='neutral'>[^<]*4\/4[^<]*1\/1<\/text_tag>/);

    const card = JSON.parse(buildStreamingCard(
      'sess_1', 'om_root_1', '', '测试任务', '', 'idle', 'antigravity', 'hidden', 'nonce1',
      undefined, false, false, 'zh', undefined, undefined, false, { context: null, tokens: null, taskProgress },
    ));
    const panel = card.elements.find((element: any) => element.element_id === TASK_PROGRESS_STREAM_ELEMENT_ID);
    expect(panel).toMatchObject({ tag: 'collapsible_panel', expanded: false });
    expect(panel.header.title.content).toMatch(/4\/4.*1\/1/);
  });

  it('renders a failed spawn row as a red failure and keeps the collapsed header honest (#4987)', () => {
    const failedProgress: SessionTaskProgressSnapshot = {
      todos: null,
      children: [
        { kind: 'subagent', id: 'call_reject', title: '排查 PIA 构建 panic', state: 'failed' },
      ],
    };

    const expanded = buildTaskProgressElements(failedProgress, {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      collapsed: false,
      locale: 'zh',
      schemaVersion: '2.0',
    });
    const markdown = expanded.find((element) => element.tag === 'markdown') as { content: string };
    // Red failure tag + symbol + hint, and the title stays legible (not greyed).
    expect(markdown.content).toContain("子任务异常 · 1/1");
    expect(markdown.content).toContain("<font color='red'>✕</font>");
    expect(markdown.content).toContain('失败');
    expect(markdown.content).toContain('排查 PIA 构建 panic');
    expect(markdown.content).not.toContain("<font color='grey'>排查 PIA 构建 panic</font>");

    const collapsed = buildTaskProgressElements(failedProgress, {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      collapsed: true,
      locale: 'zh',
      schemaVersion: '2.0',
    });
    const panel = collapsed[0] as { tag: string; header: { title: { content: string } } };
    expect(panel.tag).toBe('collapsible_panel');
    // A collapsed failure must not masquerade as a green “已完成”.
    expect(panel.header.title.content).toContain('子任务异常');
    expect(panel.header.title.content).toContain('1/1');
    expect(panel.header.title.content).not.toContain('子任务已完成');
  });
});

function buildTodoSnapshot(items: TodoItem[]): SessionTaskProgressSnapshot {
  const done = items.filter((item) => item.status === 'completed').length;
  return {
    todos: {
      total: items.length,
      done,
      remaining: items.length - done,
      hasInProgress: items.some((item) => item.status === 'in_progress'),
      items,
    },
    children: [],
  };
}

/** Count visible step rows + folded counts from rendered task-progress body lines. */
function parseRenderedTodoAccounting(bodyLines: readonly string[]): {
  visibleRows: number;
  foldedSpans: Array<{ icon: '✓' | '○' | '✕'; count: number; line: string }>;
  accountedTotal: number;
} {
  let visibleRows = 0;
  const foldedSpans: Array<{ icon: '✓' | '○' | '✕'; count: number; line: string }> = [];
  for (const line of bodyLines) {
    const plain = line.replace(/<[^>]+>/g, '').trim();
    const zhFold = plain.match(/^(✓|○|✕)\s*(?:已完成前?|前序|另有)\s*(\d+)\s*步/);
    const enFold = plain.match(/^(✓|○|✕)\s*(?:Completed first\s+)?(\d+)\s+(?:completed|more|earlier)\s+steps?/i)
      ?? plain.match(/^(✓|○|✕)\s*Completed first\s+(\d+)\s+steps?/i);
    const match = zhFold ?? enFold;
    if (match) {
      foldedSpans.push({ icon: match[1] as '✓' | '○' | '✕', count: Number(match[2]), line });
    } else {
      visibleRows += 1;
    }
  }
  const accountedTotal = visibleRows + foldedSpans.reduce((sum, span) => sum + span.count, 0);
  return { visibleRows, foldedSpans, accountedTotal };
}

describe('long & out-of-order task list presentation and 30KB budget preservation', () => {
  it('folds out-of-order long plans while keeping early pending context, the running step, and honest folded counts on both Card 2.0 and Card 1.0', () => {
    const items: TodoItem[] = Array.from({ length: 14 }, (_, i) => ({
      status: i === 0 ? 'pending' : i < 11 ? 'completed' : i === 11 ? 'in_progress' : 'pending',
      text: `Step-${i + 1}`,
    }));
    const progress = buildTodoSnapshot(items);

    for (const locale of ['zh', 'en'] as const) {
      for (const schemaVersion of ['2.0', '1.0'] as const) {
        const elements = buildTaskProgressElements(progress, {
          elementId: schemaVersion === '2.0' ? TASK_PROGRESS_TURN_ELEMENT_ID : TASK_PROGRESS_STREAM_ELEMENT_ID,
          collapsed: false,
          locale,
          schemaVersion,
        });
        const md = elements.find((el) => el.tag === 'markdown') as { content: string };
        const bodyLines = md.content.split('\n').slice(1);
        const { visibleRows, foldedSpans, accountedTotal } = parseRenderedTodoAccounting(bodyLines);

        // Must fold long out-of-order list instead of dumping all 14 rows inline.
        expect(bodyLines.length).toBeLessThan(items.length);
        // Accounting must cover every single step exactly once.
        expect(accountedTotal).toBe(14);
        expect(visibleRows).toBeGreaterThan(0);

        // Early pending step and the active step past the window both remain visible.
        expect(md.content).toContain('Step-1');
        expect(md.content).toContain("<font color='blue'>●</font> **Step-12**");

        // Steps 9-11 are all completed -> folded with ✓ and count 3; Steps 13-14 are pending -> folded with ○ and count 2.
        expect(foldedSpans).toHaveLength(2);
        expect(foldedSpans[0]).toMatchObject({ icon: '✓', count: 3 });
        expect(foldedSpans[1]).toMatchObject({ icon: '○', count: 2 });
      }
    }
  });

  it('never marks a folded span as completed when it hides a pending or failed step, and surfaces a failed step outside the window', () => {
    // Pending step hidden inside gap before the running step -> gap must use ○, never ✓.
    const mixedGapItems: TodoItem[] = Array.from({ length: 14 }, (_, i) => ({
      status: i === 0 || i === 8 ? 'pending' : i < 11 ? 'completed' : i === 11 ? 'in_progress' : 'pending',
      text: `Task-${i + 1}`,
    }));
    const mixedMd = (buildTaskProgressElements(buildTodoSnapshot(mixedGapItems), {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      locale: 'zh',
    })[0] as { content: string }).content;
    const mixedParsed = parseRenderedTodoAccounting(mixedMd.split('\n').slice(1));
    expect(mixedParsed.accountedTotal).toBe(14);
    expect(mixedMd).toContain("<font color='blue'>●</font> **Task-12**");
    expect(mixedParsed.foldedSpans[0]).toMatchObject({ icon: '○', count: 3 });
    expect(mixedParsed.foldedSpans[1]).toMatchObject({ icon: '○', count: 2 });

    // A failed step before the running step is surfaced itself; any later failed
    // step left inside a folded tail must still mark that span with ✕, never ✓.
    const failedGapItems: TodoItem[] = Array.from({ length: 14 }, (_, i) => ({
      status: i === 0 || i === 9 || i === 13 ? 'pending' : i < 11 ? 'completed' : i === 11 ? 'in_progress' : 'pending',
      ...(i === 9 || i === 13 ? { failed: true as const } : {}),
      text: `FailGap-${i + 1}`,
    }));
    const failedGapMd = (buildTaskProgressElements(buildTodoSnapshot(failedGapItems), {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      locale: 'en',
    })[0] as { content: string }).content;
    const failedGapParsed = parseRenderedTodoAccounting(failedGapMd.split('\n').slice(1));
    expect(failedGapParsed.accountedTotal).toBe(14);
    expect(failedGapMd).toContain("<text_tag color='red'>");
    expect(failedGapMd).toContain("<font color='red'>✕</font> <font color='red'>FailGap-10</font>");
    expect(failedGapMd).toContain("<font color='blue'>●</font> **FailGap-12**");
    expect(failedGapParsed.foldedSpans[0]).toMatchObject({ icon: '✕', count: 2 });

    // Failed step past the window with no in_progress step -> failed step itself is surfaced directly.
    const surfacedFailureItems: TodoItem[] = Array.from({ length: 14 }, (_, i) => ({
      status: i === 0 ? 'pending' : i < 11 ? 'completed' : 'pending',
      ...(i === 11 ? { failed: true as const } : {}),
      text: `Broken-${i + 1}`,
    }));
    const surfacedFailureMd = (buildTaskProgressElements(buildTodoSnapshot(surfacedFailureItems), {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      locale: 'zh',
    })[0] as { content: string }).content;
    const surfacedParsed = parseRenderedTodoAccounting(surfacedFailureMd.split('\n').slice(1));
    expect(surfacedParsed.accountedTotal).toBe(14);
    expect(surfacedFailureMd).toContain("<font color='red'>✕</font> <font color='red'>Broken-12</font>");
    expect(surfacedParsed.foldedSpans[0]).toMatchObject({ icon: '✓', count: 3 });
    expect(surfacedParsed.foldedSpans[1]).toMatchObject({ icon: '○', count: 2 });
  });

  it('preserves stopped and turn-ended neutral status on folded long out-of-order plans without falsely reporting done or live', () => {
    const items: TodoItem[] = Array.from({ length: 14 }, (_, i) => ({
      status: i === 0 ? 'pending' : i < 11 ? 'completed' : i === 11 ? 'in_progress' : 'pending',
      text: `StoppedStep-${i + 1}`,
    }));
    const progress = buildTodoSnapshot(items);

    for (const phase of ['cancelled', 'completed'] as const) {
      for (const locale of ['zh', 'en'] as const) {
        const card = JSON.parse(buildTurnReplyCard(makeTurnRecord({ phase }), {
          showProcess: true, showToolResults: false, canStop: false, taskProgress: progress, locale,
        }));
        const plan = card.body.elements.find((e: any) => e.element_id === TASK_PROGRESS_TURN_ELEMENT_ID);
        expect(plan?.tag).toBe('markdown');
        const [header, ...bodyLines] = (plan.content as string).split('\n');
        expect(header).toContain("<text_tag color='neutral'>");
        expect(header).not.toContain("color='blue'");
        expect(header).not.toContain("color='green'");
        expect(header).toContain('10/14');
        const parsed = parseRenderedTodoAccounting(bodyLines);
        expect(parsed.accountedTotal).toBe(14);
        expect(bodyLines.length).toBeLessThan(14);
        expect(plan.content).toContain('StoppedStep-12');
        expect(parsed.foldedSpans[1]).toMatchObject({ icon: '○', count: 2 });
      }
    }
  });

  it('keeps task progress visible when the collapsed activity panel exceeds 30KB and patches the card when switching active steps under the same status text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'turn-reply-long-plan-'));
    try {
      const store = new TurnReplyCardStore(dir);
      const key = { larkAppId: 'cli_test', sessionId: 'sess_long', turnId: 'om_turn_long' };
      await store.prepare(key, { mode: 'unified', chatId: 'oc_chat_1', rootId: 'om_root_1' });

      const makePlan = (activeIdx: number) => buildTodoSnapshot(
        Array.from({ length: 14 }, (_, i) => ({
          status: i === 0 ? 'pending' : i < activeIdx ? 'completed' : i === activeIdx ? 'in_progress' : 'pending',
          text: `LongStep-${i + 1}：执行模块验证与回归检查`,
        })),
      );
      const tools = Array.from({ length: 40 }, (_, i) => ({
        id: `tool_${i}`,
        name: 'Bash',
        subject: `check-${i}`,
        completed: true,
        result: `result-${i}: ` + 'x'.repeat(750),
      }));

      let currentPlan = makePlan(11); // LongStep-12 active
      const sentCards: string[] = [];
      const io = {
        beforeEffect: () => {},
        send: async (body: string) => { sentCards.push(body); return 'om_card_long'; },
        patch: async (_id: string, body: string) => { sentCards.push(body); },
        isWithdrawn: () => false,
        render: (rec: TurnReplyCardRecord) => buildTurnReplyCard(rec, {
          showProcess: true,
          showToolResults: true,
          canStop: true,
          taskProgress: currentPlan,
          locale: 'zh',
        }),
      };

      await store.update(key, { kind: 'start' }, io);
      await store.update(key, { kind: 'tools', tools }, io);
      const afterStep12 = sentCards.at(-1)!;
      expect(turnReplyCardRequestBytes(afterStep12, 'oc_chat_1')).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
      const card12 = JSON.parse(afterStep12);
      const plan12 = card12.body.elements.find((e: any) => e.element_id === TASK_PROGRESS_TURN_ELEMENT_ID);
      expect(plan12?.content).toContain("<font color='blue'>●</font> **LongStep-12");
      expect(card12.body.elements.some((e: any) => e.element_id === 'botmux_turn_process')).toBe(true);

      // Switch from Step 12 to Step 13 under the exact same status line and tool list.
      currentPlan = makePlan(12); // LongStep-13 active
      const step13Result = await store.update(key, { kind: 'tools', tools }, io);
      expect(step13Result.delivery?.action).toBe('patched');
      const afterStep13 = sentCards.at(-1)!;
      expect(turnReplyCardRequestBytes(afterStep13, 'oc_chat_1')).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
      const card13 = JSON.parse(afterStep13);
      const plan13 = card13.body.elements.find((e: any) => e.element_id === TASK_PROGRESS_TURN_ELEMENT_ID);
      expect(plan13?.content).toContain("<font color='blue'>●</font> **LongStep-13");

      // Codex long summary (34 steps + 40 tools) also stays visible within 30KB.
      const codexPlan = buildTodoSnapshot(
        Array.from({ length: 34 }, (_, i) => ({
          status: i === 0 ? 'pending' : i < 11 ? 'completed' : i === 11 ? 'in_progress' : 'pending',
          text: `CodexStep-${i + 1}：执行长链路检查`,
        })),
      );
      const codexRaw = buildTurnReplyCard(makeTurnRecord({ tools }), {
        showProcess: true,
        showToolResults: true,
        canStop: true,
        codexSummary: true,
        taskProgress: codexPlan,
        locale: 'zh',
      });
      expect(turnReplyCardRequestBytes(codexRaw, 'oc_chat_1')).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
      const codexCard = JSON.parse(codexRaw);
      const codexVisible = codexCard.body.elements.find((e: any) => e.element_id === TASK_PROGRESS_TURN_ELEMENT_ID);
      expect(codexVisible).toBeTruthy();
      expect(JSON.stringify(codexVisible)).toContain('CodexStep-12');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('degrades to a compact task-progress view on tight ~29KB cards instead of dropping via an oversized panel, and still drops cleanly when no space remains', () => {
    const outOfOrderPlan = buildTodoSnapshot(
      Array.from({ length: 14 }, (_, i) => ({
        status: i === 0 ? 'pending' : i < 11 ? 'completed' : i === 11 ? 'in_progress' : 'pending',
        text: `CompactStep-${i + 1}：执行核心模块验证与回归测试项`,
      })),
    );
    const inOrderPlan = buildTodoSnapshot(
      Array.from({ length: 14 }, (_, i) => ({
        status: i < 11 ? 'completed' : i === 11 ? 'in_progress' : 'pending',
        text: `OrderedStep-${i + 1}：执行核心模块验证与回归测试项`,
      })),
    );

    const tightText = '正文内容。'.repeat(1870);
    const tightFinal = JSON.stringify(createReplyCard([{ tag: 'markdown', content: tightText }]));
    const tightOutOfOrderRaw = buildTurnReplyCard(
      makeTurnRecord({ phase: 'completed', finalCard: tightFinal, finalText: tightText }),
      { showProcess: false, showToolResults: false, canStop: false, taskProgress: outOfOrderPlan, locale: 'zh' },
    );
    expect(turnReplyCardRequestBytes(tightOutOfOrderRaw, 'oc_chat_1')).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    const tightOutOfOrderPlanEl = JSON.parse(tightOutOfOrderRaw).body.elements.find(
      (e: any) => e.element_id === TASK_PROGRESS_TURN_ELEMENT_ID,
    );
    expect(tightOutOfOrderPlanEl?.tag).toBe('markdown');
    const [tightHeader, ...tightLines] = (tightOutOfOrderPlanEl.content as string).split('\n');
    expect(tightHeader).toContain("<text_tag color='neutral'>");
    expect(tightHeader).toContain('10/14');
    expect(tightOutOfOrderPlanEl.content).toContain('CompactStep-12');
    const tightParsed = parseRenderedTodoAccounting(tightLines);
    expect(tightParsed.accountedTotal).toBe(14);
    // Step 1 is pending, so the leading folded span must be ○ (never ✓).
    expect(tightParsed.foldedSpans[0]).toMatchObject({ icon: '○', count: 11 });
    expect(tightParsed.foldedSpans[1]).toMatchObject({ icon: '○', count: 2 });

    // When all 11 earlier steps truly completed and space only fits compact mode (~500B spare),
    // compact fallback uses ✓ for the leading completed span.
    const compactOnlyText = '正文内容。'.repeat(1905);
    const compactOnlyFinal = JSON.stringify(createReplyCard([{ tag: 'markdown', content: compactOnlyText }]));
    const tightInOrderRaw = buildTurnReplyCard(
      makeTurnRecord({ phase: 'completed', finalCard: compactOnlyFinal, finalText: compactOnlyText }),
      { showProcess: false, showToolResults: false, canStop: false, taskProgress: inOrderPlan, locale: 'zh' },
    );
    expect(turnReplyCardRequestBytes(tightInOrderRaw, 'oc_chat_1')).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    const tightInOrderPlanEl = JSON.parse(tightInOrderRaw).body.elements.find(
      (e: any) => e.element_id === TASK_PROGRESS_TURN_ELEMENT_ID,
    );
    const tightInOrderParsed = parseRenderedTodoAccounting((tightInOrderPlanEl.content as string).split('\n').slice(1));
    expect(tightInOrderParsed.accountedTotal).toBe(14);
    expect(tightInOrderParsed.foldedSpans[0]).toMatchObject({ icon: '✓', count: 11 });
    expect(tightInOrderPlanEl.content).toContain('OrderedStep-12');

    // Compact mode also bounds many subtasks while surfacing failed & running children first.
    const compactChildrenProgress: SessionTaskProgressSnapshot = {
      todos: outOfOrderPlan.todos,
      children: [
        { kind: 'subagent', id: 'c1', title: '子任务已完成1', state: 'done' },
        { kind: 'subagent', id: 'c2', title: '子任务失败项', state: 'failed' },
        { kind: 'subagent', id: 'c3', title: '子任务已完成2', state: 'done' },
        { kind: 'subagent', id: 'c4', title: '子任务运行中', state: 'running' },
        { kind: 'subagent', id: 'c5', title: '子任务已回报', state: 'reported' },
      ],
    };
    const compactChildrenEl = buildTaskProgressElements(compactChildrenProgress, {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      compact: true,
      locale: 'zh',
    })[0] as { content: string };
    expect(compactChildrenEl.content).toContain('子任务失败项');
    expect(compactChildrenEl.content).toContain('子任务运行中');
    expect(compactChildrenEl.content).toContain('另有 3 个已结束子任务');
    expect(compactChildrenEl.content).not.toContain('子任务已完成1');

    // History & quote extractors still strip the folded/compact task-progress block completely.
    expect(JSON.stringify(projectGroupContextCard(tightOutOfOrderRaw, { botmuxSender: true })) ?? '')
      .not.toContain('CompactStep-12');
    expect(extractInteractiveCardReplyText(JSON.parse(tightOutOfOrderRaw)) ?? '')
      .not.toContain('CompactStep-12');

    // Streaming Card (Card 1.0) keeps the active step in the compact summary and
    // retains the complete out-of-order plan in the collapsed details panel.
    const streamRaw = buildStreamingCard('sess_1', 'om_root_1', '', '长任务', '', 'working', 'claude-code', 'hidden',
      'nonce1', undefined, false, false, 'zh', undefined, undefined, false,
      { context: null, tokens: null, taskProgress: outOfOrderPlan });
    const streamElements = JSON.parse(streamRaw).elements;
    const streamPlanEl = streamElements.find((e: any) => e.element_id === TASK_PROGRESS_STREAM_ELEMENT_ID);
    expect(streamPlanEl?.tag).toBe('div');
    expect(streamPlanEl.text.content).toContain('CompactStep-12');
    const streamDetailEl = streamElements.find((e: any) => e.element_id === `${TASK_PROGRESS_STREAM_ELEMENT_ID}_details`);
    expect(streamDetailEl?.tag).toBe('collapsible_panel');
    const streamLines = (streamDetailEl.elements[0].content as string).split('\n');
    expect(streamLines.length).toBe(14);
    expect(streamLines.join('\n')).toContain('CompactStep-1');
    expect(streamLines.join('\n')).toContain('CompactStep-12');
    expect(parseRenderedTodoAccounting(streamLines).accountedTotal).toBe(14);

    // Ultra-full final card with <150 bytes remaining drops task progress cleanly rather than overflowing.
    const ultraText = '正文内容。'.repeat(1920);
    const ultraFinal = JSON.stringify(createReplyCard([{ tag: 'markdown', content: ultraText }]));
    const ultraBaseRaw = buildTurnReplyCard(
      makeTurnRecord({ phase: 'completed', finalCard: ultraFinal, finalText: ultraText }),
      { showProcess: false, showToolResults: false, canStop: false, locale: 'zh' },
    );
    expect(turnReplyCardRequestBytes(ultraBaseRaw, 'oc_chat_1')).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    const ultraRaw = buildTurnReplyCard(
      makeTurnRecord({ phase: 'completed', finalCard: ultraFinal, finalText: ultraText }),
      { showProcess: false, showToolResults: false, canStop: false, taskProgress: outOfOrderPlan, locale: 'zh' },
    );
    expect(turnReplyCardRequestBytes(ultraRaw, 'oc_chat_1')).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    expect(JSON.parse(ultraRaw).body.elements.some((e: any) => e.element_id === TASK_PROGRESS_TURN_ELEMENT_ID)).toBe(false);
  });

  it('guarantees active-step visibility, exact step accounting, and honest completion icons across every status combination of 1..9 steps', () => {
    const statuses: Array<TodoItem['status']> = ['pending', 'in_progress', 'completed'];
    // Exhaustive over lengths 1..7 and 9 (crossing the 8-step window boundary; 22,962 plans total).
    for (const len of [1, 2, 3, 4, 5, 6, 7, 9]) {
      const totalCombos = 3 ** len;
      for (let mask = 0; mask < totalCombos; mask++) {
        const items: TodoItem[] = [];
        let m = mask;
        let firstActive = -1;
        for (let i = 0; i < len; i++) {
          const status = statuses[m % 3]!;
          m = Math.floor(m / 3);
          if (status === 'in_progress' && firstActive === -1) firstActive = i;
          items.push({ status, text: `S${i + 1}` });
        }
        const md = (buildTaskProgressElements(buildTodoSnapshot(items), {
          elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
          locale: 'zh',
        })[0] as { content: string }).content;
        const bodyLines = md.split('\n').slice(1);
        const parsed = parseRenderedTodoAccounting(bodyLines);
        expect(parsed.accountedTotal).toBe(len);
        if (firstActive >= 0) {
          expect(md).toContain(`**S${firstActive + 1}**`);
        }
        // Any ✓ folded span must only appear when at least `count` items are actually completed.
        const totalCompleted = items.filter((it) => it.status === 'completed').length;
        const doneFolded = parsed.foldedSpans.filter((s) => s.icon === '✓').reduce((sum, s) => sum + s.count, 0);
        expect(doneFolded).toBeLessThanOrEqual(totalCompleted);
      }
    }
  });

  it('keeps next-step and recap chrome when compact plan needs the remaining card budget', () => {
    const plan = buildTodoSnapshot(
      Array.from({ length: 14 }, (_, i) => ({
        status: i === 0 ? 'pending' : i < 11 ? 'completed' : i === 11 ? 'in_progress' : 'pending',
        text: `ChromeStep-${i + 1}`,
      })),
    );
    const finalText = '正文内容。'.repeat(1859);
    const finalCard = JSON.stringify(createReplyCard([{ tag: 'markdown', content: finalText }]));
    const raw = buildTurnReplyCard(
      makeTurnRecord({
        phase: 'completed',
        progress: [],
        finalCard,
        finalText,
        nextStep: { text: '下一步', payload: 'next', sig: 'sig' },
        recap: { markdown: '本轮回顾内容' },
      }),
      { showProcess: false, showToolResults: false, canStop: false, taskProgress: plan, locale: 'zh' },
    );

    expect(turnReplyCardRequestBytes(raw, 'oc_chat_1')).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    const card = JSON.parse(raw);
    expect(card.body.elements.some((e: any) => e.element_id === 'botmux_next_step')).toBe(true);
    expect(card.body.elements.some((e: any) => e.element_id === 'botmux_turn_recap')).toBe(true);
  });

  it('closes an inline code span clipped by compact rendering so it cannot swallow the next row', () => {
    const plan = buildTodoSnapshot([
      ...Array.from({ length: 11 }, (_, i) => ({ status: 'completed' as const, text: `done-${i + 1}` })),
      { status: 'in_progress' as const, text: `\`${'a'.repeat(100)}\`` },
      { status: 'pending' as const, failed: true as const, text: 'FAIL_ROW `x` END' },
      { status: 'pending' as const, text: 'tail' },
    ]);
    const md = (buildTaskProgressElements(plan, {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      compact: true,
      locale: 'en',
    })[0] as { content: string }).content;
    const body = md.split('\n').slice(1).join('\n');
    const inline = new MarkdownIt().parse(body, {}).find(token => token.type === 'inline');
    const codeSpans = inline?.children?.filter(token => token.type === 'code_inline') ?? [];

    expect(codeSpans.length).toBeGreaterThan(0);
    expect(codeSpans.every(token => !token.content.includes('FAIL_ROW'))).toBe(true);
    expect(codeSpans.some(token => token.content.includes('FAIL_ROW'))).toBe(false);
  });

  it.each([false, true])('preserves Windows paths inside code spans in normal and compact rendering (compact=%s)', (compact) => {
    for (const delimiter of ['`', '``']) {
      const plan = buildTodoSnapshot(Array.from({ length: 14 }, (_, i) => ({
        status: i === 0 ? 'pending' : i < 11 ? 'completed' : i === 11 ? 'in_progress' : 'pending',
        ...(i === 12 ? { failed: true as const } : {}),
        text: i === 11 ? `${delimiter}C:\\${delimiter}`
          : i === 12 ? 'FAIL_ROW `x` END'
            : `PathStep-${i + 1}`,
      })));
      const md = (buildTaskProgressElements(plan, {
        elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
        locale: 'en',
        ...(compact ? { compact: true } : {}),
      })[0] as { content: string }).content;
      const body = md.split('\n').slice(1).join('\n');
      const inline = new MarkdownIt().parse(body, {}).find(token => token.type === 'inline');
      const codeSpans = inline?.children?.filter(token => token.type === 'code_inline') ?? [];

      expect(codeSpans.some(token => token.content === 'C:\\')).toBe(true);
      expect(codeSpans.every(token => !token.content.includes('FAIL_ROW'))).toBe(true);
    }
  });

  it.each([false, true])('keeps mixed backtick runs intact without truncation (compact=%s)', (compact) => {
    const mixedCode = '``a`b`';
    const plan = buildTodoSnapshot(Array.from({ length: 14 }, (_, i) => ({
      status: i === 0 ? 'pending' : i < 11 ? 'completed' : i === 11 ? 'in_progress' : 'pending',
      ...(i === 12 ? { failed: true as const } : {}),
      text: i === 11 ? mixedCode : i === 12 ? 'FAIL_ROW `x` END' : `MixedStep-${i + 1}`,
    })));
    const md = (buildTaskProgressElements(plan, {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      locale: 'en',
      ...(compact ? { compact: true } : {}),
    })[0] as { content: string }).content;
    const body = md.split('\n').slice(1).join('\n');
    const inline = new MarkdownIt().parse(body, {}).find(token => token.type === 'inline');
    const codeSpans = inline?.children?.filter(token => token.type === 'code_inline') ?? [];

    expect(codeSpans.map(token => token.content).sort()).toEqual(['b', 'x']);
    expect(codeSpans.every(token => !token.content.includes('FAIL_ROW'))).toBe(true);
  });

  it('reserves a compact child slot for a running child even when two failed children exist', () => {
    const progress: SessionTaskProgressSnapshot = {
      todos: buildTodoSnapshot([]).todos,
      children: [
        { kind: 'subagent', id: 'c1', title: '失败子任务一', state: 'failed' },
        { kind: 'subagent', id: 'c2', title: '失败子任务二', state: 'failed' },
        { kind: 'subagent', id: 'c3', title: '运行中子任务', state: 'running' },
      ],
    };
    const md = (buildTaskProgressElements(progress, {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      compact: true,
      locale: 'zh',
    })[0] as { content: string }).content;

    expect(md).toContain('失败子任务一');
    expect(md).toContain('运行中子任务');
    expect(md).toContain('另有 1 个子任务（含异常）');
    expect(md).not.toContain('失败子任务二');
  });

  it('bounds compact child titles in both short and selected-child layouts', () => {
    const longTitle = '超长子任务标题'.repeat(30);
    const shortChildren: SessionTaskProgressSnapshot = {
      todos: buildTodoSnapshot([]).todos,
      children: [{ kind: 'subagent', id: 'c1', title: longTitle, state: 'running' }],
    };
    const selectedChildren: SessionTaskProgressSnapshot = {
      todos: buildTodoSnapshot([]).todos,
      children: [
        { kind: 'subagent', id: 'c1', title: '已完成', state: 'done' },
        { kind: 'subagent', id: 'c2', title: longTitle, state: 'failed' },
        { kind: 'subagent', id: 'c3', title: '运行中', state: 'running' },
      ],
    };

    for (const progress of [shortChildren, selectedChildren]) {
      const md = (buildTaskProgressElements(progress, {
        elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
        compact: true,
        locale: 'zh',
      })[0] as { content: string }).content;
      expect(md).not.toContain(longTitle);
      expect(Array.from(md).length).toBeLessThan(1_200);
    }
  });

  it('keeps the compact plan when long child titles are bounded near the card byte limit', () => {
    const plan = buildTodoSnapshot(
      Array.from({ length: 14 }, (_, i) => ({
        status: i === 0 ? 'pending' : i < 11 ? 'completed' : i === 11 ? 'in_progress' : 'pending',
        text: `ChildBudgetStep-${i + 1}`,
      })),
    );
    plan.children = [
      { kind: 'subagent', id: 'c1', title: '长标题'.repeat(70), state: 'failed' },
      { kind: 'subagent', id: 'c2', title: '运行中子任务', state: 'running' },
      { kind: 'subagent', id: 'c3', title: '已完成子任务', state: 'done' },
    ];
    const finalText = '正文内容。'.repeat(1859);
    const finalCard = JSON.stringify(createReplyCard([{ tag: 'markdown', content: finalText }]));
    const raw = buildTurnReplyCard(
      makeTurnRecord({ phase: 'completed', finalCard, finalText }),
      { showProcess: false, showToolResults: false, canStop: false, taskProgress: plan, locale: 'zh' },
    );

    expect(turnReplyCardRequestBytes(raw, 'oc_chat_1')).toBeLessThanOrEqual(TURN_REPLY_CARD_MAX_BYTES);
    const card = JSON.parse(raw);
    expect(card.body.elements.some((e: any) => e.element_id === TASK_PROGRESS_TURN_ELEMENT_ID)).toBe(true);
    expect(JSON.stringify(card)).not.toContain('长标题'.repeat(70));
  });
});

describe('task progress URL sanitization and inline Markdown / <at> hardening', () => {
  const decodeHtmlEntities = (text: string) => text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

  it('sanitizeChildLinkUrl allows only http(s) URLs and percent-encodes Markdown/tag delimiters', () => {
    expect(sanitizeChildLinkUrl('https://applink.feishu.cn/client/thread/open?open_chat_id=oc_1&open_thread_id=omt_1'))
      .toBe('https://applink.feishu.cn/client/thread/open?open_chat_id=oc_1&open_thread_id=omt_1');
    expect(sanitizeChildLinkUrl('  HTTP://EXAMPLE.COM/path?a=1  '))
      .toBe('http://example.com/path?a=1');
    expect(sanitizeChildLinkUrl('https://en.wikipedia.org/wiki/Markdown_(markup)'))
      .toBe('https://en.wikipedia.org/wiki/Markdown_%28markup%29');
    expect(sanitizeChildLinkUrl('https://example.com/path with space?q=a\\'))
      .toBe('https://example.com/path%20with%20space?q=a%5C');

    const injected = sanitizeChildLinkUrl("https://example.com/x)<at id=all>hi</at>[evil](https://evil.test)<font color='red'>boom</font>");
    expect(injected).toBeDefined();
    expect(injected).not.toMatch(/[()<>\\\s]/);
    expect(containsLarkAtTag(injected!)).toBe(false);

    for (const unsafe of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'java\nscript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'vbscript:msgbox(1)',
      'feishu://open',
      '//example.com/scheme-relative',
      '/relative/path',
      'not a url',
      '',
      '   ',
    ]) {
      expect(sanitizeChildLinkUrl(unsafe)).toBeUndefined();
    }
  });

  it('degrades unsafe child.url schemes to plain escaped text and prevents ) breakout injection', () => {
    const unsafeProgress: SessionTaskProgressSnapshot = {
      todos: null,
      children: [
        {
          kind: 'subtopic',
          id: 'c_js',
          title: '危险脚本链接',
          state: 'running',
          url: 'javascript:alert(1)',
        },
        {
          kind: 'subtopic',
          id: 'c_data',
          title: '危险 Data 链接',
          state: 'done',
          url: 'data:text/html,<script>alert(1)</script>',
        },
        {
          kind: 'subtopic',
          id: 'c_file',
          title: '危险本地文件',
          state: 'failed',
          url: 'file:///etc/passwd',
        },
        {
          kind: 'subtopic',
          id: 'c_inject',
          title: '尝试括号逃逸',
          state: 'running',
          url: "https://example.com/x)<at id=all>所有人</at>[伪造链接](https://evil.example)<font color='red'>注入</font>",
        },
        {
          kind: 'subtopic',
          id: 'c_wiki',
          title: '正常含括号文档\\',
          state: 'running',
          url: 'https://en.wikipedia.org/wiki/Markdown_(markup)',
        },
      ],
    };

    const md = (buildTaskProgressElements(unsafeProgress, {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      locale: 'zh',
    })[0] as { content: string }).content;

    // Unsafe schemes are completely omitted and rendered as plain text (no link syntax).
    expect(md).not.toContain('javascript:');
    expect(md).not.toContain('data:text/html');
    expect(md).not.toContain('file:///etc/passwd');
    expect(md).toContain('危险脚本链接');
    expect(md).toContain("<font color='grey'>危险 Data 链接</font>");
    expect(md).toContain('危险本地文件');
    expect(md).not.toContain("<font color='grey'>危险本地文件</font>");

    // Injection payload in https URL cannot break out of `[label](url)` or emit raw `<at>` / `<font>`.
    expect(containsLarkAtTag(md)).toBe(false);
    expect(containsLarkAtTag(decodeHtmlEntities(md))).toBe(false);
    expect(md).not.toContain("<font color='red'>注入</font>");

    // Parse body with MarkdownIt: only the 2 safe http(s) children produce links (no forged link).
    const body = md.split('\n').slice(1).join('\n');
    const parsed = new MarkdownIt({ html: true }).parse(body, {});
    const inlineChildren = parsed.filter(t => t.type === 'inline').flatMap(t => t.children ?? []);
    const linkOpens = inlineChildren.filter(t => t.type === 'link_open');
    expect(linkOpens).toHaveLength(2);
    const injectedHref = linkOpens[0]!.attrGet('href') ?? '';
    expect(injectedHref).toContain('https://example.com/x%29%3Cat%20id=all%3E');
    expect(injectedHref).toContain('%28https://evil.example%29');
    expect(injectedHref).not.toMatch(/[()<>\\\s]/);
    expect(linkOpens[1]!.attrGet('href')).toBe('https://en.wikipedia.org/wiki/Markdown_%28markup%29');
    expect(new MarkdownIt({ html: true }).renderInline(body)).toContain(
      '<a href="https://en.wikipedia.org/wiki/Markdown_%28markup%29">正常含括号文档\\</a>',
    );
  });

  it('neutralizes paired, unclosed, self-closing, and newline-split <at> tags against lark_md second-pass decoding', () => {
    const progress: SessionTaskProgressSnapshot = {
      todos: buildTodoSnapshot([
        { status: 'completed', text: '成对 <at id="all">所有人</at> 保留正文' },
        { status: 'in_progress', text: '未闭合 <at id=all> 与自闭合 <at id=all/> 和 <at/> 及 <AT\nid=all>' },
        { status: 'pending', text: '普通标签 <atlas> 不误伤' },
      ]).todos,
      children: [
        {
          kind: 'subagent',
          id: 'c_at',
          title: '子标题 <at id=all>',
          assignee: '<at id="ou_1">Alice</at>',
          state: 'running',
        },
      ],
    };

    const md = (buildTaskProgressElements(progress, {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      locale: 'zh',
    })[0] as { content: string }).content;

    // Neither raw markdown nor HTML-entity-decoded output may contain a native `<at>` tag.
    expect(containsLarkAtTag(md)).toBe(false);
    expect(containsLarkAtTag(decodeHtmlEntities(md))).toBe(false);
    expect(decodeHtmlEntities(md)).not.toMatch(/<\/?at(?:\s|>|\/)/i);
    // Inner text is preserved literally without replacing with `[mention]`.
    expect(md).toContain('所有人');
    expect(md).toContain('保留正文');
    expect(md).toContain('Alice');
    expect(md).not.toContain('[mention]');
    // Non-at tag keeps standard HTML entity escaping.
    expect(md).toContain('&lt;atlas&gt;');
  });

  it('prevents odd isolated backticks on non-truncated lines from swallowing subsequent rows', () => {
    const plan = buildTodoSnapshot([
      { status: 'completed', text: 'check `unclosed single backtick' },
      { status: 'in_progress', text: 'run `cmd` and stray `odd backtick' },
      { status: 'pending', failed: true, text: 'NEXT_ROW `ok` END' },
      { status: 'pending', text: '``a`b`' },
      { status: 'pending', text: 'AFTER_MIXED ``two`` END' },
    ]);

    const md = (buildTaskProgressElements(plan, {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      locale: 'en',
    })[0] as { content: string }).content;
    const body = md.split('\n').slice(1).join('\n');
    const inline = new MarkdownIt({ html: true }).parse(body, {}).find(token => token.type === 'inline');
    const codeSpans = inline?.children?.filter(token => token.type === 'code_inline') ?? [];

    expect(codeSpans.map(token => token.content)).toEqual(['cmd', 'ok', 'b', 'two']);
    expect(codeSpans.every(token => !token.content.includes('NEXT_ROW'))).toBe(true);
    expect(codeSpans.every(token => !token.content.includes('AFTER_MIXED'))).toBe(true);
  });

  it('escapes * and trailing backslashes in in_progress bold titles without breaking **...** boundaries or code spans', () => {
    const cases: Array<{ input: string; expectedStrong: string; expectedCode?: string }> = [
      { input: 'match *.ts files', expectedStrong: 'match *.ts files' },
      { input: 'check a*b*c glob', expectedStrong: 'check a*b*c glob' },
      { input: 'run **bold** step', expectedStrong: 'run **bold** step' },
      { input: 'keep \\* literal', expectedStrong: 'keep \\* literal' },
      { input: 'fix path C:\\', expectedStrong: 'fix path C:\\' },
      { input: 'fix path C:\\\\', expectedStrong: 'fix path C:\\\\' },
      { input: 'glob *.ts\\', expectedStrong: 'glob *.ts\\' },
      { input: 'run `a * b` on C:\\', expectedStrong: 'run a * b on C:\\', expectedCode: 'a * b' },
    ];

    const mdParser = new MarkdownIt({ html: true });
    for (const { input, expectedStrong, expectedCode } of cases) {
      const plan = buildTodoSnapshot([
        { status: 'in_progress', text: input },
        { status: 'pending', text: 'FOLLOW_UP_ROW' },
      ]);
      const md = (buildTaskProgressElements(plan, {
        elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
        locale: 'en',
      })[0] as { content: string }).content;
      const body = md.split('\n').slice(1).join('\n');
      const inline = mdParser.parse(body, {}).find(token => token.type === 'inline');
      const children = inline?.children ?? [];

      const strongOpens = children.filter(t => t.type === 'strong_open');
      const strongCloses = children.filter(t => t.type === 'strong_close');
      const emOpens = children.filter(t => t.type === 'em_open');
      expect(strongOpens).toHaveLength(1);
      expect(strongCloses).toHaveLength(1);
      expect(emOpens).toHaveLength(0);

      const startIdx = children.indexOf(strongOpens[0]!);
      const endIdx = children.indexOf(strongCloses[0]!);
      const strongTokens = children.slice(startIdx + 1, endIdx);
      const strongText = strongTokens
        .filter(t => t.type === 'text' || t.type === 'code_inline')
        .map(t => t.content)
        .join('');
      expect(strongText).toBe(expectedStrong);
      expect(strongText).not.toContain('FOLLOW_UP_ROW');

      if (expectedCode !== undefined) {
        const codes = strongTokens.filter(t => t.type === 'code_inline').map(t => t.content);
        expect(codes).toEqual([expectedCode]);
      }

      // Subsequent pending row renders cleanly outside the bold span.
      const afterStrongText = children.slice(endIdx + 1).map(t => t.content).join('');
      expect(afterStrongText).toContain('FOLLOW_UP_ROW');
    }
  });

  it('renders SuperAgent child tickets with clickable links, status symbols, and safe URL filtering', () => {
    const progress: SessionTaskProgressSnapshot = {
      todos: null,
      children: [
        {
          kind: 'superagent',
          id: 'T-12',
          title: '#T-12 Ship status card support',
          assignee: 'Worker Alpha',
          state: 'running',
          todos: { done: 2, total: 4 },
          url: 'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_1&open_thread_id=omt_12',
        },
        {
          kind: 'superagent',
          id: 'T-11',
          title: '#T-11 Wait for confirmation',
          assignee: 'Worker Beta',
          state: 'waiting',
          url: 'javascript:alert(1)',
        },
        {
          kind: 'superagent',
          id: 'T-10',
          title: '#T-10 Completed ticket',
          state: 'done',
          url: 'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_1&open_thread_id=omt_10',
        },
      ],
    };

    const elements = buildTaskProgressElements(progress, {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      collapsed: false,
      locale: 'zh',
    });
    expect(elements).toHaveLength(1);
    const md = (elements[0] as { content: string }).content;
    expect(md).toContain('1/3');
    expect(md).toContain('[#T-12 Ship status card support](https://applink.feishu.cn/client/thread/open?open_chat_id=oc_1&open_thread_id=omt_12)');
    expect(md).toContain('Worker Alpha · 2/4');
    // Unsafe non-http(s) URL must be stripped and rendered as plain inline text
    expect(md).not.toContain('javascript:alert(1)');
    expect(md).toContain('#T-11 Wait for confirmation');
    expect(md).toContain('[#T-10 Completed ticket](https://applink.feishu.cn/client/thread/open?open_chat_id=oc_1&open_thread_id=omt_10)');

    // Settled SuperAgent-only progress collapses cleanly into a single grey panel.
    const settledElements = buildTaskProgressElements({
      todos: null,
      children: [progress.children[2]!],
    }, {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      collapsed: true,
      locale: 'zh',
    });
    expect(settledElements[0]).toMatchObject({
      tag: 'collapsible_panel',
      expanded: false,
    });
  });
});

describe('unified reply card chrome order with task progress', () => {
  it('keeps the task plan ahead of recap/next step and the activity panel last', () => {
    const card = JSON.parse(buildTurnReplyCard(makeTurnRecord({
      phase: 'completed',
      tools: [{ id: 't1', name: 'Bash', subject: 'ls', completed: true }],
      activity: [{ kind: 'tool', id: 't1' }],
      nextStep: { text: 'CI 绿了就合', payload: '[1,"cli_app","CI 绿了就合"]', sig: 'sig_x' },
      recap: { markdown: '## 本轮回顾\n- 完成' },
    }), {
      showProcess: true, showToolResults: false, canStop: false,
      taskProgress: sampleSettledProgress(), locale: 'zh',
    }));
    const ids = card.body.elements.map((element: any) => element.element_id ?? element.tag);
    const plan = ids.findIndex((id: string) => typeof id === 'string'
      && id.startsWith(TASK_PROGRESS_TURN_ELEMENT_ID));
    const recap = ids.indexOf(TURN_RECAP_ELEMENT_ID);
    const next = ids.indexOf(NEXT_STEP_ELEMENT_ID);
    const process = ids.indexOf('botmux_turn_process');
    expect(plan).toBeGreaterThanOrEqual(0);
    expect(plan).toBeLessThan(recap);
    expect(recap).toBeLessThan(next);
    expect(next).toBeLessThan(process);
  });
});

describe('keepPublishedTaskProgress with the recap/next-step reorder', () => {
  const renderOpts = { showProcess: true, showToolResults: false, canStop: false, locale: 'zh' as const };
  const planElement = { tag: 'markdown', element_id: TASK_PROGRESS_TURN_ELEMENT_ID, content: '✓ 任务进度（2/2）' };
  const processElement = { tag: 'collapsible_panel', element_id: 'botmux_turn_process', expanded: false, elements: [] };
  const nextElement = { tag: 'column_set', element_id: NEXT_STEP_ELEMENT_ID, columns: [] };
  const footerElement = { tag: 'markdown', element_id: 'botmux_reply_footer', content: 'botmux' };
  const statusElement = { tag: 'markdown', element_id: 'botmux_turn_status', content: 'status' };

  const published = (elements: Record<string, unknown>[]) =>
    JSON.stringify({ schema: '2.0', body: { elements } });

  const chromeRecord = () => makeTurnRecord({
    phase: 'completed',
    tools: [{ id: 't1', name: 'Bash', subject: 'ls', completed: true }],
    activity: [{ kind: 'tool', id: 't1' }],
    nextStep: { text: 'CI 绿了就合', payload: '[1,"cli_app","CI 绿了就合"]', sig: 'sig_x' },
    recap: { markdown: '## 本轮回顾\n- 完成' },
  });

  const orderOf = (cardJson: string) =>
    JSON.parse(cardJson).body.elements.map((element: any) => element.element_id ?? element.tag) as string[];

  it('inserts the carried plan before recap/next added after a chrome-less old snapshot', () => {
    const built = buildTurnReplyCard(chromeRecord(), renderOpts);
    const old = published([statusElement, planElement, processElement, footerElement]);
    const restored = keepPublishedTaskProgress(built, old);
    const ids = orderOf(restored);
    const plan = ids.indexOf(TASK_PROGRESS_TURN_ELEMENT_ID);
    expect(plan).toBeLessThan(ids.indexOf(TURN_RECAP_ELEMENT_ID));
    expect(ids.indexOf(TURN_RECAP_ELEMENT_ID)).toBeLessThan(ids.indexOf(NEXT_STEP_ELEMENT_ID));
    expect(ids.indexOf(NEXT_STEP_ELEMENT_ID)).toBeLessThan(ids.indexOf('botmux_turn_process'));
    expect(JSON.parse(restored).body.elements[plan]).toEqual(planElement);
  });

  it('inserts the carried plan before a recap added above an existing next-step row', () => {
    const built = buildTurnReplyCard(chromeRecord(), renderOpts);
    const old = published([statusElement, planElement, processElement, nextElement, footerElement]);
    const ids = orderOf(keepPublishedTaskProgress(built, old));
    const plan = ids.indexOf(TASK_PROGRESS_TURN_ELEMENT_ID);
    expect(plan).toBeLessThan(ids.indexOf(TURN_RECAP_ELEMENT_ID));
    expect(ids.indexOf(TURN_RECAP_ELEMENT_ID)).toBeLessThan(ids.indexOf(NEXT_STEP_ELEMENT_ID));
    expect(ids.indexOf(NEXT_STEP_ELEMENT_ID)).toBeLessThan(ids.indexOf('botmux_turn_process'));
  });

  it('keeps the old follower anchor when the re-render has no recap/next row', () => {
    const built = buildTurnReplyCard(makeTurnRecord({
      phase: 'completed',
      tools: [{ id: 't1', name: 'Bash', subject: 'ls', completed: true }],
      activity: [{ kind: 'tool', id: 't1' }],
    }), renderOpts);
    const old = published([statusElement, planElement, processElement, footerElement]);
    const ids = orderOf(keepPublishedTaskProgress(built, old));
    expect(ids.indexOf(TASK_PROGRESS_TURN_ELEMENT_ID))
      .toBeLessThan(ids.indexOf('botmux_turn_process'));
  });
});
