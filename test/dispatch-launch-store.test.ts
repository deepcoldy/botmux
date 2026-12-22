import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  DISPATCH_LAUNCH_ADMISSION_SCHEMA_VERSION,
  DISPATCH_LAUNCH_OPERATION_SCHEMA_VERSION,
  canonicalizeDispatchLaunchKickoff,
  type DispatchLaunchAdmissionReceiptV1,
  type DispatchLaunchOperationV1,
} from '../src/core/dispatch-launch-contract.js';
import {
  DispatchLaunchAdmissionConflictError,
  createDispatchLaunchAdmissionStore,
} from '../src/core/dispatch-launch-admission-store.js';
import {
  DispatchLaunchOperationConflictError,
  createDispatchLaunchOperationStore,
} from '../src/core/dispatch-launch-operation-store.js';

const NOW = '2026-09-03T10:00:00.000Z';
const LATER = '2026-09-03T10:05:00.000Z';
const SHA = `sha256:${'a'.repeat(64)}`;
const DISPATCH_ID = `dl_${'b'.repeat(32)}`;

function operation(state: DispatchLaunchOperationV1['state'] = 'created'): DispatchLaunchOperationV1 {
  const base = {
    schemaVersion: DISPATCH_LAUNCH_OPERATION_SCHEMA_VERSION,
    dispatchId: DISPATCH_ID,
    owner: 'source' as const,
    sourceLarkAppId: 'cli_source',
    sourceSessionId: 'source-session',
    sourceTurnId: 'source-turn',
    targetLarkAppId: 'cli_target',
    chatId: 'oc_chat',
    kickoff: canonicalizeDispatchLaunchKickoff({
      title: 'Task', brief: 'Do it', sourceDisplay: 'Source', targetLarkAppId: 'cli_target',
    }),
    requestedOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' as const },
    createdAt: NOW, updatedAt: NOW, expiresAt: LATER,
  };
  if (state === 'created' || state === 'preparing') return { ...base, state };
  const admitted = {
    ...base, state,
    effectiveOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' as const },
    launchIdentity: {
      cliId: 'codex' as const, cliRuntimeDigest: SHA, executable: 'codex',
      backendType: 'tmux' as const, codexRpcInput: false as const, existingAppServer: false as const,
      botConfigDigest: SHA, policyDigest: SHA,
    },
  };
  if (state === 'prepared' || state === 'starting') return admitted;
  if (state === 'awaiting_proof') {
    return {
      ...admitted,
      state,
      rootMessageId: 'om_root',
      targetSessionId: 'target-session',
      kickoffTurnId: 'source-turn',
      workerGeneration: 1,
    };
  }
  if (state === 'failed') return { ...admitted, state, errorCode: 'INTERNAL_ERROR' };
  throw new Error(`unsupported test state ${state}`);
}

function topicOperation(state: 'preparing' | 'prepared' = 'preparing'): DispatchLaunchOperationV1 {
  const base = operation(state);
  return {
    ...base,
    dispatchId: `dl_${'c'.repeat(32)}`,
    kickoff: canonicalizeDispatchLaunchKickoff({
      title: 'Topic task', brief: 'Do it here', sourceDisplay: 'Source', targetLarkAppId: 'cli_target',
      topicStart: { rootMessageId: 'om_existing', workingDir: '/workspace/project' },
    }),
  };
}

function receipt(): DispatchLaunchAdmissionReceiptV1 {
  return {
    schemaVersion: DISPATCH_LAUNCH_ADMISSION_SCHEMA_VERSION,
    dispatchId: DISPATCH_ID, state: 'authorized', sourceLarkAppId: 'cli_source',
    sourceSessionId: 'source-session', sourceTurnId: 'source-turn', callerUnionId: 'on_caller',
    sourceOpenId: 'ou_source', chatType: 'group', talkReason: 'chatGrant',
    chatId: 'oc_chat', targetLarkAppId: 'cli_target', policyDigest: SHA,
    effectiveOverride: { model: 'gpt-5.6-sol', reasoningEffort: 'high' },
    launchIdentity: operation('prepared').launchIdentity,
    talkAuthorizationReceiptId: 'talk-receipt', quotaReceiptId: 'quota-receipt',
    workingDir: '/repo', capacityReservationId: 'capacity-receipt', createdAt: NOW,
  };
}

describe('dispatch launch operation store', () => {
  it('creates idempotently, persists CAS transitions, and separates pre-launch from launched operations', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-operation-'));
    const store = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_source' });
    expect(store.create(operation())).toMatchObject({ created: true });
    expect(store.create(operation())).toMatchObject({ created: false });
    const preparing = { ...operation(), state: 'preparing' as const, updatedAt: '2026-09-03T10:00:01.000Z' };
    store.transition({ dispatchId: DISPATCH_ID, expectedState: 'created', next: preparing });
    expect(store.listRecoverable()).toEqual([preparing]);
    const prepared = { ...operation('prepared'), updatedAt: '2026-09-03T10:00:02.000Z' };
    store.transition({ dispatchId: DISPATCH_ID, expectedState: 'preparing', next: prepared });
    const starting = { ...operation('starting'), updatedAt: '2026-09-03T10:00:03.000Z' };
    store.transition({ dispatchId: DISPATCH_ID, expectedState: 'prepared', next: starting });
    const awaiting = { ...operation('awaiting_proof'), updatedAt: '2026-09-03T10:00:04.000Z' };
    store.transition({ dispatchId: DISPATCH_ID, expectedState: 'starting', next: awaiting });
    expect(store.listRecoverable()).toEqual([]);
    expect(store.listAwaitingProof()).toEqual([awaiting]);
    const failed = {
      ...awaiting,
      state: 'failed' as const, errorCode: 'INTERNAL_ERROR' as const,
      updatedAt: '2026-09-03T10:00:05.000Z',
    };
    store.transition({ dispatchId: DISPATCH_ID, expectedState: 'awaiting_proof', next: failed });
    expect(store.listRecoverable()).toEqual([]);
  });

  it('isolates topic-start records from the legacy recovery directory without hiding them from the new store', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-operation-'));
    const store = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_source' });
    const ordinary = operation('preparing');
    const topic = topicOperation('preparing');
    store.create(ordinary);
    expect(store.create(topic)).toMatchObject({ created: true });
    expect(store.create(topic)).toMatchObject({ created: false });

    const prepared = { ...topicOperation('prepared'), updatedAt: '2026-09-03T10:00:01.000Z' };
    store.transition({ dispatchId: topic.dispatchId, expectedState: 'preparing', next: prepared });
    expect(store.get(topic.dispatchId)).toEqual(prepared);
    expect(store.listRecoverable()).toEqual([ordinary, prepared]);

    const ownerHash = createHash('sha256').update('cli_source').digest('hex');
    const legacyDir = join(dataDir, 'dispatch-launch', 'operations', ownerHash);
    const topicDir = join(dataDir, 'dispatch-launch', 'operations-v2', ownerHash);
    // A pre-topicStart daemon scans this directory only; it sees the ordinary
    // record and never tries to parse the new payload during rollback.
    expect(readdirSync(legacyDir).filter(name => name.endsWith('.json'))).toEqual([`${ordinary.dispatchId}.json`]);
    expect(readdirSync(topicDir).filter(name => name.endsWith('.json'))).toEqual([`${topic.dispatchId}.json`]);

    writeFileSync(join(legacyDir, `${topic.dispatchId}.json`), `${JSON.stringify(topic)}\n`);
    expect(() => store.get(topic.dispatchId)).toThrow(DispatchLaunchOperationConflictError);
    expect(store.listRecoverable()).toEqual([ordinary]);
    expect(store.listRecoveryConflicts()).toEqual([{
      dispatchId: topic.dispatchId,
      error: expect.any(DispatchLaunchOperationConflictError),
    }]);
  });

  it('stores target proof only in operations-v2 and never adds or removes it in-place', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-operation-'));
    const store = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_source' });
    store.create({ ...operation('preparing'), sourceProofVerified: true });
    const prepared = {
      ...operation('prepared'), sourceProofVerified: true as const, updatedAt: '2026-09-03T10:00:01.000Z',
    };
    store.transition({ dispatchId: DISPATCH_ID, expectedState: 'preparing', next: prepared });
    expect(store.get(DISPATCH_ID)).toMatchObject({ sourceProofVerified: true });
    const ownerHash = createHash('sha256').update('cli_source').digest('hex');
    expect(readdirSync(join(dataDir, 'dispatch-launch', 'operations-v2', ownerHash)))
      .toContain(`${DISPATCH_ID}.json`);
    expect(readdirSync(join(dataDir, 'dispatch-launch', 'operations', ownerHash)))
      .not.toContain(`${DISPATCH_ID}.json`);
    expect(() => store.transition({
      dispatchId: DISPATCH_ID, expectedState: 'prepared',
      next: { ...operation('starting'), updatedAt: '2026-09-03T10:00:02.000Z' },
    })).toThrow('transition removed verified source proof');

    const legacyId = `dl_${'d'.repeat(32)}`;
    store.create({ ...operation('preparing'), dispatchId: legacyId });
    expect(() => store.transition({
      dispatchId: legacyId, expectedState: 'preparing',
      next: {
        ...operation('prepared'), dispatchId: legacyId,
        sourceProofVerified: true, updatedAt: '2026-09-03T10:00:02.000Z',
      },
    })).toThrow('cannot add source proof to a legacy operation record');
  });

  it('rejects owner, identity, illegal transition, stale state, and post-prepare tuple changes', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-operation-'));
    const store = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_source' });
    expect(() => store.create({ ...operation(), sourceLarkAppId: 'cli_other' }))
      .toThrow(DispatchLaunchOperationConflictError);
    store.create(operation());
    expect(() => store.create({ ...operation(), chatId: 'oc_other' }))
      .toThrow(DispatchLaunchOperationConflictError);
    expect(() => store.transition({ dispatchId: DISPATCH_ID, expectedState: 'prepared', next: operation('preparing') }))
      .toThrow(DispatchLaunchOperationConflictError);

    const preparing = { ...operation(), state: 'preparing' as const, updatedAt: '2026-09-03T10:00:01.000Z' };
    store.transition({ dispatchId: DISPATCH_ID, expectedState: 'created', next: preparing });
    const prepared = { ...operation('prepared'), updatedAt: '2026-09-03T10:00:02.000Z' };
    store.transition({ dispatchId: DISPATCH_ID, expectedState: 'preparing', next: prepared });
    const changed = {
      ...operation('starting'),
      launchIdentity: {
        ...operation('starting').launchIdentity,
        executable: '/other/codex',
      },
      updatedAt: '2026-09-03T10:00:03.000Z',
    };
    expect(() => store.transition({ dispatchId: DISPATCH_ID, expectedState: 'prepared', next: changed }))
      .toThrow(/prepared launch identity/);
  });

  it('fails closed when a persisted record is corrupt', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-operation-'));
    const store = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_source' });
    store.create(operation());
    const ownerDir = join(
      dataDir, 'dispatch-launch', 'operations',
      createHash('sha256').update('cli_source').digest('hex'),
    );
    writeFileSync(join(ownerDir, `${DISPATCH_ID}.json`), '{broken');
    expect(() => store.get(DISPATCH_ID)).toThrow();
  });
});

describe('dispatch launch admission store', () => {
  it('authorizes and settles exactly once while preserving immutable identity', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-admission-'));
    const store = createDispatchLaunchAdmissionStore({ dataDir, targetLarkAppId: 'cli_target' });
    expect(store.authorize(receipt())).toMatchObject({ created: true });
    expect(store.authorize(receipt())).toMatchObject({ created: false });
    expect(store.listAuthorized()).toHaveLength(1);
    const committed = store.commit(DISPATCH_ID, '2026-09-03T10:00:01.000Z');
    expect(committed).toMatchObject({ state: 'committed', committedAt: '2026-09-03T10:00:01.000Z' });
    expect(store.commit(DISPATCH_ID, '2026-09-03T10:00:02.000Z')).toEqual(committed);
    expect(store.listAuthorized()).toEqual([]);
    expect(() => store.release(DISPATCH_ID, '2026-09-03T10:00:03.000Z'))
      .toThrow(DispatchLaunchAdmissionConflictError);
  });

  it('rejects foreign targets and dispatch-id reuse with different admission data', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-admission-'));
    const store = createDispatchLaunchAdmissionStore({ dataDir, targetLarkAppId: 'cli_target' });
    expect(() => store.authorize({ ...receipt(), targetLarkAppId: 'cli_other' }))
      .toThrow(DispatchLaunchAdmissionConflictError);
    store.authorize(receipt());
    expect(() => store.authorize({ ...receipt(), workingDir: '/other' }))
      .toThrow(DispatchLaunchAdmissionConflictError);
  });
});
