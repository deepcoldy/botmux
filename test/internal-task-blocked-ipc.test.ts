import {afterEach,describe,expect,it,vi} from 'vitest';
import {setIpcAuthSecret,startIpcServer,routeHasNarrowUntrustedAuth,type IpcServerHandle} from '../src/core/dashboard-ipc-server.js';
import {INTERNAL_TASK_BLOCK_ROUTE,setInternalTaskBlockHandler} from '../src/services/internal-task-blocked-runtime.js';
import * as peer from '../src/core/bytedcli-protected-loopback.js';
import * as attestation from '../src/core/current-actor-attestation.js';
let server:IpcServerHandle|undefined,stop:(()=>void)|undefined;
afterEach(async()=>{await server?.close();server=undefined;stop?.();stop=undefined;setIpcAuthSecret(null);vi.restoreAllMocks();});
async function post(body:unknown){setIpcAuthSecret('private-test');server??=await startIpcServer({host:'127.0.0.1',port:0,authRequired:true});return fetch(`http://127.0.0.1:${server.port}${INTERNAL_TASK_BLOCK_ROUTE}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});}
const request={kind:'authentication',provider:'lark-cli',scopes:['doc:read']};
function attest(){vi.spyOn(peer,'resolveProtectedExecutionPeer').mockResolvedValue({ok:true,peer:{},current:()=>true} as any);vi.spyOn(attestation,'attestCurrentExecutionLoopbackPeer').mockReturnValue({ds:{larkAppId:'worker',workerGeneration:3},turnId:'offer'} as any);}
describe('blocked-task private host route',()=>{
 it('uses exact attested worker, ignores no caller-provided identity and registers the narrow POST route',async()=>{
  attest();const handle=vi.fn(async()=>({id:'a'.repeat(64),status:'pending' as const}));stop=setInternalTaskBlockHandler('worker',handle);
  expect(routeHasNarrowUntrustedAuth('POST',INTERNAL_TASK_BLOCK_ROUTE)).toBe(true);
  expect((await post({sessionId:'session',executor:{appId:'owner'},command:{action:'begin',request}})).status).toBe(400);expect(handle).not.toHaveBeenCalled();
  const r=await post({sessionId:'session',command:{action:'begin',request}});expect(r.status).toBe(200);
  expect(handle).toHaveBeenCalledWith({appId:'worker',sessionId:'session',turnId:'offer',workerGeneration:3},{action:'begin',request});
 });
 it('unattested caller cannot create a wait or obtain approval',async()=>{
  vi.spyOn(peer,'resolveProtectedExecutionPeer').mockResolvedValue({ok:false,reason:'unverified'} as any);
  const handler=vi.fn();stop=setInternalTaskBlockHandler('worker',handler);
  expect((await post({sessionId:'session',command:{action:'begin',request}})).status).toBe(403);expect(handler).not.toHaveBeenCalled();
 });
 it('does not accept readiness/answer assertions as a check command',async()=>{
  attest();const handler=vi.fn();stop=setInternalTaskBlockHandler('worker',handler);
  expect((await post({sessionId:'session',command:{action:'check',id:'a'.repeat(64),ready:true}})).status).toBe(400);
  expect((await post({sessionId:'session',command:{action:'begin',request:{...request,token:'secret'}}})).status).toBe(400);
  expect(handler).not.toHaveBeenCalled();
 });
});
