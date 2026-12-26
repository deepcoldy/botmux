import React, { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentManagedLock,
  AutoStartControls,
  BotAgentSection,
  BotDefaultsCard,
  BotDefaultsPage,
  buildSubstituteTarget,
  PromptInjectionSection,
  QuotaFallbackChainSection,
  ReplyDeliverySection,
  SessionTagSection,
  StartupCommandsSection,
  patchCardPrefsFromBody,
  serializeCardPrefSave,
  type PatchBot,
  startupCommandsAgentDrift,
  zeroPromptSupportedFor,
} from '../src/dashboard/web/bot-defaults-page.js';
import type { BotDefaultsRow } from '../src/dashboard/web/bot-defaults.js';
import { BotMultiSelect } from '../src/dashboard/web/bot-multi-select.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const activeRenderers: TestRenderer.ReactTestRenderer[] = [];
afterEach(async () => {
  for (const r of activeRenderers.splice(0)) await act(async () => r.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('QuotaFallbackChainSection', () => {
  const CLI_STATE = {
    options: [
      { id: 'claude-code', label: 'Claude', modelChoices: ['opus'] },
      { id: 'traex', label: 'TRAE', modelChoices: ['GPT-6.1-Sol'] },
      { id: 'ttadk-codex', label: 'TTADK Codex', gateway: 'ttadk' as const },
    ],
    ttadkModelDefault: '',
    ttadkModelSuggestions: [],
  };

  function renderSection(bot: Record<string, unknown>, startCli = 'claude-code') {
    const calls: Array<{ url: string; body?: any }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: any, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      calls.push({ url: String(url), body });
      const payload = String(url).startsWith('/api/cli-options/models')
        ? { models: [], source: 'static' }
        : { ok: true, quotaFallbackChain: body?.enabled
          ? { enabled: true, kinds: body.kinds, steps: body.steps, ...(body.notice ? { notice: body.notice } : {}) }
          : null };
      return { ok: true, status: 200, json: async () => payload };
    }));
    const patchBot = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(createElement(QuotaFallbackChainSection, {
        bot: { larkAppId: 'cli_chain', cliId: 'claude-code', model: 'opus', ...bot } as any,
        cliState: CLI_STATE as any,
        startCli,
        patchBot,
      }));
    });
    activeRenderers.push(renderer);
    return { root: renderer.root, patchBot, saves: () => calls.filter(call => call.url.endsWith('/quota-fallback-chain')) };
  }

  it('saves the edited chain and patches the row from the daemon echo', async () => {
    const h = renderSection({
      quotaFallbackChain: { enabled: true, kinds: ['usage', 'rate'], steps: [{ cliId: 'traex', model: 'GPT-6.1-Sol' }] },
    });
    expect(h.root.findByProps({ 'data-input': 'quotaFallbackChainCli0' }).props.value).toBe('traex');
    const cliChoices = h.root.findAll(node => node.props.dataInput === 'quotaFallbackChainCli0')[0]!.props.options.map((o: any) => o.value);
    expect(cliChoices).toEqual(['', 'claude-code', 'traex']);

    await act(async () => { h.root.findByProps({ 'data-action': 'add-quota-fallback-chain-step' }).props.onClick(); });
    await act(async () => { h.root.findAll(node => node.props.dataInput === 'quotaFallbackChainCli1')[0]!.props.onChange('traex'); });
    await act(async () => { h.root.findAll(node => node.props.dataInput === 'quotaFallbackChainModel1')[0]!.props.onChange('DeepSeek-V4.1-Flash'); });
    await act(async () => { await h.root.findByProps({ 'data-action': 'save-quota-fallback-chain' }).props.onClick(); });

    const expected = {
      enabled: true,
      kinds: ['usage', 'rate'],
      steps: [{ cliId: 'traex', model: 'GPT-6.1-Sol' }, { cliId: 'traex', model: 'DeepSeek-V4.1-Flash' }],
    };
    expect(h.saves()).toEqual([{ url: '/api/bots/cli_chain/quota-fallback-chain', body: expected }]);
    expect(h.patchBot).toHaveBeenLastCalledWith('cli_chain', { quotaFallbackChain: expected });
  });

  it('keeps the switch notice destination on save and lets it be changed', async () => {
    const h = renderSection({
      quotaFallbackChain: { enabled: true, kinds: ['usage', 'rate'], steps: [{ cliId: 'traex', model: 'GPT-6.1-Sol' }], notice: 'owner-dm' },
    });
    const notice = () => h.root.findAll(node => node.props.dataInput === 'quotaFallbackChainNotice')[0]!;
    expect(notice().props.value).toBe('owner-dm');
    expect(notice().props.options.map((o: any) => o.value)).toEqual(['thread', 'owner-dm', 'off']);

    await act(async () => { await h.root.findByProps({ 'data-action': 'save-quota-fallback-chain' }).props.onClick(); });
    expect(h.saves().at(-1)!.body).toMatchObject({ notice: 'owner-dm' });

    await act(async () => { notice().props.onChange('off'); });
    await act(async () => { await h.root.findByProps({ 'data-action': 'save-quota-fallback-chain' }).props.onClick(); });
    expect(h.saves().at(-1)!.body).toMatchObject({ notice: 'off' });
    expect(h.patchBot).toHaveBeenLastCalledWith('cli_chain', { quotaFallbackChain: expect.objectContaining({ notice: 'off' }) });

    await act(async () => { notice().props.onChange('thread'); });
    await act(async () => { await h.root.findByProps({ 'data-action': 'save-quota-fallback-chain' }).props.onClick(); });
    expect(h.saves().at(-1)!.body).not.toHaveProperty('notice');
  });

  it('leaves the safety-refusal kind off by default and saves it once ticked', async () => {
    const h = renderSection({
      quotaFallbackChain: { enabled: true, kinds: ['usage', 'rate'], steps: [{ cliId: 'claude-code', model: 'gateway-model-a' }] },
    });
    const box = () => h.root.findByProps({ 'data-quota-fallback-chain-kind': 'refusal' });
    expect(box().props.checked).toBe(false);
    await act(async () => { box().props.onChange({ currentTarget: { checked: true }, target: { checked: true } }); });
    expect(box().props.checked).toBe(true);
    await act(async () => { await h.root.findByProps({ 'data-action': 'save-quota-fallback-chain' }).props.onClick(); });
    expect(h.saves()).toEqual([{
      url: '/api/bots/cli_chain/quota-fallback-chain',
      body: { enabled: true, kinds: ['usage', 'rate', 'refusal'], steps: [{ cliId: 'claude-code', model: 'gateway-model-a' }] },
    }]);
  });

  it('greys out the safety-refusal kind when neither the bot nor a step runs Claude Code', async () => {
    const h = renderSection({
      cliId: 'traex', model: 'GPT-6.1-Sol',
      quotaFallbackChain: { enabled: true, kinds: ['usage', 'rate'], steps: [{ cliId: 'traex', model: 'DeepSeek-V4.1-Flash' }] },
    }, 'traex');
    expect(h.root.findByProps({ 'data-quota-fallback-chain-kind': 'refusal' }).props.disabled).toBe(true);
    expect(h.root.findByProps({ 'data-quota-fallback-chain-kind': 'rate' }).props.disabled).toBe(false);
    await act(async () => { h.root.findAll(node => node.props.dataInput === 'quotaFallbackChainCli0')[0]!.props.onChange('claude-code'); });
    expect(h.root.findByProps({ 'data-quota-fallback-chain-kind': 'refusal' }).props.disabled).toBe(false);
  });

  it('refuses to save an enabled chain with a step that has no CLI', async () => {
    const h = renderSection({});
    await act(async () => { h.root.findByProps({ 'data-action': 'toggle-quota-fallback-chain' }).props.onChange({ currentTarget: { checked: true }, target: { checked: true } }); });
    await act(async () => { await h.root.findByProps({ 'data-action': 'save-quota-fallback-chain' }).props.onClick(); });
    expect(h.saves()).toEqual([]);
    expect(h.patchBot).not.toHaveBeenCalled();
  });
});

describe('substitute target builder & BotDefaultsPage race handling', () => {
  it('buildSubstituteTarget handles stale openId clearing, stable rows, field switches, blank values, and App ID drafts', () => {
    const reEdited = buildSubstituteTarget({
      idField: 'email', idValue: 'bob@corp.com', name: '',
      persisted: { openId: 'ou_alice', email: 'alice@corp.com', name: 'Alice' }, originalIdField: undefined,
    });
    expect(reEdited?.email).toBe('bob@corp.com');
    expect(reEdited?.openId).toBeUndefined();

    expect(buildSubstituteTarget({
      idField: 'email', idValue: 'alice@corp.com', name: 'Alice',
      persisted: { openId: 'ou_alice', email: 'alice@corp.com', name: 'Alice' }, originalIdField: undefined,
    })).toEqual({ openId: 'ou_alice', email: 'alice@corp.com', name: 'Alice' });

    const switched = buildSubstituteTarget({
      idField: 'email', idValue: 'carol@corp.com', name: '',
      persisted: { openId: 'ou_carol', name: 'Carol' }, originalIdField: 'openId',
    });
    expect(switched?.email).toBe('carol@corp.com');
    expect(switched?.openId).toBeUndefined();

    expect(buildSubstituteTarget({ idField: 'openId', idValue: 'ou_dan', name: 'Dan', persisted: {}, originalIdField: undefined }))
      .toEqual({ openId: 'ou_dan', name: 'Dan' });
    expect(buildSubstituteTarget({ idField: 'email', idValue: '  ', name: 'x', persisted: {}, originalIdField: undefined })).toBeNull();
    expect(buildSubstituteTarget({ idField: 'appId', idValue: 'cli_external', name: 'Old person', persisted: { openId: 'ou_old', email: 'old@example.com' } }))
      .toEqual({ appId: 'cli_external' });
  });

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
  }

  async function mountSubstitutePage() {
    const preview = deferred<Response>();
    const saves: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/bots') return new Response(JSON.stringify({ bots: [{
        larkAppId: 'cli_receiver', cliId: 'riff',
        substituteMode: { enabled: true, targets: [{ email: 'original@example.com', openId: 'ou_original', name: 'Original' }] },
      }] }));
      if (url.endsWith('/substitute-targets/resolve')) return preview.promise;
      if (url.endsWith('/substitute-mode')) {
        saves.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true, substituteMode: saves.at(-1) }));
      }
      return new Response('{}', { status: 404 });
    }));
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(createElement(BotDefaultsPage)); });
    activeRenderers.push(renderer);
    await act(async () => renderer.root.findByProps({ id: 'bd-tab-sessions' }).props.onClick());
    const row = () => renderer.root.findByProps({ className: 'bd-substitute-target-row' });
    const input = () => row().find(node => node.type === 'input' && String(node.props['data-input']).startsWith('substituteTargetId-'));
    const selector = () => row().find(node => typeof node.type !== 'string' && String(node.props.dataInput).startsWith('substituteTargetType-'));
    return { renderer, preview, saves, row, input, selector };
  }

  it('ignores stale person previews across App ID switches and field edits', async () => {
    const p1 = await mountSubstitutePage();
    await act(async () => p1.input().props.onBlur());
    await act(async () => p1.selector().props.onChange('appId'));
    await act(async () => p1.input().props.onChange({ currentTarget: { value: 'cli_external' } }));
    await act(async () => p1.preview.resolve(new Response(JSON.stringify({ resolution: { ok: true, openId: 'ou_original', name: 'Original' } }))));
    expect(p1.input().props.value).toBe('cli_external');
    await act(async () => p1.renderer.root.findByProps({ 'data-action': 'save-substitute-mode' }).props.onClick());
    expect(p1.saves[0].targets).toEqual([{ appId: 'cli_external' }]);

    const p2 = await mountSubstitutePage();
    await act(async () => p2.input().props.onBlur());
    await act(async () => p2.input().props.onChange({ currentTarget: { value: 'replacement@example.com' } }));
    await act(async () => p2.preview.resolve(new Response(JSON.stringify({ resolution: { ok: true, openId: 'ou_original', name: 'Original' } }))));
    expect(p2.input().props.value).toBe('replacement@example.com');
    expect(p2.row().findAllByProps({ className: 'bd-substitute-target-resolving' })).toHaveLength(0);

    const p3 = await mountSubstitutePage();
    await act(async () => p3.input().props.onBlur());
    await act(async () => p3.selector().props.onChange('appId'));
    await act(async () => p3.selector().props.onChange('email'));
    await act(async () => p3.preview.resolve(new Response(JSON.stringify({ resolution: { ok: true, openId: 'ou_stale', name: 'Stale preview' } }))));
    await act(async () => p3.renderer.root.findByProps({ 'data-action': 'save-substitute-mode' }).props.onClick());
    expect(p3.saves[0].targets[0]).toMatchObject({ email: 'original@example.com', openId: 'ou_original', name: 'Original' });
  });

  it('saves and reloads one App ID input without extra person fields', async () => {
    let mode: any = { enabled: true, targets: [{ appId: 'cli_external' }] };
    const puts: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/bots') return Response.json({ bots: [{ larkAppId: 'cli_receiver', cliId: 'riff', substituteMode: mode }] });
      if (url.endsWith('/substitute-mode') && init?.method === 'PUT') {
        mode = JSON.parse(String(init.body));
        puts.push(mode);
        return Response.json({ ok: true, substituteMode: mode, resolution: [{ input: mode.targets[0].appId, ok: true, appId: mode.targets[0].appId }] });
      }
      return Response.json({ error: 'fixture_unavailable' }, { status: 404 });
    }));
    const mount = async () => {
      let r!: TestRenderer.ReactTestRenderer;
      await act(async () => { r = TestRenderer.create(createElement(BotDefaultsPage)); });
      activeRenderers.push(r);
      await act(async () => { r.root.findByProps({ id: 'bd-tab-sessions' }).props.onClick(); });
      return r;
    };
    const r1 = await mount();
    const visibleInputs = (r: TestRenderer.ReactTestRenderer) =>
      r.root.findByProps({ className: 'bd-substitute-target-row' }).findAllByType('input')
        .filter(node => node.props.type !== 'hidden' && node.props['aria-hidden'] !== true);
    expect(visibleInputs(r1)).toHaveLength(1);
    await act(async () => { visibleInputs(r1)[0].props.onChange({ currentTarget: { value: 'cli_changed' } }); });
    await act(async () => { r1.root.findByProps({ 'data-action': 'save-substitute-mode' }).props.onClick(); });
    expect(puts[0].targets).toEqual([{ appId: 'cli_changed' }]);
    const r2 = await mount();
    expect(visibleInputs(r2)).toHaveLength(1);
    expect(visibleInputs(r2)[0].props.value).toBe('cli_changed');
  });
});

describe('PromptInjectionSection & ReplyDeliverySection', () => {
  function renderPI(bot: Partial<BotDefaultsRow>, lock: any = null, patchBot = vi.fn()) {
    let view!: TestRenderer.ReactTestRenderer;
    act(() => { view = TestRenderer.create(createElement(PromptInjectionSection, { bot: { larkAppId: 'app_a', ...bot } as BotDefaultsRow, patchBot, lock })); });
    activeRenderers.push(view);
    return view;
  }
  const toggle = (view: TestRenderer.ReactTestRenderer) => view.root.findByProps({ 'data-action': 'toggle-prompt-injection' });

  it('toggles zero injection on/off, enforces CLI/sandbox support dynamically, and respects Agent lock', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, promptInjection: 'none' }) }));
    vi.stubGlobal('fetch', fetcher);
    const patchBot = vi.fn();
    const v1 = renderPI({ cliId: 'claude-code', promptInjection: 'default' }, null, patchBot);
    expect(toggle(v1).props.checked).toBe(false);
    await act(async () => { toggle(v1).props.onChange({ currentTarget: { checked: true } }); });
    expect(fetcher).toHaveBeenCalledWith('/api/bots/app_a/prompt-injection', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ promptInjection: 'none' }),
    }));
    expect(patchBot).toHaveBeenCalledWith('app_a', { promptInjection: 'none' });

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, promptInjection: 'default', replyDelivery: 'send' }) })));
    const patchBot2 = vi.fn();
    const v2 = renderPI({ cliId: 'claude-code', promptInjection: 'none', replyDelivery: 'transcript' }, null, patchBot2);
    await act(async () => { toggle(v2).props.onChange({ currentTarget: { checked: false } }); });
    expect(patchBot2).toHaveBeenCalledWith('app_a', { promptInjection: 'default', replyDelivery: 'send' });

    const off = renderPI({ cliId: 'opencode', promptInjection: 'default' });
    expect(toggle(off).props.disabled).toBe(true);
    expect(JSON.stringify(off.toJSON())).toContain('不支持零注入');
    expect(toggle(renderPI({ cliId: 'opencode', promptInjection: 'none' })).props.disabled).toBe(false);

    const locked = renderPI({ cliId: 'claude-code', promptInjection: 'none' }, { id: 'ag_abcd', name: '执行 Agent', sections: ['promptInjection'] });
    expect(locked.root.findAll(n => n.props['data-agent-lock'] === 'promptInjection').length).toBeGreaterThan(0);
    expect(JSON.stringify(locked.toJSON())).toContain('执行 Agent');

    expect(zeroPromptSupportedFor({ cliId: 'cursor', sandboxMode: 'scratch' })).toBe(false);
    expect(zeroPromptSupportedFor({ cliId: 'cursor', sandboxMode: 'off' })).toBe(true);
    expect(zeroPromptSupportedFor({ cliId: 'cursor', sandbox: true })).toBe(true);
    expect(zeroPromptSupportedFor({ cliId: 'doubao', sandboxMode: 'scratch' })).toBe(false);
    expect(zeroPromptSupportedFor({ cliId: 'doubao', sandboxMode: 'off' })).toBe(true);
    expect(zeroPromptSupportedFor({ cliId: 'doubao', sandbox: true })).toBe(true);
    expect(zeroPromptSupportedFor({ cliId: 'claude-code', backendType: 'riff' })).toBe(true);
    expect(zeroPromptSupportedFor({ cliId: 'antigravity', backendType: 'zmx' })).toBe(false);
    expect(zeroPromptSupportedFor({ cliId: 'antigravity', backendType: null, defaultBackendType: 'zmx' })).toBe(false);
    expect(zeroPromptSupportedFor({ cliId: 'antigravity', backendType: 'tmux', defaultBackendType: 'zmx' })).toBe(true);
    expect(zeroPromptSupportedFor({ cliId: 'claude-code', backendType: null, defaultBackendType: 'riff' })).toBe(true);
    expect(zeroPromptSupportedFor({ cliId: 'claude-code', backendType: null })).toBe(true);

    const scratch = renderPI({ cliId: 'cursor', sandboxMode: 'scratch', promptInjection: 'default' });
    expect(toggle(scratch).props.disabled).toBe(true);
    act(() => scratch.update(createElement(PromptInjectionSection, {
      bot: { larkAppId: 'app_a', cliId: 'cursor', sandboxMode: 'off', promptInjection: 'default' } as BotDefaultsRow,
      patchBot: vi.fn(), lock: null,
    })));
    expect(toggle(scratch).props.disabled).toBe(false);
  });

  it('ReplyDeliverySection uses plain auto-forward wording, defaults off for claude-code, and opts in via PUT', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, replyDelivery: 'transcript' }) }));
    vi.stubGlobal('fetch', fetcher);
    const patchBot = vi.fn();
    let view!: TestRenderer.ReactTestRenderer;
    act(() => {
      view = TestRenderer.create(createElement(ReplyDeliverySection, {
        bot: { larkAppId: 'app_a', cliId: 'claude-code', promptInjection: 'default', replyDelivery: 'send', replyDeliveryDefault: 'send', replyDeliverySupported: true } as BotDefaultsRow,
        patchBot,
      }));
    });
    activeRenderers.push(view);
    const text = JSON.stringify(view.toJSON());
    expect(text).toContain('自动转发最终回复');
    expect(text).not.toContain('转写回复');
    expect(text).not.toContain('不用它发进度');
    const sw = view.root.findByProps({ 'data-action': 'toggle-reply-delivery' });
    expect(sw.props.checked).toBe(false);
    expect(sw.props.disabled).toBe(false);
    await act(async () => { sw.props.onChange({ currentTarget: { checked: true } }); });
    expect(fetcher).toHaveBeenCalledWith('/api/bots/app_a/reply-delivery', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ replyDelivery: 'transcript' }),
    }));
    expect(patchBot).toHaveBeenCalledWith('app_a', { replyDelivery: 'transcript' });
  });

  it('ReplyDeliverySection: WeCom stays configurable under zero injection and shows the effective default checked state', () => {
    const renderReply = (bot: Partial<BotDefaultsRow>) => {
      let view!: TestRenderer.ReactTestRenderer;
      act(() => {
        view = TestRenderer.create(createElement(ReplyDeliverySection, {
          bot: { larkAppId: '', ...bot } as BotDefaultsRow,
          patchBot: vi.fn(),
        }));
      });
      activeRenderers.push(view);
      return view.root.findByProps({ 'data-action': 'toggle-reply-delivery' });
    };
    // WeCom + promptInjection=none: the Feishu zero-injection lock must not apply;
    // the WeCom note (save-next-message copy) replaces the auto-forward lock copy.
    const wecomZero = renderReply({
      provider: 'wecom', providerBotId: 'wc1', cliId: 'codex', promptInjection: 'none',
      replyDelivery: 'send', replyDeliveryDefault: 'send', replyDeliverySupported: true,
    });
    expect(wecomZero.props.disabled).toBe(false);

    // Effective default rows (the WeCom card now passes the resolved value):
    // doubao unset -> transcript -> checked; normal CLI unset -> send -> unchecked;
    // explicit send on doubao -> unchecked.
    expect(renderReply({ provider: 'wecom', cliId: 'doubao', replyDelivery: 'transcript', replyDeliveryDefault: 'transcript', replyDeliverySupported: true }).props.checked).toBe(true);
    expect(renderReply({ provider: 'wecom', cliId: 'codex', replyDelivery: 'send', replyDeliveryDefault: 'send', replyDeliverySupported: true }).props.checked).toBe(false);
    expect(renderReply({ provider: 'wecom', cliId: 'doubao', replyDelivery: 'send', replyDeliveryDefault: 'transcript', replyDeliverySupported: true }).props.checked).toBe(false);

    // Feishu zero-injection still locks the toggle (existing semantics unchanged).
    const feishuZero = renderReply({ larkAppId: 'app_a', cliId: 'claude-code', promptInjection: 'none', replyDelivery: 'transcript', replyDeliveryDefault: 'send', replyDeliverySupported: true });
    expect(feishuZero.props.disabled).toBe(true);
  });

  function renderReplySection(bot: Partial<BotDefaultsRow> = {}) {
    const patchBot = vi.fn();
    let view!: TestRenderer.ReactTestRenderer;
    act(() => {
      view = TestRenderer.create(createElement(ReplyDeliverySection, {
        bot: {
          larkAppId: 'app_a', cliId: 'claude-code', promptInjection: 'default',
          replyDelivery: 'send', replyDeliveryDefault: 'send', replyDeliverySupported: true,
          ...bot,
        } as BotDefaultsRow,
        patchBot,
      }));
    });
    activeRenderers.push(view);
    return { view, patchBot };
  }

  /** DFS 收集带标记的节点，按文档顺序记录。 */
  function markerOrder(root: TestRenderer.ReactTestRenderer): string[] {
    const order: string[] = [];
    const walk = (node: any): void => {
      if (!node || typeof node !== 'object') return;
      const props = node.props ?? {};
      if (props['data-action'] === 'toggle-reply-delivery') order.push('toggle');
      if (props['data-topic-unavailable-policy'] !== undefined) order.push('topic');
      for (const child of node.children ?? []) {
        if (Array.isArray(child)) child.forEach(walk);
        else walk(child);
      }
    };
    walk(root);
    return order;
  }

  it('orders the main auto-forward switch before the topic fallback subgroup and keeps the dropdown out of the title grid', () => {
    const { view } = renderReplySection({ topicUnavailablePolicy: 'legacy' });

    // 选项契约：策略只有 legacy/stop 两个值，legacy 文案不得承诺「统一改发群顶层」
    // （实际 legacy 不查话题、不保证顶层补发，仅 quote 撤回等既有兜底会改发）。
    const optionGroups = view.root.findAll((n: any) => Array.isArray(n.props?.options));
    const policyOptions = optionGroups.flatMap((n: any) => n.props.options)
      .filter((o: any) => o && (o.value === 'legacy' || o.value === 'stop'));
    expect(policyOptions.map((o: any) => o.value)).toEqual(expect.arrayContaining(['legacy', 'stop']));
    const legacyLabel = String(policyOptions.find((o: any) => o.value === 'legacy')?.label ?? '');
    expect(legacyLabel).toBeTruthy();
    expect(legacyLabel).not.toContain('顶层');

    // 核心开关必须在「原话题」子区块之前（标题下不再先悬分割线）。
    expect(markerOrder(view.root)).toEqual(['toggle', 'topic']);

    // 结构回归：DropdownField 的隐藏 input 不得落在 .bd-field-title 两列标题网格内。
    let nestedInTitle = false;
    const walkAncestors = (node: any, classes: string[]): void => {
      if (!node || typeof node !== 'object') return;
      const next = [...classes, ...String(node.props?.className ?? '').split(/\s+/).filter(Boolean)];
      if (node.props?.['data-input'] === 'topic-unavailable-policy') {
        nestedInTitle = next.includes('bd-field-title');
      }
      for (const child of node.children ?? []) {
        if (Array.isArray(child)) child.forEach(c => walkAncestors(c, next));
        else walkAncestors(child, next);
      }
    };
    walkAncestors(view.root, []);
    expect(nestedInTitle).toBe(false);
  });

  it('keeps the plain visible note free of internal mode terms and shows the default as on/off', () => {
    const off = renderReplySection();
    const mainNoteOff = off.view.root.findAll(
      n => n.type === 'small' && String(n.props.className ?? '').includes('bd-section-note'),
    ).map(n => String(n.children)).find(text => text.includes('当前默认'))!;
    // 默认值映射成「关」标签，而不是裸 send/transcript。
    expect(mainNoteOff).toContain('关闭');
    for (const forbidden of ['transcript', '"send"', '/adopt', '逐轮信封', 'replyDelivery:']) {
      expect(mainNoteOff).not.toContain(forbidden);
    }

    const on = renderReplySection({ replyDelivery: 'transcript', replyDeliveryDefault: 'transcript' });
    const mainNoteOn = on.view.root.findAll(
      n => n.type === 'small' && String(n.props.className ?? '').includes('bd-section-note'),
    ).map(n => String(n.children)).find(text => text.includes('当前默认'))!;
    expect(mainNoteOn).toContain('开启');
    expect(mainNoteOn).not.toContain('transcript');
  });

  it('hides the topic subgroup for WeCom and uses the WeCom plain note', () => {
    const { view } = renderReplySection({ provider: 'wecom', providerBotId: 'wc1', cliId: 'codex' });
    expect(view.root.findAll(n => n.props?.['data-topic-unavailable-policy'] !== undefined)).toHaveLength(0);
    const wecomNote = view.root.findAll(
      n => n.type === 'small' && String(n.props.className ?? '').includes('bd-section-note'),
    ).map(n => String(n.children)).find(text => text.includes('当前默认'))!;
    expect(wecomNote).toContain('关闭');
    expect(wecomNote).not.toContain('transcript');
  });

  it('saves the topic-unavailable policy choice to its endpoint and patches the row', async () => {
    const fetcher = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, topicUnavailablePolicy: 'stop' }) }));
    vi.stubGlobal('fetch', fetcher);
    const { view, patchBot } = renderReplySection();
    const field = view.root.findAll(n => n.props && n.props.dataInput === 'topic-unavailable-policy')[0];
    expect(field).toBeTruthy();
    await act(async () => { field.props.onChange('stop'); });
    expect(fetcher).toHaveBeenCalledWith(
      '/api/bots/app_a/topic-unavailable-policy',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ topicUnavailablePolicy: 'stop' }) }),
    );
    expect(patchBot).toHaveBeenCalledWith('app_a', { topicUnavailablePolicy: 'stop' });
  });
});

describe('AgentManagedLock, StartupCommandsSection drift, BotMultiSelect, & AutoStartControls', () => {
  it('AgentManagedLock inerts managed sections, keeps skillInjection editable, and reports startup command drift', () => {
    const lock = { id: 'ag_main01', name: '主仓库 Claude', sections: ['exec', 'workspace'] };
    const renderLock = (section: string, opts: { lock?: typeof lock | null; quiet?: boolean } = {}) =>
      renderToStaticMarkup(createElement(AgentManagedLock, { lock: opts.lock === undefined ? lock : opts.lock, section, quiet: opts.quiet }, createElement('button', { type: 'button' }, 'save')));

    const html = renderLock('exec');
    expect(html).toContain('data-agent-lock="exec"');
    expect(html).toMatch(/class="bd-agent-lock-body" inert=""/);
    expect(html).toContain('主仓库 Claude');
    expect(html).toContain('href="#/agents"');
    expect(renderLock('sandbox')).toBe('<button type="button">save</button>');
    expect(renderLock('exec', { lock: null })).toBe('<button type="button">save</button>');
    expect(renderLock('exec', { quiet: true })).toContain('inert');
    expect(renderLock('exec', { quiet: true })).not.toContain('bd-agent-lock-note');

    let r!: TestRenderer.ReactTestRenderer;
    act(() => {
      r = TestRenderer.create(createElement(BotAgentSection, {
        bot: { larkAppId: 'cli_locked', cliId: 'claude-code', model: '', skillInjectionSupport: 'dynamic' },
        sessionFallback: 'claude-code',
        cliState: { options: [{ id: 'claude-code', label: 'Claude' }], ttadkModelDefault: '', ttadkModelSuggestions: [] },
        patchBot: () => undefined,
        lock,
      }));
    });
    activeRenderers.push(r);
    const lockedBodies = r.root.findAll(node => node.props.className === 'bd-agent-lock-body');
    const inLock = (input: string) => lockedBodies.some(body => body.findAll(node => node.props.dataInput === input).length > 0);
    expect(inLock('agentCliId')).toBe(true);
    expect(r.root.findAll(node => node.props.dataInput === 'skillInjection').length).toBeGreaterThan(0);
    expect(inLock('skillInjection')).toBe(false);

    const startupLock = { id: 'ag_claude', name: '示例 Agent', sections: ['exec', 'startup'], startup: { commands: ['/effort xhigh'] } };
    expect(startupCommandsAgentDrift(startupLock, '/effort max\n/effort ultracode')).toEqual({ agent: ['/effort xhigh'], bot: ['/effort max', '/effort ultracode'] });
    expect(startupCommandsAgentDrift(startupLock, '/effort xhigh')).toBeNull();
    expect(startupCommandsAgentDrift({ ...startupLock, startup: { commands: ['/a', '/b x'] } }, 'a, /b x')).toBeNull();
    expect(startupCommandsAgentDrift({ ...startupLock, sections: ['exec'] }, '/effort max')).toBeNull();
    expect(startupCommandsAgentDrift(null, '/effort max')).toBeNull();

    const renderStartup = (cmds: string, lockInfo: typeof startupLock | null = startupLock) => {
      let sr!: TestRenderer.ReactTestRenderer;
      act(() => { sr = TestRenderer.create(createElement(StartupCommandsSection, { bot: { larkAppId: 'cli_paid', startupCommands: cmds }, patchBot: () => undefined, lock: lockInfo })); });
      activeRenderers.push(sr);
      return sr;
    };
    const driftNotes = (sr: TestRenderer.ReactTestRenderer) => sr.root.findAll(n => n.props['data-startup-agent-drift'] === '');
    const textOf = (n: TestRenderer.ReactTestInstance): string => n.children.map(c => typeof c === 'string' ? c : textOf(c)).join('');

    const drifted = renderStartup('/effort max\n/effort ultracode');
    expect(drifted.root.find(n => n.props['data-input'] === 'startupCommands').props.value).toBe('/effort max\n/effort ultracode');
    expect(driftNotes(drifted)).toHaveLength(1);
    const noteText = textOf(driftNotes(drifted)[0]!);
    expect(noteText).toContain('/effort max / /effort ultracode');
    expect(noteText).toContain('/effort xhigh');
    expect(noteText).toContain('示例 Agent');
    expect(drifted.root.find(n => n.props.className === 'bd-agent-lock-body').findAll(n => n.props['data-startup-agent-drift'] === '')).toHaveLength(0);
    expect(driftNotes(renderStartup('/effort xhigh'))).toHaveLength(0);
    expect(driftNotes(renderStartup('/effort max', { ...startupLock, sections: ['exec'] }))).toHaveLength(0);
    expect(driftNotes(renderStartup('/effort max', null))).toHaveLength(0);

    const multiHtml = renderToStaticMarkup(createElement(BotMultiSelect, {
      bots: [{ larkAppId: 'cli_a', botName: 'Alpha', hint: '独立配置 · 2 项将改变' }, { larkAppId: 'cli_b', botName: 'Beta' }],
      selected: new Set<string>(), onToggle: () => {},
      searchPlaceholder: 's', noMatchLabel: 'n', emptyLabel: 'e', selectedCountLabel: count => String(count),
    }));
    expect(multiHtml).toContain('<small>独立配置 · 2 项将改变</small>');
    expect(multiHtml).toContain('<small>(cli_b)</small>');
  });

  it('AutoStartControls handles excluded chats, seed draft sync across bot switches, and group join command', async () => {
    const flushAction = async (action: () => void) => {
      await act(async () => { action(); await Promise.resolve(); await Promise.resolve(); });
    };

    // Validation error
    const errPut = vi.fn(async () => ({ ok: false, status: 400, body: { error: 'invalid_auto_start_excluded_chats' } }));
    let errR!: TestRenderer.ReactTestRenderer;
    act(() => { errR = TestRenderer.create(createElement(AutoStartControls, { bot: { larkAppId: 'app_a' }, putCardPref: errPut })); });
    activeRenderers.push(errR);
    act(() => errR.root.findByProps({ 'data-action': 'toggle-auto-start-exclusions' }).props.onClick());
    await flushAction(() => errR.root.findByProps({ 'data-action': 'save-auto-start-exclusions' }).props.onClick());
    expect(errR.root.findByProps({ 'data-action': 'save-auto-start-exclusions' }).parent!.findByProps({ role: 'status' }).children.join(''))
      .toBe('✗ 群 ID 格式不正确，请每行填写一个 oc_ 开头的群 ID。');

    // Exclusions + seed sync
    const putCardPref = vi.fn(async () => ({ ok: true, status: 200, body: { ok: true } }));
    let r!: TestRenderer.ReactTestRenderer;
    const renderBot = (appId: string, defaultSeed: string) => createElement(AutoStartControls, {
      bot: { larkAppId: appId, autoStartOnGroupJoinSeedDefault: defaultSeed }, putCardPref,
    });
    act(() => { r = TestRenderer.create(renderBot('app_a', '🚀 已加入本群，开始工作…')); });
    activeRenderers.push(r);

    act(() => r.root.findByProps({ 'data-action': 'toggle-auto-start-exclusions' }).props.onClick());
    const exclInput = () => r.root.findByProps({ 'data-input': 'autoStartExcludedChats' });
    const exclSave = () => r.root.findByProps({ 'data-action': 'save-auto-start-exclusions' }).props.onClick();
    act(() => exclInput().props.onChange({ currentTarget: { value: ' oc_one \r\n\noc_two' } }));
    await flushAction(exclSave);
    expect(putCardPref).toHaveBeenLastCalledWith({ autoStartExcludedChats: ['oc_one', 'oc_two'] });

    const seedInput = () => r.root.findByProps({ 'data-input': 'autoJoinSeed' });
    const seedSave = () => r.root.findByProps({ 'data-action': 'save-auto-join-seed' }).props.onClick();
    await flushAction(seedSave);
    expect(putCardPref).toHaveBeenLastCalledWith({
      autoStartOnGroupJoinSeed: '🚀 已加入本群，开始工作…',
      autoStartOnGroupJoinSeedDefault: '🚀 已加入本群，开始工作…',
    });
    act(() => r.update(renderBot('app_a', '🚀 Joined this chat — getting to work…')));
    expect(seedInput().props.value).toBe('🚀 Joined this chat — getting to work…');

    act(() => seedInput().props.onChange({ currentTarget: { value: '自定义 seed' } }));
    await flushAction(seedSave);
    expect(putCardPref).toHaveBeenLastCalledWith({
      autoStartOnGroupJoinSeed: '自定义 seed',
      autoStartOnGroupJoinSeedDefault: '🚀 Joined this chat — getting to work…',
    });

    act(() => r.update(renderBot('app_b', '默认文案')));
    expect(seedInput().props.value).toBe('默认文案');
    expect(exclInput().props.value).toBe('');
    await flushAction(exclSave);
    expect(putCardPref).toHaveBeenLastCalledWith({ autoStartExcludedChats: [] });

    // Group join command
    let cmdEmpty!: TestRenderer.ReactTestRenderer;
    act(() => { cmdEmpty = TestRenderer.create(createElement(AutoStartControls, { bot: { larkAppId: 'app_a' }, putCardPref })); });
    activeRenderers.push(cmdEmpty);
    expect(cmdEmpty.root.findByProps({ 'data-action': 'toggle-group-join-command' }).props.disabled).toBe(true);

    let cmdR!: TestRenderer.ReactTestRenderer;
    act(() => { cmdR = TestRenderer.create(createElement(AutoStartControls, { bot: { larkAppId: 'app_a', groupJoinCommand: 'bash /opt/old.sh' }, putCardPref })); });
    activeRenderers.push(cmdR);
    const cmdInput = () => cmdR.root.findByProps({ 'data-input': 'groupJoinCommand' });
    const cmdToggle = () => cmdR.root.findByProps({ 'data-action': 'toggle-group-join-command' });
    expect(cmdInput().props.value).toBe('bash /opt/old.sh');
    expect(cmdToggle().props.disabled).toBe(false);
    act(() => cmdInput().props.onChange({ currentTarget: { value: 'bash /opt/on-join.sh' } }));
    await flushAction(() => cmdR.root.findByProps({ 'data-action': 'save-group-join-command' }).props.onClick());
    expect(putCardPref).toHaveBeenLastCalledWith({ groupJoinCommand: 'bash /opt/on-join.sh' });
    await flushAction(() => cmdToggle().props.onChange({ currentTarget: { checked: true }, target: { checked: true } }));
    expect(putCardPref).toHaveBeenLastCalledWith({ groupJoinCommandEnabled: true });
  });

  it('AutoStartControls saves the topic startup confirmation toggle and follows bot switches', async () => {
    const putCardPref = vi.fn(async () => ({ ok: true, status: 200, body: { ok: true } }));
    const element = (appId: string, enabled?: boolean) => createElement(AutoStartControls, {
      bot: { larkAppId: appId, topicStartConfirm: enabled }, putCardPref,
    });
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(element('app_a')); });
    activeRenderers.push(renderer);
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-topic-start-confirm' });
    expect(toggle().props.checked).toBe(false);

    await act(async () => {
      toggle().props.onChange({ currentTarget: { checked: true }, target: { checked: true } });
    });
    expect(putCardPref).toHaveBeenLastCalledWith({ topicStartConfirm: true });
    expect(toggle().props.checked).toBe(true);

    await act(async () => {
      toggle().props.onChange({ currentTarget: { checked: false }, target: { checked: false } });
    });
    expect(putCardPref).toHaveBeenLastCalledWith({ topicStartConfirm: false });
    expect(toggle().props.checked).toBe(false);

    act(() => renderer.update(element('app_b', true)));
    expect(toggle().props.checked).toBe(true);
    act(() => renderer.update(element('app_b')));
    expect(toggle().props.checked).toBe(false);
  });

  it('AutoStartControls rolls back a failed topicStartConfirm save and shows the error in flat mode', async () => {
    const putCardPref = vi.fn(async () => ({ ok: false, status: 500, body: { error: 'write failed' } }));
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(createElement(AutoStartControls, {
        bot: { larkAppId: 'app_topic_fail', topicStartConfirm: false },
        putCardPref,
        flat: true,
      }));
    });
    activeRenderers.push(renderer);
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-topic-start-confirm' });
    expect(toggle().props.checked).toBe(false);

    await act(async () => {
      toggle().props.onChange({ currentTarget: { checked: true }, target: { checked: true } });
    });

    expect(putCardPref).toHaveBeenCalledWith({ topicStartConfirm: true });
    // Failed write must not leave the optimistic value visible.
    expect(toggle().props.checked).toBe(false);
    const statuses = renderer.root.findAllByProps({ role: 'status' });
    expect(statuses.some(node => String(node.props.children).includes('write failed'))).toBe(true);
  });

  it('does not roll back a different bot when the previous bot save fails after switching', async () => {
    let rejectA: ((value: unknown) => void) | undefined;
    const putCardPref = vi.fn((patch: { topicStartConfirm?: boolean }) => {
      if (patch.topicStartConfirm === true) {
        return new Promise(resolve => {
          rejectA = () => resolve({ ok: false, status: 500, body: { error: 'write failed' } });
        });
      }
      return Promise.resolve({ ok: true, status: 200, body: { ok: true } });
    });
    const element = (appId: string, enabled?: boolean) => createElement(AutoStartControls, {
      bot: { larkAppId: appId, topicStartConfirm: enabled },
      putCardPref,
      flat: true,
    });
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(element('app_a', false)); });
    activeRenderers.push(renderer);
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-topic-start-confirm' });

    await act(async () => {
      toggle().props.onChange({ currentTarget: { checked: true }, target: { checked: true } });
    });
    // A's PUT is still pending; switch to bot B which is already on.
    act(() => renderer.update(element('app_b', true)));
    expect(toggle().props.checked).toBe(true);

    await act(async () => { rejectA?.(); });

    // A's late failure must not overwrite B's loaded value.
    expect(toggle().props.checked).toBe(true);
  });

  it('does not let an older failed save roll back a newer save after A→B→A switching', async () => {
    const deferred: Array<{ resolve: (value: unknown) => void }> = [];
    const putCardPref = vi.fn((patch: { topicStartConfirm?: boolean }) => {
      if (patch.topicStartConfirm === true) {
        return new Promise(resolve => {
          deferred.push({ resolve });
        });
      }
      return Promise.resolve({ ok: true, status: 200, body: { ok: true } });
    });
    const element = (appId: string, enabled?: boolean) => createElement(AutoStartControls, {
      bot: { larkAppId: appId, topicStartConfirm: enabled },
      putCardPref,
      flat: true,
    });
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(element('app_a', false)); });
    activeRenderers.push(renderer);
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-topic-start-confirm' });

    // First A save stays pending.
    await act(async () => {
      toggle().props.onChange({ currentTarget: { checked: true }, target: { checked: true } });
    });
    expect(deferred).toHaveLength(1);

    // Switch A → B → A; the bot-switch effect invalidates the old generation
    // and clears busy so A can save again.
    act(() => renderer.update(element('app_b', true)));
    act(() => renderer.update(element('app_a', false)));
    expect(toggle().props.disabled).toBe(false);

    // Second A save succeeds.
    await act(async () => {
      toggle().props.onChange({ currentTarget: { checked: true }, target: { checked: true } });
    });
    expect(deferred).toHaveLength(2);
    await act(async () => {
      deferred[1]!.resolve({ ok: true, status: 200, body: { ok: true, topicStartConfirm: true } });
    });
    act(() => renderer.update(element('app_a', true)));
    expect(toggle().props.checked).toBe(true);

    // First (older) request fails late; it must not roll back the newer value.
    await act(async () => {
      deferred[0]!.resolve({ ok: false, status: 500, body: { error: 'write failed' } });
    });
    expect(toggle().props.checked).toBe(true);
  });

  it('still rolls back a failed topicStartConfirm save after an unrelated field saves', async () => {
    let rejectTopic: ((value: unknown) => void) | undefined;
    const putCardPref = vi.fn((patch: { topicStartConfirm?: boolean; autoStartOnNewTopic?: boolean }) => {
      if (patch.topicStartConfirm === true) {
        return new Promise(resolve => {
          rejectTopic = () => resolve({ ok: false, status: 500, body: { error: 'write failed' } });
        });
      }
      return Promise.resolve({ ok: true, status: 200, body: { ok: true } });
    });
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(createElement(AutoStartControls, {
        bot: { larkAppId: 'app_field_gen', topicStartConfirm: false, autoStartOnNewTopic: false },
        putCardPref,
        flat: true,
      }));
    });
    activeRenderers.push(renderer);
    const topicToggle = () => renderer.root.findByProps({ 'data-action': 'toggle-topic-start-confirm' });
    const topicAutoToggle = () => renderer.root.findByProps({ 'data-action': 'toggle-auto-topic' });

    // Topic save stays pending.
    await act(async () => {
      topicToggle().props.onChange({ currentTarget: { checked: true }, target: { checked: true } });
    });
    expect(topicToggle().props.checked).toBe(true);

    // An unrelated field (auto-start topic) saves successfully while topic is pending.
    await act(async () => {
      topicAutoToggle().props.onChange({ currentTarget: { checked: true }, target: { checked: true } });
    });
    expect(putCardPref).toHaveBeenCalledWith({ autoStartOnNewTopic: true });
    await act(async () => {
      renderer.update(createElement(AutoStartControls, {
        bot: { larkAppId: 'app_field_gen', topicStartConfirm: false, autoStartOnNewTopic: true },
        putCardPref,
        flat: true,
      }));
    });
    // An unrelated response must not reset the still-pending optimistic topic value.
    expect(topicToggle().props.checked).toBe(true);

    // The topic request then fails; its rollback must still run.
    await act(async () => { rejectTopic?.(); });
    expect(topicToggle().props.checked).toBe(false);
    const statuses = renderer.root.findAllByProps({ role: 'status' });
    expect(statuses.some(node => String(node.props.children).includes('write failed'))).toBe(true);
  });

  it('preserves newer unrelated fields when an older full-snapshot save response arrives late', () => {
    const bot = {
      larkAppId: 'app_response_order',
      topicStartConfirm: true,
      autoStartOnNewTopic: true,
    } as BotDefaultsRow;

    // Topic write A committed first; its snapshot predates the auto-topic write B.
    const olderTopicSnapshot = { topicStartConfirm: true, autoStartOnNewTopic: false };
    const mergedA = patchCardPrefsFromBody(bot, olderTopicSnapshot, { topicStartConfirm: true });
    expect(mergedA.topicStartConfirm).toBe(true);
    expect(mergedA.autoStartOnNewTopic).toBe(true);

    // B's response applies its own submitted field and keeps the topic value.
    const mergedB = patchCardPrefsFromBody(
      bot,
      { topicStartConfirm: true, autoStartOnNewTopic: true },
      { autoStartOnNewTopic: true },
    );
    expect(mergedB.autoStartOnNewTopic).toBe(true);
    expect(mergedB.topicStartConfirm).toBe(true);
  });

  it('still applies server-derived companion fields for the submitted key', () => {
    const bot = { larkAppId: 'app_derived', replyCardMode: 'legacy', disableStreamingCard: false } as BotDefaultsRow;
    const merged = patchCardPrefsFromBody(
      bot,
      { replyCardMode: 'unified', disableStreamingCard: true },
      { replyCardMode: 'unified' },
    );
    expect(merged.disableStreamingCard).toBe(true);
  });

  it('patchCardPrefsFromBody keeps a newer topicStartConfirm when an unrelated response arrives late', () => {
    const bot = { larkAppId: 'app_late_topic', topicStartConfirm: true } as BotDefaultsRow;
    const unrelatedLateBody = { topicStartConfirm: false, autoStartOnNewTopic: true };

    expect(patchCardPrefsFromBody(bot, unrelatedLateBody, { autoStartOnNewTopic: true }).topicStartConfirm)
      .toBe(true);
    // The response to the topicStartConfirm write itself is authoritative.
    expect(patchCardPrefsFromBody(bot, { topicStartConfirm: false }, { topicStartConfirm: false }).topicStartConfirm)
      .toBe(false);
  });

  it('AutoStartControls saves and clears the status-card text separately from the kickoff message', async () => {
    const putCardPref = vi.fn(async () => ({ ok: true, status: 200, body: { ok: true } }));
    const defaultBody = 'Default: @{botName}';
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(createElement(AutoStartControls, {
        bot: { larkAppId: 'app_a', groupJoinStatusCardBodyDefault: defaultBody }, putCardPref,
      }));
    });
    activeRenderers.push(renderer);
    const input = () => renderer.root.findByProps({ 'data-input': 'groupJoinStatusCardBody' });
    const save = () => renderer.root.findByProps({ 'data-action': 'save-group-join-status-card-body' }).props.onClick();
    expect(input().props.value).toBe('');
    expect(input().props.placeholder).toBe(defaultBody);
    for (const body of ['Custom: @{botName}', '']) {
      act(() => input().props.onChange({ currentTarget: { value: body } }));
      await act(async () => { save(); });
      expect(putCardPref).toHaveBeenLastCalledWith({ groupJoinStatusCardBody: body });
      // The inline body action owns this result; the generic prompt action area
      // must not render a second copy in the non-flat layout.
      expect(renderer.root.findAllByProps({ 'data-auto-start-status': '' })).toHaveLength(0);
    }
  });

  it.each([
    ['the same field', { topicStartConfirm: true }, { topicStartConfirm: false }],
    ['a derived companion', { replyCardMode: 'unified' }, { disableStreamingCard: true }],
  ])('serializes %s writes and response application in request order', async (_label, firstPatch, secondPatch) => {
    const queues = new Map<string, Promise<void>>();
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const first = serializeCardPrefSave(queues, 'app_ordered', firstPatch, async () => {
      events.push('first:start');
      await firstGate;
      events.push('first:end');
      return 'first';
    });
    const second = serializeCardPrefSave(queues, 'app_ordered', secondPatch, async () => {
      events.push('second:start');
      return 'second';
    });

    await vi.waitFor(() => expect(events).toEqual(['first:start']));
    releaseFirst();
    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBe('second');
    expect(events).toEqual(['first:start', 'first:end', 'second:start']);
    expect(queues.size).toBe(0);
  });

  it('keeps the same field serialized across a keyed A→B→A card remount', async () => {
    const pending: Array<{ patch: any; resolve(response: Response): void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: any, init?: RequestInit) => {
      if (String(url).endsWith('/card-prefs') && init?.method === 'PUT') {
        let resolve!: (response: Response) => void;
        const promise = new Promise<Response>(done => { resolve = done; });
        pending.push({ patch: JSON.parse(String(init.body)), resolve });
        return promise;
      }
      return Promise.resolve(Response.json({}));
    }));

    let api: any;
    const initialRows = [
      { larkAppId: 'app_a', botName: 'A', brand: 'lark', online: true, cliId: 'claude-code', backendType: 'tmux', topicStartConfirm: false },
      { larkAppId: 'app_b', botName: 'B', brand: 'lark', online: true, cliId: 'claude-code', backendType: 'tmux', topicStartConfirm: false },
    ];
    const cardPrefSaveQueues = new Map<string, Promise<void>>();
    function Profile() {
      const [rows, setRows] = useState(initialRows);
      const [selected, setSelected] = useState('app_a');
      api = { rows, setRows, select: setSelected };
      const patchBot: PatchBot = (appId, change) => {
        setRows(current => current.map(row => row.larkAppId === appId
          ? typeof change === 'function' ? change(row) : { ...row, ...change }
          : row));
      };
      const bot = rows.find(row => row.larkAppId === selected)!;
      return createElement(BotDefaultsCard, {
        key: selected,
        bot,
        bots: rows,
        cliState: { options: [{ id: 'claude-code', label: 'Claude' }], ttadkModelDefault: '', ttadkModelSuggestions: [] },
        patchBot,
        cardPrefSaveQueues,
        brandEnabled: false,
        activeTab: 'common',
        onTabChange: () => {}, onLocate: () => {}, filterQuery: '', onFilterQuery: () => {},
        modifiedOnly: false, onModifiedOnly: () => {}, onClearFilter: () => {},
      });
    }

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(createElement(Profile)); });
    try {
      const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-topic-start-confirm' });
      const change = (checked: boolean) => toggle().props.onChange({ currentTarget: { checked }, target: { checked } });
      const flush = () => new Promise(resolve => setTimeout(resolve, 0));

      await act(async () => {
        change(true);
        await vi.waitFor(() => expect(pending).toHaveLength(1));
      });
      await act(async () => {
        api.select('app_b');
        api.setRows((rows: any[]) => rows.map(row => row.larkAppId === 'app_a' ? { ...row, topicStartConfirm: true } : row));
      });
      await act(async () => { api.select('app_a'); });
      expect(toggle().props.checked).toBe(true);

      await act(async () => { change(false); await flush(); });
      // The second write must wait for the first response even though the keyed
      // card was remounted. A card-local queue would issue it immediately here.
      expect(pending).toHaveLength(1);

      await act(async () => {
        pending[0]!.resolve(Response.json({ ok: true, topicStartConfirm: true }));
        await flush();
      });
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      await act(async () => {
        pending[1]!.resolve(Response.json({ ok: true, topicStartConfirm: false }));
        await flush();
      });

      expect(api.rows.find((row: any) => row.larkAppId === 'app_a').topicStartConfirm).toBe(false);
      expect(toggle().props.checked).toBe(false);
    } finally {
      for (const call of pending.splice(0)) call.resolve(Response.json({ ok: true }));
      await act(async () => renderer.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('keeps unrelated preference fields concurrent while an overlapping lane is pending', async () => {
    const queues = new Map<string, Promise<void>>();
    const events: string[] = [];
    let releaseTopic!: () => void;
    const topicGate = new Promise<void>(resolve => { releaseTopic = resolve; });
    const topic = serializeCardPrefSave(queues, 'app_parallel', { topicStartConfirm: true }, async () => {
      events.push('topic:start');
      await topicGate;
      events.push('topic:end');
    });
    const auto = serializeCardPrefSave(queues, 'app_parallel', { autoStartOnNewTopic: true }, async () => {
      events.push('auto:start');
    });

    await vi.waitFor(() => expect(events).toContain('auto:start'));
    releaseTopic();
    await Promise.all([topic, auto]);
    expect(queues.size).toBe(0);
  });

  it('does not roll back a newer authoritative same-bot value when the old save fails', async () => {
    let fail!: () => void;
    const putCardPref = vi.fn(() => new Promise<any>(resolve => {
      fail = () => resolve({ ok: false, status: 500, body: { error: 'old write failed' } });
    }));
    const element = (enabled: boolean) => createElement(AutoStartControls, {
      bot: { larkAppId: 'app_authoritative', topicStartConfirm: enabled }, putCardPref, flat: true,
    });
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(element(false)); });
    activeRenderers.push(renderer);
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-topic-start-confirm' });

    await act(async () => {
      toggle().props.onChange({ currentTarget: { checked: true }, target: { checked: true } });
    });
    await act(async () => { renderer.update(element(true)); });
    expect(toggle().props.checked).toBe(true);

    await act(async () => { fail(); });
    expect(toggle().props.checked).toBe(true);
  });

  it('rolls back to the last confirmed value when both overlapping saves fail', async () => {
    const topicWrites: Array<(value: unknown) => void> = [];
    const putCardPref = vi.fn((patch: any) => {
      if (Object.hasOwn(patch, 'topicStartConfirm')) {
        return new Promise(resolve => { topicWrites.push(resolve); });
      }
      return Promise.resolve({ ok: true, status: 200, body: { ok: true } });
    });
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(createElement(AutoStartControls, {
        bot: { larkAppId: 'app_double_failure', topicStartConfirm: false, autoStartOnNewTopic: false },
        putCardPref, flat: true,
      }));
    });
    activeRenderers.push(renderer);
    const toggle = () => renderer.root.findByProps({ 'data-action': 'toggle-topic-start-confirm' });
    const autoToggle = () => renderer.root.findByProps({ 'data-action': 'toggle-auto-topic' });

    await act(async () => {
      toggle().props.onChange({ currentTarget: { checked: true }, target: { checked: true } });
    });
    await act(async () => {
      autoToggle().props.onChange({ currentTarget: { checked: true }, target: { checked: true } });
    });
    await act(async () => {
      toggle().props.onChange({ currentTarget: { checked: false }, target: { checked: false } });
    });
    expect(topicWrites).toHaveLength(2);

    await act(async () => {
      topicWrites[1]!({ ok: false, status: 500, body: { error: 'newer write failed' } });
    });
    expect(toggle().props.checked).toBe(false);
    await act(async () => {
      topicWrites[0]!({ ok: false, status: 500, body: { error: 'older write failed' } });
    });
    expect(toggle().props.checked).toBe(false);
  });

  it('AutoStartControls discards an unsaved seed draft when switching Bot with identical default copy', () => {
    // Isolates the bot.larkAppId dependency of the seed-sync effect: the
    // dynamic default copy is unchanged across the switch, so only the Bot id
    // changes. Without that dependency the previous Bot's UNSAVED draft stays
    // in the editor and could later be saved into the next Bot.
    const putCardPref = vi.fn(async () => ({ ok: true, status: 200, body: { ok: true } }));
    const element = (appId: string, defaultSeed: string) => createElement(AutoStartControls, {
      bot: { larkAppId: appId, autoStartOnGroupJoinSeedDefault: defaultSeed },
      putCardPref,
    });
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(element('app_a', '默认文案')); });
    activeRenderers.push(renderer);
    const seedInput = () => renderer.root.findByProps({ 'data-input': 'autoJoinSeed' });

    act(() => seedInput().props.onChange({ currentTarget: { value: '只属于 A 的草稿' } }));
    expect(seedInput().props.value).toBe('只属于 A 的草稿');

    act(() => { renderer.update(element('app_b', '默认文案')); });
    expect(seedInput().props.value).toBe('默认文案');
  });
});

describe('SessionTagSection related-topics switch', () => {
  function renderSection(bot: Record<string, unknown>) {
    const calls: Array<{ url: string; body?: any }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: any, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      calls.push({ url: String(url), body });
      return { ok: true, status: 200, json: async () => ({ ok: true, sessionTag: body }) };
    }));
    const patchBot = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(createElement(SessionTagSection, {
        bot: { larkAppId: 'cli_session_tag_ui', ...bot } as any,
        patchBot,
      }));
    });
    activeRenderers.push(renderer);
    const relatedToggle = () => renderer.root.findByProps({ 'data-action': 'toggle-session-related-topics' });
    const masterToggle = () => renderer.root.findByProps({ 'data-action': 'toggle-session-tag' });
    const saveButton = () => renderer.root.findByProps({ 'data-action': 'save-session-tag' });
    return { renderer, patchBot, calls, relatedToggle, masterToggle, saveButton };
  }

  it('shows the saved related-topics value and disables the sub-switch while the master switch is off', () => {
    const h = renderSection({
      sessionTag: { enabled: false, optionsCommand: '', submitCommand: '', timeoutMs: 5000, relatedTopicsHint: true },
    });
    expect(h.masterToggle().props.checked).toBe(false);
    expect(h.relatedToggle().props.checked).toBe(true);
    expect(h.relatedToggle().props.disabled).toBe(true);
  });

  it('persists relatedTopicsHint when turned on and patches the row from the daemon echo', async () => {
    const h = renderSection({
      sessionTag: { enabled: true, optionsCommand: '/opt/session_tag.py options', submitCommand: '/opt/session_tag.py submit', timeoutMs: 4000 },
    });
    expect(h.relatedToggle().props.checked).toBe(false);
    expect(h.relatedToggle().props.disabled).toBe(false);
    await act(async () => { h.relatedToggle().props.onChange({ currentTarget: { checked: true } }); });
    expect(h.relatedToggle().props.checked).toBe(true);
    await act(async () => { await h.saveButton().props.onClick(); });
    const puts = h.calls.filter(call => call.url.endsWith('/api/bots/cli_session_tag_ui/session-tag'));
    expect(puts).toHaveLength(1);
    expect(puts[0].body).toMatchObject({
      enabled: true,
      relatedTopicsHint: true,
      optionsCommand: '/opt/session_tag.py options',
      submitCommand: '/opt/session_tag.py submit',
      timeoutMs: 4000,
    });
    expect(h.patchBot).toHaveBeenCalledWith('cli_session_tag_ui', {
      sessionTag: expect.objectContaining({ relatedTopicsHint: true }),
    });
  });

  it('sends relatedTopicsHint false when the sub-switch is unchecked', async () => {
    const h = renderSection({
      sessionTag: { enabled: true, optionsCommand: 'options-cmd', submitCommand: 'submit-cmd', timeoutMs: 5000, relatedTopicsHint: true },
    });
    await act(async () => { h.relatedToggle().props.onChange({ currentTarget: { checked: false } }); });
    await act(async () => { await h.saveButton().props.onClick(); });
    expect(h.calls.at(-1)?.body).toMatchObject({ enabled: true, relatedTopicsHint: false });
  });
});
