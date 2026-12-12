import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { InternalParentWaitStore } from '../src/core/internal-parent-wait.js';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
const dirs:string[]=[];afterEach(()=>dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true})));
it('real keepalive sender rechecks a park committed while bootstrap was pending',()=>{
 const dir=mkdtempSync(join(tmpdir(),'keepalive-ipc-'));dirs.push(dir);const store=new InternalParentWaitStore(dir);
 let queued:()=>unknown=()=>undefined;const send=vi.fn();const ds={larkAppId:'app',session:{sessionId:'session'},worker:{killed:false,send}};
 const fn=loadWorkerPoolFunction('sendPromptCacheKeepalive',{config:{session:{dataDir:dir}},transferInputGates:new Set(),afterWorkerIpcBootstrap:(_w:unknown,callback:()=>unknown)=>{queued=callback;return true;}});
 expect(fn(ds,'keep cache')).toBe(true);
 store.prepare({parentTaskId:'parent',planRevision:1,turn:{larkAppId:'app',sessionId:'session',turnId:'original'},
  origin:{chatId:'chat',sourceMessageId:'original',requesterOpenId:'user',authContextRef:'host'},execution:{workerGeneration:1,nativeSessionId:'native',nativeTurnId:'turn',runtimeBindingId:'binding'}});
 expect(queued()).toBe(false);expect(send).not.toHaveBeenCalled();expect(fn(ds,'keep cache')).toBe(false);
});
