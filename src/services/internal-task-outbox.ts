import { createHash } from 'node:crypto';
import type { InternalTaskRuntimeStore } from '../core/internal-task-runtime-store.js';
import type { InternalTaskControl } from '../core/internal-task-control.js';
import type { InternalAction } from '../core/internal-task-state.js';
import type { InternalTaskTransport } from './internal-task-transport.js';

/** Program-only durable outbox driver. All payloads come from admitted parent
 * records, never from group history or a worker's guessed report destination. */
export class InternalTaskOutbox {
  private timer?: ReturnType<typeof setTimeout>;
  private running=false;
  private stopped=true;
  private dueAt=Infinity;
  private recoveryAt=0;
  private readonly active=new Map<string,number>();
  private readonly failures=new Map<string,number>();
  private unsubscribe?:()=>void;
  private unsubscribeCapacity?:()=>void;
  private unsubscribePresence?:()=>void;
  private readonly capacityWaiting=new Set<string>();
  constructor(private readonly options: {
    appId: string;
    runtime: InternalTaskRuntimeStore;
    control: InternalTaskControl;
    transport: InternalTaskTransport;
    prepareOffer: (input: ReturnType<InternalTaskControl['task']>, action: InternalAction) => Promise<Record<string, unknown>>;
    wake: (action: InternalAction) => Promise<void>;
    onError?: (parentTaskId: string, error: unknown) => void;
    intervalMs?: number;
    recoveryMs?:number;
    capacityRecoveryMs?:number;
    now?:()=>number;
  }) {}
  private now():number{return (this.options.now??Date.now)();}
  start():void {
    if(!this.stopped)return;this.stopped=false;this.recoveryAt=0;
    this.unsubscribeCapacity=this.options.control.capacity.onReady(()=>{for(const parent of this.capacityWaiting)this.notify(parent);});
    this.unsubscribePresence=this.options.control.registry.onAvailabilityChange(()=>this.options.control.capacity.signal());
    this.unsubscribe=this.options.runtime.onReady(parent=>{this.notify(parent);this.options.control.capacity.signal();});this.schedule(0);
  }
  stop():void{this.stopped=true;this.unsubscribe?.();this.unsubscribe=undefined;this.unsubscribeCapacity?.();this.unsubscribeCapacity=undefined;this.unsubscribePresence?.();this.unsubscribePresence=undefined;this.capacityWaiting.clear();if(this.timer)clearTimeout(this.timer);this.timer=undefined;this.dueAt=Infinity;}
  notify(parentTaskId?:string):void {
    if(parentTaskId)this.active.set(parentTaskId,this.now());else this.recoveryAt=0;
    if(!this.stopped)this.schedule(0);
  }
  private schedule(delay:number):void {
    if(this.stopped||this.running)return;
    const due=this.now()+Math.max(0,delay);if(this.timer&&this.dueAt<=due)return;
    if(this.timer)clearTimeout(this.timer);this.dueAt=due;
    this.timer=setTimeout(()=>{this.timer=undefined;this.dueAt=Infinity;void this.tick(false);},Math.max(0,delay));this.timer.unref?.();
  }
  async tick(force=this.stopped):Promise<void>{
    if(this.running)return;this.running=true;
    try{
      const now=this.now();
      if(force||now>=this.recoveryAt){
        // Startup/low-frequency rebuild is the recovery path for a lost process
        // notification. Historical terminal documents are not kept in active.
        this.recoveryAt=now+(this.options.recoveryMs??5*60_000);
        for(const {parentTaskId} of this.options.runtime.listReadyParents()){
          try{const due=this.options.runtime.nextMaintenanceAt(parentTaskId,now);if(due!==undefined)this.active.set(parentTaskId,Math.min(due,this.active.get(parentTaskId)??Infinity));}
          catch(error){this.options.onError?.(parentTaskId,error);}
        }
      }
      for(const [parentTaskId,due] of [...this.active]){
        if(!force&&due>now)continue;let failed=false,capacityBlocked=false;
        try{
          this.options.runtime.expireExecutions(parentTaskId,now);
          for(const action of this.options.runtime.pendingOutboxActions(parentTaskId)){
            try{if(await this.deliver(action)===false)capacityBlocked=true;}catch(error){failed=true;this.options.onError?.(parentTaskId,error);}
          }
          const next=this.options.runtime.nextMaintenanceAt(parentTaskId,this.now());
          if(capacityBlocked)this.capacityWaiting.add(parentTaskId);else this.capacityWaiting.delete(parentTaskId);
          if(next===undefined){this.active.delete(parentTaskId);this.failures.delete(parentTaskId);}
          else if(failed){const count=(this.failures.get(parentTaskId)??0)+1;this.failures.set(parentTaskId,count);this.active.set(parentTaskId,this.now()+Math.min(60_000,(this.options.intervalMs??1000)*2**Math.min(count-1,6)));}
          else if(capacityBlocked){this.active.set(parentTaskId,this.now()+Math.max(1000,this.options.capacityRecoveryMs??60_000));}
          else{this.failures.delete(parentTaskId);this.active.set(parentTaskId,Math.max(next,this.now()+1));}
        }catch(error){this.options.onError?.(parentTaskId,error);this.active.delete(parentTaskId);}
      }
    }catch(error){this.options.onError?.('recovery',error);this.recoveryAt=this.now()+60_000;}
    finally{this.running=false;this.schedule(Math.max(1,Math.min(this.recoveryAt,...this.active.values())-this.now()));}
  }
  private async deliver(action: InternalAction): Promise<void|false> {
    const { runtime, transport, control } = this.options;
    const current = () => runtime.pendingOutboxActions(action.parentTaskId).some(a => a.id === action.id);
    if (!current()) return;
    if (action.kind === 'wake_review') {
      await this.options.wake(action);
      runtime.markActionDelivered(action.parentTaskId, action.id); return;
    }
    const task = action.taskId && control.task(action.parentTaskId, action.planRevision, action.taskId);
    if (!task || !action.attempt) throw new Error('internal_action_descriptor_missing');
    let payload: Record<string, unknown> = {};
    if (action.kind === 'offer') {
      try {
        runtime.checkOperationClaim(action);
        const agent=control.registry.list().find(a=>a.appId===task.contract.producerId);
        if(!agent)return false;
        const acquired=control.capacity.withReservationLock(this.options.appId,action,()=>{
          if(!control.capacity.acquire(this.options.appId,action,agent))return false;
          let rollbackReservation=true;
          try {
            runtime.claimOperation(action);
            runtime.markDispatchStarted(action.parentTaskId, action.id);
            rollbackReservation=false;
            return true;
          } catch (error) {
            // A claim/preparation failure before any lifecycle record must not
            // consume a no-TTL slot. Preserve the original claim failure if the
            // rollback proof also fails; the reservation then remains fenced.
            if(rollbackReservation){
              try{control.capacity.releaseReservation(this.options.appId,action);}
              catch(releaseError){if(error instanceof Error&&error.cause===undefined)error.cause=releaseError;}
            }
            throw error;
          }
        });
        if(!acquired)return false;
      }
      catch (error) {
        if (error instanceof Error && error.message === 'operation_reconciliation_required' && current()) {
          // Another parent already owns this business operation. Inform this
          // parent's review path; do not retry forever or release the fence.
          runtime.transition({ kind: 'reconcile', parentTaskId: action.parentTaskId,
            planRevision: runtime.snapshot(action.parentTaskId)!.planRevision,
            eventId: `claim-conflict:${action.id}`, operationId: task.contract.operationId,
            reason: 'business operation has another durable execution claim' });
        }
        throw error;
      }
      payload = runtime.actionPayload(action.parentTaskId, action.id)
        ?? runtime.freezeActionPayload(action.parentTaskId, action.id, await this.options.prepareOffer(task, action));
    }
    if (!current()) return;
    const rootId = await transport.ensureTopic(action.parentTaskId, task.spec.taskId, action.planRevision, action.attempt, task.spec);
    // A cancellation may race topic creation. Do not publish an obsolete OFFER.
    if (!current()) return;
    if (action.kind === 'offer') runtime.bindExecutionRoute(action.parentTaskId, task.spec.taskId, action.planRevision, action.attempt,
      { producerId: task.contract.producerId, chatId: transport.config.fixedChatId, rootId });
    if(action.kind==='offer')runtime.markOfferAttempted(action.parentTaskId,action.id);
    await transport.sendEnvelope({ version: 1,
      eventId: createHash('sha256').update(action.id).digest('hex'), kind: action.kind === 'offer' ? 'OFFER' : 'CANCEL',
      taskId: task.spec.taskId, parentTaskId: action.parentTaskId, attempt: action.attempt, planRevision: action.planRevision,
      seq: action.kind === 'offer' ? 1 : 2, sourceAppId: this.options.appId, targetAppId: task.contract.producerId,
      executionChatId: transport.config.fixedChatId, executionRootId: rootId, payload }, {isCurrent:current});
    runtime.markActionDelivered(action.parentTaskId, action.id);
  }
}
