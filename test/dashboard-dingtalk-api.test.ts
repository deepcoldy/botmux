import { createServer, type Server, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { DingtalkDashboard } from '../src/dashboard/dingtalk/index.js';
import { DingtalkDashboardError } from '../src/dashboard/dingtalk/config.js';
import { dingtalkConfigId } from '../src/im/dingtalk/config/discovery.js';
import { writeDingtalkRuntime } from '../src/im/dingtalk/config/runtime.js';
import { dingtalkRestartSettingsFingerprint } from '../src/im/dingtalk/contract/runtime-config.js';
import { join } from 'node:path';
import { loopbackFetch } from '../src/core/loopback-fetch.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';
import { deferred, flushDingtalk } from './helpers/dingtalk.js';
import type { DingtalkLifecycleOutcome } from '../src/dashboard/dingtalk/lifecycle-cli.js';

async function body(req:IncomingMessage):Promise<unknown>{
  const chunks:Buffer[]=[];let size=0;
  for await(const raw of req){
    const chunk=Buffer.from(raw);size+=chunk.length;
    if(size>64*1024)throw new DingtalkDashboardError(413,'dingtalk_body_too_large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}');
}
describe('DingTalk HTTP authorization and response surface',()=>{
  let server:Server|undefined;
  let fixture:Awaited<ReturnType<typeof dingtalkRuntimeFixture>>|undefined;
  let finish:(value:DingtalkLifecycleOutcome)=>void=()=>{};
  afterEach(async()=>{
    finish({ok:true,message:'cleanup'});await flushDingtalk();
    if(server){server.closeAllConnections();await new Promise<void>(done=>server!.close(()=>done()));}
    fixture?.cleanup();server=undefined;fixture=undefined;
  });
  async function start(running=false){
    fixture=await dingtalkRuntimeFixture();
    if(running)writeDingtalkRuntime(join(fixture.botRoot,'runtime.json'),{
      version:1,configId:dingtalkConfigId(fixture.file),pid:500,processStart:'gateway-birth',pidNamespace:'ns',
      supervised:true,phase:'connected',updatedAt:new Date().toISOString(),
      settingsFingerprint:dingtalkRestartSettingsFingerprint(fixture.config),
    },fixture.root);
    let sandbox=false,starts=0;
    const lifetime=deferred<DingtalkLifecycleOutcome>();finish=lifetime.resolve;
    const dashboard=new DingtalkDashboard({root:fixture.root,
      sandbox:()=>({inSandbox:sandbox,hostProcessesHidden:sandbox}),fleet:()=>null,
      ...(running?{runtime:{readIdentity:()=> 'gateway-birth',readPidNamespace:()=> 'ns',
        readCommandLine:()=> 'bun cli.js dingtalk --config fixture',pidExists:()=>true}}:{}),
      runLifecycle:()=>{starts++;return lifetime.promise;}});
    server=createServer(async(req,res)=>{
      await dashboard.handleConnectionsApi(req,res,new URL(req.url!,'http://fixture'),{
        hostAdmin:req.headers['x-fixture-admin']==='yes',csrfValid:req.headers['x-fixture-csrf']==='yes',
        readBody:()=>body(req),
      });
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const origin=`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    const request=async(path:string,method='GET',payload?:unknown,admin=true,csrf=true)=>{
      const response=await loopbackFetch(origin+path,{
        method,headers:{...(admin?{'x-fixture-admin':'yes'}:{}),...(csrf?{'x-fixture-csrf':'yes'}:{})},
        ...(payload===undefined?{}:{body:typeof payload==='string'?payload:JSON.stringify(payload)}),
        signal:AbortSignal.timeout(3000),
      });
      return {status:response.status,cache:response.headers.get('cache-control'),body:await response.json() as any};
    };
    return {request,id:dingtalkConfigId(fixture.file),sandbox:()=>{sandbox=true;},starts:()=>starts};
  }
  it('rejects every anonymous route without invoking lifecycle and always sends no-store',async()=>{
    const h=await start();
    for(const [route,method] of [['connections','GET'],[`connections/${h.id}/config`,'GET'],
      [`connections/${h.id}/config`,'PATCH'],[`connections/${h.id}/logs`,'GET'],
      ...['start','stop','restart'].map(op=>[`connections/${h.id}/${op}`,'POST'])]){
      const r=await h.request(`/api/dingtalk/${route}`,method,undefined,false);
      expect(r).toMatchObject({status:403,cache:'no-store',body:{error:'dingtalk_host_admin_required'}});
    }
    expect(h.starts()).toBe(0);
  });
  it('enforces real passed CSRF and sandbox state before reads or mutation work',async()=>{
    const h=await start();
    for(const [route,method] of [['config','PATCH'],['start','POST']]){
      expect(await h.request(`/api/dingtalk/connections/${h.id}/${route}`,method,{},true,false))
        .toMatchObject({status:403,cache:'no-store',body:{error:'control_csrf_invalid'}});
    }
    h.sandbox();
    expect(await h.request(`/api/dingtalk/connections/${h.id}/start`,'POST')).toMatchObject({
      status:409,cache:'no-store',body:{error:'dingtalk_host_required'},
    });
    const view=await h.request(`/api/dingtalk/connections/${h.id}/config`);
    expect(await h.request(`/api/dingtalk/connections/${h.id}/config`,'PATCH',{
      revision:view.body.revision,displayName:'must-not-save',
    })).toMatchObject({status:409,cache:'no-store',body:{error:'dingtalk_host_required'}});
    expect((await h.request(`/api/dingtalk/connections/${h.id}/config`)).body.displayName).toBe(view.body.displayName);
    expect(h.starts()).toBe(0);
  });
  it('returns the observed restart debt after a core edit followed by a hot-only edit',async()=>{
    const h=await start(true),path=`/api/dingtalk/connections/${h.id}/config`;
    const before=await h.request(path);
    const core=await h.request(path,'PATCH',{revision:before.body.revision,model:'changed'});
    expect(core).toMatchObject({status:200,body:{restartFieldsChanged:true,restartState:'required'}});
    const hot=await h.request(path,'PATCH',{revision:core.body.revision,displayName:'Hot rename'});
    expect(hot).toMatchObject({status:200,body:{restartFieldsChanged:false,restartState:'required'}});
  });
  it('returns no-store for successful reads, admission, conflicts, bad bodies and missing routes',async()=>{
    const h=await start(),path=`/api/dingtalk/connections/${h.id}`;
    const view=await h.request(path+'/config');
    expect(view).toMatchObject({status:200,cache:'no-store'});
    expect(view.body).not.toHaveProperty('secretFile');expect(view.body).not.toHaveProperty('secretEnv');
    const patched=await h.request(path+'/config','PATCH',{revision:view.body.revision,displayName:'Renamed'});
    expect(patched).toMatchObject({status:200,cache:'no-store',body:{displayName:'Renamed',restartFieldsChanged:false,restartState:'none'}});
    expect(await h.request(path+'/config','PATCH',{revision:view.body.revision,displayName:'Stale'}))
      .toMatchObject({status:409,cache:'no-store',body:{error:'dingtalk_configuration_changed'}});
    expect(await h.request(path+'/config','PATCH','{broken'))
      .toMatchObject({status:400,cache:'no-store',body:{error:'dingtalk_invalid_json'}});
    const poll=await h.request(path+'/config');
    expect(await h.request(path+'/config','PATCH',`{"revision":"${poll.body.revision}","__proto__":{}}`))
      .toMatchObject({status:400,cache:'no-store',body:{error:'dingtalk_invalid_configuration'}});
    expect(await h.request(path+'/missing')).toMatchObject({status:404,cache:'no-store'});
    expect(await h.request(path+'/logs')).toMatchObject({status:200,cache:'no-store',body:{streams:{out:{status:'missing'},err:{status:'missing'}}}});
    expect(await h.request(path+'/start','POST')).toMatchObject({status:202,cache:'no-store',body:{connection:{operation:{state:'running'}}}});
    expect(await h.request(path+'/start','POST')).toMatchObject({status:409,cache:'no-store',body:{error:'dingtalk_operation_in_progress'}});
    expect(h.starts()).toBe(1);
  });
});
