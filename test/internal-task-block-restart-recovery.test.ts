import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { InternalTaskBlockedRuntime, internalBlockSettlementDefers } from '../src/services/internal-task-blocked-runtime.js';
import { InternalTaskBlockedStore } from '../src/services/internal-task-blocked-store.js';
import { InternalTaskWorkerInbox } from '../src/services/internal-task-transport.js';
import type { InternalTaskExecutor } from '../src/services/internal-task-authority.js';
import type { InternalTaskBlockRecord, InternalTaskBlockRequest } from '../src/services/internal-task-blocked-store.js';

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })); });

const REQUEST: InternalTaskBlockRequest = { kind: 'confirmation', question: 'Execute the write?' };
const AUTH = { schema: 'botmux.internal-task-authority.v1', status: 'verified' } as const;

function stopJournalDir(dir: string): string {
  return join(dir, 'internal-task-stop-intents-v1', createHash('sha256').update('worker').digest('hex'));
}
function journalCount(dir: string): number {
  try { return readdirSync(stopJournalDir(dir)).filter(n => n.endsWith('.json')).length; }
  catch { return 0; }
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'block-restart-'));
  dirs.push(dir);
  const inbox = new InternalTaskWorkerInbox(dir, 'worker', { capacity: 1 });
  const offer = { version: 1 as const, eventId: 'offer', kind: 'OFFER' as const, sourceAppId: 'main', targetAppId: 'worker',
    taskId: 'task', parentTaskId: 'parent', planRevision: 1, attempt: 1, seq: 1,
    executionChatId: 'oc_internal', executionRootId: 'om_internal', payload: {} };
  inbox.acceptControl(offer, 'a'.repeat(64));
  const claim = inbox.claimOffers()[0]!;
  inbox.completeStart(claim);
  inbox.bindSlotExecution(claim.sessionId, 'offer', 1);
  const executor: InternalTaskExecutor = { appId: 'worker', sessionId: claim.sessionId, turnId: 'offer', workerGeneration: 1 };
  const store = new InternalTaskBlockedStore(dir, 'worker');
  const onError = vi.fn();
  const options = {
    dataDir: dir, appId: 'worker', inbox,
    authority: () => ({ ...AUTH }) as never,
    current: () => true,
    probe: vi.fn(async () => 'ready' as const),
    onError,
  };
  const runtime = new InternalTaskBlockedRuntime(options);
  return { dir, inbox, store, runtime, executor, options, onError,
    sid: claim.sessionId,
    readyBlock(): InternalTaskBlockRecord {
      const created = store.create({ executor, request: REQUEST, parentTaskId: 'parent', taskId: 'task', planRevision: 1, attempt: 1 });
      store.transition(created.id, 'ready');
      return store.read(created.id)!;
    } };
}

/** Simulate a process restart: brand-new store/inbox/runtime instances over the
 * same durable dataDir. The in-memory terminal marker is absent by construction. */
function restart(f: ReturnType<typeof setup>, overrides: { current?: () => boolean; continueTerminal?: (r: InternalTaskBlockRecord) => Promise<void> | void } = {}) {
  const inbox = new InternalTaskWorkerInbox(f.dir, 'worker', { capacity: 1 });
  const runtime = new InternalTaskBlockedRuntime({
    ...f.options,
    inbox,
    current: overrides.current ?? (() => false),
    continueTerminal: overrides.continueTerminal,
  });
  return { inbox, runtime };
}

describe('restart convergence of durable internal-task blocks', () => {
  it('approved ready block with durable terminal proof, no memory marker -> needs_recovery and exact slot reconciliation', async () => {
    const f = setup();
    const block = f.readyBlock();
    // Pre-crash native terminal edge reached the host; the settlement policy
    // deferred because the block was still active, so the proof journal is
    // durable (this is exactly what stageTerminal writes before the policy).
    expect(f.inbox.observeTerminal(f.sid, 'offer', 1, () => false)).toBe(false);
    expect(f.inbox.occupiedSlots()).toBe(1);
    expect(journalCount(f.dir)).toBe(1);

    const r = restart(f, { current: () => false });
    const result = await r.runtime.recoverRestart();

    expect(f.onError).not.toHaveBeenCalled();
    expect(result.recovered).toContain(block.id);
    expect(r.runtime.store.read(block.id)?.phase).toBe('needs_recovery');
    // The exact durable proof releases the slot with one real STOPPED.
    expect(r.inbox.occupiedSlots()).toBe(0);
    const stopped = r.inbox.pendingReports().filter(e => e.kind === 'STOPPED');
    expect(stopped).toHaveLength(1);
    expect(stopped[0]!.payload).toEqual({ reason: 'native_terminal', workerGeneration: 1, turnId: 'offer' });
    // The parent still receives the uncertain RESULT; no business replay.
    expect(r.inbox.pendingReports().some(e => e.kind === 'RESULT'
      && (e.payload as { output?: { code?: string } }).output?.code === 'internal_execution_uncertain')).toBe(true);

    // A later pump replay and a second convergence must not duplicate STOPPED.
    r.inbox.recoverSlotStops(() => {});
    await r.runtime.recoverRestart();
    expect(r.inbox.pendingReports().filter(e => e.kind === 'STOPPED')).toHaveLength(1);
    expect(journalCount(f.dir)).toBe(0);
  });

  it('waiting (not approved) block is never force-recovered or released', async () => {
    const f = setup();
    const begun = await f.runtime.handle(f.executor, { action: 'begin', request: REQUEST });
    expect(begun.status).toBe('pending');
    const id = begun.id;
    // Even with a durable terminal journal, an undecided block must keep
    // waiting for the human decision.
    f.inbox.observeTerminal(f.sid, 'offer', 1, () => false);

    const r = restart(f, { current: () => false });
    const result = await r.runtime.recoverRestart();

    expect(result.deferred).toContain(id);
    expect(r.runtime.store.read(id)?.phase).toBe('waiting');
    expect(r.inbox.occupiedSlots()).toBe(1);
    expect(r.inbox.pendingReports().some(e => e.kind === 'STOPPED')).toBe(false);
    expect(r.inbox.pendingReports().some(e => e.kind === 'RESULT')).toBe(false);
    expect(internalBlockSettlementDefers(r.runtime.store, f.sid)).toBe(true);
    expect(journalCount(f.dir)).toBe(1);
  });

  it('safe continuation with durable proof and live same-generation executor claims once (CAS), no duplicate dispatch', async () => {
    const f = setup();
    const block = f.readyBlock();
    f.inbox.observeTerminal(f.sid, 'offer', 1, () => false);

    let dispatches = 0;
    const holder: { runtime?: InternalTaskBlockedRuntime } = {};
    const driver = vi.fn(async (record: InternalTaskBlockRecord) => {
      const runtime = holder.runtime!;
      // Mirror the real continueInternalTaskAuthorization reserve: the
      // durable claim is the at-most-once boundary.
      if (runtime.store.claimContinuation(record.id, record.executor, `bmx-internal-authorized-${record.id}`)) {
        dispatches += 1;
        runtime.store.finishContinuation(record.id, 'submitted');
      }
    });
    const r = restart(f, { current: () => true, continueTerminal: driver });
    holder.runtime = r.runtime;

    // Overlapping recovery passes (equivalent to the live tick racing boot).
    await Promise.all([r.runtime.recoverRestart(), r.runtime.recoverRestart()]);

    expect(dispatches).toBe(1);
    expect(r.runtime.store.read(block.id)).toMatchObject({
      phase: 'consumed', continuation: { phase: 'submitted', turnId: `bmx-internal-authorized-${block.id}` },
    });
    // The continuation turn has not terminated yet: no fake slot release.
    expect(r.inbox.occupiedSlots()).toBe(1);
    expect(r.inbox.pendingReports().some(e => e.kind === 'STOPPED')).toBe(false);
  });

  it('already-claimed durable continuation is never re-dispatched; predecessor receipt cannot release its capacity', async () => {
    const f = setup();
    const block = f.readyBlock();
    expect(f.store.claimContinuation(block.id, f.executor, `bmx-internal-authorized-${block.id}`)).toBe(true);
    f.inbox.observeTerminal(f.sid, 'offer', 1, () => false);

    const driver = vi.fn(async () => { throw new Error('must not re-dispatch a claimed continuation'); });
    const r = restart(f, { current: () => true, continueTerminal: driver });
    const result = await r.runtime.recoverRestart();

    expect(driver).not.toHaveBeenCalled();
    expect(result.deferred).toContain(block.id);
    const saved = r.runtime.store.read(block.id)!;
    expect(saved.phase).toBe('ready');
    expect(saved.continuation).toMatchObject({ phase: 'reserved', turnId: `bmx-internal-authorized-${block.id}` });
    expect(r.inbox.occupiedSlots()).toBe(1);
    expect(r.inbox.pendingReports().filter(e => e.kind === 'STOPPED')).toHaveLength(0);
  });

  it('waiting confirmation with a durable approved decision is converged after restart', async () => {
    const f = setup();
    const begun = await f.runtime.handle(f.executor, { action: 'begin', request: REQUEST });
    const id = begun.id;
    const confirmation = { version: 1 as const, eventId: 'confirmation', kind: 'CONFIRMATION' as const, sourceAppId: 'main',
      targetAppId: 'worker', taskId: 'task', parentTaskId: 'parent', planRevision: 1, attempt: 1, seq: 5,
      executionChatId: 'oc_internal', executionRootId: 'om_internal', payload: { blockId: id, outcome: 'approved' as const } };
    expect(f.inbox.acceptControl(confirmation, 'b'.repeat(64))).toBe('processed');

    const r = restart(f, { current: () => false });
    await r.runtime.recoverRestart();

    // No live executor/durable terminal boundary post-restart: park and
    // reconcile rather than replaying the approved operation.
    expect(r.runtime.store.read(id)?.phase).toBe('needs_recovery');
    expect(r.inbox.occupiedSlots()).toBe(1); // no terminal proof yet: retained for precise reconciliation
    expect(r.inbox.pendingReports().some(e => e.kind === 'RESULT')).toBe(true);
  });

  it('waiting confirmation with a durable denied decision is cancelled after restart', async () => {
    const f = setup();
    const begun = await f.runtime.handle(f.executor, { action: 'begin', request: REQUEST });
    const id = begun.id;
    const confirmation = { version: 1 as const, eventId: 'confirmation-deny', kind: 'CONFIRMATION' as const, sourceAppId: 'main',
      targetAppId: 'worker', taskId: 'task', parentTaskId: 'parent', planRevision: 1, attempt: 1, seq: 5,
      executionChatId: 'oc_internal', executionRootId: 'om_internal', payload: { blockId: id, outcome: 'denied' as const } };
    expect(f.inbox.acceptControl(confirmation, 'c'.repeat(64))).toBe('processed');

    const r = restart(f, { current: () => false });
    const result = await r.runtime.recoverRestart();
    expect(result.recovered).toContain(id);
    expect(r.runtime.store.read(id)?.phase).toBe('cancelled');
    expect(r.inbox.occupiedSlots()).toBe(1);
  });

  it('live executor without durable terminal proof still parks and retains the slot for precise reconciliation', async () => {
    const f = setup();
    const block = f.readyBlock();
    // No stop journal/pending proof at all; memory marker is unavailable.
    const driver = vi.fn(async () => { throw new Error('continuation without durable terminal proof must be refused'); });
    const r = restart(f, { current: () => true, continueTerminal: driver });
    await r.runtime.recoverRestart();

    expect(driver).not.toHaveBeenCalled();
    expect(r.runtime.store.read(block.id)?.phase).toBe('needs_recovery');
    expect(r.inbox.occupiedSlots()).toBe(1);
    expect(r.inbox.pendingReports().filter(e => e.kind === 'STOPPED')).toHaveLength(0);
    expect(r.inbox.pendingReports().some(e => e.kind === 'RESULT')).toBe(true);

    // A later verified terminal callback replays through the narrowed policy
    // (needs_recovery no longer defers) and releases with the real proof.
    const allows = vi.fn((sessionId: string) => !internalBlockSettlementDefers(r.runtime.store, sessionId));
    expect(r.inbox.observeTerminal(f.sid, 'offer', 1, allows)).toBe(true);
    expect(r.inbox.occupiedSlots()).toBe(0);
    expect(r.inbox.pendingReports().filter(e => e.kind === 'STOPPED')).toHaveLength(1);
    expect(allows).toHaveBeenCalledWith(f.sid, 'offer', 1);
  });
  it.each(['other-generation','replacement','live-successor'] as const)('does not fail a running slot (%s)',async state=>{
    const f=setup(),block=f.readyBlock();
    if(state==='live-successor')f.store.claimContinuation(block.id,f.executor,'next');
    else f.store.transition(block.id,'needs_recovery');
    f.inbox.bindSlotExecution(f.sid,state==='other-generation'?'offer':'next',state==='other-generation'?2:1);
    await restart(f).runtime.recoverRestart();
    expect(f.inbox.occupiedSlots()).toBe(1);
    expect(f.inbox.pendingReports().some(e=>e.kind==='STOPPED'||e.kind==='RESULT')).toBe(false);
  });
  it('a second pending approval keeps the shared slot and disposition open',async()=>{
    const f=setup();f.readyBlock();
    await f.runtime.handle(f.executor,{action:'begin',request:{kind:'confirmation',question:'Second action?'}});
    f.inbox.observeTerminal(f.sid,'offer',1,()=>false);await restart(f).runtime.recoverRestart();
    expect(f.inbox.occupiedSlots()).toBe(1);
    expect(f.inbox.pendingReports().some(e=>e.kind==='RESULT'||e.kind==='STOPPED')).toBe(false);
  });

  it('restart reconciliation still releases on exact proof when uncertain RESULT write fails', async () => {
    const f = setup();
    const block = f.readyBlock();
    f.inbox.observeTerminal(f.sid, 'offer', 1, () => false); // durable proof journal
    const r = restart(f, { current: () => false });
    // The report store fails (disk/IO) before the proof-verified release.
    vi.spyOn(r.inbox, 'queueUnknownExecution').mockImplementation(() => { throw new Error('report disk full'); });

    const result = await r.runtime.recoverRestart();

    expect(result.recovered).toContain(block.id);
    expect(f.onError).toHaveBeenCalled(); // best-effort failure is observed, not fatal
    // The exact durable proof still releases the slot with one real STOPPED.
    expect(r.inbox.occupiedSlots()).toBe(0);
    expect(r.inbox.pendingReports().filter(e => e.kind === 'STOPPED')).toHaveLength(1);
  });

  it('cold orphan terminal reconciliation survives a failing uncertain RESULT write and proof release still runs', () => {
    const f = setup();
    f.readyBlock();
    f.inbox.observeTerminal(f.sid, 'offer', 1, () => false);
    vi.spyOn(f.inbox, 'queueUnknownExecution').mockImplementation(() => { throw new Error('report disk full'); });

    // Cold daemon (restored, no attached live executor): policy calls the
    // orphan reconciliation, which must not throw on the report-write fault.
    expect(() => f.runtime.reconcileOrphanedTerminal(f.executor, { restored: true, attached: false })).not.toThrow();
    expect(f.onError).toHaveBeenCalled();
    expect(f.inbox.occupiedSlots()).toBe(1); // orphan policy does not release itself

    // The subsequent exact proof-verified release is independent of the failed
    // uncertain report and still finalizes one STOPPED.
    expect(f.inbox.releaseSlot(f.sid, { reason: 'native_terminal', workerGeneration: 1, turnId: 'offer' })).toBe(true);
    expect(f.inbox.occupiedSlots()).toBe(0);
    expect(f.inbox.pendingReports().filter(e => e.kind === 'STOPPED')).toHaveLength(1);
  });

});
