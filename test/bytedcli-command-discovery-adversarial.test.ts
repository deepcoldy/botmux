import React from 'react';
import TestRenderer, {act} from 'react-test-renderer';
import {afterEach, expect, it, vi} from 'vitest';
import {mkdtempSync, readdirSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {IncomingMessage, ServerResponse} from 'node:http';
import {Socket} from 'node:net';
import {BytedcliBroker} from '../src/core/bytedcli-broker.js';
import {discoverBytedcliCommand, parseBytedcliCommandHelp} from '../src/core/bytedcli-command-discovery.js';
import type {BytedcliTrustedCli} from '../src/core/bytedcli-broker-process.js';
import {BytedcliCommandRuleEditor} from '../src/dashboard/web/bytedcli-command-rule-editor.js';
import {BYTEDCLI_COMMAND_DISCOVERY_SCHEMA, type BytedcliCommandDiscovery} from '../src/core/bytedcli-command-discovery-protocol.js';
import {BOT_PROXY_ROUTES,handleDaemonProxyRoute} from '../src/dashboard/daemon-proxy-routes.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const path=['new-service','inspect'];
const nativeHelp={status:'success',data:{help:{path:'bytedcli new-service inspect',options:[],arguments:[],subcommands:[],global_options:[]}}};
const result:BytedcliCommandDiscovery={schema:BYTEDCLI_COMMAND_DISCOVERY_SCHEMA,cliVersion:'0.199.0',path,description:'',parameters:{flags:[],positionals:[]},warnings:[]};
const root=()=>mkdtempSync(join(tmpdir(),'command-discovery-adversarial-'));
const cli:BytedcliTrustedCli={executable:'/trusted/node',path:'/usr/bin:/bin',version:'0.199.0',stillCurrent:()=>true};
const childResult=()=>({stdout:Buffer.from(JSON.stringify(nativeHelp)),stderr:Buffer.alloc(0),exitCode:0});
const brokerDeps=(discoverCommand:any)=>({discoverCommand,authority:async()=>{throw Error('business authority must not be used');},
  executor:{execute:async()=>{throw Error('business execution must not be used');},retireSession:async()=>{},close:async()=>{}}} as any);
// Settle every currently queued promise continuation. Explicit gates (not fake
// timer promises) drive sequencing, so this stays engine-neutral on vitest/bun.
const drain=async(rounds=50)=>{for(let n=0;n<rounds;n++)await Promise.resolve();};
const gate=<T,>()=>{let resolve!: (value:T)=>void;const promise=new Promise<T>(r=>{resolve=r;});return {promise,resolve};};
afterEach(()=>vi.useRealTimers());

it('rejects a cancellation that arrives as real help resolves, before the broker publishes metadata',async()=>{
  const privateRoot=root(),request=new AbortController();
  const runGate=gate<void>();
  const broker=new BytedcliBroker(brokerDeps((_path:any,signal:AbortSignal)=>{
    const help=discoverBytedcliCommand(path,{privateRoot,trustedCli:async()=>cli,
      run:async()=>{await runGate.promise;return childResult();}},signal);
    // Cancellation is queued at the exact provider/broker hand-off, after the
    // provider's own final signal check and before the broker await resumes.
    void help.then(()=>request.abort());
    return help;
  }));
  const discovery=broker.discoverCommand(path,request.signal).then(value=>({value}),error=>({error}));
  try {
    runGate.resolve();
    await drain();
    expect(request.signal.aborted).toBe(true);
    expect(await discovery).toMatchObject({error:{message:'cancelled'}});
    expect(readdirSync(privateRoot)).toEqual([]);
  }finally{await broker.close();rmSync(privateRoot,{recursive:true,force:true});}
});

it('keeps parallel-read slots owned through an interrupted trusted probe, then releases them after cleanup',async()=>{
  const privateRoot=root(),requests=[new AbortController(),new AbortController()];
  const cliGate=gate<BytedcliTrustedCli>();
  const broker=new BytedcliBroker(brokerDeps((_path:any,signal:AbortSignal)=>discoverBytedcliCommand(path,{privateRoot,
    trustedCli:()=>cliGate.promise,
    run:async invocation=>{if(invocation.signal.aborted)throw {code:'cancelled'};return childResult();}},signal)));
  const first=broker.discoverCommand(path,requests[0]!.signal).catch(error=>error);
  const second=broker.discoverCommand(path,requests[1]!.signal).catch(error=>error);
  try {
    await drain();
    expect(readdirSync(privateRoot)).toHaveLength(2);
    requests[0]!.abort();
    await expect(broker.discoverCommand(path,new AbortController().signal)).rejects.toThrow('busy');
    cliGate.resolve(cli);
    expect((await first).message).toBe('cancelled');expect(await second).toEqual(result);
    expect(readdirSync(privateRoot)).toEqual([]);
    const third=broker.discoverCommand(path,new AbortController().signal);
    await expect(third).resolves.toEqual(result);
  }finally{await broker.close();rmSync(privateRoot,{recursive:true,force:true});}
});

it('aborts and joins metadata work during broker close without accepting a later read',async()=>{
  const privateRoot=root();let childStarted=false;
  const broker=new BytedcliBroker(brokerDeps((_path:any,signal:AbortSignal)=>discoverBytedcliCommand(path,{privateRoot,trustedCli:async()=>cli,
    run:async invocation=>new Promise((_resolve,reject)=>{childStarted=true;invocation.signal.addEventListener('abort',()=>reject({code:'cancelled'}),{once:true});})},signal)));
  const discovery=broker.discoverCommand(path,new AbortController().signal).catch(error=>error);
  try {
    await drain();expect(childStarted).toBe(true);
    let closed=false;const closing=broker.close().then(()=>{closed=true;});
    expect(broker.commandDiscoverySupported).toBe(false);expect(closed).toBe(false);
    await expect(broker.discoverCommand(path,new AbortController().signal)).rejects.toThrow('discovery_unavailable');
    await closing;
    expect((await discovery).message).toBe('cancelled');expect(closed).toBe(true);expect(readdirSync(privateRoot)).toEqual([]);
  }finally{rmSync(privateRoot,{recursive:true,force:true});}
});

it('imports native CamelCase and underscore positional labels into a usable declaration',()=>{
  // Actual 0.199.0 help uses instanceId, dataKeyName and id_or_name. A label
  // conversion must not change positional order or lose the required bit.
  const raw={status:'success',data:{help:{...nativeHelp.data.help,arguments:[
    {name:'id_or_name',required:true,variadic:false},{name:'instanceId',required:false,variadic:false},
  ]}}};
  const imported=parseBytedcliCommandHelp(path,raw,'0.199.0');
  expect(imported.parameters.positionals).toHaveLength(2);
  expect(imported.parameters.positionals[0]?.required).toBe(true);
  expect(imported.parameters.positionals[1]?.required).not.toBe(true);
});

it('locks manual parameters while a native import is running',async()=>{
  let renderer!:TestRenderer.ReactTestRenderer;
  const imported={...result,parameters:{flags:[{name:'--native',type:'string' as const}],positionals:[]}};
  const importGate=gate<BytedcliCommandDiscovery>();
  const control=(action:string)=>renderer.root.findByProps({'data-action':action});
  try {
    await act(async()=>{renderer=TestRenderer.create(React.createElement(BytedcliCommandRuleEditor,{disabled:false,supported:true,
      declarationsSupported:true,discoverySupported:true,onDiscover:()=>importGate.promise,
      onSave:async()=>true,children:()=>null}));});
    await act(async()=>control('bytedcli-rule-add').props.onClick());
    await act(async()=>control('bytedcli-rule-command').props.onChange({currentTarget:{value:path.join(' ')}}));
    await act(async()=>control('bytedcli-rule-parameters').props.onChange({currentTarget:{checked:true}}));
    await act(async()=>control('bytedcli-parameter-flag-add').props.onClick());
    await act(async()=>control('bytedcli-parameter-flag-0-name').props.onChange({currentTarget:{value:'--old'}}));
    await act(async()=>{void control('bytedcli-rule-discover').props.onClick();});
    expect(control('bytedcli-parameter-flag-0-name').props.disabled).toBe(true);
    importGate.resolve(imported);
    await act(async()=>drain());
    expect(control('bytedcli-parameter-flag-0-name').props.value).toBe('--native');
  }finally{if(renderer)await act(async()=>renderer.unmount());}
});

it('reports the full discovery deadline as timeout and clears partially completed probes',async()=>{
  vi.useFakeTimers();const privateRoot=root();
  const broker=new BytedcliBroker(brokerDeps((_path:any,signal:AbortSignal)=>discoverBytedcliCommand(path,{privateRoot,
    trustedCli:async()=>new Promise(resolve=>setTimeout(()=>resolve(cli),11_000)),
    run:async invocation=>new Promise((_resolve,reject)=>invocation.signal.addEventListener('abort',()=>reject({code:'cancelled'}),{once:true}))},signal)));
  const discovery=broker.discoverCommand(path,new AbortController().signal).catch(error=>error);
  try {
    await vi.advanceTimersByTimeAsync(25_000);
    expect((await discovery).message).toBe('timeout');
    expect(readdirSync(privateRoot)).toEqual([]);
  }finally{await broker.close();rmSync(privateRoot,{recursive:true,force:true});}
});

it('propagates a cancelled Dashboard discovery to the upstream help process',async()=>{
  const privateRoot=root();let helpSignal!:AbortSignal;
  const broker=new BytedcliBroker(brokerDeps((_path:any,signal:AbortSignal)=>discoverBytedcliCommand(path,{privateRoot,trustedCli:async()=>cli,
    run:async invocation=>new Promise((_resolve,reject)=>{helpSignal=invocation.signal;
      invocation.signal.addEventListener('abort',()=>reject({code:'cancelled'}),{once:true});})},signal)));
  const req=new IncomingMessage(new Socket());req.method='POST';
  const res=new ServerResponse(req);
  const proxy=handleDaemonProxyRoute(BOT_PROXY_ROUTES,req,res,new URL('http://dashboard.test/api/bots/cli_test/bytedcli-command-discovery'),{
    readJsonBody:async()=>({path}),isBodyTooLarge:()=>false,
    proxyToDaemon:async(_appId,_route,init)=>{
      try {const command=await broker.discoverCommand(path,init.signal??new AbortController().signal);return new Response(JSON.stringify({ok:true,command}));}
      catch(error){return new Response(JSON.stringify({ok:false,error:(error as Error).message}),{status:400});}
    },
  });
  try {
    await drain();expect(helpSignal).toBeDefined();
    req.emit('aborted');res.emit('close');await drain();
    expect(helpSignal.aborted).toBe(true);
  }finally{await broker.close();await proxy;req.destroy();rmSync(privateRoot,{recursive:true,force:true});}
});
