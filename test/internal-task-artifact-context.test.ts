import {mkdtempSync,rmSync,writeFileSync,readFileSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {afterEach,it,expect,vi} from 'vitest';
import {InternalTaskTransport, type InternalTaskWireWrite} from '../src/services/internal-task-transport.js';
import {hydrateInternalTaskOffer,publishInternalTaskAttachments,hydrateInternalTaskResult,publishInternalWorkerResultArtifacts} from '../src/services/internal-task-artifact-context.js';
import {INTERNAL_TASK_PREFIX,type InternalTaskEnvelope} from '../src/services/internal-task-protocol.js';
const dirs:string[]=[];afterEach(()=>{dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true}));});
function dir(){const d=mkdtempSync(join(tmpdir(),'internal-artifacts-'));dirs.push(d);return d;}
const config={appId:'cli_main',fixedChatId:'oc_internal',peers:[{appId:'cli_remote',openId:'ou_remote'}]};
const offer:InternalTaskEnvelope={version:1,eventId:'offer',kind:'OFFER',taskId:'task',parentTaskId:'parent',attempt:1,planRevision:1,seq:1,sourceAppId:'cli_main',targetAppId:'cli_remote',executionChatId:'oc_internal',executionRootId:'om_root',payload:{identityMode:'independent_remote'}};
it('publishes large exact context in the fixed topic, then a distinct receiver downloads and hydrates before launch',async()=>{
 const uploads=new Map<string,Buffer>(),writes:InternalTaskWireWrite[]=[];
 const provider={upload:vi.fn(async(_app,_type,bytes:Buffer)=>{const key=`file_${uploads.size}`;uploads.set(key,bytes);return key;}),
  write:vi.fn(async(w:InternalTaskWireWrite)=>{writes.push(w);return `om_${writes.length}`;}),download:vi.fn(async(input)=>{writeFileSync(input.savePath,uploads.get(input.key)!);})};
 const source=new InternalTaskTransport(dir(),config,provider),context={...offer,payload:{...offer.payload,text:'中文 <at user_id="ou_evil">x</at> '.repeat(2000)}};
 await source.sendEnvelope(context);await source.sendEnvelope(context);
 expect(provider.upload).toHaveBeenCalledTimes(1);expect(writes).toHaveLength(2);
 expect(writes[0]).toMatchObject({rootId:'om_root',messageType:'file'});
 const wire=JSON.parse(writes[1].content.split(INTERNAL_TASK_PREFIX)[1]);expect(Buffer.byteLength(writes[1].content)).toBeLessThan(20000);
 const receiver=new InternalTaskTransport(dir(),{appId:'cli_remote',fixedChatId:'oc_internal',peers:[{appId:'cli_main',openId:'ou_main'}]},provider);
 const hydrated=await hydrateInternalTaskOffer(wire,receiver,dir());expect(hydrated.payload).toEqual(context.payload);
 expect(provider.download.mock.calls[0][0]).toMatchObject({appId:'cli_remote',rootId:'om_root'});
});
it('source images are origin-checked, republished and delivered as native worker attachments, not shared paths',async()=>{
 const root=dir(),bytes=Buffer.from('image data'),downloads:unknown[]=[];
 const provider={upload:async()=> 'image_key',write:async()=> 'om_image',download:async(input)=>{downloads.push(input);writeFileSync(input.savePath,bytes);}};
 const transport=new InternalTaskTransport(root,config,provider);
 const input={appId:'cli_main',origin:{chatId:'oc_source',rootId:'om_source',replyMode:'thread'},rootId:'om_root',stagingDir:join(root,'stage'),references:[{messageId:'om_source_file',key:'original_key',type:'image' as const,name:'screenshot.png'}],transport,isCurrent:()=>true};
 const detail=vi.fn(async()=>({items:[{message_id:'om_source_file',chat_id:'oc_source',root_id:'om_source',deleted:false}]}));
 const published=await publishInternalTaskAttachments(input,{detail,download:async(_a,_m,_k,_t,p)=>{writeFileSync(p,bytes);}});
 expect(published[0].sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
 const hydrated=await hydrateInternalTaskOffer({...offer,payload:{...offer.payload,attachments:published}},transport,join(root,'worker'));
 expect(hydrated.attachments[0]).toMatchObject({type:'image',name:'screenshot.png'});expect(readFileSync(hydrated.attachments[0].path)).toEqual(bytes);
 detail.mockResolvedValue({items:[{message_id:'om_source_file',chat_id:'oc_other',root_id:'om_source',deleted:false}]});
 await expect(publishInternalTaskAttachments(input,{detail,download:vi.fn()})).rejects.toThrow('origin_mismatch');
});
it('refuses digest substitution, forged identity in offloaded context and cancellation before publishing',async()=>{
 const bytes=Buffer.from(JSON.stringify({identityMode:'original_local',text:'untrusted'})),sha256=createHash('sha256').update(bytes).digest('hex');
 const transport=new InternalTaskTransport(dir(),config,{write:async()=> 'om_x',download:async(input)=>{writeFileSync(input.savePath,bytes);}});
 const ref={messageId:'om_context',key:'file_key',type:'file',name:'context.json',sha256,size:bytes.length};
 await expect(hydrateInternalTaskOffer({...offer,payload:{...offer.payload,contextArtifact:ref}},transport,dir())).rejects.toThrow('identity_mismatch');
 await expect(hydrateInternalTaskOffer({...offer,payload:{...offer.payload,contextArtifact:{...ref,sha256:'a'.repeat(64)}}},transport,dir())).rejects.toThrow('digest_mismatch');
});

it('large RESULT content crosses stores; worker path artifacts fail closed while verified refs pass',async()=>{
 const uploads=new Map<string,Buffer>(),writes:InternalTaskWireWrite[]=[];
 let uploadCalls=0;
 const provider={upload:async(_a,_t,b:Buffer)=>{uploadCalls++;const key=`file_${uploads.size}`;uploads.set(key,b);return key;},write:async(w:InternalTaskWireWrite)=>{writes.push(w);return `om_${writes.length}`;},download:async(i)=>{writeFileSync(i.savePath,uploads.get(i.key)!);}};
 const workerRoot=dir(),worker=new InternalTaskTransport(dir(),{appId:'cli_remote',fixedChatId:'oc_internal',peers:[{appId:'cli_main',openId:'ou_main'}]},provider);
 const generated=join(workerRoot,'result.txt');writeFileSync(generated,'verified artifact');
 const largeContent='large code '.repeat(4000);
 const pathReport={outcome:'completed',sideEffect:'none',evidence:['result proof'],output:{content:largeContent,artifacts:[{path:generated,type:'file' as const,name:'result.txt'}]}};
 // Route A: a worker-local path is rejected with the stable code and never read/uploaded.
 await expect(publishInternalWorkerResultArtifacts(pathReport,workerRoot,worker,offer)).rejects.toThrow('internal_worker_path_artifact_disabled');
 expect(uploadCalls).toBe(0);
 const outside=join(dir(),'outside.txt');writeFileSync(outside,'not transferable');
 await expect(publishInternalWorkerResultArtifacts({...pathReport,output:{content:largeContent,artifacts:[{path:outside,type:'file' as const,name:'outside'}]}},workerRoot,worker,offer)).rejects.toThrow('internal_worker_path_artifact_disabled');

 // Already-uploaded digest refs pass through and cross sender/receiver stores.
 const artifactBytes=Buffer.from('verified artifact');
 const ref={messageId:'om_artifact',key:'file_result_ref',type:'file' as const,name:'result.txt',sha256:createHash('sha256').update(artifactBytes).digest('hex'),size:artifactBytes.length};
 uploads.set(ref.key,artifactBytes);
 const refReport={outcome:'completed',sideEffect:'none',evidence:['result proof'],output:{content:largeContent,artifacts:[ref]}};
 const published=await publishInternalWorkerResultArtifacts(refReport,workerRoot,worker,offer);
 const result={...offer,kind:'RESULT' as const,sourceAppId:'cli_remote',targetAppId:'cli_main',payload:published};await worker.sendEnvelope(result);
 const wire=JSON.parse(writes.at(-1)!.content.split(INTERNAL_TASK_PREFIX)[1]);expect(wire.payload.contextArtifact).toBeDefined();
 const main=new InternalTaskTransport(dir(),config,provider),hydrated=await hydrateInternalTaskResult(wire,main,dir());
 expect(hydrated.payload).toEqual(published);expect(hydrated.payload.output).toMatchObject({content:largeContent,artifacts:[{name:'result.txt',type:'file',sha256:ref.sha256}]});
 expect(JSON.stringify(wire)).not.toContain(workerRoot);
});

it('cancellation during large context upload prevents the addressed OFFER after upload finishes',async()=>{
 let active=true,finish!:(key:string)=>void;const writes:InternalTaskWireWrite[]=[];
 const transport=new InternalTaskTransport(dir(),config,{upload:async()=>new Promise<string>(r=>{finish=r;}),write:async(w)=>{writes.push(w);return 'om_artifact';}});
 const pending=transport.sendEnvelope({...offer,payload:{...offer.payload,text:'large '.repeat(5000)}},{isCurrent:()=>active});
 await vi.waitFor(()=>expect(finish).toBeTypeOf('function'));active=false;finish('file_key');
 await expect(pending).rejects.toThrow('cancelled');expect(writes.every(w=>w.messageType==='file')).toBe(true);
});

it('rejects provider size mismatch before reading context and does not follow an artifact directory symlink',async()=>{
 const bytes=Buffer.from('unexpected oversized content');
 const transport=new InternalTaskTransport(dir(),config,{write:async()=> 'om_x',download:async(input)=>{writeFileSync(input.savePath,bytes);}});
 const ref={messageId:'om_context',key:'file_key',type:'file',name:'context.json',sha256:createHash('sha256').update(bytes).digest('hex'),size:1};
 await expect(hydrateInternalTaskOffer({...offer,payload:{...offer.payload,contextArtifact:ref}},transport,dir())).rejects.toThrow('size_mismatch');
 const workspace=dir(),outside=dir();symlinkSync(outside,join(workspace,'input-artifacts'));
 await expect(hydrateInternalTaskOffer(offer,transport,workspace)).rejects.toThrow('unsafe_internal_artifact_directory');
});
