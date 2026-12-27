import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEventSubscriptionEnsureResult } from '../src/setup/open-platform-automation.js';

const mocks = vi.hoisted(() => ({
  getBot: vi.fn(),
  ensureEvents: vi.fn<(...args: unknown[]) => Promise<AppEventSubscriptionEnsureResult>>(),
  fullSetup: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/bot-registry.js')>()),
  getBot: mocks.getBot,
}));
vi.mock('../src/setup/open-platform-automation.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/setup/open-platform-automation.js')>()),
  ensureAppEventSubscriptions: mocks.ensureEvents,
  automateOpenPlatformSetup: mocks.fullSetup,
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: mocks.info, debug: mocks.debug, warn: vi.fn(), error: vi.fn() },
}));

import { ensureBotMenuEventSubscribed } from '../src/im/lark/event-dispatcher.js';
import { BOT_MENU_EVENT, BOT_OPTIONAL_APP_EVENTS, BOT_CRITICAL_APP_EVENTS } from '../src/setup/open-platform-automation.js';

describe('private chat menu event subscription startup repair', () => {
  const appId = 'cli_bot_menu_subscription';
  const infoMessages = () => mocks.info.mock.calls.map(([message]) => String(message)).join('\n');

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getBot.mockReturnValue({ config: { larkAppId: appId, brand: 'feishu' } });
    mocks.ensureEvents.mockResolvedValue({ ok: true, missingEvents: [], eventModeReady: true, updateSubmitted: false });
    mocks.fullSetup.mockRejectedValue(new Error('full setup must never run for bot-menu event repair'));
  });

  afterEach(() => {
    expect(mocks.fullSetup).not.toHaveBeenCalled();
    expect(infoMessages()).not.toMatch(/订阅已确认|订阅已就绪|草稿已写入/);
  });

  it('registers the menu event as optional and only checks that event', async () => {
    expect(BOT_OPTIONAL_APP_EVENTS).toContain(BOT_MENU_EVENT);
    expect(BOT_CRITICAL_APP_EVENTS).not.toContain(BOT_MENU_EVENT);
    await ensureBotMenuEventSubscribed(appId);
    expect(mocks.ensureEvents).toHaveBeenCalledExactlyOnceWith(appId, [BOT_MENU_EVENT]);
    expect(infoMessages()).toContain(BOT_MENU_EVENT);
    expect(infoMessages()).toContain('本次未更新');
    expect(infoMessages()).toContain('发布生效及实际推送未验证');
  });

  it('reports a submitted update without claiming publication', async () => {
    mocks.ensureEvents.mockResolvedValue({ ok: true, missingEvents: [], eventModeReady: true, updateSubmitted: true });
    await ensureBotMenuEventSubscribed(appId);
    expect(infoMessages()).toContain('本次已提交更新');
    expect(infoMessages()).toContain('启动流程不会自动发布应用版本');
    expect(infoMessages()).toContain('发布生效及实际推送未验证');
  });

  it('logs incomplete readback and failed checks without throwing', async () => {
    mocks.ensureEvents.mockResolvedValue({ ok: true, missingEvents: [BOT_MENU_EVENT], eventModeReady: false, updateSubmitted: false });
    await ensureBotMenuEventSubscribed(appId);
    expect(infoMessages()).toContain('配置回读不完整');
    expect(infoMessages()).toContain('longConnection=false');
    expect(infoMessages()).toContain(BOT_MENU_EVENT);

    mocks.info.mockClear();
    mocks.ensureEvents.mockResolvedValue({ ok: false, reason: 'session_unavailable', message: 'no session', updateSubmitted: false });
    await ensureBotMenuEventSubscribed(appId);
    expect(infoMessages()).toContain('配置检查未完成');
  });

  it('contains unexpected helper errors and skips Lark-brand apps', async () => {
    mocks.ensureEvents.mockRejectedValue(new Error('fixture exception'));
    await expect(ensureBotMenuEventSubscribed(appId)).resolves.toBeUndefined();
    expect(mocks.debug.mock.calls.some(([message]) => String(message).includes('fixture exception'))).toBe(true);

    mocks.debug.mockClear();
    mocks.ensureEvents.mockClear();
    mocks.info.mockClear();
    mocks.getBot.mockReturnValue({ config: { larkAppId: appId, brand: 'lark' } });
    await ensureBotMenuEventSubscribed(appId);
    expect(mocks.ensureEvents).not.toHaveBeenCalled();
    expect(mocks.info).not.toHaveBeenCalled();
  });
});
