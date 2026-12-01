import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { resolveDingtalkFleetMembers } from '../src/core/fleet-dingtalk-members.js';
import { dingtalkConfigId } from '../src/im/dingtalk/config/discovery.js';
import { setDingtalkDesiredState } from '../src/im/dingtalk/config/fleet-desired-state.js';
import { listDingtalkFleetConnections } from '../src/im/dingtalk/config/fleet-members.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';
import { dingtalkTemp } from './helpers/dingtalk.js';

describe('DingTalk fleet composition', () => {
  it('is empty without a registry and does not consult dotenv', () => {
    const temp=dingtalkTemp();
    try {
      expect(resolveDingtalkFleetMembers({distDir:'/fake/dist',baseEnv:{},root:join(temp.directory,'missing')}).members).toEqual([]);
    } finally {temp.cleanup();}
  });
  it('projects only desired-running connections with independent process/env and exit policy', async () => {
    const f=await dingtalkRuntimeFixture();
    try {
      const options={distDir:'/fake/dist',baseEnv:{},root:f.root};
      expect(resolveDingtalkFleetMembers(options).members).toEqual([]);
      await setDingtalkDesiredState(dingtalkConfigId(f.file),'running',f.root);
      const spec=resolveDingtalkFleetMembers(options).members[0];
      expect(spec.group).toBe('dingtalk');
      expect(spec.external?.args).toContain('dingtalk');
      expect(spec.external?.args).toContain(f.file);
      expect(spec.external?.env).toMatchObject({BOTMUX_DINGTALK_FLEET_MEMBER:'1',BOTMUX_DINGTALK_ROOT:f.root});
      expect(spec.external?.restartPolicy?.noRestartExitCodes).toContain(78);
      await setDingtalkDesiredState(dingtalkConfigId(f.file),'stopped',f.root);
      expect(resolveDingtalkFleetMembers(options).members).toEqual([]);
    } finally {f.cleanup();}
  });
  it('rejects shortened-name collisions instead of addressing the wrong connection', async () => {
    const f=await dingtalkRuntimeFixture();
    try {
      const original=listDingtalkFleetConnections(f.root)[0];
      expect(()=>resolveDingtalkFleetMembers({
        distDir:'/fake/dist',baseEnv:{},root:f.root,
        connections:[original,{...original,configId:'f'.repeat(64)}],
      })).toThrow('name_collision');
    } finally {f.cleanup();}
  });
});
