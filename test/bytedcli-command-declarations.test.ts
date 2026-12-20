import { describe, expect, it } from 'vitest';
import { parseBytedcliOperationPolicy } from '../src/core/bytedcli-operation-policy-config.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { bytedcliParameterAccepts, compareBytedcliDecimal } from '../src/core/bytedcli-command-declaration.js';

export const declaration = {
  path: ['new-service', 'apply'], rule: 'machine',
  parameters: { flags: [
    {name: '--id', type: 'integer', required: true, min: 1, max: 100},
    {name: '--mode', type: 'string', choices: ['fast', 'safe']},
    {name: '--check-only', type: 'boolean'},
  ], positionals: [{name: 'resource', type: 'string', required: true}] },
  effect: {default: 'write', rules: [{flag: '--check-only', equals: 'true', effect: 'read'}]},
};
const policy = (rows: unknown[]) => parseBytedcliOperationPolicy({schema:'botmux.bytedcli-operation-policy.v2',
  cliVersion:'0.199.0', catalogVersion:'2026-11-27.2', rules:{}, customCommands:rows})!;
const parse = (args: string[], rows: unknown[] = [declaration]) =>
  parseBytedcliOperation(['new-service','apply',...args], undefined, policy(rows).customCommands);

describe('manually registered command declarations', () => {
  it('persists immutable parameter and conditional effect declarations', () => {
    const parsed = policy([declaration]);
    expect(parsed.customCommands).toEqual([declaration]);
    expect(Object.isFrozen(parsed.customCommands![0]!.parameters!.flags[0])).toBe(true);
    expect(policy(JSON.parse(JSON.stringify(parsed.customCommands)))).toEqual(parsed);
  });
  it('validates arguments and classifies check-only versus submission with the same canonical ID', () => {
    const read = parse(['thing','--id=3','--check-only']);
    expect(read).toMatchObject({effect:'read',execution:'isolated-native'});
    expect(read.id).toBe(parseBytedcliOperation(['new-service','apply','thing','--id=3','--check-only']).id);
    expect(parse(['--id','3','thing','--check-only=false']).effect).toBe('write');
    expect(parse(['thing','--id','3','--mode','safe']).effect).toBe('write');
  });
  it.each([
    ['thing'], ['--id','3'], ['thing','--id','0'], ['thing','--id','101'], ['thing','--id','3.5'],
    ['thing','--id','3','--mode','other'], ['thing','--id','3','--surprise'],
    ['thing','--id','3','--check-only=maybe'], ['thing','--id','3','--id=4'],
    ['thing','extra','--id','3'], ['thing','--id','3','--check-only','false','extra'],
    ['thing','--id','3','--token','x'],
    ['thing','--id','3','--mode','--force'],
  ])('rejects invalid invocation before classification: %j', (...args) => {
    expect(() => parse(args)).toThrow();
  });
  it('compares numeric conditions by numeric value and accepts bounded negative numeric positionals',()=>{
    const row={path:declaration.path,rule:'actor',parameters:{flags:[{name:'--count',type:'number'}],
      positionals:[{name:'offset',type:'integer',required:true,min:-5,max:5}]},effect:{default:'read',rules:[{flag:'--count',equals:'3',effect:'write'}]}};
    expect(parse(['-2','--count','3.0'],[row]).effect).toBe('write');
    expect(parse(['2','--count','2.0'],[row]).effect).toBe('read');
  });
  it('accepts a spaced negative numeric value interleaved between path words',()=>{
    const row={path:['new-service','inspect'],rule:'actor',
      parameters:{flags:[{name:'--count',type:'integer',min:-5,max:5}],positionals:[]},effect:'read'};
    const rowPolicy=parseBytedcliOperationPolicy({schema:'botmux.bytedcli-operation-policy.v2',
      cliVersion:'0.199.0', catalogVersion:'2026-11-27.2', rules:{}, customCommands:[row]})!;
    const parseRow=(argv:string[])=>parseBytedcliOperation(argv,undefined,rowPolicy.customCommands);
    // all three spellings must classify identically
    expect(parseRow(['new-service','inspect','--count','-1']).effect).toBe('read');
    expect(parseRow(['new-service','--count=-1','inspect']).effect).toBe('read');
    expect(parseRow(['new-service','--count','-1','inspect']).effect).toBe('read');
    // an out-of-range negative is still rejected even when interleaved
    expect(()=>parseRow(['new-service','--count','-6','inspect'])).toThrow();
  });
  it('enforces all matching layers and keeps conservative effects', () => {
    const read = {...declaration, effect:'read'};
    expect(() => parse(['thing','--id','3'], [read, {...declaration, effect:'write', path:['new-service']}])).toThrow();
    // Two layers at the same path: a local read cannot weaken a global write.
    const global = policy([{...declaration,effect:'write'}]), bot = policy([read]);
    expect(parseBytedcliOperation(['new-service','apply','thing','--id','3'], undefined,
      [...global.customCommands!, ...bot.customCommands!]).effect).toBe('write');
    expect(parse(['thing','--id','3'], [read, {path:['new-service'],rule:'actor'}]).effect).toBe('read');
  });
  it.each([
    {...declaration,parameters:undefined}, {...declaration,effect:'auth'},
    {...declaration,parameters:{flags:[{name:'--token',type:'string'}],positionals:[]}},
    {...declaration,parameters:{flags:[{name:'--x',type:'integer',min:5,max:1}],positionals:[]}},
    {...declaration,parameters:{flags:[{name:'--x',type:'string'},{name:'--x',type:'boolean'}],positionals:[]}},
    {...declaration,parameters:{flags:[],positionals:[{name:'optional',type:'string'},{name:'required',type:'string',required:true}]}},
    {...declaration,effect:{default:'write',rules:[{flag:'--missing',equals:'true',effect:'read'}]}},
    {...declaration,effect:{default:'write',rules:[{flag:'--check-only',equals:'maybe',effect:'read'}]}},
  ])('rejects inconsistent or unsafe declaration %j', row => {
    expect(() => policy([row])).toThrow();
  });
  it('allows native leaf declarations while rejecting credential controls and retaining old identity-only behavior', () => {
    expect(policy([{...declaration,path:['codebase','mr','list']}]).customCommands).toHaveLength(1);
    expect(() => policy([{...declaration,path:['auth','status']}])).toThrow();
    expect(parse(['thing','--id','3'],[{path:declaration.path,rule:'machine'}]).effect).toBe('unknown');
    expect(() => parse(['thing','--id','3','--profile','other'])).toThrow();
    // Command-local flags between path words must not hide a registered command.
    expect(()=>parseBytedcliOperation(['bits','--template-id','3','pipelines','run','--invented'],undefined,policy([declaration]).customCommands)).toThrow();
  });
  it('rejects declarations beyond the host policy byte budget before they can execute',()=>{
    const huge={...declaration,parameters:{flags:[{name:'--name',type:'string',choices:Array.from({length:16},(_,i)=>String(i)+'中'.repeat(1000))}],positionals:[]},effect:'read'};
    expect(()=>policy([huge])).toThrow();
  });
  it('keeps distinct decimal literals apart in numeric conditions without double-precision folding',()=>{
    // default write; only the exact rule value reads. Comparison is lossless
    // canonical string equality, so distinct values that collapse to one double
    // never read, while equivalent spellings of one value still match.
    const withRule=(equals:string)=>({path:['new-service','apply'],rule:'actor',
      parameters:{flags:[{name:'--n',type:'number'}],positionals:[]},
      effect:{default:'write',rules:[{flag:'--n',equals,effect:'read'}]}});
    const effect=(equals:string,value:string)=>parse(['--n',value],[withRule(equals)]).effect;
    // --- distinct values must NOT match (would otherwise skip write semantics)
    // bare integers past 2^53
    expect(effect('9007199254740992','9007199254740992')).toBe('read');
    expect(effect('9007199254740992','9007199254740993')).toBe('write');
    expect(effect('9007199254740992','9007199254740994')).toBe('write');
    // the same boundary written WITH a decimal point must still stay distinct
    expect(effect('9007199254740992.0','9007199254740992.0')).toBe('read');
    expect(effect('9007199254740992.0','9007199254740993.0')).toBe('write');
    // high-precision decimals that round to the same double
    expect(effect('1.00000000000000001','1.00000000000000001')).toBe('read');
    expect(effect('1.00000000000000001','1.00000000000000002')).toBe('write');
    expect(effect('1.00000000000000001','1.00000000000000003')).toBe('write');
    // --- equivalent spellings of the SAME value must still match
    expect(effect('3','3.0')).toBe('read');
    expect(effect('3.0','3')).toBe('read');
    expect(effect('1.10','1.1')).toBe('read');
    expect(effect('100','100.00')).toBe('read');
    expect(effect('-0','0')).toBe('read');
    expect(effect('0.0','-0.0')).toBe('read');
    // a genuinely different small value still falls through to default write
    expect(effect('3','4')).toBe('write');
    expect(effect('1.5','1.50')).toBe('read');
    expect(effect('1.5','1.6')).toBe('write');
  });
  it('rejects enum choices that the fallback parser can never accept as argv values',()=>{
    expect(()=>policy([{path:['new-service','apply'],rule:'actor',
      parameters:{flags:[{name:'--mode',type:'string',choices:['login','safe']}],positionals:[]}}])).toThrow();
    expect(()=>policy([{path:['new-service','apply'],rule:'actor',
      parameters:{flags:[{name:'--mode',type:'string',choices:['+x']}],positionals:[]}}])).toThrow();
    const ok=policy([{path:['new-service','apply'],rule:'actor',
      parameters:{flags:[{name:'--mode',type:'string',choices:['fast','safe']}],positionals:[]}}]);
    expect(ok.customCommands).toHaveLength(1);
  });
  it('rejects region selector flags in custom declarations (only built-in catalog may use them)',()=>{
    for(const name of ['--vregion','--cloud-site']){
      expect(()=>policy([{path:['new-service','apply'],rule:'actor',
        parameters:{flags:[{name,type:'string'}],positionals:[]}}])).toThrow();
    }
  });
  it('stages a custom --attachment snapshot through the closed fallback path',()=>{
    const files=[{id:'input0-png',dataBase64:Buffer.from('image-bytes').toString('base64')}];
    for(const argv of [['new-service','apply','--attachment','input0-png'],['new-service','apply','--attachment=input0-png']]){
      const op=parseBytedcliOperation(argv,{files});
      expect(op.stagedInputs).toEqual([expect.objectContaining({flag:'--attachment',id:'input0-png'})]);
    }
    // an unstaged snapshot is still refused rather than silently dropped
    expect(()=>parseBytedcliOperation(['new-service','apply'],{files})).toThrow();
  });
  it('requires a boolean switch to be present, rejecting =false and omission alike',()=>{
    const row={path:['new-service','apply'],rule:'actor',
      parameters:{flags:[{name:'--confirm',type:'boolean',required:true}],positionals:[]}};
    // bare switch or =true satisfy the requirement
    expect(()=>parse(['--confirm'],[row]).effect).not.toThrow();
    expect(parse(['--confirm=true'],[row]).effect).toBe('unknown');
    // =false normalizes to no switch at dispatch, so it cannot satisfy required
    expect(()=>parse(['--confirm=false'],[row])).toThrow();
    // omission is still refused
    expect(()=>parse([],[row])).toThrow();
    // a non-required boolean still accepts explicit false
    const optional={...row,parameters:{flags:[{name:'--dry',type:'boolean'}],positionals:[]}};
    expect(()=>parse(['--dry=false'],[optional])).not.toThrow();
    expect(()=>parse([],[optional])).not.toThrow();
  });
  it('enforces min/max with lossless decimal ordering instead of double folding',()=>{
    // Values a double would round onto the bound must be rejected at the boundary.
    expect(bytedcliParameterAccepts({name:'--n',type:'number',max:9007199254740992},'9007199254740992')).toBe(true);
    expect(bytedcliParameterAccepts({name:'--n',type:'number',max:9007199254740992},'9007199254740993')).toBe(false);
    expect(bytedcliParameterAccepts({name:'--n',type:'number',max:0.1},'0.1')).toBe(true);
    expect(bytedcliParameterAccepts({name:'--n',type:'number',max:0.1},'0.10000000000000001')).toBe(false);
    expect(bytedcliParameterAccepts({name:'--n',type:'number',min:0.1},'0.1')).toBe(true);
    expect(bytedcliParameterAccepts({name:'--n',type:'number',min:0.1},'0.099999999999999999')).toBe(false);
    expect(bytedcliParameterAccepts({name:'--n',type:'number',min:-0.5,max:0.5},'-0.5')).toBe(true);
    expect(bytedcliParameterAccepts({name:'--n',type:'number',min:-0.5,max:0.5},'-0.50000000000000001')).toBe(false);
    // ordinary in/out of range still behaves
    expect(bytedcliParameterAccepts({name:'--n',type:'integer',min:1,max:10},'5')).toBe(true);
    expect(bytedcliParameterAccepts({name:'--n',type:'integer',min:1,max:10},'11')).toBe(false);
  });
  it('orders arbitrary decimals exactly including signs, scientific bounds and big integers',()=>{
    const cases:[string,string,-1|0|1][]=[
      ['0.1','0.10000000000000001',-1],['0.1','0.099999999999999999',1],
      ['9007199254740992','9007199254740993',-1],['-5','-4',-1],['-0','0',0],
      ['100','1e2',0],['0.001','1e-3',0],['1.5','1.50',0],['-1.5','-1.49',-1],
      ['99999999999999999999999999','100000000000000000000000000',-1],
    ];
    for(const [a,b,expected] of cases) expect(compareBytedcliDecimal(a,b)).toBe(expected);
  });
});
