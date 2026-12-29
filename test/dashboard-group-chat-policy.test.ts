import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GroupChatPolicyBotSection } from '../src/dashboard/web/group-chat-policy-bot-section.js';
import { GroupChatPolicyRow } from '../src/dashboard/web/group-chat-policy-row.js';
import { summarizeBotSettings } from '../src/dashboard/web/group-settings-summary.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { botDefaultsPayload, sparseOverridesFromRawBotConfig } from '../src/dashboard/bot-payload.js';
import { BOT_PROXY_ROUTES } from '../src/dashboard/daemon-proxy-routes.js';
import { setGroupChatPolicyForGroup, type GroupsActionDeps } from '../src/dashboard/groups-action-helpers.js';
import { resolveGroupChatPolicy } from '../src/core/group-chat-policy.js';
import {
  getBot,
  loadBotConfigs,
  registerBot,
} from '../src/bot-registry.js';
import {
  getBotGroupChatPolicy,
  getChatGroupChatPolicyState,
  updateBotGroupChatPolicy,
  updateChatGroupChatPolicy,
  type ChatGroupChatPolicyState,
} from '../src/services/group-chat-policy-store.js';
import { config } from '../src/config.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const trZh = createDashboardTranslator('zh');

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Dashboard proxy, payload & summary integration for groupChatPolicy', () => {
  it('registers PUT /api/bots/:appId/group-chat-policy in BOT_PROXY_ROUTES', () => {
    const route = BOT_PROXY_ROUTES.find(r => r.method === 'PUT' && r.path.test('/api/bots/cli_alpha/group-chat-policy'));
    expect(route).toBeDefined();
    expect(route?.upstream).toBe('/api/bot-group-chat-policy');
  });

  it('proxies setGroupChatPolicyForGroup and invalidates groups snapshot only on ok:true', async () => {
    const proxyToDaemon = vi.fn(async () => new Response(JSON.stringify({ ok: true, override: { humans: 'open' } })));
    const invalidateGroups = vi.fn();
    const deps = { proxyToDaemon, invalidateGroups } as unknown as GroupsActionDeps;

    const ok = await setGroupChatPolicyForGroup('oc_g1', 'cli_alpha', '{"humans":"open"}', deps);
    expect(ok.status).toBe(200);
    expect(proxyToDaemon).toHaveBeenCalledWith(
      'cli_alpha',
      '/api/group-chat-policy/oc_g1',
      expect.objectContaining({ method: 'PUT', body: '{"humans":"open"}' }),
    );
    expect(invalidateGroups).toHaveBeenCalledOnce();

    proxyToDaemon.mockResolvedValue(new Response(JSON.stringify({ ok: false, error: 'session_group_not_configurable' }), { status: 409 }));
    const fail = await setGroupChatPolicyForGroup('oc_sg', 'cli_alpha', '{"humans":"open"}', deps);
    expect(fail.status).toBe(409);
    expect(invalidateGroups).toHaveBeenCalledOnce();
  });

  it('preserves groupChatPolicy across online botDefaultsPayload and offline sparseOverridesFromRawBotConfig', () => {
    const sample = { humans: 'open' as const, bots: 'open' as const, botRounds: { mode: 'confirm' as const, maxRounds: 10 } };
    const online = botDefaultsPayload({ larkAppId: 'cli_a', botName: 'A' }, { groupChatPolicy: sample });
    expect((online as any).groupChatPolicy).toEqual(sample);

    const offline = sparseOverridesFromRawBotConfig({ groupChatPolicy: sample });
    expect(offline.groupChatPolicy).toEqual(sample);

    // Malformed hand-edited disk data degrades safely to null
    expect(sparseOverridesFromRawBotConfig({ groupChatPolicy: { humans: 'invalid' } }).groupChatPolicy).toBeNull();
  });

  it('summarizes chatPolicy matrix cell tones and labels accurately', () => {
    const inheritedDefault: ChatGroupChatPolicyState = {
      chatId: 'oc_1',
      override: null,
      botDefault: null,
      resolved: resolveGroupChatPolicy(undefined, 'oc_1'),
      isSessionGroup: false,
      legacyWholeChatGranted: false,
      isOncallChat: false,
      botLoopBreaker: { enabled: true, limit: 100 },
    };
    expect(summarizeBotSettings({ larkAppId: 'cli_a', inChat: true, groupChatPolicy: inheritedDefault }, trZh).chatPolicy.tone)
      .toBe('off');

    const chatOverride: ChatGroupChatPolicyState = {
      chatId: 'oc_1',
      override: { humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 10 } },
      botDefault: null,
      resolved: resolveGroupChatPolicy({
        chatGroupChatPolicies: { oc_1: { humans: 'open', bots: 'open', botRounds: { mode: 'confirm', maxRounds: 10 } } },
      }, 'oc_1'),
      isSessionGroup: false,
      legacyWholeChatGranted: false,
      isOncallChat: false,
      botLoopBreaker: { enabled: true, limit: 100 },
    };
    const cell = summarizeBotSettings({ larkAppId: 'cli_a', inChat: true, groupChatPolicy: chatOverride }, trZh).chatPolicy;
    expect(cell.tone).toBe('on');
    expect(cell.text).toContain('10');
  });
});

describe('Dashboard React UI components — end-to-end persistence via real local HTTP mock server', () => {
  let tmpDir: string;
  let botsPath: string;
  let origBotsConfig: string | undefined;
  let origDataDir: string;
  let server: Server;
  let baseUrl: string;
  let inFlight: Set<Promise<unknown>>;

  async function drainHttp(): Promise<void> {
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
    await new Promise(resolve => setTimeout(resolve, 0));
  }

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'botmux-gcp-ui-'));
    botsPath = join(tmpDir, 'bots.json');
    origBotsConfig = process.env.BOTS_CONFIG;
    origDataDir = config.session.dataDir;
    process.env.BOTS_CONFIG = botsPath;
    config.session.dataDir = tmpDir;

    writeFileSync(botsPath, JSON.stringify([
      {
        name: 'Alpha',
        larkAppId: 'cli_alpha',
        larkAppSecret: 'sec_a',
        cliId: 'claude-code',
        allowedUsers: ['ou_owner_a'],
        allowedChatGroups: ['oc_legacy'],
      },
    ], null, 2));
    for (const b of loadBotConfigs()) {
      registerBot(b);
      const st = getBot(b.larkAppId);
      st.config = b;
      st.resolvedAllowedUsers = [...(b.allowedUsers ?? [])];
    }

    // Real in-process HTTP server exercising the exact store handlers
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const url = req.url ?? '/';
      res.setHeader('content-type', 'application/json');

      const botMatch = url.match(/^\/api\/bots\/([^/]+)\/group-chat-policy$/);
      if (req.method === 'PUT' && botMatch) {
        const appId = decodeURIComponent(botMatch[1]);
        const patch = Object.prototype.hasOwnProperty.call(body, 'groupChatPolicy')
          ? (body.groupChatPolicy === null ? { clear: true } : body.groupChatPolicy)
          : body;
        const r = await updateBotGroupChatPolicy(appId, patch);
        res.statusCode = r.ok ? 200 : (r.status ?? 400);
        res.end(JSON.stringify(r.ok ? { ok: true, groupChatPolicy: r.groupChatPolicy, resolved: r.resolved } : { ok: false, error: r.reason }));
        return;
      }

      const chatMatch = url.match(/^\/api\/groups\/([^/]+)\/chat-policy\/([^/]+)$/);
      if (req.method === 'PUT' && chatMatch) {
        const chatId = decodeURIComponent(chatMatch[1]);
        const appId = decodeURIComponent(chatMatch[2]);
        const r = await updateChatGroupChatPolicy(appId, chatId, body);
        res.statusCode = r.ok ? 200 : r.reason === 'session_group_not_configurable' ? 409 : 400;
        res.end(JSON.stringify(r.ok ? { ok: true, chatId, ...r.state } : { ok: false, error: r.reason }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('failed to bind test server');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    // Route relative `/api/...` fetch calls from the React components to our real HTTP server
    inFlight = new Set();
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const target = typeof input === 'string' && input.startsWith('/') ? `${baseUrl}${input}` : input;
      const p = realFetch(target, init).finally(() => inFlight.delete(p));
      inFlight.add(p);
      return p;
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    config.session.dataDir = origDataDir;
    if (origBotsConfig === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = origBotsConfig;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('GroupChatPolicyBotSection saves, validates maxRounds, persists to bots.json, and resets to system defaults', async () => {
    let currentBot: any = {
      larkAppId: 'cli_alpha',
      botName: 'Alpha',
      groupChatPolicy: null,
      botLoopBreakerDefault: { enabled: true, limit: 100 },
    };
    const patchBot = vi.fn((_appId: string, patch: any) => {
      currentBot = { ...currentBot, ...patch };
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(GroupChatPolicyBotSection, { bot: currentBot, patchBot }));
    });
    try {
      const humansSelect = () => renderer.root.find(n => n.props['data-gcp-field'] === 'humans');
      const botsSelect = () => renderer.root.find(n => n.props['data-gcp-field'] === 'bots');
      const roundsSelect = () => renderer.root.find(n => n.props['data-gcp-field'] === 'botRoundsMode');

      // Enable free talk for humans and bots + confirm every 10 rounds
      await act(async () => { humansSelect().props.onChange({ currentTarget: { value: 'open' } }); await drainHttp(); });
      await act(async () => { renderer.update(React.createElement(GroupChatPolicyBotSection, { bot: currentBot, patchBot })); });
      await act(async () => { botsSelect().props.onChange({ currentTarget: { value: 'open' } }); await drainHttp(); });
      await act(async () => { renderer.update(React.createElement(GroupChatPolicyBotSection, { bot: currentBot, patchBot })); });
      await act(async () => { roundsSelect().props.onChange({ currentTarget: { value: 'confirm' } }); await drainHttp(); });
      await act(async () => { renderer.update(React.createElement(GroupChatPolicyBotSection, { bot: currentBot, patchBot })); });

      expect(getBotGroupChatPolicy('cli_alpha')).toEqual({
        humans: 'open',
        bots: 'open',
        botRounds: { mode: 'confirm', maxRounds: 10 },
      });

      // Update maxRounds to 15 via input + save button
      const maxInput = () => renderer.root.find(n => n.props['data-gcp-field'] === 'botRoundsMax');
      await act(async () => { maxInput().props.onChange({ currentTarget: { value: '15' } }); });
      const saveBtn = renderer.root.find(n => n.props['data-gcp-action'] === 'save-rounds');
      await act(async () => { saveBtn.props.onClick(); await drainHttp(); });
      await act(async () => { renderer.update(React.createElement(GroupChatPolicyBotSection, { bot: currentBot, patchBot })); });

      expect(getBotGroupChatPolicy('cli_alpha')?.botRounds).toEqual({ mode: 'confirm', maxRounds: 15 });

      // Invalid value (0) disables save button
      await act(async () => { maxInput().props.onChange({ currentTarget: { value: '0' } }); });
      expect(renderer.root.find(n => n.props['data-gcp-action'] === 'save-rounds').props.disabled).toBe(true);

      // Clear / reset to system default
      const clearBtn = renderer.root.find(n => n.props['data-gcp-action'] === 'clear');
      await act(async () => { clearBtn.props.onClick(); await drainHttp(); });
      expect(getBotGroupChatPolicy('cli_alpha')).toBeNull();
    } finally {
      await act(async () => renderer.unmount());
    }
  });

  it('GroupChatPolicyRow supports reverse override, provenance display, clear inheritance, legacy badges, and session-group lock', async () => {
    // Configure bot default as open + confirm(10)
    await updateBotGroupChatPolicy('cli_alpha', {
      humans: 'open',
      bots: 'open',
      botRounds: { mode: 'confirm', maxRounds: 10 },
    });

    const initialState = getChatGroupChatPolicyState('cli_alpha', 'oc_legacy');
    const onSaved = vi.fn(async () => undefined);
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(GroupChatPolicyRow, {
        chatId: 'oc_legacy',
        appId: 'cli_alpha',
        botName: 'Alpha',
        state: initialState,
        onSaved,
      }));
    });
    try {
      // Legacy allowedChatGroups badge is visible and read-only
      expect(renderer.root.find(n => n.props['data-chat-policy-legacy'] === 'allowedChatGroups')).toBeDefined();
      expect(renderer.root.find(n => n.props['data-chat-policy-breaker'] === '')).toBeDefined();

      // Reverse override: revert humans from bot default 'open' back to 'restricted'
      const humansSelect = () => renderer.root.find(n => n.props['data-chat-policy-field'] === 'humans');
      expect(humansSelect().props.value).toBe('inherit');
      await act(async () => { humansSelect().props.onChange({ currentTarget: { value: 'restricted' } }); await drainHttp(); });

      const afterReverse = getChatGroupChatPolicyState('cli_alpha', 'oc_legacy');
      expect(afterReverse.override?.humans).toBe('restricted');
      expect(afterReverse.resolved.humans.effective).toBe('restricted');
      expect(afterReverse.resolved.humans.source).toBe('chat');
      // bots still inherits bot default 'open'
      expect(afterReverse.resolved.bots.effective).toBe('open');
      expect(afterReverse.resolved.bots.source).toBe('bot');
      // Legacy allowedChatGroups was NOT erased!
      expect(afterReverse.legacyWholeChatGranted).toBe(true);

      // Clear button restores inheritance
      const clearBtn = renderer.root.find(n => n.props['data-chat-policy-action'] === 'clear');
      await act(async () => { clearBtn.props.onClick(); await drainHttp(); });
      const afterClear = getChatGroupChatPolicyState('cli_alpha', 'oc_legacy');
      expect(afterClear.override).toBeNull();
      expect(afterClear.resolved.humans.effective).toBe('open');
      expect(afterClear.resolved.humans.source).toBe('bot');
    } finally {
      await act(async () => renderer.unmount());
    }

    // Session group renders disabled explanation without selects
    let sgRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      sgRenderer = TestRenderer.create(React.createElement(GroupChatPolicyRow, {
        chatId: 'oc_sg',
        appId: 'cli_alpha',
        botName: 'Alpha',
        sessionGroup: true,
        onSaved,
      }));
    });
    try {
      expect(sgRenderer.root.findAllByType('select')).toHaveLength(0);
      expect(sgRenderer.root.find(n => n.props['data-session-group'] === 'true')).toBeDefined();
    } finally {
      await act(async () => sgRenderer.unmount());
    }
  });
});
