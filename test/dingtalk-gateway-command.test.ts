import { describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { runDingtalkGateway, type DingtalkGatewayCommandOptions } from '../src/im/dingtalk/gateway/command.js';
import { proveDingtalkCore } from '../src/im/dingtalk/gateway/core-proof.js';
import { DINGTALK_GATEWAY_KILL_TIMEOUT_MS } from '../src/im/dingtalk/config/gateway-budgets.js';
import { FLEET_SUCCESSOR_SETTLE_MS, FLEET_DAEMON_EXIT_SLACK_MS } from '../src/core/shutdown-budgets.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';
import { deferred, flushDingtalk } from './helpers/dingtalk.js';
import { DingtalkHaltedError, DingtalkRequestRejectedError } from '../src/im/dingtalk/protocol/types.js';
import { readDingtalkRuntime } from '../src/im/dingtalk/config/runtime.js';
import { commitDingtalkConfiguration, readDingtalkConfiguration } from '../src/im/dingtalk/config/store.js';
import { join, relative } from 'node:path';
import { dingtalkConfigId } from '../src/im/dingtalk/config/discovery.js';

describe('DingTalk gateway lifecycle and proof', () => {
  it('fits the sequential shutdown plus fleet observation into the existing 90-second service window', () => {
    expect(DINGTALK_GATEWAY_KILL_TIMEOUT_MS + FLEET_SUCCESSOR_SETTLE_MS + FLEET_DAEMON_EXIT_SLACK_MS).toBeLessThan(90_000);
  });
  it('pins PID/bot/boot and uses stable storage binding across core boots', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      mkdirSync(f.config.managedCore.stateDir);
      const handle = { pid: 4321, credential: 'x'.repeat(43), stop: async () => {} };
      let boot = 'boot-a';
      const request: Parameters<typeof proveDingtalkCore>[2] = async (_port, _path, _init, secret) => {
        expect(secret).toBe(handle.credential);
        return new Response(JSON.stringify({ ok: true, coreOnly: true, coreBotId: f.config.managedCore.botId,
          pid: handle.pid, processStart: 'birth', bootInstanceId: boot }));
      };
      const a = await proveDingtalkCore(f.config.managedCore, handle, request);
      boot = 'boot-b';
      const b = await proveDingtalkCore(f.config.managedCore, handle, request);
      expect(a.binding).toBe(b.binding); expect(a.bootId).not.toBe(b.bootId);
      await expect(proveDingtalkCore(f.config.managedCore, handle,
        async () => new Response(JSON.stringify({ ok: true, coreOnly: true, pid: 999, coreBotId: f.config.managedCore.botId,
          processStart: 'birth', bootInstanceId: 'boot' })))).rejects.toThrow('identity_mismatch');
    } finally { f.cleanup(); }
  });
  it('really aborts in-flight I/O before serial core shutdown', async () => {
    const f = await dingtalkRuntimeFixture(), controller = new AbortController();
    const started = deferred<void>(), lifetime = deferred<void>(), events: string[] = [];
    const options: DingtalkGatewayCommandOptions = {
      signal: controller.signal, drainMs: 10, pollMs: 5,
      env: { ...process.env, BOTMUX_DINGTALK_ROOT: f.root, DINGTALK_TEST_SECRET: 'fake' },
      startCore: async () => ({ pid: 4321, credential: 'x'.repeat(43), stop: async () => { events.push('core-stop'); } }),
      proveCore: async () => ({ bootId: 'boot', binding: 'binding' }),
      createGateway: settings => ({
        bridge: { tick: async () => {} },
        stream: { start: () => { started.resolve(); return lifetime.promise; } },
        stop: async () => {
          events.push('gateway-stop');
          await new Promise<void>(done => settings.signal!.addEventListener('abort', () => {
            events.push('io-aborted-and-settled'); done();
          }, { once: true }));
          lifetime.resolve();
        },
      }),
    };
    try {
      const running = runDingtalkGateway(f.file, options);
      await started.promise; controller.abort();
      expect(await running).toBe(0);
      expect(events).toEqual(['gateway-stop', 'io-aborted-and-settled', 'core-stop']);
    } finally { controller.abort(); lifetime.resolve(); f.cleanup(); }
  });
  it('does not connect a Stream after core exit during boot proof', async () => {
    const f = await dingtalkRuntimeFixture();
    let onExit: ((code:number|null)=>void)|undefined, streams=0, stops=0;
    try {
      const code = await runDingtalkGateway(f.file, {
        env: {...process.env, BOTMUX_DINGTALK_ROOT:f.root,DINGTALK_TEST_SECRET:'fake'},
        startCore: async (_config, options) => {
          onExit=options?.onExit;
          return {pid:4321,credential:'x'.repeat(43),stop:async()=>{stops++;}};
        },
        proveCore: async () => {onExit?.(1); return {bootId:'boot',binding:'binding'};},
        createGateway: () => {streams++; throw new Error('must not run');},
      });
      expect(code).toBe(1); expect(streams).toBe(0); expect(stops).toBe(1);
    } finally { f.cleanup(); }
  });
  it.each(['credentials','disk','late-tick','drain-error','core-stop-error','transient-then-fatal'])('latches permanent exit across drain/core-exit overlap: %s', async kind => {
    const f=await dingtalkRuntimeFixture(), started=deferred<void>(), lifetime=deferred<void>();
    let coreExit:(code:number|null)=>void=()=>{}, ticks=0;
    try {
      const code=await runDingtalkGateway(f.file,{
        env:{...process.env,BOTMUX_DINGTALK_ROOT:f.root,DINGTALK_TEST_SECRET:'fake'},pollMs:1,
        startCore:async(_config,options)=>{
          coreExit=options!.onExit!;
          return {pid:4321,credential:'x'.repeat(43),stop:async()=>{if(kind==='core-stop-error')throw new Error('late_core_stop');}};
        },
        proveCore:async()=>({bootId:'boot',binding:'binding'}),
        createGateway:()=>({
          bridge:{tick:async()=>{
            ticks++;
            if(kind==='late-tick')lifetime.reject(new DingtalkHaltedError());
            await started.promise;throw new Error('late_tick');
          }},
          stream:{start:()=>{
            if(kind==='transient-then-fatal') lifetime.reject(new Error('transient'));
            else if(kind!=='late-tick')lifetime.reject(kind==='credentials'?new DingtalkRequestRejectedError(401):new DingtalkHaltedError());
            return lifetime.promise;
          }},
          stop:async()=>{
            started.resolve();
            if(kind==='late-tick')await flushDingtalk();
            else coreExit(1);
            if(kind==='drain-error')throw new Error('late_drain');
            if(kind==='transient-then-fatal')throw new DingtalkHaltedError();
          },
        }),
      });
      expect(code).toBe(78);
      if(kind==='late-tick')expect(ticks).toBeGreaterThan(0);
      expect(readDingtalkRuntime(join(f.botRoot,'runtime.json'))?.reason).toBe('configuration_or_state_unavailable');
    } finally {started.resolve();f.cleanup();}
  });
  it.each([true,false])('admits canonical config with an aliased HOME root and vice versa (%s)', async useAliasFile => {
    const f=await dingtalkRuntimeFixture(),controller=new AbortController(),life=deferred<void>();
    const alias=join(f.directory,'host-home-alias');let starts=0;
    symlinkSync(f.directory,alias);
    const aliasFile=join(alias,relative(f.directory,f.file));
    try {
      const code=await runDingtalkGateway(useAliasFile?aliasFile:f.file,{
        signal:controller.signal,
        env:{...process.env,BOTMUX_DINGTALK_ROOT:useAliasFile?f.root:join(alias,'dingtalk'),DINGTALK_TEST_SECRET:'fake'},
        startCore:async()=>{starts++;return {pid:4321,credential:'x'.repeat(43),stop:async()=>{}};},
        proveCore:async()=>({bootId:'boot',binding:'binding'}),
        createGateway:()=>({
          bridge:{tick:async()=>{}},
          stream:{start:()=>{controller.abort();return life.promise;}},
          stop:async()=>{life.resolve();},
        }),
      });
      expect(code).toBe(0);expect(starts).toBe(1);
      expect(readDingtalkRuntime(join(f.botRoot,'runtime.json'))?.configId).toBe(dingtalkConfigId(aliasFile));
    } finally {controller.abort();life.resolve();f.cleanup();}
  });
  it.each(['public-mode','corrupt-json'])('parks with exit 78 when configuration becomes unreadable mid-run: %s', async kind => {
    const f=await dingtalkRuntimeFixture(),life=deferred<void>();
    try {
      const code=await runDingtalkGateway(f.file,{
        env:{...process.env,BOTMUX_DINGTALK_ROOT:f.root,DINGTALK_TEST_SECRET:'fake'},
        pollMs:5,
        startCore:async()=>({pid:4321,credential:'x'.repeat(43),stop:async()=>{}}),
        proveCore:async()=>({bootId:'boot',binding:'binding'}),
        createGateway:()=>({
          bridge:{tick:async()=>{}},
          stream:{start:()=>{
            if(kind==='public-mode') chmodSync(f.file,0o644);
            else writeFileSync(f.file,'{broken',{mode:0o600});
            return life.promise;
          }},
          stop:async()=>{life.resolve();},
        }),
      });
      expect(code).toBe(78);
      expect(readDingtalkRuntime(join(f.botRoot,'runtime.json'))).toMatchObject({
        phase:'failed',reason:'configuration_or_state_unavailable',
      });
    } finally {life.resolve();f.cleanup();}
  });
  it('refuses a regular file as workingDirectory before spawning managed core and parks with exit 78', async () => {
    const f=await dingtalkRuntimeFixture();
    const notes=join(f.directory,'notes.txt');
    writeFileSync(notes,'not a directory');
    let spawns=0;
    try {
      const snapshot=readDingtalkConfiguration(f.file,f.root);
      await commitDingtalkConfiguration({
        file:f.file,root:f.root,expectedRaw:snapshot.raw,
        value:{...snapshot.config,managedCore:{...snapshot.config.managedCore,workingDirectory:notes}},
      });
      const code=await runDingtalkGateway(f.file,{
        env:{...process.env,BOTMUX_DINGTALK_ROOT:f.root,DINGTALK_TEST_SECRET:'fake'},
        startCore:async()=>{spawns++;return {pid:4321,credential:'x'.repeat(43),stop:async()=>{}};},
        proveCore:async()=>({bootId:'boot',binding:'binding'}),
        createGateway:()=>{throw new Error('must not run');},
      });
      expect(code).toBe(78);
      expect(spawns).toBe(0);
      expect(readDingtalkRuntime(join(f.botRoot,'runtime.json'))).toMatchObject({
        phase:'failed',reason:'configuration_or_state_unavailable',
      });
    } finally {f.cleanup();}
  });
});
