import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claimDueEscalations,
  createTaskInStore,
  markEscalationCrossed,
  disableBinding,
  enableBinding,
  ensureNodeInStore,
  findActiveTaskInState,
  loadSecretaryState,
  updateTaskInStore,
  type StoreContext,
} from '../../src/secretary-v2/index.js';
import { observeSecretaryV2OwnerMessage } from '../../src/secretary-v2/command.js';
import {
  clearEscalationsOnOwnerMessage,
  runSecretaryV2Escalations,
  type SecretaryTurnFacts,
  type SecretaryV2HostDeps,
} from '../../src/secretary-v2/host.js';

const APP = 'cli_secretary';
const OWNER_OPEN = 'ou_owner';
const OWNER_UNION = 'on_owner';
const DM = 'oc_dm';
const GROUP = 'oc_group';
const TOPIC = 'om_topic1';
const MIN = 60_000;
const T0 = Date.parse('2026-11-27T10:00:00+08:00');
const thresholds = { toGroupMs: 30 * MIN, toDmMs: 120 * MIN };

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

interface World {
  deps: SecretaryV2HostDeps;
  ctx: StoreContext;
  ownerChats: Set<string>;
  sends: Array<{ chatId: string; topicId?: string; text: string; uuid: string }>;
  sendImpl?: SecretaryV2HostDeps['send'];
}

function makeWorld(): World {
  const dataDir = mkdtempSync(join(tmpdir(), 'secv2-esc-'));
  tmpDirs.push(dataDir);
  enableBinding(dataDir, { secretaryAppId: APP, ownerUnionId: OWNER_UNION, ownerOpenId: OWNER_OPEN, dmChatId: DM });
  const ctx = { dataDir, secretaryAppId: APP, ownerUnionId: OWNER_UNION };
  loadSecretaryState(ctx, { initIfMissing: { dmChatId: DM } });
  const world: World = { ctx, ownerChats: new Set([GROUP]), sends: [], deps: undefined as unknown as SecretaryV2HostDeps };
  world.deps = {
    dataDir,
    appId: APP,
    isBotInChat: async () => true,
    isUserInChat: async (chatId, openId) => openId === OWNER_OPEN && world.ownerChats.has(chatId),
    topicRoot: async () => null,
    listTopicMessages: async () => ({ messages: [], verifiedThread: true }),
    listGroupMessages: async () => [],
    send: async input => {
      if (world.sendImpl) return world.sendImpl(input);
      await input.beforeWrite();
      world.sends.push({ chatId: input.chatId, topicId: input.topicId, text: input.text, uuid: input.uuid });
      return `om_sent_${world.sends.length}`;
    },
    larkErrorCode: error => (error as { code?: number })?.code,
    botAppIdForUnionId: () => undefined,
    botNameForAppId: () => undefined,
    selfOpenId: () => 'ou_self',
    chatBotOpenIds: async () => new Set(),
    localBotOpenIdInChat: async () => ({ local: false as const }),
    sessionGroupOrigin: () => undefined,
    chatName: async chatId => `name-${chatId}`,
    canOperate: openId => openId === OWNER_OPEN,
    messageText: () => '',
  };
  ensureNodeInStore(ctx, { kind: 'group', chatId: GROUP, name: '任务群' });
  ensureNodeInStore(ctx, { kind: 'topic', chatId: GROUP, topicId: TOPIC, name: '排查话题' });
  return world;
}

function newTask(world: World, nodeId: string, title = '排查 context sharing'): string {
  return createTaskInStore(world.ctx, {
    nodeId, title, assignee: { appId: 'cli_exec', name: 'Exec' }, now: T0,
  }).task.ref;
}

function markWaiting(world: World, ref: string, at: number, note = '方案 A 还是方案 B？') {
  updateTaskInStore(world.ctx, { ref, actorKind: 'executor_bot', by: 'secretary', status: 'waiting_you', note, now: at });
}

function escalationOf(world: World, ref: string) {
  return findActiveTaskInState(loadSecretaryState(world.ctx), ref)?.task.escalation ?? null;
}

let seq = 0;
/** 默认消息创建时间取一个晚于所有提醒的时刻；需要「提醒之前写的消息」时显式传入。 */
function ownerSays(world: World, chatId: string, topicId?: string, at: number | null = T0 + 10 * 24 * 60 * MIN) {
  seq += 1;
  const facts: SecretaryTurnFacts = {
    sessionId: 's', turnId: `om_owner_${seq}`, workerGeneration: 1, chatId,
    ...(topicId ? { topicId } : {}),
    caller: { senderType: 'user', unionId: OWNER_UNION, openId: OWNER_OPEN },
  };
  return clearEscalationsOnOwnerMessage(world.deps, facts, at ?? undefined);
}

const sweep = (world: World, at: number) => runSecretaryV2Escalations(world.deps, { thresholds, now: at });

describe('secretary v2 waiting_you escalation', () => {
  it('stops escalation on operator revocation without consuming the due reminder', async () => {
    const world = makeWorld();
    const ref = newTask(world, findNodeId(world, TOPIC)!);
    markWaiting(world, ref, T0);
    world.deps.canOperate = () => false;
    await sweep(world, T0 + 31 * MIN);
    expect(world.sends).toHaveLength(0);
    world.deps.canOperate = openId => openId === OWNER_OPEN;
    expect((await sweep(world, T0 + 32 * MIN)).sent).toEqual([ref]);
  });

  it('topic task escalates topic → group main → DM once each, then stops', async () => {
    const world = makeWorld();
    const ref = newTask(world, findNodeId(world, TOPIC)!);
    markWaiting(world, ref, T0);
    expect(escalationOf(world, ref)).toMatchObject({ level: 'topic', generation: 1, pending: null });

    await sweep(world, T0 + 29 * MIN);
    expect(world.sends).toHaveLength(0);

    expect((await sweep(world, T0 + 31 * MIN)).sent).toEqual([ref]);
    expect(world.sends).toHaveLength(1);
    expect(world.sends[0]).toMatchObject({ chatId: GROUP, topicId: undefined });
    expect(world.sends[0]!.text).toContain(`<at user_id="${OWNER_OPEN}"></at>`);
    expect(world.sends[0]!.text).toContain('排查话题');
    expect(world.sends[0]!.text).toContain('方案 A 还是方案 B？');
    expect(escalationOf(world, ref)).toMatchObject({ level: 'group', pending: null });

    // 群层计时从升到群那一刻起算。
    await sweep(world, T0 + 31 * MIN + 119 * MIN);
    expect(world.sends).toHaveLength(1);
    await sweep(world, T0 + 31 * MIN + 121 * MIN);
    expect(world.sends).toHaveLength(2);
    expect(world.sends[1]!.chatId).toBe(DM);
    expect(world.sends[1]!.text).toContain(`<at user_id="${OWNER_OPEN}"></at>`);
    expect(escalationOf(world, ref)).toMatchObject({ level: 'dm' });

    await sweep(world, T0 + 24 * 60 * MIN);
    expect(world.sends).toHaveLength(2);
  });

  it('group main task starts at group and goes straight to DM; DM tasks never escalate', async () => {
    const world = makeWorld();
    const groupRef = newTask(world, GROUP);
    const dmRef = newTask(world, findDmId(world));
    markWaiting(world, groupRef, T0);
    markWaiting(world, dmRef, T0);
    expect(escalationOf(world, dmRef)).toBeNull();
    await sweep(world, T0 + 60 * MIN);
    expect(world.sends).toHaveLength(0);
    await sweep(world, T0 + 121 * MIN);
    expect(world.sends.map(s => s.chatId)).toEqual([DM]);
  });

  it('owner replies clear only the matching layer', async () => {
    const world = makeWorld();
    const topicRef = newTask(world, findNodeId(world, TOPIC)!);
    markWaiting(world, topicRef, T0);

    // 私聊里聊别的事，不消还在话题层的升级。
    await ownerSays(world, DM);
    expect(escalationOf(world, topicRef)).not.toBeNull();
    // 话题里回复：消。
    await ownerSays(world, GROUP, TOPIC);
    expect(escalationOf(world, topicRef)).toBeNull();
    await sweep(world, T0 + 300 * MIN);
    expect(world.sends).toHaveLength(0);

    // 再次标 waiting_you 重新挂起，代次 +1、uuid 不复用。
    markWaiting(world, topicRef, T0 + 400 * MIN, '还是要你定');
    expect(escalationOf(world, topicRef)).toMatchObject({ generation: 2, level: 'topic' });
    await sweep(world, T0 + 431 * MIN);
    expect(world.sends).toHaveLength(1);
    // 升到群层后，群主时间线发言消警；话题外的其他群不受影响由 chatId 保证。
    await ownerSays(world, GROUP);
    expect(escalationOf(world, topicRef)).toBeNull();
  });

  it('leaving waiting_you clears the escalation; an in-flight send is dropped by beforeWrite', async () => {
    const world = makeWorld();
    const ref = newTask(world, findNodeId(world, TOPIC)!);
    markWaiting(world, ref, T0);
    world.sendImpl = async input => {
      // 发送前主人已经在话题回复。
      await ownerSays(world, GROUP, TOPIC);
      await input.beforeWrite();
      return 'om_should_not_send';
    };
    const r = await sweep(world, T0 + 31 * MIN);
    expect(r.sent).toEqual([]);
    expect(escalationOf(world, ref)).toBeNull();

    world.sendImpl = undefined;
    markWaiting(world, ref, T0 + 40 * MIN);
    updateTaskInStore(world.ctx, { ref, actorKind: 'executor_bot', by: 'secretary', status: 'doing', now: T0 + 41 * MIN });
    expect(escalationOf(world, ref)).toBeNull();
    await sweep(world, T0 + 200 * MIN);
    expect(world.sends).toHaveLength(0);
  });

  it('unknown delivery is never resent and is settled as sent after the grace window', async () => {
    const world = makeWorld();
    const ref = newTask(world, findNodeId(world, TOPIC)!);
    markWaiting(world, ref, T0);
    let attempts = 0;
    world.sendImpl = async input => { attempts += 1; await input.beforeWrite(); throw new Error('socket hang up'); };
    await sweep(world, T0 + 31 * MIN);
    expect(attempts).toBe(1);
    expect(escalationOf(world, ref)?.pending?.level).toBe('group');
    await sweep(world, T0 + 35 * MIN);
    expect(attempts).toBe(1);
    await sweep(world, T0 + 42 * MIN);
    expect(attempts).toBe(1);
    expect(escalationOf(world, ref)).toMatchObject({ level: 'group', pending: null });
  });

  it('owner left the group: the group layer is skipped and DM still follows', async () => {
    const world = makeWorld();
    const ref = newTask(world, findNodeId(world, TOPIC)!);
    markWaiting(world, ref, T0);
    world.ownerChats.delete(GROUP);
    const r = await sweep(world, T0 + 31 * MIN);
    expect(r.failed).toEqual([ref]);
    expect(world.sends).toHaveLength(0);
    expect(escalationOf(world, ref)).toMatchObject({ level: 'group', pending: null });
    await sweep(world, T0 + 31 * MIN + 121 * MIN);
    expect(world.sends.map(s => s.chatId)).toEqual([DM]);
  });
});

describe('secretary v2 escalation review fixes', () => {
  it('a skipped group layer is not acknowledged by unrelated group chatter; DM still follows', async () => {
    const world = makeWorld();
    const ref = newTask(world, findNodeId(world, TOPIC)!);
    markWaiting(world, ref, T0);
    world.ownerChats.delete(GROUP);
    await sweep(world, T0 + 31 * MIN);
    expect(escalationOf(world, ref)).toMatchObject({ level: 'group', notifiedAt: { topic: expect.any(String) }, pending: null });
    world.ownerChats.add(GROUP);
    ownerSays(world, GROUP);
    expect(escalationOf(world, ref)).not.toBeNull();
    expect(escalationOf(world, ref)?.notifiedAt.group).toBeUndefined();
    await sweep(world, T0 + 152 * MIN);
    expect(world.sends.map(x => x.chatId)).toEqual([DM]);
  });

  it('an explicit-looking Feishu code is still unknown: no skip, no resend, timer resumes from the attempt', async () => {
    const world = makeWorld();
    const ref = newTask(world, findNodeId(world, TOPIC)!);
    markWaiting(world, ref, T0);
    let attempts = 0;
    world.sendImpl = async input => {
      attempts += 1;
      await input.beforeWrite();
      throw Object.assign(new Error('message is being sent'), { code: 230049 });
    };
    await sweep(world, T0 + 31 * MIN);
    expect(escalationOf(world, ref)).toMatchObject({ level: 'topic', pending: { level: 'group' } });
    ownerSays(world, GROUP);
    expect(escalationOf(world, ref)).not.toBeNull();
    await sweep(world, T0 + 40 * MIN);
    expect(attempts).toBe(1);
    world.sendImpl = undefined;
    await sweep(world, T0 + 152 * MIN);
    expect(attempts).toBe(1);
    expect(world.sends.map(x => x.chatId)).toEqual([DM]);
    const log = findActiveTaskInState(loadSecretaryState(world.ctx), ref)!.task.log.map(l => l.text).join('\n');
    expect(log).toContain('结果不明');
    expect(log).not.toContain('已升级到群主时间线');
  });

  it('a DM reservation alone is not a DM notification', async () => {
    const world = makeWorld();
    const ref = newTask(world, GROUP);
    markWaiting(world, ref, T0);
    world.sendImpl = async input => {
      ownerSays(world, DM);
      await input.beforeWrite();
      world.sends.push(input);
      return 'om_dm';
    };
    await sweep(world, T0 + 121 * MIN);
    expect(world.sends.map(x => x.chatId)).toEqual([DM]);
    expect(escalationOf(world, ref)).toMatchObject({ level: 'dm', notifiedAt: { dm: expect.any(String) } });
    world.sendImpl = undefined;
    ownerSays(world, DM);
    expect(escalationOf(world, ref)).toBeNull();
  });

  it('pausing the secretary before the request cancels the claim instead of consuming the layer', async () => {
    const world = makeWorld();
    const ref = newTask(world, GROUP);
    markWaiting(world, ref, T0);
    world.sendImpl = async input => {
      disableBinding(world.ctx.dataDir, { secretaryAppId: APP, ownerUnionId: OWNER_UNION });
      await input.beforeWrite();
      throw new Error('unexpected write');
    };
    await sweep(world, T0 + 121 * MIN);
    expect(escalationOf(world, ref)).toMatchObject({ level: 'group', pending: null });
    enableBinding(world.ctx.dataDir, { secretaryAppId: APP, ownerUnionId: OWNER_UNION, ownerOpenId: OWNER_OPEN, dmChatId: DM });
    world.sendImpl = undefined;
    await sweep(world, T0 + 122 * MIN);
    expect(world.sends.map(x => x.chatId)).toEqual([DM]);
  });

  it('the owner handling the task directly stops escalation', async () => {
    const world = makeWorld();
    const ref = newTask(world, findNodeId(world, TOPIC)!);
    markWaiting(world, ref, T0);
    updateTaskInStore(world.ctx, { ref, actorKind: 'owner', by: 'owner', note: '我晚点看', now: T0 + 5 * MIN });
    expect(escalationOf(world, ref)).toBeNull();
  });

  it('trusted inbound observer clears on a non-@ owner reply and ignores replayed older messages', () => {
    const world = makeWorld();
    const ref = newTask(world, findNodeId(world, TOPIC)!);
    markWaiting(world, ref, T0);
    const event = (createMs: number, senderUnion = OWNER_UNION) => ({
      sender: { sender_type: 'user', sender_id: { union_id: senderUnion, open_id: OWNER_OPEN } },
      message: {
        message_id: `om_m_${createMs}`, chat_id: GROUP, chat_type: 'group',
        root_id: TOPIC, thread_id: 'omt_1', create_time: String(createMs), mentions: [],
      },
    });
    observeSecretaryV2OwnerMessage(APP, event(T0 - MIN), world.ctx.dataDir);
    expect(escalationOf(world, ref)).not.toBeNull();
    observeSecretaryV2OwnerMessage(APP, event(T0 + MIN, 'on_someone_else'), world.ctx.dataDir);
    expect(escalationOf(world, ref)).not.toBeNull();
    observeSecretaryV2OwnerMessage(APP, event(T0 + MIN), world.ctx.dataDir);
    expect(escalationOf(world, ref)).toBeNull();
  });
});

describe('secretary v2 escalation review r2', () => {
  it('owner messages written before the group or DM @ do not acknowledge it when they arrive late', async () => {
    const world = makeWorld();
    const ref = newTask(world, findNodeId(world, TOPIC)!);
    markWaiting(world, ref, T0);
    await sweep(world, T0 + 31 * MIN); // group @ sent at T0+31
    ownerSays(world, GROUP, undefined, T0 + 20 * MIN); // 写于等待开始后、群 @ 之前
    expect(escalationOf(world, ref)).not.toBeNull();
    await sweep(world, T0 + 152 * MIN); // DM @ sent at T0+152
    ownerSays(world, DM, undefined, T0 + 100 * MIN); // 写于群 @ 之后、私聊 @ 之前
    expect(escalationOf(world, ref)).not.toBeNull();
    ownerSays(world, DM, undefined, null); // 时间缺失：不自动消警
    expect(escalationOf(world, ref)).not.toBeNull();
    ownerSays(world, DM, undefined, T0 + 153 * MIN);
    expect(escalationOf(world, ref)).toBeNull();
  });

  it('a membership lookup failure is "definitely not sent": the claim is released and the group @ goes out later', async () => {
    const world = makeWorld();
    const ref = newTask(world, findNodeId(world, TOPIC)!);
    markWaiting(world, ref, T0);
    const realIsUserInChat = world.deps.isUserInChat;
    world.deps.isUserInChat = async () => { throw new Error('membership lookup timeout'); };
    await sweep(world, T0 + 31 * MIN);
    expect(world.sends).toHaveLength(0);
    expect(escalationOf(world, ref)).toMatchObject({ level: 'topic', pending: null });
    world.deps.isUserInChat = realIsUserInChat;
    await sweep(world, T0 + 33 * MIN);
    expect(world.sends.map(x => x.chatId)).toEqual([GROUP]);
  });

  it('pausing during the membership lookup is checked before the not-in-group result, so the group chance is kept', async () => {
    const world = makeWorld();
    const ref = newTask(world, findNodeId(world, TOPIC)!);
    markWaiting(world, ref, T0);
    const realIsUserInChat = world.deps.isUserInChat;
    world.deps.isUserInChat = async () => {
      disableBinding(world.ctx.dataDir, { secretaryAppId: APP, ownerUnionId: OWNER_UNION });
      return false;
    };
    const r = await sweep(world, T0 + 31 * MIN);
    expect(r.failed).toEqual([]);
    expect(escalationOf(world, ref)).toMatchObject({ level: 'topic', pending: null });
    world.deps.isUserInChat = realIsUserInChat;
    enableBinding(world.ctx.dataDir, { secretaryAppId: APP, ownerUnionId: OWNER_UNION, ownerOpenId: OWNER_OPEN, dmChatId: DM });
    await sweep(world, T0 + 33 * MIN);
    expect(world.sends.map(x => x.chatId)).toEqual([GROUP]);
  });
});

describe('secretary v2 escalation review r3', () => {
  it('a claim that never crossed the send boundary (process exit) is re-sent after restart', async () => {
    const world = makeWorld();
    const ref = newTask(world, GROUP);
    markWaiting(world, ref, T0);
    expect(claimDueEscalations(world.ctx, { thresholds, now: T0 + 121 * MIN })).toHaveLength(1); // 领取后进程退出
    await sweep(world, T0 + 125 * MIN);
    expect(world.sends).toHaveLength(0); // 未过宽限期：不抢
    await sweep(world, T0 + 132 * MIN);
    expect(world.sends.map(x => x.chatId)).toEqual([DM]);
    expect(escalationOf(world, ref)).toMatchObject({ level: 'dm', notifiedAt: { dm: expect.any(String) } });
  });

  it('a claim that crossed the boundary before the exit is never re-sent', async () => {
    const world = makeWorld();
    const ref = newTask(world, GROUP);
    markWaiting(world, ref, T0);
    const [intent] = claimDueEscalations(world.ctx, { thresholds, now: T0 + 121 * MIN });
    markEscalationCrossed(world.ctx, { ref, taskBatchId: intent!.taskBatchId, generation: intent!.generation, level: 'dm', claimId: intent!.claimId, now: T0 + 121 * MIN });
    await sweep(world, T0 + 132 * MIN);
    expect(world.sends).toHaveLength(0);
    expect(escalationOf(world, ref)).toMatchObject({ level: 'dm', pending: null });
    expect(escalationOf(world, ref)?.notifiedAt.dm).toBeUndefined();
  });

  it('an owner reply that lands before the receipt is settled is applied once delivery is confirmed', async () => {
    const world = makeWorld();
    const ref = newTask(world, findNodeId(world, TOPIC)!);
    markWaiting(world, ref, T0);
    world.sendImpl = async input => {
      await input.beforeWrite();
      ownerSays(world, GROUP, undefined, T0 + 31 * MIN + 1000);
      expect(escalationOf(world, ref)?.pending?.ownerReplyAt).toBeTruthy();
      world.sends.push(input);
      return 'om_group';
    };
    await sweep(world, T0 + 31 * MIN);
    expect(escalationOf(world, ref)).toBeNull();
    world.sendImpl = undefined;
    await sweep(world, T0 + 300 * MIN);
    expect(world.sends.map(x => x.chatId)).toEqual([GROUP]);
  });

  it('an in-window reply does not acknowledge an unconfirmed delivery', async () => {
    const world = makeWorld();
    const ref = newTask(world, findNodeId(world, TOPIC)!);
    markWaiting(world, ref, T0);
    world.sendImpl = async input => {
      await input.beforeWrite();
      ownerSays(world, GROUP, undefined, T0 + 31 * MIN + 1000);
      throw new Error('socket hang up');
    };
    await sweep(world, T0 + 31 * MIN);
    world.sendImpl = undefined;
    await sweep(world, T0 + 42 * MIN);
    expect(escalationOf(world, ref)).toMatchObject({ level: 'group', pending: null });
    await sweep(world, T0 + 152 * MIN);
    expect(world.sends.map(x => x.chatId)).toEqual([DM]);
  });
});

describe('secretary v2 escalation review r4', () => {
  it('a stale sweep cannot cancel a newer sweep that already crossed the send boundary', async () => {
    const world = makeWorld();
    const ref = newTask(world, findNodeId(world, TOPIC)!);
    markWaiting(world, ref, T0);
    let releaseOld!: () => void;
    const oldGate = new Promise<void>(r => { releaseOld = r; });
    let lookups = 0;
    const realIsUserInChat = world.deps.isUserInChat;
    world.deps.isUserInChat = async (chatId, openId) => {
      lookups += 1;
      if (lookups === 1) await oldGate; // 旧扫轮卡在查成员
      return realIsUserInChat(chatId, openId);
    };
    let posts = 0;
    let releaseNew!: () => void;
    const newGate = new Promise<void>(r => { releaseNew = r; });
    world.sendImpl = async input => {
      await input.beforeWrite();
      posts += 1;
      await newGate; // 新扫轮已越界，回执还没回来
      world.sends.push(input);
      return 'om_new';
    };
    const oldSweep = sweep(world, T0 + 31 * MIN);
    await new Promise(r => setTimeout(r, 20));
    const newSweep = sweep(world, T0 + 42 * MIN); // 过期接手
    await new Promise(r => setTimeout(r, 20));
    releaseOld();
    await oldSweep; // 旧扫轮被拦下，撤销不能清掉新领取
    expect(escalationOf(world, ref)?.pending?.crossedAt).toBeTruthy();
    await sweep(world, T0 + 43 * MIN); // 第三轮不得再发
    expect(posts).toBe(1);
    releaseNew();
    await newSweep;
    expect(escalationOf(world, ref)).toMatchObject({ level: 'group', pending: null, notifiedAt: { group: expect.any(String) } });
  });
});

function findNodeId(world: World, topicId: string): string | undefined {
  return Object.values(loadSecretaryState(world.ctx).nodes).find(n => n.topicId === topicId)?.id;
}

function findDmId(world: World): string {
  return loadSecretaryState(world.ctx).rootId;
}
