import { describe, expect, it } from 'vitest';
import {
  botDefaultsConfigHash,
  botDefaultsRouteTab,
  botDefaultsQuerySyncsInPlace,
  botDefaultsQueryTransitionSyncable,
  canonicalTab,
  parseBotDefaultsHash,
  withBotDefaultsQuery,
} from '../src/dashboard/web/bot-defaults-route.js';
import { hashFromFullUrl } from '../src/dashboard/web/hash-url.js';

describe('bot-defaults hash route helpers', () => {
  it('parses the selection and tab query', () => {
    expect(parseBotDefaultsHash('#/bot-defaults?bot=cli_a&tab=oncall')).toMatchObject({
      bot: 'cli_a', tab: 'oncall', provider: null, section: null, field: null,
    });
    expect(parseBotDefaultsHash('#/bot-defaults?provider=wecom&bot=w1&tab=security')).toMatchObject({
      provider: 'wecom', bot: 'w1', tab: 'security',
    });
  });

  it.each([
    ['?bot=cli_a', 'overview'],
    ['?provider=feishu&bot=cli_a', 'overview'],
    ['?bot=cli_a&tab=common', 'common'],
    ['?bot=cli_a&tab=overview', 'overview'],
    ['?bot=cli_a&section=agent', 'common'],
    ['?bot=cli_a&field=botDefaults.agentCli', 'common'],
    ['?provider=wecom&bot=w1', 'common'],
    ['?provider=wecom&bot=w1&tab=overview', 'common'],
    ['?provider=dingtalk&bot=d1', 'common'],
  ])('selects the detail tab for %s', (query, tab) => {
    expect(botDefaultsRouteTab(parseBotDefaultsHash('#/bot-defaults' + query))).toBe(tab);
  });

  it('merges patches while preserving unknown params and deleting nulls', () => {
    const merged = withBotDefaultsQuery('#/bot-defaults?bot=A&action=revert-direct&tab=common', {
      tab: 'oncall',
      section: null,
    });
    expect(merged).toBe('#/bot-defaults?bot=A&action=revert-direct&tab=oncall');

    const cleared = withBotDefaultsQuery('#/bot-defaults?bot=A&provider=wecom&tab=security', {
      provider: null,
    });
    expect(cleared).toBe('#/bot-defaults?bot=A&tab=security');

    // undefined leaves the parameter untouched.
    expect(withBotDefaultsQuery('#/bot-defaults?bot=A', { bot: undefined })).toBe('#/bot-defaults?bot=A');
  });

  it('builds canonical config hash', () => {
    expect(botDefaultsConfigHash({ bot: 'cli_a' })).toBe('#/bot-defaults?bot=cli_a');
    expect(botDefaultsConfigHash({ provider: 'wecom', bot: 'w1' }))
      .toBe('#/bot-defaults?provider=wecom&bot=w1');
    expect(botDefaultsConfigHash()).toBe('#/bot-defaults');
  });

  it('canonicalizes the legacy memory tab to advanced and unknown tabs to common', () => {
    expect(canonicalTab(parseBotDefaultsHash('#/bot-defaults?bot=A&tab=memory').tab)).toBe('advanced');
    expect(canonicalTab('oncall')).toBe('oncall');
    expect(canonicalTab('cards')).toBe('cards');
    expect(canonicalTab('nonsense')).toBe('common');
    expect(canonicalTab(null)).toBe('common');
    expect(canonicalTab(undefined)).toBe('common');
  });

  it('extracts the hash from a full oldURL', () => {
    expect(hashFromFullUrl('http://127.0.0.1:8080/#/bot-defaults?bot=A')).toBe('#/bot-defaults?bot=A');
    expect(hashFromFullUrl('about:blank#/bot-defaults')).toBe('#/bot-defaults');
    expect(hashFromFullUrl('http://x/')).toBeNull();
    expect(hashFromFullUrl(undefined)).toBeNull();
  });

  it('allows in-place sync only for bot/tab/provider-only query changes', () => {
    expect(botDefaultsQuerySyncsInPlace('#/bot-defaults')).toBe(true);
    expect(botDefaultsQuerySyncsInPlace('#/bot-defaults?bot=A')).toBe(true);
    expect(botDefaultsQuerySyncsInPlace('#/bot-defaults?bot=A&tab=oncall')).toBe(true);
    // 旧 memory 分类必须重挂并补出 bot-memory 落点，不能只改成高级而保持折叠。
    expect(botDefaultsQuerySyncsInPlace('#/bot-defaults?bot=A&tab=memory')).toBe(false);
    expect(botDefaultsQuerySyncsInPlace('#/bot-defaults?provider=wecom&bot=w1')).toBe(true);
    // One-shot locate params must still force a full route/remount to consume.
    expect(botDefaultsQuerySyncsInPlace('#/bot-defaults?bot=A&section=agent')).toBe(false);
    expect(botDefaultsQuerySyncsInPlace('#/bot-defaults?tab=oncall&field=foo')).toBe(false);
    // Desktop one-shot open action is consumed by route(), so it also remounts.
    expect(botDefaultsQuerySyncsInPlace('#/bot-defaults?open=bot-onboarding')).toBe(false);
  });

  it('requires source, target and mounted hash all clean for an in-place transition', () => {
    // Target clean but source still carries an unconsumed section deep link: remount.
    expect(botDefaultsQueryTransitionSyncable(
      '#/bot-defaults?bot=cli_project&section=agent',
      '#/bot-defaults?bot=local_assistant&tab=security',
      '#/bot-defaults?bot=cli_project',
    )).toBe(false);
    // Source/target clean but the mounted hash still hides a one-shot link (locale detour): remount.
    expect(botDefaultsQueryTransitionSyncable(
      '#/message-listeners?locale=en',
      '#/bot-defaults?bot=A&tab=security',
      '#/bot-defaults?bot=A&section=agent',
    )).toBe(false);
    // All three clean (normal tab/bot navigation): in-place.
    expect(botDefaultsQueryTransitionSyncable(
      '#/bot-defaults?bot=A',
      '#/bot-defaults?bot=A&tab=oncall',
      '#/bot-defaults?bot=A',
    )).toBe(true);
  });
});
