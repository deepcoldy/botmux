import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';
import type { BotConfig } from '../src/bot-registry.js';
import { ControlCsrfTokens } from '../src/dashboard/control-csrf.js';
import { handleNativeOwnerSendDashboardRoutes } from '../src/dashboard/native-owner-send-api.js';
import { NativeOwnerSendProbeCoordinator, type NativeOwnerSendProbeDeps } from '../src/core/native-owner-send-probe.js';
import { NativeOwnerSendService, NativeOwnerSendError } from '../src/core/native-owner-send.js';
import { NATIVE_OWNER_SEND_SCOPE } from '../src/core/native-owner-send-policy.js';
import { ownerPlatformMessageUuid } from '../src/core/owner-platform-send.js';
import type { Session } from '../src/types.js';

// 非文本断言：生产 CSS 供真实浏览器渲染，只验证可见性、交互与布局。
const baseCss = readFileSync(new URL('../src/dashboard/web/style.css', import.meta.url), 'utf8');
const historyCss = readFileSync(new URL('../src/dashboard/web/session-history/session-history.css', import.meta.url), 'utf8');

interface SentFeishuCall {
  target: unknown;
  text: string;
  mentions?: unknown;
  clientRequestId?: string;
  providerUuid?: string;
}

let tempDir: string;
let botsJsonPath: string;
let server: Server;
let browser: Browser;
let origin: string;
const sentCalls: SentFeishuCall[] = [];
let failNextSendAsUncertain = false;
let failNextPreviewAsCrossAppPlatform = false;
let restartOwnerSendService!: () => void;

function readBots(): BotConfig[] {
  return JSON.parse(readFileSync(botsJsonPath, 'utf8')) as BotConfig[];
}

function writeBots(bots: BotConfig[]): void {
  writeFileSync(botsJsonPath, JSON.stringify(bots, null, 2), 'utf8');
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

function sendJsonRes(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.byteLength),
  });
  res.end(payload);
}

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'botmux-nos-e2e-'));
  botsJsonPath = join(tempDir, 'bots.json');
  writeBots([
    {
      larkAppId: 'cli_demo_primary',
      larkAppSecret: 'sec_demo_primary',
      name: '研发助手',
      brand: 'feishu',
      allowedUsers: ['ou_demo_owner'],
      ownerOpenId: 'ou_demo_owner',
    },
    {
      larkAppId: 'cli_demo_unauth',
      larkAppSecret: 'sec_demo_unauth',
      name: '值班助手（未授权）',
      brand: 'feishu',
      allowedUsers: ['ou_demo_owner'],
      ownerOpenId: 'ou_demo_owner',
    },
    {
      larkAppId: 'cli_demo_needs_auth',
      larkAppSecret: 'sec_demo_needs_auth',
      name: '待授权助手',
      brand: 'feishu',
      allowedUsers: ['ou_demo_owner'],
      ownerOpenId: 'ou_demo_owner',
    },
  ]);

  const bundle = await build({
    entryPoints: ['test/fixtures/native-owner-send-browser.tsx'],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    logLevel: 'silent',
  });

  const csrfTokens = new ControlCsrfTokens();
  const csrf = csrfTokens.mint('host-admin-e2e');

  const probeDeps: NativeOwnerSendProbeDeps = {
    fetchApplicationInfo: async (bot) => {
      if (bot.larkAppId === 'cli_demo_unauth') {
        return {
          ok: true,
          payload: { code: 0, data: { app: { scopes: [{ scope: 'im:message', token_types: ['tenant'] }] } } },
        };
      }
      return {
        ok: true,
        payload: {
          code: 0,
          data: { app: { scopes: [{ scope: NATIVE_OWNER_SEND_SCOPE, token_types: ['user'] }] } },
        },
      };
    },
    fetchApplicationScopes: async () => ({ ok: false }),
    lookupAppVersionReview: async () => ({ status: 'none' }),
    inspectTokenMetadata: (appId) => {
      if (appId === 'cli_demo_unauth' || appId === 'cli_demo_needs_auth') {
        return {
          exists: false,
          accessValid: false,
          refreshValid: false,
          hasScopeMetadata: false,
          missingRequiredScopes: [NATIVE_OWNER_SEND_SCOPE],
          explicitlyRequestedOnDemand: false,
        };
      }
      return {
        exists: true,
        accessValid: true,
        refreshValid: true,
        hasScopeMetadata: true,
        missingRequiredScopes: [],
        explicitlyRequestedOnDemand: true,
        userName: '林工',
      };
    },
    resolveToken: async (appId) => (appId === 'cli_demo_primary'
      ? { accessToken: 'u-demo-live-token', scopes: [NATIVE_OWNER_SEND_SCOPE] }
      : null),
    fetchUserInfo: async () => ({
      status: 200,
      json: { code: 0, data: { open_id: 'ou_demo_owner', name: '林工', tenant_key: 'demo_tenant' } },
    }),
    readBinding: () => null,
    probePlatform: async () => ({
      larkConfigured: false,
      larkUserScopesStatus: 'unknown',
      sendAsUserSupported: false,
      userAuthorizedSendAsUser: false,
    }),
  };

  const probeCoordinator = new NativeOwnerSendProbeCoordinator(probeDeps, 30_000);

  const demoSession: Session = {
    sessionId: 'sess_demo_1',
    chatId: 'oc_demo_group',
    chatType: 'group',
    rootMessageId: 'om_origin_root_100',
    larkAppId: 'cli_demo_primary',
    status: 'active',
  } as Session;

  const buildOwnerSendService = () => new NativeOwnerSendService({
    ledgerDataDir: tempDir,
    readBot: () => readBots().find(b => b.larkAppId === 'cli_demo_primary'),
    readBotName: () => '研发助手',
    readBotOpenId: () => 'ou_demo_sender_bot',
    readOwner: () => ({ state: 'resolved', openId: 'ou_demo_owner', unionId: 'on_demo_owner', name: '林工' }),
    findSession: id => (id === demoSession.sessionId ? demoSession : undefined),
    isSessionGroup: () => false,
    resolveChatMode: async () => 'group',
    resolveChatName: async () => '研发排障群',
    fetchChatBotRosterPage: async () => ({
      ok: true,
      page: {
        items: [
          { botId: 'ou_demo_sender_bot', botName: '研发助手' },
          { botId: 'ou_bot_reviewer', botName: '评审助手' },
          { botId: 'ou_bot_dup_a', botName: '同名助手' },
          { botId: 'ou_bot_dup_b', botName: '同名助手' },
        ],
        hasMore: false,
      },
    }),
    probeCoordinator,
    probeDeps,
    readUserTokenEpoch: () => 1,
    sendPrivateBot: async (input) => {
      sentCalls.push({
        target: input.target,
        text: input.text,
        mentions: input.mentions,
        clientRequestId: input.clientRequestId,
        providerUuid: input.clientRequestId ? ownerPlatformMessageUuid(input.clientRequestId) : undefined,
      });
      if (failNextSendAsUncertain) {
        failNextSendAsUncertain = false;
        return {
          ok: false,
          code: 'lark_send_network',
          providerAttempted: true,
        };
      }
      return {
        ok: true,
        messageId: `om_feishu_sent_${sentCalls.length}`,
        providerAttempted: true,
      };
    },
    noteOwnerMessageAliases: () => {},
    listLocalDaemons: async () => [
      { botAppId: 'cli_bot_reviewer', ipcPort: 49990, botName: '评审助手' },
      { botAppId: 'cli_bot_dup_a', ipcPort: 49991, botName: '同名助手' },
    ],
    readDaemonOwner: () => ({ openId: 'ou_demo_owner_reviewer', unionId: 'on_demo_owner' }),
    queryDaemonAck: async (_daemon, messageId) => ({
      found: true,
      record: {
        messageId,
        status: 'consumed',
        stage: 'thread_reply',
        updatedAt: Date.now(),
      },
    }),
    ackSleep: async () => {},
  });
  let ownerSendService = buildOwnerSendService();
  restartOwnerSendService = () => {
    ownerSendService = buildOwnerSendService();
  };

  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/fixture.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(bundle.outputFiles[0].text);
      return;
    }
    if (url.pathname === '/api/fixture/bots') {
      const bots = readBots().map(b => ({
        larkAppId: b.larkAppId,
        botName: b.name,
        brand: b.brand,
        nativeOwnerSendEnabled: b.nativeOwnerSendEnabled ?? null,
      }));
      sendJsonRes(res, 200, { bots });
      return;
    }
    const handled = await handleNativeOwnerSendDashboardRoutes(req, res, url, {
      identity: { kind: 'legacy-dashboard', canManageHost: true, authSessionId: 'host-admin-e2e' } as any,
      csrfTokens,
      loadBot: appId => readBots().find(b => b.larkAppId === appId),
      readGlobalConfig: () => ({}),
      hasOnlineDaemon: appId => appId === 'cli_demo_primary' || appId === 'cli_demo_needs_auth',
      ownerOfSession: id => (id === 'sess_demo_1' ? 'cli_demo_primary' : undefined),
      probeCoordinator,
      probeDeps,
      persistOfflineToggle: async (appId, enabled) => {
        const bots = readBots();
        const target = bots.find(b => b.larkAppId === appId);
        if (!target) return { ok: false, reason: 'bot_not_found' };
        target.nativeOwnerSendEnabled = enabled;
        writeBots(bots);
        return { ok: true, nativeOwnerSendEnabled: enabled };
      },
      proxyToDaemon: async (larkAppId, daemonPath, init) => {
        const dUrl = new URL(daemonPath, 'http://127.0.0.1');
        const method = (init.method ?? 'GET').toUpperCase();
        const parsedBody = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : {};
        try {
          if (method === 'GET' && dUrl.pathname === '/api/bot-native-owner-send/status') {
            const bot = readBots().find(b => b.larkAppId === larkAppId)!;
            const probe = await probeCoordinator.probe({
              bot,
              owner: { state: 'resolved', openId: 'ou_demo_owner', name: '林工' },
              refresh: dUrl.searchParams.get('refresh') === '1',
            });
            return new Response(JSON.stringify({ ok: true, probe }), { status: 200 });
          }
          if (method === 'PUT' && dUrl.pathname === '/api/bot-native-owner-send') {
            const bots = readBots();
            const target = bots.find(b => b.larkAppId === larkAppId)!;
            target.nativeOwnerSendEnabled = parsedBody.enabled;
            writeBots(bots);
            probeCoordinator.invalidate(larkAppId);
            return new Response(JSON.stringify({ ok: true, nativeOwnerSendEnabled: target.nativeOwnerSendEnabled }), { status: 200 });
          }
          if (method === 'POST' && dUrl.pathname === '/api/bot-native-owner-send/authorize') {
            return new Response(JSON.stringify({
              ok: true,
              authUrl: `https://open.feishu.cn/mock-auth/${larkAppId}?scope=${encodeURIComponent(NATIVE_OWNER_SEND_SCOPE)}`,
              expiresAt: Date.now() + 300_000,
              requestedScopes: [NATIVE_OWNER_SEND_SCOPE],
            }), { status: 200 });
          }
          if (method === 'GET' && dUrl.pathname === '/api/sessions/sess_demo_1/native-owner-send/context') {
            const context = await ownerSendService.getSessionContext('sess_demo_1', {
              forceRefresh: dUrl.searchParams.get('refresh') === '1',
            });
            return new Response(JSON.stringify({ ok: true, context }), { status: 200 });
          }
          if (method === 'POST' && dUrl.pathname === '/api/sessions/sess_demo_1/native-owner-send/preview') {
            if (failNextPreviewAsCrossAppPlatform) {
              failNextPreviewAsCrossAppPlatform = false;
              return new Response(JSON.stringify({
                ok: false,
                error: 'platform_cross_app_bot_dispatch_unsupported',
                providerAttempted: false,
              }), { status: 409 });
            }
            const preview = await ownerSendService.createPreview('sess_demo_1', parsedBody);
            return new Response(JSON.stringify({ ok: true, preview }), { status: 200 });
          }
          if (method === 'POST' && dUrl.pathname === '/api/sessions/sess_demo_1/native-owner-send/confirm') {
            const result = await ownerSendService.confirmSend('sess_demo_1', parsedBody);
            return new Response(JSON.stringify({ ok: true, ...result }), { status: 200 });
          }
          if (method === 'GET' && dUrl.pathname === '/api/sessions/sess_demo_1/native-owner-send/ack') {
            const ack = await ownerSendService.queryMessageAck('sess_demo_1', dUrl.searchParams.get('messageId') ?? '');
            return new Response(JSON.stringify({ ok: true, ack }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: false, error: 'not_found' }), { status: 404 });
        } catch (error) {
          if (error instanceof NativeOwnerSendError) {
            return new Response(JSON.stringify({ ok: false, error: error.code, ...error.details }), { status: error.status });
          }
          return new Response(JSON.stringify({ ok: false, error: String(error) }), { status: 500 });
        }
      },
      readJsonBody,
    });
    if (handled) return;

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="zh" data-theme="light"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="botmux-csrf" content="${csrf}"><style>${baseCss}\n${historyCss}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  browser = await chromium.launch({
    headless: true,
    ...(!existsSync(chromium.executablePath()) && existsSync(chrome) ? { executablePath: chrome } : {}),
  });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe('Native Feishu send_as_user Dashboard UI end-to-end (isolated Chromium)', () => {
  it('verifies Bot Defaults probe & toggle reload persistence, plugin-free Session History draft/preview/cancel/dispatch+ACK, and disabled copy-draft fallback', async () => {
    const page = await browser.newPage({ viewport: { width: 1120, height: 900 } });
    const pageErrors: string[] = [];
    page.on('pageerror', err => pageErrors.push(err.message));

    const screenshotDir = process.env.BOTMUX_NOS_SCREENSHOT_DIR;
    if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
    const snap = async (filename: string, selector: string) => {
      if (!screenshotDir) return;
      await page.locator(selector).screenshot({ path: join(screenshotDir, filename) });
    };

    try {
      await page.goto(origin);

      // 1. Default state: authorized at Feishu, switch unset -> checkbox OFF, overall = switch_not_enabled (never auto-enabled!)
      const section = page.locator('[data-native-owner-send-bot="cli_demo_primary"]');
      await section.waitFor({ state: 'visible' });
      await page.waitForSelector('[data-native-owner-send-bot="cli_demo_primary"][data-native-owner-send-overall="switch_not_enabled"]');
      const toggle = page.locator('[data-input="nativeOwnerSendEnabled"]');
      expect(await toggle.isChecked()).toBe(false);

      // Switch to unauthorized Bot B -> verifies per-Bot probe isolation without stale pollution.
      await page.locator('[data-select-bot="cli_demo_unauth"]').click();
      await page.waitForSelector('[data-native-owner-send-bot="cli_demo_unauth"][data-native-owner-send-overall="app_unsupported"]');
      expect(await page.locator('[data-action="native-owner-send-authorize"]').count()).toBe(0);

      // Switch back to Bot A and toggle ON -> persists to bots.json and survives full reload.
      await page.locator('[data-select-bot="cli_demo_primary"]').click();
      await page.waitForSelector('[data-native-owner-send-bot="cli_demo_primary"][data-native-owner-send-overall="switch_not_enabled"]');
      await toggle.click();
      await page.waitForSelector('[data-native-owner-send-bot="cli_demo_primary"][data-native-owner-send-overall="ready"]');
      expect(await toggle.isChecked()).toBe(true);

      await page.reload();
      await page.waitForSelector('[data-native-owner-send-bot="cli_demo_primary"][data-native-owner-send-overall="ready"]');
      expect(await toggle.isChecked()).toBe(true);
      await snap('01-bot-defaults-ready.png', '[data-testid="bot-defaults-tile"]');

      // 2. Open Session History (zero imUserBridge plugin) -> click "用作草稿" on AI final reply.
      await page.locator('[data-tab="session-history"]').click();
      const useDraftBtn = page.locator('[data-action="use-as-owner-draft"][data-source-message-id="om_ai_reply_200"]');
      await useDraftBtn.waitFor({ state: 'visible' });
      await useDraftBtn.click();

      const panel = page.locator('[data-testid="native-owner-send-panel"]');
      await panel.waitFor({ state: 'visible' });
      const textarea = panel.locator('[data-input="nos-draft-text"]');
      const initialDraft = await textarea.inputValue();
      expect(initialDraft).toContain('排查结论');
      expect(initialDraft).not.toContain('INTERNAL_THOUGHT_SHOULD_NEVER_BE_COPIED');
      expect(initialDraft).not.toContain('1,820 tokens');
      expect(initialDraft).not.toContain('已选择');
      expect(initialDraft).not.toContain('继续或停止');

      // Preview origin-topic reply -> zero outbound sends; then cancel -> still zero sends!
      await panel.locator('[data-action="nos-preview-send"]').click();
      await panel.locator('[data-testid="native-owner-send-preview"]').waitFor({ state: 'visible' });
      expect(sentCalls).toHaveLength(0);
      await snap('02-session-history-preview-topic.png', '[data-testid="session-history-shell"]');

      await panel.locator('[data-action="nos-cancel-preview"]').click();
      await panel.waitFor({ state: 'detached' });
      expect(sentCalls).toHaveLength(0);

      // Re-open draft, choose "派单给群内目标 Bot", edit text, preview, and confirm -> 1 Feishu POST + same-machine ACK!
      await useDraftBtn.click();
      await panel.waitFor({ state: 'visible' });
      await panel.locator('input[type="radio"][value="dispatch_group_bot"]').check();
      const targetBotSelect = panel.locator('[data-input="nos-target-bot"]');
      const optionTexts = await targetBotSelect.locator('option').allTextContents();
      // Same-name bots MUST be distinguishable in selector by targetBotId!
      expect(optionTexts.some(t => t.includes('同名助手') && t.includes('ou_bot_dup_a'))).toBe(true);
      expect(optionTexts.some(t => t.includes('同名助手') && t.includes('ou_bot_dup_b'))).toBe(true);
      await targetBotSelect.selectOption('ou_bot_reviewer');
      await textarea.fill('请评审助手复核退避改造与单测结果，确认无误后推进合并。');
      await panel.locator('[data-action="nos-preview-send"]').click();
      const previewCard = panel.locator('[data-testid="native-owner-send-preview"]');
      await previewCard.waitFor({ state: 'visible' });
      const mentionText = await previewCard.locator('[data-nos-preview-mention]').textContent();
      expect(mentionText).toContain('@评审助手');
      expect(mentionText).toContain('ou_bot_reviewer');
      expect(sentCalls).toHaveLength(0);

      await panel.locator('[data-action="nos-confirm-send"]').click();
      const resultCard = panel.locator('[data-testid="native-owner-send-result"]');
      await resultCard.waitFor({ state: 'visible' });
      expect(sentCalls).toHaveLength(1);
      expect(sentCalls[0]?.mentions).toEqual([{ openId: 'ou_bot_reviewer', name: '评审助手' }]);
      expect(await resultCard.locator('[data-nos-ack-status="consumed"]').isVisible()).toBe(true);
      await snap('03-session-history-dispatch-ack.png', '[data-testid="session-history-shell"]');

      // 2a-bis. Selecting same-name Bot ou_bot_dup_b displays exact targetBotId in preview and NEVER borrows cli_bot_dup_a's ACK!
      await targetBotSelect.selectOption('ou_bot_dup_b');
      await textarea.fill('定向派单给同名助手 B 验证真实身份区分与未确认回执。');
      await panel.locator('[data-action="nos-preview-send"]').click();
      await previewCard.waitFor({ state: 'visible' });
      const dupMentionText = await previewCard.locator('[data-nos-preview-mention]').textContent();
      expect(dupMentionText).toContain('@同名助手');
      expect(dupMentionText).toContain('ou_bot_dup_b');
      await panel.locator('[data-action="nos-confirm-send"]').click();
      await resultCard.waitFor({ state: 'visible' });
      expect(sentCalls).toHaveLength(2);
      expect(sentCalls[1]?.mentions).toEqual([{ openId: 'ou_bot_dup_b', name: '同名助手' }]);
      expect(await resultCard.locator('[data-nos-ack-status="unconfirmed_timeout"]').isVisible()).toBe(true);

      // 2b. Uncertain network receipt -> simulated daemon restart -> original preview retry reuses exact same Feishu uuid!
      await textarea.fill('验证不确定回执后重启守护进程并沿用原请求键重试。');
      await panel.locator('input[type="radio"][value="reply_origin_topic"]').check();
      await panel.locator('[data-action="nos-preview-send"]').click();
      await previewCard.waitFor({ state: 'visible' });
      failNextSendAsUncertain = true;
      await panel.locator('[data-action="nos-confirm-send"]').click();
      const retryBtn = panel.locator('[data-action="nos-retry-same-request"]');
      await retryBtn.waitFor({ state: 'visible' });
      expect(sentCalls).toHaveLength(3);
      const uncertainUuid = sentCalls[2]?.providerUuid;
      expect(uncertainUuid).toMatch(/^bm1_[a-f0-9]{46}$/);

      // Wipe in-memory service state (simulating daemon restart sharing tempDir ledger).
      restartOwnerSendService();
      await retryBtn.click();
      await resultCard.waitFor({ state: 'visible' });
      expect(sentCalls).toHaveLength(4);
      expect(sentCalls[3]?.clientRequestId).toBe(sentCalls[2]?.clientRequestId);
      expect(sentCalls[3]?.providerUuid).toBe(uncertainUuid);

      // 2c. Cross-app platform @Bot dispatch blocked -> renders clear guidance + Bot Settings link, 0 POSTs, draft stays editable/copyable!
      await panel.locator('input[type="radio"][value="dispatch_group_bot"]').check();
      await textarea.fill('跨应用平台派单必须阻断并引导私有 Bot 直连。');
      failNextPreviewAsCrossAppPlatform = true;
      await panel.locator('[data-action="nos-preview-send"]').click();
      const crossAppBanner = panel.locator('[data-nos-error-code="platform_cross_app_bot_dispatch_unsupported"]');
      await crossAppBanner.waitFor({ state: 'visible' });
      expect(await crossAppBanner.textContent()).toContain('不同飞书应用');
      expect(await crossAppBanner.locator('[data-action="nos-open-settings-from-error"]').isVisible()).toBe(true);
      expect(await panel.locator('[data-action="nos-copy-draft"]').isEnabled()).toBe(true);
      expect(sentCalls).toHaveLength(4);

      // 2d. Localized card draft extraction in English UI matches rendered card, filters button labels, preserves edited draft across locale switch, and updates only on explicit re-click!
      await page.locator('[data-set-locale="en"]').click();
      const bilingualRow = page.locator('[data-message-id="om_ai_bilingual_300"]');
      await bilingualRow.waitFor({ state: 'visible' });
      expect(await bilingualRow.textContent()).toContain('English bilingual diagnosis: gateway connection pool is healthy.');
      expect(await bilingualRow.textContent()).toContain('Open terminal');
      expect(await bilingualRow.textContent()).not.toContain('中文双语排查结论');

      const bilingualUseDraftBtn = page.locator('[data-action="use-as-owner-draft"][data-source-message-id="om_ai_bilingual_300"]');
      await bilingualUseDraftBtn.click();
      await expect.poll(() => textarea.inputValue()).toBe('English bilingual diagnosis: gateway connection pool is healthy.');

      // Default-only localized card in English UI falls back identically to default text.
      const defaultOnlyUseDraftBtn = page.locator('[data-action="use-as-owner-draft"][data-source-message-id="om_ai_default_only_301"]');
      await defaultOnlyUseDraftBtn.click();
      await expect.poll(() => textarea.inputValue()).toBe('仅默认正文：语言回退一致验证。');

      // Re-select bilingual card in English, edit the draft, switch locale en -> zh WITHOUT clicking "Use as draft" -> edited draft MUST NOT be overwritten!
      await bilingualUseDraftBtn.click();
      await expect.poll(() => textarea.inputValue()).toBe('English bilingual diagnosis: gateway connection pool is healthy.');
      await textarea.fill('Owner customized English draft before locale toggle');
      await page.locator('[data-set-locale="zh"]').click();
      await expect.poll(() => bilingualRow.textContent()).toContain('中文双语排查结论：网关连接池已恢复正常。');
      expect(await textarea.inputValue()).toBe('Owner customized English draft before locale toggle');

      // Explicitly clicking "用作草稿" after switching to zh reloads Chinese visible card text (excluding button label)!
      await bilingualUseDraftBtn.click();
      await expect.poll(() => textarea.inputValue()).toBe('中文双语排查结论：网关连接池已恢复正常。');
      expect(sentCalls).toHaveLength(4);

      // 3. Toggle switch OFF -> reload confirms persisted OFF -> Session History preserves editable & copyable draft fallback with zero sends!
      await page.locator('[data-tab="bot-settings"]').click();
      await page.waitForSelector('[data-native-owner-send-bot="cli_demo_primary"][data-native-owner-send-overall="ready"]');
      await toggle.click();
      await page.waitForSelector('[data-native-owner-send-bot="cli_demo_primary"][data-native-owner-send-overall="disabled_by_switch"]');
      await page.reload();
      await page.waitForSelector('[data-native-owner-send-bot="cli_demo_primary"][data-native-owner-send-overall="disabled_by_switch"]');
      expect(await toggle.isChecked()).toBe(false);

      await page.locator('[data-tab="session-history"]').click();
      await useDraftBtn.click();
      await panel.waitFor({ state: 'visible' });
      await panel.locator('[data-nos-capability-notice]').waitFor({ state: 'visible' });
      expect(await panel.locator('[data-action="nos-preview-send"]').isDisabled()).toBe(true);
      expect(await panel.locator('[data-action="nos-copy-draft"]').isEnabled()).toBe(true);
      await textarea.fill('开关关闭时仍可自由编辑并复制草稿手动发送。');
      expect(sentCalls).toHaveLength(4);
      await snap('04-session-history-disabled-fallback.png', '[data-testid="session-history-shell"]');

      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it('invalidates in-flight preview when editing draft text and prevents A->B->A toggle/authorize races in real Chromium', async () => {
    const page = await browser.newPage({ viewport: { width: 1120, height: 900 } });
    const pageErrors: string[] = [];
    page.on('pageerror', err => pageErrors.push(err.message));

    try {
      // Ensure cli_demo_primary is enabled before testing preview invalidation.
      const bots = readBots();
      const primary = bots.find(b => b.larkAppId === 'cli_demo_primary')!;
      primary.nativeOwnerSendEnabled = true;
      writeBots(bots);
      await page.addInitScript(() => {
        (window as any).__openedAuthUrls = [];
        window.open = ((url?: string | URL) => {
          (window as any).__openedAuthUrls.push(String(url ?? ''));
          return null;
        }) as typeof window.open;
      });

      await page.goto(origin);
      await page.waitForSelector('[data-native-owner-send-bot="cli_demo_primary"][data-native-owner-send-overall="ready"]');

      // --- Review #3 in Chromium: edit draft while preview POST is delayed -> stale preview MUST NOT mount ---
      await page.locator('[data-tab="session-history"]').click();
      const useDraftBtn = page.locator('[data-action="use-as-owner-draft"][data-source-message-id="om_ai_reply_200"]');
      await useDraftBtn.waitFor({ state: 'visible' });
      await useDraftBtn.click();
      const panel = page.locator('[data-testid="native-owner-send-panel"]');
      await panel.waitFor({ state: 'visible' });
      const textarea = panel.locator('[data-input="nos-draft-text"]');
      await textarea.fill('OLD_TEXT_A');

      let releaseStalePreview!: () => void;
      const stalePreviewHit = new Promise<void>(resolve => {
        let count = 0;
        void page.route('**/api/sessions/sess_demo_1/native-owner-send/preview', async route => {
          count += 1;
          if (count === 1) {
            resolve();
            await new Promise<void>(res => { releaseStalePreview = res; });
          }
          await route.continue().catch(() => {});
        });
      });

      await panel.locator('[data-action="nos-preview-send"]').click();
      await stalePreviewHit;
      // Edit textarea while preview #1 is still in flight!
      await textarea.fill('NEWER_EDITOR_TEXT_B');
      releaseStalePreview();
      await page.waitForTimeout(150);
      expect(await panel.locator('[data-testid="native-owner-send-preview"]').count()).toBe(0);

      // Fresh preview for NEWER_EDITOR_TEXT_B works cleanly and displays NEWER_EDITOR_TEXT_B!
      await panel.locator('[data-action="nos-preview-send"]').click();
      const previewCard = panel.locator('[data-testid="native-owner-send-preview"]');
      await previewCard.waitFor({ state: 'visible' });
      expect(await previewCard.locator('[data-nos-preview-body]').textContent()).toBe('NEWER_EDITOR_TEXT_B');
      await page.unroute('**/api/sessions/sess_demo_1/native-owner-send/preview');

      // --- Review #4 in Chromium: toggle save A->B->A + OAuth authorize A->B->A ---
      await page.locator('[data-tab="bot-settings"]').click();
      await page.waitForSelector('[data-native-owner-send-bot="cli_demo_primary"][data-native-owner-send-overall="ready"]');
      const toggle = page.locator('[data-input="nativeOwnerSendEnabled"]');

      let releaseSave1!: () => void;
      let releaseSave2!: () => void;
      let saveReqCount = 0;
      let markSave1Hit!: () => void;
      let markSave2Hit!: () => void;
      const save1Hit = new Promise<void>(r => { markSave1Hit = r; });
      const save2Hit = new Promise<void>(r => { markSave2Hit = r; });
      await page.route('**/api/bots/cli_demo_primary/native-owner-send', async route => {
        if (route.request().method() !== 'PUT') return route.continue();
        saveReqCount += 1;
        if (saveReqCount === 1) {
          markSave1Hit();
          await new Promise<void>(r => { releaseSave1 = r; });
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, nativeOwnerSendEnabled: false }) }).catch(() => {});
          return;
        }
        if (saveReqCount === 2) {
          markSave2Hit();
          await new Promise<void>(r => { releaseSave2 = r; });
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, nativeOwnerSendEnabled: true }) }).catch(() => {});
          return;
        }
        await route.continue();
      });

      // Start delayed Save #1 on Bot A -> switch to Bot B -> Bot B checkbox MUST immediately be enabled!
      await toggle.click();
      await save1Hit;
      await page.locator('[data-select-bot="cli_demo_needs_auth"]').click();
      await page.waitForSelector('[data-native-owner-send-bot="cli_demo_needs_auth"][data-native-owner-send-overall="needs_authorization"]');
      expect(await toggle.isDisabled()).toBe(false);

      // Switch back B -> A -> start Save #2 on A -> release stale Save #1 -> Save #2 MUST remain disabled=true!
      await page.locator('[data-select-bot="cli_demo_primary"]').click();
      await page.waitForSelector('[data-native-owner-send-bot="cli_demo_primary"][data-native-owner-send-overall="ready"]');
      expect(await toggle.isDisabled()).toBe(false);
      await toggle.click();
      await save2Hit;
      expect(await toggle.isDisabled()).toBe(true);
      releaseSave1();
      await page.waitForTimeout(100);
      expect(await toggle.isDisabled()).toBe(true);
      releaseSave2();
      await expect.poll(() => toggle.isDisabled()).toBe(false);
      await page.unroute('**/api/bots/cli_demo_primary/native-owner-send');

      // Now test OAuth authorize A->B->A on cli_demo_needs_auth!
      await page.locator('[data-select-bot="cli_demo_needs_auth"]').click();
      await page.waitForSelector('[data-native-owner-send-bot="cli_demo_needs_auth"][data-native-owner-send-overall="needs_authorization"]');
      const authBtn = page.locator('[data-action="native-owner-send-authorize"]');
      await authBtn.waitFor({ state: 'visible' });

      let releaseAuth1!: () => void;
      let releaseAuth2!: () => void;
      let authReqCount = 0;
      let markAuth1Hit!: () => void;
      let markAuth2Hit!: () => void;
      const auth1Hit = new Promise<void>(r => { markAuth1Hit = r; });
      const auth2Hit = new Promise<void>(r => { markAuth2Hit = r; });
      await page.route('**/api/bots/cli_demo_needs_auth/native-owner-send/authorize', async route => {
        authReqCount += 1;
        if (authReqCount === 1) {
          markAuth1Hit();
          await new Promise<void>(r => { releaseAuth1 = r; });
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, authUrl: 'https://open.feishu.cn/stale-auth-1', expiresAt: Date.now() + 60_000, requestedScopes: [NATIVE_OWNER_SEND_SCOPE] }),
          }).catch(() => {});
          return;
        }
        if (authReqCount === 2) {
          markAuth2Hit();
          await new Promise<void>(r => { releaseAuth2 = r; });
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, authUrl: 'https://open.feishu.cn/fresh-auth-2', expiresAt: Date.now() + 60_000, requestedScopes: [NATIVE_OWNER_SEND_SCOPE] }),
          }).catch(() => {});
          return;
        }
        await route.continue();
      });

      await authBtn.click();
      await auth1Hit;
      // Switch away to cli_demo_primary, then back to cli_demo_needs_auth, and start Auth #2!
      await page.locator('[data-select-bot="cli_demo_primary"]').click();
      await page.waitForSelector('[data-native-owner-send-bot="cli_demo_primary"][data-native-owner-send-overall="ready"]');
      await page.locator('[data-select-bot="cli_demo_needs_auth"]').click();
      await page.waitForSelector('[data-native-owner-send-bot="cli_demo_needs_auth"][data-native-owner-send-overall="needs_authorization"]');
      expect(await authBtn.isDisabled()).toBe(false);
      await authBtn.click();
      await auth2Hit;
      expect(await authBtn.isDisabled()).toBe(true);

      // Release stale Auth #1 while Auth #2 is pending -> MUST NOT open stale URL or clear Auth #2's disabled state!
      releaseAuth1();
      await page.waitForTimeout(100);
      expect(await page.evaluate(() => (window as any).__openedAuthUrls)).toEqual([]);
      expect(await authBtn.isDisabled()).toBe(true);

      // Release Auth #2 -> opens ONLY fresh-auth-2 and re-enables button!
      releaseAuth2();
      await expect.poll(() => authBtn.isDisabled()).toBe(false);
      expect(await page.evaluate(() => (window as any).__openedAuthUrls)).toEqual(['https://open.feishu.cn/fresh-auth-2']);
      await page.unroute('**/api/bots/cli_demo_needs_auth/native-owner-send/authorize');

      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);
});
