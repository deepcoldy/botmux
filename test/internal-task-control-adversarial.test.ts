import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InternalTaskControl, parseInternalTaskCommand, type InternalTaskCaller } from '../src/core/internal-task-control.js';
import { InternalTaskRuntimeStore } from '../src/core/internal-task-runtime-store.js';
import { InternalAgentRegistry, validInternalAgentProfile, validInternalTaskHostConfig, type InternalAgentProfile } from '../src/services/internal-agent-registry.js';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const profile: InternalAgentProfile = { appId: 'cli_worker', name: 'Worker', hostId: 'local', enabled: true, domains: ['code'], responsibilities: 'coding', models: ['model'], tools: ['git'], skills: [], taskTypes: ['execute'], inputContract: 'json', outputContract: 'json', originalUserAuth: true };
const caller: InternalTaskCaller = { appId: 'cli_main', sessionId: 'session', turnId: 'turn', userOpenId: 'ou_user', chatId: 'oc_chat', rootId: 'om_root', messageId: 'om_message' };
const task = { taskId: 'task', dependencies: [], requirement: { domains: ['code'], tools: ['git'], skills: [], taskType: 'execute', originalUserAuth: true }, instruction: 'write', input: { resource: 'repo' }, acceptance: ['receipt'], operationKey: 'repo:commit:business-request-1' };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'internal-control-review-')); dirs.push(dir);
  const registry = new InternalAgentRegistry([profile], { hostId: 'local', isLocalApp: () => true }), runtime = new InternalTaskRuntimeStore(dir, 'cli_main');
  registry.observe(profile.appId,{observedAt:Date.now(),expiresAt:Date.now()+60_000,online:true,running:0,capacity:1});
  return { control: new InternalTaskControl(dir, 'cli_main', registry, runtime), runtime };
}
describe('independent control and registry wire compatibility', () => {
  it.each(['task with space', 'task/slash', '任务', 'x'.repeat(257)])('rejects a task identifier that cannot be sent by the protocol: %s', taskId => {
    expect(() => parseInternalTaskCommand({ action: 'plan', revision: 1, tasks: [{ ...task, taskId }] })).toThrow();
  });
  it('does not register an app identity that can never be a protocol recipient', () => {
    expect(validInternalAgentProfile({ ...profile, appId: 'bad app id' })).toBe(false);
  });
  it('does not accept sparse host agent lists that later crash matching', () => {
    expect(validInternalTaskHostConfig({ enabled: true, hostId: 'local', agents: new Array(1) })).toBe(false);
  });
  it('does not authorize another user or session to cancel a known parent', () => {
    const { control } = fixture();
    const plan = control.execute(caller, { action: 'plan', revision: 1, tasks: [task] }) as { parentTaskId: string };
    expect(() => control.execute({ ...caller, userOpenId: 'ou_other' }, { action: 'cancel', parentTaskId: plan.parentTaskId, requestId: 'attack' })).toThrow('owner_mismatch');
    expect(() => control.execute({ ...caller, sessionId: 'other' }, { action: 'cancel', parentTaskId: plan.parentTaskId, requestId: 'attack' })).toThrow('owner_mismatch');
  });
});
