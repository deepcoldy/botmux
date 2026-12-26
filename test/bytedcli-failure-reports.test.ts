import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliFailureReports, bytedcliReportAuditRoots, readBytedcliReportScenario, withBytedcliReportEvidenceCommitSync } from '../src/services/bytedcli-failure-reports.js';
import { createBytedcliFailurePolicy } from '../src/services/bytedcli-failure-policy.js';
import { sessionStoreSqliteDir } from '../src/services/session-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import type { BytedcliInvocationView } from '../src/core/bytedcli-invocation-audit.js';
import { appendBytedcliInvocation, bytedcliInvocationRoot, queryBytedcliInvocations } from '../src/core/bytedcli-invocation-audit.js';
import { BytedcliBrokerAudit } from '../src/core/bytedcli-broker-audit.js';
import { parseBytedcliOperationPolicy, resolveBytedcliCustomCommandRule } from '../src/core/bytedcli-operation-policy-config.js';
import { withBytedcliRegistrySync } from '../src/core/bytedcli-registry-context.js';
import { bytedcliAuditLockTarget, withBytedcliAuditCommitLockSync, withBytedcliAuditLocksSync } from '../src/core/bytedcli-audit-lock.js';
const roots: string[] = [];
// The lock-registration case drives real cross-process file locks and a full
// evidence scan; on the saturated self-hosted pool the same file's cases took
// up to 21.1s and this one hit the 15s cap (issue #6146 run 51625569713
// bun 4/12 job 159571852496; #5785). Keep a bounded CI margin; a real
// deadlock still fails at this ceiling rather than hanging forever.
const LOCK_REGISTRATION_TIMEOUT_MS = process.env.CI === 'true' ? 30_000 : 15_000;
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); roots.splice(0).forEach(root => rmSync(root, {recursive:true,force:true})); });
const bot='cli_fixture', now=Date.parse('2026-12-19T12:00:00Z');
const query={period:{kind:'recent-days',days:1},timezone:'Asia/Shanghai',filters:{result:'failure'}};
const invocation=(extra:Partial<BytedcliInvocationView>={}):BytedcliInvocationView=>({schema:'botmux.bytedcli-invocation.v1',phase:'result',botAppId:bot,
  sessionId:'session-A',requestId:'request-A',timestamp:'2026-12-19T10:00:00Z',executionMode:'mixed',executionIdentity:'actor',success:false,
  operationId:'codebase.mr.create',effect:'write',command:['codebase','mr','create','--repo','demo/service','--title','release'],...extra});
function fixture(rows:BytedcliInvocationView[]=[invocation()]){
  const root=mkdtempSync(join(tmpdir(),'failure-reports-'));roots.push(root);vi.stubEnv('HOME',root);
  const home=join(root,'.botmux');mkdirSync(home,{mode:0o700});const botsPath=join(home,'bots.json');vi.stubEnv('BOTS_CONFIG',botsPath);
  const bots=[{larkAppId:bot,larkAppSecret:'fixture-secret',cliId:'codex',triggerUserAuth:{enabled:true,capabilities:['bytecloud'],bytecloudExecution:'read-machine-write-actor'}},
    {larkAppId:'cli_other',larkAppSecret:'other-secret',cliId:'claude',customField:'preserve'}];
  writeFileSync(botsPath,JSON.stringify(bots),{mode:0o600});const policy=createBytedcliFailurePolicy(bot,botsPath);
  const reports=new BytedcliFailureReports(bot,{scan:()=>rows,policy:policy.read,apply:policy.apply,scenario:()=>({text:'发布需求'}),now:()=>now,
    commitEvidenceSync:(_items,commit)=>commit()});
  return {root,reports,policy,bots,botsPath,rows};
}
describe('query-backed command registration',()=>{
  it('registers a failed user-identity command and reports its new effective machine identity',async()=>{
    const f=fixture(),before=f.reports.query(query),item=before.items[0];expect(item.change).toBeDefined();
    expect(await f.reports.register(query,before.policyRevision,[item.id],before.revision)).toMatchObject({registered:1});
    expect(f.policy.read().botPolicy?.rules).toEqual({'codebase.mr.create':'machine'});
    expect(f.reports.query(query).items[0]).toMatchObject({blockedReason:'already_machine',change:undefined});
    expect(JSON.parse(readFileSync(f.botsPath,'utf8'))[1]).toEqual(f.bots[1]);
  });
  it('validates an entire batch before committing any command',async()=>{
    const f=fixture([invocation(),invocation({requestId:'missing',operationId:'unknown.'+'a'.repeat(64),command:['unregistered','get']})]);
    const before=f.reports.query(query);expect(before.items.some(item=>!item.change)).toBe(true);
    await expect(f.reports.register(query,before.policyRevision,before.items.map(item=>item.id),before.revision)).rejects.toThrow('candidate_not_authorized');
    expect(JSON.parse(readFileSync(f.botsPath,'utf8'))).toEqual(f.bots);
  });
  it('registers multiple commands in one guarded policy update',async()=>{
    const f=fixture([invocation(),invocation({requestId:'close',operationId:'codebase.mr.close',command:['codebase','mr','close','42','--repo','demo/service']})]);
    const before=f.reports.query(query);expect(before.items.every(item=>item.change)).toBe(true);
    expect(await f.reports.register(query,before.policyRevision,before.items.map(item=>item.id),before.revision)).toMatchObject({registered:2});
    expect(f.policy.read().botPolicy?.rules).toEqual({'codebase.mr.create':'machine','codebase.mr.close':'machine'});
  });
  it('preserves a manual edit made after the query',async()=>{
    const f=fixture(),before=f.reports.query(query),changed=structuredClone(f.bots);changed[1].customField='administrator-edit';
    writeFileSync(f.botsPath,JSON.stringify(changed));
    await expect(f.reports.register(query,before.policyRevision,[before.items[0].id],before.revision)).rejects.toThrow('config_changed');
    expect(JSON.parse(readFileSync(f.botsPath,'utf8'))).toEqual(changed);
  });
  it('re-queries audit evidence and refuses a command whose failure was corrected',async()=>{
    const f=fixture(),before=f.reports.query(query);f.rows[0]={...f.rows[0],success:true};
    await expect(f.reports.register(query,before.policyRevision,[before.items[0].id],before.revision)).rejects.toThrow('report_changed');
    expect(JSON.parse(readFileSync(f.botsPath,'utf8'))).toEqual(f.bots);
  });
  it('rejects changed evidence even when another failure remains in the same command group',async()=>{
    const f=fixture([invocation(),invocation({requestId:'request-B'})]),before=f.reports.query(query);
    f.rows[0]={...f.rows[0],success:true};
    await expect(f.reports.register(query,before.policyRevision,[before.items[0].id],before.revision)).rejects.toThrow('report_changed');
    expect(JSON.parse(readFileSync(f.botsPath,'utf8'))).toEqual(f.bots);
  });
  it('rechecks persisted audit evidence after a delayed temp write and before atomic rename',async()=>{
    const f=fixture(),audit=join(f.botsPath.slice(0,f.botsPath.lastIndexOf('/')),'test-audit');
    const writer=new BytedcliBrokerAudit(audit),record={daemonBootId:'boot-A',botAppId:bot,sessionId:'session-A',turnId:'turn-A',identityTurnId:'identity-A',
      workerGeneration:1,dispatchAttempt:1,policyFingerprint:'sha256:policy',requestId:'request-A',operationId:'codebase.mr.create',catalogVersion:'2026-11-27.2',
      effect:'write' as const,accountFingerprint:'sha256:account',source:'local' as const,resources:{repo:'demo/service'},inputDigest:'sha256:input',
      timestamp:'2026-12-19T10:00:00Z',executionIdentity:'actor' as const,actorOpenId:'ou_fixture'};
    await writer.append({...record,phase:'result',resultRevision:1,outcome:'failed',success:false});
    let at=now,release:()=>void=()=>{},enter:()=>void=()=>{};
    const entered=new Promise<void>(resolve=>{enter=resolve;});
    const waits:Array<{at:number,resolve:()=>void}>=[];
    const clock={wait:(ms:number)=>new Promise<void>(resolve=>waits.push({at:at+ms,resolve})),tick:(ms:number)=>{at+=ms;for(const wait of waits)if(wait.at<=at)wait.resolve();}};
    const reports=new BytedcliFailureReports(bot,{scan:()=>queryBytedcliInvocations([audit],{botAppId:bot,limit:null}),
      policy:f.policy.read,apply:f.policy.apply,scenario:()=>({text:'持久审计记录'}),now:()=>at,
      commitEvidenceSync:(_items,commit)=>withBytedcliAuditCommitLockSync(process.env.SESSION_DATA_DIR!, () => withBytedcliAuditLocksSync([audit],commit))});
    const before=reports.query(query),write=fsp.writeFile;
    vi.spyOn(fsp,'writeFile').mockImplementation(async(...args:Parameters<typeof fsp.writeFile>)=>{
      await write(...args);
      if(String(args[0]).startsWith(f.botsPath+'.tmp.')){enter();await clock.wait(1000);}
    });
    const pending=reports.register(query,before.policyRevision,[before.items[0].id],before.revision).then(()=>({error:''}),error=>({error:error.message}));
    await Promise.race([entered,pending.then(result=>{throw new Error('registration_finished_before_temp_write:'+result.error);})]);
    release=()=>clock.tick(1000);
    await writer.append({...record,phase:'result',resultRevision:2,outcome:'completed',success:true,timestamp:new Date(now+500).toISOString()});release();
    expect(await pending).toEqual({error:'report_changed'});expect(reports.query(query).failures).toBe(0);
    expect(JSON.parse(readFileSync(f.botsPath,'utf8'))).toEqual(f.bots);
  });
  it('holds the selected audit lock through the final evidence scan and config rename',async()=>{
    const f=fixture(),audit=join(f.botsPath.slice(0,f.botsPath.lastIndexOf('/')),'locked-audit');
    const writer=new BytedcliBrokerAudit(audit),record={daemonBootId:'boot-A',botAppId:bot,sessionId:'session-A',turnId:'turn-A',identityTurnId:'identity-A',
      workerGeneration:1,dispatchAttempt:1,policyFingerprint:'sha256:policy',requestId:'request-A',operationId:'codebase.mr.create',catalogVersion:'2026-11-27.2',
      effect:'write' as const,accountFingerprint:'sha256:account',source:'local' as const,resources:{repo:'demo/service'},inputDigest:'sha256:input',
      timestamp:'2026-12-19T10:00:00Z',executionIdentity:'actor' as const,actorOpenId:'ou_fixture'};
    await writer.append({...record,phase:'result',resultRevision:1,outcome:'failed',success:false});
    let committing=false,lockedFinalScan=false,committedInsideLock=false;
    const reports=new BytedcliFailureReports(bot,{
      scan:()=>{
        const rows=queryBytedcliInvocations([audit],{botAppId:bot,limit:null});
        if(committing){
          const holder=JSON.parse(readFileSync(bytedcliAuditLockTarget(audit)+'.lock','utf8'));
          lockedFinalScan=holder.pid===process.pid;
        }
        return rows;
      },
      policy:f.policy.read,apply:f.policy.apply,scenario:()=>({text:'持久审计记录'}),now:()=>now,
      commitEvidenceSync:(_items,commit)=>withBytedcliAuditCommitLockSync(process.env.SESSION_DATA_DIR!, () => withBytedcliAuditLocksSync([audit],()=>{
        committing=true;
        try {
          commit();
          const stored=JSON.parse(readFileSync(f.botsPath,'utf8'));
          committedInsideLock=stored[0].triggerUserAuth.bytedcliOperationPolicy.rules['codebase.mr.create']==='machine';
          const holder=JSON.parse(readFileSync(bytedcliAuditLockTarget(audit)+'.lock','utf8'));
          expect(holder.pid).toBe(process.pid);
        } finally {committing=false;}
      })),
    });
    const before=reports.query(query);
    await expect(reports.register(query,before.policyRevision,[before.items[0].id],before.revision)).resolves.toMatchObject({registered:1});
    expect(lockedFinalScan).toBe(true);expect(committedInsideLock).toBe(true);
  });
  it('blocks a newly-created session root during the final commit and retries it after release',async()=>{
    const f=fixture(),dataDir=join(f.root,'data'),brokerAudit=join(f.root,'broker-audit');
    const initial=f.policy.read(),declaration={path:['libra','experiment','report'],rule:'actor' as const,effect:'read' as const,
      parameters:{flags:[{name:'--flight-id',type:'integer' as const,min:1,required:true}],positionals:[]}};
    const custom=withBytedcliRegistrySync(initial.registry,()=>parseBytedcliOperationPolicy({schema:'botmux.bytedcli-operation-policy.v2',
      cliVersion:initial.registry.cliVersion,catalogVersion:initial.registry.catalogVersion,rules:{},customCommands:[declaration]}));
    const bots=JSON.parse(readFileSync(f.botsPath,'utf8'));bots[0].triggerUserAuth.bytedcliOperationPolicy=custom;writeFileSync(f.botsPath,JSON.stringify(bots));
    const base={schema:'botmux.bytedcli-invocation.v1' as const,phase:'result' as const,botAppId:bot,sessionId:'session-A',requestId:'request-A',
      timestamp:'2026-12-19T10:00:00Z',command:['--json','--site','cn','libra','experiment','report','--flight-id','123'],executionMode:'mixed' as const,executionIdentity:'actor' as const,success:false};
    mkdirSync(bytedcliInvocationRoot(dataDir,'session-A'),{recursive:true,mode:0o700});
    appendBytedcliInvocation(bytedcliInvocationRoot(dataDir,'session-A'),base,undefined,dataDir);
    let committing=false,newRootBlocked=false,publishedDuringCommit=false;
    const reports=new BytedcliFailureReports(bot,{
      scan:()=>{
        const rows=queryBytedcliInvocations(bytedcliReportAuditRoots(dataDir,brokerAudit),{botAppId:bot,limit:null});
        if(committing&&!publishedDuringCommit){
          try {
            // Probe the genuinely held lock without spending the production
            // five-second wait budget inside this synchronous evidence scan.
            appendBytedcliInvocation(bytedcliInvocationRoot(dataDir,'session-B'),{...base,sessionId:'session-B',requestId:'request-B',executionMode:'user'},undefined,dataDir,false,{maxWaitMs:0});
            publishedDuringCommit=true;
          } catch(error) {newRootBlocked=(error as {code?:string}).code==='FILE_LOCK_TIMEOUT';}
        }
        return rows;
      },
      policy:f.policy.read,apply:f.policy.apply,scenario:()=>({text:'持久审计记录'}),now:()=>now,
      commitEvidenceSync:(items,commit)=>withBytedcliReportEvidenceCommitSync(dataDir,brokerAudit,items,()=>{
        committing=true;try{commit();}finally{committing=false;}
      }),
    });
    const before=reports.query(query);expect(before.items[0].change,JSON.stringify(before.items)).toBeDefined();
    await expect(reports.register(query,before.policyRevision,[before.items[0].id],before.revision)).resolves.toMatchObject({registered:1});
    expect(newRootBlocked).toBe(true);expect(publishedDuringCommit).toBe(false);
    appendBytedcliInvocation(bytedcliInvocationRoot(dataDir,'session-B'),{...base,sessionId:'session-B',requestId:'request-B',executionMode:'user'},undefined,dataDir);
    expect(reports.query(query).items[0]).toMatchObject({blockedReason:'mixed_mode_required',change:undefined});
    expect(f.policy.read().botPolicy?.customCommands?.[0].rule).toBe('machine');
  }, LOCK_REGISTRATION_TIMEOUT_MS);
  it('retains session, identity and result filters and uses local start dates',()=>{
    const f=fixture([invocation({startedAt:'2026-12-18T16:30Z'}),invocation({requestId:'other',sessionId:'session-B'}),
      invocation({requestId:'success',success:true,executionIdentity:'machine'})]);
    const result=f.reports.query({...query,filters:{session:'session-A',identity:'user',result:'failure'}});
    expect(result.failures).toBe(1);expect(result.items[0].invocations.map(row=>row.requestId)).toEqual(['request-A']);
    expect(f.reports.query({...query,filters:{identity:'machine',result:'success'}})).toMatchObject({failures:0,successes:1});
    expect(f.reports.query({...query,period:{kind:'custom',ranges:[{start:'2026-12-18',end:'2026-12-18'}]}}).items).toEqual([]);
  });
  it('changes only identity for an existing parameterized declaration',async()=>{
    const f=fixture([invocation({operationId:undefined,command:['--json','--site','cn','libra','experiment','report','--flight-id','123'],effect:'read'})]);
    const initial=f.policy.read(),declaration={path:['libra','experiment','report'],rule:'actor',effect:'read',parameters:{flags:[{name:'--flight-id',type:'integer',min:1,required:true}],positionals:[]}};
    const policy=withBytedcliRegistrySync(initial.registry,()=>parseBytedcliOperationPolicy({schema:'botmux.bytedcli-operation-policy.v2',cliVersion:initial.registry.cliVersion,
      catalogVersion:initial.registry.catalogVersion,rules:{},customCommands:[declaration]}));
    const bots=JSON.parse(readFileSync(f.botsPath,'utf8'));bots[0].triggerUserAuth.bytedcliOperationPolicy=policy;writeFileSync(f.botsPath,JSON.stringify(bots));
    const before=f.reports.query(query);expect(before.items[0]).toMatchObject({change:expect.anything()});
    await f.reports.register(query,before.policyRevision,[before.items[0].id],before.revision);const current=f.policy.read();
    expect(current.botPolicy?.customCommands?.[0].parameters).toEqual(policy!.customCommands![0].parameters);
    withBytedcliRegistrySync(current.registry,()=>expect(resolveBytedcliCustomCommandRule(['--json','--site','cn','libra','experiment','report','--flight-id','456'],current.globalPolicy,current.botPolicy).identity).toBe('machine'));
  });
  it('tolerates a corrupt turn payload so one bad event degrades only its scenario',()=>{
    const root=mkdtempSync(join(tmpdir(),'fr-corrupt-'));roots.push(root);
    const dataDir=join(root,'data');mkdirSync(dataDir,{recursive:true,mode:0o700});
    const sessionId='session-corrupt',turnId='turn-corrupt';
    const sdir=sessionStoreSqliteDir(bot,dataDir);mkdirSync(sdir,{recursive:true,mode:0o700});
    const sdb=openDatabaseSyncOrThrow(join(sdir,'sessions.db'));
    sdb.exec('CREATE TABLE sessions (session_id TEXT PRIMARY KEY, status TEXT NOT NULL, row TEXT NOT NULL)');
    sdb.prepare('INSERT INTO sessions (session_id,status,row) VALUES (?,?,?)')
      .run(sessionId,'active',JSON.stringify({sessionId,larkAppId:bot,title:'损坏事件会话',chatId:'oc_x',scope:'thread'}));
    sdb.close();
    const tdir=join(dataDir,'session-turns');mkdirSync(tdir,{recursive:true,mode:0o700});
    const tdb=openDatabaseSyncOrThrow(join(tdir,'turns.sqlite'));
    tdb.exec('CREATE TABLE events (seq INTEGER PRIMARY KEY, session_id TEXT, turn_id TEXT, event_key TEXT, payload TEXT)');
    tdb.prepare('INSERT INTO events (seq,session_id,turn_id,event_key,payload) VALUES (?,?,?,?,?)')
      .run(1,sessionId,turnId,'input:bad','{not-json');
    tdb.prepare('INSERT INTO events (seq,session_id,turn_id,event_key,payload) VALUES (?,?,?,?,?)')
      .run(2,sessionId,turnId,'input:ok',JSON.stringify({inbound:{text:'正常输入',via:'lark',messageId:'om_1'}}));
    tdb.close();
    const row={sessionId,turnId} as BytedcliInvocationView;
    const scenario=readBytedcliReportScenario(dataDir,bot,row);
    expect(scenario.text).toContain('正常输入');
    // A store that cannot be read degrades to the placeholder instead of throwing (no 503).
    const brokenDir=join(root,'broken');mkdirSync(join(brokenDir,'session-turns'),{recursive:true,mode:0o700});
    const bdb=openDatabaseSyncOrThrow(join(brokenDir,'session-turns','turns.sqlite'));
    bdb.exec('CREATE TABLE other (x INTEGER)');bdb.close();
    const fallback=readBytedcliReportScenario(brokenDir,bot,row);
    expect(fallback.text).toContain('信息不足');
  });
});
