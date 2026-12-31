import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliRegistryStore } from '../src/core/bytedcli-registry-store.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import { createLegacyBytedcliRegistry, registryCustomPolicy } from '../src/core/bytedcli-registry-migration.js';
import { withBytedcliRegistrySync } from '../src/core/bytedcli-registry-context.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { parseBytedcliOperationPolicy } from '../src/core/bytedcli-operation-policy-config.js';
import { readBytedcliRegistryControl, validateBytedcliRegistryControl, applyBytedcliRegistryControl, rollbackBytedcliRegistryControl } from '../src/core/bytedcli-registry-control.js';
import { handleBytedcliConfigApi } from '../src/dashboard/bytedcli-config-api.js';
import { runBytedcliConfigCommand } from '../src/cli/bytedcli-config.js';
import { parseBytedcliCommandRegistry } from '../src/core/bytedcli-command-registry.js';
import { parseBytedcliExecResponse } from '../src/cli/bytedcli-exec-protocol.js';
import { matchBytedcliConfiguredBusinessCommand } from '../src/core/bytedcli-business-command-catalog.js';
import { matchSkillApi } from '../src/core/bytedcli-skill-api.js';

const roots:string[]=[];
afterEach(()=>{vi.unstubAllEnvs();for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});
function fixture(custom=false) {
  const root=mkdtempSync(join(tmpdir(),'bytedcli-registry-control-'));roots.push(root);
  const home=join(root,'.botmux');mkdirSync(home);
  const policy={schema:'botmux.bytedcli-operation-policy.v2',cliVersion:'0.199.0',catalogVersion:'2026-11-27.2',rules:{'slardar.web.data.list.mix-profile':'machine'},
    customCommands:custom?[{path:['old-service','inspect'],rule:'machine'}]:[]};
  const bots=[{larkAppId:'cli_fixture',triggerUserAuth:{enabled:true,bytecloudExecution:'read-machine-write-actor',bytedcliOperationPolicy:policy}},
    {larkAppId:'cli_disabled',triggerUserAuth:{enabled:false}}];
  const botsFile=join(home,'bots.json');writeFileSync(botsFile,JSON.stringify(bots));vi.stubEnv('BOTS_CONFIG',botsFile);
  const privateRoot=join(home,'host-authority','bytedcli-broker');
  const store=new BytedcliRegistryStore(privateRoot,()=>createLegacyBytedcliRegistry(privateRoot));
  return {root,store,botsFile,bots,policy};
}
function broaden(registry:ReturnType<typeof createBytedcliRegistrySeed>) {
  const next=structuredClone(registry);
  const command=next.business.find(c=>c.id==='slardar.web.data.list.mix-profile')! as any;
  command.flags['--ev-type']={type:'string',minLength:1,maxLength:256,pattern:'^[A-Za-z0-9][A-Za-z0-9_.:-]*$'};
  command.match={$op:'eq',args:[{$get:['values','--bid']},'mix_h5']};return next;
}
const slardar=(type:string)=>['slardar','web','data','list','--origin','https://slardar.bytedance.net','--bid','mix_h5','--env','production','--site-type','web',
  '--ev-type',type,'--start-time','1797490140','--end-time','1797493740','--filter-conditions-json',JSON.stringify({type:'and',children:[{type:'expression',field:'device_id',op:'eq',values:['123']}]}),
  '--metrics-json','["timestamp","device_id"]','--page-size','20','--order','asc'];
describe('configuration migration and control',()=>{
  it('keeps a legacy Flex registration when creating the host registry', () => {
    const f = fixture();
    const path = ['slardar', 'web', 'flex', 'config', 'get'];
    const declaration = { path, rule: 'actor' };
    f.bots[0]!.triggerUserAuth.bytedcliOperationPolicy = {
      ...f.policy, customCommands: [declaration],
    };
    writeFileSync(f.botsFile, JSON.stringify(f.bots));

    const { registry } = readBytedcliRegistryControl(f.store);
    expect(registry.custom).toContainEqual(expect.objectContaining({
      botAppId: 'cli_fixture', declaration,
    }));
    expect(registry.business.some(command => command.path.join(' ') === path.join(' '))).toBe(false);
  });

  it('refuses stale administrator save and rollback previews after A-B-A', () => {
    const f = fixture(), initial = readBytedcliRegistryControl(f.store), active = f.store.read();
    const changed = f.store.apply(broaden(active.registry), active.revision);
    f.store.rollback(active.revision, changed.revision);
    expect(f.store.read().revision).toBe(active.revision);
    expect(() => applyBytedcliRegistryControl(broaden(initial.registry), initial.revision, f.store)).toThrow('config_changed');
    expect(() => rollbackBytedcliRegistryControl(active.revision, initial.revision, f.store)).toThrow('config_changed');
    expect(readBytedcliRegistryControl(f.store).revision).not.toBe(initial.revision);
  });

  it('exposes the raw store revision for history markers and no-ops rollback to the active version', () => {
    const f = fixture();
    const control = readBytedcliRegistryControl(f.store);
    const active = f.store.read();
    // The control CAS revision is a digest that includes activation/policies;
    // history rows are keyed by the raw content revision, so the UI needs both.
    expect(control.storeRevision).toBe(active.revision);
    expect(control.history[0]?.revision).toBe(active.revision);
    expect(control.revision).not.toBe(active.revision);
    const before = f.store.read();
    const rolled = f.store.rollback(active.revision, active.revision);
    expect(rolled.activationGeneration).toBe(before.activationGeneration);
    expect(rolled.activationRevision).toBe(before.activationRevision);
  });

  it('validates prefix routes according to their runtime disambiguation semantics', () => {
    const t = structuredClone(createBytedcliRegistrySeed()) as any;
    const template = t.business[0];
    const mk = (id: string, path: string[], extra: Record<string, unknown> = {}) =>
      ({ ...structuredClone(template), id, path, aliases: [], match: undefined, validate: undefined, normalize: undefined,
        readRequiresCatalogProof: undefined, flags: {}, required: [], positional: [], inputFlags: [], ...extra });
    // Different IDs in the business matcher still reject an unconditional collision.
    const bothUncond = structuredClone(t);
    bothUncond.business.push(mk('prefix.future', ['future']), mk('prefix.future.lookup', ['future', 'lookup']));
    expect(() => parseBytedcliCommandRegistry(bothUncond)).toThrow('ambiguous_command_declaration');
    const oneCond = structuredClone(t);
    oneCond.business.push(mk('prefix.future', ['future']),
      mk('prefix.future.lookup', ['future', 'lookup'], { match: { $literal: true } }));
    expect(() => parseBytedcliCommandRegistry(oneCond)).toThrow('ambiguous_command_declaration');

    // Same-declaration aliases are valid: runtime chooses the longest matching
    // path before validating positionals, regardless of the shared condition.
    for (const [id, root, conditional] of [['self.future', 'future', false], ['self.future.cond', 'sfuture', true]] as const) {
      for (const longerFirst of [false, true]) {
        const candidate = structuredClone(t);
        candidate.business.push(mk(id, longerFirst ? [root, 'lookup'] : [root], {
          aliases: [longerFirst ? [root] : [root, 'lookup']], ...(conditional ? { match: { $literal: true } } : {}),
        }));
        const parsed = parseBytedcliCommandRegistry(candidate);
        expect(matchBytedcliConfiguredBusinessCommand([root, 'lookup'], parsed.business)?.entry.id).toBe(id);
      }
    }

    // Different conditional IDs retain the exact-path rule: runtime rejects
    // overlapping true gates rather than guessing an exclusive interpretation.
    const bothCond = structuredClone(t);
    const gate = { $op: 'eq', args: [{ $get: ['values', '--x'] }, 'a'] };
    bothCond.business.push(mk('cond.future', ['cfuture'], { match: gate }),
      mk('cond.future.lookup', ['cfuture', 'lookup'], { match: gate }));
    expect(() => parseBytedcliCommandRegistry(bothCond)).not.toThrow();

    // Same-ID API invocations are valid in either order: only the longer path
    // fully parses, so runtime has exactly one successful candidate.
    const apiSeed = structuredClone(createBytedcliRegistrySeed()) as any;
    const apiTemplate = apiSeed.apis[0];
    const inv = (path: string[]) => ({ path, aliases: [], flags: {}, required: [], input: {}, argv: ['managed', 'long'] });
    const orders = [
      [['api', 'foo'], ['api', 'foo', 'bar']],
      [['api', 'foo', 'bar'], ['api', 'foo']],
    ];
    for (const order of orders) {
      const apiReg = structuredClone(apiSeed);
      apiReg.business = []; apiReg.custom = [];
      apiReg.apis = [{ ...structuredClone(apiTemplate), input: true, invocations: order.map(inv) }];
      const parsed = parseBytedcliCommandRegistry(apiReg);
      expect(matchSkillApi(['api', 'foo', 'bar'], {}, parsed.apis)?.argv).toEqual(['managed', 'long']);
    }

    // Legacy grammar keeps ordered matching and therefore retains the prefix ban.
    const grammarPrefix = structuredClone(t);
    grammarPrefix.business = []; grammarPrefix.apis = []; grammarPrefix.custom = [];
    grammarPrefix.grammar.entries[0].path = ['future'];
    grammarPrefix.grammar.entries[0].aliases = [['future', 'lookup']];
    expect(() => parseBytedcliCommandRegistry(grammarPrefix)).toThrow('ambiguous_command_declaration');
  });

  it('preserves deterministic API-before-business precedence for cross-family prefixes', () => {
    const registry = structuredClone(createBytedcliRegistrySeed()) as any;
    const business = registry.business.find((row: any) => row.id === 'slardar.web.data.list.mix-profile');
    business.match = undefined; registry.business = [business];
    const api = structuredClone(registry.apis[0]);
    api.input = true;
    api.invocations = [{ path: ['slardar', 'web', 'data', 'list', 'custom'], aliases: [], flags: {}, required: [],
      match: { $literal: true }, input: {}, argv: ['api', 'custom'] }];
    registry.apis = [api]; registry.custom = [];
    const parsed = parseBytedcliCommandRegistry(registry);
    withBytedcliRegistrySync(parsed, () => {
      expect(parseBytedcliOperation(slardar('view')).id).toBe(business.id);
      expect(parseBytedcliOperation(['slardar', 'web', 'data', 'list', 'custom']).id).toBe(api.id);
    });
    // The reverse direction is not safe: the shorter high-priority API path
    // captures the longer business invocation and fails its own word count.
    const reversed = structuredClone(registry);
    reversed.business[0].path = ['slardar', 'web', 'data', 'list', 'extended'];
    reversed.apis[0].invocations[0].path = ['slardar', 'web', 'data', 'list'];
    expect(() => parseBytedcliCommandRegistry(reversed)).toThrow('ambiguous_command_declaration');
  });

  it('enforces configured Git parameter restrictions for native and alias bundle inputs',()=>{
    const original=createBytedcliRegistrySeed(),raw=structuredClone(original) as any;
    raw.grammar.adapters[0].allowedFlags=raw.grammar.adapters[0].allowedFlags.filter((flag:string)=>flag!=='--body-file');
    const restricted=parseBytedcliCommandRegistry(raw),flags=['--repo','org/repo','--branch','main','--commit','a'.repeat(40)];
    const inputs={files:[{id:'bundle',dataBase64:'b2s='}]};
    for(const path of [['git','push'],['botmux-git','push']]) {
      const argv=[...path,...flags,'--body-file','bundle'];
      withBytedcliRegistrySync(original,()=>expect(parseBytedcliOperation(argv,inputs)).toMatchObject({id:'git.push',execution:'host-git',
        stagedInputs:[{flag:'--body-file',encoding:'binary'}]}));
      withBytedcliRegistrySync(restricted,()=>{
        expect(()=>parseBytedcliOperation(argv,inputs)).toThrow();
        expect(parseBytedcliOperation([...path,...flags])).toMatchObject({id:'git.push',stagedInputs:[]});
      });
    }
  });
  it('rejects IDs that cannot cross the execution wire and bounds help IDs for long configured paths',()=>{
    const registry=structuredClone(createBytedcliRegistrySeed()) as any;
    registry.business[0].id='a'.repeat(129);expect(()=>parseBytedcliCommandRegistry(registry)).toThrow();
    registry.business[0].id='a'.repeat(128);registry.business[0].path=['p'.repeat(128),'q'.repeat(128)];registry.business[0].aliases=[];
    const parsed=parseBytedcliCommandRegistry(registry);
    withBytedcliRegistrySync(parsed,()=>{
      const operation=parseBytedcliOperation([...registry.business[0].path,'--help']);
      expect(operation.id.length).toBeLessThanOrEqual(128);
      expect(parseBytedcliExecResponse({schema:'botmux.bytedcli-exec.v1',requestId:'bounded-help',operationId:operation.id,operationEffect:'help',
        effectiveIdentity:{kind:'none'},outcome:'completed',stdoutBase64:'',stderrBase64:'',exitCode:0})).toMatchObject({operationId:operation.id});
    });
  });
  it('keeps configurable Git paths and differently sized aliases reparsable with immutable input offsets',()=>{
    const registry=structuredClone(createBytedcliRegistrySeed()) as any;
    registry.grammar.adapters[0].path=['configured-git','upload','bundle'];registry.grammar.adapters[0].aliases=[['upload-git']];
    const parsed=parseBytedcliCommandRegistry(registry);
    withBytedcliRegistrySync(parsed,()=>{
      const inputs={files:[{id:'bundle',dataBase64:'b2s='}]};
      const operation=parseBytedcliOperation(['upload-git','--repo','org/repo','--branch','main','--commit','a'.repeat(40),'--body-file','bundle'],inputs);
      // Bun 1.4.4 的 toMatchObject 内嵌 arrayContaining 会把 matcher 写回接收
      // 对象、污染后续属性读取；数组断言单独对 operation.argv 做。
      expect(operation).toMatchObject({id:'git.push',execution:'host-git'});
      expect(operation.argv).toEqual(expect.arrayContaining(['configured-git','upload','bundle']));
      expect(operation.argv[operation.stagedInputs[0].argvIndex]).toBe('bundle');
      expect(parseBytedcliOperation(operation.argv,inputs)).toEqual(operation);
      expect(()=>parseBytedcliOperation(['botmux-git','push','--repo','org/repo','--branch','main','--commit','a'.repeat(40)])).toThrow();
    });
  });
  it('rejects business, API and manual routes shadowed by a legacy grammar or Git adapter',()=>{
    for(const target of ['business','apis','custom']) {
      const registry=structuredClone(createBytedcliRegistrySeed()) as any;
      if(target==='business')registry.business.push({...registry.business[0],id:'future.overlap',path:['codebase','repo','list'],aliases:[]});
      if(target==='apis')registry.apis[0].invocations[0].path=['git','push'];
      if(target==='custom')registry.custom.push({id:'future.overlap',declaration:{path:['codebase','repo','list'],rule:'machine'}});
      expect(()=>parseBytedcliCommandRegistry(registry)).toThrow('ambiguous_command_declaration');
    }
  });
  it.each(['apply','rollback'] as const)('refuses %s if an old client changes identity after preview but before activation',action=>{
    const f=fixture(true),initial=readBytedcliRegistryControl(f.store);
    const selected=action==='rollback'?applyBytedcliRegistryControl(broaden(initial.registry),initial.revision,f.store):initial;
    const original=f.store[action].bind(f.store);
    vi.spyOn(f.store,action).mockImplementation(((...args:any[])=>{
      (f.bots[0].triggerUserAuth!.bytedcliOperationPolicy!.customCommands[0] as any).rule='actor';
      writeFileSync(f.botsFile,JSON.stringify(f.bots));return (original as any)(...args);
    }) as any);
    const before=f.store.read().revision;
    expect(()=>action==='apply'?applyBytedcliRegistryControl(broaden(selected.registry),selected.revision,f.store)
      :rollbackBytedcliRegistryControl(initial.history[0].revision,selected.revision,f.store)).toThrow('config_changed');
    expect(f.store.read().revision).toBe(before);
  });
  it('migrates complete defaults once, retains scoped declarations, and does not change Bot settings',()=>{
    const f=fixture(true),before=readFileSync(f.botsFile,'utf8'),first=readBytedcliRegistryControl(f.store),again=readBytedcliRegistryControl(f.store);
    expect(first.revision).toBe(again.revision);expect(first.migration.state).toBe('migrated');
    expect(first.registry.custom).toContainEqual(expect.objectContaining({botAppId:'cli_fixture',declaration:expect.objectContaining({path:['old-service','inspect'],rule:'machine'})}));
    expect(readFileSync(f.botsFile,'utf8')).toBe(before);expect(first.registry.business.length).toBeGreaterThan(0);expect(first.registry.apis.length).toBeGreaterThan(0);
    expect(f.store.history()).toHaveLength(1);
  });
  it('validates without publishing, applies every event type through configuration, and preserves query boundaries',()=>{
    const f=fixture(),initial=readBytedcliRegistryControl(f.store),next=broaden(initial.registry);
    expect(validateBytedcliRegistryControl(next,f.store).changes).toContainEqual(expect.objectContaining({id:'slardar.web.data.list.mix-profile',kind:'changed'}));
    expect(readBytedcliRegistryControl(f.store).revision).toBe(initial.revision);
    const applied=applyBytedcliRegistryControl(next,initial.revision,f.store);
    withBytedcliRegistrySync(applied.registry,()=>{
      for(const type of ['view','http','js_error','resource_error','custom','future_event']) {
        expect(parseBytedcliOperation(slardar(type))).toMatchObject({id:'slardar.web.data.list.mix-profile',effect:'read'});
      }
      for(const [flag,value]of [['--end-time','1797493741'],['--page-size','21'],['--origin','https://other.example'],['--metrics-json','["private_metric"]']]) {
        const args=slardar('resource_error');args[args.indexOf(flag)+1]=value;expect(()=>parseBytedcliOperation(args)).toThrow();
      }
    });
    expect(()=>applyBytedcliRegistryControl(next,initial.revision,f.store)).toThrow('config_changed');
    const restored=rollbackBytedcliRegistryControl(initial.history[0].revision,applied.revision,f.store);
    withBytedcliRegistrySync(restored.registry,()=>expect(parseBytedcliOperation(slardar('resource_error')).effect).toBe('unknown'));
  });
  it('rejects deleting a declaration still referenced by Bot identity rules',()=>{
    const f=fixture(),initial=readBytedcliRegistryControl(f.store);const next=structuredClone(initial.registry);
    (next as any).business=next.business.filter(c=>c.id!=='slardar.web.data.list.mix-profile');
    expect(()=>validateBytedcliRegistryControl(next,f.store)).toThrow();expect(readBytedcliRegistryControl(f.store).revision).toBe(initial.revision);
  });
  it('detects an old-client edit between preview and apply',()=>{
    const f=fixture(true),initial=readBytedcliRegistryControl(f.store);
    (f.bots[0].triggerUserAuth!.bytedcliOperationPolicy!.customCommands[0] as any).rule='actor';writeFileSync(f.botsFile,JSON.stringify(f.bots));
    expect(()=>applyBytedcliRegistryControl(initial.registry,initial.revision,f.store)).toThrow('config_changed');
    expect(readBytedcliRegistryControl(f.store).registry.custom![0].declaration.rule).toBe('actor');
  });
  it('keeps new scoped declarations while a legacy client edits one old identity, and does not resurrect deleted rows',()=>{
    const f=fixture(true),initial=readBytedcliRegistryControl(f.store),next=structuredClone(initial.registry);
    (next as any).custom.push({id:'new.inspect',botAppId:'cli_fixture',declaration:{path:['new-service','inspect'],rule:'machine'}});
    const applied=applyBytedcliRegistryControl(next,initial.revision,f.store);
    const changed={...f.policy,customCommands:[{path:['old-service','inspect'],rule:'actor'}]};
    withBytedcliRegistrySync(applied.registry,()=>{
      const effective=registryCustomPolicy(applied.registry,parseBytedcliOperationPolicy(changed),'cli_fixture');
      expect(effective!.customCommands).toEqual(expect.arrayContaining([{path:['old-service','inspect'],rule:'actor'},{path:['new-service','inspect'],rule:'machine'}]));
    });
    const removed=structuredClone(applied.registry);(removed as any).custom=removed.custom!.filter(r=>r.id==='new.inspect');
    const selected=applyBytedcliRegistryControl(removed,applied.revision,f.store);
    expect(readBytedcliRegistryControl(f.store).registry.custom!.map(r=>r.declaration.path)).toEqual([['new-service','inspect']]);
    expect(selected.registry.custom).toHaveLength(1);
  });
  it('offers a non-writing migration preview and full configuration export through the host CLI',()=>{
    const f=fixture(true);let output='';expect(runBytedcliConfigCommand(['migrate','--dry-run'],s=>output=s,f.store)).toBe(0);
    expect(JSON.parse(output)).toMatchObject({valid:true,dryRun:true});expect(readdirSync(join(f.root,'.botmux'))).toEqual(['bots.json']);
    expect(runBytedcliConfigCommand(['export','--json'],s=>output=s,f.store)).toBe(0);expect(JSON.parse(output).schema).toBe('botmux.bytedcli-command-registry.v3');
  });
});
describe('host-admin configuration API',()=>{
  it.each(['save', 'rollback'] as const)('returns a conflict for a stale %s after A-B-A', async action => {
    const f = fixture(), initial = readBytedcliRegistryControl(f.store), active = f.store.read();
    const changed = f.store.apply(broaden(active.registry), active.revision);
    f.store.rollback(active.revision, changed.revision);
    const res = response();
    await handleBytedcliConfigApi({ method: action === 'save' ? 'PUT' : 'POST' } as any, res,
      new URL(action === 'save' ? 'http://fixture/api/bytedcli-config' : 'http://fixture/api/bytedcli-config/rollback'),
      { hostAdmin: true, csrfValid: true, store: f.store,
        readBody: async () => ({ registry: broaden(initial.registry), revision: active.revision, expectedRevision: initial.revision }) });
    expect(res.status).toBe(409); expect(res.body.error).toBe('config_changed');
    expect(f.store.read().revision).toBe(active.revision);
  });

  function response(){const res:any={writeHead:(status:number)=>res.status=status,end:(text:string)=>res.body=JSON.parse(text)};return res;}
  it('requires host-admin and CSRF access before reading or writing configuration',async()=>{
    const f=fixture(),readBody=vi.fn(async()=>({}));const res=response();
    await handleBytedcliConfigApi({method:'GET'} as any,res,new URL('http://fixture/api/bytedcli-config'),{hostAdmin:false,csrfValid:false,readBody,store:f.store});
    expect(res.status).toBe(403);expect(readBody).not.toHaveBeenCalled();
    await handleBytedcliConfigApi({method:'PUT'} as any,res,new URL('http://fixture/api/bytedcli-config'),{hostAdmin:true,csrfValid:false,readBody,store:f.store});
    expect(res.status).toBe(403);expect(readBody).not.toHaveBeenCalled();
  });
  it('returns complete snapshots, validates drafts, preserves CAS conflicts and rejects malformed grammar',async()=>{
    const f=fixture(),initial=readBytedcliRegistryControl(f.store),res=response();
    await handleBytedcliConfigApi({method:'GET'} as any,res,new URL('http://fixture/api/bytedcli-config'),{hostAdmin:true,csrfValid:true,readBody:async()=>({}),store:f.store});
    expect(res.status).toBe(200);expect(res.body.registry.schema).toBe('botmux.bytedcli-command-registry.v3');
    await handleBytedcliConfigApi({method:'PUT'} as any,res,new URL('http://fixture/api/bytedcli-config'),{hostAdmin:true,csrfValid:true,
      readBody:async()=>({registry:broaden(initial.registry),expectedRevision:'stale'}),store:f.store});expect(res.status).toBe(409);
    const bad=structuredClone(initial.registry);delete (bad.grammar as any).commonFlags;
    await handleBytedcliConfigApi({method:'POST'} as any,res,new URL('http://fixture/api/bytedcli-config/validate'),{hostAdmin:true,csrfValid:true,
      readBody:async()=>({registry:bad}),store:f.store});expect(res.status).toBe(400);expect(readBytedcliRegistryControl(f.store).revision).toBe(initial.revision);
  });
});
