import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  attachNodeParent,
  archiveIndexPath,
  archiveNodeInStore,
  boardDirFor,
  boardMarkdownPath,
  createTaskInStore,
  disableBinding,
  enableBinding,
  ensureNodeInStore,
  isDescendantOrSelf,
  loadArchivedItems,
  loadSecretaryState,
  rebuildSecretaryProjections,
  reopenTaskInStore,
  runMaintenanceSweep,
  SecretaryV2Error,
  stateFilePath,
  updateNodeSummaryInStore,
  updateTaskInStore,
  weeklyArchivePath,
  withDirLock,
  type FaultPoint,
} from '../../src/secretary-v2/index.js';

const tmpDirs: string[] = [];
function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'secv2-store-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Secretary v2 bindings, keyspace, tree invariants, and single-commit archive faults', () => {
  it('isolates keyspace by (secretaryAppId, ownerUnionId) and rejects conflicting owners or dmChatId mismatch', () => {
    const dataDir = makeDataDir();
    const b1 = enableBinding(dataDir, {
      secretaryAppId: 'cli_allay',
      ownerUnionId: 'on_vogel',
      ownerOpenId: 'ou_vogel_1',
      dmChatId: 'oc_dm_allay',
    });
    const b2 = enableBinding(dataDir, {
      secretaryAppId: 'cli_second_sec',
      ownerUnionId: 'on_vogel',
      ownerOpenId: 'ou_vogel_2',
      dmChatId: 'oc_dm_second',
    });
    expect(b1.revision).toBe(1);
    expect(b2.revision).toBe(1);

    // Same owner bound to two secretaries -> completely independent rootIds and state files!
    const s1 = loadSecretaryState(
      { dataDir, secretaryAppId: 'cli_allay', ownerUnionId: 'on_vogel' },
      { initIfMissing: { dmChatId: 'oc_dm_allay' } },
    );
    const s2 = loadSecretaryState(
      { dataDir, secretaryAppId: 'cli_second_sec', ownerUnionId: 'on_vogel' },
      { initIfMissing: { dmChatId: 'oc_dm_second' } },
    );
    expect(s1.rootId).toBe('oc_dm_allay');
    expect(s2.rootId).toBe('oc_dm_second');

    // Conflicting owner on already-bound appId is rejected (never silently overwritten), even when off!
    expect(() => enableBinding(dataDir, {
      secretaryAppId: 'cli_allay',
      ownerUnionId: 'on_intruder',
      ownerOpenId: 'ou_intruder',
      dmChatId: 'oc_dm_intruder',
    })).toThrowError(SecretaryV2Error);

    const off = disableBinding(dataDir, { secretaryAppId: 'cli_allay', ownerUnionId: 'on_vogel' });
    expect(off.status).toBe('off');
    expect(off.revision).toBe(2);

    try {
      enableBinding(dataDir, {
        secretaryAppId: 'cli_allay',
        ownerUnionId: 'on_intruder',
        ownerOpenId: 'ou_intruder',
        dmChatId: 'oc_dm_intruder',
      });
      expect.unreachable();
    } catch (err) {
      expect((err as SecretaryV2Error).code).toBe('secretary_already_bound_to_other_owner');
    }

    // Re-enabling same owner with mismatched dmChatId is rejected
    try {
      enableBinding(dataDir, {
        secretaryAppId: 'cli_allay',
        ownerUnionId: 'on_vogel',
        ownerOpenId: 'ou_vogel_1',
        dmChatId: 'oc_dm_different',
      });
      expect.unreachable();
    } catch (err) {
      expect((err as SecretaryV2Error).code).toBe('secretary_dm_chat_mismatch');
    }
  });

  it('enforces topic-as-leaf hoisting, cycle prevention, full subtree depth check, and zero-reparent archival', () => {
    const dataDir = makeDataDir();
    enableBinding(dataDir, {
      secretaryAppId: 'cli_allay',
      ownerUnionId: 'on_vogel',
      ownerOpenId: 'ou_vogel',
      dmChatId: 'oc_dm',
    });
    const ctx = { dataDir, secretaryAppId: 'cli_allay', ownerUnionId: 'on_vogel' };

    const gA = ensureNodeInStore(ctx, { kind: 'group', chatId: 'oc_A', name: 'Group A' });
    const t1 = ensureNodeInStore(ctx, { kind: 'topic', chatId: 'oc_A', topicId: 'om_t1', name: 'Topic 1' });
    expect(t1.parentId).toBe('oc_A');

    // Group created from inside topic T1 hoists to T1's parent group (oc_A) with originTopicId
    const gB = ensureNodeInStore(ctx, { kind: 'group', chatId: 'oc_B', parentId: t1.id, name: 'Group B' });
    expect(gB.parentId).toBe('oc_A');
    expect(gB.originTopicId).toBe('om_t1');

    // Archiving parent group A does NOT reparent B; ancestry walk passes through archived A!
    archiveNodeInStore(ctx, { nodeId: gA.id });
    const state = loadSecretaryState(ctx);
    expect(state.nodes['oc_A'].archived).toBe(true);
    expect(state.nodes['oc_B'].parentId).toBe('oc_A');
    expect(isDescendantOrSelf(state.nodes, 'oc_B', 'oc_dm')).toBe(true);

    // Cycle detection on attach
    expect(() => attachNodeParent(ctx, { targetNodeId: 'oc_A', newParentId: 'oc_B' })).toThrowError(/cycle/);

    // Full subtree depth check: build chain of depth 15, then try attaching a 2-level subtree under leaf -> exceeds 16!
    let prev = 'oc_dm';
    for (let i = 1; i <= 15; i++) {
      const n = ensureNodeInStore(ctx, { kind: 'group', chatId: `oc_d${i}`, parentId: prev, name: `D${i}` });
      prev = n.id;
    }
    const subRoot = ensureNodeInStore(ctx, { kind: 'group', chatId: 'oc_sub0', parentId: 'oc_dm', name: 'Sub0' });
    ensureNodeInStore(ctx, { kind: 'group', chatId: 'oc_sub1', parentId: subRoot.id, name: 'Sub1' });
    // depth(oc_d15)=15, height(oc_sub0)=1 -> 15 + 1 + 1 = 17 > 16!
    try {
      attachNodeParent(ctx, { targetNodeId: 'oc_sub0', newParentId: 'oc_d15' });
      expect.unreachable();
    } catch (err) {
      expect((err as SecretaryV2Error).code).toBe('secretary_tree_depth_exceeded');
    }
  });

  it('recovers cleanly from crash fault injection across BOTH close and reopen (including consecutive same-week reopens)', () => {
    const dataDir = makeDataDir();
    enableBinding(dataDir, {
      secretaryAppId: 'cli_allay',
      ownerUnionId: 'on_vogel',
      ownerOpenId: 'ou_vogel',
      dmChatId: 'oc_dm',
    });
    const baseCtx = { dataDir, secretaryAppId: 'cli_allay', ownerUnionId: 'on_vogel' };
    ensureNodeInStore(baseCtx, { kind: 'group', chatId: 'oc_A', name: 'Group A' });
    const now1 = '2026-11-26T10:00:00+08:00';
    const { task } = createTaskInStore(baseCtx, {
      nodeId: 'oc_A',
      title: 'Fix bug',
      assignee: { appId: 'cli_alex', name: 'Alex' },
      note: 'initial',
      now: now1,
    });
    const batch1 = task.taskBatchId;

    // 1. Fault on close: crash AFTER state.json rename, BEFORE weekly archive write!
    const crashBeforeArchive = {
      ...baseCtx,
      faults: {
        onPoint(pt: FaultPoint) {
          if (pt === 'before_archive_write') throw new Error('INJECTED_CRASH_BEFORE_ARCHIVE');
        },
      },
    };
    expect(() => updateTaskInStore(crashBeforeArchive, {
      ref: task.ref,
      actorKind: 'owner',
      by: 'owner',
      status: 'done',
      note: 'first close',
      now: '2026-11-26T11:00:00+08:00',
    })).toThrow('INJECTED_CRASH_BEFORE_ARCHIVE');

    // On restart/load, recovery automatically flushes pendingArchiveOps into weekly archive!
    const recoveredAfterClose = loadSecretaryState(baseCtx);
    expect(recoveredAfterClose.pendingArchiveOps).toHaveLength(0);
    expect(recoveredAfterClose.nodes['oc_A'].tasks).toHaveLength(0);
    const archived1 = loadArchivedItems(baseCtx);
    expect(archived1).toHaveLength(1);
    const cmp1 = archived1[0].completionId;
    expect(archived1[0].task.status).toBe('done');
    expect(archived1[0].reopenedAt).toBeUndefined();

    // 2. Fault on reopen: crash AFTER archive fsync, BEFORE clearing pendingArchiveOps!
    const crashBeforeClear = {
      ...baseCtx,
      faults: {
        onPoint(pt: FaultPoint) {
          if (pt === 'after_archive_fsync_before_clear') throw new Error('INJECTED_CRASH_BEFORE_CLEAR');
        },
      },
    };
    expect(() => reopenTaskInStore(crashBeforeClear, {
      ref: task.ref,
      completionId: cmp1,
      week: archived1[0].week,
      note: 'found edge case',
      now: '2026-11-26T12:00:00+08:00',
    })).toThrow('INJECTED_CRASH_BEFORE_CLEAR');

    // Recovery replays idempotently without conflict, clears queue, preserves fresh taskBatchId!
    const recoveredAfterReopen = loadSecretaryState(baseCtx);
    expect(recoveredAfterReopen.pendingArchiveOps).toHaveLength(0);
    expect(recoveredAfterReopen.nodes['oc_A'].tasks).toHaveLength(1);
    const active2 = recoveredAfterReopen.nodes['oc_A'].tasks[0];
    expect(active2.ref).toBe(task.ref);
    expect(active2.taskBatchId).not.toBe(batch1);

    // Original completion batch has reopenedAt set and original summary/status intact
    const archivedAfterReopen = loadArchivedItems(baseCtx);
    expect(archivedAfterReopen).toHaveLength(1);
    expect(archivedAfterReopen[0].reopenedAt).toBeDefined();
    expect(archivedAfterReopen[0].reopenedBy).toBe('owner');
    expect(archivedAfterReopen[0].task.status).toBe('done');

    // 3. Second close in the SAME week & SAME status (`done`) -> distinct completionId!
    const close2 = updateTaskInStore(baseCtx, {
      ref: task.ref,
      actorKind: 'owner',
      by: 'owner',
      status: 'done',
      note: 'second close',
      now: '2026-11-26T13:00:00+08:00',
    });
    expect(close2.archivedItem?.completionId).not.toBe(cmp1);
    const archived2 = loadArchivedItems(baseCtx);
    expect(archived2).toHaveLength(2);
    expect(archived2.find(i => i.completionId === cmp1)?.reopenedAt).toBeDefined();
    expect(archived2.find(i => i.completionId === close2.archivedItem!.completionId)?.reopenedAt).toBeUndefined();

    // 4. Delete index.json & board.md and verify clean independent rebuild
    const bDir = boardDirFor(dataDir, 'cli_allay', 'on_vogel');
    unlinkSync(archiveIndexPath(bDir));
    unlinkSync(boardMarkdownPath(bDir));
    const rebuilt = rebuildSecretaryProjections(baseCtx);
    expect(rebuilt.weeks[archived1[0].week].count).toBe(2);
    expect(existsSync(boardMarkdownPath(bDir))).toBe(true);

    // 5. Corrupt JSON fails closed and does NOT overwrite state
    writeFileSync(weeklyArchivePath(bDir, archived1[0].week), '{bad json', 'utf8');
    expect(() => loadArchivedItems(baseCtx)).toThrowError(SecretaryV2Error);
    writeFileSync(stateFilePath(bDir), '{bad state', 'utf8');
    expect(() => loadSecretaryState(baseCtx)).toThrowError(SecretaryV2Error);
  });

  it('distinguishes deliberate identical-text writes from same-requestId retries and enforces 24h auto-complete guardrails', () => {
    const dataDir = makeDataDir();
    enableBinding(dataDir, {
      secretaryAppId: 'cli_allay',
      ownerUnionId: 'on_vogel',
      ownerOpenId: 'ou_vogel',
      dmChatId: 'oc_dm',
    });
    const ctx = { dataDir, secretaryAppId: 'cli_allay', ownerUnionId: 'on_vogel' };
    ensureNodeInStore(ctx, { kind: 'group', chatId: 'oc_A', name: 'Group A' });

    const { task: t1 } = createTaskInStore(ctx, {
      nodeId: 'oc_A',
      title: 'Task 1',
      assignee: { appId: 'cli_alex', name: 'Alex' },
      turnId: 'turn_1',
      requestId: 'req_create_1',
      now: '2026-11-26T10:00:00+08:00',
    });
    // Same (turnId, requestId) -> idempotent duplicate
    const dup = createTaskInStore(ctx, {
      nodeId: 'oc_A',
      title: 'Task 1',
      assignee: { appId: 'cli_alex', name: 'Alex' },
      turnId: 'turn_1',
      requestId: 'req_create_1',
      now: '2026-11-26T10:00:01+08:00',
    });
    expect(dup.duplicate).toBe(true);
    expect(dup.task.ref).toBe(t1.ref);

    // Two deliberate updates with identical text in same turn (different requestId) -> BOTH recorded!
    updateTaskInStore(ctx, {
      ref: t1.ref,
      actorKind: 'owner',
      by: 'owner',
      note: 'pinged again',
      turnId: 'turn_1',
      requestId: 'req_note_1',
      now: '2026-11-26T10:05:00+08:00',
    });
    updateTaskInStore(ctx, {
      ref: t1.ref,
      actorKind: 'owner',
      by: 'owner',
      note: 'pinged again',
      turnId: 'turn_1',
      requestId: 'req_note_2',
      now: '2026-11-26T10:06:00+08:00',
    });
    expect(loadSecretaryState(ctx).nodes['oc_A'].tasks[0].log).toHaveLength(2);

    // Mark delivered -> sets deliveredAt & autoCompleteAfter (+24h)
    updateTaskInStore(ctx, {
      ref: t1.ref,
      actorKind: 'executor_bot',
      by: 'bot:cli_alex',
      status: 'delivered',
      note: 'done',
      now: '2026-11-26T12:00:00+08:00',
    });

    // Executor bot & schedule CANNOT revoke delivered or reset autoCompleteAfter!
    for (const role of ['executor_bot', 'schedule'] as const) {
      expect(() => updateTaskInStore(ctx, {
        ref: t1.ref,
        actorKind: role,
        by: role === 'schedule' ? 'schedule' : 'bot:cli_alex',
        status: 'doing',
        now: '2026-11-26T13:00:00+08:00',
      })).toThrowError(/delivered/);
      expect(() => updateTaskInStore(ctx, {
        ref: t1.ref,
        actorKind: role,
        by: role === 'schedule' ? 'schedule' : 'bot:cli_alex',
        status: 'delivered',
        now: '2026-11-26T14:00:00+08:00',
      })).toThrowError(/delivered/);
    }

    // Owner objection committed BEFORE 24h blocks auto-complete!
    updateTaskInStore(ctx, {
      ref: t1.ref,
      actorKind: 'owner',
      by: 'owner',
      status: 'doing',
      note: 'please add test',
      now: '2026-11-26T15:00:00+08:00',
    });
    const sweepAfterObj = runMaintenanceSweep(ctx, { now: '2026-11-27T15:00:00+08:00' });
    expect(sweepAfterObj.autoCompletedRefs).toEqual([]);

    // Re-deliver, pause binding before 24h -> sweep does NOT close while off, then resumes & catches up when on!
    updateTaskInStore(ctx, {
      ref: t1.ref,
      actorKind: 'executor_bot',
      by: 'bot:cli_alex',
      status: 'delivered',
      note: 'added test',
      now: '2026-11-27T16:00:00+08:00',
    });
    disableBinding(dataDir, { secretaryAppId: 'cli_allay', ownerUnionId: 'on_vogel' });
    expect(runMaintenanceSweep(ctx, { now: '2026-11-28T17:00:00+08:00' }).autoCompletedRefs).toEqual([]);

    enableBinding(dataDir, {
      secretaryAppId: 'cli_allay',
      ownerUnionId: 'on_vogel',
      ownerOpenId: 'ou_vogel',
      dmChatId: 'oc_dm',
    });
    const catchUp = runMaintenanceSweep(ctx, { now: '2026-11-28T17:01:00+08:00' });
    expect(catchUp.autoCompletedRefs).toEqual([t1.ref]);
    expect(loadArchivedItems(ctx)[0].task.status).toBe('done');
  });
});

describe('Secretary v2 review fixes: persistence failure semantics', () => {
  function boundCtx() {
    const dataDir = makeDataDir();
    enableBinding(dataDir, { secretaryAppId: 'cli_sec', ownerUnionId: 'on_owner', ownerOpenId: 'ou_owner', dmChatId: 'oc_dm' });
    const ctx = { dataDir, secretaryAppId: 'cli_sec', ownerUnionId: 'on_owner' };
    loadSecretaryState(ctx, { initIfMissing: { dmChatId: 'oc_dm' } });
    return ctx;
  }

  it('treats a JSON literal null bindings.json / state.json as corrupt instead of missing', () => {
    const ctx = boundCtx();
    const { task } = createTaskInStore(ctx, { nodeId: 'oc_dm', title: 'keep me', assignee: { appId: 'cli_exec', name: 'Exec' } });

    const statePath = stateFilePath(boardDirFor(ctx.dataDir, 'cli_sec', 'on_owner'));
    writeFileSync(statePath, 'null\n');
    expect(() => ensureNodeInStore(ctx, { kind: 'group', chatId: 'oc_A', name: 'A' })).toThrowError(/corrupt/);
    expect(() => loadSecretaryState(ctx, { initIfMissing: { dmChatId: 'oc_dm' } })).toThrowError(/corrupt/);
    expect(readFileSync(statePath, 'utf8')).toBe('null\n');
    expect(task.ref).toBeTruthy();

    const bindingsPath = join(ctx.dataDir, 'secretary-v2', 'bindings.json');
    expect(existsSync(bindingsPath)).toBe(true);
    writeFileSync(bindingsPath, 'null\n');
    expect(() => enableBinding(ctx.dataDir, {
      secretaryAppId: 'cli_sec', ownerUnionId: 'on_intruder', ownerOpenId: 'ou_intruder', dmChatId: 'oc_dm_intruder',
    })).toThrowError(/corrupt/);
    expect(readFileSync(bindingsPath, 'utf8')).toBe('null\n');
  });

  it('does not report a committed task create/update as failed when only the derived board.md rename fails', () => {
    const ctx = boundCtx();
    const boardDir = boardDirFor(ctx.dataDir, 'cli_sec', 'on_owner');
    // board.md 变成非空目录：派生投影的 rename 必然失败，权威 state.json 不受影响。
    rmSync(boardMarkdownPath(boardDir), { force: true });
    mkdirSync(join(boardMarkdownPath(boardDir), 'blocker'), { recursive: true });
    const input = { nodeId: 'oc_dm', title: 'only once', assignee: { appId: 'cli_exec', name: 'Exec' }, turnId: 'turn_p', requestId: 'req_p' };
    const first = createTaskInStore(ctx, input);
    expect(first.duplicate).toBe(false);
    const updated = updateTaskInStore(ctx, { ref: first.task.ref, actorKind: 'owner', by: 'owner', note: 'n1', turnId: 'turn_p', requestId: 'req_u' });
    expect(updated.duplicate).toBe(false);
    rmSync(boardMarkdownPath(boardDir), { recursive: true, force: true });
    expect(createTaskInStore(ctx, input).duplicate).toBe(true);
    const tasks = loadSecretaryState(ctx).nodes['oc_dm'].tasks;
    expect(tasks.map(t => t.title)).toEqual(['only once']);
    expect(tasks[0].log.map(l => l.text)).toEqual(['n1']);
  });

  it('rejects reusing a task request-id for a different create/update instead of silently returning an unrelated result', () => {
    const ctx = boundCtx();
    const base = { nodeId: 'oc_dm', assignee: { appId: 'cli_exec', name: 'Exec' }, turnId: 'turn_f' };
    const a = createTaskInStore(ctx, { ...base, title: 'A', requestId: 'k1' });
    expect(createTaskInStore(ctx, { ...base, title: 'A', requestId: 'k1' })).toMatchObject({ duplicate: true, task: { ref: a.task.ref } });
    expect(() => createTaskInStore(ctx, { ...base, title: 'B', requestId: 'k1' })).toThrowError(/different operation/);

    const upd = { ref: a.task.ref, actorKind: 'owner' as const, by: 'owner' as const, turnId: 'turn_f' };
    updateTaskInStore(ctx, { ...upd, note: 'first', requestId: 'k2' });
    expect(updateTaskInStore(ctx, { ...upd, note: 'first', requestId: 'k2' }).duplicate).toBe(true);
    let code: string | undefined;
    try { updateTaskInStore(ctx, { ...upd, note: 'second', requestId: 'k2' }); } catch (e) { code = (e as SecretaryV2Error).code; }
    expect(code).toBe('secretary_idempotency_conflict');
    // 建单用过的 key 拿去更新（或反过来）同样是冲突。
    expect(() => updateTaskInStore(ctx, { ...upd, note: 'x', requestId: 'k1' })).toThrowError(/different operation/);
    expect(() => createTaskInStore(ctx, { ...base, title: 'C', requestId: 'k2' })).toThrowError(/different operation/);

    const tasks = loadSecretaryState(ctx).nodes['oc_dm'].tasks;
    expect(tasks.map(t => t.title)).toEqual(['A']);
    expect(tasks[0].log.map(l => l.text)).toEqual(['first']);
  });
});

describe('Secretary v2 review fixes: directory lock ownership', () => {
  function staleLock(dir: string, pid: number, token: string): string {
    const lockDir = join(dir, '.lock');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, 'owner'), `${pid}:${token}:0\n`);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockDir, old, old);
    return lockDir;
  }

  it('never steals an old lock whose holder process is still alive', () => {
    const dir = makeDataDir();
    staleLock(dir, process.ppid, 'alive-holder');
    let ran = false;
    let code: string | undefined;
    try { withDirLock(dir, () => { ran = true; }, 50); } catch (e) { code = (e as SecretaryV2Error).code; }
    expect(code).toBe('secretary_lock_timeout');
    expect(ran).toBe(false);
    expect(readFileSync(join(dir, '.lock', 'owner'), 'utf8')).toContain('alive-holder');
  });

  it('takes over an old lock whose holder process is gone', () => {
    const dir = makeDataDir();
    const deadPid = spawnSync(process.execPath, ['-e', '']).pid!;
    staleLock(dir, deadPid, 'dead-holder');
    expect(withDirLock(dir, () => 'ran', 50)).toBe('ran');
    expect(existsSync(join(dir, '.lock'))).toBe(false);
  });

  it('only releases the lock it still owns', () => {
    const dir = makeDataDir();
    withDirLock(dir, () => {
      // 模拟锁在持有期间被别人接管：旧持有者退出时不得删掉新锁。
      writeFileSync(join(dir, '.lock', 'owner'), `${process.ppid}:new-holder:0\n`);
    });
    expect(readFileSync(join(dir, '.lock', 'owner'), 'utf8')).toContain('new-holder');
  });
});
