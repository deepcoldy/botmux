import { describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { INTERNAL_TASK_AUTHORITY_SCHEMA } from '../src/services/internal-task-authority.js';
const origin={turnId:'om_offer',dispatchAttempt:1,caller:{senderType:'bot'}};
function fixture(){
 const scope:any={lastInitConfig:{sessionId:'worker-session',larkAppId:'cli_worker',internalTaskExecution:true},
  activeTurnAuthority:{identity:()=>origin},workerSessionEventScope:undefined,currentBotmuxTurnId:'om_offer',
  localProtectedMcpContainmentActiveCapabilityIds:[],currentBotmuxLinkRefMode:undefined,currentInternalTaskAuthority:undefined,
  INTERNAL_TASK_AUTHORITY_SCHEMA,parseDaemonIpcPort:()=>1234,
  resolveCurrentInternalTaskAuthority:vi.fn(async()=>({schema:'botmux.current-internal-task-authority.v1',status:'internal',sessionId:'worker-session',larkAppId:'cli_worker',turnId:'om_offer',workerGeneration:3,authority:{schema:INTERNAL_TASK_AUTHORITY_SCHEMA,status:'blocked',reason:'not_issued'}})),
 };
 scope.workerHasInternalTaskExecution=loadWorkerFunction('workerHasInternalTaskExecution',scope);
 scope.currentGatewayTrustedTurnIdentity=loadWorkerFunction('currentGatewayTrustedTurnIdentity',scope);
 const refresh=loadWorkerFunction<()=>Promise<any>>('refreshGatewayInternalTaskIdentity',scope);
 return{scope,refresh};
}
describe('real worker internal authority provider',()=>{
 it('ordinary workers make no additional identity request and retain their caller',async()=>{
  const {scope,refresh}=fixture();scope.lastInitConfig.internalTaskExecution=undefined;
  expect(await refresh()).toMatchObject(origin);expect(scope.resolveCurrentInternalTaskAuthority).not.toHaveBeenCalled();
 });
 it('reserved parent wake turn forces a host proof lookup even with ordinary init',async()=>{
  const {scope,refresh}=fixture();scope.lastInitConfig.internalTaskExecution=undefined;
  scope.activeTurnAuthority={identity:()=>({...origin,turnId:'trg_runas_internal_parent'})};
  scope.resolveCurrentInternalTaskAuthority.mockImplementation(async()=>({status:'ordinary',turnId:'trg_runas_internal_parent'}));
  await expect(refresh()).rejects.toThrow('internal_task_authority_unverified');
  expect(scope.resolveCurrentInternalTaskAuthority).toHaveBeenCalledTimes(1);
 });
 it('internal workers start denied and refresh on every request without inventing an original user',async()=>{
  const {scope,refresh}=fixture();expect(scope.currentGatewayTrustedTurnIdentity()).toMatchObject({internalTask:true,internalAuthority:{status:'blocked',reason:'not_issued'}});
  expect(await refresh()).toMatchObject({internalTask:true,internalAuthority:{status:'blocked',reason:'not_issued'},internalExecution:{workerGeneration:3}});
  await refresh();expect(scope.resolveCurrentInternalTaskAuthority).toHaveBeenCalledTimes(2);
 });
 it('rejects an authority response that raced a turn change and never retains its proof',async()=>{
  const {scope,refresh}=fixture();scope.resolveCurrentInternalTaskAuthority.mockImplementation(async()=>{
   scope.activeTurnAuthority={identity:()=>({...origin,turnId:'om_new_user'})};
   return{status:'internal',turnId:'om_offer'};
  });
  await expect(refresh()).rejects.toThrow('internal_task_authority_unverified');expect(scope.currentInternalTaskAuthority).toBeUndefined();
 });
});
