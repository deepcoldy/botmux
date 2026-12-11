import {afterEach,it,expect,vi} from 'vitest';import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import * as atomic from '../src/utils/atomic-write.js';
import {InternalTaskCapacity} from '../src/services/internal-task-capacity.js';
import {InternalTaskRuntimeStore} from '../src/core/internal-task-runtime-store.js';
const dirs:string[]=[];afterEach(()=>{vi.restoreAllMocks();for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
it('unchanged capacity transactions neither fsync nor repeatedly deserialize the same parent for every child',()=>{
 const dir=mkdtempSync(join(tmpdir(),'capacity-perf-'));dirs.push(dir);
 const runtime=new InternalTaskRuntimeStore(dir,'main'),capacity=new InternalTaskCapacity(dir,'host');
 runtime.transition({kind:'plan',parentTaskId:'p',planRevision:1,eventId:'plan',tasks:Array.from({length:50},(_,i)=>({taskId:`t${i}`,operationId:`op${i}`,dependencies:[],producerId:'worker',inputDigest:'i',contractDigest:'c'}))});
 capacity.syncParent('main','p',runtime);
 const write=vi.spyOn(atomic,'atomicWriteFileSync'),snapshot=vi.spyOn(InternalTaskRuntimeStore.prototype,'snapshot'),facts=vi.spyOn(InternalTaskRuntimeStore.prototype,'executionFacts');
 expect(capacity.loads().get('worker')).toBe(50);
 expect.soft(write).not.toHaveBeenCalled();expect.soft(snapshot).toHaveBeenCalledTimes(1);expect(facts).toHaveBeenCalledTimes(1);
});
