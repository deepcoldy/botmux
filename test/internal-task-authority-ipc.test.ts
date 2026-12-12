import { afterEach, describe, expect, it, vi } from 'vitest';
import { setInternalTaskAuthorityResolver, routeHasNarrowUntrustedAuth, setIpcAuthSecret, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import * as execution from '../src/core/current-execution.js';
import * as peer from '../src/core/bytedcli-protected-loopback.js';
import { CURRENT_INTERNAL_TASK_AUTHORITY_ROUTE } from '../src/cli/current-execution.js';
import { INTERNAL_TASK_AUTHORITY_SCHEMA } from '../src/services/internal-task-authority.js';
let server: IpcServerHandle | undefined;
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
