import './helpers/require-fenced-data-dir.js';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const active: Array<{child: ChildProcess; closed: Promise<{code:number|null;signal:NodeJS.Signals|null}>; evidence:string; dataDir:string}> = [];
function ownedGroup(pgid: number) {
  const rows: Array<{pid:number;ppid:number;pgid:number;state:string;startTicks:string}> = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const fields = readFileSync(`/proc/${name}/stat`,'utf8').split(')').slice(1).join(')').trim().split(/\s+/);
      if (Number(fields[2])===pgid) rows.push({pid:Number(name),ppid:Number(fields[1]),pgid,state:fields[0],startTicks:fields[19]});
    } catch { /* the exact owned process may have just exited */ }
  }
  return rows.sort((a,b)=>a.pid-b.pid);
}
async function retire(owned: typeof active[number]) {
  const {child,closed,evidence,dataDir}=owned; const pgid=child.pid!;
  const before=ownedGroup(pgid), signals:string[]=[];
  let end=await Promise.race([closed,sleep(100).then(()=>undefined)]);
  if (!end) {
    try { process.kill(-pgid,'SIGTERM');signals.push('SIGTERM'); } catch(e) { if ((e as NodeJS.ErrnoException).code!=='ESRCH') throw e; }
    end=await Promise.race([closed,sleep(3000).then(()=>undefined)]);
    if (!end) { process.kill(-pgid,'SIGKILL');signals.push('SIGKILL');end=await Promise.race([closed,sleep(3000).then(()=>undefined)]); }
  }
  if (existsSync(dataDir)) cpSync(dataDir,join(evidence,'native-fixture'),{recursive:true});
  const after=ownedGroup(pgid);
  writeFileSync(join(evidence,'child-process.json'),JSON.stringify({pid:child.pid,pgid,spawnargs:child.spawnargs,before,signals,end,after},null,2));
  rmSync(dataDir,{recursive:true,force:true});
  if (!end) throw new Error('owned native runtime child could not be joined');
  // A grandchild zombie is adopted/reaped by the native supervisor, not a live
  // service. Its precise PID/group is retained here and in that receipt.
  if (after.some(row=>row.state!=='Z')) throw new Error('owned native runtime group still has a live member');
}
afterEach(async()=> { for (const owned of active.splice(0)) await retire(owned); });

function observeSql(evidence: string, ack: any) {
  const databases: Record<string,unknown> = {};
  for (const [name,source] of [['A',ack.sqliteA],['B',ack.sqliteB]] as const) {
    const dest=join(evidence,'sql-observed',name);mkdirSync(dest,{recursive:true});
    const files:Record<string,unknown>={};
    for (const suffix of ['', '-wal', '-shm']) {
      const input=source+suffix;if (!existsSync(input)) continue;
      const before=sha(input),copy=join(dest,'sessions.db'+suffix);copyFileSync(input,copy);
      files['sessions.db'+suffix]={sha256:sha(copy),sourceBefore:before,sourceAfter:sha(input),bytes:readFileSync(copy).length};
    }
    // mode=ro copy includes the WAL; immutable=1 would omit committed receipts.
    const db=openDatabaseSyncOrThrow(join(dest,'sessions.db'),{readOnly:true});
    try {
      const row=db.prepare('SELECT value FROM executing_session_capacity WHERE id=1').get() as {value:string}|undefined;
      databases[name]={files,quickCheck:db.prepare('PRAGMA quick_check').all(),ledger:row?JSON.parse(row.value):undefined};
    } finally { db.close(); }
  }
  writeFileSync(join(evidence,'sql-observer.json'),JSON.stringify(databases,null,2));
  return databases as any;
}

describe('224a guard adequacy: finite parent outcome over real native runtime',()=> {
  for (const decision of ['control','proposal','peer-blocked','peer-failed'] as const) it(decision.startsWith('peer-')?`GA224A-PEER-${decision}: a real peer terminal withdraws waiting capacity before later holder teardown`:`GA224A-PROPOSAL-${decision}: real acknowledged grant ${decision==='proposal'?'withdraws and returns awaitingGate':'dispatches and settles unchanged input'}`,async()=> {
    const dataDir=mkdtempSync(join(process.env.SESSION_DATA_DIR!,'guard224a-probe-'));
    const evidence=process.env.GUARD_ADEQUACY_EVIDENCE?join(process.env.GUARD_ADEQUACY_EVIDENCE,decision):mkdtempSync(join(process.env.SESSION_DATA_DIR!,'guard224a-evidence-'));mkdirSync(evidence,{recursive:true});
    const child=spawnNodeTsScript(join(process.cwd(),'test/helpers/guard-adequacy-runtime-child.ts'),['--guard-probe',dataDir,evidence,decision],
      {cwd:process.cwd(),env:{...process.env},detached:true,stdio:['ignore','pipe','pipe','ipc']});
    const events:any[]=[];let childError:unknown;
    child.stdout!.on('data',b=>appendFileSync(join(evidence,'runtime.stdout.raw'),b));child.stderr!.on('data',b=>appendFileSync(join(evidence,'runtime.stderr.raw'),b));
    child.on('message',m=>events.push(m));child.on('error',e=>{childError=e;});
    const closed=new Promise<{code:number|null;signal:NodeJS.Signals|null}>(resolve=>child.once('close',(code,signal)=>resolve({code,signal})));
    active.push({child,closed,evidence,dataDir});
    writeFileSync(join(evidence,'kickoff.json'),JSON.stringify({pid:child.pid,pgid:child.pid,spawnargs:child.spawnargs,dataDir,evidence,decision,parentPid:process.pid,parentRuntime:process.version},null,2));
    async function prerequisite(kind:string,ms=30000) {
      const until=Date.now()+ms;
      while (!events.some(e=>e.kind===kind)&&Date.now()<until) {
        const failed=events.find(e=>e.kind==='carrier-error'||e.kind==='runtime-error');
        if (childError||failed||child.exitCode!==null||child.signalCode!==null) throw new Error(`native fixture setup ${kind}: ${String(childError??failed?.error??child.exitCode??child.signalCode)}`);
        await sleep(10);
      }
      const found=events.find(e=>e.kind===kind);if (!found) throw new Error('native fixture setup bound: '+kind);return found;
    }
    const waiting=await prerequisite('durable-wait');
    if (decision.startsWith('peer-')) {
      expect(waiting.driverPresent).toBe(true);
      const boundary=await prerequisite('run-boundary'),result=await prerequisite('outcome');
      const sql=observeSql(evidence,waiting),journal=readFileSync(waiting.journalPath,'utf8');
      copyFileSync(waiting.journalPath,join(evidence,'journal-observed.ndjson'));
      writeFileSync(join(evidence,'parent-observed.json'),JSON.stringify({decision,boundary,result,sql,journal,events},null,2));
      expect(boundary.outcome).toMatchObject({reason:'terminal',runStatus:decision==='peer-blocked'?'blocked':'failed'});
      expect(boundary.ledgerA.records[waiting.holder.sessionId].token,'unrelated ordinary holder remains held at the run boundary').toBe(waiting.holder.token);
      const row=sql.A.ledger.records[waiting.prepared.subject.subjectId];
      expect(row.token,'a terminated run must not revive its obsolete pending capacity subject after holder teardown').toBeUndefined();
      expect(row).toMatchObject({phase:'cancelled',pending:[],inFlight:[]});
      expect(row.spawnAttempted===true,'a never-reserved withdrawn preparation has no external start attempt').toBe(false);
      expect(result.grantAfterBoundary).toBeUndefined();expect(result.driverPresent).toBe(false);
      expect(result.nativeStarts).toEqual([{node:'B',attempt:'B#001/attempts/001',receiver:'guard224a_remote_B'}]);
      expect(result.acquired.map((b:any)=>b.attemptId)).toEqual(['B#001/attempts/001']);
      expect(result.journal.filter((e:any)=>e.type==='nodeCapacityAdmissionWithdrawn'&&e.attemptId===waiting.prepared.subject.attemptId)).toHaveLength(1);
      const end=await Promise.race([closed,sleep(5000).then(()=>undefined)]);expect(end).toEqual({code:0,signal:null});
      return;
    }
    const ack=await prerequisite('grant-ack');await prerequisite('decision-ready');
    expect(waiting.driverPresent).toBe(true);expect(ack.sessionAbsent).toBe(true);
    expect(ack.grant).toMatchObject({receiverBot:'guard224a_local_A',subjectId:ack.prepared.subject.subjectId,requestId:ack.prepared.requestId});
    expect(ack.ledgerA.records[ack.prepared.subject.subjectId]).toMatchObject({token:ack.grant.token,launchStage:'planned',spawnAttempted:false});
    expect(ack.nativeStarts).toEqual([{node:'B',attempt:'B#001/attempts/001',receiver:'guard224a_remote_B'}]);
    expect(ack.acquired.map((b:any)=>b.attemptId)).toEqual(['B#001/attempts/001']);
    const wireResponses=readFileSync(join(evidence,'signed-ipc-responses.ndjson'),'utf8').trim().split('\n').map(s=>JSON.parse(s));
    expect(wireResponses.length).toBeGreaterThan(0);expect(wireResponses.every(r=>r.status>=200&&r.status<300&&!r.error)).toBe(true);
    const originalPreparation=join(ack.prepared.subject.attemptDir,'execution-capacity-request.json'),originalHash=sha(originalPreparation);
    let parentTicks=0;const heartbeat=setInterval(()=>{parentTicks++;},20);
    let observationTimer:ReturnType<typeof setTimeout>|undefined;
    let observationDone=false;
    try {
      await sleep(50); // an independent parent timer fires before the child race
      child.send({kind:'continue',decision});
      if (decision==='proposal') {
        const boundary=await prerequisite('proposal-committed');expect(boundary.proposal).toMatchObject({kind:'proposed',revision:2});
        expect(boundary.acquired.map((b:any)=>b.attemptId)).toEqual(['B#001/attempts/001']);
      }
      // This timer is an observing test-carrier bound, not a product CPU/I/O
      // policy. A microtask-busy mutant cannot starve this separate Vitest loop.
      const result=await Promise.race([
        (async()=> { while (!observationDone && !events.some(e=>e.kind==='outcome')) { const error=events.find(e=>e.kind==='runtime-error'||e.kind==='carrier-error');if(error)return error;await sleep(10); }return events.find(e=>e.kind==='outcome'); })(),
        new Promise<Record<string,unknown>>(resolve=>{observationTimer=setTimeout(()=>resolve({kind:'observation-bound',parentTicks}),2500);}),
      ]);
      observationDone=true;
      if (observationTimer) clearTimeout(observationTimer);
      const sql=observeSql(evidence,ack),journal=readFileSync(ack.journalPath,'utf8');
      copyFileSync(ack.journalPath,join(evidence,'journal-observed.ndjson'));
      const afterHash=sha(originalPreparation);
      writeFileSync(join(evidence,'parent-observed.json'),JSON.stringify({decision,result,parentTicks,sql,journal,originalHash,afterHash,events},null,2));
      expect(parentTicks,'independent parent timer must remain observable').toBeGreaterThan(0);
      expect(afterHash).toBe(originalHash);
      // The literal matcher is what kills D10; native exit/kill/outer timeout
      // are never promoted into assertion evidence.
      expect(result,'pending proposal must return its existing awaitingGate outcome').toMatchObject({kind:'outcome',outcome:decision==='proposal'?{reason:'awaitingGate',pendingRevision:2}:{reason:'terminal',runStatus:'succeeded'}});
      if (decision==='proposal') {
        expect((result as any).acquired.map((b:any)=>b.attemptId)).toEqual(['B#001/attempts/001']);
        expect((result as any).nativeStarts).toEqual(ack.nativeStarts);
        expect(sql.A.ledger.records[ack.prepared.subject.subjectId].token).toBeUndefined();
        expect((result as any).journal.filter((e:any)=>e.type==='nodeCapacityAdmissionWithdrawn'&&e.attemptId===ack.prepared.subject.attemptId)).toHaveLength(1);
      } else {
        expect((result as any).nativeStarts).toEqual([...ack.nativeStarts,{node:'A',attempt:'A#001/attempts/001',receiver:'guard224a_local_A'}]);
        expect(sql.A.ledger.records[ack.prepared.subject.subjectId].token).toBeUndefined();
      }
      const end=await Promise.race([closed,sleep(5000).then(()=>undefined)]);expect(end,'ordinary native fixture cleanup remains successful').toEqual({code:0,signal:null});
    } finally { observationDone=true;clearInterval(heartbeat);if(observationTimer)clearTimeout(observationTimer); }
  },35000);
});
