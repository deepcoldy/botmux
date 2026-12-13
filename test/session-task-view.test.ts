import { describe, expect, it } from 'vitest';
import { sessionTaskStatusText, sessionTaskTone, matchesStatusFilter, sessionWaitingText, sessionTaskCardLine } from '../src/dashboard/web/session-task-view.js';
import { deriveKanbanColumn } from '../src/dashboard/web/kanban-model.js';
import { deriveDisplayTaskStatus } from '../src/core/session-task-status.js';
import { Store } from '../src/dashboard/web/store.js';
import { t } from '../src/dashboard/web/ui.js';

// 行为断言：restoreFailed 是本次 daemon 启动的内存诊断标记，只应在会话仍未
// 关闭时顶替表格状态文案；关闭后的行（含 SSE update 浅合并后残留标记的客户端
// 缓存行）必须回到正常的关闭状态文案。
describe('sessionTaskStatusText startup restore-failure marker', () => {
  const failureLabel = t('sessions.restoreFailed');
  const closedLabel = t('sessions.task.closed');
  const dormantSuffix = t('sessions.status.dormant');
  const idleLabel = t('sessions.task.idle');

  it('shows the restore-failure wording for every non-closed row status', () => {
    for (const status of ['idle', 'dormant', 'active', 'working'] as const) {
      expect(sessionTaskStatusText({ restoreFailed: true, status })).toBe(failureLabel);
    }
  });

  it('falls back to the closed wording when the row is closed even if the marker lingers', () => {
    const text = sessionTaskStatusText({ restoreFailed: true, status: 'closed' });
    expect(text).toBe(closedLabel);
    expect(text).not.toContain(failureLabel);
  });

  it('keeps deriving the normal dormant status text without the marker', () => {
    expect(sessionTaskStatusText({ status: 'dormant' })).toBe(`${idleLabel} · ${dormantSuffix}`);
  });
});

// Kimi 复审 P2-2：带已交付 lastTurn 的休眠失败行曾被列归属/色调/筛选当成
// Done/已交付，与失败文案矛盾。restoreFailed 必须在 closed/queued/有效手动列
// 的既定优先级之后，统一按 needs_you（需要你）语义参与列、tone 与筛选。
describe('restoreFailed task semantics are consistent across column/tone/filter', () => {
  const deliveredFailed = {
    status: 'dormant',
    restoreFailed: true,
    lastTurn: { turnId: 't1', outcome: 'delivered', at: Date.now() - 48 * 60 * 60_000 },
  };

  it('derives a needs_you display task status for a delivered dormant failure row', () => {
    expect(deriveDisplayTaskStatus(deliveredFailed).kind).toBe('needs_you');
  });

  it('places the failure row in the needs-you column rather than Done', () => {
    expect(deriveKanbanColumn(deliveredFailed)).toBe('in_review');
  });

  it('uses the need tone for the table badge', () => {
    expect(sessionTaskTone(deliveredFailed)).toBe('need');
  });

  it('matches the needs_you filter and no longer matches delivered', () => {
    expect(matchesStatusFilter(deliveredFailed, 'needs_you')).toBe(true);
    expect(matchesStatusFilter(deliveredFailed, 'delivered')).toBe(false);
  });

  it('keeps closed rows on closed semantics even if the marker lingers', () => {
    const closed = { status: 'closed', restoreFailed: true };
    expect(deriveDisplayTaskStatus(closed).kind).toBe('closed');
    expect(deriveKanbanColumn(closed)).toBe('done');
    expect(sessionTaskTone(closed)).toBe('closed');
    expect(matchesStatusFilter(closed, 'closed')).toBe(true);
    expect(sessionTaskStatusText(closed)).toBe(t('sessions.task.closed'));
  });

  it('keeps queued precedence in the backlog column', () => {
    expect(deriveKanbanColumn({ status: 'idle', restoreFailed: true, queued: true })).toBe('backlog');
  });

  it('keeps a valid manual column placement ahead of the failure default', () => {
    const manual = { status: 'dormant', restoreFailed: true, kanbanColumn: 'in_progress', kanbanColumnAt: Date.now() };
    expect(deriveKanbanColumn(manual)).toBe('in_progress');
  });
});

// Kimi 复审 P2-1：close→resume 生命周期里，客户端缓存经 session.update 浅合并
// 会保留旧 restoreFailed:true；lifecycle patch 必须显式下发 null 清除字段
// （resume 现在推送完整的 session.spawned 行，不再依赖 patch），Store 合并后
// 标记为假值，失败文案不得在 active 会话上重现。
describe('Store clears a stale restoreFailed marker via lifecycle patches', () => {
  it('applies restoreFailed:null on close and resume patches so the label cannot return', () => {
    const store = new Store();
    store.sessions.set('s1', { sessionId: 's1', status: 'closed', restoreFailed: true } as any);

    store.applySse('session.update', {
      sessionId: 's1',
      patch: { status: 'closed', restoreFailed: null },
    });
    expect((store.sessions.get('s1') as any).restoreFailed).toBeNull();

    store.applySse('session.update', {
      sessionId: 's1',
      patch: { status: 'active', closedAt: null, restoreFailed: null },
    });
    const row = store.sessions.get('s1') as any;
    expect(row.status).toBe('active');
    expect(row.restoreFailed).toBeFalsy();
    expect(sessionTaskStatusText(row)).not.toBe(t('sessions.restoreFailed'));
  });
});

describe('sessionWaitingText queued CLI input', () => {
  it('shows queued input instead of an unqualified idle label', () => {
    const waiting = { reason: 'cli_input' as const, sinceMs: 1_000, observedAtMs: 5_000, elapsedSeconds: 4 };
    expect(sessionWaitingText(waiting, 5_000))
      .toBe(`${t('sessions.wait.cli_input')} · ${t('sessions.wait.elapsed', { seconds: 4 })}`);
    expect(sessionTaskStatusText({ status: 'idle', inputPending: true, waiting }, 5_000))
      .toBe(`${t('sessions.wait.cli_input')} · ${t('sessions.wait.elapsed', { seconds: 4 })}`);
  });
});

// Pending / Steer / Queued 三个精确状态，Dashboard 表格徽标与看板卡片行共用
// sessionWaitingText，且 0 秒首拍不拼接计时前缀。
describe('sessionWaitingText previous_turn dispatch states', () => {
  const now = 5_000;
  const waiting = (state: 'pending' | 'steer' | 'queued', elapsedSeconds = 4) => ({
    reason: 'previous_turn' as const,
    sinceMs: 1_000,
    observedAtMs: 5_000,
    elapsedSeconds,
    dispatch: { state, cliId: 'codex' },
  });

  it.each(['pending', 'steer', 'queued'] as const)('renders the %s dispatch label with elapsed', state => {
    const expected = `${t(`sessions.wait.dispatch.${state}`)} · ${t('sessions.wait.elapsed', { seconds: 4 })}`;
    expect(sessionWaitingText(waiting(state), now)).toBe(expected);
  });

  it('omits the elapsed prefix on the zero-second first observation', () => {
    const raw = { reason: 'previous_turn' as const, sinceMs: now, observedAtMs: now, elapsedSeconds: 0,
      dispatch: { state: 'pending' as const } };
    expect(sessionWaitingText(raw, now)).toBe(t('sessions.wait.dispatch.pending'));
  });

  it('falls back to the generic previous_turn label for legacy payloads without dispatch', () => {
    const legacy = { reason: 'previous_turn' as const, sinceMs: 1_000, observedAtMs: 5_000, elapsedSeconds: 4 };
    expect(sessionWaitingText(legacy, now))
      .toBe(`${t('sessions.wait.previous_turn')} · ${t('sessions.wait.elapsed', { seconds: 4 })}`);
  });

  it('feeds the dispatch label into the kanban card task line', () => {
    const line = sessionTaskCardLine({ kind: 'working' } as any, now, undefined, waiting('steer'));
    expect(line).not.toBeNull();
    expect(line?.label).toBe(`${t('sessions.wait.dispatch.steer')} · ${t('sessions.wait.elapsed', { seconds: 4 })}`);
    expect(line?.tone).toBe('work');
  });

  it('keeps the closed-row guard for dispatch waits', () => {
    expect(sessionTaskCardLine({ kind: 'closed' } as any, now, undefined, waiting('queued'))).toBeNull();
    expect(sessionTaskStatusText({ status: 'closed', waiting: waiting('queued') }, now)).toBe(t('sessions.task.closed'));
  });
});
