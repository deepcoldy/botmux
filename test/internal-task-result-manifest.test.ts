import './helpers/require-fenced-data-dir.js';
import * as fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {afterEach,it,expect,vi} from 'vitest';
import {internalTaskResultManifest} from '../src/services/internal-task-result-manifest.js';
vi.mock('node:fs',async importOriginal=>{const actual=await importOriginal<typeof import('node:fs')>();return{...actual,readSync:vi.fn(actual.readSync)};});
const dirs:string[]=[];
afterEach(()=>{vi.restoreAllMocks();dirs.splice(0).forEach(dir=>fs.rmSync(dir,{recursive:true,force:true}));});
function fixture(){
 const dir=fs.mkdtempSync(join(tmpdir(),'result-manifest-'));dirs.push(dir);
 const bytes=Buffer.from('safe verified bytes'),sha256=createHash('sha256').update(bytes).digest('hex');
 const app=join(dir,'internal-task-result-artifacts','main'),event=join(app,createHash('sha256').update('result').digest('hex'));
 const directory=join(event,'input-artifacts');fs.mkdirSync(directory,{recursive:true});const path=join(directory,sha256);fs.writeFileSync(path,bytes);
 const facts:any=[{taskId:'t',attempt:1,revision:1,producerId:'worker',route:{chatId:'chat',rootId:'root'},facts:[{digest:'digest',eventKey:JSON.stringify(['main','worker','result']),result:{output:{artifacts:[{messageId:'m',key:'k',type:'file',name:'result',sha256,size:bytes.length}]}}}]}];
 return{dir,bytes,path,app,event,directory,facts};
}
it.each(['app','event','directory','path'] as const)('does not follow a %s symlink even to digest-correct bytes',level=>{
 const f=fixture(),original=f[level],moved=join(f.dir,'outside');fs.renameSync(original,moved);fs.symlinkSync(moved,original);
 expect(internalTaskResultManifest(f.dir,'main',f.facts)[0]).toMatchObject({status:'unavailable'});
 expect(internalTaskResultManifest(f.dir,'main',f.facts)[0]).not.toHaveProperty('path');
});
it('rejects a pathname replaced after descriptor hashing started',()=>{
 const f=fixture(),read=vi.mocked(fs.readSync).getMockImplementation()!;let replaced=false;
 vi.mocked(fs.readSync).mockImplementation(((...args:any[])=>{
  const length=(read as any)(...args);if(length&&!replaced){replaced=true;fs.renameSync(f.path,`${f.path}.old`);fs.writeFileSync(f.path,'x'.repeat(f.bytes.length));}return length;
 }) as typeof fs.readSync);
 expect(internalTaskResultManifest(f.dir,'main',f.facts)[0]).toMatchObject({status:'unavailable'});expect(replaced).toBe(true);
});
it('malformed event producer identity and remote path objects never yield a local path',()=>{
 const f=fixture();f.facts[0].facts[0].eventKey=JSON.stringify(['main','wrong-worker','result']);
 expect(internalTaskResultManifest(f.dir,'main',f.facts)[0]).not.toHaveProperty('path');
 f.facts[0].facts[0].eventKey=JSON.stringify(['main','worker','result']);f.facts[0].facts[0].result.output.artifacts[0].path='/remote/source/file';
 expect(internalTaskResultManifest(f.dir,'main',f.facts)[0]).not.toHaveProperty('path');
});
it('rejects in-place metadata changes during hashing even if the bytes still match',async()=>{
 const f=fixture(),actual=await vi.importActual<typeof import('node:fs')>('node:fs');let changed=false;
 vi.mocked(fs.readSync).mockImplementation(((...args:any[])=>{
  const length=(actual.readSync as any)(...args);if(length&&!changed){changed=true;fs.utimesSync(f.path,new Date(0),new Date(0));}return length;
 }) as typeof fs.readSync);
 expect(internalTaskResultManifest(f.dir,'main',f.facts)[0]).toMatchObject({status:'unavailable'});expect(changed).toBe(true);
});
