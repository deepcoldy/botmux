import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SuperAgentStore, superAgentDbPath } from '../src/core/superagent/store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const tempDirs: string[] = [];

function createTempStore(): { dir: string; store: SuperAgentStore } {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-sa-store-'));
  tempDirs.push(dir);
  return { dir, store: new SuperAgentStore(superAgentDbPath(dir)) };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('SuperAgentStore (SQLite 持久层)', () => {
  it('按 routerAppId 独立分配单调 Ticket 编号并跨重启持久保留', () => {
    const { dir, store } = createTempStore();
    const t1 = store.createTicket({
      routerAppId: 'cli_router_a',
      title: '排查登录超时',
      originChatId: 'oc_dm_a',
      workerAppId: 'cli_worker_1',
      workerChatId: 'oc_workers',
      workerThreadRoot: 'om_thread_1',
      initialSubscriptions: [
        { kind: 'thread', chatId: 'oc_workers', refId: 'om_thread_1' },
        { kind: 'anchor_msg', chatId: 'oc_dm_a', refId: 'om_receipt_1' },
      ],
      now: 1000,
    });
    const t2 = store.createTicket({
      routerAppId: 'cli_router_a',
      title: '优化编译速度',
      originChatId: 'oc_dm_a',
      now: 2000,
    });
    const otherAppTicket = store.createTicket({
      routerAppId: 'cli_router_b',
      title: '另一个 bot 的工单',
      originChatId: 'oc_dm_b',
      now: 3000,
    });

    expect(t1.ticketId).toBe('T-1');
    expect(t2.ticketId).toBe('T-2');
    expect(otherAppTicket.ticketId).toBe('T-1');
    store.close();

    // 模拟 daemon 重启重新打开 SQLite
    const reopened = new SuperAgentStore(superAgentDbPath(dir));
    try {
      expect(reopened.getTicket('cli_router_a', 'T-1')?.title).toBe('排查登录超时');
      expect(reopened.findTicketsBySubscription('cli_router_a', 'anchor_msg', 'oc_dm_a', 'om_receipt_1').map(t => t.ticketId)).toEqual(['T-1']);
      expect(reopened.findTicketByWorkerThread('cli_worker_1', 'oc_workers', 'om_thread_1')?.ticketId).toBe('T-1');
      const t3 = reopened.createTicket({ routerAppId: 'cli_router_a', title: '重启后新工单', originChatId: 'oc_dm_a', now: 4000 });
      expect(t3.ticketId).toBe('T-3');
    } finally {
      reopened.close();
    }
  });

  it('reserveTicketId 原子预占编号，建单复用预占号且不回退序号', () => {
    const { store } = createTempStore();
    try {
      expect(store.reserveTicketId('cli_r')).toBe('T-1');
      expect(store.reserveTicketId('cli_r')).toBe('T-2');
      const created = store.createTicket({
        routerAppId: 'cli_r', title: '预占号建单', originChatId: 'oc_dm', reservedTicketId: 'T-1', now: 1000,
      });
      expect(created.ticketId).toBe('T-1');
      expect(store.createTicket({ routerAppId: 'cli_r', title: '下一个', originChatId: 'oc_dm', now: 2000 }).ticketId).toBe('T-3');
      expect(() => store.createTicket({
        routerAppId: 'cli_r', title: '非法预占号', originChatId: 'oc_dm', reservedTicketId: 'bad', now: 3000,
      })).toThrow('invalid reserved ticket id');
      // 越过安全整数上限的预占号同样拒绝，避免写出无法经 normalizeTicketId 寻址的 T-2^53。
      expect(() => store.createTicket({
        routerAppId: 'cli_r', title: '超大预占号', originChatId: 'oc_dm',
        reservedTicketId: `T-${Number.MAX_SAFE_INTEGER + 1}`, now: 5000,
      })).toThrow('invalid reserved ticket id');
      // 恰好等于上限 MAX_SAFE_TICKET_SEQ（2^53-1）的预占号也拒绝：reserved 路径也要保留 >= 上界守卫。
      expect(() => store.createTicket({
        routerAppId: 'cli_r', title: '上限边界预占号', originChatId: 'oc_dm',
        reservedTicketId: `T-${Number.MAX_SAFE_INTEGER}`, now: 6000,
      })).toThrow('invalid reserved ticket id');
      // 重复使用已占用的预占号必须失败并整体回滚，不能覆盖已有工单。
      expect(() => store.createTicket({
        routerAppId: 'cli_r', title: '重复预占号', originChatId: 'oc_dm', reservedTicketId: 'T-1', now: 4000,
      })).toThrow();
      expect(store.getTicket('cli_r', 'T-1')?.title).toBe('预占号建单');
    } finally {
      store.close();
    }
  });

  it('reservedTicketId 领先或落后序号表时都不回退/不撞号', () => {
    const { store } = createTempStore();
    try {
      // 未经过 reserve 直接给出领先编号（旧库恢复等场景）：序号表必须前推到编号之后，
      // 否则下一张普通工单仍从 T-1 分配，最终撞上已存在的 T-100。
      expect(store.createTicket({
        routerAppId: 'cli_r', title: '外部恢复编号', originChatId: 'oc_dm',
        reservedTicketId: 'T-100', now: 1000,
      }).ticketId).toBe('T-100');
      expect(store.createTicket({
        routerAppId: 'cli_r', title: '前推之后的下一张', originChatId: 'oc_dm', now: 2000,
      }).ticketId).toBe('T-101');
      // 更小的预占号不得把已经前推的序号表拉回。
      expect(store.createTicket({
        routerAppId: 'cli_r', title: '较小预占号', originChatId: 'oc_dm',
        reservedTicketId: 'T-50', now: 3000,
      }).ticketId).toBe('T-50');
      expect(store.createTicket({
        routerAppId: 'cli_r', title: '不回退的下一张', originChatId: 'oc_dm', now: 4000,
      }).ticketId).toBe('T-102');
    } finally {
      store.close();
    }
  });

  it.each([0, -2])('拒绝不可寻址的工单序号 %i，预占与直接建单均不改库', seq => {
    const { dir, store } = createTempStore();
    const db = openDatabaseSyncOrThrow(superAgentDbPath(dir));
    const routerAppId = 'cli_router_a';
    try {
      db.prepare('INSERT INTO sa_ticket_seq (router_app_id, next_seq) VALUES (?, ?)').run(routerAppId, seq);
      expect(() => store.reserveTicketId(routerAppId)).toThrow(/invalid.*sequence/);
      expect(() => store.createTicket({ routerAppId, title: '不可寻址', originChatId: 'oc_dm_a' }))
        .toThrow(/invalid.*sequence/);
      expect(db.prepare('SELECT next_seq FROM sa_ticket_seq WHERE router_app_id = ?').get(routerAppId))
        .toMatchObject({ next_seq: seq });
      expect(store.listTickets(routerAppId, { limit: 10 })).toEqual([]);
      expect(store.reserveTicketId('cli_router_b')).toBe('T-1');
    } finally {
      db.close();
      store.close();
    }
  });

it('工单序号到达 JS 安全整数上限时显式耗尽，不生成无法寻址的 T-2^53', () => {
    const { dir, store } = createTempStore();
    const dbPath = superAgentDbPath(dir);
    const seed = openDatabaseSyncOrThrow(dbPath);
    try {
      seed
        .prepare(
          `INSERT INTO sa_ticket_seq (router_app_id, next_seq) VALUES (?, ?)
           ON CONFLICT(router_app_id) DO UPDATE SET next_seq = excluded.next_seq`,
        )
        .run('cli_router_a', Number.MAX_SAFE_INTEGER - 1);
    } finally {
      seed.close();
    }

    // 最后一个安全序号 MAX_SAFE_INTEGER-1 仍可正常建单，计数器推进到 MAX_SAFE_INTEGER。
    const last = store.createTicket({ routerAppId: 'cli_router_a', title: '最后一个安全序号', originChatId: 'oc_dm_a', now: 1000 });
    expect(last.ticketId).toBe(`T-${Number.MAX_SAFE_INTEGER - 1}`);

    // 再建单会读到 MAX_SAFE_INTEGER：显式失败，而不是写出 T-9007199254740992 并让计数器停转。
    expect(() => store.createTicket({ routerAppId: 'cli_router_a', title: '越界', originChatId: 'oc_dm_a', now: 2000 }))
      .toThrow(/exhausted/);

    // 失败不得推进计数器，也不得留下无法经 normalizeTicketId 寻址的工单。
    const reopened = new SuperAgentStore(dbPath);
    try {
      expect(reopened.getTicket('cli_router_a', `T-${Number.MAX_SAFE_INTEGER}`)).toBeUndefined();
      expect(reopened.listTickets('cli_router_a', { limit: 10 }).map(t => t.ticketId))
        .toEqual([`T-${Number.MAX_SAFE_INTEGER - 1}`]);
    } finally {
      reopened.close();
      store.close();
    }
  });
  it('支持 N:M 订阅、退订与关单自动退出活跃直通集合', () => {
    const { store } = createTempStore();
    try {
      const t1 = store.createTicket({ routerAppId: 'cli_r', title: '前端改造', originChatId: 'oc_dm', now: 1000 });
      const t2 = store.createTicket({ routerAppId: 'cli_r', title: '后端改造', originChatId: 'oc_dm', now: 2000 });

      store.subscribe('cli_r', t1.ticketId, 'thread', 'oc_proj', 'om_shared_topic', 2100);
      store.subscribe('cli_r', t2.ticketId, 'thread', 'oc_proj', 'om_shared_topic', 2200);
      expect(store.findTicketsBySubscription('cli_r', 'thread', 'oc_proj', 'om_shared_topic').map(t => t.ticketId)).toEqual(['T-2', 'T-1']);

      // 退订 T-2 后只剩 T-1
      expect(store.unsubscribe('cli_r', t2.ticketId, 'thread', 'oc_proj', 'om_shared_topic', 2300)).toBe(true);
      expect(store.findTicketsBySubscription('cli_r', 'thread', 'oc_proj', 'om_shared_topic').map(t => t.ticketId)).toEqual(['T-1']);

      // 关闭 T-1 后默认不再命中活跃直通；显式 includeClosed 仍可回查
      store.updateTicket('cli_r', t1.ticketId, { status: 'closed', now: 2400 });
      expect(store.findTicketsBySubscription('cli_r', 'thread', 'oc_proj', 'om_shared_topic')).toEqual([]);
      expect(store.findTicketsBySubscription('cli_r', 'thread', 'oc_proj', 'om_shared_topic', { includeClosed: true }).map(t => t.ticketId)).toEqual(['T-1']);
    } finally {
      store.close();
    }
  });

  it('入站事件认领具备幂等性，且失败事件允许重领不永久静默', () => {
    const { store } = createTempStore();
    try {
      const c1 = store.claimRoutingEvent({
        routerAppId: 'cli_r',
        sourceChatId: 'oc_dm',
        sourceMessageId: 'om_in_1',
        path: 'passthrough_quote',
        ticketId: 'T-1',
        now: 1000,
      });
      expect(c1.claimed).toBe(true);

      // 仍在途时重复到达 → 拒绝二次投递
      const dup = store.claimRoutingEvent({
        routerAppId: 'cli_r',
        sourceChatId: 'oc_dm',
        sourceMessageId: 'om_in_1',
        path: 'passthrough_quote',
        ticketId: 'T-1',
        now: 1100,
      });
      expect(dup.claimed).toBe(false);

      // 标记失败后允许重试接管
      store.settleRoutingEvent('cli_r', 'om_in_1', 'failed', { detail: 'timeout', now: 1200 });
      const reclaimed = store.claimRoutingEvent({
        routerAppId: 'cli_r',
        sourceChatId: 'oc_dm',
        sourceMessageId: 'om_in_1',
        path: 'passthrough_quote',
        ticketId: 'T-1',
        now: 1300,
      });
      expect(reclaimed.claimed && reclaimed.reclaimed).toBe(true);

      // 送达后再来重投 → 永远幂等拒绝
      store.settleRoutingEvent('cli_r', 'om_in_1', 'delivered', { now: 1400 });
      const afterDelivered = store.claimRoutingEvent({
        routerAppId: 'cli_r',
        sourceChatId: 'oc_dm',
        sourceMessageId: 'om_in_1',
        path: 'passthrough_quote',
        ticketId: 'T-1',
        now: 1500,
      });
      expect(afterDelivered.claimed).toBe(false);
    } finally {
      store.close();
    }
  });

  it('recordHandback 严格执行单消息退回次数上限防死循环', () => {
    const { store } = createTempStore();
    try {
      const h1 = store.recordHandback({
        routerAppId: 'cli_r',
        sourceChatId: 'oc_dm',
        sourceMessageId: 'om_user_99',
        ticketId: 'T-1',
        reason: '非本模块问题',
        maxHandbacks: 2,
        now: 1000,
      });
      expect(h1.ok && h1.event.handbackCount).toBe(1);

      const h2 = store.recordHandback({
        routerAppId: 'cli_r',
        sourceChatId: 'oc_dm',
        sourceMessageId: 'om_user_99',
        ticketId: 'T-2',
        reason: '仍不属于我',
        maxHandbacks: 2,
        now: 2000,
      });
      expect(h2.ok && h2.event.handbackCount).toBe(2);

      const h3 = store.recordHandback({
        routerAppId: 'cli_r',
        sourceChatId: 'oc_dm',
        sourceMessageId: 'om_user_99',
        ticketId: 'T-3',
        reason: '第三次退回必须被阻断',
        maxHandbacks: 2,
        now: 3000,
      });
      expect(h3).toEqual({
        ok: false,
        reason: 'handback_limit_exceeded',
        handbackCount: 2,
        maxHandbacks: 2,
      });
    } finally {
      store.close();
    }
  });

  it('两个 SQLite 连接同时启动重领同一外部请求时只有一方成功', () => {
    const { dir, store } = createTempStore();
    const second = new SuperAgentStore(superAgentDbPath(dir));
    try {
      store.createExternalTurn({
        requestId: 'req_atomic_recovery', routerAppId: 'cli_r', externalChatId: 'ec', externalThreadId: 'et',
        path: 'router_eval', requestPayload: '{"text":"hi"}', now: 1_000,
      });
      const opts = {
        automatic: true,
        includeAllDispatching: true,
        expectedUpdatedAt: 1_000,
        expectedDeliveryAttempts: 1,
        now: 2_000,
      };
      const first = store.claimExternalTurnRetry('cli_r', 'req_atomic_recovery', opts);
      const loser = second.claimExternalTurnRetry('cli_r', 'req_atomic_recovery', opts);
      expect(first.claimed).toBe(true);
      expect(loser.claimed).toBe(false);
      expect(second.getExternalTurn('cli_r', 'req_atomic_recovery')?.deliveryAttempts).toBe(2);
    } finally {
      store.close();
      second.close();
    }
  });

  it('createTicketWithExternalBinding 绑定失败时整体回滚工单与订阅', () => {
    const { store } = createTempStore();
    try {
      store.createExternalTurn({ requestId: 'req_done', routerAppId: 'cli_r', externalChatId: 'ec', externalThreadId: 'et', path: 'router_eval', now: 1 });
      store.settleExternalTurn('cli_r', 'req_done', 'completed', { replyText: '已完成', now: 2 });
      const result = store.createTicketWithExternalBinding({
        routerAppId: 'cli_r', title: '不得残留', status: 'running', originChatId: 'oc_dm',
        workerAppId: 'cli_r', workerChatId: 'oc_w', workerThreadRoot: 'om_w', now: 3,
        externalRequestId: 'req_done', externalChatId: 'ec', externalThreadId: 'et',
        initialSubscriptions: [{ kind: 'external', chatId: 'ec', refId: 'et' }],
        workerTurnId: ticketId => `sa-init:${ticketId}:3`,
      });
      expect(result).toMatchObject({ ok: false, reason: 'external_turn_not_pending' });
      expect(store.listTickets('cli_r', { activeOnly: false, limit: 10 })).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it('持久代际阻止旧重放/旧 relay 回退新回合，同回合早 relay 不翻态，closed 永不复活', () => {
    const { store } = createTempStore();
    try {
      const ticket = store.createTicket({
        routerAppId: 'cli_r', title: '持久代际', status: 'done',
        workerAppId: 'cli_r', workerChatId: 'oc_w', workerThreadRoot: 'om_w',
        originChatId: 'oc_g', originMessageId: 'om_orig', now: 1000,
      });
      const claim = (messageId: string, now: number) => store.claimRoutingEvent({
        routerAppId: 'cli_r', sourceChatId: 'oc_g', sourceMessageId: messageId,
        path: 'passthrough_tag', ticketId: ticket.ticketId,
        turnClaims: [{ ticketId: ticket.ticketId, turnId: `sa-pt:${messageId}:${ticket.ticketId}` }],
        now,
      });
      const turnOf = (result: ReturnType<typeof claim>) => {
        if (!result.claimed) throw new Error('event must be claimed');
        return result.event.workerTurns![ticket.ticketId]!;
      };
      const mark = (messageId: string, turn: { generation: number; turnId: string }, now: number) =>
        store.markRoutedIfActive('cli_r', ticket.ticketId, {
          sourceMessageId: messageId, workerTurnId: turn.turnId, workerGeneration: turn.generation,
          allowDoneReopen: true, now,
        });

      const turnA = turnOf(claim('om_a', 2000));
      expect(turnA.generation).toBe(1);
      expect(mark('om_a', turnA, 2100)?.status).toBe('running');
      const turnB = turnOf(claim('om_b', 3000));
      expect(turnB.generation).toBeGreaterThan(turnA.generation);
      expect(mark('om_b', turnB, 3100)?.originMessageId).toBe('om_b');

      // 旧 A relay 只能留痕，不得把在途 B 提前完成或覆盖 B 的摘要。
      const stale = store.applyRelayForTurn('cli_r', ticket.ticketId, {
        workerTurnId: turnA.turnId, status: 'done', summary: '旧 A 的结论', now: 3200,
      });
      expect(stale).toMatchObject({ stale: true, turnRequired: false });
      expect(stale?.ticket.status).toBe('running');
      expect(stale?.ticket.summary).not.toBe('旧 A 的结论');
      const doneB = store.applyRelayForTurn('cli_r', ticket.ticketId, {
        workerTurnId: turnB.turnId, status: 'done', summary: '新 B 已完成', now: 3300,
      });
      expect(doneB?.ticket).toMatchObject({ status: 'done', summary: '新 B 已完成', originMessageId: 'om_b' });

      // A 失败重领保留原 generation；post-deliver 写回不得翻态或回退 origin。
      store.settleRoutingEvent('cli_r', 'om_a', 'failed', { now: 3400 });
      const replayA = claim('om_a', 3500);
      expect(turnOf(replayA)).toEqual(turnA);
      expect(mark('om_a', turnA, 3600)).toBeUndefined();
      expect(store.getTicket('cli_r', ticket.ticketId)).toMatchObject({ status: 'done', originMessageId: 'om_b' });

      // 当前 C 在 deliver 响应前完成：post-deliver 只补 origin，不得把 done 翻回 running。
      const turnC = turnOf(claim('om_c', 4000));
      const earlyDone = store.applyRelayForTurn('cli_r', ticket.ticketId, {
        workerTurnId: turnC.turnId, status: 'done', summary: 'C 已完成', now: 4100,
      });
      expect(earlyDone?.ticket.status).toBe('done');
      expect(mark('om_c', turnC, 4200)).toMatchObject({ status: 'done', originMessageId: 'om_c' });

      const claimedD = store.beginTicketTurn('cli_r', ticket.ticketId, 'sa-route:T-1:4300')!;
      const turnD = { generation: claimedD.activeWorkerGeneration, turnId: claimedD.activeWorkerTurnId! };
      expect(mark('om_d', turnD, 4400)?.status).toBe('running');
      expect(store.failTicketTurnIfCurrent('cli_r', ticket.ticketId, turnD.turnId, '当前 D 投递失败', 4500))
        .toMatchObject({ status: 'waiting', summary: '当前 D 投递失败' });
      expect(store.failTicketTurnIfCurrent('cli_r', ticket.ticketId, turnC.turnId, '旧 C 迟到失败', 4600))
        .toMatchObject({ status: 'waiting', summary: '当前 D 投递失败' });

      store.updateTicket('cli_r', ticket.ticketId, { status: 'closed', now: 5000 });
      expect(store.beginTicketTurn('cli_r', ticket.ticketId, 'sa-pt:om_closed:T-1')).toBeUndefined();
      expect(mark('om_c', turnC, 5100)).toBeUndefined();
      expect(store.applyRelayForTurn('cli_r', ticket.ticketId, {
        workerTurnId: turnC.turnId, status: 'running', summary: '不得复活', now: 5200,
      })?.ticket.status).toBe('closed');
    } finally {
      store.close();
    }
  });

  it('external 首次绑定分配代际，同 requestId 重试不重新成为最新回合', () => {
    const { store } = createTempStore();
    try {
      const ticket = store.createTicket({
        routerAppId: 'cli_r', title: 'external 代际', status: 'running', originChatId: 'oc_g',
        workerAppId: 'cli_r', workerChatId: 'oc_w', workerThreadRoot: 'om_w', now: 1000,
      });
      store.createExternalTurn({
        requestId: 'req_generation', routerAppId: 'cli_r', externalChatId: 'ec', externalThreadId: 'et',
        path: 'router_eval', now: 1100,
      });
      const bound = store.bindExternalTurnTicket('cli_r', 'req_generation', ticket.ticketId, 1200, 'sa-ext:req_generation');
      expect(bound?.workerGeneration).toBe(1);
      expect(store.getTicket('cli_r', ticket.ticketId)).toMatchObject({
        activeWorkerGeneration: 1, activeWorkerTurnId: 'sa-ext:req_generation',
      });

      const newer = store.beginTicketTurn('cli_r', ticket.ticketId, 'sa-route:T-1:1300')!;
      expect(newer.activeWorkerGeneration).toBeGreaterThan(bound!.workerGeneration!);
      const retry = store.bindExternalTurnTicket('cli_r', 'req_generation', ticket.ticketId, 1400, 'sa-ext:req_generation');
      expect(retry?.workerGeneration).toBe(bound?.workerGeneration);
      expect(store.getTicket('cli_r', ticket.ticketId)?.activeWorkerTurnId).toBe('sa-route:T-1:1300');
      expect(store.markRoutedIfActive('cli_r', ticket.ticketId, {
        workerTurnId: 'sa-ext:req_generation', workerGeneration: bound!.workerGeneration,
        sourceMessageId: 'external:req_generation', allowDoneReopen: true, now: 1500,
      })).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('v8 SQLite 升级到 v9 保留旧数据并启用持久代际', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-sa-store-v8-'));
    tempDirs.push(dir);
    const dbPath = superAgentDbPath(dir);
    const legacy = openDatabaseSyncOrThrow(dbPath);
    try {
      legacy.exec(`
        PRAGMA user_version = 8;
        CREATE TABLE sa_tickets (
          router_app_id TEXT NOT NULL, ticket_id TEXT NOT NULL, seq INTEGER NOT NULL,
          title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
          origin_chat_id TEXT NOT NULL, origin_message_id TEXT, owner_open_id TEXT,
          worker_app_id TEXT, worker_chat_id TEXT, worker_thread_root TEXT, worker_thread_id TEXT,
          worker_session_id TEXT, working_dir TEXT, created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL, last_routed_at INTEGER NOT NULL,
          handback_count INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (router_app_id, ticket_id)
        );
        CREATE TABLE sa_routing_events (
          event_id INTEGER PRIMARY KEY AUTOINCREMENT, router_app_id TEXT NOT NULL,
          source_chat_id TEXT NOT NULL, source_message_id TEXT NOT NULL, source_preview TEXT,
          parent_message_id TEXT, root_message_id TEXT, path TEXT NOT NULL, ticket_id TEXT,
          target_app_id TEXT, target_chat_id TEXT, target_thread_root TEXT, status TEXT NOT NULL,
          lease_owner TEXT, lease_attempt INTEGER NOT NULL DEFAULT 0, delivered_ticket_ids TEXT,
          handback_count INTEGER NOT NULL DEFAULT 0, detail TEXT, recovery_payload TEXT,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          UNIQUE (router_app_id, source_message_id)
        );
        CREATE TABLE sa_external_turns (
          request_id TEXT PRIMARY KEY, client_request_id TEXT, router_app_id TEXT NOT NULL,
          external_chat_id TEXT NOT NULL, external_thread_id TEXT NOT NULL, external_message_id TEXT,
          ticket_id TEXT, path TEXT NOT NULL, status TEXT NOT NULL,
          delivery_state TEXT NOT NULL DEFAULT 'accepted', delivery_attempts INTEGER NOT NULL DEFAULT 1,
          worker_turn_id TEXT, request_payload TEXT, reply_text TEXT, error TEXT,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        INSERT INTO sa_tickets (
          router_app_id, ticket_id, seq, title, status, origin_chat_id, created_at, updated_at, last_routed_at
        ) VALUES ('cli_legacy', 'T-1', 1, '旧数据', 'done', 'oc_g', 1, 1, 1);
        INSERT INTO sa_routing_events (
          router_app_id, source_chat_id, source_message_id, path, status, created_at, updated_at
        ) VALUES ('cli_legacy', 'oc_g', 'om_old', 'passthrough_tag', 'failed', 1, 1);
        INSERT INTO sa_external_turns (
          request_id, router_app_id, external_chat_id, external_thread_id, path, status, created_at, updated_at
        ) VALUES ('req_old', 'cli_legacy', 'ec', 'et', 'router_eval', 'pending', 1, 1);
      `);
    } finally {
      legacy.close();
    }

    const store = new SuperAgentStore(dbPath);
    try {
      expect(store.getTicket('cli_legacy', 'T-1')).toMatchObject({
        title: '旧数据', status: 'done', activeWorkerGeneration: 0,
      });
      expect(store.getRoutingEvent('cli_legacy', 'om_old')?.workerTurns).toBeUndefined();
      expect(store.getExternalTurn('cli_legacy', 'req_old')?.workerGeneration).toBeUndefined();
      // 尚未分配新代际时，旧 Worker 的迟到 progress 只能留痕，不得复活 legacy done。
      expect(store.applyRelayForTurn('cli_legacy', 'T-1', {
        workerTurnId: 'legacy_old_turn', status: 'running', summary: 'legacy late progress', now: 2,
      })?.ticket).toMatchObject({
        status: 'done', summary: 'legacy late progress', activeWorkerGeneration: 0,
      });
      // receipt 尚未提交时同 token 重试，仍不得因第一次补写 token 而复活 done。
      expect(store.applyRelayForTurn('cli_legacy', 'T-1', {
        workerTurnId: 'legacy_old_turn', status: 'running', summary: 'legacy late retry', now: 3,
      })?.ticket).toMatchObject({
        status: 'done', summary: 'legacy late retry', activeWorkerGeneration: 0,
      });
      const claimed = store.beginTicketTurn('cli_legacy', 'T-1', 'sa-pt:om_migrated:T-1')!;
      expect(claimed).toMatchObject({ activeWorkerGeneration: 1, activeWorkerTurnId: 'sa-pt:om_migrated:T-1' });
      expect(store.markRoutedIfActive('cli_legacy', 'T-1', {
        sourceMessageId: 'om_migrated', workerTurnId: claimed.activeWorkerTurnId,
        workerGeneration: claimed.activeWorkerGeneration, allowDoneReopen: true, now: 2,
      })).toMatchObject({ status: 'running', originMessageId: 'om_migrated' });
    } finally {
      store.close();
    }
    const verify = openDatabaseSyncOrThrow(dbPath);
    try {
      expect((verify.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(13);
      const ticketCols = verify.prepare('PRAGMA table_info(sa_tickets)').all() as Array<{ name: string }>;
      expect(ticketCols.some(col => col.name === 'completed_worker_generation')).toBe(true);
      expect(ticketCols.some(col => col.name === 'origin_root_message_id')).toBe(true);
      const routerStateCols = verify.prepare('PRAGMA table_info(sa_router_state)').all() as Array<{ name: string }>;
      expect(routerStateCols.some(col => col.name === 'last_origin_root_message_id')).toBe(true);
      const eventCols = verify.prepare('PRAGMA table_info(sa_routing_events)').all() as Array<{ name: string }>;
      expect(eventCols.some(col => col.name === 'worker_turns')).toBe(true);
      const externalCols = verify.prepare('PRAGMA table_info(sa_external_turns)').all() as Array<{ name: string }>;
      expect(externalCols.some(col => col.name === 'worker_generation')).toBe(true);
      const completionCols = verify.prepare('PRAGMA table_info(sa_internal_completions)').all() as Array<{ name: string }>;
      expect(completionCols.some(col => col.name === 'prompt')).toBe(true);
      expect(completionCols.some(col => col.name === 'next_attempt_at')).toBe(true);
      expect(completionCols.some(col => col.name === 'corrective')).toBe(true);
      const noticeCols = verify.prepare('PRAGMA table_info(sa_failure_notices)').all() as Array<{ name: string }>;
      expect(noticeCols.some(col => col.name === 'notice_key')).toBe(true);
      expect(noticeCols.some(col => col.name === 'claimed_at')).toBe(true);
    } finally {
      verify.close();
    }
  });

  it('内部完成事件的 Owner 失败通知 claim 不得命中已 delivered/cancelled 的行', () => {
    const { store } = createTempStore();
    const base = {
      routerAppId: 'cli_r', ticketId: 'T-1', originChatId: 'oc_o', targetChatId: 'oc_h',
      prompt: 'p', now: 1000,
    };

    const deliveredTurn = 'sa-relay:cli_r:T-1:s1:t1';
    store.recordInternalCompletionDelivered({ ...base, turnId: deliveredTurn, stale: false });
    // 并发的内联 relay 已成功交付后，恢复清扫的终态失败路径不得再发出误报。
    expect(store.claimInternalCompletionNotice('cli_r', deliveredTurn, 2000)).toBe(false);

    const pendingTurn = 'sa-relay:cli_r:T-1:s1:t2';
    store.recordInternalCompletionPending({ ...base, turnId: pendingTurn, stale: false, error: 'e', nextAttemptAt: 1000 });
    expect(store.claimInternalCompletionNotice('cli_r', pendingTurn, 2000)).toBe(true);
    expect(store.claimInternalCompletionNotice('cli_r', pendingTurn, 2100)).toBe(false);

    const failedTurn = 'sa-relay:cli_r:T-1:s1:t3';
    store.recordInternalCompletionPending({ ...base, turnId: failedTurn, stale: false, error: 'e', nextAttemptAt: 1000 });
    store.markInternalCompletionRetryFailure('cli_r', failedTurn, 'e', 5000, true, 2000);
    expect(store.claimInternalCompletionNotice('cli_r', failedTurn, 3000)).toBe(true);
  });

  it('失败通知被并发重记时保留进行中的 claim，防止重复发同一封 Owner 通知', () => {
    const { store } = createTempStore();
    const key = 'om_1:passthrough_failed';
    store.recordFailureNoticePending({
      routerAppId: 'cli_r', noticeKey: key, content: 'c1', nextAttemptAt: 1000, now: 1000,
    });
    // 恢复清扫已 claim 并正在发送。
    expect(store.claimFailureNotice('cli_r', key, 1000)).toBe(true);
    // 同一键的失败被并发重记：不得清空 claimed_at。
    store.recordFailureNoticePending({
      routerAppId: 'cli_r', noticeKey: key, content: 'c2', nextAttemptAt: 1000, now: 1100,
    });
    // 租约有效期内第二个发送方不能再次 claim。
    expect(store.claimFailureNotice('cli_r', key, 1200)).toBe(false);
    // 超过 60s 租约（原发送方疑似死亡）后可回收。
    expect(store.claimFailureNotice('cli_r', key, 62_000)).toBe(true);
  });

  it('持久化与清空工单 originRootMessageId 与 routerState.lastOriginRootMessageId', () => {
    const { store } = createTempStore();
    const created = store.createTicket({
      routerAppId: 'cli_r',
      title: '话题群工单',
      originChatId: 'oc_topic_hub',
      originMessageId: 'om_msg_1',
      originRootMessageId: 'om_topic_root_1',
      now: 1000,
    });
    expect(created.originRootMessageId).toBe('om_topic_root_1');
    expect(store.getTicket('cli_r', created.ticketId)?.originRootMessageId).toBe('om_topic_root_1');

    // 未传 originRootMessageId 的更新保留原值；显式传 null 清空
    const claimed = store.beginTicketTurn('cli_r', created.ticketId, 'turn_1')!;
    const preserved = store.markRoutedIfActive('cli_r', created.ticketId, {
      workerTurnId: claimed.activeWorkerTurnId,
      workerGeneration: claimed.activeWorkerGeneration,
      now: 2000,
    });
    expect(preserved?.originRootMessageId).toBe('om_topic_root_1');

    const switched = store.markRoutedIfActive('cli_r', created.ticketId, {
      originChatId: 'oc_regular',
      originRootMessageId: null,
      workerTurnId: claimed.activeWorkerTurnId,
      workerGeneration: claimed.activeWorkerGeneration,
      now: 3000,
    });
    expect(switched?.originChatId).toBe('oc_regular');
    expect(switched?.originRootMessageId).toBeUndefined();

    // routerState 记录与清空 lastOriginRootMessageId
    store.upsertRouterState('cli_r', {
      homeChatId: 'oc_dm_home',
      lastOriginChatId: 'oc_topic_hub',
      lastOriginMessageId: 'om_msg_1',
      lastOriginRootMessageId: 'om_topic_root_1',
    }, 4000);
    expect(store.getRouterState('cli_r')?.lastOriginRootMessageId).toBe('om_topic_root_1');

    store.upsertRouterState('cli_r', {
      lastOriginChatId: 'oc_regular',
      lastOriginMessageId: 'om_msg_2',
      lastOriginRootMessageId: null,
    }, 5000);
    expect(store.getRouterState('cli_r')?.lastOriginRootMessageId).toBeUndefined();
  });

  it('v12 升级到 v13 时为已有工单和 Router 状态补充话题根列并保留旧数据', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-sa-store-v12-'));
    tempDirs.push(dir);
    const dbPath = superAgentDbPath(dir);
    const legacy = openDatabaseSyncOrThrow(dbPath);
    try {
      legacy.exec(`
        PRAGMA user_version = 12;
        CREATE TABLE sa_tickets (
          router_app_id TEXT NOT NULL,
          ticket_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          title TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL,
          origin_chat_id TEXT NOT NULL,
          origin_message_id TEXT,
          owner_open_id TEXT,
          worker_app_id TEXT,
          worker_chat_id TEXT,
          worker_thread_root TEXT,
          worker_thread_id TEXT,
          worker_session_id TEXT,
          working_dir TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_routed_at INTEGER NOT NULL,
          handback_count INTEGER NOT NULL DEFAULT 0,
          active_worker_generation INTEGER NOT NULL DEFAULT 0,
          active_worker_turn_id TEXT,
          completed_worker_generation INTEGER,
          PRIMARY KEY (router_app_id, ticket_id)
        );
        CREATE TABLE sa_router_state (
          router_app_id TEXT PRIMARY KEY,
          home_chat_id TEXT,
          last_origin_chat_id TEXT,
          last_origin_message_id TEXT,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE sa_routing_events (
          event_id INTEGER PRIMARY KEY AUTOINCREMENT,
          router_app_id TEXT NOT NULL,
          source_message_id TEXT NOT NULL
        );
        INSERT INTO sa_tickets (
          router_app_id, ticket_id, seq, title, status, origin_chat_id, origin_message_id,
          created_at, updated_at, last_routed_at
        ) VALUES ('cli_r', 'T-1', 1, '旧工单', 'running', 'oc_topic_hub', 'om_old_msg', 1, 1, 1);
        INSERT INTO sa_router_state (
          router_app_id, home_chat_id, last_origin_chat_id, last_origin_message_id, updated_at
        ) VALUES ('cli_r', 'oc_dm_home', 'oc_topic_hub', 'om_old_msg', 1);
      `);
    } finally {
      legacy.close();
    }

    const store = new SuperAgentStore(dbPath);
    try {
      expect(store.getTicket('cli_r', 'T-1')).toMatchObject({
        originChatId: 'oc_topic_hub',
        originMessageId: 'om_old_msg',
      });
      expect(store.getTicket('cli_r', 'T-1')?.originRootMessageId).toBeUndefined();
      expect(store.getRouterState('cli_r')).toMatchObject({
        lastOriginChatId: 'oc_topic_hub',
        lastOriginMessageId: 'om_old_msg',
      });
      expect(store.getRouterState('cli_r')?.lastOriginRootMessageId).toBeUndefined();

      store.upsertRouterState('cli_r', { lastOriginRootMessageId: 'om_topic_root' }, 2);
      expect(store.getRouterState('cli_r')?.lastOriginRootMessageId).toBe('om_topic_root');
    } finally {
      store.close();
    }

    const verify = openDatabaseSyncOrThrow(dbPath);
    try {
      expect((verify.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(13);
      const ticketCols = verify.prepare('PRAGMA table_info(sa_tickets)').all() as Array<{ name: string }>;
      expect(ticketCols.some(col => col.name === 'origin_root_message_id')).toBe(true);
      const stateCols = verify.prepare('PRAGMA table_info(sa_router_state)').all() as Array<{ name: string }>;
      expect(stateCols.some(col => col.name === 'last_origin_root_message_id')).toBe(true);
      const eventCols = verify.prepare('PRAGMA table_info(sa_routing_events)').all() as Array<{ name: string }>;
      expect(eventCols.some(col => col.name === 'origin_root_message_id')).toBe(true);
    } finally {
      verify.close();
    }
  });

  it('adoptWorkerBinding 复用同工单且未提供新锚点时保留 originRootMessageId', () => {
    const { store } = createTempStore();
    const input = {
      routerAppId: 'cli_r',
      title: '话题工单',
      originChatId: 'oc_topic_hub',
      originRootMessageId: 'om_topic_root',
      workerAppId: 'cli_worker',
      workerChatId: 'oc_worker_pool',
      workerThreadRoot: 'om_worker_root',
      workerSessionId: 'sess_worker',
      now: 1000,
    };

    const first = store.adoptWorkerBinding(input);
    expect(first.ok).toBe(true);

    const second = store.adoptWorkerBinding({ ...input, originRootMessageId: undefined, now: 2000 });
    expect(second.ok).toBe(true);
    expect(second.ticket.originRootMessageId).toBe('om_topic_root');

    const switched = store.adoptWorkerBinding({
      ...input,
      originChatId: 'oc_regular_group',
      originRootMessageId: undefined,
      now: 3000,
    });
    expect(switched.ok).toBe(true);
    expect(switched.ticket.originChatId).toBe('oc_regular_group');
    expect(switched.ticket.originRootMessageId).toBeUndefined();
  });
});
