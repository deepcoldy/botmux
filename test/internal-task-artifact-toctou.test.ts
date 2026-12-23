import './helpers/require-fenced-data-dir.js';
import {afterEach,describe,expect,it} from 'vitest';
import {
 mkdtempSync,rmSync,writeFileSync,mkdirSync,symlinkSync,linkSync,realpathSync,lstatSync,
 openSync as fsOpenSync,closeSync as fsCloseSync,constants as fsConstants,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {publishInternalWorkerResultArtifacts,publishInternalTaskAttachments} from '../src/services/internal-task-artifact-context.js';
import {assertOpenedInsideTree} from '../src/core/context-rewind.js';
import type {InternalTaskTransport} from '../src/services/internal-task-transport.js';

const dirs:string[]=[];
afterEach(()=>{dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true}));});
function dir(){const d=mkdtempSync(join(tmpdir(),'artifact-boundary-'));dirs.push(d);return d;}
const offer={version:1 as const,eventId:'offer',kind:'OFFER' as const,taskId:'task',parentTaskId:'parent',attempt:1,planRevision:1,seq:1,sourceAppId:'cli_main',targetAppId:'cli_remote',executionChatId:'oc_internal',executionRootId:'om_root',payload:{identityMode:'independent_remote'}};
const SECRET='HOST_SECRET_MUST_NOT_PUBLISH';
const CODE='internal_worker_path_artifact_disabled';

function capturingTransport(captured:Buffer[]):InternalTaskTransport {
 return {publishArtifact:async(_root:string,_key:string,o:{bytes:Buffer})=>{captured.push(Buffer.from(o.bytes));return {key:'k',messageId:'om_x'};}} as unknown as InternalTaskTransport;
}
function pathReport(artifactPath:string){
 return {outcome:'completed',sideEffect:'none',evidence:['done'],output:{artifacts:[{path:artifactPath,type:'file' as const,name:'result.txt'}]}};
}
function secretLeaked(captured:Buffer[]){return captured.some(b=>b.toString('utf8').includes(SECRET));}

describe('route A: worker-local path artifacts are fail-closed',()=>{
 it('rejects a plain in-workspace regular file with the stable code and publishes nothing',async()=>{
  const root=dir(),worker=join(root,'worker');mkdirSync(worker,{recursive:true});
  const target=join(worker,'result.txt');writeFileSync(target,'workspace-safe');
  const captured:Buffer[]=[];
  await expect(publishInternalWorkerResultArtifacts(pathReport(target),worker,capturingTransport(captured),offer as any)).rejects.toThrow(CODE);
  expect(captured).toHaveLength(0);
 });

 it('rejects a final-component symlink to a host secret',async()=>{
  const root=dir(),worker=join(root,'worker');mkdirSync(worker,{recursive:true});
  const secret=join(root,'secret.txt');writeFileSync(secret,SECRET);
  const link=join(worker,'result.txt');symlinkSync(secret,link);
  const captured:Buffer[]=[];
  await expect(publishInternalWorkerResultArtifacts(pathReport(link),worker,capturingTransport(captured),offer as any)).rejects.toThrow(CODE);
  expect(secretLeaked(captured)).toBe(false);
 });

 it('rejects an ancestor-directory symlink redirect',async()=>{
  const root=dir(),outside=dir(),worker=join(root,'worker');mkdirSync(worker,{recursive:true});
  writeFileSync(join(outside,'result.txt'),SECRET);
  const linkDir=join(worker,'evil');symlinkSync(outside,linkDir,'dir');
  const captured:Buffer[]=[];
  await expect(publishInternalWorkerResultArtifacts(pathReport(join(linkDir,'result.txt')),worker,capturingTransport(captured),offer as any)).rejects.toThrow(CODE);
  expect(secretLeaked(captured)).toBe(false);
 });

 it('rejects a symlink at the workspace root (worker self-swap to / style)',async()=>{
  const root=dir(),secretRoot=dir();writeFileSync(join(secretRoot,'result.txt'),SECRET);
  const linkWorker=join(root,'worker');symlinkSync(secretRoot,linkWorker,'dir');
  const captured:Buffer[]=[];
  await expect(publishInternalWorkerResultArtifacts(pathReport(join(linkWorker,'result.txt')),linkWorker,capturingTransport(captured),offer as any)).rejects.toThrow(CODE);
  expect(secretLeaked(captured)).toBe(false);
 });

 it('rejects a hardlink alias of a host secret inside the workspace',async()=>{
  const root=dir(),worker=join(root,'worker');mkdirSync(worker,{recursive:true});
  const secret=join(root,'host-secret.txt');writeFileSync(secret,SECRET);
  const alias=join(worker,'result.txt');linkSync(secret,alias);
  const captured:Buffer[]=[];
  await expect(publishInternalWorkerResultArtifacts(pathReport(alias),worker,capturingTransport(captured),offer as any)).rejects.toThrow(CODE);
  expect(secretLeaked(captured)).toBe(false);
 });

 it('accepts an already-verified digest ref and rejects a malformed ref',async()=>{
  const bytes=Buffer.from('verified artifact');
  const ref={messageId:'om_art',key:'file_key',type:'file' as const,name:'result.txt',sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length};
  const report={output:{artifacts:[ref]}};
  const published=await publishInternalWorkerResultArtifacts(report as any,dir(),capturingTransport([]),offer as any);
  expect((published.output as any).artifacts[0]).toEqual(ref);
  const bad={output:{artifacts:[{messageId:'m',key:'k',type:'file',name:'n',sha256:'nope',size:1}]}};
  await expect(publishInternalWorkerResultArtifacts(bad as any,dir(),capturingTransport([]),offer as any)).rejects.toThrow('invalid_internal_artifact');
 });
});

describe('pinned-tree containment helper still guards the attachment path',()=>{
 it('no-/proc fallback accepts an unchanged pinned root and rejects a swapped one',()=>{
  const base=dir();
  const rootRaw=join(base,'root');mkdirSync(rootRaw);
  const secretRoot=dir();
  writeFileSync(join(rootRaw,'f.txt'),'safe');
  writeFileSync(join(secretRoot,'f.txt'),SECRET);
  const rootReal=realpathSync(rootRaw);
  const pinned=lstatSync(rootReal);
  const noProc=()=>{throw new Error('no /proc');};

  const goodFd=fsOpenSync(join(rootReal,'f.txt'),fsConstants.O_RDONLY);
  try{
   expect(()=>assertOpenedInsideTree(goodFd,join(rootReal,'f.txt'),rootReal,noProc,
    {rootReal,dev:pinned.dev,ino:pinned.ino})).not.toThrow();
  }finally{fsCloseSync(goodFd);}

  rmSync(rootReal,{recursive:true,force:true});
  symlinkSync(realpathSync(secretRoot),rootReal,'dir');
  const evilFd=fsOpenSync(join(rootReal,'f.txt'),fsConstants.O_RDONLY);
  let threw=false;
  try{
   assertOpenedInsideTree(evilFd,join(rootReal,'f.txt'),rootReal,noProc,{rootReal,dev:pinned.dev,ino:pinned.ino});
  }catch{threw=true;}
  finally{fsCloseSync(evilFd);}
  expect(threw).toBe(true);
 });

 it('/proc path rejects a swapped pinned root',()=>{
  const base=dir();const rootRaw=join(base,'root');mkdirSync(rootRaw);
  const secretRoot=dir();writeFileSync(join(rootRaw,'f.txt'),'safe');writeFileSync(join(secretRoot,'f.txt'),SECRET);
  const rootReal=realpathSync(rootRaw);const pinned=lstatSync(rootReal);
  rmSync(rootReal,{recursive:true,force:true});symlinkSync(realpathSync(secretRoot),rootReal,'dir');
  const fd=fsOpenSync(join(rootReal,'f.txt'),fsConstants.O_RDONLY);
  try{
   expect(()=>assertOpenedInsideTree(fd,join(rootReal,'f.txt'),rootReal,undefined,
    {rootReal,dev:pinned.dev,ino:pinned.ino})).toThrow(/root was replaced|not the one under/);
  }finally{fsCloseSync(fd);}
 });

 it('attachment publisher rejects a staging-root swap during provider download',async()=>{
  const root=dir(),staging=join(root,'stage');mkdirSync(staging,{recursive:true});
  const outside=dir();
  const reference={messageId:'om_source_file',key:'original_key',type:'file' as const,name:'screenshot.png'};
  const key=createHash('sha256').update(JSON.stringify(reference)).digest('hex');
  writeFileSync(join(outside,key),SECRET);
  const captured:Buffer[]=[];
  const input={
   appId:'cli_main',origin:{chatId:'oc_source',rootId:'om_source',replyMode:'thread' as const},rootId:'om_root',stagingDir:staging,
   references:[reference],transport:capturingTransport(captured),isCurrent:()=>true,
  };
  const provider={
   detail:async()=>({items:[{message_id:'om_source_file',chat_id:'oc_source',root_id:'om_source',deleted:false}]}),
   download:async(_a:string,_m:string,_k:string,_t:string,path:string)=>{
    writeFileSync(path,'legit-bytes');
    const realStage=realpathSync(staging);
    rmSync(realStage,{recursive:true,force:true});
    symlinkSync(realpathSync(outside),realStage,'dir');
   },
  };
  await expect(publishInternalTaskAttachments(input,provider)).rejects.toThrow();
  expect(captured).toHaveLength(0);
  expect(secretLeaked(captured)).toBe(false);
 });
});
