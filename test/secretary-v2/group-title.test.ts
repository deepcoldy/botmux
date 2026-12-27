import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { boardDirFor, enableBinding } from '../../src/secretary-v2/bindings.js';
import {
  desiredGroupTitleLabel,
  groupTitleEnabledFromEnv,
  groupTitleLabel,
  loadGroupTitles,
  stripStatusPrefix,
  withStatusPrefix,
} from '../../src/secretary-v2/group-title.js';
import { syncSecretaryGroupTitles, type SecretaryV2HostDeps } from '../../src/secretary-v2/host.js';
import { createTaskInStore, ensureNodeInStore, loadSecretaryState, updateTaskInStore } from '../../src/secretary-v2/store.js';

const APP = 'cli_secretary';
const OWNER_UNION = 'on_owner';
const OWNER_OPEN = 'ou_owner';
const DM = 'oc_dm';
const GROUP = 'oc_group';
const OTHER = 'oc_other';
const TOPIC = 'om_topic1';
const EXEC = { appId: 'cli_exec', name: 'Exec' };

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'secv2-title-'));
  dirs.push(dataDir);
  enableBinding(dataDir, { secretaryAppId: APP, ownerUnionId: OWNER_UNION, ownerOpenId: OWNER_OPEN, dmChatId: DM });
  const ctx = { dataDir, secretaryAppId: APP, ownerUnionId: OWNER_UNION };
  loadSecretaryState(ctx, { initIfMissing: { dmChatId: DM } });
  const names = new Map<string, string>([[GROUP, '出行简报']]);
  const renames: Array<{ chatId: string; newName: string; expected: string }> = [];
  let renameError: string | undefined;
  const deps = {
    dataDir,
    appId: APP,
    isBotInChat: async () => true,
    isUserInChat: async (_chatId: string, openId: string) => openId === OWNER_OPEN,
    canOperate: (openId: string) => openId === OWNER_OPEN,
    chatName: async (chatId: string) => names.get(chatId) ?? null,
    renameChat: async (chatId: string, newName: string, expectedOldName: string) => {
      renames.push({ chatId, newName, expected: expectedOldName });
      if (renameError) return { ok: false as const, error: renameError };
      if (names.get(chatId) !== expectedOldName) return { ok: false as const, error: 'name_changed' };
      names.set(chatId, newName);
      return { ok: true as const };
    },
  } as unknown as SecretaryV2HostDeps;
  return {
    ctx, deps, names, renames,
    setRenameError: (e: string | undefined) => { renameError = e; },
  };
}

describe('secretary v2 group title status', () => {
  it('derives the group label from its own and its topics\' active tasks', () => {
    const { ctx } = setup();
    ensureNodeInStore(ctx, { kind: 'group', chatId: GROUP, name: '出行简报' });
    ensureNodeInStore(ctx, { kind: 'topic', chatId: GROUP, topicId: TOPIC, name: '话题' });
    const a = createTaskInStore(ctx, { nodeId: GROUP, title: 'a', assignee: EXEC }).task;
    const b = createTaskInStore(ctx, { nodeId: `${GROUP}/${TOPIC}`, title: 'b', assignee: EXEC }).task;
    expect(groupTitleLabel(loadSecretaryState(ctx), GROUP)).toBe('进行中 0/2');
    updateTaskInStore(ctx, { ref: a.ref, actorKind: 'owner', by: 'owner', status: 'delivered' });
    expect(groupTitleLabel(loadSecretaryState(ctx), GROUP)).toBe('进行中 1/2');
    updateTaskInStore(ctx, { ref: b.ref, actorKind: 'owner', by: 'owner', status: 'waiting_you' });
    expect(groupTitleLabel(loadSecretaryState(ctx), GROUP)).toBe('等你决定');
    updateTaskInStore(ctx, { ref: b.ref, actorKind: 'owner', by: 'owner', status: 'delivered' });
    expect(groupTitleLabel(loadSecretaryState(ctx), GROUP)).toBe('待验收');
    updateTaskInStore(ctx, { ref: a.ref, actorKind: 'owner', by: 'owner', status: 'done' });
    updateTaskInStore(ctx, { ref: b.ref, actorKind: 'owner', by: 'owner', status: 'done' });
    expect(groupTitleLabel(loadSecretaryState(ctx), GROUP)).toBeNull();
  });

  it('only strips its own prefixes and truncates by characters', () => {
    expect(stripStatusPrefix('【等你决定】出行简报')).toBe('出行简报');
    expect(stripStatusPrefix('【进行中 1/2】出行简报')).toBe('出行简报');
    expect(stripStatusPrefix('【重要】出行简报')).toBe('【重要】出行简报');
    expect(withStatusPrefix('【待验收】出行简报', '已完成')).toBe('【已完成】出行简报');
    const long = '长'.repeat(80);
    const titled = withStatusPrefix(long, '等你决定');
    expect(Array.from(titled)).toHaveLength(50);
    expect(titled.startsWith('【等你决定】')).toBe(true);
  });

  it('decides when to rename: never-managed idle groups stay untouched, finished managed groups become 已完成', () => {
    const { ctx } = setup();
    ensureNodeInStore(ctx, { kind: 'group', chatId: GROUP, name: '出行简报' });
    const state = loadSecretaryState(ctx);
    expect(desiredGroupTitleLabel(state, GROUP, undefined)).toBeNull();
    expect(desiredGroupTitleLabel(state, GROUP, { title: '【待验收】出行简报', label: '待验收', updatedAt: '' })).toBe('已完成');
    expect(desiredGroupTitleLabel(state, GROUP, { title: '【已完成】出行简报', label: '已完成', updatedAt: '' })).toBeNull();
  });

  it('renames with compare-and-set only when the status changes, through to 已完成', async () => {
    const { ctx, deps, names, renames } = setup();
    ensureNodeInStore(ctx, { kind: 'group', chatId: GROUP, name: '出行简报' });
    const a = createTaskInStore(ctx, { nodeId: GROUP, title: 'a', assignee: EXEC }).task;

    expect((await syncSecretaryGroupTitles(deps, { enabled: true })).renamed).toEqual([GROUP]);
    expect(names.get(GROUP)).toBe('【进行中 0/1】出行简报');
    expect(renames.at(-1)).toMatchObject({ expected: '出行简报' });

    // 状态没变：不再调用改名。
    await syncSecretaryGroupTitles(deps, { enabled: true });
    expect(renames).toHaveLength(1);

    // 成员手动改了群名主体：保留主体，只换前缀。
    names.set(GROUP, '【进行中 0/1】上海出行');
    updateTaskInStore(ctx, { ref: a.ref, actorKind: 'owner', by: 'owner', status: 'waiting_you' });
    await syncSecretaryGroupTitles(deps, { enabled: true });
    expect(names.get(GROUP)).toBe('【等你决定】上海出行');

    updateTaskInStore(ctx, { ref: a.ref, actorKind: 'owner', by: 'owner', status: 'done' });
    await syncSecretaryGroupTitles(deps, { enabled: true });
    expect(names.get(GROUP)).toBe('【已完成】上海出行');
    await syncSecretaryGroupTitles(deps, { enabled: true });
    expect(renames).toHaveLength(3);
  });

  it('does nothing when disabled, and stops retrying the same status after a permission failure', async () => {
    const { ctx, deps, names, renames, setRenameError } = setup();
    ensureNodeInStore(ctx, { kind: 'group', chatId: GROUP, name: '出行简报' });
    const a = createTaskInStore(ctx, { nodeId: GROUP, title: 'a', assignee: EXEC }).task;

    await syncSecretaryGroupTitles(deps, { enabled: false });
    expect(renames).toHaveLength(0);

    setRenameError('permission_denied');
    expect((await syncSecretaryGroupTitles(deps, { enabled: true })).skipped).toEqual([GROUP]);
    await syncSecretaryGroupTitles(deps, { enabled: true });
    expect(renames).toHaveLength(1);
    expect(names.get(GROUP)).toBe('出行简报');
    const boardDir = boardDirFor(ctx.dataDir, APP, OWNER_UNION);
    expect(loadGroupTitles(boardDir).groups[GROUP]).toMatchObject({ label: '进行中 0/1', blocked: true });

    // 状态变了再试一次。
    setRenameError(undefined);
    updateTaskInStore(ctx, { ref: a.ref, actorKind: 'owner', by: 'owner', status: 'waiting_you' });
    await syncSecretaryGroupTitles(deps, { enabled: true });
    expect(names.get(GROUP)).toBe('【等你决定】出行简报');
  });

  it('re-reads state after an async name read so an old snapshot never renames backwards', async () => {
    const { ctx, deps, names, renames } = setup();
    ensureNodeInStore(ctx, { kind: 'group', chatId: GROUP, name: '出行简报' });
    const task = createTaskInStore(ctx, { nodeId: GROUP, title: 'a', assignee: EXEC }).task;
    const chatName = deps.chatName;
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { started = resolve; });
    let reads = 0;
    deps.chatName = async chatId => {
      if (++reads === 1) { started(); await gate; }
      return chatName(chatId);
    };

    const oldSync = syncSecretaryGroupTitles(deps, { enabled: true });
    await reading;
    updateTaskInStore(ctx, { ref: task.ref, actorKind: 'owner', by: 'owner', status: 'waiting_you' });
    const newSync = syncSecretaryGroupTitles(deps, { enabled: true });
    release();
    await Promise.all([oldSync, newSync]);

    // 旧快照即使恢复得再晚也只能按最新状态收尾；不允许出现一次中间回退再靠下轮修复。
    expect(renames).toEqual([{ chatId: GROUP, newName: '【等你决定】出行简报', expected: '出行简报' }]);
    expect(names.get(GROUP)).toBe('【等你决定】出行简报');
    expect(loadGroupTitles(boardDirFor(ctx.dataDir, APP, OWNER_UNION)).groups[GROUP]?.label).toBe('等你决定');
  });

  it('serializes overlapping per-chat syncs and preserves both chat records through completion', async () => {
    const { ctx, deps, names } = setup();
    ensureNodeInStore(ctx, { kind: 'group', chatId: GROUP, name: '项目甲' });
    ensureNodeInStore(ctx, { kind: 'group', chatId: OTHER, name: '项目乙' });
    names.set(OTHER, '项目乙');
    const a = createTaskInStore(ctx, { nodeId: GROUP, title: 'a', assignee: EXEC }).task;
    createTaskInStore(ctx, { nodeId: OTHER, title: 'b', assignee: EXEC });
    const chatName = deps.chatName;
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { started = resolve; });
    let reads = 0;
    deps.chatName = async chatId => {
      reads += 1;
      if (reads === 1) { started(); await gate; }
      return chatName(chatId);
    };

    const first = syncSecretaryGroupTitles(deps, { enabled: true, chatIds: [GROUP] });
    await reading;
    const second = syncSecretaryGroupTitles(deps, { enabled: true, chatIds: [OTHER] });
    await Promise.resolve();
    expect(reads).toBe(1); // 第二个同 board 同步必须排队，不得与第一个整文件读写交叠。
    release();
    await Promise.all([first, second]);

    const boardDir = boardDirFor(ctx.dataDir, APP, OWNER_UNION);
    expect(Object.keys(loadGroupTitles(boardDir).groups).sort()).toEqual([GROUP, OTHER].sort());
    updateTaskInStore(ctx, { ref: a.ref, actorKind: 'owner', by: 'owner', status: 'done' });
    await syncSecretaryGroupTitles(deps, { enabled: true, chatIds: [GROUP] });
    expect(names.get(GROUP)).toBe('【已完成】出行简报');
    expect(loadGroupTitles(boardDir).groups[GROUP]?.label).toBe('已完成');
  });

  it('recovers a managed prefix as 已完成 after the title record is lost', async () => {
    const { ctx, deps, names } = setup();
    ensureNodeInStore(ctx, { kind: 'group', chatId: GROUP, name: '出行简报' });
    const task = createTaskInStore(ctx, { nodeId: GROUP, title: 'a', assignee: EXEC }).task;
    await syncSecretaryGroupTitles(deps, { enabled: true });
    expect(names.get(GROUP)).toBe('【进行中 0/1】出行简报');
    const boardDir = boardDirFor(ctx.dataDir, APP, OWNER_UNION);
    rmSync(join(boardDir, 'group-titles.json'));

    updateTaskInStore(ctx, { ref: task.ref, actorKind: 'owner', by: 'owner', status: 'done' });
    await syncSecretaryGroupTitles(deps, { enabled: true });
    expect(names.get(GROUP)).toBe('【已完成】出行简报');
    expect(loadGroupTitles(boardDir).groups[GROUP]?.label).toBe('已完成');
  });

  it('reads the on/off switch from the environment, default on', () => {
    expect(groupTitleEnabledFromEnv({})).toBe(true);
    expect(groupTitleEnabledFromEnv({ BOTMUX_SECRETARY_GROUP_TITLE: 'off' })).toBe(false);
    expect(groupTitleEnabledFromEnv({ BOTMUX_SECRETARY_GROUP_TITLE: '0' })).toBe(false);
    expect(groupTitleEnabledFromEnv({ BOTMUX_SECRETARY_GROUP_TITLE: 'on' })).toBe(true);
  });
});
