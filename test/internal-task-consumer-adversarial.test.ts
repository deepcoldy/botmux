import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InternalTaskInboxStore } from '../src/core/internal-task-inbox-store.js';
import { InternalTaskRuntimeStore } from '../src/core/internal-task-runtime-store.js';
import { InternalTaskConsumer } from '../src/services/internal-task-consumer.js';
import { internalTaskEventKey, type InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const dirs: string[] = [], consumers: InternalTaskConsumer[] = [];
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_800_000_000_000); });
afterEach(() => { for (const consumer of consumers.splice(0)) consumer.stop(); vi.useRealTimers(); vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'internal-independent-')); dirs.push(dir);
  const inbox = new InternalTaskInboxStore(dir, 'main'), runtime = new InternalTaskRuntimeStore(dir, 'main');
  runtime.transition({ kind: 'plan', parentTaskId: 'parent', eventId: 'plan', planRevision: 1,
    tasks: [{ taskId: 'task', operationId: 'business-write', dependencies: [], inputDigest: 'input', contractDigest: 'contract', producerId: 'worker' }] });
  return { dir, inbox, runtime };
}
function report(eventId = 'result', sideEffect = 'none'): InternalTaskEnvelope {
  return { version: 1, eventId, kind: 'RESULT', taskId: 'task', parentTaskId: 'parent', attempt: 1, planRevision: 1, seq: 1,
    sourceAppId: 'worker', targetAppId: 'main', executionChatId: 'group', executionRootId: 'root',
    payload: { outcome: 'completed', evidence: ['receipt'], output: 'answer', sideEffect } };
}
function route(runtime: InternalTaskRuntimeStore) { runtime.bindExecutionRoute('parent', 'task', 1, 1, { producerId: 'worker', chatId: 'group', rootId: 'root' }); }
function run(options: ConstructorParameters<typeof InternalTaskConsumer>[0]) { const c = new InternalTaskConsumer(options); consumers.push(c); c.start(); return c; }

describe('independent consumer crash and cancellation attacks', () => {
  it('keeps cancellation authoritative when a delayed confirmed write arrives after restart', async () => {
    const { dir, inbox, runtime } = fixture(); route(runtime);
    runtime.transition({ kind: 'park', parentTaskId: 'parent', eventId: 'park', planRevision: 1 });
    inbox.accept(report('late', 'confirmed'), 'a'.repeat(64));
    runtime.transition({ kind: 'cancel', parentTaskId: 'parent', eventId: 'human-cancel', planRevision: 1 });
    const restored = new InternalTaskRuntimeStore(dir, 'main');
    run({ getResources: () => ({ inbox: new InternalTaskInboxStore(dir, 'main'), runtime: restored }) });
    await vi.advanceTimersByTimeAsync(1);
    expect(restored.snapshot('parent')?.phase).toBe('cancelled');
    expect(restored.executionFacts('parent')[0].facts[0].result.sideEffect).toBe('confirmed');
    expect(restored.pendingActions('parent').every(action => action.kind === 'cancel')).toBe(true);
    expect(inbox.receipt(report('late'))?.status).toBe('processed');
  });
  it('recovers runtime commit followed by failed inbox settlement even on the last permitted attempt', async () => {
    const { dir, inbox, runtime } = fixture(); route(runtime);
    inbox.accept(report(), 'a'.repeat(64));
    const settle = inbox.settle.bind(inbox);
    vi.spyOn(inbox, 'settle').mockImplementationOnce(() => { throw new Error('simulated power loss after runtime commit'); }).mockImplementation(settle);
    const first = run({ getResources: () => ({ inbox, runtime }), maxAttempts: 1, baseDelayMs: 100 });
    await vi.advanceTimersByTimeAsync(1); first.stop();
    expect(runtime.executionFacts('parent')[0].facts).toHaveLength(1);
    const reopened = new InternalTaskInboxStore(dir, 'main'), restored = new InternalTaskRuntimeStore(dir, 'main');
    const repeatedMutation = vi.spyOn(restored, 'acceptReport');
    run({ getResources: () => ({ inbox: reopened, runtime: restored }), maxAttempts: 1, baseDelayMs: 100 });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reopened.receipt(report())?.status).toBe('processed');
    expect(restored.executionFacts('parent')[0].facts).toHaveLength(1);
    expect(repeatedMutation).not.toHaveBeenCalled();
  });
  it('survives another lost settlement during read-only reconciliation without spending execution attempts', async () => {
    const { dir, inbox, runtime } = fixture(); route(runtime);
    inbox.accept(report(), 'a'.repeat(64));
    vi.spyOn(inbox, 'settle').mockImplementation(() => { throw new Error('first process marker unavailable'); });
    const first = run({ getResources: () => ({ inbox, runtime }), maxAttempts: 1 });
    await vi.advanceTimersByTimeAsync(1); first.stop();
    const secondInbox = new InternalTaskInboxStore(dir, 'main'), secondRuntime = new InternalTaskRuntimeStore(dir, 'main');
    const secondMutation = vi.spyOn(secondRuntime, 'acceptReport');
    vi.spyOn(secondInbox, 'settle').mockImplementation(() => { throw new Error('second process marker unavailable'); });
    const second = run({ getResources: () => ({ inbox: secondInbox, runtime: secondRuntime }), maxAttempts: 1 });
    await vi.advanceTimersByTimeAsync(30_001); second.stop();
    const thirdInbox = new InternalTaskInboxStore(dir, 'main'), thirdRuntime = new InternalTaskRuntimeStore(dir, 'main');
    const thirdMutation = vi.spyOn(thirdRuntime, 'acceptReport');
    run({ getResources: () => ({ inbox: thirdInbox, runtime: thirdRuntime }), maxAttempts: 1 });
    await vi.advanceTimersByTimeAsync(30_001);
    expect(thirdInbox.receipt(report())).toMatchObject({ status: 'processed', attempts: 1 });
    expect(thirdRuntime.executionFacts('parent')[0].facts).toHaveLength(1);
    expect(secondMutation).not.toHaveBeenCalled(); expect(thirdMutation).not.toHaveBeenCalled();
  });
  it('bounds a failed read-only lookup across restart and never re-enters mutating report handling', async () => {
    const { dir, inbox, runtime } = fixture(); route(runtime); inbox.accept(report(), 'a'.repeat(64));
    // Exhaust the execution lease without settlement, modelling process death.
    inbox.claimDue(Date.now(), 1, 1, 100);
    const readonly = vi.spyOn(runtime, 'hasProcessedReport').mockImplementation(() => { throw new Error('runtime read unavailable'); });
    const mutating = vi.spyOn(runtime, 'acceptReport');
    const first = run({ getResources: () => ({ inbox, runtime }), maxAttempts: 1, baseDelayMs: 10 });
    await vi.advanceTimersByTimeAsync(101); first.stop();
    expect(inbox.receipt(report())).toMatchObject({ status: 'suspended', reason: 'reconciliation_limit' });
    run({ getResources: () => ({ inbox: new InternalTaskInboxStore(dir, 'main'), runtime }), maxAttempts: 1 });
    await vi.advanceTimersByTimeAsync(7 * 24 * 3600_000);
    expect(readonly).toHaveBeenCalledTimes(1); expect(mutating).not.toHaveBeenCalled();
  });
  it('rejects settlement from an expired claim once another process owns the lease', () => {
    const { dir, inbox } = fixture(); inbox.accept(report(), 'a'.repeat(64));
    const old = inbox.claimDue(Date.now(), 1, 8, 100)[0];
    const other = new InternalTaskInboxStore(dir, 'main');
    expect(other.claimDue(Date.now() + 99, 1, 8, 100)).toEqual([]);
    const replacement = other.claimDue(Date.now() + 100, 1, 8, 100)[0];
    expect(() => inbox.settle(old, 'processed', 0)).toThrow('claim lost');
    other.settle(replacement, 'processed', 0);
    expect(inbox.receipt(report())?.status).toBe('processed');
  });
  it('revives long-suspended work once on durable ready epoch and not on repeated notifications', async () => {
    const { dir, inbox, runtime } = fixture(); inbox.accept(report(), 'a'.repeat(64));
    const accept = vi.spyOn(runtime, 'acceptReport');
    const first = run({ getResources: () => ({ inbox, runtime }), maxAttempts: 1 });
    await vi.advanceTimersByTimeAsync(1);
    expect(inbox.receipt(report())?.status).toBe('suspended');
    for (let i = 0; i < 100; i++) { first.notifyAccepted(); first.notifyReady('parent', runtime.readyEpoch('parent')); }
    await vi.advanceTimersByTimeAsync(7 * 24 * 3600_000);
    expect(accept).toHaveBeenCalledTimes(1); first.stop();
    route(runtime); // Lost callback: only persisted epoch remains.
    const restored = new InternalTaskRuntimeStore(dir, 'main');
    run({ getResources: () => ({ inbox: new InternalTaskInboxStore(dir, 'main'), runtime: restored }), maxAttempts: 1 });
    await vi.advanceTimersByTimeAsync(1);
    expect(inbox.receipt(report())?.status).toBe('processed');
  });
  it('isolates a corrupted first inbox payload instead of starving a valid later task', async () => {
    const { dir, inbox, runtime } = fixture(); route(runtime);
    const poison = report('poison'), good = report('good');
    inbox.accept(poison, 'a'.repeat(64)); inbox.accept(good, 'b'.repeat(64));
    const database = join(dir, 'internal-task-inbox-v1', createHash('sha256').update('main').digest('hex') + '.sqlite');
    const db = openDatabaseSyncOrThrow(database);
    try { db.prepare('UPDATE internal_inbox SET payload=? WHERE event_key=?').run('{broken', internalTaskEventKey(poison)); } finally { db.close(); }
    run({ getResources: () => ({ inbox, runtime }), baseDelayMs: 10, maxDelayMs: 20 });
    await vi.advanceTimersByTimeAsync(100);
    expect(inbox.receipt(good)?.status).toBe('processed');
    expect(inbox.receipt(poison)?.status).toBe('quarantined');
  });
  it('isolates a parent with a semantically invalid ready epoch instead of blocking every other parent', async () => {
    const { dir, inbox, runtime } = fixture(); route(runtime);
    inbox.accept(report('good-parent'), 'a'.repeat(64));
    // A format-2 document whose readyEpoch is 0 (semantically corrupt: every
    // persisted transition bumps the epoch to >=1). Hash-named like a real doc.
    const receiver = createHash('sha256').update('main').digest('hex');
    const badParent = 'bad-parent';
    const badDir = join(dir, 'internal-task-runtime-v1', receiver);
    const badPath = join(badDir, createHash('sha256').update(badParent).digest('hex') + '.json');
    writeFileSync(badPath, JSON.stringify({ format: 2, readyEpoch: 0, state: { parentTaskId: badParent, version: 1, phase: 'active', tasks: {} }, outbox: [], inbound: {}, observations: {}, executions: {}, operations: {} }));
    const onError = vi.fn();
    run({ getResources: () => ({ inbox: new InternalTaskInboxStore(dir, 'main'), runtime: new InternalTaskRuntimeStore(dir, 'main') }), onError, baseDelayMs: 10, maxDelayMs: 20 });
    await vi.advanceTimersByTimeAsync(200);
    expect(inbox.receipt(report('good-parent'))?.status).toBe('processed');
  });
  it('deduplicates rejected floods and altered result replays without suppressing conflict evidence', async () => {
    const { inbox, runtime } = fixture(); route(runtime);
    const accept = vi.spyOn(runtime, 'acceptReport');
    const consumer = run({ getResources: () => ({ inbox, runtime }) });
    const invalid = { ...report('rejected'), sourceAppId: 'intruder' };
    inbox.accept(invalid, 'c'.repeat(64)); consumer.notifyAccepted(); await vi.advanceTimersByTimeAsync(1);
    for (let i = 0; i < 100; i++) { inbox.accept(invalid, 'c'.repeat(64)); consumer.notifyAccepted(); }
    await vi.advanceTimersByTimeAsync(1); expect(accept).toHaveBeenCalledTimes(1);
    const original = report(), conflict = report('result', 'confirmed');
    inbox.accept(original, 'a'.repeat(64)); consumer.notifyAccepted(); await vi.advanceTimersByTimeAsync(1);
    for (let i = 0; i < 100; i++) { inbox.accept(conflict, 'b'.repeat(64)); consumer.notifyAccepted(); }
    await vi.advanceTimersByTimeAsync(1);
    expect(runtime.executionFacts('parent')[0].facts).toHaveLength(2);
    expect(inbox.conflicts(original)).toHaveLength(1);
    expect(inbox.conflicts(original)[0].status).toBe('quarantined');
    expect(accept).toHaveBeenCalledTimes(3);
  });
  it('clears the sticky reconcile-only flag when a durable ready epoch revives a suspended row', async () => {
    const { dir, inbox, runtime } = fixture();
    inbox.accept(report(), 'a'.repeat(64));
    const base = Date.now();
    // Last mutating claim at the attempt ceiling; its settlement is lost (process death).
    const lost = inbox.claimDue(base, 1, 1, 100)[0]!;
    expect(lost.reconcileOnly).toBeFalsy();
    // Recovery after the lease expires enters read-only reconciliation and proves no commit.
    const reconcile = inbox.claimDue(base + 1000, 1, 1, 100)[0]!;
    expect(reconcile.reconcileOnly).toBe(true);
    inbox.settle(reconcile, 'suspended', 0, 'execution_not_recorded');
    expect(inbox.receipt(report())).toMatchObject({ status: 'suspended' });
    // The missing route is finally bound, advancing the durable ready epoch; the
    // startup/epoch sync revives the row at the current fake clock.
    route(runtime);
    inbox.ready('parent', runtime.readyEpoch('parent'));
    // A new epoch must allow the row back into the mutating path, not stay read-only forever.
    const consumer = run({ getResources: () => ({ inbox: new InternalTaskInboxStore(dir, 'main'), runtime: new InternalTaskRuntimeStore(dir, 'main') }), maxAttempts: 8 });
    await vi.advanceTimersByTimeAsync(1);
    consumer.stop();
    expect(inbox.receipt(report())?.status).toBe('processed');
    expect(new InternalTaskRuntimeStore(dir, 'main').executionFacts('parent')[0].facts).toHaveLength(1);
  });
  it('does not let a stale reconcile settlement strand work after an epoch advanced in flight', async () => {
    const { dir, inbox, runtime } = fixture();
    inbox.accept(report(), 'a'.repeat(64));
    const base = Date.now();
    // Exhaust the mutating budget; the final settlement is lost.
    const lost = inbox.claimDue(base, 1, 1, 100)[0]!;
    expect(lost.reconcileOnly).toBeFalsy();
    const reconcile = inbox.claimDue(base + 1000, 1, 1, 100)[0]!;
    expect(reconcile.reconcileOnly).toBe(true);
    // The route is bound and the ready epoch advances WHILE the read-only claim
    // is still in flight (row is processing, so ready() cannot revive it yet).
    route(runtime);
    const epoch = runtime.readyEpoch('parent');
    inbox.ready('parent', epoch, base + 2000);
    // The stale claim then settles as not-recorded. Epoch fencing must requeue
    // it rather than write a suspended row that the already-recorded epoch will
    // never revive on repeat notification or restart sweep.
    inbox.settle(reconcile, 'suspended', 0, 'execution_not_recorded');
    inbox.ready('parent', epoch, base + 3000);
    const consumer = run({ getResources: () => ({ inbox: new InternalTaskInboxStore(dir, 'main'), runtime: new InternalTaskRuntimeStore(dir, 'main') }), maxAttempts: 8 });
    await vi.advanceTimersByTimeAsync(1);
    consumer.stop();
    expect(new InternalTaskInboxStore(dir, 'main').receipt(report())?.status).toBe('processed');
    expect(new InternalTaskRuntimeStore(dir, 'main').executionFacts('parent')[0].facts).toHaveLength(1);
  });
  it('reschedules the ready-epoch sweep with backoff when it fails and no row is currently due', async () => {
    const { dir, inbox, runtime } = fixture();
    inbox.accept(report(), 'a'.repeat(64));
    // Park the row as suspended (all recoverable work paused; nextDueAt empty).
    const parked = inbox.claimDue(Date.now(), 1, 1)[0]!;
    inbox.settle(parked, 'suspended', 0, 'attempt_limit');
    expect(inbox.receipt(report())?.status).toBe('suspended');
    // The missing route is now bound, so the next epoch sweep could revive it.
    route(runtime);
    const inbox2 = new InternalTaskInboxStore(dir, 'main');
    const readySpy = vi.spyOn(inbox2, 'ready').mockImplementationOnce(() => { throw new Error('one-shot ready write failure'); });
    const onError = vi.fn();
    const consumer = run({ getResources: () => ({ inbox: inbox2, runtime: new InternalTaskRuntimeStore(dir, 'main') }), onError, baseDelayMs: 10, maxDelayMs: 20 });
    await vi.advanceTimersByTimeAsync(500);
    consumer.stop();
    expect(onError).toHaveBeenCalled();
    expect(readySpy.mock.calls.length).toBeGreaterThan(1);
    expect(new InternalTaskInboxStore(dir, 'main').receipt(report())?.status).toBe('processed');
  });
  it('attributes a conflict RESULT with rewritten task identity to the original execution and freezes the downstream', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'internal-conflict-attr-')); dirs.push(dir);
    const runtime = new InternalTaskRuntimeStore(dir, 'main');
    const inbox = new InternalTaskInboxStore(dir, 'main');
    const up = { taskId: 'a', operationId: 'op-a', dependencies: [], inputDigest: 'i', contractDigest: 'c', producerId: 'w' };
    const down = { taskId: 'b', operationId: 'op-b', dependencies: ['a'], inputDigest: 'i', contractDigest: 'c', producerId: 'w' };
    runtime.transition({ kind: 'plan', parentTaskId: 'parent', eventId: 'plan', planRevision: 1, tasks: [up, down] });
    runtime.bindExecutionRoute('parent', 'a', 1, 1, { producerId: 'w', chatId: 'group', rootId: 'root-a' });
    const original: InternalTaskEnvelope = { version: 1, eventId: 'E', kind: 'RESULT', taskId: 'a', parentTaskId: 'parent', attempt: 1, planRevision: 1, seq: 1, sourceAppId: 'w', targetAppId: 'main', executionChatId: 'group', executionRootId: 'root-a', payload: { outcome: 'completed', evidence: ['e1'], output: 'v1', sideEffect: 'none' } };
    inbox.accept(original, 'a'.repeat(64));
    const first = run({ getResources: () => ({ inbox, runtime }), baseDelayMs: 10 });
    await vi.advanceTimersByTimeAsync(50); first.stop();
    expect(runtime.snapshot('parent')?.tasks.a.status).toBe('completed');
    expect(runtime.pendingActions('parent').some(action => action.taskId === 'b' && action.kind === 'offer')).toBe(true);

    // Same eventId/source/target but rewritten task identity and stronger effect.
    const rewritten: InternalTaskEnvelope = { ...original, taskId: 'missing', payload: { outcome: 'completed', evidence: ['e2'], output: 'v2', sideEffect: 'confirmed' } };
    expect(inbox.accept(rewritten, 'b'.repeat(64))).toBe('conflict');
    const second = run({ getResources: () => ({ inbox: new InternalTaskInboxStore(dir, 'main'), runtime: new InternalTaskRuntimeStore(dir, 'main') }), baseDelayMs: 10 });
    await vi.advanceTimersByTimeAsync(200); second.stop();

    const restored = new InternalTaskRuntimeStore(dir, 'main');
    expect(restored.snapshot('parent')?.reconciledOperations).toContain('op-a');
    expect(restored.snapshot('parent')?.reconciledOperations).toContain('op-b');
    expect(restored.pendingActions('parent').some(action => action.taskId === 'b' && action.kind === 'offer')).toBe(false);
    expect(restored.pendingActions('parent').some(action => action.taskId === 'b' && action.kind === 'cancel')).toBe(true);
    // The altered fact is retained on the original execution as audit evidence.
    expect(restored.executionFacts('parent').find(e => e.taskId === 'a')?.facts).toHaveLength(2);
    // The conflict inbox row is quarantined after reconciliation.
    const conflictRow = inbox.conflicts(original);
    expect(conflictRow).toHaveLength(1);
    expect(conflictRow[0]?.status).toBe('quarantined');
  });
});

describe('original protocol event ownership survives hostile rewrites',()=>{
 it.each(['existing-execution','parent','progress-to-result','root','context-wrapper'] as const)('attributes %s conflicts to the original operation after compaction and restart',async attack=>{
  const {dir,inbox,runtime}=fixture();route(runtime);
  runtime.transition({kind:'plan',parentTaskId:'other-parent',eventId:'other-plan',planRevision:1,tasks:[{taskId:'other',operationId:'other-op',dependencies:[],inputDigest:'i',contractDigest:'c',producerId:'worker'}]});
  runtime.bindExecutionRoute('other-parent','other',1,1,{producerId:'worker',chatId:'group',rootId:'other-root'});
  // A second valid execution exists in the original parent too.
  runtime.transition({kind:'plan',parentTaskId:'parent',eventId:'plan-2',planRevision:2,tasks:[
   {taskId:'task',operationId:'business-write',dependencies:[],inputDigest:'input',contractDigest:'contract',producerId:'worker'},
   {taskId:'other',operationId:'independent-op',dependencies:[],inputDigest:'i',contractDigest:'c',producerId:'worker'}]});
  runtime.bindExecutionRoute('parent','other',2,1,{producerId:'worker',chatId:'group',rootId:'other-root'});
  const original=report('same-event');if(attack==='progress-to-result'){original.kind='PROGRESS';original.payload={message:'working'};}
  inbox.accept(original,'a'.repeat(64));const first=run({getResources:()=>({inbox,runtime})});await vi.advanceTimersByTimeAsync(1);first.stop();
  expect(inbox.receipt(original)?.status).toBe('processed');
  const altered=report('same-event','confirmed');
  if(attack==='existing-execution'){altered.taskId='other';altered.planRevision=2;altered.executionRootId='other-root';}
  if(attack==='parent'){altered.parentTaskId='other-parent';altered.taskId='other';altered.executionRootId='other-root';}
  if(attack==='root')altered.executionRootId='unrelated-root';
  if(attack==='context-wrapper')altered.payload={contextArtifact:{messageId:'untrusted'}};
  inbox.accept(altered,'b'.repeat(64));
  const restored=new InternalTaskRuntimeStore(dir,'main'),reopened=new InternalTaskInboxStore(dir,'main');
  const hydrate=vi.fn(async(e:InternalTaskEnvelope)=>{throw new Error('must not download a conflicting route');});
  const second=run({getResources:()=>({inbox:reopened,runtime:restored}),hydrateReport:hydrate});await vi.advanceTimersByTimeAsync(1);second.stop();
  expect(restored.snapshot('parent')?.reconciledOperations).toContain('business-write');
  expect(restored.snapshot('parent')?.reconciledOperations).not.toContain('independent-op');
  expect(restored.snapshot('other-parent')?.reconciledOperations).toEqual([]);
  expect(restored.executionFacts('parent').find(e=>e.taskId==='other')?.facts).toEqual([]);
  expect(restored.executionFacts('parent').find(e=>e.taskId==='task')?.facts).toHaveLength(attack==='progress-to-result'?1:2);
  expect(reopened.conflicts(original)[0]).toMatchObject({status:'quarantined',reason:'conflict_reconciled'});expect(hydrate).not.toHaveBeenCalled();
 });
});
it('reconciles a cross-parent conflict commit with lost inbox receipt without a second mutation',async()=>{
 const {dir,inbox,runtime}=fixture();route(runtime);
 const original=report('cross-parent-lost');inbox.accept(original,'a'.repeat(64));
 const first=run({getResources:()=>({inbox,runtime})});await vi.advanceTimersByTimeAsync(1);first.stop();
 const altered={...report('cross-parent-lost','confirmed'),parentTaskId:'fabricated-parent',executionRootId:'fabricated-root'};
 inbox.accept(altered,'b'.repeat(64));
 vi.spyOn(inbox,'settle').mockImplementationOnce(()=>{throw new Error('receipt lost after original operation committed');});
 const second=run({getResources:()=>({inbox,runtime}),maxAttempts:1});await vi.advanceTimersByTimeAsync(1);second.stop();
 expect(runtime.executionFacts('parent')[0].facts).toHaveLength(2);
 const restored=new InternalTaskRuntimeStore(dir,'main'),reopened=new InternalTaskInboxStore(dir,'main'),mutate=vi.spyOn(restored,'acceptReport');
 const third=run({getResources:()=>({inbox:reopened,runtime:restored}),maxAttempts:1});await vi.advanceTimersByTimeAsync(120_000);third.stop();
 expect(mutate).not.toHaveBeenCalled();expect(reopened.conflicts(original)[0]).toMatchObject({status:'quarantined',reason:'conflict_reconciled'});
 expect(restored.snapshot('fabricated-parent')).toBeUndefined();expect(restored.executionFacts('parent')[0].facts).toHaveLength(2);
});

it('legacy compact PROGRESS without an execution link freezes its trusted parent rather than silently suspending',async()=>{
 const {dir,inbox,runtime}=fixture();route(runtime);
 const original={...report('legacy-progress'),kind:'PROGRESS' as const,payload:{message:'working'}};
 inbox.accept(original,'a'.repeat(64));const first=run({getResources:()=>({inbox,runtime})});await vi.advanceTimersByTimeAsync(1);first.stop();
 const path=join(dir,'internal-task-runtime-v1',createHash('sha256').update('main').digest('hex'),`${createHash('sha256').update('parent').digest('hex')}.json`);
 const old=JSON.parse(readFileSync(path,'utf8'));delete old.eventExecutions;writeFileSync(path,JSON.stringify(old));
 const oldInbox=openDatabaseSyncOrThrow(join(dir,'internal-task-inbox-v1',`${createHash('sha256').update('main').digest('hex')}.sqlite`));
 try{oldInbox.prepare('DELETE FROM internal_event_identity WHERE event_key=?').run(internalTaskEventKey(original));}finally{oldInbox.close();}
 expect(old.inbound[internalTaskEventKey(original)]).toBe('a'.repeat(64));expect(old.executions[JSON.stringify(['task',1,1])].facts).toEqual([]);
 const altered={...report('legacy-progress','confirmed'),parentTaskId:'attacker-parent',taskId:'guessed-task'};inbox.accept(altered,'b'.repeat(64));
 const restored=new InternalTaskRuntimeStore(dir,'main'),reopened=new InternalTaskInboxStore(dir,'main');
 const second=run({getResources:()=>({inbox:reopened,runtime:restored})});await vi.advanceTimersByTimeAsync(1);second.stop();
 expect(restored.snapshot('parent')?.reconciledOperations).toContain('business-write');expect(restored.snapshot('parent')?.tasks.task.result?.sideEffect).toBe('unknown');
 expect(restored.pendingActions('parent').some(a=>a.kind==='offer')).toBe(false);expect(reopened.conflicts(original)[0].reason).toBe('conflict_reconciled');
 const after=JSON.parse(readFileSync(path,'utf8'));expect(Object.values(after.unattributedConflicts)).toEqual([expect.objectContaining({reason:'legacy_event_execution_unproven_parent_frozen'})]);
 expect(restored.hasProcessedReport(altered,'b'.repeat(64),{originalEventKey:internalTaskEventKey(original),originalParentTaskId:'parent'})).toBe(true);
});
