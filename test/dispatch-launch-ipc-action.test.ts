import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { createDispatchLaunchAdmissionStore } from '../src/core/dispatch-launch-admission-store.js';
import {
  DISPATCH_LAUNCH_POLICY_SCHEMA_VERSION,
  canonicalizeDispatchLaunchKickoff,
  dispatchLaunchIdentityDigest,
  dispatchLaunchPolicyDigest,
  type DispatchLaunchIdentityV1,
  type DispatchLaunchPolicyV1,
  type DispatchLaunchPrepareRequestV1,
} from '../src/core/dispatch-launch-contract.js';
import { handleDispatchLaunchIpcAction } from '../src/core/dispatch-launch-ipc-action.js';
import type { requestDispatchLaunchIpc } from '../src/core/dispatch-launch-ipc-client.js';
import { createDispatchLaunchOperationStore } from '../src/core/dispatch-launch-operation-store.js';
import { createDispatchLaunchSourceCoordinator } from '../src/core/dispatch-launch-source.js';
import { createDispatchLaunchTargetCoordinator } from '../src/core/dispatch-launch-target.js';

const DISPATCH_ID = `dl_${'4'.repeat(32)}`;
const SHA = `sha256:${'b'.repeat(64)}`;
const policy: DispatchLaunchPolicyV1 = {
  schemaVersion: DISPATCH_LAUNCH_POLICY_SCHEMA_VERSION,
  enabled: true,
  allowedSourceAppIds: ['cli_source'],
  allowedModels: ['gpt-5.6-sol'],
  allowedReasoningEfforts: [],
};
const identity: DispatchLaunchIdentityV1 = {
  cliId: 'codex', cliRuntimeDigest: SHA, executable: 'codex', backendType: 'tmux',
  codexRpcInput: false, existingAppServer: false, botConfigDigest: SHA,
  policyDigest: dispatchLaunchPolicyDigest(policy),
};

function request(): DispatchLaunchPrepareRequestV1 {
  return {
    schemaVersion: 1,
    protocol: 'v1',
    dispatchId: DISPATCH_ID,
    source: { larkAppId: 'cli_source', sessionId: 'source-session', turnId: 'source-turn' },
    targetLarkAppId: 'cli_target',
    chatId: 'oc_chat',
    kickoff: canonicalizeDispatchLaunchKickoff({
      title: 'Task', brief: 'Do work', sourceDisplay: 'Source', targetLarkAppId: 'cli_target',
    }),
    requestedOverride: { model: 'gpt-5.6-sol' },
    expiresAt: '2026-09-03T11:00:00.000Z',
  };
}

function setup(resolveIdentity: () => DispatchLaunchIdentityV1 = () => identity) {
  const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-ipc-action-'));
  const operationStore = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_target' });
  const worker = vi.fn(async () => ({ kickoffTurnId: 'source-turn', workerGeneration: 1 }));
  const cancelSession = vi.fn(async () => {});
  const target = createDispatchLaunchTargetCoordinator({
    target: { larkAppId: 'cli_target', cliId: 'codex', model: 'gpt-5.6-sol', policy },
    operationStore,
    admissionStore: createDispatchLaunchAdmissionStore({ dataDir, targetLarkAppId: 'cli_target' }),
    now: () => new Date('2026-09-03T10:00:00.000Z'),
    resolveIdentity,
    resolveWorkingDir: () => '/repo',
    resolveRequestedWorkingDir: async () => ({ ok: true, workingDir: '/repo' }),
    verifyDirectBinding: () => true,
    resolveChatType: async () => 'group' as const,
    capacityAvailable: () => true,
    resolveSourceOpenId: async () => 'ou_source',
    authorizeTalk: () => ({ allowed: true, reason: 'chatGrant' }),
    consumeQuotaOnce: async () => ({ allow: true }),
    ensureRoot: async () => 'om_root',
    ensureSession: async () => ({ sessionId: 'target-session' }),
    ensureWorker: worker,
    cancelSession,
  });
  return { target, operationStore, worker, cancelSession };
}

function actionInput(input: {
  target: ReturnType<typeof setup>['target'];
  managedEnabled: boolean;
  action?: 'prepare' | 'reserve-root' | 'start' | 'cancel';
  body?: unknown;
}) {
  return {
    coordinator: input.target,
    dispatchId: DISPATCH_ID,
    action: input.action,
    body: input.body as any,
    managedEnabled: input.managedEnabled,
    verifiedSourceLarkAppId: 'cli_source',
    runMutation: (callback: () => Promise<any>) => callback(),
  };
}

describe('dispatch launch authenticated IPC actions', () => {
  it('authenticates the direct source and runs reserve-root under the target mutation lock', async () => {
    const { target, worker } = setup();
    const req = { ...request(), directProtocol: 'v1' as const };
    const prepare = actionInput({ target, managedEnabled: true, action: 'prepare', body: req });
    expect(await handleDispatchLaunchIpcAction({ ...prepare, verifiedSourceLarkAppId: undefined })).toMatchObject({ status: 403 });
    expect(target.query(DISPATCH_ID)).toBeUndefined();
    expect(await handleDispatchLaunchIpcAction(prepare)).toMatchObject({ status: 200 });
    const reserve = {
      ...actionInput({ target, managedEnabled: true, action: 'reserve-root', body: {
        schemaVersion: 1, protocol: 'v1', dispatchId: DISPATCH_ID, kickoffDigest: req.kickoff.digest,
        policyDigest: identity.policyDigest, launchIdentityDigest: dispatchLaunchIdentityDigest(identity),
      } }),
      runMutation: vi.fn((callback: () => Promise<any>) => callback()),
    };
    expect(await handleDispatchLaunchIpcAction({ ...reserve, verifiedSourceLarkAppId: undefined })).toMatchObject({ status: 403 });
    expect(await handleDispatchLaunchIpcAction({ ...reserve, managedEnabled: false })).toMatchObject({ status: 403 });
    expect(reserve.runMutation).not.toHaveBeenCalled();
    expect(await handleDispatchLaunchIpcAction(reserve)).toMatchObject({ status: 200, payload: { operation: { state: 'root_reserved' } } });
    expect(reserve.runMutation).toHaveBeenCalledTimes(1);
    expect(worker).not.toHaveBeenCalled();
  });

  it('reserves and starts a target-default directory dispatch with the managed gate closed', async () => {
    const { target, worker } = setup();
    const req: DispatchLaunchPrepareRequestV1 = { ...request(), directProtocol: 'v1', requestedOverride: null };
    req.kickoff = canonicalizeDispatchLaunchKickoff({ ...req.kickoff.payload, workingDir: '/repo' });
    const managedEnabled = false;
    const body = {
      schemaVersion: 1, protocol: 'v1', dispatchId: DISPATCH_ID, kickoffDigest: req.kickoff.digest,
      policyDigest: identity.policyDigest, launchIdentityDigest: dispatchLaunchIdentityDigest(identity),
    };
    expect(await handleDispatchLaunchIpcAction(actionInput({ target, managedEnabled, action: 'prepare', body: req })))
      .toMatchObject({ status: 200 });
    expect(await handleDispatchLaunchIpcAction(actionInput({ target, managedEnabled, action: 'reserve-root', body })))
      .toMatchObject({ status: 200, payload: { operation: { state: 'root_reserved' } } });
    worker.mockResolvedValue({ kickoffTurnId: 'om_root', workerGeneration: 1 });
    expect(await handleDispatchLaunchIpcAction(actionInput({ target, managedEnabled, action: 'start', body })))
      .toMatchObject({ status: 200, payload: { operation: { state: 'awaiting_proof', effectiveOverride: null } } });
  });

  it('keeps new managed prepare closed when policy is disabled', async () => {
    const { target, operationStore, worker } = setup();
    const result = await handleDispatchLaunchIpcAction(actionInput({
      target, managedEnabled: false, action: 'prepare', body: request(),
    }));
    expect(result).toMatchObject({ status: 403, payload: { ok: false, errorCode: 'POLICY_DENIED' } });
    expect(operationStore.get(DISPATCH_ID)).toBeUndefined();
    expect(worker).not.toHaveBeenCalled();
  });

  it('settles, queries, and cancels an existing launch after policy is disabled', async () => {
    const { target, operationStore, worker, cancelSession } = setup();
    let managedEnabled = true;
    let loseStartResponse = true;
    const invoke = async (input: Parameters<typeof requestDispatchLaunchIpc>[0]) => {
      const result = await handleDispatchLaunchIpcAction(actionInput({
        target, managedEnabled, action: input.action, body: input.body,
      }));
      if (input.action === 'start' && loseStartResponse) {
        loseStartResponse = false;
        return {
          ok: false,
          status: 500,
          bodyRaw: JSON.stringify({ ok: false, errorCode: 'INTERNAL_ERROR', message: 'lost response' }),
        };
      }
      return { ok: true, status: result.status, bodyRaw: JSON.stringify(result.payload) };
    };
    const sourceStore = createDispatchLaunchOperationStore({
      dataDir: mkdtempSync(join(tmpdir(), 'dispatch-ipc-action-source-')), ownerLarkAppId: 'cli_source',
    });
    const source = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source',
      store: sourceStore,
      targetDaemon: {
        larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43),
        dispatchLaunchIpcProtocol: 'v1', dispatchLaunchTopicStartProtocol: 'v1',
      },
      now: () => new Date('2026-09-03T10:00:00.000Z'),
      request: invoke,
    });

    expect(await source.prepare(request())).toMatchObject({ ok: true });
    expect(await source.start(DISPATCH_ID)).toMatchObject({ ok: false, errorCode: 'INTERNAL_ERROR' });
    expect(sourceStore.get(DISPATCH_ID)).toMatchObject({ state: 'starting' });
    expect(operationStore.get(DISPATCH_ID)).toMatchObject({ state: 'awaiting_proof' });
    expect(worker).toHaveBeenCalledTimes(1);

    managedEnabled = false;
    await expect(source.start(DISPATCH_ID)).resolves.toMatchObject({
      ok: true, operation: { state: 'awaiting_proof' },
    });
    expect(sourceStore.get(DISPATCH_ID)).toMatchObject({ state: 'awaiting_proof' });
    await expect(source.query(DISPATCH_ID)).resolves.toMatchObject({
      ok: true, operation: { state: 'awaiting_proof' },
    });

    const cancelled = await handleDispatchLaunchIpcAction(actionInput({
      target, managedEnabled, action: 'cancel',
      body: { schemaVersion: 1, protocol: 'v1', dispatchId: DISPATCH_ID },
    }));
    expect(cancelled).toMatchObject({
      status: 200, payload: { ok: true, operation: { state: 'cancelled' } },
    });
    expect(cancelSession).toHaveBeenCalledWith(DISPATCH_ID, 'target-session');
    expect(operationStore.get(DISPATCH_ID)).toMatchObject({ state: 'cancelled' });
    expect(sourceStore.get(DISPATCH_ID)).toMatchObject({ state: 'awaiting_proof' });
    expect(worker).toHaveBeenCalledTimes(1);
  });

  it('reconciles a lost prepare after target recovery without reopening policy', async () => {
    const { target, operationStore, worker } = setup();
    let managedEnabled = true;
    let losePrepareResponse = true;
    const invoke = async (input: Parameters<typeof requestDispatchLaunchIpc>[0]) => {
      const result = await handleDispatchLaunchIpcAction(actionInput({
        target, managedEnabled, action: input.action, body: input.body,
      }));
      if (input.action === 'prepare' && losePrepareResponse) {
        losePrepareResponse = false;
        return {
          ok: false,
          status: 500,
          bodyRaw: JSON.stringify({ ok: false, errorCode: 'INTERNAL_ERROR', message: 'lost response' }),
        };
      }
      return { ok: true, status: result.status, bodyRaw: JSON.stringify(result.payload) };
    };
    const sourceStore = createDispatchLaunchOperationStore({
      dataDir: mkdtempSync(join(tmpdir(), 'dispatch-lost-prepare-source-')), ownerLarkAppId: 'cli_source',
    });
    const source = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store: sourceStore,
      targetDaemon: {
        larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43),
        dispatchLaunchIpcProtocol: 'v1', dispatchLaunchTopicStartProtocol: 'v1',
      },
      now: () => new Date('2026-09-03T10:00:00.000Z'), request: invoke,
    });

    expect(await source.prepare(request())).toMatchObject({ ok: false, errorCode: 'INTERNAL_ERROR' });
    expect(sourceStore.get(DISPATCH_ID)).toMatchObject({ state: 'preparing' });
    expect(operationStore.get(DISPATCH_ID)).toMatchObject({ state: 'prepared' });

    await target.recover();
    expect(operationStore.get(DISPATCH_ID)).toMatchObject({ state: 'awaiting_proof' });
    expect(worker).toHaveBeenCalledTimes(1);

    managedEnabled = false;
    await expect(source.prepare(request())).resolves.toMatchObject({
      ok: true, operation: { state: 'awaiting_proof' },
    });
    expect(sourceStore.get(DISPATCH_ID)).toMatchObject({ state: 'awaiting_proof' });
    expect(operationStore.get(DISPATCH_ID)).toMatchObject({ state: 'awaiting_proof' });
    expect(worker).toHaveBeenCalledTimes(1);
  });

  it('settles an uncertain post-fork checkpoint loss as delivery unknown', async () => {
    let managedEnabled = true;
    const { target, operationStore, worker } = setup(() => {
      if (!managedEnabled) throw new Error('dispatch launch policy is unavailable');
      return identity;
    });
    const transition = operationStore.transition.bind(operationStore);
    let loseGenerationCheckpoint = true;
    vi.spyOn(operationStore, 'transition').mockImplementation(input => {
      if (loseGenerationCheckpoint && input.next.state === 'starting' && 'workerGeneration' in input.next) {
        loseGenerationCheckpoint = false;
        throw new Error('crash after fork before generation checkpoint');
      }
      return transition(input);
    });
    const invoke = async (input: Parameters<typeof requestDispatchLaunchIpc>[0]) => {
      try {
        const result = await handleDispatchLaunchIpcAction(actionInput({
          target, managedEnabled, action: input.action, body: input.body,
        }));
        return { ok: true, status: result.status, bodyRaw: JSON.stringify(result.payload) };
      } catch {
        return {
          ok: false,
          status: 500,
          bodyRaw: JSON.stringify({ ok: false, errorCode: 'INTERNAL_ERROR', message: 'lost response' }),
        };
      }
    };
    const sourceStore = createDispatchLaunchOperationStore({
      dataDir: mkdtempSync(join(tmpdir(), 'dispatch-checkpoint-source-')), ownerLarkAppId: 'cli_source',
    });
    const source = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store: sourceStore,
      targetDaemon: {
        larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43),
        dispatchLaunchIpcProtocol: 'v1', dispatchLaunchTopicStartProtocol: 'v1',
      },
      now: () => new Date('2026-09-03T10:00:00.000Z'), request: invoke,
    });

    expect(await source.prepare(request())).toMatchObject({ ok: true });
    expect(await source.start(DISPATCH_ID)).toMatchObject({ ok: false, errorCode: 'INTERNAL_ERROR' });
    expect(sourceStore.get(DISPATCH_ID)).toMatchObject({ state: 'starting' });
    expect(operationStore.get(DISPATCH_ID)).toMatchObject({ state: 'starting' });
    expect(worker).toHaveBeenCalledTimes(1);

    managedEnabled = false;
    await expect(source.start(DISPATCH_ID)).resolves.toMatchObject({
      ok: true, operation: { state: 'delivery_unknown', errorCode: 'DELIVERY_UNKNOWN' },
    });
    expect(sourceStore.get(DISPATCH_ID)).toMatchObject({
      state: 'delivery_unknown', errorCode: 'DELIVERY_UNKNOWN',
    });
    expect(operationStore.get(DISPATCH_ID)).toMatchObject({
      state: 'delivery_unknown', errorCode: 'DELIVERY_UNKNOWN',
    });
    expect(worker).toHaveBeenCalledTimes(1);
  });

  it('requires verified source proof for new-topic workingDir overrides even when managed policy is disabled', async () => {
    const { target, worker } = setup();
    const repoReq: DispatchLaunchPrepareRequestV1 = {
      ...request(),
      kickoff: canonicalizeDispatchLaunchKickoff({
        title: 'Repo Task', brief: 'Do work', sourceDisplay: 'Source',
        targetLarkAppId: 'cli_target', workingDir: '/workspace/custom',
      }),
      requestedOverride: null,
    };
    const withoutProof = await handleDispatchLaunchIpcAction({
      ...actionInput({ target, managedEnabled: false, action: 'prepare', body: repoReq }),
      verifiedSourceLarkAppId: undefined,
    });
    expect(withoutProof).toMatchObject({ status: 403, payload: { ok: false, errorCode: 'UNAUTHORIZED_SOURCE' } });
    expect(worker).not.toHaveBeenCalled();
  });
});
