import './helpers/require-fenced-data-dir.js';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {
 mkdtempSync,rmSync,writeFileSync,mkdirSync,symlinkSync,copyFileSync,realpathSync,
 readFileSync as fsReadFileSync,statSync as fsStatSync,lstatSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {InternalTaskTransport} from '../src/services/internal-task-transport.js';
import {publishInternalWorkerResultArtifacts} from '../src/services/internal-task-artifact-context.js';

const dirs:string[]=[];
afterEach(()=>{dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true}));});
function dir(){const d=mkdtempSync(join(tmpdir(),'artifact-toctou-'));dirs.push(d);return d;}
const config={appId:'cli_main',fixedChatId:'oc_internal',peers:[{appId:'cli_remote',openId:'ou_remote'}]};
const offer={version:1 as const,eventId:'offer',kind:'OFFER' as const,taskId:'task',parentTaskId:'parent',attempt:1,planRevision:1,seq:1,sourceAppId:'cli_main',targetAppId:'cli_remote',executionChatId:'oc_internal',executionRootId:'om_root',payload:{identityMode:'independent_remote'}};
const SECRET='HOST_SECRET_MUST_NOT_PUBLISH';

// Deterministic TOCTOU arming through the same node:fs mock seam used by
// plugin-mcp-gateway-installer-toctou. Paths are matched on realpath because
// os.tmpdir() may itself be a symlink (e.g. /tmp -> session-tmp).
// Plain module-level control (not vi.hoisted): the mock factory only touches
// it inside proxy calls after module evaluation, matching the proven
// plugin-mcp-gateway-installer-toctou seam so this file runs on both engines.
const race={
 statArmed:false,statTarget:'',statSecret:'',statSwaps:0,
 openArmed:false,openTarget:'',openSwaps:0,
 openSwap:null as null | {kind:'file';secret:string} | {kind:'dir';link:string;target:string},
};

vi.mock('node:fs',async()=>{
 const {createRequire}=await import('node:module');
 const actual=createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
 // Vulnerable publisher: statSync(path) then readFileSync(path) reopens by
 // path. Swap the final component to a symlink to the host secret immediately
 // after the safe stat, inside the check->read window.
 const statSyncProxy=((path:unknown,options?:unknown)=>{
  const st=actual.statSync(path as Parameters<typeof actual.statSync>[0],options as any);
  if(race.statArmed&&String(path)===race.statTarget){
   race.statSwaps++;
   actual.rmSync(race.statTarget,{force:true});
   actual.symlinkSync(race.statSecret,race.statTarget);
  }
  return st;
 }) as typeof actual.statSync;
 // Pinned publisher: the single O_NOFOLLOW open is the last path operation.
 // Swap in the realpath->open gap (final component, or an ancestor directory)
 // right before the kernel opens. O_NOFOLLOW rejects a final symlink; the
 // /proc/self/fd containment check rejects an ancestor redirect.
 const openSyncProxy=((path:unknown,flags?:unknown,mode?:unknown)=>{
  const p=String(path);
  if(race.openArmed&&p===race.openTarget&&race.openSwap){
   race.openSwaps++;
   const sw=race.openSwap;
   if(sw.kind==='file'){
    actual.rmSync(p,{force:true});
    actual.symlinkSync(sw.secret,p);
   }else{
    actual.rmSync(sw.link,{recursive:true,force:true});
    actual.symlinkSync(sw.target,sw.link,'dir');
   }
  }
  return actual.openSync(path as Parameters<typeof actual.openSync>[0],flags as any,mode as any);
 }) as typeof actual.openSync;
 return {...actual,statSync:statSyncProxy,openSync:openSyncProxy};
});

function makeTransport(captured:Buffer[]){
 return new InternalTaskTransport(dir(),config,{
  upload:async(_app:string,_type:string,bytes:Buffer)=>{captured.push(Buffer.from(bytes));return `key_${captured.length}`;},
  write:async()=>'om_x',
  download:async()=>{throw new Error('unexpected download');},
 });
}
function resultReport(artifactPath:string){
 return {outcome:'completed',sideEffect:'none',evidence:['done'],output:{artifacts:[{path:artifactPath,type:'file' as const,name:'result.txt'}]}};
}
function resetSafeTarget(target:string,safe:string){
 rmSync(target,{force:true});
 copyFileSync(safe,target);
}
function secretInside(captured:Buffer[]){return captured.some(b=>b.toString('utf8').includes(SECRET));}

describe('worker result artifact symlink/TOCTOU containment',()=>{
 it('rejects a final-component symlink pointing at a host secret',async()=>{
  const root=dir(),worker=join(root,'worker');mkdirSync(worker,{recursive:true});
  const secret=join(root,'secret.txt');writeFileSync(secret,SECRET);
  const link=join(worker,'result.txt');symlinkSync(secret,link);
  const captured:Buffer[]=[];const transport=makeTransport(captured);
  await expect(publishInternalWorkerResultArtifacts(resultReport(link),worker,transport,offer as any)).rejects.toThrow();
  expect(secretInside(captured)).toBe(false);
 });

 it('rejects a static ancestor-directory symlink redirect',async()=>{
  const root=dir(),outside=dir(),worker=join(root,'worker');mkdirSync(worker,{recursive:true});
  writeFileSync(join(outside,'result.txt'),SECRET);
  const linkDir=join(worker,'evil');symlinkSync(outside,linkDir,'dir');
  const reported=join(linkDir,'result.txt');
  const captured:Buffer[]=[];const transport=makeTransport(captured);
  await expect(publishInternalWorkerResultArtifacts(resultReport(reported),worker,transport,offer as any)).rejects.toThrow();
  expect(secretInside(captured)).toBe(false);
 });

 it('positive control: the stat hook really swaps the target into a secret symlink',()=>{
  const root=dir();const target=join(root,'t.txt');writeFileSync(target,'safe');
  const secret=join(root,'s.txt');writeFileSync(secret,SECRET);
  race.statTarget=realpathSync(target);race.statSecret=realpathSync(secret);race.statArmed=true;
  fsStatSync(race.statTarget);
  race.statArmed=false;
  expect(race.statSwaps).toBe(1);
  expect(lstatSync(target).isSymbolicLink()).toBe(true);
  expect(fsReadFileSync(target,'utf8')).toBe(SECRET);
 });

 it('does not publish the host secret when swapped at the stat->read boundary (repeated races)',async()=>{
  const root=dir(),worker=join(root,'worker');mkdirSync(worker,{recursive:true});
  const secret=join(root,'host-secret.txt');writeFileSync(secret,SECRET);
  const safe=join(worker,'result.safe');writeFileSync(safe,'workspace-safe');
  const target=join(worker,'result.txt');writeFileSync(target,'workspace-safe');
  race.statTarget=realpathSync(target);race.statSecret=realpathSync(secret);
  const captured:Buffer[]=[];const transport=makeTransport(captured);

  for(let i=0;i<5;i++){
   resetSafeTarget(target,safe);race.statSwaps=0;race.statArmed=true;
   try{
    await publishInternalWorkerResultArtifacts(resultReport(target),worker,transport,offer as any);
   }catch{/* fail-closed swap rejection is acceptable */}
   finally{race.statArmed=false;}
   expect(secretInside(captured)).toBe(false);
  }
  // Positive control that the publisher really ran and uploaded safe bytes.
  expect(captured.length).toBeGreaterThan(0);
  for(const b of captured)expect(b.toString('utf8')).toContain('workspace-safe');
  expect(secretInside(captured)).toBe(false);
 });

 it('fails closed when the final component is swapped to a secret symlink in the open gap',async()=>{
  const root=dir(),worker=join(root,'worker');mkdirSync(worker,{recursive:true});
  const secret=join(root,'host-secret.txt');writeFileSync(secret,SECRET);
  const target=join(worker,'result.txt');writeFileSync(target,'workspace-safe');
  race.openTarget=realpathSync(target);
  race.openSwap={kind:'file',secret:realpathSync(secret)};
  race.openArmed=true;race.openSwaps=0;
  const captured:Buffer[]=[];const transport=makeTransport(captured);
  await expect(publishInternalWorkerResultArtifacts(resultReport(target),worker,transport,offer as any)).rejects.toThrow();
  race.openArmed=false;
  expect(race.openSwaps).toBe(1); // the attack genuinely landed on the open call
  expect(secretInside(captured)).toBe(false);
 });

 it('fails closed when an ancestor directory is swapped to outside in the open gap',async()=>{
  const root=dir(),outside=dir(),worker=join(root,'worker'),sub=join(worker,'sub');
  mkdirSync(sub,{recursive:true});
  writeFileSync(join(sub,'result.txt'),'workspace-safe');
  writeFileSync(join(outside,'result.txt'),SECRET);
  const target=join(sub,'result.txt');
  race.openTarget=realpathSync(target);
  race.openSwap={kind:'dir',link:realpathSync(sub),target:realpathSync(outside)};
  race.openArmed=true;race.openSwaps=0;
  const captured:Buffer[]=[];const transport=makeTransport(captured);
  await expect(publishInternalWorkerResultArtifacts(resultReport(target),worker,transport,offer as any)).rejects.toThrow();
  race.openArmed=false;
  expect(race.openSwaps).toBe(1);
  expect(secretInside(captured)).toBe(false);
 });
});
