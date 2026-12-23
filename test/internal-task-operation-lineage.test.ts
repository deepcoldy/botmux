import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,it,expect} from 'vitest';
import {InternalTaskControl,type InternalTaskSpec} from '../src/core/internal-task-control.js';
import {InternalTaskRuntimeStore} from '../src/core/internal-task-runtime-store.js';
import {InternalAgentRegistry} from '../src/services/internal-agent-registry.js';
const dirs:string[]=[];afterEach(()=>dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true})));
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'operation-lineage-'));dirs.push(dir);
 const registry=new InternalAgentRegistry([{appId:'worker',name:'worker',hostId:'local',enabled:true,domains:[],responsibilities:'analysis',models:[],tools:[],skills:[],taskTypes:['analysis'],inputContract:'json',outputContract:'json',originalUserAuth:true}],{hostId:'local',isLocalApp:()=>true});
 registry.observe('worker',{observedAt:Date.now(),expiresAt:Date.now()+60_000,online:true,running:0,capacity:1});
 const runtime=new InternalTaskRuntimeStore(dir,'main'),control=new InternalTaskControl(dir,'main',registry,runtime);
 const caller={appId:'main',sessionId:'session',turnId:'turn',userOpenId:'human',chatId:'chat',rootId:'root',messageId:'message'};
 const spec:InternalTaskSpec={taskId:'operation',dependencies:[],operationKey:'resource:stable-business-id',requirement:{domains:[],tools:[],skills:[],taskType:'analysis',originalUserAuth:false},instruction:'process resource',input:'A',acceptance:['evidence']};
 const first=control.execute(caller,{action:'plan',revision:1,tasks:[spec]}) as {parentTaskId:string};
 return{dir,registry,runtime,control,caller,spec,...first};
}
it.each(['active','confirmed','unknown'] as const)('cannot replace the operation key of an %s task to bypass its execution lineage',state=>{
 const f=fixture();if(state!=='active')f.runtime.transition({kind:'result',parentTaskId:f.parentTaskId,planRevision:1,eventId:'result',taskId:'operation',attempt:1,result:{sideEffect:state,evidence:['original receipt'],output:'A'}});
 const before=f.runtime.snapshot(f.parentTaskId);
 expect(()=>f.control.execute(f.caller,{action:'plan',parentTaskId:f.parentTaskId,revision:2,tasks:[{...f.spec,operationKey:'resource:replacement-key',input:'B'}]})).toThrow('internal_operation_identity_changed');
 expect(f.runtime.snapshot(f.parentTaskId)).toEqual(before);
});
it('removing the task and restarting does not erase its original business operation binding',()=>{
 const f=fixture();f.control.execute(f.caller,{action:'plan',parentTaskId:f.parentTaskId,revision:2,tasks:[{...f.spec,taskId:'independent',operationKey:'other-resource'}]});
 const restored=new InternalTaskControl(f.dir,'main',f.registry,new InternalTaskRuntimeStore(f.dir,'main'));
 expect(()=>restored.execute(f.caller,{action:'plan',parentTaskId:f.parentTaskId,revision:3,tasks:[{...f.spec,operationKey:'replacement-key'}]})).toThrow('internal_operation_identity_changed');
});
it('new independent operations and changed inputs retain their normal plan semantics',()=>{
 const f=fixture();const result=f.control.execute(f.caller,{action:'plan',parentTaskId:f.parentTaskId,revision:2,tasks:[{...f.spec,input:'B'},{...f.spec,taskId:'independent',operationKey:'other-resource'}]}) as any;
 expect(result.state.planRevision).toBe(2);expect(result.state.tasks.independent.operationId).not.toBe(result.state.tasks.operation.operationId);
});
