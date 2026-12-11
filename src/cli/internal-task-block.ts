import { INTERNAL_TASK_BLOCK_ROUTE,type InternalTaskBlockCommand,type InternalTaskBlockStatus } from '../services/internal-task-blocked-runtime.js';
import { resolveBotmuxAncestorContext } from './current-actor.js';
import { loopbackFetchImpl } from '../core/loopback-fetch.js';
/** Program-only wait. It retains the original native tool call; it never sends
 * the original prompt or submits another model turn after authorization. */
export async function waitInternalTaskBlock(command:InternalTaskBlockCommand,options:{
 context?:typeof resolveBotmuxAncestorContext;fetch?:typeof fetch;sleep?:(ms:number)=>Promise<void>;now?:()=>number;
 maxWaitMs?:number;signal?:AbortSignal;
}={}):Promise<InternalTaskBlockStatus>{
 const context=(options.context??resolveBotmuxAncestorContext)(),clock=options.now??Date.now;
 const deadline=clock()+(options.maxWaitMs??2*60*60_000),sleep=options.sleep??(ms=>new Promise(r=>setTimeout(r,ms)));
 let current=command;
 while(true){
  options.signal?.throwIfAborted();
  const response=await(options.fetch??loopbackFetchImpl)(`http://127.0.0.1:${context.ipcPort}${INTERNAL_TASK_BLOCK_ROUTE}`,{
   method:'POST',headers:{'content-type':'application/json'},redirect:'error',signal:options.signal??AbortSignal.timeout(30_000),body:JSON.stringify({sessionId:context.sessionId,command:current})});
  const value=await response.json() as InternalTaskBlockStatus&{ok?:boolean;error?:string};
  if(!response.ok||value.ok!==true||!['pending','ready','cancelled','needs_recovery'].includes(value.status))throw new Error(value.error??'internal_block_unavailable');
  if(command.action==='probe'||value.status!=='pending'||clock()>=deadline)return{id:value.id,status:value.status};
  if(!/^[a-f0-9]{64}$/.test(value.id))throw new Error('internal_block_id_unverified');
  current={action:'check',id:value.id};await sleep(Math.min(2000,Math.max(0,deadline-clock())));
 }
}
