/**
 * Production dispatch path tests for `/dashboard` card actions and public
 * `/sessions` (`group_sessions_*`) card actions through `handleCardAction(...)`.
 *
 * Verifies every fast-path arm returns `{ card }` only (no toast, no out-of-band
 * `updateMessage` patch on the Lark SDK client) so Lark updates in a single pass.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdkPatchSpy = vi.fn(async () => ({ code: 0 }));
const sdkRequestSpy = vi.fn(async (req: any) => {
  const url = String(req?.url ?? '');
  if (url.includes('/open-apis/contact/v3/users/')) {
    return { code: 0, data: { user: { union_id: 'on_alice', name: 'Alice' } } };
  }
  if (url.includes('/open-apis/im/v1/messages/')) {
    return { code: 0, data: { items: [{ message_id: 'om_card', chat_id: 'oc_group' }] } };
  }
  return { code: 0, data: {} };
});

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient {
    im = {
      v1: {
        message: {
          patch: (...args: any[]) => sdkPatchSpy(...args),
          get: async () => ({ code: 0, data: { items: [{ message_id: 'om_card', chat_id: 'oc_group' }] } }),
        },
      },
    };
    request = (req: any) => sdkRequestSpy(req);
  }
  return {
    Client: FakeClient,
    WSClient: class { start() {} },
    EventDispatcher: class { register() {} },
    LoggerLevel: { info: 2, error: 4 },
  };
});

vi.mock('../src/daemon-internal-client-wrapper.js', () => ({
  createDaemonClientFor: vi.fn(),
}));

import { __testOnly_resetBotRegistry, getBot, registerBot } from '../src/bot-registry.js';
import { createDaemonClientFor } from '../src/daemon-internal-client-wrapper.js';
import { handleCardAction, type CardActionData } from '../src/im/lark/card-handler.js';

const mockedCreateClient = vi.mocked(createDaemonClientFor);

const LARK_APP_ID = 'cli_test';
const INVOKER = 'ou_alice';
const OWNER_UNION = 'on_alice';
const ORIGINAL_MESSAGE_ID = 'om_original';

beforeEach(() => {
  __testOnly_resetBotRegistry();
  registerBot({
    larkAppId: LARK_APP_ID,
    larkAppSecret: 'secret',
    cliId: 'claude-code',
    allowedUsers: [INVOKER],
  } as any);
  getBot(LARK_APP_ID).resolvedAllowedUsers = [INVOKER];
  sdkPatchSpy.mockClear();
  sdkRequestSpy.mockClear();
  mockedCreateClient.mockReset();
});

afterEach(() => {
  __testOnly_resetBotRegistry();
});

function makeDeps(): any {
  return {
    activeSessions: new Map(),
    sessionReply: vi.fn(async () => 'om_reply'),
    getActiveCount: () => 0,
    lastRepoScan: new Map(),
  };
}

describe('handleCardAction → public /sessions dispatch', () => {
  it('routes a group_sessions refresh through the scoped public handler', async () => {
    mockedCreateClient.mockReturnValue({
      request: vi.fn(async () => ({
        status: 200,
        raw: '',
        body: {
          sessions: [{
            sessionId: 's1',
            larkAppId: LARK_APP_ID,
            botName: 'Bot',
            cliId: 'codex',
            status: 'working',
            adopt: false,
            spawnedAt: 0,
            lastMessageAt: 1_000,
            chatId: 'oc_group',
            rootMessageId: 'om_root',
            scope: 'thread',
            title: 'Visible topic',
            webPort: null,
            feishuChatLink: 'https://applink/chat',
            feishuThreadLink: 'https://applink/topic',
          }],
        },
      })),
    } as any);

    const data: CardActionData = {
      operator: { open_id: 'ou_invoker' },
      context: { open_message_id: 'om_card' },
      action: { value: {
        action: 'group_sessions_refresh',
        invoker_open_id: 'ou_invoker',
        chat_id: 'oc_group',
        page: '1',
      } },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(result.toast).toBeUndefined();
    expect(JSON.stringify(result.card?.data)).toContain('Visible topic');
  });
});

describe('handleCardAction → groups dispatch returns { card } only on success', () => {
  it('refresh: result.card defined; updateMessage NOT called on fast path', async () => {
    const requestSpy = vi.fn(async (req: any) => {
      if (req.method === 'GET' && req.path === '/__daemon/groups-matrix') {
        return {
          status: 200, raw: '',
          body: {
            chats: [{
              chatId: 'oc_one',
              name: 'cool-room',
              memberBots: [{ larkAppId: LARK_APP_ID, botName: 'self', inChat: true, oncallChat: null }],
            }],
            bots: [{ larkAppId: LARK_APP_ID, botName: 'self' }],
          },
        };
      }
      throw new Error('unexpected: ' + JSON.stringify(req));
    });
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER },
      action: { value: { action: 'dash_groups_refresh', invoker_open_id: INVOKER } },
      context: { open_message_id: 'om_card' },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(result.toast).toBeUndefined();
    expect(result.card).toBeDefined();
    expect(result.card?.type).toBe('raw');
    const cardJson = JSON.stringify(result.card?.data);
    expect(cardJson).toContain('Dashboard 群组');
    expect(cardJson).toContain('cool-room');

    await new Promise(resolve => setImmediate(resolve));
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });

  it('page: result.card reflects requested page; updateMessage NOT called', async () => {
    const chats = Array.from({ length: 25 }, (_, i) => ({
      chatId: `oc_${String(i).padStart(4, '0')}`,
      name: `chat-${i}`,
      memberBots: [{ larkAppId: LARK_APP_ID, botName: 'self', inChat: true, oncallChat: null }],
    }));
    const requestSpy = vi.fn(async () => ({
      status: 200, raw: '',
      body: { chats, bots: [{ larkAppId: LARK_APP_ID, botName: 'self' }] },
    }));
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER },
      action: { value: { action: 'dash_groups_page', invoker_open_id: INVOKER, page: '2' } },
      context: { open_message_id: 'om_card' },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(result.card).toBeDefined();
    const cardJson = JSON.stringify(result.card?.data);
    expect(cardJson).toContain('第 2/5 页');

    await new Promise(resolve => setImmediate(resolve));
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });
});

function sampleSnapshotBody() {
  return {
    sessions: [
      { sessionId: 's1', rootMessageId: 'om', chatId: 'oc', chatType: 'group',
        title: 'one', cliId: 'claude-code', workingDir: '~/x', status: 'working',
        lastMessageAt: 1_000_000, cliVersion: 'v', webPort: 7891, scope: 'thread',
        spawnedAt: 0, larkAppId: LARK_APP_ID, isOncall: false, hasHistory: true },
    ],
    schedules: [
      { id: 's_1', name: 'daily-ping', enabled: true,
        parsed: { kind: 'cron', display: '0 9 * * *', expr: '0 9 * * *' },
        nextRunAt: '2026-06-09T13:00:00.000Z',
        lastRunAt: '2026-06-08T13:00:00.000Z',
        lastStatus: 'ok', larkAppId: LARK_APP_ID, chatId: 'oc' },
    ],
    settings: { publicReadOnly: false, openTerminalInFeishu: false, maintenance: {}, localDevInstall: false },
  };
}

describe('handleCardAction → overview dispatch returns { card } only on success', () => {
  it('dash_overview_refresh: result.card is the rebuilt overview card; updateMessage NOT called', async () => {
    const requestSpy = vi.fn(async (req: any) => {
      if (req.method === 'GET' && req.path === '/__daemon/overview-snapshot?scope=global') {
        return { status: 200, raw: '', body: sampleSnapshotBody() };
      }
      throw new Error('unexpected: ' + JSON.stringify(req));
    });
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER },
      action: { value: { action: 'dash_overview_refresh', invoker_open_id: INVOKER } },
      context: { open_message_id: 'om_card' },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(result.toast).toBeUndefined();
    expect(result.card).toBeDefined();
    expect(result.card?.type).toBe('raw');
    expect(JSON.stringify(result.card?.data)).toContain('Dashboard 总览');

    await new Promise(resolve => setImmediate(resolve));
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });

  it('dash_overview_goto_sessions: result.card is the sessions card body; updateMessage NOT called', async () => {
    const requestSpy = vi.fn(async (req: any) => {
      if (req.method === 'GET' && req.path === '/__daemon/sessions-list?scope=global') {
        return {
          status: 200, raw: '',
          body: { sessions: [
            { sessionId: 's1', rootMessageId: 'om', chatId: 'oc', chatType: 'group',
              title: 'one', cliId: 'claude-code', workingDir: '~/x', status: 'working',
              lastMessageAt: 1_000_000, cliVersion: 'v', webPort: 7891, scope: 'thread',
              spawnedAt: 0, larkAppId: LARK_APP_ID, isOncall: false, hasHistory: true },
          ] },
        };
      }
      throw new Error('unexpected: ' + JSON.stringify(req));
    });
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER },
      action: { value: { action: 'dash_overview_goto_sessions', invoker_open_id: INVOKER } },
      context: { open_message_id: 'om_card' },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(result.toast).toBeUndefined();
    expect(result.card).toBeDefined();
    expect(result.card?.type).toBe('raw');
    const cardJson = JSON.stringify(result.card?.data);
    expect(cardJson).toContain('Dashboard 会话');
    expect(cardJson).not.toContain('Dashboard 总览');
    expect(cardJson).toContain('"dashboard_scope":"global"');

    await new Promise(resolve => setImmediate(resolve));
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });

  describe('overview drilldown — goto threads origin into sub-card', () => {
    function makeRows(n: number) {
      return Array.from({ length: n }, (_, i) => ({
        sessionId: `s_${i}`,
        rootMessageId: 'om',
        chatId: 'oc',
        chatType: 'group',
        title: `t${i}`,
        cliId: 'claude-code',
        workingDir: '~/x',
        status: 'idle',
        lastMessageAt: 1_000_000 - i * 100,
        cliVersion: 'v',
        webPort: 7891,
        scope: 'thread',
        spawnedAt: 0,
        larkAppId: LARK_APP_ID,
        isOncall: false,
        hasHistory: true,
      }));
    }

    it('goto_sessions → sessions card has 5/page, ↩ 总览, origin/page_size on all child buttons', async () => {
      const rows = makeRows(12);
      const requestSpy = vi.fn(async () => ({ status: 200, raw: '', body: { sessions: rows } }));
      mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

      const data: CardActionData = {
        operator: { open_id: INVOKER },
        action: { value: { action: 'dash_overview_goto_sessions', invoker_open_id: INVOKER } },
        context: { open_message_id: 'om_card' },
      };
      const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

      expect(result.card).toBeDefined();
      const cardJson = JSON.stringify(result.card?.data);
      expect(cardJson).toContain('第 1/3 页');
      expect(cardJson).toContain('"action":"dash_overview_refresh"');
      expect(cardJson).toContain('↩ 总览');
      expect(cardJson).toContain('"origin":"overview"');
      expect(cardJson).not.toContain('"page_size"');
      expect(cardJson).toContain('select_static');
    });

    it('goto_schedules → schedules card has 5/page, ↩ 总览, origin threaded (page_size omitted at default)', async () => {
      const tasks = Array.from({ length: 12 }, (_, i) => ({
        id: `sch_${i}`,
        name: `daily-${i}`,
        prompt: 'say hi',
        parsed: { kind: 'cron', display: '0 9 * * *', expr: '0 9 * * *' },
        enabled: true,
        larkAppId: LARK_APP_ID,
        chatId: 'oc',
        nextRunAt: `2026-06-09T13:0${i % 10}:00.000Z`,
        lastRunAt: '2026-06-08T13:00:00.000Z',
        lastStatus: 'ok',
      }));
      const requestSpy = vi.fn(async () => ({ status: 200, raw: '', body: { schedules: tasks } }));
      mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

      const data: CardActionData = {
        operator: { open_id: INVOKER },
        action: { value: { action: 'dash_overview_goto_schedules', invoker_open_id: INVOKER } },
        context: { open_message_id: 'om_card' },
      };
      const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

      expect(result.card).toBeDefined();
      const cardJson = JSON.stringify(result.card?.data);
      expect(cardJson).toContain('第 1/3 页');
      expect(cardJson).toContain('"action":"dash_overview_refresh"');
      expect(cardJson).toContain('↩ 总览');
      expect(cardJson).toContain('"origin":"overview"');
      expect(cardJson).not.toContain('"page_size"');
    });

    it('goto_settings → settings card has ↩ 总览 + origin on every action.value; NO page_size', async () => {
      const requestSpy = vi.fn(async () => ({
        status: 200, raw: '',
        body: { settings: { publicReadOnly: false, openTerminalInFeishu: false, maintenance: {}, localDevInstall: false } },
      }));
      mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

      const data: CardActionData = {
        operator: { open_id: INVOKER },
        action: { value: { action: 'dash_overview_goto_settings', invoker_open_id: INVOKER } },
        context: { open_message_id: 'om_card' },
      };
      const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

      expect(result.card).toBeDefined();
      const cardJson = JSON.stringify(result.card?.data);
      expect(cardJson).toContain('Dashboard 全局设置');
      expect(cardJson).toContain('"action":"dash_overview_refresh"');
      expect(cardJson).toContain('↩ 总览');
      expect(cardJson).toContain('"origin":"overview"');
      expect(cardJson).not.toContain('"page_size"');
    });

    it('goto_groups → groups card has ↩ 总览 + origin threaded; pageSize at default omits page_size', async () => {
      const chats = Array.from({ length: 12 }, (_, i) => ({
        chatId: `oc_${String(i).padStart(4, '0')}`,
        name: `chat-${i}`,
        memberBots: [{ larkAppId: LARK_APP_ID, botName: 'self', inChat: true, oncallChat: null }],
      }));
      const requestSpy = vi.fn(async (req: any) => {
        if (req.path === '/__daemon/groups-matrix?scope=global') {
          return { status: 200, raw: '', body: { chats, bots: [{ larkAppId: LARK_APP_ID, botName: 'self' }] } };
        }
        throw new Error('unexpected: ' + JSON.stringify(req));
      });
      mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

      const data: CardActionData = {
        operator: { open_id: INVOKER },
        action: { value: { action: 'dash_overview_goto_groups', invoker_open_id: INVOKER } },
        context: { open_message_id: 'om_card' },
      };
      const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

      expect(result.card).toBeDefined();
      const cardJson = JSON.stringify(result.card?.data);
      expect(cardJson).toContain('Dashboard 群组');
      expect(cardJson).toContain('第 1/3 页');
      expect(cardJson).toContain('"action":"dash_overview_refresh"');
      expect(cardJson).toContain('↩ 总览');
      expect(cardJson).toContain('"origin":"overview"');
      expect(cardJson).toContain('"dashboard_scope":"global"');
      expect(cardJson).not.toContain('"page_size"');
    });
  });
});

describe('handleCardAction → schedules dispatch returns { card } only on success', () => {
  it('refresh: result.card is the rebuilt list card; updateMessage NOT called on fast path', async () => {
    const requestSpy = vi.fn(async (req: any) => {
      if (req.method === 'GET' && req.path === '/__daemon/schedules-list') {
        return {
          status: 200, raw: '',
          body: { schedules: [
            { id: 'sch1', name: 'daily-ping', enabled: true,
              parsed: { kind: 'cron', display: '0 9 * * *', expr: '0 9 * * *' },
              nextRunAt: '2026-06-09T13:00:00.000Z', lastRunAt: '2026-06-08T13:00:00.000Z',
              lastStatus: 'ok', larkAppId: LARK_APP_ID, chatId: 'oc' },
          ] },
        };
      }
      throw new Error('unexpected: ' + JSON.stringify(req));
    });
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER },
      action: { value: { action: 'dash_schedules_refresh', invoker_open_id: INVOKER } },
      context: { open_message_id: 'om_card' },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(result.toast).toBeUndefined();
    expect(result.card).toBeDefined();
    const cardJson = JSON.stringify(result.card?.data);
    expect(cardJson).toContain('Dashboard 定时任务');
    expect(cardJson).toContain('daily-ping');

    await new Promise(resolve => setImmediate(resolve));
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });

  it('page: result.card reflects requested page; updateMessage NOT called', async () => {
    const tasks = Array.from({ length: 25 }, (_, i) => ({
      id: `t_${i}`, name: `task-${i}`, enabled: true,
      parsed: { kind: 'cron', display: '0 9 * * *', expr: '0 9 * * *' },
      nextRunAt: `2026-06-09T${String(13 + (i % 10)).padStart(2, '0')}:00:00.000Z`,
      lastRunAt: '2026-06-08T13:00:00.000Z', lastStatus: 'ok',
      larkAppId: LARK_APP_ID, chatId: 'oc',
    }));
    const requestSpy = vi.fn(async () => ({ status: 200, raw: '', body: { schedules: tasks } }));
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER },
      action: { value: { action: 'dash_schedules_page', invoker_open_id: INVOKER, page: '2' } },
      context: { open_message_id: 'om_card' },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(result.card).toBeDefined();
    expect(JSON.stringify(result.card?.data)).toContain('第 2/5 页');

    await new Promise(resolve => setImmediate(resolve));
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });

  it('detail: fast path returns { card } with detail body; updateMessage NOT called', async () => {
    const tasks = [
      { id: 'sch_detail', name: 'detail me', enabled: true,
        parsed: { kind: 'cron', display: '0 9 * * *', expr: '0 9 * * *' },
        nextRunAt: '2026-06-09T13:00:00.000Z', lastRunAt: '2026-06-08T13:00:00.000Z',
        lastStatus: 'ok', larkAppId: LARK_APP_ID, chatId: 'oc' },
    ];
    const requestSpy = vi.fn(async (req: any) => {
      if (req.method === 'GET' && req.path === '/__daemon/schedules-list') {
        return { status: 200, raw: '', body: { schedules: tasks } };
      }
      throw new Error('unexpected: ' + JSON.stringify(req));
    });
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER },
      action: { value: { action: 'dash_schedules_detail', invoker_open_id: INVOKER, schedule_id: 'sch_detail' } },
      context: { open_message_id: 'om_card' },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(result.toast).toBeUndefined();
    expect(result.card).toBeDefined();
    const cardJson = JSON.stringify(result.card?.data);
    expect(cardJson).toContain('定时任务详情');
    expect(cardJson).toContain('dash_schedules_pause');
    expect(cardJson).toContain('dash_schedules_resume');

    await new Promise(resolve => setImmediate(resolve));
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });

  it('pause (happy): returns { card } with enabled=false detail; updateMessage NOT called', async () => {
    const tasks = [
      { id: 'sch_pause', name: 'pause me', enabled: true,
        parsed: { kind: 'cron', display: '0 9 * * *', expr: '0 9 * * *' },
        nextRunAt: '2026-06-09T13:00:00.000Z', lastRunAt: '2026-06-08T13:00:00.000Z',
        lastStatus: 'ok', larkAppId: LARK_APP_ID, chatId: 'oc' },
    ];
    const requestSpy = vi.fn(async (req: any) => {
      if (req.method === 'GET' && req.path === '/__daemon/schedules-list') {
        return { status: 200, raw: '', body: { schedules: tasks } };
      }
      if (req.method === 'POST' && req.path === '/__daemon/schedules/sch_pause/pause') {
        return { status: 200, raw: '', body: { ok: true } };
      }
      throw new Error('unexpected: ' + JSON.stringify(req));
    });
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER },
      action: { value: { action: 'dash_schedules_pause', invoker_open_id: INVOKER, schedule_id: 'sch_pause' } },
      context: { open_message_id: 'om_card' },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(result.toast).toBeUndefined();
    expect(result.card).toBeDefined();
    const cardJson = JSON.stringify(result.card?.data);
    expect(cardJson).toContain('定时任务详情');
    expect(cardJson).toContain('"disabled":true');
    expect(cardJson).toContain('任务已暂停');

    await new Promise(resolve => setImmediate(resolve));
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });

  it('pause (snapshot already paused): { toast }, no card, updateMessage NOT called', async () => {
    const tasks = [
      { id: 'sch_alreadypaused', name: 'already paused', enabled: false,
        parsed: { kind: 'cron', display: '0 9 * * *', expr: '0 9 * * *' },
        nextRunAt: '2026-06-09T13:00:00.000Z', lastRunAt: '2026-06-08T13:00:00.000Z',
        lastStatus: 'ok', larkAppId: LARK_APP_ID, chatId: 'oc' },
    ];
    const postSpy = vi.fn();
    const requestSpy = vi.fn(async (req: any) => {
      if (req.method === 'GET' && req.path === '/__daemon/schedules-list') {
        return { status: 200, raw: '', body: { schedules: tasks } };
      }
      postSpy(req);
      throw new Error('unexpected POST: ' + JSON.stringify(req));
    });
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER },
      action: { value: { action: 'dash_schedules_pause', invoker_open_id: INVOKER, schedule_id: 'sch_alreadypaused' } },
      context: { open_message_id: 'om_card' },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(result.toast?.content).toContain('任务已暂停');
    expect(result.card).toBeUndefined();
    expect(postSpy).not.toHaveBeenCalled();

    await new Promise(resolve => setImmediate(resolve));
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });
});

describe('handleCardAction → sessions dispatch returns { card } only on success', () => {
  it('refresh: result.card is the rebuilt list card; updateMessage NOT called on fast path', async () => {
    const requestSpy = vi.fn(async (req: any) => {
      if (req.method === 'GET' && req.path === '/__daemon/sessions-list') {
        return {
          status: 200, raw: '',
          body: { sessions: [
            { sessionId: 's1', rootMessageId: 'om', chatId: 'oc', chatType: 'group', title: 'one', cliId: 'claude-code', workingDir: '~/x', status: 'working', lastMessageAt: 1_000_000, cliVersion: 'v', webPort: 7891, scope: 'thread', spawnedAt: 0, larkAppId: LARK_APP_ID, isOncall: false, hasHistory: true },
          ] },
        };
      }
      throw new Error('unexpected: ' + JSON.stringify(req));
    });
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER },
      action: { value: { action: 'dash_sessions_refresh', invoker_open_id: INVOKER } },
      context: { open_message_id: 'om_card' },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(result.toast).toBeUndefined();
    expect(result.card).toBeDefined();
    expect(result.card?.type).toBe('raw');
    const cardJson = JSON.stringify(result.card?.data);
    expect(cardJson).toContain('Dashboard 会话');
    expect(cardJson).toContain('one');

    await new Promise(resolve => setImmediate(resolve));
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });

  it('page: result.card reflects the requested page', async () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      sessionId: `s_${i}`, rootMessageId: 'om', chatId: 'oc', chatType: 'group',
      title: `t-${i}`, cliId: 'claude-code', workingDir: '~/x', status: 'idle',
      lastMessageAt: 1_000_000, cliVersion: 'v', webPort: 7891, scope: 'thread',
      spawnedAt: 0, larkAppId: LARK_APP_ID, isOncall: false, hasHistory: true,
    }));
    const requestSpy = vi.fn(async () => ({ status: 200, raw: '', body: { sessions: rows } }));
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER },
      action: { value: { action: 'dash_sessions_page', invoker_open_id: INVOKER, page: '2' } },
      context: { open_message_id: 'om_card' },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(result.card).toBeDefined();
    expect(JSON.stringify(result.card?.data)).toContain('第 2/5 页');

    await new Promise(resolve => setImmediate(resolve));
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });

  it('detail: fast path returns { card } with detail body; updateMessage NOT called', async () => {
    const sessions = [
      { sessionId: 'sess_a', rootMessageId: 'om', chatId: 'oc', chatType: 'group',
        title: 'visible', cliId: 'claude-code', workingDir: '~/x', status: 'idle',
        lastMessageAt: 1_000_000, cliVersion: 'v', webPort: 7891, scope: 'thread',
        spawnedAt: 0, larkAppId: LARK_APP_ID, isOncall: false, hasHistory: true },
    ];
    const requestSpy = vi.fn(async (req: any) => {
      if (req.method === 'GET' && req.path === '/__daemon/sessions-list') {
        return { status: 200, raw: '', body: { sessions } };
      }
      throw new Error('unexpected: ' + JSON.stringify(req));
    });
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER },
      action: { value: { action: 'dash_sessions_detail', invoker_open_id: INVOKER, session_id: 'sess_a' } },
      context: { open_message_id: 'om_card' },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(result.toast).toBeUndefined();
    expect(result.card).toBeDefined();
    const cardJson = JSON.stringify(result.card?.data);
    expect(cardJson).toContain('会话详情');
    expect(cardJson).toContain('dash_sessions_close');

    await new Promise(resolve => setImmediate(resolve));
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });

  it.each([undefined, 'mock archive error'])('close returns closed card and surfaces archive warning (%s)', async archiveError => {
    const sessions = [
      { sessionId: 'sess_close', rootMessageId: 'om', chatId: 'oc', chatType: 'group',
        title: 'close me', cliId: 'claude-code', workingDir: '~/x', status: 'idle',
        lastMessageAt: 1_000_000, cliVersion: 'v', webPort: 7891, scope: 'thread',
        spawnedAt: 0, larkAppId: LARK_APP_ID, isOncall: false, hasHistory: true },
    ];
    const requestSpy = vi.fn(async (req: any) => {
      if (req.method === 'GET' && req.path === '/__daemon/sessions-list') {
        return { status: 200, raw: '', body: { sessions } };
      }
      if (req.method === 'POST' && req.path === '/__daemon/sessions/sess_close/close') {
        return { status: 200, raw: '', body: { ok: true, outcome: 'closed', alreadyClosed: false, archiveError } };
      }
      throw new Error('unexpected: ' + JSON.stringify(req));
    });
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER },
      action: { value: { action: 'dash_sessions_close', invoker_open_id: INVOKER, session_id: 'sess_close' } },
      context: { open_message_id: 'om_card' },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(result.toast).toBeUndefined();
    expect(result.card).toBeDefined();
    const cardJson = JSON.stringify(result.card?.data);
    expect(cardJson).toContain('dash_sessions_resume');
    expect(cardJson).not.toContain('"action":"dash_sessions_close"');
    if (archiveError) expect(cardJson).toContain('Codex 归档失败');
    else expect(cardJson).not.toContain('Codex 归档失败');

    await new Promise(resolve => setImmediate(resolve));
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });

  it('close (non-200): toast close_failed only; NO card returned', async () => {
    const sessions = [
      { sessionId: 'sess_close', rootMessageId: 'om', chatId: 'oc', chatType: 'group',
        title: 'close me', cliId: 'claude-code', workingDir: '~/x', status: 'idle',
        lastMessageAt: 1_000_000, cliVersion: 'v', webPort: 7891, scope: 'thread',
        spawnedAt: 0, larkAppId: LARK_APP_ID, isOncall: false, hasHistory: true },
    ];
    const requestSpy = vi.fn(async (req: any) => {
      if (req.method === 'GET' && req.path === '/__daemon/sessions-list') {
        return { status: 200, raw: '', body: { sessions } };
      }
      if (req.method === 'POST' && req.path === '/__daemon/sessions/sess_close/close') {
        return { status: 500, raw: '', body: { error: 'internal' } };
      }
      throw new Error('unexpected: ' + JSON.stringify(req));
    });
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER },
      action: { value: { action: 'dash_sessions_close', invoker_open_id: INVOKER, session_id: 'sess_close' } },
      context: { open_message_id: 'om_card' },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(result.toast?.content).toContain('关闭失败');
    expect(result.card).toBeUndefined();

    await new Promise(resolve => setImmediate(resolve));
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });
});

describe('handleCardAction → settings dispatch returns { card } only on success', () => {
  function buildSettings(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      publicReadOnly: false,
      openTerminalInFeishu: false,
      maintenance: {},
      localDevInstall: false,
      ...over,
    };
  }

  it('happy toggle: result.card carries the rebuilt card; updateMessage NOT called on the fast path', async () => {
    const requestSpy = vi.fn(async (req: any) => {
      if (req.method === 'PUT' && req.path === '/__daemon/settings-write') {
        return {
          status: 200, raw: '',
          body: { ok: true, settings: buildSettings({ publicReadOnly: true }) },
        };
      }
      throw new Error('unexpected request: ' + JSON.stringify(req));
    });
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER, union_id: OWNER_UNION },
      action: {
        value: {
          action: 'dash_settings_toggle',
          invoker_open_id: INVOKER,
          field: 'publicReadOnly',
          next_value: 'true',
        },
      },
      context: { open_message_id: ORIGINAL_MESSAGE_ID },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(result.toast).toBeUndefined();
    expect(result.card).toBeDefined();
    expect(result.card?.type).toBe('raw');
    const cardJson = JSON.stringify(result.card?.data);
    expect(cardJson).toContain('Dashboard');
    expect(cardJson).not.toContain('"union_id"');
    expect(cardJson).not.toContain('"senderUnionId"');

    await new Promise(resolve => setImmediate(resolve));
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });

  it('refresh: result.card carries the snapshot card; no PUT, no updateMessage on the fast path', async () => {
    const requestSpy = vi.fn(async (req: any) => {
      if (req.method === 'GET' && req.path === '/__daemon/settings-snapshot') {
        return {
          status: 200, raw: '',
          body: { settings: buildSettings({ openTerminalInFeishu: true }) },
        };
      }
      throw new Error('unexpected request: ' + JSON.stringify(req));
    });
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER, union_id: OWNER_UNION },
      action: { value: { action: 'dash_settings_refresh', invoker_open_id: INVOKER } },
      context: { open_message_id: ORIGINAL_MESSAGE_ID },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);

    expect(requestSpy).toHaveBeenCalled();
    const putCall = requestSpy.mock.calls.find(c => (c[0] as any).method === 'PUT');
    expect(putCall).toBeUndefined();

    expect(result.card).toBeDefined();
    expect(JSON.stringify(result.card?.data)).toContain('Dashboard');

    await new Promise(resolve => setImmediate(resolve));
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });

  it('missing open_message_id: handler does not throw — fast-path response is still valid', async () => {
    const requestSpy = vi.fn(async () => ({
      status: 200, raw: '',
      body: { ok: true, settings: buildSettings() },
    }));
    mockedCreateClient.mockReturnValue({ request: requestSpy } as any);

    const data: CardActionData = {
      operator: { open_id: INVOKER, union_id: OWNER_UNION },
      action: {
        value: {
          action: 'dash_settings_toggle',
          invoker_open_id: INVOKER,
          field: 'publicReadOnly',
          next_value: 'true',
        },
      },
    };
    const result = await handleCardAction(data, makeDeps(), LARK_APP_ID);
    await new Promise(resolve => setImmediate(resolve));

    expect(result.card).toBeDefined();
    expect(sdkPatchSpy).not.toHaveBeenCalled();
  });
});
