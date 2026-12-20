/**
 * Which processes of a native gateway core still count as one
 * (core/runtime-mode.ts isNativeGatewayCoreEnv), given the environment each
 * inherits: the core daemon and its workers do; its CLI sessions do not, so a
 * `botmux serve --api-only` started from inside one is a bare core; and a fleet
 * member started from such a session carries none of it. Real environment
 * builders end to end, from the env the WeCom managed-core launcher produces.
 */
import { describe, expect, it } from 'vitest';
import { buildBotWorkerEnv, buildSessionChildEnv, type EnvPolicy } from '../src/core/env-policy.js';
import {
  gatewayMergedTurnsEnabled, isCoreOnlyEnv, isNativeGatewayCoreEnv, NATIVE_GATEWAY_MERGED_TURNS_ENV,
} from '../src/core/runtime-mode.js';
import { dingtalkManagedCoreEnvironment } from '../src/im/dingtalk/config/managed-core-env.js';
import { wecomManagedCoreEnvironment } from '../src/im/wecom/config/managed-core-env.js';
import { nativeGatewayManagedCoreEnvironment } from '../packages/native-gateway-sdk/src/managed-core.js';
import { scrubCoreOnlyServiceEnv } from '../src/utils/child-env.js';

const managedCore = {
  botId: 'local_mark_fixture', cli: 'codex', backend: 'pty', workingDirectory: '/test/work',
  port: 19996, stateDir: '/test/core',
} as const;
const coreDaemonEnv = wecomManagedCoreEnvironment({ managedCore }, { HOME: '/test/home', PATH: '/usr/bin' });

const POLICIES: ReadonlyArray<[string, EnvPolicy | undefined]> = [
  ['inherit envPolicy', undefined],
  ['strict envPolicy', { mode: 'strict' }],
];

describe('the native gateway core mark', () => {
  it('marks the core daemon the managed-core launcher starts', () => {
    expect(isNativeGatewayCoreEnv(coreDaemonEnv)).toBe(true);
    expect(coreDaemonEnv.BOTMUX_CORE_BACKEND).toBe('hc');
    expect(gatewayMergedTurnsEnabled(coreDaemonEnv)).toBe(true);
  });

  it('requires both native core mode and explicit opt-in to settle merged requests', () => {
    expect(gatewayMergedTurnsEnabled({ BOTMUX_CORE_ONLY: '1', BOTMUX_NATIVE_GATEWAY_CORE: '1' })).toBe(false);
    expect(gatewayMergedTurnsEnabled({ ...coreDaemonEnv, [NATIVE_GATEWAY_MERGED_TURNS_ENV]: '0' })).toBe(false);
    expect(gatewayMergedTurnsEnabled({ ...coreDaemonEnv, BOTMUX_NATIVE_GATEWAY_CORE: '0' })).toBe(false);
    expect(gatewayMergedTurnsEnabled({ ...coreDaemonEnv, BOTMUX_CORE_ONLY: '0' })).toBe(false);
  });

  it.each(POLICIES)('reaches the core workers (%s)', (_label, policy) => {
    const worker = buildBotWorkerEnv(coreDaemonEnv, policy);
    expect(isNativeGatewayCoreEnv(worker)).toBe(true);
    expect(gatewayMergedTurnsEnabled(worker)).toBe(true);
  });

  it.each(POLICIES)('DingTalk and SDK cores never inherit the WeCom opt-in (%s)', (_label, policy) => {
    const dingtalk = dingtalkManagedCoreEnvironment({ managedCore }, coreDaemonEnv);
    const plugin = nativeGatewayManagedCoreEnvironment({ ...managedCore, webProxyBasePort: 19800 }, coreDaemonEnv);
    for (const env of [dingtalk, plugin]) {
      expect(isNativeGatewayCoreEnv(env)).toBe(true);
      expect(gatewayMergedTurnsEnabled(env)).toBe(false);
      expect(gatewayMergedTurnsEnabled(buildBotWorkerEnv(env, policy))).toBe(false);
    }
  });

  it.each(POLICIES)('stops at the CLI boundary, while the core-only mode itself may pass (%s)', (_label, policy) => {
    const worker = buildBotWorkerEnv(coreDaemonEnv, policy);
    const cli = buildSessionChildEnv(worker, policy);
    expect(isNativeGatewayCoreEnv(cli)).toBe(false);
    expect(cli[NATIVE_GATEWAY_MERGED_TURNS_ENV]).toBeUndefined();
    if (!policy) expect(isCoreOnlyEnv(cli)).toBe(true);
  });

  it('is gone from a fleet member started inside a core session', () => {
    const session = buildBotWorkerEnv(coreDaemonEnv);
    scrubCoreOnlyServiceEnv(session);
    expect(isCoreOnlyEnv(session)).toBe(false);
    expect(session[NATIVE_GATEWAY_MERGED_TURNS_ENV]).toBeUndefined();
    expect(isNativeGatewayCoreEnv({ ...session, BOTMUX_CORE_ONLY: '1' })).toBe(false);
  });
});
