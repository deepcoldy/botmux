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

import { ensureReactionCreatedEventSubscribed } from '../src/im/lark/event-dispatcher.js';
import {
  BOT_BASELINE_APP_EVENTS,
  MESSAGE_REACTION_CREATED_EVENT,
} from '../src/setup/open-platform-automation.js';

describe('reaction created event subscription startup repair', () => {
  const appId = 'cli_reaction_subscription';
  const infoMessages = () => mocks.info.mock.calls.map(([message]) => String(message)).join('\n');

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getBot.mockReturnValue({
      config: {
        larkAppId: appId,
        brand: 'feishu',
        reactionEventTrigger: { enabled: true, emojis: ['OK'] },
      },
    });
    mocks.ensureEvents.mockResolvedValue({ ok: true, missingEvents: [], eventModeReady: true, updateSubmitted: false });
    mocks.fullSetup.mockRejectedValue(new Error('full setup must never run for reaction event repair'));
  });

  afterEach(() => {
    expect(mocks.fullSetup).not.toHaveBeenCalled();
  });

  it('skips bots that have not enabled reactionEventTrigger', async () => {
    mocks.getBot.mockReturnValue({ config: { larkAppId: appId, brand: 'feishu' } });
    await ensureReactionCreatedEventSubscribed(appId);
    expect(mocks.ensureEvents).not.toHaveBeenCalled();
    expect(mocks.info).not.toHaveBeenCalled();
  });

  it('checks im.message.reaction.created_v1 when enabled on Feishu bots', async () => {
    expect(BOT_BASELINE_APP_EVENTS).toContain(MESSAGE_REACTION_CREATED_EVENT);
    await ensureReactionCreatedEventSubscribed(appId);
    expect(mocks.ensureEvents).toHaveBeenCalledExactlyOnceWith(appId, [MESSAGE_REACTION_CREATED_EVENT]);
    expect(infoMessages()).toContain(MESSAGE_REACTION_CREATED_EVENT);
    expect(infoMessages()).toContain('本次未更新');
    expect(infoMessages()).toContain('发布生效及实际推送未验证');
  });

  it('reports submitted update, incomplete readback, and failed checks without throwing', async () => {
    mocks.ensureEvents.mockResolvedValue({ ok: true, missingEvents: [], eventModeReady: true, updateSubmitted: true });
    await ensureReactionCreatedEventSubscribed(appId);
    expect(infoMessages()).toContain('本次已提交更新');
    expect(infoMessages()).toContain('启动流程不会自动发布应用版本');

    mocks.info.mockClear();
    mocks.ensureEvents.mockResolvedValue({
      ok: true,
      missingEvents: [MESSAGE_REACTION_CREATED_EVENT],
      eventModeReady: false,
      updateSubmitted: false,
    });
    await ensureReactionCreatedEventSubscribed(appId);
    expect(infoMessages()).toContain('配置回读不完整');
    expect(infoMessages()).toContain('longConnection=false');

    mocks.info.mockClear();
    mocks.ensureEvents.mockResolvedValue({
      ok: false,
      reason: 'session_unavailable',
      message: 'no session',
      updateSubmitted: false,
    });
    await ensureReactionCreatedEventSubscribed(appId);
    expect(infoMessages()).toContain('配置检查未完成');
  });

  it('contains unexpected errors and skips Lark-brand apps', async () => {
    mocks.ensureEvents.mockRejectedValue(new Error('fixture exception'));
    await expect(ensureReactionCreatedEventSubscribed(appId)).resolves.toBeUndefined();
    expect(mocks.debug.mock.calls.some(([message]) => String(message).includes('fixture exception'))).toBe(true);

    mocks.debug.mockClear();
    mocks.ensureEvents.mockClear();
    mocks.info.mockClear();
    mocks.getBot.mockReturnValue({
      config: { larkAppId: appId, brand: 'lark', reactionEventTrigger: { enabled: true } },
    });
    await ensureReactionCreatedEventSubscribed(appId);
    expect(mocks.ensureEvents).not.toHaveBeenCalled();
    expect(mocks.info).not.toHaveBeenCalled();
  });
});
