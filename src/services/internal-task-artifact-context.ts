import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,realpathSync,lstatSync,openSync,closeSync,fstatSync,readSync,renameSync,rmSync,constants} from 'node:fs';
import {join,relative,isAbsolute,sep} from 'node:path';
import {assertOpenedInsideTree} from '../core/context-rewind.js';
import {isInternalTaskEnvelope,type InternalTaskEnvelope} from './internal-task-protocol.js';
import type {InternalTaskTransport,InternalTaskArtifact} from './internal-task-transport.js';
import type {InternalTaskRuntimeStore} from '../core/internal-task-runtime-store.js';
import {canonicalJson} from '../utils/canonical-input-hash.js';
import type {TaskResult} from '../core/internal-task-state.js';
import type {LarkAttachment} from '../types.js';
export type InternalVerifiedArtifact=InternalTaskArtifact & {sha256:string;size:number};
const MAX_WORKSPACE_ARTIFACT_BYTES=50*1024*1024;
type PinnedWorkspaceRoot={real:string;fd:number;dev:number;ino:number};
/**
 * Pin the workspace root identity ONCE before the per-artifact open window.
 * The raw path is opened with O_NOFOLLOW|O_DIRECTORY before realpath: a
 * pre-planted symlink at the root's final component (e.g. the worker renames
 * its cwd and links the path to `/`) fails closed here instead of being
 * canonicalized into the trusted root. The fd pins the original directory
 * inode; its dev/ino are handed to assertOpenedInsideTree so the checker never
 * re-resolves a root that may have been swapped.
 */
function pinWorkspaceRoot(workingDir:string):PinnedWorkspaceRoot {
 const fd=openSync(workingDir,constants.O_RDONLY|constants.O_NOFOLLOW|(constants.O_DIRECTORY??0));
 try {
  const st=fstatSync(fd);
  if(!st.isDirectory())throw new Error('internal_result_artifact_root_not_directory');
  return {real:realpathSync(workingDir),fd,dev:st.dev,ino:st.ino};
 } catch(error) { closeSync(fd); throw error; }
}
function closePinnedRoot(pin:PinnedWorkspaceRoot|undefined):void { if(pin)try{closeSync(pin.fd);}catch{/* already closed */} }
/**
 * Read a worker-referenced artifact through a single O_NOFOLLOW descriptor and
 * pin it to the workspace tree. The old realpath/stat then readFileSync(path)
 * sequence reopened the path, so a concurrent swap of the final component, an
 * ancestor directory, OR the root itself to a symlink to a host secret could be
 * read between the checks and the read (TOCTOU). Here the open object is
 * identity-checked via /proc/self/fd (or per-component lstat+inode fallback,
 * including the pinned root), bounded-read from the same fd, and re-stat'ed
 * before close. External bytes can never reach the transport: any redirect or
 * identity change throws before bytes are returned.
 */
function readPinnedWorkspaceArtifact(resolvedPath:string,pin:PinnedWorkspaceRoot):Buffer {
 const fd=openSync(resolvedPath,constants.O_RDONLY|constants.O_NOFOLLOW);
 const rootPin={rootReal:pin.real,dev:pin.dev,ino:pin.ino};
 let before:ReturnType<typeof fstatSync>|undefined;
 try {
  before=fstatSync(fd);
  if(!before.isFile())throw new Error('internal_result_artifact_not_file');
  if(before.size>MAX_WORKSPACE_ARTIFACT_BYTES)throw new Error('internal_artifact_too_large');
  // Reject a final-symlink swap, an ancestor-directory swap, or a root swap
  // that redirected the open to an object outside the pinned root, pre-read.
  assertOpenedInsideTree(fd,resolvedPath,pin.real,undefined,rootPin);
  const buffer=Buffer.alloc(before.size);
  let count=0;
  while(count<buffer.length){
   const n=readSync(fd,buffer,count,buffer.length-count,null);
   if(!n)break;
   count+=n;
  }
  if(count!==before.size)throw new Error('internal_artifact_read_truncated');
  const after=fstatSync(fd);
  if(after.dev!==before.dev||after.ino!==before.ino||after.size!==before.size)
   throw new Error('internal_artifact_identity_changed');
  assertOpenedInsideTree(fd,resolvedPath,pin.real,undefined,rootPin);
  return buffer;
 } finally { closeSync(fd); }
}
/** Validate a realpath-resolved candidate stays inside rootReal. */
function assertResolvedInsideRoot(resolvedPath:string,rootReal:string):string {
 const rel=relative(rootReal,resolvedPath);
 if(!rel||rel===`..`||rel.startsWith(`..${sep}`)||isAbsolute(rel))
  throw new Error('internal_result_artifact_outside_workspace');
 return rel;
}

export function validateInternalArtifact(value:unknown):asserts value is InternalVerifiedArtifact {
 if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('invalid_internal_artifact');
 const v=value as Record<string,unknown>;
 if(Object.keys(v).some(k=>!['messageId','key','type','name','sha256','size'].includes(k))
  ||typeof v.messageId!=='string'||typeof v.key!=='string'||typeof v.name!=='string'||!v.name
  ||!['image','file'].includes(v.type as string)||typeof v.sha256!=='string'||!/^[a-f0-9]{64}$/.test(v.sha256)
  ||!Number.isSafeInteger(v.size)||Number(v.size)<0||Number(v.size)>50*1024*1024)throw new Error('invalid_internal_artifact');
}
/** Files travel via the fixed Lark topic. A source-machine path is never trusted
 * or required on the receiver; downloaded bytes are pinned by a content digest. */
export async function hydrateInternalTaskOffer(offer:InternalTaskEnvelope,transport:InternalTaskTransport,workingDir:string):Promise<{payload:Record<string,unknown>;attachments:LarkAttachment[]}> {
 const directory=join(workingDir,'input-artifacts');mkdirSync(directory,{recursive:true,mode:0o700});
 if(!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink())throw new Error('unsafe_internal_artifact_directory');
 const download=async(value:unknown,max:number)=>{
  validateInternalArtifact(value);if(value.size>max)throw new Error('internal_artifact_too_large');
  const path=join(directory,value.sha256),temporary=join(directory,`.download-${randomUUID()}`);
  try {
   await transport.downloadArtifact(offer.executionRootId,value,temporary);
   const fd=openSync(temporary,constants.O_RDONLY|constants.O_NOFOLLOW);
   let bytes:Buffer;
   try {
    const stat=fstatSync(fd);
    if(!stat.isFile()||stat.size!==value.size||stat.size>max)throw new Error('internal_artifact_size_mismatch');
    // Never read unbounded provider bytes into memory before validating size.
    const buffer=Buffer.alloc(value.size+1);let count=0;
    while(count<buffer.length){const read=readSync(fd,buffer,count,buffer.length-count,null);if(!read)break;count+=read;}
    if(count!==value.size)throw new Error('internal_artifact_size_mismatch');
    bytes=buffer.subarray(0,count);
   } finally {closeSync(fd);}
   if(createHash('sha256').update(bytes).digest('hex')!==value.sha256)throw new Error('internal_artifact_digest_mismatch');
   renameSync(temporary,path);return {path,bytes,artifact:value};
  } finally {rmSync(temporary,{force:true});}
 };
 let payload=offer.payload;
 if(Object.hasOwn(payload,'contextArtifact')){
  const {bytes}=await download(payload.contextArtifact,512*1024);
  const candidate:unknown=JSON.parse(bytes.toString('utf8'));
  if(!isInternalTaskEnvelope({...offer,payload:candidate})||!candidate||typeof candidate!=='object'||Array.isArray(candidate))throw new Error('invalid_internal_context_payload');
  payload=candidate as Record<string,unknown>;
  // Older immutable files omitted the default mode. This can only recover an
  // independent worker, never local authority or a conflicting explicit mode.
  if(offer.kind==='OFFER' && offer.payload.identityMode==='independent_remote' && !Object.hasOwn(payload,'identityMode')){
   payload.identityMode='independent_remote';
  }
  if((offer.kind==='OFFER' && payload.identityMode!==offer.payload.identityMode)||Object.hasOwn(payload,'contextArtifact'))throw new Error('internal_context_identity_mismatch');
 }
 const attachments:LarkAttachment[]=[];
 if(payload.attachments!==undefined){
  if(!Array.isArray(payload.attachments)||payload.attachments.length>32)throw new Error('invalid_internal_attachments');
  for(const ref of payload.attachments){const {path,artifact}=await download(ref,50*1024*1024);attachments.push({type:artifact.type,path,name:artifact.name});}
 }
 return {payload,attachments};
}

/** Source references are looked up under the original assistant app and exact
 * accepted origin. Worker-supplied paths and other chats are not accepted. */
export async function publishInternalTaskAttachments(input:{
 appId:string;origin:{chatId:string;rootId:string;replyMode?:string};rootId:string;stagingDir:string;
 references:Array<{messageId:string;key:string;type:'image'|'file';name:string;sha256?:string;size?:number}>;
 transport:InternalTaskTransport;isCurrent:()=>boolean;
}, provider?:{detail:(appId:string,messageId:string)=>Promise<any>;download:(appId:string,messageId:string,key:string,type:'image'|'file',path:string)=>Promise<void>}):Promise<InternalVerifiedArtifact[]> {
 const native=provider??{
  detail:async(appId:string,messageId:string)=>{const api=await import('../im/lark/client.js');return api.getMessageDetail(appId,messageId,{userCardContent:false});},
  download:async(appId:string,messageId:string,key:string,type:'image'|'file',path:string)=>{const api=await import('../im/lark/client.js');await api.downloadMessageResource(appId,messageId,key,type,path,undefined,{allowUserTokenFallback:false,quiet:true});},
 };
 mkdirSync(input.stagingDir,{recursive:true,mode:0o700});const output:InternalVerifiedArtifact[]=[];
 const pin=pinWorkspaceRoot(input.stagingDir);
 try {
 for(const ref of input.references){
  if(!input.isCurrent())throw new Error('internal_offer_cancelled');
  const response=await native.detail(input.appId,ref.messageId);
  const items=(response.items??[]).filter((m:{message_id?:string})=>m.message_id===ref.messageId);
  const message=items.length===1?items[0]:undefined;
  if(!message||message.deleted!==false||message.chat_id!==input.origin.chatId
    ||(input.origin.replyMode==='thread'&&message.message_id!==input.origin.rootId&&message.root_id!==input.origin.rootId))throw new Error('internal_source_artifact_origin_mismatch');
  const key=createHash('sha256').update(JSON.stringify(ref)).digest('hex'),path=join(input.stagingDir,key);
  await native.download(input.appId,ref.messageId,ref.key,ref.type,path);
  const resolved=realpathSync(path);assertResolvedInsideRoot(resolved,pin.real);
  const bytes=readPinnedWorkspaceArtifact(resolved,pin);
  const size=bytes.length;if(size>50*1024*1024)throw new Error('internal_artifact_too_large');
  const sha256=createHash('sha256').update(bytes).digest('hex');
  if(ref.sha256!==undefined&&(ref.sha256!==sha256||ref.size!==size))throw new Error('internal_input_digest_mismatch');
  if(!input.isCurrent())throw new Error('internal_offer_cancelled');
  const artifact=await input.transport.publishArtifact(input.rootId,`input_${key}`,{type:ref.type,name:ref.name,bytes},{isCurrent:input.isCurrent});
  output.push({...artifact,size,sha256});
 }
 } finally { closePinnedRoot(pin); }
 return output;
}

export async function hydrateInternalTaskResult(envelope:InternalTaskEnvelope,transport:InternalTaskTransport,workingDir:string):Promise<InternalTaskEnvelope> {
 if(envelope.kind!=='RESULT')return envelope;
 const {payload}=await hydrateInternalTaskOffer(envelope,transport,workingDir);
 const output=payload.output;
 if(output && typeof output==='object' && !Array.isArray(output) && Object.hasOwn(output,'artifacts')) {
  const artifacts=(output as Record<string,unknown>).artifacts;
  // Validate/download before applying the result contract; leave the canonical
  // refs intact so retry fingerprints/results are independent of receiver paths.
  await hydrateInternalTaskOffer({...envelope,payload:{attachments:artifacts}},transport,workingDir);
 }
 return {...envelope,payload};
}
/**
 * Normalize the RESULT artifact list for the cross-app transport.
 *
 * Security contraction (route A, 2026-12): worker-local `path` artifacts are
 * NOT published in this version. Reading a worker-supplied absolute path from a
 * shared-namespace/unsandboxed worker cannot be made safe by path pinning alone
 * — a hardlink/bind-mount alias or a static ancestor swap before this call still
 * resolves to host bytes, and the fleet commonly runs the CLI as the same uid.
 * Such artifacts fail closed with a stable code instead of being read. Only
 * artifacts that are already uploaded to the fixed topic and carry a verified
 * digest ref (messageId/key/sha256/size) pass through; the receiver downloads
 * and re-checks the digest. Worker file return via an upload-ref channel plus a
 * mandatory OS sandbox / session-root anchor is a tracked follow-up.
 *
 * `workingDir`/`transport`/`offer` are retained for the call seam and that
 * follow-up; this contraction deliberately performs no filesystem read or
 * upload here.
 */
export async function publishInternalWorkerResultArtifacts(report:Record<string,unknown>,_workingDir:string,_transport:InternalTaskTransport,_offer:InternalTaskEnvelope):Promise<Record<string,unknown>> {
 const output=report.output;if(!output||typeof output!=='object'||Array.isArray(output)||!Object.hasOwn(output,'artifacts'))return report;
 const artifacts=(output as Record<string,unknown>).artifacts;
 if(!Array.isArray(artifacts)||artifacts.length>32)throw new Error('invalid_internal_result_artifacts');
 const refs:InternalVerifiedArtifact[]=[];
 for(const value of artifacts){
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('invalid_internal_result_artifact');
  const item=value as Record<string,unknown>;
  if(Object.hasOwn(item,'path'))throw new Error('internal_worker_path_artifact_disabled');
  validateInternalArtifact(value);
  refs.push(value);
 }
 return {...report,output:{...(output as Record<string,unknown>),artifacts:refs}};
}

/** Resolve only host-recorded completed dependency executions, never worker paths
 * or roots supplied in result JSON. Republish into the downstream topic so a
 * physically separate receiver needs neither the source disk nor source route. */
export async function republishInternalDependencyArtifacts(input:{
 runtime: Pick<InternalTaskRuntimeStore,'snapshot'|'executionFacts'>;
 parentTaskId:string;taskId:string;rootId:string;stagingDir:string;
 transport:InternalTaskTransport;isCurrent:()=>boolean;attachmentCount?:number;
}):Promise<{dependencyResults:Record<string,TaskResult>;attachments:InternalVerifiedArtifact[]}> {
 const initial=input.runtime.snapshot(input.parentTaskId),target=initial?.tasks[input.taskId];
 if(!target)throw new Error('internal_dependency_target_missing');
 const resolve=()=>{
  if(!input.isCurrent())throw new Error('internal_dependency_cancelled');
  const state=input.runtime.snapshot(input.parentTaskId),current=state?.tasks[input.taskId];
  if(!state||state.phase==='cancelled'||!current||current.status==='cancelled'
   ||current.executionRevision!==target.executionRevision||current.attempt!==target.attempt
   ||canonicalJson(current.dependencyResults)!==canonicalJson(target.dependencyResults))throw new Error('internal_dependency_stale');
  const facts=input.runtime.executionFacts(input.parentTaskId);
  return target.dependencies.map(id=>{
   const dependency=state.tasks[id];
   if(!dependency||dependency.status!=='completed'||!dependency.result||!dependency.resultIdentity
    ||dependency.resultIdentity!==target.dependencyResults[id])throw new Error('internal_dependency_result_stale');
   const execution=facts.find(e=>e.taskId===id&&e.revision===dependency.executionRevision&&e.attempt===dependency.attempt
    &&e.producerId===dependency.producerId&&e.operationId===dependency.operationId
    &&e.inputDigest===dependency.inputDigest&&e.contractDigest===dependency.contractDigest);
   if(!execution?.route||execution.route.chatId!==input.transport.config.fixedChatId
    ||!execution.facts.some(f=>f.outcome==='completed'&&canonicalJson(f.result)===canonicalJson(dependency.result)))throw new Error('internal_dependency_fact_missing');
   return {id,identity:dependency.resultIdentity,result:dependency.result,route:execution.route,revision:execution.revision,attempt:execution.attempt};
  });
 };
 const sources=resolve(),pin=canonicalJson(sources);
 const current=()=>{try{return canonicalJson(resolve())===pin;}catch{return false;}};
 const check=()=>{if(!current())throw new Error('internal_dependency_stale');};
 const attachments:InternalVerifiedArtifact[]=[],dependencyResults:Record<string,TaskResult>=Object.create(null);
 const total=sources.reduce((n,s)=>{const o=s.result.output;return n+(o&&typeof o==='object'&&!Array.isArray(o)&&Array.isArray((o as Record<string,unknown>).artifacts)?((o as Record<string,unknown>).artifacts as unknown[]).length:0);},input.attachmentCount??0);
 if(total>32)throw new Error('invalid_internal_attachments');
 for(const source of sources){
  const result=structuredClone(source.result),output=result.output;
  if(output&&typeof output==='object'&&!Array.isArray(output)&&Object.hasOwn(output,'artifacts')){
   const refs=(output as Record<string,unknown>).artifacts;
   if(!Array.isArray(refs))throw new Error('invalid_internal_result_artifacts');
   const rebound:InternalVerifiedArtifact[]=[];
   for(const ref of refs){
    validateInternalArtifact(ref);check();
    const envelope:InternalTaskEnvelope={version:1,eventId:'dependency',kind:'OFFER',parentTaskId:input.parentTaskId,
     taskId:source.id,attempt:source.attempt,planRevision:source.revision,seq:1,sourceAppId:input.transport.config.appId,
     targetAppId:input.transport.config.appId,executionChatId:source.route.chatId,executionRootId:source.route.rootId,payload:{attachments:[ref]}};
    const hydrated=await hydrateInternalTaskOffer(envelope,input.transport,input.stagingDir);check();
    const fd=openSync(hydrated.attachments[0].path,constants.O_RDONLY|constants.O_NOFOLLOW);let bytes:Buffer;
    try{const stat=fstatSync(fd);if(!stat.isFile()||stat.size!==ref.size)throw new Error('internal_artifact_size_mismatch');
     const buffer=Buffer.alloc(ref.size+1);let count=0;while(count<buffer.length){const read=readSync(fd,buffer,count,buffer.length-count,null);if(!read)break;count+=read;}
     if(count!==ref.size)throw new Error('internal_artifact_size_mismatch');bytes=buffer.subarray(0,count);
    }finally{closeSync(fd);}
    if(createHash('sha256').update(bytes).digest('hex')!==ref.sha256)throw new Error('internal_artifact_digest_mismatch');
    check();const id=createHash('sha256').update(canonicalJson([source.id,source.identity,ref])).digest('hex');
    const published=await input.transport.publishArtifact(input.rootId,`dependency_${id}`,{type:ref.type,name:ref.name,bytes},{isCurrent:current});check();
    const bound={...published,sha256:ref.sha256,size:ref.size};rebound.push(bound);attachments.push(bound);
   }
   (output as Record<string,unknown>).artifacts=rebound;
  }
  dependencyResults[source.id]=result;
 }
 check();return {dependencyResults,attachments};
}
