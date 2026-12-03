import { describe, expect, it } from 'vitest';

import { resolveDispatchLaunchIdentity } from '../src/core/dispatch-launch-identity.js';
import {
  DISPATCH_LAUNCH_BACKEND_TYPES,
  DISPATCH_LAUNCH_POLICY_SCHEMA_VERSION,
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

  it('supports default Codex under target defaults but keeps the managed path Codex-only', () => {
    expect(resolveDispatchLaunchIdentity(botConfig({ cliId: 'codex' }), true).cliId).toBe('codex');
    expect(() => resolveDispatchLaunchIdentity(botConfig({ cliId: 'codex' }), false))
      .toThrow('dispatch launch policy is unavailable');
    // Managed (override) mode reaches the CLI gate only after a policy exists.
    expect(() => resolveDispatchLaunchIdentity(botConfig({ cliId: 'claude-code', dispatchLaunchPolicy: policy }), false))
      .toThrow('supports only the official Codex TUI');
  });

  it.each(ALL_CLI_IDS)('resolves the workspace and executable of registered adapter %s', cliId => {
    const resolve = () => resolveDispatchLaunchIdentity(botConfig({ cliId, backendType: 'pty' }), true);
    if (isRemoteCliId(cliId) || cliId === 'mira') {
      expect(resolve).toThrow(/verified host directory/);
    } else {
      expect(resolve()).toMatchObject({ cliId, executable: rawCliExecutable(cliId), backendType: 'pty' });
    }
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
