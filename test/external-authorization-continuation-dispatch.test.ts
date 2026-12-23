import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import type { TrustedCaller } from '../src/types.js';

vi.mock('../src/core/worker-pool.js', () => ({
  sendWorkerInput: vi.fn(),
  findActiveBySessionId: vi.fn(),
  prepareFailedTurnRecoveryIdentity: vi.fn(),
  externalAuthorizationScheduledTurnCaller: vi.fn(),
  isSessionTransferring: () => false,
}));
vi.mock('../src/services/session-store.js', () => ({ updateSession: vi.fn() }));
vi.mock('../src/core/session-manager.js', () => ({ rememberLastCliInput: vi.fn() }));
vi.mock('../src/core/failed-turn-recovery.js', () => ({ failedTurnCaller: vi.fn() }));
vi.mock('../src/core/bot-turn-mutation-gate.js', () => ({
  withBotTurnMutation: async (_app: string, work: () => Promise<unknown>) => work(),
}));
vi.mock('../src/bot-registry.js', () => ({
  getBot: () => ({ resolvedAllowedUsers: [], resolvedBlockedUsers: [] }),
}));

import { continueAfterExternalAuthorization } from '../src/core/external-authorization-continuation.js';
import { sendWorkerInput, findActiveBySessionId, prepareFailedTurnRecoveryIdentity } from '../src/core/worker-pool.js';
import { updateSession } from '../src/services/session-store.js';
import { rememberLastCliInput } from '../src/core/session-manager.js';
import { failedTurnCaller } from '../src/core/failed-turn-recovery.js';

const mocks = {
  send: vi.mocked(sendWorkerInput),
  update: vi.mocked(updateSession),
  prepare: vi.mocked(prepareFailedTurnRecoveryIdentity),
  find: vi.mocked(findActiveBySessionId),
  caller: vi.mocked(failedTurnCaller),
  remember: vi.mocked(rememberLastCliInput),
};

const caller: TrustedCaller = {
  senderType: 'user', requestLarkAppId: 'cli_app', requestUserOpenId: 'ou_actor',
};

function session(): DaemonSession {
  const ds = {
    session: {
      sessionId: 'session', larkAppId: 'cli_app', status: 'active', rootMessageId: 'om_root',
      replyTargets: { turn_one: { rootMessageId: 'om_root', senderOpenId: 'ou_actor' } },
    },
    larkAppId: 'cli_app', chatId: 'oc_chat', scope: 'thread',
    initConfig: { backendType: 'remote-runner' },
    worker: { killed: false, connected: true }, workerReady: true,
  } as DaemonSession;
  mocks.find.mockReturnValue(ds);
  return ds;
}

afterEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});

function dispatch() {
  return {
    fence: vi.fn(() => undefined),
    reserve: vi.fn(async () => true),
    onDispatch: vi.fn(),
  };
}

describe('external authorization continuation submission', () => {
  it('persists preparation, reserves the exact wait, and submits one at-most-once turn', async () => {
    const ds = session();
    mocks.caller.mockReturnValue(caller);
    mocks.send.mockReturnValue(true);
    const d = dispatch();
    const outcome = await continueAfterExternalAuthorization(ds, {
      turnId: 'turn_one', wait: { openId: 'ou_actor', turnIds: ['turn_one'] },
    }, undefined, d);
    expect(outcome).toBe('submitted');
    expect(mocks.update).toHaveBeenCalled();
    expect(d.reserve).toHaveBeenCalledOnce();
    expect(d.onDispatch).toHaveBeenCalledWith('submitted');
    expect(mocks.send).toHaveBeenCalledOnce();
    const [target, , turnId, options] = mocks.send.mock.calls[0];
    expect(target).toBe(ds);
    expect(options).toMatchObject({ atMostOnce: true, trustedCaller: caller });
    expect(ds.authorizationContinuation).toEqual({ turnId, admittedTurnId: 'turn_one' });
    expect(mocks.remember).toHaveBeenCalledWith(ds, expect.any(String), expect.any(Object), turnId);
  });

  it('does not roll back or automatically retry an IPC throw whose acceptance is unknown', async () => {
    const ds = session();
    mocks.caller.mockReturnValue(caller);
    mocks.send.mockImplementation(() => { throw new Error('IPC outcome unknown'); });
    const d = dispatch();
    expect(await continueAfterExternalAuthorization(ds, {
      turnId: 'turn_one', wait: { openId: 'ou_actor', turnIds: ['turn_one'] },
    }, undefined, d)).toBe('dispatch_unknown');
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(d.onDispatch).toHaveBeenCalledWith('dispatch_unknown');
    expect(ds.authorizationContinuation?.admittedTurnId).toBe('turn_one');
  });

  it('rolls back an explicit pre-acceptance rejection but never calls the submitted hook', async () => {
    const ds = session();
    mocks.caller.mockReturnValue(caller);
    mocks.send.mockReturnValue(false);
    const d = dispatch();
    expect(await continueAfterExternalAuthorization(ds, {
      turnId: 'turn_one', wait: { openId: 'ou_actor', turnIds: ['turn_one'] },
    }, undefined, d)).toBe('retry_unsubmitted');
    expect(d.onDispatch).not.toHaveBeenCalled();
    expect(ds.authorizationContinuation).toBeUndefined();
    expect(ds.activeInteractiveTurn).toBeUndefined();
  });

  it('never touches Worker IPC when the durable reservation is lost', async () => {
    const ds = session();
    mocks.caller.mockReturnValue(caller);
    const d = dispatch();
    d.reserve.mockResolvedValue(false);
    expect(await continueAfterExternalAuthorization(ds, {
      turnId: 'turn_one', wait: { openId: 'ou_actor', turnIds: ['turn_one'] },
    }, undefined, d)).toBe('wait_superseded');
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('rechecks caller permission after an asynchronous reservation before IPC', async () => {
    const ds = session();
    let allowed = true;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const deps = {
      callerOf: () => caller,
      mayTalk: () => allowed,
      transferring: () => false,
    };
    const d = dispatch();
    d.reserve.mockImplementation(async () => { await gate; return true; });
    mocks.send.mockReturnValue(true);
    const pending = continueAfterExternalAuthorization(ds, {
      turnId: 'turn_one', wait: { openId: 'ou_actor', turnIds: ['turn_one'] },
    }, deps, d);
    await vi.waitFor(() => expect(d.reserve).toHaveBeenCalledOnce());
    allowed = false;
    release();
    expect(await pending).toBe('caller_not_allowed');
    expect(mocks.send).not.toHaveBeenCalled();
    expect(d.onDispatch).not.toHaveBeenCalled();
    expect(ds.authorizationContinuation).toBeUndefined();
  });
});

describe('internal task terminal authorization native resume',()=>{
 it.each(['submitted','dispatch_unknown'] as const)('binds stable turn, uses native context and no human fallback: %s',async outcome=>{
  const {mkdtempSync,rmSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
  const {InternalTaskBlockedStore}=await import('../src/services/internal-task-blocked-store.js');
  const {continueInternalTaskAuthorization}=await import('../src/core/internal-task-authorization-continuation.js');
  const dir=mkdtempSync(join(tmpdir(),'internal-native-resume-'));
  try{
   const ds=session();Object.assign(ds,{workerGeneration:4,lastTurnTerminalTurnId:'offer'});
   Object.assign(ds.session,{cliSessionId:'native-existing',internalTask:{authorityMode:'original-user',authorityBindingId:'old'}});
   const executor={appId:'cli_app',sessionId:'session',turnId:'offer',workerGeneration:4};
   const store=new InternalTaskBlockedStore(dir,'cli_app');
   const r=store.create({executor,parentTaskId:'parent',taskId:'task',planRevision:2,attempt:3,request:{kind:'authentication',provider:'lark-cli'}});store.transition(r.id,'ready');
   const origin={appId:'source-app',userOpenId:'ou_original',sessionId:'original-session',turnId:'original-turn'};
   const authority={resolve:vi.fn(()=>({status:'verified',origin})),prepare:vi.fn(()=>({mode:'original-user',bindingId:'continued'}))};
   const inbox={cancelledSessions:()=>[],queueResumed:vi.fn()};
   mocks.send.mockImplementation(()=>{if(outcome==='dispatch_unknown')throw new Error('unknown');return true;});
   const options={session:()=>ds,store,authority:authority as any,inbox:inbox as any};
   expect(await continueInternalTaskAuthorization(store.read(r.id)!,options)).toBe(outcome);
   expect(mocks.prepare).not.toHaveBeenCalled();expect(mocks.send).toHaveBeenCalledOnce();
   expect(mocks.send.mock.calls[0][2]).toBe(`bmx-internal-authorized-${r.id}`);
   expect(mocks.send.mock.calls[0][3].trustedCaller).toMatchObject({senderType:'bot',requestLarkAppId:'source-app',requestUserOpenId:'ou_original'});
   expect(mocks.send.mock.calls[0][1].content).not.toContain('original-session');
   expect(store.read(r.id)).toMatchObject({phase:'consumed',attempt:3,continuation:{phase:outcome}});
   expect(inbox.queueResumed).toHaveBeenCalledWith('session',r.id);
   expect(ds.session.cliSessionId).toBe('native-existing');
   await continueInternalTaskAuthorization(store.read(r.id)!,options);expect(mocks.send).toHaveBeenCalledOnce();
  }finally{rmSync(dir,{recursive:true,force:true});}
 });
});
