import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  dingtalkRestartSettingsFingerprint, type DingtalkRuntimeConfig,
} from '../src/im/dingtalk/contract/runtime-config.js';
import {
  readDingtalkRuntime, writeDingtalkRuntime, type DingtalkRuntimeRecord,
} from '../src/im/dingtalk/config/runtime.js';
import { dingtalkConfigId } from '../src/im/dingtalk/config/discovery.js';
import { dingtalkFleetMemberName } from '../src/im/dingtalk/contract/fleet-member.js';
import { commitDingtalkConfiguration, readDingtalkConfiguration } from '../src/im/dingtalk/config/store.js';
import { readDingtalkDesiredStates, setDingtalkDesiredState } from '../src/im/dingtalk/config/fleet-desired-state.js';
import {
  runDingtalkLifecycle, type DingtalkLifecycleDeps, type DingtalkLifecycleReason,
} from '../src/cli/dingtalk/lifecycle.js';
import { runDingtalkGateway, type DingtalkGatewayCommandOptions } from '../src/im/dingtalk/gateway/command.js';
import { DingtalkHaltedError } from '../src/im/dingtalk/protocol/types.js';
import type { FleetCommandResult } from '../src/core/fleet-command-queue.js';
import { dingtalkRuntimeFixture } from './helpers/dingtalk-runtime-config.js';
import { deferred, dingtalkTemp, testDingtalkConfig } from './helpers/dingtalk.js';

function config(): DingtalkRuntimeConfig {
  return { ...testDingtalkConfig(), managedCore: {
    botId: 'local_fingerprint', cli: 'codex', backend: 'pty', port: 19200,
    workingDirectory: '/not-created/workspace', stateDir: '/not-created/state', model: 'model-one',
  } };
}
function runtime(configId = 'a'.repeat(64)): DingtalkRuntimeRecord {
  return { version: 1, configId, pid: 4321, processStart: 'test-birth', supervised: true,
    phase: 'connected', updatedAt: '2026-12-02T00:00:00.000Z' };
}

describe('restart-only settings fingerprint', () => {
  it('uses a fixed field order and lexical path normalization without filesystem access', () => {
    const original = config(), core = original.managedCore;
    const reordered: DingtalkRuntimeConfig = {
      managedCore: {
        model: core.model, port: core.port, stateDir: '/not-created/unused/../state/',
        workingDirectory: '/not-created/workspace/./', backend: core.backend, cli: core.cli, botId: core.botId,
      },
      secretEnv: original.secretEnv, groupSessionMode: original.groupSessionMode, admins: original.admins,
      allowedUsers: original.allowedUsers, robotCode: original.robotCode, corpId: original.corpId,
      clientId: original.clientId, version: 1,
    };
    const before = JSON.stringify(reordered);
    const fingerprint = dingtalkRestartSettingsFingerprint(original);
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(dingtalkRestartSettingsFingerprint(reordered)).toBe(fingerprint);
    expect(JSON.stringify(reordered)).toBe(before);
  });

  it('ignores hot fields without hiding a pending restart-only change', () => {
    const original = config();
    const hot = { ...original, displayName: 'renamed', allowedUsers: ['carol'], admins: ['carol'],
      groupSessionMode: 'shared' as const };
    expect(dingtalkRestartSettingsFingerprint(hot)).toBe(dingtalkRestartSettingsFingerprint(original));
    const changed = { ...original, managedCore: { ...original.managedCore, cli: 'claude' } };
    const laterHot = { ...hot, managedCore: changed.managedCore };
    expect(dingtalkRestartSettingsFingerprint(laterHot)).toBe(dingtalkRestartSettingsFingerprint(changed));
    expect(dingtalkRestartSettingsFingerprint(laterHot)).not.toBe(dingtalkRestartSettingsFingerprint(original));
  });

  it('includes every frozen identity, credential reference, and managed-core field', () => {
    const original = config(), core = original.managedCore;
    const changed: DingtalkRuntimeConfig[] = [
      { ...original, clientId: 'other-client' }, { ...original, corpId: 'other-corp' },
      { ...original, robotCode: 'other-robot' }, { ...original, secretEnv: 'DINGTALK_OTHER_SECRET' },
      { ...original, secretEnv: undefined, secretFile: '/private/credential-a' },
      ...[
        { botId: 'local_other' }, { cli: 'claude' }, { backend: 'tmux' as const },
        { workingDirectory: '/other-workspace' }, { stateDir: '/other-state' }, { port: 19201 },
        { model: 'model-two' }, { model: undefined }, { model: ' model-one ' },
      ].map(edit => ({ ...original, managedCore: { ...core, ...edit } })),
    ];
    const fingerprint = dingtalkRestartSettingsFingerprint(original);
    for (const next of changed) expect(dingtalkRestartSettingsFingerprint(next)).not.toBe(fingerprint);
    const byFile = { ...original, secretEnv: undefined, secretFile: '/private/credential-a' };
    expect(dingtalkRestartSettingsFingerprint({ ...byFile, secretFile: '/private/credential-b' }))
      .not.toBe(dingtalkRestartSettingsFingerprint(byFile));
  });
});

describe('backward-compatible runtime settings evidence', () => {
  it('round-trips old records without inventing a fingerprint and new records with one', () => {
    const f = dingtalkTemp();
    try {
      const record = runtime();
      writeDingtalkRuntime(f.file, record);
      expect(readDingtalkRuntime(f.file)).toEqual(record);
      expect(readDingtalkRuntime(f.file)?.settingsFingerprint).toBeUndefined();
      const next = { ...record, settingsFingerprint: dingtalkRestartSettingsFingerprint(config()) };
      writeDingtalkRuntime(f.file, next);
      expect(readDingtalkRuntime(f.file)).toEqual(next);
      expect(readFileSync(f.file, 'utf8')).not.toContain('/not-created/');
    } finally { f.cleanup(); }
  });

  it('fails closed for malformed present fingerprints without overwriting valid evidence', () => {
    const f = dingtalkTemp();
    try {
      const valid = { ...runtime(), settingsFingerprint: dingtalkRestartSettingsFingerprint(config()) };
      for (const fingerprint of ['', 'a'.repeat(63), 'a'.repeat(65), 'G'.repeat(64), 'A'.repeat(64), 0, null, [], {}]) {
        writeFileSync(f.file, JSON.stringify({ ...valid, settingsFingerprint: fingerprint }), { mode: 0o600 });
        expect(() => readDingtalkRuntime(f.file)).toThrow('dingtalk_runtime_unavailable');
        writeDingtalkRuntime(f.file, valid);
        const before = readFileSync(f.file, 'utf8');
        expect(() => writeDingtalkRuntime(f.file, { ...valid, settingsFingerprint: fingerprint as string }))
          .toThrow('dingtalk_runtime_unavailable');
        expect(readFileSync(f.file, 'utf8')).toBe(before);
      }
    } finally { f.cleanup(); }
  });

  it.each(['hot', 'restart'] as const)('publishes the frozen gateway fingerprint and applies the shared %s change boundary', async change => {
    const f = await dingtalkRuntimeFixture(), controller = new AbortController();
    const started = deferred<void>(), lifetime = deferred<void>();
    const file = join(f.botRoot, 'runtime.json');
    const expected = dingtalkRestartSettingsFingerprint(f.config);
    let settings!: Parameters<NonNullable<DingtalkGatewayCommandOptions['createGateway']>>[0];
    let startingRecord: DingtalkRuntimeRecord | undefined;
    let running: Promise<number> | undefined;
    try {
      running = runDingtalkGateway(f.file, {
        signal: controller.signal, pollMs: 60_000,
        env: { BOTMUX_DINGTALK_ROOT: f.root, DINGTALK_TEST_SECRET: 'fake-secret' },
        startCore: async () => {
          startingRecord = readDingtalkRuntime(file, f.root);
          return { pid: 4321, credential: 'x'.repeat(43), stop: async () => {} };
        },
        proveCore: async () => ({ bootId: 'test-boot', binding: 'test-binding' }),
        createGateway: options => {
          settings = options;
          return {
            bridge: { tick: async () => {} },
            stream: { start: () => { options.onState?.('connected'); started.resolve(); return lifetime.promise; } },
            stop: async () => { lifetime.resolve(); },
          };
        },
      });
      await Promise.race([started.promise, running.then(code => { throw new Error(`gateway ended before ready: ${code}`); })]);
      expect(startingRecord).toMatchObject({ phase: 'starting', settingsFingerprint: expected });
      expect(readDingtalkRuntime(file, f.root)).toMatchObject({ phase: 'connected', settingsFingerprint: expected });
      const before = readDingtalkConfiguration(f.file, f.root);
      const hot = { ...before.config, displayName: 'new-name', allowedUsers: ['alice', 'carol'], groupSessionMode: 'shared' as const };
      await commitDingtalkConfiguration({
        file: f.file, root: f.root, expectedRaw: before.raw,
        value: change === 'hot' ? hot : { ...hot, managedCore: { ...hot.managedCore, model: 'new-model' } },
      });
      if (typeof settings.config !== 'function') throw new Error('expected live configuration provider');
      const current = settings.config;
      if (change === 'hot') {
        expect(current()).toMatchObject({ allowedUsers: ['alice', 'carol'], groupSessionMode: 'shared' });
        expect(current()).not.toHaveProperty('managedCore');
        controller.abort();
        expect(await running).toBe(0);
      } else {
        expect(() => current()).toThrow(DingtalkHaltedError);
        lifetime.reject(new DingtalkHaltedError());
        expect(await running).toBe(78);
      }
      expect(readDingtalkRuntime(file, f.root)).toMatchObject({
        phase: change === 'hot' ? 'stopped' : 'failed', settingsFingerprint: expected,
      });
    } finally { controller.abort(); lifetime.resolve(); await running; f.cleanup(); }
  });
});

function lifecycleDeps(outcomes: Array<'ok' | 'pending' | 'fleet_down'>) {
  let now = 0, locked = false, reconciles = 0;
  const submitted: string[] = [], withdrawn: string[] = [], results = new Map<string, FleetCommandResult>();
  const deps: DingtalkLifecycleDeps = {
    withLock: async fn => { locked = true; try { return await fn(); } finally { locked = false; } },
    submit: (op, name) => {
      expect(locked).toBe(true);
      const outcome = outcomes[submitted.length] ?? 'ok';
      submitted.push(op);
      if (outcome === 'fleet_down') return { ok: false, reason: 'fleet_down', message: 'offline', name };
      const id = String(submitted.length);
      if (outcome === 'ok') results.set(id, {
        id, op, name, ok: true, state: op === 'stop-member' ? 'stopped' : 'started', at: new Date().toISOString(),
      });
      return { ok: true, id, name, supervisor: { pid: 4321, processStart: 'fake' } };
    },
    result: id => { expect(locked).toBe(false); return results.get(id); },
    alive: () => true,
    withdraw: id => { withdrawn.push(id); return true; },
    reconcile: () => { reconciles++; return true; },
    now: () => now, sleep: async ms => { now += ms; },
    inspectRuntime: () => ({ status: 'unverifiable' }),
  };
  return { deps, submitted, withdrawn, reconciles: () => reconciles };
}

describe('additive lifecycle result reasons', () => {
  it('identifies missing registrations and unmanaged instances without writing fleet intent', async () => {
    const f = await dingtalkRuntimeFixture(), d = lifecycleDeps([]);
    try {
      const absent = await runDingtalkLifecycle({ op: 'start', target: 'not-registered', root: f.root }, d.deps);
      expect(absent).toMatchObject({ ok: false, reason: 'not_found' });
      expect(absent.member).toBeUndefined();
      const id = dingtalkConfigId(f.file);
      writeDingtalkRuntime(join(f.botRoot, 'runtime.json'), { ...runtime(id), supervised: false }, f.root);
      const external = await runDingtalkLifecycle({ op: 'stop', target: id, root: f.root }, d.deps);
      expect(external).toMatchObject({ ok: false, reason: 'unmanaged_instance', member: dingtalkFleetMemberName(id) });
      expect(d.submitted).toEqual([]);
      expect(readDingtalkDesiredStates(f.root)).toEqual({});
    } finally { f.cleanup(); }
  });

  const cases: Array<{
    op: 'start' | 'stop' | 'restart'; running: boolean; outcomes: Array<'ok' | 'pending' | 'fleet_down'>;
    ok: boolean; reason?: DingtalkLifecycleReason;
  }> = [
    { op: 'start', running: false, outcomes: ['ok'], ok: true },
    { op: 'stop', running: true, outcomes: ['ok'], ok: true },
    { op: 'restart', running: true, outcomes: ['ok', 'ok'], ok: true },
    { op: 'start', running: false, outcomes: ['fleet_down'], ok: false, reason: 'fleet_down' },
    { op: 'stop', running: true, outcomes: ['fleet_down'], ok: true, reason: 'fleet_down' },
    { op: 'restart', running: true, outcomes: ['fleet_down'], ok: false, reason: 'fleet_down' },
    { op: 'restart', running: true, outcomes: ['ok', 'fleet_down'], ok: false, reason: 'fleet_down' },
    { op: 'start', running: false, outcomes: ['pending'], ok: false, reason: 'unconfirmed' },
    { op: 'stop', running: true, outcomes: ['pending'], ok: false, reason: 'unconfirmed' },
    { op: 'restart', running: true, outcomes: ['pending'], ok: false, reason: 'stop_unconfirmed' },
    { op: 'restart', running: true, outcomes: ['ok', 'pending'], ok: false, reason: 'start_unconfirmed' },
  ];
  it.each(cases)('preserves $op outcome/intent for $outcomes and adds $reason', async scenario => {
    const f = await dingtalkRuntimeFixture(), d = lifecycleDeps(scenario.outcomes), id = dingtalkConfigId(f.file);
    try {
      if (scenario.running) await setDingtalkDesiredState(id, 'running', f.root);
      const result = await runDingtalkLifecycle({ op: scenario.op, target: id, root: f.root }, d.deps);
      expect(result.ok).toBe(scenario.ok);
      expect(result.reason).toBe(scenario.reason);
      expect(result.member).toBe(dingtalkFleetMemberName(id));
      expect(typeof result.message).toBe('string');
      expect(result.message.length).toBeGreaterThan(0);
      expect(d.submitted).toEqual(scenario.op === 'restart' && scenario.outcomes.length === 2
        ? ['stop-member', 'start-member'] : [scenario.op === 'start' ? 'start-member' : 'stop-member']);
      expect(d.withdrawn).toHaveLength(scenario.outcomes.includes('pending') ? 1 : 0);
      expect(d.reconciles()).toBe(1);
      expect(readDingtalkDesiredStates(f.root)[id]?.desired).toBe(scenario.op === 'stop' ? 'stopped' : 'running');
    } finally { f.cleanup(); }
  });
});
