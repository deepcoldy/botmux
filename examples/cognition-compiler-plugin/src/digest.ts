import { evaluateAttentionBudget } from './budget.js';
import { sanitizeSingleLine, scrubText } from './security.js';
import {
  ACTIVE_OPEN_LOOP_STATUSES,
  type AttentionBudgetPolicy,
  type DigestPreview,
  type OpenLoopRecord,
  type PersistedState,
} from './types.js';

const ACTIVE_SET = new Set<string>(ACTIVE_OPEN_LOOP_STATUSES);

const KIND_WEIGHT: Record<string, number> = {
  contradiction: 50,
  question: 40,
  commitment: 35,
  watch: 20,
  opportunity: 10,
};

const STATUS_WEIGHT: Record<string, number> = {
  escalated: 100,
  waiting_human: 30,
  watching: 15,
  nudged: 5,
};

function loopPriority(loop: OpenLoopRecord, nowMs: number): number {
  let score = (STATUS_WEIGHT[loop.status] ?? 0) + (KIND_WEIGHT[loop.kind] ?? 0);
  if (loop.dueAt) {
    const dueMs = Date.parse(loop.dueAt);
    if (Number.isFinite(dueMs)) {
      if (dueMs <= nowMs) score += 80;
      else if (dueMs - nowMs <= 24 * 3600_000) score += 25;
    }
  }
  return score;
}

export function selectDigestLoops(
  loops: readonly OpenLoopRecord[],
  maxItems: number,
  now: Date = new Date(),
): OpenLoopRecord[] {
  const limit = Math.max(1, Math.min(3, Math.floor(maxItems)));
  const nowMs = now.getTime();
  return loops
    .filter((loop) => {
      if (!ACTIVE_SET.has(loop.status)) return false;
      if (loop.snoozedUntil) {
        const untilMs = Date.parse(loop.snoozedUntil);
        if (Number.isFinite(untilMs) && untilMs > nowMs) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const diff = loopPriority(b, nowMs) - loopPriority(a, nowMs);
      if (diff !== 0) return diff;
      return b.updatedAt.localeCompare(a.updatedAt);
    })
    .slice(0, limit);
}

export function buildDigestCardJson(input: {
  items: readonly OpenLoopRecord[];
  policy: AttentionBudgetPolicy;
  trustLevel: string;
  isShadow: boolean;
  salt?: string;
}): Record<string, unknown> {
  const { items, policy, trustLevel, isShadow, salt } = input;
  const elements: Array<Record<string, unknown>> = [
    {
      tag: 'markdown',
      content: isShadow
        ? `**Shadow 预览（${trustLevel}，未发送）** · 共选出 ${items.length} 条待确认事项。`
        : `**${trustLevel} 认知确认简报** · 本次最多推送 ${items.length} 条高优先级事项，请点击按钮反馈。`,
    },
  ];

  for (let i = 0; i < items.length; i += 1) {
    const loop = items[i]!;
    const safeTitle = sanitizeSingleLine(scrubText(loop.title, { salt, stripHostPaths: true }), 160);
    const safeHypothesis = loop.hypothesis
      ? sanitizeSingleLine(scrubText(loop.hypothesis, { salt, stripHostPaths: true }), 260)
      : '暂无假设说明';
    const evidenceSummary = loop.evidenceRefs && loop.evidenceRefs.length > 0
      ? loop.evidenceRefs
        .slice(0, 3)
        .map((ref) => sanitizeSingleLine(scrubText(ref, { salt, stripHostPaths: true }), 80))
        .join(', ')
      : '无';

    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: [
        `**${i + 1}. [${loop.kind}] ${safeTitle}**`,
        `状态：\`${loop.status}\`${loop.dueAt ? ` · 截止：\`${sanitizeSingleLine(loop.dueAt, 32)}\`` : ''}`,
        `摘要：${safeHypothesis}`,
        `证据：${evidenceSummary}`,
      ].join('\n'),
    });

    const buttons: Array<Record<string, unknown>> = [
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '确认采纳' },
        type: 'primary',
        size: 'small',
        behaviors: [
          {
            type: 'callback',
            value: {
              action: 'botmux.micro_feedback.accepted',
              targetId: loop.loopId,
            },
          },
        ],
      },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '稍后提醒' },
        type: 'default',
        size: 'small',
        behaviors: [
          {
            type: 'callback',
            value: {
              action: 'botmux.micro_feedback.snoozed',
              targetId: loop.loopId,
              snoozeMinutes: policy.snoozeMinutes,
            },
          },
        ],
      },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '太吵忽略' },
        type: 'danger',
        size: 'small',
        behaviors: [
          {
            type: 'callback',
            value: {
              action: 'botmux.micro_feedback.dismissed_noisy',
              targetId: loop.loopId,
            },
          },
        ],
      },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '纠正结论' },
        type: 'default',
        size: 'small',
        behaviors: [
          {
            type: 'callback',
            value: {
              action: 'botmux.micro_feedback.corrected',
              targetId: loop.loopId,
            },
          },
        ],
      },
    ];

    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: 'small',
      columns: buttons.map((btn) => ({
        tag: 'column',
        width: 'auto',
        elements: [btn],
      })),
    });
  }

  return {
    schema: '2.0',
    config: {
      wide_screen_mode: true,
    },
    header: {
      template: isShadow ? 'grey' : trustLevel === 'L2' ? 'orange' : 'blue',
      title: {
        tag: 'plain_text',
        content: isShadow
          ? `认知简报 Shadow 预览 (${items.length})`
          : `认知确认卡片 (${items.length})`,
      },
    },
    body: {
      elements,
    },
  };
}

export function buildDigestPreview(input: {
  state: PersistedState;
  policy: AttentionBudgetPolicy;
  loops: readonly OpenLoopRecord[];
  salt?: string;
  now?: Date;
}): DigestPreview {
  const now = input.now ?? new Date();
  const decision = evaluateAttentionBudget(input.state, input.policy, now);
  const items = selectDigestLoops(input.loops, input.policy.maxItemsPerDigest, now);
  if (items.length === 0) {
    return {
      trustLevel: input.state.trustLevel,
      allowed: false,
      delivery: input.state.trustLevel === 'L0' ? 'shadow' : decision.delivery,
      reason: 'no_active_loops',
      cardJson: null,
      items: [],
    };
  }
  const isShadow = input.state.trustLevel === 'L0' || decision.delivery === 'shadow';
  const cardJson = buildDigestCardJson({
    items,
    policy: input.policy,
    trustLevel: input.state.trustLevel,
    isShadow,
    salt: input.salt,
  });
  return {
    trustLevel: input.state.trustLevel,
    allowed: decision.allowed,
    delivery: decision.delivery,
    reason: decision.reason,
    cardJson,
    items,
  };
}
