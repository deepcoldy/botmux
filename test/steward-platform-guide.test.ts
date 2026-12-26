import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { composeStewardGuide } from '../src/core/decision-board/model.js';
import { DecisionBoardService } from '../src/core/decision-board/service.js';

function pushingSection(guide: string, locale: 'zh' | 'en'): string {
  const start = guide.indexOf(locale === 'zh' ? '## 推进\n' : '## Pushing work forward\n');
  const end = guide.indexOf(locale === 'zh' ? '## 要 owner 拍板' : '## Asking the owner to decide', start);
  if (start < 0 || end < 0) throw new Error('pushing section missing');
  return guide.slice(start, end);
}

describe('Steward guide platform capability', () => {
  it.each(['zh', 'en'] as const)('keeps the existing user-bridge guidance unchanged when a bridge is enabled (%s)', locale => {
    const guide = composeStewardGuide(
      { enabled: true, chatId: 'oc_steward', ownerSendSignature: '-- signed' }, locale, 'ou_owner',
      { ownerSendMcpPluginIds: ['open-lark'], ownerSendPlatformSupported: true },
    );
    const section = pushingSection(guide, locale);
    expect(section).toContain('open_lark_send_message');
    expect(section).not.toContain('botmux steward send-as-owner');
    expect(section).not.toContain('botmux steward sessions');
    expect(section).toMatchSnapshot();
  });

  it.each(['zh', 'en'] as const)('advertises zero-plugin platform send and local/remote reads only after positive capability (%s)', locale => {
    const cfg = { enabled: true, chatId: 'oc_steward', ownerSendSignature: '-- signed' };
    const supported = composeStewardGuide(cfg, locale, 'ou_owner', { ownerSendPlatformSupported: true });
    const section = pushingSection(supported, locale);
    expect(section).toContain('botmux steward send-as-owner');
    expect(section).toContain('botmux steward sessions');
    expect(section).toContain('botmux steward session-messages');
    expect(section).toContain('--all-machines');
    expect(section).toContain('bot:<');
    expect(section).not.toContain('open_lark_send_message');
    expect(section).toMatchSnapshot();

    const unsupported = composeStewardGuide(cfg, locale, 'ou_owner', { ownerSendPlatformSupported: false });
    expect(unsupported).not.toContain('botmux steward send-as-owner');
    expect(unsupported).not.toContain('botmux steward sessions');
    expect(unsupported).not.toContain('ownerSendSignature');
    expect(unsupported).not.toContain('-- signed');
    expect(unsupported).toContain('botmux send --chat-id');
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
        { enabled: true, ownerSendSignature: '-- signed' }, locale, 'ou_owner',
        { ownerSendPlatformSupported: false, ownerSendMcpPluginIds: [] },
      );
      expect(noLane).toBe(composeStewardGuide({ enabled: true }, locale, 'ou_owner'));
      expect(noLane).toContain('botmux send --chat-id');
    }
  });

  it('waits for a fresh capability verdict for board guide and prefers an enabled bridge without another probe', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'steward-guide-platform-'));
    let plugins: string[] = [];
    let cached = false;
    let refreshed = true;
    let refreshCalls = 0;
    const service = new DecisionBoardService({
      dataDir: dir,
      larkAppId: () => 'cli_steward',
      steward: () => ({ enabled: true, chatId: 'oc_steward' }),
      locale: () => 'zh',
      brand: () => 'feishu',
      dashboardOrigin: () => undefined,
      ownerOpenId: () => 'ou_owner',
      ownerName: async () => undefined,
      ownerSendMcpPluginIds: () => plugins,
      ownerSendPlatform: {
        cached: () => cached,
        refresh: async () => { refreshCalls++; cached = refreshed; return refreshed; },
      },
      timeZone: () => 'UTC',
      batchAttachmentsDir: id => join(dir, String(id)),
      banner: () => '',
      deliver: async () => ({ sessionId: 'sess' }),
      log: () => {},
      lookupChat: async () => ({ ok: false, reason: 'not_found' }),
    });
    try {
      const platform = await service.cli({ action: 'guide' }, { sessionId: 'sess_steward' });
      expect(platform.guide).toContain('botmux steward send-as-owner');
      expect(refreshCalls).toBe(1);

      plugins = ['open-lark'];
      const bridge = await service.cli({ action: 'guide' }, { sessionId: 'sess_steward' });
      expect(bridge.guide).toContain('open_lark_send_message');
      expect(bridge.guide).not.toContain('botmux steward send-as-owner');
      expect(refreshCalls).toBe(1);
    } finally {
      service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
