import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  DISPATCH_LAUNCH_OPERATION_SCHEMA_VERSION, DISPATCH_LAUNCH_SCHEMA_VERSION,
  canonicalizeDispatchLaunchKickoff, dispatchLaunchPolicyDigest, type DispatchLaunchIdentityV1,
  type DispatchLaunchPrepareRequestV1,
} from '../src/core/dispatch-launch-contract.js';
import { createDispatchLaunchOperationStore } from '../src/core/dispatch-launch-operation-store.js';
import { createDispatchLaunchSourceCoordinator } from '../src/core/dispatch-launch-source.js';

const dispatchId = `dl_${'2'.repeat(32)}`;
const policy = { schemaVersion: 1 as const, enabled: true, allowedSourceAppIds: ['cli_source'], allowedModels: ['gpt'], allowedReasoningEfforts: ['high' as const] };
const identity: DispatchLaunchIdentityV1 = {
  cliId: 'codex', cliRuntimeDigest: `sha256:${'a'.repeat(64)}`, executable: 'codex', backendType: 'tmux',
  codexRpcInput: false, existingAppServer: false, botConfigDigest: `sha256:${'b'.repeat(64)}`,
  policyDigest: dispatchLaunchPolicyDigest(policy),
};
const prepareRequest: DispatchLaunchPrepareRequestV1 = {
  schemaVersion: DISPATCH_LAUNCH_SCHEMA_VERSION, protocol: 'v1', dispatchId,
  source: { larkAppId: 'cli_source', sessionId: 'source-session', turnId: 'source-turn' },
  targetLarkAppId: 'cli_target', chatId: 'oc_chat',
  kickoff: canonicalizeDispatchLaunchKickoff({ title: 'Task', brief: 'Brief', sourceDisplay: 'Source', targetLarkAppId: 'cli_target' }),
  requestedOverride: { model: 'gpt', reasoningEffort: 'high' }, expiresAt: '2026-09-03T11:00:00.000Z',
};

describe('dispatch launch source coordinator', () => {
  it('requires the direct capability before creating an operation', async () => {
    const store = createDispatchLaunchOperationStore({
      dataDir: mkdtempSync(join(tmpdir(), 'dispatch-source-')), ownerLarkAppId: 'cli_source',
    });
    const request = vi.fn();
    const coordinator = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store, targetDaemon: { larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43), dispatchLaunchIpcProtocol: 'v1' },
      now: () => new Date('2026-09-03T10:00:00.000Z'), request,
    });
    await expect(coordinator.prepare({ ...prepareRequest, directProtocol: 'v1' })).rejects.toThrow('upgrade');
    expect(store.get(dispatchId)).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });

  it('retries lost prepare, reserve and start replies without losing the reserved root', async () => {
    const store = createDispatchLaunchOperationStore({
      dataDir: mkdtempSync(join(tmpdir(), 'dispatch-source-')), ownerLarkAppId: 'cli_source',
    });
    const lost = new Set(['prepare', 'reserve-root', 'start']);
    const req = { ...prepareRequest, directProtocol: 'v1' as const };
    const coordinator = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store,
      targetDaemon: { larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43), dispatchDirectOrchestrationProtocol: 'v1' },
      sourceCredential: { larkAppId: 'cli_source', secret: 'test-source-secret' },
      now: () => new Date('2026-09-03T10:00:00.000Z'),
      request: async ({ action }) => {
        if (action && lost.delete(action)) throw new Error('lost response');
        const base = { ...store.get(dispatchId), owner: 'target', effectiveOverride: req.requestedOverride, launchIdentity: identity };
        if (!action) return { ok: true, status: 200, bodyRaw: JSON.stringify({ ok: true,
          operation: { ...base, state: 'cancelled', errorCode: 'CANCELLED' } }) };
        const operation = action === 'prepare' ? { ...base, state: 'prepared' }
          : action === 'reserve-root' ? { ...base, state: 'root_reserved', rootMessageId: 'om_child' }
            : { ...base, state: 'awaiting_proof', targetSessionId: 'child-session', kickoffTurnId: 'om_child', workerGeneration: 1 };
        return { ok: true, status: 200, bodyRaw: JSON.stringify({ ok: true, operation }) };
      },
    });
    await expect(coordinator.prepare(req)).rejects.toThrow('lost response');
    expect(await coordinator.prepare(req)).toMatchObject({ operation: { state: 'prepared' } });
    expect(await coordinator.start(dispatchId)).toMatchObject({ ok: false, errorCode: 'OPERATION_CONFLICT' });
    await expect(coordinator.reserveRoot(dispatchId)).rejects.toThrow('lost response');
    expect(await coordinator.reserveRoot(dispatchId)).toMatchObject({ operation: { state: 'root_reserved', rootMessageId: 'om_child' } });
    await expect(coordinator.start(dispatchId)).rejects.toThrow('lost response');
    expect(await coordinator.start(dispatchId)).toMatchObject({ operation: { state: 'awaiting_proof', rootMessageId: 'om_child' } });
    // The target can close an already launched session before the source retries its receipt.
    expect(await coordinator.prepare(req)).toMatchObject({ operation: { owner: 'source', state: 'cancelled' } });
    expect(store.get(dispatchId)).toMatchObject({ state: 'cancelled', rootMessageId: 'om_child' });
  });

  it('persists source-owned prepare/start observations and recovers through query-safe calls', async () => {
    const store = createDispatchLaunchOperationStore({
      dataDir: mkdtempSync(join(tmpdir(), 'dispatch-source-')), ownerLarkAppId: 'cli_source',
    });
    const request = vi.fn(async (input: any) => {
      const source = store.get(dispatchId)!;
      const operation = input.action === 'prepare'
        ? { ...source, owner: 'target' as const, state: 'prepared' as const, effectiveOverride: { model: 'gpt', reasoningEffort: 'high' as const }, launchIdentity: identity }
        : { ...source, owner: 'target' as const, state: 'awaiting_proof' as const, effectiveOverride: { model: 'gpt', reasoningEffort: 'high' as const }, launchIdentity: identity, rootMessageId: 'om_root', targetSessionId: 'target-session', kickoffTurnId: 'source-turn', workerGeneration: 1 };
      return { ok: true, status: 200, bodyRaw: JSON.stringify({ ok: true, operation: { ...operation, schemaVersion: DISPATCH_LAUNCH_OPERATION_SCHEMA_VERSION } }) };
    });
    const coordinator = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store, targetDaemon: { larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43), dispatchLaunchIpcProtocol: 'v1' },
      now: () => new Date('2026-09-03T10:00:00.000Z'), request,
    });
    expect(await coordinator.prepare(prepareRequest)).toMatchObject({ ok: true, operation: { owner: 'source', state: 'prepared' } });
    expect(await coordinator.start(dispatchId)).toMatchObject({ ok: true, operation: { owner: 'source', state: 'awaiting_proof' } });
    expect(store.get(dispatchId)).toMatchObject({ state: 'awaiting_proof', rootMessageId: 'om_root' });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('keeps preparing durable when transport fails so recovery can retry', async () => {
    const store = createDispatchLaunchOperationStore({
      dataDir: mkdtempSync(join(tmpdir(), 'dispatch-source-')), ownerLarkAppId: 'cli_source',
    });
    const coordinator = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store, targetDaemon: { larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43), dispatchLaunchIpcProtocol: 'v1' },
      now: () => new Date('2026-09-03T10:00:00.000Z'), request: async () => { throw new Error('connection lost'); },
    });
    await expect(coordinator.prepare(prepareRequest)).rejects.toThrow('connection lost');
    expect(store.get(dispatchId)?.state).toBe('preparing');
  });

  it('rejects requests that do not belong to the source daemon or target descriptor', async () => {
    const store = createDispatchLaunchOperationStore({
      dataDir: mkdtempSync(join(tmpdir(), 'dispatch-source-')), ownerLarkAppId: 'cli_source',
    });
    const request = vi.fn();
    const coordinator = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store,
      targetDaemon: { larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43), dispatchLaunchIpcProtocol: 'v1' },
      now: () => new Date('2026-09-03T10:00:00.000Z'), request,
    });
    expect(() => coordinator.create({
      ...prepareRequest, source: { ...prepareRequest.source, larkAppId: 'cli_other' },
    })).toThrow('source app id mismatch');
    await expect(coordinator.prepare({
      ...prepareRequest, targetLarkAppId: 'cli_other',
    })).rejects.toThrow('target descriptor mismatch');
    expect(request).not.toHaveBeenCalled();
  });

  it('accepts a legacy target failure without a message field and persists the refusal', async () => {
    const store = createDispatchLaunchOperationStore({
      dataDir: mkdtempSync(join(tmpdir(), 'dispatch-source-')), ownerLarkAppId: 'cli_source',
    });
    const coordinator = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store,
      targetDaemon: { larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43), dispatchLaunchIpcProtocol: 'v1' },
      now: () => new Date('2026-09-03T10:00:00.000Z'),
      request: async () => ({
        ok: true, status: 400, bodyRaw: JSON.stringify({ ok: false, errorCode: 'BAD_REQUEST' }),
      }),
    });
    expect(await coordinator.prepare(prepareRequest)).toMatchObject({
      ok: false, errorCode: 'BAD_REQUEST', message: 'BAD_REQUEST',
    });
    expect(store.get(dispatchId)).toMatchObject({ state: 'failed', errorCode: 'BAD_REQUEST' });
  });

  it.each(['prepare', 'start'] as const)('keeps %s recoverable when the target returns an uncertain INTERNAL_ERROR', async mode => {
    const store = createDispatchLaunchOperationStore({
      dataDir: mkdtempSync(join(tmpdir(), 'dispatch-source-')), ownerLarkAppId: 'cli_source',
    });
    const coordinator = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store,
      targetDaemon: { larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43), dispatchLaunchIpcProtocol: 'v1' },
      now: () => new Date('2026-09-03T10:00:00.000Z'),
      request: async input => {
        if (mode === 'start' && input.action === 'prepare') {
          const source = store.get(dispatchId)!;
          return { ok: true, status: 200, bodyRaw: JSON.stringify({
            ok: true,
            operation: {
              ...source, owner: 'target', state: 'prepared',
              effectiveOverride: { model: 'gpt', reasoningEffort: 'high' }, launchIdentity: identity,
            },
          }) };
        }
        return { ok: false, status: 500, bodyRaw: JSON.stringify({ ok: false, errorCode: 'INTERNAL_ERROR' }) };
      },
    });
    if (mode === 'prepare') {
      expect(await coordinator.prepare(prepareRequest)).toMatchObject({ ok: false, errorCode: 'INTERNAL_ERROR' });
    } else {
      expect((await coordinator.prepare(prepareRequest)).ok).toBe(true);
      expect(await coordinator.start(dispatchId)).toMatchObject({ ok: false, errorCode: 'INTERNAL_ERROR' });
    }
    expect(store.get(dispatchId)?.state).toBe(mode === 'prepare' ? 'preparing' : 'starting');
  });

  it('refuses topic start before transport when the target does not advertise the capability', async () => {
    const store = createDispatchLaunchOperationStore({
      dataDir: mkdtempSync(join(tmpdir(), 'dispatch-source-')), ownerLarkAppId: 'cli_source',
    });
    const request = vi.fn();
    const coordinator = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store,
      targetDaemon: { larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43), dispatchLaunchIpcProtocol: 'v1' },
      now: () => new Date('2026-09-03T10:00:00.000Z'), request,
    });
    const topicRequest: DispatchLaunchPrepareRequestV1 = {
      ...prepareRequest,
      kickoff: canonicalizeDispatchLaunchKickoff({
        title: 'Task', brief: 'Brief', sourceDisplay: 'Source', targetLarkAppId: 'cli_target',
        topicStart: { rootMessageId: 'om_existing', workingDir: '/workspace/project' },
      }),
    };
    await expect(coordinator.prepare(topicRequest)).rejects.toThrow('does not advertise topic-start IPC v1');
    expect(request).not.toHaveBeenCalled();
    expect(store.get(dispatchId)).toBeUndefined();

    const capableCoordinator = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store,
      targetDaemon: {
        larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43),
        dispatchLaunchIpcProtocol: 'v1', dispatchLaunchTopicStartProtocol: 'v1',
      },
      now: () => new Date('2026-09-03T10:00:00.000Z'), request,
    });
    await expect(capableCoordinator.prepare(topicRequest)).rejects.toThrow('requires the source app credential');
    expect(request).not.toHaveBeenCalled();
    expect(store.get(dispatchId)).toBeUndefined();
  });

  it('rechecks topic capability before persisted start and query transport', async () => {
    const store = createDispatchLaunchOperationStore({
      dataDir: mkdtempSync(join(tmpdir(), 'dispatch-source-')), ownerLarkAppId: 'cli_source',
    });
    const targetDaemon = {
      larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43),
      dispatchLaunchIpcProtocol: 'v1' as const, dispatchLaunchTopicStartProtocol: 'v1' as const,
    };
    const request = vi.fn(async (input: any) => {
      const source = store.get(dispatchId)!;
      return { ok: true, status: 200, bodyRaw: JSON.stringify({
        ok: true,
        operation: {
          ...source, owner: 'target', state: 'prepared', sourceProofVerified: true,
          effectiveOverride: { model: 'gpt', reasoningEffort: 'high' }, launchIdentity: identity,
        },
      }) };
    });
    const coordinator = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store, targetDaemon,
      sourceCredential: { larkAppId: 'cli_source', secret: 'source-app-secret' },
      now: () => new Date('2026-09-03T10:00:00.000Z'), request,
    });
    const topicRequest: DispatchLaunchPrepareRequestV1 = {
      ...prepareRequest,
      kickoff: canonicalizeDispatchLaunchKickoff({
        title: 'Task', brief: 'Brief', sourceDisplay: 'Source', targetLarkAppId: 'cli_target',
        topicStart: { rootMessageId: 'om_existing', workingDir: '/workspace/project' },
      }),
    };
    expect((await coordinator.prepare(topicRequest)).ok).toBe(true);
    delete (targetDaemon as { dispatchLaunchTopicStartProtocol?: 'v1' }).dispatchLaunchTopicStartProtocol;
    await expect(coordinator.start(dispatchId)).rejects.toThrow('does not advertise topic-start IPC v1');
    await expect(coordinator.query(dispatchId)).rejects.toThrow('does not advertise topic-start IPC v1');
    expect(request).toHaveBeenCalledTimes(1);
    expect(store.get(dispatchId)?.state).toBe('prepared');
  });

  it('rejects a query response whose target-owned identity does not match the source record', async () => {
    const store = createDispatchLaunchOperationStore({
      dataDir: mkdtempSync(join(tmpdir(), 'dispatch-source-')), ownerLarkAppId: 'cli_source',
    });
    const coordinator = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store,
      targetDaemon: { larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43), dispatchLaunchIpcProtocol: 'v1' },
      now: () => new Date('2026-09-03T10:00:00.000Z'),
      request: async () => ({
        ok: true, status: 200, bodyRaw: JSON.stringify({
          ok: true, operation: { ...store.get(dispatchId), owner: 'target', chatId: 'oc_other' },
        }),
      }),
    });
    coordinator.create(prepareRequest);
    await expect(coordinator.query(dispatchId)).rejects.toThrow('target operation identity mismatch');
  });

  it('requires source app credential for new-topic workingDir overrides and allows target-defaults via dispatchTopicDefaultsProtocol', async () => {
    const store = createDispatchLaunchOperationStore({
      dataDir: mkdtempSync(join(tmpdir(), 'dispatch-source-repo-')), ownerLarkAppId: 'cli_source',
    });
    const repoRequest: DispatchLaunchPrepareRequestV1 = {
      ...prepareRequest,
      dispatchId: `dl_${'6'.repeat(32)}`,
      kickoff: canonicalizeDispatchLaunchKickoff({
        title: 'Task', brief: 'Brief', sourceDisplay: 'Source', targetLarkAppId: 'cli_target',
        workingDir: '/workspace/custom-repo',
      }),
      requestedOverride: null,
    };
    const withoutCred = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store,
      targetDaemon: { larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43), dispatchTopicDefaultsProtocol: 'v1' },
      now: () => new Date('2026-09-03T10:00:00.000Z'),
      request: async () => ({ ok: true, status: 200, bodyRaw: '{}' }),
    });
    expect(() => withoutCred.create(repoRequest)).toThrow('requires the source app credential');

    const withCred = createDispatchLaunchSourceCoordinator({
      sourceLarkAppId: 'cli_source', store,
      sourceCredential: { larkAppId: 'cli_source', secret: 'source-secret' },
      targetDaemon: { larkAppId: 'cli_target', ipcPort: 9000, bootInstanceId: 'A'.repeat(43), dispatchTopicDefaultsProtocol: 'v1' },
      now: () => new Date('2026-09-03T10:00:00.000Z'),
      request: async () => ({ ok: true, status: 200, bodyRaw: '{}' }),
    });
    expect(withCred.create(repoRequest)).toMatchObject({
      state: 'created',
      requestedOverride: null,
      kickoff: { payload: { workingDir: '/workspace/custom-repo' } },
    });
  });
});
