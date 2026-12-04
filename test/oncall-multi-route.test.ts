import React, { useState } from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  effectiveOncallPolicySnapshot,
  hasOncallGroupChat,
  nativeFormPolicyFingerprint,
  nativeFormPolicyMatches,
  normalizeOncallGroupPolicy,
  oncallGroupEnabled,
  oncallPrivateIntakeEnabled,
  resolveEffectiveOncallPolicy,
  type OncallGroupPolicy,
} from '../src/services/oncall-group-policy.js';
import { resolveOncallGroupTarget, saveOncallGroupTarget } from '../src/services/oncall-group-client.js';
import { OncallGroupSettings } from '../src/dashboard/web/bot-defaults-page.js';
import { SearchableGroupPicker } from '../src/dashboard/web/searchable-group-picker.js';

describe('oncall multi-route policy & target resolution', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('keeps legacy single-rule policy unchanged without routes', () => {
    const policy = normalizeOncallGroupPolicy({
      enabled: true,
      chatIds: ['oc_a'],
      privateIntakeChatIds: ['oc_a'],
      flowMode: 'classify',
      formDisplay: 'thread_card',
    });
    expect(policy.routes).toBeUndefined();
    expect(hasOncallGroupChat(policy, 'oc_a')).toBe(true);
    expect(oncallGroupEnabled(policy, 'oc_a')).toBe(true);
    expect(oncallPrivateIntakeEnabled(policy, 'oc_a')).toBe(true);
    expect(resolveEffectiveOncallPolicy(policy, 'oc_a')).toEqual(policy);
  });

  it('validates routes, enforces cross-route chat mutex, and syncs top-level union chatIds', () => {
    const policy = normalizeOncallGroupPolicy({
      enabled: true,
      chatIds: [],
      forwardMode: 'individual',
      formDisplay: 'thread_card',
      button: { timing: 'final', minTurns: 1 },
      routes: [
        {
          id: 'rule_1',
          name: '交易线',
          chatIds: ['oc_trade1', 'oc_trade2'],
          privateIntakeChatIds: ['oc_trade2'],
          target: { tenantId: 1001 },
          flowMode: 'classify',
          overrides: { formDisplay: 'native' },
        },
        {
          id: 'rule_2',
          name: '数据线',
          chatIds: ['oc_data1'],
          target: { tenantId: 2002, region: 'cn', typeId: 88 },
          flowMode: 'direct',
          overrides: { forwardMode: 'merge', button: { minTurns: 2 } },
        },
      ],
    });
    expect(policy.chatIds).toEqual(['oc_trade1', 'oc_trade2', 'oc_data1']);
    expect(policy.privateIntakeChatIds).toEqual(['oc_trade2']);
    expect(hasOncallGroupChat(policy, 'oc_data1')).toBe(true);
    expect(hasOncallGroupChat(policy, 'oc_other')).toBe(false);
    expect(oncallPrivateIntakeEnabled(policy, 'oc_trade2')).toBe(true);
    expect(oncallPrivateIntakeEnabled(policy, 'oc_data1')).toBe(false);

    const eff1 = resolveEffectiveOncallPolicy(policy, 'oc_trade1')!;
    expect(eff1.routeId).toBe('rule_1');
    expect(eff1.routeTarget).toEqual({ tenantId: 1001 });
    expect(eff1.formDisplay).toBe('native');
    const legacyFolded = normalizeOncallGroupPolicy({ enabled: true, chatIds: [], routes: [{ id: 'r_legacy', chatIds: ['oc_legacy'], target: { tenantId: 3003 }, flowMode: 'classify', overrides: { formDisplay: 'private_card' } }] });
    expect(resolveEffectiveOncallPolicy(legacyFolded, 'oc_legacy')?.formDisplay).toBe('thread_card');
    expect(eff1.forwardMode).toBe('individual');

    const eff2 = resolveEffectiveOncallPolicy(policy, 'oc_data1')!;
    expect(eff2.routeId).toBe('rule_2');
    expect(eff2.flowMode).toBe('direct');
    expect(eff2.forwardMode).toBe('merge');
    expect(eff2.button).toEqual({ timing: 'final', minTurns: 2 });
    expect(resolveEffectiveOncallPolicy(policy, 'oc_other')).toBeUndefined();

    expect(() => normalizeOncallGroupPolicy({
      enabled: true,
      chatIds: [],
      routes: [
        { id: 'r1', chatIds: ['oc_dup'], target: { tenantId: 1 }, flowMode: 'classify' },
        { id: 'r2', chatIds: ['oc_dup'], target: { tenantId: 2 }, flowMode: 'classify' },
      ],
    })).toThrow('同一群聊只能归属一条 Oncall 路由规则');

    expect(() => normalizeOncallGroupPolicy({
      enabled: true,
      chatIds: [],
      routes: [
        { id: 'r1', chatIds: ['oc_a'], privateIntakeChatIds: ['oc_b'], target: { tenantId: 1 }, flowMode: 'classify' },
        { id: 'r2', chatIds: ['oc_b'], target: { tenantId: 2 }, flowMode: 'classify' },
      ],
    })).toThrow('仅私聊处理群必须属于 Oncall 适用群');
  });

  it('enforces the global limit on derived route unions and keeps accepted policies reloadable', () => {
    const routes = (perRoute: number, privateIntake = false) => [0, 1].map(route => {
      const chatIds = Array.from({ length: perRoute }, (_, index) => `oc_r${route}g${index}`);
      return {
        id: `rule_${route}`, chatIds, target: { tenantId: route + 1 }, flowMode: 'classify',
        ...(privateIntake ? { privateIntakeChatIds: chatIds } : {}),
      };
    });
    const atLimit = normalizeOncallGroupPolicy({
      enabled: true, chatIds: [], privateIntakeChatIds: [], routes: routes(250, true),
    });
    expect(atLimit.chatIds).toHaveLength(500);
    expect(atLimit.privateIntakeChatIds).toHaveLength(500);
    expect(normalizeOncallGroupPolicy(atLimit)).toEqual(atLimit);

    // A legacy top-level empty array must not let an oversized derived union be
    // persisted successfully and rejected only after the next daemon restart.
    expect(() => normalizeOncallGroupPolicy({
      enabled: true, chatIds: [], privateIntakeChatIds: [], routes: routes(300),
    })).toThrow();
  });

  it('isolates policy snapshots and native form fingerprints across routes', () => {
    const base: OncallGroupPolicy = normalizeOncallGroupPolicy({
      enabled: true,
      chatIds: [],
      forwardMode: 'individual',
      formDisplay: 'thread_card',
      routes: [
        { id: 'rule_1', chatIds: ['oc_a'], target: { tenantId: 1001 }, flowMode: 'classify' },
        { id: 'rule_2', chatIds: ['oc_b'], target: { tenantId: 2002 }, flowMode: 'classify' },
      ],
    });
    const snapA = effectiveOncallPolicySnapshot(base, 'oc_a');
    const fpA = nativeFormPolicyFingerprint(base, 'oc_a')!;

    const editedB: OncallGroupPolicy = normalizeOncallGroupPolicy({
      ...base,
      routes: [
        base.routes![0],
        { id: 'rule_2', chatIds: ['oc_b', 'oc_c'], target: { tenantId: 3003 }, flowMode: 'direct' },
      ],
    });
    expect(effectiveOncallPolicySnapshot(editedB, 'oc_a')).toBe(snapA);
    expect(nativeFormPolicyMatches(editedB, fpA, 'oc_a')).toBe(true);
    expect(effectiveOncallPolicySnapshot(editedB, 'oc_b')).not.toBe(effectiveOncallPolicySnapshot(base, 'oc_b'));
  });

  it('resolves per-route target from policy.routes and falls back to legacy target store', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-multi-route-'));
    dirs.push(dir);
    saveOncallGroupTarget(dir, 'app_1', { tenantId: 99 });
    const env = { ONCALL_GROUP_ENDPOINT: 'https://oncall.example.test/chat/', ONCALL_EMAIL_DOMAIN: 'example.test' };

    const legacyPolicy = normalizeOncallGroupPolicy({ enabled: true, chatIds: ['oc_a'], flowMode: 'classify' });
    expect(resolveOncallGroupTarget(dir, 'app_1', legacyPolicy, 'oc_a', env)).toEqual({
      tenantId: 99, endpoint: 'https://oncall.example.test/chat/', emailDomain: 'example.test',
    });

    const multiPolicy = normalizeOncallGroupPolicy({
      enabled: true,
      chatIds: [],
      routes: [
        { id: 'r1', chatIds: ['oc_a'], target: { tenantId: 101 }, flowMode: 'classify' },
        { id: 'r2', chatIds: ['oc_b'], target: { tenantId: 202, region: 'cn', typeId: 7 }, flowMode: 'direct' },
      ],
    });
    expect(resolveOncallGroupTarget(dir, 'app_1', multiPolicy, 'oc_a', env).tenantId).toBe(101);
    expect(resolveOncallGroupTarget(dir, 'app_1', multiPolicy, 'oc_b', env)).toEqual({
      tenantId: 202, region: 'cn', typeId: 7, endpoint: 'https://oncall.example.test/chat/', emailDomain: 'example.test',
    });
    expect(() => resolveOncallGroupTarget(dir, 'app_1', multiPolicy, 'oc_missing', env)).toThrow('Oncall 业务目标尚未配置');
  });
});

describe('OncallGroupSettings multi-rule UI', () => {
  let renderer: TestRenderer.ReactTestRenderer;
  let fetcher: ReturnType<typeof vi.fn>;
  const response = (body: object, status = 200) => new Response(JSON.stringify({ ok: status === 200, ...body }), { status });

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => 'csrf-token' }) });
    fetcher = vi.fn(async (url: string, options?: RequestInit) => {
      if (url === '/api/oncall-identity') return response({ appId: '', brand: 'feishu', appSecretConfigured: false });
      if (url.startsWith('/api/oncall-connection')) return response({ endpoint: 'https://oncall.example.test/chat/', emailDomain: 'example.test' });
      if (url === '/api/oncall-service-secret') return response({ configured: true, secret: 'shared-secret' });
      if (url.endsWith('/oncall-group')) return response({ oncallGroup: JSON.parse(options!.body as string).oncallGroup });
      if (url.endsWith('/check')) {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        return response({ tenantName: `业务线${body.tenantId ?? 12}`, regions: ['cn'] });
      }
      return response({
        target: { tenantId: 12 },
        tenantName: '核心业务线',
        connectionReady: true,
        credentialActive: true,
        connectionOk: true,
        routeTargets: {
          '12': { tenantName: '核心业务线', connectionOk: true },
          '34': { tenantName: '数据业务线', connectionOk: true },
        },
      });
    });
    vi.stubGlobal('fetch', fetcher);
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    vi.unstubAllGlobals();
  });

  async function renderUI(initialPolicy: OncallGroupPolicy) {
    function Host() {
      const [bot, setBot] = useState({ larkAppId: 'app', replyCardMode: 'unified', oncallGroup: initialPolicy });
      return React.createElement(OncallGroupSettings, {
        bot: bot as any,
        active: true,
        chats: [
          { chatId: 'oc_group1', name: '交易群' },
          { chatId: 'oc_group2', name: '数据群' },
        ],
        patchBot: (_id, patch) => setBot(previous => ({ ...previous, ...patch } as typeof previous)),
      });
    }
    await act(async () => { renderer = TestRenderer.create(React.createElement(Host)); });
  }

  it('adds a second rule, enforces disabledGroups mutex, saves routes[], checks per-rule connection, and restores legacy format on delete', async () => {
    await renderUI({ enabled: true, chatIds: ['oc_group1'], flowMode: 'classify', formDisplay: 'thread_card', button: { timing: 'first', minTurns: 1 } });

    const addBtn = renderer.root.findAllByType('button').find(b => b.props.children === '+ 添加规则')!;
    act(() => addBtn.props.onClick());

    // Rule 2 picker marks oc_group1 as disabled (already used by rule 1)
    const pickers = renderer.root.findAllByType(SearchableGroupPicker);
    const rule2ChatPicker = pickers.find(p => p.props.label === '规则 2 生效群')!;
    expect(rule2ChatPicker.props.disabledGroups).toEqual({ oc_group1: '已在「规则 1」使用' });

    // Configure rule 2: pick oc_group2, tenantId 34, override forwardMode = merge
    act(() => rule2ChatPicker.props.onChange(['oc_group2']));
    const rule2TenantInput = renderer.root.findByProps({ name: 'tenantId-rule_2' });
    act(() => rule2TenantInput.props.onChange({ currentTarget: { value: '34' } }));
    const rule2Forward = renderer.root.findByProps({ dataInput: 'oncallRuleForwardMode-rule_2' });
    act(() => rule2Forward.props.onChange('merge'));

    const saveBtn = renderer.root.findAllByType('button').find(b => b.props.className === 'primary')!;
    expect(saveBtn.props.disabled).toBe(false);
    await act(async () => { saveBtn.props.onClick(); });

    const groupPut = fetcher.mock.calls.filter(([u, o]) => o?.method === 'PUT' && u.endsWith('/oncall-group')).at(-1)!;
    const saved = JSON.parse(groupPut[1].body as string).oncallGroup as OncallGroupPolicy;
    expect(saved.chatIds).toEqual(['oc_group1', 'oc_group2']);
    expect(saved.routes).toHaveLength(2);
    expect(saved.routes![0]).toMatchObject({ id: 'rule_1', chatIds: ['oc_group1'], target: { tenantId: 12 }, flowMode: 'classify' });
    expect(saved.routes![1]).toMatchObject({ id: 'rule_2', chatIds: ['oc_group2'], target: { tenantId: 34 }, flowMode: 'classify', overrides: { forwardMode: 'merge' } });

    // Check connection on rule 2 passes { tenantId: 34 }
    const checkButtons = renderer.root.findAllByType('button').filter(b => b.props.children === '检测连接');
    expect(checkButtons).toHaveLength(2);
    await act(async () => { checkButtons[1].props.onClick(); });
    const checkCall = fetcher.mock.calls.filter(([u]) => u.endsWith('/check')).at(-1)!;
    expect(JSON.parse(checkCall[1].body as string)).toEqual({ tenantId: 34 });

    // Delete rule 2 -> restores single-rule legacy format without routes
    const deleteButtons = renderer.root.findAllByType('button').filter(b => b.props.children === '删除');
    act(() => deleteButtons[1].props.onClick());
    const saveBtn2 = renderer.root.findAllByType('button').find(b => b.props.className === 'primary')!;
    await act(async () => { saveBtn2.props.onClick(); });
    const restorePut = fetcher.mock.calls.filter(([u, o]) => o?.method === 'PUT' && u.endsWith('/oncall-group')).at(-1)!;
    const restored = JSON.parse(restorePut[1].body as string).oncallGroup as OncallGroupPolicy;
    expect(restored.routes).toBeUndefined();
    expect(restored.chatIds).toEqual(['oc_group1']);
  });

  it('shows and edits overrides on a single persisted route without requiring a legacy target', async () => {
    const initial = normalizeOncallGroupPolicy({
      enabled: true, chatIds: [], forwardMode: 'individual', formDisplay: 'thread_card',
      routes: [{ id: 'rule_1', chatIds: ['oc_group1'], target: { tenantId: 12 }, flowMode: 'classify', overrides: { forwardMode: 'none' } }],
    });
    const respond = fetcher.getMockImplementation()!;
    fetcher.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url.endsWith('/oncall-target') && (options?.method ?? 'GET') === 'GET') return response({
        target: null, connectionReady: true, credentialActive: true,
        routeTargets: { '12': { tenantName: '核心业务线', connectionOk: true } },
      });
      return respond(url, options);
    });
    await renderUI(initial);

    expect(renderer.root.findByProps({ dataInput: 'oncallForwardMode' }).props.value).toBe('individual');
    const advanced = renderer.root.findByProps({ className: 'bd-oncall-rule-overrides' });
    expect(advanced.findByProps({ className: 'bd-oncall-summary-meta' }).children.join('')).not.toBe('默认');
    const override = renderer.root.findByProps({ dataInput: 'oncallRuleForwardMode-rule_1' });
    expect(override.props.value).toBe('none');
    const check = renderer.root.findAllByType('button').find(button => button.props.children === '检测连接')!;
    expect(check.props.disabled).toBe(false);
    await act(async () => { check.props.onClick(); });
    const checkCall = fetcher.mock.calls.filter(([url]) => url.endsWith('/check')).at(-1)!;
    expect(JSON.parse(checkCall[1].body as string)).toEqual({ tenantId: 12 });

    act(() => override.props.onChange('merge'));
    let save = renderer.root.findAllByType('button').find(button => button.props.className === 'primary')!;
    expect(save.props.disabled).toBe(false);
    await act(async () => { save.props.onClick(); });
    let put = fetcher.mock.calls.filter(([url, options]) => options?.method === 'PUT' && url.endsWith('/oncall-group')).at(-1)!;
    const saved = JSON.parse(put[1].body as string).oncallGroup as OncallGroupPolicy;
    expect(saved.routes).toHaveLength(1);
    expect(saved.routes![0].overrides?.forwardMode).toBe('merge');
    expect(resolveEffectiveOncallPolicy(saved, 'oc_group1')?.forwardMode).toBe('merge');

    // Removing the last override deliberately returns to the old flat shape.
    act(() => renderer.root.findByProps({ dataInput: 'oncallRuleForwardMode-rule_1' }).props.onChange(''));
    save = renderer.root.findAllByType('button').find(button => button.props.className === 'primary')!;
    await act(async () => { save.props.onClick(); });
    put = fetcher.mock.calls.filter(([url, options]) => options?.method === 'PUT' && url.endsWith('/oncall-group')).at(-1)!;
    const flattened = JSON.parse(put[1].body as string).oncallGroup as OncallGroupPolicy;
    expect(flattened.routes).toBeUndefined();
    expect(flattened.forwardMode).toBe('individual');
  });
});
