// Regression cover for the classic --repo dispatch binding path: schema-parse
// at register time keeps malformed shapes out of the store, and the
// target-policy digest gate is authoritative at apply time — a stale digest
// (target rotated allow-lists / disabled after register) refuses to activate.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  evaluateDispatchLaunchBindingApplication as applyBinding,
  registerDispatchLaunchBinding,
  type DispatchLaunchBinding,
} from '../src/core/dispatch-launch-binding.js';
import type { BotConfig } from '../src/bot-registry.js';
import {
  dispatchLaunchPolicyDigest,
  evaluateDispatchLaunchPolicy,
  type DispatchLaunchPolicyV1,
} from '../src/core/dispatch-launch-contract.js';
import {
  dispatchLaunchBindingConfigDigest,
  validateDispatchLaunchBindingTarget,
} from '../src/core/dispatch-launch-identity.js';
import { config } from '../src/config.js';
import { logger } from '../src/utils/logger.js';
import type { Session } from '../src/types.js';

const evaluateDispatchLaunchBindingApplication = applyBinding.bind(undefined, () => true);

const basePolicy: DispatchLaunchPolicyV1 = {
  schemaVersion: 1,
  enabled: true,
  allowedSourceAppIds: ['cli_source'],
  allowedModels: ['gpt-6-astra'],
  allowedReasoningEfforts: ['high'],
};

function goodBinding(overrides: Partial<DispatchLaunchBinding> = {}): DispatchLaunchBinding {
  return {
    version: 1,
    targetLarkAppId: 'cli_target',
    chatId: 'oc_chat',
    rootMessageId: 'om_root',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    requested: { model: 'gpt-6-astra', reasoningEffort: 'high' },
    effective: { model: 'gpt-6-astra', reasoningEffort: 'high' },
    ...overrides,
  };
}

function session(): Session {
  return {
    sessionId: 's1',
    chatId: 'oc_chat',
    rootMessageId: 'om_root',
    title: 't',
    status: 'active',
    createdAt: new Date().toISOString(),
    larkAppId: 'cli_target',
  };
}

describe('dispatch launch policy evaluation', () => {
  it('rejects an absent policy', () => {
    const result = evaluateDispatchLaunchPolicy({
      sourceLarkAppId: 'cli_source',
      effective: { model: 'gpt-6-astra', reasoningEffort: 'high' },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errorCode).toBe('POLICY_DENIED');
  });

  it('rejects a disabled policy', () => {
    const result = evaluateDispatchLaunchPolicy({
      policy: { ...basePolicy, enabled: false },
      sourceLarkAppId: 'cli_source',
      effective: { model: 'gpt-6-astra', reasoningEffort: 'high' },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errorCode).toBe('POLICY_DENIED');
  });

  it('rejects an unauthorized source app', () => {
    const result = evaluateDispatchLaunchPolicy({
      policy: basePolicy,
      sourceLarkAppId: 'cli_other',
      effective: { model: 'gpt-6-astra', reasoningEffort: 'high' },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errorCode).toBe('UNAUTHORIZED_SOURCE');
  });

  it('rejects a model outside the allow-list', () => {
    const result = evaluateDispatchLaunchPolicy({
      policy: basePolicy,
      sourceLarkAppId: 'cli_source',
      effective: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errorCode).toBe('MODEL_UNSUPPORTED');
  });

  it('rejects a reasoning effort outside the allow-list', () => {
    const result = evaluateDispatchLaunchPolicy({
      policy: basePolicy,
      sourceLarkAppId: 'cli_source',
      effective: { model: 'gpt-6-astra', reasoningEffort: 'medium' },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errorCode).toBe('REASONING_EFFORT_UNSUPPORTED');
  });

  it('accepts allow-listed source+model+effort and produces a stable digest', () => {
    const first = evaluateDispatchLaunchPolicy({
      policy: basePolicy,
      sourceLarkAppId: 'cli_source',
      effective: { model: 'gpt-6-astra', reasoningEffort: 'high' },
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.policyDigest).toBe(dispatchLaunchPolicyDigest(basePolicy));
    // Adding an extra allowed model changes the canonical policy → digest drifts.
    const drifted: DispatchLaunchPolicyV1 = {
      ...basePolicy,
      allowedModels: [...basePolicy.allowedModels, 'gpt-5.6-sol'],
    };
    expect(dispatchLaunchPolicyDigest(drifted)).not.toBe(first.policyDigest);
  });
});

describe('registerDispatchLaunchBinding schema gate', () => {
  it('rejects an unknown reasoning effort at the boundary', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-'));
    expect(() => registerDispatchLaunchBinding(dir, goodBinding({
      effective: { model: 'gpt-6-astra', reasoningEffort: 'turbo' as unknown as 'high' },
    }))).toThrow();
  });

  it('rejects a missing model on the effective side', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-'));
    expect(() => registerDispatchLaunchBinding(dir, goodBinding({
      effective: { model: '', reasoningEffort: 'high' } as { model: string; reasoningEffort: 'high' },
    }))).toThrow();
  });

  it('rejects an extra key smuggled onto the effective override', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-'));
    expect(() => registerDispatchLaunchBinding(dir, goodBinding({
      effective: {
        model: 'gpt-6-astra',
        reasoningEffort: 'high',
        extra: 'value',
      } as unknown as { model: string; reasoningEffort: 'high' },
    }))).toThrow();
  });
});

describe('evaluateDispatchLaunchBindingApplication policy digest gate', () => {
  it('applies when the target policy digest matches the frozen one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-'));
    registerDispatchLaunchBinding(dir, goodBinding({
      policyDigest: dispatchLaunchPolicyDigest(basePolicy),
    }));
    const s = session();
    const applied = evaluateDispatchLaunchBindingApplication(dir, s, 'cli_target', basePolicy);
    expect(applied.status).toBe('applied');
    expect(s.reasoningEffort).toBe('high');
    expect(s.dispatchLaunchSpec?.effective).toMatchObject({
      model: 'gpt-6-astra', reasoningEffort: 'high',
    });
  });

  it('refuses to apply when the target policy digest has drifted', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-'));
    try {
      registerDispatchLaunchBinding(dir, goodBinding({
        policyDigest: dispatchLaunchPolicyDigest(basePolicy),
      }));
      const drifted: DispatchLaunchPolicyV1 = {
        ...basePolicy,
        allowedModels: [...basePolicy.allowedModels, 'gpt-5.6-sol'],
      };
      expect(evaluateDispatchLaunchBindingApplication(dir, session(), 'cli_target', drifted)).toMatchObject({
        status: 'rejected',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('warns on a real policy mismatch but stays quiet when no binding exists', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-'));
      expect(evaluateDispatchLaunchBindingApplication(dir, session(), 'cli_target', basePolicy).status).toBe('none');
      expect(warn).not.toHaveBeenCalled();

      registerDispatchLaunchBinding(dir, goodBinding({
        policyDigest: dispatchLaunchPolicyDigest(basePolicy),
      }));
      const drifted: DispatchLaunchPolicyV1 = {
        ...basePolicy,
        allowedModels: [...basePolicy.allowedModels, 'gpt-5.6-sol'],
      };
      expect(evaluateDispatchLaunchBindingApplication(dir, session(), 'cli_target', drifted)).toMatchObject({
        status: 'rejected',
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('policy_digest_mismatch'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('target=cli_target'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('root=om_root'));
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses to apply when the target policy is gone entirely', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-'));
    try {
      registerDispatchLaunchBinding(dir, goodBinding({
        policyDigest: dispatchLaunchPolicyDigest(basePolicy),
      }));
      expect(evaluateDispatchLaunchBindingApplication(dir, session(), 'cli_target', undefined)).toMatchObject({
        status: 'rejected',
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('policy_missing'));
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps legacy bindings without a policy digest compatible and quiet', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-'));
      const legacy = registerDispatchLaunchBinding(dir, goodBinding());
      expect(legacy.policyDigest).toBeUndefined();
      const s = session();
      expect(evaluateDispatchLaunchBindingApplication(dir, s, 'cli_target', undefined)).toMatchObject({
        status: 'applied',
        binding: {
          requested: { model: 'gpt-6-astra', reasoningEffort: 'high' },
          effective: { model: 'gpt-6-astra', reasoningEffort: 'high' },
        },
      });
      expect(s.reasoningEffort).toBe('high');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('evaluateDispatchLaunchBindingApplication target BotConfig re-validation (Path B consume parity)', () => {
  function targetBot(overrides: Record<string, unknown> = {}): BotConfig {
    return {
      larkAppId: 'cli_target',
      cliId: 'codex',
      backendType: 'tmux',
      model: 'gpt-5.6-sol',
      reasoningEffort: 'high',
      dispatchLaunchPolicy: basePolicy,
      ...overrides,
    } as unknown as BotConfig;
  }

  it('applies when live target BotConfig matches registered codex, antigravity, or claude-code binding', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-parity-'));
    const agyPolicy: DispatchLaunchPolicyV1 = {
      schemaVersion: 1,
      enabled: true,
      allowedSourceAppIds: ['cli_source'],
      allowedModels: ['gemini-4-neon-xhigh'],
      allowedReasoningEfforts: [],
    };
    registerDispatchLaunchBinding(dir, goodBinding({
      requested: { model: 'gemini-4-neon-xhigh' },
      effective: { model: 'gemini-4-neon-xhigh' },
      policyDigest: dispatchLaunchPolicyDigest(agyPolicy),
    }));
    const s = session();
    const res = evaluateDispatchLaunchBindingApplication(dir, s, 'cli_target', targetBot({
      cliId: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      dispatchLaunchPolicy: agyPolicy,
    }));
    expect(res).toMatchObject({
      status: 'applied',
      binding: { effective: { model: 'gemini-4-neon-xhigh' } },
    });
    expect(s.dispatchLaunchSpec?.effective).toEqual({ model: 'gemini-4-neon-xhigh' });
    expect(s.reasoningEffort).toBeUndefined();
  });

  it.each([
    ['enabling existingAppServer with unchanged policy', { existingAppServer: { newTopics: 'create' } }, 'UNSUPPORTED_HARNESS'],
    ['switching cliId to unsupported harness codex-app with unchanged policy', { cliId: 'codex-app' }, 'UNSUPPORTED_HARNESS'],
    ['enabling codexRpcInput with unchanged policy', { codexRpcInput: true }, 'UNSUPPORTED_HARNESS'],
  ] as const)('rejects consume explicitly on target config drift (%s) without claiming or mutating session', (_label, drift, expectedCode) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-drift-'));
      registerDispatchLaunchBinding(dir, goodBinding({
        policyDigest: dispatchLaunchPolicyDigest(basePolicy),
      }));
      const s = session();
      const outcome = evaluateDispatchLaunchBindingApplication(dir, s, 'cli_target', targetBot(drift));
      expect(outcome).toMatchObject({ status: 'rejected', errorCode: expectedCode });
      expect(s.dispatchLaunchSpec).toBeUndefined();
      expect(s.reasoningEffort).toBeUndefined();
      // Because validation failed before claiming, a corrected config can still consume cleanly.
      const s2 = { ...session(), sessionId: 's2' };
      const retry = evaluateDispatchLaunchBindingApplication(dir, s2, 'cli_target', targetBot());
      expect(retry).toMatchObject({ status: 'applied' });
    } finally {
      warn.mockRestore();
    }
  });

  it('rejects consume when target default drift changes the resolved effective tuple', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-tuple-drift-'));
      registerDispatchLaunchBinding(dir, goodBinding({
        requested: { model: 'gpt-6-astra' },
        effective: { model: 'gpt-6-astra', reasoningEffort: 'high' },
        policyDigest: dispatchLaunchPolicyDigest(basePolicy),
      }));
      const s = session();
      const outcome = evaluateDispatchLaunchBindingApplication(dir, s, 'cli_target', targetBot({
        reasoningEffort: 'medium',
      }));
      expect(outcome).toMatchObject({
        status: 'rejected',
        errorCode: 'LAUNCH_IDENTITY_CHANGED',
        reason: 'effective_override_drift',
      });
      expect(s.dispatchLaunchSpec).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('freezes the shared bots.json config digest and rejects config drift between supported harnesses', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-identity-drift-'));
      const sharedPolicy: DispatchLaunchPolicyV1 = {
        schemaVersion: 1,
        enabled: true,
        allowedSourceAppIds: ['cli_source'],
        allowedModels: ['claude-sonnet-4-6'],
        allowedReasoningEfforts: ['high'],
      };
      const originalBot = targetBot({
        cliId: 'claude-code',
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
        dispatchLaunchPolicy: sharedPolicy,
      });
      const registered = validateDispatchLaunchBindingTarget({
        targetBot: originalBot,
        requested: { model: 'claude-sonnet-4-6', reasoningEffort: 'high' },
        effective: { model: 'claude-sonnet-4-6', reasoningEffort: 'high' },
        sourceLarkAppId: 'cli_source',
      });
      expect(registered.ok).toBe(true);
      if (!registered.ok) return;
      expect(registered.bindingConfigDigest).toBe(
        dispatchLaunchBindingConfigDigest(originalBot),
      );

      registerDispatchLaunchBinding(dir, goodBinding({
        requested: { model: 'claude-sonnet-4-6', reasoningEffort: 'high' },
        effective: { model: 'claude-sonnet-4-6', reasoningEffort: 'high' },
        policyDigest: registered.policyDigest,
        bindingConfigDigest: registered.bindingConfigDigest,
      }));

      // Drift 1: switch between two supported harnesses (claude-code -> codex) with identical policy and effective tuple.
      const driftedHarness = targetBot({
        cliId: 'codex',
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
        dispatchLaunchPolicy: sharedPolicy,
      });
      const sHarness = session();
      expect(evaluateDispatchLaunchBindingApplication(dir, sHarness, 'cli_target', driftedHarness)).toMatchObject({
        status: 'rejected',
        errorCode: 'LAUNCH_IDENTITY_CHANGED',
        reason: 'binding_config_digest_mismatch',
      });
      expect(sHarness.dispatchLaunchSpec).toBeUndefined();

      // Drift 2: same harness, same policy, same effective tuple, but wrapperCli changed.
      const driftedWrapper = targetBot({
        cliId: 'claude-code',
        wrapperCli: 'ttadk claude',
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
        dispatchLaunchPolicy: sharedPolicy,
      });
      const sWrapper = { ...session(), sessionId: 's_wrap' };
      expect(evaluateDispatchLaunchBindingApplication(dir, sWrapper, 'cli_target', driftedWrapper)).toMatchObject({
        status: 'rejected',
        errorCode: 'LAUNCH_IDENTITY_CHANGED',
        reason: 'binding_config_digest_mismatch',
      });
      expect(sWrapper.dispatchLaunchSpec).toBeUndefined();

      // Unchanged target identity still applies cleanly.
      const sOk = { ...session(), sessionId: 's_ok' };
      expect(evaluateDispatchLaunchBindingApplication(dir, sOk, 'cli_target', originalBot)).toMatchObject({
        status: 'applied',
        binding: { bindingConfigDigest: registered.bindingConfigDigest },
      });
      expect(sOk.dispatchLaunchSpec?.effective).toEqual({
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps Path B valid when source and target daemons use different process backend defaults', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-process-default-'));
    const bot = targetBot({
      cliId: 'codex',
      model: 'gpt-6-astra',
      reasoningEffort: 'high',
      dispatchLaunchPolicy: basePolicy,
    });
    delete (bot as { backendType?: string }).backendType;
    const previousBackend = config.daemon.backendType;
    try {
      config.daemon.backendType = 'tmux';
      const registered = validateDispatchLaunchBindingTarget({
        targetBot: bot,
        requested: { model: 'gpt-6-astra', reasoningEffort: 'high' },
        effective: { model: 'gpt-6-astra', reasoningEffort: 'high' },
        sourceLarkAppId: 'cli_source',
      });
      expect(registered.ok).toBe(true);
      if (!registered.ok) return;
      registerDispatchLaunchBinding(dir, goodBinding({
        sourceLarkAppId: 'cli_source',
        policyDigest: registered.policyDigest,
        bindingConfigDigest: registered.bindingConfigDigest,
      }));

      config.daemon.backendType = 'hc';
      const targetSession = { ...session(), sessionId: 's_hc_default' };
      expect(evaluateDispatchLaunchBindingApplication(
        dir, targetSession, 'cli_target', bot, 'cli_source',
      )).toMatchObject({ status: 'applied' });
      expect(targetSession.dispatchLaunchSpec?.effective).toEqual({
        model: 'gpt-6-astra',
        reasoningEffort: 'high',
      });
    } finally {
      config.daemon.backendType = previousBackend;
    }
  });

  it('rejects a removed working root without consuming the binding', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-roots-'));
    const original = targetBot({ workingDir: '/default', workingDirs: ['/default', '/other'] });
    registerDispatchLaunchBinding(dir, goodBinding({
      policyDigest: dispatchLaunchPolicyDigest(basePolicy),
      bindingConfigDigest: dispatchLaunchBindingConfigDigest(original),
    }));

    const first = session();
    const current = { ...original, workingDirs: ['/default'] };
    expect(evaluateDispatchLaunchBindingApplication(dir, first, 'cli_target', current)).toMatchObject({
      status: 'rejected',
      reason: 'binding_config_digest_mismatch',
    });
    expect(first.dispatchLaunchSpec).toBeUndefined();
    const retry = { ...session(), sessionId: 'retry' };
    expect(evaluateDispatchLaunchBindingApplication(dir, retry, 'cli_target', original).status).toBe('applied');
  });

  it('binds Path B consumption to the registering source app and ignores the field on legacy bindings', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-launch-source-'));
    registerDispatchLaunchBinding(dir, goodBinding({
      sourceLarkAppId: 'cli_source',
      policyDigest: dispatchLaunchPolicyDigest(basePolicy),
    }));
    const bot = targetBot();

    const wrongSender = { ...session(), sessionId: 's_wrong_sender' };
    expect(evaluateDispatchLaunchBindingApplication(
      dir, wrongSender, 'cli_target', bot, 'cli_other',
    )).toMatchObject({
      status: 'rejected',
      errorCode: 'UNAUTHORIZED_SOURCE',
      reason: 'source_app_mismatch',
    });
    expect(wrongSender.dispatchLaunchSpec).toBeUndefined();

    const missingSender = { ...session(), sessionId: 's_missing_sender' };
    expect(evaluateDispatchLaunchBindingApplication(
      dir, missingSender, 'cli_target', bot, undefined,
    )).toMatchObject({ status: 'rejected', reason: 'source_app_mismatch' });

    const rightSender = { ...session(), sessionId: 's_right_sender' };
    expect(evaluateDispatchLaunchBindingApplication(
      dir, rightSender, 'cli_target', bot, 'cli_source',
    )).toMatchObject({ status: 'applied' });

    const legacyDir = mkdtempSync(join(tmpdir(), 'botmux-launch-legacy-source-'));
    registerDispatchLaunchBinding(legacyDir, goodBinding({
      policyDigest: dispatchLaunchPolicyDigest(basePolicy),
    }));
    const legacySession = { ...session(), sessionId: 's_legacy' };
    expect(evaluateDispatchLaunchBindingApplication(
      legacyDir, legacySession, 'cli_target', bot, 'cli_any',
    )).toMatchObject({ status: 'applied' });
  });
});
