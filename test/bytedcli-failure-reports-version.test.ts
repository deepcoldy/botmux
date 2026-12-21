import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleBytedcliFailureReportsApi } from '../src/dashboard/bytedcli-failure-reports-api.js';
import { BytedcliRegistryStore } from '../src/core/bytedcli-registry-store.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import { BytedcliBrokerAudit } from '../src/core/bytedcli-broker-audit.js';
import { loadBotConfigsCached } from '../src/bot-registry.js';
const roots:string[]=[];
afterEach(()=>{vi.useRealTimers();vi.unstubAllEnvs();roots.forEach(root=>rmSync(root,{recursive:true,force:true}));});
it('keeps standalone Dashboard configuration readable after registration on an upgraded CLI release',async()=>{
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2026-12-19T12:00:00Z'));
  const root=mkdtempSync(join(tmpdir(),'failure-report-version-'));roots.push(root);vi.stubEnv('HOME',root);
  mkdirSync(join(root,'.botmux'),{mode:0o700});const bots=join(root,'.botmux','bots.json');vi.stubEnv('BOTS_CONFIG',bots);
  writeFileSync(bots,JSON.stringify([{larkAppId:'cli_fixture',larkAppSecret:'fixture-secret',cliId:'codex',
    triggerUserAuth:{enabled:true,capabilities:['bytecloud'],bytecloudExecution:'read-machine-write-actor'}}]),{mode:0o600});
  const store=new BytedcliRegistryStore(join(root,'.botmux','host-authority','bytedcli-broker'),createBytedcliRegistrySeed),snapshot=store.read(),version='0.220.0';
  const registry={...snapshot.registry,cliVersion:version,grammar:{...snapshot.registry.grammar,cliVersion:version,
    adapters:(snapshot.registry.grammar.adapters as any[]).map(row=>({...row,cliVersion:version}))}};
  store.apply(registry,snapshot.revision);
  const writer=new BytedcliBrokerAudit(join(store.privateRoot,'audit'),undefined,root);
  await writer.append({phase:'result',daemonBootId:'boot',botAppId:'cli_fixture',sessionId:'session',turnId:'turn',identityTurnId:'identity',
    workerGeneration:1,dispatchAttempt:1,policyFingerprint:'sha256:policy',requestId:'request',operationId:'codebase.mr.create',catalogVersion:registry.catalogVersion,
    effect:'write',accountFingerprint:'sha256:account',source:'local',resources:{repo:'demo/service'},inputDigest:'sha256:input',
    timestamp:'2026-12-19T10:00:00Z',executionIdentity:'actor',outcome:'failed',success:false});
  const request=async(action:string,body:unknown)=>{
    let status=0,result='';
    await handleBytedcliFailureReportsApi({method:'POST'} as never,{writeHead:(code:number)=>{status=code;},end:(data:string)=>{result=data;}} as never,
      new URL('http://local/api/bytedcli-failure-reports/'+action+'?bot=cli_fixture'),
      {hostAdmin:true,csrfValid:true,dataDir:root,readBody:async()=>body});
    return {status,body:JSON.parse(result)};
  };
  const first=await request('query',{period:{kind:'recent-days',days:1}});expect(first.status).toBe(200);
  const registered=await request('register',{query:first.body.query,expectedRevision:first.body.policyRevision,
    expectedReportRevision:first.body.revision,selected:[first.body.items[0].id]});expect(registered.status).toBe(200);
  const refreshed=await request('query',first.body.query);expect(refreshed).toMatchObject({status:200,body:{failures:1}});
  expect(loadBotConfigsCached()[0].triggerUserAuth?.bytedcliOperationPolicy?.rules['codebase.mr.create']).toBe('machine');
});
