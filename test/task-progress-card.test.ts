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
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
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

  it('prefers real plan states, otherwise selects bounded public notes without fabricating completion', () => {
    const progress = sampleRunningProgress();
    const plan = codexProgressSummary(progress.todos, ['unrelated narration'], true)!;
    expect(plan).toContain('2/4');
    expect(plan).toContain('运行回归单测并提交 PR');
    expect(plan).not.toContain('unrelated narration');
    const notes = codexProgressSummary(null, [
      'earlier step', '检查依赖', '检查依赖', '已复现问题', '```sh\ncat ignored\n```',
      '正在验证 <at id="all"></at> ![img](img_untrusted) http://localhost:5555/path?key=private',
    ], false)!;
    expect(notes).toMatch(/▶ 当前 · 验证[\s\S]*✓ 结果 · 已复现问题/);
    expect(notes).not.toMatch(/检查依赖|ignored|earlier step|<at|img_untrusted|private|localhost/);
    expect(codexProgressSummary(null, [], true)).toBeUndefined();
    const long = codexProgressSummary(null, ['🚀'.repeat(5000)], false)!;
    expect(long.length).toBeLessThan(300);
    expect(long).not.toMatch(/[\uD800-\uDFFF]/u);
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

  it('groups English outcomes separately from current work', () => {
    const notes = ['oldest', 'fixed playback', 'validated changes', 'running tests'];
    const stream = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', 'codex-app', 'hidden',
      'nonce', undefined, false, false, 'en', undefined, undefined, false, { context: null, tokens: null, commentary: notes }));
    const unified = JSON.parse(buildTurnReplyCard(makeTurnRecord({ progress: notes }), {
      showProcess: true, showToolResults: false, canStop: true, codexSummary: true, locale: 'en',
    }));
    for (const elements of [stream.elements, unified.body.elements]) {
      const visible = JSON.stringify(elements.filter((e: any) => e.expanded !== false));
      expect(visible).toMatch(/Task summary.*▶ Now.*running tests.*✓ Results.*fixed playback.*validated changes/i);
      expect(visible).not.toContain('oldest');
      expect(JSON.stringify(elements)).toContain('oldest');
    }
  });

  it('keeps the unified stage notation alongside the codex summary after the card-state merge', () => {
    const record = makeTurnRecord({
      // Classifiable public updates so the structured summary owns a carrier;
      // generic unclassifiable notes fall back to the latest body by design.
      progress: ['已复现排队问题。我会先排查依赖。', '我正在检查临时文件。', '重跑请求被拒绝，我正在核对。'],
      stage: 'model_running',
    });
    const unified = JSON.parse(buildTurnReplyCard(record, {
      showProcess: true, showToolResults: false, canStop: true, codexSummary: true, locale: 'zh',
    }));
    const ids = (unified.body.elements as Array<{ element_id?: string }>)
      .map(element => element.element_id)
      .filter((id): id is string => typeof id === 'string');
    expect(ids).toContain(`${TASK_PROGRESS_TURN_ELEMENT_ID}_summary`);
    expect(ids).toContain('botmux_turn_stage');
    expect(new Set(ids).size).toBe(ids.length);
    // The summary replaces the per-progress body carrier, not the stage line.
    expect(ids).not.toContain('botmux_turn_progress_1');
  });

  it.each(['codex-app', 'codex', 'traex'] as const)('synthesizes %s updates while retaining the original text only in details', cli => {
    const notes = [
      '已复现排队问题。我会先排查依赖。',
      '我会使用 `debug-tool` 查看日志。',
      '已复现排队问题。',
      '我正在检查临时文件。',
      '重跑请求被拒绝，只有维护者可以触发。我正在用 `check` 对照基线。下一步会核对测试结果。',
    ];
    const stream = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', cli, 'hidden',
      'nonce', undefined, false, false, 'zh', undefined, undefined, false, { context: null, tokens: null, commentary: notes }));
    const unified = JSON.parse(buildTurnReplyCard(makeTurnRecord({ progress: notes }), {
      showProcess: true, showToolResults: false, canStop: true, codexSummary: true, locale: 'zh',
    }));
    for (const elements of [stream.elements, unified.body.elements]) {
      const summary = elements.filter((e: any) => e.element_id?.includes('_plan_summary'));
      const visible = JSON.stringify(summary);
      expect(visible).toContain('任务总结');
      expect(summary.slice(1).map((row: any) => row.columns[0].elements[0].content)).toEqual([
        "<font color='orange'>⚠ 阻碍</font>", "<font color='blue'>▶ 当前</font>",
        "<font color='green'>✓ 结果</font>", "<font color='grey'>○ 下一步</font>",
      ]);
      expect(new Set(summary.map((e: any) => e.element_id)).size).toBe(5);
      for (const row of summary.slice(1)) expect(row.columns[1].elements[0].text.tag).toBe('plain_text');
      expect(extractInteractiveCardReplyText({ elements: summary }) ?? '').not.toContain('对照基线');
      expect(visible.match(/复现排队问题/g)).toHaveLength(1);
      expect(visible).toMatch(/阻碍.*重跑请求被拒绝/);
      expect(visible).toMatch(/当前.*对照基线/);
      expect(visible).toMatch(/下一步.*核对测试结果/);
      expect(visible).not.toMatch(/debug-tool|check|排查依赖|临时文件|…/);
      const details = JSON.stringify(elements.filter((e: any) => e.expanded === false));
      for (const note of notes) expect(details).toContain(note);
    }
    expect(JSON.stringify(projectGroupContextCard(JSON.stringify(unified), { botmuxSender: true })) ?? '')
      .not.toContain('对照基线');
  });

  it('keeps dynamic prose literal, including Markdown links and mentions', () => {
    const notes = ['已复现问题。', '正在核对 [详情](https://example.com) <at id="all">所有人</at>。'];
    const card = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', 'codex', 'hidden',
      'nonce', undefined, false, false, 'zh', undefined, undefined, false, { context: null, tokens: null, commentary: notes }));
    const row = card.elements.find((e: any) => e.element_id?.endsWith('_summary_0'));
    expect(row.columns[1].elements[0].text).toEqual({ tag: 'plain_text', content: '核对 [详情](https://example.com)' });
    expect(JSON.stringify(row.columns[0])).not.toContain('example.com');
  });

  it.each(['codex-app', 'codex', 'traex'] as const)('keeps facts and dependencies separate from live %s tool activity', cli => {
    const notes = [
      '我先查 GitHub 上这批 PR 的合入状态、最新 CI 和评审意见，再核对任务总结的自动提单有没有触发。',
      'GitHub 上还有 6 个 PR 开着。任务总结的自动提单进程也在运行，仍在等 #5564 合入。我会用 GitHub CLI 补查插件没有汇总的检查结果和合并条件，区分哪些在等维护者，哪些需要我们处理。',
    ];
    const usage = { context: null, tokens: null, commentary: notes, toolActivity: 'ci' as const };
    const stream = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', cli, 'hidden',
      'nonce', undefined, false, false, 'zh', undefined, undefined, false, usage));
    const unified = JSON.parse(buildTurnReplyCard(makeTurnRecord({ progress: notes }), {
      showProcess: true, showToolResults: false, canStop: true, codexSummary: true, locale: 'zh', toolActivity: 'ci',
    }));
    for (const elements of [stream.elements, unified.body.elements]) {
      const main = JSON.stringify(elements.filter((e: any) => e.expanded !== false));
      expect(main).toMatch(/等待.*#5564.*当前.*CI.*结果.*6 个 PR.*下一步/);
      expect(main).not.toMatch(/插件|GitHub CLI|哪些需要|受阻|失败/);
      const all = JSON.stringify(elements.filter((e: any) => e.expanded === false));
      for (const note of notes) expect(all).toContain(note);
    }
    const plain = codexProgressSummary(null, notes, false)!;
    expect(plain).toMatch(/等待.*#5564/);
    expect(plain).not.toMatch(/当前|插件|GitHub CLI/);
    expect(codexProgressSummary(null, [...notes, '已全部合入。'], false)).not.toMatch(/#5564|6 个 PR|等待/);
  });

  it('folds tool details once a live summary is visible and preserves the existing fallback', () => {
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

  it('respects native waits and only shows a specific activity during an actual tool wait', () => {
    const visible = (reason: 'user_input' | 'tool') => {
      const usage = { context: null, tokens: null, commentary: ['已复现问题。', '正在查阅代码。'], toolActivity: 'test' as const };
      const card = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', 'traex', 'hidden',
        'nonce', undefined, false, false, 'zh', undefined, undefined, false, usage, undefined, undefined,
        { waiting: { reason, sinceMs: 1, observedAtMs: 3001, elapsedSeconds: 3 } }));
      return JSON.stringify(card.elements.filter((e: any) => e.expanded !== false));
    };
    expect(visible('tool')).toContain('运行测试');
    expect(visible('user_input')).not.toMatch(/▶ 当前|查阅代码|运行测试/);
    expect(visible('user_input')).toContain('已复现问题');
  });

  it('separates pending dependencies from failures without reviving resolved waits', () => {
    expect(codexProgressSummary(null, ['started', '2 checks are queued. Waiting for approval.'], true))
      .toMatch(/○ Waiting · approval[\s\S]*2 checks are queued/);
    expect(codexProgressSummary(null, ['已提交。', '仍有 2 项检查在排队。自动提单还在等 #5564 合入。'], false))
      .toMatch(/○ 等待 · 自动提单 · #5564 合入[\s\S]*2 项检查/);
    expect(codexProgressSummary(null, ['等待批准。', '不再等待批准。已通过。'], false)).not.toContain('○ 等待');
  });

  it('renders a single observed activity without an empty heading, guesses or visibility leaks', () => {
    const render = (cli: 'codex' | 'traex' | 'antigravity', status: 'working' | 'idle') =>
      buildStreamingCard('s', 'om_root', '', 'task', '', status, cli, 'hidden', 'nonce', undefined, false, false,
        'en', undefined, undefined, false, { context: null, tokens: null, toolActivity: 'test' });
    expect(render('codex', 'working')).toContain('Running tests');
    expect(render('traex', 'working')).not.toMatch(/Task summary|Results|passed/);
    expect(render('antigravity', 'working')).not.toContain('Running tests');
    expect(render('codex', 'idle')).not.toContain('Running tests');
    for (const hidden of [{ showProcess: false }, { showTools: false }, { codexSummary: false }]) {
      const raw = buildTurnReplyCard(makeTurnRecord({ progress: [] }), { showProcess: true, showToolResults: false,
        canStop: true, codexSummary: true, locale: 'en', toolActivity: 'test', ...hidden });
      expect(raw).not.toContain('Running tests');
    }
  });

  function cardSummaryValues(notes: string[]) {
    const stream = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', 'codex-app', 'hidden',
      'nonce', undefined, false, false, 'zh', undefined, undefined, false, { context: null, tokens: null, commentary: notes }));
    const unified = JSON.parse(buildTurnReplyCard(makeTurnRecord({ progress: notes }), {
      showProcess: true, showToolResults: false, canStop: true, codexSummary: true, locale: 'zh',
    }));
    return [stream.elements, unified.body.elements].map(elements => elements
      .filter((e: any) => e.element_id?.includes('_plan_summary_'))
      .map((row: any) => row.columns[1].elements[0].text.content));
  }

  it.each([
    ['部署失败。部署已恢复。正在核对版本。', '部署失败', '部署已恢复'],
    ['等待批准。已获批准。正在核对代码。', '批准', '已获批准'],
    ['还在等 #5564 合入。#5564 已合入。', '#5564 合入', '#5564 已合入'],
    ['自动提单还在等 #5564 合入。#5564 已合入。', '自动提单 · #5564 合入', '#5564 已合入'],
    ['等待评审。评审已通过。', '评审', '评审已通过'],
    ['等待部署窗口。部署窗口已就绪。', '部署窗口', '部署窗口已就绪'],
    ['Waiting for CI. CI completed.', 'CI', 'CI completed'],
    ['Waiting for the CI. CI done.', 'the CI', 'CI done'],
    ['等待评审。评审通过了。', '评审', '评审通过了'],
    ['Waiting for the build. Build is done.', 'the build', 'Build is done'],
    ['Waiting for PR #42. The PR #42 was merged.', 'PR #42', 'The PR #42 was merged'],
    ['Tests did not pass. Tests did pass after fix.', 'Tests did not pass', 'Tests did pass after fix'],
    ['Tests failed. Tests recovered.', 'Tests failed', 'Tests recovered'],
    ['Waiting for approval. Approval granted.', 'approval', 'Approval granted'],
    ['Tests are not passing. Tests now passed.', 'Tests are not passing', 'Tests now passed'],
  ])('retires resolved status on both cards and in reminders: %s', (update, stale, result) => {
    const notes = ['开始。', update];
    for (const values of cardSummaryValues(notes)) {
      expect(values).toContain(result);
      expect(values).not.toContain(stale);
    }
    const reminder = codexProgressSummary(null, notes, false)!;
    expect(reminder).toContain(result);
    expect(reminder).not.toMatch(/⚠|○/);
  });

  it.each([
    ['等待部署窗口。权限已恢复。', '部署窗口'],
    ['等待 #5564 合入。#55640 已合入。', '#5564 合入'],
    ['等待 #5564 合入。#5564 已通过评审。', '#5564 合入'],
    ['等待评审。评审已通过。等待部署窗口。', '部署窗口'],
    ['Waiting for CI. CI is not done.', 'CI'],
    ['Waiting for CI. CI setup completed.', 'CI'],
    ['Waiting for CI. CI will be done.', 'CI'],
  ])('keeps a pending dependency on cards and in reminders: %s', (update, dependency) => {
    const notes = ['开始。', update];
    for (const values of cardSummaryValues(notes)) expect(values[0]).toBe(dependency);
    const first = codexProgressSummary(null, notes, false)!.split('\n')[1]!;
    expect(first).toMatch(/^○/);
    expect(first.endsWith(dependency)).toBe(true);
  });

  it.each(['Tests did not pass', 'Tests are not passing', 'Tests failed to start'])(
    'reports a failed check ahead of earlier successes: %s', failure => {
      const summary = codexProgressSummary(null, ['Build passed.', failure + '. I am investigating.'], true)!;
      expect(summary.split('\n')[1]).toContain(failure);
      expect(summary.split('\n')[1]).toContain('⚠');
    });

  it.each(['部署失败。测试已通过。', '测试已通过。部署失败。', '构建失败。构建已恢复。部署失败。'])(
    'preserves an unrelated or newer blocker: %s', update => {
      expect(codexProgressSummary(null, ['开始。', update], false)).toMatch(/⚠.*部署失败/);
    });

  it('keeps a non-recurring timeout out of the blocker row on both cards and in reminders', () => {
    const passed = '50 个相关测试文件首轮复跑全部通过，Qoder 的超时也没再出现';
    const stopped = '全量测试在一条值班会话记录 Git 版本的用例上停了';
    const notes = ['构建已通过。', `${passed}。${stopped}，我会用改动前的代码对照。另一个 PR 的冲突已经调整，模拟合并通过。`];
    const reminder = codexProgressSummary(null, notes, false)!;
    expect(reminder.split('\n')).toEqual([
      '任务总结', `⚠ 阻碍 · ${stopped}`, `✓ 结果 · ${passed}、另一个 PR 的冲突已经调整，模拟合并通过`, '○ 下一步 · 用改动前的代码对照',
    ]);
    const stream = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', 'codex-app', 'hidden',
      'nonce', undefined, false, false, 'zh', undefined, undefined, false, { context: null, tokens: null, commentary: notes }));
    const unified = JSON.parse(buildTurnReplyCard(makeTurnRecord({ progress: notes }), {
      showProcess: true, showToolResults: false, canStop: true, codexSummary: true, locale: 'zh',
    }));
    for (const elements of [stream.elements, unified.body.elements]) {
      const rows = elements.filter((e: any) => e.element_id?.includes('_plan_summary_'));
      expect(rows[0].columns[1].elements[0].text.content).toBe(stopped);
      expect(rows[1].columns[1].elements[0].text.content).toContain(passed);
      expect(JSON.stringify(elements.filter((e: any) => e.expanded === false))).toContain(notes[1]);
    }
  });

  it.each(['超时没再出现', '超时没有再出现', '未再复现超时', '重跑后不再超时', '50 项测试全部通过'])(
    'recognizes an explicit result without a live blocker: %s', result => {
      expect(codexProgressSummary(null, ['开始。', result], false)).toBe(`任务总结\n✓ 结果 · ${result}`);
    });

  it.each([
    ['本地已通过，但 CI 仍然超时', 'CI 仍然超时'],
    ['Qoder 的超时没再出现，部署失败', '部署失败'],
    ['超时尚未解决', '超时尚未解决'],
    ['部署超时还没有解决', '部署超时还没有解决'],
    ['CI 没有通过，仍在超时', 'CI 没有通过，仍在超时'],
    ['全量测试未通过', '全量测试未通过'],
  ])('preserves an unresolved failure in %s', (update, failure) => {
    const lines = codexProgressSummary(null, ['开始。', update], false)!.split('\n');
    expect(lines).toContain(`⚠ 阻碍 · ${failure}`);
    expect(lines.find(line => line.startsWith('✓')) ?? '').not.toContain(failure);
  });

  it('distinguishes a required or incomplete pass from a successful retry', () => {
    for (const status of ['测试没全部通过', '测试并非全部通过', '测试需要全部通过']) {
      expect(codexProgressSummary(null, ['开始。', status], false) ?? '').not.toContain('✓ 结果');
    }
    const retry = codexProgressSummary(null, ['开始。', '首次失败，重跑已通过。'], false)!;
    expect(retry).toContain('重跑已通过');
    expect(retry).not.toContain('阻碍');
  });

  it('retires obsolete blockers and never marks plans, conditions or negated outcomes as done', () => {
    const summary = codexProgressSummary(null, [
      '部署被拒绝。我会申请权限。',
      '如果测试通过，我会发布。还没有部署完成。权限已恢复。我正在核对版本。',
    ], false)!;
    expect(summary).toContain('权限已恢复');
    expect(summary).toContain('核对版本');
    expect(summary).not.toMatch(/阻碍|拒绝|申请|测试通过|发布|部署完成/);
    expect(codexProgressSummary(null, ['Build failed.', 'Build passed. I am reviewing changes.'], true))
      .not.toMatch(/failed|blocked/i);
  });

  it('does not cut a long update mid-sentence or hide a later result behind a tool preamble', () => {
    const summary = codexProgressSummary(null, ['我会查看状态。', '正在检查' + '详情'.repeat(80) + '。12 项测试已通过。'], false)!;
    expect(summary).toContain('12 项测试已通过');
    expect(summary).not.toMatch(/详情|…|查看状态/);
  });

  it('retains negative findings and does not promote a proposed check into an outcome', () => {
    const result = codexProgressSummary(null, [
      '我会检查提交记录，再请维护者重跑。',
      '两条分支都没变，也没有重复请求。我会用 `tool` 核对分片结果。',
    ], false)!;
    expect(result).toContain('结果 · 两条分支都没变，也没有重复请求');
    expect(result).toContain('下一步 · 核对分片结果');
    expect(result).not.toMatch(/tool|请维护者/);
    expect(codexProgressSummary(null, ['准备执行。', '还没通过。会检查是否已授权。'], false) ?? '').not.toContain('结果');
    expect(codexProgressSummary(null, ['Build passed.', 'Can you confirm the build passed?'], true)).toBeUndefined();
  });

  it('keeps the latest original only once when no reliable summary can be extracted', () => {
    const notes = ['initial observation', 'second observation'];
    const card = JSON.parse(buildTurnReplyCard(makeTurnRecord({ progress: notes }), {
      showProcess: true, showToolResults: false, canStop: true, codexSummary: true, locale: 'en',
    }));
    expect(JSON.stringify(card.body.elements).match(/second observation/g)).toHaveLength(1);
    expect(JSON.stringify(card.body.elements)).toContain('initial observation');
  });

  it('leaves other CLIs, hidden progress and disabled summaries alone', () => {
    const progress = ['构建已通过。', '正在检查部署。'];
    const stream = buildStreamingCard('s', 'om_root', '', 'task', '', 'working', 'antigravity', 'hidden',
      'nonce', undefined, false, false, 'zh', undefined, undefined, false, { context: null, tokens: null, commentary: progress });
    expect(stream).toContain('最新进展');
    expect(stream).not.toContain('任务总结');
    for (const [showProcess, codexSummary] of [[false, true], [true, false]]) {
      const card = buildTurnReplyCard(makeTurnRecord({ progress }), {
        showProcess: !!showProcess, showToolResults: false, canStop: true, codexSummary, locale: 'zh',
      });
      expect(card).not.toContain('任务总结');
    }
  });

  it('does not treat resolved failures or quoted tool commands as open blockers or results', () => {
    const summary = codexProgressSummary(null, [
      '我会查看错误。', '此前失败的测试已全部通过。正在验证下一组。',
    ], false)!;
    expect(summary).toContain('结果 · 此前失败的测试已全部通过');
    expect(summary).not.toContain('阻碍');
    expect(codexProgressSummary(null, ['checking', '\x60echo tests passed\x60'], true)).toBeUndefined();
  });

  it('separates ongoing activity, completed facts and meta narration within one update', () => {
    const notes = [
      '我会先核对清单，再保存描述并等 CI 回读。通过后按计划打移动端包。',
      'Checklist 已保存，本地脚本校验通过。一项权限说明留给评审确认。正在等这次保存触发的远端检查。',
      '远端 Checklist 已通过。移动端安装包 `1.2.3` 已开始构建，使用同步主分支后的 SDK 提交。静态检查还有一项失败，我会把它和 Checklist 的结果分开说明。',
    ];
    const summary = codexProgressSummary(null, notes, false)!;
    const rows = summary.split('\n').slice(1);
    expect(rows.find(row => row.startsWith('⚠'))).toContain('静态检查');
    expect(rows.find(row => row.startsWith('▶'))).toContain('移动端安装包 1.2.3 已开始构建，使用同步主分支后的 SDK 提交');
    expect(rows.find(row => row.startsWith('✓'))).toContain('远端 Checklist 已通过');
    expect(rows.find(row => row.startsWith('✓'))).not.toContain('已开始构建');
    expect(summary).not.toContain('下一步');
    expect(summary).not.toContain('等待');
    for (const values of cardSummaryValues(notes)) {
      expect(values.find(value => value.includes('远端 Checklist 已通过'))).not.toContain('已开始构建');
      expect(values.some(value => value.includes('分开说明'))).toBe(false);
    }
  });

  it.each([
    ['我已经开始部署。', '已经开始部署'],
    ['我在检查日志。', '检查日志'],
    ['我还在查日志。', '查日志'],
    ['远端 CI 还在跑。', '远端 CI 还在跑'],
  ])('keeps ongoing narration in the current row: %s', (update, current) => {
    const summary = codexProgressSummary(null, ['开始。', update], false)!;
    expect(summary.split('\n')).toContain(`▶ 当前 · ${current}`);
    expect(summary).not.toMatch(/✓ 结果|○ 等待/);
  });

  it('separates simultaneous activity from an outcome and drops stale activity once its subject fails', () => {
    const mixed = codexProgressSummary(null, ['开始。', '测试正在运行，编译成功。'], false)!;
    expect(mixed).toContain('▶ 当前 · 测试正在运行');
    expect(mixed).toContain('✓ 结果 · 编译成功');
    const failed = codexProgressSummary(null, ['开始。', '正在部署，部署失败。'], false)!;
    expect(failed).toBe('任务总结\n⚠ 阻碍 · 部署失败');
  });

  it.each([
    '我会把结果和清单分开说明。',
    '我会解释为什么失败。',
    'I will explain the result.',
    'I will update the docs once CI passes.',
    '如果测试通过，我会发布。',
    '等 CI 通过后我会发布。',
  ])('never turns meta narration or conditions into a next step: %s', note => {
    const summary = codexProgressSummary(null, ['开始。', note], false) ?? '';
    expect(summary).not.toMatch(/下一步|✓ 结果|⚠ 阻碍|○ 等待/);
  });

  it.each([
    ['部署失败。重新部署成功。', '重新部署成功'],
    ['部署失败，但重跑已通过。', '重跑已通过'],
    ['测试失败，修复后测试全部通过。', '修复后测试全部通过'],
    ['部署失败，但重跑后重新部署成功。', '重跑后重新部署成功'],
  ])('retires a blocker once a follow-up outcome resolves it: %s', (update, result) => {
    const summary = codexProgressSummary(null, ['开始。', update], false)!;
    expect(summary).toBe(`任务总结\n✓ 结果 · ${result}`);
  });

  it('keeps waiting targets clean and ignores plans attached to a pending dependency', () => {
    expect(codexProgressSummary(null, ['开始。', '我还在等这次保存触发的远端检查。'], false))
      .toBe('任务总结\n○ 等待 · 这次保存触发的远端检查');
    expect(codexProgressSummary(null, ['开始。', '我已经在等 CI 了。'], false))
      .toBe('任务总结\n○ 等待 · CI');
    expect(codexProgressSummary(null, ['开始。', '已经提交，正在等评审。'], false))
      .toBe('任务总结\n○ 等待 · 评审\n✓ 结果 · 已经提交');
    const conditional = codexProgressSummary(null, ['开始。', '等待评审，评审通过后我会合并。'], false)!;
    expect(conditional).toBe('任务总结\n○ 等待 · 评审');
    expect(conditional).not.toMatch(/下一步|合并/);
  });

  it('reads a remaining-count snapshot as progress rather than a blocker', () => {
    expect(codexProgressSummary(null, ['开始。', '还剩 2 项未完成。'], false))
      .toBe('任务总结\n✓ 结果 · 还剩 2 项未完成');
    expect(codexProgressSummary(null, ['开始。', '还需 2 项检查未完成。'], false))
      .toBe('任务总结\n✓ 结果 · 还需 2 项检查未完成');
  });

  it('handles English waiting, retries, negative findings and mixed results/next steps', () => {
    expect(codexProgressSummary(null, ['started', 'We are still waiting for CI.'], true))
      .toBe('Task summary\n○ Waiting · CI');
    expect(codexProgressSummary(null, ['started', 'Waiting for the review. Review approved. Merging now.'], true))
      .toMatch(/▶ Now · Merging now[\s\S]*✓ Results · Review approved/);
    expect(codexProgressSummary(null, ['started', 'Waiting for the review. Review approved. Merging now.'], true))
      .not.toContain('○ Waiting');
    expect(codexProgressSummary(null, ['started', 'Deployment failed, but the retry succeeded.'], true))
      .toBe('Task summary\n✓ Results · the retry succeeded');
    expect(codexProgressSummary(null, ['started', 'Next I will verify the output.'], true))
      .toBe('Task summary\n○ Next · verify the output');
    expect(codexProgressSummary(null, ['started', 'I have verified the output and I will update the docs.'], true))
      .toBe('Task summary\n✓ Results · verified the output\n○ Next · update the docs');
    for (const [outcome, results] of [
      ['The build is now complete', 'The build is now complete'],
      ['I could not reproduce the issue', 'could not reproduce the issue'],
      ['No more timeouts occurred', 'No more timeouts occurred'],
    ]) {
      expect(codexProgressSummary(null, ['started', outcome], true)).toBe(`Task summary\n✓ Results · ${results}`);
    }
  });

  it('keeps unresolved failure segments when only one symptom stops recurring', () => {
    const notes = ['开始。', '部署超时且测试失败。超时没再出现。'];
    expect(codexProgressSummary(null, notes, false))
      .toBe('任务总结\n⚠ 阻碍 · 测试失败\n✓ 结果 · 超时没再出现');
    for (const values of cardSummaryValues(notes)) {
      expect(values).toEqual(['测试失败', '超时没再出现']);
    }
  });

  it.each([
    ['部署失败且测试失败。部署没再失败。', false, '测试失败', '部署没再失败'],
    ['部署超时且测试超时。部署没再超时。', false, '测试超时', '部署没再超时'],
    ['Tests failed and deployment timed out. Tests had no more failures.', true, 'deployment timed out', 'Tests had no more failures'],
  ])('only clears the named subject and failure type when one stops recurring: %s', (update, en, blocker, result) => {
    const title = en ? 'Task summary' : '任务总结';
    expect(codexProgressSummary(null, ['started', update], en))
      .toBe(`${title}\n${en ? '⚠ Blocked' : '⚠ 阻碍'} · ${blocker}\n${en ? '✓ Results' : '✓ 结果'} · ${result}`);
  });

  it.each([
    ['测试正在运行。测试全部通过。', false, '✓ 结果 · 测试全部通过'],
    ['测试正在运行。测试失败。', false, '⚠ 阻碍 · 测试失败'],
    ['The tests are running. Tests failed.', true, '⚠ Blocked · Tests failed'],
    ['部署已开始。部署成功。', false, '✓ 结果 · 部署成功'],
    ['部署已开始。部署失败。', false, '⚠ 阻碍 · 部署失败'],
    ['正在运行测试。测试失败。', false, '⚠ 阻碍 · 测试失败'],
    ['The tests are running. The tests are not passing.', true, '⚠ Blocked · The tests are not passing'],
  ])('clears the same-subject current row after a terminal update: %s', (update, en, row) => {
    const summary = codexProgressSummary(null, ['started', update], en)!;
    expect(summary.split('\n').slice(1)).toEqual([row]);
  });

  it.each([
    ['我会将说明文档更新。', '将说明文档更新'],
    ['我会解释失败原因并修复问题。', '解释失败原因并修复问题'],
  ])('keeps a real engineering action after reporting-like wording: %s', (update, next) => {
    expect(codexProgressSummary(null, ['开始。', update], false))
      .toBe(`任务总结\n○ 下一步 · ${next}`);
  });

  it.each([
    ['部署失败。Checklist 已保存。', false, '部署失败', 'Checklist 已保存'],
    ['测试失败。文档已更新。', false, '测试失败', '文档已更新'],
    ['部署失败。我已提交代码。', false, '部署失败', '已提交代码'],
    ['部署失败。已完成文档更新。', false, '部署失败', '已完成文档更新'],
  ])('keeps a blocker when an unrelated ordinary result has no terminal subject: %s', (update, en, blocker, result) => {
    expect(codexProgressSummary(null, ['开始。', update], en))
      .toBe(`${en ? 'Task summary' : '任务总结'}\n${en ? '⚠ Blocked' : '⚠ 阻碍'} · ${blocker}\n${en ? '✓ Results' : '✓ 结果'} · ${result}`);
  });

  it.each([
    ['Tests failed. Integration tests passed.', true, 'Tests failed', 'Integration tests passed'],
    ['测试失败。集成测试已通过。', false, '测试失败', '集成测试已通过'],
    ['Deployment failed. Production deployment succeeded.', true, 'Deployment failed', 'Production deployment succeeded'],
  ])('does not resolve a broader blocker with a more specific subject: %s', (update, en, blocker, result) => {
    expect(codexProgressSummary(null, ['started', update], en))
      .toBe(`${en ? 'Task summary' : '任务总结'}\n${en ? '⚠ Blocked' : '⚠ 阻碍'} · ${blocker}\n${en ? '✓ Results' : '✓ 结果'} · ${result}`);
  });

  it.each([
    ['正在排查失败原因。', false, '排查失败原因'],
    ['正在修复部署失败。', false, '修复部署失败'],
    ['I am testing the fixed build.', true, 'testing the fixed build'],
    ['已开始排查部署失败原因。', false, '已开始排查部署失败原因'],
    ['已开始修复部署失败。', false, '已开始修复部署失败'],
  ])('treats explicit ongoing activity with failure or result nouns as current: %s', (update, en, current) => {
    expect(codexProgressSummary(null, ['开始。', update], en))
      .toBe(`${en ? 'Task summary' : '任务总结'}\n${en ? '▶ Now' : '▶ 当前'} · ${current}`);
  });

  it.each(['CI 未在运行。', 'CI 已不在运行。', 'CI 没有在跑。', 'CI 已不在运行中。'])('does not show negated running state as current: %s', update => {
    expect(codexProgressSummary(null, ['开始。', update], false)).toBeUndefined();
  });

  it.each([
    ['部署失败，但测试也失败。', '部署失败，但测试也失败'],
    ['Deployment failed, but tests also failed.', 'Deployment failed, but tests also failed'],
    ['Deployment failed but tests also failed.', 'Deployment failed but tests also failed'],
  ])('keeps independent blockers joined by contrastive connectors: %s', (update, blocker) => {
    const en = update.startsWith('Deployment');
    expect(codexProgressSummary(null, ['开始。', update], en))
      .toBe(`${en ? 'Task summary\n⚠ Blocked' : '任务总结\n⚠ 阻碍'} · ${blocker}`);
  });

  it('resolves one of two contrastive blockers without dropping the other', () => {
    expect(codexProgressSummary(null, ['开始。', '部署失败，但测试也失败。测试已通过。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 部署失败\n✓ 结果 · 测试已通过');
    expect(codexProgressSummary(null, ['开始。', '部署失败，但测试也失败。部署完成。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 测试也失败\n✓ 结果 · 部署完成');
  });

  it.each([
    ['Tests failed and deployment was denied. Tests passed.', true, 'deployment was denied', 'Tests passed'],
    ['Tests failed and deployment timed out. Tests passed.', true, 'deployment timed out', 'Tests passed'],
  ])('splits independent blocker predicates joined by English and: %s', (update, en, blocker, result) => {
    expect(codexProgressSummary(null, ['started', update], en))
      .toBe(`${en ? 'Task summary' : '任务总结'}\n${en ? '⚠ Blocked' : '⚠ 阻碍'} · ${blocker}\n${en ? '✓ Results' : '✓ 结果'} · ${result}`);
  });

  it.each([
    ['部署失败。部署完成。', false, '部署完成'],
    ['部署失败。已成功。', false, '已成功'],
    ['测试失败。全部测试已通过。', false, '全部测试已通过'],
    ['后续测试已通过。', false, '后续测试已通过'],
    ['Build failed. The build is now complete.', true, 'The build is now complete'],
    ['Tests failed. No more failures occurred.', true, 'No more failures occurred'],
    ['Tests failed. All tests passed.', true, 'All tests passed'],
  ])('resolves a blocker from completion or non-recurrence: %s', (update, en, result) => {
    const title = en ? 'Task summary' : '任务总结';
    const label = en ? 'Results' : '结果';
    const summary = codexProgressSummary(null, ['started', update], en)!;
    expect(summary).toBe(`${title}\n✓ ${label} · ${result}`);
    expect(summary).not.toContain(en ? 'Blocked' : '阻碍');
  });

  it('keeps a blocker against predicted non-recurrence', () => {
    expect(codexProgressSummary(null, ['started', 'Tests failed. No more failures are expected.'], true))
      .toBe('Task summary\n⚠ Blocked · Tests failed');
    expect(codexProgressSummary(null, ['started', 'Tests failed. No more failures are likely.'], true))
      .toBe('Task summary\n⚠ Blocked · Tests failed');
  });

  it.each([
    ['等待测试。测试结束了。', false, '测试结束了'],
    ['等待 CI。CI 恢复了。', false, 'CI 恢复了'],
    ['等待 CI。CI 解决了。', false, 'CI 解决了'],
    ['等待 CI。CI 合入了。', false, 'CI 合入了'],
    ['Waiting for the build. The build is complete.', true, 'The build is complete'],
    ['Waiting for the build. The build is finished.', true, 'The build is finished'],
    ['Waiting for the build. The build ended.', true, 'The build ended'],
    ['Waiting for the build. The build is now complete.', true, 'The build is now complete'],
    ['Waiting for CI. CI is now complete.', true, 'CI is now complete'],
  ])('clears a waiting dependency when the dependency ends: %s', (update, en, result) => {
    const summary = codexProgressSummary(null, ['started', update], en)!;
    expect(summary).toBe(`${en ? 'Task summary' : '任务总结'}\n${en ? '✓ Results' : '✓ 结果'} · ${result}`);
    expect(summary).not.toMatch(/等待|Waiting/);
  });

  it('resolves blocker, waiting and current per atomic result before merging result text', () => {
    expect(codexProgressSummary(null, ['开始。', '测试失败，部署失败。测试已通过，部署已通过。'], false))
      .toBe('任务总结\n✓ 结果 · 测试已通过，部署已通过');
    expect(codexProgressSummary(null, ['开始。', '测试正在运行。部署失败。测试已通过，部署已通过。'], false))
      .toBe('任务总结\n✓ 结果 · 测试已通过，部署已通过');
  });

  it('keeps an explicit success result when a start marker is in the same clause', () => {
    expect(codexProgressSummary(null, ['开始。', '部署已开始并成功。'], false))
      .toBe('任务总结\n✓ 结果 · 部署已开始并成功');
  });

  it.each([
    ['修复后 CI 通过。', false, '修复后 CI 通过'],
    ['修复后已将代码合入。', false, '修复后已将代码合入'],
    ['After the fix, CI passed.', true, 'After the fix, CI passed'],
    ['Once fixed, the build passed.', true, 'Once fixed, the build passed'],
  ])('keeps an observed outcome after a temporal clause: %s', (update, en, result) => {
    expect(codexProgressSummary(null, ['started', update], en))
      .toBe(`${en ? 'Task summary' : '任务总结'}\n✓ ${en ? 'Results' : '结果'} · ${result}`);
  });

  it('does not treat a temporal adverb as future planning for an observed failure', () => {
    expect(codexProgressSummary(null, ['started', 'The build failed soon after deployment.'], true))
      .toBe('Task summary\n⚠ Blocked · The build failed soon after deployment');
  });

  it.each([
    '我会解释测试失败的原因。',
    '我会汇报验证结果。',
    '我会把测试结果分开说明。',
    '我会解释文档更新的原因。',
    '我会汇报代码合并的结果。',
    'I will explain the test failure.',
  ])('classifies reporting about engineering objects as meta narration: %s', note => {
    const en = note.startsWith('I ');
    expect(codexProgressSummary(null, ['started', note], en)).toBeUndefined();
  });

  it('still extracts a real engineering action containing a reporting noun', () => {
    expect(codexProgressSummary(null, ['开始。', '我会更新测试说明文档。'], false))
      .toBe('任务总结\n○ 下一步 · 更新测试说明文档');
    expect(codexProgressSummary(null, ['started', 'I will explain and fix it.'], true))
      .toBe('Task summary\n○ Next · explain and fix it');
  });

  it('does not split thousands separators into clauses', () => {
    expect(codexProgressSummary(null, ['started', '1,000 tests passed.'], true))
      .toBe('Task summary\n✓ Results · 1,000 tests passed');
  });

  it('uses the object of a verb-first completion instead of treating it as a generic recovery', () => {
    expect(codexProgressSummary(null, ['开始。', '部署失败。已完成文档更新。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 部署失败\n✓ 结果 · 已完成文档更新');
    expect(codexProgressSummary(null, ['开始。', '部署失败。已完成部署。'], false))
      .toBe('任务总结\n✓ 结果 · 已完成部署');
    expect(codexProgressSummary(null, ['开始。', '部署失败。已成功。'], false))
      .toBe('任务总结\n✓ 结果 · 已成功');
  });

  it('does not let a more specific outcome resolve a broader test subject', () => {
    expect(codexProgressSummary(null, ['started', 'Tests failed. Integration tests passed.'], true))
      .toBe('Task summary\n⚠ Blocked · Tests failed\n✓ Results · Integration tests passed');
    expect(codexProgressSummary(null, ['开始。', '测试失败。集成测试通过。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 测试失败\n✓ 结果 · 集成测试通过');
    expect(codexProgressSummary(null, ['开始。', '移动端安装包已开始构建。移动端安装包构建成功。'], false))
      .toBe('任务总结\n✓ 结果 · 移动端安装包构建成功');
  });

  it.each([
    '等待 CI。CI 恢复了。',
    '等待 CI。CI 解决了。',
    '等待 CI，CI 恢复了。',
    '等待文档。文档通过。',
    '等待文档，文档通过。',
  ])('clears waiting for every supported recovery shape: %s', update => {
    const summary = codexProgressSummary(null, ['开始。', update], false)!;
    expect(summary).toContain('✓ 结果');
    expect(summary).not.toContain('○ 等待');
  });

  it('resolves each atomic result before coalescing their display', () => {
    expect(codexProgressSummary(null, ['开始。', '测试失败，部署失败。测试已通过，部署已通过。'], false))
      .toBe('任务总结\n✓ 结果 · 测试已通过，部署已通过');
    expect(codexProgressSummary(null, ['开始。', '测试失败，部署失败，测试已通过，部署已通过。'], false))
      .toBe('任务总结\n✓ 结果 · 测试已通过，部署已通过');
    expect(codexProgressSummary(null, ['开始。', '测试失败，部署失败。测试已通过，文档已更新。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 部署失败\n✓ 结果 · 测试已通过，文档已更新');
  });

  it.each(['CI 未在运行。', 'CI 已不在运行。'])('does not report a negated running state as current: %s', update => {
    expect(codexProgressSummary(null, ['开始。', update], false) ?? '').not.toContain('▶ 当前');
  });

  it('does not treat predicted non-recurrence as an observed recovery', () => {
    expect(codexProgressSummary(null, ['started', 'Tests failed. No more failures are expected.'], true))
      .toBe('Task summary\n⚠ Blocked · Tests failed');
    expect(codexProgressSummary(null, ['started', 'Tests failed. No more failures occurred.'], true))
      .toBe('Task summary\n✓ Results · No more failures occurred');
  });

  it('distinguishes narrative follow-up outcomes from explicit future plans', () => {
    expect(codexProgressSummary(null, ['开始。', '后续测试已通过。'], false))
      .toBe('任务总结\n✓ 结果 · 后续测试已通过');
    expect(codexProgressSummary(null, ['开始。', '后续将完成。'], false)).toBeUndefined();
  });

  it.each([
    '已开始排查部署失败原因。',
    '已开始修复部署失败。',
  ])('keeps started investigation and repair as current: %s', update => {
    expect(codexProgressSummary(null, ['开始。', update], false))
      .toBe(`任务总结\n▶ 当前 · ${update.slice(0, -1)}`);
  });

  it('splits independent English blockers before resolving one of them', () => {
    expect(codexProgressSummary(null, ['started',
      'Tests failed and deployment was denied. Tests passed.'], true))
      .toBe('Task summary\n⚠ Blocked · deployment was denied\n✓ Results · Tests passed');
  });

  it('does not equate different actions on the same subject', () => {
    expect(codexProgressSummary(null, ['开始。', 'CI 测试失败。CI 部署成功。'], false))
      .toBe('任务总结\n⚠ 阻碍 · CI 测试失败\n✓ 结果 · CI 部署成功');
    expect(codexProgressSummary(null, ['开始。', 'CI 测试失败。CI 测试通过。'], false))
      .toBe('任务总结\n✓ 结果 · CI 测试通过');
  });

  it('keeps different failure types on the same subject until each is resolved', () => {
    expect(codexProgressSummary(null, ['开始。', '测试失败，但测试超时。测试超时没再出现。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 测试失败\n✓ 结果 · 测试超时没再出现');
    expect(codexProgressSummary(null, ['开始。', '测试失败，但测试超时。测试没再失败。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 测试超时\n✓ 结果 · 测试没再失败');
    expect(codexProgressSummary(null, ['开始。', '测试失败，但测试超时。测试超时已解决。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 测试失败\n✓ 结果 · 测试超时已解决');
    expect(codexProgressSummary(null, ['开始。', '测试失败，但测试超时。测试已通过。'], false))
      .toBe('任务总结\n✓ 结果 · 测试已通过');
  });

  it.each([
    'No more failures should occur.',
    'No more failures are unlikely.',
  ])('rejects modal predictions as observed non-recurrence: %s', prediction => {
    expect(codexProgressSummary(null, ['started', `Tests failed. ${prediction}`], true))
      .toBe('Task summary\n⚠ Blocked · Tests failed');
  });

  it('does not clear current through display substring containment', () => {
    expect(codexProgressSummary(null, ['开始。', '正在部署。部署文档已更新。'], false))
      .toBe('任务总结\n▶ 当前 · 部署\n✓ 结果 · 部署文档已更新');
    expect(codexProgressSummary(null, ['开始。', '正在部署。部署成功。'], false))
      .toBe('任务总结\n✓ 结果 · 部署成功');
  });

  it('resolves coalesced current activities independently', () => {
    expect(codexProgressSummary(null, ['开始。', '正在测试，正在部署。测试通过。'], false))
      .toBe('任务总结\n▶ 当前 · 部署\n✓ 结果 · 测试通过');
    expect(codexProgressSummary(null, ['开始。', '正在测试。正在部署。测试通过。'], false))
      .toBe('任务总结\n▶ 当前 · 部署\n✓ 结果 · 测试通过');
    expect(codexProgressSummary(null, ['开始。', '正在测试，正在部署。部署成功。'], false))
      .toBe('任务总结\n▶ 当前 · 测试\n✓ 结果 · 部署成功');
    expect(codexProgressSummary(null, ['开始。', '正在测试，正在部署。测试通过，部署成功。'], false))
      .toBe('任务总结\n✓ 结果 · 测试通过，部署成功');
  });

  it('preserves observed outcomes before an English future coordination', () => {
    expect(codexProgressSummary(null, ['started', 'Build passed and deployment will start.'], true))
      .toBe('Task summary\n✓ Results · Build passed');
    expect(codexProgressSummary(null, ['started', 'Tests failed. Build passed and deployment will start.'], true))
      .toBe('Task summary\n⚠ Blocked · Tests failed\n✓ Results · Build passed');
    expect(codexProgressSummary(null, ['started', 'Tests failed and deployment will retry.'], true))
      .toBe('Task summary\n⚠ Blocked · Tests failed');
  });

  it('resolves subjects containing thousands separators', () => {
    expect(codexProgressSummary(null, ['started', '1,000 tests failed. 1,000 tests passed.'], true))
      .toBe('Task summary\n✓ Results · 1,000 tests passed');
  });

  it('canonicalizes started verb-object work against its terminal subject', () => {
    expect(codexProgressSummary(null, ['开始。', '已开始构建移动端安装包。移动端安装包构建成功。'], false))
      .toBe('任务总结\n✓ 结果 · 移动端安装包构建成功');
    expect(codexProgressSummary(null, ['开始。', '已开始构建移动端安装包。测试通过。'], false))
      .toBe('任务总结\n▶ 当前 · 已开始构建移动端安装包\n✓ 结果 · 测试通过');
  });

  it.each(['重跑全部通过。', '复跑全部通过。', '回归全部通过。'])('keeps retry and regression outcomes: %s', update => {
    expect(codexProgressSummary(null, ['开始。', update], false))
      .toBe(`任务总结\n✓ 结果 · ${update.slice(0, -1)}`);
  });

  it.each(['CI 没有在运行。', 'CI 没有在跑。'])('rejects 没有 running negation as current: %s', update => {
    expect(codexProgressSummary(null, ['开始。', update], false) ?? '').not.toContain('▶ 当前');
  });

  it('rejects predictive modals even when an observation participle is present', () => {
    expect(codexProgressSummary(null, ['started', 'Tests failed. No more failures should be reported.'], true))
      .toBe('Task summary\n⚠ Blocked · Tests failed');
  });

  it('scopes non-recurrence to the named component instead of resolving globally', () => {
    expect(codexProgressSummary(null, ['started',
      'Tests failed and deployment failed. No more failures occurred in tests.'], true))
      .toBe('Task summary\n⚠ Blocked · deployment failed\n✓ Results · No more failures occurred in tests');
  });

  it.each([
    '等待文档。文档通过，无需修改。',
    '等待文档。无需修改，文档通过。',
  ])('keeps atomic outcome semantics separate from neutral display text: %s', update => {
    const summary = codexProgressSummary(null, ['开始。', update], false)!;
    expect(summary).toContain('✓ 结果');
    expect(summary).not.toContain('○ 等待');
  });

  it('distinguishes concurrent actions on the same object', () => {
    expect(codexProgressSummary(null, ['开始。', '正在测试 CI，正在部署 CI。CI 测试通过。'], false))
      .toBe('任务总结\n▶ 当前 · 部署 CI\n✓ 结果 · CI 测试通过');
    expect(codexProgressSummary(null, ['开始。', '正在测试 CI，正在部署 CI。CI 部署成功。'], false))
      .toBe('任务总结\n▶ 当前 · 测试 CI\n✓ 结果 · CI 部署成功');
  });

  it('derives a resolution key for current activity outside the fixed verb list', () => {
    expect(codexProgressSummary(null, ['开始。', '正在验收。验收已完成。'], false))
      .toBe('任务总结\n✓ 结果 · 验收已完成');
  });

  it('keeps an observed result after a future-first coordination', () => {
    expect(codexProgressSummary(null, ['started',
      'Tests failed. Deployment will start and build passed.'], true))
      .toBe('Task summary\n⚠ Blocked · Tests failed\n✓ Results · build passed');
    expect(codexProgressSummary(null, ['started', 'Deployment will start and build passed.'], true))
      .toBe('Task summary\n✓ Results · build passed');
  });

  it.each([
    'We are testing the build. Build passed.',
    "We're testing the build. Build passed.",
    'I have been testing the build. Build passed.',
    'Testing the build. Build passed.',
  ])('extracts English activity subjects through pronouns and bare gerunds: %s', update => {
    expect(codexProgressSummary(null, ['started', update], true))
      .toBe('Task summary\n✓ Results · Build passed');
  });

  it.each([
    ['等待 CI。CI 成功。', false],
    ['等待 CI。CI 全部通过。', false],
    ['Waiting for CI. CI succeeded.', true],
  ])('clears waiting for additional terminal predicates: %s', (update, en) => {
    const summary = codexProgressSummary(null, [en ? 'started' : '开始。', update], en)!;
    expect(summary).toContain(en ? '✓ Results' : '✓ 结果');
    expect(summary).not.toMatch(/○ 等待|○ Waiting/);
  });

  it('keeps independent observed status and current activity across and', () => {
    expect(codexProgressSummary(null, ['started', 'Tests failed and deployment is running.'], true))
      .toBe('Task summary\n⚠ Blocked · Tests failed\n▶ Now · deployment is running');
    expect(codexProgressSummary(null, ['started', 'Build passed and CI is running.'], true))
      .toBe('Task summary\n▶ Now · CI is running\n✓ Results · Build passed');
    expect(codexProgressSummary(null, ['started', 'Tests passed and deployment failed.'], true))
      .toBe('Task summary\n⚠ Blocked · deployment failed\n✓ Results · Tests passed');
  });

  it('resolves qualified and retry outcomes without broad substring matching', () => {
    expect(codexProgressSummary(null, ['开始。', 'CI 检查失败。CI 已通过。'], false))
      .toBe('任务总结\n✓ 结果 · CI 已通过');
    expect(codexProgressSummary(null, ['started', 'Deployment failed. the deployment retry succeeded.'], true))
      .toBe('Task summary\n✓ Results · the deployment retry succeeded');
  });

  it('resolves current and blocker atoms independently across sentences', () => {
    expect(codexProgressSummary(null, ['开始。', '测试正在运行。部署失败，测试失败。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 部署失败，测试失败');
    expect(codexProgressSummary(null, ['开始。', '测试正在运行，部署正在运行。测试失败。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 测试失败\n▶ 当前 · 部署正在运行');
  });

  it('keeps explicit terminal stop and closure as results', () => {
    expect(codexProgressSummary(null, ['开始。', '旧服务已停止运行。'], false))
      .toBe('任务总结\n✓ 结果 · 旧服务已停止运行');
    expect(codexProgressSummary(null, ['开始。', '未完成的旧任务已关闭。'], false))
      .toBe('任务总结\n✓ 结果 · 未完成的旧任务已关闭');
    expect(codexProgressSummary(null, ['started', 'The plan to deploy was approved.'], true))
      .toBe('Task summary\n✓ Results · The plan to deploy was approved');
    expect(codexProgressSummary(null, ['started', 'I verified the output and plan to deploy.'], true))
      .toBe('Task summary\n✓ Results · verified the output');
  });

  it('resolves verb-only failures and generic outcomes against current activity', () => {
    expect(codexProgressSummary(null, ['开始。', '正在构建前端。构建失败。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 构建失败');
    expect(codexProgressSummary(null, ['开始。', '正在部署。成功了。'], false))
      .toBe('任务总结\n✓ 结果 · 成功了');
    expect(codexProgressSummary(null, ['开始。', '正在部署。失败了。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 失败了');
  });

  it('does not hide a later failure behind an earlier closure', () => {
    const summary = codexProgressSummary(null, ['开始。', '部署已完成后测试失败。'], false)!;
    expect(summary).toContain('⚠ 阻碍');
    expect(summary).not.toContain('✓ 结果');
    expect(codexProgressSummary(null, ['开始。', '部署已完成并未能通过。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 部署已完成并未能通过');
    expect(codexProgressSummary(null, ['开始。', '部署已完成后测试超时。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 部署已完成后测试超时');
    expect(codexProgressSummary(null, ['开始。', '问题已解决无异常。'], false))
      .toBe('任务总结\n✓ 结果 · 问题已解决无异常');
  });

  it.each(['CI 将会完成。', 'CI 将完成。', 'CI 预计完成。', 'CI shall be updated.'])('rejects subject-first future outcomes: %s', update => {
    expect(codexProgressSummary(null, ['开始。', update], update.startsWith('CI shall'))).toBeUndefined();
  });

  it.each(['计划将会完成。', '计划将在稍后完成。'])('rejects future plans even with planning nouns: %s', update => {
    expect(codexProgressSummary(null, ['开始。', update], false)).toBeUndefined();
  });

  it('keeps observed outcomes with planning nouns or planned subjects', () => {
    expect(codexProgressSummary(null, ['开始。', '计划已失败。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 计划已失败');
    expect(codexProgressSummary(null, ['开始。', '准备已完成。'], false))
      .toBe('任务总结\n✓ 结果 · 准备已完成');
    expect(codexProgressSummary(null, ['started', 'Planned deployment completed.'], true))
      .toBe('Task summary\n✓ Results · Planned deployment completed');
    expect(codexProgressSummary(null, ['started', 'Planned deployment was deployed.'], true))
      .toBe('Task summary\n✓ Results · Planned deployment was deployed');
    expect(codexProgressSummary(null, ['started', 'Planned deployment was successful.'], true))
      .toBe('Task summary\n✓ Results · Planned deployment was successful');
  });

  it('limits approval-based waiting resolution to approval targets', () => {
    expect(codexProgressSummary(null, ['started', 'Waiting for deployment. Deployment approved.'], true))
      .toBe('Task summary\n○ Waiting · deployment\n✓ Results · Deployment approved');
    expect(codexProgressSummary(null, ['started', 'Waiting for approval. Approval granted.'], true))
      .toBe('Task summary\n✓ Results · Approval granted');
    expect(codexProgressSummary(null, ['started', 'Waiting for review. Review approved.'], true))
      .toBe('Task summary\n✓ Results · Review approved');
  });

  it('recognizes qualified success and negated terminal predicates after started', () => {
    expect(codexProgressSummary(null, ['开始。', '部署已开始并取得成功。'], false))
      .toBe('任务总结\n✓ 结果 · 部署已开始并取得成功');
    expect(codexProgressSummary(null, ['开始。', '部署已开始并未能通过。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 部署已开始并未能通过');
  });

  it.each(['CI 未在测试中。', 'CI 未在构建中。', 'CI 已不在检查中。'])('rejects negated activity nouns as current: %s', update => {
    expect(codexProgressSummary(null, ['开始。', update], false)).toBeUndefined();
  });

  it.each([
    ['仍在失败。', '仍在失败'],
    ['仍在超时。', '仍在超时'],
    ['仍在失败中。', '仍在失败中'],
    ['仍在报错。', '仍在报错'],
  ])('treats persistent failure as a blocker rather than current work: %s', (update, blocker) => {
    expect(codexProgressSummary(null, ['开始。', update], false))
      .toBe(`任务总结\n⚠ 阻碍 · ${blocker}`);
  });

  it('resolves permission blockers only for matching recovery subjects', () => {
    expect(codexProgressSummary(null, ['开始。', '权限不足。权限已恢复。'], false))
      .toBe('任务总结\n✓ 结果 · 权限已恢复');
    expect(codexProgressSummary(null, ['开始。', '权限不足。测试通过。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 权限不足\n✓ 结果 · 测试通过');
    expect(codexProgressSummary(null, ['开始。', '未授权。授权已恢复。'], false))
      .toBe('任务总结\n✓ 结果 · 授权已恢复');
    expect(codexProgressSummary(null, ['started', 'Permission denied. Permission granted.'], true))
      .toBe('Task summary\n✓ Results · Permission granted');
  });

  it.each([
    'Checking on CI. CI passed.',
    'Looking at logs. Logs passed.',
    'Searching for CI. CI passed.',
  ])('strips phrasal verb prepositions from English activity subjects: %s', update => {
    expect(codexProgressSummary(null, ['started', update], true))
      .toBe('Task summary\n✓ Results · ' + update.split('. ')[1]!.replace(/\.$/, ''));
  });

  it('requires a positive, matching approval outcome to clear waiting', () => {
    expect(codexProgressSummary(null, ['started', 'Waiting for approval. Approval not granted.'], true))
      .toBe('Task summary\n○ Waiting · approval');
    expect(codexProgressSummary(null, ['started', 'Waiting for review. CI approved.'], true))
      .toBe('Task summary\n○ Waiting · review\n✓ Results · CI approved');
    expect(codexProgressSummary(null, ['started', 'Waiting for review. Review approved.'], true))
      .toBe('Task summary\n✓ Results · Review approved');
  });

  it('handles planned and plan-to negation before terminal exceptions', () => {
    expect(codexProgressSummary(null, ['started', 'Planned deployment was not completed.'], true))
      .toBeUndefined();
    expect(codexProgressSummary(null, ['started', 'The plan to deploy failed.'], true))
      .toBe('Task summary\n⚠ Blocked · The plan to deploy failed');
    expect(codexProgressSummary(null, ['started', 'Planned deployment completed.'], true))
      .toBe('Task summary\n✓ Results · Planned deployment completed');
  });

  it('does not hide a different subject failure behind a later closure', () => {
    const summary = codexProgressSummary(null, ['开始。', '测试失败后部署已完成。'], false)!;
    expect(summary).toContain('⚠ 阻碍');
    expect(summary).not.toContain('✓ 结果');
    expect(codexProgressSummary(null, ['开始。', '此前失败的测试已全部通过。'], false))
      .toBe('任务总结\n✓ 结果 · 此前失败的测试已全部通过');
  });

  it('preserves observed main clauses around future plans', () => {
    expect(codexProgressSummary(null, ['started', 'After CI passed, I will deploy.'], true))
      .toBe('Task summary\n✓ Results · After CI passed\n○ Next · deploy');
    expect(codexProgressSummary(null, ['started', 'I will update docs once CI passes.'], true))
      .toBeUndefined();
  });

  it('inherits the preceding failure subject for causal segments', () => {
    expect(codexProgressSummary(null, ['开始。', 'CI 失败，因为构建超时。CI 已通过。'], false))
      .toBe('任务总结\n✓ 结果 · CI 已通过');
    expect(codexProgressSummary(null, ['开始。', 'CI 失败，因为构建超时。部署成功。'], false))
      .toBe('任务总结\n⚠ 阻碍 · CI 失败，因为构建超时\n✓ 结果 · 部署成功');
  });

  it('does not clear unrelated blockers for a generic error recovery', () => {
    expect(codexProgressSummary(null, ['开始。', '部署失败且权限不足。错误已解决。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 部署失败且权限不足\n✓ 结果 · 错误已解决');
    expect(codexProgressSummary(null, ['开始。', '部署失败。部署已解决。'], false))
      .toBe('任务总结\n✓ 结果 · 部署已解决');
  });

  it('treats started as attributive rather than ongoing when followed by 的', () => {
    expect(codexProgressSummary(null, ['开始。', '已启动的构建失败。'], false))
      .toBe('任务总结\n⚠ 阻碍 · 已启动的构建失败');
    expect(codexProgressSummary(null, ['开始。', '已启动构建。'], false))
      .toBe('任务总结\n▶ 当前 · 已启动构建');
  });

  it('does not treat soon or 随后 alone as future intent', () => {
    expect(codexProgressSummary(null, ['started', 'The build passed soon afterwards.'], true))
      .toBe('Task summary\n✓ Results · The build passed soon afterwards');
    expect(codexProgressSummary(null, ['started', 'The build will fail soon afterwards.'], true))
      .toBeUndefined();
    expect(codexProgressSummary(null, ['开始。', '随后测试已通过。'], false))
      .toBe('任务总结\n✓ 结果 · 随后测试已通过');
    expect(codexProgressSummary(null, ['开始。', '随后我会部署。'], false))
      .toBe('任务总结\n○ 下一步 · 部署');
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
});
