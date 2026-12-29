import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import { fleetProcessIdentityRuntime } from '../src/core/fleet-process-identity.js';
import { spawnTsScript, tsEvalArgs } from './helpers/ts-runner.js';
import {
  __testOnly_resetLarkGate,
  executeWithLarkGate,
  isLarkRateLimitError,
  isRetryableLarkError,
} from '../src/im/lark/api-gate.js';
import { deleteMessage, replyMessage, sendMessage, updateMessage } from '../src/im/lark/client.js';
import {
  LARK_CODE_CHAT_RATE_LIMITED,
  LARK_CODE_FREQUENCY_LIMITED,
  LARK_CODE_MONTHLY_QUOTA_EXCEEDED,
  LarkApiError,
  isLarkMonthlyQuotaExceededError,
} from '../src/im/lark/lark-errors.js';
import {
  __testOnly_resetLarkMonthlyQuota,
  beginLarkMonthlyQuotaAttempt,
  clearLarkMonthlyQuotaHealth,
  getLarkMonthlyQuotaHealth,
  isActiveLarkMonthlyQuotaExhausted,
  observeLarkMonthlyQuotaError,
  observeLarkMonthlyQuotaSuccess,
  onLarkMonthlyQuotaChange,
  parseLarkMonthlyQuotaHealth,
  type LarkMonthlyQuotaHealth,
} from '../src/im/lark/monthly-quota.js';
import {
  registerLarkConnectionHealth,
  type LarkConnectionHealth,
} from '../src/im/lark/transport/connection-health.js';
import { listOnlineDaemons } from '../src/utils/daemon-discovery.js';
import {
  activeLarkMonthlyQuota,
  formatLarkConnectionStatus,
  formatLarkMonthlyQuotaNotes,
} from '../src/cli/lark-connection-status.js';
import { DaemonRegistry } from '../src/dashboard/registry.js';
import {
  handleResourceMonitorApi,
  type ResourceMonitorService,
} from '../src/dashboard/resource-monitor-service.js';
import {
  buildMonitoringDiagnosticSummary,
  filterLarkConnections,
  filterMonitoringBots,
  isBotAttentionNeeded,
  isLarkConnectionUnhealthy,
  type LarkConnectionRow,
} from '../src/dashboard/web/monitoring-diagnostics.js';
import { MonitoringPage } from '../src/dashboard/web/monitoring-page.js';
import { ensureDashboardLocales } from '../src/dashboard/web/i18n.js';
import { ui } from '../src/dashboard/web/ui.js';
import { logger } from '../src/utils/logger.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

type MockRouteReply =
  | { kind: 'json'; status: number; body: unknown; headers?: Record<string, string> }
  | { kind: 'text'; status: number; body: string; headers?: Record<string, string> }
  | { kind: 'destroy' };

interface MockFeishuServer {
  baseUrl: string;
  setHandler(fn: (req: IncomingMessage, bodyText: string) => MockRouteReply | Promise<MockRouteReply>): void;
  close(): Promise<void>;
}

async function startMockFeishuServer(): Promise<MockFeishuServer> {
  let handler: (req: IncomingMessage, bodyText: string) => MockRouteReply | Promise<MockRouteReply> = () => ({
    kind: 'json',
    status: 200,
    body: { code: 0, msg: 'ok', data: { message_id: 'om_default' } },
  });

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', async () => {
      const url = req.url ?? '';
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          msg: 'ok',
          tenant_access_token: 't-canary-secret-token-9876543210',
          expire: 7200,
        }));
        return;
      }
      const reply = await Promise.resolve(handler(req, Buffer.concat(chunks).toString('utf8')));
      if (reply.kind === 'destroy') {
        req.socket.destroy();
        return;
      }
      if (reply.kind === 'text') {
        res.writeHead(reply.status, { 'content-type': 'text/plain', ...(reply.headers ?? {}) });
        res.end(reply.body);
        return;
      }
      res.writeHead(reply.status, { 'content-type': 'application/json', ...(reply.headers ?? {}) });
      res.end(JSON.stringify(reply.body));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind mock Feishu server');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    setHandler(fn) { handler = fn; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function redirectSdkOriginTo(bot: { client: any }, baseUrl: string): () => void {
  const http = bot.client.httpInstance;
  const id = http.interceptors.request.use((cfg: any) => {
    if (typeof cfg.url === 'string' && cfg.url.startsWith('https://open.feishu.cn')) {
      cfg.url = baseUrl + cfg.url.slice('https://open.feishu.cn'.length);
    }
    return cfg;
  });
  return () => { http.interceptors.request.eject(id); };
}

function textContent(node: ReactTestInstance): string {
  return node.children.map((child) => {
    if (typeof child === 'string' || typeof child === 'number') return String(child);
    return textContent(child as ReactTestInstance);
  }).join('');
}

function render(element: React.ReactElement): TestRenderer.ReactTestRenderer {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => { renderer = TestRenderer.create(element); });
  return renderer;
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeAll(async () => {
  await ensureDashboardLocales(['zh', 'en']);
});

beforeEach(() => {
  __testOnly_resetLarkGate();
  __testOnly_resetLarkMonthlyQuota();
  __testOnly_resetBotRegistry();
});

afterEach(() => {
  (ui as any).locale = 'zh';
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  __testOnly_resetLarkGate();
  __testOnly_resetLarkMonthlyQuota();
  __testOnly_resetBotRegistry();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Feishu/Lark monthly OpenAPI quota detection (99991403) via real SDK send paths', () => {
  it('detects both HTTP 429 and HTTP 200 code 99991403, isolates per app, never leaks tokens or message body, and clears on recovery', async () => {
    vi.stubEnv('BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS', '0');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const mockServer = await startMockFeishuServer();

    const appQuota = 'cli_quota_bot_0001';
    const appHealthy = 'cli_healthy_bot_0002';
    const secretCanary = 'sec_never_leak_secret_55555';
    const bodyCanary = 'PRIVATE_USER_BODY_CANARY_DO_NOT_LEAK';

    const botQuota = registerBot({
      larkAppId: appQuota,
      larkAppSecret: secretCanary,
      cliId: 'claude-code',
    });
    const botHealthy = registerBot({
      larkAppId: appHealthy,
      larkAppSecret: 'sec_other_app_66666',
      cliId: 'claude-code',
    });
    const eject = redirectSdkOriginTo(botQuota, mockServer.baseUrl);
    const changes: Array<LarkMonthlyQuotaHealth | undefined> = [];
    const offChange = onLarkMonthlyQuotaChange(appQuota, () => {
      changes.push(getLarkMonthlyQuotaHealth(appQuota));
    });

    try {
      let modeByApp: Record<string, 'quota-429' | 'quota-200' | 'ok'> = {
        [appQuota]: 'quota-429',
        [appHealthy]: 'ok',
      };
      mockServer.setHandler((req, rawBody) => {
        const isQuotaBody = rawBody.includes(bodyCanary) || (req.url ?? '').includes('om_quota_target');
        const mode = isQuotaBody ? modeByApp[appQuota] : modeByApp[appHealthy];
        if (mode === 'quota-429') {
          return {
            kind: 'json',
            status: 429,
            body: { code: LARK_CODE_MONTHLY_QUOTA_EXCEEDED, msg: "This month's API call quota has been exceeded." },
          };
        }
        if (mode === 'quota-200') {
          return {
            kind: 'json',
            status: 200,
            body: { code: LARK_CODE_MONTHLY_QUOTA_EXCEEDED, msg: "This month's API call quota has been exceeded." },
          };
        }
        return {
          kind: 'json',
          status: 200,
          body: { code: 0, msg: 'ok', data: { message_id: 'om_sent_ok_1', chat_id: 'oc_chat_1' } },
        };
      });

      // 1. HTTP 429 + code 99991403 through real SDK sendMessage.
      await expect(sendMessage(appQuota, 'oc_chat_1', bodyCanary, 'text')).rejects.toMatchObject({
        isAxiosError: true,
        response: { status: 429, data: { code: 99991403 } },
      });

      const after429 = getLarkMonthlyQuotaHealth(appQuota);
      expect(after429).toMatchObject({
        status: 'exhausted',
        code: 99991403,
        op: 'sendMessage',
        httpStatus: 429,
      });
      // Per-app isolation: healthy app stays clean and can still send.
      expect(getLarkMonthlyQuotaHealth(appHealthy)).toBeUndefined();
      await expect(sendMessage(appHealthy, 'oc_chat_2', 'normal healthy reply', 'text')).resolves.toBe('om_sent_ok_1');
      expect(getLarkMonthlyQuotaHealth(appHealthy)).toBeUndefined();

      // Repeated refusal in the same episode updates lastRejectedAt without re-logging or spamming change notifications.
      await expect(sendMessage(appQuota, 'oc_chat_1', bodyCanary, 'text')).rejects.toBeDefined();
      const quotaWarns = () => warnSpy.mock.calls.filter((call) => String(call[0]).includes('[lark-quota]'));
      expect(quotaWarns()).toHaveLength(1);
      expect(changes).toHaveLength(1);

      // 2. Recovery clears stale state immediately and emits one recovery log.
      modeByApp[appQuota] = 'ok';
      await expect(sendMessage(appQuota, 'oc_chat_1', bodyCanary, 'text')).resolves.toBe('om_sent_ok_1');
      expect(getLarkMonthlyQuotaHealth(appQuota)).toBeUndefined();
      expect(changes).toHaveLength(2);
      expect(changes[1]).toBeUndefined();
      const quotaRecoveries = infoSpy.mock.calls.filter((call) => String(call[0]).includes('[lark-quota]'));
      expect(quotaRecoveries).toHaveLength(1);

      // 3. HTTP 200 + business code 99991403 (LarkApiError) through real SDK replyMessage & updateMessage.
      modeByApp[appQuota] = 'quota-200';
      await expect(replyMessage(appQuota, 'om_quota_target', bodyCanary, 'text')).rejects.toBeInstanceOf(LarkApiError);
      const after200 = getLarkMonthlyQuotaHealth(appQuota);
      expect(after200).toMatchObject({
        status: 'exhausted',
        code: 99991403,
        op: 'replyMessage',
      });
      expect(after200?.httpStatus).toBeUndefined();
      expect(quotaWarns()).toHaveLength(2);

      // 4. Swallowed failure in deleteMessage (both 99991403 and unrelated non-zero codes like 230011)
      // must NEVER falsely clear an active monthly quota exhaustion state.
      const deletedQuota = await deleteMessage(appQuota, 'om_quota_target');
      expect(deletedQuota).toBe(false);
      expect(getLarkMonthlyQuotaHealth(appQuota)).toMatchObject({
        status: 'exhausted',
        code: 99991403,
        op: 'deleteMessage',
      });
      mockServer.setHandler(() => ({
        kind: 'json',
        status: 200,
        body: { code: 230011, msg: 'message withdrawn' },
      }));
      const deletedWithdrawn = await deleteMessage(appQuota, 'om_quota_target');
      expect(deletedWithdrawn).toBe(false);
      expect(getLarkMonthlyQuotaHealth(appQuota)).toMatchObject({
        status: 'exhausted',
        code: 99991403,
      });

      // 5. Recovery via updateMessage clears the HTTP 200 episode cleanly.
      mockServer.setHandler(() => ({
        kind: 'json',
        status: 200,
        body: { code: 0, msg: 'ok', data: { message_id: 'om_sent_ok_1', chat_id: 'oc_chat_1' } },
      }));
      await updateMessage(appQuota, 'om_quota_target', JSON.stringify({ schema: '2.0', body: { elements: [] } }));
      expect(getLarkMonthlyQuotaHealth(appQuota)).toBeUndefined();

      // 6. Security: neither logs nor health snapshots leak appSecret, tenant_access_token, or message body.
      const allLogged = JSON.stringify([...warnSpy.mock.calls, ...infoSpy.mock.calls]);
      const allSnapshots = JSON.stringify([after429, after200, changes]);
      for (const secret of [secretCanary, 't-canary-secret-token-9876543210', bodyCanary]) {
        expect(allLogged).not.toContain(secret);
        expect(allSnapshots).not.toContain(secret);
      }
      expect(botHealthy.config.larkAppId).toBe(appHealthy);
    } finally {
      offChange();
      eject();
      await mockServer.close();
    }
  });

  it('negative controls: never triggers monthly quota on bare HTTP 429, short-term rate limits, network drops, permissions, proxy errors, or plain text', async () => {
    vi.stubEnv('BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS', '0');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const mockServer = await startMockFeishuServer();
    const appId = 'cli_neg_controls_0001';
    const bot = registerBot({ larkAppId: appId, larkAppSecret: 'sec_neg', cliId: 'claude-code' });
    const eject = redirectSdkOriginTo(bot, mockServer.baseUrl);

    try {
      const negativeCases: Array<{ name: string; reply: MockRouteReply }> = [
        { name: 'bare HTTP 429 empty JSON', reply: { kind: 'json', status: 429, body: {} } },
        { name: 'bare HTTP 429 plain text', reply: { kind: 'text', status: 429, body: 'Too Many Requests' } },
        {
          name: 'short-term 429 code 99991400',
          reply: { kind: 'json', status: 429, body: { code: LARK_CODE_FREQUENCY_LIMITED, msg: 'frequency limit' } },
        },
        {
          name: 'legacy HTTP 400 code 99991400',
          reply: { kind: 'json', status: 400, body: { code: LARK_CODE_FREQUENCY_LIMITED, msg: 'frequency limit' } },
        },
        {
          name: 'per-chat rate limit 230020',
          reply: { kind: 'json', status: 429, body: { code: LARK_CODE_CHAT_RATE_LIMITED, msg: 'chat rate limited' } },
        },
        {
          name: 'permission scope missing 99991672',
          reply: { kind: 'json', status: 403, body: { code: 99991672, msg: 'Access denied' } },
        },
        {
          name: 'unauthorized 401',
          reply: { kind: 'json', status: 401, body: { code: 99991663, msg: 'invalid token' } },
        },
        {
          name: 'bot not in chat 230002',
          reply: { kind: 'json', status: 400, body: { code: 230002, msg: 'bot not in chat' } },
        },
        {
          name: 'hosted proxy error header even with 99991403 body',
          reply: {
            kind: 'json',
            status: 429,
            headers: { 'x-botmux-proxy-error': 'proxy_rate_limited' },
            body: { code: LARK_CODE_MONTHLY_QUOTA_EXCEEDED, msg: 'proxy rejected' },
          },
        },
        { name: 'network socket drop', reply: { kind: 'destroy' } },
      ];

      for (const tc of negativeCases) {
        mockServer.setHandler(() => tc.reply);
        await expect(sendMessage(appId, 'oc_neg', `case ${tc.name}`, 'text'), tc.name).rejects.toBeDefined();
        expect(getLarkMonthlyQuotaHealth(appId), tc.name).toBeUndefined();
      }

      // Unstructured error message mentioning "(code: 99991403)" cannot spoof monthly quota.
      expect(isLarkMonthlyQuotaExceededError(new Error('user wrote (code: 99991403) in chat'))).toBe(false);
      expect(observeLarkMonthlyQuotaError(appId, new Error('Failed: (code: 99991403)'), { op: 'sendMessage' })).toBe(false);
      expect(getLarkMonthlyQuotaHealth(appId)).toBeUndefined();

      // Existing short-term 429 classification in api-gate stays unchanged.
      const short429 = { isAxiosError: true, response: { status: 429, data: { code: 99991400 } } };
      expect(isLarkRateLimitError(short429)).toBe(true);
      expect(isRetryableLarkError(short429)).toBe(true);

      const quotaWarns = warnSpy.mock.calls.filter((call) => String(call[0]).includes('[lark-quota]'));
      expect(quotaWarns).toHaveLength(0);
    } finally {
      eject();
      await mockServer.close();
    }
  });

  it('prevents stale in-flight successes and local short-circuits from clearing an active monthly quota refusal', async () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'info').mockImplementation(() => {});
    const appId = 'cli_race_app_0001';

    // Request 1 starts before quota runs out.
    let resolveInFlight!: (val: string) => void;
    const req1 = executeWithLarkGate(appId, 'sendMessage', () => new Promise<string>((r) => { resolveInFlight = r; }));

    // Request 2 hits 99991403 while Request 1 is still in flight.
    await expect(executeWithLarkGate(appId, 'sendMessage', async () => {
      throw new LarkApiError('monthly quota exceeded (code: 99991403)', LARK_CODE_MONTHLY_QUOTA_EXCEEDED);
    }, { singleAttempt: true })).rejects.toBeInstanceOf(LarkApiError);
    expect(getLarkMonthlyQuotaHealth(appId)?.status).toBe('exhausted');

    // Request 1 resolves late: MUST NOT clear the newly recorded monthly quota refusal.
    resolveInFlight('ok-from-before-refusal');
    await expect(req1).resolves.toBe('ok-from-before-refusal');
    expect(getLarkMonthlyQuotaHealth(appId)?.status).toBe('exhausted');

    // A local short-circuit attempt (e.g. cached receipt) skips recovery: MUST stay exhausted.
    await expect(executeWithLarkGate(appId, 'sendMessage', async (ctx) => {
      ctx.skipQuotaRecovery();
      return 'cached-receipt';
    })).resolves.toBe('cached-receipt');
    expect(getLarkMonthlyQuotaHealth(appId)?.status).toBe('exhausted');

    // A fresh real request that starts AFTER the refusal and succeeds clears the state.
    const genAfter = beginLarkMonthlyQuotaAttempt(appId);
    expect(observeLarkMonthlyQuotaSuccess(appId, genAfter, { op: 'sendMessage' })).toBe(true);
    expect(getLarkMonthlyQuotaHealth(appId)).toBeUndefined();
  });

  it('generation-fences a late 99991403 error from an attempt started before recovery (A/B/C overlap)', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const appId = 'cli_late_error_race_0001';
    const quotaError = () => new LarkApiError(
      'monthly quota exceeded (code: 99991403)', LARK_CODE_MONTHLY_QUOTA_EXCEEDED,
    );

    // A starts and stays in flight.
    let rejectA!: (err: unknown) => void;
    let markAEntered!: () => void;
    const aEntered = new Promise<void>((resolve) => { markAEntered = resolve; });
    const reqA = executeWithLarkGate(appId, 'sendMessage', () => new Promise<string>((_resolve, reject) => {
      markAEntered();
      rejectA = reject;
    }), { singleAttempt: true });
    await aEntered;

    // B refuses quota while A is still in flight.
    await expect(executeWithLarkGate(appId, 'sendMessage', async () => {
      throw quotaError();
    }, { singleAttempt: true })).rejects.toBeInstanceOf(LarkApiError);
    expect(getLarkMonthlyQuotaHealth(appId)?.status).toBe('exhausted');
    const warnsAfterB = warnSpy.mock.calls.filter((call) => String(call[0]).includes('[lark-quota]')).length;

    // C starts after the refusal and succeeds: state recovers.
    await expect(executeWithLarkGate(appId, 'sendMessage', async () => 'ok-c', { singleAttempt: true }))
      .resolves.toBe('ok-c');
    expect(getLarkMonthlyQuotaHealth(appId)).toBeUndefined();

    // A's late refusal must NOT re-pollute the recovered state or log again.
    rejectA(quotaError());
    await expect(reqA).rejects.toBeInstanceOf(LarkApiError);
    expect(getLarkMonthlyQuotaHealth(appId)).toBeUndefined();
    expect(warnSpy.mock.calls.filter((call) => String(call[0]).includes('[lark-quota]'))).toHaveLength(warnsAfterB);
  });

  it.each(['send', 'reply'] as const)(
    'real protected-final receipt short-circuit keeps quota exhausted for %s (no SDK request)',
    async (method) => {
      vi.stubEnv('BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS', '0');
      const dataDir = makeTempDir('botmux-quota-receipt-');
      const previousDataDir = process.env.SESSION_DATA_DIR;
      process.env.SESSION_DATA_DIR = dataDir;
      const mockServer = await startMockFeishuServer();
      const appId = `cli_receipt_${method}_0001`;
      const bot = registerBot({ larkAppId: appId, larkAppSecret: 'sec_receipt', cliId: 'claude-code' });
      const eject = redirectSdkOriginTo(bot, mockServer.baseUrl);
      const chatId = 'oc_receipt_chat';
      let serverHits = 0;
      try {
        mockServer.setHandler((req, body) => {
          if (body.includes('QUOTA_CANARY')) {
            return { kind: 'json', status: 429, body: { code: LARK_CODE_MONTHLY_QUOTA_EXCEEDED, msg: 'quota' } };
          }
          return { kind: 'json', status: 200, body: { code: 0, data: { message_id: 'om_default' } } };
        });
        await expect(sendMessage(appId, chatId, 'QUOTA_CANARY', 'text')).rejects.toBeDefined();
        expect(getLarkMonthlyQuotaHealth(appId)?.status).toBe('exhausted');

        // A delivered protected final exists for this turn.
        const store = new ProtectedResultStore(config.session.dataDir);
        const context = {
          appId, pluginId: 'reference-reporter', sessionId: 'sess_receipt',
          turnId: 'om_turn_receipt', ownerUnionId: 'on_owner', chatId,
        };
        const deliveryId = 'receipt_fixture';
        store.begin(context, deliveryId, 'a'.repeat(64));
        store.update(context, deliveryId, { message: { messageId: 'om_completed_receipt', kind: 'primary' } });
        store.update(context, deliveryId, { status: 'delivered' });
        const hookContext = { sessionId: 'sess_receipt', turnId: 'om_turn_receipt', protectedFinal: true };

        // The receipt path must not reach the provider.
        mockServer.setHandler(() => {
          serverHits += 1;
          return { kind: 'json', status: 200, body: { code: 0, data: { message_id: 'om_unexpected' } } };
        });

        const receiptId = method === 'send'
          ? await sendMessage(appId, chatId, 'receipt body', 'text', undefined, hookContext)
          : await replyMessage(appId, 'om_source', 'receipt body', 'text', true, undefined, hookContext);

        expect(receiptId).toBe('om_completed_receipt');
        expect(serverHits).toBe(0);
        expect(getLarkMonthlyQuotaHealth(appId)?.status).toBe('exhausted');
      } finally {
        if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
        else process.env.SESSION_DATA_DIR = previousDataDir;
        eject();
        await mockServer.close();
      }
    },
  );

  it('generation-fences a stale in-flight deleteMessage error after recovery', async () => {
    vi.stubEnv('BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS', '0');
    const mockServer = await startMockFeishuServer();
    const appId = 'cli_delete_stale_0001';
    const bot = registerBot({ larkAppId: appId, larkAppSecret: 'sec_delete', cliId: 'claude-code' });
    const eject = redirectSdkOriginTo(bot, mockServer.baseUrl);
    let releaseDelete!: (reply: MockRouteReply) => void;
    let markDeleteEntered!: () => void;
    const deleteEntered = new Promise<void>((resolve) => { markDeleteEntered = resolve; });
    try {
      mockServer.setHandler((req) => {
        if (req.method === 'DELETE' || (req.url ?? '').includes('/messages/om_delete_stale')) {
          markDeleteEntered();
          return new Promise<MockRouteReply>((resolve) => { releaseDelete = resolve; });
        }
        return { kind: 'json', status: 200, body: { code: 0, data: { message_id: 'om_default' } } };
      });

      const deletePromise = deleteMessage(appId, 'om_delete_stale');
      await deleteEntered;

      // B refuses quota; C recovers while the delete is still in flight.
      mockServer.setHandler((_req, body) => body.includes('QUOTA_CANARY')
        ? { kind: 'json', status: 429, body: { code: LARK_CODE_MONTHLY_QUOTA_EXCEEDED, msg: 'quota' } }
        : { kind: 'json', status: 200, body: { code: 0, data: { message_id: 'om_ok' } } });
      await expect(sendMessage(appId, 'oc_chat_1', 'QUOTA_CANARY', 'text')).rejects.toBeDefined();
      expect(getLarkMonthlyQuotaHealth(appId)?.status).toBe('exhausted');
      await sendMessage(appId, 'oc_chat_1', 'after-recovery', 'text');
      expect(getLarkMonthlyQuotaHealth(appId)).toBeUndefined();

      // The stale delete finally returns 99991403; it must not re-pollute.
      releaseDelete({ kind: 'json', status: 429, body: { code: LARK_CODE_MONTHLY_QUOTA_EXCEEDED, msg: 'quota' } });
      await expect(deletePromise).resolves.toBe(false);
      expect(getLarkMonthlyQuotaHealth(appId)).toBeUndefined();
    } finally {
      eject();
      await mockServer.close();
    }
  });
});

describe('Admin status and diagnostic surfaces for Feishu monthly quota (99991403)', () => {
  const connectedWs: LarkConnectionHealth = {
    state: 'connected',
    since: Date.UTC(2026, 11, 29, 4, 0, 0),
    attempts: 1,
    lastInboundAt: Date.UTC(2026, 11, 29, 5, 0, 0),
  };
  const quotaState: LarkMonthlyQuotaHealth = {
    status: 'exhausted',
    code: LARK_CODE_MONTHLY_QUOTA_EXCEEDED,
    since: Date.UTC(2026, 11, 29, 5, 1, 0),
    lastRejectedAt: Date.UTC(2026, 11, 29, 5, 2, 0),
    op: 'sendMessage',
    httpStatus: 429,
  };

  it('validates descriptor payloads strictly and clears stale hints across discovery, CLI status, and DaemonRegistry', async () => {
    // Parser strictness: rejects invalid shapes, strips unknown fields and unsafe op strings.
    expect(parseLarkMonthlyQuotaHealth(undefined)).toBeUndefined();
    expect(parseLarkMonthlyQuotaHealth(null)).toBeUndefined();
    expect(parseLarkMonthlyQuotaHealth({ status: 'exhausted', code: 99991400, since: 100, lastRejectedAt: 200 })).toBeUndefined();
    expect(parseLarkMonthlyQuotaHealth({ status: 'exhausted', code: 99991403, since: 200, lastRejectedAt: 100 })).toBeUndefined();
    expect(parseLarkMonthlyQuotaHealth({
      status: 'exhausted',
      code: 99991403,
      since: 100,
      lastRejectedAt: 200,
      op: 'Bearer leaked_token',
      httpStatus: 999,
      secret: 'drop-me',
    })).toEqual({
      status: 'exhausted',
      code: 99991403,
      since: 100,
      lastRejectedAt: 200,
    });

    const dataDir = makeTempDir('botmux-quota-desc-');
    const registryDir = join(dataDir, 'dashboard-daemons');
    mkdirSync(registryDir, { recursive: true });
    const now = Date.now();
    const descPath = join(registryDir, 'cli_quota_cli.json');
    writeFileSync(descPath, JSON.stringify({
      larkAppId: 'cli_quota_cli',
      botName: 'QuotaBot',
      botIndex: 0,
      ipcPort: 7100,
      pid: 321,
      startedAt: now - 60_000,
      lastHeartbeat: now,
      larkConnection: connectedWs,
      larkMonthlyQuota: quotaState,
    }));

    const online = listOnlineDaemons(dataDir);
    expect(online).toHaveLength(1);
    expect(online[0]?.larkMonthlyQuota).toEqual(quotaState);

    // CLI status formatting & actionable note when online + connected + quota exhausted.
    const statusLine = formatLarkConnectionStatus({ alive: true, pid: 321 }, online[0]);
    expect(statusLine).toContain('connected');
    expect(statusLine).toContain('monthly-quota-exceeded');
    expect(statusLine).toContain('99991403');
    expect(activeLarkMonthlyQuota({ alive: true, pid: 321 }, online[0])).toEqual(quotaState);

    const notes = formatLarkMonthlyQuotaNotes(
      [{ name: 'botmux-quota', appId: 'cli_quota_cli', alive: true, pid: 321 }],
      new Map([['cli_quota_cli', online[0]!]]),
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('99991403');
    expect(notes[0]).toContain('sendMessage');

    // Negative controls: offline, PID mismatch, API-only (null), or disconnected/reconnecting/failed suppress quota hints.
    expect(formatLarkConnectionStatus({ alive: false, pid: 321 }, online[0])).toBe('offline');
    expect(formatLarkConnectionStatus({ alive: true, pid: 999 }, online[0])).toBe('unknown');
    expect(formatLarkMonthlyQuotaNotes(
      [{ name: 'botmux-quota', appId: 'cli_quota_cli', alive: false, pid: 321 }],
      new Map([['cli_quota_cli', online[0]!]]),
    )).toEqual([]);

    for (const nonConnected of ['disconnected', 'reconnecting', 'failed', 'connecting'] as const) {
      const ws = { ...connectedWs, state: nonConnected };
      expect(isActiveLarkMonthlyQuotaExhausted(ws, quotaState)).toBe(false);
      const line = formatLarkConnectionStatus(
        { alive: true, pid: 321 },
        { ...online[0]!, larkConnection: ws },
      );
      expect(line).toContain(nonConnected);
      expect(line).not.toContain('99991403');
      expect(formatLarkMonthlyQuotaNotes(
        [{ name: 'botmux-quota', appId: 'cli_quota_cli', alive: true, pid: 321 }],
        new Map([['cli_quota_cli', { ...online[0]!, larkConnection: ws }]]),
      )).toEqual([]);
    }
    expect(formatLarkConnectionStatus({ alive: true, pid: 321 }, { ...online[0]!, larkConnection: null })).toBe('disabled');

    // DaemonRegistry + /api/resources/current surface quota while exhausted, and drop it after recovery.
    const registry = new DaemonRegistry(registryDir, { refreshIntervalMs: 0, watchDebounceMs: 0 });
    await registry.start();
    try {
      expect(registry.getByAppId('cli_quota_cli')?.larkMonthlyQuota).toEqual(quotaState);

      const service: ResourceMonitorService = {
        start: () => undefined,
        stop: () => undefined,
        sampleOnce: () => undefined,
        current: () => ({
          ok: true,
          supported: true,
          sampledAt: now,
          intervalMs: 10_000,
          bots: [],
          sessions: [],
          rankings: { topCpu: [], topRss: [], topGrowth: [], tracked: [] },
        }),
        history: (range) => ({ ok: true, supported: true, sampledAt: now, range, bots: [], sessions: [] }),
      };
      const res: any = {
        status: 0,
        body: '',
        writeHead(status: number) { this.status = status; },
        end(body: string) { this.body = body; },
      };
      await handleResourceMonitorApi(
        { method: 'GET' } as any,
        res,
        new URL('http://127.0.0.1/api/resources/current'),
        service,
        () => registry.list(),
      );
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body).larkConnections).toEqual([{
        larkAppId: 'cli_quota_cli',
        botName: 'QuotaBot',
        larkConnection: connectedWs,
        larkMonthlyQuota: quotaState,
      }]);

      // Recovery: descriptor rewritten without larkMonthlyQuota -> stale state disappears.
      writeFileSync(descPath, JSON.stringify({
        larkAppId: 'cli_quota_cli',
        botName: 'QuotaBot',
        botIndex: 0,
        ipcPort: 7100,
        pid: 321,
        startedAt: now - 60_000,
        lastHeartbeat: now + 1000,
        larkConnection: connectedWs,
      }));
      const refreshed = listOnlineDaemons(dataDir);
      expect(refreshed[0]?.larkMonthlyQuota).toBeUndefined();
      expect(formatLarkConnectionStatus({ alive: true, pid: 321 }, refreshed[0])).not.toContain('99991403');
    } finally {
      registry.stop();
    }
  });

  it('surfaces monthly quota in Dashboard monitoring UI, attention filters, and zh/en diagnostic summaries, and hides it on disconnect or recovery', () => {
    const quotaRow: LarkConnectionRow = {
      larkAppId: 'cli_quota_dash',
      botName: 'QuotaDashBot',
      larkConnection: connectedWs,
      larkMonthlyQuota: quotaState,
    };
    const healthyRow: LarkConnectionRow = {
      larkAppId: 'cli_ok_dash',
      botName: 'HealthyDashBot',
      larkConnection: connectedWs,
    };
    const disconnectedWithOldQuotaRow: LarkConnectionRow = {
      larkAppId: 'cli_disc_dash',
      botName: 'DisconnectedBot',
      larkConnection: { ...connectedWs, state: 'reconnecting', attempts: 4 },
      larkMonthlyQuota: quotaState,
    };
    const apiOnlyRow: LarkConnectionRow = {
      larkAppId: 'cli_api_only',
      botName: 'ApiOnlyBot',
      larkConnection: null,
      larkMonthlyQuota: quotaState,
    };

    expect(isLarkConnectionUnhealthy(quotaRow)).toBe(true);
    expect(isLarkConnectionUnhealthy(healthyRow)).toBe(false);
    expect(isLarkConnectionUnhealthy(disconnectedWithOldQuotaRow)).toBe(true);
    expect(isLarkConnectionUnhealthy(apiOnlyRow)).toBe(false);

    const bots = [
      { larkAppId: 'cli_quota_dash', botName: 'QuotaDashBot', daemonStatus: 'online', total: { cpuPct: 1, rssBytes: 1024 } },
      { larkAppId: 'cli_ok_dash', botName: 'HealthyDashBot', daemonStatus: 'online', total: { cpuPct: 1, rssBytes: 1024 } },
    ];
    expect(isBotAttentionNeeded(bots[0]!, [quotaRow, healthyRow])).toBe(true);
    expect(isBotAttentionNeeded(bots[1]!, [quotaRow, healthyRow])).toBe(false);
    expect(filterMonitoringBots(bots, { issuesOnly: true, larkConnections: [quotaRow, healthyRow] }).map((b) => b.larkAppId))
      .toEqual(['cli_quota_dash']);
    expect(filterLarkConnections([quotaRow, healthyRow, disconnectedWithOldQuotaRow], { query: '99991403' }).map((r) => r.larkAppId))
      .toEqual(['cli_quota_dash']);

    // Diagnostic summaries in zh and en distinguish monthly quota (99991403) while disconnected rows show only WS state.
    const snapshot = {
      supported: true,
      larkConnections: [quotaRow, healthyRow, disconnectedWithOldQuotaRow, apiOnlyRow],
      bots: [],
      sessions: [],
    };
    const zhSummary = buildMonitoringDiagnosticSummary(snapshot, null, {
      locale: 'zh',
      generatedAt: Date.UTC(2026, 11, 29, 5, 5, 0),
    });
    expect(zhSummary).toContain('QuotaDashBot');
    expect(zhSummary).toContain('monthly_quota_exceeded');
    expect(zhSummary).toContain('code=99991403');
    expect(zhSummary).toContain('op=sendMessage');
    expect(zhSummary).not.toContain('HealthyDashBot');
    expect(zhSummary).not.toContain('ApiOnlyBot');
    const discLineZh = zhSummary.split('\n').find((line) => line.includes('DisconnectedBot')) ?? '';
    expect(discLineZh).toContain('state=reconnecting');
    expect(discLineZh).not.toContain('monthly_quota_exceeded');

    const enSummary = buildMonitoringDiagnosticSummary(snapshot, null, {
      locale: 'en',
      generatedAt: Date.UTC(2026, 11, 29, 5, 5, 0),
    });
    expect(enSummary).toContain('outbound=monthly_quota_exceeded');
    expect(enSummary).toContain('code=99991403');
    expect(enSummary).toContain('not short-term rate limit');

    // Rendered MonitoringPage shows badge + hint ONLY on connected+exhausted row, never on disconnected or recovered rows.
    for (const locale of ['zh', 'en'] as const) {
      (ui as any).locale = locale;
      const renderer = render(React.createElement(MonitoringPage, {
        initialCurrent: {
          supported: false,
          reason: 'procfs_unavailable',
          larkConnections: [quotaRow, healthyRow, disconnectedWithOldQuotaRow],
          runtime: {
            sampleHealth: { status: 'fresh', ageMs: 1_000 },
            daemons: { total: 3, online: 3, offline: 0 },
            sessions: { total: 0, working: 0, starting: 0, idle: 0, waiting: 0, unknown: 0, unattributed: 0 },
          },
        },
        initialHistory: { supported: false, bots: [], sessions: [] },
        poll: false,
      }));
      const rows = renderer.root.findByType('tbody').findAllByType('tr');
      expect(rows).toHaveLength(3);
      const quotaCell = rows[0]!.findAllByType('td')[0]!;
      const healthyCell = rows[1]!.findAllByType('td')[0]!;
      const discCell = rows[2]!.findAllByType('td')[0]!;

      expect(quotaCell.props['data-outbound-quota']).toBe('exhausted');
      expect(textContent(quotaCell)).toContain('99991403');
      expect(healthyCell.props['data-outbound-quota']).toBeUndefined();
      expect(textContent(healthyCell)).toBe('connected');
      expect(discCell.props['data-outbound-quota']).toBeUndefined();
      expect(textContent(discCell)).toBe('reconnecting');
      act(() => { renderer.unmount(); });
    }

    // Recovery: removing larkMonthlyQuota clears unhealthy flag, summary alert, and rendered badge.
    const recoveredRow: LarkConnectionRow = { ...quotaRow, larkMonthlyQuota: undefined };
    expect(isLarkConnectionUnhealthy(recoveredRow)).toBe(false);
    const recoveredSummary = buildMonitoringDiagnosticSummary(
      { supported: true, larkConnections: [recoveredRow], bots: [], sessions: [] },
      null,
      { locale: 'zh', generatedAt: Date.UTC(2026, 11, 29, 5, 10, 0) },
    );
    expect(recoveredSummary).not.toContain('99991403');
    expect(recoveredSummary).not.toContain('QuotaDashBot');
  });

  it('clears active monthly quota when transport closes while preserving a replacement connection', () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const appId = 'cli_close_guard_0001';
    const unregisterOld = registerLarkConnectionHealth(appId, () => connectedWs);
    observeLarkMonthlyQuotaError(
      appId,
      new LarkApiError('quota exceeded (code: 99991403)', LARK_CODE_MONTHLY_QUOTA_EXCEEDED),
      { op: 'sendMessage' },
    );
    expect(getLarkMonthlyQuotaHealth(appId)?.status).toBe('exhausted');

    // A replacement registers before the old transport unregisters: quota state stays intact.
    const unregisterNew = registerLarkConnectionHealth(appId, () => connectedWs);
    unregisterOld();
    expect(getLarkMonthlyQuotaHealth(appId)?.status).toBe('exhausted');

    // Explicit clear removes the exhausted state and notifies observers once.
    const onClear = vi.fn();
    const off = onLarkMonthlyQuotaChange(appId, onClear);
    expect(clearLarkMonthlyQuotaHealth(appId)).toBe(true);
    expect(clearLarkMonthlyQuotaHealth(appId)).toBe(false);
    expect(onClear).toHaveBeenCalledOnce();
    expect(getLarkMonthlyQuotaHealth(appId)).toBeUndefined();
    off();
    unregisterNew();
  });

  it('surfaces monthly quota in real botmux status and status --json, isolates sibling bots, suppresses on disconnect, and clears on recovery', async () => {
    const cliPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.ts');
    const home = makeTempDir('botmux-quota-cli-home-');
    const configDir = join(home, '.botmux');
    const dataDir = join(configDir, 'data');
    const registryDir = join(dataDir, 'dashboard-daemons');
    mkdirSync(registryDir, { recursive: true });

    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        !key.startsWith('BOTMUX_') && !['BOTMUX', 'BOTS_CONFIG', 'SESSION_DATA_DIR', 'LARK_APP_ID', 'LARK_APP_SECRET'].includes(key),
      ),
    );
    const env: NodeJS.ProcessEnv = {
      ...inherited,
      HOME: home,
      USERPROFILE: home,
      SESSION_DATA_DIR: dataDir,
      BOTS_CONFIG: join(configDir, 'bots.json'),
    };
    const runCli = (args: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawnTsScript(cliPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout!.setEncoding('utf8');
      child.stderr!.setEncoding('utf8');
      child.stdout!.on('data', (chunk: string) => { stdout += chunk; });
      child.stderr!.on('data', (chunk: string) => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', (status) => resolve({ status, stdout, stderr }));
    });

    const { command, args: evalArgs } = tsEvalArgs('setInterval(() => {}, 10000)');
    const children: ReturnType<typeof spawn>[] = [];
    const spawnSleeper = (tag: string) => {
      const child = spawn(command, [...evalArgs, tag], { stdio: 'ignore' });
      children.push(child);
      return child;
    };
    const identity = (pid: number) => ({
      processStart: fleetProcessIdentityRuntime.readIdentity(pid),
      pidNamespace: fleetProcessIdentityRuntime.readPidNamespace(pid),
    });

    try {
      const sup = spawnSleeper('__supervisor');
      const quotaProc = spawnSleeper('__daemon');
      const healthyProc = spawnSleeper('__daemon');
      const discProc = spawnSleeper('__daemon');
      await new Promise((r) => setTimeout(r, 150));

      writeFileSync(join(configDir, 'fleet-state.json'), JSON.stringify({
        supervisorPid: sup.pid,
        supervisorStartedAt: '2026-12-29T04:00:00.000Z',
        supervisorProcessStart: fleetProcessIdentityRuntime.readIdentity(sup.pid!),
        supervisorPidNamespace: fleetProcessIdentityRuntime.readPidNamespace(sup.pid!),
        supervisorCommand: fleetProcessIdentityRuntime.readCommandLine(sup.pid!),
        procs: [
          {
            name: 'botmux-quota',
            appId: 'cli_quota_live',
            entry: 'daemon',
            pid: quotaProc.pid,
            status: 'online',
            restarts: 0,
            lastExitCode: null,
            startedAt: '2026-12-29T04:00:01.000Z',
            ...identity(quotaProc.pid!),
          },
          {
            name: 'botmux-healthy',
            appId: 'cli_healthy_live',
            entry: 'daemon',
            pid: healthyProc.pid,
            status: 'online',
            restarts: 0,
            lastExitCode: null,
            startedAt: '2026-12-29T04:00:02.000Z',
            ...identity(healthyProc.pid!),
          },
          {
            name: 'botmux-reconnecting',
            appId: 'cli_disc_live',
            entry: 'daemon',
            pid: discProc.pid,
            status: 'online',
            restarts: 0,
            lastExitCode: null,
            startedAt: '2026-12-29T04:00:03.000Z',
            ...identity(discProc.pid!),
          },
        ],
      }));

      const now = Date.now();
      const quotaDescPath = join(registryDir, 'cli_quota_live.json');
      writeFileSync(quotaDescPath, JSON.stringify({
        larkAppId: 'cli_quota_live',
        ipcPort: 19901,
        pid: quotaProc.pid,
        botmuxVersion: '3.99.0-test',
        lastHeartbeat: now,
        larkConnection: connectedWs,
        larkMonthlyQuota: quotaState,
      }));
      writeFileSync(join(registryDir, 'cli_healthy_live.json'), JSON.stringify({
        larkAppId: 'cli_healthy_live',
        ipcPort: 19902,
        pid: healthyProc.pid,
        botmuxVersion: '3.99.0-test',
        lastHeartbeat: now,
        larkConnection: connectedWs,
      }));
      writeFileSync(join(registryDir, 'cli_disc_live.json'), JSON.stringify({
        larkAppId: 'cli_disc_live',
        ipcPort: 19903,
        pid: discProc.pid,
        botmuxVersion: '3.99.0-test',
        lastHeartbeat: now,
        larkConnection: { ...connectedWs, state: 'reconnecting', attempts: 3 },
        larkMonthlyQuota: quotaState,
      }));

      const tableRes = await runCli(['status']);
      expect(tableRes.status, tableRes.stderr).toBe(0);
      expect(tableRes.stdout).toContain('monthly-quota-exceeded code=99991403');
      expect(tableRes.stdout).toContain('botmux-quota (cli_quota_live)');
      expect(tableRes.stdout).not.toContain('botmux-healthy (cli_healthy_live)');
      expect(tableRes.stdout).not.toContain('botmux-reconnecting (cli_disc_live)');

      const jsonRes = await runCli(['status', '--json']);
      expect(jsonRes.status, jsonRes.stderr).toBe(0);
      const parsed = JSON.parse(jsonRes.stdout);
      const quotaMember = parsed.daemons.find((d: any) => d.appId === 'cli_quota_live');
      const healthyMember = parsed.daemons.find((d: any) => d.appId === 'cli_healthy_live');
      const discMember = parsed.daemons.find((d: any) => d.appId === 'cli_disc_live');
      expect(quotaMember.larkMonthlyQuota).toEqual(quotaState);
      expect(quotaMember.larkWs).toContain('monthly-quota-exceeded code=99991403');
      expect(healthyMember.larkMonthlyQuota).toBeUndefined();
      expect(healthyMember.larkWs).not.toContain('99991403');
      expect(discMember.larkMonthlyQuota).toBeUndefined();
      expect(discMember.larkWs).toContain('reconnecting');
      expect(discMember.larkWs).not.toContain('99991403');

      // Recovery: descriptor drops larkMonthlyQuota -> both table and JSON clear stale hints.
      writeFileSync(quotaDescPath, JSON.stringify({
        larkAppId: 'cli_quota_live',
        ipcPort: 19901,
        pid: quotaProc.pid,
        botmuxVersion: '3.99.0-test',
        lastHeartbeat: Date.now(),
        larkConnection: connectedWs,
      }));
      const recoveredTable = await runCli(['status']);
      expect(recoveredTable.status, recoveredTable.stderr).toBe(0);
      expect(recoveredTable.stdout).not.toContain('99991403');
      const recoveredJson = await runCli(['status', '--json']);
      expect(recoveredJson.status, recoveredJson.stderr).toBe(0);
      const recoveredMember = JSON.parse(recoveredJson.stdout).daemons.find((d: any) => d.appId === 'cli_quota_live');
      expect(recoveredMember.larkMonthlyQuota).toBeUndefined();
      expect(recoveredMember.larkWs).not.toContain('99991403');
    } finally {
      for (const child of children) child.kill('SIGKILL');
    }
  }, 30_000);
});
