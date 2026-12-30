import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildNudgeRequestKey,
  claimNudgeSend,
  confirmNudgeSent,
  createTaskInStore,
  disableBinding,
  dropNudgeAutoMention,
  enableBinding,
  ensureNodeInStore,
  exportRollbackNudgeManifest,
  failNudgeSend,
  loadArchivedItems,
  loadSecretaryState,
  markNudgeCrossed,
  releaseNudgeClaim,
  reopenTaskInStore,
  SecretaryV2Error,
  updateTaskInStore,
  type FaultPoint,
} from '../../src/secretary-v2/index.js';

const tmpDirs: string[] = [];
function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'secv2-nudge-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function setup() {
  const dataDir = makeDataDir();
  const binding = enableBinding(dataDir, {
    secretaryAppId: 'cli_allay',
    ownerUnionId: 'on_vogel',
    ownerOpenId: 'ou_vogel',
    dmChatId: 'oc_dm',
  });
  const ctx = { dataDir, secretaryAppId: 'cli_allay', ownerUnionId: 'on_vogel' };
  ensureNodeInStore(ctx, { kind: 'group', chatId: 'oc_A', name: 'Group A' });
  const { task } = createTaskInStore(ctx, {
    nodeId: 'oc_A',
    title: 'Implement v2',
    assignee: { appId: 'cli_alex', name: 'Alex' },
    now: '2026-11-26T10:00:00+08:00',
  });
  return { dataDir, binding, ctx, task };
}

describe('Secretary v2 recoverable nudge protocol (SPEC r6 §2.4 + REVIEW.alex.r6)', () => {
  it('does not rewrite auto-mentions for a stale claim or after crossing the send boundary', () => {
    const { binding, ctx, task } = setup();
    const claim = claimNudgeSend(ctx, {
      turnId: 'turn', requestId: 'request', ref: task.ref, targetChatId: 'oc_A',
      mentionOpenIds: ['ou_alex'], bodyText: 'check status', by: 'owner', expectedBindingRevision: binding.revision,
    });
    if (claim.action !== 'send') throw new Error('expected send claim');
    const fence = {
      requestKey: claim.intent.requestKey, claimId: claim.intent.claimId!,
      expectedBindingRevision: binding.revision, expectedTaskBatchId: task.taskBatchId,
    };
    expect(() => dropNudgeAutoMention(ctx, { ...fence, claimId: 'old' }, 'ou_alex')).toThrow(SecretaryV2Error);
    markNudgeCrossed(ctx, fence);
    expect(() => dropNudgeAutoMention(ctx, fence, 'ou_alex')).toThrow(SecretaryV2Error);
    expect(loadSecretaryState(ctx).pendingNudges[0]).toMatchObject({
      mentionOpenIds: ['ou_alex'], requestFingerprint: claim.intent.requestFingerprint,
    });
  });

  it('Fault A vs Fault B: sent_unknown never auto-reconciles/resends; confirmed+messageId auto-reconciles once; not_attempted allows takeover', () => {
    const { binding, ctx, task } = setup();

    // 1. Crash leaving ONLY `not_attempted` (never crossed wire) -> authorized retry cleanly takes over!
    const crashAtNotAttempted = {
      ...ctx,
      faults: {
        onPoint(pt: FaultPoint) {
          if (pt === 'after_not_attempted_before_sent_unknown') throw new Error('CRASH_NOT_ATTEMPTED');
        },
      },
    };
    expect(() => claimNudgeSend(crashAtNotAttempted, {
      turnId: 'turn_1',
      requestId: 'req_takeover',
      ref: task.ref,
      targetChatId: 'oc_A',
      mentionOpenIds: ['ou_alex'],
      bodyText: 'please check status',
      by: 'owner',
      expectedBindingRevision: binding.revision,
    })).toThrow('CRASH_NOT_ATTEMPTED');

    expect(loadSecretaryState(ctx).pendingNudges[0].state).toBe('not_attempted');

    // Authorized retry with same key & same params takes over cleanly!
    const takeover = claimNudgeSend(ctx, {
      turnId: 'turn_1',
      requestId: 'req_takeover',
      ref: task.ref,
      targetChatId: 'oc_A',
      mentionOpenIds: ['ou_alex'],
      bodyText: 'please check status',
      by: 'owner',
      expectedBindingRevision: binding.revision,
    });
    expect(takeover.action).toBe('send');

    // 2. Concurrent second caller with same key sees `sent_unknown` -> NEVER crosses send boundary!
    const concurrent = claimNudgeSend(ctx, {
      turnId: 'turn_1',
      requestId: 'req_takeover',
      ref: task.ref,
      targetChatId: 'oc_A',
      mentionOpenIds: ['ou_alex'],
      bodyText: 'please check status',
      by: 'owner',
      expectedBindingRevision: binding.revision,
    });
    expect(concurrent.action).toBe('delivery_unknown');

    // 3. Fault Point A: crash before Feishu messageId persisted -> stays delivery_unknown even across restart!
    const sAfterWireCrash = loadSecretaryState(ctx);
    expect(sAfterWireCrash.pendingNudges.find(p => p.requestKey === 'turn_1:req_takeover')?.state).toBe('sent_unknown');
    expect(sAfterWireCrash.nodes['oc_A'].tasks[0].log).toHaveLength(0);

    // 4. Fault Point B: Feishu confirmed messageId persisted, crash BEFORE task log merge -> auto-reconciles once on recovery!
    const claimB = claimNudgeSend(ctx, {
      turnId: 'turn_2',
      requestId: 'req_confirm_crash',
      ref: task.ref,
      targetChatId: 'oc_A',
      mentionOpenIds: ['ou_alex'],
      bodyText: 'nudge B',
      by: 'schedule',
      expectedBindingRevision: binding.revision,
    });
    expect(claimB.action).toBe('send');

    const crashAfterConfirm = {
      ...ctx,
      faults: {
        onPoint(pt: FaultPoint) {
          if (pt === 'after_confirmed_before_reconcile') throw new Error('CRASH_AFTER_CONFIRMED');
        },
      },
    };
    expect(() => confirmNudgeSent(crashAfterConfirm, {
      requestKey: buildNudgeRequestKey('turn_2', 'req_confirm_crash'),
      feishuMessageId: 'om_feishu_B',
    })).toThrow('CRASH_AFTER_CONFIRMED');

    // Restart/recovery reconciles exactly once into task log + nudgeOutcomes and clears pendingNudges!
    const recovered = loadSecretaryState(ctx);
    expect(recovered.pendingNudges.some(p => p.requestKey === 'turn_2:req_confirm_crash')).toBe(false);
    expect(recovered.nudgeOutcomes['turn_2:req_confirm_crash']?.feishuMessageId).toBe('om_feishu_B');
    const logs = recovered.nodes['oc_A'].tasks[0].log.filter(l => l.feishuMessageId === 'om_feishu_B');
    expect(logs).toHaveLength(1);
  });

  it('takes over only a new-format uncrossed claim after a grace window, and never after crossing', () => {
    const { binding, ctx, task } = setup();
    const base = {
      turnId: 'turn_recovery', requestId: 'req_recovery', ref: task.ref, targetChatId: 'oc_A',
      mentionOpenIds: ['ou_alex'], bodyText: 'recover after process exit', by: 'owner' as const,
      expectedBindingRevision: binding.revision, expectedTaskBatchId: task.taskBatchId,
    };
    const at = '2026-11-26T10:00:00+08:00';
    const first = claimNudgeSend(ctx, { ...base, now: at });
    expect(first.action).toBe('send');
    if (first.action !== 'send') expect.unreachable();
    const oldClaimId = first.intent.claimId!;
    expect(first.intent.claimedAt).toBeTruthy();
    expect(first.intent.crossedAt).toBeUndefined();

    expect(claimNudgeSend(ctx, { ...base, now: '2026-11-26T10:01:00+08:00' }).action).toBe('delivery_unknown');
    const recovered = claimNudgeSend(ctx, { ...base, now: '2026-11-27T10:00:00+08:00' });
    expect(recovered.action).toBe('send');
    if (recovered.action !== 'send') expect.unreachable();
    expect(recovered.intent.claimId).not.toBe(oldClaimId);
    expect(recovered.intent.uuid).toBe(first.intent.uuid);
    expect(recovered.intent.crossedAt).toBeUndefined();

    // A stale callback from the first process cannot release or cross the replacement claim.
    releaseNudgeClaim(ctx, { requestKey: first.intent.requestKey, claimId: oldClaimId });
    expect(loadSecretaryState(ctx).pendingNudges[0].state).toBe('sent_unknown');
    expect(() => markNudgeCrossed(ctx, {
      requestKey: first.intent.requestKey, claimId: oldClaimId,
      expectedBindingRevision: binding.revision, expectedTaskBatchId: task.taskBatchId,
    })).toThrow(expect.objectContaining({ code: 'secretary_turn_stale' }));
    expect(() => failNudgeSend(ctx, {
      requestKey: first.intent.requestKey, claimId: oldClaimId, errorCode: 'stale_failure',
    })).toThrow(expect.objectContaining({ code: 'secretary_turn_stale' }));

    markNudgeCrossed(ctx, {
      requestKey: first.intent.requestKey, claimId: recovered.intent.claimId!,
      expectedBindingRevision: binding.revision, expectedTaskBatchId: task.taskBatchId,
      now: '2026-11-27T10:00:01+08:00',
    });
    expect(loadSecretaryState(ctx).pendingNudges[0].crossedAt).toBeTruthy();
    expect(claimNudgeSend(ctx, { ...base, now: '2026-12-27T10:00:00+08:00' }).action).toBe('delivery_unknown');
    releaseNudgeClaim(ctx, { requestKey: first.intent.requestKey, claimId: recovered.intent.claimId! });
    expect(loadSecretaryState(ctx).pendingNudges[0].state).toBe('sent_unknown');
  });

  it.each(['identity_and_timestamp', 'claim_id_only'] as const)(
    'keeps a legacy sent_unknown without sufficient claim provenance fail-closed: %s',
    missing => {
      const { binding, ctx, task } = setup();
      const first = claimNudgeSend(ctx, {
        turnId: 'turn_legacy', requestId: 'req_legacy', ref: task.ref, targetChatId: 'oc_A',
        mentionOpenIds: [], bodyText: 'legacy', by: 'owner', expectedBindingRevision: binding.revision,
        now: '2026-11-26T10:00:00+08:00',
      });
      expect(first.action).toBe('send');
      if (first.action !== 'send') expect.unreachable();
      const state = loadSecretaryState(ctx);
      const pending = state.pendingNudges[0]!;
      delete pending.claimId;
      delete pending.crossedAt;
      if (missing === 'identity_and_timestamp') delete pending.claimedAt;
      // claim_id_only keeps a valid old timestamp, so only the claimId guard can refuse it.
      const path = join(ctx.dataDir, 'secretary-v2', 'cli_allay', 'on_vogel', 'state.json');
      writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });

      const retry = claimNudgeSend(ctx, {
        turnId: 'turn_legacy', requestId: 'req_legacy', ref: task.ref, targetChatId: 'oc_A',
        mentionOpenIds: [], bodyText: 'legacy', by: 'owner', expectedBindingRevision: binding.revision,
        expectedTaskBatchId: task.taskBatchId, now: '2026-12-26T10:00:00+08:00',
      });
      expect(retry.action).toBe('delivery_unknown');
    },
  );

  it('late receipt after /secretary off→on (binding revision changed) records the outcome but does not touch the current task log', () => {
    const { binding, ctx, task } = setup();
    const claimed = claimNudgeSend(ctx, {
      turnId: 'turn_late',
      requestId: 'req_late',
      ref: task.ref,
      targetChatId: 'oc_A',
      mentionOpenIds: ['ou_alex'],
      bodyText: 'nudge before off',
      by: 'owner',
      expectedBindingRevision: binding.revision,
    });
    expect(claimed.action).toBe('send');

    // 发送在途时主人 off→on：绑定 revision 变了，同一任务批次仍在。
    disableBinding(ctx.dataDir, { secretaryAppId: 'cli_allay', ownerUnionId: 'on_vogel' });
    const reenabled = enableBinding(ctx.dataDir, {
      secretaryAppId: 'cli_allay',
      ownerUnionId: 'on_vogel',
      ownerOpenId: 'ou_vogel',
      dmChatId: 'oc_dm',
    });
    expect(reenabled.revision).toBeGreaterThan(binding.revision);
    const logBefore = loadSecretaryState(ctx).nodes['oc_A'].tasks[0].log.length;

    const out = confirmNudgeSent(ctx, { requestKey: 'turn_late:req_late', feishuMessageId: 'om_late' });
    expect(out.outcome).toBe('confirmed');
    const after = loadSecretaryState(ctx);
    expect(after.nudgeOutcomes['turn_late:req_late']?.feishuMessageId).toBe('om_late');
    expect(after.pendingNudges).toHaveLength(0);
    const taskAfter = after.nodes['oc_A'].tasks[0];
    expect(taskAfter.taskBatchId).toBe(task.taskBatchId);
    expect(taskAfter.log).toHaveLength(logBefore);
    expect(taskAfter.log.some(l => l.feishuMessageId === 'om_late')).toBe(false);
  });

  it('retains durable nudgeOutcomes past >200 ordinary writes, rejects same-key different-params, and preserves rollback manifest', () => {
    const { binding, ctx, task } = setup();

    const claimed = claimNudgeSend(ctx, {
      turnId: 'turn_10',
      requestId: 'req_settled',
      ref: task.ref,
      targetChatId: 'oc_A',
      mentionOpenIds: ['ou_alex'],
      bodyText: 'original nudge',
      by: 'owner',
      expectedBindingRevision: binding.revision,
    });
    expect(claimed.action).toBe('send');
    confirmNudgeSent(ctx, {
      requestKey: 'turn_10:req_settled',
      feishuMessageId: 'om_confirmed_10',
    });

    // Execute 210 ordinary writes to rotate recentRequests (cap=200) completely!
    for (let i = 0; i < 210; i++) {
      updateTaskInStore(ctx, {
        ref: task.ref,
        actorKind: 'owner',
        by: 'owner',
        note: `ordinary note ${i}`,
        turnId: 'turn_bulk',
        requestId: `ord_${i}`,
      });
    }
    expect(loadSecretaryState(ctx).recentRequests).toHaveLength(200);

    // Replay same key + same params after >200 writes -> returns cached confirmed messageId, zero resend!
    const replay = claimNudgeSend(ctx, {
      turnId: 'turn_10',
      requestId: 'req_settled',
      ref: task.ref,
      targetChatId: 'oc_A',
      mentionOpenIds: ['ou_alex'],
      bodyText: 'original nudge',
      by: 'owner',
      expectedBindingRevision: binding.revision,
    });
    expect(replay.action).toBe('already_confirmed');
    if (replay.action === 'already_confirmed') {
      expect(replay.feishuMessageId).toBe('om_confirmed_10');
    }

    // Same key + DIFFERENT body/target after settlement -> rejected with nudge_idempotency_conflict!
    try {
      claimNudgeSend(ctx, {
        turnId: 'turn_10',
        requestId: 'req_settled',
        ref: task.ref,
        targetChatId: 'oc_A',
        mentionOpenIds: ['ou_alex'],
        bodyText: 'tampered body',
        by: 'owner',
        expectedBindingRevision: binding.revision,
      });
      expect.unreachable();
    } catch (err) {
      expect((err as SecretaryV2Error).code).toBe('nudge_idempotency_conflict');
    }

    // Also add one sent_unknown and one definitive failure, then verify rollback manifest lists all clearly!
    claimNudgeSend(ctx, {
      turnId: 'turn_11',
      requestId: 'req_unknown',
      ref: task.ref,
      targetChatId: 'oc_A',
      mentionOpenIds: ['ou_alex'],
      bodyText: 'unknown nudge',
      by: 'schedule',
      expectedBindingRevision: binding.revision,
    });
    claimNudgeSend(ctx, {
      turnId: 'turn_12',
      requestId: 'req_fail',
      ref: task.ref,
      targetChatId: 'oc_A',
      mentionOpenIds: ['ou_alex'],
      bodyText: 'fail nudge',
      by: 'schedule',
      expectedBindingRevision: binding.revision,
    });
    failNudgeSend(ctx, { requestKey: 'turn_12:req_fail', errorCode: 'lark_bot_not_in_chat' });

    const manifest = exportRollbackNudgeManifest(ctx);
    expect(manifest.confirmed.map(c => c.feishuMessageId)).toEqual(['om_confirmed_10']);
    expect(manifest.sentUnknown.map(u => u.requestKey)).toEqual(['turn_11:req_unknown']);
    expect(manifest.failed.map(f => f.requestKey)).toEqual(['turn_12:req_fail']);
  });

  it('isolates late confirmations by taskBatchId (never resurrects closed task, never pollutes reopened batch, and factual-only after /secretary off)', () => {
    const { dataDir, binding, ctx, task } = setup();

    // 1. Nudge in-flight for batch #1, then task is CLOSED and REOPENED as batch #2 before late Feishu receipt arrives!
    const c1 = claimNudgeSend(ctx, {
      turnId: 'turn_20',
      requestId: 'req_late_batch1',
      ref: task.ref,
      targetChatId: 'oc_A',
      mentionOpenIds: ['ou_alex'],
      bodyText: 'batch 1 nudge',
      by: 'owner',
      expectedBindingRevision: binding.revision,
    });
    expect(c1.action).toBe('send');

    updateTaskInStore(ctx, {
      ref: task.ref,
      actorKind: 'owner',
      by: 'owner',
      status: 'done',
      now: '2026-11-26T11:00:00+08:00',
    });
    const archived = loadArchivedItems(ctx);
    const reopened = reopenTaskInStore(ctx, {
      ref: task.ref,
      completionId: archived[0].completionId,
      week: archived[0].week,
      note: 'batch 2',
      now: '2026-11-26T12:00:00+08:00',
    });
    expect(reopened.taskBatchId).not.toBe(task.taskBatchId);

    // Late confirmation arrives for batch #1
    const out1 = confirmNudgeSent(ctx, {
      requestKey: 'turn_20:req_late_batch1',
      feishuMessageId: 'om_late_batch1',
    });
    expect(out1.outcome).toBe('confirmed');
    expect(out1.taskBatchId).toBe(task.taskBatchId);
    // Reopened batch #2 MUST NOT contain batch #1's late nudge log!
    const stateAfterLate = loadSecretaryState(ctx);
    expect(stateAfterLate.nodes['oc_A'].tasks[0].log.some(l => l.feishuMessageId === 'om_late_batch1')).toBe(false);

    // 2. Nudge in-flight on batch #2, then `/secretary off` before confirmation arrives!
    const c2 = claimNudgeSend(ctx, {
      turnId: 'turn_21',
      requestId: 'req_off_late',
      ref: task.ref,
      targetChatId: 'oc_A',
      mentionOpenIds: ['ou_alex'],
      bodyText: 'before off',
      by: 'owner',
      expectedBindingRevision: binding.revision,
    });
    expect(c2.action).toBe('send');

    disableBinding(dataDir, { secretaryAppId: 'cli_allay', ownerUnionId: 'on_vogel' });

    const out2 = confirmNudgeSent(ctx, {
      requestKey: 'turn_21:req_off_late',
      feishuMessageId: 'om_after_off',
    });
    expect(out2.outcome).toBe('confirmed');
    expect(out2.feishuMessageId).toBe('om_after_off');
    // After `/secretary off`: factual outcome recorded ONLY; active task log MUST NOT be appended!
    const stateAfterOff = loadSecretaryState(ctx);
    expect(stateAfterOff.nodes['oc_A'].tasks[0].log.some(l => l.feishuMessageId === 'om_after_off')).toBe(false);
    expect(stateAfterOff.nudgeOutcomes['turn_21:req_off_late']?.feishuMessageId).toBe('om_after_off');
  });
});

describe('legacy nudge fingerprint compatibility', () => {
  it('replays an old empty-mention confirmed request after auto-mention is added', () => {
    const { binding, ctx, task } = setup();
    const legacy = claimNudgeSend(ctx, {
      turnId: 'legacy-turn', requestId: 'legacy-request', ref: task.ref, targetChatId: 'oc_A',
      mentionOpenIds: [], bodyText: 'check status', by: 'schedule', expectedBindingRevision: binding.revision,
    });
    expect(legacy.action).toBe('send');
    const fence = {
      requestKey: legacy.intent.requestKey,
      claimId: legacy.intent.claimId!,
      expectedBindingRevision: binding.revision,
      expectedTaskBatchId: task.taskBatchId,
    };
    markNudgeCrossed(ctx, fence);
    confirmNudgeSent(ctx, { requestKey: legacy.intent.requestKey, feishuMessageId: 'om_legacy' });

    const replay = claimNudgeSend(ctx, {
      turnId: 'legacy-turn', requestId: 'legacy-request', ref: task.ref, targetChatId: 'oc_A',
      mentionOpenIds: ['ou_alex'], autoMentionAppId: 'cli_alex', bodyText: 'check status',
      by: 'schedule', expectedBindingRevision: binding.revision,
    });
    expect(replay.action).toBe('already_confirmed');
    expect(replay.outcome.feishuMessageId).toBe('om_legacy');
  });
});
