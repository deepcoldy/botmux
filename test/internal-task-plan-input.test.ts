import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {afterEach,it,expect,vi} from 'vitest';
import {fingerprintInternalPlanAttachments} from '../src/services/internal-task-plan-input.js';
import {publishInternalTaskAttachments} from '../src/services/internal-task-artifact-context.js';
import {InternalTaskTransport} from '../src/services/internal-task-transport.js';
const dirs:string[]=[];afterEach(()=>dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true})));
function fixture(){const dir=mkdtempSync(join(tmpdir(),'plan-input-'));dirs.push(dir);let bytes=Buffer.from('old');
 const input={appId:'main',origin:{chatId:'source-chat',rootId:'source-root',replyMode:'thread'},references:[{messageId:'attachment-message',key:'file-key',type:'file' as const,name:'input.txt'}],stagingDir:join(dir,'stage')};
 const provider={detail:vi.fn(async()=>({items:[{message_id:'attachment-message',root_id:'source-root',chat_id:'source-chat',deleted:false}]})),download:vi.fn(async(_a,_m,_k,_t,path)=>{writeFileSync(path,bytes);})};
 return{dir,input,provider,setBytes:(value:string)=>bytes=Buffer.from(value)};
}
it('freezes real bytes even when file name/message/key stay unchanged',async()=>{
 const f=fixture(),first=await fingerprintInternalPlanAttachments(f.input,f.provider);f.setBytes('new');
 const second=await fingerprintInternalPlanAttachments(f.input,f.provider);
 expect(first[0].sha256).toBe(createHash('sha256').update('old').digest('hex'));expect(second[0].sha256).not.toBe(first[0].sha256);
 expect(second[0]).toMatchObject({messageId:'attachment-message',key:'file-key',size:3});
 await expect(fingerprintInternalPlanAttachments({...f.input,references:first},f.provider)).rejects.toThrow('internal_input_digest_mismatch');
});
it('rejects another original conversation before reading any bytes',async()=>{
 const f=fixture();f.provider.detail.mockResolvedValue({items:[{message_id:'attachment-message',root_id:'other',chat_id:'source-chat',deleted:false}]});
 await expect(fingerprintInternalPlanAttachments(f.input,f.provider)).rejects.toThrow('origin_mismatch');expect(f.provider.download).not.toHaveBeenCalled();
});
it('changed source bytes between plan and dispatch never publish a different effective input',async()=>{
 const f=fixture(),references=await fingerprintInternalPlanAttachments(f.input,f.provider);f.setBytes('new');
 const wire={write:vi.fn(async()=> 'receipt'),upload:vi.fn(async()=> 'resource')};
 const transport=new InternalTaskTransport(f.dir,{appId:'main',fixedChatId:'internal',peers:[{appId:'child',openId:'ou_child'}]},wire);
 await expect(publishInternalTaskAttachments({...f.input,references,transport,rootId:'task-root',isCurrent:()=>true},f.provider)).rejects.toThrow('internal_input_digest_mismatch');
 expect(wire.write).not.toHaveBeenCalled();expect(wire.upload).not.toHaveBeenCalled();
});
it('a superseded executor during attachment reads cannot publish a new effective plan',async()=>{
 const f=fixture();let current=true;const download=f.provider.download.getMockImplementation()!;
 f.provider.download.mockImplementation(async(...args)=>{await download(...args);current=false;});
 await expect(fingerprintInternalPlanAttachments({...f.input,isCurrent:()=>current},f.provider)).rejects.toThrow('internal_plan_execution_superseded');
});
