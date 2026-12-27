import { afterEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  archiveDirPath,
  archiveIndexPath,
  archiveNodeInStore,
  attachNodeParent,
  boardDirFor,
  boardMarkdownPath,
  buildNudgeRequestKey,
  claimDueEscalations,
  claimNudgeSend,
  clearEscalationsForOwnerActivity,
  confirmNudgeSent,
  createTaskInStore,
  enableBinding,
  ensureNodeInStore,
  exportRollbackNudgeManifest,
  failNudgeSend,
  loadArchivedItems,
  loadSecretaryState,
  rebuildSecretaryProjections,
  releaseNudgeClaim,
  reopenTaskInStore,
  runMaintenanceSweep,
  SecretaryV2Error,
  stateFilePath,
  updateNodeSummaryInStore,
  updateTaskInStore,
  validateStateInvariants,
  weeklyArchivePath,
  type StoreContext,
} from '../src/secretary-v2/index.js';

const APP_ID = 'cli_sec_harden';
const OWNER_UNION = 'on_owner_harden';
const OWNER_OPEN = 'ou_owner_harden';
const DM_CHAT = 'oc_dm_harden';
const GROUP_A = 'oc_grp_harden_a';
const EXEC_APP = 'cli_exec_harden';

const tmpDirs: string[] = [];

function makeTempDir(prefix = 'secv2-harden-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function setupBoard(): {
  dataDir: string;
  boardDir: string;
  ctx: StoreContext;
  bindingRevision: number;
} {
  const dataDir = makeTempDir();
  const binding = enableBinding(dataDir, {
    secretaryAppId: APP_ID,
    ownerUnionId: OWNER_UNION,
    ownerOpenId: OWNER_OPEN,
    dmChatId: DM_CHAT,
  });
  const ctx: StoreContext = {
    dataDir,
    secretaryAppId: APP_ID,
    ownerUnionId: OWNER_UNION,
  };
  loadSecretaryState(ctx, { initIfMissing: { dmChatId: DM_CHAT } });
  ensureNodeInStore(ctx, { kind: 'group', chatId: GROUP_A, name: 'Group A' });
  return {
    dataDir,
    boardDir: boardDirFor(dataDir, APP_ID, OWNER_UNION),
    ctx,
    bindingRevision: binding.revision,
  };
}

function captureErrorCode(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    if (err instanceof SecretaryV2Error) return err.code;
    throw err;
  }
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
  // Guard against accidental prototype pollution leaking across tests during mutation checks.
  for (const key of ['name', 'updatedAt', 'archived', 'archivedAt', 'summary', 'parentId']) {
    if (Object.hasOwn(Object.prototype, key)) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  }
});

describe('Secretary v2 store hardening: archive week path traversal', () => {
  it.each([
    '../state',
    '../../etc/passwd',
    '2026-W01/../state',
    'a/b',
    '2026-W00',
    '2026-W54',
    '2026-W99',
    '2026-W1',
    '',
    '2026-W01\n',
  ])('rejects invalid or traversal week key %j in weeklyArchivePath', badWeek => {
    const dir = makeTempDir('secv2-week-');
    expect(captureErrorCode(() => weeklyArchivePath(dir, badWeek))).toBe('secretary_invalid_path_segment');
  });

  it('accepts boundary ISO weeks 01 and 53 inside archive directory', () => {
    const dir = makeTempDir('secv2-week-ok-');
    const archDir = resolve(archiveDirPath(dir));
    expect(resolve(weeklyArchivePath(dir, '2026-W01'))).toBe(join(archDir, '2026-W01.json'));
    expect(resolve(weeklyArchivePath(dir, '2026-W53'))).toBe(join(archDir, '2026-W53.json'));
  });

  it('blocks reading or overwriting files outside archive/ via loadArchivedItems, reopenTaskInStore, and pendingArchiveOps', () => {
    const { boardDir, ctx } = setupBoard();
    // Plant a valid-shaped archive JSON directly in boardDir (outside archive/).
    const outsidePath = join(boardDir, 'outside.json');
    const outsidePayload = `${JSON.stringify({
      version: 1,
      secretaryAppId: APP_ID,
      ownerUnionId: OWNER_UNION,
      week: '../outside',
      items: [{
        ref: 't9999',
        completionId: 'cmp_outside',
        taskBatchId: 'batch_outside',
        nodeId: GROUP_A,
        chatId: GROUP_A,
        topicId: null,
        nodeName: 'Group A',
        parentId: DM_CHAT,
        archivedAt: '2026-11-26T10:00:00.000+08:00',
        week: '../outside',
        task: {
          ref: 't9999',
          taskBatchId: 'batch_outside',
          title: 'Escaped',
          assignee: { appId: EXEC_APP, name: 'Exec' },
          status: 'done',
          deliveryGeneration: 0,
          deliveredAt: null,
          autoCompleteAfter: null,
          lastOwnerObjectionAt: null,
          log: [],
          artifacts: {},
          createdAt: '2026-11-26T09:00:00.000+08:00',
          updatedAt: '2026-11-26T10:00:00.000+08:00',
          finishedAt: '2026-11-26T10:00:00.000+08:00',
        },
      }],
    }, null, 2)}\n`;
    writeFileSync(outsidePath, outsidePayload, 'utf8');

    // Rejected even before archive/ directory exists.
    expect(captureErrorCode(() => loadArchivedItems(ctx, { week: '../outside' }))).toBe('secretary_invalid_path_segment');
    expect(captureErrorCode(() => loadArchivedItems(ctx, { week: '../state' }))).toBe('secretary_invalid_path_segment');

    // Create archive/ directory via a real close, then retry traversal on loadArchivedItems & reopenTaskInStore.
    const { task } = createTaskInStore(ctx, {
      nodeId: GROUP_A,
      title: 'Normal task',
      assignee: { appId: EXEC_APP, name: 'Exec' },
      now: '2026-11-26T10:00:00+08:00',
    });
    updateTaskInStore(ctx, {
      ref: task.ref,
      actorKind: 'owner',
      by: 'owner',
      status: 'done',
      now: '2026-11-26T11:00:00+08:00',
    });
    expect(captureErrorCode(() => loadArchivedItems(ctx, { week: '../outside' }))).toBe('secretary_invalid_path_segment');
    expect(captureErrorCode(() => reopenTaskInStore(ctx, {
      ref: 't9999',
      completionId: 'cmp_outside',
      week: '../outside',
    }))).toBe('secretary_invalid_path_segment');
    expect(readFileSync(outsidePath, 'utf8')).toBe(outsidePayload);

    // Corrupt state.json with a traversal week in pendingArchiveOps must fail closed and never write outside archive/.
    const rawState = JSON.parse(readFileSync(stateFilePath(boardDir), 'utf8'));
    rawState.pendingArchiveOps.push({
      opId: 'op_evil',
      kind: 'reopen',
      ref: 't9999',
      completionId: 'cmp_outside',
      week: '../escaped_write',
      reopenedAt: '2026-11-26T12:00:00.000+08:00',
      reopenedBy: 'owner',
    });
    writeFileSync(stateFilePath(boardDir), `${JSON.stringify(rawState, null, 2)}\n`, 'utf8');
    expect(captureErrorCode(() => loadSecretaryState(ctx))).toBe('secretary_state_corrupt');
    expect(existsSync(join(boardDir, 'escaped_write.json'))).toBe(false);
  });
});

describe('Secretary v2 store hardening: safe dictionary access & prototype pollution defense', () => {
  it.each(['__proto__', 'constructor', 'prototype'])(
    'rejects reserved key %j in node operations without polluting Object.prototype',
    reserved => {
      const { ctx } = setupBoard();

      expect(captureErrorCode(() => ensureNodeInStore(ctx, {
        kind: 'group',
        chatId: reserved,
        name: 'polluted',
      }))).toBe('secretary_invalid_path_segment');

      expect(captureErrorCode(() => ensureNodeInStore(ctx, {
        kind: 'topic',
        chatId: GROUP_A,
        topicId: reserved,
        name: 'polluted topic',
      }))).toBe('secretary_invalid_path_segment');

      expect(captureErrorCode(() => updateNodeSummaryInStore(ctx, {
        nodeId: reserved,
        summary: 'polluted summary',
      }))).toBe('secretary_node_not_found');

      expect(captureErrorCode(() => archiveNodeInStore(ctx, {
        nodeId: reserved,
      }))).toBe('secretary_node_not_found');

      expect(captureErrorCode(() => attachNodeParent(ctx, {
        targetNodeId: reserved,
        newParentId: DM_CHAT,
      }))).toBe('secretary_node_not_found');

      expect(captureErrorCode(() => attachNodeParent(ctx, {
        targetNodeId: GROUP_A,
        newParentId: reserved,
      }))).toBe('secretary_node_not_found');

      expect(captureErrorCode(() => createTaskInStore(ctx, {
        nodeId: reserved,
        title: 't',
        assignee: { appId: EXEC_APP, name: 'Exec' },
      }))).toBe('secretary_node_not_found');

      const probe: Record<string, unknown> = {};
      expect(probe.name).toBeUndefined();
      expect(probe.updatedAt).toBeUndefined();
      expect(probe.archived).toBeUndefined();
      expect(probe.summary).toBeUndefined();
      expect(probe.parentId).toBeUndefined();
    },
  );

  it('does not treat Object.prototype methods as settled nudgeOutcomes', () => {
    const { ctx } = setupBoard();

    for (const protoKey of ['toString', 'valueOf', 'constructor', '__proto__', 'prototype']) {
      expect(captureErrorCode(() => confirmNudgeSent(ctx, {
        requestKey: protoKey,
        feishuMessageId: 'om_real_1',
      }))).toBe('secretary_task_not_found');

      expect(captureErrorCode(() => failNudgeSend(ctx, {
        requestKey: protoKey,
        errorCode: 'rejected',
      }))).toBe('secretary_task_not_found');

      expect(() => releaseNudgeClaim(ctx, {
        requestKey: protoKey,
        claimId: 'nclm_1',
      })).not.toThrow();
    }
  });

  it('rejects JSON-parsed state containing own __proto__ or constructor keys in nodes/nudgeOutcomes', () => {
    const { boardDir } = setupBoard();
    const baseState = readFileSync(stateFilePath(boardDir), 'utf8');

    const withProtoNode = JSON.parse(
      baseState.replace('"nodes": {', '"nodes": { "__proto__": { "id": "__proto__", "kind": "group", "chatId": "__proto__", "parentId": "oc_dm_harden", "name": "x", "summary": "", "archived": false, "updatedAt": "2026-11-26T10:00:00.000+08:00", "tasks": [] },'),
    );
    expect(captureErrorCode(() => validateStateInvariants(withProtoNode))).toBe('secretary_state_corrupt');

    const withProtoOutcome = JSON.parse(
      baseState.replace('"nudgeOutcomes": {}', '"nudgeOutcomes": { "__proto__": { "outcome": "confirmed" } }'),
    );
    expect(captureErrorCode(() => validateStateInvariants(withProtoOutcome))).toBe('secretary_state_corrupt');
  });
});

describe('Secretary v2 store hardening: symlink protection', () => {
  it('fails closed when state.json or boardDir is a symlink without touching external targets', () => {
    const { boardDir, ctx } = setupBoard();
    const externalDir = makeTempDir('secv2-ext-');
    const externalState = join(externalDir, 'external-state.json');
    const originalStateContent = readFileSync(stateFilePath(boardDir), 'utf8');
    writeFileSync(externalState, originalStateContent, 'utf8');

    // Replace state.json with a symlink pointing to external valid state.json.
    rmSync(stateFilePath(boardDir), { force: true });
    symlinkSync(externalState, stateFilePath(boardDir));
    expect(captureErrorCode(() => loadSecretaryState(ctx))).toBe('secretary_state_corrupt');
    expect(captureErrorCode(() => runMaintenanceSweep(ctx))).toBe('secretary_state_corrupt');
    expect(captureErrorCode(() => claimDueEscalations(ctx, { thresholds: { toGroupMs: 1, toDmMs: 1 } })))
      .toBe('secretary_state_corrupt');
    expect(captureErrorCode(() => clearEscalationsForOwnerActivity(ctx, {
      chatId: GROUP_A,
      isDm: false,
      messageAtMs: Date.now(),
    }))).toBe('secretary_state_corrupt');
    expect(readFileSync(externalState, 'utf8')).toBe(originalStateContent);

    // Dangling state.json symlink must also fail closed instead of being treated as missing.
    rmSync(stateFilePath(boardDir), { force: true });
    symlinkSync(join(externalDir, 'nonexistent.json'), stateFilePath(boardDir));
    expect(captureErrorCode(() => loadSecretaryState(ctx))).toBe('secretary_state_corrupt');
    expect(captureErrorCode(() => runMaintenanceSweep(ctx))).toBe('secretary_state_corrupt');
    expect(captureErrorCode(() => clearEscalationsForOwnerActivity(ctx, {
      chatId: GROUP_A,
      isDm: false,
      messageAtMs: Date.now(),
    }))).toBe('secretary_state_corrupt');

    // Replace boardDir itself with a symlink to externalDir -> refuses before creating .lock in externalDir.
    rmSync(boardDir, { recursive: true, force: true });
    symlinkSync(externalDir, boardDir);
    expect(captureErrorCode(() => loadSecretaryState(ctx))).toBe('secretary_state_corrupt');
    expect(existsSync(join(externalDir, '.lock'))).toBe(false);
  });

  it('fails closed when archive/, archive/<week>.json, or archive/index.json is a symlink', () => {
    const { boardDir, ctx } = setupBoard();
    const externalDir = makeTempDir('secv2-ext-arch-');

    const { task } = createTaskInStore(ctx, {
      nodeId: GROUP_A,
      title: 'Archive symlink test',
      assignee: { appId: EXEC_APP, name: 'Exec' },
      now: '2026-11-26T10:00:00+08:00',
    });

    // 1. Replace archive/ directory with a symlink to externalDir.
    rmSync(archiveDirPath(boardDir), { recursive: true, force: true });
    symlinkSync(externalDir, archiveDirPath(boardDir));

    expect(captureErrorCode(() => updateTaskInStore(ctx, {
      ref: task.ref,
      actorKind: 'owner',
      by: 'owner',
      status: 'done',
      now: '2026-11-26T11:00:00+08:00',
    }))).toBe('secretary_state_corrupt');
    expect(readdirSync(externalDir)).toEqual([]);
    expect(captureErrorCode(() => loadArchivedItems(ctx))).toBe('secretary_state_corrupt');
    expect(captureErrorCode(() => rebuildSecretaryProjections(ctx))).toBe('secretary_state_corrupt');

    // Restore real archive/ directory -> recovery flushes the pending close cleanly.
    rmSync(archiveDirPath(boardDir), { force: true });
    const archived = loadArchivedItems(ctx);
    expect(archived).toHaveLength(1);
    const week = archived[0]!.week;
    const weekPath = weeklyArchivePath(boardDir, week);
    const originalWeekContent = readFileSync(weekPath, 'utf8');

    // 2. Replace weekly archive file with a symlink pointing to an external file.
    const externalWeekFile = join(externalDir, 'stolen-week.json');
    writeFileSync(externalWeekFile, originalWeekContent, 'utf8');
    rmSync(weekPath, { force: true });
    symlinkSync(externalWeekFile, weekPath);

    expect(captureErrorCode(() => loadArchivedItems(ctx))).toBe('secretary_state_corrupt');
    expect(captureErrorCode(() => reopenTaskInStore(ctx, {
      ref: task.ref,
      completionId: archived[0]!.completionId,
      week,
    }))).toBe('secretary_state_corrupt');
    expect(readFileSync(externalWeekFile, 'utf8')).toBe(originalWeekContent);

    // Restore real weekly archive file, then symlink archive/index.json.
    rmSync(weekPath, { force: true });
    writeFileSync(weekPath, originalWeekContent, 'utf8');
    const externalIndexFile = join(externalDir, 'external-index.json');
    writeFileSync(externalIndexFile, '{"sentinel":true}\n', 'utf8');
    rmSync(archiveIndexPath(boardDir), { force: true });
    symlinkSync(externalIndexFile, archiveIndexPath(boardDir));

    expect(captureErrorCode(() => rebuildSecretaryProjections(ctx))).toBe('secretary_state_corrupt');
    expect(readFileSync(externalIndexFile, 'utf8')).toBe('{"sentinel":true}\n');
  });

  it('atomically replaces a symlinked board.md with a regular file without modifying the symlink target', () => {
    const { boardDir, ctx } = setupBoard();
    const externalDir = makeTempDir('secv2-ext-md-');
    const mdPath = boardMarkdownPath(boardDir);
    const currentMd = readFileSync(mdPath, 'utf8');

    // Even when external target has IDENTICAL content to rendered board.md, the symlink MUST be replaced!
    const externalTarget = join(externalDir, 'target.md');
    writeFileSync(externalTarget, currentMd, 'utf8');
    rmSync(mdPath, { force: true });
    symlinkSync(externalTarget, mdPath);
    expect(lstatSync(mdPath).isSymbolicLink()).toBe(true);

    rebuildSecretaryProjections(ctx);
    const st = lstatSync(mdPath);
    expect(st.isSymbolicLink()).toBe(false);
    expect(st.isFile()).toBe(true);
    expect(readFileSync(externalTarget, 'utf8')).toBe(currentMd);

    // Updating node summary when board.md is a dangling symlink also atomically replaces it.
    rmSync(mdPath, { force: true });
    symlinkSync(join(externalDir, 'missing.md'), mdPath);
    updateNodeSummaryInStore(ctx, { nodeId: GROUP_A, summary: 'updated summary' });
    const st2 = lstatSync(mdPath);
    expect(st2.isSymbolicLink()).toBe(false);
    expect(st2.isFile()).toBe(true);
    expect(existsSync(join(externalDir, 'missing.md'))).toBe(false);
  });
});

describe('Secretary v2 store hardening: nudge confirmation & zombie recovery', () => {
  it('rejects empty or whitespace feishuMessageId in confirmNudgeSent and never resends a legacy zombie confirmed pending nudge', () => {
    const { boardDir, ctx, bindingRevision } = setupBoard();
    const { task } = createTaskInStore(ctx, {
      nodeId: GROUP_A,
      title: 'Nudge target',
      assignee: { appId: EXEC_APP, name: 'Exec' },
      now: '2026-11-26T10:00:00+08:00',
    });

    const claimInput = {
      turnId: 'turn_z',
      requestId: 'req_z',
      ref: task.ref,
      targetChatId: GROUP_A,
      mentionOpenIds: ['ou_exec'],
      bodyText: 'please follow up',
      by: 'owner' as const,
      expectedBindingRevision: bindingRevision,
      now: '2026-11-26T10:05:00+08:00',
    };
    const claimed = claimNudgeSend(ctx, claimInput);
    expect(claimed.action).toBe('send');
    const requestKey = buildNudgeRequestKey('turn_z', 'req_z');

    // Empty / whitespace message IDs are rejected before persisting `confirmed`.
    expect(captureErrorCode(() => confirmNudgeSent(ctx, { requestKey, feishuMessageId: '' })))
      .toBe('secretary_state_corrupt');
    expect(captureErrorCode(() => confirmNudgeSent(ctx, { requestKey, feishuMessageId: '   \t\n ' })))
      .toBe('secretary_state_corrupt');
    expect(loadSecretaryState(ctx).pendingNudges[0]?.state).toBe('sent_unknown');

    // Simulate a historical zombie `confirmed` entry persisted with blank feishuMessageId.
    const rawState = JSON.parse(readFileSync(stateFilePath(boardDir), 'utf8'));
    rawState.pendingNudges[0].state = 'confirmed';
    rawState.pendingNudges[0].feishuMessageId = '';
    writeFileSync(stateFilePath(boardDir), `${JSON.stringify(rawState, null, 2)}\n`, 'utf8');

    // Retry MUST NOT fall through to `not_attempted` takeover (`action: 'send'`)!
    const retry = claimNudgeSend(ctx, { ...claimInput, now: '2026-11-26T12:00:00+08:00' });
    expect(retry.action).toBe('delivery_unknown');

    // Rollback manifest surfaces the zombie confirmed entry under sentUnknown.
    const manifest = exportRollbackNudgeManifest(ctx);
    expect(manifest.sentUnknown.some(item => item.requestKey === requestKey)).toBe(true);

    // Valid whitespace-padded messageId on a fresh nudge is trimmed cleanly.
    const claim2 = claimNudgeSend(ctx, {
      ...claimInput,
      requestId: 'req_trim',
      now: '2026-11-26T12:05:00+08:00',
    });
    expect(claim2.action).toBe('send');
    const outcome = confirmNudgeSent(ctx, {
      requestKey: buildNudgeRequestKey('turn_z', 'req_trim'),
      feishuMessageId: '  om_trimmed_42  ',
    });
    expect(outcome.feishuMessageId).toBe('om_trimmed_42');
  });
});

describe('Secretary v2 store hardening: task update cross-batch replay & actorKind isolation', () => {
  it('fails closed when a close-replay archive batch is missing instead of returning a reopened batch', () => {
    const { boardDir, ctx } = setupBoard();
    const { task } = createTaskInStore(ctx, {
      nodeId: GROUP_A,
      title: 'Close-reopen replay',
      assignee: { appId: EXEC_APP, name: 'Exec' },
      now: '2026-11-26T10:00:00+08:00',
    });

    const closeRes = updateTaskInStore(ctx, {
      ref: task.ref,
      actorKind: 'owner',
      by: 'owner',
      status: 'done',
      turnId: 'turn_close',
      requestId: 'req_close',
      now: '2026-11-26T11:00:00+08:00',
    });
    const archivedItem = closeRes.archivedItem!;
    const reopened = reopenTaskInStore(ctx, {
      ref: task.ref,
      completionId: archivedItem.completionId,
      week: archivedItem.week,
      now: '2026-11-26T12:00:00+08:00',
    });
    expect(reopened.taskBatchId).not.toBe(task.taskBatchId);

    // Remove the archived close item from the weekly archive file (simulating missing/pruned archive entry).
    const weekPath = weeklyArchivePath(boardDir, archivedItem.week);
    const weekly = JSON.parse(readFileSync(weekPath, 'utf8'));
    weekly.items = [];
    writeFileSync(weekPath, `${JSON.stringify(weekly, null, 2)}\n`, 'utf8');

    // Replaying the original close request MUST fail closed rather than returning active batch B2.
    expect(captureErrorCode(() => updateTaskInStore(ctx, {
      ref: task.ref,
      actorKind: 'owner',
      by: 'owner',
      status: 'done',
      turnId: 'turn_close',
      requestId: 'req_close',
      now: '2026-11-26T12:05:00+08:00',
    }))).toBe('secretary_archive_batch_not_found');
  });

  it('rejects non-close replay carrying a stale expectedTaskBatchId across close/reopen and isolates actorKind in fingerprint', () => {
    const { ctx } = setupBoard();
    const { task } = createTaskInStore(ctx, {
      nodeId: GROUP_A,
      title: 'Batch isolation',
      assignee: { appId: EXEC_APP, name: 'Exec' },
      now: '2026-11-26T10:00:00+08:00',
    });
    const batch1 = task.taskBatchId;

    const updated = updateTaskInStore(ctx, {
      ref: task.ref,
      actorKind: 'owner',
      by: 'owner',
      note: 'owner note',
      turnId: 'turn_upd',
      requestId: 'req_upd',
      expectedTaskBatchId: batch1,
      now: '2026-11-26T10:10:00+08:00',
    });
    expect(updated.duplicate).toBe(false);

    // Different actorKind reusing the same (turnId, requestId) with identical fields -> idempotency conflict!
    expect(captureErrorCode(() => updateTaskInStore(ctx, {
      ref: task.ref,
      actorKind: 'executor_bot',
      by: `bot:${EXEC_APP}`,
      note: 'owner note',
      turnId: 'turn_upd',
      requestId: 'req_upd',
      expectedTaskBatchId: batch1,
      now: '2026-11-26T10:11:00+08:00',
    }))).toBe('secretary_idempotency_conflict');

    // Close B1 and reopen as B2.
    const closed = updateTaskInStore(ctx, {
      ref: task.ref,
      actorKind: 'owner',
      by: 'owner',
      status: 'done',
      now: '2026-11-26T11:00:00+08:00',
    });
    const reopened = reopenTaskInStore(ctx, {
      ref: task.ref,
      completionId: closed.archivedItem!.completionId,
      week: closed.archivedItem!.week,
      now: '2026-11-26T12:00:00+08:00',
    });
    expect(reopened.taskBatchId).not.toBe(batch1);

    // Late replay asserting expectedTaskBatchId = B1 MUST be rejected instead of impersonating B2.
    expect(captureErrorCode(() => updateTaskInStore(ctx, {
      ref: task.ref,
      actorKind: 'owner',
      by: 'owner',
      note: 'owner note',
      turnId: 'turn_upd',
      requestId: 'req_upd',
      expectedTaskBatchId: batch1,
      now: '2026-11-26T12:05:00+08:00',
    }))).toBe('secretary_task_batch_changed');
  });
});

describe('Secretary v2 store hardening: recovery queue & invariant schema validation', () => {
  it('rejects unknown pendingArchiveOps kind, malformed pendingNudges, invalid recentRequests week, and corrupt task fields', () => {
    const { boardDir, ctx } = setupBoard();
    const { task } = createTaskInStore(ctx, {
      nodeId: GROUP_A,
      title: 'Schema check',
      assignee: { appId: EXEC_APP, name: 'Exec' },
    });
    const clean = JSON.parse(readFileSync(stateFilePath(boardDir), 'utf8'));

    // 1. Unknown pendingArchiveOps.kind must fail closed (never fall through to reopen).
    const badOpKind = structuredClone(clean);
    badOpKind.pendingArchiveOps = [{
      opId: 'op_1',
      kind: 'purge',
      ref: task.ref,
      completionId: 'cmp_1',
      week: '2026-W48',
    }];
    expect(captureErrorCode(() => validateStateInvariants(badOpKind))).toBe('secretary_state_corrupt');

    // 2. pendingNudges missing authSnapshot / bindingRevision must fail closed instead of TypeError on recovery.
    const badNudge = structuredClone(clean);
    badNudge.pendingNudges = [{
      requestKey: 'turn_1:req_1',
      state: 'confirmed',
      feishuMessageId: 'om_1',
    }];
    expect(captureErrorCode(() => validateStateInvariants(badNudge))).toBe('secretary_state_corrupt');

    // 3. Non-array task.log or non-object task.artifacts or non-string title must fail closed.
    const badLog = structuredClone(clean);
    badLog.nodes[GROUP_A].tasks[0].log = 'not-an-array';
    expect(captureErrorCode(() => validateStateInvariants(badLog))).toBe('secretary_state_corrupt');

    const badArtifacts = structuredClone(clean);
    badArtifacts.nodes[GROUP_A].tasks[0].artifacts = [];
    expect(captureErrorCode(() => validateStateInvariants(badArtifacts))).toBe('secretary_state_corrupt');

    const badTitle = structuredClone(clean);
    badTitle.nodes[GROUP_A].tasks[0].title = 123;
    expect(captureErrorCode(() => validateStateInvariants(badTitle))).toBe('secretary_state_corrupt');

    // 4. Invalid resultWeek in recentRequests must fail closed.
    const badReqWeek = structuredClone(clean);
    badReqWeek.recentRequests = [{
      turnId: 't1',
      requestId: 'r1',
      at: '2026-11-26T10:00:00.000+08:00',
      resultRef: task.ref,
      resultCompletionId: 'cmp_1',
      resultWeek: '../state',
    }];
    expect(captureErrorCode(() => validateStateInvariants(badReqWeek))).toBe('secretary_state_corrupt');
  });
});

describe('Secretary v2 store hardening: truly lock-free peek() in clearEscalationsForOwnerActivity', () => {
  it('returns [] without acquiring .lock when no task escalation matches, and still clears under lock when one matches', () => {
    const { boardDir, ctx } = setupBoard();
    const { task } = createTaskInStore(ctx, {
      nodeId: GROUP_A,
      title: 'Normal active task',
      assignee: { appId: EXEC_APP, name: 'Exec' },
      now: '2026-11-26T10:00:00+08:00',
    });

    // Hold an active live-PID directory lock on boardDir.
    const lockDir = join(boardDir, '.lock');
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(join(lockDir, 'owner'), `${process.pid}:held-by-test:${Date.now()}\n`, { mode: 0o600 });

    // Because there is no matching waiting_you escalation, peek() returns false WITHOUT waiting for .lock!
    const started = Date.now();
    const clearedWhileLocked = clearEscalationsForOwnerActivity(ctx, {
      chatId: GROUP_A,
      isDm: false,
      messageAtMs: Date.parse('2026-11-26T10:05:00+08:00'),
      now: '2026-11-26T10:05:00+08:00',
    });
    expect(clearedWhileLocked).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(existsSync(join(lockDir, 'owner'))).toBe(true);

    // Release the test lock, arm a waiting_you escalation, and verify matching owner activity clears it normally.
    rmSync(lockDir, { recursive: true, force: true });
    updateTaskInStore(ctx, {
      ref: task.ref,
      actorKind: 'executor_bot',
      by: `bot:${EXEC_APP}`,
      status: 'waiting_you',
      note: 'need decision',
      now: '2026-11-26T10:10:00+08:00',
    });
    const cleared = clearEscalationsForOwnerActivity(ctx, {
      chatId: GROUP_A,
      isDm: false,
      messageAtMs: Date.parse('2026-11-26T10:15:00+08:00'),
      now: '2026-11-26T10:15:00+08:00',
    });
    expect(cleared).toEqual([task.ref]);
    expect(loadSecretaryState(ctx).nodes[GROUP_A]?.tasks[0]?.escalation).toBeNull();
  });

  it('fails closed on corrupt state.json instead of silently returning [] in clearEscalationsForOwnerActivity', () => {
    const { boardDir, ctx } = setupBoard();
    writeFileSync(stateFilePath(boardDir), '{corrupt json', 'utf8');
    expect(captureErrorCode(() => clearEscalationsForOwnerActivity(ctx, {
      chatId: GROUP_A,
      isDm: false,
      messageAtMs: Date.now(),
    }))).toBe('secretary_state_corrupt');
  });
});
