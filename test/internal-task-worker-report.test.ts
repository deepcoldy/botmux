import { afterEach, describe, expect, it, vi } from 'vitest';
import { setInternalTaskReportHandler, setIpcAuthSecret, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import * as peer from '../src/core/bytedcli-protected-loopback.js';
import * as attestation from '../src/core/current-actor-attestation.js';
import { INTERNAL_TASK_REPORT_ROUTE, validateInternalWorkerReport } from '../src/services/internal-task-worker-runtime.js';
import { cmdInternalTask } from '../src/cli/internal-task-command.js';
let server:IpcServerHandle|undefined;
afterEach(async()=>{ await server?.close();server=undefined;setInternalTaskReportHandler('cli_worker',undefined);setIpcAuthSecret(null);vi.restoreAllMocks(); });
const report={outcome:'completed',evidence:['artifact'],output:'done',sideEffect:'none'};
async function post(body:unknown){setIpcAuthSecret('private-report-test-key');server??=await startIpcServer({host:'127.0.0.1',port:0,authRequired:true});return fetch(`http://127.0.0.1:${server.port}${INTERNAL_TASK_REPORT_ROUTE}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});}
describe('dedicated worker report',()=>{
 it('does not allow a human/control process to assert a producer or frozen internal marker',async()=>{
  const handler=vi.fn();setInternalTaskReportHandler('cli_worker',handler);
  expect((await post({sessionId:'session',report,sourceAppId:'cli_worker'})).status).toBe(400);
  vi.spyOn(peer,'resolveProtectedExecutionPeer').mockResolvedValue({ok:true,peer:{},current:()=>true} as any);
  const proof=vi.spyOn(attestation,'attestCurrentExecutionLoopbackPeer').mockReturnValue({ds:{larkAppId:'cli_worker',session:{}},turnId:'turn'} as any);
  expect((await post({sessionId:'session',report})).status).toBe(403);expect(handler).not.toHaveBeenCalled();
  proof.mockReturnValue(null);expect((await post({sessionId:'session',report})).status).toBe(403);
 });
 it('hands only a live internally marked executor and validated result to its configured host handler',async()=>{
  vi.spyOn(peer,'resolveProtectedExecutionPeer').mockResolvedValue({ok:true,peer:{},current:()=>true} as any);
  const ds={larkAppId:'cli_worker',session:{internalTask:{eventId:'offer'}}};
  vi.spyOn(attestation,'attestCurrentExecutionLoopbackPeer').mockReturnValue({ds,turnId:'offer'} as any);
  const handler=vi.fn(()=>({queued:true}));setInternalTaskReportHandler('cli_worker',handler);
  expect((await post({sessionId:'session',report})).status).toBe(200);
  expect(handler).toHaveBeenCalledWith(ds,report);
  expect((await post({sessionId:'session',report:{...report,sourceAppId:'forged'}})).status).toBe(409);
  expect(handler).toHaveBeenCalledTimes(1);
 });
 it('rejects malformed results and extra routing identity fields before CLI sends',async()=>{
  expect(()=>validateInternalWorkerReport({...report,evidence:[]})).toThrow();
  const fetch=vi.fn(),out=vi.fn();
  const context=()=>({sessionId:'session',larkAppId:'cli_worker',ipcPort:1234});
  expect(await cmdInternalTask(['report','--file','result.json'],{read:()=>JSON.stringify({...report,targetAppId:'evil'}),context,fetch,out})).toBe(2);
  expect(fetch).not.toHaveBeenCalled();
 });
 it('uses the dedicated route and sends no claimed actor or producer',async()=>{
  const fetch=vi.fn(async(url,init)=>{expect(url).toContain(INTERNAL_TASK_REPORT_ROUTE);expect(JSON.parse(init!.body as string)).toEqual({sessionId:'session',report});return new Response(JSON.stringify({ok:true}));});
  expect(await cmdInternalTask(['report','--file','result.json'],{read:()=>JSON.stringify(report),context:()=>({sessionId:'session',larkAppId:'cli_worker',ipcPort:1234}),fetch:fetch as any,out:vi.fn()})).toBe(0);
 });
});
