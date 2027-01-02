import { recoverEmptyImReply } from '../src/services/im-delivery-recovery.js';
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InternalParentWaitCoordinator, InternalParentWaitStore, type InternalParentWaitHost, type InternalWaitRequest } from '../src/core/internal-parent-wait.js';
const dirs: string[] = [];
const request: InternalWaitRequest = { parentTaskId: 'parent', planRevision: 1,
  turn: { larkAppId: 'app', sessionId: 'session', turnId: 'om_original', dispatchAttempt: 1 },
  origin: { chatId: 'original-group', rootMessageId: 'original-root', sourceMessageId: 'om_original', requesterOpenId: 'requester', authContextRef: 'host-grant-ref' },
  execution: { workerGeneration: 7, nativeSessionId: 'native-session', nativeTurnId: 'native-turn', runtimeBindingId: 'binding' } };
function fixture(overrides: Partial<InternalParentWaitHost> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'internal-parent-wait-')); dirs.push(dir);
  const store = new InternalParentWaitStore(dir);
  const host: InternalParentWaitHost = {
    interruptExactTurn: vi.fn(async record => { expect(store.ownsDelivery(record.turn)).toBe(true); return 'confirmed'; }),
    probeTerminal: vi.fn(async () => 'confirmed'), sessionState: vi.fn(() => 'idle'),
    dispatchWake: vi.fn(async (_record, controls) => controls.beforeDispatch() ? 'accepted' : 'refused'),
    probeWake: vi.fn(async () => 'unknown'), ...overrides,
  };
  return { dir, store, host, coordinator: new InternalParentWaitCoordinator(store, host) };
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
describe('internal parent native park and durable wake', () => {
  it('persists original obligation before stopping; releases no obligation when native turn ends', async () => {
    const { store, host, coordinator } = fixture();
    expect(await coordinator.park(request)).toBe('waiting');
    expect(host.interruptExactTurn).toHaveBeenCalledTimes(1);
    expect(store.read(request.turn)?.phase).toBe('waiting');
    expect(store.read(request.turn)?.origin).toEqual(request.origin);
    expect(store.ownsDelivery(request.turn)).toBe(true);
    expect(host.dispatchWake).not.toHaveBeenCalled();
  });
  it('does not equate unknown interrupt receipt or disappeared worker to parked', async () => {
    const { store, coordinator, host } = fixture({ interruptExactTurn: vi.fn(async () => 'unknown'), probeTerminal: vi.fn(async () => 'unknown') });
    expect(await coordinator.park(request)).toBe('stopping');
    store.queueWake(request.turn, 'join');
    await coordinator.recover();
    expect(store.read(request.turn)?.phase).toBe('stopping');
    expect(host.dispatchWake).not.toHaveBeenCalled();
    expect(() => store.confirmTerminal(request.turn, { ...request.execution, nativeTurnId: 'wrong' })).toThrow();
  });
  it('handles join before native terminal; restarts then wakes once with stable turn identity', async () => {
    const { store, host, dir, coordinator } = fixture({ interruptExactTurn: vi.fn(async () => 'unknown') });
    await coordinator.park(request); store.queueWake(request.turn, 'join');
    const restarted = new InternalParentWaitCoordinator(new InternalParentWaitStore(dir), host);
    await restarted.recover(); await restarted.recover();
    expect(host.dispatchWake).toHaveBeenCalledTimes(1);
    expect(store.read(request.turn)?.phase).toBe('resumed');
    expect(store.ownsDelivery(request.turn)).toBe(true);
  });
  it('100 ordinary recovery scans dispatch no model wake without join', async () => {
    const { store, host, coordinator } = fixture(); await coordinator.park(request);
    const before = store.read(request.turn);
    for (let i = 0; i < 100; i++) await coordinator.recover();
    expect(store.read(request.turn)).toEqual(before);
    expect(host.dispatchWake).not.toHaveBeenCalled();
    expect(host.probeTerminal).not.toHaveBeenCalled();
  });
  it('busy sessions wait and recheck immediately at dispatch; retry wakes exactly once', async () => {
    let state: 'idle' | 'busy' = 'busy';
    const { store, coordinator, host } = fixture({ sessionState: () => state });
    await coordinator.park(request); store.queueWake(request.turn, 'join');
    await coordinator.tick(request.turn); expect(host.dispatchWake).not.toHaveBeenCalled();
    state = 'idle'; await coordinator.tick(request.turn); await coordinator.tick(request.turn);
    expect(host.dispatchWake).toHaveBeenCalledTimes(1);
  });
  it('concurrent wake ticks issue once and preserve unknown acceptance across restart', async () => {
    const { store, host, dir, coordinator } = fixture({ dispatchWake: vi.fn(async (_r, controls) => controls.beforeDispatch() ? 'unknown' : 'refused') });
    await coordinator.park(request); store.queueWake(request.turn, 'join');
    await Promise.all([coordinator.tick(request.turn), coordinator.tick(request.turn)]);
    expect(store.read(request.turn)?.phase).toBe('issuing');
    const initialCalls = vi.mocked(host.dispatchWake).mock.calls.length;
    await new InternalParentWaitCoordinator(new InternalParentWaitStore(dir), host).recover();
    expect(host.dispatchWake).toHaveBeenCalledTimes(initialCalls);
    expect(store.ownsDelivery(request.turn)).toBe(true);
  });
  it('only a positively refused wake can be retried; delivery requires original target receipt', async () => {
    let outcome: 'refused' | 'accepted' = 'refused';
    const { store, coordinator } = fixture({ dispatchWake: vi.fn(async (_r, controls) => controls.beforeDispatch() ? outcome : 'refused') });
    await coordinator.park(request); store.queueWake(request.turn, 'join');
    await coordinator.tick(request.turn); expect(store.read(request.turn)?.phase).toBe('wake_pending');
    outcome = 'accepted'; await coordinator.tick(request.turn);
    expect(() => store.markDelivered(request.turn, { chatId: 'internal-group', messageId: 'result' })).toThrow();
    store.markDelivered(request.turn, { chatId: request.origin.chatId, rootMessageId: request.origin.rootMessageId, messageId: 'provider-final' });
    expect(store.ownsDelivery(request.turn)).toBe(false);
  });
  it('native acceptance proof is immutable across restart and rejects incomplete tuples', () => {
    const { store, dir } = fixture(); store.recordNativeAcceptance(request.turn, request.execution);
    const restarted = new InternalParentWaitStore(dir);
    expect(restarted.nativeAcceptance(request.turn)).toEqual(request.execution);
    expect(() => restarted.recordNativeAcceptance(request.turn, { ...request.execution, nativeTurnId: 'replacement' })).toThrow(/immutable/);
    expect(() => restarted.recordNativeAcceptance({ ...request.turn, turnId: 'new' }, { ...request.execution, runtimeBindingId: '' })).toThrow(/invalid/);
    expect(restarted.nativeAcceptance(request.turn)).toEqual(request.execution);
  });
  it('one corrupted durable record cannot block recovery of independent tasks', async () => {
    const { store, host, dir, coordinator } = fixture();
    await coordinator.park(request); store.queueWake(request.turn, 'join');
    writeFileSync(join(dir, 'internal-parent-wait-v1', `${'f'.repeat(64)}.json`), '{');
    const errors = await coordinator.recover();
    expect(errors).toHaveLength(1); expect(errors[0].recordPath).toContain(`${'f'.repeat(64)}.json`);
    expect(host.dispatchWake).toHaveBeenCalledTimes(1);
    expect(store.read(request.turn)?.phase).toBe('resumed');
  });
  it('definite stop refusal aborts park without claiming success or hiding ordinary recovery', async () => {
    const { store, coordinator } = fixture({ interruptExactTurn: vi.fn(async () => 'refused') });
    expect(await coordinator.park(request)).toBe('refused');
    expect(store.ownsDelivery(request.turn)).toBe(false);
  });
});


it('production empty-reply recovery exits before evidence collection, model summary or publication', async () => {
  const { dir, coordinator } = fixture(); await coordinator.park(request);
  const claim = vi.fn(() => { throw new Error('must not claim/model-recover a parked turn'); });
  const publishFinal = vi.fn(async () => {});
  const options = { dataDir: dir, key: request.turn, journal: { claimEmptyReplyRecovery: claim },
    sink: { kind: 'im', answerRequired: true, recoverEmptyReply: true }, assertCurrent: vi.fn(), publishFinal };
  const outcome = await recoverEmptyImReply(options as unknown as Parameters<typeof recoverEmptyImReply>[0]);
  expect(outcome).toEqual({ kind: 'ineligible' });
  expect(claim).not.toHaveBeenCalled(); expect(publishFinal).not.toHaveBeenCalled();
});

it('ages only proven terminal waits out of recovery and preserves replay protection, usage and the final receipt',async()=>{
  const {store,dir,coordinator,host}=fixture();
  store.prepare(request,1);
  store.markDelivered(request.turn,{chatId:request.origin.chatId,rootMessageId:request.origin.rootMessageId,messageId:'proof'},2);
  const other={...request,parentTaskId:'cancelled',turn:{...request.turn,sessionId:'cancelled'}};
  store.prepare(other,3);store.markCancelled(other.turn,undefined,4);
  const pending={...other,parentTaskId:'pending',turn:{...request.turn,sessionId:'pending'}};
  store.prepare(pending,5);
  const fresh={...other,parentTaskId:'recent',turn:{...request.turn,sessionId:'recent'}};
  store.prepare(fresh);store.abortBeforeStop(fresh.turn,'refused');
  const {readdirSync}=await import('node:fs');
  const count=()=>readdirSync(join(dir,'internal-parent-wait-v1')).filter(n=>n.endsWith('.json')).length;
  expect(count()).toBe(4);
  expect(store.compactTerminals()).toBe(1);
  expect(count()).toBe(3);
  const after=new InternalParentWaitStore(dir);
  expect(after.read(request.turn)?.delivery?.messageId).toBe('proof');
  expect(after.list().filter(w=>w.phase==='delivered')).toHaveLength(1);
  expect(after.prepare(request).phase).toBe('delivered');
  expect(after.currentOwner(request)?.phase).toBe('delivered');
  expect(()=>after.markDelivered(request.turn,{...request.origin,messageId:'duplicate'})).toThrow(/conflicting/);
  expect(after.ownsDelivery(other.turn)).toBe(true);
  expect(after.sessionWaiting('app','pending')).toBe(true);
  expect(after.compactTerminals()).toBe(0);
  await coordinator.recover();expect(host.dispatchWake).not.toHaveBeenCalled();
});
it('ordinary worker session predicates never revisit completed wait files after the initial scan',()=>{
 const {store}=fixture();store.prepare(request);store.markDelivered(request.turn,{...request.origin,messageId:'proof'});
 // Strong reads rescan while the directory stamp is too recent to prove that
 // nothing changed, so look at it from a minute after the last publication.
 const real=Date.now.bind(Date),clock=vi.spyOn(Date,'now').mockImplementation(()=>real()+60_000);
 try{
  expect(store.sessionWaiting('app','other')).toBe(false);const reads=vi.spyOn(store,'read');
  for(let i=0;i<100;i++)expect(store.sessionWaiting('app','other')).toBe(false);
  expect(reads).not.toHaveBeenCalled();
 }finally{clock.mockRestore();}
});
// Whole-second stamps are what filesystems without sub-second times report.
it.each(['fine', 'whole-second'])('sees a publication that leaves a %s directory stamp unchanged right after a scan', precision => {
  const { store, dir } = fixture();
  store.prepare(request);
  const late = { ...store.read(request.turn)!, turn: { ...request.turn, sessionId: 'late' } };
  const probe = new InternalParentWaitStore(dir), errors = vi.fn(), records = join(dir, 'internal-parent-wait-v1');
  const latePath = join(records, `${createHash('sha256').update(JSON.stringify(['app', 'late', 'om_original', 1])).digest('hex')}.json`);
  // Freeze the clock so a stalled machine cannot let the directory settle.
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    writeFileSync(latePath, '{');
    if (precision === 'whole-second') {
      const second = Math.ceil(now / 1_000) + 60;
      utimesSync(records, second, second);
      now = second * 1_000 + 900;
    }
    expect(probe.listActive(errors, true).map(row => row.turn.sessionId)).toEqual(['session']);
    expect(errors).toHaveBeenCalledTimes(1);
    // Rewriting in place never touches the directory stamp, exactly like a new
    // file published within the same timestamp step as the previous change.
    writeFileSync(latePath, JSON.stringify(late));
    expect(probe.listActive(errors, true).map(row => row.turn.sessionId).sort()).toEqual(['late', 'session']);
  } finally { clock.mockRestore(); }
});
it('does not rescan forever after the clock was set back', () => {
  const { store } = fixture();
  store.prepare(request);
  const scans = vi.spyOn(store, 'listHot'), real = Date.now.bind(Date);
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() - 3_600_000);
  try {
    for (let i = 0; i < 20; i++) expect(store.sessionWaiting('app', 'session')).toBe(true);
    expect(scans).toHaveBeenCalledTimes(1);
  } finally { clock.mockRestore(); }
});
it('holds unattended work off instead of throwing while a record is unreadable', () => {
  const { store, dir } = fixture();
  store.prepare(request);
  expect(store.sessionMayBeWaiting('app', 'session')).toBe(true);
  expect(store.sessionMayBeWaiting('app', 'other')).toBe(false);
  const corrupt = join(dir, 'internal-parent-wait-v1', `${'c'.repeat(64)}.json`);
  writeFileSync(corrupt, '{');
  expect(() => store.sessionWaiting('app', 'other')).toThrow();
  expect(store.sessionMayBeWaiting('app', 'other')).toBe(true);
  rmSync(corrupt);
  expect(store.sessionMayBeWaiting('app', 'other')).toBe(false);
});
it('sees independent publications and retains a known live key after transient read failure',async()=>{
 const {store,dir}=fixture();
 expect(store.sessionWaiting('app','session')).toBe(false);
 // Two paths onto the same physical directory hold independent index maps.
 const {symlinkSync}=await import('node:fs');
 const alias=join(dir,'second-process');
 symlinkSync(dir,alias,process.platform==='win32'?'junction':'dir');
 const writer=new InternalParentWaitStore(alias);
 writer.prepare(request);writer.confirmTerminal(request.turn,request.execution);
 expect(store.sessionWaiting('app','session')).toBe(true);
 const failure=vi.spyOn(store,'read').mockImplementationOnce(()=>{throw new Error('EIO');});
 const errors=vi.fn();expect(store.listActive(errors)).toEqual([]);expect(errors).toHaveBeenCalledOnce();
 failure.mockRestore();expect(store.sessionWaiting('app','session')).toBe(true);
 writer.markDelivered(request.turn,{...request.origin,messageId:'verified'});
 expect(store.sessionWaiting('app','session')).toBe(false);
});
it('recovers interrupted initial archive creation but refuses loss of a committed receipt store',async()=>{
 const {store,dir}=fixture();store.prepare(request,1);store.markDelivered(request.turn,{...request.origin,messageId:'proof'},2);
 const path=join(dir,'internal-parent-wait-v1','terminal-v1.sqlite');
 const {openDatabaseSyncOrThrow}=await import('../src/services/sqlite-compat.js');
 openDatabaseSyncOrThrow(path).close();
 const second={...request,parentTaskId:'second',turn:{...request.turn,sessionId:'second'}};
 expect(store.prepare(second).phase).toBe('stopping');
 expect(store.compactTerminals()).toBe(1);
 writeFileSync(path,'');
 expect(()=>store.prepare(request)).toThrow(/missing terminal receipt/);
 expect(store.read(second.turn)?.phase).toBe('stopping');
});

it.each(['corrupt', 'duplicate', 'missing', 'claimed', 'refused', 'wrong generation', 'wrong turn',
  'wrong intent', 'wrong key', 'wrong stable ID', 'wrong binding', 'wrong dispatch', 'wrong timestamp'])
('denies a wake with a %s ownership journal without losing the wait', async state => {
  const { store, coordinator, dir } = fixture();
  await coordinator.park(request);
  store.queueWake(request.turn, 'result');
  const turnId = store.read(request.turn)!.wake!.stableTurnId;
  const target = { ...request.turn, turnId };
  const executor = { sessionId: target.sessionId, dispatchAttempt: 1, workerGeneration: 8 };
  expect(store.claimWake(request.turn, turnId, Date.now(), { ...executor, bootId: 'first' })).toBe(true);
  store.recordWakeAcceptance(request.turn, turnId, executor);
  store.advanceContinuationRevision(request.turn, turnId, executor, 1, 2);
  expect(store.isAcceptedWake(target, 8)).toBe(true);
  const ownerDir = join(dir, 'internal-parent-ownership-v1');
  const path = join(ownerDir, readdirSync(ownerDir).find(name => name.endsWith('.json'))!);
  const journal = JSON.parse(readFileSync(path, 'utf8'));
  const key = Object.keys(journal.claims)[0], claim = journal.claims[key];
  const head = journal.heads[Object.keys(journal.heads)[0]];
  switch (state) {
    case 'duplicate': journal.claims.other = claim; break;
    case 'missing': journal.claims = {}; break;
    case 'claimed': case 'refused': claim.phase = state; break;
    case 'wrong generation': claim.execution.workerGeneration++; break;
    case 'wrong turn': claim.turn.turnId = 'different'; break;
    case 'wrong intent': claim.intentId = 'different'; break;
    case 'wrong key': journal.claims = { other:claim }; break;
    case 'wrong stable ID': claim.stableTurnId = 'different'; break;
    case 'wrong binding': head.request.execution.nativeTurnId = 'different'; break;
    case 'wrong dispatch': claim.dispatch.bootId = 'different'; break;
    case 'wrong timestamp': claim.acceptedAt++; break;
  }
  const broken = state === 'corrupt' ? '{' : JSON.stringify(journal);
  writeFileSync(path, broken);
  const onCorrupt = vi.fn();
  expect(new InternalParentWaitStore(dir).isAcceptedWake(target, 8, onCorrupt)).toBe(false);
  expect(onCorrupt).toHaveBeenCalledWith(path, expect.any(Error));
  expect(readFileSync(path, 'utf8')).toBe(broken);
  expect(store.read(request.turn)?.phase).toBe('resumed');
});

it.each(['delivered', 'cancelled', 'replaced', 'concurrent cancellation'])('rejects a forged or %s internal wake', async state => {
  const { store, coordinator, dir } = fixture();
  await coordinator.park(request);
  store.queueWake(request.turn, 'result');
  const turnId = store.read(request.turn)!.wake!.stableTurnId;
  const target = { ...request.turn, turnId };
  expect(store.isAcceptedWake(target)).toBe(false);
  expect(store.claimWake(request.turn, turnId)).toBe(true);
  store.recordWakeAcceptance(request.turn, turnId, { sessionId: target.sessionId, dispatchAttempt: 1, workerGeneration: 8 });
  const corrupt = vi.fn();
  writeFileSync(join(dir, 'internal-parent-wait-v1', `${'c'.repeat(64)}.json`), '{');
  expect(store.isAcceptedWake(target, 8, corrupt)).toBe(true);
  expect(corrupt).toHaveBeenCalledTimes(1);
  expect(store.isAcceptedWake(target, 7)).toBe(false);
  expect(store.isAcceptedWake({ ...target, sessionId: 'other' })).toBe(false);
  expect(store.isAcceptedWake({ ...target, larkAppId: 'other' })).toBe(false);
  expect(store.isAcceptedWake({ ...target, dispatchAttempt: 2 })).toBe(false);
  const otherTurn = turnId.slice(0, -1) + (turnId.endsWith('0') ? '1' : '0');
  expect(store.isAcceptedWake({ ...target, turnId: otherTurn })).toBe(false);
  if (state === 'concurrent cancellation') {
    const readOwner = store.currentOwner.bind(store);
    vi.spyOn(store, 'currentOwner').mockImplementationOnce(record => {
      new InternalParentWaitStore(dir).markCancelled(request.turn);
      return readOwner(record);
    });
  } else if (state === 'cancelled') store.markCancelled(request.turn);
  else if (state === 'replaced') store.prepare({ ...request, planRevision: 2, turn: { ...request.turn, turnId: 'new-owner' } });
  else store.markDelivered(request.turn, { ...request.origin, messageId: 'delivered' });
  expect(store.isAcceptedWake(target)).toBe(false);
});
