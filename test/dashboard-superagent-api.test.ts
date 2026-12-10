import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { handleSuperAgentApi, type SuperAgentBotSummary } from '../src/dashboard/superagent-api.js';
import { SuperAgentStore, superAgentDbPath } from '../src/core/superagent/store.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-sa-dash-'));
  tempDirs.push(dir);
  return dir;
}

function makeRes() {
  let statusCode = 0;
  let rawBody = '';
  const res = {
    writeHead(status: number) {
      statusCode = status;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) rawBody += String(chunk);
      return this;
    },
  } as unknown as ServerResponse;
  return {
    res,
    status: () => statusCode,
    json: () => JSON.parse(rawBody || '{}') as Record<string, any>,
  };
}

function makeReq(method: string, body?: unknown): { req: IncomingMessage; readJsonBody: () => Promise<unknown> } {
  return {
    req: { method } as IncomingMessage,
    readJsonBody: async () => body ?? {},
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Dashboard Super-Agent API (/api/superagent/*)', () => {
  const sampleBots: SuperAgentBotSummary[] = [
    {
      larkAppId: 'cli_router',
      botName: 'GlobalBot',
      online: true,
      brand: 'feishu',
      superAgent: { enabled: true, globalScope: 'all_chats', includeDm: true, defaultWorkerChatId: 'oc_workers' },
    },
  ];

  it('非管理身份返回 403，且未建库时只读 overview 不在磁盘创建 sqlite 文件', async () => {
    const dataDir = createTempDir();
    const deniedRes = makeRes();
    const denied = await handleSuperAgentApi(
      makeReq('GET').req,
      deniedRes.res,
      new URL('http://localhost/api/superagent/overview'),
      { canManageHost: false, dataDir, bots: () => sampleBots, readJsonBody: async () => ({}) },
    );
    expect(denied).toBe(true);
    expect(deniedRes.status()).toBe(403);

    const okRes = makeRes();
    await handleSuperAgentApi(
      makeReq('GET').req,
      okRes.res,
      new URL('http://localhost/api/superagent/overview'),
      { canManageHost: true, dataDir, bots: () => sampleBots, readJsonBody: async () => ({}) },
    );
    expect(okRes.status()).toBe(200);
    expect(okRes.json()).toMatchObject({
      ok: true,
      selectedAppId: 'cli_router',
      tickets: [],
      events: [],
    });
    expect(existsSync(superAgentDbPath(dataDir))).toBe(false);
  });

  it('完整支持 overview 查询、飞书深链生成、关单/重开、增删订阅与统计汇总', async () => {
    const dataDir = createTempDir();
    const store = new SuperAgentStore(superAgentDbPath(dataDir));
    try {
      store.createTicket({
        routerAppId: 'cli_router',
        title: '修支付超时',
        summary: '定位 5s 读超时',
        originChatId: 'oc_dm',
        workerAppId: 'cli_router',
        workerChatId: 'oc_workers',
        workerThreadRoot: 'om_root_1',
        workerThreadId: 'omt_topic_1',
        workerSessionId: 'sess_1',
        initialSubscriptions: [
          { kind: 'thread', chatId: 'oc_workers', refId: 'om_root_1' },
          { kind: 'anchor_msg', chatId: 'oc_dm', refId: 'om_receipt_1' },
        ],
        now: 1000,
      });
      store.claimRoutingEvent({
        routerAppId: 'cli_router',
        sourceChatId: 'oc_dm',
        sourceMessageId: 'om_in_1',
        path: 'passthrough_quote',
        ticketId: 'T-1',
        now: 2000,
      });
      store.settleRoutingEvent('cli_router', 'om_in_1', 'delivered', { now: 2100 });
    } finally {
      store.close();
    }

    // 1. overview 返回工单、订阅、飞书直达深链、统计，并懒回补缺失的 sourcePreview
    const resolveCalls: string[] = [];
    const ovRes = makeRes();
    await handleSuperAgentApi(
      makeReq('GET').req,
      ovRes.res,
      new URL('http://localhost/api/superagent/overview?appId=cli_router'),
      {
        canManageHost: true,
        dataDir,
        bots: () => sampleBots,
        readJsonBody: async () => ({}),
        resolveMessagePreview: async (_appId, _chatId, messageId) => {
          resolveCalls.push(messageId);
          return '请帮我看一下这条导出报错';
        },
      },
    );
    expect(ovRes.status()).toBe(200);
    const ov = ovRes.json();
    expect(ov.stats).toEqual({
      activeTickets: 1,
      totalTickets: 1,
      activeSubscriptions: 2,
      fastPathEvents: 1,
      handbackEvents: 0,
      failedEvents: 0,
    });
    expect(ov.tickets[0].jumpUrl).toContain('open_thread_id=omt_topic_1');
    expect(ov.tickets[0].subscriptions).toHaveLength(2);
    expect(ov.events[0].sourcePreview).toBe('请帮我看一下这条导出报错');
    expect(resolveCalls).toHaveLength(1);

    // 二次查询应直接命中已回补落盘的 sourcePreview，不再重复调用 resolver
    const ovRes2 = makeRes();
    await handleSuperAgentApi(
      makeReq('GET').req,
      ovRes2.res,
      new URL('http://localhost/api/superagent/overview?appId=cli_router'),
      {
        canManageHost: true,
        dataDir,
        bots: () => sampleBots,
        readJsonBody: async () => ({}),
        resolveMessagePreview: async (_appId, _chatId, messageId) => {
          resolveCalls.push(messageId);
          return '不应被重复调用';
        },
      },
    );
    expect(ovRes2.json().events[0].sourcePreview).toBe('请帮我看一下这条导出报错');
    expect(resolveCalls).toHaveLength(1);

    // 2. 新增外部订阅 + 退订
    const addSubReq = makeReq('POST', { kind: 'external', chatId: 'oc_ext', refId: 'github:pr:42' });
    const addSubRes = makeRes();
    await handleSuperAgentApi(
      addSubReq.req,
      addSubRes.res,
      new URL('http://localhost/api/superagent/tickets/cli_router/T-1/subscriptions'),
      { canManageHost: true, dataDir, bots: () => sampleBots, readJsonBody: addSubReq.readJsonBody },
    );
    expect(addSubRes.status()).toBe(200);
    expect(addSubRes.json().subscription).toMatchObject({ kind: 'external', refId: 'github:pr:42', active: true });

    const delSubReq = makeReq('DELETE', { kind: 'external', chatId: 'oc_ext', refId: 'github:pr:42' });
    const delSubRes = makeRes();
    await handleSuperAgentApi(
      delSubReq.req,
      delSubRes.res,
      new URL('http://localhost/api/superagent/tickets/cli_router/T-1/subscriptions'),
      { canManageHost: true, dataDir, bots: () => sampleBots, readJsonBody: delSubReq.readJsonBody },
    );
    expect(delSubRes.status()).toBe(200);
    expect(delSubRes.json().removed).toBe(true);

    // 3. 标为完成 + 重新打开
    const closeReq = makeReq('POST', { status: 'done', summary: '已发布上线' });
    const closeRes = makeRes();
    await handleSuperAgentApi(
      closeReq.req,
      closeRes.res,
      new URL('http://localhost/api/superagent/tickets/cli_router/T-1/close'),
      { canManageHost: true, dataDir, bots: () => sampleBots, readJsonBody: closeReq.readJsonBody },
    );
    expect(closeRes.status()).toBe(200);
    expect(closeRes.json().ticket.status).toBe('done');

    const reopenReq = makeReq('POST', {});
    const reopenRes = makeRes();
    await handleSuperAgentApi(
      reopenReq.req,
      reopenRes.res,
      new URL('http://localhost/api/superagent/tickets/cli_router/T-1/reopen'),
      { canManageHost: true, dataDir, bots: () => sampleBots, readJsonBody: reopenReq.readJsonBody },
    );
    expect(reopenRes.status()).toBe(200);
    expect(reopenRes.json().ticket.status).toBe('running');

    // 4. 通用外部渠道入站转发与外部请求状态查询
    const extInboundReq = makeReq('POST', {
      appId: 'cli_router',
      requestId: 'req_api_1',
      externalChatId: 'ext_chat_1',
      externalThreadId: 'ext_thread_1',
      text: '查一下导出状态',
    });
    const extInboundRes = makeRes();
    const forwardedPayloads: unknown[] = [];
    await handleSuperAgentApi(
      extInboundReq.req,
      extInboundRes.res,
      new URL('http://localhost/api/superagent/external/inbound'),
      {
        canManageHost: true,
        dataDir,
        bots: () => sampleBots,
        readJsonBody: extInboundReq.readJsonBody,
        forwardExternalInbound: async (appId, payload) => {
          forwardedPayloads.push({ appId, payload });
          const s = new SuperAgentStore(superAgentDbPath(dataDir));
          try {
            const created = s.createExternalTurn({
              requestId: payload.requestId!,
              routerAppId: appId,
              externalChatId: payload.externalChatId,
              externalThreadId: payload.externalThreadId,
              ticketId: 'T-1',
              path: 'passthrough_thread',
              now: 20_000,
            });
            s.settleExternalTurn(appId, payload.requestId!, 'completed', { replyText: '导出已恢复正常', now: 21_000 });
            return { ok: true, status: 200, body: { ok: true, requestId: created.turn.requestId, status: 'pending' } };
          } finally {
            s.close();
          }
        },
      },
    );
    expect(extInboundRes.status()).toBe(200);
    expect(forwardedPayloads).toHaveLength(1);

    const extQueryRes = makeRes();
    await handleSuperAgentApi(
      makeReq('GET').req,
      extQueryRes.res,
      new URL('http://localhost/api/superagent/external/turns/req_api_1'),
      { canManageHost: true, dataDir, bots: () => sampleBots, readJsonBody: async () => ({}) },
    );
    expect(extQueryRes.status()).toBe(200);
    expect(extQueryRes.json().turn).toMatchObject({
      requestId: 'req_api_1',
      ticketId: 'T-1',
      status: 'completed',
      replyText: '导出已恢复正常',
    });
    expect(extQueryRes.json().turn.jumpUrl).toContain('open_thread_id=omt_topic_1');
  });

  it('关单请求体损坏或状态非法返回 400，不改变原工单', async () => {
    const dataDir = createTempDir();
    const store = new SuperAgentStore(superAgentDbPath(dataDir));
    store.createTicket({ routerAppId: 'cli_router', title: '不可误关', status: 'running', originChatId: 'oc_dm', now: 1 });
    store.close();

    const malformed = makeRes();
    await handleSuperAgentApi(
      makeReq('POST').req,
      malformed.res,
      new URL('http://localhost/api/superagent/tickets/cli_router/T-1/close'),
      { canManageHost: true, dataDir, bots: () => sampleBots, readJsonBody: async () => { throw new Error('invalid json'); } },
    );
    expect(malformed.status()).toBe(400);

    const typoReq = makeReq('POST', { status: 'complete' });
    const typo = makeRes();
    await handleSuperAgentApi(
      typoReq.req,
      typo.res,
      new URL('http://localhost/api/superagent/tickets/cli_router/T-1/close'),
      { canManageHost: true, dataDir, bots: () => sampleBots, readJsonBody: typoReq.readJsonBody },
    );
    expect(typo.status()).toBe(400);
    const verify = new SuperAgentStore(superAgentDbPath(dataDir));
    try {
      expect(verify.getTicket('cli_router', 'T-1')?.status).toBe('running');
    } finally {
      verify.close();
    }
  });

  it('外部同号 requestId 轮询要求 appId 消歧，并按 Router 返回对应结果', async () => {
    const dataDir = createTempDir();
    const store = new SuperAgentStore(superAgentDbPath(dataDir));
    store.createExternalTurn({ requestId: 'req_same', routerAppId: 'cli_a', externalChatId: 'ec_a', externalThreadId: 'et_a', path: 'router_eval', now: 1 });
    store.createExternalTurn({ requestId: 'req_same', routerAppId: 'cli_b', externalChatId: 'ec_b', externalThreadId: 'et_b', path: 'router_eval', now: 2 });
    store.settleExternalTurn('cli_b', 'req_same', 'completed', { replyText: 'B 结果', now: 3 });
    store.close();

    const ambiguous = makeRes();
    await handleSuperAgentApi(
      makeReq('GET').req,
      ambiguous.res,
      new URL('http://localhost/api/superagent/external/turns/req_same'),
      { canManageHost: true, dataDir, bots: () => sampleBots, readJsonBody: async () => ({}) },
    );
    expect(ambiguous.status()).toBe(409);

    const scoped = makeRes();
    await handleSuperAgentApi(
      makeReq('GET').req,
      scoped.res,
      new URL('http://localhost/api/superagent/external/turns/req_same?appId=cli_b'),
      { canManageHost: true, dataDir, bots: () => sampleBots, readJsonBody: async () => ({}) },
    );
    expect(scoped.status()).toBe(200);
    expect(scoped.json().turn).toMatchObject({ routerAppId: 'cli_b', status: 'completed', replyText: 'B 结果' });
  });

  it('同号 requestId 超过五个 Router 时 appId 精确查询不受列表截断影响', async () => {
    const dataDir = createTempDir();
    const store = new SuperAgentStore(superAgentDbPath(dataDir));
    for (let i = 0; i < 6; i++) {
      store.createExternalTurn({ requestId: 'req_many', routerAppId: `cli_r${i}`, externalChatId: 'ec', externalThreadId: 'et', path: 'router_eval', now: i + 1 });
    }
    store.settleExternalTurn('cli_r5', 'req_many', 'completed', { replyText: '目标结果', now: 10 });
    store.close();
    const response = makeRes();
    await handleSuperAgentApi(
      makeReq('GET').req,
      response.res,
      new URL('http://localhost/api/superagent/external/turns/req_many?appId=cli_r5'),
      { canManageHost: true, dataDir, bots: () => sampleBots, readJsonBody: async () => ({}) },
    );
    expect(response.status()).toBe(200);
    expect(response.json().turn).toMatchObject({ routerAppId: 'cli_r5', status: 'completed', replyText: '目标结果' });
  });
});
