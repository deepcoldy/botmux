import { mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';
import {
  commitDingtalkConfiguration, createDingtalkConfigurationStore, readDingtalkConfiguration,
} from '../src/im/dingtalk/config/store.js';
import { dingtalkConnectionConfig, type DingtalkRuntimeConfig } from '../src/im/dingtalk/contract/runtime-config.js';
import { stateSchema, type DingtalkTask } from '../src/im/dingtalk/contract/state.js';
import { DingtalkBridge, type DingtalkBridgeOptions } from '../src/im/dingtalk/gateway/bridge.js';
import { validateTriggerRequest, type TriggerRequest } from '../src/services/trigger-types.js';
import { deferred, dingtalkMessage, dingtalkTemp, flushDingtalk, testDingtalkConfig } from './helpers/dingtalk.js';

async function fixture(extra: Partial<DingtalkBridgeOptions> = {}) {
  const temp = dingtalkTemp();
  const directory = realpathSync(temp.directory);
  const root = join(directory, 'repos'), configFile = join(directory, 'config.json');
  mkdirSync(root, { mode: 0o700 }); mkdirSync(join(root, 'one')); mkdirSync(join(root, 'two'));
  const config: DingtalkRuntimeConfig = {
    ...testDingtalkConfig(),
    managedCore: { botId: 'local_test', cli: 'codex', backend: 'pty', workingDirectory: root, stateDir: join(directory, 'core'), port: 9876 },
  };
  await commitDingtalkConfiguration({ file: configFile, expectedRaw: undefined, value: config });
  const calls: TriggerRequest[] = [], replies: string[] = [], interrupts: string[] = [];
  const options: DingtalkBridgeOptions = {
    // Deliberately STATIC: bridge must consult configFile's fresh ACL after CAS.
    config: () => dingtalkConnectionConfig(config), coreBinding: 'management-test-core', stateFile: temp.file,
    management: { configFile, workingRoot: root },
    core: {
      trigger: async request => {
        calls.push(structuredClone(request));
        return { ok: true, triggerId: `turn-${calls.length}`, async: { status: 'pending', sessionId: `session-${calls.length}` } };
      },
      result: async () => ({ ok: true, state: 'completed', output: { content: 'answer' } }),
      interrupt: async (session, turn) => { interrupts.push(`${session}/${turn}`); },
    },
    reply: async (_target, text) => { replies.push(text); },
    ...extra,
  };
  let sequence = 0;
  const bridge = new DingtalkBridge(options);
  return {
    ...temp, root, configFile, config, calls, replies, interrupts, options, bridge,
    readConfig: () => readDingtalkConfiguration(configFile),
    read: () => stateSchema.parse(JSON.parse(readFileSync(temp.file, 'utf8'))),
    task: (id: string) => (Object.values(JSON.parse(readFileSync(temp.file, 'utf8')).tasks) as DingtalkTask[])
      .find(task => task.message.messageId === id)!,
    async change(change: Partial<DingtalkRuntimeConfig>) {
      const { raw, config: current } = readDingtalkConfiguration(configFile);
      return commitDingtalkConfiguration({ file: configFile, expectedRaw: raw, value: { ...current, ...change } });
    },
    receive(text: string, overrides: Record<string, unknown> = {}, target = bridge) {
      const id = `message-${++sequence}`;
      expect(target.receive(dingtalkMessage({ msgId: id, text: { content: text }, ...overrides }))).toBe('accepted');
      return id;
    },
  };
}

describe('DingTalk bounded durable management', () => {
  it('leaves management command text as plain prompts when management is absent', async () => {
    const f = await fixture({ management: undefined });
    try {
      for (const text of ['/grant charlie', '/revoke bob', '/repo one']) {
        f.receive(text); await f.bridge.tick();
        expect(f.calls.at(-1)?.envelope.rawText).toBe(text);
        expect(f.calls.at(-1)?.options?.connectorWorkingDirectory).toBeUndefined();
      }
      expect(f.readConfig().config.allowedUsers).toEqual(['alice', 'bob']);
    } finally { f.cleanup(); }
  });

  it('ACKs a journaled exact snapshot without committing, then grants/revokes idempotently', async () => {
    const f = await fixture();
    try {
      const before = f.readConfig().raw;
      const grant = f.receive('/grant charlie');
      expect(f.task(grant).management?.expectedRaw).toBe(before);
      expect(f.task(grant).phase).toBe('pending');
      expect(f.readConfig().raw).toBe(before);
      expect(f.calls).toHaveLength(0); expect(f.replies).toHaveLength(0);
      expect(f.bridge.receive(dingtalkMessage({ msgId: grant, text: { content: '/grant charlie' } }))).toBe('duplicate');
      await f.bridge.tick();
      f.receive('/grant charlie'); await f.bridge.tick();
      expect(f.readConfig().config.allowedUsers.filter(user => user === 'charlie')).toHaveLength(1);
      expect(f.task(grant).managementOutcome).toBe('applied');
      f.receive('/revoke charlie'); await f.bridge.tick();
      f.receive('/revoke charlie'); await f.bridge.tick();
      expect(f.readConfig().config.allowedUsers).toEqual(['alice', 'bob']);
      expect(f.calls).toHaveLength(0);
    } finally { f.cleanup(); }
  });

  it('denies nonadmins, wildcards, invalid IDs, and revocation of ANY configured admin', async () => {
    const f = await fixture();
    try {
      await f.change({ admins: ['alice', 'bob'] });
      const before = f.readConfig().raw;
      for (const text of ['/grant *', '/revoke *', '/revoke alice', '/revoke bob', '/grant two users', '/grant']) {
        const id = f.receive(text);
        expect(f.task(id).kind).toBe('reply');
        await f.bridge.tick();
      }
      await f.change({ admins: ['alice'] });
      for (const text of ['/grant charlie', '/revoke alice', '/revoke bob']) {
        const id = f.receive(text, { senderStaffId: 'bob' });
        expect(f.task(id).kind).toBe('reply');
      }
      await f.bridge.tick();
      expect(f.readConfig().config.allowedUsers).toEqual(JSON.parse(before).allowedUsers);
      expect(f.calls).toHaveLength(0);
    } finally { f.cleanup(); }
  });

  it('refuses an exact-raw conflict instead of overwriting unrelated configuration', async () => {
    const f = await fixture();
    try {
      const id = f.receive('/grant charlie');
      await f.change({ displayName: 'new display' });
      const intervening = f.readConfig().raw;
      await f.bridge.tick();
      expect(f.readConfig().raw).toBe(intervening);
      expect(f.task(id).managementOutcome).toBe('refused');
      expect(f.calls).toHaveLength(0);
    } finally { f.cleanup(); }
  });

  it('rechecks administrator authority at execution even if the caller remains allowed', async () => {
    const f = await fixture();
    try {
      const id = f.receive('/grant charlie');
      await f.change({ admins: ['bob'] });
      await f.bridge.tick();
      expect(f.task(id).phase).toBe('revoked');
      expect(f.readConfig().config.allowedUsers).not.toContain('charlie');
      expect(f.replies).toHaveLength(0);
    } finally { f.cleanup(); }
  });

  it('a CAS wait cannot retain authority after administrator revocation; receive does not wait', async () => {
    const entered = deferred<void>(), release = deferred<void>();
    let effects = 0;
    const f = await fixture({ managementDependencies: {
      commitConfiguration: async input => {
        effects++; entered.resolve(); await release.promise;
        return commitDingtalkConfiguration(input);
      },
    } });
    try {
      const id = f.receive('/grant charlie');
      const tick = f.bridge.tick(); await entered.promise;
      expect(f.task(id).phase).toBe('applying');
      f.receive('/status');
      expect(effects).toBe(1); // receive did not join the outstanding effect.
      await f.change({ admins: ['bob'] });
      release.resolve(); await tick;
      expect(f.task(id).managementOutcome).toBe('refused');
      expect(f.task(id).phase).toBe('revoked');
      expect(f.readConfig().config.allowedUsers).not.toContain('charlie');
    } finally { release.resolve(); await f.bridge.close(); f.cleanup(); }
  });

  it('preserves post-publication uncertainty across ABA and restart rather than resurrecting a grant', async () => {
    let effects = 0;
    const writer = createDingtalkConfigurationStore({ writeConfiguration: (file, text) => {
      effects++;
      atomicWriteFileSync(file, text, { mode: 0o600, durable: true, followTargetSymlink: false });
      throw new Error('post-rename fsync failure');
    } });
    const f = await fixture({ managementDependencies: { commitConfiguration: writer.commitDingtalkConfiguration } });
    try {
      const original = f.readConfig().raw;
      const id = f.receive('/grant charlie');
      await f.bridge.tick();
      expect(f.readConfig().config.allowedUsers).toContain('charlie');
      expect(f.task(id).phase).toBe('uncertain');
      expect(f.task(id).managementOutcome).toBe('uncertain');
      await f.change({ allowedUsers: ['alice', 'bob'] });
      expect(f.readConfig().raw).toBe(original); // Exact ABA, not just a changed config.
      const restored = new DingtalkBridge(f.options);
      await restored.tick(); await restored.tick();
      expect(effects).toBe(1);
      expect(f.readConfig().config.allowedUsers).not.toContain('charlie');
      expect(f.task(id).phase).toBe('uncertain');
      expect(f.replies).toHaveLength(0);
    } finally { f.cleanup(); }
  });

  it('a crash after config publication but before journal acknowledgement recovers applying as uncertain', async () => {
    let crash = false;
    const f = await fixture({ write: (file, json) => {
      if (crash && (Object.values(JSON.parse(json).tasks) as DingtalkTask[]).some(task => task.managementOutcome === 'applied')) {
        throw new Error('journal disk full after config commit');
      }
      writeFileSync(file, json);
    } });
    try {
      const id = f.receive('/grant charlie'); crash = true;
      await expect(f.bridge.tick()).rejects.toThrow();
      expect(f.task(id).phase).toBe('applying');
      expect(f.readConfig().config.allowedUsers).toContain('charlie');
      await f.change({ allowedUsers: ['alice', 'bob'] });
      crash = false;
      const restored = new DingtalkBridge(f.options);
      expect(f.task(id).managementOutcome).toBe('uncertain');
      await restored.tick();
      expect(f.readConfig().config.allowedUsers).not.toContain('charlie');
      expect(f.replies).toHaveLength(0);
    } finally { f.cleanup(); }
  });

  it('journals the applying barrier durably before calling the CAS effect', async () => {
    let crash = false, effects = 0;
    const f = await fixture({
      managementDependencies: { commitConfiguration: async input => { effects++; return commitDingtalkConfiguration(input); } },
      write: (file, json) => {
        writeFileSync(file, json);
        if (crash && (Object.values(JSON.parse(json).tasks) as DingtalkTask[]).some(task => task.phase === 'applying')) throw new Error('crash');
      },
    });
    try {
      const id = f.receive('/grant charlie'); crash = true;
      await expect(f.bridge.tick()).rejects.toThrow();
      expect(effects).toBe(0); crash = false;
      await new DingtalkBridge(f.options).tick();
      expect(f.task(id).phase).toBe('uncertain');
      expect(effects).toBe(0);
    } finally { f.cleanup(); }
  });

  it('retains uncertain management evidence even after its author is revoked and normal tombstones expire', async () => {
    let now = 1000;
    const f = await fixture({
      now: () => now,
      managementDependencies: { commitConfiguration: async () => { throw new Error('unknown effect'); } },
    });
    try {
      const id = f.receive('/grant charlie'); await f.bridge.tick();
      await f.change({ allowedUsers: ['bob'], admins: ['bob'] }); await f.bridge.tick();
      expect(f.task(id).phase).toBe('revoked');
      now += 8 * 86400_000;
      f.receive('/status', { senderStaffId: 'bob' }); await f.bridge.tick();
      expect(f.task(id).managementOutcome).toBe('uncertain');
      expect(f.task(id).revoked).toBe(true);
    } finally { f.cleanup(); }
  });

  it('revocation through the config file detaches existing work and persists failed interruption across restart', async () => {
    const f = await fixture(); let attempts = 0;
    try {
      await f.change({ groupSessionMode: 'shared' });
      f.options.core.result = async () => ({ ok: true, state: 'pending' });
      f.options.core.interrupt = async (session, turn) => {
        f.interrupts.push(`${session}/${turn}`);
        if (++attempts < 3) throw new Error('unavailable');
      };
      const turn = f.receive('hello', { senderStaffId: 'bob', conversationType: '2' });
      await f.bridge.tick();
      f.receive('/revoke bob'); await f.bridge.tick();
      expect(f.task(turn).revoked).toBe(true);
      expect(f.task(turn).phase).toBe('cancelling');
      expect(Object.values(f.read().routes)).toHaveLength(0);
      expect(f.bridge.receive(dingtalkMessage({ msgId: 'denied', senderStaffId: 'bob' }))).toBe('ignored');
      await f.change({ allowedUsers: ['alice', 'bob'] });
      const restored = new DingtalkBridge(f.options);
      await restored.tick(); await restored.tick();
      expect(f.task(turn).phase).toBe('revoked');
      f.receive('new shared task', { conversationType: '2' }, restored); await restored.tick();
      expect(f.calls.at(-1)?.target.sessionId).toBeUndefined();
    } finally { f.cleanup(); }
  });
});

describe('DingTalk route-local repositories', () => {
  it('lists relative names only in tick; persists a selection and opens a fresh session in the actual selected directory', async () => {
    const f = await fixture();
    try {
      const configRaw = f.readConfig().raw;
      f.receive('first'); await f.bridge.tick();
      expect(f.calls[0].options?.connectorWorkingDirectory).toBe(f.root);
      const list = f.receive('/repo');
      const replies = f.replies.length;
      expect(f.task(list).phase).toBe('pending');
      expect(f.replies).toHaveLength(replies);
      await f.bridge.tick();
      expect(f.replies.at(-1)).not.toContain(f.root);
      const switchId = f.receive('/repo one');
      expect(Object.values(f.read().routes)).toEqual(['session-1']);
      await f.bridge.tick();
      expect(f.task(switchId).managementOutcome).toBe('applied');
      expect(Object.values(f.read().routes)).toHaveLength(0);
      expect(Object.values(f.read().repositories!)[0].relative).toBe('one');
      const restored = new DingtalkBridge(f.options);
      f.receive('second', {}, restored); await restored.tick();
      expect(f.calls[1].target.sessionId).toBeUndefined();
      expect(f.calls[1].options?.connectorWorkingDirectory).toBe(join(f.root, 'one'));
      expect(validateTriggerRequest(f.calls[1]).ok).toBe(true);
      f.receive('continue', {}, restored); await restored.tick();
      expect(f.calls[2].target.sessionId).toBe('session-2');
      expect(f.calls[2].options?.connectorWorkingDirectory).toBeUndefined();
      expect(validateTriggerRequest(f.calls[2]).ok).toBe(true);
      f.receive('/repo .', {}, restored); await restored.tick();
      f.receive('back to root', {}, restored); await restored.tick();
      expect(f.calls[3].options?.connectorWorkingDirectory).toBe(f.root);
      expect(f.readConfig().raw).toBe(configRaw);
    } finally { f.cleanup(); }
  });

  it('keeps personal selections route-local and does not allow an ordinary member to list/switch a shared route', async () => {
    const f = await fixture();
    try {
      f.receive('/repo one', { senderStaffId: 'bob' }); await f.bridge.tick();
      f.receive('alice root'); await f.bridge.tick();
      expect(f.calls[0].options?.connectorWorkingDirectory).toBe(f.root);
      f.receive('bob one', { senderStaffId: 'bob' }); await f.bridge.tick();
      expect(f.calls[1].options?.connectorWorkingDirectory).toBe(join(f.root, 'one'));
      await f.change({ groupSessionMode: 'shared' });
      for (const command of ['/repo', '/repo two']) {
        const id = f.receive(`@Bot ${command}`, { senderStaffId: 'bob', conversationType: '2' });
        expect(f.task(id).kind).toBe('reply');
      }
      await f.bridge.tick();
      f.receive('@Bot /repo two', { conversationType: '2' }); await f.bridge.tick();
      f.receive('shared', { senderStaffId: 'bob', conversationType: '2' }); await f.bridge.tick();
      expect(f.calls.at(-1)?.options?.connectorWorkingDirectory).toBe(join(f.root, 'two'));
    } finally { f.cleanup(); }
  });

  it('does not let even an admin switch an in-flight shared route or admit a turn during a pending switch', async () => {
    const f = await fixture();
    try {
      await f.change({ groupSessionMode: 'shared' });
      f.options.core.result = async () => ({ ok: true, state: 'pending' });
      f.receive('busy', { senderStaffId: 'bob', conversationType: '2' }); await f.bridge.tick();
      const id = f.receive('/repo one', { conversationType: '2' }); await f.bridge.tick();
      expect(f.task(id).kind).toBe('reply');
      expect(Object.values(f.read().routes)).toEqual(['session-1']);
      expect(Object.values(f.read().repositories!)[0].relative).toBe('.');
      // Independent idle single route may switch; the subsequent prompt must
      // not freeze the old directory while that intent is still queued.
      f.receive('/repo two');
      const blocked = f.receive('too early');
      expect(f.task(blocked).kind).toBe('reply');
      await f.bridge.tick();
      expect(f.calls).toHaveLength(1);
    } finally { f.cleanup(); }
  });

  it('rejects traversal and symlink escape, without leaking absolute paths in replies', async () => {
    const f = await fixture();
    try {
      const outside = join(realpathSync(f.directory), 'outside'); mkdirSync(outside);
      symlinkSync(outside, join(f.root, 'escape'));
      for (const command of ['/repo ../outside', '/repo one/../../outside', '/repo escape', `/repo ${outside}`]) {
        const id = f.receive(command); await f.bridge.tick();
        expect(f.task(id).managementOutcome).not.toBe('applied');
      }
      f.receive('/repo'); await f.bridge.tick();
      expect(f.replies.join('\n')).not.toContain(outside);
      expect(f.replies.join('\n')).not.toContain(f.root);
      expect(f.replies.at(-1)).not.toContain('escape');
      expect(f.read().repositories).toBeUndefined();
    } finally { f.cleanup(); }
  });

  it('revalidates a selected directory after admission and refuses an escaped frozen trigger', async () => {
    const f = await fixture();
    try {
      f.receive('/repo one'); await f.bridge.tick();
      const id = f.receive('hello');
      const frozen = f.task(id).request;
      const outside = join(realpathSync(f.directory), 'outside');
      renameSync(join(f.root, 'one'), outside);
      symlinkSync(outside, join(f.root, 'one'));
      await f.bridge.tick();
      expect(f.calls).toHaveLength(0);
      expect(f.task(id).request).toEqual(frozen);
      expect(f.task(id).phase).toBe('revoked');
    } finally { f.cleanup(); }
  });

  it('checks shared admin authority again after an unrelated remote wait', async () => {
    const pending = deferred<void>(), entered = deferred<void>();
    const f = await fixture();
    try {
      await f.change({ groupSessionMode: 'shared' });
      f.options.reply = async () => { entered.resolve(); await pending.promise; };
      f.receive('/status'); const tick = f.bridge.tick(); await entered.promise;
      const repo = f.receive('/repo one', { conversationType: '2' });
      await f.change({ admins: ['bob'] });
      pending.resolve(); await tick;
      expect(f.task(repo).phase).toBe('revoked');
      expect(f.read().repositories).toBeUndefined();
    } finally { pending.resolve(); await f.bridge.close(); f.cleanup(); }
  });

  it('rejects changed approved roots/core configuration before a frozen turn can execute', async () => {
    const f = await fixture();
    try {
      const id = f.receive('hello');
      await f.change({ managedCore: { ...f.config.managedCore, model: 'new-model' } });
      await f.bridge.tick();
      expect(f.calls).toHaveLength(0);
      expect(f.task(id).phase).toBe('revoked');
    } finally { f.cleanup(); }
  });

  it('refuses a replaced approved root and does not silently relocate a saved selection on restart', async () => {
    const f = await fixture();
    try {
      f.receive('/repo one'); await f.bridge.tick();
      const id = f.receive('hello');
      const moved = join(realpathSync(f.directory), 'moved-root');
      renameSync(f.root, moved); symlinkSync(moved, f.root);
      await f.bridge.tick();
      expect(f.task(id).phase).toBe('revoked');
      expect(f.calls).toHaveLength(0);
      const restored = new DingtalkBridge(f.options);
      expect(() => f.receive('do not relocate', {}, restored)).toThrow();
      expect(Object.values(f.read().repositories!)[0].root).toBe(f.root);
    } finally { f.cleanup(); }
  });

  it('does not dispatch a second task or reply when quiesced during an ACL effect', async () => {
    const entered = deferred<void>(), release = deferred<void>();
    const f = await fixture({ managementDependencies: { commitConfiguration: async input => {
      entered.resolve(); await release.promise; return commitDingtalkConfiguration(input);
    } } });
    try {
      f.receive('/grant charlie');
      const ticking = f.bridge.tick(); await entered.promise;
      f.receive('later turn'); f.bridge.quiesce();
      let closed = false;
      const close = f.bridge.close().then(() => { closed = true; });
      await flushDingtalk(); expect(closed).toBe(false);
      release.resolve(); await ticking; await close;
      expect(f.readConfig().config.allowedUsers).toContain('charlie');
      expect(f.calls).toHaveLength(0); expect(f.replies).toHaveLength(0);
    } finally { release.resolve(); await f.bridge.close(); f.cleanup(); }
  });
});
