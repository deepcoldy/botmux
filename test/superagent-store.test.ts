import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SuperAgentStore, superAgentDbPath } from '../src/core/superagent/store.js';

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

  it('done 重开：同源消息的崩溃重放不得把已重新 done 的工单翻回 running，新链/无 source 仍可重开', () => {
    const { store } = createTempStore();
    try {
      const ticket = store.createTicket({
        routerAppId: 'cli_r', title: '同源重放', status: 'done',
        workerAppId: 'cli_r', workerChatId: 'oc_w', workerThreadRoot: 'om_w',
        originChatId: 'oc_g', originMessageId: 'om_orig', now: 1000,
      });

      // 首次投递：新消息 om_x 把 done 重开为 running，并把 origin_message_id 推进到 om_x。
      const first = store.markRoutedIfActive('cli_r', ticket.ticketId, {
        sourceMessageId: 'om_x', allowDoneReopen: true, requireNewSourceForDoneReopen: true, now: 2000,
      });
      expect(first?.status).toBe('running');
      // worker 跑完同一回合，工单重新 done。
      store.updateTicket('cli_r', ticket.ticketId, { status: 'done', now: 3000 });

      // 崩溃/租约恢复用同一 messageId 重放：必须被同源守卫挡住，状态保持 done。
      const replay = store.markRoutedIfActive('cli_r', ticket.ticketId, {
        sourceMessageId: 'om_x', allowDoneReopen: true, requireNewSourceForDoneReopen: true, now: 4000,
      });
      expect(replay).toBeUndefined();
      expect(store.getTicket('cli_r', ticket.ticketId)?.status).toBe('done');

      // 另一条新真人消息 om_y 仍可正常重开。
      const next = store.markRoutedIfActive('cli_r', ticket.ticketId, {
        sourceMessageId: 'om_y', allowDoneReopen: true, requireNewSourceForDoneReopen: true, now: 5000,
      });
      expect(next?.status).toBe('running');

      // 无 sourceMessageId 的显式 route --ticket 不受同源守卫限制。
      store.updateTicket('cli_r', ticket.ticketId, { status: 'done', now: 5500 });
      const explicit = store.markRoutedIfActive('cli_r', ticket.ticketId, {
        allowDoneReopen: true, requireNewSourceForDoneReopen: true, now: 6000,
      });
      expect(explicit?.status).toBe('running');

      // 不带守卫的外部渠道路径保持既有语义：同源重放也允许（其 requestId 幂等在上层）。
      store.updateTicket('cli_r', ticket.ticketId, { status: 'done', now: 6500 });
      const external = store.markRoutedIfActive('cli_r', ticket.ticketId, {
        sourceMessageId: 'external:req_1', allowDoneReopen: true, now: 7000,
      });
      expect(external?.status).toBe('running');
    } finally {
      store.close();
    }
  });
});
