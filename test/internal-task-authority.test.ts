import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InternalTaskAuthorityStore, internalTaskExecutionPrincipal, isInternalTaskAuthorityContext,
  type InternalTaskAuthorityBinding, type InternalTaskLiveBinding } from '../src/services/internal-task-authority.js';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'internal-authority-')); dirs.push(dir);
  let now = 1000;
  const live = new Map<string, InternalTaskLiveBinding>();
  const verifyOrigin = vi.fn(() => true);
  const options = { dataDir: dir, secret: 'host-signing-secret', hostId: 'host-one', now: () => now,
    resolveLiveBinding: (id: string) => live.get(id), verifyOrigin };
  const store = new InternalTaskAuthorityStore(options);
  const binding: InternalTaskAuthorityBinding = { mode: 'original_local', hostId: 'host-one', taskId: 'task', parentTaskId: 'parent',
    attempt: 1, planRevision: 2, issuedAt: 1000, expiresAt: 3000,
    executor: { appId: 'cli_worker', sessionId: 'worker-session', turnId: 'om_offer', workerGeneration: 3 },
    origin: { appId: 'cli_main', userOpenId: 'ou_human', userUnionId: 'on_human', verifiedEmail: 'user@example.test',
      sessionId: 'origin-session', turnId: 'om_request', chatId: 'oc_user', rootMessageId: 'om_root' } };
  const id = store.issue(binding); live.set(id, { ...binding, liveness: 'active' });
  const resolve = () => store.resolve({ internal: true, authorityId: id, executor: binding.executor });
  return { dir, options, store, binding, id, live, resolve, verifyOrigin, setNow: (value: number) => { now = value; } };
}
describe('host-owned internal task authority', () => {
  it('recovers the original app-scoped principal after restart without copying credentials or rewriting executor', () => {
    const f = fixture(), restarted = new InternalTaskAuthorityStore(f.options);
    const context = restarted.resolve({ internal: true, authorityId: f.id, executor: f.binding.executor });
    expect(context).toMatchObject({ status: 'verified', origin: { appId: 'cli_main', userOpenId: 'ou_human' }, executor: { appId: 'cli_worker' } });
    expect(isInternalTaskAuthorityContext(context)).toBe(true);
    expect(internalTaskExecutionPrincipal(context, { sessionId: 'worker-session', turnId: 'om_offer' }, 1001)).toMatchObject({ appId: 'cli_main' });
    expect(f.verifyOrigin).toHaveBeenCalledTimes(2);
  });
  it('never falls back when an explicitly internal task has no binding, expired proof, or invalid origin', () => {
    const f = fixture();
    expect(f.store.resolve({ internal: true, executor: f.binding.executor })).toMatchObject({ status: 'blocked', reason: 'missing_binding' });
    f.setNow(3000); expect(f.resolve()).toMatchObject({ status: 'blocked', reason: 'expired' });
    f.setNow(1000); f.verifyOrigin.mockReturnValue(false); expect(f.resolve()).toMatchObject({ status: 'blocked', reason: 'origin_unverified' });
  });
  it.each(['attempt', 'planRevision'] as const)('denies changed live %s', field => {
    const f = fixture(); f.live.set(f.id, { ...f.binding, [field]: 9, liveness: 'active' });
    expect(f.resolve()).toMatchObject({ status: 'blocked', reason: 'binding_conflict' });
  });
  it('denies mismatched worker generations, cancelled work and a revoked grant after restart', () => {
    const f = fixture();
    expect(f.store.resolve({ internal: true, authorityId: f.id, executor: { ...f.binding.executor, workerGeneration: 4 } })).toMatchObject({ status: 'blocked', reason: 'executor_mismatch' });
    f.live.set(f.id, { ...f.binding, liveness: 'cancelled' }); expect(f.resolve()).toMatchObject({ status: 'blocked', reason: 'inactive' });
    f.live.set(f.id, { ...f.binding, liveness: 'active' }); f.store.revoke(f.id);
    expect(new InternalTaskAuthorityStore(f.options).resolve({ internal: true, authorityId: f.id, executor: f.binding.executor })).toMatchObject({ status: 'blocked', reason: 'inactive' });
  });
  it('cannot reuse a genuine signed lease from another host or another executor user session', () => {
    const f = fixture();
    expect(new InternalTaskAuthorityStore({ ...f.options, hostId: 'host-two' }).resolve({ internal: true, authorityId: f.id, executor: f.binding.executor })).toMatchObject({ status: 'blocked', reason: 'wrong_host' });
    expect(f.store.resolve({ internal: true, authorityId: f.id, executor: { ...f.binding.executor, sessionId: 'another-user-session' } })).toMatchObject({ status: 'blocked', reason: 'executor_mismatch' });
  });
  it('verifies the signed record rather than trusting a modified serialized origin', () => {
    const f = fixture(), directory = join(f.dir, 'internal-task-authority-v1');
    const path = join(directory, readdirSync(directory).find(name => name.endsWith('.json'))!);
    const raw = JSON.parse(readFileSync(path, 'utf8')); raw.payload.binding.origin.userOpenId = 'ou_owner';
    writeFileSync(path, JSON.stringify(raw)); expect(f.resolve()).toMatchObject({ status: 'blocked', reason: 'invalid_signature' });
  });
  it('lets auth recovery identify the original user but never treats waiting_auth as execution permission', () => {
    const f = fixture(); f.live.set(f.id, { ...f.binding, liveness: 'waiting_auth' });
    expect(f.resolve()).toMatchObject({ status: 'blocked', reason: 'authentication_required' });
    const auth = f.store.resolve({ internal: true, authorityId: f.id, executor: f.binding.executor, purpose: 'authentication' });
    expect(auth).toMatchObject({ status: 'verified', purpose: 'authentication' });
    expect(internalTaskExecutionPrincipal(auth, { sessionId: 'worker-session', turnId: 'om_offer' }, 1001)).toBeUndefined();
  });
  it('remote execution has no original-user authority and cannot smuggle an origin into its strict schema', () => {
    const f = fixture(); const { origin: _origin, ...common } = f.binding as Extract<InternalTaskAuthorityBinding, { mode: 'original_local' }>;
    const remote = { ...common, mode: 'independent_remote' as const };
    expect(() => f.store.issue({ ...remote, origin: _origin } as unknown as InternalTaskAuthorityBinding)).toThrow();
    const id = f.store.issue(remote); f.live.set(id, { ...remote, liveness: 'active' });
    const context = f.store.resolve({ internal: true, authorityId: id, executor: remote.executor });
    expect(context.status).toBe('independent_remote'); expect(context).not.toHaveProperty('origin');
    expect(internalTaskExecutionPrincipal(context, { sessionId: 'worker-session', turnId: 'om_offer' }, 1001)).toBeUndefined();
  });
});

import { attestInternalTaskWorkerExecution } from '../src/services/internal-task-authority.js';
it('attests the exact live gateway worker without granting its sibling or recycled PID authority',()=>{
 const session={larkAppId:'cli_worker',workerGeneration:3,worker:{pid:123,connected:true,killed:false},session:{sessionId:'worker-session',status:'active'},managedTurnOrigin:{turnId:'om_offer',capability:'host-held-capability'}};
 const input={sessionId:'worker-session',peer:{pid:123,procStart:'start1'},findSession:()=>session,readProcessStart:()=> 'start1'};
 expect(attestInternalTaskWorkerExecution(input)).toEqual({appId:'cli_worker',sessionId:'worker-session',turnId:'om_offer',workerGeneration:3});
 expect(attestInternalTaskWorkerExecution({...input,peer:{pid:124,procStart:'start1'}})).toBeUndefined();
 expect(attestInternalTaskWorkerExecution({...input,readProcessStart:()=> 'recycled'})).toBeUndefined();
 session.worker.connected=false;expect(attestInternalTaskWorkerExecution(input)).toBeUndefined();
});
