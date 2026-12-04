import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { runDingtalkLifecycleCli, parseDingtalkLifecycleOutput, dingtalkLifecycleObservationBudget } from '../src/dashboard/dingtalk/lifecycle-cli.js';
import { flushDingtalk } from './helpers/dingtalk.js';

class Child extends EventEmitter {
  pid:number|undefined=123;
  stdout=new PassThrough();stderr=new PassThrough();
  signals:string[]=[];
  kill(signal?:string){this.signals.push(signal??'SIGTERM');return true;}
}
describe('DingTalk lifecycle CLI lifetime observation',()=>{
  it('spawns only the lifecycle entry, strips H5 credentials, and keeps its lifetime after timeout',async()=>{
    const child=new Child();let fire:()=>void=()=>{},cancelled=0,unconfirmed=0,settled=false;
    const spawnedPids:number[]=[];
    let observed:SpawnOptions|undefined,args:string[]=[];
    const result=runDingtalkLifecycleCli('restart','a'.repeat(64),{onUnconfirmed:()=>unconfirmed++,onSpawn:pid=>spawnedPids.push(pid)},{
      root:'/private-test-root',env:{PATH:'/usr/bin',BOTMUX_DASHBOARD_FEISHU_H5_APP_SECRET:'hidden'},
      spawn:(_cmd,argv,options)=>{args=argv;observed=options;return child as unknown as ChildProcess;},
      observeTimeout:(ms,fn)=>{expect(ms).toBeGreaterThan(dingtalkLifecycleObservationBudget('start'));fire=fn;return()=>cancelled++;},
    });
    expect(spawnedPids).toEqual([123]);
    void result.then(()=>{settled=true;});
    expect(args.slice(-4)).toEqual(['dingtalk','restart','a'.repeat(64),'--json']);
    expect(observed?.env?.BOTMUX_DASHBOARD_FEISHU_H5_APP_SECRET).toBeUndefined();
    expect(observed?.env?.BOTMUX_DINGTALK_ROOT).toBe('/private-test-root');
    expect(observed?.detached).not.toBe(true);
    fire();await flushDingtalk();
    expect(unconfirmed).toBe(1);expect(settled).toBe(false);
    expect(child.signals).toEqual([]);
    child.stdout.write('{"ok":true,"message":"done"}\n');child.emit('close',0);
    expect((await result).ok).toBe(true);expect(cancelled).toBe(1);
  });
  it('settles a failed spawn immediately but not an error after a live pid exists',async()=>{
    for(const hasPid of [false,true]){
      const child=new Child();if(!hasPid)child.pid=undefined;
      let settled=false,unconfirmed=0;
      const result=runDingtalkLifecycleCli('start','a'.repeat(64),{onUnconfirmed:()=>unconfirmed++},{
        root:'/private-test-root',spawn:()=>child as unknown as ChildProcess,observeTimeout:()=>()=>{},
      });
      void result.then(()=>{settled=true;});
      child.emit('error',new Error('raw private credential'));await flushDingtalk();
      expect(settled).toBe(!hasPid);
      if(hasPid){expect(unconfirmed).toBe(1);child.emit('close',1);}
      expect(JSON.stringify(await result)).not.toContain('raw private credential');
    }
  });
  it('bounds output, drains stderr, and parses a late final line without echoing raw data',async()=>{
    const child=new Child();
    const result=runDingtalkLifecycleCli('stop','a'.repeat(64),{onUnconfirmed:()=>{}},{
      root:'/private-test-root',spawn:()=>child as unknown as ChildProcess,observeTimeout:()=>()=>{},
    });
    child.stdout.write('x'.repeat(200_000)+'\n');
    child.stderr.write('private-output'.repeat(10_000));
    child.stdout.write('{"ok":false,"reason":"fleet_down","message":"private-secret"}\n');child.emit('close',1);
    expect(await result).toMatchObject({ok:false,reason:'fleet_down'});
    expect(JSON.stringify(await result)).not.toContain('private');
  });
  it('keeps observing after pipe errors instead of crashing or releasing a live command',async()=>{
    const child=new Child();let unconfirmed=0,settled=false;
    const result=runDingtalkLifecycleCli('start','a'.repeat(64),{onUnconfirmed:()=>unconfirmed++},{
      root:'/private-test-root',spawn:()=>child as unknown as ChildProcess,observeTimeout:()=>()=>{},
    });
    void result.then(()=>{settled=true;});
    expect(()=>child.stdout.emit('error',new Error('private pipe failure'))).not.toThrow();
    expect(()=>child.stderr.emit('error',new Error('private pipe failure'))).not.toThrow();
    await flushDingtalk();
    expect(unconfirmed).toBe(2);expect(settled).toBe(false);expect(child.signals).toEqual([]);
    child.stdout.write('{"ok":true,"message":"done"}\n');child.emit('close',0);
    expect((await result).ok).toBe(true);
  });
  it('never treats malformed output or a nonzero exit as success',()=>{
    for(const stdout of ['bad','[]','null','{"ok":true}','{"ok":true,"message":"credential"}']){
      expect(parseDingtalkLifecycleOutput(stdout,1).ok).toBe(false);
      expect(JSON.stringify(parseDingtalkLifecycleOutput(stdout,1))).not.toContain('credential');
    }
    expect(parseDingtalkLifecycleOutput('{"ok":true,"message":"done"}',0).ok).toBe(true);
  });
  it('keeps observing a spawned child when onSpawn or onUnconfirmed throws instead of settling as cli_unavailable',async()=>{
    const child=new Child();let settled=false,unconfirmed=0;
    const result=runDingtalkLifecycleCli('start','a'.repeat(64),{
      onSpawn:()=>{throw new Error('lease write failed');},
      onUnconfirmed:()=>{unconfirmed++;throw new Error('unconfirmed write failed');},
    },{
      root:'/private-test-root',spawn:()=>child as unknown as ChildProcess,observeTimeout:()=>()=>{},
    });
    void result.then(()=>{settled=true;});
    await flushDingtalk();
    expect(unconfirmed).toBe(1);
    expect(settled).toBe(false);
    expect(child.signals).toEqual([]);
    child.stdout.write('{"ok":true,"message":"done"}\n');child.emit('close',0);
    expect((await result).ok).toBe(true);
  });
});
