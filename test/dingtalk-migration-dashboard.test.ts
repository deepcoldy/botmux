import { createElement } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterAll, describe, expect, it, vi } from 'vitest';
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

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
afterAll(() => vi.unstubAllGlobals());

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
});
