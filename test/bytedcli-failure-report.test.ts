import { describe, it, expect } from 'vitest';
import { failureReportCommandCandidate, buildBytedcliFailureReport, type FailureReportPolicySnapshot } from '../src/core/bytedcli-failure-report.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import type { BytedcliInvocationView } from '../src/core/bytedcli-invocation-audit.js';
import { resolveReportRanges } from '../src/core/bytedcli-report-period.js';
import { handleBytedcliDailyCardAction } from '../src/im/lark/bytedcli-daily-card-handler.js';
const bot='cli_fixture';
const snapshot=():FailureReportPolicySnapshot=>({registry:createBytedcliRegistrySeed(),revision:'policy-A',mixed:true});
const row=(extra:Partial<BytedcliInvocationView>={}):BytedcliInvocationView=>({schema:'botmux.bytedcli-invocation.v1',phase:'result',botAppId:bot,
  requestId:'request-A',sessionId:'session-A',timestamp:'2026-12-19T10:00:00Z',executionMode:'mixed',executionIdentity:'none',success:false,
  command:['--json','--site','cn','codebase','mr','create','--repo','demo/service','--title','release'],operationId:'codebase.mr.create',effect:'write',...extra});
describe('failure report query and administrator registration',()=>{
  it('allows administrator registration of a declared command after a failed user-identity call',()=>{
    expect(failureReportCommandCandidate(row({executionIdentity:'actor'}),bot,snapshot()).change).toEqual({operationId:'codebase.mr.create'});
  });
  it('queries today and merges overlapping date ranges',()=>{
    expect(resolveReportRanges({kind:'custom',ranges:[{start:'2026-12-18',end:'2026-12-19'},{start:'2026-12-19',end:'2026-12-19'}]},'2026-12-19'))
      .toEqual([{start:'2026-12-18',end:'2026-12-19'}]);
  });
  it('requires both a mixed Bot policy and a mixed invocation mode',()=>{
    for(const candidate of [failureReportCommandCandidate(row(),bot,{...snapshot(),mixed:false}),failureReportCommandCandidate(row({executionMode:'user'}),bot,snapshot())]){
      expect(candidate.blockedReason).toBe('mixed_mode_required');expect(candidate.change).toBeUndefined();
    }
  });
  it('refuses successful calls and calls with an unknown write outcome',()=>{
    for(const value of [row({success:true}),row({success:false,outcome:'write_outcome_unknown'})]){
      const candidate=failureReportCommandCandidate(value,bot,snapshot());expect(candidate.blockedReason).toBe('confirmed_failure_required');expect(candidate.change).toBeUndefined();
    }
  });
  it('refuses missing declarations rather than inferring an effect from the command text',()=>{
    const candidate=failureReportCommandCandidate(row({operationId:'unknown.'+'a'.repeat(64),command:['--site','cn','example','item','get']}),bot,snapshot());
    expect(candidate.blockedReason).toBe('declaration_required');expect(candidate.change).toBeUndefined();
  });
  it('keeps one invocation per request and summarizes failure calls by command',()=>{
    const a=row(),b=row({requestId:'request-B',sessionId:'session-B'});
    const report=buildBytedcliFailureReport({botAppId:bot,query:{ranges:[{start:'2026-12-19',end:'2026-12-19'}],timezone:'Asia/Shanghai',filters:{result:'failure'}},snapshot:snapshot(),rows:[a,a,b,row({requestId:'ok',success:true})],
      now:Date.parse('2026-12-19T12:00:00Z'),scenario:()=>({text:'发布需求'})});
    expect(report.failures).toBe(2);expect(report.items).toHaveLength(1);expect(report.items[0]).toMatchObject({count:2,sessions:2});
    expect(report.items[0].invocations.map(v=>v.requestId)).toEqual(['request-A','request-B']);
  });
  it('refuses a historical owner-approval card without invoking its writer',async()=>{
    let writes=0;
    const result=await handleBytedcliDailyCardAction({action:{value:{action:'bytedcli_daily_apply'}},operator:{open_id:'ou_fixture'}} as never,
      {submit:async()=>{writes++;return {approval:{state:'applied'},card:{}};}} as never);
    expect(writes).toBe(0);expect(result).toMatchObject({toast:{type:'warning'}});expect(result).not.toHaveProperty('card');
  });
});
