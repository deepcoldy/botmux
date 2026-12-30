import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  DISPATCH_LAUNCH_SCHEMA_VERSION,
  DISPATCH_LAUNCH_POLICY_SCHEMA_VERSION,
  canonicalizeDispatchLaunchKickoff,
  dispatchLaunchIdentityDigest,
  dispatchLaunchPolicyDigest,
  type DispatchLaunchIdentityV1,
  type DispatchLaunchPolicyV1,
  type DispatchLaunchPrepareRequestV1,
} from '../src/core/dispatch-launch-contract.js';
import { createDispatchLaunchAdmissionStore } from '../src/core/dispatch-launch-admission-store.js';
import { createDispatchLaunchOperationStore } from '../src/core/dispatch-launch-operation-store.js';
import { createDispatchLaunchSourceCoordinator } from '../src/core/dispatch-launch-source.js';
import { createDispatchLaunchTargetCoordinator } from '../src/core/dispatch-launch-target.js';
import { resolveDispatchLaunchIdentity } from '../src/core/dispatch-launch-identity.js';
import type { BotConfig } from '../src/bot-registry.js';

const DISPATCH_ID = `dl_${'1'.repeat(32)}`;
const SHA = `sha256:${'a'.repeat(64)}`;
const policy = {
  schemaVersion: 1 as const, enabled: true, allowedSourceAppIds: ['cli_source'],
  allowedModels: ['gpt-5.6-sol'], allowedReasoningEfforts: ['high' as const],
};
const identity: DispatchLaunchIdentityV1 = {
  cliId: 'codex', cliRuntimeDigest: SHA, executable: 'codex', backendType: 'tmux',
  codexRpcInput: false, existingAppServer: false, botConfigDigest: SHA,
  policyDigest: dispatchLaunchPolicyDigest(policy),
};

function request(expiresAt = '2026-09-03T11:00:00.000Z'): DispatchLaunchPrepareRequestV1 {
  return {
    schemaVersion: DISPATCH_LAUNCH_SCHEMA_VERSION, protocol: 'v1', dispatchId: DISPATCH_ID,
    source: { larkAppId: 'cli_source', sessionId: 'source-session', turnId: 'source-turn' },
    targetLarkAppId: 'cli_target', chatId: 'oc_chat',
    kickoff: canonicalizeDispatchLaunchKickoff({
      title: 'Task', brief: 'Implement it', sourceDisplay: 'Source', targetLarkAppId: 'cli_target',
    }),
    requestedOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' }, expiresAt,
  };
}

function setup(
  resolveTopicStart?: import('../src/core/dispatch-launch-target.js').DispatchLaunchTargetDependencies['resolveTopicStart'],
  defaults = false,
  defaultsPolicy?: Pick<DispatchLaunchPolicyV1, 'enabled' | 'allowedSourceAppIds'>,
  identityOverride?: import('../src/core/dispatch-launch-target.js').DispatchLaunchTargetDependencies['resolveIdentity'],
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-target-'));
  const operationStore = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_target' });
  const admissionStore = createDispatchLaunchAdmissionStore({ dataDir, targetLarkAppId: 'cli_target' });
  const effects = {
    quota: vi.fn(async () => ({ allow: true })),
    root: vi.fn(async () => 'om_root'),
    binding: vi.fn(() => true),
    settleFailure: vi.fn(async () => {}),
    readGeneration: vi.fn((): number | undefined => undefined),
    session: vi.fn(async () => ({ sessionId: 'target-session' })),
    worker: vi.fn(async () => ({ kickoffTurnId: 'source-turn', workerGeneration: 1 })),
    authorizeTalk: vi.fn(() => ({ allowed: true, reason: 'chatGrant', quotaKey: 'chat:oc_chat:ou_source', grantChatId: 'oc_chat' })),
  };
  const now = vi.fn(() => new Date('2026-09-03T10:00:00.000Z'));
  const isLaunchSessionActive = vi.fn(() => true);
  const defaultsPolicyConfig: DispatchLaunchPolicyV1 | undefined = defaultsPolicy
    ? {
        schemaVersion: DISPATCH_LAUNCH_POLICY_SCHEMA_VERSION,
        allowedModels: [],
        allowedReasoningEfforts: [],
        ...defaultsPolicy,
      }
    : undefined;
  const coordinator = createDispatchLaunchTargetCoordinator({
    target: defaults
      ? { larkAppId: 'cli_target', cliId: 'claude-code', ...(defaultsPolicyConfig ? { policy: defaultsPolicyConfig } : {}) }
      : { larkAppId: 'cli_target', cliId: 'codex', model: 'gpt-5.6-sol', reasoningEffort: 'high', policy },
    resolveTopicStart, operationStore, admissionStore, now,
    resolveIdentity: identityOverride ?? (() => defaults ? { ...identity, cliId: 'claude-code' } : identity),
    resolveWorkingDir: () => '/repo', resolveChatType: async () => 'group', capacityAvailable: () => true,
    resolveSourceOpenId: async () => 'ou_source',
    settleDirectFailure: effects.settleFailure, verifyDirectBinding: effects.binding, readDirectWorkerGeneration: effects.readGeneration,
    authorizeTalk: effects.authorizeTalk,
    consumeQuotaOnce: effects.quota, ensureRoot: effects.root, ensureSession: effects.session, ensureWorker: effects.worker,
    isLaunchSessionActive,
  });
  return { coordinator, operationStore, admissionStore, effects, now, isLaunchSessionActive, policyConfig: defaultsPolicyConfig };
}

describe('dispatch launch target coordinator', () => {
  function directRequest() {
    const req = { ...request(), directProtocol: 'v1' as const };
    return { req, advance: {
      schemaVersion: 1 as const, protocol: 'v1' as const, dispatchId: req.dispatchId,
      kickoffDigest: req.kickoff.digest, policyDigest: identity.policyDigest,
      launchIdentityDigest: dispatchLaunchIdentityDigest(identity),
    } };
  }

  it('expires a source reservation and retries parent settlement after an interrupted registry write', async () => {
    const { coordinator, effects, now, operationStore } = setup();
    const { req } = directRequest();
    const operation = operationStore.create({
      schemaVersion: 1, directProtocol: 'v1', owner: 'source', sourceLarkAppId: 'cli_target',
      targetLarkAppId: 'cli_child', sourceSessionId: 'parent', sourceTurnId: 'om_turn', dispatchId: req.dispatchId,
      createdAt: now().toISOString(), updatedAt: now().toISOString(), expiresAt: req.expiresAt,
      chatId: req.chatId, requestedOverride: req.requestedOverride, effectiveOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
      kickoff: canonicalizeDispatchLaunchKickoff({ ...req.kickoff.payload, targetLarkAppId: 'cli_child' }),
      launchIdentity: identity, state: 'root_reserved', rootMessageId: 'om_child',
    }).operation;
    now.mockReturnValue(new Date(req.expiresAt));
    effects.settleFailure.mockRejectedValueOnce(new Error('temporary write failure'));
    await coordinator.recover();
    expect(operationStore.get(operation.dispatchId)?.state).toBe('root_reserved');
    await coordinator.recover();
    expect(operationStore.get(operation.dispatchId)).toMatchObject({ state: 'failed', errorCode: 'OPERATION_EXPIRED' });
    expect(effects.settleFailure).toHaveBeenCalledTimes(2);
    expect(effects.worker).not.toHaveBeenCalled();
  });

  it('expires an unreconciled source starting checkpoint as delivery-unknown without another worker attempt', async () => {
    const { coordinator, effects, now, operationStore } = setup();
    const { req } = directRequest();
    operationStore.create({
      schemaVersion: 1, directProtocol: 'v1', owner: 'source', sourceLarkAppId: 'cli_target',
      targetLarkAppId: 'cli_child', sourceSessionId: 'parent', sourceTurnId: 'om_turn', dispatchId: req.dispatchId,
      createdAt: now().toISOString(), updatedAt: now().toISOString(), expiresAt: req.expiresAt,
      chatId: req.chatId, requestedOverride: req.requestedOverride, effectiveOverride: req.requestedOverride,
      kickoff: canonicalizeDispatchLaunchKickoff({ ...req.kickoff.payload, targetLarkAppId: 'cli_child' }),
      launchIdentity: identity, state: 'starting', rootMessageId: 'om_child', targetSessionId: 'child-session',
    });
    await coordinator.recover();
    expect(operationStore.get(req.dispatchId)?.state).toBe('starting');
    now.mockReturnValue(new Date(req.expiresAt));
    await coordinator.recover();
    expect(operationStore.get(req.dispatchId)).toMatchObject({ state: 'delivery_unknown', errorCode: 'DELIVERY_UNKNOWN' });
    expect(effects.settleFailure).toHaveBeenCalledWith(expect.objectContaining({ state: 'delivery_unknown' }));
    expect(effects.worker).not.toHaveBeenCalled();
  });

  it('settles a lost direct worker before the terminal CAS and replays an interrupted parent write', async () => {
    const { coordinator, effects, now, isLaunchSessionActive } = setup();
    const { req, advance } = directRequest();
    await coordinator.prepare(req, { sourceProofVerified: true });
    await coordinator.reserveRoot(advance);
    effects.worker.mockResolvedValue({ kickoffTurnId: 'om_root', workerGeneration: 1 });
    await coordinator.start(advance);
    expect(coordinator.query(req.dispatchId)?.state).toBe('awaiting_proof');
    now.mockReturnValue(new Date(req.expiresAt));
    isLaunchSessionActive.mockReturnValue(false);
    effects.settleFailure.mockImplementationOnce(async () => {
      expect(coordinator.query(req.dispatchId)?.state).toBe('awaiting_proof');
      throw new Error('parent write interrupted');
    });
    await coordinator.recover();
    expect(coordinator.query(req.dispatchId)?.state).toBe('awaiting_proof');
    await coordinator.recover();
    expect(coordinator.query(req.dispatchId)).toMatchObject({ state: 'delivery_unknown', errorCode: 'DELIVERY_UNKNOWN' });
    expect(effects.settleFailure).toHaveBeenCalledTimes(2);
  });

  it.each(['root_reserved', 'awaiting_proof'] as const)(
    'finishes direct parent settlement when a terminal %s cancellation is replayed', async checkpoint => {
      const { coordinator, effects } = setup();
      const { req, advance } = directRequest();
      await coordinator.prepare(req, { sourceProofVerified: true });
      await coordinator.reserveRoot(advance);
      if (checkpoint === 'awaiting_proof') {
        effects.worker.mockResolvedValue({ kickoffTurnId: 'om_root', workerGeneration: 1 });
        await coordinator.start(advance);
      }
      effects.settleFailure.mockRejectedValueOnce(new Error('parent write interrupted'));
      await expect(coordinator.cancel(req.dispatchId)).rejects.toThrow('parent write interrupted');
      expect(coordinator.query(req.dispatchId)?.state).toBe('cancelled');
      await expect(coordinator.cancel(req.dispatchId)).resolves.toMatchObject({ ok: true, operation: { state: 'cancelled' } });
      expect(effects.settleFailure).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['source', 'target'] as const)(
    'replays %s terminal parent settlement after a crash that followed the operation CAS', async owner => {
      const { coordinator, effects, now, operationStore } = setup();
      const { req } = directRequest();
      const sourceLarkAppId = owner === 'source' ? 'cli_target' : 'cli_source';
      const targetLarkAppId = owner === 'source' ? 'cli_child' : 'cli_target';
      operationStore.create({
        schemaVersion: 1, directProtocol: 'v1', owner, sourceLarkAppId, targetLarkAppId,
        sourceSessionId: 'parent', sourceTurnId: 'om_turn', dispatchId: req.dispatchId,
        createdAt: now().toISOString(), updatedAt: now().toISOString(), expiresAt: req.expiresAt,
        chatId: req.chatId, requestedOverride: req.requestedOverride, effectiveOverride: req.requestedOverride,
        kickoff: canonicalizeDispatchLaunchKickoff({ ...req.kickoff.payload, targetLarkAppId }),
        launchIdentity: identity, state: 'failed', errorCode: 'CAPACITY_UNAVAILABLE', rootMessageId: 'om_child',
      });
      effects.settleFailure.mockRejectedValueOnce(new Error('parent write interrupted'));
      await coordinator.recover();
      expect(operationStore.get(req.dispatchId)?.state).toBe('failed');
      await coordinator.recover();
      expect(effects.settleFailure).toHaveBeenCalledTimes(2);
      expect(effects.settleFailure).toHaveBeenLastCalledWith(expect.objectContaining({
        owner, state: 'failed', rootMessageId: 'om_child', errorCode: 'CAPACITY_UNAVAILABLE',
      }));
      expect(operationStore.get(req.dispatchId)?.state).toBe('failed');
      expect(effects.worker).not.toHaveBeenCalled();
    },
  );

  it.each(['prepared', 'root_reserved'] as const)('waits at %s on restart and expires without starting', async state => {
    const { coordinator, effects, now, admissionStore } = setup();
    const { req, advance } = directRequest();
    await coordinator.prepare(req, { sourceProofVerified: true });
    await expect(coordinator.start(advance)).resolves.toMatchObject({ ok: false, errorCode: 'OPERATION_CONFLICT' });
    if (state === 'root_reserved') {
      await coordinator.reserveRoot(advance);
      await coordinator.reserveRoot(advance);
    }
    await coordinator.recover();
    expect(coordinator.query(req.dispatchId)?.state).toBe(state);
    now.mockReturnValue(new Date(req.expiresAt));
    await coordinator.recover();
    expect(coordinator.query(req.dispatchId)).toMatchObject({ state: 'failed', errorCode: 'OPERATION_EXPIRED' });
    expect(admissionStore.get(req.dispatchId)?.state).toBe('released');
    expect(effects.root).toHaveBeenCalledTimes(state === 'prepared' ? 0 : 1);
    expect(effects.session).not.toHaveBeenCalled();
    expect(effects.worker).not.toHaveBeenCalled();
  });

  it('rechecks the frozen authorization before reserving a direct root', async () => {
    const { coordinator, effects } = setup();
    const { req, advance } = directRequest();
    await coordinator.prepare(req, { sourceProofVerified: true });
    effects.authorizeTalk.mockReturnValue({ allowed: false, reason: 'revoked', quotaKey: '', grantChatId: '' });
    expect(await coordinator.reserveRoot(advance)).toMatchObject({ operation: { state: 'failed', errorCode: 'UNAUTHORIZED_SOURCE' } });
    expect(effects.root).not.toHaveBeenCalled();
    expect(effects.session).not.toHaveBeenCalled();
  });

  it('replays an uncertain reservation with the same provider UUID and refuses to start without the binding', async () => {
    const { coordinator, effects } = setup();
    const { req, advance } = directRequest();
    await coordinator.prepare(req, { sourceProofVerified: true });
    effects.root.mockRejectedValueOnce(new Error('response lost'));
    await expect(coordinator.reserveRoot(advance)).rejects.toThrow('response lost');
    expect(coordinator.query(req.dispatchId)).toMatchObject({ state: 'prepared' });
    await coordinator.recover();
    expect(await coordinator.reserveRoot(advance)).toMatchObject({ operation: { state: 'root_reserved', rootMessageId: 'om_root' } });
    expect(effects.root.mock.calls[1]).toEqual(effects.root.mock.calls[0]);
    effects.binding.mockReturnValue(false);
    expect(await coordinator.start(advance)).toMatchObject({ operation: { state: 'failed', errorCode: 'OPERATION_CONFLICT' } });
    expect(effects.session).not.toHaveBeenCalled();
    expect(effects.worker).not.toHaveBeenCalled();
  });

  it.each([undefined, 3])('never retries an attempted direct kickoff after interruption, observed generation %s', async generation => {
    const { coordinator, effects } = setup();
    const { req, advance } = directRequest();
    await coordinator.prepare(req, { sourceProofVerified: true });
    await coordinator.reserveRoot(advance);
    effects.worker.mockImplementationOnce(async () => {
      expect(coordinator.query(req.dispatchId)).toMatchObject({ state: 'starting', kickoffTurnId: 'om_root' });
      throw new Error('worker acknowledgment lost');
    });
    effects.readGeneration.mockReturnValue(generation);
    await coordinator.start(advance);
    await coordinator.recover();
    await coordinator.start(advance);
    expect(coordinator.query(req.dispatchId)).toMatchObject(generation
      ? { state: 'awaiting_proof', kickoffTurnId: 'om_root', workerGeneration: generation }
      : { state: 'delivery_unknown', errorCode: 'DELIVERY_UNKNOWN' });
    expect(effects.root).toHaveBeenCalledTimes(1);
    expect(effects.session).toHaveBeenCalledTimes(1);
    expect(effects.worker).toHaveBeenCalledTimes(1);
  });

  it('reconciles an interrupted process after the pre-fork marker without injecting another input', async () => {
    const { coordinator, effects, operationStore } = setup();
    const { req, advance } = directRequest();
    await coordinator.prepare(req, { sourceProofVerified: true });
    await coordinator.reserveRoot(advance);
    const transition = operationStore.transition.bind(operationStore);
    const checkpoint = vi.spyOn(operationStore, 'transition').mockImplementation(input => {
      const op = transition(input);
      if (op.state === 'starting' && op.kickoffTurnId) throw new Error('process stopped after attempt marker');
      return op;
    });
    await expect(coordinator.start(advance)).rejects.toThrow('process stopped after attempt marker');
    checkpoint.mockRestore();
    await coordinator.recover();
    expect(coordinator.query(req.dispatchId)).toMatchObject({ state: 'delivery_unknown', kickoffTurnId: 'om_root' });
    expect(effects.worker).not.toHaveBeenCalled();
  });

  it('prepares and starts idempotently through durable side-effect checkpoints', async () => {
    const { coordinator, admissionStore, effects } = setup();
    const prepared = await coordinator.prepare(request());
    expect(prepared).toMatchObject({ ok: true, operation: { state: 'prepared' } });
    expect(await coordinator.prepare(request())).toEqual(prepared);
    const operation = prepared.ok ? prepared.operation : undefined;
    expect(operation && 'launchIdentity' in operation).toBe(true);
    const started = await coordinator.start({
      schemaVersion: 1, protocol: 'v1', dispatchId: DISPATCH_ID,
      kickoffDigest: request().kickoff.digest, policyDigest: identity.policyDigest,
      launchIdentityDigest: dispatchLaunchIdentityDigest(identity),
    });
    expect(started).toMatchObject({
      ok: true, operation: { state: 'awaiting_proof', rootMessageId: 'om_root', targetSessionId: 'target-session', workerGeneration: 1 },
    });
    expect(admissionStore.get(DISPATCH_ID)?.state).toBe('committed');
    expect(await coordinator.start({
      schemaVersion: 1, protocol: 'v1', dispatchId: DISPATCH_ID,
      kickoffDigest: request().kickoff.digest, policyDigest: identity.policyDigest,
      launchIdentityDigest: dispatchLaunchIdentityDigest(identity),
    })).toEqual(started);
    expect(effects.quota).toHaveBeenCalledTimes(1);
    expect(effects.root).toHaveBeenCalledTimes(1);
    expect(effects.session).toHaveBeenCalledTimes(1);
    expect(effects.worker).toHaveBeenCalledTimes(1);
  });

  function topicRequest() {
    const req = request();
    req.kickoff = canonicalizeDispatchLaunchKickoff({
      ...req.kickoff.payload, topicStart: { rootMessageId: 'om_existing', workingDir: '/workspace/project b' },
    });
    const start = {
      schemaVersion: 1 as const, protocol: 'v1' as const, dispatchId: req.dispatchId,
      kickoffDigest: req.kickoff.digest, policyDigest: identity.policyDigest,
      launchIdentityDigest: dispatchLaunchIdentityDigest(identity),
    };
    return { req, start };
  }

  it('refuses a topic prepare that has no verified source app proof', async () => {
    const { req } = topicRequest();
    const { coordinator, admissionStore, effects } = setup(async () => ({ ok: true, workingDir: '/canonical/b' }));
    expect(await coordinator.prepare(req)).toMatchObject({ ok: false, errorCode: 'UNAUTHORIZED_SOURCE' });
    expect(admissionStore.get(DISPATCH_ID)).toBeUndefined();
    expect(effects.root).not.toHaveBeenCalled();
    expect(effects.session).not.toHaveBeenCalled();
    expect(effects.worker).not.toHaveBeenCalled();
  });

  it('requires explicit target policy for a shared run even when ordinary directory starts are allowed', async () => {
    const { req } = topicRequest();
    req.requestedOverride = null;
    req.kickoff = canonicalizeDispatchLaunchKickoff({ ...req.kickoff.payload,
      topicStart: { ...req.kickoff.payload.topicStart!, shared: true } });
    const { coordinator, effects } = setup(async () => ({ ok: true as const, workingDir: '/canonical/b' }), true);
    expect(await coordinator.prepare(req, { sourceProofVerified: true })).toMatchObject({ ok: false, errorCode: 'POLICY_DENIED', message: 'dispatchLaunchPolicy is not configured' });
    expect(effects.worker).not.toHaveBeenCalled();
  });

  it('starts Claude with target defaults and no launch policy, retaining repo checks and replay protection', async () => {
    const { req, start } = topicRequest();
    req.requestedOverride = null;
    const check = vi.fn(async () => ({ ok: true as const, workingDir: '/canonical/b' }));
    const { coordinator, effects } = setup(check, true);
    expect(await coordinator.prepare(req, { sourceProofVerified: true })).toMatchObject({
      ok: true, operation: { effectiveOverride: null, launchIdentity: { cliId: 'claude-code' } },
    });
    start.launchIdentityDigest = dispatchLaunchIdentityDigest({ ...identity, cliId: 'claude-code' });
    const result = await coordinator.start(start);
    expect(result).toMatchObject({ ok: true, operation: { state: 'awaiting_proof' } });
    expect(await coordinator.start(start)).toEqual(result);
    expect(check).toHaveBeenCalledTimes(2);
    expect(effects.worker).toHaveBeenCalledTimes(1);
  });

  it('denies target-default launches when a configured policy is off or excludes the source', async () => {
    const check = vi.fn(async () => ({ ok: true as const, workingDir: '/canonical/b' }));

    const disabled = setup(check, true, { enabled: false, allowedSourceAppIds: ['cli_source'] });
    const disabledReq = topicRequest().req;
    disabledReq.requestedOverride = null;
    expect(await disabled.coordinator.prepare(disabledReq, { sourceProofVerified: true }))
      .toMatchObject({ ok: false, errorCode: 'POLICY_DENIED', message: 'dispatchLaunchPolicy is disabled' });
    expect(disabled.effects.worker).not.toHaveBeenCalled();

    const excluded = setup(check, true, { enabled: true, allowedSourceAppIds: ['cli_other'] });
    const excludedReq = topicRequest().req;
    excludedReq.requestedOverride = null;
    expect(await excluded.coordinator.prepare(excludedReq, { sourceProofVerified: true }))
      .toMatchObject({ ok: false, errorCode: 'POLICY_DENIED', message: 'source is not in dispatchLaunchPolicy.allowedSourceAppIds' });
    expect(excluded.effects.worker).not.toHaveBeenCalled();
  });

  it('returns a concrete start refusal when the shared policy is revoked after prepare', async () => {
    const check = vi.fn(async () => ({ ok: true as const, workingDir: '/canonical/b' }));
    const env = setup(check, true, { enabled: true, allowedSourceAppIds: ['cli_source'] });
    const { req, start } = topicRequest();
    req.requestedOverride = null;
    req.kickoff = canonicalizeDispatchLaunchKickoff({ ...req.kickoff.payload,
      topicStart: { ...req.kickoff.payload.topicStart!, shared: true } });
    start.kickoffDigest = req.kickoff.digest;
    expect(await env.coordinator.prepare(req, { sourceProofVerified: true })).toMatchObject({ ok: true, operation: { state: 'prepared' } });
    start.launchIdentityDigest = dispatchLaunchIdentityDigest({ ...identity, cliId: 'claude-code' });
    // Policy is disabled between prepare and start.
    expect(env.policyConfig).toBeDefined();
    (env.policyConfig as { enabled: boolean }).enabled = false;
    const result = await env.coordinator.start(start);
    expect(result).toMatchObject({ ok: false, errorCode: 'POLICY_DENIED', message: 'dispatchLaunchPolicy is disabled' });
    expect(env.operationStore.get(req.dispatchId)).toMatchObject({ state: 'failed', errorCode: 'POLICY_DENIED' });
    expect(env.effects.worker).not.toHaveBeenCalled();
  });

  it('allows target-default launches when the configured policy is enabled and lists the source', async () => {
    const { req, start } = topicRequest();
    req.requestedOverride = null;
    const check = vi.fn(async () => ({ ok: true as const, workingDir: '/canonical/b' }));
    const { coordinator, effects } = setup(check, true, { enabled: true, allowedSourceAppIds: ['cli_source'] });
    expect(await coordinator.prepare(req, { sourceProofVerified: true })).toMatchObject({
      ok: true, operation: { effectiveOverride: null },
    });
    start.launchIdentityDigest = dispatchLaunchIdentityDigest({ ...identity, cliId: 'claude-code' });
    const result = await coordinator.start(start);
    expect(result).toMatchObject({ ok: true, operation: { state: 'awaiting_proof' } });
    expect(effects.worker).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: 'Claude config profile',
      before: { cliId: 'claude-code', cliConfigDir: '/profile/a' },
      after: { cliConfigDir: '/profile/b' },
    },
    {
      label: 'DSH runtime variant',
      before: { cliId: 'dsh', dshRuntime: 'official' },
      after: { dshRuntime: 'tui' },
    },
  ])('rejects a $label change between prepare and start', async ({ before, after }) => {
    let liveBot = { larkAppId: 'cli_target', backendType: 'tmux', ...before } as BotConfig;
    const { req, start } = topicRequest();
    req.requestedOverride = null;
    const check = vi.fn(async () => ({ ok: true as const, workingDir: '/canonical/b' }));
    const { coordinator, effects } = setup(
      check, true, undefined,
      targetDefaults => resolveDispatchLaunchIdentity(liveBot, targetDefaults),
    );
    const prepared = await coordinator.prepare(req, { sourceProofVerified: true });
    if (!prepared.ok || prepared.operation.state !== 'prepared') {
      throw new Error(`prepare failed: ${JSON.stringify(prepared)}`);
    }
    start.policyDigest = prepared.operation.launchIdentity.policyDigest;
    start.launchIdentityDigest = dispatchLaunchIdentityDigest(prepared.operation.launchIdentity);

    liveBot = { ...liveBot, ...after } as BotConfig;
    await expect(coordinator.start(start)).resolves.toMatchObject({
      ok: true,
      operation: { state: 'failed', errorCode: 'LAUNCH_IDENTITY_CHANGED' },
    });
    expect(effects.worker).not.toHaveBeenCalled();
  });

  it('pins an existing topic and the verified directory through duplicate deliveries', async () => {
    const { req, start } = topicRequest();
    const check = vi.fn(async () => ({ ok: true as const, workingDir: '/canonical/b' }));
    const { coordinator, admissionStore, effects } = setup(check);
    expect((await coordinator.prepare(req, { sourceProofVerified: true })).ok).toBe(true);
    expect(admissionStore.get(DISPATCH_ID)?.workingDir).toBe('/canonical/b');
    const started = await coordinator.start(start);
    expect(started).toMatchObject({ ok: true, operation: { state: 'awaiting_proof', rootMessageId: 'om_existing' } });
    expect(await coordinator.start(start)).toEqual(started);
    expect(check).toHaveBeenCalledTimes(2);
    expect(effects.root).not.toHaveBeenCalled();
    expect(effects.worker).toHaveBeenCalledTimes(1);
  });

  it.each(['POLICY_DENIED', 'WORKDIR_REQUIRED', 'ROOT_CONFLICT'] as const)(
    'refuses a topic start when the target returns %s after preparation', async errorCode => {
      const { req, start } = topicRequest();
      const check = vi.fn().mockResolvedValueOnce({ ok: true, workingDir: '/canonical/b' })
        .mockResolvedValueOnce({ ok: false, errorCode, message: 'refused' });
      const { coordinator, effects } = setup(check);
      expect((await coordinator.prepare(req, { sourceProofVerified: true })).ok).toBe(true);
      expect(await coordinator.start(start)).toMatchObject({ ok: false, errorCode });
      expect(effects.root).not.toHaveBeenCalled();
      expect(effects.session).not.toHaveBeenCalled();
      expect(effects.worker).not.toHaveBeenCalled();
    });

  it('does not replay a topic kickoff whose worker acknowledgement was lost', async () => {
    const { req, start } = topicRequest();
    const { coordinator, effects } = setup(async () => ({ ok: true, workingDir: '/canonical/b' }));
    effects.worker.mockRejectedValueOnce(new Error('lost acknowledgement'));
    await coordinator.prepare(req, { sourceProofVerified: true });
    await expect(coordinator.start(start)).rejects.toThrow('lost acknowledgement');
    expect(await coordinator.start(start)).toMatchObject({
      ok: true, operation: { state: 'delivery_unknown', errorCode: 'DELIVERY_UNKNOWN' },
    });
    expect(effects.worker).toHaveBeenCalledTimes(1);
  });

  it.each(['start', 'recover'] as const)(
    'settles an expired topic attempt as delivery unknown through %s without revalidation', async mode => {
      const { req, start } = topicRequest();
      const check = vi.fn(async () => ({ ok: true as const, workingDir: '/canonical/b' }));
      const { coordinator, operationStore, effects, now } = setup(check);
      effects.worker.mockRejectedValueOnce(new Error('lost acknowledgement'));
      await coordinator.prepare(req, { sourceProofVerified: true });
      await expect(coordinator.start(start)).rejects.toThrow('lost acknowledgement');
      expect(operationStore.get(DISPATCH_ID)).toMatchObject({ state: 'starting', kickoffTurnId: 'source-turn' });

      now.mockReturnValue(new Date('2026-09-03T11:00:01.000Z'));
      check.mockResolvedValue({ ok: false, errorCode: 'POLICY_DENIED', message: 'revoked' });
      if (mode === 'start') await coordinator.start(start);
      else await coordinator.recover();

      expect(operationStore.get(DISPATCH_ID)).toMatchObject({
        state: 'delivery_unknown', errorCode: 'DELIVERY_UNKNOWN', kickoffTurnId: 'source-turn',
      });
      expect(check).toHaveBeenCalledTimes(2);
      expect(effects.worker).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['start', 'recover'] as const)(
    'finishes a durable worker generation through %s even after expiry and directory revocation', async mode => {
      const { req, start } = topicRequest();
      const check = vi.fn(async () => ({ ok: true as const, workingDir: '/canonical/b' }));
      const { coordinator, operationStore, effects, now } = setup(check);
      const transition = operationStore.transition.bind(operationStore);
      let crash = true;
      vi.spyOn(operationStore, 'transition').mockImplementation(input => {
        if (crash && input.next.state === 'awaiting_proof') {
          crash = false;
          throw new Error('crash after worker generation checkpoint');
        }
        return transition(input);
      });
      await coordinator.prepare(req, { sourceProofVerified: true });
      await expect(coordinator.start(start)).rejects.toThrow('crash after worker generation checkpoint');
      expect(operationStore.get(DISPATCH_ID)).toMatchObject({
        state: 'starting', kickoffTurnId: 'source-turn', workerGeneration: 1,
      });

      now.mockReturnValue(new Date('2026-09-03T11:00:01.000Z'));
      check.mockResolvedValue({ ok: false, errorCode: 'WORKDIR_REQUIRED', message: 'range removed' });
      if (mode === 'start') await coordinator.start(start);
      else await coordinator.recover();

      expect(operationStore.get(DISPATCH_ID)).toMatchObject({
        state: 'awaiting_proof', kickoffTurnId: 'source-turn', workerGeneration: 1,
      });
      expect(check).toHaveBeenCalledTimes(2);
      expect(effects.worker).toHaveBeenCalledTimes(1);
    },
  );

  it('persists delivery unknown through both source and target stores on the first reconciled retry', async () => {
    const { req } = topicRequest();
    const target = setup(async () => ({ ok: true, workingDir: '/canonical/b' }));
    target.effects.worker.mockRejectedValueOnce(new Error('lost acknowledgement'));
    const sourceStore = createDispatchLaunchOperationStore({
      dataDir: mkdtempSync(join(tmpdir(), 'dispatch-source-')), ownerLarkAppId: 'cli_source',
    });
    const source = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store: sourceStore,
      sourceCredential: { larkAppId: 'cli_source', secret: 'source-app-secret' },
      targetDaemon: {
        larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43),
        dispatchLaunchIpcProtocol: 'v1', dispatchLaunchTopicStartProtocol: 'v1',
      },
      now: () => new Date('2026-09-03T10:00:00.000Z'),
      request: async input => {
        const result = input.action === 'prepare'
          ? await target.coordinator.prepare(
              input.body as DispatchLaunchPrepareRequestV1,
              { sourceProofVerified: !!(input.body as DispatchLaunchPrepareRequestV1).kickoff.payload.topicStart },
            )
          : await target.coordinator.start(input.body as Parameters<typeof target.coordinator.start>[0]);
        return { ok: true, status: 200, bodyRaw: JSON.stringify(result) };
      },
    });
    expect((await source.prepare(req)).ok).toBe(true);
    await expect(source.start(DISPATCH_ID)).rejects.toThrow('lost acknowledgement');
    expect(sourceStore.get(DISPATCH_ID)?.state).toBe('starting');

    expect(await source.start(DISPATCH_ID)).toMatchObject({
      ok: true, operation: { state: 'delivery_unknown', errorCode: 'DELIVERY_UNKNOWN' },
    });
    expect(sourceStore.get(DISPATCH_ID)).toMatchObject({ state: 'delivery_unknown' });
    expect(sourceStore.get(DISPATCH_ID)?.sourceProofVerified).toBeUndefined();
    expect(target.operationStore.get(DISPATCH_ID)).toMatchObject({ state: 'delivery_unknown', sourceProofVerified: true });
    expect(target.effects.worker).toHaveBeenCalledTimes(1);
  });

  it.each(['prepared', 'attempted', 'confirmed'] as const)(
    'quarantines a pre-proof topic %s recovery record without replaying worker effects', async checkpoint => {
      const { req } = topicRequest();
      const check = vi.fn(async () => ({ ok: true as const, workingDir: '/canonical/b' }));
      const { coordinator, operationStore, admissionStore, effects } = setup(check);
      const base = {
        schemaVersion: 1 as const, dispatchId: DISPATCH_ID, owner: 'target' as const,
        sourceLarkAppId: 'cli_source', sourceSessionId: 'source-session', sourceTurnId: 'source-turn',
        targetLarkAppId: 'cli_target', chatId: 'oc_chat', kickoff: req.kickoff,
        requestedOverride: req.requestedOverride,
        createdAt: '2026-09-03T10:00:00.000Z', updatedAt: '2026-09-03T10:00:00.000Z', expiresAt: req.expiresAt,
        effectiveOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' as const }, launchIdentity: identity,
      };
      if (checkpoint === 'prepared') operationStore.create({ ...base, state: 'prepared' });
      else operationStore.create({
        ...base, state: 'starting', rootMessageId: 'om_existing', targetSessionId: 'target-session',
        kickoffTurnId: 'source-turn', ...(checkpoint === 'confirmed' ? { workerGeneration: 1 } : {}),
      });
      if (checkpoint === 'prepared') admissionStore.authorize({
        schemaVersion: 1, dispatchId: DISPATCH_ID, state: 'authorized', sourceLarkAppId: 'cli_source',
        sourceSessionId: 'source-session', sourceTurnId: 'source-turn', sourceOpenId: 'ou_source',
        chatType: 'group', talkReason: 'sameOwnerBot', chatId: 'oc_chat', targetLarkAppId: 'cli_target',
        policyDigest: identity.policyDigest, effectiveOverride: base.effectiveOverride, launchIdentity: identity,
        talkAuthorizationReceiptId: 'talk-receipt', quotaReceiptId: 'quota-receipt',
        workingDir: '/canonical/b', capacityReservationId: 'capacity-receipt', createdAt: base.createdAt,
      });

      await coordinator.recover();
      expect(operationStore.get(DISPATCH_ID)).toMatchObject({
        state: checkpoint === 'prepared' ? 'failed' : checkpoint === 'attempted' ? 'delivery_unknown' : 'awaiting_proof',
        ...(checkpoint === 'prepared' ? { errorCode: 'UNAUTHORIZED_SOURCE' } : {}),
      });
      expect(check).not.toHaveBeenCalled();
      expect(effects.worker).not.toHaveBeenCalled();
    },
  );

  it.each([
    { checkpoint: 'preparing', talkReason: 'sameOwnerBot', expectedState: 'failed', workerCalls: 0 },
    { checkpoint: 'prepared', talkReason: 'sameOwnerBot', expectedState: 'failed', workerCalls: 0 },
    { checkpoint: 'prepared', talkReason: 'peer', expectedState: 'awaiting_proof', workerCalls: 1 },
    { checkpoint: 'confirmed', talkReason: 'sameOwnerBot', expectedState: 'awaiting_proof', workerCalls: 0 },
  ] as const)(
    'validates an unproven ordinary $checkpoint admission with reason $talkReason before new effects', async scenario => {
      const req = request();
      const { coordinator, operationStore, admissionStore, effects } = setup();
      const base = {
        schemaVersion: 1 as const, dispatchId: DISPATCH_ID, owner: 'target' as const,
        sourceLarkAppId: 'cli_source', sourceSessionId: 'source-session', sourceTurnId: 'source-turn',
        targetLarkAppId: 'cli_target', chatId: 'oc_chat', kickoff: req.kickoff,
        requestedOverride: req.requestedOverride,
        createdAt: '2026-09-03T10:00:00.000Z', updatedAt: '2026-09-03T10:00:00.000Z', expiresAt: req.expiresAt,
      };
      const admitted = {
        ...base, effectiveOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' as const }, launchIdentity: identity,
      };
      if (scenario.checkpoint === 'preparing') operationStore.create({ ...base, state: 'preparing' });
      else if (scenario.checkpoint === 'prepared') operationStore.create({ ...admitted, state: 'prepared' });
      else operationStore.create({
        ...admitted, state: 'starting', rootMessageId: 'om_root', targetSessionId: 'target-session',
        kickoffTurnId: 'source-turn', workerGeneration: 1,
      });
      admissionStore.authorize({
        schemaVersion: 1, dispatchId: DISPATCH_ID, state: 'authorized', sourceLarkAppId: 'cli_source',
        sourceSessionId: 'source-session', sourceTurnId: 'source-turn', sourceOpenId: 'ou_source',
        chatType: 'group', talkReason: scenario.talkReason, chatId: 'oc_chat', targetLarkAppId: 'cli_target',
        policyDigest: identity.policyDigest, effectiveOverride: admitted.effectiveOverride, launchIdentity: identity,
        talkAuthorizationReceiptId: 'talk-receipt', quotaReceiptId: 'quota-receipt',
        workingDir: '/repo', capacityReservationId: 'capacity-receipt', createdAt: base.createdAt,
      });

      await coordinator.recover();
      expect(operationStore.get(DISPATCH_ID)).toMatchObject({
        state: scenario.expectedState,
        ...(scenario.expectedState === 'failed' ? { errorCode: 'UNAUTHORIZED_SOURCE' } : {}),
      });
      expect(operationStore.get(DISPATCH_ID)?.sourceProofVerified).toBeUndefined();
      expect(effects.authorizeTalk).not.toHaveBeenCalled();
      expect(effects.worker).toHaveBeenCalledTimes(scenario.workerCalls);
    },
  );

  it('reconciles an ordinary launch after a target 500 instead of freezing a false source failure', async () => {
    const target = setup();
    const transition = target.operationStore.transition.bind(target.operationStore);
    let crash = true;
    vi.spyOn(target.operationStore, 'transition').mockImplementation(input => {
      if (crash && input.next.state === 'awaiting_proof') {
        crash = false;
        throw new Error('awaiting checkpoint write failed');
      }
      return transition(input);
    });
    const sourceStore = createDispatchLaunchOperationStore({
      dataDir: mkdtempSync(join(tmpdir(), 'dispatch-source-')), ownerLarkAppId: 'cli_source',
    });
    const source = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store: sourceStore,
      targetDaemon: { larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43), dispatchLaunchIpcProtocol: 'v1' },
      now: () => new Date('2026-09-03T10:00:00.000Z'),
      request: async input => {
        try {
          const result = input.action === 'prepare'
            ? await target.coordinator.prepare(
              input.body as DispatchLaunchPrepareRequestV1,
              { sourceProofVerified: !!(input.body as DispatchLaunchPrepareRequestV1).kickoff.payload.topicStart },
            )
            : await target.coordinator.start(input.body as Parameters<typeof target.coordinator.start>[0]);
          return { ok: true, status: 200, bodyRaw: JSON.stringify(result) };
        } catch {
          return { ok: false, status: 500, bodyRaw: JSON.stringify({ ok: false, errorCode: 'INTERNAL_ERROR' }) };
        }
      },
    });
    const req = request();
    expect((await source.prepare(req)).ok).toBe(true);
    expect(await source.start(DISPATCH_ID)).toMatchObject({ ok: false, errorCode: 'INTERNAL_ERROR' });
    expect(sourceStore.get(DISPATCH_ID)?.state).toBe('starting');
    expect(target.operationStore.get(DISPATCH_ID)).toMatchObject({ state: 'starting', workerGeneration: 1 });

    await target.coordinator.recover();
    expect(target.operationStore.get(DISPATCH_ID)?.state).toBe('awaiting_proof');
    expect(sourceStore.get(DISPATCH_ID)?.state).toBe('starting');
    expect(await source.start(DISPATCH_ID)).toMatchObject({ ok: true, operation: { state: 'awaiting_proof' } });
    expect(sourceStore.get(DISPATCH_ID)?.state).toBe('awaiting_proof');
    expect(target.effects.worker).toHaveBeenCalledTimes(1);
  });

  it('fails closed before admission when target policy denies the source', async () => {
    const { coordinator, admissionStore, operationStore } = setup();
    const denied = request();
    denied.source.larkAppId = 'cli_other';
    expect(await coordinator.prepare(denied)).toMatchObject({ ok: false, errorCode: 'UNAUTHORIZED_SOURCE' });
    expect(operationStore.get(DISPATCH_ID)?.state).toBe('failed');
    expect(admissionStore.get(DISPATCH_ID)).toBeUndefined();
  });

  it('never uses source-attested caller union id as the bot-talk trust identity', async () => {
    const { coordinator, effects } = setup();
    const withCaller = request();
    withCaller.source.callerUnionId = 'on_human';
    expect(await coordinator.prepare(withCaller)).toMatchObject({ ok: true, operation: { state: 'prepared' } });
    expect(effects.authorizeTalk).toHaveBeenCalledWith('oc_chat', 'ou_source', 'cli_source', false);
    expect(effects.authorizeTalk.mock.calls[0]).toHaveLength(4);
  });

  it('persists verified source proof and passes it to talk authorization without caller testimony', async () => {
    const { coordinator, operationStore, effects } = setup();
    const unproven = request();
    await coordinator.prepare(unproven);
    expect(effects.authorizeTalk).toHaveBeenLastCalledWith('oc_chat', 'ou_source', 'cli_source', false);

    const proven = { ...request(), dispatchId: `dl_${'3'.repeat(32)}` };
    await coordinator.prepare(proven, { sourceProofVerified: true });
    expect(effects.authorizeTalk).toHaveBeenLastCalledWith('oc_chat', 'ou_source', 'cli_source', true);
    expect(operationStore.get(proven.dispatchId)).toMatchObject({ sourceProofVerified: true });
    expect(effects.authorizeTalk.mock.calls.every(call => call.length === 4)).toBe(true);
  });

  it('expires a prepared operation without running side effects', async () => {
    const { coordinator, admissionStore, effects, now } = setup();
    const prepared = await coordinator.prepare(request('2026-09-03T10:01:00.000Z'));
    expect(prepared.ok).toBe(true);
    now.mockReturnValue(new Date('2026-09-03T10:02:00.000Z'));
    const started = await coordinator.start({
      schemaVersion: 1, protocol: 'v1', dispatchId: DISPATCH_ID, kickoffDigest: request().kickoff.digest,
      policyDigest: identity.policyDigest, launchIdentityDigest: dispatchLaunchIdentityDigest(identity),
    });
    expect(started).toMatchObject({ ok: true, operation: { state: 'failed', errorCode: 'OPERATION_EXPIRED' } });
    expect(effects.root).not.toHaveBeenCalled();
    expect(admissionStore.get(DISPATCH_ID)).toMatchObject({ state: 'released' });
  });

  it('recovers a crash between durable admission and prepared transition', async () => {
    const { coordinator, admissionStore, operationStore } = setup();
    const base = request();
    operationStore.create({
      schemaVersion: 1, dispatchId: DISPATCH_ID, owner: 'target', sourceLarkAppId: 'cli_source',
      sourceSessionId: 'source-session', sourceTurnId: 'source-turn', targetLarkAppId: 'cli_target',
      chatId: 'oc_chat', kickoff: base.kickoff, requestedOverride: base.requestedOverride,
      createdAt: '2026-09-03T10:00:00.000Z', updatedAt: '2026-09-03T10:00:00.000Z',
      expiresAt: base.expiresAt, state: 'preparing',
    });
    admissionStore.authorize({
      schemaVersion: 1, dispatchId: DISPATCH_ID, state: 'authorized', sourceLarkAppId: 'cli_source',
      sourceSessionId: 'source-session', sourceTurnId: 'source-turn', sourceOpenId: 'ou_source',
      chatType: 'group', talkReason: 'chatGrant', chatId: 'oc_chat', targetLarkAppId: 'cli_target',
      policyDigest: identity.policyDigest, effectiveOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
      launchIdentity: identity, talkAuthorizationReceiptId: 'talk-receipt', quotaReceiptId: 'quota-receipt',
      workingDir: '/repo', capacityReservationId: 'capacity-receipt', createdAt: '2026-09-03T10:00:00.000Z',
    });
    expect(await coordinator.prepare(base)).toMatchObject({ ok: true, operation: { state: 'prepared' } });
  });

  it('fails closed when a recovery receipt does not match the current frozen launch identity', async () => {
    const { coordinator, admissionStore, operationStore } = setup();
    const base = request();
    operationStore.create({
      schemaVersion: 1, dispatchId: DISPATCH_ID, owner: 'target', sourceLarkAppId: 'cli_source',
      sourceSessionId: 'source-session', sourceTurnId: 'source-turn', targetLarkAppId: 'cli_target',
      chatId: 'oc_chat', kickoff: base.kickoff, requestedOverride: base.requestedOverride,
      createdAt: '2026-09-03T10:00:00.000Z', updatedAt: '2026-09-03T10:00:00.000Z',
      expiresAt: base.expiresAt, state: 'preparing',
    });
    admissionStore.authorize({
      schemaVersion: 1, dispatchId: DISPATCH_ID, state: 'authorized', sourceLarkAppId: 'cli_source',
      sourceSessionId: 'source-session', sourceTurnId: 'source-turn', sourceOpenId: 'ou_source',
      chatType: 'group', talkReason: 'chatGrant', chatId: 'oc_chat', targetLarkAppId: 'cli_target',
      policyDigest: identity.policyDigest, effectiveOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
      launchIdentity: { ...identity, executable: '/stale/codex' },
      talkAuthorizationReceiptId: 'talk-receipt', quotaReceiptId: 'quota-receipt',
      workingDir: '/repo', capacityReservationId: 'capacity-receipt', createdAt: '2026-09-03T10:00:00.000Z',
    });
    expect(await coordinator.prepare(base)).toMatchObject({ ok: false, errorCode: 'OPERATION_CONFLICT' });
    expect(operationStore.get(DISPATCH_ID)).toMatchObject({ state: 'failed', errorCode: 'OPERATION_CONFLICT' });
  });

  it('retires only stale launched operations whose session is no longer active', async () => {
    const { coordinator, operationStore, admissionStore, now, isLaunchSessionActive } = setup();
    const base = request('2026-09-03T10:01:00.000Z');
    const launched = {
      schemaVersion: 1 as const, dispatchId: DISPATCH_ID, owner: 'target' as const,
      sourceLarkAppId: 'cli_source', sourceSessionId: 'source-session', sourceTurnId: 'source-turn',
      targetLarkAppId: 'cli_target', chatId: 'oc_chat', kickoff: base.kickoff,
      requestedOverride: base.requestedOverride, createdAt: '2026-09-03T10:00:00.000Z',
      updatedAt: '2026-09-03T10:00:10.000Z', expiresAt: base.expiresAt,
      state: 'awaiting_proof' as const,
      effectiveOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' as const },
      launchIdentity: identity, rootMessageId: 'om_root', targetSessionId: 'target-session',
      kickoffTurnId: 'source-turn', workerGeneration: 1,
    };
    operationStore.create(launched);
    admissionStore.authorize({
      schemaVersion: 1, dispatchId: DISPATCH_ID, state: 'authorized', sourceLarkAppId: 'cli_source',
      sourceSessionId: 'source-session', sourceTurnId: 'source-turn', sourceOpenId: 'ou_source',
      chatType: 'group', talkReason: 'chatGrant', chatId: 'oc_chat', targetLarkAppId: 'cli_target',
      policyDigest: identity.policyDigest, effectiveOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
      launchIdentity: identity, talkAuthorizationReceiptId: 'talk-receipt', quotaReceiptId: 'quota-receipt',
      workingDir: '/repo', capacityReservationId: 'capacity-receipt', createdAt: '2026-09-03T10:00:00.000Z',
    });

    now.mockReturnValue(new Date('2026-09-03T10:02:00.000Z'));
    isLaunchSessionActive.mockReturnValueOnce(true);
    await coordinator.recover();
    expect(operationStore.get(DISPATCH_ID)).toMatchObject({ state: 'awaiting_proof' });
    expect(admissionStore.get(DISPATCH_ID)).toMatchObject({ state: 'authorized' });

    isLaunchSessionActive.mockReturnValue(false);
    await coordinator.recover();
    expect(operationStore.get(DISPATCH_ID)).toMatchObject({ state: 'delivery_unknown', errorCode: 'DELIVERY_UNKNOWN' });
    expect(admissionStore.get(DISPATCH_ID)).toMatchObject({ state: 'released' });
  });

  it('supports new-topic --repo alone (target defaults) with verified source proof and rechecks directory at start', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-new-topic-repo-'));
    const operationStore = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_target' });
    const admissionStore = createDispatchLaunchAdmissionStore({ dataDir, targetLarkAppId: 'cli_target' });
    const checkDir = vi.fn(async () => ({ ok: true as const, workingDir: '/canonical/override-repo' }));
    const ensureRoot = vi.fn(async () => 'om_new_root');
    const ensureSession = vi.fn(async () => ({ sessionId: 'target-session' }));
    const ensureWorker = vi.fn(async () => ({ kickoffTurnId: 'source-turn', workerGeneration: 1 }));
    const agyIdentity: DispatchLaunchIdentityV1 = { ...identity, cliId: 'antigravity', executable: 'agy' };
    const coordinator = createDispatchLaunchTargetCoordinator({
      target: { larkAppId: 'cli_target', cliId: 'antigravity' },
      operationStore, admissionStore, now: () => new Date('2026-09-03T10:00:00.000Z'),
      resolveIdentity: () => agyIdentity,
      resolveWorkingDir: () => '/default/workdir',
      resolveRequestedWorkingDir: checkDir,
      resolveChatType: async () => 'group',
      capacityAvailable: () => true,
      resolveSourceOpenId: async () => 'ou_source',
      authorizeTalk: () => ({ allowed: true, reason: 'sameOwnerBot' }),
      consumeQuotaOnce: async () => ({ allow: true }),
      ensureRoot, ensureSession, ensureWorker,
    });
    const req: DispatchLaunchPrepareRequestV1 = {
      ...request(),
      kickoff: canonicalizeDispatchLaunchKickoff({
        title: 'Repo Task', brief: 'Work in custom repo', sourceDisplay: 'Coordinator',
        targetLarkAppId: 'cli_target', workingDir: '/workspace/override-repo',
      }),
      requestedOverride: null,
    };

    // Unverified source proof fails closed before directory check or admission.
    expect(await coordinator.prepare(req)).toMatchObject({ ok: false, errorCode: 'UNAUTHORIZED_SOURCE' });
    expect(checkDir).not.toHaveBeenCalled();

    // Verified source proof succeeds and pins the verified directory onto admission.
    const req2: DispatchLaunchPrepareRequestV1 = { ...req, dispatchId: `dl_${'7'.repeat(32)}` };
    const prepared = await coordinator.prepare(req2, { sourceProofVerified: true });
    expect(prepared).toMatchObject({ ok: true, operation: { state: 'prepared', effectiveOverride: null } });
    expect(admissionStore.get(req2.dispatchId)?.workingDir).toBe('/canonical/override-repo');

    const started = await coordinator.start({
      schemaVersion: 1, protocol: 'v1', dispatchId: req2.dispatchId,
      kickoffDigest: req2.kickoff.digest, policyDigest: agyIdentity.policyDigest,
      launchIdentityDigest: dispatchLaunchIdentityDigest(agyIdentity),
    });
    expect(started).toMatchObject({ ok: true, operation: { state: 'awaiting_proof', rootMessageId: 'om_new_root' } });
    expect(checkDir).toHaveBeenCalledTimes(2);
    expect(ensureRoot).toHaveBeenCalledTimes(1);
    expect(ensureWorker).toHaveBeenCalledTimes(1);
  });

  it('rejects a changed canonical working directory between prepare and start', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-repo-dir-drift-'));
    const operationStore = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_target' });
    const admissionStore = createDispatchLaunchAdmissionStore({ dataDir, targetLarkAppId: 'cli_target' });
    const checkDir = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, workingDir: '/canonical/a' })
      .mockResolvedValueOnce({ ok: true as const, workingDir: '/canonical/b' });
    const ensureRoot = vi.fn(async () => 'om_root');
    const ensureWorker = vi.fn(async () => ({ kickoffTurnId: 'turn', workerGeneration: 1 }));
    const claudeIdentity: DispatchLaunchIdentityV1 = { ...identity, cliId: 'claude-code', executable: 'claude' };
    const coordinator = createDispatchLaunchTargetCoordinator({
      target: { larkAppId: 'cli_target', cliId: 'claude-code' },
      operationStore, admissionStore, now: () => new Date('2026-09-03T10:00:00.000Z'),
      resolveIdentity: () => claudeIdentity,
      resolveWorkingDir: () => '/default/workdir',
      resolveRequestedWorkingDir: checkDir,
      resolveChatType: async () => 'group',
      capacityAvailable: () => true,
      resolveSourceOpenId: async () => 'ou_source',
      authorizeTalk: () => ({ allowed: true, reason: 'sameOwnerBot' }),
      consumeQuotaOnce: async () => ({ allow: true }),
      ensureRoot, ensureSession: async () => ({ sessionId: 'session' }), ensureWorker,
    });
    const req: DispatchLaunchPrepareRequestV1 = {
      ...request(),
      dispatchId: `dl_${'d'.repeat(32)}`,
      kickoff: canonicalizeDispatchLaunchKickoff({
        title: 'Repo drift', brief: 'Work', sourceDisplay: 'Coordinator',
        targetLarkAppId: 'cli_target', workingDir: '/workspace/a',
      }),
      requestedOverride: null,
    };

    await expect(coordinator.prepare(req, { sourceProofVerified: true }))
      .resolves.toMatchObject({ ok: true, operation: { state: 'prepared' } });
    const started = await coordinator.start({
      schemaVersion: 1, protocol: 'v1', dispatchId: req.dispatchId,
      kickoffDigest: req.kickoff.digest, policyDigest: claudeIdentity.policyDigest,
      launchIdentityDigest: dispatchLaunchIdentityDigest(claudeIdentity),
    });
    expect(started).toMatchObject({ ok: false, errorCode: 'WORKDIR_REQUIRED', message: 'target directory changed' });
    expect(ensureRoot).not.toHaveBeenCalled();
    expect(ensureWorker).not.toHaveBeenCalled();
    expect(operationStore.get(req.dispatchId)).toMatchObject({ state: 'failed', errorCode: 'WORKDIR_REQUIRED' });
  });

  it('supports combined new-topic --repo + --model on antigravity and claude-code, and refuses directory revocation at start', async () => {
    const agyPolicy: DispatchLaunchPolicyV1 = {
      schemaVersion: 1, enabled: true, allowedSourceAppIds: ['cli_source'],
      allowedModels: ['gemini-4-neon-xhigh'], allowedReasoningEfforts: [],
    };
    const agyIdentity: DispatchLaunchIdentityV1 = {
      ...identity, cliId: 'antigravity', executable: 'agy',
      policyDigest: dispatchLaunchPolicyDigest(agyPolicy),
    };
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-combo-'));
    const operationStore = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_target' });
    const admissionStore = createDispatchLaunchAdmissionStore({ dataDir, targetLarkAppId: 'cli_target' });
    const checkDir = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, workingDir: '/canonical/project-a' })
      .mockResolvedValueOnce({ ok: true as const, workingDir: '/canonical/project-a' })
      .mockResolvedValueOnce({ ok: true as const, workingDir: '/canonical/project-b' })
      .mockResolvedValueOnce({ ok: false as const, errorCode: 'WORKDIR_REQUIRED' as const, message: 'dir outside range' });
    const ensureWorker = vi.fn(async () => ({ kickoffTurnId: 'source-turn', workerGeneration: 1 }));
    const coordinator = createDispatchLaunchTargetCoordinator({
      target: { larkAppId: 'cli_target', cliId: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high', policy: agyPolicy },
      operationStore, admissionStore, now: () => new Date('2026-09-03T10:00:00.000Z'),
      resolveIdentity: () => agyIdentity,
      resolveWorkingDir: () => '/default/workdir',
      resolveRequestedWorkingDir: checkDir,
      resolveChatType: async () => 'group',
      capacityAvailable: () => true,
      resolveSourceOpenId: async () => 'ou_source',
      authorizeTalk: () => ({ allowed: true, reason: 'sameOwnerBot' }),
      consumeQuotaOnce: async () => ({ allow: true }),
      ensureRoot: async () => 'om_combo_root',
      ensureSession: async () => ({ sessionId: 'combo-session' }),
      ensureWorker,
    });

    const comboReq: DispatchLaunchPrepareRequestV1 = {
      ...request(),
      dispatchId: `dl_${'8'.repeat(32)}`,
      kickoff: canonicalizeDispatchLaunchKickoff({
        title: 'Combo', brief: 'Run in project-a with xhigh model', sourceDisplay: 'Coordinator',
        targetLarkAppId: 'cli_target', workingDir: '/workspace/project-a',
      }),
      requestedOverride: { model: 'gemini-4-neon-xhigh' },
    };
    const prepared = await coordinator.prepare(comboReq, { sourceProofVerified: true });
    expect(prepared).toMatchObject({
      ok: true,
      operation: { state: 'prepared', effectiveOverride: { model: 'gemini-4-neon-xhigh' } },
    });
    expect(prepared.ok && 'effectiveOverride' in prepared.operation && prepared.operation.effectiveOverride?.reasoningEffort).toBeUndefined();
    expect(admissionStore.get(comboReq.dispatchId)?.workingDir).toBe('/canonical/project-a');
    expect(await coordinator.start({
      schemaVersion: 1, protocol: 'v1', dispatchId: comboReq.dispatchId,
      kickoffDigest: comboReq.kickoff.digest, policyDigest: agyIdentity.policyDigest,
      launchIdentityDigest: dispatchLaunchIdentityDigest(agyIdentity),
    })).toMatchObject({ ok: true, operation: { state: 'awaiting_proof', rootMessageId: 'om_combo_root' } });
    expect(ensureWorker).toHaveBeenCalledTimes(1);

    // If directory authorization is revoked between prepare and start, start fails closed.
    const revokedReq: DispatchLaunchPrepareRequestV1 = {
      ...comboReq,
      dispatchId: `dl_${'9'.repeat(32)}`,
      kickoff: canonicalizeDispatchLaunchKickoff({
        title: 'Combo 2', brief: 'Revoked dir', sourceDisplay: 'Coordinator',
        targetLarkAppId: 'cli_target', workingDir: '/workspace/project-b',
      }),
    };
    expect((await coordinator.prepare(revokedReq, { sourceProofVerified: true })).ok).toBe(true);
    expect(await coordinator.start({
      schemaVersion: 1, protocol: 'v1', dispatchId: revokedReq.dispatchId,
      kickoffDigest: revokedReq.kickoff.digest, policyDigest: agyIdentity.policyDigest,
      launchIdentityDigest: dispatchLaunchIdentityDigest(agyIdentity),
    })).toMatchObject({ ok: false, errorCode: 'WORKDIR_REQUIRED' });
    expect(ensureWorker).toHaveBeenCalledTimes(1);
  });

  it('rejects existingAppServer bots with UNSUPPORTED_HARNESS on dispatch launch override', async () => {
    const agyPolicy: DispatchLaunchPolicyV1 = {
      schemaVersion: 1, enabled: true, allowedSourceAppIds: ['cli_source'],
      allowedModels: ['gemini-4-neon-high'], allowedReasoningEfforts: [],
    };
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-shared-reject-'));
    const coordinator = createDispatchLaunchTargetCoordinator({
      target: { larkAppId: 'cli_target', cliId: 'antigravity', policy: agyPolicy },
      operationStore: createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_target' }),
      admissionStore: createDispatchLaunchAdmissionStore({ dataDir, targetLarkAppId: 'cli_target' }),
      now: () => new Date('2026-09-03T10:00:00.000Z'),
      resolveIdentity: targetDefaults => resolveDispatchLaunchIdentity({
        larkAppId: 'cli_target',
        cliId: 'antigravity',
        existingAppServer: { newTopics: 'create' },
        dispatchLaunchPolicy: agyPolicy,
      } as unknown as BotConfig, targetDefaults),
      resolveWorkingDir: () => '/default',
      resolveChatType: async () => 'group',
      capacityAvailable: () => true,
      resolveSourceOpenId: async () => 'ou_source',
      authorizeTalk: () => ({ allowed: true, reason: 'sameOwnerBot' }),
      consumeQuotaOnce: async () => ({ allow: true }),
      ensureRoot: async () => 'om_never',
      ensureSession: async () => ({ sessionId: 'never' }),
      ensureWorker: async () => ({ kickoffTurnId: 'never', workerGeneration: 1 }),
    });
    const req: DispatchLaunchPrepareRequestV1 = {
      ...request(),
      dispatchId: `dl_${'c'.repeat(32)}`,
      requestedOverride: { model: 'gemini-4-neon-high' },
    };
    expect(await coordinator.prepare(req, { sourceProofVerified: true })).toMatchObject({
      ok: false,
      errorCode: 'UNSUPPORTED_HARNESS',
      message: expect.stringContaining('existing app server'),
    });
  });

  it('new-topic --repo alone distinguishes absent policy (allowed) from disabled or source-excluded policy (denied)', async () => {
    const mkRepoReq = (hex: string): DispatchLaunchPrepareRequestV1 => ({
      ...request(),
      dispatchId: `dl_${hex.repeat(32)}`,
      kickoff: canonicalizeDispatchLaunchKickoff({
        title: 'Repo Policy', brief: 'Work', sourceDisplay: 'Source',
        targetLarkAppId: 'cli_target', workingDir: '/workspace/proj',
      }),
      requestedOverride: null,
    });
    const run = async (policyConfig?: DispatchLaunchPolicyV1, hex = 'e') => {
      const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-repo-pol-'));
      const agyIdentity: DispatchLaunchIdentityV1 = {
        ...identity, cliId: 'antigravity', executable: 'agy',
        policyDigest: policyConfig ? dispatchLaunchPolicyDigest(policyConfig) : identity.policyDigest,
      };
      const coordinator = createDispatchLaunchTargetCoordinator({
        target: { larkAppId: 'cli_target', cliId: 'antigravity', ...(policyConfig ? { policy: policyConfig } : {}) },
        operationStore: createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_target' }),
        admissionStore: createDispatchLaunchAdmissionStore({ dataDir, targetLarkAppId: 'cli_target' }),
        now: () => new Date('2026-09-03T10:00:00.000Z'),
        resolveIdentity: () => agyIdentity,
        resolveWorkingDir: () => '/default',
        resolveRequestedWorkingDir: async () => ({ ok: true as const, workingDir: '/canonical/proj' }),
        resolveChatType: async () => 'group',
        capacityAvailable: () => true,
        resolveSourceOpenId: async () => 'ou_source',
        authorizeTalk: () => ({ allowed: true, reason: 'sameOwnerBot' }),
        consumeQuotaOnce: async () => ({ allow: true }),
        ensureRoot: async () => 'om_root',
        ensureSession: async () => ({ sessionId: 'sess' }),
        ensureWorker: async () => ({ kickoffTurnId: 'source-turn', workerGeneration: 1 }),
      });
      return coordinator.prepare(mkRepoReq(hex), { sourceProofVerified: true });
    };

    // Absent policy: allowed via target defaults + /repo permission.
    expect(await run(undefined, 'a')).toMatchObject({ ok: true, operation: { state: 'prepared' } });
    // Explicitly disabled policy: denied.
    expect(await run({
      schemaVersion: 1, enabled: false, allowedSourceAppIds: ['cli_source'], allowedModels: [], allowedReasoningEfforts: [],
    }, 'b')).toMatchObject({ ok: false, errorCode: 'POLICY_DENIED', message: 'dispatchLaunchPolicy is disabled' });
    // Enabled policy excluding source: denied.
    expect(await run({
      schemaVersion: 1, enabled: true, allowedSourceAppIds: ['cli_other'], allowedModels: [], allowedReasoningEfforts: [],
    }, 'c')).toMatchObject({ ok: false, errorCode: 'POLICY_DENIED', message: 'source is not in dispatchLaunchPolicy.allowedSourceAppIds' });
  });
});
