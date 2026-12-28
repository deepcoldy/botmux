import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/config.js';
import * as registry from '../src/bot-registry.js';
import * as client from '../src/im/lark/client.js';
import * as sessionStore from '../src/services/session-store.js';
import * as teamBots from '../src/services/team-bots-store.js';
import { writeSecureHostFileSync } from '../src/platform/secure-host-file.js';
import { writeGroupCollaborationMode } from '../src/services/group-collaboration-mode-store.js';
import { mutateProjectGroup, readProjectGroup } from '../src/services/project-group-store.js';
import { ProjectCoordinator, type ProjectCoordinatorTransport } from '../src/services/project-coordinator.js';
import * as coordinatorRuntime from '../src/services/project-coordinator-runtime.js';
import { PROJECT_IMPORT_CONFIRM_ACTION } from '../src/im/lark/project-import-card.js';
import {
  handleProjectImportCardAction,
  isProjectImportClaimAuthorityValid,
  projectImportCardRecordPath,
  publishOrRefreshProjectImportCard,
  readProjectImportCardRecord,
  refreshProjectImportCardOnRename,
  refreshProjectImportCardsForChat,
  settleProjectImportCardOnAttach,
  type ProjectImportCardRecord,
} from '../src/services/project-import-card-runtime.js';
import {
  projectAttachmentRecordPath,
  readProjectAttachmentRecord,
  type ProjectAttachmentRecord,
} from '../src/services/project-workstream-attachments.js';
import * as workstreamRuntime from '../src/services/project-workstream-runtime.js';
import { logger } from '../src/utils/logger.js';

const COORD_APP = 'cli_coord_hardening';
const OTHER_COORD_APP = 'cli_other_coord';
const WORKER_APP = 'cli_worker_hardening';
const CHAT = 'oc_hardening_group';
const ROOT = 'om_hardening_root';

function makeConfirmClick(overrides: {
  action?: string;
  chatId?: string;
  rootId?: string;
  sourceApp?: string;
  sourceSession?: string;
  routeRev?: string;
  title?: string;
  context?: Record<string, unknown> | undefined;
  open_message_id?: unknown;
  open_chat_id?: unknown;
} = {}): any {
  const hasContext = 'context' in overrides;
  const payload: any = {
    ...(overrides.open_message_id !== undefined ? { open_message_id: overrides.open_message_id } : { open_message_id: 'om_topic_card' }),
    ...(overrides.open_chat_id !== undefined ? { open_chat_id: overrides.open_chat_id } : {}),
    ...(hasContext
      ? (overrides.context !== undefined ? { context: overrides.context } : {})
      : { context: { open_chat_id: overrides.chatId ?? CHAT, open_message_id: 'om_topic_card' } }),
    operator: { open_id: 'ou_coord_human', union_id: 'on_same_human' },
    action: {
      value: {
        action: overrides.action ?? PROJECT_IMPORT_CONFIRM_ACTION,
        chat_id: overrides.chatId ?? CHAT,
        root_id: overrides.rootId ?? ROOT,
        source_app: overrides.sourceApp ?? WORKER_APP,
        source_session: overrides.sourceSession ?? 'worker-session-1',
        route_rev: overrides.routeRev ?? '2',
        ...(overrides.title ? { title: overrides.title } : {}),
      },
    },
  };
  return payload;
}

describe('project-import-card-runtime security hardening', () => {
  const previousDir = config.session.dataDir;
  let dataDir: string;
  let extraDirs: string[];
  let coordSession: any;
  let workerSession: any;
  let coordDs: any;
  let workerDs: any;
  let coordinator: ProjectCoordinator;
  let projectCardTransport: ProjectCoordinatorTransport;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(process.env.SESSION_DATA_DIR!, 'project-import-card-hardening-'));
    extraDirs = [];
    config.session.dataDir = dataDir;

    const coordBot = registry.registerBot({
      larkAppId: COORD_APP,
      larkAppSecret: 'synthetic-coord',
      cliId: 'claude',
      botName: '主控Bot',
      allowedUsers: ['ou_coord_human'],
    });
    coordBot.resolvedAllowedUsers = ['ou_coord_human'];

    const workerBot = registry.registerBot({
      larkAppId: WORKER_APP,
      larkAppSecret: 'synthetic-worker',
      cliId: 'codex',
      botName: '执行Bot',
      allowedUsers: ['ou_worker_human'],
    });
    workerBot.resolvedAllowedUsers = ['ou_worker_human'];

    coordSession = {
      sessionId: 'coord-session-h1',
      larkAppId: COORD_APP,
      chatId: CHAT,
      rootMessageId: CHAT,
      scope: 'chat',
      chatType: 'group',
      status: 'active',
      ownerOpenId: 'ou_coord_human',
      ownerUnionId: 'on_same_human',
      cliSessionId: 'cli-coord-h1',
    };
    workerSession = {
      sessionId: 'worker-session-1',
      larkAppId: WORKER_APP,
      chatId: CHAT,
      rootMessageId: ROOT,
      scope: 'thread',
      chatType: 'group',
      status: 'active',
      projectRouteRevision: 2,
      projectImportSource: 'relay',
      cliSessionId: 'cli-worker-h1',
      title: '迁入子任务标题',
      ownerOpenId: undefined,
      ownerUnionId: undefined,
    };
    coordDs = { session: coordSession, larkAppId: COORD_APP, chatId: CHAT, scope: 'chat', chatType: 'group', cliReady: true };
    workerDs = { session: workerSession, larkAppId: WORKER_APP, chatId: CHAT, scope: 'thread', chatType: 'group', cliReady: true };

    workstreamRuntime.setProjectWorkstreamPool({
      findActiveBySessionId: id => {
        if (id === coordSession.sessionId) return coordDs;
        if (id === workerSession.sessionId) return workerDs;
        return undefined;
      },
    });

    vi.spyOn(sessionStore, 'getOwnedSession').mockImplementation(id => {
      if (id === coordSession.sessionId) return coordSession;
      if (id === workerSession.sessionId) return workerSession;
      return undefined;
    });
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    vi.spyOn(client, 'lookupMessageChatId').mockResolvedValue(CHAT);
    vi.spyOn(client, 'resolveTargetAppOpenId').mockImplementation(async (appId, unionId) => {
      if (appId === WORKER_APP && unionId === 'on_same_human') {
        return { status: 'resolved', openId: 'ou_worker_human' };
      }
      return { status: 'not_found' } as any;
    });

    projectCardTransport = {
      sendCard: vi.fn(async () => 'om_pinned_card'),
      updateCard: vi.fn(async () => {}),
      pinMessage: vi.fn(async () => true),
      unpinMessage: vi.fn(async () => true),
      resolveThreadId: vi.fn(async () => null),
      isMessageWithdrawn: () => false,
      isMessageUpdateExpired: () => false,
      brand: () => 'feishu',
    };
    coordinator = new ProjectCoordinator(projectCardTransport);
    vi.spyOn(coordinatorRuntime.projectCoordinator, 'run').mockImplementation(
      (ctx, action, beforeApply) => coordinator.run(ctx, action, beforeApply),
    );
    await writeGroupCollaborationMode(dataDir, {
      chatId: CHAT,
      mode: 'project',
      coordinatorAppId: COORD_APP,
      workerAppIds: [WORKER_APP],
      importedSessionPolicy: 'notify',
    });
    await coordinator.run(
      { dataDir, chatId: CHAT, larkAppId: COORD_APP, coordinatorSessionId: coordSession.sessionId },
      { action: 'init', title: '安全加固项目', goal: '验证卡片运行时安全不变量' },
    );
  });

  afterEach(() => {
    workstreamRuntime.setProjectWorkstreamPool(undefined);
    vi.restoreAllMocks();
    config.session.dataDir = previousDir;
    for (const dir of [dataDir, ...extraDirs]) {
      try {
        chmodSync(join(dir, '.dashboard-secret.project-imports', 'cards'), 0o700);
      } catch { /* ignore */ }
      try {
        chmodSync(join(dir, '.dashboard-secret.project-imports'), 0o700);
      } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('1. 主控会话合法性校验与异步权限 TOCTOU 防护', () => {
    it.each([
      ['跨 App 主控会话', { larkAppId: OTHER_COORD_APP }],
      ['已关闭主控会话', { status: 'closed' }],
      ['非 chat 作用域主控会话', { scope: 'thread' }],
      ['跨群主控会话', { chatId: 'oc_other_group' }],
      ['VC 会议接收者会话', { vcMeetingReceiver: { meetingId: 'm1' } }],
    ])('publishOrRefreshProjectImportCard 拒绝将 %s 当作有效主控并禁用确认按钮', async (_label, patch) => {
      const badCoord = { ...coordSession, ...patch };
      const replyCard = vi.fn(async () => 'om_card_invalid_coord');
      const res = await publishOrRefreshProjectImportCard({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        rootMessageId: ROOT,
        sourceSessionId: workerSession.sessionId,
        sourceLarkAppId: WORKER_APP,
      }, {
        replyCard,
        updateCard: vi.fn(async () => {}),
        findCoordinatorSession: () => badCoord,
      });

      expect(res.status).toBe('pending');
      expect(res.reason).toBe('coordinator_owner_required');
      expect(res.canConfirm).toBe(false);
    });

    it('handleProjectImportCardAction 拒绝跨 App 主控会话（coordSession.larkAppId !== larkAppId）', async () => {
      const attachSpy = vi.spyOn(workstreamRuntime.projectWorkstreamAttachments, 'attach');
      const res = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
        findCoordinatorSession: () => ({ ...coordSession, larkAppId: OTHER_COORD_APP }),
      });

      expect(res).toMatchObject({ toast: { type: 'error' } });
      expect(attachSpy).not.toHaveBeenCalled();
    });

    it('legacy 主控缺失 larkAppId 时沿用可信宿主 App，显式跨 App 仍拒绝', async () => {
      workerSession.ownerUnionId = 'on_same_human';
      workerSession.ownerOpenId = 'ou_worker_human';
      delete coordSession.larkAppId;
      const res = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
        findCoordinatorSession: () => coordSession,
      });
      expect(res).toMatchObject({ toast: { type: 'success' } });
      expect(readProjectGroup(dataDir, CHAT)?.workstreams).toHaveLength(1);
    });

    it('本地 claim 提交前主控失效时不写 owner 且不 attach', async () => {
      const attachSpy = vi.spyOn(workstreamRuntime.projectWorkstreamAttachments, 'attach');
      const updateSpy = vi.mocked(sessionStore.updateSession);
      updateSpy.mockClear();
      vi.mocked(client.resolveTargetAppOpenId).mockImplementationOnce(async () => {
        // Revoke during the last identity await, before the claim commit fence.
        coordSession.status = 'closed';
        return { status: 'resolved', openId: 'ou_worker_human' } as any;
      });
      const res = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
        findCoordinatorSession: () => coordSession,
      });
      expect(res).toMatchObject({ toast: { type: 'warning' } });
      expect(attachSpy).not.toHaveBeenCalled();
      expect(updateSpy).not.toHaveBeenCalled();
      expect(workerSession.ownerUnionId).toBeUndefined();
      expect(workerSession.ownerOpenId).toBeUndefined();
    });

    it('peer 回查所用的 opaque snapshot 只在当前主控权限状态完全一致时有效', async () => {
      let snapshot = '';
      const realClaim = workstreamRuntime.claimOwnerlessProjectSource;
      vi.spyOn(workstreamRuntime, 'claimOwnerlessProjectSource').mockImplementationOnce(async req => {
        snapshot = req.claimAuthoritySnapshot ?? '';
        return realClaim(req);
      });
      const res = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
        findCoordinatorSession: () => coordSession,
      });
      expect(res).toMatchObject({ toast: { type: 'success' } });
      expect(snapshot).not.toBe('');
      const proof = {
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        sourceLarkAppId: WORKER_APP,
        operatorOpenId: 'ou_coord_human',
        operatorUnionId: 'on_same_human',
        claimAuthoritySnapshot: snapshot,
      };
      expect(isProjectImportClaimAuthorityValid(proof, { findCoordinatorSession: () => coordSession })).toBe(true);
      coordSession.status = 'closed';
      expect(isProjectImportClaimAuthorityValid(proof, { findCoordinatorSession: () => coordSession })).toBe(false);
    });

    it('在 claimOwnerlessProjectSource 异步窗口内主控关闭时中止，不调用 attach', async () => {
      const attachSpy = vi.spyOn(workstreamRuntime.projectWorkstreamAttachments, 'attach');
      const realClaim = workstreamRuntime.claimOwnerlessProjectSource;
      vi.spyOn(workstreamRuntime, 'claimOwnerlessProjectSource').mockImplementationOnce(async req => {
        const claimed = await realClaim(req);
        // 模拟异步认领等待期间主控会话被关闭
        coordSession.status = 'closed';
        return claimed;
      });

      const res = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
        findCoordinatorSession: () => coordSession,
      });

      expect(res).toMatchObject({ toast: { type: 'warning' } });
      expect(attachSpy).not.toHaveBeenCalled();
      expect(readProjectGroup(dataDir, CHAT)?.workstreams).toHaveLength(0);
      expect(workerSession.ownerUnionId).toBeUndefined();
      expect(workerSession.ownerOpenId).toBeUndefined();
      expect(workerSession.projectImportClaimId).toBeUndefined();
    });

    it('新认领后 attach 未提交时通过 claimId CAS 回滚 owner', async () => {
      vi.spyOn(workstreamRuntime.projectWorkstreamAttachments, 'attach').mockResolvedValueOnce({
        registered: false,
        cardSynced: false,
        attachment: {} as any,
        error: 'project_attachment_turn_stale',
      });
      const res = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
        findCoordinatorSession: () => coordSession,
      });
      expect(res).toMatchObject({ toast: { type: 'error' } });
      expect(workerSession.ownerUnionId).toBeUndefined();
      expect(workerSession.ownerOpenId).toBeUndefined();
      expect(workerSession.projectImportClaimId).toBeUndefined();
      expect(readProjectGroup(dataDir, CHAT)?.workstreams).toHaveLength(0);
    });

    it('peer 响应丢失但源端已 claim 的 commit-unknown 结果也会 CAS 清理', async () => {
      const realClaim = workstreamRuntime.claimOwnerlessProjectSource;
      vi.spyOn(workstreamRuntime, 'claimOwnerlessProjectSource').mockImplementationOnce(async req => {
        const claimed = await realClaim(req);
        expect(claimed.ok).toBe(true);
        // Simulate a lost peer response after the source's durable commit.
        return { ok: false, error: 'source_session_unavailable' };
      });
      const res = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
        findCoordinatorSession: () => coordSession,
      });
      expect(res).toMatchObject({ toast: { type: 'error' } });
      expect(workerSession.ownerUnionId).toBeUndefined();
      expect(workerSession.ownerOpenId).toBeUndefined();
      expect(workerSession.projectImportClaimId).toBeUndefined();
      expect(readProjectGroup(dataDir, CHAT)?.workstreams).toHaveLength(0);
    });

    it('claim 在写 owner 后抛异常也归一化到同一补偿路径', async () => {
      const realClaim = workstreamRuntime.claimOwnerlessProjectSource;
      vi.spyOn(workstreamRuntime, 'claimOwnerlessProjectSource').mockImplementationOnce(async req => {
        const claimed = await realClaim(req);
        expect(claimed.ok).toBe(true);
        throw new Error('synthetic post-commit failure');
      });
      const res = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
        findCoordinatorSession: () => coordSession,
      });
      expect(res).toMatchObject({ toast: { type: 'error' } });
      expect(workerSession.ownerUnionId).toBeUndefined();
      expect(workerSession.ownerOpenId).toBeUndefined();
      expect(workerSession.projectImportClaimId).toBeUndefined();
    });

    it('在 getProjectAttachmentSource 异步窗口内移出 workerAppIds 时中止，不调用 claim 或 attach', async () => {
      const claimSpy = vi.spyOn(workstreamRuntime, 'claimOwnerlessProjectSource');
      const attachSpy = vi.spyOn(workstreamRuntime.projectWorkstreamAttachments, 'attach');
      const realGetSource = workstreamRuntime.getProjectAttachmentSource;
      vi.spyOn(workstreamRuntime, 'getProjectAttachmentSource').mockImplementationOnce(async (appId, sid) => {
        const src = await realGetSource(appId, sid);
        await writeGroupCollaborationMode(dataDir, {
          chatId: CHAT,
          mode: 'project',
          coordinatorAppId: COORD_APP,
          workerAppIds: [],
          importedSessionPolicy: 'notify',
        });
        return src;
      });

      const res = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
        findCoordinatorSession: () => coordSession,
      });

      expect(res).toMatchObject({ toast: { type: 'warning' } });
      expect(claimSpy).not.toHaveBeenCalled();
      expect(attachSpy).not.toHaveBeenCalled();
    });

    it('attach 提交阶段 actor.authorizationStillValid 实时检测 workerAppIds、项目代次与操作者权限撤销', async () => {
      workerSession.ownerUnionId = 'on_same_human';
      workerSession.ownerOpenId = 'ou_worker_human';

      const checks: Record<string, boolean> = {};
      vi.spyOn(workstreamRuntime.projectWorkstreamAttachments, 'attach').mockImplementationOnce(async actor => {
        checks.initial = actor.authorizationStillValid?.() ?? false;

        // 1) 主控变为 VC 会议接收者
        coordSession.vcMeetingReceiver = { id: 'vc-1' };
        checks.afterVc = actor.authorizationStillValid?.() ?? true;
        coordSession.vcMeetingReceiver = undefined;
        checks.restoredAfterVc = actor.authorizationStillValid?.() ?? false;

        // 2) workerAppIds 移除目标执行者
        await writeGroupCollaborationMode(dataDir, {
          chatId: CHAT,
          mode: 'project',
          coordinatorAppId: COORD_APP,
          workerAppIds: [],
          importedSessionPolicy: 'notify',
        });
        checks.afterWorkerRemoved = actor.authorizationStillValid?.() ?? true;
        await writeGroupCollaborationMode(dataDir, {
          chatId: CHAT,
          mode: 'project',
          coordinatorAppId: COORD_APP,
          workerAppIds: [WORKER_APP],
          importedSessionPolicy: 'notify',
        });

        // 3) 项目代次 createdAt 变更
        const origCreatedAt = readProjectGroup(dataDir, CHAT)!.createdAt;
        await mutateProjectGroup(dataDir, CHAT, current => current ? { ...current, createdAt: '2099-01-01T00:00:00.000Z' } : current);
        checks.afterProjectGenChanged = actor.authorizationStillValid?.() ?? true;
        await mutateProjectGroup(dataDir, CHAT, current => current ? { ...current, createdAt: origCreatedAt } : current);

        // 4) 操作者被标记为已知机器人
        const botSpy = vi.spyOn(teamBots, 'isTeamBot').mockReturnValue(true);
        checks.afterBotMarked = actor.authorizationStillValid?.() ?? true;
        botSpy.mockRestore();

        // 5) 撤销主控 Bot 操作权
        const coordBot = registry.getBot(COORD_APP);
        coordBot.resolvedAllowedUsers = ['ou_another_user'];
        checks.afterOperatorRevoked = actor.authorizationStillValid?.() ?? true;

        return { registered: false, error: 'project_attachment_actor_unproven' } as any;
      });

      const res = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
        findCoordinatorSession: () => coordSession,
      });

      expect(checks).toEqual({
        initial: true,
        afterVc: false,
        restoredAfterVc: true,
        afterWorkerRemoved: false,
        afterProjectGenChanged: false,
        afterBotMarked: false,
        afterOperatorRevoked: false,
      });
      expect(res).toMatchObject({ toast: { type: 'error' } });
    });
  });

  describe('2. 回调群绑定 fail-closed、输入校验、身份解析容错与日志/toast 脱敏', () => {
    it('缺失 open_chat_id 或 context/顶层冲突时 fail-closed 拒绝，不调用 resolveOperator', async () => {
      const resolveOperator = vi.fn(async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }));

      // 缺失 context 与顶层 open_chat_id
      const noChat = await handleProjectImportCardAction(
        makeConfirmClick({ context: undefined }),
        COORD_APP,
        { resolveOperator },
      );
      expect(noChat).toMatchObject({ toast: { type: 'error' } });

      // context.open_chat_id 与顶层 open_chat_id 冲突
      const conflictChat = await handleProjectImportCardAction(
        makeConfirmClick({
          context: { open_chat_id: CHAT, open_message_id: 'om_topic_card' },
          open_chat_id: 'oc_forged_group',
        }),
        COORD_APP,
        { resolveOperator },
      );
      expect(conflictChat).toMatchObject({ toast: { type: 'error' } });

      // context.open_message_id 与顶层 open_message_id 冲突
      const conflictMsg = await handleProjectImportCardAction(
        makeConfirmClick({
          context: { open_chat_id: CHAT, open_message_id: 'om_msg_a' },
          open_message_id: 'om_msg_b',
        }),
        COORD_APP,
        { resolveOperator },
      );
      expect(conflictMsg).toMatchObject({ toast: { type: 'error' } });

      // 非法 larkAppId
      const badApp = await handleProjectImportCardAction(
        makeConfirmClick(),
        'bad_app_id',
        { resolveOperator },
      );
      expect(badApp).toMatchObject({ toast: { type: 'error' } });

      expect(resolveOperator).not.toHaveBeenCalled();
    });

    it('兼容仅顶层携带 open_chat_id 且与 action.value.chat_id 一致的合法回调', async () => {
      workerSession.ownerUnionId = 'on_same_human';
      workerSession.ownerOpenId = 'ou_worker_human';
      const res = await handleProjectImportCardAction(
        makeConfirmClick({ context: undefined, open_chat_id: CHAT }),
        COORD_APP,
        {
          resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
          findCoordinatorSession: () => coordSession,
        },
      );
      expect(res).toMatchObject({ toast: { type: 'success' } });
    });

    it('拒绝含换行/控制字符的 source_session 与畸形 operator ID，且审计日志不发生换行注入', async () => {
      const infoSpy = vi.spyOn(logger, 'info');
      const resolveOperator = vi.fn(async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }));

      const injectedSession = await handleProjectImportCardAction(
        makeConfirmClick({ sourceSession: 's1\noutcome=attached' }),
        COORD_APP,
        { resolveOperator },
      );
      expect(injectedSession).toMatchObject({ toast: { type: 'error' } });
      expect(resolveOperator).not.toHaveBeenCalled();

      // operator 返回含换行字符的非法 unionId，应被拒绝且日志行内不包含未转义换行
      const badOp = await handleProjectImportCardAction(
        makeConfirmClick(),
        COORD_APP,
        {
          resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_bad\noutcome=attached' }),
          findCoordinatorSession: () => coordSession,
        },
      );
      expect(badOp).toMatchObject({ toast: { type: 'error' } });
      const auditCalls = infoSpy.mock.calls.map(c => String(c[0])).filter(s => s.includes('[project-import-card]'));
      expect(auditCalls.length).toBeGreaterThan(0);
      for (const line of auditCalls) {
        expect(line).not.toContain('\n');
        expect(line).not.toContain('\r');
      }
      expect(auditCalls.some(line => line.includes('on_bad\\noutcome=attached'))).toBe(true);
    });

    it('resolveOperator 抛错时平稳返回脱敏 error toast 并记录 denied_identity_lookup_failed', async () => {
      const infoSpy = vi.spyOn(logger, 'info');
      const res = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => {
          throw new Error('ECONNRESET /Users/host/.botmux/secret-token');
        },
      });

      expect(res).toMatchObject({ toast: { type: 'error' } });
      const toastContent = String((res.toast as { content: string }).content);
      expect(toastContent).not.toContain('ECONNRESET');
      expect(toastContent).not.toContain('/Users/host');
      expect(toastContent).not.toContain('secret-token');

      const logged = infoSpy.mock.calls.map(c => String(c[0])).join('\n');
      expect(logged).toContain('outcome=denied_identity_lookup_failed');
    });

    it('attach 与 claim 抛出的底层宿主错误不会回显到飞书 toast', async () => {
      workerSession.ownerUnionId = 'on_same_human';
      workerSession.ownerOpenId = 'ou_worker_human';
      vi.spyOn(workstreamRuntime.projectWorkstreamAttachments, 'attach').mockRejectedValueOnce(
        new Error('ENOENT: open /private/secret/host-file failed'),
      );

      const attachErrRes = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
        findCoordinatorSession: () => coordSession,
      });
      expect(attachErrRes).toMatchObject({ toast: { type: 'error' } });
      const attachToast = String((attachErrRes.toast as { content: string }).content);
      expect(attachToast).not.toContain('ENOENT');
      expect(attachToast).not.toContain('/private/secret');

      // claim 未知错误也不透传内部细节
      workerSession.ownerUnionId = undefined;
      workerSession.ownerOpenId = undefined;
      vi.spyOn(workstreamRuntime, 'claimOwnerlessProjectSource').mockResolvedValueOnce({
        ok: false,
        error: 'ipc_socket_error:/var/run/secret.sock',
      } as any);
      const claimErrRes = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
        findCoordinatorSession: () => coordSession,
      });
      expect(claimErrRes).toMatchObject({ toast: { type: 'error' } });
      const claimToast = String((claimErrRes.toast as { content: string }).content);
      expect(claimToast).not.toContain('/var/run/secret.sock');
    });
  });

  describe('3. rename 越权提态防护、跨代次确认人隔离与 settle 单调性保护', () => {
    it('refreshProjectImportCardOnRename 拒绝将 pending 或未激活/跨主控挂载升级为 registered', async () => {
      const replyCard = vi.fn(async () => 'om_pending_card');
      const updateCard = vi.fn(async () => {});

      await publishOrRefreshProjectImportCard({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        rootMessageId: ROOT,
        sourceSessionId: workerSession.sessionId,
        sourceLarkAppId: WORKER_APP,
      }, {
        replyCard,
        updateCard,
        findCoordinatorSession: () => coordSession,
      });
      expect(readProjectImportCardRecord(dataDir, CHAT, ROOT)?.status).toBe('pending');
      replyCard.mockClear();
      updateCard.mockClear();

      // 1) 无 attachment 时调用 rename
      await refreshProjectImportCardOnRename({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        rootMessageId: ROOT,
        workstreamTitle: '伪造已登记标题',
      }, { replyCard, updateCard });
      expect(updateCard).not.toHaveBeenCalled();
      expect(replyCard).not.toHaveBeenCalled();
      expect(readProjectImportCardRecord(dataDir, CHAT, ROOT)?.status).toBe('pending');

      // 2) attachment 为 closed / 非激活状态时调用 rename
      const inactiveAttachment: ProjectAttachmentRecord = {
        version: 1,
        operationId: 'op-closed-1',
        projectGeneration: readProjectGroup(dataDir, CHAT)!.createdAt,
        chatId: CHAT,
        rootMessageId: ROOT,
        coordinatorSessionId: coordSession.sessionId,
        coordinatorLarkAppId: COORD_APP,
        coordinatorOwnerKey: 'union:on_same_human',
        source: {
          sessionId: workerSession.sessionId,
          larkAppId: WORKER_APP,
          chatId: CHAT,
          rootMessageId: ROOT,
          scope: 'thread',
          status: 'closed',
          routeRevision: 2,
          source: 'relay',
          ordinary: true,
          reportCapability: 'unavailable',
        },
        revision: 1,
        state: 'closed',
        phase: 'active',
        title: '旧标题',
        purpose: '',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      writeSecureHostFileSync(projectAttachmentRecordPath(dataDir, ROOT), JSON.stringify(inactiveAttachment));

      await refreshProjectImportCardOnRename({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        rootMessageId: ROOT,
        workstreamTitle: '试图提态',
      }, { replyCard, updateCard });
      expect(updateCard).not.toHaveBeenCalled();
      expect(replyCard).not.toHaveBeenCalled();
      expect(readProjectImportCardRecord(dataDir, CHAT, ROOT)?.status).toBe('pending');

      // 3) attachment 激活但归属其他 coordinatorLarkAppId 时调用 rename
      writeSecureHostFileSync(
        projectAttachmentRecordPath(dataDir, ROOT),
        JSON.stringify({ ...inactiveAttachment, state: 'active', coordinatorLarkAppId: OTHER_COORD_APP }),
      );
      await refreshProjectImportCardOnRename({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        rootMessageId: ROOT,
        workstreamTitle: '跨主控提态',
      }, { replyCard, updateCard });
      expect(updateCard).not.toHaveBeenCalled();
      expect(replyCard).not.toHaveBeenCalled();
      expect(readProjectImportCardRecord(dataDir, CHAT, ROOT)?.status).toBe('pending');
    });

    it('refreshProjectImportCardOnRename 正常刷新有效激活挂载，且跨 episode 不继承旧确认人或旧 messageId', async () => {
      // 先为当前主控建立真实激活挂载（routeRevision=2）
      workerSession.ownerUnionId = 'on_same_human';
      workerSession.ownerOpenId = 'ou_worker_human';
      const clickRes = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
        findCoordinatorSession: () => coordSession,
      });
      expect(clickRes).toMatchObject({ toast: { type: 'success' } });

      // 篡改本地卡片记录为旧代次（routeRevision=1, confirmedByOpenId='ou_stale_user'）
      writeSecureHostFileSync(projectImportCardRecordPath(dataDir, CHAT, ROOT), JSON.stringify({
        schemaVersion: 1,
        chatId: CHAT,
        rootMessageId: ROOT,
        coordinatorAppId: COORD_APP,
        messageId: 'om_stale_ep1_card',
        sourceSessionId: workerSession.sessionId,
        sourceLarkAppId: WORKER_APP,
        sourceKind: 'relay',
        routeRevision: 1,
        status: 'registered',
        workstreamTitle: '旧代次标题',
        confirmedByOpenId: 'ou_stale_user',
        registrationMode: 'human_card',
        updatedAt: new Date().toISOString(),
      }));

      const postedCards: string[] = [];
      const replyCard = vi.fn(async (_app: string, _root: string, cardJson: string) => {
        postedCards.push(cardJson);
        return 'om_renamed_ep2_card';
      });
      const updateCard = vi.fn(async () => {});

      await refreshProjectImportCardOnRename({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        rootMessageId: ROOT,
        workstreamTitle: '重命名后新标题',
      }, { replyCard, updateCard });

      expect(updateCard).not.toHaveBeenCalled();
      expect(replyCard).toHaveBeenCalledTimes(1);
      expect(postedCards[0]).toContain('重命名后新标题');
      expect(postedCards[0]).not.toContain('ou_stale_user');
      const record = readProjectImportCardRecord(dataDir, CHAT, ROOT)!;
      expect(record.messageId).toBe('om_renamed_ep2_card');
      expect(record.routeRevision).toBe(2);
      expect(record.workstreamTitle).toBe('重命名后新标题');
      expect(record.confirmedByOpenId).toBeUndefined();
    });

    it('publishOrRefreshProjectImportCard 忽略归属其他主控的激活挂载记录', async () => {
      const foreignCoordAttachment: ProjectAttachmentRecord = {
        version: 1,
        operationId: 'op-foreign-coord',
        projectGeneration: readProjectGroup(dataDir, CHAT)!.createdAt,
        chatId: CHAT,
        rootMessageId: ROOT,
        coordinatorSessionId: 'coord-other-session',
        coordinatorLarkAppId: OTHER_COORD_APP,
        coordinatorOwnerKey: 'union:on_same_human',
        source: {
          sessionId: workerSession.sessionId,
          larkAppId: WORKER_APP,
          chatId: CHAT,
          rootMessageId: ROOT,
          scope: 'thread',
          status: 'active',
          routeRevision: 2,
          source: 'relay',
          ordinary: true,
          reportCapability: 'verified',
        },
        revision: 1,
        state: 'active',
        phase: 'active',
        title: '他人主控任务',
        purpose: '',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      writeSecureHostFileSync(projectAttachmentRecordPath(dataDir, ROOT), JSON.stringify(foreignCoordAttachment));

      const res = await publishOrRefreshProjectImportCard({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        rootMessageId: ROOT,
        sourceSessionId: workerSession.sessionId,
        sourceLarkAppId: WORKER_APP,
      }, {
        replyCard: vi.fn(async () => 'om_card_not_registered'),
        updateCard: vi.fn(async () => {}),
        findCoordinatorSession: () => coordSession,
      });

      expect(res.status).toBe('pending');
      expect(res.reason).toBe('source_owner_unknown');
    });

    it('跨代次发布新卡片时不继承旧代次的 confirmedByOpenId、registrationMode、proposedTitle 或 messageId', async () => {
      const postedCards: string[] = [];
      const replyCard = vi.fn(async (_appId: string, _root: string, cardJson: string) => {
        postedCards.push(cardJson);
        return `om_card_${postedCards.length}`;
      });
      const updateCard = vi.fn(async () => {});

      // Episode 1: 已由 ou_alice 确认登记
      await settleProjectImportCardOnAttach({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        rootMessageId: ROOT,
        sourceSessionId: workerSession.sessionId,
        sourceLarkAppId: WORKER_APP,
        routeRevision: 2,
        workstreamTitle: '一代任务',
        confirmedByOpenId: 'ou_alice',
        registrationMode: 'human_card',
      }, { replyCard, updateCard });
      expect(readProjectImportCardRecord(dataDir, CHAT, ROOT)).toMatchObject({
        messageId: 'om_card_1',
        routeRevision: 2,
        status: 'registered',
        confirmedByOpenId: 'ou_alice',
        registrationMode: 'human_card',
      });

      // Episode 2: 源会话路由代次升至 3（尚未登记）
      workerSession.projectRouteRevision = 3;
      const ep2 = await publishOrRefreshProjectImportCard({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        rootMessageId: ROOT,
        sourceSessionId: workerSession.sessionId,
        sourceLarkAppId: WORKER_APP,
      }, {
        replyCard,
        updateCard,
        findCoordinatorSession: () => coordSession,
      });

      expect(ep2.cardPosted).toBe(true);
      expect(ep2.messageId).toBe('om_card_2');
      expect(ep2.status).toBe('pending');
      expect(updateCard).not.toHaveBeenCalled();
      const ep2Record = readProjectImportCardRecord(dataDir, CHAT, ROOT)!;
      expect(ep2Record.routeRevision).toBe(3);
      expect(ep2Record.confirmedByOpenId).toBeUndefined();
      expect(ep2Record.registrationMode).toBeUndefined();
      expect(postedCards[1]).not.toContain('ou_alice');
    });

    it('跨 episode 确认点击不会通过 afterAck 覆盖旧 episode 卡片，也不会继承旧 proposedTitle', async () => {
      // 预置一个属于不同 episode（routeRevision: 1）的旧卡片记录
      const oldRecord: ProjectImportCardRecord = {
        schemaVersion: 1,
        chatId: CHAT,
        rootMessageId: ROOT,
        coordinatorAppId: COORD_APP,
        messageId: 'om_old_episode_card',
        sourceSessionId: workerSession.sessionId,
        sourceLarkAppId: WORKER_APP,
        sourceKind: 'relay',
        routeRevision: 1,
        status: 'registered',
        proposedTitle: '旧代次污染标题',
        proposedPurpose: '旧代次污染目标',
        workstreamTitle: '旧代次任务',
        confirmedByOpenId: 'ou_old_confirmer',
        registrationMode: 'human_card',
        updatedAt: new Date().toISOString(),
      };
      writeSecureHostFileSync(projectImportCardRecordPath(dataDir, CHAT, ROOT), JSON.stringify(oldRecord));

      const updateCard = vi.fn(async () => {});
      const res = await handleProjectImportCardAction(
        makeConfirmClick({
          routeRev: '2',
          open_message_id: 'om_new_episode_card',
          context: { open_chat_id: CHAT, open_message_id: 'om_new_episode_card' },
        }),
        COORD_APP,
        {
          updateCard,
          resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
          findCoordinatorSession: () => coordSession,
        },
      );

      expect(res).toMatchObject({ toast: { type: 'success' } });
      expect(res.afterAck).toBeUndefined();
      expect(updateCard).not.toHaveBeenCalled();
      const updatedRecord = readProjectImportCardRecord(dataDir, CHAT, ROOT)!;
      expect(updatedRecord.messageId).toBe('om_new_episode_card');
      expect(updatedRecord.routeRevision).toBe(2);
      expect(updatedRecord.proposedTitle).toBeUndefined();
      expect(updatedRecord.workstreamTitle).not.toBe('旧代次污染标题');
    });

    it('settleProjectImportCardOnAttach 拒绝非法入参、拒绝 routeRevision 单调性回退，且不因同标题吞掉新会话', async () => {
      const replyCard = vi.fn(async () => `om_settled_${replyCard.mock.calls.length + 1}`);
      const updateCard = vi.fn(async () => {});

      // 1) 非法入参（routeRevision=0 / 非法 confirmedByOpenId）静默拒绝
      await settleProjectImportCardOnAttach({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        rootMessageId: ROOT,
        sourceSessionId: workerSession.sessionId,
        sourceLarkAppId: WORKER_APP,
        routeRevision: 0,
        workstreamTitle: '非法代次',
        registrationMode: 'human_turn',
      }, { replyCard, updateCard });
      await settleProjectImportCardOnAttach({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        rootMessageId: ROOT,
        sourceSessionId: workerSession.sessionId,
        sourceLarkAppId: WORKER_APP,
        routeRevision: 2,
        workstreamTitle: '非法确认人',
        confirmedByOpenId: 'not-an-open-id',
        registrationMode: 'human_turn',
      }, { replyCard, updateCard });
      expect(replyCard).not.toHaveBeenCalled();
      expect(readProjectImportCardRecord(dataDir, CHAT, ROOT)).toBeUndefined();

      // 2) 正常 settle routeRevision=3
      await settleProjectImportCardOnAttach({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        rootMessageId: ROOT,
        sourceSessionId: workerSession.sessionId,
        sourceLarkAppId: WORKER_APP,
        routeRevision: 3,
        workstreamTitle: '共同标题',
        confirmedByOpenId: 'ou_coord_human',
        registrationMode: 'human_turn',
      }, { replyCard, updateCard });
      expect(readProjectImportCardRecord(dataDir, CHAT, ROOT)?.routeRevision).toBe(3);

      // 3) 乱序旧代次 routeRevision=2 不得覆盖或回退
      replyCard.mockClear();
      updateCard.mockClear();
      await settleProjectImportCardOnAttach({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        rootMessageId: ROOT,
        sourceSessionId: workerSession.sessionId,
        sourceLarkAppId: WORKER_APP,
        routeRevision: 2,
        workstreamTitle: '旧代次标题',
        registrationMode: 'human_turn',
      }, { replyCard, updateCard });
      expect(replyCard).not.toHaveBeenCalled();
      expect(updateCard).not.toHaveBeenCalled();
      expect(readProjectImportCardRecord(dataDir, CHAT, ROOT)?.routeRevision).toBe(3);

      // 4) 不同 sourceSessionId 以相同 workstreamTitle 结算时，不得因同标题短路丢弃
      await settleProjectImportCardOnAttach({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        rootMessageId: ROOT,
        sourceSessionId: 'worker-session-brand-new',
        sourceLarkAppId: WORKER_APP,
        routeRevision: 1,
        workstreamTitle: '共同标题',
        registrationMode: 'coordinator_notice',
      }, { replyCard, updateCard });
      expect(replyCard).toHaveBeenCalledTimes(1);
      expect(readProjectImportCardRecord(dataDir, CHAT, ROOT)).toMatchObject({
        sourceSessionId: 'worker-session-brand-new',
        routeRevision: 1,
        workstreamTitle: '共同标题',
      });
    });
  });

  describe('4. refreshProjectImportCardsForChat 目录软链/权限防护、摘要绑定与历史卡防刷屏', () => {
    it('拦截软链 cards 目录与组/其他用户可写目录，fail-closed 返回 0', async () => {
      const targetDir = mkdtempSync(join(process.env.SESSION_DATA_DIR!, 'symlink-target-'));
      extraDirs.push(targetDir);
      const validRecord: ProjectImportCardRecord = {
        schemaVersion: 1,
        chatId: CHAT,
        rootMessageId: ROOT,
        coordinatorAppId: COORD_APP,
        messageId: 'om_sym_card',
        sourceSessionId: workerSession.sessionId,
        sourceLarkAppId: WORKER_APP,
        sourceKind: 'relay',
        routeRevision: 2,
        status: 'pending',
        reason: 'project_uninitialized',
        updatedAt: new Date().toISOString(),
      };
      const digest = createHash('sha256').update(`${CHAT}\u0000${ROOT}`).digest('hex');
      writeFileSync(join(targetDir, `${digest}.json`), JSON.stringify(validRecord), { mode: 0o600 });

      const importsDir = join(dataDir, '.dashboard-secret.project-imports');
      mkdirSync(importsDir, { recursive: true, mode: 0o700 });
      symlinkSync(targetDir, join(importsDir, 'cards'));

      const replyCard = vi.fn(async () => 'om_should_not_post');
      const updateCard = vi.fn(async () => {});
      const symlinkCount = await refreshProjectImportCardsForChat({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
      }, {
        replyCard,
        updateCard,
        findCoordinatorSession: () => coordSession,
      });
      expect(symlinkCount).toBe(0);
      expect(replyCard).not.toHaveBeenCalled();
      expect(updateCard).not.toHaveBeenCalled();

      // 换成真实目录但授予 0o777 权限 -> 同样 fail-closed
      rmSync(join(importsDir, 'cards'), { force: true });
      const cardsDir = join(importsDir, 'cards');
      mkdirSync(cardsDir, { mode: 0o700 });
      writeFileSync(join(cardsDir, `${digest}.json`), JSON.stringify(validRecord), { mode: 0o600 });
      chmodSync(cardsDir, 0o777);

      const writableCount = await refreshProjectImportCardsForChat({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
      }, {
        replyCard,
        updateCard,
        findCoordinatorSession: () => coordSession,
      });
      expect(writableCount).toBe(0);
      expect(replyCard).not.toHaveBeenCalled();
      expect(updateCard).not.toHaveBeenCalled();
    });

    it('跳过文件名 sha256 摘要与内容 (chatId, rootMessageId) 不符或畸形的卡片文件', async () => {
      const cardsDir = join(dataDir, '.dashboard-secret.project-imports', 'cards');
      mkdirSync(cardsDir, { recursive: true, mode: 0o700 });

      // 构造内容指向 ROOT 但文件名是伪造 64-hex 摘要的文件
      const spoofedName = `${'a'.repeat(64)}.json`;
      const record: ProjectImportCardRecord = {
        schemaVersion: 1,
        chatId: CHAT,
        rootMessageId: ROOT,
        coordinatorAppId: COORD_APP,
        messageId: 'om_spoofed_card',
        sourceSessionId: workerSession.sessionId,
        sourceLarkAppId: WORKER_APP,
        sourceKind: 'relay',
        routeRevision: 2,
        status: 'pending',
        reason: 'project_uninitialized',
        updatedAt: new Date().toISOString(),
      };
      writeFileSync(join(cardsDir, spoofedName), JSON.stringify(record), { mode: 0o600 });

      const replyCard = vi.fn(async () => 'om_should_not_post');
      const updateCard = vi.fn(async () => {});
      const refreshed = await refreshProjectImportCardsForChat({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
      }, {
        replyCard,
        updateCard,
        findCoordinatorSession: () => coordSession,
      });

      expect(refreshed).toBe(0);
      expect(replyCard).not.toHaveBeenCalled();
      expect(updateCard).not.toHaveBeenCalled();
    });

    it('已登记的历史卡片在群刷新时不强制 forceRefresh，即使旧卡过期也不会触发 replyCard 刷屏；pending 卡片正常刷新', async () => {
      // 先真实完成一次登记
      workerSession.ownerUnionId = 'on_same_human';
      workerSession.ownerOpenId = 'ou_worker_human';
      const clickRes = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
        findCoordinatorSession: () => coordSession,
      });
      expect(clickRes).toMatchObject({ toast: { type: 'success' } });
      expect(readProjectImportCardRecord(dataDir, CHAT, ROOT)?.status).toBe('registered');

      // 模拟旧卡已过期（若触发 updateCard 会抛 isCardGone 错误）
      const expiredErr = Object.assign(new Error('expired'), { name: 'MessageUpdateExpiredError' });
      const updateCard = vi.fn(async () => { throw expiredErr; });
      const replyCard = vi.fn(async () => 'om_repost_spam');

      await refreshProjectImportCardsForChat({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
      }, {
        updateCard,
        replyCard,
        isCardGone: () => true,
        findCoordinatorSession: () => coordSession,
      });

      expect(updateCard).not.toHaveBeenCalled();
      expect(replyCard).not.toHaveBeenCalled();
    });

    it('registered 完全 no-op 不占真实写卡名额，后续 pending 同批即可刷新', async () => {
      workerSession.ownerUnionId = 'on_same_human';
      workerSession.ownerOpenId = 'ou_worker_human';
      const clickRes = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
        findCoordinatorSession: () => coordSession,
      });
      expect(clickRes).toMatchObject({ toast: { type: 'success' } });
      const attachmentTemplate = readProjectAttachmentRecord(dataDir, CHAT, ROOT)!;
      const cardTemplate = readProjectImportCardRecord(dataDir, CHAT, ROOT)!;
      const sources = new Map<string, ProjectAttachmentRecord['source']>();
      const digests: string[] = [];
      for (let i = 0; i < 100; i++) {
        const rootMessageId = `om_noop_registered_${String(i).padStart(3, '0')}`;
        const sourceSessionId = `noop-registered-source-${i}`;
        const attachment: ProjectAttachmentRecord = {
          ...attachmentTemplate,
          operationId: `op-noop-${i}`,
          rootMessageId,
          source: { ...attachmentTemplate.source, sessionId: sourceSessionId, rootMessageId },
        };
        sources.set(sourceSessionId, attachment.source);
        writeSecureHostFileSync(projectAttachmentRecordPath(dataDir, rootMessageId), JSON.stringify(attachment));
        const record: ProjectImportCardRecord = {
          ...cardTemplate,
          rootMessageId,
          messageId: `om_noop_registered_card_${i}`,
          sourceSessionId,
        };
        writeSecureHostFileSync(projectImportCardRecordPath(dataDir, CHAT, rootMessageId), JSON.stringify(record));
        digests.push(createHash('sha256').update(`${CHAT}\u0000${rootMessageId}`).digest('hex'));
      }
      rmSync(projectImportCardRecordPath(dataDir, CHAT, ROOT), { force: true });
      rmSync(projectAttachmentRecordPath(dataDir, ROOT), { force: true });
      vi.spyOn(workstreamRuntime, 'getProjectAttachmentSource').mockImplementation(async (_appId, sessionId) => {
        const source = sources.get(sessionId);
        return source ? { ...source } : undefined;
      });

      const maxDigest = [...digests].sort().at(-1)!;
      let pendingRoot = '';
      let pendingDigest = '';
      for (let i = 0; !pendingRoot || pendingDigest <= maxDigest; i++) {
        pendingRoot = `om_noop_pending_${i}`;
        pendingDigest = createHash('sha256').update(`${CHAT}\u0000${pendingRoot}`).digest('hex');
      }
      const pending: ProjectImportCardRecord = {
        schemaVersion: 1,
        chatId: CHAT,
        rootMessageId: pendingRoot,
        coordinatorAppId: COORD_APP,
        messageId: 'om_noop_pending_card',
        sourceSessionId: 'noop-pending-source',
        sourceLarkAppId: WORKER_APP,
        sourceKind: 'relay',
        routeRevision: 2,
        status: 'pending',
        reason: 'source_unavailable',
        updatedAt: new Date().toISOString(),
      };
      writeSecureHostFileSync(projectImportCardRecordPath(dataDir, CHAT, pendingRoot), JSON.stringify(pending));
      const updateCard = vi.fn(async (_app: string, _messageId: string) => {});
      const refreshed = await refreshProjectImportCardsForChat({ dataDir, coordinatorAppId: COORD_APP, chatId: CHAT }, {
        updateCard,
        replyCard: vi.fn(async () => 'om_unexpected_reply'),
        findCoordinatorSession: () => coordSession,
      });
      expect(refreshed).toBe(1);
      expect(updateCard.mock.calls.map(call => call[1])).toEqual(['om_noop_pending_card']);
    });

    it('群刷新每批最多写100张卡，后续调用与 drain 均能处理剩余 pending', async () => {
      const cardsDir = join(dataDir, '.dashboard-secret.project-imports', 'cards');
      mkdirSync(cardsDir, { recursive: true, mode: 0o700 });
      const now = new Date().toISOString();
      for (let i = 0; i < 101; i++) {
        const rootId = `om_bulk_root_${String(i).padStart(3, '0')}`;
        const digest = createHash('sha256').update(`${CHAT}\u0000${rootId}`).digest('hex');
        const rec: ProjectImportCardRecord = {
          schemaVersion: 1,
          chatId: CHAT,
          rootMessageId: rootId,
          coordinatorAppId: COORD_APP,
          messageId: `om_bulk_card_${i}`,
          sourceSessionId: `bulk-session-${i}`,
          sourceLarkAppId: WORKER_APP,
          sourceKind: 'relay',
          routeRevision: 1,
          status: 'pending',
          reason: 'source_unavailable',
          updatedAt: now,
        };
        writeFileSync(join(cardsDir, `${digest}.json`), JSON.stringify(rec), { mode: 0o600 });
      }

      const updateCard = vi.fn(async (_app: string, _messageId: string) => {});
      const transport = {
        updateCard,
        replyCard: vi.fn(async () => 'om_bulk_reply'),
        findCoordinatorSession: () => coordSession,
      };
      const input = { dataDir, coordinatorAppId: COORD_APP, chatId: CHAT };
      expect(await refreshProjectImportCardsForChat(input, transport)).toBe(100);
      expect(updateCard).toHaveBeenCalledTimes(100);
      const firstMessages = new Set(updateCard.mock.calls.map(call => call[1]));
      const remaining = Array.from({ length: 101 }, (_, i) => `om_bulk_card_${i}`)
        .filter(messageId => !firstMessages.has(messageId));
      expect(remaining).toHaveLength(1);

      updateCard.mockClear();
      expect(await refreshProjectImportCardsForChat(input, transport)).toBe(1);
      expect(updateCard.mock.calls.map(call => call[1])).toEqual(remaining);

      updateCard.mockClear();
      expect(await refreshProjectImportCardsForChat(input, transport, { drain: true })).toBe(101);
      expect(new Set(updateCard.mock.calls.map(call => call[1]))).toEqual(
        new Set(Array.from({ length: 101 }, (_, i) => `om_bulk_card_${i}`)),
      );
    });

    it('跨群记录只消耗当前扫描批次，drain 会继续到目标 chat', async () => {
      const cardsDir = join(dataDir, '.dashboard-secret.project-imports', 'cards');
      mkdirSync(cardsDir, { recursive: true, mode: 0o700 });
      const now = new Date().toISOString();
      let maxDigest = '';
      for (let i = 0; i < 500; i++) {
        const rootMessageId = `om_other_chat_${String(i).padStart(3, '0')}`;
        const record: ProjectImportCardRecord = {
          schemaVersion: 1,
          chatId: 'oc_other_refresh_group',
          rootMessageId,
          coordinatorAppId: COORD_APP,
          messageId: `om_other_chat_card_${i}`,
          sourceSessionId: `other-chat-source-${i}`,
          sourceLarkAppId: WORKER_APP,
          sourceKind: 'relay',
          routeRevision: 1,
          status: 'pending',
          reason: 'source_unavailable',
          updatedAt: now,
        };
        const digest = createHash('sha256').update(`${record.chatId}\u0000${rootMessageId}`).digest('hex');
        maxDigest = maxDigest < digest ? digest : maxDigest;
        writeFileSync(join(cardsDir, `${digest}.json`), JSON.stringify(record), { mode: 0o600 });
      }
      let targetRoot = '';
      let targetDigest = '';
      for (let i = 0; !targetRoot || targetDigest <= maxDigest; i++) {
        targetRoot = `om_target_after_global_window_${i}`;
        targetDigest = createHash('sha256').update(`${CHAT}\u0000${targetRoot}`).digest('hex');
      }
      const target: ProjectImportCardRecord = {
        schemaVersion: 1,
        chatId: CHAT,
        rootMessageId: targetRoot,
        coordinatorAppId: COORD_APP,
        messageId: 'om_target_after_global_window_card',
        sourceSessionId: 'target-after-global-window',
        sourceLarkAppId: WORKER_APP,
        sourceKind: 'relay',
        routeRevision: 1,
        status: 'pending',
        reason: 'source_unavailable',
        updatedAt: now,
      };
      writeFileSync(join(cardsDir, `${targetDigest}.json`), JSON.stringify(target), { mode: 0o600 });
      const updateCard = vi.fn(async (_app: string, _messageId: string) => {});
      const refreshed = await refreshProjectImportCardsForChat(
        { dataDir, coordinatorAppId: COORD_APP, chatId: CHAT },
        { updateCard, replyCard: vi.fn(async () => 'om_unexpected_reply'), findCoordinatorSession: () => coordSession },
        { drain: true },
      );
      expect(refreshed).toBe(1);
      expect(updateCard.mock.calls.map(call => call[1])).toEqual(['om_target_after_global_window_card']);
    });
  });

  describe('5. 写盘故障隔离、publish 入参/routeRevision 健壮性与跨 dataDir 锁隔离', () => {
    it('attach 提交成功后即使本地卡片索引写盘失败，仍返回 success toast 与 settledCard', async () => {
      workerSession.ownerUnionId = 'on_same_human';
      workerSession.ownerOpenId = 'ou_worker_human';

      const cardsDir = join(dataDir, '.dashboard-secret.project-imports', 'cards');
      mkdirSync(cardsDir, { recursive: true, mode: 0o700 });

      const warnSpy = vi.spyOn(logger, 'warn');
      const res = await handleProjectImportCardAction(makeConfirmClick(), COORD_APP, {
        resolveOperator: async () => ({ openId: 'ou_coord_human', unionId: 'on_same_human' }),
        findCoordinatorSession: () => coordSession,
        onCardAttached: async () => {
          // A non-directory collision fails for root and unprivileged users alike.
          rmSync(cardsDir, { recursive: true, force: true });
          writeFileSync(cardsDir, 'not a directory');
        },
      });

      expect(res).toMatchObject({
        toast: { type: 'success' },
        card: { type: 'raw', data: expect.objectContaining({ header: expect.objectContaining({ template: 'green' }) }) },
      });
      expect(readProjectGroup(dataDir, CHAT)?.workstreams).toHaveLength(1);
      const warns = warnSpy.mock.calls.map(c => String(c[0])).join('\n');
      expect(warns).toContain('post-attach record write failed');
    });

    it('publishOrRefreshProjectImportCard 校验非法入参并过滤非正整数 routeRevisionFallback，避免毒化记录', async () => {
      await expect(publishOrRefreshProjectImportCard({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        rootMessageId: ROOT,
        sourceSessionId: 'bad\nsession',
        sourceLarkAppId: WORKER_APP,
      })).rejects.toThrow('invalid_project_import_card_input');

      // 源会话不存在时传入 routeRevisionFallback: 0，必须兜底为 1 且可正常回读
      vi.spyOn(workstreamRuntime, 'getProjectAttachmentSource').mockResolvedValueOnce(undefined);
      const replyCard = vi.fn(async () => 'om_safe_rev_card');
      const res = await publishOrRefreshProjectImportCard({
        dataDir,
        coordinatorAppId: COORD_APP,
        chatId: CHAT,
        rootMessageId: ROOT,
        sourceSessionId: workerSession.sessionId,
        sourceLarkAppId: WORKER_APP,
        routeRevisionFallback: 0,
      }, {
        replyCard,
        updateCard: vi.fn(async () => {}),
        findCoordinatorSession: () => coordSession,
      });

      expect(res.cardPosted).toBe(true);
      const persisted = readProjectImportCardRecord(dataDir, CHAT, ROOT);
      expect(persisted).toBeDefined();
      expect(persisted?.routeRevision).toBe(1);
    });

    it('不同 dataDir 上对相同 (chatId, rootMessageId) 的卡片操作互不串行阻塞', async () => {
      const otherDir = mkdtempSync(join(process.env.SESSION_DATA_DIR!, 'project-import-card-other-'));
      extraDirs.push(otherDir);
      await writeGroupCollaborationMode(otherDir, {
        chatId: CHAT,
        mode: 'project',
        coordinatorAppId: COORD_APP,
        workerAppIds: [WORKER_APP],
        importedSessionPolicy: 'notify',
      });

      let releaseFirst!: () => void;
      const firstStarted = new Promise<void>(resolveStarted => {
        const firstPromise = publishOrRefreshProjectImportCard({
          dataDir,
          coordinatorAppId: COORD_APP,
          chatId: CHAT,
          rootMessageId: ROOT,
          sourceSessionId: workerSession.sessionId,
          sourceLarkAppId: WORKER_APP,
        }, {
          replyCard: () => new Promise<string>(resolveReply => {
            resolveStarted();
            releaseFirst = () => resolveReply('om_first_dir_card');
          }),
          updateCard: vi.fn(async () => {}),
          findCoordinatorSession: () => coordSession,
        });
        void firstPromise;
      });

      await firstStarted;

      // 在 firstPromise 仍卡在 replyCard 时，第二个 dataDir 的同群同根调用必须立即完成
      const secondResult = await Promise.race([
        publishOrRefreshProjectImportCard({
          dataDir: otherDir,
          coordinatorAppId: COORD_APP,
          chatId: CHAT,
          rootMessageId: ROOT,
          sourceSessionId: workerSession.sessionId,
          sourceLarkAppId: WORKER_APP,
        }, {
          replyCard: vi.fn(async () => 'om_second_dir_card'),
          updateCard: vi.fn(async () => {}),
          findCoordinatorSession: () => coordSession,
        }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('cross_datadir_lock_blocked')), 1500)),
      ]);

      expect(secondResult.messageId).toBe('om_second_dir_card');
      releaseFirst();
    });
  });
});
