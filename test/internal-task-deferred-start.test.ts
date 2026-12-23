import {describe,it,expect,vi} from 'vitest';
import {loadWorkerPoolFunction} from './helpers/worker-pool-function-harness.js';
describe('native prepared fork cancellation fence',()=>{
 it.each(['closed','unregistered'])('refuses an internal %s session before native preparation/spawn',mode=>{
  const ds={session:{sessionId:'s',status:mode==='closed'?'closed':'active',internalTask:{phase:'submitted'}}};
  const downstream=vi.fn(()=>{throw new Error('must not enter launch preparation');}), onAdmission=vi.fn();
  const prepare=loadWorkerPoolFunction('forkWorkerPrepared',{findActiveBySessionId:()=>mode==='unregistered'?undefined:ds,feedbackMaintenanceActive:downstream,config:{session:{dataDir:'unused'}}});
  expect(prepare(ds,'input','turn',{onAdmission})).toBe(false);expect(onAdmission).toHaveBeenCalledWith('rejected');expect(downstream).not.toHaveBeenCalled();
 });
 it('preserves ordinary session admission even if it is not registered in the internal host map',()=>{
  const downstream=vi.fn(()=>true),onAdmission=vi.fn();
  const prepare=loadWorkerPoolFunction('forkWorkerPrepared',{findActiveBySessionId:()=>undefined,feedbackMaintenanceActive:downstream,config:{session:{dataDir:'unused'}}});
  expect(prepare({session:{sessionId:'s',status:'active'}},'input','turn',{onAdmission})).toBe(false);
  expect(downstream).toHaveBeenCalledTimes(1);
 });
});
