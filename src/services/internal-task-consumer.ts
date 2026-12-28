import type { InternalTaskInboxStore,InternalEventIdentity } from '../core/internal-task-inbox-store.js';
import type { InternalTaskEnvelope } from './internal-task-protocol.js';
export interface InternalTaskReportAttribution {originalEventKey?:string;originalParentTaskId?:string;originalIdentity?:InternalEventIdentity}
export interface InternalTaskReportConsumer {
  acceptReport(envelope:InternalTaskEnvelope,fingerprint:string,options?:InternalTaskReportAttribution):'processed'|'duplicate'|'deferred'|'rejected';
  hasProcessedReport?(envelope:InternalTaskEnvelope,fingerprint:string,options?:InternalTaskReportAttribution):boolean;
  assertWritable?(parentTaskId:string):void;
  listReadyParents?():Array<{parentTaskId:string;epoch:number}>;
}
export interface InternalTaskControlConsumer {
  /** Persist worker-side control before returning; never perform a model call here. */
  acceptControl(envelope:InternalTaskEnvelope,fingerprint:string,options?:InternalTaskReportAttribution):'processed'|'duplicate'|'deferred'|'rejected';
  hasProcessedControl(envelope:InternalTaskEnvelope,fingerprint:string,options?:InternalTaskReportAttribution):boolean;
}
export interface InternalTaskConsumerOptions {
  getResources():{inbox:InternalTaskInboxStore;runtime:InternalTaskReportConsumer;controls?:InternalTaskControlConsumer};
  /** Schedule a host worker pump only after durable control consumption. */
  onControlProcessed?:(envelope:InternalTaskEnvelope)=>void;
  hydrateReport?:(envelope:InternalTaskEnvelope)=>Promise<InternalTaskEnvelope>;
  now?:()=>number;
  baseDelayMs?:number;
  maxDelayMs?:number;
  maxAttempts?:number;
  batchSize?:number;
  onError?:(error:unknown)=>void;
}
/** Background PROGRAM consumer. No model/IM callback. Receiving only commits
 * the inbox and schedules this timer, so slow reports never extend provider ACK. */
export class InternalTaskConsumer {
  private timer:ReturnType<typeof setTimeout>|undefined;
  private dueAt=Infinity;
  private stopped=true;
  private failures=0;
  private running=false;
  private rerun=false;
  private recoveryAt=0;
  private readonly readyParents=new Map<string,number>();
  private syncReadyEpochs=true;
  private sweepFailures=0;
  constructor(private readonly options:InternalTaskConsumerOptions){}
  private now():number{return (this.options.now??Date.now)();}
  private delay(attempt:number):number{return Math.min(this.options.maxDelayMs??60_000,(this.options.baseDelayMs??1000)*2**Math.min(Math.max(attempt-1,0),16));}
  start():void{this.stopped=false;this.syncReadyEpochs=true;this.schedule(0);}
  stop():void{this.stopped=true;if(this.timer)clearTimeout(this.timer);this.timer=undefined;this.dueAt=Infinity;}
  notifyAccepted():void{this.schedule(0);}
  notifyReady(parentTaskId:string,epoch:number):void{if(!Number.isSafeInteger(epoch)||epoch<1)return;this.readyParents.set(parentTaskId,Math.max(epoch,this.readyParents.get(parentTaskId)??0));this.schedule(0);}
  private schedule(delay:number):void {
    if(this.stopped)return;
    if(this.running){this.rerun=true;return;}
    delay=Math.max(0,delay,this.recoveryAt-this.now());
    const due=this.now()+delay;
    if(this.timer && this.dueAt<=due)return;
    if(this.timer)clearTimeout(this.timer);
    this.dueAt=due;
    this.timer=setTimeout(()=>{this.timer=undefined;this.dueAt=Infinity;void this.tick();},Math.max(0,delay));
    this.timer.unref?.();
  }
  private async tick():Promise<void> {
    if(this.stopped||this.running)return;
    this.running=true;
    let nextDelay:number|undefined;
    try {
      const {inbox,runtime,controls}=this.options.getResources();
      if(this.syncReadyEpochs){
        let readySweepFailed=false;
        for(const entry of runtime.listReadyParents?.()??[]){
          // Isolate a corrupt epoch; other parents and due claims still progress.
          try { inbox.ready(entry.parentTaskId,entry.epoch,this.now()); }
          catch(error){ readySweepFailed=true; this.sweepFailures++; this.options.onError?.(error); }
        }
        this.syncReadyEpochs=readySweepFailed;
        if(!readySweepFailed)this.sweepFailures=0;
      }
      for(const [parent,epoch] of this.readyParents){inbox.ready(parent,epoch,this.now());this.readyParents.delete(parent);}
      const maximum=this.options.maxAttempts??8;
      const claims=inbox.claimDue(this.now(),this.options.batchSize??32,maximum);
      for(const claim of claims){
        const attribution={originalEventKey:claim.conflictOriginalKey,originalParentTaskId:claim.conflictOriginalParentId,originalIdentity:claim.originalIdentity};
        const isControl=['OFFER','CANCEL','RECEIPT','PRESENCE','CONFIRMATION'].includes(claim.envelope.kind);
        const accept=async()=>{
          if(isControl&&controls)return controls.acceptControl(claim.envelope,claim.fingerprint);
          if(runtime.hasProcessedReport?.(claim.envelope,claim.fingerprint,attribution))return 'duplicate' as const;
          if(this.options.hydrateReport&&!claim.conflictOriginalKey){
            // Preserve the duplicate fast path, but never download artifacts for
            // a fresh report whose runtime is already in read-only recovery.
            runtime.assertWritable?.(attribution.originalIdentity?.parentTaskId??attribution.originalParentTaskId??claim.envelope.parentTaskId);
            const hydrated=await this.options.hydrateReport(claim.envelope);
            return runtime.acceptReport(hydrated,claim.fingerprint,attribution);
          }
          return runtime.acceptReport(claim.envelope,claim.fingerprint,attribution);
        };
        const recordedControl=()=>isControl&&controls?controls.hasProcessedControl(claim.envelope,claim.fingerprint):runtime.hasProcessedReport?.(claim.envelope,claim.fingerprint,attribution)??false;
        if(claim.reconcileOnly){
          // The last execution may already have committed. Never call the
          // mutating consumer again after its attempt limit just to find out.
          let recorded:boolean;
          try{recorded=recordedControl();}
          catch(error){
            this.options.onError?.(error);
            const count=claim.reconcileAttempts??1;
            inbox.settle(claim,count>=maximum?'suspended':'retryable',this.now()+this.delay(count),count>=maximum?'reconciliation_limit':'reconciliation_retry');
            continue;
          }
          inbox.settle(claim,recorded?'processed':'suspended',0,recorded?undefined:'execution_not_recorded');
          if(recorded&&isControl)this.options.onControlProcessed?.(claim.envelope);
          continue;
        }
        let outcome:ReturnType<InternalTaskReportConsumer['acceptReport']>|'retryable';
        try{outcome=await accept();}
        catch(error){outcome='retryable';this.options.onError?.(error);}
        if(outcome==='processed'||outcome==='duplicate'){
          inbox.settle(claim,'processed',0);
          if(isControl)this.options.onControlProcessed?.(claim.envelope);
        }
        else if(outcome==='rejected')inbox.settle(claim,'quarantined',0,'runtime_rejected');
        else inbox.settle(claim,claim.attempts>=maximum?'suspended':outcome,this.now()+this.delay(claim.attempts),claim.attempts>=maximum?'attempt_limit':outcome);
      }
      this.failures=0;this.recoveryAt=0;
      const next=inbox.nextDueAt();
      const dueDelay=next!==undefined?Math.max(0,next-this.now()):undefined;
      if(this.syncReadyEpochs){
        // Preserve the retry even when every row is suspended; a failed ready
        // sweep must not leave the consumer permanently idle after restart.
        const sweepDelay=this.delay(Math.max(1,this.sweepFailures));
        nextDelay=dueDelay===undefined?sweepDelay:Math.min(dueDelay,sweepDelay);
      }else if(dueDelay!==undefined)nextDelay=dueDelay;
    }catch(error){this.syncReadyEpochs=true;this.failures++;this.recoveryAt=this.now()+this.delay(this.failures);this.options.onError?.(error);nextDelay=this.delay(this.failures);}
    finally{this.running=false;if(this.rerun){this.rerun=false;this.schedule(0);}else if(nextDelay!==undefined)this.schedule(nextDelay);}
  }
}
