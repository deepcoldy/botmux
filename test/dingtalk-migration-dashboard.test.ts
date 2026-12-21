import { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { DingtalkMigrationCard } from '../src/dashboard/web/dingtalk-migration-card.js';
import { buildBotCards } from '../src/dashboard/web/overview.js';
import { providerDescriptor } from '../src/dashboard/web/providers/registry.js';
import {
  DINGTALK_PLUGIN_ENABLE_COMMAND,
  DINGTALK_PLUGIN_INSTALL_COMMAND,
  DINGTALK_PLUGIN_MARKET_HASH,
  DINGTALK_PLUGIN_MARKET_URL,
} from '../src/core/dingtalk-plugin-contract.js';
import type { PluginDashboardPluginSummary } from '../src/core/plugins/dashboard-summary-contract.js';
import {
  clearPluginProviderRoster,
  deploymentProvider,
  deploymentSupports,
  dingtalkLegacyMigrationFromSnapshot,
  publishPluginProviderRoster,
  publishProviderRosters,
  providerRosterSnapshot,
} from '../src/dashboard/web/provider-roster.js';
import { startWecomRosterSync } from '../src/dashboard/web/wecom-roster-sync.js';
import { wecomSessionsResponse } from '../src/dashboard/wecom/session-api.js';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
afterAll(() => vi.unstubAllGlobals());
afterEach(() => {
  clearPluginProviderRoster();
  publishProviderRosters({ lark: 1, wecom: 0, dingtalkLegacyMigration: 'absent' });
});

describe('DingTalk Dashboard migration and generic plugin handoff', () => {
  it('turns a saved built-in profile link into install guidance without a config form', async () => {
    let renderer: TestRenderer.ReactTestRenderer | undefined;
    try {
      await act(async () => { renderer = TestRenderer.create(createElement(DingtalkMigrationCard)); });
      const root = renderer!.root;
      expect(root.findByProps({ 'data-dingtalk-migration': true })).toBeDefined();
      expect(root.findAllByType('input')).toEqual([]);
      expect(root.findAllByType('textarea')).toEqual([]);
      expect(root.findAllByType('form')).toEqual([]);
      const text = JSON.stringify(renderer!.toJSON());
      expect(text).toContain(DINGTALK_PLUGIN_INSTALL_COMMAND);
      expect(text).toContain(DINGTALK_PLUGIN_ENABLE_COMMAND);
      const hrefs = root.findAllByType('a').map(anchor => anchor.props.href);
      expect(hrefs).toEqual([DINGTALK_PLUGIN_MARKET_HASH, DINGTALK_PLUGIN_MARKET_URL]);
    } finally {
      if (renderer) await act(async () => { renderer?.unmount(); });
    }
  });

  it('uses the Phase 1 generic summary card for the installed dingtalk plugin', () => {
    const summary: PluginDashboardPluginSummary = {
      pluginId: 'dingtalk', entryId: 'dingtalk', route: '#/plugins/dingtalk',
      displayName: 'DingTalk', status: 'ok',
      items: [{ id: 'dingtalk', label: 'DingTalk', status: 'online', detail: 'connections_ready', count: 1 }],
    };
    const cards = buildBotCards([], [summary]);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      provider: 'dingtalk', providerBotId: 'dingtalk', online: true,
      pluginSummary: { route: '#/plugins/dingtalk', displayName: 'DingTalk' },
    });
    expect(providerDescriptor('dingtalk').session.controlledWrites).toBe(false);
    expect(providerDescriptor('dingtalk').deployment.createSession).toBe(false);
  });

  it.each(['present', 'unknown'] as const)('keeps legacy %s hosts capability-denied with empty or unavailable plugin summaries', legacy => {
    const sync = startWecomRosterSync({ canRead: () => true, onUpdate: () => {} });
    try {
      publishProviderRosters({ lark: 0 });
      sync.onSessionSnapshot({ wecomConnectionCount: 0, dingtalkLegacyMigration: legacy });
      publishPluginProviderRoster([]);
      expect(providerRosterSnapshot()).toMatchObject({
        loaded: true, pluginsKnown: true, hasLarkBots: false, hasWecomBots: false,
        hasPluginBots: false, dingtalkLegacyMigration: legacy,
      });
      expect(deploymentProvider()).toBe('dingtalk');
      expect(deploymentSupports('createSession')).toBe(false);

      // A summary read/authority failure must not fall back to a fresh Lark host.
      clearPluginProviderRoster();
      expect(providerRosterSnapshot().pluginsKnown).toBe(false);
      expect(deploymentProvider()).toBe('dingtalk');
      expect(deploymentSupports('createSession')).toBe(false);
    } finally {
      sync.dispose();
    }
  });

  it('does not let a WeCom session response erase authoritative board migration presence', () => {
    const sync = startWecomRosterSync({ canRead: () => true, onUpdate: () => {} });
    try {
      publishProviderRosters({ lark: 0 });
      publishPluginProviderRoster([]);
      sync.onSessionSnapshot({ wecomConnectionCount: 1, dingtalkLegacyMigration: 'present' }, 'board');
      const read = { sessions: [], complete: true, connectionCount: 1 };
      sync.onSessionSnapshot(wecomSessionsResponse(read), 'wecom');
      expect(providerRosterSnapshot().dingtalkLegacyMigration).toBe('present');
      expect(deploymentProvider()).toBe('wecom');

      sync.onSessionSnapshot(wecomSessionsResponse({ ...read, connectionCount: 0 }), 'wecom');
      expect(providerRosterSnapshot().dingtalkLegacyMigration).toBe('present');
      expect(deploymentProvider()).toBe('dingtalk');
      expect(deploymentSupports('createSession')).toBe(false);

      // Only a board snapshot without the private field clears it (for example
      // after an authority downgrade); the next fresh-host state remains usable.
      sync.onSessionSnapshot({ wecomConnectionCount: 0 }, 'board');
      expect(providerRosterSnapshot().dingtalkLegacyMigration).toBe('absent');
      expect(deploymentProvider()).toBe('lark');
      expect(deploymentSupports('createSession')).toBe(true);
    } finally {
      sync.dispose();
    }
  });

  it('preserves fresh-host onboarding and lets a real plugin roster take precedence', () => {
    publishProviderRosters({ lark: 0, wecom: 0, dingtalkLegacyMigration: 'absent' });
    publishPluginProviderRoster([]);
    expect(deploymentProvider()).toBe('lark');
    expect(deploymentSupports('createSession')).toBe(true);

    const summary: PluginDashboardPluginSummary = {
      pluginId: 'channel-demo', entryId: 'channel-demo', route: '#/plugins/channel-demo',
      displayName: 'Channel', status: 'ok',
      items: [{ id: 'connection-1', label: 'Connection', status: 'online', detail: 'ready', count: 1 }],
    };
    publishProviderRosters({ dingtalkLegacyMigration: 'present' });
    publishPluginProviderRoster([summary]);
    expect(deploymentProvider()).toBe('channel-demo');
    expect(deploymentSupports('createSession')).toBe(false);
  });

  it('selects a live plugin even when an empty plugin summary sorts first', () => {
    const empty: PluginDashboardPluginSummary = {
      pluginId: 'channel-a-empty', entryId: 'channel-a-empty', route: '#/plugins/channel-a-empty',
      displayName: 'Empty', status: 'ok', items: [],
    };
    const live: PluginDashboardPluginSummary = {
      pluginId: 'channel-z-live', entryId: 'channel-z-live', route: '#/plugins/channel-z-live',
      displayName: 'Live', status: 'ok',
      items: [{ id: 'connection-1', label: 'Connection', status: 'online', detail: 'ready', count: 1 }],
    };
    publishProviderRosters({ lark: 0, wecom: 0, dingtalkLegacyMigration: 'present' });
    publishPluginProviderRoster([live, empty]);
    expect(providerRosterSnapshot().hasPluginBots).toBe(true);
    expect(deploymentProvider()).toBe('channel-z-live');
  });

  it('treats an unrecognized migration field as unknown instead of fresh', () => {
    expect(dingtalkLegacyMigrationFromSnapshot({})).toBe('absent');
    expect(dingtalkLegacyMigrationFromSnapshot({ dingtalkLegacyMigration: 'future-shape' })).toBe('unknown');
  });
});
