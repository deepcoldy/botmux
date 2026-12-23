import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { InternalTaskRuntimeStore } from '../src/core/internal-task-runtime-store.js';
import type { InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';
const dirs: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
 const dir = mkdtempSync(join(tmpdir(), 'internal-liveness-')); dirs.push(dir);
 const runtime = new InternalTaskRuntimeStore(dir, 'main');
 runtime.transition({ kind:'plan', parentTaskId:'parent',planRevision:1,eventId:'plan',tasks:[{taskId:'t',operationId:'op',producerId:'child',dependencies:[],inputDigest:'i',contractDigest:'c'}] });
 runtime.bindExecutionRoute('parent','t',1,1,{producerId:'child',chatId:'chat',rootId:'root'});
 runtime.transition({kind:'park',parentTaskId:'parent',planRevision:1,eventId:'park'});
 const envelope: InternalTaskEnvelope = {version:1,eventId:'heartbeat',kind:'HEARTBEAT',taskId:'t',parentTaskId:'parent',planRevision:1,attempt:1,seq:1,sourceAppId:'child',targetAppId:'main',executionChatId:'chat',executionRootId:'root',payload:{}};
 return {dir,runtime,envelope};
}
it('only sent or host-observed executions expire; receipt loss and late RESULT remain unknown', () => {
 vi.useFakeTimers(); vi.setSystemTime(1000);
 const {runtime,dir,envelope} = fixture();
 expect(runtime.expireExecutions('parent',999999)).toBe(0);
 runtime.markActionDelivered('parent',runtime.pendingActions('parent')[0].id);
 expect(runtime.expireExecutions('parent',2000,1001)).toBe(0);
 const restarted = new InternalTaskRuntimeStore(dir,'main');
 expect(restarted.expireExecutions('parent',2001,1001)).toBe(1);
 expect(restarted.expireExecutions('parent',999999,1001)).toBe(0);
 expect(restarted.snapshot('parent')?.tasks.t.result?.sideEffect).toBe('unknown');
 expect(restarted.pendingActions('parent').map(a=>a.kind).sort()).toEqual(['cancel','wake_review']);
 const late = {...envelope,kind:'RESULT' as const,eventId:'late',seq:2,payload:{outcome:'completed',evidence:['receipt'],output:'written',sideEffect:'confirmed'}};
 expect(restarted.acceptReport(late,'a'.repeat(64))).toBe('processed');
 expect(restarted.executionFacts('parent')[0].facts).toHaveLength(2);
 expect(restarted.snapshot('parent')?.tasks.t.result?.sideEffect).toBe('unknown');
});
it('new authenticated heartbeat extends liveness; duplicate and old sequence cannot', () => {
 vi.useFakeTimers(); vi.setSystemTime(1000);
 const {runtime,envelope} = fixture(); runtime.markActionDelivered('parent',runtime.pendingActions('parent')[0].id);
 const sample={...envelope,seq:5,payload:{observedAt:60_000}};
 vi.setSystemTime(60_800); runtime.acceptReport(sample,'a'.repeat(64));
 expect(runtime.expireExecutions('parent',61_000,60_000)).toBe(0);
 vi.setSystemTime(110_000); runtime.acceptReport(sample,'a'.repeat(64));
 runtime.acceptReport({...sample,eventId:'different-id-same-seq'},'b'.repeat(64));
 expect(runtime.expireExecutions('parent',120_000,60_000)).toBe(1);
});
it('a mismatched heartbeat cannot advance the sequence past later genuine samples', () => {
 vi.useFakeTimers(); vi.setSystemTime(590_000);
 const {runtime,envelope} = fixture();
 runtime.markActionDelivered('parent',runtime.pendingActions('parent')[0].id);
 const heartbeat = (seq:number, observedAt:number) => {
   const report = {...envelope,eventId:'hb-'+seq,seq,payload:{observedAt}};
   expect(runtime.acceptReport(report,seq.toString(16).padStart(64,'0'))).toBe('processed');
 };
 vi.setSystemTime(600_800);
 heartbeat(9999,600_000); // Fresh sample, but its sequence belongs to another minute.
 heartbeat(14,600_000);
 vi.setSystemTime(660_800);
 heartbeat(15,660_000);
 // Only the minute-11 heartbeat is still live at this point.
 expect(runtime.expireExecutions('parent',900_001)).toBe(0);
 expect(runtime.pendingActions('parent')).toEqual([]);
 expect(runtime.expireExecutions('parent',960_000)).toBe(1);
});
it('stale or future heartbeats delivered before restart recovery cannot extend the lease', () => {
 vi.useFakeTimers(); vi.setSystemTime(60_000);
 const {runtime,envelope,dir}=fixture();
 runtime.markActionDelivered('parent',runtime.pendingActions('parent')[0].id);
 vi.setSystemTime(7_320_000);
 const restored=new InternalTaskRuntimeStore(dir,'main');
 for(const minute of [1,500]) {
   const sample={...envelope,eventId:'hb-'+minute,seq:minute+4,payload:{observedAt:minute*60_000}};
   expect(restored.acceptReport(sample,'a'.repeat(64))).toBe('processed');
 }
 expect(restored.expireExecutions('parent')).toBe(1);
 expect(restored.pendingActions('parent').filter(a=>a.kind==='wake_review')).toHaveLength(1);
});
it('healthy two-hour waiting scans emit no wake', () => {
 vi.useFakeTimers(); vi.setSystemTime(1000);
 const {runtime,envelope} = fixture(); runtime.markActionDelivered('parent',runtime.pendingActions('parent')[0].id);
 for(let i=1;i<=120;i++) {
   vi.setSystemTime(1000+i*60_000);
   runtime.acceptReport({...envelope,eventId:`hb-${i}`,seq:i+4,payload:{observedAt:i*60_000}},i.toString(16).padStart(64,'0'));
   expect(runtime.expireExecutions('parent')).toBe(0);
 }
 expect(runtime.pendingActions('parent')).toEqual([]);
 expect(runtime.snapshot('parent')?.phase).toBe('waiting');
});
it('accepts an existing late success after explicit fact reconciliation without releasing write fence', () => {
 vi.useFakeTimers();vi.setSystemTime(1000);
 const {runtime,envelope,dir} = fixture();runtime.markActionDelivered('parent',runtime.pendingActions('parent')[0].id);
 runtime.expireExecutions('parent',2000,1000);
 const late = {...envelope,kind:'RESULT' as const,eventId:'late',seq:2,payload:{outcome:'completed',evidence:['platform receipt op'],output:{receipt:'completed-write'},sideEffect:'confirmed'}};
 runtime.acceptReport(late,'a'.repeat(64));
 const facts = runtime.executionFacts('parent')[0].facts, selected = facts.find(f=>f.outcome==='completed')!;
 const version = runtime.snapshot('parent')!.version;
 expect(()=>runtime.resolveCompletedFact('parent','t',version-1,selected.digest,['platform read-back verified'],'resolution')).toThrow('stale');
 runtime.resolveCompletedFact('parent','t',version,selected.digest,['platform read-back verified'],'resolution');
 expect(runtime.snapshot('parent')?.tasks.t).toMatchObject({status:'completed',result:{sideEffect:'confirmed',output:{receipt:'completed-write'}}});
 expect(runtime.pendingActions('parent').filter(a=>a.kind==='offer')).toEqual([]);
 const restored = new InternalTaskRuntimeStore(dir,'main');
 restored.resolveCompletedFact('parent','t',version,selected.digest,['platform read-back verified'],'resolution');
 expect(restored.snapshot('parent')?.tasks.t.status).toBe('completed');
 expect(restored.executionFacts('parent')[0].facts).toHaveLength(2); // no fact discarded
 restored.transition({kind:'plan',parentTaskId:'parent',planRevision:2,eventId:'rename',tasks:[{taskId:'renamed',operationId:'op',producerId:'child',dependencies:[],inputDigest:'i',contractDigest:'c'}]});
 expect(restored.pendingActions('parent').filter(a=>a.kind==='offer')).toEqual([]);
});
it('a new contradictory fact after reconciliation reopens review rather than replaying an effect', () => {
 const {runtime,envelope} = fixture();
 const first={...envelope,kind:'RESULT' as const,payload:{outcome:'completed',evidence:['receipt'],output:'one',sideEffect:'confirmed'}};
 runtime.acceptReport(first,'a'.repeat(64));
 const digest=runtime.executionFacts('parent')[0].facts[0].digest;
 runtime.resolveCompletedFact('parent','t',runtime.snapshot('parent')!.version,digest,['verified'],'resolution');
 runtime.acceptReport({...first,eventId:'contradiction',seq:2,payload:{...first.payload,output:'different'}},'b'.repeat(64));
 expect(runtime.snapshot('parent')?.tasks.t.result?.sideEffect).toBe('unknown');
 expect(runtime.executionFacts('parent')[0].facts).toHaveLength(2);
 expect(runtime.pendingActions('parent').filter(a=>a.kind==='offer')).toEqual([]);
});
