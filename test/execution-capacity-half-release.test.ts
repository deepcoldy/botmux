import './helpers/require-fenced-data-dir.js';
import { mkdirSync,mkdtempSync,readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe,it,expect } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';
// Native half-release assertions and same-owner control use the real prefix-recovery stage.
// Evidence defaults to an owned temporary directory when PREFIX_OUT is absent.
const OUT=process.env.PREFIX_OUT ?? mkdtempSync(join(tmpdir(),'capacity-half-release-evidence-'));
async function stage(dataDir:string,trace:string,name:string,control=false){const label=control?name+'-control':name;const output=join(OUT,label+'.json'),spec=join(OUT,label+'-spec.json');writeFileSync(spec,JSON.stringify({stage:name,trace,output,control}));const c=spawnTsScript(join(process.cwd(),'test/prefix-runtime-stage.ts'),[spec],{cwd:process.cwd(),env:{...process.env,SESSION_DATA_DIR:dataDir},stdio:['ignore','pipe','pipe']});let stdout='',stderr='';c.stdout?.on('data',x=>stdout+=x.toString());c.stderr?.on('data',x=>stderr+=x.toString());const result=await new Promise<any>((resolve,reject)=>{c.once('error',reject);c.once('close',(code,signal)=>resolve({pid:c.pid,code,signal,stdout,stderr,spawnargs:c.spawnargs}));});writeFileSync(join(OUT,label+'-process.json'),JSON.stringify(result,null,2));expect(result.code,result.stderr).toBe(0);return JSON.parse(readFileSync(output,'utf8'));}
describe('finite half-release daemon restore prefix',()=>{
 it('Closed success journal plus failed SQLite release recovers on real facade reopen without original replay',async()=>{
  const dataDir=mkdtempSync(join(tmpdir(),'prefix-half-release-'));mkdirSync(dataDir,{recursive:true});const trace=join(dataDir,'native.ndjson');const seed=await stage(dataDir,trace,'seed');const recover=await stage(dataDir,trace,'recover');const native=readFileSync(trace,'utf8').trim().split('\n').filter(Boolean).map(x=>JSON.parse(x));writeFileSync(join(OUT,'half-release.json'),JSON.stringify({dataDir,seed,recover,native},null,2));
  expect(seed.outcome).toMatchObject({reason:'terminal',runStatus:'succeeded'});expect(Object.values(seed.faulted.state.records).filter((r:any)=>r.token)).toHaveLength(1);expect(seed.faulted.fence.status).toBe('dead');expect(seed.faulted.journal.some((e:any)=>e.type==='nodeSucceeded')).toBe(true);
  // Bind the recovery oracle to the actual original native lease/token, not
  // just aggregate zero or a later cancelled waiter. Behavioral expectations stay unchanged.
  const originalRow=Object.values(seed.faulted.state.records).find((r:any)=>r.subject?.runId==='closed-verdict-prefix') as any;
  const reopenedOriginal=recover.recoveryEntry.state.records[originalRow.sessionId];
  expect(reopenedOriginal.token).toBe(originalRow.token);expect(reopenedOriginal.ownerEpoch).toBe(originalRow.ownerEpoch);
  expect(reopenedOriginal.leaseIdentity).toBe(originalRow.leaseIdentity);
  expect(recover.recoveryEntry.leaseLookup.status).toBe('present');expect(recover.recoveryEntry.fence.status).toBe('dead');
  expect(recover.heldAfterRecovery,'closed physical executor plus existing durable success must regain exact settlement responsibility after losing retry memory').toBe(0);
  const releasedOriginal=recover.final.state.records[originalRow.sessionId];
  expect(releasedOriginal.token,'finite native SQL oracle: the exact original token must be released').toBeUndefined();
  expect(releasedOriginal.ownerEpoch).toBe(originalRow.ownerEpoch);expect(releasedOriginal.leaseIdentity).toBe(originalRow.leaseIdentity);
  expect(recover.originalCalls).toBe(0);expect(recover.manual.finalized).toBe(1);expect(recover.queuedOutcome).toMatchObject({reason:'terminal',runStatus:'succeeded'});expect(native.filter(x=>x.type==='native_input'&&x.attemptId==='work#001/attempts/001')).toHaveLength(1);
 });
 it('Same-owner control: same-owner timer retries the identical SQLite release and finalizes once',async()=>{
  const dataDir=mkdtempSync(join(tmpdir(),'prefix-half-control-'));const trace=join(dataDir,'native.ndjson');const seed=await stage(dataDir,trace,'seed',true);writeFileSync(join(OUT,'same-owner-control.json'),JSON.stringify(seed,null,2));
  expect(Object.values(seed.faulted.state.records).filter((r:any)=>r.token)).toHaveLength(1);expect(seed.faulted.fence.status).toBe('dead');expect(Object.values(seed.state.records).filter((r:any)=>r.token)).toHaveLength(0);expect(Object.values(seed.state.records).filter((r:any)=>r.terminalProof)).toHaveLength(1);
 });
});
