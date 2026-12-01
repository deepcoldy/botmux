import { describe, expect, it } from 'vitest';
import { dingtalkConfigId } from '../src/im/dingtalk/config/discovery.js';
import { readDingtalkDesiredStates, setDingtalkDesiredState } from '../src/im/dingtalk/config/fleet-desired-state.js';
import { runDingtalkLifecycle, type DingtalkLifecycleDeps } from '../src/cli/dingtalk/lifecycle.js';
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
});
