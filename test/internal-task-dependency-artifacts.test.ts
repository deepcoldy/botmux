import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {it,expect,afterEach,vi} from 'vitest';
import {InternalTaskTransport} from '../src/services/internal-task-transport.js';
import {republishInternalDependencyArtifacts,hydrateInternalTaskOffer} from '../src/services/internal-task-artifact-context.js';
const dirs:string[]=[];function dir(){const d=mkdtempSync(join(tmpdir(),'dependency-artifacts-'));dirs.push(d);return d;}
afterEach(()=>dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true})));
function fixture(){
 const bytes=Buffer.from('source output'),ref={messageId:'om_source_file',key:'file_source',type:'file' as const,name:'output.txt',sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length};
 const result={evidence:['proof'],sideEffect:'none',output:{content:'analysis',artifacts:[ref]}};
 const upstream={taskId:'up',operationId:'op_up',producerId:'cli_source',executionRevision:1,attempt:2,inputDigest:'input',contractDigest:'contract',status:'completed',resultIdentity:'identity',result};
 const target={taskId:'down',executionRevision:2,attempt:1,dependencies:['up'],dependencyResults:{up:'identity'},status:'offered'};
 const state:any={phase:'active',tasks:{up:upstream,down:target}};
 const facts:any=[{...upstream,revision:1,route:{chatId:'oc_internal',rootId:'om_source'},facts:[{outcome:'completed',result:structuredClone(result)}]}];
 const objects=new Map([['file_source',bytes]]),roots=new Map([['file_source','om_source']]);let active=true;
 const provider={upload:vi.fn(async(_a,_t,b:Buffer)=>{const key=`file_${objects.size}`;objects.set(key,b);return key;}),
 write:vi.fn(async(w:any)=>{if(w.isCurrent&&!w.isCurrent())throw new Error('cancelled');const key=JSON.parse(w.content).file_key;roots.set(key,w.rootId);return `om_${key}`;}),
 download:vi.fn(async(i:any)=>{if(roots.get(i.key)!==i.rootId)throw new Error('wrong source root');writeFileSync(i.savePath,objects.get(i.key)!);})};
 const transport=new InternalTaskTransport(dir(),{appId:'cli_main',fixedChatId:'oc_internal',peers:[]},provider);
 const input={runtime:{snapshot:()=>structuredClone(state),executionFacts:()=>structuredClone(facts)} as any,parentTaskId:'parent',taskId:'down',rootId:'om_target',stagingDir:dir(),transport,isCurrent:()=>active};
 return {bytes,ref,state,facts,provider,input,cancel:()=>{active=false;}};
}
it('rebinds host-verified dependency files to downstream topic across isolated stores, with stable retries',async()=>{
 const f=fixture(),first=await republishInternalDependencyArtifacts(f.input),second=await republishInternalDependencyArtifacts(f.input);
 expect(second).toEqual(first);expect(f.provider.upload).toHaveBeenCalledTimes(1);expect(f.provider.write).toHaveBeenCalledTimes(1);
 expect((first.dependencyResults.up.output as any).artifacts).toEqual(first.attachments);expect(first.attachments[0].messageId).not.toBe(f.ref.messageId);
 const receiver=new InternalTaskTransport(dir(),{appId:'cli_remote',fixedChatId:'oc_internal',peers:[]},f.provider);
 const hydrated=await hydrateInternalTaskOffer({executionRootId:'om_target',payload:{attachments:first.attachments}} as any,receiver,dir());
 expect(readFileSync(hydrated.attachments[0].path)).toEqual(f.bytes);
 expect(f.provider.download.mock.calls[0][0].rootId).toBe('om_source');
 expect(f.provider.download.mock.calls.at(-1)![0].rootId).toBe('om_target');
});
it.each(['attempt','route','fact','identity'])('rejects stale or untrusted dependency %s',async(kind)=>{
 const f=fixture();if(kind==='attempt')f.facts[0].attempt=1;if(kind==='route')f.facts[0].route.chatId='oc_other';
 if(kind==='fact')f.facts[0].facts[0].result.output.content='other';if(kind==='identity')f.state.tasks.up.resultIdentity='new';
 await expect(republishInternalDependencyArtifacts(f.input)).rejects.toThrow('internal_dependency_');expect(f.provider.upload).not.toHaveBeenCalled();
});
it('cancellation during source read prevents upload',async()=>{
 const f=fixture(),original=f.provider.download.getMockImplementation()!;
 f.provider.download.mockImplementation(async(i)=>{await original(i);f.cancel();});
 await expect(republishInternalDependencyArtifacts(f.input)).rejects.toThrow('stale');expect(f.provider.upload).not.toHaveBeenCalled();
});
it('dependency mutation during upload is cancelled before message write',async()=>{
 const f=fixture(),original=f.provider.upload.getMockImplementation()!;
 f.provider.upload.mockImplementation(async(a,t,b)=>{const key=await original(a,t,b);f.state.tasks.up.resultIdentity='changed';return key;});
 await expect(republishInternalDependencyArtifacts(f.input)).rejects.toThrow('cancelled');
 expect(f.provider.write).not.toHaveBeenCalled();
});
it('dependency mutation right before the actual message write is fenced by provider.write isCurrent',async()=>{
 const f=fixture(),originalWrite=f.provider.write.getMockImplementation()!;
 f.provider.write.mockImplementation(async(w:any)=>{f.state.tasks.up.resultIdentity='changed';return originalWrite(w);});
 await expect(republishInternalDependencyArtifacts(f.input)).rejects.toThrow('cancelled');
 expect(f.provider.write).toHaveBeenCalledTimes(1);
 expect(f.provider.write.mock.calls[0][0].isCurrent()).toBe(false);
});
it('preserves text-only dependency results and rejects aggregate attachment overflow',async()=>{
 const f=fixture();await expect(republishInternalDependencyArtifacts({...f.input,attachmentCount:32})).rejects.toThrow('invalid_internal_attachments');
 f.state.tasks.up.result.output='plain';f.facts[0].facts[0].result=structuredClone(f.state.tasks.up.result);
 const output=await republishInternalDependencyArtifacts(f.input);expect(output.dependencyResults.up.output).toBe('plain');expect(output.attachments).toEqual([]);expect(f.provider.download).not.toHaveBeenCalled();
});
