import { createElement, useState } from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TraceSettings, traceSettingsRemountKey } from '../src/dashboard/web/oncall-traces.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';

// 回归：Oncall 工作台与「高级」页各挂载一个 TraceSettings（LazyTabPanel 保留挂载）。
// 两处必须用同一份完整字段签名做 remount key；漏掉 traceBytedcli / 跟进补采字段时，
// 一处保存后另一处不重挂，旧草稿会在下次保存时把新值回写覆盖。
describe('trace settings dual-editor sync key', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true })));
  });
  afterEach(() => vi.unstubAllGlobals());

  const baseBot = {
    larkAppId: 'cli_trace_dual',
    defaultOncall: { enabled: true, traceDir: '/tmp/traces', traceBytedcli: false },
  } as unknown as BotDefaultsRow;

  it('key changes for every editable field, including bytedcli and follow-ups', () => {
    const k0 = traceSettingsRemountKey(baseBot);
    expect(traceSettingsRemountKey({ ...baseBot, defaultOncall: { ...baseBot.defaultOncall, traceBytedcli: true } }))
      .not.toBe(k0);
    expect(traceSettingsRemountKey({ ...baseBot, defaultOncall: { ...baseBot.defaultOncall, traceThreadFollowup: { enabled: true } } }))
      .not.toBe(k0);
    expect(traceSettingsRemountKey({ ...baseBot, defaultOncall: { ...baseBot.defaultOncall, traceChatFollowup: { enabled: true } } }))
      .not.toBe(k0);
    expect(traceSettingsRemountKey({ ...baseBot, defaultOncall: { ...baseBot.defaultOncall, traceScope: 'all_chats' } }))
      .not.toBe(k0);
  });

  function Harness(props: { bot: BotDefaultsRow }) {
    // 与 BotDefaultsCard 两处一致：用完整签名作 key。
    return createElement('div', null,
      createElement(TraceSettings, { key: traceSettingsRemountKey(props.bot), bot: props.bot, saved: vi.fn() }),
      createElement(TraceSettings, { key: traceSettingsRemountKey(props.bot), bot: props.bot, saved: vi.fn() }),
    );
  }

  it('remounts both editors to the saved bytedcli value when the shared config changes', async () => {
    let renderer: ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(createElement(Harness, { bot: baseBot })); });
    const checked = () => renderer!.root.findAllByProps({ 'data-input': 'oncallTraceBytedcli' })
      .map(n => n.props.checked);
    expect(checked()).toEqual([false, false]);

    // 模拟高级页保存 traceBytedcli=true 后 patchBot 写回共享 bot 行。
    const savedBot = {
      ...baseBot,
      defaultOncall: { ...baseBot.defaultOncall, traceBytedcli: true },
    } as unknown as BotDefaultsRow;
    await act(async () => { renderer!.update(createElement(Harness, { bot: savedBot })); });
    expect(checked()).toEqual([true, true]);
    await act(async () => { renderer!.unmount(); });
  });
});
