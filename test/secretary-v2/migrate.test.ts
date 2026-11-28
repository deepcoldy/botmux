import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabaseSyncNow } from '../../src/services/sqlite-compat.js';
import {
  loadArchivedItems,
  loadSecretaryState,
  runMaintenanceSweep,
  runSecretaryV2Migration,
  SecretaryV2Error,
  updateTaskInStore,
} from '../../src/secretary-v2/index.js';

const tmpDirs: string[] = [];
function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'secv2-migrate-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Secretary v2 migration (strict autoCompleteAfter, safe rerun, per-owner v1 board isolation, quarantine breakdown)', () => {
  it('quarantines conflicts by source, rejects invalid autoCompleteAfter without enabling auto-close, isolates v1 summaries by owner, and protects live v2 on rerun', () => {
    const dataDir = makeDataDir();
    const bindingsDb = openDatabaseSyncNow(join(dataDir, 'secretary-bindings.sqlite'))!;
    bindingsDb.exec('CREATE TABLE secretary_bindings(identity_key TEXT PRIMARY KEY, payload TEXT NOT NULL)');
    // Owner A (on_vogel) on Allay — resolved via resolveUnionId (like real s40 SQLite which lacks ownerUnionId!)
    bindingsDb.prepare('INSERT INTO secretary_bindings VALUES (?, ?)').run(
      'tenant1::cli_allay::ou_vogel',
      JSON.stringify({
        bindingId: 'bind_allay_vogel',
        botAppId: 'cli_allay',
        ownerOpenId: 'ou_vogel',
        dmChatId: 'oc_dm_allay',
        status: 'on',
        revision: 2,
      }),
    );
    // Owner B (on_other) on another secretary bot sharing chat oc_group1
    bindingsDb.prepare('INSERT INTO secretary_bindings VALUES (?, ?)').run(
      'tenant1::cli_other_sec::ou_other',
      JSON.stringify({
        bindingId: 'bind_other',
        botAppId: 'cli_other_sec',
        ownerOpenId: 'ou_other',
        ownerUnionId: 'on_other',
        dmChatId: 'oc_dm_other',
        status: 'on',
        revision: 1,
      }),
    );
    // Multi-owner conflict on cli_conflict -> must quarantine BOTH
    bindingsDb.prepare('INSERT INTO secretary_bindings VALUES (?, ?)').run(
      'tenant1::cli_conflict::ou_u1',
      JSON.stringify({ bindingId: 'bind_c1', botAppId: 'cli_conflict', ownerOpenId: 'ou_u1', ownerUnionId: 'on_u1', dmChatId: 'oc_dm1' }),
    );
    bindingsDb.prepare('INSERT INTO secretary_bindings VALUES (?, ?)').run(
      'tenant1::cli_conflict::ou_u2',
      JSON.stringify({ bindingId: 'bind_c2', botAppId: 'cli_conflict', ownerOpenId: 'ou_u2', ownerUnionId: 'on_u2', dmChatId: 'oc_dm2' }),
    );
    // Missing unionId -> must quarantine
    bindingsDb.prepare('INSERT INTO secretary_bindings VALUES (?, ?)').run(
      'tenant1::cli_nounion::ou_u3',
      JSON.stringify({ bindingId: 'bind_nu', botAppId: 'cli_nounion', ownerOpenId: 'ou_u3', dmChatId: 'oc_dm3' }),
    );
    bindingsDb.close();

    // Per-owner v1 board projections for BOTH on_vogel AND on_other referencing the SAME chatId `oc_group1`!
    mkdirSync(join(dataDir, 'secretary-board', 'on_vogel'), { recursive: true });
    writeFileSync(
      join(dataDir, 'secretary-board', 'on_vogel', 'active.json'),
      JSON.stringify({
        version: 1,
        owner: 'on_vogel',
        chats: [
          {
            chatId: 'oc_group1',
            name: 'Vogel Group 1',
            summary: 'VOGEL_PRIVATE_CHAT_SUMMARY',
            topics: {
              om_top1: { title: 'Vogel Topic 1', summary: 'VOGEL_TOPIC_1_SUMMARY' },
            },
          },
        ],
      }),
    );
    mkdirSync(join(dataDir, 'secretary-board', 'on_other'), { recursive: true });
    writeFileSync(
      join(dataDir, 'secretary-board', 'on_other', 'active.json'),
      JSON.stringify({
        version: 1,
        owner: 'on_other',
        chats: [
          {
            chatId: 'oc_group1',
            name: 'Other Owner Group 1',
            summary: 'OTHER_OWNER_SECRET_SUMMARY',
            topics: {
              om_top1: { title: 'Other Topic', summary: 'OTHER_OWNER_TOPIC_SUMMARY' },
            },
          },
        ],
      }),
    );

    const tasksDb = openDatabaseSyncNow(join(dataDir, 'group-secretary-tasks.sqlite'))!;
    tasksDb.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY, app_id TEXT NOT NULL, chat_id TEXT NOT NULL, payload TEXT NOT NULL)');
    tasksDb.exec('CREATE TABLE group_tasks(id TEXT PRIMARY KEY, app_id TEXT NOT NULL, chat_id TEXT NOT NULL, payload TEXT NOT NULL)');
    // 1. Legacy delivered task WITHOUT autoCompleteAfter -> MUST NOT be auto-closed!
    tasksDb.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?)').run(
      'legacy_delivered_no_auto',
      'cli_allay',
      'oc_group1',
      JSON.stringify({
        id: 'legacy_delivered_no_auto',
        scope: 'topic',
        chatId: 'oc_group1',
        topicId: 'om_top1',
        boardTitle: 'Old waiting acceptance',
        state: 'delivered',
        executor: { botAppId: 'cli_alex', name: 'Alex' },
        deliveredAt: '2026-11-20T10:00:00+08:00',
        autoCompleteAfter: null,
        personal: { bindingId: 'bind_allay_vogel' },
      }),
    );
    // 2. Legacy delivered task WITH rollover date string `"2026-02-30"` -> MUST NOT become March 2 deadline!
    tasksDb.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?)').run(
      'legacy_delivered_rollover_date',
      'cli_allay',
      'oc_group1',
      JSON.stringify({
        id: 'legacy_delivered_rollover_date',
        scope: 'group',
        chatId: 'oc_group1',
        boardTitle: 'Rollover date string task',
        state: 'delivered',
        executor: { botAppId: 'cli_alex', name: 'Alex' },
        deliveredAt: '2026-11-20T10:00:00+08:00',
        updatedAt: '2026-11-20T10:00:00+08:00',
        autoCompleteAfter: '2026-02-30',
        personal: { bindingId: 'bind_allay_vogel' },
      }),
    );
    // 2b. Legacy delivered task WITH plain date string `"2026-11-26"` -> s40 only consumes numeric epoch ms!
    tasksDb.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?)').run(
      'legacy_delivered_plain_date',
      'cli_allay',
      'oc_group1',
      JSON.stringify({
        id: 'legacy_delivered_plain_date',
        scope: 'group',
        chatId: 'oc_group1',
        boardTitle: 'Plain date string task',
        state: 'delivered',
        executor: { botAppId: 'cli_alex', name: 'Alex' },
        deliveredAt: '2026-11-20T10:00:00+08:00',
        updatedAt: '2026-11-20T10:00:00+08:00',
        autoCompleteAfter: '2026-11-26',
        personal: { bindingId: 'bind_allay_vogel' },
      }),
    );
    // 3. Legacy delivered task WITH valid s40 numeric epoch ms -> preserves deadline!
    tasksDb.prepare('INSERT INTO group_tasks VALUES (?, ?, ?, ?)').run(
      'legacy_delivered_with_auto',
      'cli_allay',
      'oc_group2',
      JSON.stringify({
        id: 'legacy_delivered_with_auto',
        scope: 'group',
        chatId: 'oc_group2',
        boardTitle: 'Has valid epoch ms deadline',
        state: 'delivered',
        executor: { botAppId: 'cli_steve', name: 'Steve' },
        deliveredAt: '2026-11-25T10:00:00+08:00',
        autoCompleteAfter: Date.parse('2026-11-26T10:00:00+08:00'),
        personal: { bindingId: 'bind_allay_vogel' },
      }),
    );
    // 4. Other owner's task in SAME oc_group1 (must get OTHER_OWNER summaries, NEVER Vogel's!)
    tasksDb.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?)').run(
      'other_owner_task',
      'cli_other_sec',
      'oc_group1',
      JSON.stringify({
        id: 'other_owner_task',
        scope: 'group',
        chatId: 'oc_group1',
        boardTitle: 'Other task',
        state: 'in_progress',
        executor: { botAppId: 'cli_alex', name: 'Alex' },
        personal: { bindingId: 'bind_other' },
      }),
    );
    // 5. Unowned legacy group-secretary task (no personal.bindingId) -> quarantined!
    tasksDb.prepare('INSERT INTO group_tasks VALUES (?, ?, ?, ?)').run(
      'legacy_unowned',
      'cli_allay',
      'oc_group_old',
      JSON.stringify({
        id: 'legacy_unowned',
        scope: 'group',
        chatId: 'oc_group_old',
        title: 'Old group secretary task',
        state: 'in_progress',
      }),
    );
    tasksDb.close();

    const resolveVogel = (appId: string, openId: string) =>
      appId === 'cli_allay' && openId === 'ou_vogel' ? 'on_vogel' : null;

    // Dry-run: check separate quarantineBySource + field-level reconciliation!
    const dry = runSecretaryV2Migration({
      dataDir,
      dryRun: true,
      resolveUnionId: resolveVogel,
      now: '2026-11-26T15:00:00+08:00',
    });
    expect(existsSync(join(dataDir, 'secretary-v2'))).toBe(false);
    expect(dry.migrated.bindingsCount).toBe(2);
    expect(dry.quarantineBySource.bindings).toBe(3); // 2 conflict + 1 missing union
    expect(dry.quarantineBySource.tasks).toBe(2);    // 2 invalid_auto_complete_after ("2026-02-30" + "2026-11-26")
    expect(dry.quarantineBySource.group_tasks).toBe(1); // 1 unowned_legacy_group_task
    expect(dry.quarantineByReason.invalid_auto_complete_after).toBe(2);

    const vogelRecon = dry.migrated.boards.find(b => b.ownerUnionId === 'on_vogel')!;
    expect(vogelRecon.importedChatSummaries).toBe(1);
    expect(vogelRecon.importedTopicSummaries).toBe(1);
    expect(vogelRecon.preservedAutoCompleteCount).toBe(1);
    expect(vogelRecon.invalidAutoCompleteAfterCount).toBe(2);

    // Real publish
    const pub = runSecretaryV2Migration({
      dataDir,
      dryRun: false,
      resolveUnionId: resolveVogel,
      now: '2026-11-26T15:00:00+08:00',
    });
    expect(pub.skippedExisting).toBe(false);
    expect(pub.publishedDir).toBe(join(dataDir, 'secretary-v2'));

    // Verify per-owner isolation of v1 chat + topic summaries!
    const vogelCtx = { dataDir, secretaryAppId: 'cli_allay', ownerUnionId: 'on_vogel' };
    const otherCtx = { dataDir, secretaryAppId: 'cli_other_sec', ownerUnionId: 'on_other' };
    const vogelState = loadSecretaryState(vogelCtx);
    const otherState = loadSecretaryState(otherCtx);

    expect(vogelState.nodes['oc_group1'].summary).toBe('VOGEL_PRIVATE_CHAT_SUMMARY');
    expect(vogelState.nodes['oc_group1/om_top1'].summary).toBe('VOGEL_TOPIC_1_SUMMARY');
    expect(vogelState.nodes['oc_group1/om_top1'].name).toBe('Vogel Topic 1');
    expect(otherState.nodes['oc_group1'].summary).toBe('OTHER_OWNER_SECRET_SUMMARY');
    expect(otherState.nodes['oc_group1'].summary).not.toContain('VOGEL');

    // Verify BOTH string-date tasks ("2026-02-30" and "2026-11-26") have autoCompleteAfter=null and are NOT auto-closed!
    expect(vogelState.nodes['oc_group1'].tasks).toHaveLength(2);
    for (const t of vogelState.nodes['oc_group1'].tasks) {
      expect(t.autoCompleteAfter).toBeNull();
    }
    const noAutoTask = vogelState.nodes['oc_group1/om_top1'].tasks[0];
    const validAutoTask = vogelState.nodes['oc_group2'].tasks[0];
    expect(noAutoTask.autoCompleteAfter).toBeNull();
    expect(validAutoTask.autoCompleteAfter).toBeTruthy();

    const sweep = runMaintenanceSweep(vogelCtx, { now: '2026-11-30T15:00:00+08:00' });
    expect(sweep.autoCompletedRefs).toEqual([validAutoTask.ref]);
    expect(loadSecretaryState(vogelCtx).nodes['oc_group1'].tasks).toHaveLength(2);
    expect(loadSecretaryState(vogelCtx).nodes['oc_group1/om_top1'].tasks).toHaveLength(1);

    // Advance live v2 state: owner closes first oc_group1 task -> done!
    const badAutoTask = vogelState.nodes['oc_group1'].tasks[0];
    updateTaskInStore(vogelCtx, {
      ref: badAutoTask.ref,
      actorKind: 'owner',
      by: 'owner',
      status: 'done',
      now: '2026-11-30T16:00:00+08:00',
    });
    expect(loadArchivedItems(vogelCtx)).toHaveLength(2);
    expect(loadSecretaryState(vogelCtx).nodes['oc_group1'].tasks).toHaveLength(1);

    // 1. Safe idempotent rerun with SAME SQLite + SAME identity mapping -> skippedExisting=true,
    // replays ORIGINAL non-zero reconciliation & quarantine (NO fake zeros!), preserves live v2 `done`!
    const rerunSame = runSecretaryV2Migration({
      dataDir,
      dryRun: false,
      resolveUnionId: resolveVogel,
      now: '2026-11-30T17:00:00+08:00',
    });
    expect(rerunSame.skippedExisting).toBe(true);
    const replayedVogel = rerunSame.migrated.boards.find(b => b.ownerUnionId === 'on_vogel')!;
    expect(replayedVogel.activeTasks).toBe(4);
    expect(replayedVogel.invalidAutoCompleteAfterCount).toBe(2);
    expect(rerunSame.quarantineByReason.invalid_auto_complete_after).toBe(2);
    expect(loadSecretaryState(vogelCtx).nodes['oc_group1'].tasks).toHaveLength(1);
    expect(loadArchivedItems(vogelCtx)).toHaveLength(2);

    // 2. Rerun with SAME SQLite but CORRECTED open_id -> union_id mapping -> MUST NOT return skippedExisting!
    try {
      runSecretaryV2Migration({
        dataDir,
        dryRun: false,
        resolveUnionId: (appId, openId) =>
          appId === 'cli_allay' && openId === 'ou_vogel' ? 'on_vogel_corrected' : null,
        now: '2026-11-30T17:02:00+08:00',
      });
      expect.unreachable();
    } catch (err) {
      expect((err as SecretaryV2Error).code).toBe('secretary_migration_target_exists');
    }

    // 3. Rerun with CHANGED legacy SQLite against existing v2 -> REFUSED (`secretary_migration_target_exists`)!
    const tasksDb2 = openDatabaseSyncNow(join(dataDir, 'group-secretary-tasks.sqlite'))!;
    tasksDb2.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?)').run(
      'extra_row_after_cutover',
      'cli_allay',
      'oc_group1',
      JSON.stringify({ id: 'extra_row_after_cutover', chatId: 'oc_group1', state: 'in_progress', personal: { bindingId: 'bind_allay_vogel' } }),
    );
    tasksDb2.close();
    try {
      runSecretaryV2Migration({
        dataDir,
        dryRun: false,
        resolveUnionId: resolveVogel,
        now: '2026-11-30T17:05:00+08:00',
      });
      expect.unreachable();
    } catch (err) {
      expect((err as SecretaryV2Error).code).toBe('secretary_migration_target_exists');
    }
    // Live v2 state remains 100% untouched!
    expect(loadSecretaryState(vogelCtx).nodes['oc_group1'].tasks).toHaveLength(1);
    expect(loadArchivedItems(vogelCtx)).toHaveLength(2);
  });
});
