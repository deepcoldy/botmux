import './helpers/require-fenced-data-dir.js';
import * as fs from 'node:fs';import {join} from 'node:path';import {tmpdir} from 'node:os';import {createHash} from 'node:crypto';
import {afterEach,it,expect,vi} from 'vitest';
import {fingerprintInternalPlanAttachments} from '../src/services/internal-task-plan-input.js';
vi.mock('node:fs',async original=>{const fs=await original<typeof import('node:fs')>();return{...fs,readSync:vi.fn(fs.readSync)};});
const dirs:string[]=[];afterEach(()=>{vi.restoreAllMocks();dirs.splice(0).forEach(dir=>fs.rmSync(dir,{recursive:true,force:true}));});
function fixture(){const dir=fs.mkdtempSync(join(tmpdir(),'plan-input-race-'));dirs.push(dir);return{appId:'main',origin:{chatId:'chat',rootId:'root',replyMode:'thread'},references:[{messageId:'message',key:'key',type:'file' as const,name:'input'}],stagingDir:dir};}
const detail={items:[{message_id:'message',chat_id:'chat',root_id:'root',deleted:false}]};
it('freezes the checked input reference while provider awaits, even if its caller mutates the object',async()=>{
 const input=fixture();let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
 const download=vi.fn(async(_a,_m,_k,_t,path)=>{fs.writeFileSync(path,'original');});
 const pending=fingerprintInternalPlanAttachments(input,{detail:async()=>{await gate;return detail;},download});
 input.references[0].messageId='other-message';input.references[0].key='other-key';input.origin.chatId='other-chat';release();
 const refs=await pending;expect(download.mock.calls[0].slice(1,4)).toEqual(['message','key','file']);expect(refs[0]).toMatchObject({messageId:'message',key:'key'});
});
it('concurrent fingerprints use distinct temporary paths and return each actual byte digest',async()=>{
 const input=fixture(),paths:string[]=[];let index=0;
 const provider={detail:async()=>detail,download:async(_a:string,_m:string,_k:string,_t:'file'|'image',path:string)=>{paths.push(path);const bytes=['one','two'][index++];await Promise.resolve();fs.writeFileSync(path,bytes);}};
 const [a,b]=await Promise.all([fingerprintInternalPlanAttachments(input,provider),fingerprintInternalPlanAttachments(input,provider)]);
 expect(new Set(paths).size).toBe(2);expect(a[0].sha256).toBe(createHash('sha256').update('one').digest('hex'));expect(b[0].sha256).toBe(createHash('sha256').update('two').digest('hex'));
 expect(paths.every(path=>!fs.existsSync(path))).toBe(true);
});
it('rejects a changed downloaded file during hashing rather than persisting a mixed snapshot',async()=>{
 const input=fixture(),native=await vi.importActual<typeof import('node:fs')>('node:fs');let path='',changed=false;
 vi.mocked(fs.readSync).mockImplementation(((...args:any[])=>{const n=(native.readSync as any)(...args);if(n&&!changed){changed=true;fs.utimesSync(path,new Date(0),new Date(0));}return n;}) as typeof fs.readSync);
 await expect(fingerprintInternalPlanAttachments(input,{detail:async()=>detail,download:async(_a,_m,_k,_t,p)=>{path=p;fs.writeFileSync(p,'bytes');}})).rejects.toThrow('internal_artifact_changed');
 expect(changed).toBe(true);expect(fs.existsSync(path)).toBe(false);
});
it.each(['deleted','wrong-chat','wrong-thread','duplicate-message'] as const)('does not download %s source',async scenario=>{
 const input=fixture(),response=structuredClone(detail);if(scenario==='deleted')response.items[0].deleted=true;
 if(scenario==='wrong-chat')response.items[0].chat_id='elsewhere';if(scenario==='wrong-thread')response.items[0].root_id='elsewhere';if(scenario==='duplicate-message')response.items.push({...response.items[0]});
 const download=vi.fn();await expect(fingerprintInternalPlanAttachments(input,{detail:async()=>response,download})).rejects.toThrow('origin_mismatch');expect(download).not.toHaveBeenCalled();
});
