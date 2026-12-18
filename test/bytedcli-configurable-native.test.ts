import {describe, expect, it} from 'vitest';
import {parseBytedcliOperation, parseBytedcliOperationForRequest, reparseBytedcliOperation, BYTEDCLI_AUDITED_RELEASE,
  BYTEDCLI_OPERATION_CATALOG_VERSION} from '../src/core/bytedcli-operation-policy.js';
import {BYTEDCLI_OPERATION_POLICY_SCHEMA, parseBytedcliOperationPolicy, resolveBytedcliOperationRule} from '../src/core/bytedcli-operation-policy-config.js';
import {parseBytedcliCustomCommandPath} from '../src/core/bytedcli-custom-commands.js';
import {projectBytedcliSafeCatalog, projectBytedcliCustomCommands} from '../src/core/bytedcli-safe-commands.js';

const declaration={path:['codebase','repo','list'],rule:'machine',parameters:{flags:[
  {name:'--include-archived',type:'boolean'},{name:'--limit',type:'integer',required:true,min:1,max:500}],positionals:[]},effect:'read'};
const raw=(customCommands:unknown[],rules:Record<string,string>={})=>({schema:BYTEDCLI_OPERATION_POLICY_SCHEMA,
  cliVersion:BYTEDCLI_AUDITED_RELEASE,catalogVersion:BYTEDCLI_OPERATION_CATALOG_VERSION,rules,customCommands});
const argv=['--json','codebase','repo','list','--include-archived','--limit','300'];

describe('administrator-configured native commands',()=>{
 it('replaces native parameter defaults only when a closed matching declaration is present',()=>{
  expect(()=>parseBytedcliOperation(argv)).toThrow();
  const policy=parseBytedcliOperationPolicy(raw([declaration]))!;
  const operation=parseBytedcliOperation(argv,undefined,policy.customCommands);
  expect(operation).toMatchObject({effect:'read',execution:'isolated-native'});
  expect(operation.id).toMatch(/^unknown\.[a-f0-9]{64}$/);
  expect(parseBytedcliOperation(operation.argv,undefined,policy.customCommands)).toEqual(operation);
  expect(parseBytedcliOperationForRequest(argv)).toMatchObject({id:operation.id,effect:'unknown'});
  expect(()=>parseBytedcliOperation(argv,undefined,parseBytedcliOperationPolicy(raw([{path:declaration.path,rule:'machine'}]))!.customCommands)).toThrow();
 });
 it('keeps unconfigured commands and host API adapters on their original contracts',()=>{
  expect(parseBytedcliOperation(['codebase','repo','list'])).toMatchObject({id:'codebase.repo.list',effect:'read'});
  expect(()=>parseBytedcliCustomCommandPath(['skill-api','selfdo','auth','me'])).toThrow();
  expect(parseBytedcliCustomCommandPath(['es','search'])).toEqual(['es','search']);
  expect(()=>parseBytedcliCustomCommandPath(['codebase'])).toThrow();
  expect(()=>parseBytedcliCustomCommandPath(['codebase','repo','list','extra'])).toThrow();
 });
 it('checks configured required flags, ranges, booleans and unknown arguments before dispatch',()=>{
  const policy=parseBytedcliOperationPolicy(raw([declaration]))!;
  for(const args of [['codebase','repo','list','--limit','501'],['codebase','repo','list'],
   [...argv,'--extra'],[...argv,'--limit','2'],[...argv,'--profile','other'],[...argv,'--http-header','x']]){
   expect(()=>parseBytedcliOperation(args,undefined,policy.customCommands)).toThrow();
  }
 });
 it('cannot override host or Bot identity restrictions on the original native operation',()=>{
  const bot=parseBytedcliOperationPolicy(raw([declaration]))!;
  const operation=parseBytedcliOperation(argv,undefined,bot.customCommands);
  for(const rule of ['actor','deny']){
   const global=parseBytedcliOperationPolicy(raw([],{'codebase.repo.list':rule}))!;
   expect(resolveBytedcliOperationRule(operation.id,global,bot,operation.argv)).toMatchObject({
    enabled:rule!=='deny',identity:rule==='actor'?'actor':'machine'});
  }
 });
 it('preserves native identity rules when a literal alias has a manual parameter declaration',()=>{
  const row={...declaration,path:['codebase','pr','list']};
  const bot=parseBytedcliOperationPolicy(raw([row]))!;
  const global=parseBytedcliOperationPolicy(raw([],{'codebase.mr.list':'deny'}))!;
  const operation=parseBytedcliOperation(['codebase','pr','list','--limit','3'],undefined,bot.customCommands);
  expect(resolveBytedcliOperationRule(operation.id,global,bot,operation.argv).enabled).toBe(false);
  expect(bot.customCommands![0]!.path).toEqual(['codebase','mr','list']);
  expect(parseBytedcliOperation(['codebase','mr','list','--limit','3'],undefined,bot.customCommands)).toEqual(operation);
 });
 it('cannot fall back to native short flags to evade a configured required parameter',()=>{
  const bot=parseBytedcliOperationPolicy(raw([{path:['codebase','mr','list'],rule:'actor',parameters:{flags:[
   {name:'--repo',type:'string',required:true},{name:'--extra',type:'boolean',required:true}],positionals:[]},effect:'read'}]))!;
  expect(()=>parseBytedcliOperation(['codebase','pr','list','-R','ns/repo'],undefined,bot.customCommands)).toThrow();
 });
 it('keeps required database runtime when declared value flags interleave with command words',()=>{
  const bot=parseBytedcliOperationPolicy(raw([{path:['rds','db','query'],rule:'machine',parameters:{flags:[
   {name:'--region',type:'string',required:true}],positionals:[{name:'database',type:'string',required:true},
   {name:'sql',type:'string',required:true}]},effect:'read'}]))!;
  for(const argv of [['rds','db','query','--region','cn','ecom_market_pick','SELECT id FROM items LIMIT 1'],
   ['rds','--region','cn','db','query','ecom_market_pick','SELECT id FROM items LIMIT 1']]){
   expect(parseBytedcliOperation(argv,undefined,bot.customCommands)).toMatchObject({requiredRuntime:'db-cli',effect:'read'});
   expect(parseBytedcliOperationForRequest(argv)).toMatchObject({effect:'unknown'});
  }
 });
 it('projects the manual schema and classification instead of advertising obsolete native defaults',()=>{
  const bot=parseBytedcliOperationPolicy(raw([{...declaration,effect:'write'}]))!;
  const policy=Object.freeze({globalRevision:'test',botPolicy:bot});
  expect(projectBytedcliSafeCatalog(policy).some(row=>row.id==='codebase.repo.list')).toBe(false);
  expect(projectBytedcliCustomCommands(policy)).toMatchObject([{path:declaration.path,effect:'write'}]);
 });
 it('never downgrades a known native write to read; write and unknown remain allowed',()=>{
  const writeRow=(effect:unknown)=>({path:['codebase','mr','create'],rule:'machine',parameters:{flags:[
   {name:'--title',type:'string',required:true}],positionals:[]},effect});
  expect(()=>parseBytedcliOperationPolicy(raw([writeRow('read')]))).toThrow();
  expect(()=>parseBytedcliOperationPolicy(raw([writeRow({default:'read',rules:[{flag:'--title',equals:'x',effect:'read'}]})]))).toThrow();
  // Any read branch on a known mutation is blocked, matching the managed-API floor.
  expect(()=>parseBytedcliOperationPolicy(raw([writeRow({default:'write',rules:[{flag:'--title',equals:'x',effect:'read'}]})]))).toThrow();
  const writePolicy=parseBytedcliOperationPolicy(raw([writeRow('write')]))!;
  expect(parseBytedcliOperation(['codebase','mr','create','--title','x'],undefined,writePolicy.customCommands)).toMatchObject({effect:'write'});
  expect(()=>parseBytedcliOperationPolicy(raw([writeRow('unknown')]))).not.toThrow();
 });
 it('runtime backstop denies a read label on a native write even for an unparsed frozen declaration',()=>{
  const decl:any={path:['codebase','mr','create'],rule:'machine',parameters:{flags:[
   {name:'--title',type:'string',required:true}],positionals:[]},effect:'read'};
  expect(()=>parseBytedcliOperation(['codebase','mr','create','--title','x'],undefined,[decl])).toThrow();
 });
 it('unions every read/write operation sharing a native path for the runtime floor',()=>{
  const decl:any={path:['iam','permission','apply'],rule:'machine',parameters:{flags:[
   {name:'--resource-type',type:'string',required:true,choices:['psm']},{name:'--resource-value',type:'string',required:true},
   {name:'--role',type:'string',required:true},{name:'--reason',type:'string',required:true},{name:'--yes',type:'boolean',required:true}],positionals:[]},effect:'read'};
  const argv=['iam','permission','apply','--resource-type','psm','--resource-value','a.b','--role','admin','--reason','test','--yes'];
  expect(parseBytedcliOperation(argv)).toMatchObject({id:'iam.permission.apply.submit',effect:'write'});
  expect(()=>parseBytedcliOperation(argv,undefined,[decl])).toThrow();
  const rpc={path:['api-test','rpc-call'],rule:'machine',parameters:{flags:[],positionals:[]},effect:'read'} as const;
  expect(()=>parseBytedcliOperationPolicy(raw([rpc]))).toThrow();
  expect(()=>parseBytedcliOperation(['api-test','rpc-call'],undefined,[rpc])).toThrow();
 });
 it('requires the original Redis command proof for argument-dependent native reads',()=>{
  const cache=parseBytedcliOperationPolicy(raw([{path:['cache','execute-command'],rule:'machine',parameters:{flags:[
   {name:'--service-id',type:'string',required:true,choices:['15479']},{name:'--command',type:'string',required:true},
   {name:'--args',type:'string',required:true}],positionals:[]},effect:'read'}]))!;
  const cacheArgv=(command:string)=>['cache','execute-command','--service-id','15479','--command',command,'--args','ecom_activity_product_1 1'];
  expect(parseBytedcliOperation(cacheArgv('DEL'))).toMatchObject({effect:'unknown'});
  expect(parseBytedcliOperation(cacheArgv('HGET'),undefined,cache.customCommands)).toMatchObject({effect:'read'});
  for(const command of ['DEL','SET','EVAL']) expect(()=>parseBytedcliOperation(cacheArgv(command),undefined,cache.customCommands)).toThrow();
 });
 it('requires the original read-only SQL proof for configured RDS reads',()=>{
  const rds=parseBytedcliOperationPolicy(raw([{path:['rds','db','query'],rule:'machine',parameters:{flags:[
   {name:'--region',type:'string',required:true,choices:['cn']}],positionals:[{name:'database',type:'string',required:true},
   {name:'sql',type:'string',required:true}]},effect:'read'}]))!;
  const rdsArgv=(sql:string)=>['rds','db','query','--region','cn','ecom_market_pick',sql];
  expect(parseBytedcliOperation(rdsArgv('SELECT COUNT(*) FROM pick_package'),undefined,rds.customCommands)).toMatchObject({effect:'read',requiredRuntime:'db-cli'});
  for(const sql of ['DELETE FROM items','SELECT 1; DELETE FROM pick_package','SELECT 1 INTO OUTFILE "/tmp/x"']) {
   expect(()=>parseBytedcliOperation(rdsArgv(sql),undefined,rds.customCommands)).toThrow();
  }
 });
 it('requires the original route proof for configured native HTTP reads',()=>{
  const http=parseBytedcliOperationPolicy(raw([{path:['api-test','http-call'],rule:'machine',parameters:{flags:[
   ...['--idc','--env','--cluster','--zone','--http-path','--http-method','--body'].map(name=>({name,type:'string' as const,required:true}))],positionals:[{name:'psm',type:'string',required:true}]},effect:'read'}]))!;
  const httpArgv=(path:string)=>['api-test','http-call','ecom.market.udc_picko','--idc','lf','--env','prod','--cluster','default','--zone','CN',
   '--http-path',path,'--http-method','POST','--body','{"tag_id":"123"}'];
  expect(parseBytedcliOperation(httpArgv('/ecom/market/udc/picko/api/list_tag_enum_values'),undefined,http.customCommands)).toMatchObject({effect:'read'});
  expect(()=>parseBytedcliOperation(httpArgv('/ecom/market/udc/picko/api/delete_tag'),undefined,http.customCommands)).toThrow();
 });
 it('distinguishes effect-only unknown from identity-only inheritance in execution and projection',()=>{
  const explicit=parseBytedcliOperationPolicy(raw([{path:['codebase','repo','list'],rule:'machine',effect:'unknown'}]))!;
  expect(parseBytedcliOperation(['codebase','repo','list'],undefined,explicit.customCommands))
   .toMatchObject({id:'codebase.repo.list',effect:'unknown',execution:'audited-native'});
  expect(projectBytedcliCustomCommands(Object.freeze({globalRevision:'test',botPolicy:explicit}))).toMatchObject([{effect:'unknown'}]);
  const identity=parseBytedcliOperationPolicy(raw([{path:['codebase','repo','list'],rule:'actor'}]))!;
  expect(parseBytedcliOperation(['codebase','repo','list'],undefined,identity.customCommands)).toMatchObject({effect:'read'});
  expect(projectBytedcliCustomCommands(Object.freeze({globalRevision:'test',botPolicy:identity}))).toMatchObject([{effect:'read'}]);
 });
 it('preserves remote diff selectors without staged bytes even when declarations add flags',()=>{
  const policy=parseBytedcliOperationPolicy(raw([{path:['codebase','mr','diff'],rule:'machine',parameters:{flags:[
   {name:'--repo',type:'string',required:true},{name:'--file',type:'string',required:true},{name:'--extra',type:'boolean'}],
   positionals:[{name:'mr',type:'integer',required:true}]},effect:'read'}]))!;
  for(const argv of [['codebase','mr','diff','42','--repo','ns/repo','--file','src/a.ts'],
   ['codebase','mr','diff','42','--repo','ns/repo','--file','src/a.ts','--extra']]) {
   const operation=parseBytedcliOperation(argv,undefined,policy.customCommands);
   expect(operation).toMatchObject({effect:'read',stagedInputs:[]});
   expect(operation.argv).toContain('src/a.ts');
   expect(parseBytedcliOperation(operation.argv,undefined,policy.customCommands)).toEqual(operation);
  }
 });
 it('canonicalizes aliases at arity-aware positions through preflight and reparse',()=>{
  const policy=parseBytedcliOperationPolicy(raw([{path:['codebase','pr','list'],rule:'actor',parameters:{flags:[
   {name:'--repo',type:'string',required:true},{name:'--extra',type:'boolean',required:true}],positionals:[]},effect:'read'}]))!;
  const argv=['codebase','pr','--extra','list','--repo','ns/repo'];
  const operation=parseBytedcliOperation(argv,undefined,policy.customCommands);
  expect(operation).toMatchObject({effect:'read'});
  expect(operation.argv).toEqual(['--site','cn','codebase','mr','list','--extra','--repo','ns/repo']);
  expect(reparseBytedcliOperation(parseBytedcliOperationForRequest(argv),policy.customCommands)).toEqual(operation);
  expect(parseBytedcliOperation(['codebase','mr','--extra','list','--repo','ns/repo'],undefined,policy.customCommands)).toEqual(operation);
 });
});

describe('administrator-configured Skill API command grammar',()=>{
 const row={path:['skill-api','selfdo.auth.me'],rule:'machine',parameters:{flags:[{name:'--request',type:'string',required:true,
  choices:['{"view":"draft"}']}],positionals:[]},effect:'read'};
 const args=['skill-api','selfdo.auth.me','--request','{"view":"draft"}'];
 it('configures API command parameters while retaining the original final operation and adapter',()=>{
  const policy=parseBytedcliOperationPolicy(raw([row]))!;
  expect(parseBytedcliCustomCommandPath(row.path)).toEqual(row.path);
  expect(parseBytedcliOperation(args,undefined,policy.customCommands))
   .toMatchObject({id:'skill-api.selfdo.auth.me',effect:'read',execution:'host-api'});
  expect(()=>parseBytedcliOperation(['skill-api','selfdo.auth.me','--request','{}'],undefined,policy.customCommands)).toThrow();
 });
 it('allows a read API to be audited as write or unknown from its command declaration',()=>{
  for(const effect of ['write','unknown']){
   const policy=parseBytedcliOperationPolicy(raw([{...row,effect}]))!;
   expect(parseBytedcliOperation(args,undefined,policy.customCommands))
    .toMatchObject({id:'skill-api.selfdo.auth.me',effect,execution:'host-api'});
  }
 });
 it('refuses API request field and credential overrides even when command parameters are declared',()=>{
  const policy=parseBytedcliOperationPolicy(raw([{...row,parameters:{flags:[{name:'--request',type:'string'}],positionals:[]}}]))!;
  for(const body of [{view:'other'},{view:'draft',url:'https://other.invalid'},{view:'draft',jwt:'secret'}]){
   expect(()=>parseBytedcliOperation(['skill-api','selfdo.auth.me','--request',JSON.stringify(body)],undefined,policy.customCommands)).toThrow();
  }
  expect(()=>parseBytedcliOperation([...args,'--profile','other'],undefined,policy.customCommands)).toThrow();
 });
 it('never accepts a manual read classification for a known write API',()=>{
  for(const effect of ['read',{default:'read',rules:[]}]){
   expect(()=>parseBytedcliOperationPolicy(raw([{...row,path:['skill-api','selfdo.quest.message'],effect}]))).toThrow();
  }
 });
 it('refuses unknown API IDs and control command declarations',()=>{
  for(const path of [['skill-api','other.unknown'],['auth','status'],['skill-api'],['skill-api','selfdo.auth.me','extra']]){
   expect(()=>parseBytedcliOperationPolicy(raw([{...row,path}]))).toThrow();
  }
 });
});
