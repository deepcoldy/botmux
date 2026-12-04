import { describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dingtalkConfigId } from '../src/im/dingtalk/config/discovery.js';
import { readDingtalkDesiredStates, setDingtalkDesiredState } from '../src/im/dingtalk/config/fleet-desired-state.js';
import { runDingtalkLifecycle, type DingtalkLifecycleDeps } from '../src/cli/dingtalk/lifecycle.js';
import { FleetSupervisor } from '../src/core/fleet-supervisor.js';
import { resolveDingtalkFleetMembers } from '../src/core/fleet-dingtalk-members.js';
import type { FleetCommandResult } from '../src/core/fleet-command-queue.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';

function deps() {
  let now=0,locked=false;
  const ops:string[]=[], results=new Map<string,FleetCommandResult>();
  const value:DingtalkLifecycleDeps={
    withLock:async fn=>{locked=true;try{return await fn();}finally{locked=false;}},
    submit:(op,name)=>{
      expect(locked).toBe(true);ops.push(op);const id=String(ops.length);
      results.set(id,{id,op,name,ok:true,state:op==='start-member'?'started':'stopped',at:new Date().toISOString()});
      return {ok:true,id,name,supervisor:{pid:4321,processStart:'fake'}};
    },
    result:id=>{expect(locked).toBe(false);return results.get(id);},
    withdraw:()=>true, alive:()=>true,reconcile:()=>true,
    now:()=>now,sleep:async ms=>{now+=ms;},
  };
  return {value,ops,results};
}
describe('DingTalk fleet lifecycle commands',()=>{
  it('records operator intent before submission and waits without the fleet mutation lock',async()=>{
    const f=await dingtalkRuntimeFixture(),d=deps();
    try {
      const id=dingtalkConfigId(f.file),submit=d.value.submit;
      d.value.submit=(op,name)=>{expect(readDingtalkDesiredStates(f.root)[id].desired).toBe('running');return submit(op,name);};
      expect((await runDingtalkLifecycle({op:'start',target:id,root:f.root},d.value)).ok).toBe(true);
      expect(d.ops).toEqual(['start-member']);
    } finally{f.cleanup();}
  });
  it('restart of a stopped connection only starts, while a running one stops then starts',async()=>{
    const f=await dingtalkRuntimeFixture(),d=deps(),id=dingtalkConfigId(f.file);
    try {
      expect((await runDingtalkLifecycle({op:'restart',target:id,root:f.root},d.value)).ok).toBe(true);
      expect(d.ops).toEqual(['start-member']);d.ops.length=0;
      await setDingtalkDesiredState(id,'running',f.root);
      expect((await runDingtalkLifecycle({op:'restart',target:id,root:f.root},d.value)).ok).toBe(true);
      expect(d.ops).toEqual(['stop-member','start-member']);
    } finally{f.cleanup();}
  });
  it('retains a stopped desired state even if the fleet is unavailable',async()=>{
    const f=await dingtalkRuntimeFixture(),d=deps(),id=dingtalkConfigId(f.file);
    try {
      d.value.submit=(_op,name)=>({ok:false,name,reason:'fleet_down',message:'offline'});
      expect((await runDingtalkLifecycle({op:'stop',target:id,root:f.root},d.value)).ok).toBe(true);
      expect(readDingtalkDesiredStates(f.root)[id].desired).toBe('stopped');
    } finally{f.cleanup();}
  });
  it('running restart does not refresh intent before stop-member and succeeds under live FleetSupervisor',async()=>{
    const f=await dingtalkRuntimeFixture(),id=dingtalkConfigId(f.file);
    const dist=join(f.directory,'dist');
    mkdirSync(dist,{recursive:true});
    writeFileSync(join(dist,'cli.js'),"process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000);");
    const results=new Map<string,FleetCommandResult>();
    const pending:Promise<void>[]=[];
    let sup:FleetSupervisor|undefined;
    try {
      await setDingtalkDesiredState(id,'running',f.root);
      const beforeUpdatedAt=readDingtalkDesiredStates(f.root)[id].updatedAt;
      const recordedMs=Date.parse(beforeUpdatedAt);
      const resolveGroup=()=>resolveDingtalkFleetMembers({distDir:dist,baseEnv:process.env,root:f.root});
      sup=new FleetSupervisor({
        statePath:join(f.directory,'fleet.json'),
        distDir:dist,
        daemonEnv:{},
        cwd:f.directory,
        log:()=>{},
        resolveGroup:group=>group==='dingtalk'?resolveGroup():{members:[],indeterminate:[]},
        onMemberCommandResult:result=>{results.set(result.id,result);},
      });
      const initial=resolveGroup().members;
      expect(initial).toHaveLength(1);
      sup.start(initial);
      const floorMs=Math.max(recordedMs,Date.now());
      while (Date.now()<=floorMs) await new Promise(done=>setTimeout(done,2));
      const enqueueIso=new Date(Date.now()).toISOString();
      const ops:string[]=[];
      let seq=0;
      const liveDeps:DingtalkLifecycleDeps={
        withLock:async fn=>fn(),
        submit:(op,name)=>{
          ops.push(op);
          expect(readDingtalkDesiredStates(f.root)[id].updatedAt).toBe(beforeUpdatedAt);
          const cmdId=`restart-${++seq}`;
          // Even if the submit timestamp falls on the same millisecond as Date.now(),
          // stop-member must not be refused as superseded by its own restart call.
          pending.push(sup!.drainCommands([{id:cmdId,op,name,appId:'',botIndex:-1,at:enqueueIso}]));
          return {ok:true,id:cmdId,name,supervisor:{pid:process.pid,processStart:'self'}};
        },
        result:cmdId=>results.get(cmdId),
        withdraw:()=>true,
        alive:()=>true,
        reconcile:()=>true,
        now:Date.now,
        sleep:ms=>new Promise(done=>setTimeout(done,Math.min(ms,10))),
      };
      const outcome=await runDingtalkLifecycle({op:'restart',target:id,root:f.root},liveDeps);
      await Promise.all(pending);
      expect(outcome.ok).toBe(true);
      expect(ops).toEqual(['stop-member','start-member']);
      expect(results.get('restart-1')).toMatchObject({ok:true,state:'stopped'});
      expect(results.get('restart-2')).toMatchObject({ok:true,state:'started'});
    } finally {
      await sup?.stopAll();
      f.cleanup();
    }
  });
});
