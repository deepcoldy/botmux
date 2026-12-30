import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { getBot, hotReloadBotConfigSnapshot, registerBot, type BotConfig } from '../src/bot-registry.js';
import { createDispatchLaunchAdmissionStore } from '../src/core/dispatch-launch-admission-store.js';
import {
  canonicalizeDispatchLaunchKickoff,
  dispatchLaunchIdentityDigest,
  type DispatchLaunchPrepareRequestV1,
} from '../src/core/dispatch-launch-contract.js';
import {
  assertDispatchLaunchWorkerIdentity,
  isDispatchLaunchWorkerForkAccepted,
  resolveDispatchLaunchIdentity,
} from '../src/core/dispatch-launch-identity.js';
import { createDispatchLaunchOperationStore } from '../src/core/dispatch-launch-operation-store.js';
import { createDispatchLaunchTargetCoordinator } from '../src/core/dispatch-launch-target.js';

describe('dispatch launch final worker identity fence', () => {
  it('does not mistake a deferred fork for an accepted worker even with an old generation', () => {
    expect(isDispatchLaunchWorkerForkAccepted(true, 'accepted', 7)).toBe(true);
    expect(isDispatchLaunchWorkerForkAccepted(true, 'deferred', 7)).toBe(false);
    expect(isDispatchLaunchWorkerForkAccepted(true, 'rejected', 7)).toBe(false);
    expect(isDispatchLaunchWorkerForkAccepted(true, undefined, 7)).toBe(false);
    expect(isDispatchLaunchWorkerForkAccepted(false, 'accepted', 7)).toBe(false);
    expect(isDispatchLaunchWorkerForkAccepted(true, 'accepted', undefined)).toBe(false);
  });

  it.each([
    {
      kind: 'Dsh',
      initial: { cliId: 'dsh', dshRuntime: 'official' },
      next: { dshRuntime: 'tui' },
    },
    {
      kind: 'Claude',
      initial: { cliId: 'claude-code', cliConfigDir: '/profile/a' },
      next: { cliConfigDir: '/profile/b' },
    },
    {
      kind: 'WorkingDirs',
      initial: { cliId: 'claude-code', workingDir: '/default', workingDirs: ['/default', '/canonical'] },
      next: { workingDirs: ['/default'] },
    },
    {
      kind: 'OncallDefault',
      initial: {
        cliId: 'claude-code', workingDirs: ['/canonical', '/other'],
        defaultOncall: { enabled: true, workingDir: '/canonical' },
      },
      next: { defaultOncall: { enabled: true, workingDir: '/other' } },
    },
    {
      kind: 'Qoder',
      initial: { cliId: 'qodercli', qoderPermissionMode: 'default' },
      next: { qoderPermissionMode: 'yolo' },
    },
  ])('blocks $kind hot reload while start is awaiting directory revalidation', async ({ kind, initial: variant, next }) => {
    const appId = `cli_FinalFence${kind}`;
    const initial = {
      larkAppId: appId,
      larkAppSecret: 'test-secret',
      backendType: 'pty',
      ...variant,
    } as BotConfig;
    registerBot(initial);
    const dataDir = mkdtempSync(join(tmpdir(), `dispatch-final-fence-${kind}-`));
    const operationStore = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: appId });
    let releaseTopic!: () => void;
    const topicGate = new Promise<void>(resolve => { releaseTopic = resolve; });
    let topicCalls = 0;
    const forked = vi.fn();
    const coordinator = createDispatchLaunchTargetCoordinator({
      target: { larkAppId: appId, cliId: initial.cliId },
      operationStore,
      admissionStore: createDispatchLaunchAdmissionStore({ dataDir, targetLarkAppId: appId }),
      now: () => new Date('2026-09-03T10:00:00.000Z'),
      resolveIdentity: targetDefaults => resolveDispatchLaunchIdentity(getBot(appId).config, targetDefaults),
      resolvePolicy: () => getBot(appId).config.dispatchLaunchPolicy,
      resolveWorkingDir: () => '/unused',
      resolveTopicStart: async () => {
        topicCalls += 1;
        if (topicCalls === 2) await topicGate;
        return { ok: true as const, workingDir: '/canonical/a' };
      },
      resolveChatType: async () => 'group' as const,
      capacityAvailable: () => true,
      resolveSourceOpenId: async () => 'ou_source',
      authorizeTalk: () => ({ allowed: true, reason: 'chatGrant' }),
      consumeQuotaOnce: async () => ({ allow: true }),
      ensureRoot: async () => 'om_root',
      ensureSession: async () => ({ sessionId: 'target-session' }),
      ensureWorker: async ({ operation }) => {
        // Same final synchronous fence used by daemon after all worker prep awaits.
        assertDispatchLaunchWorkerIdentity(operation, getBot(appId).config);
        forked();
        return { kickoffTurnId: 'source-turn', workerGeneration: 1 };
      },
    });
    const request: DispatchLaunchPrepareRequestV1 = {
      schemaVersion: 1,
      protocol: 'v1',
      dispatchId: `dl_${(kind === 'Dsh' ? 'c' : 'd').repeat(32)}`,
      source: { larkAppId: 'cli_source', sessionId: 'source-session', turnId: 'source-turn' },
      targetLarkAppId: appId,
      chatId: 'oc_chat',
      kickoff: canonicalizeDispatchLaunchKickoff({
        title: 'Task', brief: 'Do work', sourceDisplay: 'Source', targetLarkAppId: appId,
        topicStart: { rootMessageId: 'om_existing', workingDir: '/canonical/a' },
      }),
      requestedOverride: null,
      expiresAt: '2026-09-03T11:00:00.000Z',
    };
    const prepared = await coordinator.prepare(request, { sourceProofVerified: true });
    if (!prepared.ok || prepared.operation.state !== 'prepared') {
      throw new Error(`prepare failed: ${JSON.stringify(prepared)}`);
    }
    const start = {
      schemaVersion: 1 as const,
      protocol: 'v1' as const,
      dispatchId: request.dispatchId,
      kickoffDigest: request.kickoff.digest,
      policyDigest: prepared.operation.launchIdentity.policyDigest,
      launchIdentityDigest: dispatchLaunchIdentityDigest(prepared.operation.launchIdentity),
    };
    const starting = coordinator.start(start);
    while (topicCalls < 2) await new Promise(resolve => setTimeout(resolve, 0));

    hotReloadBotConfigSnapshot(appId, { ...initial, ...next });
    releaseTopic();
    await expect(starting).rejects.toThrow('target launch identity changed before worker fork');
    expect(forked).not.toHaveBeenCalled();

    await expect(coordinator.start(start)).resolves.toMatchObject({
      ok: true,
      operation: { state: 'delivery_unknown', errorCode: 'DELIVERY_UNKNOWN' },
    });
    expect(forked).not.toHaveBeenCalled();
  });
});
