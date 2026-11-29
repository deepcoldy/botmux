import { describe, expect, it } from 'vitest';
import { parseBytedcliOperationPolicy } from '../src/core/bytedcli-operation-policy-config.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';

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
  it('cannot reclassify built-ins or credential controls and retains old identity-only behavior', () => {
    expect(() => policy([{...declaration,path:['codebase','mr','list']}])).toThrow();
    expect(parse(['thing','--id','3'],[{path:declaration.path,rule:'machine'}]).effect).toBe('unknown');
    expect(() => parse(['thing','--id','3','--profile','other'])).toThrow();
    // Command-local flags between path words must not hide a registered command.
    expect(()=>parseBytedcliOperation(['bits','--template-id','3','pipelines','run','--invented'],undefined,policy([declaration]).customCommands)).toThrow();
  });
  it('rejects declarations beyond the host policy byte budget before they can execute',()=>{
    const huge={...declaration,parameters:{flags:[{name:'--name',type:'string',choices:Array.from({length:16},(_,i)=>String(i)+'中'.repeat(1000))}],positionals:[]},effect:'read'};
    expect(()=>policy([huge])).toThrow();
  });
});
