import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { zh } from '../src/dashboard/web/i18n-zh.js';
import { en } from '../src/dashboard/web/i18n-en.js';
import { ui } from '../src/dashboard/web/ui.js';
import { createWorkbenchApi } from '../src/dashboard/web/agent-workbench-api.js';
import { PREVIEW_OVERLAY_SECURITY_NOTICE } from '../src/dashboard/preview-interaction.js';
import { DutySessionsPage } from '../src/dashboard/web/duty-sessions-page.js';
import { PrivateGuidancePanel } from '../src/dashboard/web/private-guidance-panel.js';
import { AgentWorkbenchView } from '../src/dashboard/web/agent-workbench-view.js';
import { AgentWorkbenchDockView } from '../src/dashboard/web/agent-workbench-dock-view.js';
import { TerminalPane, WebPane, WorkbenchInfo } from '../src/dashboard/web/agent-workbench-panes.js';
import {
  WORKBENCH_GROUP_DIMENSIONS,
  attentionSummary,
  groupWorkbenchSessionsForDimension,
  workbenchGroupDimensionLabel,
  workbenchWorkspaceBucket,
  workbenchWorkspaceDetail,
  type WorkbenchSessionRow,
} from '../src/dashboard/web/agent-workbench-model.js';
import type { WorkbenchApi } from '../src/dashboard/web/agent-workbench-api.js';
import type { WorkbenchCapabilities } from '../src/dashboard/web/agent-workbench-capabilities.js';
import { UserBridgeComposer } from '../src/dashboard/web/session-history/UserBridgeComposer.js';
import {
  EmojiPanel,
  FormatToolbar,
  LinkPopover,
  MentionPanel,
} from '../src/dashboard/web/session-history/UserBridgePanels.js';
import {
  AssistantComposer,
  AssistantQueueStrip,
  type AssistantHistory,
} from '../src/dashboard/web/session-history/AssistantComposer.js';
import { FeishuReactionBar } from '../src/dashboard/web/session-history/FeishuReactionBar.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const CJK_RE = /[\u4e00-\u9fff]/;

const FULL_CAPS: WorkbenchCapabilities = { canLocate: true, canControl: true, canInteract: true };

const mockWorkbenchApi: WorkbenchApi = {
  getTerminalControl: async () => ({ mode: 'readonly', owned: false }),
  takeoverTerminal: async () => ({ mode: 'controlled', owned: true, expiresAt: Date.now() + 60_000 }),
  releaseTerminal: async () => ({ mode: 'readonly', owned: false }),
  getPreviewInteraction: async () => ({ mode: 'preview', label: 'PREVIEW', securityNotice: '' }),
  unlockPreview: async () => ({ mode: 'interactive', label: 'INTERACTIVE', securityNotice: '', idleExpiresAt: Date.now() + 60_000 }),
  touchPreview: async () => ({ mode: 'interactive', label: 'INTERACTIVE', securityNotice: '', idleExpiresAt: Date.now() + 60_000 }),
  lockPreview: async () => ({ mode: 'preview', label: 'PREVIEW', securityNotice: '' }),
  getH5Context: async () => null,
  getTerminalViewLink: async () => null,
  locateSession: async () => {},
  getStandingLink: async () => null,
};

function sampleSession(patch: Partial<WorkbenchSessionRow> = {}): WorkbenchSessionRow {
  return {
    sessionId: 'sess-i18n-1',
    status: 'working',
    title: 'Deploy API service',
    botName: 'Builder',
    cliId: 'codex',
    chatId: 'oc_group_1',
    chatType: 'group',
    chatDisplayName: 'Ops Group',
    scope: 'thread',
    privateGuidanceAllowed: true,
    webPort: 9000,
    proxyPort: 8080,
    lastMessageAt: 1_700_000_000_000,
    ...patch,
  };
}

function textOf(node: ReactTestInstance | string): string {
  if (typeof node === 'string') return node;
  return node.children.map(child => textOf(child as ReactTestInstance | string)).join('');
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
}

function extractPlaceholders(template: string): string[] {
  return [...new Set([...template.matchAll(/\{(\w+)\}/g)].map(match => match[1]))].sort();
}

describe('PR #6106 Workbench, Duty Sessions & Web Chat Bridge i18n', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  const localeStorage = new Map<string, string>();

  function setTestLocale(locale: 'zh' | 'en'): void {
    const prevWindow = (globalThis as any).window;
    const prevDocument = (globalThis as any).document;
    if (!prevWindow) {
      (globalThis as any).window = {
        localStorage: {
          getItem: (key: string) => localeStorage.get(key) ?? null,
          setItem: (key: string, value: string) => { localeStorage.set(key, value); },
          removeItem: (key: string) => { localeStorage.delete(key); },
        },
      };
    }
    if (!prevDocument?.documentElement) {
      (globalThis as any).document = {
        ...(prevDocument ?? {}),
        documentElement: { lang: 'zh-CN' },
      };
    }
    try {
      ui.setLocale(locale);
    } finally {
      if (!prevWindow) delete (globalThis as any).window;
      if (!prevDocument?.documentElement) {
        if (prevDocument === undefined) delete (globalThis as any).document;
        else (globalThis as any).document = prevDocument;
      }
    }
  }

  beforeEach(() => {
    localeStorage.clear();
    vi.stubGlobal('location', { pathname: '/', search: '', hash: '' });
    vi.stubGlobal('document', {
      documentElement: { lang: 'zh-CN', setAttribute: () => {}, removeAttribute: () => {}, dataset: {} },
      querySelector: (selector: string) => (
        selector === 'meta[name="botmux-csrf"]'
          ? { getAttribute: () => 'csrf-test-token' }
          : null
      ),
      hidden: false,
    });
    setTestLocale('zh');
  });

  afterEach(async () => {
    if (renderer) {
      await act(async () => renderer!.unmount());
      renderer = undefined;
    }
    setTestLocale('zh');
    vi.unstubAllGlobals();
  });

  it('maintains 100% 1:1 key and interpolation placeholder parity between i18n-zh and i18n-en', () => {
    const zhKeys = Object.keys(zh).sort();
    const enKeys = Object.keys(en).sort();
    expect(enKeys).toEqual(zhKeys);

    const scopedPrefixes = ['dutySessions.', 'privateGuidance.', 'workbench.', 'bridge.', 'assistant.'];
    const scopedKeys = zhKeys.filter(key => scopedPrefixes.some(prefix => key.startsWith(prefix)));
    expect(scopedKeys.length).toBeGreaterThan(150);

    for (const key of scopedKeys) {
      const zhVal = zh[key as keyof typeof zh];
      const enVal = en[key as keyof typeof en];
      expect(typeof zhVal, `zh[${key}]`).toBe('string');
      expect(typeof enVal, `en[${key}]`).toBe('string');
      expect(zhVal.trim().length, `empty zh[${key}]`).toBeGreaterThan(0);
      expect(enVal.trim().length, `empty en[${key}]`).toBeGreaterThan(0);
      expect(CJK_RE.test(enVal), `unexpected CJK in en[${key}]: ${enVal}`).toBe(false);
      expect(extractPlaceholders(enVal), `placeholder mismatch for ${key}`).toEqual(extractPlaceholders(zhVal));
    }
  });

  it('localizes agent-workbench-model labels in both zh and en while keeping stable group keys', () => {
    const now = new Date(2026, 0, 15, 12, 0, 0, 0).getTime();
    const rows: WorkbenchSessionRow[] = [
      sampleSession({ sessionId: 's-attn', pendingRepo: true }),
      sampleSession({ sessionId: 's-active', botName: '', chatDisplayName: '', chatId: '', workingDir: '/tmp/app', lastMessageAt: now - 60_000 }),
      sampleSession({ sessionId: 's-closed', status: 'closed', chatType: 'p2p', lastMessageAt: now - 10 * 86_400_000 }),
    ];

    setTestLocale('zh');
    expect(attentionSummary(rows[0])).toBe('需要选择仓库');
    expect(WORKBENCH_GROUP_DIMENSIONS.map(d => workbenchGroupDimensionLabel(d.value))).toEqual([
      '状态', '机器人', '会话位置', '类型', 'CLI', '活跃时间', 'Worktree',
    ]);
    expect(groupWorkbenchSessionsForDimension(rows, { dimension: 'status', now }).map(g => g.label)).toEqual([
      '待你处理', '进行中', '最近',
    ]);
    expect(workbenchWorkspaceBucket(rows[1]).label).toContain('未识别工作区');
    expect(workbenchWorkspaceDetail(rows[1])).toContain('来源未识别');

    setTestLocale('en');
    expect(attentionSummary(rows[0])).toBe('Repository selection required');
    expect(WORKBENCH_GROUP_DIMENSIONS.map(d => workbenchGroupDimensionLabel(d.value))).toEqual([
      'Status', 'Bot', 'Chat', 'Type', 'CLI', 'Activity', 'Worktree',
    ]);
    const enStatusGroups = groupWorkbenchSessionsForDimension(rows, { dimension: 'status', now });
    expect(enStatusGroups.map(g => g.key)).toEqual(['needs-you', 'active', 'recent']);
    expect(enStatusGroups.map(g => g.label)).toEqual(['Needs you', 'Active', 'Recent']);
    const enTimeGroups = groupWorkbenchSessionsForDimension(rows, { dimension: 'time', now });
    expect(enTimeGroups.map(g => g.label)).toEqual(['Needs you', 'Today', 'Earlier']);
    const enBotGroups = groupWorkbenchSessionsForDimension(rows, { dimension: 'bot', now });
    expect(enBotGroups.map(g => g.label)).toContain('Unknown bot');
    expect(workbenchWorkspaceBucket(rows[1]).label).toContain('Unrecognized workspace');
    expect(workbenchWorkspaceDetail(rows[1])).toContain('Source unknown');
  });

  it('keeps every dynamic group key identical across zh and en so collapsed prefs survive locale switch', () => {
    const now = new Date(2026, 0, 15, 12, 0, 0, 0).getTime();
    const rows: WorkbenchSessionRow[] = [
      sampleSession({ sessionId: 'k-thread', scope: 'thread', chatType: 'group', botName: 'Builder', chatDisplayName: 'Ops Group', lastMessageAt: now - 60_000 }),
      sampleSession({ sessionId: 'k-group', scope: 'chat', chatType: 'group', botName: 'Reviewer', chatDisplayName: 'Release Group', lastMessageAt: now - 2 * 86_400_000 }),
      sampleSession({ sessionId: 'k-p2p', scope: 'p2p', chatType: 'p2p', botName: '', chatId: '', chatDisplayName: '', lastMessageAt: now - 8 * 86_400_000 }),
      sampleSession({ sessionId: 'k-nobin', botName: '', chatId: '', chatDisplayName: '', workingDir: '/tmp/app', lastMessageAt: now - 30 * 60_000 }),
    ];
    const dimensions = ['status', 'bot', 'chat', 'kind', 'cli', 'time', 'worktree'] as const;
    const keysByLocale = (locale: 'zh' | 'en') => {
      setTestLocale(locale);
      return Object.fromEntries(dimensions.map(dimension => [
        dimension,
        groupWorkbenchSessionsForDimension(rows, { dimension, now }).map(group => group.key),
      ]));
    };
    const zhKeys = keysByLocale('zh');
    const enKeys = keysByLocale('en');
    for (const dimension of dimensions) {
      expect(enKeys[dimension], `${dimension} keys must not be localized`).toEqual(zhKeys[dimension]);
    }
    // Pin the stable suffixes the persistence layer stores: Chinese bucket
    // literals stay the key; only labels are translated.
    setTestLocale('en');
    const kindKeys = groupWorkbenchSessionsForDimension(rows, { dimension: 'kind', now }).map(g => g.key);
    for (const key of kindKeys) {
      expect(key.startsWith('kind:')).toBe(true);
      expect(['kind:话题', 'kind:群', 'kind:单聊', 'kind:其他']).toContain(key);
    }
    const timeKeys = groupWorkbenchSessionsForDimension(rows, { dimension: 'time', now }).map(g => g.key);
    for (const key of timeKeys) {
      expect(['time:今天', 'time:昨天', 'time:本周', 'time:更早']).toContain(key);
    }
  });

  it('renders DutySessionsPage with localized copy and locale-aware date formatting', () => {
    const row = sampleSession({ lastMessageAt: Date.UTC(2026, 0, 15, 8, 30) });

    setTestLocale('zh');
    const zhHtml = renderToStaticMarkup(React.createElement(DutySessionsPage, { sessions: [row] }));
    expect(zhHtml).toContain('值班会话');
    expect(zhHtml).toContain('返回驾驶舱');
    expect(zhHtml).toContain('最近活跃');
    expect(zhHtml).toContain(new Date(row.lastMessageAt!).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }));

    setTestLocale('en');
    const enHtml = renderToStaticMarkup(React.createElement(DutySessionsPage, { sessions: [row] }));
    expect(enHtml).toContain('Duty sessions');
    expect(enHtml).toContain('Back to workbench');
    expect(enHtml).toContain('Recently active');
    expect(enHtml).toContain(new Date(row.lastMessageAt!).toLocaleString('en-US', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }));
    expect(CJK_RE.test(enHtml)).toBe(false);
  });

  it('renders PrivateGuidancePanel in zh and en without CJK leaks in English', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      title: 'Incident #42',
      question: 'Checkout latency spike',
      revision: 'rev-1',
      busy: false,
      conversation: [{ role: 'user', text: 'Timeout on /pay' }],
      turns: [{ id: 't1', input: 'Check DB pool', answer: 'Pool exhausted', draft: 'Pool limit raised', published: false }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })));

    setTestLocale('zh');
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(PrivateGuidancePanel, {
        sessionId: 'sess-1',
        group: 'Ops Group',
        canPublish: false,
        close: () => {},
      }));
    });
    await flush();
    const zhText = textOf(renderer!.root);
    expect(zhText).toContain('值班会话');
    expect(zhText).toContain('原问题');
    expect(zhText).toContain('内部对话');
    expect(zhText).toContain('私下发送');
    expect(zhText).toContain('公开回复草稿');
    expect(zhText).toContain('协管者不能代发到原群或话题');

    await act(async () => {
      setTestLocale('en');
    });
    const enText = textOf(renderer!.root);
    expect(enText).toContain('Duty sessions');
    expect(enText).toContain('Original question');
    expect(enText).toContain('Internal chat');
    expect(enText).toContain('Send privately');
    expect(enText).toContain('Public reply draft');
    expect(enText).toContain('Co-managers cannot publish');
    expect(CJK_RE.test(enText)).toBe(false);
  });

  it('renders AgentWorkbenchView, AgentWorkbenchDockView, TerminalPane, WebPane and WorkbenchInfo in zh and en', () => {
    const row = sampleSession();
    const loc = { protocol: 'https:', origin: 'https://dashboard.example', hostname: 'dashboard.example' };
    const now = 1_700_000_060_000;

    setTestLocale('zh');
    const zhView = renderToStaticMarkup(React.createElement(AgentWorkbenchView, {
      sessions: [row], online: true, authenticated: true, capabilities: FULL_CAPS,
      initialSessionId: row.sessionId, viewportWidth: 1440, now, api: mockWorkbenchApi, storage: null, location: loc,
    }));
    expect(zhView).toContain('会话列表');
    expect(zhView).toContain('在左侧会话行点击终端图标打开终端');
    const zhDock = renderToStaticMarkup(React.createElement(AgentWorkbenchDockView, {
      sessions: [row], online: true, authenticated: true, initialSessionId: row.sessionId, now, api: mockWorkbenchApi, h5Context: null, location: loc,
    }));
    expect(zhDock).toContain('会话坞');
    expect(zhDock).toContain('打开完整工作台');
    const zhPanes = renderToStaticMarkup(React.createElement(React.Fragment, null,
      React.createElement(TerminalPane, { session: row, api: mockWorkbenchApi, authenticated: true, capabilities: FULL_CAPS, now, location: loc }),
      React.createElement(WebPane, { session: row, api: mockWorkbenchApi, authenticated: true, capabilities: FULL_CAPS, now }),
      React.createElement(WorkbenchInfo, { session: row }),
    ));
    expect(zhPanes).toContain('终端面板');
    expect(zhPanes).toContain('网页预览面板');
    expect(zhPanes).toContain('未注册网页预览');
    expect(zhPanes).toContain('会话 ID');
    // CLOSED_PREVIEW carries an empty notice, so the localized fallback must
    // render the exact legacy Chinese security notice.
    expect(zhPanes).toContain('交互遮罩用于防误触，不是应用级安全边界。');

    setTestLocale('en');
    const enView = renderToStaticMarkup(React.createElement(AgentWorkbenchView, {
      sessions: [row], online: true, authenticated: true, capabilities: FULL_CAPS,
      initialSessionId: row.sessionId, viewportWidth: 1440, now, api: mockWorkbenchApi, storage: null, location: loc,
    }));
    expect(enView).toContain('Session list');
    expect(enView).toContain('Click Terminal on a session row on the left to open it');
    expect(CJK_RE.test(enView)).toBe(false);

    const enDock = renderToStaticMarkup(React.createElement(AgentWorkbenchDockView, {
      sessions: [row], online: true, authenticated: true, initialSessionId: row.sessionId, now, api: mockWorkbenchApi, h5Context: null, location: loc,
    }));
    expect(enDock).toContain('Session Dock');
    expect(enDock).toContain('Open full workbench');
    expect(CJK_RE.test(enDock)).toBe(false);

    const enPanes = renderToStaticMarkup(React.createElement(React.Fragment, null,
      React.createElement(TerminalPane, { session: row, api: mockWorkbenchApi, authenticated: true, capabilities: FULL_CAPS, now, location: loc }),
      React.createElement(WebPane, { session: row, api: mockWorkbenchApi, authenticated: true, capabilities: FULL_CAPS, now }),
      React.createElement(WorkbenchInfo, { session: row }),
    ));
    expect(enPanes).toContain('Terminal pane');
    expect(enPanes).toContain('Web preview pane');
    expect(enPanes).toContain('No web preview registered');
    expect(enPanes).toContain('Session ID');
    expect(enPanes).toContain('interaction shield prevents accidental clicks');
    expect(CJK_RE.test(enPanes)).toBe(false);
  });

  it('localizes the real server securityNotice on GET and unlock success through the real API parser', async () => {
    // The production server always sends this non-empty Chinese constant; the
    // real parser rejects empty notices, so the earlier empty-notice mock never
    // covered the success path.
    const productionNotice = PREVIEW_OVERLAY_SECURITY_NOTICE;
    expect(zh['workbench.web.securityNotice.production']).toBe(productionNotice);
    const session = sampleSession({ preview: { path: '/preview/sess-i18n-1/', registeredAt: new Date().toISOString() } });
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const target = String(url);
      const method = String(init?.method ?? 'GET').toUpperCase();
      if (target.includes('/preview-interaction/unlock') && method === 'POST') {
        return new Response(JSON.stringify({
          ok: true, mode: 'interactive', label: 'INTERACTIVE',
          securityNotice: productionNotice, idleExpiresAt: Date.now() + 600_000,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        ok: true, mode: 'preview', label: 'PREVIEW', securityNotice: productionNotice,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    setTestLocale('en');
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(WebPane, {
        session,
        api: createWorkbenchApi(fetchImpl as unknown as typeof fetch),
        authenticated: true,
        capabilities: FULL_CAPS,
        now: 1_700_000_060_000,
      }));
    });
    await flush();

    const loadedText = textOf(renderer!.root);
    expect(loadedText).toContain('strong application-level read-only security boundary');
    expect(loadedText).not.toContain(productionNotice);
    expect(fetchImpl).toHaveBeenCalled();

    const unlockButton = renderer!.root.findAllByType('button')
      .find(button => textOf(button).includes('Enable interaction'));
    expect(unlockButton).toBeTruthy();
    await act(async () => { await (unlockButton!.props as { onClick: () => void }).onClick(); });
    await flush();

    const unlockedText = textOf(renderer!.root);
    expect(unlockedText).toContain('Lock now');
    expect(unlockedText).toContain('strong application-level read-only security boundary');
    expect(unlockedText).not.toContain(productionNotice);

    setTestLocale('zh');
    await act(async () => { renderer!.update(React.createElement(WebPane, {
      session,
      api: createWorkbenchApi(fetchImpl as unknown as typeof fetch),
      authenticated: true,
      capabilities: FULL_CAPS,
      now: 1_700_000_060_000,
    })); });
    await flush();
    expect(textOf(renderer!.root)).toContain(productionNotice);
  });

  it('renders Web Chat Bridge panels, AssistantComposer, FeishuReactionBar and UserBridgeComposer in zh and en', async () => {
    const assistantHistory: AssistantHistory = {
      view: {
        revision: 'rev-1',
        canAgentPublish: true,
        busy: true,
        active: { question: 'Investigate timeout', queued: 2, target: 't-1', replyDestination: 'dashboard' },
        turns: [],
      },
      notes: [],
      sending: false,
      error: '',
      request: vi.fn(async () => true),
    } as unknown as AssistantHistory;

    const bridgeInfo = {
      pluginId: 'bridge-1',
      displayName: 'Feishu Bridge',
      platform: 'lark',
      ready: true,
      authenticated: true,
      capabilities: ['status', 'send', 'react'],
      user: { id: 'ou_operator', name: 'Alice' },
      features: { react: true, image: true, file: true, mentions: true, richText: true, postTitle: true },
    };

    const renderBridgeFragments = () => renderToStaticMarkup(React.createElement(React.Fragment, null,
      React.createElement(MentionPanel, {
        query: '', members: [], supportsMentionAll: true, loading: false, activeIndex: 0,
        onQueryChange: () => {}, onActiveIndexChange: () => {}, onSelect: () => {},
      }),
      React.createElement(EmojiPanel, {
        query: '', emojis: [{ key: 'smile', label: 'Smile', glyph: '😊' }], groups: [], activeGroup: 'all',
        loading: false, native: false, mediaUrl: () => '', onQueryChange: () => {}, onActiveGroupChange: () => {}, onSelect: () => {},
      }),
      React.createElement(FormatToolbar, { onAction: () => {} }),
      React.createElement(LinkPopover, { value: '', onChange: () => {}, onSubmit: () => {} }),
      React.createElement(AssistantComposer, { history: assistantHistory, ownerActions: true }),
      React.createElement(AssistantQueueStrip, { history: assistantHistory }),
      React.createElement(FeishuReactionBar, {
        reactions: [{ emojiType: 'THUMBSUP', count: 1, operators: [{ id: 'ou_operator', type: 'user' }] }],
        sessionId: 'sess-1', messageId: 'om_1', bridge: bridgeInfo,
      }),
    ));

    setTestLocale('zh');
    const zhFragments = renderBridgeFragments();
    expect(zhFragments).toContain('选择要提及的成员');
    expect(zhFragments).toContain('富文本格式');
    expect(zhFragments).toContain('插入链接');
    expect(zhFragments).toContain('加入队列');
    expect(zhFragments).toContain('添加表情回复');

    setTestLocale('en');
    const enFragments = renderBridgeFragments();
    expect(enFragments).toContain('Select a member to mention');
    expect(enFragments).toContain('Rich text formatting');
    expect(enFragments).toContain('Insert link');
    expect(enFragments).toContain('Add to queue');
    expect(enFragments).toContain('Add reaction');
    expect(CJK_RE.test(enFragments)).toBe(false);

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      available: true,
      bridges: [bridgeInfo],
      sessionContext: {
        supported: true, platform: 'lark', scope: 'thread', chatType: 'group',
        requireMention: false, botName: 'OpsBot', canSend: true,
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })));

    await act(async () => {
      renderer = TestRenderer.create(React.createElement(UserBridgeComposer, {
        sessionId: 'sess-1',
        open: true,
        assistantEnabled: true,
        assistantHistory,
        assistantOwnerActions: true,
      }));
    });
    await flush();
    const enComposerText = textOf(renderer!.root);
    expect(enComposerText).toContain('Send to Feishu');
    expect(enComposerText).toContain('Private AI note');
    expect(CJK_RE.test(enComposerText)).toBe(false);

    await act(async () => {
      setTestLocale('zh');
    });
    const zhComposerText = textOf(renderer!.root);
    expect(zhComposerText).toContain('发到飞书');
    expect(zhComposerText).toContain('私下补充 AI');
  });
});
