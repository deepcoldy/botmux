import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {openSync,closeSync,fstatSync,readSync,lstatSync,realpathSync,constants} from 'node:fs';
import type {InternalTaskRuntimeStore} from '../core/internal-task-runtime-store.js';
import {validateInternalArtifact} from './internal-task-artifact-context.js';
import {isInternalTaskId} from './internal-task-protocol.js';

/** Host-local materialization is an execution aid, not a change to canonical
 * result evidence. Availability is a verified snapshot, not a lease: delivery
 * must still consume/verify the artifact rather than trusting an old pathname. Missing/tampered bytes remain explicit so the parent cannot
 * mistake a text result for a fully deliverable file. No remote path is used. */
export function internalTaskResultManifest(dataDir:string,appId:string,facts:ReturnType<InternalTaskRuntimeStore['executionFacts']>) {
 if(!isInternalTaskId(appId))throw new Error('invalid_internal_manifest_app');
 return facts.flatMap(execution=>execution.facts.flatMap(fact=>{
  const output=fact.result.output;
  if(!output||typeof output!=='object'||Array.isArray(output)||!Object.hasOwn(output,'artifacts'))return[];
  const artifacts=(output as {artifacts:unknown}).artifacts;
  if(!Array.isArray(artifacts))return[];
  return artifacts.map(ref=>{
   const identity={taskId:execution.taskId,attempt:execution.attempt,planRevision:execution.revision,factDigest:fact.digest,
    sourceAppId:execution.producerId,sourceChatId:execution.route?.chatId,sourceRootId:execution.route?.rootId,artifact:ref};
   try{
    validateInternalArtifact(ref);
    const key:unknown=JSON.parse(fact.eventKey);
    if(!Array.isArray(key)||key.length!==3||key[0]!==appId||key[1]!==execution.producerId||!isInternalTaskId(key[2]))throw new Error('invalid_result_identity');
    const root=realpathSync(dataDir);
    let directory=root;
    for(const part of ['internal-task-result-artifacts',appId,createHash('sha256').update(key[2]).digest('hex'),'input-artifacts']){
     directory=join(directory,part);const entry=lstatSync(directory);
     if(!entry.isDirectory()||entry.isSymbolicLink())throw new Error('unsafe_materialization');
    }

    const path=join(directory,ref.sha256),fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
    try{
     const stat=fstatSync(fd);if(!stat.isFile()||stat.size!==ref.size)throw new Error('invalid_materialization_size');
     const hash=createHash('sha256'),buffer=Buffer.alloc(Math.min(65536,ref.size+1));let size=0;
     while(true){const length=readSync(fd,buffer,0,buffer.length,null);if(!length)break;size+=length;if(size>ref.size)throw new Error('invalid_materialization_size');hash.update(buffer.subarray(0,length));}
     if(size!==ref.size||hash.digest('hex')!==ref.sha256)throw new Error('invalid_materialization_digest');
     const after=fstatSync(fd),named=lstatSync(path);
     if(after.dev!==stat.dev||after.ino!==stat.ino||after.size!==stat.size||after.mtimeMs!==stat.mtimeMs||after.ctimeMs!==stat.ctimeMs
      ||!named.isFile()||named.isSymbolicLink()||named.dev!==after.dev||named.ino!==after.ino
      ||named.size!==after.size||named.mtimeMs!==after.mtimeMs||named.ctimeMs!==after.ctimeMs||realpathSync(path)!==path)throw new Error('materialization_changed');

    }finally{closeSync(fd);}
    return {...identity,status:'available' as const,path};
   }catch{return {...identity,status:'unavailable' as const};}
  });
 }));
}
