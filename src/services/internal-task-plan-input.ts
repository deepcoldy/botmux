import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,openSync,closeSync,fstatSync,readSync,rmSync,constants,lstatSync} from 'node:fs';
import {join} from 'node:path';
import type {InternalTaskSpec} from '../core/internal-task-control.js';

type Reference=NonNullable<InternalTaskSpec['attachments']>[number];
interface Provider {detail(appId:string,messageId:string):Promise<any>;download(appId:string,messageId:string,key:string,type:'image'|'file',path:string):Promise<void>}
/** Resolve actual input bytes before committing a plan. Supplied digests are
 * checked, never trusted as proof. Publication verifies these frozen bytes again. */
export async function fingerprintInternalPlanAttachments(input:{appId:string;origin:{chatId:string;rootId:string;replyMode?:string};references:Reference[];stagingDir:string;isCurrent?:()=>boolean},provider?:Provider):Promise<Reference[]> {
 // Freeze the request before asynchronous provider reads; concurrent callers
 // must not change which resource a previously checked message authorizes.
 input={...input,origin:structuredClone(input.origin),references:structuredClone(input.references)};
 const native=provider??{
  detail:async(appId:string,id:string)=>(await import('../im/lark/client.js')).getMessageDetail(appId,id,{userCardContent:false}),
  download:async(appId:string,id:string,key:string,type:'image'|'file',path:string)=>{await(await import('../im/lark/client.js')).downloadMessageResource(appId,id,key,type,path,undefined,{allowUserTokenFallback:false,quiet:true});},
 };
 mkdirSync(input.stagingDir,{recursive:true,mode:0o700});if(lstatSync(input.stagingDir).isSymbolicLink())throw new Error('unsafe_plan_input_directory');
 const results:Reference[]=[];
 for(const ref of input.references){
  if(input.isCurrent&&!input.isCurrent())throw new Error('internal_plan_execution_superseded');
  const detail=await native.detail(input.appId,ref.messageId),items=(detail.items??[]).filter((m:any)=>m.message_id===ref.messageId),message=items.length===1?items[0]:undefined;
  if(!message||message.deleted!==false||message.chat_id!==input.origin.chatId
   ||input.origin.replyMode==='thread'&&message.message_id!==input.origin.rootId&&message.root_id!==input.origin.rootId)throw new Error('internal_source_artifact_origin_mismatch');
  const path=join(input.stagingDir,randomUUID());
  try{
   await native.download(input.appId,ref.messageId,ref.key,ref.type,path);
   const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
   let size:number,sha256:string;
   try{const before=fstatSync(fd);if(!before.isFile()||before.size>50*1024*1024)throw new Error('internal_artifact_too_large');
    size=0;const hash=createHash('sha256'),buffer=Buffer.alloc(65536);
    while(true){const n=readSync(fd,buffer,0,buffer.length,null);if(!n)break;size+=n;if(size>before.size)throw new Error('internal_artifact_changed');hash.update(buffer.subarray(0,n));}
    const after=fstatSync(fd);if(size!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs)throw new Error('internal_artifact_changed');sha256=hash.digest('hex');
   }finally{closeSync(fd);}
   if(ref.sha256!==undefined&&(ref.sha256!==sha256||ref.size!==size))throw new Error('internal_input_digest_mismatch');
   if(input.isCurrent&&!input.isCurrent())throw new Error('internal_plan_execution_superseded');
   results.push({...ref,sha256,size});
  }finally{rmSync(path,{force:true});}
 }
 return results;
}
