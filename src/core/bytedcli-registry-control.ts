import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseBytedcliCommandRegistry, bytedcliRegistryCatalog } from './bytedcli-command-registry.js';
import { BytedcliRegistryStore, compareBytedcliRegistries } from './bytedcli-registry-store.js';
import { createLegacyBytedcliRegistry, legacyCustomFingerprint, registryCustomPolicy } from './bytedcli-registry-migration.js';
import { parseBytedcliOperationPolicy } from './bytedcli-operation-policy-config.js';
import { withBytedcliRegistrySync } from './bytedcli-registry-context.js';
import type { BytedcliCommandRegistry } from './bytedcli-config-types.js';

const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function defaultBytedcliRegistryStore():BytedcliRegistryStore {
  const root=join(realpathSync(homedir()),'.botmux','host-authority','bytedcli-broker');
  return new BytedcliRegistryStore(root,()=>createLegacyBytedcliRegistry(root));
}
function legacyPolicies(store:BytedcliRegistryStore,registry:BytedcliCommandRegistry) {
  const read=(file:string)=>{try{return JSON.parse(readFileSync(file,'utf8'));}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw e;}};
  const result=new Map<string,ReturnType<typeof parseBytedcliOperationPolicy>>();
  return withBytedcliRegistrySync(registry,()=>{
    const globalFile=join(store.privateRoot,'policy','operation-policy.json');
    try{const stat=lstatSync(globalFile);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||(stat.mode&0o777)!==0o600
      ||process.getuid&&stat.uid!==process.getuid())throw new Error('unsafe_policy_file');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
    result.set('global',parseBytedcliOperationPolicy(read(globalFile)));
    const bots=read(process.env.BOTS_CONFIG??join(dirname(dirname(store.privateRoot)),'bots.json'));
    if(bots!==undefined&&!Array.isArray(bots))throw new Error('invalid_registry_migration_bots');
    for(const bot of bots??[])if(typeof bot.larkAppId==='string')result.set(bot.larkAppId,parseBytedcliOperationPolicy(bot.triggerUserAuth?.bytedcliOperationPolicy));
    return result;
  });
}
function effectiveRegistry(registry:BytedcliCommandRegistry,policies:ReturnType<typeof legacyPolicies>):BytedcliCommandRegistry {
  const existing=new Map((registry.custom??[]).map(row=>[JSON.stringify([row.botAppId??'global',row.declaration.path]),row]));
  const result=[...(registry.custom??[]).filter(row=>!policies.has(row.botAppId??'global'))];
  withBytedcliRegistrySync(registry,()=>{
    for(const [scope,policy]of policies) {
      const app=scope==='global'?undefined:scope;
      const selected=registryCustomPolicy(registry,policy,app);
      for(const declaration of selected?.customCommands??[]) {
        const old=existing.get(JSON.stringify([scope,declaration.path]));
        result.push({id:old?.id??'legacy.custom.'+digest([scope,declaration.path]),...(app?{botAppId:app}:{}),declaration});
      }
    }
  });
  return parseBytedcliCommandRegistry({...registry,custom:result});
}
function controlRevision(snapshot:Pick<ReturnType<BytedcliRegistryStore['read']>,'revision'|'activationRevision'>,policies:ReturnType<typeof legacyPolicies>) {
  return digest([snapshot.revision,snapshot.activationRevision,[...policies]]);
}
export function readBytedcliRegistryControl(store=defaultBytedcliRegistryStore()) {
  const snapshot=store.read();const policies=legacyPolicies(store,snapshot.registry);
  // `revision` is the control/CAS digest (store content + activation + legacy
  // policies); history rows are keyed by the raw store content revision, so
  // expose it separately for the UI's active-version marker.
  return {...snapshot,storeRevision:snapshot.revision,registry:effectiveRegistry(snapshot.registry,policies),revision:controlRevision(snapshot,policies),history:store.history()};
}
function referencedRegistry(store:BytedcliRegistryStore,registry:BytedcliCommandRegistry) {
  const policies=legacyPolicies(store,registry);
  const baseline:Record<string,readonly any[]>={},sources:Record<string,string>={};
  for(const [scope,policy]of policies){baseline[scope]=policy?.customCommands??[];sources[scope]=legacyCustomFingerprint(policy?.customCommands);}
  return {registry:parseBytedcliCommandRegistry({...registry,legacyCustomSources:sources,legacyCustomBaseline:baseline}),policies};
}
export function validateBytedcliRegistryControl(raw:unknown,store=defaultBytedcliRegistryStore()) {
  const registry=parseBytedcliCommandRegistry(raw);
  // Existing ID references must remain resolvable. Metadata drift is normalized
  // by the scoped policy parser, but missing command IDs are never discarded.
  referencedRegistry(store,registry);
  return {valid:true as const,registry,changes:compareBytedcliRegistries(readBytedcliRegistryControl(store).registry,registry)};
}
export function applyBytedcliRegistryControl(raw:unknown,expectedRevision:unknown,store=defaultBytedcliRegistryStore()) {
  if(typeof expectedRevision!=='string')throw new Error('config_changed');
  const snapshot=store.read();const current=legacyPolicies(store,snapshot.registry);
  if(controlRevision(snapshot,current)!==expectedRevision)throw new Error('config_changed');
  const prepared=referencedRegistry(store,parseBytedcliCommandRegistry(raw));
  if(digest([...prepared.policies])!==digest([...current]))throw new Error('config_changed');
  store.apply(prepared.registry,snapshot.revision,()=>{
    if(digest([...legacyPolicies(store,snapshot.registry)])!==digest([...current]))throw new Error('config_changed');
  },snapshot.activationRevision);
  return readBytedcliRegistryControl(store);
}
export function rollbackBytedcliRegistryControl(revision:unknown,expectedRevision:unknown,store=defaultBytedcliRegistryStore()) {
  if(typeof revision!=='string'||typeof expectedRevision!=='string')throw new Error('config_changed');
  const snapshot=store.read();const current=legacyPolicies(store,snapshot.registry);
  if(controlRevision(snapshot,current)!==expectedRevision)throw new Error('config_changed');
  referencedRegistry(store,store.inspectVersion(revision).registry);
  store.rollback(revision,snapshot.revision,()=>{
    if(digest([...legacyPolicies(store,snapshot.registry)])!==digest([...current]))throw new Error('config_changed');
  },snapshot.activationRevision);
  return readBytedcliRegistryControl(store);
}
export function bytedcliRegistryMigrationSummary(store=defaultBytedcliRegistryStore()) {
  const snapshot=readBytedcliRegistryControl(store);
  return {revision:snapshot.revision,migration:snapshot.migration,commands:bytedcliRegistryCatalog(snapshot.registry).length,
    customCommands:snapshot.registry.custom?.length??0};
}
