import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { createBytedcliRegistrySeed } from './bytedcli-registry-seed.js';
import { parseBytedcliCommandRegistry } from './bytedcli-command-registry.js';
import { parseBytedcliOperationPolicy } from './bytedcli-operation-policy-config.js';
import { withBytedcliRegistrySync } from './bytedcli-registry-context.js';
import type { BytedcliCommandRegistry } from './bytedcli-config-types.js';

/** Convert declarations only. No application secrets or live grants enter the asset. */
export function createLegacyBytedcliRegistry(privateRoot:string):BytedcliCommandRegistry {
  const seed=createBytedcliRegistrySeed();
  const custom:NonNullable<BytedcliCommandRegistry['custom']>[number][]=[];
  const legacyCustomSources:Record<string,string>={};
  const legacyCustomBaseline:Record<string,NonNullable<ReturnType<typeof parseBytedcliOperationPolicy>>['customCommands']>={};
  const add=(raw:unknown,botAppId?:string)=>withBytedcliRegistrySync(seed,()=>{
    // A scope with no legacy policy at all (missing global file, or a bot without
    // bytedcliOperationPolicy) has no legacy declarations to fingerprint or
    // merge-track. Registering a source key here would both invent an empty
    // baseline and, for non-`cli_*` local bot IDs, fail the registry key schema.
    if(raw===undefined||raw===null)return;
    const policy=parseBytedcliOperationPolicy(raw);
    legacyCustomSources[botAppId??'global']=legacyCustomFingerprint(policy?.customCommands);
    legacyCustomBaseline[botAppId??'global']=policy?.customCommands??[];
    for(const declaration of policy?.customCommands??[]) {
      const digest=createHash('sha256').update(JSON.stringify([botAppId??null,declaration])).digest('hex');
      custom.push({id:'legacy.custom.'+digest,...(botAppId?{botAppId}:{}),declaration});
    }
  });
  const read=(file:string)=>{try{return JSON.parse(readFileSync(file,'utf8'));}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw e;}};
  add(read(join(privateRoot,'policy','operation-policy.json')));
  const bots=read(process.env.BOTS_CONFIG??join(dirname(dirname(privateRoot)),'bots.json'));
  if(bots!==undefined) {
    if(!Array.isArray(bots))throw new Error('invalid_registry_migration_bots');
    for(const bot of bots)if(typeof bot?.larkAppId==='string')add(bot.triggerUserAuth?.bytedcliOperationPolicy,bot.larkAppId);
  }
  // A host may have registered Flex get before it entered the shipped
  // catalog. Keep that explicit policy during its first registry migration.
  const business = seed.business.filter(entry => entry.id !== 'slardar.web.flex.config.get.mix-profile'
    || !custom.some(row => row.declaration.path.join(' ') === entry.path.join(' ')));
  return parseBytedcliCommandRegistry({...seed,business,custom,legacyCustomSources,legacyCustomBaseline});
}

export function legacyCustomFingerprint(rows:unknown):string {
  return createHash('sha256').update(JSON.stringify(rows??[])).digest('hex');
}
export function registryCustomPolicy(registry:BytedcliCommandRegistry|undefined,policy:ReturnType<typeof parseBytedcliOperationPolicy>,botAppId?:string) {
  if(!registry)return policy;
  const scope=botAppId??'global';
  // A changed legacy source is an explicit old-client edit. Otherwise the
  // migrated registry owns the declaration, including deletions.
  const baseline=registry.legacyCustomSources?.[scope];
  const byPath=new Map((registry.custom??[]).filter(row=>row.botAppId===botAppId).map(row=>[row.declaration.path.join(' '),row.declaration]));
  if(baseline!==undefined&&baseline!==legacyCustomFingerprint(policy?.customCommands)
    ||baseline===undefined&&policy?.customCommands?.length) {
    const old=new Map((registry.legacyCustomBaseline?.[scope]??[]).map(row=>[row.path.join(' '),row]));
    const current=new Map((policy?.customCommands??[]).map(row=>[row.path.join(' '),row]));
    for(const path of new Set([...old.keys(),...current.keys()]))if(JSON.stringify(old.get(path))!==JSON.stringify(current.get(path))) {
      const replacement=current.get(path);if(replacement)byPath.set(path,replacement);else byPath.delete(path);
    }
  }
  const customCommands=[...byPath.values()].sort((a,b)=>a.path.join(' ').localeCompare(b.path.join(' ')));
  if(!policy&&!customCommands.length)return undefined;
  return parseBytedcliOperationPolicy({schema:'botmux.bytedcli-operation-policy.v2',cliVersion:registry.cliVersion,catalogVersion:registry.catalogVersion,
    rules:policy?.rules??{},customCommands});
}
