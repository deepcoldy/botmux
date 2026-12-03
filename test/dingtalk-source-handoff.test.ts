import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cmdSetup, obtainCredentials, hasConfig } from '../src/cli.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';
import { dingtalkDesiredStatePath } from '../src/im/dingtalk/config/fleet-desired-state.js';

describe('DingTalk source handoff through the real setup functions', () => {
  it('selects the appended source without entering any credential prompt', async () => {
    const rl = { question() { throw new Error('unexpected credential prompt'); } } as unknown as Parameters<typeof obtainCredentials>[0];
    const result = await obtainCredentials(rl, {
      offerWecom: true, offerDingtalk: true,
      terminalContext: { stdinIsTTY: true, stdoutIsTTY: true },
      chooseSource: async items => {
        expect(items.length).toBe(9);
        expect(items.flatMap((item,index)=>item.separator?[index]:[])).toEqual([4,7]);
        return 8;
      },
    });
    expect(result).toEqual({ok:false,reason:'dingtalk'});
  });
  it('does not append DingTalk to piped input even if a caller requests it', async () => {
    const rl = {} as Parameters<typeof obtainCredentials>[0];
    expect(await obtainCredentials(rl, {
      offerDingtalk:true, terminalContext:{stdinIsTTY:false,stdoutIsTTY:true},
      chooseSource:async items=>{expect(items.length).toBe(4);return null;},
    })).toEqual({ok:false,reason:'cancelled'});
  });
  it('first-run handoff does not create or migrate Feishu configuration', async () => {
    const bots=join(homedir(),'.botmux','bots.json'), env=join(homedir(),'.botmux','.env');
    // The repository test fence supplies an empty disposable home. Never erase
    // a pre-existing config to make this first-run fixture appear empty.
    expect(existsSync(bots)).toBe(false);expect(existsSync(env)).toBe(false);
    let called=0;
    const old=process.exitCode;
    try {
      await cmdSetup({
        terminalContext:{stdinIsTTY:true,stdoutIsTTY:true},chooseSource:async()=>8,
        handOffToDingtalk:async()=>{called++;return 2;},
      });
      expect(called).toBe(1);expect(process.exitCode).toBe(2);
      expect(existsSync(bots)).toBe(false);expect(existsSync(env)).toBe(false);
    // Bun 1.4.4 ignores assigning undefined to exitCode; restore its equivalent
    // success code explicitly, without masking any originally non-zero code.
    } finally {process.exitCode=old ?? 0;}
  });
  it('recognizes a DingTalk-only host even when its desired-state record needs repair', async () => {
    const fixture=await dingtalkRuntimeFixture();
    const old=process.env.BOTMUX_DINGTALK_ROOT;
    try {
      expect(existsSync(join(homedir(),'.botmux','bots.json'))).toBe(false);
      expect(existsSync(join(homedir(),'.botmux','.env'))).toBe(false);
      process.env.BOTMUX_DINGTALK_ROOT=fixture.root;
      expect(hasConfig()).toBe(true);
      writeFileSync(dingtalkDesiredStatePath(fixture.root),'{broken',{mode:0o600});
      expect(hasConfig()).toBe(true);
    } finally {
      if(old===undefined)delete process.env.BOTMUX_DINGTALK_ROOT;else process.env.BOTMUX_DINGTALK_ROOT=old;
      fixture.cleanup();
    }
  });
});
