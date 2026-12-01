import { __testOnly_setRecoveryOutcomeStore, linkRecoveryOutcomeContinuation, observeRecoveryDelivery, observeRecoveryStarted, observeRecoveryTerminal, replayRecoveryObservations, recoveryOutcomeView, recoveryResultBinding } from '../src/core/recovery-outcome.js';
import { mkdtempSync, rmSync, readFileSync, renameSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RecoveryOutcomeStore, recoveryStage } from '../src/services/recovery-outcomes.js';
import type { TurnDeliveryReceipt } from '../src/services/turn-result.js';

const roots: string[] = [];
function fixture(silent = false, turnId = 'recovery-turn') {
  const root = mkdtempSync(join(tmpdir(), 'recovery-results-')); roots.push(root);
  const store = new RecoveryOutcomeStore(root, () => 1000);
  const record = store.prepare({ appId: 'app', sourceSessionId: 'source', failedTurnId: 'om_failed', failedAt: '2026-12-01T00:00:00Z',
    originalTurnId: 'om_failed', requestId: 'request', turnId, silent });
  store.target(record.id, 'target');
  const ref = store.find('app', 'target', turnId, 1)!;
  const receipt = (status: TurnDeliveryReceipt['status'], messages: TurnDeliveryReceipt['messages'] = []): TurnDeliveryReceipt => ({ channel: 'im', platform: 'lark', status, messages });
  return { store, record, ref, root, receipt, value: () => store.read(record.id)!, stage: () => recoveryStage(store.read(record.id)!) };
}
afterEach(() => { __testOnly_setRecoveryOutcomeStore(); vi.useRealTimers(); for (const root of roots.splice(0)) { rmSync(root, { recursive: true, force: true }); rmSync(root + '-events', { recursive: true, force: true }); } });

describe('recovery execution and delivery outcome', () => {
  it('recovers a delivered receipt after archive I/O failure and process restart without retaining its body', () => {
    const f = fixture(); f.store.terminal(f.ref, { status: 'completed' });
    __testOnly_setRecoveryOutcomeStore(f.store); renameSync(f.root, f.root + '-unavailable');
    observeRecoveryDelivery({ ref: { botId: 'app', sessionId: 'target', turnId: 'recovery-turn' }, source: { kind: 'im' }, workerGeneration: 1, recoveryResult: f.ref },
      { status: 'available', content: 'PRIVATE_REPLY_BODY' }, f.receipt('delivered', [{ kind: 'primary', messageId: 'om_actual' }]));
    const files = readdirSync(f.root + '-events').filter(name => name.endsWith('.json')); expect(files).toHaveLength(1);
    expect(readFileSync(join(f.root + '-events', files[0]), 'utf8')).not.toContain('PRIVATE_REPLY_BODY');
    renameSync(f.root + '-unavailable', f.root); __testOnly_setRecoveryOutcomeStore(new RecoveryOutcomeStore(f.root)); replayRecoveryObservations();
    expect(f.stage()).toBe('delivered'); expect(readdirSync(f.root + '-events').filter(name => name.endsWith('.json'))).toEqual([]);
  });
  it('retains physical body and attachment receipts when the execution generation advances', () => {
    const f = fixture(); const old = { ...f.ref, workerGeneration: 7 }; f.store.started(old, 100);
    f.store.delivery(old, { status: 'available' }, f.receipt('partial', [{ kind: 'primary', messageId: 'om_body' }, { kind: 'attachment', messageId: 'om_file' }]));
    f.store.started({ ...old, workerGeneration: 8 }, 200);
    expect(f.value().reply.messageIds).toEqual(['om_body']); expect(f.value().attachments.messageIds).toEqual(['om_file']);
  });
  it('retains complete attachment-only delivery and uncertain publication across generations', () => {
    const f = fixture(); f.store.started(f.ref, 100);
    f.store.delivery(f.ref, { status: 'available' }, f.receipt('delivered', [{ kind: 'attachment', messageId: 'om_file' }]));
    const next = { ...f.ref, workerGeneration: 2 }; f.store.started(next, 200); f.store.terminal(next, { status: 'completed' });
    expect(f.stage()).toBe('delivered'); expect(f.value().reply.status).toBe('not_requested');
    const uncertain = fixture(); uncertain.store.started(uncertain.ref, 100);
    uncertain.store.delivery(uncertain.ref, { status: 'available' }, uncertain.receipt('unknown'));
    const later = { ...uncertain.ref, workerGeneration: 2 }; uncertain.store.started(later, 200);
    uncertain.store.terminal(later, { status: 'completed' }, true); expect(uncertain.stage()).toBe('needs_review');
  });
  it('archives the only receipt when the event spool is unavailable', () => {
    const f = fixture(); f.store.terminal(f.ref, { status: 'completed' }); __testOnly_setRecoveryOutcomeStore(f.store);
    writeFileSync(f.root + '-events', 'unavailable directory');
    observeRecoveryDelivery({ ref: { botId: 'app', sessionId: 'target', turnId: 'recovery-turn' }, source: { kind: 'im' }, workerGeneration: 1, recoveryResult: f.ref },
      { status: 'available' }, f.receipt('delivered', [{ kind: 'primary', messageId: 'om_actual' }]));
    expect(f.stage()).toBe('delivered');
  });
  it('retries the only receipt through continuous archive and journal failure before a restart', () => {
    vi.useFakeTimers(); const f = fixture(); f.store.terminal(f.ref, { status: 'completed' }); __testOnly_setRecoveryOutcomeStore(f.store);
    renameSync(f.root, f.root + '-unavailable'); writeFileSync(f.root + '-events', 'unavailable directory');
    observeRecoveryDelivery({ ref: { botId: 'app', sessionId: 'target', turnId: 'recovery-turn' }, source: { kind: 'im' }, workerGeneration: 1, recoveryResult: f.ref },
      { status: 'available' }, f.receipt('delivered', [{ kind: 'primary', messageId: 'om_actual' }]));
    vi.advanceTimersByTime(30_000);
    const failure = { turnId: 'om_failed', failedAt: '2026-12-01T00:00:00Z', recovery: { resultId: f.record.id, requestId: 'request', state: 'accepted' } } as never;
    expect(recoveryOutcomeView(failure, 'app', 'source')).toMatchObject({ stage: 'needs_review', reason: 'receipt_persistence_unavailable' });
    rmSync(f.root + '-events'); renameSync(f.root + '-unavailable', f.root); vi.advanceTimersByTime(5_000);
    expect(f.stage()).toBe('delivered'); __testOnly_setRecoveryOutcomeStore(new RecoveryOutcomeStore(f.root));
    expect(recoveryOutcomeView(failure, 'app', 'source').stage).toBe('delivered');
  });
  it('rotates failed memory retries so a later receipt persists without a status query', () => {
    vi.useFakeTimers(); const f = fixture(); f.store.terminal(f.ref, { status: 'completed' }); __testOnly_setRecoveryOutcomeStore(f.store);
    renameSync(f.root, f.root + '-unavailable'); writeFileSync(f.root + '-events', 'unavailable directory');
    for (let i = 0; i < 128; i++) {
      observeRecoveryDelivery({ ref: { botId: 'app', sessionId: 'target', turnId: 'unmatched-' + i }, source: { kind: 'im' }, workerGeneration: 1,
        recoveryResult: { ...f.ref, id: '0'.repeat(64), turnId: 'unmatched-' + i } },
        { status: 'available' }, f.receipt('delivered', [{ kind: 'primary', messageId: 'om_unmatched' }]));
    }
    observeRecoveryDelivery({ ref: { botId: 'app', sessionId: 'target', turnId: 'recovery-turn' }, source: { kind: 'im' }, workerGeneration: 1, recoveryResult: f.ref },
      { status: 'available' }, f.receipt('delivered', [{ kind: 'primary', messageId: 'om_actual' }]));
    renameSync(f.root + '-unavailable', f.root); vi.advanceTimersByTime(5_000); expect(f.stage()).toBe('delivery_pending');
    vi.advanceTimersByTime(5_000); expect(f.stage()).toBe('delivered');
  });
  it('retains a future-generation terminal until its start has replayed', () => {
    const f = fixture(); f.store.started(f.ref, 100); __testOnly_setRecoveryOutcomeStore(f.store);
    const ref = { ...f.ref, workerGeneration: 2 };
    const binding = { ref: { botId: 'app', sessionId: 'target', turnId: 'recovery-turn' }, source: { kind: 'im' as const }, workerGeneration: 2, recoveryResult: ref };
    renameSync(f.root, f.root + '-unavailable');
    observeRecoveryTerminal(binding, { status: 'completed' });
    observeRecoveryStarted({ larkAppId: 'app', session: { sessionId: 'target', failedTurnRecovery: { turnId: 'recovery-turn', resultId: f.record.id } } } as never, 'recovery-turn', 2, 200);
    renameSync(f.root + '-unavailable', f.root); __testOnly_setRecoveryOutcomeStore(new RecoveryOutcomeStore(f.root));
    replayRecoveryObservations(); expect(f.value().workerGeneration).toBe(2); expect(f.value().execution).toBeUndefined();
    replayRecoveryObservations(); expect(f.value().execution?.status).toBe('completed');
  });
  it('advances replay past an entire batch of unmatched observations', () => {
    const f = fixture(); f.store.terminal(f.ref, { status: 'completed' }); __testOnly_setRecoveryOutcomeStore(f.store);
    renameSync(f.root, f.root + '-unavailable');
    for (let i = 0; i < 129; i++) {
      observeRecoveryDelivery({ ref: { botId: 'app', sessionId: 'target', turnId: 'unmatched-' + i }, source: { kind: 'im' }, workerGeneration: 1, recoveryResult: { ...f.ref, turnId: 'unmatched-' + i } },
        { status: 'available' }, f.receipt('delivered', [{ kind: 'primary', messageId: 'om_unmatched' }]));
    }
    observeRecoveryDelivery({ ref: { botId: 'app', sessionId: 'target', turnId: 'recovery-turn' }, source: { kind: 'im' }, workerGeneration: 1, recoveryResult: f.ref },
      { status: 'available' }, f.receipt('delivered', [{ kind: 'primary', messageId: 'om_actual' }]));
    renameSync(f.root + '-unavailable', f.root); __testOnly_setRecoveryOutcomeStore(new RecoveryOutcomeStore(f.root));
    replayRecoveryObservations(); expect(f.stage()).toBe('delivery_pending');
    replayRecoveryObservations(); expect(f.stage()).toBe('delivered');
  });
  it('does not allow a later empty terminal to erase partial or unknown publication', () => {
    const f = fixture(); f.store.delivery(f.ref, { status: 'available' }, f.receipt('partial', [{ kind: 'primary', messageId: 'om_body' }]));
    f.store.terminal(f.ref, { status: 'completed' }, true);
    expect(f.value().reply.status).toBe('delivered'); expect(f.stage()).toBe('delivery_pending');
    const next = fixture(); next.store.delivery(next.ref, { status: 'available' }, next.receipt('unknown'));
    next.store.terminal(next.ref, { status: 'completed' }, true); expect(next.stage()).toBe('needs_review');
  });
  it('finishes a frozen silent execution without waiting for an impossible reply', () => {
    const f = fixture(true); f.store.terminal(f.ref, { status: 'completed' });
    expect(f.stage()).toBe('completed_suppressed'); expect(f.value().reply.messageIds).toEqual([]);
  });

  it('does not treat Runtime acceptance or model completion as a delivered answer', () => {
    const f = fixture(); f.store.dispatch(f.record.id, 'accepted'); expect(f.stage()).toBe('queued');
    f.store.started(f.ref, 100); expect(f.stage()).toBe('running');
    f.store.terminal(f.ref, { status: 'completed' }); expect(f.stage()).toBe('delivery_pending');
    f.store.delivery(f.ref, { status: 'available', content: 'PRIVATE_BODY' }, f.receipt('delivered', [{ kind: 'primary', messageId: 'om_reply' }]));
    expect(f.stage()).toBe('delivered');
    expect(readFileSync(join(f.root, f.record.id + '.json'), 'utf8')).not.toContain('PRIVATE_BODY');
  });
  it('waits for model terminal when a reply receipt arrives first', () => {
    const f = fixture(); f.store.delivery(f.ref, { status: 'available' }, f.receipt('delivered', [{ kind: 'primary', messageId: 'om_reply' }]));
    expect(f.stage()).toBe('queued');
    f.store.terminal(f.ref, { status: 'completed' }); expect(f.stage()).toBe('delivered');
  });
  it('keeps primary delivery while missing attachments are retried', () => {
    const f = fixture(); f.store.terminal(f.ref, { status: 'completed' });
    f.store.delivery(f.ref, { status: 'available' }, f.receipt('partial', [{ kind: 'primary', messageId: 'om_body' }, { kind: 'attachment', messageId: 'om_file1' }]));
    expect(f.value().reply.status).toBe('delivered'); expect(f.value().attachments.status).toBe('partial');
    expect(f.stage()).toBe('delivery_pending');
    f.store.delivery(f.ref, { status: 'available' }, f.receipt('delivered', [{ kind: 'primary', messageId: 'om_body' }, { kind: 'attachment', messageId: 'om_file2' }]));
    expect(f.stage()).toBe('delivered'); expect(f.value().attachments.messageIds).toEqual(['om_file1', 'om_file2']);
    expect(f.value().reply.messageIds).toEqual(['om_body']);
  });
  it('does not count an empty or unattributable provider receipt as delivered', () => {
    const f = fixture(); f.store.terminal(f.ref, { status: 'completed' });
    f.store.delivery(f.ref, { status: 'available' }, f.receipt('delivered'));
    expect(f.stage()).toBe('needs_review');
    f.store.delivery(f.ref, { status: 'available' }, f.receipt('delivered', [{ kind: 'primary', messageId: 'not-a-lark-id' }]));
    expect(f.value().fullyDelivered).not.toBe(true);
  });
  it('never turns a sent failure notice into execution success', () => {
    const f = fixture(); f.store.terminal(f.ref, { status: 'failed', errorCode: 'provider_error' });
    f.store.delivery(f.ref, { status: 'unavailable' }, f.receipt('delivered', [{ kind: 'primary', messageId: 'om_failure_notice' }]));
    expect(f.stage()).toBe('failed'); expect(f.value().reply.status).toBe('delivered');
  });
  it('preserves unknown dispatch and never submits another model request', () => {
    const f = fixture(); f.store.dispatch(f.record.id, 'dispatch_unknown'); expect(f.stage()).toBe('needs_review');
    const again = f.store.prepare({ ...f.record, turnId: 'new-random-turn' });
    expect(again.turnId).toBe('recovery-turn');
    f.store.terminal(f.ref, { status: 'completed' }); f.store.delivery(f.ref, { status: 'available' }, f.receipt('unknown'));
    expect(f.stage()).toBe('needs_review');
  });
  it('shares persisted state across a restart while rejecting another app or target', () => {
    const f = fixture(); f.store.started(f.ref, 100); f.store.terminal(f.ref, { status: 'completed' });
    const restarted = new RecoveryOutcomeStore(f.root);
    expect(recoveryStage(restarted.read(f.record.id)!)).toBe('delivery_pending');
    expect(restarted.find('other-app', 'target', 'recovery-turn', 1)).toBeUndefined();
    expect(() => restarted.target(f.record.id, 'other-target')).toThrow('recovery_target_conflict');
  });
  it('fences stale generations and does not revive a terminalized result', () => {
    const f = fixture(); f.store.started(f.ref, 100);
    const next = { ...f.ref, workerGeneration: 2 }; f.store.started(next, 200);
    f.store.terminal(f.ref, { status: 'completed' }); expect(f.value().execution).toBeUndefined();
    f.store.terminal(next, { status: 'completed' }); expect(f.stage()).toBe('delivery_pending');
    f.store.started({ ...next, workerGeneration: 3 }, 300); expect(f.value().workerGeneration).toBe(2);
  });
  it('records deliberate silence without inventing a sent message', () => {
    const f = fixture(); f.store.terminal(f.ref, { status: 'completed' }, true);
    expect(f.stage()).toBe('completed_suppressed'); expect(f.value().reply.messageIds).toEqual([]);
    f.store.delivery(f.ref, { status: 'available' }, f.receipt('delivered', [{ kind: 'primary', messageId: 'om_actual' }]));
    expect(f.stage()).toBe('delivered');
  });
  it('does not downgrade a confirmed delivery because a late retry failed', () => {
    const f = fixture(); f.store.terminal(f.ref, { status: 'completed' });
    f.store.delivery(f.ref, { status: 'available' }, f.receipt('delivered', [{ kind: 'primary', messageId: 'om_reply' }]));
    f.store.delivery(f.ref, { status: 'unavailable' }, f.receipt('unknown'));
    expect(f.stage()).toBe('delivered');
  });
  it('does not let attachment-only facts clear an unknown primary publication', () => {
    const f = fixture(); f.store.terminal(f.ref, { status: 'completed' });
    f.store.delivery(f.ref, { status: 'available' }, f.receipt('unknown'));
    expect(f.stage()).toBe('needs_review');
    f.store.delivery(f.ref, { status: 'available' }, f.receipt('partial', [{ kind: 'attachment', messageId: 'om_file' }]));
    expect(f.value().reply.status).toBe('unknown');
    expect(f.value().attachments).toMatchObject({ status: 'partial', messageIds: ['om_file'] });
    expect(f.stage()).toBe('needs_review');
    f.store.delivery(f.ref, { status: 'available' }, f.receipt('partial', [
      { kind: 'primary', messageId: 'om_body' }, { kind: 'attachment', messageId: 'om_file' },
    ]));
    expect(f.value().reply.status).toBe('delivered');
    expect(f.stage()).toBe('delivery_pending');
  });
  it('settles the original result through numbered continuations while fencing older attempts', () => {
    const turnA = 'schedule:task:A'; const f = fixture(false, turnA);
    f.store.terminal(f.ref, { status: 'failed', errorCode: 'provider_error' });
    const ds = { larkAppId: 'app', session: { sessionId: 'target', failedTurnRecovery: {
      resultId: f.record.id, recoveryLogicalTurnId: turnA, recoveryAttempt: 0,
      originalTurnId: 'om_failed', turnId: turnA, caller: {},
    } } } as never;
    __testOnly_setRecoveryOutcomeStore(f.store);
    const turnB = 'schedule:task:B';
    expect(linkRecoveryOutcomeContinuation(ds, turnA, turnB, 1)).toBeDefined();
    const bindingB = recoveryResultBinding(ds, turnB, 1);
    expect(bindingB?.recoveryResult).toMatchObject({ turnId: turnB, recoveryTurnId: turnA, recoveryAttempt: 1 });
    observeRecoveryStarted(ds, turnB, 1, 200);
    expect(f.stage()).toBe('running'); expect(f.value().execution).toBeUndefined();
    observeRecoveryTerminal(bindingB, { status: 'failed', errorCode: 'provider_error' });
    expect(f.stage()).toBe('failed');
    const turnC = 'schedule:task:C';
    expect(linkRecoveryOutcomeContinuation(ds, turnA, turnC, 2)).toBeDefined();
    const bindingC = recoveryResultBinding(ds, turnC, 1);
    observeRecoveryStarted(ds, turnC, 1, 300);
    observeRecoveryTerminal(bindingC, { status: 'completed' });
    observeRecoveryDelivery(bindingC, { status: 'available' }, f.receipt('delivered', [{ kind: 'primary', messageId: 'om_final' }]));
    expect(f.stage()).toBe('delivered'); expect(f.value().recoveryAttempt).toBe(2);
    f.store.terminal(f.ref, { status: 'failed', errorCode: 'late_A' });
    f.store.terminal(bindingB!.recoveryResult!, { status: 'failed', errorCode: 'late_B' });
    expect(f.value().execution).toMatchObject({ status: 'completed' });
    expect(f.stage()).toBe('delivered');
  });
  it('holds a future continuation terminal until its start has replayed', () => {
    const turnA = 'schedule:task:A'; const f = fixture(false, turnA);
    f.store.terminal(f.ref, { status: 'failed', errorCode: 'provider_error' });
    const ds = { larkAppId: 'app', session: { sessionId: 'target', failedTurnRecovery: {
      resultId: f.record.id, recoveryLogicalTurnId: turnA, recoveryAttempt: 0,
      originalTurnId: 'om_failed', turnId: turnA, caller: {},
    } } } as never;
    __testOnly_setRecoveryOutcomeStore(f.store);
    const turnB = 'schedule:task:B'; linkRecoveryOutcomeContinuation(ds, turnA, turnB, 1);
    const bindingB = recoveryResultBinding(ds, turnB, 1);
    observeRecoveryTerminal(bindingB, { status: 'completed' });
    expect(f.value().execution?.status).toBe('failed');
    observeRecoveryStarted(ds, turnB, 1, 200);
    expect(f.value().execution).toBeUndefined(); expect(f.value().recoveryAttempt).toBe(1);
    replayRecoveryObservations(); replayRecoveryObservations();
    expect(f.value().execution?.status).toBe('completed');
    expect(f.stage()).toBe('delivery_pending');
  });
});
