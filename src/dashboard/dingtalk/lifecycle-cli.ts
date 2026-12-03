import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { resolveCliSpawn } from '../../core/self-spawn.js';
import { globalInstallUpdateCwd } from '../../core/maintenance.js';
import { redactChildEnv } from '../../utils/child-env.js';
import { DINGTALK_GATEWAY_KILL_TIMEOUT_MS } from '../../im/dingtalk/config/gateway-budgets.js';
import type { DingtalkConnectionAction } from '../../im/dingtalk/contract/dashboard-dto.js';

export interface DingtalkLifecycleOutcome { ok: boolean; reason?: string; message: string }
export interface DingtalkLifecycleHooks { onUnconfirmed(): void; onSpawn?(pid: number): void }
export interface DingtalkLifecycleCliDependencies {
  root: string;
  env?: NodeJS.ProcessEnv;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  timeoutMs?: number;
  observeTimeout?: (ms:number, fire:()=>void) => () => void;
}
const REASONS = new Set(['not_found','unmanaged_instance','fleet_down','stop_unconfirmed','start_unconfirmed','unconfirmed']);
export function parseDingtalkLifecycleOutput(stdout: string, code: number | null): DingtalkLifecycleOutcome {
  try {
    const parsed = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || typeof parsed.ok !== 'boolean' || typeof parsed.message !== 'string') throw new Error();
    if (parsed.ok && code !== 0) throw new Error();
    return { ok:parsed.ok, ...(REASONS.has(parsed.reason)?{reason:parsed.reason}:!parsed.ok?{reason:'cli_failed'}:{}),
      message:parsed.ok?'生命周期命令已处理，请以连接状态为准。':'生命周期命令未确认，请检查连接状态与宿主日志。' };
  } catch { return {ok:false,reason:code===0?'cli_output_invalid':'cli_failed',message:'生命周期命令未返回可确认的结果。'}; }
}
export function dingtalkLifecycleObservationBudget(action: DingtalkConnectionAction): number {
  return (action === 'restart' ? 2 : 1) * (DINGTALK_GATEWAY_KILL_TIMEOUT_MS + 10_000) + 15_000;
}
/** The promise is the CHILD lifetime. A timeout is only an observation hook:
 * it must not release manager single-flight or abandon a still-writing CLI. */
export function runDingtalkLifecycleCli(
  action: DingtalkConnectionAction, id: string, hooks: DingtalkLifecycleHooks,
  deps: DingtalkLifecycleCliDependencies,
): Promise<DingtalkLifecycleOutcome> {
  return new Promise(done => {
    let child: ChildProcess;
    let cancelTimeout: (()=>void)|undefined;
    let settled=false, stdout='';
    const decoder=new StringDecoder('utf8');
    const finish=(outcome:DingtalkLifecycleOutcome) => {
      if(settled)return;
      settled=true;cancelTimeout?.();done(outcome);
    };
    try {
      if(!/^[a-f0-9]{64}$/.test(id)||!['start','stop','restart'].includes(action))throw new Error();
      const entry=resolveCliSpawn(resolve(dirname(fileURLToPath(import.meta.url)),'..','..','cli.js'),
        ['dingtalk',action,id,'--json']);
      child=(deps.spawn??spawn)(entry.command,entry.args,{
        stdio:['ignore','pipe','pipe'],cwd:globalInstallUpdateCwd(),
        env:{...redactChildEnv(deps.env??process.env),BOTMUX_DINGTALK_ROOT:deps.root},
      });
    } catch {
      finish({ok:false,reason:'cli_unavailable',message:'无法启动生命周期命令。'});return;
    }
    const markUnconfirmed=()=>{if(!settled)try{hooks.onUnconfirmed();}catch{/* observation errors must not settle a live child */}};
    const observe=deps.observeTimeout??((ms:number,fire:()=>void)=>{
      const timer=setTimeout(fire,ms);timer.unref?.();return ()=>clearTimeout(timer);
    });
    cancelTimeout=observe(deps.timeoutMs??dingtalkLifecycleObservationBudget(action),markUnconfirmed);
    child.stdout?.on('data',(chunk:Buffer|string)=>{
      const text=typeof chunk==='string'?chunk:decoder.write(chunk);
      // Raw CLI output is never echoed to HTTP. Keep only a bounded result tail.
      const bytes=Buffer.from(stdout+text);
      stdout=bytes.subarray(Math.max(0,bytes.length-64*1024)).toString('utf8');
    });
    child.stderr?.on('data',()=>{ /* Drain, but never retain or forward raw errors/credentials. */ });
    child.stdout?.on('error',markUnconfirmed);
    child.stderr?.on('error',markUnconfirmed);
    child.once('error',()=>{
      if(child.pid===undefined)finish({ok:false,reason:'cli_unavailable',message:'无法启动生命周期命令。'});
      else markUnconfirmed();
    });
    child.once('close',code=>{
      stdout+=decoder.end();
      finish(parseDingtalkLifecycleOutput(stdout,code));
    });
    // Notify lease binding only after lifecycle handlers are wired; a lease
    // persistence fault must never masquerade as spawn failure or drop observation.
    if(typeof child.pid==='number' && child.pid>1){
      try {hooks.onSpawn?.(child.pid);}
      catch {markUnconfirmed();}
    }
  });
}
