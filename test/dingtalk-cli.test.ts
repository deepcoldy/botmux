import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runDingtalkCli, DINGTALK_USAGE } from '../src/cli/dingtalk/command.js';
import { dingtalkConfigId } from '../src/im/dingtalk/config/discovery.js';
import { dingtalkFleetMemberName } from '../src/im/dingtalk/contract/fleet-member.js';
import { dingtalkDesiredStatePath } from '../src/im/dingtalk/config/fleet-desired-state.js';
import { writeDingtalkRuntime } from '../src/im/dingtalk/config/runtime.js';
import { withDingtalkInstanceLock } from '../src/im/dingtalk/config/instance-lock.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';

const host = { hostProcessesHidden: false, inSandbox: false };
const sandbox = { hostProcessesHidden: true, inSandbox: true };

describe('DingTalk CLI diagnostics and read-only status', () => {
  it('tails both gateway streams even with corrupt configuration and desired state', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      const logDir = join(f.directory, 'logs'); mkdirSync(logDir);
      const member = dingtalkFleetMemberName(dingtalkConfigId(f.file));
      writeFileSync(join(logDir, `${member}-out.log`), 'old\nnew-out');
      writeFileSync(join(logDir, `${member}-err.log`), 'old\nnew-err');
      writeFileSync(f.file, '{broken');
      writeFileSync(dingtalkDesiredStatePath(f.root), '{broken', {mode:0o600});
      const output: string[] = [];
      expect(await runDingtalkCli(['logs','--config',f.file,'--lines','1'],
        {root:f.root,logDir,sandbox:host,print:line=>output.push(line)})).toBe(0);
      expect(output).toHaveLength(2);
      expect(output.join('\n')).toContain('new-out');
      expect(output.join('\n')).toContain('new-err');
      expect(output.join('\n')).not.toContain('old');
    } finally { f.cleanup(); }
  });
  it('selects core out and err independently from gateway logs', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      writeFileSync(join(f.botRoot,'core-out.log'),'core-stdout');
      writeFileSync(join(f.botRoot,'core-err.log'),'core-stderr');
      const output: string[] = [];
      expect(await runDingtalkCli(['logs','--config',f.file,'--core'],
        {root:f.root,sandbox:host,print:line=>output.push(line)})).toBe(0);
      expect(output.join('\n')).toContain('core-stdout');
      expect(output.join('\n')).toContain('core-stderr');
    } finally { f.cleanup(); }
  });
  it('missing logs are not usage errors; unsafe log symlinks are not read', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      const output:string[]=[];
      const options = {root:f.root,sandbox:host,print:(line:string)=>output.push(line)};
      const args=['logs','--config',f.file,'--core'];
      expect(await runDingtalkCli(args,options)).toBe(0);
      expect(output.length).toBeGreaterThan(0);
      expect(output).not.toContain(DINGTALK_USAGE);
      const secret=join(f.directory,'sensitive'); writeFileSync(secret,'not-a-log');
      symlinkSync(secret,join(f.botRoot,'core-err.log'));
      output.length=0;
      expect(await runDingtalkCli(args,options)).toBe(1);
      expect(output.join('\n')).not.toContain('not-a-log');
    } finally { f.cleanup(); }
  });
  it('rejects non-registry log paths without reading adjacent files', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      writeFileSync(join(f.directory,'core-out.log'),'unrelated');
      const output:string[]=[];
      expect(await runDingtalkCli(['logs','--config',join(f.directory,'config.json'),'--core'],
        {root:f.root,sandbox:host,print:line=>output.push(line)})).toBe(1);
      expect(output.join('\n')).not.toContain('unrelated');
    } finally { f.cleanup(); }
  });
  it('returns 2 for parser and operation usage errors, even in a sandbox', async () => {
    for (const args of [[],['--unknown'],['logs'],['logs','--core','--config','x','--lines','0'],
      ['status','--core'],['start'],['identify','--output','x'],
      ['identify','--output','x','--config','y','--client-id','z'],
      ['identify','--output','x','--secret','must-not-print']]) {
      const output:string[]=[];
      expect(await runDingtalkCli(args,{sandbox,print:line=>output.push(line)})).toBe(2);
      expect(output).toContain(DINGTALK_USAGE);
      expect(output.join('\n')).not.toContain('must-not-print');
    }
  });
  it('refuses mutations without writing in a sandbox, including options before op', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      const before=readFileSync(f.file,'utf8');
      for (const args of [['--config',f.file,'start'],['--config',f.file],
        ['identify','--config',f.file,'--output',join(f.directory,'identity.json')]]) {
        expect(await runDingtalkCli(args,{root:f.root,sandbox,print:()=>{}})).toBe(1);
      }
      expect(readFileSync(f.file,'utf8')).toBe(before);
    } finally { f.cleanup(); }
  });
  it('hidden host PIDs stay unknown and JSON remains parseable; no process probe runs', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      writeDingtalkRuntime(join(f.botRoot,'runtime.json'),{version:1,configId:dingtalkConfigId(f.file),
        pid:54321,processStart:'test-birth',supervised:true,phase:'connected',updatedAt:new Date().toISOString()});
      const output:string[]=[], notes:string[]=[];let probes=0;
      expect(await runDingtalkCli(['--json','status'],{root:f.root,sandbox,print:line=>output.push(line),
        note:line=>notes.push(line),inspectRuntime:()=>{probes++;return {status:'stale'};}})).toBe(0);
      expect(probes).toBe(0);
      expect(output).toHaveLength(1);
      expect(JSON.parse(output[0]!)[0].phase).toBe('unknown');
      expect(notes.length).toBeGreaterThan(0);
      expect(await runDingtalkCli(['status','--json'],{root:f.root,sandbox:host,print:line=>output.push(line),
        inspectRuntime:()=>({status:'stale'})})).toBe(0);
      expect(JSON.parse(output[1]!)[0].phase).toBe('offline');
    } finally { f.cleanup(); }
  });
  it('keeps missing runtime unknown in a sandbox and offline on a visible host', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      for (const [context,phase] of [[sandbox,'unknown'],[host,'offline']] as const) {
        const output:string[]=[];
        expect(await runDingtalkCli(['status','--json'],{root:f.root,sandbox:context,note:()=>{},
          print:line=>output.push(line)})).toBe(0);
        expect(JSON.parse(output[0]!)[0].phase).toBe(phase);
      }
    } finally { f.cleanup(); }
  });
  it('existing identity output is preserved and lock conflict never connects or prints usage', async () => {
    const f = await dingtalkRuntimeFixture();
    try {
      const output:string[]=[], file=join(f.directory,'identity.json');
      writeFileSync(file,'preserve');
      const args=['identify','--config',f.file,'--output',file];
      const options={root:f.root,sandbox:host,print:(line:string)=>output.push(line)};
      expect(await runDingtalkCli(args,options)).toBe(1);
      expect(readFileSync(file,'utf8')).toBe('preserve');
      expect(output).not.toContain(DINGTALK_USAGE);
      const alreadyExistsMessage=output.join('\n'); output.length=0;
      await withDingtalkInstanceLock(f.botRoot,async()=>{
        expect(await runDingtalkCli([...args.slice(0,-1),join(f.directory,'new.json')],options)).toBe(1);
      });
      expect(output).not.toContain(DINGTALK_USAGE);
      expect(output.join('\n')).not.toBe(alreadyExistsMessage);
      expect(output.join('\n')).not.toContain('private-staff');
    } finally { f.cleanup(); }
  });
});
