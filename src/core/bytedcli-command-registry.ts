import type { BytedcliCommandRegistry } from './bytedcli-config-types.js';
import { assertBytedcliConfigExpression, assertBytedcliConfigValueSchema } from './bytedcli-config-expression.js';
import { parseBytedcliCommandDeclaration } from './bytedcli-command-declaration.js';
import { compileBytedcliBusinessCatalog } from './bytedcli-business-command-catalog.js';
import { assertConfiguredSkillApiDefinitions } from './bytedcli-skill-api.js';
import { validateBytedcliOperationGrammar } from './bytedcli-operation-catalog.js';

export const BYTEDCLI_COMMAND_REGISTRY_SCHEMA = 'botmux.bytedcli-command-registry.v3' as const;
export const BYTEDCLI_REGISTRY_MAX_BYTES = 4 * 1024 * 1024;
const ownRecord = (raw: unknown): Record<string, any> => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(raw))) throw new Error('invalid_command_registry');
  for (const key of Reflect.ownKeys(raw)) {
    const d = Object.getOwnPropertyDescriptor(raw, key)!;
    if (typeof key !== 'string' || ['__proto__', 'constructor', 'prototype'].includes(key)
      || !d.enumerable || !Object.hasOwn(d, 'value')) throw new Error('invalid_command_registry');
  }
  return raw as Record<string, any>;
};
function fields(raw: unknown, allowed: readonly string[], required: readonly string[]) {
  const row = ownRecord(raw);
  if (Object.keys(row).some(k => !allowed.includes(k)) || required.some(k => !Object.hasOwn(row, k))) throw new Error('invalid_command_registry');
  return row;
}
const list = (raw: unknown, max = 512): any[] => {
  if (!Array.isArray(raw) || raw.length > max) throw new Error('invalid_command_registry');
  return raw;
};
const text = (raw: unknown, max = 1024): raw is string => typeof raw === 'string' && raw.length > 0 && raw.length <= max && !/[\x00-\x1f\x7f]/.test(raw);
function path(raw: unknown): void {
  const words=list(raw,16);
  if (!words.length || words.some((v: unknown) => !text(v, 128) || !/^[a-z][a-z0-9.-]*$/.test(v))) throw new Error('invalid_command_registry');
}
function schemas(raw: unknown): void {
  const rows = ownRecord(raw);
  if (Object.keys(rows).length > 128) throw new Error('invalid_command_registry');
  for (const [key, value] of Object.entries(rows)) {
    if (!/^--[a-z][a-z0-9.-]*$/.test(key)) throw new Error('invalid_command_registry');
    if (value !== true) assertBytedcliConfigValueSchema(value);
  }
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { for (const v of Object.values(value)) freeze(v); Object.freeze(value); }
  return value;
}
/** One validated source for all signatures; no executable callbacks in data. */
export function parseBytedcliCommandRegistry(raw: unknown): BytedcliCommandRegistry {
  const row = fields(raw, ['schema','cliVersion','catalogVersion','grammar','business','apis','custom','unmatched','legacyCustomSources','legacyCustomBaseline'],
    ['schema','cliVersion','catalogVersion','grammar','business','apis','unmatched']);
  if (row.schema !== BYTEDCLI_COMMAND_REGISTRY_SCHEMA || !text(row.cliVersion, 64) || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(row.cliVersion)
    || !text(row.catalogVersion, 128)) throw new Error('invalid_command_registry');
  if (new TextEncoder().encode(JSON.stringify(row)).length > BYTEDCLI_REGISTRY_MAX_BYTES) throw new Error('command_registry_limit');
  const ids = new Set<string>();
  const identifier = (id: unknown) => {
    if (!text(id, 128) || !/^[a-z][a-z0-9._:-]+$/.test(id) || ids.has(id)) throw new Error('invalid_command_registry');
    ids.add(id);
  };
  const grammar = ownRecord(row.grammar);
  const {adapters,...grammarData}=grammar;
  validateBytedcliOperationGrammar(grammarData,row.cliVersion,row.catalogVersion);
  if (grammar.schema !== 'botmux.bytedcli-operation-catalog.v1' || grammar.cliVersion !== row.cliVersion || grammar.catalogVersion !== row.catalogVersion) throw new Error('invalid_command_registry');
  const validators = ownRecord(grammar.validators);
  for (const entry of list(grammar.entries, 256)) {
    ownRecord(entry); identifier(entry.id); path(entry.path);
    if (!['read','write','auth','help'].includes(entry.effect)) throw new Error('invalid_command_registry');
    for (const p of list(entry.aliases)) path(p);
    for (const f of list(entry.flags, 128)) {
      ownRecord(f);
      if (!text(f.name,128) || !Object.hasOwn(validators,f.validator) || !['value','flag','optional-boolean'].includes(f.arity)) throw new Error('invalid_command_registry');
    }
  }
  for(const adapter of list(adapters??[],64)) {
    fields(adapter,['id','path','aliases','effect','allowedFlags','cliVersion','execution'],['id','path','aliases','effect','allowedFlags','execution']);
    identifier(adapter.id);path(adapter.path);for(const p of list(adapter.aliases,16))path(p);
    if(adapter.effect!=='write'||adapter.execution!=='host-git'||list(adapter.allowedFlags,64).some(f=>!['--repo','--branch','--commit','--body-file'].includes(f)))throw new Error('invalid_command_registry');
  }
  for (const entry of list(row.business)) {
    fields(entry, ['id','path','aliases','effect','execution','flags','flagAliases','required','positional','match','validate','normalize','condition','inputFlags','requiredRuntime','readRequiresCatalogProof'],
      ['id','path','aliases','effect','execution','flags','required','positional','condition','inputFlags']);
    identifier(entry.id); path(entry.path); for (const p of list(entry.aliases)) path(p);
    if(entry.readRequiresCatalogProof !== undefined && typeof entry.readRequiresCatalogProof !== 'boolean') throw new Error('invalid_command_registry');
    if (!['read','write'].includes(entry.effect) || !['isolated-native','host-api'].includes(entry.execution) || !text(entry.condition,4096)
      || entry.requiredRuntime !== undefined && !['db-cli','python3'].includes(entry.requiredRuntime)) throw new Error('invalid_command_registry');
    schemas(entry.flags);
    for (const key of list(entry.required,128)) if (!Object.hasOwn(entry.flags,key)) throw new Error('invalid_command_registry');
    for (const schema of list(entry.positional,16)) assertBytedcliConfigValueSchema(schema);
    for (const key of list(entry.inputFlags,16)) if (!['--file','--body-file','--attachment'].includes(key) || !Object.hasOwn(entry.flags,key)) throw new Error('invalid_command_registry');
    if (entry.match !== undefined) assertBytedcliConfigExpression(entry.match);
    if (entry.validate !== undefined) assertBytedcliConfigExpression(entry.validate);
    if (entry.normalize !== undefined) {
      const n=fields(entry.normalize,['values','positionals','outputValues'],[]);
      for (const key of ['values','outputValues']) if (n[key] !== undefined) for (const expr of Object.values(ownRecord(n[key]))) assertBytedcliConfigExpression(expr);
      if(n.positionals!==undefined)assertBytedcliConfigExpression(n.positionals);
    }
  }
  for (const entry of list(row.apis)) {
    fields(entry,['id','effect','realm','input','validate','request','invocations'],['id','effect','realm','input','request','invocations']);
    // Native aliases such as duty.plan.get share their declared operation ID.
    if (!ids.has(entry.id)) identifier(entry.id);
    if(!['read','write'].includes(entry.effect)||!['bytecloud','gdpr'].includes(entry.realm))throw new Error('invalid_command_registry');
    assertBytedcliConfigValueSchema(entry.input); assertBytedcliConfigExpression(entry.request);
    if(entry.validate!==undefined)assertBytedcliConfigExpression(entry.validate);
    for(const invocation of list(entry.invocations,64)) {
      fields(invocation,['path','aliases','flags','required','match','input','argv','jsonSource','passthroughFlags'],['path','flags','required','input','argv']);
      path(invocation.path);for(const p of list(invocation.aliases??[]))path(p); schemas(invocation.flags);
      for(const key of list(invocation.required,128))if(!Object.hasOwn(invocation.flags,key))throw new Error('invalid_command_registry');
      for(const key of ['match','input','argv'])if(invocation[key]!==undefined)assertBytedcliConfigExpression(invocation[key]);
      if(invocation.jsonSource!==undefined){const s=fields(invocation.jsonSource,['flag','fileFlag'],['flag']);if(!Object.hasOwn(invocation.flags,s.flag)||s.fileFlag!==undefined&&!Object.hasOwn(invocation.flags,s.fileFlag))throw new Error('invalid_command_registry');}
    }
  }
  for(const entry of list(row.custom??[])) {
    fields(entry,['id','botAppId','declaration'],['id','declaration']); identifier(entry.id);
    if(entry.botAppId!==undefined&&!/^cli_[A-Za-z0-9_-]+$/.test(entry.botAppId))throw new Error('invalid_command_registry');
    parseBytedcliCommandDeclaration(entry.declaration);
  }
  compileBytedcliBusinessCatalog(row.business);
  assertConfiguredSkillApiDefinitions(row.apis);
  type RouteFamily = 'grammar' | 'adapter' | 'business' | 'api';
  const routes=new Map<string,{id:string;conditional:boolean;family:RouteFamily}[]>();
  const route=(p:readonly string[],id:string,conditional:boolean,family:RouteFamily)=>{const key=p.join(' ');const seen=routes.get(key)??[];
    if(seen.some(previous=>previous.id!==id&&(!previous.conditional||!conditional)))throw new Error('ambiguous_command_declaration');
    seen.push({id,conditional,family});routes.set(key,seen);};
  for(const command of grammar.entries)for(const p of [command.path,...command.aliases])route(p,command.id,false,'grammar');
  for(const command of adapters??[])for(const p of [command.path,...command.aliases])route(p,command.id,false,'adapter');
  for(const command of row.business)for(const p of [command.path,...command.aliases])route(p,command.id,command.match!==undefined,'business');
  for(const command of row.apis)for(const invocation of command.invocations)for(const p of [invocation.path,...invocation.aliases??[]])route(p,command.id,invocation.match!==undefined,'api');
  // Prefix validation follows actual family precedence (adapter → API → grammar
  // → business). A higher-priority LONGER route is safe: the shorter lower-
  // priority route is reached only when the longer route does not fully match.
  // A higher-priority SHORTER prefix instead captures the longer invocation and
  // fails its own exact word count, making the lower route unreachable.
  // Within business/API, same-ID alternatives are resolved at runtime (longest
  // business path; unique fully parsed API candidate), so only different-ID
  // routes that can unconditionally collide are rejected here. Grammar/adapter
  // matching keeps the legacy ordered behavior and rejects all same-ID prefixes.
  const familyPriority:Record<RouteFamily,number>={adapter:0,api:1,grammar:2,business:3};
  for(const [key,seen]of routes){
    const words=key.split(' ');
    for(let length=1;length<words.length;length++){
      const prefix=routes.get(words.slice(0,length).join(' '));if(!prefix)continue;
      for(const longer of seen)for(const shorter of prefix){
        if(longer.family!==shorter.family){
          if(familyPriority[longer.family]<familyPriority[shorter.family])continue;
          throw new Error('ambiguous_command_declaration');
        }
        if(longer.id===shorter.id){
          if(longer.family==='business'||longer.family==='api')continue;
          throw new Error('ambiguous_command_declaration');
        }
        if(!longer.conditional||!shorter.conditional)throw new Error('ambiguous_command_declaration');
      }
    }
  }
  for(const command of row.custom??[])if(routes.has(command.declaration.path.join(' ')))throw new Error('ambiguous_command_declaration');
  if(row.legacyCustomSources!==undefined)for(const [key,value] of Object.entries(ownRecord(row.legacyCustomSources))) {
    if(!/^(?:global|cli_[A-Za-z0-9_-]+)$/.test(key)||typeof value!=='string'||!/^[a-f0-9]{64}$/.test(value))throw new Error('invalid_command_registry');
  }
  if(row.legacyCustomBaseline!==undefined)for(const [key,value]of Object.entries(ownRecord(row.legacyCustomBaseline))) {
    if(!/^(?:global|cli_[A-Za-z0-9_-]+)$/.test(key))throw new Error('invalid_command_registry');
    for(const declaration of list(value,128))parseBytedcliCommandDeclaration(declaration);
  }
  const unmatched=fields(row.unmatched,['effect','identity'],['effect','identity']);
  if(unmatched.effect!=='unknown'||!['actor','deny'].includes(unmatched.identity))throw new Error('invalid_command_registry');
  return freeze(JSON.parse(JSON.stringify(row)) as BytedcliCommandRegistry);
}

export function bytedcliRegistryCatalog(registry: BytedcliCommandRegistry) {
  const grammar=registry.grammar as any;
  return Object.freeze([
    ...grammar.entries.map((e:any)=>({id:e.id,path:e.path,aliases:e.aliases,effect:e.effect,allowedFlags:e.flags.map((f:any)=>f.name),
      cliVersion:registry.cliVersion,execution:e.effect==='auth'||e.effect==='help'?'host-api':'audited-native',source:'configured'})),
    ...registry.business.map(e=>({id:e.id,path:e.path,aliases:e.aliases,effect:e.effect,allowedFlags:Object.keys(e.flags),cliVersion:registry.cliVersion,
      execution:e.execution,condition:e.condition,inputFlags:e.inputFlags,requiredRuntime:e.requiredRuntime,source:'configured'})),
    ...registry.apis.filter(e=>!registry.business.some(b=>b.id===e.id)).map(e=>({id:e.id,path:e.invocations[0]?.path??[],
      aliases:e.invocations.flatMap(i=>[i.path,...i.aliases??[]]).slice(1),effect:e.effect,
      allowedFlags:[...new Set(e.invocations.flatMap(i=>Object.keys(i.flags)))],cliVersion:registry.cliVersion,execution:'host-api',source:'configured'})),
    ...((registry.grammar as any).adapters??[]),
  ]);
}
