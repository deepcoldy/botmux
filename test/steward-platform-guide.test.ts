import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { composeStewardGuide } from '../src/core/decision-board/model.js';
import { DecisionBoardService } from '../src/core/decision-board/service.js';

type Locale = 'zh' | 'en';

function pushingSection(guide: string, locale: Locale): string {
  const start = guide.indexOf(locale === 'zh' ? '## 推进\n' : '## Pushing work forward\n');
  const end = guide.indexOf(locale === 'zh' ? '## 要 owner 拍板' : '## Asking the owner to decide', start);
  if (start < 0 || end < 0) throw new Error('pushing section missing');
  return guide.slice(start, end);
}

function entrySection(guide: string, locale: Locale): string {
  const decisionHeading = locale === 'zh' ? '## 要 owner 拍板' : '## Asking the owner to decide';
  const end = guide.indexOf(decisionHeading);
  const start = guide.lastIndexOf('\n## ', end - 2);
  if (start < 0 || end < 0) throw new Error('entry-flow section missing');
  return guide.slice(start + 1, end);
}

function ruleLine(section: string, marker: string): string {
  const line = section.split('\n').find(value => value.includes(marker));
  if (!line) throw new Error(`rule line missing: ${marker}`);
  return line;
}

function stewardConfig(ownerSendSignature?: string) {
  return {
    enabled: true,
    chatId: 'oc_steward',
    ...(ownerSendSignature === undefined ? {} : { ownerSendSignature }),
  };
}

function createGuideService(options: {
  plugins: () => readonly string[];
  platform?: { cached?: () => boolean; refresh: () => Promise<boolean> };
  steward?: () => ReturnType<typeof stewardConfig>;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'steward-guide-platform-'));
  const refresh = vi.fn(options.platform?.refresh ?? (async () => true));
  const service = new DecisionBoardService({
    dataDir: dir,
    larkAppId: () => 'cli_steward',
    steward: options.steward ?? (() => stewardConfig()),
    locale: () => 'zh',
    brand: () => 'feishu',
    dashboardOrigin: () => undefined,
    ownerOpenId: () => 'ou_owner',
    ownerName: async () => undefined,
    ownerSendMcpPluginIds: options.plugins,
    ...(options.platform
      ? { ownerSendPlatform: { cached: options.platform.cached ?? (() => false), refresh } }
      : {}),
    timeZone: () => 'UTC',
    batchAttachmentsDir: id => join(dir, String(id)),
    banner: () => '',
    deliver: async () => ({ sessionId: 'sess' }),
    log: () => {},
    lookupChat: async chatId => ({
      ok: false,
      chatId,
      failures: [{ appId: 'cli_steward', reason: 'not_found' }],
      timedOut: false,
    }),
  });
  return { dir, service, refresh };
}

describe('Steward guide platform capability', () => {
  it.each(['zh', 'en'] as const)('keeps the existing user-bridge guidance unchanged when a bridge is enabled without platform send (%s)', locale => {
    const guide = composeStewardGuide(
      stewardConfig('-- signed'), locale, 'ou_owner',
      { ownerSendMcpPluginIds: ['open-lark'], ownerSendPlatformSupported: false },
    );
    const section = pushingSection(guide, locale);
    expect(section).toContain('open_lark_send_message');
    expect(section).not.toContain('botmux steward send-as-owner --chat-id');
    expect(section).not.toContain('botmux steward sessions');
  });

  it.each(['zh', 'en'] as const)('prefers platform send-as-owner and keeps the bridge as fallback when both lanes are available (%s)', locale => {
    const section = pushingSection(composeStewardGuide(
      stewardConfig('-- signed'), locale, 'ou_owner',
      { ownerSendMcpPluginIds: ['open-lark'], ownerSendPlatformSupported: true },
    ), locale);

    const command = 'botmux steward send-as-owner --chat-id <oc_...>';
    const sessions = 'botmux steward sessions --json';
    const bridgeTool = 'open_lark_send_message';
    expect(section).toContain(command);
    expect(section).toContain('--reply-to <om_...>');
    expect(section).toContain('--thread');
    expect(section).toContain('--mention');
    expect(section).toContain('bot:<');
    expect(section).toContain('--client-request-id');
    expect(section).toContain(sessions);
    expect(section).toContain('botmux steward session-messages');
    expect(section).toContain('--all-machines');
    expect(section).toContain(bridgeTool);
    const nativeLine = ruleLine(section, command);
    expect(nativeLine).toContain('attachments_unsupported');

    const bridgeLine = ruleLine(section, bridgeTool);
    expect(bridgeLine).toContain('attachments');
    expect(bridgeLine).toContain('image');
    expect(bridgeLine).toContain('file');

    const commandAt = section.indexOf(command);
    const limitationAt = section.indexOf('attachments_unsupported');
    const sessionsAt = section.indexOf(sessions);
    const bridgeAt = section.indexOf(bridgeTool);
    expect(commandAt).toBeGreaterThan(0);
    expect(limitationAt).toBeGreaterThan(commandAt);
    expect(sessionsAt).toBeGreaterThan(limitationAt);
    expect(bridgeAt).toBeGreaterThan(sessionsAt);

    const signatureLine = section.split('\n').find(line => line.includes('ownerSendSignature'));
    expect(signatureLine).toBeDefined();
    expect(signatureLine).toContain('botmux steward send-as-owner');
    expect(signatureLine).toContain('send_message');
  });

  it.each(['zh', 'en'] as const)('keeps both lanes usable when no owner signature is configured (%s)', locale => {
    const guide = composeStewardGuide(
      stewardConfig(), locale, 'ou_owner',
      { ownerSendMcpPluginIds: ['open-lark'], ownerSendPlatformSupported: true },
    );
    const section = pushingSection(guide, locale);
    expect(section).toContain('botmux steward send-as-owner --chat-id');
    expect(section).toContain('open_lark_send_message');
    expect(section).not.toContain('ownerSendSignature');
    expect(section).not.toContain('-- signed');
  });

  it.each(['zh', 'en'] as const)('advertises zero-plugin platform send and local/remote reads only after positive capability (%s)', locale => {
    const cfg = stewardConfig('-- signed');
    const supported = composeStewardGuide(cfg, locale, 'ou_owner', { ownerSendPlatformSupported: true });
    const section = pushingSection(supported, locale);
    expect(section).toContain('botmux steward send-as-owner');
    expect(section).toContain('botmux steward sessions');
    expect(section).toContain('botmux steward session-messages');
    expect(section).toContain('--all-machines');
    expect(section).toContain('bot:<');
    expect(section).not.toContain('open_lark_send_message');

    const unsupported = composeStewardGuide(cfg, locale, 'ou_owner', { ownerSendPlatformSupported: false });
    expect(unsupported).not.toContain('botmux steward send-as-owner');
    expect(unsupported).not.toContain('botmux steward sessions');
    expect(unsupported).not.toContain('ownerSendSignature');
    expect(unsupported).not.toContain('-- signed');
    expect(unsupported).toContain('botmux send --chat-id');
  });

  it.each(['zh', 'en'] as const)('documents --wait-ack as an additive receipt without resend semantics (%s)', locale => {
    const guide = composeStewardGuide(
      stewardConfig('-- signed'), locale, 'ou_owner',
      { ownerSendPlatformSupported: true },
    );
    expect(guide).toContain('--wait-ack');
    expect(guide).toContain('--wait-ack-timeout');
    expect(guide).toContain(locale === 'zh' ? '500–30000' : '500–30000');
    expect(guide).toContain(locale === 'zh' ? '切勿因回执不确定而重发' : 'never resend on ack uncertainty');
  });

  it('does not invent owner-send guidance for a disabled bot or an orphaned signature', () => {
    for (const locale of ['zh', 'en'] as const) {
      const disabled = composeStewardGuide(
        { enabled: false, ownerSendSignature: '-- signed' }, locale, 'ou_owner',
        { ownerSendPlatformSupported: true, ownerSendMcpPluginIds: ['open-lark'] },
      );
      expect(disabled).not.toContain('botmux steward send-as-owner');
      expect(disabled).not.toContain('open_lark_send_message');
      expect(disabled).not.toContain('-- signed');

      const noLane = composeStewardGuide(
        stewardConfig('-- signed'), locale, 'ou_owner',
        { ownerSendPlatformSupported: false, ownerSendMcpPluginIds: [] },
      );
      expect(noLane).toBe(composeStewardGuide({ enabled: true }, locale, 'ou_owner'));
      expect(noLane).toContain('botmux send --chat-id');

      const omittedVerdict = composeStewardGuide(
        stewardConfig('-- signed'), locale, 'ou_owner',
        { ownerSendMcpPluginIds: [] },
      );
      expect(omittedVerdict).toBe(composeStewardGuide({ enabled: true }, locale, 'ou_owner'));
    }
  });

  it.each(['zh', 'en'] as const)('keeps both lanes and attachment routing in the entry-flow section (%s)', locale => {
    const guide = composeStewardGuide(
      {
        ...stewardConfig('-- signed'),
        dispatchChatId: 'oc_dispatch',
        workerBot: 'cli_worker',
      },
      locale,
      'ou_owner',
      { ownerSendMcpPluginIds: ['open-lark'], ownerSendPlatformSupported: true },
    );
    const section = entrySection(guide, locale);
    expect(section).toContain('botmux steward send-as-owner --chat-id');
    expect(section).toContain('botmux steward sessions');
    const nativeLine = ruleLine(section, 'botmux steward send-as-owner --chat-id');
    expect(nativeLine).toContain('attachments_unsupported');
    const bridgeLine = ruleLine(section, 'open_lark_send_message');
    expect(bridgeLine).toContain('attachments');
    expect(bridgeLine).toContain('image');
    expect(bridgeLine).toContain('file');
    expect(section).toContain('ownerSendSignature');
    expect(guide).not.toContain(locale === 'zh' ? '## 推进\n' : '## Pushing work forward\n');
  });

  it('refreshes platform capability even when a bridge is enabled and exposes both lanes', async () => {
    let plugins: string[] = [];
    let platformAvailable = false;
    const { dir, service, refresh } = createGuideService({
      plugins: () => plugins,
      platform: {
        cached: () => platformAvailable,
        refresh: async () => {
          platformAvailable = true;
          return true;
        },
      },
    });
    try {
      const platform = await service.cli({ action: 'guide' }, { sessionId: 'sess_steward' });
      expect(platform.guide).toContain('botmux steward send-as-owner');
      expect(refresh).toHaveBeenCalledTimes(1);

      plugins = ['open-lark'];
      const dual = await service.cli({ action: 'guide' }, { sessionId: 'sess_steward' });
      expect(dual.guide).toContain('botmux steward send-as-owner --chat-id');
      expect(dual.guide).toContain('open_lark_send_message');
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps bridge guidance when the fresh platform probe fails closed', async () => {
    const { dir, service, refresh } = createGuideService({
      plugins: () => ['open-lark'],
      steward: () => stewardConfig('-- signed'),
      platform: {
        cached: () => false,
        refresh: async () => {
          throw new Error('platform unavailable');
        },
      },
    });
    try {
      const bridge = await service.cli({ action: 'guide' }, { sessionId: 'sess_steward' });
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(bridge.guide).toContain('open_lark_send_message');
      expect(bridge.guide).not.toContain('botmux steward send-as-owner --chat-id');
      expect(bridge.guide).toContain('ownerSendSignature');
    } finally {
      service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
