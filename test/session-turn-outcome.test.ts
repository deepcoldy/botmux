import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = {
  stored: new Map<string, { status: string }>(),
  failNextUpdate: false,
  writes: [] as unknown[],
  rows: new Map<string, Record<string, unknown>>(),
};

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/config.js', () => ({ config: { session: { dataDir: '/nonexistent-test-data-dir' } } }));
vi.mock('../src/services/session-store.js', () => ({
  getSession: (id: string) => h.stored.get(id),
  updateSession: (session: { sessionId: string; lastTurn?: unknown }) => {
    if (h.failNextUpdate) {
      h.failNextUpdate = false;
      throw new Error('disk full');
    }
    h.writes.push(structuredClone(session.lastTurn));
    h.rows.set(session.sessionId, structuredClone(session));
  },
}));

import { dashboardEventBus } from '../src/core/dashboard-events.js';
import { beginFinalOutputDelivery } from '../src/core/final-output-delivery-drain.js';
import { deriveSessionTaskStatus } from '../src/core/session-task-status.js';
import {
  classifyTurnOutcome,
  excludedTurnActivityAt,
  holdLastTurnThrough,
  isMaintenanceTurnId,
  isTurnOutcomeExcluded,
  nextTurnInputOrder,
  noteTurnInputActivity,
  noteDiagnosticFinal,
  noteExplicitTaskReceipt,
  noteFinalOutputReceipt,
  noteHumanTurnBlockResolved,
  noteFinalReplyText,
  noteLateFinalReply,
  noteTurnBlocked,
  noteTurnBlockedAndSettle,
  recoverTurnDeliveryBlocksFromMarkers,
  noteTurnStarted,
  NO_TRANSCRIPT_START_ERROR_CODE,
  readFinalSendPreview,
  recordTurnOutcome,
  recordUnstartedTurnExpiry,
  turnFinalText,
} from '../src/core/turn-outcome.js';
import { recordTurnAbsorption } from '../src/core/turn-absorption-state.js';
import { nextStepIo } from '../src/core/next-step-io.js';
import { messages as zhMessages } from '../src/i18n/zh.js';
import type { DaemonSession } from '../src/core/types.js';
import { onSessionTaskEvent, type SessionTaskEvent } from '../src/core/session-task-events.js';
import { markPassthroughActivity, publishAttentionPatch } from '../src/core/session-activity.js';
import { activeManualColumn, deriveKanbanColumn } from '../src/dashboard/web/kanban-model.js';
import { Aggregator } from '../src/dashboard/aggregator.js';
import { bulkDashboardRowOptions, composeRowFromPersistedActive } from '../src/core/dashboard-rows.js';

const dataDir = mkdtempSync(join(tmpdir(), 'turn-outcome-'));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

let clock = 1_800_000_000_000;
const now = () => clock;

function makeDs(sessionId: string, extra: Record<string, unknown> = {}): DaemonSession {
  h.stored.set(sessionId, { status: 'active' });
  return {
    session: { sessionId, status: 'active', ...extra },
    lastMessageAt: clock - 1_000,
  } as unknown as DaemonSession;
}

const patches: Array<{ sessionId: string; patch: Record<string, unknown> }> = [];
dashboardEventBus.subscribe(event => {
  if (event.type === 'session.update' && 'lastTurn' in ((event.body as { patch?: object }).patch ?? {})) patches.push(event.body as never);
});
const taskEvents: SessionTaskEvent[] = [];
onSessionTaskEvent(e => { taskEvents.push(e); });

beforeEach(() => {
  h.stored.clear();
  h.writes.length = 0;
  h.rows.clear();
  h.failNextUpdate = false;
  patches.length = 0;
  taskEvents.length = 0;
  clock += 60_000;
});

describe('classifyTurnOutcome', () => {
  it('completed is delivered only with a final reply receipt', () => {
    expect(classifyTurnOutcome({ turnId: 't', status: 'completed' }, { recoveryHandled: false, finalDelivered: true })).toBe('delivered');
    expect(classifyTurnOutcome({ turnId: 't', status: 'completed' }, { recoveryHandled: false, finalDelivered: false })).toBe('no_output');
  });

  it('failures the group is told about are interrupted; recovery-owned and user aborts are not', () => {
    expect(classifyTurnOutcome({ turnId: 't', status: 'failed', errorCode: 'api_error' }, { recoveryHandled: false, finalDelivered: false })).toBe('interrupted');
    expect(classifyTurnOutcome({ turnId: 't', status: 'failed' }, { recoveryHandled: true, finalDelivered: false })).toBe('no_output');
    expect(classifyTurnOutcome({ turnId: 't', status: 'cancelled' }, { recoveryHandled: false, finalDelivered: false })).toBe('no_output');
    expect(classifyTurnOutcome({ turnId: 't', status: 'ambiguous', errorCode: 'pi_turn_aborted' }, { recoveryHandled: false, finalDelivered: false })).toBe('no_output');
    expect(classifyTurnOutcome({ turnId: 't', status: 'ambiguous' }, { recoveryHandled: false, finalDelivered: false })).toBe('interrupted');
  });
});

describe('recordTurnOutcome', () => {
  it('waits for the daemon final delivery of the same turn before deciding', async () => {
    const ds = makeDs('s-drain');
    let delivered = false;
    const finish = beginFinalOutputDelivery(ds, 't1');
    const pending = recordTurnOutcome(ds, { turnId: 't1', status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => delivered, now, dataDir,
    });
    await new Promise(r => setTimeout(r, 5));
    expect(ds.session.lastTurn).toBeUndefined();
    noteFinalReplyText(ds, 't1', '## 已修好登录超时\n细节…');
    delivered = true;
    finish();
    const lastTurn = await pending;
    expect(lastTurn).toEqual({ turnId: 't1', outcome: 'delivered', at: clock, summary: '已修好登录超时' });
    expect(ds.session.lastTurn).toEqual(lastTurn);
    expect(h.writes).toEqual([lastTurn]);
    expect(patches).toEqual([{ sessionId: 's-drain', patch: { lastTurn, backgroundOnly: null } }]);
  });

  it('records no output when the final reply never lands within the wait', async () => {
    const ds = makeDs('s-timeout');
    beginFinalOutputDelivery(ds, 't1');
    const lastTurn = await recordTurnOutcome(ds, { turnId: 't1', status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => false, drainTimeoutMs: 20, dataDir,
    });
    expect(lastTurn?.outcome).toBe('no_output');
    expect(deriveSessionTaskStatus({ status: 'idle', lastTurn }).kind).toBe('idle');
  });

  it('an older terminal finishing its wait late does not overwrite a newer turn', async () => {
    const ds = makeDs('s-seq');
    const finish = beginFinalOutputDelivery(ds, 't1');
    const older = recordTurnOutcome(ds, { turnId: 't1', status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => true, now, dataDir,
    });
    const newer = await recordTurnOutcome(ds, { turnId: 't2', status: 'failed', errorCode: 'api_error' }, {
      recoveryHandled: false, isFinalDelivered: () => false, now, dataDir,
    });
    finish();
    expect(await older).toBeUndefined();
    expect(newer).toMatchObject({ turnId: 't2', outcome: 'interrupted', errorCode: 'api_error' });
    expect(ds.session.lastTurn).toEqual(newer);
  });

  it('does not write into a session that closed while waiting', async () => {
    const ds = makeDs('s-closed');
    const finish = beginFinalOutputDelivery(ds, 't1');
    const pending = recordTurnOutcome(ds, { turnId: 't1', status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => true, now, dataDir,
    });
    h.stored.set('s-closed', { status: 'closed' });
    finish();
    expect(await pending).toBeUndefined();
    expect(ds.session.lastTurn).toBeUndefined();
    expect(h.writes).toEqual([]);
    expect(patches).toEqual([]);
  });

  it('rolls back the in-memory result when saving fails', async () => {
    const previous = { turnId: 't0', outcome: 'delivered', at: clock - 5 };
    const ds = makeDs('s-fail', { lastTurn: previous });
    h.failNextUpdate = true;
    const lastTurn = await recordTurnOutcome(ds, { turnId: 't1', status: 'failed' }, {
      recoveryHandled: false, isFinalDelivered: () => false, now, dataDir,
    });
    expect(lastTurn).toBeUndefined();
    expect(ds.session.lastTurn).toEqual(previous);
    expect(patches).toEqual([]);
  });

  it('falls back to the final send preview recorded for the same turn', async () => {
    const ds = makeDs('s-preview');
    mkdirSync(join(dataDir, 'turn-sends'), { recursive: true });
    writeFileSync(join(dataDir, 'turn-sends', 's-preview.jsonl'), [
      JSON.stringify({ turnId: 't1', responseKind: 'progress', previewText: '进度' }),
      JSON.stringify({ turnId: 't1', responseKind: 'final', previewText: '**结论**：可以合入\nLinux 分片仍失败' }),
      JSON.stringify({ turnId: 't0', responseKind: 'final', previewText: '上一轮' }),
      '{"turnId":"t1","respo',
    ].join('\n'));
    expect(turnFinalText(ds, 't1', dataDir)).toBe('**结论**：可以合入\nLinux 分片仍失败');
    expect(readFinalSendPreview(dataDir, 's-preview', 't1')).toBe('结论：可以合入');
    expect(readFinalSendPreview(dataDir, 's-preview', 't9')).toBeUndefined();
    expect(readFinalSendPreview(dataDir, 's-missing', 't1')).toBeUndefined();
    const lastTurn = await recordTurnOutcome(ds, { turnId: 't1', status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => true, now, dataDir,
    });
    expect(lastTurn?.summary).toBe('结论：可以合入');
  });

  it('passes the delivered multiline reply to Codex next-step generation', () => {
    const turnId = 'om_next_context';
    const ds = makeDs('s-next-context');
    const send = vi.fn(() => true);
    Object.assign(ds, {
      initConfig: { cliId: 'codex' }, worker: { connected: true, send }, currentTurnId: turnId,
      lastTurnTerminalTurnId: turnId, lastTurnTerminalDispatchAttempt: 3, lastTurnTerminalStatus: 'completed',
    });
    const answer = '已完成。\nLinux 分片仍失败。\n请先查看失败日志。';
    noteFinalReplyText(ds, turnId, answer);
    expect(nextStepIo.requestSuggestion?.(ds, turnId, 3)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const [request] = send.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(request).toMatchObject({ type: 'request_next_step', turnId, dispatchAttempt: 3, answer });
  });

  it('a completed turn whose only final is the empty-completion diagnostic is not delivered', async () => {
    const ds = makeDs('s-diag');
    noteDiagnosticFinal(ds, 't1');
    const lastTurn = await recordTurnOutcome(ds, { turnId: 't1', status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => true, now, dataDir,
    });
    expect(lastTurn?.outcome).toBe('no_output');
    // 模型自己的最终回复晚到，仍然补登成已交付。
    expect(noteLateFinalReply(ds, 't1', { now, dataDir })?.outcome).toBe('delivered');
  });

  it('a diagnostic after the real answer of the same turn does not take the receipt away', async () => {
    const ds = makeDs('s-diag-after');
    noteFinalReplyText(ds, 't1', '结论：可以合入');
    noteDiagnosticFinal(ds, 't1');
    const lastTurn = await recordTurnOutcome(ds, { turnId: 't1', status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => true, now, dataDir,
    });
    expect(lastTurn).toMatchObject({ outcome: 'delivered', summary: '结论：可以合入' });
  });

  it('the summary of a reply recovered after restart skips the recovery notice line', async () => {
    const ds = makeDs('s-restored');
    noteFinalReplyText(ds, 't1', `${zhMessages['worker.bridge_restored_turn_notice']}\n\n## 登录超时已修好`);
    const lastTurn = await recordTurnOutcome(ds, { turnId: 't1', status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => true, now, dataDir,
    });
    expect(lastTurn?.summary).toBe('登录超时已修好');
  });

  it('a turn that ends with no output and no new message keeps the current result', async () => {
    const delivered = { turnId: 't1', outcome: 'delivered', at: clock - 10, summary: '上一轮结论' };
    const ds = makeDs('s-keepalive', { lastTurn: delivered });
    expect(await recordTurnOutcome(ds, { turnId: 'local-keepalive', status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => false, now, dataDir,
    })).toBeUndefined();
    expect(ds.session.lastTurn).toEqual(delivered);
    expect(h.writes).toEqual([]);
  });

  it('after a new message a no-output turn does replace the old result', async () => {
    const ds = makeDs('s-new-input', { lastTurn: { turnId: 't1', outcome: 'delivered', at: clock - 10 } });
    ds.lastMessageAt = clock - 5;
    const lastTurn = await recordTurnOutcome(ds, { turnId: 't2', status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => false, now, dataDir,
    });
    expect(lastTurn).toMatchObject({ turnId: 't2', outcome: 'no_output' });
  });

  it('a held-back no-output turn is still upgraded when its final reply arrives late', async () => {
    const ds = makeDs('s-held-late', { lastTurn: { turnId: 't1', outcome: 'delivered', at: clock - 10 } });
    await recordTurnOutcome(ds, { turnId: 'scheduled-1', status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => false, now, dataDir,
    });
    noteFinalReplyText(ds, 'scheduled-1', '定时巡检：一切正常');
    expect(noteLateFinalReply(ds, 'scheduled-1', { now, dataDir })).toMatchObject({
      turnId: 'scheduled-1', outcome: 'delivered', summary: '定时巡检：一切正常',
    });
  });

  it('skips meeting receiver sessions', async () => {
    const ds = makeDs('s-vc', { vcMeetingReceiver: true });
    expect(await recordTurnOutcome(ds, { turnId: 't1', status: 'failed' }, {
      recoveryHandled: false, isFinalDelivered: () => false, now, dataDir,
    })).toBeUndefined();
  });

  it('a follow-up that started before the previous result settled replaces it even with no output', async () => {
    const ds = makeDs('s-follow-up');
    noteTurnStarted(ds, 't1', clock - 30);
    const finish = beginFinalOutputDelivery(ds, 't1');
    const first = recordTurnOutcome(ds, { turnId: 't1', status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => true, now, dataDir,
    });
    // 上一轮还在等投递落地时，用户追发了一句，开了新一轮。
    ds.lastMessageAt = clock - 5;
    noteTurnStarted(ds, 't2', clock - 5);
    finish();
    expect(await first).toMatchObject({ turnId: 't1', outcome: 'delivered', startedAt: clock - 30, at: clock });
    clock += 1_000;
    const second = await recordTurnOutcome(ds, { turnId: 't2', status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => false, now, dataDir,
    });
    expect(second).toEqual({ turnId: 't2', outcome: 'no_output', at: clock, startedAt: clock - 1_005 });
    expect(deriveSessionTaskStatus({ status: 'idle', lastMessageAt: ds.lastMessageAt, lastTurn: second }).kind).toBe('idle');
  });

  it('a turn started after the current result with no new message is still held back', async () => {
    const delivered = { turnId: 't1', outcome: 'delivered', at: clock - 10, summary: '上一轮结论' };
    const ds = makeDs('s-later-start', { lastTurn: delivered });
    noteTurnStarted(ds, 'scheduled-2', clock - 5);
    expect(await recordTurnOutcome(ds, { turnId: 'scheduled-2', status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => false, now, dataDir,
    })).toBeUndefined();
    expect(ds.session.lastTurn).toEqual(delivered);
  });
});

describe('recordUnstartedTurnExpiry', () => {
  const TURN = 'om_lease_expiry';
  const expiryDs = (extra: Record<string, unknown> = {}): DaemonSession => {
    const ds = makeDs('s-expiry', extra);
    ds.currentTurnId = TURN;
    return ds;
  };
  const claim = (overrides: { turnId?: string; dispatchAttempt?: number } = {}) => ({ turnId: TURN, now, ...overrides });

  it('persists interrupted/no_transcript_start for the exact current ordinary turn and surfaces as needs_you', () => {
    const ds = expiryDs({ chatId: 'oc_a' });
    noteTurnStarted(ds, TURN, clock - 400);
    const lastTurn = recordUnstartedTurnExpiry(ds, claim());
    expect(lastTurn).toEqual({
      turnId: TURN, outcome: 'interrupted', at: clock, startedAt: clock - 400,
      errorCode: NO_TRANSCRIPT_START_ERROR_CODE,
    });
    expect(ds.session.lastTurn).toEqual(lastTurn);
    expect(h.writes).toEqual([lastTurn]);
    expect(patches).toEqual([{ sessionId: 's-expiry', patch: { lastTurn, backgroundOnly: null } }]);
    expect(taskEvents).toEqual([{ chatId: 'oc_a', sessionId: 's-expiry' }]);
    // 证据只有允许名单里的错误码：不持久化任何终端画面/摘要内容。
    expect(lastTurn).not.toHaveProperty('summary');
    expect(deriveSessionTaskStatus({ status: 'idle', lastMessageAt: ds.lastMessageAt, lastTurn }))
      .toMatchObject({ kind: 'needs_you', reason: 'interrupted', detail: NO_TRANSCRIPT_START_ERROR_CODE });
  });

  it('omits startedAt when the turn start was never observed', () => {
    const ds = expiryDs();
    const lastTurn = recordUnstartedTurnExpiry(ds, claim());
    expect(lastTurn).toMatchObject({ turnId: TURN, outcome: 'interrupted', errorCode: NO_TRANSCRIPT_START_ERROR_CODE });
    expect(lastTurn).not.toHaveProperty('startedAt');
  });

  it('refuses meeting receiver sessions and empty turn ids', () => {
    const vc = expiryDs({ vcMeetingReceiver: true });
    expect(recordUnstartedTurnExpiry(vc, claim())).toBeUndefined();
    const ds = expiryDs();
    expect(recordUnstartedTurnExpiry(ds, { turnId: '', now })).toBeUndefined();
    expect(h.writes).toEqual([]);
    expect(ds.session.lastTurn).toBeUndefined();
  });

  it('never settles excluded turns (maintenance, wait, async, HTTP, idle auto-compact)', () => {
    const cases: Array<[string, (ds: DaemonSession) => void, string]> = [
      ['auto-compact:lx1', () => undefined, 'maintenance id'],
      [TURN, ds => { ds.pendingWaitPromises = new Map([[TURN, {}]]); }, 'wait promise'],
      [TURN, ds => { ds.asyncTriggerResults = new Map([[TURN, {}]]); }, 'async trigger'],
      [TURN, ds => { ds.settledHttpTerminalTurns = new Set([TURN]); }, 'settled HTTP'],
      [TURN, ds => { ds.session.idleAutoCompact = { inFlight: { turnId: TURN, at: clock } }; }, 'idle compact in-flight'],
      [TURN, ds => { ds.idleAutoCompactDispatchedTurnId = TURN; }, 'dispatched idle compact'],
    ];
    for (const [turnId, arrange, label] of cases) {
      const ds = expiryDs();
      ds.currentTurnId = turnId;
      arrange(ds);
      expect(recordUnstartedTurnExpiry(ds, { turnId, now }), label).toBeUndefined();
    }
    expect(h.writes).toEqual([]);
  });

  it('only settles the exact current turn', () => {
    const ds = expiryDs();
    ds.currentTurnId = 'om_some_other_turn';
    expect(recordUnstartedTurnExpiry(ds, claim())).toBeUndefined();
    expect(h.writes).toEqual([]);
  });

  it('allows expiry while newer input is only preparing, but not after admission before turn rotation', () => {
    const preparing = expiryDs();
    const accepted = expiryDs();
    const newOrder = nextTurnInputOrder();
    // Reserving an input order (e.g. before attachment preparation) is not admission.
    expect(recordUnstartedTurnExpiry(preparing, claim())).toMatchObject({ turnId: TURN });
    accepted.lastMessageAt = clock;
    noteTurnInputActivity(accepted, 'om_newer', newOrder);
    // Same clock tick and old turn still selected: only exact admission can distinguish these states.
    expect(accepted.currentTurnId).toBe(TURN);
    expect(recordUnstartedTurnExpiry(accepted, claim())).toBeUndefined();
    expect(accepted.session.lastTurn).toBeUndefined();
  });

  it('does not let slow older input preparation overwrite the newer admission', () => {
    const ds = expiryDs();
    const oldOrder = nextTurnInputOrder();
    const newOrder = nextTurnInputOrder();
    ds.lastMessageAt = clock;
    noteTurnInputActivity(ds, 'om_newer', newOrder);
    // A deferred path can finish preparation for the same old input later.
    noteTurnInputActivity(ds, TURN, oldOrder);
    expect(recordUnstartedTurnExpiry(ds, claim())).toBeUndefined();
    ds.currentTurnId = 'om_newer';
    expect(recordUnstartedTurnExpiry(ds, claim({ turnId: 'om_newer' }))).toMatchObject({ turnId: 'om_newer' });
  });

  it('requires the exact dispatch high-water attempt; a matching attempt still settles', () => {
    const mismatched = expiryDs();
    mismatched.turnDispatchAttemptHighWater = { turnId: TURN, dispatchAttempt: 2 };
    expect(recordUnstartedTurnExpiry(mismatched, claim())).toBeUndefined();
    expect(h.writes).toEqual([]);
    // 同一 turnId 的数字 attempt 重投是另一段在跑的活：claim 必须精确命中 high-water。
    expect(recordUnstartedTurnExpiry(mismatched, claim({ dispatchAttempt: 2 })))
      .toMatchObject({ turnId: TURN, outcome: 'interrupted', errorCode: NO_TRANSCRIPT_START_ERROR_CODE });
    // high-water 指向别的轮时，普通（无 attempt）claim 仍按 attempt-less 身份结算。
    const otherWater = expiryDs();
    otherWater.turnDispatchAttemptHighWater = { turnId: 'om_other', dispatchAttempt: 5 };
    expect(recordUnstartedTurnExpiry(otherWater, claim()))
      .toMatchObject({ turnId: TURN, errorCode: NO_TRANSCRIPT_START_ERROR_CODE });
  });

  it('does not override a terminal already recorded for the same (turn, attempt)', async () => {
    // completed 终态先到、但旧结果仍代表现状：no_output 被 hold back，terminal 已记下。
    const ds = makeDs('s-expiry-terminal', { lastTurn: { turnId: 't0', outcome: 'delivered', at: clock - 100 } });
    ds.currentTurnId = TURN;
    expect(await recordTurnOutcome(ds, { turnId: TURN, status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => false, drainTimeoutMs: 20, now, dataDir,
    })).toBeUndefined();
    expect(h.writes).toEqual([]);
    // 旧结果之后又来了新消息： freshness 本身已放行，挡住写入的只能是 exact-attempt terminal 守卫。
    ds.lastMessageAt = clock - 50;
    expect(recordUnstartedTurnExpiry(ds, claim())).toBeUndefined();
    expect(h.writes).toEqual([]);
    expect(ds.session.lastTurn).toMatchObject({ turnId: 't0' });
  });

  it('never downgrades a result from the same absorbed/merged turn group', () => {
    const ds = makeDs('s-expiry-merge', { lastTurn: { turnId: 'om_host', outcome: 'delivered', at: clock - 100 } });
    ds.currentTurnId = TURN;
    recordTurnAbsorption(ds, TURN, 'om_host');
    // 让旧结果在纯 freshness 意义下已过期：若没有合并组守卫，这次写入就会发生。
    ds.lastMessageAt = clock - 50;
    expect(recordUnstartedTurnExpiry(ds, claim())).toBeUndefined();
    expect(h.writes).toEqual([]);
    expect(ds.session.lastTurn).toMatchObject({ turnId: 'om_host' });
  });

  it('keeps a still-current newer result, then settles once a newer message makes it stale', () => {
    const newer = { turnId: 'om_newer', outcome: 'delivered', at: clock - 100 };
    const ds = expiryDs({ lastTurn: newer });
    expect(recordUnstartedTurnExpiry(ds, claim())).toBeUndefined();
    expect(h.writes).toEqual([]);
    ds.lastMessageAt = clock - 50;
    const written = recordUnstartedTurnExpiry(ds, claim());
    expect(written).toMatchObject({ turnId: TURN, outcome: 'interrupted', errorCode: NO_TRANSCRIPT_START_ERROR_CODE });
    expect(ds.session.lastTurn).toEqual(written);
  });

  it('does not write into a closed session and rolls back when saving fails', () => {
    const closed = expiryDs();
    h.stored.set('s-expiry', { status: 'closed' });
    expect(recordUnstartedTurnExpiry(closed, claim())).toBeUndefined();
    expect(closed.session.lastTurn).toBeUndefined();

    const failing = expiryDs();
    h.failNextUpdate = true;
    expect(recordUnstartedTurnExpiry(failing, claim())).toBeUndefined();
    expect(failing.session.lastTurn).toBeUndefined();
    expect(patches).toEqual([]);
  });
});

describe('noteLateFinalReply', () => {
  it('upgrades the same completed turn from no output to delivered', async () => {
    const ds = makeDs('s-late');
    await recordTurnOutcome(ds, { turnId: 't1', status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => false, now, dataDir,
    });
    clock += 1_000;
    noteFinalReplyText(ds, 't1', '补发的结论');
    const lastTurn = noteLateFinalReply(ds, 't1', { now, dataDir });
    expect(lastTurn).toEqual({ turnId: 't1', outcome: 'delivered', at: clock, summary: '补发的结论' });
    expect(patches).toHaveLength(2);
  });

  it('leaves other turns, other outcomes and superseded turns alone', async () => {
    const record = (ds: DaemonSession, status: 'completed' | 'failed', errorCode?: string) => recordTurnOutcome(ds, {
      turnId: 't1', status, ...(errorCode ? { errorCode } : {}),
    }, { recoveryHandled: false, isFinalDelivered: () => false, now, dataDir });
    const other = makeDs('s-other');
    await record(other, 'completed');
    expect(noteLateFinalReply(other, 't2', { now, dataDir })).toBeUndefined();
    const interrupted = makeDs('s-int');
    await record(interrupted, 'failed', 'api_error');
    expect(noteLateFinalReply(interrupted, 't1', { now, dataDir })).toBeUndefined();
    const superseded = makeDs('s-new-msg');
    await record(superseded, 'completed');
    superseded.lastMessageAt = clock + 1;
    expect(noteLateFinalReply(superseded, 't1', { now, dataDir })).toBeUndefined();
    expect(h.writes.every(w => (w as { outcome: string }).outcome !== 'delivered')).toBe(true);
  });

  it('a reply landing for a failed turn is not upgraded to delivered', async () => {
    const ds = makeDs('s-late-failed');
    // 续跑接管的失败记成「无最终输出」；之后送达的是失败提示，不是交付。
    expect(await recordTurnOutcome(ds, { turnId: 't1', status: 'failed', errorCode: 'api_error' }, {
      recoveryHandled: true, isFinalDelivered: () => false, now, dataDir,
    })).toMatchObject({ outcome: 'no_output' });
    expect(noteLateFinalReply(ds, 't1', { now, dataDir })).toBeUndefined();
    expect(ds.session.lastTurn).toMatchObject({ turnId: 't1', outcome: 'no_output' });
  });

  it('without the terminal of that turn (daemon restarted) nothing is upgraded', () => {
    const ds = makeDs('s-late-restart', { lastTurn: { turnId: 't1', outcome: 'no_output', at: clock - 10 } });
    expect(noteLateFinalReply(ds, 't1', { now, dataDir })).toBeUndefined();
  });

  it('a host late final upgrades its absorbed member without comparing their attempts', async () => {
    const ds = makeDs('s-late-merged-host');
    noteTurnStarted(ds, 'host', clock - 100);
    noteTurnStarted(ds, 'member', clock - 50);
    recordTurnAbsorption(ds, 'member', 'host', 1);
    await recordTurnOutcome(ds, { turnId: 'host', dispatchAttempt: 1, status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => false, now, dataDir,
    });
    await recordTurnOutcome(ds, { turnId: 'member', dispatchAttempt: 2, status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => false, fallbackTurnId: 'host', now, dataDir,
    });
    expect(ds.session.lastTurn).toMatchObject({ turnId: 'member', dispatchAttempt: 2, outcome: 'no_output' });
    noteFinalReplyText(ds, 'host', '合并轮的迟到答案');
    expect(noteLateFinalReply(ds, 'host', {
      now, dataDir, exactAttempt: { dispatchAttempt: 1 },
    })).toMatchObject({ turnId: 'member', dispatchAttempt: 2, outcome: 'delivered', summary: '合并轮的迟到答案' });
  });

  it('a host late final cannot bypass the target member human acknowledgement', async () => {
    const ds = makeDs('s-late-merged-human');
    noteTurnStarted(ds, 'host', clock - 100);
    noteTurnStarted(ds, 'member', clock - 50);
    recordTurnAbsorption(ds, 'member', 'host', 1);
    await recordTurnOutcome(ds, { turnId: 'host', dispatchAttempt: 1, status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => false, now, dataDir,
    });
    expect(noteTurnBlocked(ds, 'member', 'om_member_block', clock - 10, { dispatchAttempt: 2 })).toBe(true);
    await recordTurnOutcome(ds, { turnId: 'member', dispatchAttempt: 2, status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => false, fallbackTurnId: 'host', now, dataDir,
    });
    expect(noteHumanTurnBlockResolved(ds, 'om_human', clock + 10, 'member')).toBe(true);
    noteFinalReplyText(ds, 'host', 'late ordinary host final');
    expect(noteLateFinalReply(ds, 'host', {
      now, dataDir, exactAttempt: { dispatchAttempt: 1 },
    })).toBeUndefined();
    expect(ds.session.lastTurn).toMatchObject({ turnId: 'member', outcome: 'no_output' });
    expect(ds.session.turnDeliveryBlocks?.member).toMatchObject({ resolvedByHuman: true });
  });

  it('an absorbed member reads the host final summary with the host attempt', async () => {
    const ds = makeDs('s-late-merged-summary');
    recordTurnAbsorption(ds, 'member', 'host', 1);
    mkdirSync(join(dataDir, 'turn-sends'), { recursive: true });
    writeFileSync(join(dataDir, 'turn-sends', `${ds.session.sessionId}.jsonl`), `${JSON.stringify({
      turnId: 'host', dispatchAttempt: 1, messageId: 'om_host_final', sentAtMs: clock - 10,
      responseKind: 'final', previewText: '合并轮最终答案',
    })}\n`);
    expect(await recordTurnOutcome(ds, { turnId: 'member', dispatchAttempt: 2, status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => true, fallbackTurnId: 'host', now, dataDir,
    })).toMatchObject({ outcome: 'delivered', summary: '合并轮最终答案' });
  });
});

describe('task blockers (botmux send --attention)', () => {
  const record = (ds: DaemonSession, turnId: string, delivered: boolean) => recordTurnOutcome(ds, { turnId, status: 'completed' }, {
    recoveryHandled: false, isFinalDelivered: () => delivered, now, dataDir,
  });
  const result = (turnId: string, messageId: string, sentAtMs: number, responseKind = 'auxiliary') => ({
    turnId, messageId, sentAtMs, responseKind, taskDelivery: 'result' as const, previewText: '## 权限已补，迁移跑完',
  });

  it('an attention send marker keeps the turn from counting as delivered after a restart lost the hand', async () => {
    const ds = makeDs('s-block-marker');
    mkdirSync(join(dataDir, 'turn-sends'), { recursive: true });
    writeFileSync(join(dataDir, 'turn-sends', 's-block-marker.jsonl'), [
      JSON.stringify({ turnId: 't1', messageId: 'om_block', sentAtMs: clock - 100, responseKind: 'final',
        deliveryKind: 'current_session_send', taskDelivery: 'blocked', previewText: '缺生产库权限，等你开' }),
      // 另一轮的、转发到别处的标记都不算本轮的阻碍。
      JSON.stringify({ turnId: 't0', messageId: 'om_old', sentAtMs: clock - 200, responseKind: 'final',
        deliveryKind: 'current_session_send', taskDelivery: 'blocked' }),
      JSON.stringify({ turnId: 't1', messageId: 'om_away', sentAtMs: clock - 90, responseKind: 'auxiliary',
        deliveryKind: 'detoured_send', taskDelivery: 'result' }),
    ].join('\n'));
    const lastTurn = await record(ds, 't1', true);
    expect(lastTurn).toEqual({ turnId: 't1', outcome: 'no_output', at: clock, errorCode: 'task_blocked' });
    expect(h.rows.get('s-block-marker')).toMatchObject({
      lastTurn, turnDeliveryBlocks: { t1: { at: clock - 100, messageId: 'om_block', terminalStatus: 'completed' } },
    });
    expect(Object.keys(ds.session.turnDeliveryBlocks ?? {})).toEqual(['t1']);
    expect(deriveSessionTaskStatus({ status: 'idle', lastMessageAt: ds.lastMessageAt, lastTurn })).toEqual({
      kind: 'needs_you', reason: 'interrupted', detail: 'task_blocked', at: clock,
    });
    // 之后送达的回复多是阻碍说明本身，不把它补成已交付。
    noteFinalReplyText(ds, 't1', '缺生产库权限，等你开');
    expect(noteLateFinalReply(ds, 't1', { now, dataDir })).toBeUndefined();
  });

  it('raising a hand after the turn was recorded delivered flips it; a replay or an older report changes nothing', async () => {
    const ds = makeDs('s-block-late');
    noteFinalReplyText(ds, 't1', '迁移脚本写好了');
    expect(await record(ds, 't1', true)).toMatchObject({ outcome: 'delivered', summary: '迁移脚本写好了' });
    const at = clock + 10;
    expect(noteTurnBlocked(ds, 't1', 'om_block', at)).toBe(true);
    expect(ds.session.lastTurn).toEqual({ turnId: 't1', outcome: 'no_output', at: clock, errorCode: 'task_blocked' });
    expect(ds.session.turnDeliveryBlocks).toEqual({ t1: { at, messageId: 'om_block', terminalStatus: 'completed' } });
    const writes = h.writes.length;
    expect(noteTurnBlocked(ds, 't1', 'om_block', at)).toBe(true);
    expect(noteTurnBlocked(ds, 't1', 'om_older', at - 1)).toBe(false);
    expect(h.writes).toHaveLength(writes);
    // 维护轮、关掉的会话不记阻碍。
    expect(noteTurnBlocked(ds, 'auto-compact:lx1', 'om_x', at)).toBe(false);
    const closed = makeDs('s-block-closed', { status: 'closed' });
    expect(noteTurnBlocked(closed, 't1', 'om_x', at)).toBe(false);
    expect(closed.session.turnDeliveryBlocks).toBeUndefined();
  });

  it('only a later auxiliary result of the same turn resolves the blocker', async () => {
    const ds = makeDs('s-block-resolve');
    const at = clock - 100;
    expect(noteTurnBlocked(ds, 't1', 'om_block', at)).toBe(true);
    expect(await record(ds, 't1', true)).toMatchObject({ outcome: 'no_output', errorCode: 'task_blocked' });
    const blocked = structuredClone(ds.session.lastTurn);
    noteExplicitTaskReceipt(ds, result('t1', 'om_final', at + 1, 'final'));
    noteExplicitTaskReceipt(ds, result('t1', 'om_block', at + 1));
    noteExplicitTaskReceipt(ds, result('t1', 'om_early', at));
    noteExplicitTaskReceipt(ds, result('t2', 'om_other', at + 1));
    noteExplicitTaskReceipt(ds, { ...result('t1', 'om_plain', at + 1), taskDelivery: undefined });
    expect(ds.session.lastTurn).toEqual(blocked);
    expect(ds.session.turnDeliveryBlocks?.t1?.resolvedBy).toBeUndefined();

    clock += 1_000;
    noteExplicitTaskReceipt(ds, result('t1', 'om_result', clock));
    expect(ds.session.lastTurn).toEqual({ turnId: 't1', outcome: 'delivered', at: clock, summary: '权限已补，迁移跑完' });
    expect(h.rows.get('s-block-resolve')).toMatchObject({
      turnDeliveryBlocks: { t1: { messageId: 'om_block', resolvedBy: 'om_result', resolvedAt: clock, resultSummary: '权限已补，迁移跑完' } },
    });
    // 解除之后再重放那次举手，不再举手。
    expect(noteTurnBlocked(ds, 't1', 'om_block', at)).toBe(false);
    expect(ds.session.lastTurn?.outcome).toBe('delivered');
  });

  it('a blocker restored from disk still holds and is resolved by its result', () => {
    const at = clock - 100;
    const ds = makeDs('s-block-restored', {
      lastTurn: { turnId: 't1', outcome: 'no_output', at: clock - 50, errorCode: 'task_blocked' },
      turnDeliveryBlocks: { t1: { at, messageId: 'om_block', terminalStatus: 'completed' } },
    });
    noteFinalReplyText(ds, 't1', '还在等权限');
    expect(noteLateFinalReply(ds, 't1', { now, dataDir })).toBeUndefined();
    noteExplicitTaskReceipt(ds, result('t1', 'om_result', clock));
    expect(ds.session.lastTurn).toMatchObject({ turnId: 't1', outcome: 'delivered', summary: '权限已补，迁移跑完' });
  });

  it('a blocked turn replaces the current result even with no new message', async () => {
    const delivered = { turnId: 't1', outcome: 'delivered', at: clock - 10, summary: '上一轮结论' };
    const ds = makeDs('s-block-patrol', { lastTurn: delivered });
    expect(noteTurnBlocked(ds, 'scheduled-1', 'om_block', clock - 5)).toBe(true);
    expect(ds.session.lastTurn).toEqual(delivered);
    expect(await record(ds, 'scheduled-1', false)).toEqual({
      turnId: 'scheduled-1', outcome: 'no_output', at: clock, errorCode: 'task_blocked',
    });
  });

  it('a blocker that failed to save still keeps its turn from counting as delivered', async () => {
    const ds = makeDs('s-block-save-failed');
    h.failNextUpdate = true;
    expect(noteTurnBlocked(ds, 't1', 'om_block', clock - 100)).toBe(true);
    // The newest unresolved block stays as an in-memory overlay; rolling back
    // to an older resolved row would turn it into delivery evidence.
    expect(ds.session.turnDeliveryBlocks).toEqual({ t1: { at: clock - 100, messageId: 'om_block' } });
    expect(await record(ds, 't1', true)).toMatchObject({ outcome: 'no_output', errorCode: 'task_blocked' });
  });

  it('a failed second-block save cannot fall back to the first resolved block', async () => {
    const ds = makeDs('s-block-second-save-failed');
    expect(await record(ds, 't1', true)).toMatchObject({ outcome: 'delivered' });
    expect(noteTurnBlocked(ds, 't1', 'om_block_1', clock + 10)).toBe(true);
    noteExplicitTaskReceipt(ds, result('t1', 'om_result_1', clock + 20));
    expect(ds.session.turnDeliveryBlocks?.t1?.resolvedBy).toBe('om_result_1');
    h.failNextUpdate = true;
    expect(noteTurnBlocked(ds, 't1', 'om_block_2', clock + 30)).toBe(true);
    expect(ds.session.turnDeliveryBlocks?.t1).toMatchObject({ messageId: 'om_block_2' });
    expect(ds.session.turnDeliveryBlocks?.t1?.resolvedBy).toBeUndefined();
    expect(await record(ds, 't1', true)).toMatchObject({ outcome: 'no_output', errorCode: 'task_blocked' });
  });

  it('a result observed before its blocker is retained and settles the later block', async () => {
    const ds = makeDs('s-block-out-of-order');
    expect(await record(ds, 't1', true)).toMatchObject({ outcome: 'delivered' });
    noteExplicitTaskReceipt(ds, result('t1', 'om_result', clock + 30));
    expect(ds.session.turnDeliveryBlocks).toBeUndefined();
    noteExplicitTaskReceipt(ds, {
      turnId: 't1', messageId: 'om_block', sentAtMs: clock + 10,
      responseKind: 'final', taskDelivery: 'blocked', previewText: '缺权限',
    });
    expect(ds.session.lastTurn).toMatchObject({ outcome: 'delivered', summary: '权限已补，迁移跑完' });
    expect(ds.session.turnDeliveryBlocks?.t1).toMatchObject({ resolvedBy: 'om_result' });
  });

  it('an id-less legacy blocker accepts a later auxiliary result', async () => {
    const ds = makeDs('s-block-id-less');
    expect(noteTurnBlocked(ds, 't1', undefined, clock - 100)).toBe(true);
    expect(await record(ds, 't1', true)).toMatchObject({ outcome: 'no_output', errorCode: 'task_blocked' });
    noteExplicitTaskReceipt(ds, result('t1', 'om_result', clock));
    expect(ds.session.lastTurn).toMatchObject({ outcome: 'delivered', summary: '权限已补，迁移跑完' });
    expect(ds.session.turnDeliveryBlocks?.t1?.resolvedBy).toBe('om_result');
  });

  it('human acknowledgement clears the hand without delivering, then a real result can deliver', async () => {
    const ds = makeDs('s-block-human');
    expect(await record(ds, 't1', true)).toMatchObject({ outcome: 'delivered' });
    expect(noteTurnBlocked(ds, 't1', 'om_block', clock + 10, { reason: '请选择方案' })).toBe(true);
    expect(noteHumanTurnBlockResolved(ds, 'om_old_human', clock - 20, 't1')).toBe(false);
    expect(ds.session.turnDeliveryBlocks?.t1?.resolvedBy).toBeUndefined();
    expect(noteHumanTurnBlockResolved(ds, 'om_human', clock + 20, 't1')).toBe(true);
    expect(ds.session.lastTurn).toEqual({ turnId: 't1', outcome: 'no_output', at: clock });
    expect(ds.session.turnDeliveryBlocks?.t1).toMatchObject({ resolvedBy: 'om_human', resolvedByHuman: true });
    expect(deriveSessionTaskStatus({
      status: 'idle', lastMessageAt: ds.lastMessageAt,
      lastTurn: ds.session.lastTurn, turnDeliveryBlocks: ds.session.turnDeliveryBlocks,
    }).kind).toBe('idle');
    noteFinalReplyText(ds, 't1', '迟到普通 final');
    expect(noteLateFinalReply(ds, 't1', { now, dataDir })).toBeUndefined();
    expect(await record(ds, 't1', true)).toMatchObject({ outcome: 'no_output' });
    noteExplicitTaskReceipt(ds, result('t1', 'om_result', clock + 30));
    expect(ds.session.lastTurn).toMatchObject({ outcome: 'delivered', summary: '权限已补，迁移跑完' });
    expect(ds.session.turnDeliveryBlocks?.t1?.resolvedByHuman).toBeUndefined();
  });

  it('does not carry blockers or resolutions across dispatch attempts', async () => {
    const settle = async (ds: DaemonSession, dispatchAttempt: number, delivered: boolean) => recordTurnOutcome(
      ds, { turnId: 't1', dispatchAttempt, status: 'completed' },
      { recoveryHandled: false, isFinalDelivered: () => delivered, now, dataDir },
    );
    const writeMarkers = (sessionId: string, rows: object[]) => {
      mkdirSync(join(dataDir, 'turn-sends'), { recursive: true });
      writeFileSync(join(dataDir, 'turn-sends', `${sessionId}.jsonl`), rows.map(row => JSON.stringify({
        turnId: 't1', deliveryKind: 'current_session_send', dispatchAttempt: 1, ...row,
      })).join('\n'));
    };
    const blocked = { messageId: 'om_block', sentAtMs: clock - 20, responseKind: 'final', taskDelivery: 'blocked' };
    const { turnId: _resultTurnId, ...resolved } = result('t1', 'om_result', clock - 10);

    const first = makeDs('s-block-attempt-retry');
    writeMarkers(first.session.sessionId, [blocked]);
    expect(await settle(first, 1, false)).toMatchObject({ dispatchAttempt: 1, outcome: 'no_output' });
    expect(await settle(first, 2, true)).toMatchObject({ dispatchAttempt: 2, outcome: 'delivered' });
    expect(deriveSessionTaskStatus({
      status: 'idle', lastMessageAt: first.lastMessageAt,
      lastTurn: first.session.lastTurn, turnDeliveryBlocks: first.session.turnDeliveryBlocks,
    }).kind).toBe('delivered');

    const second = makeDs('s-block-attempt-resolved');
    writeMarkers(second.session.sessionId, [blocked, resolved]);
    expect(await settle(second, 1, false)).toMatchObject({ dispatchAttempt: 1, outcome: 'delivered' });
    expect(await settle(second, 2, false)).toMatchObject({ dispatchAttempt: 2, outcome: 'no_output' });
    expect(second.session.lastTurn?.summary).toBeUndefined();

    const fresh = makeDs('s-block-attempt-fresh-retry');
    writeMarkers(fresh.session.sessionId, [blocked]);
    expect(await settle(fresh, 2, true)).toMatchObject({ dispatchAttempt: 2, outcome: 'delivered' });
    expect(fresh.session.turnDeliveryBlocks).toBeUndefined();

    const late = makeDs('s-block-attempt-late-result');
    writeMarkers(late.session.sessionId, [blocked]);
    expect(await settle(late, 1, false)).toMatchObject({ dispatchAttempt: 1, outcome: 'no_output' });
    expect(await settle(late, 2, false)).toMatchObject({ dispatchAttempt: 2, outcome: 'no_output' });
    noteExplicitTaskReceipt(late, { ...result('t1', 'om_late_old_result', clock), dispatchAttempt: 1 });
    expect(late.session.lastTurn).toMatchObject({ dispatchAttempt: 2, outcome: 'no_output' });
  });

  it('settles an already pending result through the direct attention entry', () => {
    const ds = makeDs('s-block-direct-pending');
    noteExplicitTaskReceipt(ds, { ...result('t1', 'om_result', clock + 30), dispatchAttempt: 1 });
    expect(noteTurnBlockedAndSettle(ds, 't1', 'om_block', clock + 10, { dispatchAttempt: 1 })).toBe(true);
    expect(ds.session.turnDeliveryBlocks?.t1?.resolvedBy).toBe('om_result');
  });

  it('keeps a pending newer attempt result when an older attempt resolves', () => {
    const ds = makeDs('s-block-pending-attempts');
    expect(noteTurnBlocked(ds, 't1', 'om_block_1', clock + 10, { dispatchAttempt: 1 })).toBe(true);
    noteExplicitTaskReceipt(ds, { ...result('t1', 'om_result_2', clock + 40), dispatchAttempt: 2 });
    noteExplicitTaskReceipt(ds, { ...result('t1', 'om_result_1', clock + 20), dispatchAttempt: 1 });
    expect(ds.session.turnDeliveryBlocks?.t1).toMatchObject({ dispatchAttempt: 1, resolvedBy: 'om_result_1' });
    noteExplicitTaskReceipt(ds, {
      turnId: 't1', messageId: 'om_block_2', sentAtMs: clock + 30, dispatchAttempt: 2,
      responseKind: 'final', taskDelivery: 'blocked',
    });
    expect(ds.session.turnDeliveryBlocks?.t1).toMatchObject({ dispatchAttempt: 2, resolvedBy: 'om_result_2' });
  });

  it('recovers the newest durable block after the Session write failed before terminal', () => {
    const ds = makeDs('s-block-recover-markers', {
      lastTurn: { turnId: 't1', outcome: 'delivered', at: clock, dispatchAttempt: 1 },
      turnDeliveryBlocks: {
        t1: { at: clock + 10, messageId: 'om_block_1', dispatchAttempt: 1, resolvedBy: 'om_result_1', resolvedAt: clock + 20 },
      },
    });
    mkdirSync(join(dataDir, 'turn-sends'), { recursive: true });
    writeFileSync(join(dataDir, 'turn-sends', `${ds.session.sessionId}.jsonl`), `${JSON.stringify({
      turnId: 't1', dispatchAttempt: 1, messageId: 'om_block_2', sentAtMs: clock + 30,
      responseKind: 'final', deliveryKind: 'current_session_send', taskDelivery: 'blocked', previewText: '新的阻碍',
    })}\n`);
    expect(recoverTurnDeliveryBlocksFromMarkers(ds.session, dataDir)).toBe(true);
    expect(ds.session.turnDeliveryBlocks?.t1).toMatchObject({ messageId: 'om_block_2', reason: '新的阻碍' });
    expect(ds.session.turnDeliveryBlocks?.t1?.resolvedBy).toBeUndefined();
    expect(deriveSessionTaskStatus({
      status: 'dormant', lastMessageAt: ds.lastMessageAt,
      lastTurn: ds.session.lastTurn, turnDeliveryBlocks: ds.session.turnDeliveryBlocks,
    }, clock + 31).kind).toBe('needs_you');
    expect(recoverTurnDeliveryBlocksFromMarkers(ds.session, dataDir)).toBe(false);
  });

  it('startup recovery ignores maintenance-only blocker markers', () => {
    const ds = makeDs('s-block-recover-maintenance');
    mkdirSync(join(dataDir, 'turn-sends'), { recursive: true });
    writeFileSync(join(dataDir, 'turn-sends', `${ds.session.sessionId}.jsonl`), `${JSON.stringify({
      turnId: 'auto-compact:probe', messageId: 'om_maintenance', sentAtMs: clock,
      responseKind: 'final', deliveryKind: 'current_session_send', taskDelivery: 'blocked',
      previewText: 'maintenance-only blocker',
    })}\n`);
    expect(recoverTurnDeliveryBlocksFromMarkers(ds.session, dataDir)).toBe(false);
    expect(ds.session.turnDeliveryBlocks).toBeUndefined();
    expect(deriveSessionTaskStatus({
      status: 'idle', lastMessageAt: ds.lastMessageAt,
      lastTurn: ds.session.lastTurn, turnDeliveryBlocks: ds.session.turnDeliveryBlocks,
    }, clock + 1).kind).not.toBe('needs_you');
  });

  it('attempt 2 block and result do not leave attempt 1 lastTurn poisoned', async () => {
    const ds = makeDs('s-block-attempt-two-preterminal');
    expect(await recordTurnOutcome(ds, { turnId: 't1', dispatchAttempt: 1, status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => true, now, dataDir,
    })).toMatchObject({ dispatchAttempt: 1, outcome: 'delivered' });
    expect(noteTurnBlocked(ds, 't1', 'om_block_2', clock + 10, { dispatchAttempt: 2 })).toBe(true);
    expect(ds.session.lastTurn).toMatchObject({ dispatchAttempt: 1, outcome: 'delivered' });
    noteExplicitTaskReceipt(ds, { ...result('t1', 'om_result_2', clock + 20), dispatchAttempt: 2 });
    expect(ds.session.turnDeliveryBlocks?.t1).toMatchObject({ dispatchAttempt: 2, resolvedBy: 'om_result_2' });
    expect(deriveSessionTaskStatus({
      status: 'idle', lastMessageAt: ds.lastMessageAt,
      lastTurn: ds.session.lastTurn, turnDeliveryBlocks: ds.session.turnDeliveryBlocks,
    }, clock + 21).kind).not.toBe('needs_you');
  });

  it('a numeric retry does not inherit a legacy unversioned blocked lastTurn', async () => {
    const legacy = makeDs('s-block-legacy-retry', {
      lastTurn: { turnId: 't1', outcome: 'no_output', at: clock - 10, errorCode: 'task_blocked' },
    });
    expect(await recordTurnOutcome(legacy, { turnId: 't1', dispatchAttempt: 2, status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => true, now, dataDir,
    })).toMatchObject({ dispatchAttempt: 2, outcome: 'delivered' });

    const first = makeDs('s-block-legacy-first-attempt', {
      lastTurn: { turnId: 't1', outcome: 'no_output', at: clock - 10, errorCode: 'task_blocked' },
    });
    expect(await recordTurnOutcome(first, { turnId: 't1', dispatchAttempt: 1, status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => true, now, dataDir,
    })).toMatchObject({ dispatchAttempt: 1, outcome: 'no_output', errorCode: 'task_blocked' });
  });

  it('maintenance auto-compact activity cannot supersede an unresolved persisted blocker', () => {
    const ds = makeDs('s-block-maintenance', {
      createdAt: new Date(clock - 1_000).toISOString(),
      lastMessageAt: new Date(clock - 100).toISOString(),
      lastTurn: { turnId: 't0', outcome: 'delivered', at: clock - 100, summary: '上一轮' },
      turnDeliveryBlocks: { t1: { at: clock - 50, dispatchAttempt: 1, reason: '仍缺权限' } },
    });
    ds.lastMessageAt = clock - 100;
    markPassthroughActivity(ds, 'auto-compact:probe', clock);
    expect(ds.session.lastTurn?.heldThrough).toBe(clock);
    expect(deriveSessionTaskStatus({
      status: 'idle', lastMessageAt: ds.lastMessageAt,
      lastTurn: ds.session.lastTurn, turnDeliveryBlocks: ds.session.turnDeliveryBlocks,
    }, clock).kind).toBe('needs_you');
  });

  it('save-only late resolution publishes a fresh blocker map to a hydrated dashboard', () => {
    const ds = makeDs('s-block-save-only-publish', {
      createdAt: new Date(clock - 1_000).toISOString(),
      lastMessageAt: new Date(clock - 1_000).toISOString(),
      lastTurn: { turnId: 't0', outcome: 'delivered', at: clock - 100 },
      turnDeliveryBlocks: { t1: { at: clock - 50, dispatchAttempt: 1, reason: '仍缺权限' } },
    });
    ds.lastMessageAt = clock - 1_000;
    const aggregator = new Aggregator();
    const off = dashboardEventBus.subscribe(event => aggregator.applyEvent('app', event));
    aggregator.hydrateSessions('app', [composeRowFromPersistedActive(ds.session, bulkDashboardRowOptions) as any]);
    expect(deriveSessionTaskStatus(aggregator.getSession(ds.session.sessionId)!, clock).kind).toBe('needs_you');
    noteExplicitTaskReceipt(ds, { ...result('t1', 'om_late_result', clock + 30), dispatchAttempt: 1 });
    expect(ds.session.turnDeliveryBlocks?.t1?.resolvedBy).toBe('om_late_result');
    const cached = aggregator.getSession(ds.session.sessionId)!;
    expect(cached.turnDeliveryBlocks).toEqual(ds.session.turnDeliveryBlocks);
    expect(deriveSessionTaskStatus(cached, clock + 31).kind).not.toBe('needs_you');
    off();
  });
});

describe('holdLastTurnThrough', () => {
  it('auto-compact activity does not push the current result out', () => {
    const ds = makeDs('s-hold', { chatId: 'oc_a', lastTurn: { turnId: 't1', outcome: 'delivered', at: clock - 10 } });
    expect(isMaintenanceTurnId('auto-compact:lx1')).toBe(true);
    expect(isMaintenanceTurnId('auto-compact:idle:lx1')).toBe(true);
    expect(isMaintenanceTurnId('om_123')).toBe(false);
    const held = holdLastTurnThrough(ds, clock);
    expect(held).toEqual({ turnId: 't1', outcome: 'delivered', at: clock - 10, heldThrough: clock });
    expect(patches).toEqual([{ sessionId: 's-hold', patch: { lastTurn: held, backgroundOnly: null } }]);
    // 续期不是新结果，不再通知管家。
    expect(taskEvents).toEqual([]);
    expect(deriveSessionTaskStatus({ status: 'idle', lastMessageAt: clock, lastTurn: held }).kind).toBe('delivered');
    expect(deriveSessionTaskStatus({ status: 'idle', lastMessageAt: clock + 1, lastTurn: held }).kind).toBe('idle');
  });

  it('does not revive a result that a newer message already superseded', () => {
    const ds = makeDs('s-hold-stale', { lastTurn: { turnId: 't1', outcome: 'delivered', at: clock - 10 } });
    ds.lastMessageAt = clock - 5;
    expect(holdLastTurnThrough(ds, clock)).toBeUndefined();
    expect(h.writes).toEqual([]);
  });
});

describe('excludedTurnActivityAt', () => {
  it('keeps accepted trigger activity aligned with the registration clock', () => {
    const ds = makeDs('s-excluded-activity');
    ds.asyncTriggerResults = new Map([['http', { status: 'pending', createdAt: clock - 1_000 }]]);
    // Acceptance may happen after registration. The terminal hold must use the
    // same registration timestamp, not the later wall-clock acceptance time.
    expect(excludedTurnActivityAt(ds, 'http')).toBe(clock - 1_000);
    ds.asyncTriggerResults = undefined;
    ds.pendingWaitPromises = new Map([['http', { resolve: () => undefined, createdAt: clock - 2_000 }]]);
    expect(excludedTurnActivityAt(ds, 'http')).toBe(clock - 2_000);
    ds.pendingWaitPromises = undefined;
    noteTurnStarted(ds, 'http', clock - 3_000);
    expect(excludedTurnActivityAt(ds, 'http')).toBe(clock - 3_000);
  });
});

describe('noteFinalOutputReceipt', () => {
  const completedWithoutReceipt = (ds: DaemonSession) => recordTurnOutcome(ds, { turnId: 't1', status: 'completed' }, {
    recoveryHandled: false, isFinalDelivered: () => false, now, dataDir,
  });

  it('a reply on the final channel upgrades the same turn with its first line', async () => {
    const ds = makeDs('s-receipt');
    await completedWithoutReceipt(ds);
    clock += 1_000;
    noteFinalOutputReceipt(ds, 't1', { text: '## 结论：可以合入\n细节' }, { now, dataDir });
    expect(ds.session.lastTurn).toEqual({ turnId: 't1', outcome: 'delivered', at: clock, summary: '结论：可以合入' });
  });

  it('a failure card on the final channel is not the final reply', async () => {
    const ds = makeDs('s-receipt-failed');
    await completedWithoutReceipt(ds);
    noteFinalOutputReceipt(ds, 't1', { turnFailed: true, text: '执行失败：额度已用完' }, { now, dataDir });
    expect(ds.session.lastTurn).toMatchObject({ turnId: 't1', outcome: 'no_output' });
  });

  it('the empty-completion diagnostic is noted as a diagnostic, not as the reply', async () => {
    const ds = makeDs('s-receipt-diag');
    noteFinalOutputReceipt(ds, 't1', { emptyCompletedNotice: true, text: '本轮已完成，但没有匹配到最终回复' }, { now, dataDir });
    expect(await recordTurnOutcome(ds, { turnId: 't1', status: 'completed' }, {
      recoveryHandled: false, isFinalDelivered: () => true, now, dataDir,
    })).toMatchObject({ outcome: 'no_output' });
  });
});

describe('isTurnOutcomeExcluded', () => {
  it('auto-compact and HTTP-caller turns do not count; ordinary chat turns do', () => {
    const ds = makeDs('s-excluded', { idleAutoCompact: { enabled: true, inFlight: { turnId: 'om_idle_compact', at: clock } } });
    Object.assign(ds, {
      idleAutoCompactDispatchedTurnId: 'om_dispatched_compact',
      pendingWaitPromises: new Map([['http_wait', {}]]),
      asyncTriggerResults: new Map([['http_async', {}]]),
      settledHttpTerminalTurns: new Set(['http_settled']),
    });
    for (const turnId of ['auto-compact:lx1', 'om_idle_compact', 'om_dispatched_compact', 'http_wait', 'http_async', 'http_settled']) {
      expect(isTurnOutcomeExcluded(ds, turnId), turnId).toBe(true);
    }
    expect(isTurnOutcomeExcluded(ds, 'om_chat')).toBe(false);
    expect(isTurnOutcomeExcluded(makeDs('s-plain'), 'om_chat')).toBe(false);
  });
});

describe('markPassthroughActivity', () => {
  it('an auto-compact passthrough keeps the delivered result and a manual column; a real command does not', () => {
    const ds = makeDs('s-passthrough', { lastTurn: { turnId: 't1', outcome: 'delivered', at: clock - 10 } });
    const row = () => ({
      status: 'idle', lastMessageAt: ds.lastMessageAt, lastTurn: ds.session.lastTurn, kanbanColumn: 'todo', kanbanColumnAt: clock - 5,
    });
    markPassthroughActivity(ds, 'auto-compact:idle:lx1', clock);
    expect(ds.session.lastMessageAt).toBe(new Date(clock).toISOString());
    expect(deriveSessionTaskStatus(row()).kind).toBe('delivered');
    expect(deriveKanbanColumn(row())).toBe('todo');
    markPassthroughActivity(ds, 'om_model', clock + 1_000);
    expect(deriveSessionTaskStatus(row()).kind).toBe('idle');
    expect(activeManualColumn(row())).toBeNull();
  });
});

describe('任务状态事件（给管家的子任务提醒）', () => {
  it('已交付、中断、补登成已交付时按群发一次；没有输出、没有群、没写进去的不发', async () => {
    const opts = { recoveryHandled: false, now, dataDir };
    const ds = makeDs('s-ev', { chatId: 'oc_a' });
    await recordTurnOutcome(ds, { turnId: 't1', status: 'completed' }, { ...opts, isFinalDelivered: () => true });
    expect(taskEvents).toEqual([{ chatId: 'oc_a', sessionId: 's-ev' }]);
    await recordTurnOutcome(ds, { turnId: 't2', status: 'failed', errorCode: 'api_error' }, { ...opts, isFinalDelivered: () => false });
    expect(taskEvents).toHaveLength(2);
    clock += 10;
    ds.lastMessageAt = clock - 5;
    await recordTurnOutcome(ds, { turnId: 't3', status: 'completed' }, { ...opts, isFinalDelivered: () => false });
    expect(ds.session.lastTurn).toMatchObject({ turnId: 't3', outcome: 'no_output' });
    expect(taskEvents).toHaveLength(2);
    noteLateFinalReply(ds, 't3', { now, dataDir });
    expect(taskEvents).toHaveLength(3);

    h.failNextUpdate = true;
    await recordTurnOutcome(ds, { turnId: 't4', status: 'completed' }, { ...opts, isFinalDelivered: () => true });
    expect(taskEvents).toHaveLength(3);
    const noChat = makeDs('s-nochat');
    await recordTurnOutcome(noChat, { turnId: 't1', status: 'completed' }, { ...opts, isFinalDelivered: () => true });
    expect(taskEvents).toHaveLength(3);
  });

  it('举手：同一次举手只发一次，新举手再发；放下不发', () => {
    const ds = makeDs('s-hand', { chatId: 'oc_a' }) as DaemonSession & { agentAttention?: unknown };
    publishAttentionPatch(ds);
    expect(taskEvents).toEqual([]);
    ds.agentAttention = { kind: 'decision', reason: '要不要合？', at: clock, source: 'agent' };
    publishAttentionPatch(ds);
    publishAttentionPatch(ds);
    expect(taskEvents).toEqual([{ chatId: 'oc_a', sessionId: 's-hand' }]);
    ds.agentAttention = undefined;
    publishAttentionPatch(ds);
    ds.agentAttention = { kind: 'decision', reason: '又来一个', at: clock + 1, source: 'agent' };
    publishAttentionPatch(ds);
    expect(taskEvents).toHaveLength(2);
  });
});
