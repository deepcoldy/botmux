import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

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
import * as fsDurability from '../src/utils/fs-durability.js';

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
  it('keeps direct operations in the sixth directory from the first create through reservation', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-operation-'));
    const store = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_source' });
    const make = (state: 'created' | 'preparing' | 'prepared') => {
      const op = operation(state);
      return { ...op, directProtocol: 'v1' as const, kickoff: canonicalizeDispatchLaunchKickoff({
        ...op.kickoff.payload, workingDir: '/repo',
      }) };
    };
    const created = make('created');
    const owner = createHash('sha256').update('cli_source').digest('hex');
    const directory = join(dataDir, 'dispatch-launch', 'operations-v2', owner);
    const onlyDirectRecord = () => {
      expect(readdirSync(directory)).toEqual(['direct-orchestration']);
      expect(readdirSync(join(directory, 'direct-orchestration'))).toEqual([`${DISPATCH_ID}.json`]);
      expect(readdirSync(join(dataDir, 'dispatch-launch', 'operations', owner))).toEqual([]);
    };
    store.create(created);
    onlyDirectRecord();
    expect(() => store.create({ ...created, directProtocol: undefined })).toThrow();
    store.transition({ dispatchId: DISPATCH_ID, expectedState: 'created', next: make('preparing') });
    store.transition({ dispatchId: DISPATCH_ID, expectedState: 'preparing', next: make('prepared') });
    expect(store.listRecoverable()).toEqual([make('prepared')]);
    onlyDirectRecord();
  });

  it('rejects reserved-root replacement or removal while allowing the same root to advance', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-operation-root-'));
    const store = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_source' });
    const preparing = { ...operation('preparing'), directProtocol: 'v1' as const };
    const prepared = { ...operation('prepared'), directProtocol: 'v1' as const,
      updatedAt: '2026-09-03T10:00:01.000Z' };
    const reserved: DispatchLaunchOperationV1 = { ...prepared, state: 'root_reserved', rootMessageId: 'om_reserved',
      updatedAt: '2026-09-03T10:00:02.000Z' };
    store.create(preparing);
    store.transition({ dispatchId: DISPATCH_ID, expectedState: 'preparing', next: prepared });
    store.transition({ dispatchId: DISPATCH_ID, expectedState: 'prepared', next: reserved });

    const { rootMessageId: _reservedRoot, ...withoutRoot } = reserved;
    for (const next of [
      { ...reserved, state: 'starting' as const, rootMessageId: 'om_replaced', updatedAt: '2026-09-03T10:00:03.000Z' },
      { ...withoutRoot, state: 'failed' as const, errorCode: 'POLICY_DENIED' as const,
        updatedAt: '2026-09-03T10:00:03.000Z' },
    ]) {
      expect(() => store.transition({ dispatchId: DISPATCH_ID, expectedState: 'root_reserved', next }))
        .toThrow('transition changed reserved root');
      expect(store.get(DISPATCH_ID)).toEqual(reserved);
    }

    const starting: DispatchLaunchOperationV1 = { ...reserved, state: 'starting', updatedAt: '2026-09-03T10:00:03.000Z' };
    store.transition({ dispatchId: DISPATCH_ID, expectedState: 'root_reserved', next: starting });
    expect(store.get(DISPATCH_ID)).toEqual(starting);
  });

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

  it('isolates workingDir and non-Codex override records into operations-v2/extended so legacy daemons recover without aborting', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-operation-ext-'));
    const store = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_target' });

    const mkTargetOp = (
      id: string,
      overrides: Partial<DispatchLaunchOperationV1> & {
        kickoff?: ReturnType<typeof canonicalizeDispatchLaunchKickoff>;
      } = {},
    ): DispatchLaunchOperationV1 => ({
      ...operation('preparing'),
      dispatchId: id,
      owner: 'target',
      ...overrides,
    } as DispatchLaunchOperationV1);

    const legacyCodex = mkTargetOp(`dl_${'1'.repeat(32)}`);
    const legacyTopicDefaults = {
      ...mkTargetOp(`dl_${'2'.repeat(32)}`, {
        kickoff: canonicalizeDispatchLaunchKickoff({
          title: 'Legacy topic default', brief: 'Keep in defaults', sourceDisplay: 'Source',
          targetLarkAppId: 'cli_target',
          topicStart: { rootMessageId: 'om_existing', workingDir: '/workspace/a' },
        }),
      }),
      requestedOverride: null,
      sourceProofVerified: true as const,
    };
    const newRepoDefaults = {
      ...mkTargetOp(`dl_${'3'.repeat(32)}`, {
        kickoff: canonicalizeDispatchLaunchKickoff({
          title: 'New topic repo default', brief: 'Use repo', sourceDisplay: 'Source',
          targetLarkAppId: 'cli_target',
          workingDir: '/workspace/new-repo',
        }),
      }),
      requestedOverride: null,
      sourceProofVerified: true as const,
    };
    const newRepoCodexModel = {
      ...mkTargetOp(`dl_${'4'.repeat(32)}`, {
        kickoff: canonicalizeDispatchLaunchKickoff({
          title: 'New topic repo + codex model', brief: 'Use repo and model', sourceDisplay: 'Source',
          targetLarkAppId: 'cli_target',
          workingDir: '/workspace/new-repo-codex',
        }),
      }),
      sourceProofVerified: true as const,
    };
    const agyOverrideId = `dl_${'5'.repeat(32)}`;
    const agyPreparing = {
      ...mkTargetOp(agyOverrideId, {
        requestedOverride: { model: 'gemini-4-neon-high' },
      }),
      sourceProofVerified: true as const,
    };
    const claudeOverrideId = `dl_${'6'.repeat(32)}`;
    const claudePreparing = mkTargetOp(claudeOverrideId, {
      requestedOverride: { model: 'claude-opus-5', reasoningEffort: 'high' },
    });

    store.create(legacyCodex);
    store.create(legacyTopicDefaults);
    store.create(newRepoDefaults);
    store.create(newRepoCodexModel);
    store.create(agyPreparing);
    store.create(claudePreparing);

    // Promote Antigravity and Claude overrides on preparing -> prepared when
    // launchIdentity becomes known (from operations-v2 and legacy operations).
    const agyPrepared: DispatchLaunchOperationV1 = {
      ...agyPreparing,
      state: 'prepared',
      effectiveOverride: { model: 'gemini-4-neon-high' },
      launchIdentity: {
        ...operation('prepared').launchIdentity,
        cliId: 'antigravity',
        executable: 'agy',
      },
      updatedAt: '2026-09-03T10:00:01.000Z',
    };
    const claudePrepared: DispatchLaunchOperationV1 = {
      ...claudePreparing,
      state: 'prepared',
      effectiveOverride: { model: 'claude-opus-5', reasoningEffort: 'high' },
      launchIdentity: {
        ...operation('prepared').launchIdentity,
        cliId: 'claude-code',
        executable: 'claude',
      },
      updatedAt: '2026-09-03T10:00:01.000Z',
    };
    store.transition({ dispatchId: agyOverrideId, expectedState: 'preparing', next: agyPrepared });
    store.transition({ dispatchId: claudeOverrideId, expectedState: 'preparing', next: claudePrepared });

    const ownerHash = createHash('sha256').update('cli_target').digest('hex');
    const legacyDir = join(dataDir, 'dispatch-launch', 'operations', ownerHash);
    const v2Dir = join(dataDir, 'dispatch-launch', 'operations-v2', ownerHash);
    const defaultsDir = join(v2Dir, 'target-defaults');
    const sharedDir = join(v2Dir, 'shared-runs');
    const extendedDir = join(v2Dir, 'extended');

    // Simulate a pre-extension (origin/master) daemon scanning only its 4 known
    // directories and validating every file against the old strict schema.
    const legacyReadableIds: string[] = [];
    for (const dir of [legacyDir, v2Dir, defaultsDir, sharedDir]) {
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir).sort()) {
        if (!name.endsWith('.json')) continue;
        const raw = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, any>;
        expect(raw.kickoff.payload.workingDir).toBeUndefined();
        if (raw.requestedOverride === null) {
          expect(raw.kickoff.payload.topicStart).toBeDefined();
        } else if (raw.launchIdentity) {
          expect(raw.launchIdentity.cliId).toBe('codex');
        }
        legacyReadableIds.push(raw.dispatchId);
      }
    }
    expect(legacyReadableIds.sort()).toEqual([legacyCodex.dispatchId, legacyTopicDefaults.dispatchId]);
    expect(readdirSync(extendedDir).filter(name => name.endsWith('.json')).sort()).toEqual([
      `${newRepoDefaults.dispatchId}.json`,
      `${newRepoCodexModel.dispatchId}.json`,
      `${agyOverrideId}.json`,
      `${claudeOverrideId}.json`,
    ]);

    // New store transparently recovers all mixed records across all buckets.
    expect(store.listRecoverable().map(op => op.dispatchId)).toEqual([
      legacyCodex.dispatchId,
      legacyTopicDefaults.dispatchId,
      newRepoDefaults.dispatchId,
      newRepoCodexModel.dispatchId,
      agyOverrideId,
      claudeOverrideId,
    ]);
    expect(store.get(agyOverrideId)).toEqual(agyPrepared);
    expect(store.get(claudeOverrideId)).toEqual(claudePrepared);

    // Cross-directory duplicate detection still catches extended vs legacy collisions.
    writeFileSync(join(legacyDir, `${claudeOverrideId}.json`), `${JSON.stringify(claudePreparing)}\n`);
    expect(() => store.get(claudeOverrideId)).toThrow(DispatchLaunchOperationConflictError);
    expect(store.listRecoveryConflicts()).toEqual([{
      dispatchId: claudeOverrideId,
      error: expect.any(DispatchLaunchOperationConflictError),
    }]);
    expect(store.listRecoverable().map(op => op.dispatchId)).not.toContain(claudeOverrideId);
    expect(store.listRecoverable().map(op => op.dispatchId)).toContain(legacyCodex.dispatchId);
  });

  it('recovers cleanly when a cross-directory promotion is interrupted after rename and before writing the promoted state', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-operation-crash-'));
    const dispatchId = `dl_${'7'.repeat(32)}`;
    const preparing: DispatchLaunchOperationV1 = {
      ...operation('preparing'),
      dispatchId,
      owner: 'target',
      requestedOverride: { model: 'claude-opus-5', reasoningEffort: 'high' },
    };
    const prepared: DispatchLaunchOperationV1 = {
      ...preparing,
      state: 'prepared',
      effectiveOverride: { model: 'claude-opus-5', reasoningEffort: 'high' },
      launchIdentity: {
        ...operation('prepared').launchIdentity,
        cliId: 'claude-code',
        executable: 'claude',
      },
      updatedAt: '2026-09-03T10:00:01.000Z',
    };

    const crashingStore = createDispatchLaunchOperationStore({
      dataDir,
      ownerLarkAppId: 'cli_target',
      onBeforeTransitionWrite: () => {
        throw new Error('simulated crash after rename');
      },
    });
    crashingStore.create(preparing);

    const ownerHash = createHash('sha256').update('cli_target').digest('hex');
    const legacyFile = join(dataDir, 'dispatch-launch', 'operations', ownerHash, `${dispatchId}.json`);
    const extendedFile = join(dataDir, 'dispatch-launch', 'operations-v2', ownerHash, 'extended', `${dispatchId}.json`);
    expect(existsSync(legacyFile)).toBe(true);
    expect(existsSync(extendedFile)).toBe(false);

    expect(() => crashingStore.transition({
      dispatchId,
      expectedState: 'preparing',
      next: prepared,
    })).toThrow('simulated crash after rename');

    // Rename-first left exactly one intact `preparing` file in `extended/` and
    // zero files in `operations/`, avoiding any dual-file conflict on restart.
    expect(existsSync(legacyFile)).toBe(false);
    expect(existsSync(extendedFile)).toBe(true);

    const restartedStore = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_target' });
    expect(restartedStore.listRecoveryConflicts()).toEqual([]);
    expect(restartedStore.get(dispatchId)).toEqual(preparing);
    expect(restartedStore.listRecoverable()).toEqual([preparing]);

    // Retrying the transition after restart completes cleanly in place.
    restartedStore.transition({ dispatchId, expectedState: 'preparing', next: prepared });
    expect(restartedStore.get(dispatchId)).toEqual(prepared);
    expect(existsSync(legacyFile)).toBe(false);
    expect(existsSync(extendedFile)).toBe(true);

    // Proof immutability still holds after promotion (cannot add sourceProofVerified).
    expect(() => restartedStore.transition({
      dispatchId,
      expectedState: 'prepared',
      next: { ...prepared, state: 'starting', sourceProofVerified: true, updatedAt: '2026-09-03T10:00:02.000Z' },
    })).toThrow('cannot add source proof to a legacy operation record');

    // A genuine dual-file duplicate across directories still fails closed.
    writeFileSync(legacyFile, `${JSON.stringify(preparing)}\n`);
    expect(() => restartedStore.get(dispatchId)).toThrow(DispatchLaunchOperationConflictError);
    expect(restartedStore.listRecoveryConflicts()).toEqual([{
      dispatchId,
      error: expect.any(DispatchLaunchOperationConflictError),
    }]);
  });

  // 源码结构护栏(K2)：掉电后的目录项持久性无法在进程内用真实断电模拟，只能钉住
  // promotion 协议必须同步源目录这一系统调用副作用。
  it('fsyncs the source directory when promoting a record across buckets', () => {
    const syncSpy = vi.spyOn(fsDurability, 'fsyncDirectorySyncPortable');
    try {
      const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-operation-fsync-'));
      const dispatchId = `dl_${'8'.repeat(32)}`;
      const preparing: DispatchLaunchOperationV1 = {
        ...operation('preparing'),
        dispatchId,
        owner: 'target',
        requestedOverride: { model: 'claude-opus-5' },
      };
      const prepared: DispatchLaunchOperationV1 = {
        ...preparing,
        state: 'prepared',
        effectiveOverride: { model: 'claude-opus-5' },
        launchIdentity: {
          ...operation('prepared').launchIdentity,
          cliId: 'claude-code',
          executable: 'claude',
        },
        updatedAt: '2026-09-03T10:00:01.000Z',
      };
      const store = createDispatchLaunchOperationStore({ dataDir, ownerLarkAppId: 'cli_target' });
      store.create(preparing);
      store.transition({ dispatchId, expectedState: 'preparing', next: prepared });

      const ownerHash = createHash('sha256').update('cli_target').digest('hex');
      const legacyDir = join(dataDir, 'dispatch-launch', 'operations', ownerHash);
      const extendedDir = join(dataDir, 'dispatch-launch', 'operations-v2', ownerHash, 'extended');
      expect(syncSpy).toHaveBeenCalledWith(extendedDir);
      expect(syncSpy).toHaveBeenCalledWith(legacyDir);
      // Target entry must be durable before the source deletion is synced.
      expect(syncSpy.mock.calls[0]?.[0]).toBe(extendedDir);
      expect(syncSpy.mock.calls[1]?.[0]).toBe(legacyDir);
    } finally {
      syncSpy.mockRestore();
    }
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

describe('direct admission rollback', () => {
  it('protects an authorized receipt from an older orphan sweep until the source can resume', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dispatch-admission-'));
    const createStore = () => createDispatchLaunchAdmissionStore({ dataDir, targetLarkAppId: 'cli_target' });
    const admission = receipt();
    createStore().authorize(admission, 'v1');
    const owner = createHash('sha256').update('cli_target').digest('hex');
    const directory = join(dataDir, 'dispatch-launch', 'admissions', owner);
    for (const legacy of [directory, join(directory, 'target-defaults')]) {
      expect(existsSync(legacy) && readdirSync(legacy).some(file => file.endsWith('.json'))).toBe(false);
    }
    const restarted = createStore();
    expect(restarted.listAuthorized()).toEqual([admission]);
    expect(restarted.commit(admission.dispatchId, LATER)).toMatchObject({ state: 'committed' });
    expect(restarted.listAuthorized()).toEqual([]);
  });
});
