import { describe, expect, it } from 'vitest';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { extractInteractiveCardReplyText } from '../src/im/lark/card-reply-text.js';
import { projectGroupContextCard } from '../src/im/lark/group-context-card.js';
import { createReplyCard, type CardUsageSnapshot } from '../src/im/lark/md-card.js';
import {
  buildTaskProgressElements,
  TASK_PROGRESS_STREAM_ELEMENT_ID,
  TASK_PROGRESS_TURN_ELEMENT_ID,
} from '../src/im/lark/task-progress-elements.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from '../src/im/lark/turn-reply-card-size.js';
import type { SessionTaskProgressSnapshot } from '../src/services/session-task-progress.js';
import type { TurnReplyCardRecord } from '../src/services/turn-reply-card.js';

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

    // Card 2.0 unified reply card uses a grey text_tag for settled receipts.
    const v2 = buildTaskProgressElements(reportedOnly, {
      elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
      collapsed: false,
      locale: 'zh',
      schemaVersion: '2.0',
    });
    const v2Markdown = v2.find((element) => element.tag === 'markdown') as { content: string };
    expect(v2Markdown.content.split('\n')[0]).toMatch(/<text_tag color='grey'>[^<]*2\/2<\/text_tag>/);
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
    expect(enMarkdown.content.split('\n')[0]).toMatch(/<text_tag color='grey'>[^<]*2\/2<\/text_tag>/);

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
    expect(summary).toMatch(/<text_tag color='grey'>[^<]*4\/4[^<]*1\/1<\/text_tag>/);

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
