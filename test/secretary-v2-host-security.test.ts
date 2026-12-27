import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boardDirFor, disableBinding, enableBinding } from '../src/secretary-v2/bindings.js';
import { GROUP_TITLE_FILE, loadGroupTitles } from '../src/secretary-v2/group-title.js';
import {
  __getSecretaryV2HostCacheStatsForTest,
  __resetSecretaryInboundForTest,
  __resetSecretaryV2HostCachesForTest,
  executeSecretaryV2Action,
  handleSecretaryBindingCommand,
  rememberSecretaryInbound,
  resolveSecretaryTurnToken,
  secretaryBoardContextForTurn,
  secretaryInboundFor,
  syncSecretaryGroupTitles,
  type SecretaryTurnFacts,
  type SecretaryV2Action,
  type SecretaryV2HostDeps,
} from '../src/secretary-v2/host.js';
import {
  createTaskInStore,
  ensureNodeInStore,
  loadArchivedItems,
  loadSecretaryState,
  stateFilePath,
  updateTaskInStore,
} from '../src/secretary-v2/store.js';
import type { AuthorizedCandidateChat, GroupContextPolicySnapshot } from '../src/secretary-v2/inbox.js';
import type { SecretaryStateFile } from '../src/secretary-v2/types.js';

const APP = 'cli_sec_main';
const OTHER_APP = 'cli_sec_other';
const SELF_OPEN = 'ou_sec_self';
const OWNER_OPEN = 'ou_owner';
const OWNER_UNION = 'on_owner';
const DM = 'oc_dm';
const GROUP_A = 'oc_group_a';
const GROUP_UNTRACKED = 'oc_untracked';
const TOPIC_1 = 'om_topic_1';
const EXEC_APP = 'cli_exec';
const EXEC_UNION = 'on_exec';
const EXEC_OPEN = 'ou_exec_bot';

const tmpDirs: string[] = [];
function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'secv2-host-sec-'));
  tmpDirs.push(dir);
  return dir;
}

interface SecurityWorld {
  dataDir: string;
  deps: SecretaryV2HostDeps;
  botChats: Set<string>;
  ownerChats: Set<string>;
  ownerCanOperate: boolean;
  candidateChats: AuthorizedCandidateChat[];
  chatMessages: Map<string, any[]>;
  chatNames: Map<string, string>;
  topics: Map<string, string>;
  policyOverrides: Map<string, GroupContextPolicySnapshot>;
  chatBots: Set<string>;
  sends: Array<{ chatId: string; topicId?: string; text: string; uuid: string }>;
  renames: Array<{ chatId: string; newName: string; expectedOldName: string }>;
  chatNameCalls: string[];
  topicRootCalls: Map<string, number>;
}

function makeWorld(dataDir: string, appId = APP): SecurityWorld {
  const world: SecurityWorld = {
    dataDir,
    botChats: new Set([GROUP_A, GROUP_UNTRACKED]),
    ownerChats: new Set([GROUP_A, GROUP_UNTRACKED]),
    ownerCanOperate: true,
    candidateChats: [
      { chatId: GROUP_A, name: '项目A群' },
      { chatId: GROUP_UNTRACKED, name: '无台账群' },
    ],
    chatMessages: new Map(),
    chatNames: new Map([
      [GROUP_A, '项目A群'],
      [GROUP_UNTRACKED, '无台账群'],
    ]),
    topics: new Map([[TOPIC_1, GROUP_A]]),
    policyOverrides: new Map(),
    chatBots: new Set([EXEC_OPEN]),
    sends: [],
    renames: [],
    chatNameCalls: [],
    topicRootCalls: new Map(),
    deps: undefined as unknown as SecretaryV2HostDeps,
  };

  world.deps = {
    now: () => new Date(0),
    dataDir,
    appId,
    isBotInChat: async chatId => world.botChats.has(chatId),
    isUserInChat: async (chatId, openId) => openId === OWNER_OPEN && world.ownerChats.has(chatId),
    topicRoot: async messageId => {
      world.topicRootCalls.set(messageId, (world.topicRootCalls.get(messageId) ?? 0) + 1);
      const chatId = world.topics.get(messageId);
      return chatId ? { chatId, threadId: `omt_${messageId}` } : null;
    },
    listTopicMessages: async () => ({ messages: [], verifiedThread: true }),
    listGroupMessages: async chatId => world.chatMessages.get(chatId) ?? [],
    listAuthorizedCandidateChats: async () => [...world.candidateChats],
    listMessagesPage: async input => ({
      messages: world.chatMessages.get(input.chatId) ?? [],
      hasMore: false,
      ...(input.topicId ? { verifiedThread: true } : {}),
    }),
    groupContextReadState: chatId => world.policyOverrides.get(chatId) ?? { policy: 'normal' },
    send: async input => {
      await input.beforeWrite();
      world.sends.push({ chatId: input.chatId, topicId: input.topicId, text: input.text, uuid: input.uuid });
      return `om_sent_${world.sends.length}`;
    },
    larkErrorCode: error => (error as { code?: number })?.code,
    botAppIdForUnionId: unionId => unionId === EXEC_UNION ? EXEC_APP : undefined,
    botNameForAppId: id => id === EXEC_APP ? 'Exec' : undefined,
    selfOpenId: () => SELF_OPEN,
    chatBotOpenIds: async () => world.chatBots,
    localBotOpenIdInChat: async (_chatId, id) => id === EXEC_APP ? { local: true as const, openId: EXEC_OPEN } : { local: false as const },
    sessionGroupOrigin: () => undefined,
    chatName: async chatId => {
      world.chatNameCalls.push(chatId);
      return world.chatNames.get(chatId) ?? null;
    },
    renameChat: async (chatId, newName, expectedOldName) => {
      world.renames.push({ chatId, newName, expectedOldName });
      if (world.chatNames.get(chatId) !== expectedOldName) {
        return { ok: false as const, error: 'name_changed' };
      }
      world.chatNames.set(chatId, newName);
      return { ok: true as const };
    },
    canOperate: openId => openId === OWNER_OPEN && world.ownerCanOperate,
    messageText: message => String(message?.text ?? ''),
  };

  return world;
}

let turnSeq = 0;
function ownerFacts(chatId: string, topicId?: string, turnId?: string): SecretaryTurnFacts {
  turnSeq += 1;
  return {
    sessionId: 'sess_sec',
    turnId: turnId ?? `om_turn_${turnSeq}`,
    workerGeneration: 1,
    chatId,
    ...(topicId ? { topicId } : {}),
    caller: { senderType: 'user', unionId: OWNER_UNION, openId: OWNER_OPEN },
  };
}

function execFacts(chatId: string, topicId?: string, turnId?: string): SecretaryTurnFacts {
  turnSeq += 1;
  return {
    sessionId: 'sess_exec',
    turnId: turnId ?? `om_turn_${turnSeq}`,
    workerGeneration: 1,
    chatId,
    ...(topicId ? { topicId } : {}),
    caller: { senderType: 'bot', unionId: EXEC_UNION, openId: EXEC_OPEN, appId: EXEC_APP },
  };
}

function bind(world: SecurityWorld): void {
  const msg = handleSecretaryBindingCommand(world.deps, {
    action: 'on',
    chatType: 'p2p',
    chatId: DM,
    senderType: 'user',
    senderOpenId: OWNER_OPEN,
    senderUnionId: OWNER_UNION,
  });
  expect(msg).toContain('秘书已开启');
}

function runAction(
  world: SecurityWorld,
  facts: SecretaryTurnFacts | (() => SecretaryTurnFacts | null),
  action: SecretaryV2Action,
) {
  const liveFacts = typeof facts === 'function' ? facts : () => facts;
  return executeSecretaryV2Action({ deps: world.deps, liveFacts }, action);
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
}

beforeEach(() => {
  __resetSecretaryV2HostCachesForTest();
  __resetSecretaryInboundForTest();
});

afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe('syncSecretaryGroupTitles real-time revocation gates', () => {
  it('skips chatName, renameChat and group-titles.json when owner or bot already left the group', async () => {
    const world = makeWorld(makeDataDir());
    bind(world);
    const ctx = { dataDir: world.dataDir, secretaryAppId: APP, ownerUnionId: OWNER_UNION };
    ensureNodeInStore(ctx, { kind: 'group', chatId: GROUP_A, name: '项目A群' });
    createTaskInStore(ctx, { nodeId: GROUP_A, title: 'task 1', assignee: { appId: EXEC_APP, name: 'Exec' } });

    // Prime cache while still authorized
    expect(await secretaryBoardContextForTurn(world.deps, ownerFacts(DM))).toContain('task 1');

    // Owner leaves without clearing cache
    world.ownerChats.delete(GROUP_A);
    const afterOwnerLeft = await syncSecretaryGroupTitles(world.deps, { enabled: true });
    expect(afterOwnerLeft).toEqual({ renamed: [], skipped: [GROUP_A] });
    expect(world.chatNameCalls).toEqual([]);
    expect(world.renames).toEqual([]);
    const titlesPath = join(boardDirFor(world.dataDir, APP, OWNER_UNION), GROUP_TITLE_FILE);
    expect(existsSync(titlesPath)).toBe(false);

    // Owner returns, bot leaves
    world.ownerChats.add(GROUP_A);
    world.botChats.delete(GROUP_A);
    const afterBotLeft = await syncSecretaryGroupTitles(world.deps, { enabled: true });
    expect(afterBotLeft).toEqual({ renamed: [], skipped: [GROUP_A] });
    expect(world.chatNameCalls).toEqual([]);
    expect(world.renames).toEqual([]);
    expect(existsSync(titlesPath)).toBe(false);
  });

  it('aborts renameChat and skips persisting group-titles.json if owner or bot leaves during chatName', async () => {
    const world = makeWorld(makeDataDir());
    bind(world);
    const ctx = { dataDir: world.dataDir, secretaryAppId: APP, ownerUnionId: OWNER_UNION };
    ensureNodeInStore(ctx, { kind: 'group', chatId: GROUP_A, name: '项目A群' });
    createTaskInStore(ctx, { nodeId: GROUP_A, title: 'task 1', assignee: { appId: EXEC_APP, name: 'Exec' } });

    world.deps.chatName = async chatId => {
      world.chatNameCalls.push(chatId);
      world.ownerChats.delete(chatId);
      return world.chatNames.get(chatId) ?? null;
    };

    const res = await syncSecretaryGroupTitles(world.deps, { enabled: true });
    expect(res).toEqual({ renamed: [], skipped: [GROUP_A] });
    expect(world.chatNameCalls).toEqual([GROUP_A]);
    expect(world.renames).toEqual([]);
    expect(world.chatNames.get(GROUP_A)).toBe('项目A群');
    const titlesPath = join(boardDirFor(world.dataDir, APP, OWNER_UNION), GROUP_TITLE_FILE);
    expect(existsSync(titlesPath)).toBe(false);

    // Even if current name already carries the desired prefix (next === current), bot departure still skips persisting
    world.ownerChats.add(GROUP_A);
    world.chatNames.set(GROUP_A, '【进行中 0/1】项目A群');
    world.deps.chatName = async chatId => {
      world.botChats.delete(chatId);
      return world.chatNames.get(chatId) ?? null;
    };
    const resBotLeft = await syncSecretaryGroupTitles(world.deps, { enabled: true });
    expect(resBotLeft).toEqual({ renamed: [], skipped: [GROUP_A] });
    expect(existsSync(titlesPath)).toBe(false);
    expect(loadGroupTitles(boardDirFor(world.dataDir, APP, OWNER_UNION)).groups).toEqual({});
  });

  it('still renames and records group-titles.json when both bot and owner remain authorized', async () => {
    const world = makeWorld(makeDataDir());
    bind(world);
    const ctx = { dataDir: world.dataDir, secretaryAppId: APP, ownerUnionId: OWNER_UNION };
    ensureNodeInStore(ctx, { kind: 'group', chatId: GROUP_A, name: '项目A群' });
    createTaskInStore(ctx, { nodeId: GROUP_A, title: 'task 1', assignee: { appId: EXEC_APP, name: 'Exec' } });

    const res = await syncSecretaryGroupTitles(world.deps, { enabled: true });
    expect(res).toEqual({ renamed: [GROUP_A], skipped: [] });
    expect(world.chatNames.get(GROUP_A)).toBe('【进行中 0/1】项目A群');
    expect(loadGroupTitles(boardDirFor(world.dataDir, APP, OWNER_UNION)).groups[GROUP_A]?.label).toBe('进行中 0/1');
  });
});

describe('secretaryBoardContextForTurn fail-closed scoping and timeout safety', () => {
  it('does not record inbound turns or learn bot open_ids when binding is off or owner is revoked', async () => {
    const world = makeWorld(makeDataDir());
    bind(world);
    world.deps.localBotOpenIdInChat = async () => ({ local: false as const });
    const created = await runAction(world, ownerFacts(DM), {
      action: 'task.new',
      title: 'remote task',
      assignee: EXEC_APP,
      chat: GROUP_A,
    });
    const ref = String(created.data?.ref);

    // 1. Turn off binding -> inbound turn & mentionedBots MUST NOT be recorded
    disableBinding(world.dataDir, { secretaryAppId: APP, ownerUnionId: OWNER_UNION });
    const offFacts: SecretaryTurnFacts = {
      ...execFacts(GROUP_A, undefined, 'om_turn_while_off'),
      mentionedBots: [{ appId: EXEC_APP, openId: EXEC_OPEN }],
    };
    expect(await secretaryBoardContextForTurn(world.deps, offFacts, { inject: false })).toBe('');
    expect(secretaryInboundFor(APP, 'om_turn_while_off')).toBeUndefined();

    // 2. Turn back on, revoke canOperate -> inbound turn & bot openId MUST NOT be recorded
    enableBinding(world.dataDir, {
      secretaryAppId: APP,
      ownerUnionId: OWNER_UNION,
      ownerOpenId: OWNER_OPEN,
      dmChatId: DM,
    });
    world.ownerCanOperate = false;
    const revokedFacts: SecretaryTurnFacts = {
      ...execFacts(GROUP_A, undefined, 'om_turn_while_revoked'),
      mentionedBots: [{ appId: EXEC_APP, openId: EXEC_OPEN }],
    };
    expect(await secretaryBoardContextForTurn(world.deps, revokedFacts, { inject: false })).toBe('');
    expect(secretaryInboundFor(APP, 'om_turn_while_revoked')).toBeUndefined();

    // Restore canOperate -> remote executor open_id was never learned while off/revoked
    world.ownerCanOperate = true;
    expect(await codeOf(runAction(world, ownerFacts(DM), {
      action: 'nudge',
      ref,
      text: 'ping',
      mentions: [EXEC_OPEN],
    }))).toBe('nudge_mention_out_of_scope');
  });

  it('fails closed for untracked inbox groups when membership or policy changes right before final prefetchScope', async () => {
    const world = makeWorld(makeDataDir());
    bind(world);
    // GROUP_UNTRACKED has NO ledger node in state.nodes
    world.chatMessages.set(GROUP_UNTRACKED, [
      { message_id: 'om_u1', text: 'new msg', sender: { sender_type: 'user', id: 'ou_peer' }, create_time: '2000' },
    ]);

    // 1. Membership revoked right before prefetchScope (after collectAuthorizedInboxGroups's 2 checks pass)
    let untrackedUserChecks = 0;
    world.deps.isUserInChat = async (chatId, openId) => {
      if (openId !== OWNER_OPEN) return false;
      if (chatId === GROUP_UNTRACKED) {
        untrackedUserChecks += 1;
        return untrackedUserChecks <= 2;
      }
      return world.ownerChats.has(chatId);
    };

    const promptAfterRevoke = await secretaryBoardContextForTurn(world.deps, ownerFacts(DM));
    expect(untrackedUserChecks).toBeGreaterThanOrEqual(3);
    expect(promptAfterRevoke).toContain('<secretary_board>');
    expect(promptAfterRevoke).not.toContain(GROUP_UNTRACKED);
    expect(promptAfterRevoke).not.toContain('<secretary_inbox>');

    // 2. Policy switched to strict after collectAuthorizedInboxGroups finishes (during prefetchScope)
    let untrackedChecksForPolicy = 0;
    world.deps.isUserInChat = async (chatId, openId) => {
      if (openId !== OWNER_OPEN) return false;
      if (chatId === GROUP_UNTRACKED) {
        untrackedChecksForPolicy += 1;
        if (untrackedChecksForPolicy === 3) {
          world.policyOverrides.set(GROUP_UNTRACKED, { policy: 'strict', generation: 'g_strict' });
        }
      }
      return world.ownerChats.has(chatId);
    };
    const promptAfterStrict = await secretaryBoardContextForTurn(world.deps, ownerFacts(DM));
    expect(promptAfterStrict).toContain('<secretary_board>');
    expect(promptAfterStrict).not.toContain(GROUP_UNTRACKED);
    expect(promptAfterStrict).not.toContain('<secretary_inbox>');
  });

  it('does not trigger process unhandledRejection when inbox scan rejects after the 1500ms abort timeout', async () => {
    const world = makeWorld(makeDataDir());
    bind(world);
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => { rejections.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectLater!: (err: Error) => void;
      world.deps.listAuthorizedCandidateChats = signal => new Promise((_resolve, reject) => {
        rejectLater = reject;
        signal?.addEventListener('abort', () => {
          setTimeout(() => reject(new Error('late abort rejection')), 20);
        }, { once: true });
      });

      const prompt = await secretaryBoardContextForTurn(world.deps, ownerFacts(DM));
      expect(prompt).toContain('<secretary_board>');
      expect(prompt).not.toContain('<secretary_inbox>');
      // Give the post-abort rejection time to fire and flush microtasks/timers
      await new Promise(resolve => setTimeout(resolve, 60));
      void rejectLater;
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 10_000);
});

describe('task.update closed-task replay hardening', () => {
  it('blocks closed-task replay when live turn ends or inbound group membership is revoked before store call', async () => {
    const world = makeWorld(makeDataDir());
    bind(world);
    const created = await runAction(world, ownerFacts(DM), {
      action: 'task.new',
      title: 'close me',
      assignee: EXEC_APP,
      chat: GROUP_A,
    });
    const ref = String(created.data?.ref);
    const closeFacts = ownerFacts(GROUP_A);
    const closed = await runAction(world, closeFacts, {
      action: 'task.update',
      ref,
      status: 'done',
      requestId: 'req_close_1',
    });
    expect(closed.text).toContain('已归档');

    // 1. Inbound group membership lost between run.begin() and replay verifyTargets([])
    let checks = 0;
    const origIsUserInChat = world.deps.isUserInChat;
    world.deps.isUserInChat = async (chatId, openId) => {
      if (chatId === GROUP_A) {
        checks += 1;
        // call 1 = resolveSecretaryTurnToken, call 2 = prefetchScope, call 3 = replay verifyTargets([])
        if (checks >= 3) return false;
      }
      return origIsUserInChat(chatId, openId);
    };
    expect(await codeOf(runAction(world, closeFacts, {
      action: 'task.update',
      ref,
      status: 'done',
      requestId: 'req_close_1',
    }))).toBe('secretary_membership_revoked');
    world.deps.isUserInChat = origIsUserInChat;

    // 2. Live turn ended right after run.begin()
    let factCalls = 0;
    expect(await codeOf(runAction(world, () => (++factCalls === 1 ? closeFacts : null), {
      action: 'task.update',
      ref,
      status: 'done',
      requestId: 'req_close_1',
    }))).toBe('secretary_turn_stale');
  });

  it('rejects executor_bot on the closed-task replay path even with matching turnId and requestId', async () => {
    const world = makeWorld(makeDataDir());
    bind(world);
    const ctx = { dataDir: world.dataDir, secretaryAppId: APP, ownerUnionId: OWNER_UNION };
    const created = await runAction(world, ownerFacts(DM), {
      action: 'task.new',
      title: 'reopen target',
      assignee: EXEC_APP,
      chat: GROUP_A,
      topic: TOPIC_1,
    });
    const ref = String(created.data?.ref);
    const sharedTurnId = 'om_shared_turn_id';
    await runAction(world, ownerFacts(DM, undefined, sharedTurnId), {
      action: 'task.update',
      ref,
      status: 'done',
      requestId: 'req_close_exec',
    });
    await runAction(world, ownerFacts(DM), { action: 'task.reopen', ref });

    const botFacts = execFacts(GROUP_A, TOPIC_1, sharedTurnId);
    expect(await codeOf(runAction(world, botFacts, {
      action: 'task.update',
      ref,
      status: 'done',
      requestId: 'req_close_exec',
    }))).toBe('secretary_unauthorized');

    // Reopened active batch stays untouched
    const active = loadSecretaryState(ctx).nodes[`${GROUP_A}/${TOPIC_1}`]!.tasks[0]!;
    expect(active.status).toBe('doing');
    expect(loadArchivedItems(ctx)).toHaveLength(1);
  });

  it('fails closed with secretary_task_batch_changed when recentRequests is evicted before replay on a reopened task', async () => {
    const world = makeWorld(makeDataDir());
    bind(world);
    const ctx = { dataDir: world.dataDir, secretaryAppId: APP, ownerUnionId: OWNER_UNION };
    const created = await runAction(world, ownerFacts(DM), {
      action: 'task.new',
      title: 'evict replay race',
      assignee: EXEC_APP,
      chat: GROUP_A,
    });
    const ref = String(created.data?.ref);
    const closeFacts = ownerFacts(DM);
    await runAction(world, closeFacts, {
      action: 'task.update',
      ref,
      status: 'done',
      requestId: 'req_evicted_close',
    });
    await runAction(world, ownerFacts(DM), { action: 'task.reopen', ref });
    const reopenedBatchId = loadSecretaryState(ctx).nodes[GROUP_A]!.tasks[0]!.taskBatchId;

    // Simulate eviction of recentRequests AFTER run.begin() loaded state, BEFORE updateTaskInStore acquires lock
    const boardDir = boardDirFor(world.dataDir, APP, OWNER_UNION);
    let evicted = false;
    let liveCalls = 0;
    const liveFacts = () => {
      liveCalls += 1;
      // call 1 = run.begin(), call 2 = replay pre-store verifyTargets([]).host()
      if (liveCalls === 2 && !evicted) {
        evicted = true;
        const p = stateFilePath(boardDir);
        const raw = JSON.parse(readFileSync(p, 'utf8')) as SecretaryStateFile;
        raw.recentRequests = [];
        writeFileSync(p, JSON.stringify(raw, null, 2), 'utf8');
      }
      return closeFacts;
    };

    expect(await codeOf(runAction(world, liveFacts, {
      action: 'task.update',
      ref,
      status: 'done',
      requestId: 'req_evicted_close',
    }))).toBe('secretary_task_batch_changed');

    // Newly reopened active task MUST NOT be closed or modified
    const current = loadSecretaryState(ctx).nodes[GROUP_A]!.tasks[0]!;
    expect(current.taskBatchId).toBe(reopenedBatchId);
    expect(current.status).toBe('doing');
    expect(loadArchivedItems(ctx)).toHaveLength(1);
  });

  it('re-verifies both inbound chat and archived item chatId after replay via verifyTargets', async () => {
    const world = makeWorld(makeDataDir());
    bind(world);
    const created = await runAction(world, ownerFacts(DM), {
      action: 'task.new',
      title: 'post replay access check',
      assignee: EXEC_APP,
      chat: GROUP_A,
    });
    const ref = String(created.data?.ref);
    const closeFacts = ownerFacts(DM);
    await runAction(world, closeFacts, {
      action: 'task.update',
      ref,
      status: 'done',
      requestId: 'req_post_verify',
    });

    // Owner loses access to GROUP_A between run.begin() and post-replay verifyTargets([item.chatId])
    let groupChecks = 0;
    const origIsUserInChat = world.deps.isUserInChat;
    world.deps.isUserInChat = async (chatId, openId) => {
      if (chatId === GROUP_A) {
        groupChecks += 1;
        // call 1 = prefetchScope in run.begin(); call 2 = post-replay verifyTargets([item.chatId])
        if (groupChecks >= 2) return false;
      }
      return origIsUserInChat(chatId, openId);
    };

    expect(await codeOf(runAction(world, closeFacts, {
      action: 'task.update',
      ref,
      status: 'done',
      requestId: 'req_post_verify',
    }))).toBe('secretary_membership_revoked');
    expect(groupChecks).toBeGreaterThanOrEqual(2);
  });

  it('still replays a legitimate owner closed-task request when still authorized', async () => {
    const world = makeWorld(makeDataDir());
    bind(world);
    const created = await runAction(world, ownerFacts(DM), {
      action: 'task.new',
      title: 'legit replay',
      assignee: EXEC_APP,
      chat: GROUP_A,
    });
    const ref = String(created.data?.ref);
    const closeFacts = ownerFacts(DM);
    await runAction(world, closeFacts, {
      action: 'task.update',
      ref,
      status: 'done',
      requestId: 'req_legit',
    });
    const replay = await runAction(world, closeFacts, {
      action: 'task.update',
      ref,
      status: 'done',
      requestId: 'req_legit',
    });
    expect(replay.text).toContain('重复请求');
    expect(replay.text).toContain('[done]');
  });
});

describe('bounded global caches and disableBinding prefix cleanup', () => {
  it('caps accessCache at 2000 entries across distinct group chats', async () => {
    const world = makeWorld(makeDataDir());
    bind(world);
    world.deps.isBotInChat = async () => true;
    world.deps.isUserInChat = async () => false;

    for (let i = 0; i < 2050; i += 1) {
      await resolveSecretaryTurnToken(world.deps, ownerFacts(`oc_cap_chat_${i}`));
    }

    expect(__getSecretaryV2HostCacheStatsForTest().accessCache).toBe(2000);
  });

  it('caps topicCache at 4000 entries and refreshes LRU order on cache hits', async () => {
    const world = makeWorld(makeDataDir());
    bind(world);
    // Return GROUP_A for all topics; calling resolveSecretaryTurnToken with chatId=DM triggers
    // topicChat(deps, topicId) -> returns GROUP_A !== DM -> exits before loadStateIfAny (fast).
    world.deps.topicRoot = async messageId => {
      world.topicRootCalls.set(messageId, (world.topicRootCalls.get(messageId) ?? 0) + 1);
      return { chatId: GROUP_A, threadId: `omt_${messageId}` };
    };

    for (let i = 0; i < 4000; i += 1) {
      await resolveSecretaryTurnToken(world.deps, ownerFacts(DM, `om_lru_${i}`));
    }
    expect(__getSecretaryV2HostCacheStatsForTest().topicCache).toBe(4000);
    expect(world.topicRootCalls.get('om_lru_0')).toBe(1);
    expect(world.topicRootCalls.get('om_lru_1')).toBe(1);

    // Hit om_lru_0 -> should serve from cache AND refresh LRU position (making om_lru_1 oldest)
    await resolveSecretaryTurnToken(world.deps, ownerFacts(DM, 'om_lru_0'));
    expect(world.topicRootCalls.get('om_lru_0')).toBe(1);

    // Insert 4001st topic -> evicts om_lru_1, keeps om_lru_0
    await resolveSecretaryTurnToken(world.deps, ownerFacts(DM, 'om_lru_4000'));
    expect(__getSecretaryV2HostCacheStatsForTest().topicCache).toBe(4000);

    // om_lru_0 is STILL cached (count remains 1)
    await resolveSecretaryTurnToken(world.deps, ownerFacts(DM, 'om_lru_0'));
    expect(world.topicRootCalls.get('om_lru_0')).toBe(1);

    // om_lru_1 was evicted (re-query invokes topicRoot again -> count becomes 2)
    await resolveSecretaryTurnToken(world.deps, ownerFacts(DM, 'om_lru_1'));
    expect(world.topicRootCalls.get('om_lru_1')).toBe(2);
  });

  it('caps learnedBotOpenIds at 1000 entries and evicts the oldest learned bot mapping', async () => {
    const world = makeWorld(makeDataDir());
    bind(world);
    world.deps.localBotOpenIdInChat = async () => ({ local: false as const });

    const bots = Array.from({ length: 1005 }, (_, i) => ({
      appId: `cli_bot${i}`,
      openId: `ou_bot_${i}`,
    }));
    await secretaryBoardContextForTurn(world.deps, {
      ...ownerFacts(DM),
      mentionedBots: bots,
    }, { inject: false });

    expect(__getSecretaryV2HostCacheStatsForTest().learnedBotOpenIds).toBe(1000);

    // Oldest bot (cli_bot0) was evicted -> cannot be resolved as remote nudge recipient
    world.chatBots = new Set(['ou_bot_0', 'ou_bot_5']);
    const t0 = await runAction(world, ownerFacts(DM), {
      action: 'task.new',
      title: 'evicted bot task',
      assignee: 'cli_bot0',
      chat: GROUP_A,
    });
    expect(await codeOf(runAction(world, ownerFacts(DM), {
      action: 'nudge',
      ref: String(t0.data?.ref),
      text: 'ping evicted',
      mentions: ['ou_bot_0'],
    }))).toBe('nudge_mention_out_of_scope');

    // Retained bot (cli_bot5) is still cached -> remote nudge succeeds
    const t5 = await runAction(world, ownerFacts(DM), {
      action: 'task.new',
      title: 'retained bot task',
      assignee: 'cli_bot5',
      chat: GROUP_A,
    });
    const sent = await runAction(world, ownerFacts(DM), {
      action: 'nudge',
      ref: String(t5.data?.ref),
      text: 'ping retained',
      mentions: ['ou_bot_5'],
    });
    expect(sent.data?.messageId).toBeTruthy();
  });

  it('clears accessCache and inboundTurns by appId prefix on /secretary off without affecting other apps', async () => {
    const dataDir = makeDataDir();
    const worldA = makeWorld(dataDir, APP);
    const worldB = makeWorld(dataDir, OTHER_APP);
    bind(worldA);
    bind(worldB);

    // Populate accessCache and inboundTurns for both apps
    await resolveSecretaryTurnToken(worldA.deps, ownerFacts(GROUP_A));
    await resolveSecretaryTurnToken(worldA.deps, ownerFacts(GROUP_UNTRACKED));
    await resolveSecretaryTurnToken(worldB.deps, ownerFacts(GROUP_A));
    rememberSecretaryInbound(APP, 'om_a_1', { chatId: GROUP_A, senderType: 'user', unionId: OWNER_UNION });
    rememberSecretaryInbound(APP, 'om_a_2', { chatId: GROUP_UNTRACKED, senderType: 'user', unionId: OWNER_UNION });
    rememberSecretaryInbound(OTHER_APP, 'om_b_1', { chatId: GROUP_A, senderType: 'user', unionId: OWNER_UNION });

    expect(__getSecretaryV2HostCacheStatsForTest().accessCache).toBe(3);
    expect(__getSecretaryV2HostCacheStatsForTest().inboundTurns).toBe(3);

    // Disable APP via handleSecretaryBindingCommand
    const msg = handleSecretaryBindingCommand(worldA.deps, {
      action: 'off',
      chatType: 'p2p',
      chatId: DM,
      senderType: 'user',
      senderOpenId: OWNER_OPEN,
      senderUnionId: OWNER_UNION,
    });
    expect(msg).toContain('秘书已关闭');

    // Only APP entries cleared; OTHER_APP entries remain untouched
    expect(__getSecretaryV2HostCacheStatsForTest().accessCache).toBe(1);
    expect(__getSecretaryV2HostCacheStatsForTest().inboundTurns).toBe(1);
    expect(secretaryInboundFor(APP, 'om_a_1')).toBeUndefined();
    expect(secretaryInboundFor(APP, 'om_a_2')).toBeUndefined();
    expect(secretaryInboundFor(OTHER_APP, 'om_b_1')).toMatchObject({ chatId: GROUP_A });
  });
});
