import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { runDingtalkSetup } from '../src/cli/dingtalk/setup.js';
import { createDingtalkPrompter } from '../src/cli/dingtalk/prompter.js';
import { offersDingtalkSetupSource, type SetupSourceEntry } from '../src/setup/platform-entry.js';
import { dingtalkConfigPath } from '../src/im/dingtalk/config/discovery.js';
import { commitDingtalkConfiguration, readDingtalkConfiguration } from '../src/im/dingtalk/config/store.js';
import { deferred, dingtalkTemp } from './helpers/dingtalk.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';

describe('DingTalk setup without Feishu mutation', () => {
  it('offers only additive interactive entries', () => {
    for(const entry of ['first-run','add-bot','env-add-bot'] as SetupSourceEntry[]) {
      expect(offersDingtalkSetupSource(entry,{stdinIsTTY:true,stdoutIsTTY:true})).toBe(true);
      expect(offersDingtalkSetupSource(entry,{stdinIsTTY:false,stdoutIsTTY:true})).toBe(false);
    }
    for(const entry of ['reconfigure','env-overwrite','env-missing-credentials'] as SetupSourceEntry[]) {
      expect(offersDingtalkSetupSource(entry,{stdinIsTTY:true,stdoutIsTTY:true})).toBe(false);
    }
  });
  it('pairs before creating a strict private runtime config; secret/identity never enter output', async () => {
    const temp=dingtalkTemp(),root=join(temp.directory,'platform'),output:string[]=[];
    const answers=['client','fake-secret','Test','codex',temp.directory,'tmux','','19130','yes'];
    try {
      const code=await runDingtalkSetup({interactive:true,root,
        prompter:{ask:async(_q,options)=>{const a=answers.shift()!;if(a==='fake-secret')expect(options?.hidden).toBe(true);return a;},write:line=>output.push(line)},
        challenge:async input=>{expect(input.secret()).toBe('fake-secret');input.onChallenge('fake-challenge');return {staffId:'private-staff',corpId:'corp',robotCode:'robot',verifiedAt:new Date().toISOString()};},
      });
      expect(code).toBe(0);
      const saved=readDingtalkConfiguration(dingtalkConfigPath('client',root));
      expect(saved.config.admins).toEqual(['private-staff']);expect(saved.config.secretFile).toBeTruthy();
      expect(saved.raw).not.toContain('fake-secret');
      expect(output.join('\n')).not.toContain('fake-secret');expect(output.join('\n')).not.toContain('private-staff');
      expect(existsSync(join(temp.directory,'bots.json'))).toBe(false);
    } finally {temp.cleanup();}
  });
  it('cancellation does not create a bot directory or call pairing', async () => {
    const temp=dingtalkTemp(),root=join(temp.directory,'platform');let calls=0;
    try {
      const answers=['client','fake','Test','codex',temp.directory,'tmux','','19130','no'];
      expect(await runDingtalkSetup({interactive:true,root,prompter:{ask:async()=>answers.shift()!,write:()=>{}},
        challenge:async()=>{calls++;throw new Error();}})).toBe(0);
      expect(calls).toBe(0);expect(existsSync(root)).toBe(false);
    } finally {temp.cleanup();}
  });
  it('cancel/EOF at any prompt is graceful and does not publish configuration', async () => {
    const answers=['new-client','fake','Test','codex','','tmux','','19130','yes'];
    for (let cancelledAt=0;cancelledAt<answers.length;cancelledAt++) {
      const temp=dingtalkTemp(),root=join(temp.directory,'platform');let asks=0,calls=0;
      try {
        expect(await runDingtalkSetup({interactive:true,root,prompter:{
          ask:async()=>{const i=asks++;return i===cancelledAt?null:i===4?temp.directory:answers[i]!;},write:()=>{},
        },challenge:async()=>{calls++;throw new Error();}})).toBe(0);
        expect(calls).toBe(0);expect(existsSync(root)).toBe(false);
      } finally {temp.cleanup();}
    }
  });
  it('rejects an existing client before asking for a secret or pairing', async () => {
    const f=await dingtalkRuntimeFixture();let asks=0,calls=0;
    try {
      const before=readDingtalkConfiguration(f.file).raw;
      expect(await runDingtalkSetup({interactive:true,root:f.root,
        prompter:{ask:async()=>{asks++;return 'client-test';},write:()=>{}},
        challenge:async()=>{calls++;throw new Error();}})).toBe(1);
      expect(asks).toBe(1);expect(calls).toBe(0);
      expect(readDingtalkConfiguration(f.file).raw).toBe(before);
    } finally {f.cleanup();}
  });
  it('suggests a nonregistered port and persists it for the second connection', async () => {
    const f=await dingtalkRuntimeFixture();
    const answers=['new-client','fake','Test','codex',f.directory,'tmux','',undefined,'yes'];
    let askedPort:number|undefined,index=0;
    try {
      expect(await runDingtalkSetup({interactive:true,root:f.root,
        prompter:{ask:async(_q,options)=>{
          const i=index++;if(i===7)askedPort=Number(options?.defaultValue);
          return answers[i]??options?.defaultValue??'';
        },write:()=>{}},
        challenge:async()=>({staffId:'admin',corpId:'corp',robotCode:'robot',verifiedAt:new Date().toISOString()}),
      })).toBe(0);
      expect(askedPort).not.toBe(f.config.managedCore.port);
      expect(readDingtalkConfiguration(dingtalkConfigPath('new-client',f.root)).config.managedCore.port).toBe(askedPort);
    } finally {f.cleanup();}
  });
  it('rejects an explicitly conflicting port before a Stream connection', async () => {
    const f=await dingtalkRuntimeFixture();let calls=0;
    const answers=['new-client','fake','Test','codex',f.directory,'tmux','',String(f.config.managedCore.port),'yes'];
    try {
      expect(await runDingtalkSetup({interactive:true,root:f.root,
        prompter:{ask:async()=>answers.shift()!,write:()=>{}},
        challenge:async()=>{calls++;throw new Error();},
      })).toBe(1);
      expect(calls).toBe(0);expect(existsSync(dingtalkConfigPath('new-client',f.root))).toBe(false);
    } finally {f.cleanup();}
  });
  it('rechecks a port taken while pairing before publishing a second configuration', async () => {
    const f=await dingtalkRuntimeFixture();
    const port=f.config.managedCore.port+1;
    const answers=['new-client','fake','Test','codex',f.directory,'tmux','',String(port),'yes'];
    try {
      expect(await runDingtalkSetup({interactive:true,root:f.root,
        prompter:{ask:async()=>answers.shift()!,write:()=>{}},
        challenge:async()=>{
          const snapshot=readDingtalkConfiguration(f.file);
          await commitDingtalkConfiguration({file:f.file,expectedRaw:snapshot.raw,
            value:{...snapshot.config,managedCore:{...snapshot.config.managedCore,port}}});
          return {staffId:'admin',corpId:'corp',robotCode:'robot',verifiedAt:new Date().toISOString()};
        },
      })).toBe(1);
      expect(existsSync(dingtalkConfigPath('new-client',f.root))).toBe(false);
    } finally {f.cleanup();}
  });
  it('serializes two completed pairings competing for the same unregistered port', async () => {
    const temp=dingtalkTemp(),root=join(temp.directory,'platform'),paired=deferred<void>();
    let calls=0;
    const setup=(client:string)=> {
      const answers=[client,'fake','Test','codex',temp.directory,'tmux','','19130','yes'];
      return runDingtalkSetup({interactive:true,root,
        prompter:{ask:async()=>answers.shift()!,write:()=>{}},
        challenge:async()=>{
          if(++calls===2)paired.resolve();
          await paired.promise;
          return {staffId:'admin',corpId:'corp',robotCode:client,verifiedAt:new Date().toISOString()};
        },
      });
    };
    try {
      expect((await Promise.all([setup('client-one'),setup('client-two')])).sort()).toEqual([0,1]);
      expect(['client-one','client-two'].filter(id=>existsSync(dingtalkConfigPath(id,root)))).toHaveLength(1);
    } finally {temp.cleanup();}
  });
  it('rejects a regular file as workingDirectory before pairing or creating storage', async () => {
    const temp=dingtalkTemp(),root=join(temp.directory,'platform');
    const notes=join(temp.directory,'notes.txt');
    writeFileSync(notes,'not a directory');
    let calls=0;
    const answers=['client-file','fake','Test','codex',notes,'tmux','','19130','yes'];
    try {
      expect(await runDingtalkSetup({interactive:true,root,
        prompter:{ask:async()=>answers.shift()!,write:()=>{}},
        challenge:async()=>{calls++;throw new Error();},
      })).toBe(1);
      expect(calls).toBe(0);
      expect(existsSync(root)).toBe(false);
    } finally {temp.cleanup();}
  });
  it('settles a pending prompt immediately when aborted by signal and closes prompter cleanly', async () => {
    const temp=dingtalkTemp(),root=join(temp.directory,'platform');
    const controller=new AbortController();
    let calls=0;
    try {
      const running=runDingtalkSetup({
        interactive:true,root,signal:controller.signal,
        prompter:{ask:()=>new Promise<string|null>(()=>{}),write:()=>{}},
        challenge:async()=>{calls++;throw new Error();},
      });
      setTimeout(()=>controller.abort(),10);
      const outcome=await Promise.race([
        running,
        new Promise<'timed-out'>(done=>setTimeout(()=>done('timed-out'),500)),
      ]);
      expect(outcome).toBe(0);
      expect(calls).toBe(0);
      expect(existsSync(root)).toBe(false);

      const input=new PassThrough(),output=new PassThrough();
      const prompterController=new AbortController();
      const pendingAsk=createDingtalkPrompter(input as unknown as NodeJS.ReadStream,output as unknown as NodeJS.WriteStream)
        .ask('Client ID',{signal:prompterController.signal});
      setTimeout(()=>prompterController.abort(),10);
      const promptOutcome=await Promise.race([
        pendingAsk,
        new Promise<'timed-out'>(done=>setTimeout(()=>done('timed-out'),500)),
      ]);
      expect(promptOutcome).toBeNull();
      input.end();output.end();
    } finally {temp.cleanup();}
  });
});
