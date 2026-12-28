/**
 * Security & consistency hardening behavior tests for group-context-store:
 *  - symlink/path containment, strict permissions, handle lifecycle & LRU cap
 *  - atomic recall transaction & tombstone monotonicity / stale-edit guards
 *  - deserialization prototype-pollution defense & fail-closed payload bounds
 *  - retention parameter bounds, finite timestamp hygiene & per-chat auto-prune
 *  - read snapshot consistency & finite cursor normalization
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  _resetGroupContextStoreForTest,
  getGroupContextHead,
  getGroupContextMessage,
  groupContextDbPath,
  listGroupContextMessages,
  markGroupContextMessageDeleted,
  pruneGroupContext,
  upsertGroupContextMessage,
  type GroupContextMessageInput,
} from '../src/services/group-context-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const APP = 'cli_hardening_app';
const CHAT = 'oc_hardening_chat';
const DAY = 24 * 60 * 60_000;

let dataDir: string;
let outsideDir: string;

function msg(over: Partial<GroupContextMessageInput> & { messageId: string }): GroupContextMessageInput {
  return {
    chatId: CHAT,
    senderId: 'ou_user_1',
    senderType: 'user',
    msgType: 'text',
    text: `body ${over.messageId}`,
    createTime: Date.now(),
    resourceRefs: [],
    sourceAppId: APP,
    ...over,
  };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-grp-ctx-harden-'));
  outsideDir = mkdtempSync(join(tmpdir(), 'botmux-grp-ctx-outside-'));
  vi.stubEnv('SESSION_DATA_DIR', dataDir);
  _resetGroupContextStoreForTest();
});

afterEach(() => {
  _resetGroupContextStoreForTest();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
});

describe('软链防穿越、权限收紧与句柄治理', () => {
  it('拒绝指向外部目录的 group-context 软链，不向外部目录落盘', () => {
    const storeDir = join(dataDir, 'group-context');
    symlinkSync(outsideDir, storeDir);

    expect(() => upsertGroupContextMessage(APP, msg({ messageId: 'om_1' }))).toThrow(/unsafe store directory/i);
    expect(() => getGroupContextHead(APP, CHAT)).toThrow(/unsafe store directory/i);
    expect(readdirSync(outsideDir)).toEqual([]);
  });

  it('拒绝 group-context 路径为普通文件', () => {
    const storeDir = join(dataDir, 'group-context');
    writeFileSync(storeDir, 'not-a-dir', 'utf8');

    expect(() => upsertGroupContextMessage(APP, msg({ messageId: 'om_1' }))).toThrow(/unsafe store directory/i);
    expect(readFileSync(storeDir, 'utf8')).toBe('not-a-dir');
  });

  it('拒绝主库 .sqlite 软链，绝不覆写或修改外部目标文件权限', () => {
    const storeDir = join(dataDir, 'group-context');
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    const probe = join(outsideDir, 'probe.txt');
    writeFileSync(probe, 'sentinel-content', 'utf8');
    if (process.platform !== 'win32') chmodSync(probe, 0o644);

    const dbPath = groupContextDbPath(APP);
    symlinkSync(probe, dbPath);

    expect(() => upsertGroupContextMessage(APP, msg({ messageId: 'om_1' }))).toThrow(/unsafe database path/i);
    expect(() => getGroupContextMessage(APP, CHAT, 'om_1')).toThrow(/unsafe database path/i);
    expect(readFileSync(probe, 'utf8')).toBe('sentinel-content');
    if (process.platform !== 'win32') {
      expect(statSync(probe).mode & 0o777).toBe(0o644);
    }
  });

  it.each(['-wal', '-shm'] as const)('拒绝 %s 副文件软链，外部探针不受影响', suffix => {
    const storeDir = join(dataDir, 'group-context');
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    const probe = join(outsideDir, `probe${suffix}.txt`);
    writeFileSync(probe, 'sidecar-sentinel', 'utf8');
    if (process.platform !== 'win32') chmodSync(probe, 0o644);

    const dbPath = groupContextDbPath(APP);
    symlinkSync(probe, `${dbPath}${suffix}`);

    expect(() => upsertGroupContextMessage(APP, msg({ messageId: 'om_1' }))).toThrow(/unsafe database/i);
    expect(readFileSync(probe, 'utf8')).toBe('sidecar-sentinel');
    if (process.platform !== 'win32') {
      expect(statSync(probe).mode & 0o777).toBe(0o644);
    }
  });

  it('拒绝主库路径是目录而非普通文件', () => {
    const dbPath = groupContextDbPath(APP);
    mkdirSync(dbPath, { recursive: true });

    expect(() => upsertGroupContextMessage(APP, msg({ messageId: 'om_1' }))).toThrow(/unsafe database path/i);
  });

  it('拒绝指向 store 目录内部文件的软链（lstat 策略层独立于 realpath 包含检查）', () => {
    const storeDir = join(dataDir, 'group-context');
    mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    const inside = join(storeDir, 'inside.sqlite');
    writeFileSync(inside, 'inside-content', 'utf8');
    if (process.platform !== 'win32') chmodSync(inside, 0o644);

    const dbPath = groupContextDbPath(APP);
    symlinkSync(inside, dbPath);

    expect(() => upsertGroupContextMessage(APP, msg({ messageId: 'om_in' }))).toThrow(/unsafe database path/i);
    expect(readFileSync(inside, 'utf8')).toBe('inside-content');
    if (process.platform !== 'win32') {
      expect(statSync(inside).mode & 0o777).toBe(0o644);
    }
  });

  it('已存在宽松权限目录（0755）与库文件在打开时强制收紧为 0700 / 0600', () => {
    if (process.platform === 'win32') return;
    const storeDir = join(dataDir, 'group-context');
    mkdirSync(storeDir, { recursive: true });
    chmodSync(storeDir, 0o755);
    expect(statSync(storeDir).mode & 0o777).toBe(0o755);

    upsertGroupContextMessage(APP, msg({ messageId: 'om_1' }));

    const dbPath = groupContextDbPath(APP);
    expect(statSync(storeDir).mode & 0o777).toBe(0o700);
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    for (const suffix of ['-wal', '-shm']) {
      if (!existsSync(`${dbPath}${suffix}`)) continue;
      expect(lstatSync(`${dbPath}${suffix}`).isSymbolicLink()).toBe(false);
      expect(statSync(`${dbPath}${suffix}`).mode & 0o077).toBe(0);
    }
  });

  it('migrate 抛错时关闭已打开句柄且不缓存，替换合法库后可恢复正常打开', () => {
    const dbPath = groupContextDbPath(APP);
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    const bad = openDatabaseSyncOrThrow(dbPath);
    bad.exec('PRAGMA user_version = 999;');
    bad.close();

    expect(() => getGroupContextHead(APP, CHAT)).toThrow(/group_context_schema_newer:999/);
    // 清理坏库后无需 reset 即可正常重新打开
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });

    const r = upsertGroupContextMessage(APP, msg({ messageId: 'om_recovered' }));
    expect(r.inserted).toBe(true);
    expect(getGroupContextMessage(APP, CHAT, 'om_recovered')?.messageId).toBe('om_recovered');
  });

  it('SESSION_DATA_DIR 变更时检测路径不一致，关闭旧句柄并切换到新目录', () => {
    const dataDir2 = mkdtempSync(join(tmpdir(), 'botmux-grp-ctx-dir2-'));
    try {
      upsertGroupContextMessage(APP, msg({ messageId: 'om_dir1' }));
      expect(getGroupContextHead(APP, CHAT).count).toBe(1);

      // 不调用 _resetGroupContextStoreForTest，直接切换 SESSION_DATA_DIR
      vi.stubEnv('SESSION_DATA_DIR', dataDir2);
      expect(getGroupContextHead(APP, CHAT).count).toBe(0);
      upsertGroupContextMessage(APP, msg({ messageId: 'om_dir2' }));
      expect(listGroupContextMessages(APP, CHAT).messages.map(m => m.messageId)).toEqual(['om_dir2']);
      expect(existsSync(groupContextDbPath(APP))).toBe(true);
      expect(groupContextDbPath(APP).startsWith(dataDir2)).toBe(true);

      // 切回 dataDir1，原库不受污染
      vi.stubEnv('SESSION_DATA_DIR', dataDir);
      expect(listGroupContextMessages(APP, CHAT).messages.map(m => m.messageId)).toEqual(['om_dir1']);
    } finally {
      _resetGroupContextStoreForTest();
      rmSync(dataDir2, { recursive: true, force: true });
    }
  });

  it('句柄缓存执行有界 LRU 淘汰（超过 32 个 app 自动关闭最久未用句柄）', () => {
    const app0 = 'cli_lru_00';
    const app1 = 'cli_lru_01';
    upsertGroupContextMessage(app0, msg({ messageId: 'om_0', sourceAppId: app0 }));
    upsertGroupContextMessage(app1, msg({ messageId: 'om_1', sourceAppId: app1 }));
    // 刷新 app0 的 LRU 顺序，使 app1 成为最久未用
    expect(getGroupContextHead(app0, CHAT).count).toBe(1);

    // 打开 app2..app32（共 31 个额外 app，总计 33 > 32），淘汰 app1
    for (let i = 2; i <= 32; i++) {
      const id = `cli_lru_${String(i).padStart(2, '0')}`;
      upsertGroupContextMessage(id, msg({ messageId: `om_${i}`, sourceAppId: id }));
    }

    // app1 句柄已被 LRU 淘汰并关闭：把其磁盘路径替换为软链后再次访问会触发 reopen 安全拒绝
    const probe = join(outsideDir, 'lru-probe.txt');
    writeFileSync(probe, 'stay-safe', 'utf8');
    const app1Path = groupContextDbPath(app1);
    rmSync(app1Path, { force: true });
    rmSync(`${app1Path}-wal`, { force: true });
    rmSync(`${app1Path}-shm`, { force: true });
    symlinkSync(probe, app1Path);

    expect(() => getGroupContextHead(app1, CHAT)).toThrow(/unsafe database path/i);
    expect(readFileSync(probe, 'utf8')).toBe('stay-safe');

    // app0 此前刷新过 LRU 仍在缓存中，且后续新开 app33 后 app0 也会被按序淘汰
    expect(getGroupContextHead(app0, CHAT).count).toBe(1);
    upsertGroupContextMessage('cli_lru_33', msg({ messageId: 'om_33', sourceAppId: 'cli_lru_33' }));
    expect(getGroupContextHead('cli_lru_33', CHAT).count).toBe(1);
  });
});

describe('撤回原子化与 tombstone 单调性', () => {
  it('对已删除消息重复送入不同正文的 deleted=true 事件绝不派生新 revision 或膨胀 seq', () => {
    upsertGroupContextMessage(APP, msg({ messageId: 'om_del', text: 'original' }));
    const tombstone = markGroupContextMessageDeleted(APP, CHAT, 'om_del', { deletedAt: 1000 });
    expect(tombstone.inserted).toBe(true);

    const dup1 = upsertGroupContextMessage(APP, msg({
      messageId: 'om_del',
      text: 'mutated deleted body',
      deleted: true,
      deletedAt: 2000,
    }));
    const dup2 = markGroupContextMessageDeleted(APP, CHAT, 'om_del', { deletedAt: 3000 });

    expect(dup1).toEqual({ seq: tombstone.seq, revision: tombstone.revision, inserted: false });
    expect(dup2).toEqual({ seq: tombstone.seq, revision: tombstone.revision, inserted: false });
    expect(getGroupContextHead(APP, CHAT).count).toBe(2);
    expect(getGroupContextMessage(APP, CHAT, 'om_del')).toMatchObject({
      seq: tombstone.seq,
      revision: tombstone.revision,
      deleted: true,
      text: 'original',
      deletedAt: 1000,
    });
  });

  it('空占位 tombstone 允许 deleted 历史完整回填一次，之后重复删除与活消息重放仍被终态拦住', () => {
    const messageId = 'om_ghost_backfill';
    const ghost = markGroupContextMessageDeleted(APP, CHAT, messageId, { deletedAt: 1000 });

    const liveBefore = upsertGroupContextMessage(APP, msg({
      messageId, text: 'live replay before backfill', createTime: 4000, updateTime: 9000,
    }));
    expect(liveBefore).toEqual({ seq: ghost.seq, revision: 0, inserted: false });

    // senderName 可以原地补全，但单独出现不构成真实正文，也不改变后续占位回填资格。
    const nameOnly = upsertGroupContextMessage(APP, msg({
      messageId, senderId: '', senderType: 'unknown', senderName: 'Name Only', msgType: 'unknown',
      text: '', createTime: 1000, deleted: true, deletedAt: 1500,
    }));
    expect(nameOnly).toEqual({ seq: ghost.seq, revision: 0, inserted: false });
    expect(getGroupContextMessage(APP, CHAT, messageId)).toMatchObject({
      revision: 0, senderId: '', senderName: 'Name Only', text: '', deleted: true,
    });

    const deletedHistory = msg({
      messageId,
      senderId: 'ou_real_sender',
      senderName: 'Real Sender',
      text: '@Real hello',
      rawText: '@_user_1 hello',
      createTime: 4000,
      deleted: true,
      deletedAt: 2000,
      rootId: 'om_real_root',
      threadId: 'omt_real_thread',
      parentId: 'om_real_parent',
      conversationScope: 'thread',
      resourceRefs: [{ type: 'image', key: 'img_real', name: 'real.png' }],
      mentions: [{ key: '@_user_1', name: 'Real', openId: 'ou_real_mentioned' }],
    });
    const backfilled = upsertGroupContextMessage(APP, deletedHistory);
    expect(backfilled).toEqual({ seq: ghost.seq + 1, revision: 1, inserted: true });
    expect(getGroupContextMessage(APP, CHAT, messageId)).toMatchObject({
      seq: backfilled.seq,
      revision: 1,
      isLatest: true,
      deleted: true,
      deletedAt: 2000,
      text: '@Real hello',
      rawText: '@_user_1 hello',
      senderId: 'ou_real_sender',
      senderName: 'Real Sender',
      createTime: 4000,
      rootId: 'om_real_root',
      threadId: 'omt_real_thread',
      parentId: 'om_real_parent',
      conversationScope: 'thread',
      resourceRefs: [{ type: 'image', key: 'img_real', name: 'real.png' }],
      mentions: [{ key: '@_user_1', name: 'Real', openId: 'ou_real_mentioned' }],
    });
    expect(getGroupContextHead(APP, CHAT).count).toBe(2);

    // 填充后已是真实 tombstone：重复 history、第二次 recall、活消息重放均不得再派生 revision。
    expect(upsertGroupContextMessage(APP, deletedHistory)).toEqual({
      seq: backfilled.seq, revision: 1, inserted: false,
    });
    expect(markGroupContextMessageDeleted(APP, CHAT, messageId, { deletedAt: 3000 })).toEqual({
      seq: backfilled.seq, revision: 1, inserted: false,
    });
    expect(upsertGroupContextMessage(APP, msg({
      messageId, text: 'live replay after backfill', createTime: 4000, updateTime: 9999,
    }))).toEqual({ seq: backfilled.seq, revision: 1, inserted: false });
    expect(getGroupContextMessage(APP, CHAT, messageId)).toMatchObject({
      seq: backfilled.seq, revision: 1, text: '@Real hello', deleted: true,
    });
    expect(getGroupContextHead(APP, CHAT).count).toBe(2);
  });

  it.each([
    ['senderId', { senderId: 'ou_only_sender' }],
    ['text', { text: 'only real body' }],
    ['resourceRefs', { resourceRefs: [{ type: 'image', key: 'img_only' }] }],
    ['mentions', { mentions: [{ key: '@_user_1', name: 'Only Mention', openId: 'ou_only_mention' }] }],
  ] as Array<[string, Partial<GroupContextMessageInput>]>)('空占位按 %s 识别真实 deleted 内容，追加一次后即保持终态', (_field, patch) => {
    const messageId = `om_placeholder_${_field}`;
    const ghost = markGroupContextMessageDeleted(APP, CHAT, messageId, { deletedAt: 1000 });
    const deletedHistory = msg({
      messageId,
      senderId: '',
      senderType: 'unknown',
      msgType: 'unknown',
      text: '',
      createTime: 5000,
      deleted: true,
      deletedAt: 6000,
      resourceRefs: [],
      mentions: undefined,
      ...patch,
    });

    // senderId-only 与空占位的 content_hash 相同，也必须追加，不能被同 hash 去重挡住。
    expect(upsertGroupContextMessage(APP, deletedHistory)).toEqual({
      seq: ghost.seq + 1, revision: 1, inserted: true,
    });
    expect(upsertGroupContextMessage(APP, deletedHistory)).toEqual({
      seq: ghost.seq + 1, revision: 1, inserted: false,
    });
    expect(getGroupContextHead(APP, CHAT).count).toBe(2);
  });

  it('真实空内容活消息撤回后不是占位，deleted 历史不得再派生 revision', () => {
    const messageId = 'om_real_empty_tombstone';
    const live = upsertGroupContextMessage(APP, msg({
      messageId, senderId: '', senderType: 'unknown', msgType: 'unknown', text: '',
      createTime: 4000, resourceRefs: [], mentions: undefined,
    }));
    const tombstone = markGroupContextMessageDeleted(APP, CHAT, messageId, { deletedAt: 10_000 });
    expect(tombstone).toEqual({ seq: live.seq + 1, revision: 1, inserted: true });

    expect(upsertGroupContextMessage(APP, msg({
      messageId, senderId: 'ou_late_sender', text: 'late deleted history',
      createTime: 4000, deleted: true,
    }))).toEqual({ seq: tombstone.seq, revision: 1, inserted: false });
    expect(getGroupContextHead(APP, CHAT).count).toBe(2);
    expect(getGroupContextMessage(APP, CHAT, messageId)).toMatchObject({
      seq: tombstone.seq, revision: 1, senderId: '', text: '', deleted: true,
    });
  });

  it('生产形状 deleted 历史继承占位撤回时间，自动淘汰保留真实 tombstone 且重开后不重复回填', () => {
    const messageId = 'om_ghost_backfill_prune';
    const ghost = markGroupContextMessageDeleted(APP, CHAT, messageId, { deletedAt: 10_000 });
    // group-context-runtime 的 history 调用不传 deletedAt，且原消息 createTime 早于 recall。
    const deletedHistory = msg({
      messageId, text: 'real recalled body', createTime: 5000, deleted: true,
    });
    const backfilled = upsertGroupContextMessage(APP, deletedHistory, { maxRows: 1, now: 10_000 });

    expect(backfilled).toEqual({ seq: ghost.seq + 1, revision: 1, inserted: true });
    expect(getGroupContextHead(APP, CHAT)).toMatchObject({
      headSeq: backfilled.seq, count: 1, prunedThroughSeq: ghost.seq, prunedCount: 1,
    });
    expect(listGroupContextMessages(APP, CHAT).messages).toHaveLength(1);
    expect(getGroupContextMessage(APP, CHAT, messageId)).toMatchObject({
      seq: backfilled.seq, revision: 1, text: 'real recalled body', deleted: true, deletedAt: 10_000,
    });

    _resetGroupContextStoreForTest();
    expect(upsertGroupContextMessage(APP, deletedHistory, { maxRows: 1, now: 10_000 })).toEqual({
      seq: backfilled.seq, revision: 1, inserted: false,
    });
    expect(getGroupContextHead(APP, CHAT)).toMatchObject({
      headSeq: backfilled.seq, count: 1, prunedThroughSeq: ghost.seq, prunedCount: 1,
    });
  });

  it('撤回后回灌带更大 updateTime 的活消息，保留 senderName 补全但绝不向 tombstone 写入 updateTime 或路由/投影字段', () => {
    upsertGroupContextMessage(APP, msg({ messageId: 'om_tomb', text: 'bye', updateTime: 100 }));
    const t = markGroupContextMessageDeleted(APP, CHAT, 'om_tomb', { deletedAt: 500 });
    expect(getGroupContextMessage(APP, CHAT, 'om_tomb')?.updateTime).toBeUndefined();

    const replay = upsertGroupContextMessage(APP, msg({
      messageId: 'om_tomb',
      text: 'bye',
      senderName: 'Alex',
      updateTime: 900,
      rootId: 'om_spoof_root',
      threadId: 'omt_spoof',
      parentId: 'om_spoof_parent',
      conversationScope: 'thread',
      cardContentVersion: 1,
      cardObservedAt: 600,
    }));

    expect(replay).toEqual({ seq: t.seq, revision: t.revision, inserted: false });
    const row = getGroupContextMessage(APP, CHAT, 'om_tomb')!;
    expect(row.deleted).toBe(true);
    expect(row.senderName).toBe('Alex');
    expect(row.updateTime).toBeUndefined();
    expect(row.rootId).toBeUndefined();
    expect(row.threadId).toBeUndefined();
    expect(row.parentId).toBeUndefined();
    expect(row.conversationScope).toBeUndefined();
    expect(row.cardContentVersion).toBeUndefined();
    expect(row.cardObservedAt).toBeUndefined();
  });

  it('同 rawText + 同身份的过期编辑（updateTime 更旧）绝不原地回退最新 text 与 mentions', () => {
    const createTime = Date.now();
    const newer = upsertGroupContextMessage(APP, msg({
      messageId: 'om_mention_stale',
      text: '@Alice Latest hello',
      rawText: '@_user_1 hello',
      mentions: [{ key: '@_user_1', name: 'Alice Latest', openId: 'ou_alice' }],
      createTime,
      updateTime: createTime + 500,
    }));

    const stale = upsertGroupContextMessage(APP, msg({
      messageId: 'om_mention_stale',
      text: '@Alice Old hello',
      rawText: '@_user_1 hello',
      mentions: [{ key: '@_user_1', name: 'Alice Old', openId: 'ou_alice' }],
      createTime,
      updateTime: createTime + 100,
    }));

    expect(stale).toEqual({ seq: newer.seq, revision: newer.revision, inserted: false });
    const row = getGroupContextMessage(APP, CHAT, 'om_mention_stale')!;
    expect(row.text).toBe('@Alice Latest hello');
    expect(row.mentions).toEqual([{ key: '@_user_1', name: 'Alice Latest', openId: 'ou_alice' }]);
    expect(row.updateTime).toBe(createTime + 500);
  });

  it('已删除消息的 tombstone 不会被后续同 hash 带 mentions 的事件原地改写 text 或 mentions', () => {
    const createTime = Date.now();
    upsertGroupContextMessage(APP, msg({
      messageId: 'om_del_mention',
      text: '@Alice Original hi',
      rawText: '@_user_1 hi',
      mentions: [{ key: '@_user_1', name: 'Alice Original', openId: 'ou_alice' }],
      createTime,
      updateTime: createTime,
    }));
    const t = markGroupContextMessageDeleted(APP, CHAT, 'om_del_mention', { deletedAt: createTime + 1000 });

    const replay = upsertGroupContextMessage(APP, msg({
      messageId: 'om_del_mention',
      text: '@Alice Tampered hi',
      rawText: '@_user_1 hi',
      mentions: [{ key: '@_user_1', name: 'Alice Tampered', openId: 'ou_alice' }],
      createTime,
      deleted: true,
      deletedAt: createTime + 2000,
    }));

    expect(replay).toEqual({ seq: t.seq, revision: t.revision, inserted: false });
    const row = getGroupContextMessage(APP, CHAT, 'om_del_mention')!;
    expect(row.text).toBe('@Alice Original hi');
    expect(row.mentions).toEqual([{ key: '@_user_1', name: 'Alice Original', openId: 'ou_alice' }]);
  });

  it('markGroupContextMessageDeleted 单事务原子读取并继承最新编辑正文与路由元数据', () => {
    upsertGroupContextMessage(APP, msg({
      messageId: 'om_atomic',
      text: 'v0',
      rootId: 'om_root',
      threadId: 'omt_1',
      parentId: 'om_parent',
      conversationScope: 'thread',
      updateTime: 100,
    }));
    upsertGroupContextMessage(APP, msg({
      messageId: 'om_atomic',
      text: 'v1 edited',
      updateTime: 300,
    }));

    const t = markGroupContextMessageDeleted(APP, CHAT, 'om_atomic', { deletedAt: 400 });
    expect(t.inserted).toBe(true);
    expect(t.revision).toBe(2);
    expect(getGroupContextMessage(APP, CHAT, 'om_atomic')).toMatchObject({
      revision: 2,
      deleted: true,
      deletedAt: 400,
      text: 'v1 edited',
      rootId: 'om_root',
      threadId: 'omt_1',
      parentId: 'om_parent',
      conversationScope: 'thread',
      updateTime: undefined,
    });
  });
});

describe('反序列化防原型污染与体积上限', () => {
  it('读路径对脏库 resource_refs / mentions 按白名单重建纯对象，彻底剥离 __proto__ 且容忍非数组 JSON', () => {
    upsertGroupContextMessage(APP, msg({ messageId: 'om_dirty', text: 'hello' }));
    _resetGroupContextStoreForTest();

    const db = openDatabaseSyncOrThrow(groupContextDbPath(APP));
    // 构造字面含 "__proto__" 键的原始 JSON 落库
    const rawDirtyRefs = '[{"type":"image","key":"img_1","name":"a.png","__proto__":{"polluted":true},"constructor":{"x":1},"extra":"drop"},{"type":123,"key":"bad"},null,"x"]';
    const rawDirtyMentions = '[{"key":"@_user_1","name":"Alice","openId":"ou_alice","__proto__":{"polluted":true},"injected":"evil"},{"key":1,"name":"bad"}]';
    db.prepare('UPDATE messages SET resource_refs = ?, mentions = ? WHERE message_id = ?')
      .run(rawDirtyRefs, rawDirtyMentions, 'om_dirty');
    db.close();

    const record = getGroupContextMessage(APP, CHAT, 'om_dirty')!;
    expect(record.resourceRefs).toEqual([{ type: 'image', key: 'img_1', name: 'a.png' }]);
    expect(Object.prototype.hasOwnProperty.call(record.resourceRefs[0], '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(record.resourceRefs[0], 'constructor')).toBe(false);
    expect(Object.keys(record.resourceRefs[0]).sort()).toEqual(['key', 'name', 'type']);
    expect(record.mentions).toEqual([{ key: '@_user_1', name: 'Alice', openId: 'ou_alice' }]);
    expect(Object.prototype.hasOwnProperty.call(record.mentions![0], '__proto__')).toBe(false);
    expect(Object.keys(record.mentions![0]).sort()).toEqual(['key', 'name', 'openId']);

    // 确认复制到普通对象不会污染原型
    const copiedRef = Object.assign({}, record.resourceRefs[0]) as Record<string, unknown>;
    const copiedMention = Object.assign({}, record.mentions![0]) as Record<string, unknown>;
    expect(copiedRef.polluted).toBeUndefined();
    expect(copiedMention.polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // 非数组 JSON 与损坏 JSON 安全降级，不崩溃
    _resetGroupContextStoreForTest();
    const db2 = openDatabaseSyncOrThrow(groupContextDbPath(APP));
    db2.prepare('UPDATE messages SET resource_refs = ?, mentions = ? WHERE message_id = ?')
      .run('{"__proto__":{"polluted":true}}', '{"key":"@_user_1","name":"Alice"}', 'om_dirty');
    db2.close();

    const degraded = getGroupContextMessage(APP, CHAT, 'om_dirty')!;
    expect(degraded.resourceRefs).toEqual([]);
    expect(degraded.mentions).toBeUndefined();
    expect(listGroupContextMessages(APP, CHAT).messages[0].resourceRefs).toEqual([]);
  });

  it('写路径对含 __proto__/额外键的 resourceRefs 和 mentions 净化后落库', () => {
    const pollutedRef = JSON.parse('{"type":"file","key":"f_1","__proto__":{"polluted":true},"evil":1}');
    const pollutedMention = JSON.parse('{"key":"@_user_1","name":"Bob","openId":"ou_bob","__proto__":{"polluted":true},"evil":2}');

    upsertGroupContextMessage(APP, msg({
      messageId: 'om_clean_write',
      resourceRefs: [pollutedRef],
      mentions: [pollutedMention],
    }));

    _resetGroupContextStoreForTest();
    const db = openDatabaseSyncOrThrow(groupContextDbPath(APP));
    const raw = db.prepare('SELECT resource_refs, mentions FROM messages WHERE message_id = ?').get('om_clean_write') as any;
    db.close();

    expect(String(raw.resource_refs)).not.toContain('__proto__');
    expect(String(raw.resource_refs)).not.toContain('evil');
    expect(String(raw.mentions)).not.toContain('__proto__');
    expect(String(raw.mentions)).not.toContain('evil');
  });

  it('写路径对超大 text/rawText、超长 ID 与超量 resourceRefs/mentions fail-closed 拒绝，且容忍 undefined text/msgType', () => {
    const hugeText = 'a'.repeat(256 * 1024 + 1);
    const hugeId = 'x'.repeat(513);
    const tooManyRefs = Array.from({ length: 257 }, (_, i) => ({ type: 'image', key: `k_${i}` }));
    const tooManyMentions = Array.from({ length: 257 }, (_, i) => ({ key: `@_user_${i}`, name: `u_${i}` }));

    expect(() => upsertGroupContextMessage(APP, msg({ messageId: 'om_big_text', text: hugeText }))).toThrow(RangeError);
    expect(() => upsertGroupContextMessage(APP, msg({ messageId: 'om_big_raw', rawText: hugeText }))).toThrow(RangeError);
    expect(() => upsertGroupContextMessage(APP, msg({ messageId: hugeId }))).toThrow(RangeError);
    expect(() => upsertGroupContextMessage(APP, msg({ messageId: 'om_big_chat', chatId: hugeId }))).toThrow(RangeError);
    expect(() => upsertGroupContextMessage(APP, msg({ messageId: 'om_big_refs', resourceRefs: tooManyRefs }))).toThrow(RangeError);
    expect(() => upsertGroupContextMessage(APP, msg({ messageId: 'om_big_ref_key', resourceRefs: [{ type: 'image', key: hugeId }] }))).toThrow(RangeError);
    expect(() => upsertGroupContextMessage(APP, msg({ messageId: 'om_big_mentions', mentions: tooManyMentions }))).toThrow(RangeError);
    expect(() => upsertGroupContextMessage(APP, msg({ messageId: 'om_bad_refs', resourceRefs: {} as any }))).toThrow(TypeError);
    expect(() => upsertGroupContextMessage(APP, msg({ messageId: 'om_bad_mentions', mentions: 'bad' as any }))).toThrow(TypeError);
    expect(getGroupContextHead(APP, CHAT).count).toBe(0);

    // contentHash 兜底 undefined msgType / text，不抛 TypeError
    const r = upsertGroupContextMessage(APP, {
      ...msg({ messageId: 'om_undef_fields' }),
      msgType: undefined as any,
      text: undefined as any,
    });
    expect(r.inserted).toBe(true);
    expect(getGroupContextMessage(APP, CHAT, 'om_undef_fields')).toMatchObject({
      msgType: 'unknown',
      text: '',
    });
  });
});

describe('淘汰边界、有限时间戳与按群自动淘汰计数', () => {
  it('pruneGroupContext 拒绝 NaN / Infinity / 负数参数，不误清全群也不静默失效', () => {
    const now = Date.now();
    for (let i = 1; i <= 5; i++) {
      upsertGroupContextMessage(APP, msg({ messageId: `om_${i}`, createTime: now - i * 1000 }), { now });
    }

    // maxAgeMs < 0 与 now = Infinity 均回退安全默认值，绝不一键清空近期消息
    expect(pruneGroupContext(APP, CHAT, { maxAgeMs: -1, now }).prunedCount).toBe(0);
    expect(pruneGroupContext(APP, CHAT, { maxAgeMs: -Infinity, now }).prunedCount).toBe(0);
    expect(pruneGroupContext(APP, CHAT, { now: Infinity }).prunedCount).toBe(0);
    expect(pruneGroupContext(APP, CHAT, { maxRows: NaN, now }).prunedCount).toBe(0);
    expect(pruneGroupContext(APP, CHAT, { maxRows: Infinity, now }).prunedCount).toBe(0);
    expect(pruneGroupContext(APP, CHAT, { maxRows: -5, now }).prunedCount).toBe(0);
    expect(pruneGroupContext(APP, CHAT, { maxRows: 0, now }).prunedCount).toBe(0);
    expect(getGroupContextHead(APP, CHAT).count).toBe(5);

    // 即使传入 maxRows: NaN，超龄消息仍正常被按年龄淘汰（不会静默关闭淘汰）
    upsertGroupContextMessage(APP, msg({ messageId: 'om_ancient', createTime: now - 35 * DAY }), { now });
    const aged = pruneGroupContext(APP, CHAT, { maxRows: NaN, now });
    expect(aged.prunedCount).toBe(1);
    expect(getGroupContextMessage(APP, CHAT, 'om_ancient')).toBeUndefined();
    expect(getGroupContextHead(APP, CHAT).count).toBe(5);
  });

  it('非有限 createTime / deletedAt 不会成为永久不死行或污染 newestCreateTime', () => {
    const now = 100 * DAY;
    upsertGroupContextMessage(APP, msg({ messageId: 'om_inf_create', createTime: Infinity }), { now });
    upsertGroupContextMessage(APP, msg({ messageId: 'om_str_create', createTime: '99999999999999999999' as any }), { now });
    upsertGroupContextMessage(APP, msg({ messageId: 'om_inf_del', createTime: now - 5000, deleted: true, deletedAt: Infinity }), { now });
    upsertGroupContextMessage(APP, msg({ messageId: 'om_valid_newest', createTime: now - 1000 }), { now });

    const head = getGroupContextHead(APP, CHAT);
    expect(Number.isFinite(head.newestCreateTime)).toBe(true);
    expect(head.newestCreateTime).toBe(now - 1000);

    // maxRows=1 时，非法时间戳归一为 0 / null，绝不会比合法最新消息更晚，全部被正确淘汰
    const pruned = pruneGroupContext(APP, CHAT, { maxRows: 1, now });
    expect(pruned.prunedCount).toBe(3);
    expect(listGroupContextMessages(APP, CHAT).messages.map(m => m.messageId)).toEqual(['om_valid_newest']);
  });

  it('自动淘汰计数器按 chatId 隔离：低频群插入不会重置高频群的自动淘汰阈值', () => {
    const now = 100 * DAY;
    const chatA = 'oc_chat_high_freq';
    const chatB = 'oc_chat_low_freq';

    // chatA 连续写入 63 条超龄消息（尚未到达 64 次阈值）
    for (let i = 1; i <= 63; i++) {
      upsertGroupContextMessage(APP, msg({ chatId: chatA, messageId: `om_a_${i}`, createTime: now - 31 * DAY }), { now });
    }
    // 此时穿插 chatB 写入 1 条（若计数器按 App 共享，第 64 次落在 chatB 会把共享计数归零）
    upsertGroupContextMessage(APP, msg({ chatId: chatB, messageId: 'om_b_1', createTime: now - 1000 }), { now });

    // chatA 写入第 64 条近期消息 → chatA 独立计数达到 64，必须立即触发自动淘汰清掉前 63 条超龄行
    upsertGroupContextMessage(APP, msg({ chatId: chatA, messageId: 'om_a_64', createTime: now - 1000 }), { now });

    const headA = getGroupContextHead(APP, chatA);
    expect(headA.count).toBe(1);
    expect(headA.prunedCount).toBe(63);
    expect(listGroupContextMessages(APP, chatA).messages.map(m => m.messageId)).toEqual(['om_a_64']);
    expect(getGroupContextHead(APP, chatB).count).toBe(1);
  });
});

describe('读快照一致性与游标有限性校验', () => {
  it('listGroupContextMessages 对非有限 afterSeq / throughSeq / beforeCreateTime 归一，绝不屏蔽 retentionGap 或返回 Infinity', () => {
    const now = 100 * DAY;
    for (let i = 1; i <= 5; i++) {
      upsertGroupContextMessage(APP, msg({ messageId: `om_${i}`, createTime: now - (10 - i) * 1000 }), { now });
    }
    const pruned = pruneGroupContext(APP, CHAT, { maxRows: 3, now });
    expect(pruned.prunedCount).toBe(2);

    const resInfAfter = listGroupContextMessages(APP, CHAT, { afterSeq: Infinity });
    expect(Number.isFinite(resInfAfter.throughSeq)).toBe(true);
    expect(resInfAfter.throughSeq).toBe(5);
    expect(resInfAfter.messages.map(m => m.messageId)).toEqual(['om_3', 'om_4', 'om_5']);
    expect(resInfAfter.retentionGap).toEqual({ prunedThroughSeq: pruned.prunedThroughSeq, prunedCount: 2 });

    const resAllBad = listGroupContextMessages(APP, CHAT, {
      afterSeq: NaN,
      throughSeq: Infinity,
      beforeCreateTime: Infinity,
      limit: Infinity,
    });
    expect(Number.isFinite(resAllBad.throughSeq)).toBe(true);
    expect(resAllBad.messages.map(m => m.messageId)).toEqual(['om_3', 'om_4', 'om_5']);
    expect(resAllBad.retentionGap).toEqual({ prunedThroughSeq: pruned.prunedThroughSeq, prunedCount: 2 });

    const resNeg = listGroupContextMessages(APP, CHAT, {
      afterSeq: -50,
      throughSeq: NaN,
      beforeCreateTime: NaN,
    });
    expect(resNeg.throughSeq).toBe(5);
    expect(resNeg.retentionGap).toEqual({ prunedThroughSeq: pruned.prunedThroughSeq, prunedCount: 2 });
  });

  it('WAL 并发淘汰下 getGroupContextHead 与 listGroupContextMessages 保持单事务快照自洽（无跨表读撕裂）', async () => {
    const { spawnTsEvalWithRepoImports } = await import('./helpers/ts-runner.js');
    const { resolve } = await import('node:path');
    const now = 100 * DAY;
    const total = 40;
    for (let i = 1; i <= total; i++) {
      upsertGroupContextMessage(APP, msg({ messageId: `om_snap_${i}`, createTime: now - (total - i) * 1000 }), { now });
    }

    // 启动子进程反复在 WAL 模式下逐步收紧 maxRows，同时主进程高频读取 head 与 list，
    // 任一时刻都必须满足跨表快照不变式：
    //   head: count + prunedCount === total
    //   list(afterSeq=0): messages.length + (retentionGap?.prunedCount ?? 0) === total
    const storePath = resolve(process.cwd(), 'src/services/group-context-store.ts');
    const childCode = `
      import { pruneGroupContext } from ${JSON.stringify(storePath)};
      for (let keep = 39; keep >= 5; keep--) {
        pruneGroupContext(${JSON.stringify(APP)}, ${JSON.stringify(CHAT)}, { maxRows: keep, now: ${now} });
      }
    `;
    const child = spawnTsEvalWithRepoImports(childCode, {
      env: { ...process.env, SESSION_DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let childDone = false;
    let childError = '';
    child.stderr.on('data', chunk => { childError += String(chunk); });
    const exitPromise = new Promise<number | null>(res => {
      child.on('exit', code => { childDone = true; res(code); });
    });

    let reads = 0;
    while (!childDone || reads < 20) {
      const head = getGroupContextHead(APP, CHAT);
      expect(head.count + head.prunedCount).toBe(total);
      const list = listGroupContextMessages(APP, CHAT, { limit: 100 });
      expect(list.messages.length + (list.retentionGap?.prunedCount ?? 0)).toBe(total);
      reads += 1;
      if (reads >= 500 && !childDone) await new Promise(r => setTimeout(r, 1));
    }

    const exitCode = await exitPromise;
    expect(exitCode, childError).toBe(0);
    const finalHead = getGroupContextHead(APP, CHAT);
    expect(finalHead.count).toBe(5);
    expect(finalHead.prunedCount).toBe(35);
  });
});
