import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SuperAgentStore, superAgentDbPath } from '../src/core/superagent/store.js';
import { checkFinalOnlyRouterDelivery } from '../src/core/superagent/final-delivery-guard.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'botmux-sa-guard-'));
  tempDirs.push(dataDir);
  const store = new SuperAgentStore(superAgentDbPath(dataDir));
  store.createTicket({
    routerAppId: 'cli_router',
    title: '发送前校验',
    summary: 'guard',
    originChatId: 'oc_dm_user',
    ownerOpenId: 'ou_owner',
    workerAppId: 'cli_router',
    workerChatId: 'oc_worker_pool',
    workerThreadRoot: 'om_root',
    workerSessionId: 'sess_w_1',
    now: 10_000,
  });
  store.beginTicketTurn('cli_router', 'T-1', 'turn_1');
  const turnId = 'sa-relay:cli_router:T-1:sess_w_1:turn_1';
  store.recordInternalCompletionDelivered({
    routerAppId: 'cli_router',
    turnId,
    ticketId: 'T-1',
    originChatId: 'oc_dm_user',
    targetChatId: 'oc_dm_user',
    prompt: 'event prompt',
    stale: false,
    workerSessionId: 'sess_w_1',
    workerTurnId: 'turn_1',
    receiptKind: 'explicit',
    now: 10_000,
  });
  return { dataDir, store, turnId };
}

describe('checkFinalOnlyRouterDelivery', () => {
  it('当前回合/非来源 chat/普通 turnId 放行，新回合与关闭后抑制', () => {
    const h = setup();
    try {
      const base = {
        dataDir: h.dataDir,
        routerAppId: 'cli_router',
        turnId: h.turnId,
        targetChatId: 'oc_dm_user',
      };
      expect(checkFinalOnlyRouterDelivery(base)).toBeUndefined();
      expect(checkFinalOnlyRouterDelivery({ ...base, targetChatId: 'oc_worker_pool' })).toBeUndefined();
      expect(checkFinalOnlyRouterDelivery({ ...base, turnId: 'om_normal_turn' })).toBeUndefined();

      h.store.beginTicketTurn('cli_router', 'T-1', 'turn_2');
      expect(checkFinalOnlyRouterDelivery(base)).toBe('superseded_turn');
    } finally {
      h.store.close();
    }

    const closed = setup();
    try {
      closed.store.updateTicket('cli_router', 'T-1', { status: 'closed', now: 20_000 });
      expect(checkFinalOnlyRouterDelivery({
        dataDir: closed.dataDir,
        routerAppId: 'cli_router',
        turnId: closed.turnId,
        targetChatId: 'oc_dm_user',
      })).toBe('ticket_closed');
    } finally {
      closed.store.close();
    }
  });

  it('unified 跨群拓扑：Router home（recorded target）的自动 final 同样受状态守卫约束', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-sa-guard-topo-'));
    tempDirs.push(dataDir);
    const store = new SuperAgentStore(superAgentDbPath(dataDir));
    try {
      store.createTicket({
        routerAppId: 'cli_router',
        title: '跨群',
        summary: 'guard',
        originChatId: 'oc_origin',
        ownerOpenId: 'ou_owner',
        workerAppId: 'cli_router',
        workerChatId: 'oc_worker_pool',
        workerThreadRoot: 'om_root',
        workerSessionId: 'sess_w_1',
        now: 10_000,
      });
      store.beginTicketTurn('cli_router', 'T-1', 'turn_1');
      const turnId = 'sa-relay:cli_router:T-1:sess_w_1:turn_1';
      store.recordInternalCompletionDelivered({
        routerAppId: 'cli_router',
        turnId,
        ticketId: 'T-1',
        originChatId: 'oc_origin',
        targetChatId: 'oc_home',
        prompt: 'event prompt',
        stale: false,
        workerSessionId: 'sess_w_1',
        workerTurnId: 'turn_1',
        receiptKind: 'explicit',
        now: 10_000,
      });
      // 当前回合：无论落到 origin 还是 Router home 都放行。
      const base = { dataDir, routerAppId: 'cli_router', turnId };
      expect(checkFinalOnlyRouterDelivery({ ...base, targetChatId: 'oc_origin' })).toBeUndefined();
      expect(checkFinalOnlyRouterDelivery({ ...base, targetChatId: 'oc_home' })).toBeUndefined();
      // 发往第三个会话仍不拦截。
      expect(checkFinalOnlyRouterDelivery({ ...base, targetChatId: 'oc_other' })).toBeUndefined();

      // 工单关闭后：origin 与 home（worker-pool 自动 final 的落点）都必须抑制。
      store.updateTicket('cli_router', 'T-1', { status: 'closed', now: 20_000 });
      expect(checkFinalOnlyRouterDelivery({ ...base, targetChatId: 'oc_origin' })).toBe('ticket_closed');
      expect(checkFinalOnlyRouterDelivery({ ...base, targetChatId: 'oc_home' })).toBe('ticket_closed');
    } finally {
      store.close();
    }
  });

  it('较早回合记录与更正 turnId 一律抑制', () => {
    const h = setup();
    try {
      const staleTurnId = 'sa-relay:cli_router:T-1:sess_w_1:turn_stale';
      h.store.recordInternalCompletionDelivered({
        routerAppId: 'cli_router',
        turnId: staleTurnId,
        ticketId: 'T-1',
        originChatId: 'oc_dm_user',
        targetChatId: 'oc_dm_user',
        prompt: 'stale prompt',
        stale: true,
        workerSessionId: 'sess_w_1',
        workerTurnId: 'turn_stale',
        receiptKind: 'explicit',
        now: 10_000,
      });
      const base = {
        dataDir: h.dataDir,
        routerAppId: 'cli_router',
        targetChatId: 'oc_dm_user',
      };
      expect(checkFinalOnlyRouterDelivery({ ...base, turnId: staleTurnId })).toBe('stale_turn');
      expect(checkFinalOnlyRouterDelivery({ ...base, turnId: `sa-relay-stale:${h.turnId}` })).toBe('stale_turn');
    } finally {
      h.store.close();
    }
  });
});
