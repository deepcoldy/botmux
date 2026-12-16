import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setInternalSignalReceiver, setLarkAppId } from '../src/core/dashboard-ipc-server.js';
import { generateDispatchLaunchIpcNonce } from '../src/core/dispatch-launch-ipc-auth.js';
import { InternalTaskInboxStore } from '../src/core/internal-task-inbox-store.js';
import { internalTaskFingerprint, type InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';
import { createInternalSignalReceiver, tryInternalSignal, LOCAL_SIGNAL_ROUTE } from '../src/services/internal-task-local-signal.js';
import { setInternalTaskAuthorityResolver, routeHasNarrowUntrustedAuth, setIpcAuthSecret, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import * as execution from '../src/core/current-execution.js';
import * as peer from '../src/core/bytedcli-protected-loopback.js';
import { CURRENT_INTERNAL_TASK_AUTHORITY_ROUTE } from '../src/cli/current-execution.js';
import { INTERNAL_TASK_AUTHORITY_SCHEMA } from '../src/services/internal-task-authority.js';
let server: IpcServerHandle | undefined;
describe('same-host status delivery', () => {
  const source = 'cli_111', target = 'cli_222', chatId = 'oc_fixed';
  const hostKey = () => 'mock-host-key';
  const peer = (appId: string) => ({ appId, secret: 'test-key-'+appId });
  const event: InternalTaskEnvelope = {
    version:1, eventId:'status', kind:'PRESENCE', taskId:'presence', parentTaskId:'presence', attempt:1,
    planRevision:1, seq:Math.floor(Date.now()/60_000), sourceAppId:source, targetAppId:target,
    executionChatId:chatId, executionRootId:'om_topic', payload:{online:true,running:0,capacity:1},
  };
  let close: (() => void) | undefined;
  let dir: string | undefined;
  afterEach(() => {
    close?.(); setLarkAppId('');
    if (dir) rmSync(dir,{recursive:true,force:true});
  });
  async function setup() {
    setIpcAuthSecret(hostKey()); setLarkAppId(target);
    server = await startIpcServer({host:'127.0.0.1',port:0,authRequired:true});
    const bootInstanceId = generateDispatchLaunchIpcNonce();
    const descriptor = { larkAppId:target, ipcPort:server.port, bootInstanceId };
    dir = mkdtempSync(join(tmpdir(),'internal-local-'));
    const inbox = new InternalTaskInboxStore(dir,target);
    const persist = vi.fn((e: InternalTaskEnvelope, hash: string) => inbox.accept(e,hash));
    const resolve = vi.fn(peer);
    close = setInternalSignalReceiver(target, createInternalSignalReceiver({
      appId:target, chatId, hostKey, peer:resolve, bootInstanceId, persist,
    }));
    return { inbox, resolve, persist, descriptor, send:{appId:source, chatId, peer, hostKey, discover:()=>descriptor} };
  }
  it('requires host authentication and signed proof of durable acceptance, including on replay', async () => {
    const {inbox, send, descriptor, persist} = await setup();
    expect(routeHasNarrowUntrustedAuth('POST',LOCAL_SIGNAL_ROUTE)).toBe(false);
    const res = await fetch('http://127.0.0.1:'+descriptor.ipcPort+LOCAL_SIGNAL_ROUTE,{method:'POST',body:JSON.stringify(event)});
    expect([401,403]).toContain(res.status);
    expect(persist).not.toHaveBeenCalled();
    expect(await tryInternalSignal(event, send)).toBe(true);
    expect(await tryInternalSignal(event, send)).toBe(true);
    expect(inbox.claimDue(Date.now())).toHaveLength(1);
    expect(await tryInternalSignal({...event,payload:{...event.payload,running:1}},send)).toBe(false);
  });
  it('falls back after a restart, lost acknowledgement or missing peer without a second execution', async () => {
    const {inbox, send, descriptor, persist} = await setup();
    expect(await tryInternalSignal(event,{...send,discover:()=>undefined})).toBe(false);
    expect(await tryInternalSignal(event,{...send,discover:()=>({...descriptor,bootInstanceId:generateDispatchLaunchIpcNonce()})})).toBe(false);
    expect(persist).not.toHaveBeenCalled();
    persist.mockImplementationOnce((e,hash) => { inbox.accept(e,hash); throw new Error('ack lost'); });
    expect(await tryInternalSignal(event,send)).toBe(false);
    expect(inbox.accept(event,internalTaskFingerprint(event))).toBe('duplicate');
    expect(inbox.claimDue(Date.now())).toHaveLength(1);
    close?.();
    expect(await tryInternalSignal(event,send)).toBe(false);
  });
  it('keeps business events on the group and rejects stale credentials, in-flight revocation and a different group', async () => {
    const {send, resolve, persist} = await setup();
    for (const kind of ['OFFER','ACK','STARTED','RESULT','CANCEL','STOPPED','CONFIRMATION','USAGE','BLOCKED','RESUMED','PROGRESS'] as const) {
      expect(await tryInternalSignal({...event,kind},send)).toBe(false);
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(await tryInternalSignal(event,{...send,peer:id=>({appId:id,secret:'old-key'})})).toBe(false);
    expect(await tryInternalSignal({...event,executionChatId:'oc_wrong'},{...send,chatId:'oc_wrong'})).toBe(false);
    resolve.mockImplementationOnce(peer).mockImplementationOnce(id=>({appId:id,secret:'rotated'}));
    expect(await tryInternalSignal(event,send)).toBe(false);
    resolve.mockImplementationOnce(id=>({...peer(id),revision:'hosted-old'}))
      .mockImplementationOnce(id=>({...peer(id),revision:'hosted-replacement'}));
    expect(await tryInternalSignal(event,send)).toBe(false);
    expect(persist).not.toHaveBeenCalled();
  });
});
afterEach(async()=>{await server?.close();server=undefined;setInternalTaskAuthorityResolver('cli_worker',undefined);setIpcAuthSecret(null);vi.restoreAllMocks();});
async function post(body:unknown){setIpcAuthSecret('private-host-test-key');server??=await startIpcServer({host:'127.0.0.1',port:0,authRequired:true});return fetch(`http://127.0.0.1:${server.port}${CURRENT_INTERNAL_TASK_AUTHORITY_ROUTE}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});}
function attest(){
 vi.spyOn(peer,'resolveProtectedExecutionPeer').mockResolvedValue({ok:true,peer:{},current:()=>true} as any);
 return vi.spyOn(execution,'resolveDaemonCurrentExecution').mockReturnValue({schema:'botmux.current-execution.v1',status:'verified',larkAppId:'cli_worker',sessionId:'session',chatId:'oc_internal',turnId:'om_offer',workerGeneration:4});
}
describe('internal authority narrow host IPC',()=>{
 it('exposes only the exact protected POST route and attested host executor, never body identity',async()=>{
  attest();const resolver=vi.fn(()=>({schema:INTERNAL_TASK_AUTHORITY_SCHEMA,status:'blocked' as const,reason:'not_issued' as const}));setInternalTaskAuthorityResolver('cli_worker',resolver);
  expect(routeHasNarrowUntrustedAuth('POST',CURRENT_INTERNAL_TASK_AUTHORITY_ROUTE)).toBe(true);expect(routeHasNarrowUntrustedAuth('GET',CURRENT_INTERNAL_TASK_AUTHORITY_ROUTE)).toBe(false);
  const bad=await post({sessionId:'session',origin:{userOpenId:'ou_owner'}});expect(bad.status).toBe(400);expect(resolver).not.toHaveBeenCalled();
  const good=await post({sessionId:'session'});expect(good.status).toBe(200);expect(await good.json()).toMatchObject({status:'internal',authority:{status:'blocked',reason:'not_issued'}});
  expect(resolver).toHaveBeenCalledWith({appId:'cli_worker',sessionId:'session',turnId:'om_offer',workerGeneration:4});
 });
 it('fails closed when no resolver is installed or the peer cannot be proven',async()=>{
  attest();const response=await post({sessionId:'session'});expect(await response.json()).toMatchObject({status:'internal',authority:{status:'blocked',reason:'not_issued'}});
  vi.mocked(peer.resolveProtectedExecutionPeer).mockResolvedValue({ok:false,reason:'test-denial'} as any);
  expect((await post({sessionId:'session'})).status).toBe(403);
 });
 it('rejects an execution change during the resolver and permits ordinary only from a registered host resolver',async()=>{
  const proof=attest();setInternalTaskAuthorityResolver('cli_worker',()=>undefined);
  expect(await (await post({sessionId:'session'})).json()).toMatchObject({status:'ordinary'});
  proof.mockReturnValueOnce({schema:'botmux.current-execution.v1',status:'verified',larkAppId:'cli_worker',sessionId:'session',chatId:'oc_internal',turnId:'om_offer',workerGeneration:4}).mockReturnValueOnce(null);
  expect((await post({sessionId:'session'})).status).toBe(403);
 });
 it('rejects a replacement worker generation even when the app, session and turn IDs did not change',async()=>{
  const proof=attest();setInternalTaskAuthorityResolver('cli_worker',()=>undefined);
  const identity={schema:'botmux.current-execution.v1' as const,status:'verified' as const,larkAppId:'cli_worker',sessionId:'session',chatId:'oc_internal',turnId:'om_offer',workerGeneration:4};
  proof.mockReturnValueOnce(identity).mockReturnValueOnce({...identity,workerGeneration:5});
  expect((await post({sessionId:'session'})).status).toBe(403);
 });

});
