import { describe, expect, it } from 'vitest';

import { resolveDispatchLaunchIdentity } from '../src/core/dispatch-launch-identity.js';
import {
  DISPATCH_LAUNCH_BACKEND_TYPES,
  DISPATCH_LAUNCH_POLICY_SCHEMA_VERSION,
  dispatchLaunchIdentityDigest,
  dispatchLaunchPolicyDigest,
  type DispatchLaunchPolicyV1,
} from '../src/core/dispatch-launch-contract.js';
import { ALL_CLI_IDS, rawCliExecutable } from '../src/adapters/cli/registry.js';
import { isRemoteCliId } from '../src/core/remote-cli-ids.js';
import type { BotConfig } from '../src/bot-registry.js';

function botConfig(overrides: Record<string, unknown>): BotConfig {
  return { larkAppId: 'cli_target', cliId: 'claude-code', ...overrides } as unknown as BotConfig;
}

const policy: DispatchLaunchPolicyV1 = {
  schemaVersion: DISPATCH_LAUNCH_POLICY_SCHEMA_VERSION,
  enabled: true,
  allowedSourceAppIds: ['cli_source'],
  allowedModels: ['gpt-5.6-sol'],
  allowedReasoningEfforts: ['high'],
};

describe('resolveDispatchLaunchIdentity target-defaults', () => {
  it('freezes a default Claude Code bot (no explicit runtime or path) instead of throwing', () => {
    const identity = resolveDispatchLaunchIdentity(botConfig({ cliId: 'claude-code' }), true);
    expect(identity.cliId).toBe('claude-code');
    expect(identity.executable).toBe('claude');
    expect(identity.cliRuntimeDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(identity.policyDigest).toMatch(/^sha256:/);
    expect(identity.codexRpcInput).toBe(false);
    expect(DISPATCH_LAUNCH_BACKEND_TYPES).toContain(identity.backendType);
  });

  it('supports codex, antigravity, and claude-code for managed overrides while rejecting unsupported harnesses and existingAppServer', () => {
    expect(resolveDispatchLaunchIdentity(botConfig({ cliId: 'codex' }), true).cliId).toBe('codex');
    expect(() => resolveDispatchLaunchIdentity(botConfig({ cliId: 'codex' }), false))
      .toThrow('dispatch launch policy is unavailable');
    expect(resolveDispatchLaunchIdentity(botConfig({ cliId: 'codex', dispatchLaunchPolicy: policy }), false).cliId).toBe('codex');
    expect(resolveDispatchLaunchIdentity(botConfig({ cliId: 'antigravity', dispatchLaunchPolicy: policy }), false).cliId).toBe('antigravity');
    expect(resolveDispatchLaunchIdentity(botConfig({ cliId: 'claude-code', dispatchLaunchPolicy: policy }), false).cliId).toBe('claude-code');
    // Unverified/excluded harnesses stay rejected with a clear message.
    expect(() => resolveDispatchLaunchIdentity(botConfig({ cliId: 'codex-app', dispatchLaunchPolicy: policy }), false))
      .toThrow(/unsupported cliId "codex-app"/);
    expect(() => resolveDispatchLaunchIdentity(botConfig({ cliId: 'traex', dispatchLaunchPolicy: policy }), false))
      .toThrow(/unsupported cliId "traex"/);
    // Existing app server (Codex and Antigravity shared server) is explicitly rejected in managed mode.
    expect(() => resolveDispatchLaunchIdentity(
      botConfig({ cliId: 'codex', existingAppServer: { endpoint: 'ws://127.0.0.1:9912' }, dispatchLaunchPolicy: policy }),
      false,
    )).toThrow('existing app server');
    expect(() => resolveDispatchLaunchIdentity(
      botConfig({ cliId: 'antigravity', existingAppServer: { newTopics: 'create' }, dispatchLaunchPolicy: policy }),
      false,
    )).toThrow('existing app server');
  });

  it('refuses readonly targets at both preparation and final identity resolution', () => {
    const readonlyBot = botConfig({ cliId: 'claude-code', sandbox: 'readonly', dispatchLaunchPolicy: policy });
    expect(() => resolveDispatchLaunchIdentity(readonlyBot, true)).toThrow('does not support readonly');
    expect(() => resolveDispatchLaunchIdentity(readonlyBot, false)).toThrow('does not support readonly');
  });

  it.each(ALL_CLI_IDS)('resolves the workspace and executable of registered adapter %s', cliId => {
    const resolve = () => resolveDispatchLaunchIdentity(botConfig({ cliId, backendType: 'tmux' }), true);
    if (isRemoteCliId(cliId)) {
      expect(resolve).toThrow();
    } else if (cliId === 'mira') {
      expect(resolve).toThrow();
      // A path override supplies an otherwise missing executable, so rejection
      // must come from the remote workspace rather than executable discovery.
      expect(() => resolveDispatchLaunchIdentity(
        botConfig({ cliId, backendType: 'tmux', cliPathOverride: '/bin/true' }), true,
      )).toThrow();
    } else if (cliId === 'dsh-web') {
      // The agent runs on the external DSH Web Host; there is no local CLI
      // executable to attest in the verified host directory.
      expect(resolve).toThrow(/no local executable/);
    } else {
      expect(resolve()).toMatchObject({ cliId, executable: rawCliExecutable(cliId), backendType: 'tmux' });
    }
  });

  it('freezes effective adapter, launcher, and model backend variants', () => {
    expect(resolveDispatchLaunchIdentity(
      botConfig({ cliId: 'dsh', dshRuntime: 'tui', backendType: 'tmux' }), true,
    )).toMatchObject({ cliId: 'dsh-tui', executable: 'dsh-tui' });

    const direct = resolveDispatchLaunchIdentity(
      botConfig({ cliId: 'traex', modelBackendVariant: 'standard' }), true,
    );
    const forge = resolveDispatchLaunchIdentity(
      botConfig({ cliId: 'traex', cliLaunchMode: 'forge-traex', modelBackendVariant: 'standard' }), true,
    );
    expect(forge.executable).toBe('forge');
    expect(dispatchLaunchIdentityDigest(forge)).not.toBe(dispatchLaunchIdentityDigest(direct));

    const max = resolveDispatchLaunchIdentity(
      botConfig({ cliId: 'traex', modelBackendVariant: 'max' }), true,
    );
    expect(dispatchLaunchIdentityDigest(max)).not.toBe(dispatchLaunchIdentityDigest(direct));
  });

  it('allows a fresh local RPC thread but refuses an existing server or attached terminal', () => {
    expect(resolveDispatchLaunchIdentity(botConfig({ cliId: 'codex', codexRpcInput: true }), true).codexRpcInput).toBe(true);
    expect(() => resolveDispatchLaunchIdentity(botConfig({ existingAppServer: {} }), true)).toThrow('existing app server');
    expect(() => resolveDispatchLaunchIdentity(botConfig({ backendType: 'orca' }), true)).toThrow('orca');
  });

  it('uses the real policy digest when a policy block is configured', () => {
    const identity = resolveDispatchLaunchIdentity(
      botConfig({ cliId: 'codex', dispatchLaunchPolicy: policy }),
      true,
    );
    expect(identity.policyDigest).toBe(dispatchLaunchPolicyDigest(policy));
  });
});
