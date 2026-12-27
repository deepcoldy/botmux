/**
 * ⌘K 企业微信 Bot 索引直达与按 Bot 维度检索行为契约：
 *
 *   - overview.knownWecomBots()：复用已同步的 wecomSnapshot（零额外请求），去重、缺省回退、稳定排序、空快照安全降级
 *   - command-palette-sources.buildBotItems()：合并飞书与企微 Bot（同名/同 id 严格隔离）、路由正确、平台标签与中英关键词直达
 *   - command-palette-sources.buildSessionItems()：企微会话友好名回填、Bot 名与工作区短名检索、保持 Bot 直达优先于会话
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WecomConnectionDto } from '../src/im/wecom/contract/dashboard-dto.js';
import {
  __setWecomSnapshotForTest,
  knownWecomBots,
  loadWecomConnectionsSnapshot,
} from '../src/dashboard/web/overview.js';
import { botDefaultsHref } from '../src/dashboard/web/bot-defaults.js';
import { searchPalette, type PaletteItem } from '../src/dashboard/web/command-palette-model.js';
import {
  buildBotItems,
  buildSessionItems,
} from '../src/dashboard/web/command-palette-sources.js';
import { __testOnly_resetNameMaps, ui } from '../src/dashboard/web/ui.js';

function wecomConnection(overrides: Partial<WecomConnectionDto> & Pick<WecomConnectionDto, 'id'>): WecomConnectionDto {
  return {
    label: `WeCom ${overrides.id}`,
    botIdHint: `hint-${overrides.id}`,
    allowedUserCount: 1,
    coreMode: 'managed',
    configuration: 'ready',
    gateway: 'running',
    connection: 'connected',
    ownership: 'fleet',
    canStart: false,
    canStop: true,
    canRestart: true,
    ...overrides,
  };
}

function visibleItems(items: readonly PaletteItem[], query: string, scope: 'all' | 'session' = 'all'): PaletteItem[] {
  return searchPalette({ items, query, scope }).rows
    .flatMap(row => (row.type === 'item' ? [row.item] : []));
}

describe('command palette WeCom bots & bot-dimension search', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { localStorage: { getItem: () => null, setItem: () => {} } });
    vi.stubGlobal('document', { documentElement: {} });
    __setWecomSnapshotForTest([]);
    __testOnly_resetNameMaps();
    ui.authed = true;
    ui.workbenchAuthed = true;
    ui.setLocale('zh');
  });

  afterEach(() => {
    __setWecomSnapshotForTest([]);
    __testOnly_resetNameMaps();
    ui.authed = true;
    ui.workbenchAuthed = true;
    ui.setLocale('zh');
    vi.unstubAllGlobals();
  });

  describe('knownWecomBots()', () => {
    it('safely returns an empty array without fetching when snapshot is empty or unsynced', () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      expect(knownWecomBots()).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('reuses synced wecomSnapshot with dedupe, fallback names, stable sorting, and immutable copies', async () => {
      const fetchSpy = vi.fn(async () => ({
        ok: true,
        json: async () => ({
          connections: [
            wecomConnection({ id: 'ops-b', label: '值班助手', botIdHint: 'ww_b' }),
            wecomConnection({ id: 'ops-a', label: '值班助手', botIdHint: 'ww_a' }),
            wecomConnection({ id: 'raw-only', label: '   ', botIdHint: '' }),
            wecomConnection({ id: 'ops-a', label: '', botIdHint: 'ww_a_dup' }),
            wecomConnection({ id: '   ', label: '非法空 id' }),
            wecomConnection({ id: 'alpha', label: 'Alpha 企微', botIdHint: 'ww_alpha' }),
          ],
        }),
      }));
      vi.stubGlobal('fetch', fetchSpy);

      await loadWecomConnectionsSnapshot();
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      const first = knownWecomBots();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(first).toEqual([
        { id: 'alpha', name: 'Alpha 企微', botIdHint: 'ww_alpha' },
        { id: 'raw-only', name: 'raw-only' },
        { id: 'ops-a', name: '值班助手', botIdHint: 'ww_a_dup' },
        { id: 'ops-b', name: '值班助手', botIdHint: 'ww_b' },
      ]);

      // Mutating returned objects must not corrupt internal snapshot state.
      first[0]!.name = 'MUTATED';
      first.pop();
      expect(knownWecomBots()[0]!.name).toBe('Alpha 企微');
      expect(knownWecomBots()).toHaveLength(4);
    });
  });

  describe('buildBotItems() with Feishu + WeCom coexistence', () => {
    it('merges Feishu and WeCom bots with isolated keys, routes, and platform labels even when names or ids collide', () => {
      const items = buildBotItems(
        [
          { larkAppId: 'cli_dev123', name: '研发助手' },
          { larkAppId: 'shared-id', name: '研发助手' },
          { larkAppId: 'cli_dev123', name: '重复飞书应去重' },
        ],
        [
          { id: 'shared-id', name: '研发助手', botIdHint: 'ww_shared' },
          { id: 'ops/cn', name: '企微值班', botIdHint: 'ww_ops' },
          { id: 'unnamed-wc', name: 'unnamed-wc' },
        ],
      );

      expect(items.map(item => item.key)).toEqual([
        'bot:wecom:unnamed-wc',
        'bot:wecom:ops/cn',
        'bot:cli_dev123',
        'bot:shared-id',
        'bot:wecom:shared-id',
      ]);

      const larkShared = items.find(item => item.key === 'bot:shared-id')!;
      const wecomShared = items.find(item => item.key === 'bot:wecom:shared-id')!;
      const wecomOps = items.find(item => item.key === 'bot:wecom:ops/cn')!;
      const wecomUnnamed = items.find(item => item.key === 'bot:wecom:unnamed-wc')!;

      expect(larkShared.primary.href).toBe(botDefaultsHref({ bot: 'shared-id' }));
      expect(larkShared.subtitle).toBe('Bot 配置 · shared-id');
      expect(larkShared.avatar).toEqual({ name: '研发助手', larkAppId: 'shared-id' });

      expect(wecomShared.primary.href).toBe(botDefaultsHref({ provider: 'wecom', bot: 'shared-id' }));
      expect(wecomShared.subtitle).toBe('企业微信 · Bot 配置 · shared-id');
      expect(wecomShared.avatar).toEqual({ name: '研发助手' });
      expect(wecomShared.avatar?.larkAppId).toBeUndefined();

      expect(wecomOps.primary.href).toBe('#/bot-defaults?provider=wecom&bot=ops%2Fcn');
      expect(wecomUnnamed.subtitle).toBe('企业微信 · Bot 配置');
    });

    it('uses English platform subtitle when dashboard locale is en', () => {
      ui.setLocale('en');
      const [item] = buildBotItems([], [{ id: 'ops-1', name: 'Ops WeCom' }]);
      expect(item!.subtitle).toBe('WeCom · Bot Config · ops-1');
      expect(item!.primary.href).toBe('#/bot-defaults?provider=wecom&bot=ops-1');
    });

    it('safely degrades when WeCom snapshot is empty and hides all bots when unauthenticated', () => {
      const larkOnly = buildBotItems([{ larkAppId: 'cli_a', name: '飞书甲' }]);
      expect(larkOnly.map(item => item.key)).toEqual(['bot:cli_a']);
      expect(buildBotItems([])).toEqual([]);

      __setWecomSnapshotForTest([wecomConnection({ id: 'wc-1', label: '企微甲' })]);
      ui.authed = false;
      expect(buildBotItems([{ larkAppId: 'cli_a', name: '飞书甲' }])).toEqual([]);
    });

    it('picks up synced WeCom bots automatically on zero-arg buildBotItems() without extra network requests', async () => {
      const fetchSpy = vi.fn(async () => ({
        ok: true,
        json: async () => ({
          connections: [wecomConnection({ id: 'wc-auto', label: '企微客服', botIdHint: 'ww_kefu' })],
        }),
      }));
      vi.stubGlobal('fetch', fetchSpy);

      await loadWecomConnectionsSnapshot();
      const items = buildBotItems();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        key: 'bot:wecom:wc-auto',
        title: '企微客服',
        primary: { href: '#/bot-defaults?provider=wecom&bot=wc-auto' },
      });
    });

    it('hits WeCom bots directly when searching by 企微 / 企业微信 / wecom / bot name / id / hint', () => {
      const items = buildBotItems(
        [{ larkAppId: 'cli_helper', name: '通用助手' }],
        [
          { id: 'wc-ops', name: '通用助手', botIdHint: 'ww_ops_99' },
          { id: 'wc-sales', name: '企微销售', botIdHint: 'ww_sales' },
        ],
      );

      for (const query of ['企微', '企业微信', 'wecom', 'WeCom', 'wxwork']) {
        const hits = visibleItems(items, query);
        expect(hits.map(item => item.key), query).toEqual(['bot:wecom:wc-sales', 'bot:wecom:wc-ops']);
        expect(hits.some(item => item.key === 'bot:cli_helper'), query).toBe(false);
      }

      // Platform + name disambiguates colliding Feishu/WeCom names.
      expect(visibleItems(items, '企微 通用助手').map(item => item.primary.href)).toEqual([
        '#/bot-defaults?provider=wecom&bot=wc-ops',
      ]);
      expect(visibleItems(items, 'wecom 通用助手').map(item => item.primary.href)).toEqual([
        '#/bot-defaults?provider=wecom&bot=wc-ops',
      ]);

      // Direct hit by WeCom connection id, botIdHint, or unique name.
      expect(visibleItems(items, 'wc-ops')[0]?.primary.href).toBe('#/bot-defaults?provider=wecom&bot=wc-ops');
      expect(visibleItems(items, 'ww_ops_99')[0]?.primary.href).toBe('#/bot-defaults?provider=wecom&bot=wc-ops');
      expect(visibleItems(items, '企微销售')[0]?.primary.href).toBe('#/bot-defaults?provider=wecom&bot=wc-sales');
    });
  });

  describe('buildSessionItems() bot-dimension & workspace-short-name filtering', () => {
    const now = Date.UTC(2026, 11, 27, 12);

    it('resolves WeCom bot display names from synced snapshot and lets users filter both bot and sessions by bot name', () => {
      __setWecomSnapshotForTest([
        wecomConnection({ id: 'wc-oncall', label: '值班小助手', botIdHint: 'ww_oncall' }),
      ]);

      const botItems = buildBotItems([{ larkAppId: 'cli_dev', name: '前端助手' }]);
      const sessionItems = buildSessionItems([
        {
          sessionId: 's-wc-1',
          provider: 'wecom',
          providerBotId: 'wc-oncall',
          status: 'working',
          title: '排查网关告警',
          workingDir: '/srv/projects/billing-gateway',
          lastMessageAt: now - 1_000,
        },
        {
          sessionId: 's-lark-1',
          larkAppId: 'cli_dev',
          botName: '前端助手',
          status: 'working',
          title: '修复导航样式',
          workingDir: '/Users/dev/code/dashboard-ui',
          workspace: { displayName: 'Web Console' },
          lastMessageAt: now - 2_000,
        },
        {
          sessionId: 's-lark-raw',
          larkAppId: 'cli_raw',
          botName: 'cli_raw',
          status: 'working',
          title: '未命名机器人会话',
          workingDir: '/Users/dev/code/other-repo',
          lastMessageAt: now - 3_000,
        },
      ], now);

      const wcSession = sessionItems.find(item => item.key === 'session:s-wc-1')!;
      expect(wcSession.subtitle).toContain('值班小助手');
      expect(wcSession.subtitle).toContain('billing-gateway');
      expect(wcSession.avatar).toEqual({ name: '值班小助手' });
      expect(wcSession.keywords).toEqual(expect.arrayContaining(['值班小助手', 'billing-gateway']));

      const larkSession = sessionItems.find(item => item.key === 'session:s-lark-1')!;
      expect(larkSession.keywords).toEqual(expect.arrayContaining(['前端助手', 'Web Console']));

      // Raw app id stays out of session keywords so searching raw id jumps straight to the bot.
      const rawSession = sessionItems.find(item => item.key === 'session:s-lark-raw')!;
      expect(rawSession.keywords).not.toContain('cli_raw');

      const combined = [...botItems, ...sessionItems];

      // Searching by WeCom bot name: bot ranks first, and its sessions appear right behind it.
      const byWecomName = visibleItems(combined, '值班小助手');
      expect(byWecomName[0]?.primary.href).toBe('#/bot-defaults?provider=wecom&bot=wc-oncall');
      expect(byWecomName.map(item => item.key)).toContain('session:s-wc-1');
      expect(byWecomName.map(item => item.key)).not.toContain('session:s-lark-1');

      // In the session scope, searching by bot name or bot + workspace short name narrows directly to matching sessions.
      expect(visibleItems(combined, '值班小助手', 'session').map(item => item.key)).toEqual(['session:s-wc-1']);
      expect(visibleItems(combined, '值班小助手 billing-gateway', 'session').map(item => item.key)).toEqual(['session:s-wc-1']);
      expect(visibleItems(combined, '前端助手 Web Console', 'session').map(item => item.key)).toEqual(['session:s-lark-1']);

      // Searching by raw WeCom connection id jumps directly to the WeCom bot config.
      expect(visibleItems(combined, 'wc-oncall')[0]?.primary.href).toBe('#/bot-defaults?provider=wecom&bot=wc-oncall');
    });
  });
});
