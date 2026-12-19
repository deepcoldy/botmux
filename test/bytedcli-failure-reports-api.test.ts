import { describe, it, expect } from 'vitest';
import { handleBytedcliFailureReportsApi as handle } from '../src/dashboard/bytedcli-failure-reports-api.js';
const report={botAppId:'cli_fixture',policyRevision:'revision-A',items:[],failures:0,unknown:0,successes:0};
async function request(path='query',body:unknown={period:{kind:'recent-days',days:1}},permissions={hostAdmin:true,csrfValid:true},removed=false){
  let status=0,output='',reads=0,writes=0,checks=0;
  const reports={query:()=>{reads++;return report;},register:async()=>{writes++;return {registered:1,report};}};
  await handle({method:'POST'} as never,{writeHead:(code:number)=>{status=code;},end:(data:string)=>{output=data;}} as never,
    new URL('http://local/api/bytedcli-failure-reports/'+path+'?bot=cli_fixture'),{
      ...permissions,dataDir:'/tmp',reports,readBody:async()=>body,
      validateBot:()=>{if(removed&&++checks>1)throw new Error('invalid_report_bot');},
    } as never);
  return {status,body:JSON.parse(output),reads,writes};
}
describe('failure report administration API',()=>{
  it('queries without enabling a schedule or selecting an approval owner',async()=>{
    expect(await request()).toMatchObject({status:200,body:report,reads:1,writes:0});
  });
  it('registers selected command IDs through one administrator write',async()=>{
    expect(await request('register',{query:{period:{kind:'recent-days',days:1}},expectedRevision:'revision-A',selected:['item-A']}))
      .toMatchObject({status:200,body:{registered:1},writes:1});
  });
  it('does not read or write a report for a non-administrator or an invalid CSRF token',async()=>{
    for(const permissions of [{hostAdmin:false,csrfValid:true},{hostAdmin:true,csrfValid:false}])
      expect(await request('register',{},permissions)).toMatchObject({status:403,reads:0,writes:0});
  });
  it('refuses arbitrary policy payloads and a bot removed while reading the request',async()=>{
    expect(await request('register',{query:{},expectedRevision:'revision-A',selected:['item-A'],rules:{other:'machine'}})).toMatchObject({status:400,writes:0});
    expect(await request('query',{},undefined,true)).toMatchObject({status:400,reads:0,writes:0});
  });
});
