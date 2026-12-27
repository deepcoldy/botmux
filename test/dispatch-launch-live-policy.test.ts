import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  getBot,
  hotReloadBotConfigSnapshot,
  registerBot,
  type BotConfig,
} from '../src/bot-registry.js';
import { createDispatchLaunchAdmissionStore } from '../src/core/dispatch-launch-admission-store.js';
import {
  DISPATCH_LAUNCH_POLICY_SCHEMA_VERSION,
  canonicalizeDispatchLaunchKickoff,
  dispatchLaunchIdentityDigest,
  type DispatchLaunchPolicyV1,
  type DispatchLaunchPrepareRequestV1,
} from '../src/core/dispatch-launch-contract.js';
import { resolveDispatchLaunchIdentity } from '../src/core/dispatch-launch-identity.js';
import { createDispatchLaunchOperationStore } from '../src/core/dispatch-launch-operation-store.js';
import { createDispatchLaunchTargetCoordinator } from '../src/core/dispatch-launch-target.js';

function policy(overrides: Partial<DispatchLaunchPolicyV1> = {}): DispatchLaunchPolicyV1 {
  return {
    schemaVersion: DISPATCH_LAUNCH_POLICY_SCHEMA_VERSION,
    enabled: true,
    allowedSourceAppIds: ['cli_source'],
    allowedModels: [],
    allowedReasoningEfforts: [],
    ...overrides,
  };
}

describe('dispatch launch live target policy', () => {
  it.each([
    { kind: 'excluded', next: policy({ allowedSourceAppIds: [] }) },
    { kind: 'disabled', next: policy({ enabled: false }) },
  ])('denies a new target-default launch after a $kind hot reload', async ({ kind, next }) => {
    const appId = `cli_LivePolicy${kind === 'excluded' ? 'Excluded' : 'Disabled'}`;
    const initial = {
      larkAppId: appId,
      larkAppSecret: 'test-secret',
      cliId: 'claude-code',
      backendType: 'pty',
      dispatchLaunchPolicy: policy(),
    } as BotConfig;
    registerBot(initial);
    const dataDir = mkdtempSync(join(tmpdir(), `dispatch-live-policy-${kind}-`));
    const operationStore = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: appId });
    const worker = vi.fn(async () => ({ kickoffTurnId: 'source-turn', workerGeneration: 1 }));
    const coordinator = createDispatchLaunchTargetCoordinator({
      target: {
        larkAppId: appId,
        cliId: initial.cliId,
        model: initial.model,
        reasoningEffort: initial.reasoningEffort,
        policy: initial.dispatchLaunchPolicy,
      },
      operationStore,
      admissionStore: createDispatchLaunchAdmissionStore({ dataDir, targetLarkAppId: appId }),
      now: () => new Date('2026-09-03T10:00:00.000Z'),
      resolveIdentity: targetDefaults => resolveDispatchLaunchIdentity(getBot(appId).config, targetDefaults),
      resolvePolicy: () => getBot(appId).config.dispatchLaunchPolicy,
      resolveWorkingDir: () => '/unused',
      resolveTopicStart: async () => ({ ok: true as const, workingDir: '/canonical/b' }),
      resolveChatType: async () => 'group' as const,
      capacityAvailable: () => true,
      resolveSourceOpenId: async () => 'ou_source',
      authorizeTalk: () => ({ allowed: true, reason: 'chatGrant' }),
      consumeQuotaOnce: async () => ({ allow: true }),
      ensureRoot: async () => 'om_root',
      ensureSession: async () => ({ sessionId: 'target-session' }),
      ensureWorker: worker,
    });

    hotReloadBotConfigSnapshot(appId, { ...initial, dispatchLaunchPolicy: next });
    const request: DispatchLaunchPrepareRequestV1 = {
      schemaVersion: 1,
      protocol: 'v1',
      dispatchId: `dl_${(kind === 'excluded' ? 'e' : 'f').repeat(32)}`,
      source: { larkAppId: 'cli_source', sessionId: 'source-session', turnId: 'source-turn' },
      targetLarkAppId: appId,
      chatId: 'oc_chat',
      kickoff: canonicalizeDispatchLaunchKickoff({
        title: 'Task', brief: 'Do work', sourceDisplay: 'Source', targetLarkAppId: appId,
        topicStart: { rootMessageId: 'om_root', workingDir: '/canonical/b' },
      }),
      requestedOverride: null,
      expiresAt: '2026-09-03T11:00:00.000Z',
    };
    const prepared = await coordinator.prepare(request, { sourceProofVerified: true });
    expect(prepared).toMatchObject({ ok: false, errorCode: 'POLICY_DENIED' });

    const currentIdentity = resolveDispatchLaunchIdentity(getBot(appId).config, true);
    const started = await coordinator.start({
      schemaVersion: 1,
      protocol: 'v1',
      dispatchId: request.dispatchId,
      kickoffDigest: request.kickoff.digest,
      policyDigest: currentIdentity.policyDigest,
      launchIdentityDigest: dispatchLaunchIdentityDigest(currentIdentity),
    });
    expect(started).toMatchObject({
      ok: true,
      operation: { state: 'failed', errorCode: 'POLICY_DENIED' },
    });
    expect(operationStore.get(request.dispatchId)).toMatchObject({
      state: 'failed', errorCode: 'POLICY_DENIED',
    });
    expect(worker).not.toHaveBeenCalled();
  });

  function makeLiveCoordinator(appId: string, initial: BotConfig) {
    registerBot(initial);
    const dataDir = mkdtempSync(join(tmpdir(), `dispatch-live-target-${appId}-`));
    const operationStore = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: appId });
    const coordinator = createDispatchLaunchTargetCoordinator({
      target: {
        larkAppId: appId,
        cliId: initial.cliId,
        model: initial.model,
        reasoningEffort: initial.reasoningEffort,
        policy: initial.dispatchLaunchPolicy,
      },
      resolveLiveTarget: () => {
        const live = getBot(appId).config;
        return {
          target: {
            larkAppId: live.larkAppId,
            cliId: live.cliId,
            model: live.model,
            reasoningEffort: live.reasoningEffort,
            policy: live.dispatchLaunchPolicy,
          },
          resolveIdentity: targetDefaults => resolveDispatchLaunchIdentity(live, targetDefaults),
        };
      },
      operationStore,
      admissionStore: createDispatchLaunchAdmissionStore({ dataDir, targetLarkAppId: appId }),
      now: () => new Date('2026-09-03T10:00:00.000Z'),
      resolveIdentity: targetDefaults => resolveDispatchLaunchIdentity(getBot(appId).config, targetDefaults),
      resolvePolicy: () => getBot(appId).config.dispatchLaunchPolicy,
      resolveWorkingDir: () => '/workspace/live',
      resolveChatType: async () => 'group' as const,
      capacityAvailable: () => true,
      resolveSourceOpenId: async () => 'ou_source',
      authorizeTalk: () => ({ allowed: true, reason: 'chatGrant' }),
      consumeQuotaOnce: async () => ({ allow: true }),
      ensureRoot: async () => 'om_root',
      ensureSession: async () => ({ sessionId: 'target-session' }),
      ensureWorker: async () => ({ kickoffTurnId: 'source-turn', workerGeneration: 1 }),
    });
    return { coordinator, operationStore };
  }

  it('evaluates override against live cliId after hot-reloading Antigravity to Claude Code (rejects haiku + high)', async () => {
    const appId = 'cli_LiveHarnessReload';
    const initial = {
      larkAppId: appId,
      larkAppSecret: 'test-secret',
      cliId: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'medium',
      backendType: 'tmux',
      dispatchLaunchPolicy: policy({
        allowedModels: ['gemini-4-neon', 'haiku'],
        allowedReasoningEfforts: ['medium', 'high'],
      }),
    } as BotConfig;
    const { coordinator } = makeLiveCoordinator(appId, initial);

    hotReloadBotConfigSnapshot(appId, {
      ...initial,
      cliId: 'claude-code',
      model: 'opus',
    });

    const prepared = await coordinator.prepare({
      schemaVersion: 1,
      protocol: 'v1',
      dispatchId: `dl_${'1'.repeat(32)}`,
      source: { larkAppId: 'cli_source', sessionId: 'source-session', turnId: 'source-turn' },
      targetLarkAppId: appId,
      chatId: 'oc_chat',
      kickoff: canonicalizeDispatchLaunchKickoff({
        title: 'Task', brief: 'Do work', sourceDisplay: 'Source', targetLarkAppId: appId,
      }),
      requestedOverride: { model: 'haiku', reasoningEffort: 'high' },
      expiresAt: '2026-09-03T11:00:00.000Z',
    }, { sourceProofVerified: true });

    expect(prepared).toMatchObject({ ok: false, errorCode: 'INVALID_MODEL_EFFORT_COMBINATION' });
  });

  it('evaluates effort-only override against live default model after hot-reloading Opus to Haiku', async () => {
    const appId = 'cli_LiveModelReload';
    const initial = {
      larkAppId: appId,
      larkAppSecret: 'test-secret',
      cliId: 'claude-code',
      model: 'opus',
      reasoningEffort: 'medium',
      backendType: 'tmux',
      dispatchLaunchPolicy: policy({
        allowedModels: ['opus', 'haiku'],
        allowedReasoningEfforts: ['medium', 'high'],
      }),
    } as BotConfig;
    const { coordinator } = makeLiveCoordinator(appId, initial);

    hotReloadBotConfigSnapshot(appId, {
      ...initial,
      model: 'haiku',
      reasoningEffort: undefined,
    });

    const prepared = await coordinator.prepare({
      schemaVersion: 1,
      protocol: 'v1',
      dispatchId: `dl_${'2'.repeat(32)}`,
      source: { larkAppId: 'cli_source', sessionId: 'source-session', turnId: 'source-turn' },
      targetLarkAppId: appId,
      chatId: 'oc_chat',
      kickoff: canonicalizeDispatchLaunchKickoff({
        title: 'Task', brief: 'Do work', sourceDisplay: 'Source', targetLarkAppId: appId,
      }),
      requestedOverride: { reasoningEffort: 'high' },
      expiresAt: '2026-09-03T11:00:00.000Z',
    }, { sourceProofVerified: true });

    expect(prepared).toMatchObject({ ok: false, errorCode: 'INVALID_MODEL_EFFORT_COMBINATION' });
  });

  it('evaluates inherited default reasoningEffort against live config after hot reload', async () => {
    const appId = 'cli_LiveEffortReload';
    const initial = {
      larkAppId: appId,
      larkAppSecret: 'test-secret',
      cliId: 'codex',
      model: 'gpt-5.6-sol',
      reasoningEffort: 'medium',
      backendType: 'tmux',
      dispatchLaunchPolicy: policy({
        allowedModels: ['gpt-5.6-sol', 'gpt-5.4'],
        allowedReasoningEfforts: ['medium', 'high', 'ultra'],
      }),
    } as BotConfig;
    const { coordinator } = makeLiveCoordinator(appId, initial);

    // Hot-reload default effort to ultra: model-only override to gpt-5.4 must
    // see live ultra and fail closed instead of inheriting boot-time medium.
    hotReloadBotConfigSnapshot(appId, {
      ...initial,
      reasoningEffort: 'ultra',
    });
    const rejected = await coordinator.prepare({
      schemaVersion: 1,
      protocol: 'v1',
      dispatchId: `dl_${'3'.repeat(32)}`,
      source: { larkAppId: 'cli_source', sessionId: 'source-session', turnId: 'source-turn' },
      targetLarkAppId: appId,
      chatId: 'oc_chat',
      kickoff: canonicalizeDispatchLaunchKickoff({
        title: 'Task', brief: 'Do work', sourceDisplay: 'Source', targetLarkAppId: appId,
      }),
      requestedOverride: { model: 'gpt-5.4' },
      expiresAt: '2026-09-03T11:00:00.000Z',
    }, { sourceProofVerified: true });
    expect(rejected).toMatchObject({ ok: false, errorCode: 'INVALID_MODEL_EFFORT_COMBINATION' });

    // Hot-reload default effort to high: model-only override to gpt-5.4 must
    // inherit live high and match the live identity digest.
    hotReloadBotConfigSnapshot(appId, {
      ...initial,
      reasoningEffort: 'high',
    });
    const accepted = await coordinator.prepare({
      schemaVersion: 1,
      protocol: 'v1',
      dispatchId: `dl_${'4'.repeat(32)}`,
      source: { larkAppId: 'cli_source', sessionId: 'source-session', turnId: 'source-turn' },
      targetLarkAppId: appId,
      chatId: 'oc_chat',
      kickoff: canonicalizeDispatchLaunchKickoff({
        title: 'Task', brief: 'Do work', sourceDisplay: 'Source', targetLarkAppId: appId,
      }),
      requestedOverride: { model: 'gpt-5.4' },
      expiresAt: '2026-09-03T11:00:00.000Z',
    }, { sourceProofVerified: true });
    expect(accepted).toMatchObject({
      ok: true,
      operation: {
        state: 'prepared',
        effectiveOverride: { model: 'gpt-5.4', reasoningEffort: 'high' },
      },
    });
  });
});
