import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonSession } from '../src/core/types.js';
import { sessionKey } from '../src/core/types.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import {
  buildChangedSessionUsagePatchForSession,
  buildSessionUsagePatch,
  buildSessionUsagePatchForSession,
  clearRememberedSessionUsage,
  rememberSessionUsage,
  sanitizeSessionUsageContext,
  sanitizeSessionUsageCredits,
  sessionUsageSignature,
} from '../src/core/dashboard-usage-patch.js';
import { startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { __resetSessionUsageCachesForTest } from '../src/core/cost-calculator.js';
import * as sessionStore from '../src/services/session-store.js';
import {
  __resetQoderUsageCacheForTest,
  qoderProjectSlug,
} from '../src/services/qoder-usage.js';
import * as workerPool from '../src/core/worker-pool.js';
import { Aggregator } from '../src/dashboard/aggregator.js';
import { reconcileDaemonSessions } from '../src/dashboard/daemon-reconcile.js';
import { Store, mergeSessionUpdatePatch } from '../src/dashboard/web/store.js';
import {
  SessionDetailsDrawer,
  SessionsTableBase,
} from '../src/dashboard/web/sessions-page.js';

const MEASURED_AT = 1_770_000_000_000;

interface SseEvent {
  type: string;
  body: any;
}

class LiveSseClient {
  private readonly controller = new AbortController();
  private readonly queue: SseEvent[] = [];
  private readonly waiters: Array<(ev: SseEvent) => void> = [];
  private readonly pumpPromise: Promise<void>;

  constructor(url: string) {
    this.pumpPromise = this.pump(url);
  }

  private async pump(url: string): Promise<void> {
    const res = await fetch(url, { signal: this.controller.signal });
    if (!res.ok || !res.body) {
      throw new Error(`SSE connect failed: HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let splitIdx: number;
        while ((splitIdx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, splitIdx);
          buffer = buffer.slice(splitIdx + 2);
          let type = 'message';
          const dataLines: string[] = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) type = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length === 0) continue;
          const ev: SseEvent = { type, body: JSON.parse(dataLines.join('\n')) };
          const waiter = this.waiters.shift();
          if (waiter) waiter(ev);
          else this.queue.push(ev);
        }
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') throw err;
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }

  async nextEvent(predicate: (ev: SseEvent) => boolean, timeoutMs = 4_000): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const idx = this.queue.findIndex(predicate);
      if (idx !== -1) return this.queue.splice(idx, 1)[0]!;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for matching SSE event (buffered=${this.queue.length})`);
      }
      const ev = await new Promise<SseEvent>((resolve, reject) => {
        const timer = setTimeout(() => {
          const pos = this.waiters.indexOf(onEvent);
          if (pos !== -1) this.waiters.splice(pos, 1);
          reject(new Error('Timed out waiting for SSE frame'));
        }, remaining);
        const onEvent = (received: SseEvent) => {
          clearTimeout(timer);
          resolve(received);
        };
        this.waiters.push(onEvent);
      });
      if (predicate(ev)) return ev;
    }
  }

  drainMatching(predicate: (ev: SseEvent) => boolean): SseEvent[] {
    const matched: SseEvent[] = [];
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (predicate(this.queue[i]!)) {
        matched.unshift(this.queue.splice(i, 1)[0]!);
      }
    }
    return matched;
  }

  async close(): Promise<void> {
    this.controller.abort();
    await this.pumpPromise.catch(() => {});
  }
}

function renderTable(rows: Array<Record<string, unknown>>): string {
  return renderToStaticMarkup(createElement(SessionsTableBase, {
    rows,
    limit: 50,
    onShowMore: () => {},
    selected: new Set<string>(),
    hidden: false,
    sortKey: 'lastMessageAt',
    sortDir: 'desc',
    selectAllChecked: false,
    selectAllIndeterminate: false,
    selectAllDisabled: false,
    hiddenColumns: new Set<string>(),
    onToggleColumn: () => {},
    onResetColumns: () => {},
    onOpen: () => {},
    onSelect: () => {},
    onSelectAll: () => {},
    onSort: () => {},
  }));
}

function renderDrawer(row: Record<string, unknown>): string {
  const noop = () => {};
  const noopAsync = async () => false;
  return renderToStaticMarkup(createElement(SessionDetailsDrawer, {
    row,
    onClose: noop,
    locateSession: noopAsync,
    openHistory: noop,
    resumeSession: noopAsync,
    restartSession: noopAsync,
    closeSession: noopAsync,
    setSessionLocked: noopAsync,
    startSession: noopAsync,
    onTakeover: noop,
    onOpenTerminal: noop,
  }));
}

function extractTokenCells(html: string): string[] {
  return [...html.matchAll(/<td class="token-cell[^"]*"[^>]*>([^<]*)<\/td>/g)].map(m => m[1] ?? '');
}

function makeQoderAssistantLine(opts: {
  id: string;
  requestId: string;
  ratio: number;
  credits?: number;
  billable: boolean;
}): string {
  return JSON.stringify({
    type: 'assistant',
    message: {
      id: opts.id,
      role: 'assistant',
      model: 'auto',
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        request_id: opts.requestId,
        ...(opts.credits !== undefined ? { credits: opts.credits, original_credits: opts.credits } : {}),
        billable: opts.billable,
        context_usage_ratio: opts.ratio,
      },
    },
  });
}

describe('dashboard-usage-patch pure validation, clearing, and dedup', () => {
  it('validates credits and contextUsage with exact #4703/#4734 gates', () => {
    expect(sanitizeSessionUsageCredits(1.5)).toBe(1.5);
    for (const bad of [undefined, null, 0, -0.5, Number.NaN, Number.POSITIVE_INFINITY, '1.5']) {
      expect(sanitizeSessionUsageCredits(bad)).toBeUndefined();
    }

    const ratioContext = {
      usedTokens: 0,
      windowTokens: null,
      percentUsed: 12,
      compactions: null,
      measuredAt: MEASURED_AT,
      source: 'qoder-jsonl',
    };
    expect(sanitizeSessionUsageContext(ratioContext)).toEqual(ratioContext);
    expect(sanitizeSessionUsageContext({ ...ratioContext, percentUsed: 0 })).toMatchObject({ percentUsed: 0 });
    expect(sanitizeSessionUsageContext({ ...ratioContext, percentUsed: 100 })).toMatchObject({ percentUsed: 100 });

    // usedTokens=0 without valid percentUsed must be rejected
    for (const badPercent of [undefined, -1, 100.1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(sanitizeSessionUsageContext({
        usedTokens: 0,
        windowTokens: null,
        ...(badPercent !== undefined ? { percentUsed: badPercent } : {}),
        compactions: null,
        measuredAt: MEASURED_AT,
        source: 'qoder-jsonl',
      })).toBeUndefined();
    }

    // Positive token-based context (Claude/Codex/AtomCode) stays intact without percentUsed
    const tokenContext = {
      usedTokens: 61_000,
      windowTokens: 258_400,
      compactions: 1,
      measuredAt: MEASURED_AT,
      source: 'codex-rollout',
    };
    expect(sanitizeSessionUsageContext(tokenContext)).toEqual(tokenContext);
  });

  it('keeps token-based SSE patch payload unchanged when credits and contextUsage are absent', () => {
    const tokenUsage = {
      in: 1234,
      out: 567,
      inputTokens: 1200,
      outputTokens: 567,
      cacheReadTokens: 30,
      cacheCreateTokens: 4,
      turns: 3,
      model: 'claude-sonnet-4',
    };
    const patch = buildSessionUsagePatch({ tokenUsage });
    expect(patch).toEqual({ tokenUsage });
    expect('credits' in patch).toBe(false);
    expect('contextUsage' in patch).toBe(false);
  });

  it('emits mid-turn updates for ratio-only/credits changes even with tokenUsage=null, dedups unchanged, and clears stale values', () => {
    const sessionKeyObj = {};
    const qoderCtx = (percentUsed: number, measuredAt = MEASURED_AT) => ({
      usedTokens: 0,
      windowTokens: null,
      percentUsed,
      compactions: null,
      measuredAt,
      source: 'qoder-jsonl',
    });

    // Empty -> empty must not emit
    expect(buildChangedSessionUsagePatchForSession(sessionKeyObj, { tokenUsage: null })).toBeNull();

    // Empty -> turn 1 (ratio 12%, credits 1.50, tokenUsage=null) MUST emit
    const turn1 = buildChangedSessionUsagePatchForSession(sessionKeyObj, {
      tokenUsage: null,
      contextUsage: qoderCtx(12, MEASURED_AT),
      credits: 1.5,
    });
    expect(turn1).toEqual({
      tokenUsage: null,
      contextUsage: qoderCtx(12, MEASURED_AT),
      credits: 1.5,
    });

    // Unchanged snapshot (even with newer measuredAt) must dedup
    expect(buildChangedSessionUsagePatchForSession(sessionKeyObj, {
      tokenUsage: null,
      contextUsage: qoderCtx(12, MEASURED_AT + 5_000),
      credits: 1.5,
    })).toBeNull();

    // Turn 2 updates percentUsed and credits while tokenUsage stays null -> MUST emit
    const turn2 = buildChangedSessionUsagePatchForSession(sessionKeyObj, {
      tokenUsage: null,
      contextUsage: qoderCtx(24, MEASURED_AT + 12_000),
      credits: 2.81,
    });
    expect(turn2).toEqual({
      tokenUsage: null,
      contextUsage: qoderCtx(24, MEASURED_AT + 12_000),
      credits: 2.81,
    });

    // Switching to non-billable (no credits) MUST emit explicit credits: null clear marker
    const nonBillableSwitch = buildChangedSessionUsagePatchForSession(sessionKeyObj, {
      tokenUsage: null,
      contextUsage: qoderCtx(15, MEASURED_AT + 24_000),
      credits: undefined,
    });
    expect(nonBillableSwitch).toEqual({
      tokenUsage: null,
      contextUsage: qoderCtx(15, MEASURED_AT + 24_000),
      credits: null,
    });

    // Status-edge patch after non-billable does NOT keep re-sending credits: null
    const statusEdge = buildSessionUsagePatchForSession(sessionKeyObj, {
      tokenUsage: null,
      contextUsage: qoderCtx(15, MEASURED_AT + 30_000),
    });
    expect(statusEdge).toEqual({
      tokenUsage: null,
      contextUsage: qoderCtx(15, MEASURED_AT + 30_000),
    });
    expect('credits' in statusEdge).toBe(false);

    // Full reset clears contextUsage explicitly
    const cleared = buildChangedSessionUsagePatchForSession(sessionKeyObj, { tokenUsage: null });
    expect(cleared).toEqual({ tokenUsage: null, contextUsage: null });

    // Remembered full-row usage prevents redundant first mid-turn emit
    clearRememberedSessionUsage(sessionKeyObj);
    rememberSessionUsage(sessionKeyObj, {
      tokenUsage: null,
      contextUsage: qoderCtx(24),
      credits: 2.81,
    });
    expect(buildChangedSessionUsagePatchForSession(sessionKeyObj, {
      tokenUsage: null,
      contextUsage: qoderCtx(24, MEASURED_AT + 999),
      credits: 2.81,
    })).toBeNull();
    expect(sessionUsageSignature({ tokenUsage: null, contextUsage: qoderCtx(12), credits: 1.5 }))
      .not.toBe(sessionUsageSignature({ tokenUsage: null, contextUsage: qoderCtx(24), credits: 1.5 }));
  });
});

describe('Frontend SSE session.update merge & Aggregator clearing semantics', () => {
  it('drops stale topic links when a session route anchor changes', () => {
    const row = {
      sessionId: 'relay-live-1',
      status: 'working',
      chatId: 'oc_old',
      rootMessageId: 'om_old',
      scope: 'thread',
      feishuChatLink: 'https://example.invalid/old-chat',
      feishuThreadLink: 'https://example.invalid/old-thread',
      threadId: 'omt_old',
      larkThreadId: 'omt_old',
    };

    const relayed = mergeSessionUpdatePatch(row, {
      chatId: 'oc_new',
      rootMessageId: 'om_new',
      scope: 'chat',
      chatType: 'group',
    });

    expect(relayed.chatId).toBe('oc_new');
    expect(relayed.rootMessageId).toBe('om_new');
    expect('feishuThreadLink' in relayed).toBe(false);
    expect('threadId' in relayed).toBe(false);
    expect('larkThreadId' in relayed).toBe(false);
    expect('feishuChatLink' in relayed).toBe(false);

    const crossTopic = mergeSessionUpdatePatch(row, {
      rootMessageId: 'om_new-topic',
      scope: 'thread',
    });
    expect(crossTopic.chatId).toBe('oc_old');
    expect('feishuThreadLink' in crossTopic).toBe(false);
    expect('threadId' in crossTopic).toBe(false);
    expect('larkThreadId' in crossTopic).toBe(false);
    expect(crossTopic.feishuChatLink).toBe('https://example.invalid/old-chat');

    const withNewLink = mergeSessionUpdatePatch(row, {
      chatId: 'oc_new',
      rootMessageId: 'om_new',
      feishuThreadLink: 'https://example.invalid/new-thread',
      threadId: 'omt_new',
      larkThreadId: 'omt_new',
      feishuChatLink: 'https://example.invalid/new-chat',
    });
    expect(withNewLink.feishuThreadLink).toBe('https://example.invalid/new-thread');
    expect(withNewLink.threadId).toBe('omt_new');
    expect(withNewLink.larkThreadId).toBe('omt_new');
    expect(withNewLink.feishuChatLink).toBe('https://example.invalid/new-chat');

    const unrelated = mergeSessionUpdatePatch(row, { lastMessageAt: 3_000 });
    expect(unrelated.feishuThreadLink).toBe('https://example.invalid/old-thread');
    expect(unrelated.threadId).toBe('omt_old');
    expect(unrelated.larkThreadId).toBe('omt_old');
    expect(unrelated.feishuChatLink).toBe('https://example.invalid/old-chat');
  });

  it('drops a stale p2p chatDisplayName when a relay patch moves to another chat', () => {
    const row = {
      sessionId: 'relay-p2p-1',
      status: 'working',
      chatId: 'oc_p2p_old',
      chatType: 'p2p',
      chatDisplayName: 'Old Peer',
    };

    // The relay `session.update` patch only carries the route identity, so the
    // old peer name must not survive the merge.
    const relayed = mergeSessionUpdatePatch(row, {
      chatId: 'oc_p2p_new',
      rootMessageId: 'om_new',
      scope: 'chat',
      chatType: 'p2p',
    });
    expect(relayed.chatId).toBe('oc_p2p_new');
    expect('chatDisplayName' in relayed).toBe(false);

    // An explicit value from the patch wins.
    const renamed = mergeSessionUpdatePatch(row, {
      chatId: 'oc_p2p_new',
      chatDisplayName: 'New Peer',
    });
    expect(renamed.chatDisplayName).toBe('New Peer');

    // Same chat (e.g. a rename or a usage tick) keeps the cached name.
    const sameChat = mergeSessionUpdatePatch(row, { lastMessageAt: 4_000 });
    expect(sameChat.chatDisplayName).toBe('Old Peer');
    const sameChatExplicit = mergeSessionUpdatePatch(row, {
      chatId: 'oc_p2p_old',
      status: 'idle',
    });
    expect(sameChatExplicit.chatDisplayName).toBe('Old Peer');
  });

  it('merges live contextUsage/credits patches onto Store and updates SessionsTableBase & SessionDetailsDrawer', () => {
    const clientStore = new Store();
    const baseRow = {
      sessionId: 'qoder-live-1',
      status: 'working',
      cliId: 'qodercli',
      botName: 'Qoder Bot',
      title: 'Live hosted turn',
      chatId: 'oc_live',
      rootMessageId: 'om_live',
      spawnedAt: 1_000,
      lastMessageAt: 2_000,
      workingDir: '/repo',
      tokenUsage: null,
    };
    clientStore.replaceSnapshot([baseRow], []);

    // Initial state: no usage yet -> "-" / "-" and no drawer usage line
    let row = clientStore.sessions.get('qoder-live-1')!;
    expect(extractTokenCells(renderTable([row]))).toEqual(['-', '-']);
    expect(renderDrawer(row)).not.toContain('drawer-usage');

    // Turn 1 SSE usage patch
    clientStore.applySse('session.update', {
      sessionId: 'qoder-live-1',
      patch: {
        tokenUsage: null,
        contextUsage: {
          usedTokens: 0,
          windowTokens: null,
          percentUsed: 12,
          compactions: null,
          measuredAt: MEASURED_AT,
          source: 'qoder-jsonl',
        },
        credits: 1.5,
      },
    });
    row = clientStore.sessions.get('qoder-live-1')!;
    expect(extractTokenCells(renderTable([row]))).toEqual(['ctx 12%', '1.50 credits']);
    expect(renderDrawer(row)).toContain('ctx 12% · 1.50 credits');

    // Unrelated patch must preserve contextUsage & credits
    clientStore.applySse('session.update', {
      sessionId: 'qoder-live-1',
      patch: { lastMessageAt: 3_000 },
    });
    row = clientStore.sessions.get('qoder-live-1')!;
    expect(extractTokenCells(renderTable([row]))).toEqual(['ctx 12%', '1.50 credits']);

    // Turn 2 SSE usage patch
    clientStore.applySse('session.update', {
      sessionId: 'qoder-live-1',
      patch: {
        tokenUsage: null,
        contextUsage: {
          usedTokens: 0,
          windowTokens: null,
          percentUsed: 24,
          compactions: null,
          measuredAt: MEASURED_AT + 12_000,
          source: 'qoder-jsonl',
        },
        credits: 2.81,
      },
    });
    row = clientStore.sessions.get('qoder-live-1')!;
    expect(extractTokenCells(renderTable([row]))).toEqual(['ctx 24%', '2.81 credits']);
    expect(renderDrawer(row)).toContain('ctx 24% · 2.81 credits');

    // Explicit clear patch removes stale credits cleanly
    clientStore.applySse('session.update', {
      sessionId: 'qoder-live-1',
      patch: {
        tokenUsage: null,
        contextUsage: {
          usedTokens: 0,
          windowTokens: null,
          percentUsed: 15,
          compactions: null,
          measuredAt: MEASURED_AT + 24_000,
          source: 'qoder-jsonl',
        },
        credits: null,
      },
    });
    row = clientStore.sessions.get('qoder-live-1')!;
    expect('credits' in row).toBe(false);
    expect(extractTokenCells(renderTable([row]))).toEqual(['ctx 15%', '-']);
    expect(renderDrawer(row)).toContain('ctx 15%');
    expect(renderDrawer(row)).not.toContain('credits');

    // Full-row replacement via session.spawned must not retain stale contextUsage/credits
    clientStore.applySse('session.spawned', {
      session: { ...baseRow, tokenUsage: null },
    });
    row = clientStore.sessions.get('qoder-live-1')!;
    expect('contextUsage' in row).toBe(false);
    expect('credits' in row).toBe(false);
    expect(extractTokenCells(renderTable([row]))).toEqual(['-', '-']);
  });

  it('keeps token-based sessions unchanged on live SSE updates and cleans explicit clear markers in Aggregator', () => {
    const aggregator = new Aggregator();
    const emitted: Array<{ type: string; body: any }> = [];
    aggregator.on(ev => emitted.push({ type: ev.type, body: ev.body }));

    aggregator.applyEvent('cli_app', {
      type: 'session.spawned',
      body: {
        session: {
          sessionId: 'tok-1',
          larkAppId: 'cli_app',
          status: 'working',
          cliId: 'claude-code',
          botName: 'Claude Bot',
          title: 'Token session',
          chatId: 'oc_tok',
          rootMessageId: 'om_tok',
          spawnedAt: 1_000,
          lastMessageAt: 2_000,
          workingDir: '/repo',
          tokenUsage: null,
        } as any,
      },
    });
    aggregator.applyEvent('cli_app', {
      type: 'session.update',
      body: {
        sessionId: 'tok-1',
        patch: {
          tokenUsage: { in: 1234, out: 567 },
        },
      },
    });

    const clientStore = new Store();
    clientStore.replaceSnapshot([aggregator.getSession('tok-1') as any], []);
    const row = clientStore.sessions.get('tok-1')!;
    expect(extractTokenCells(renderTable([row]))).toEqual(['1,234', '567']);
    expect(renderDrawer(row)).toContain('1,234 / 567');
    expect(renderDrawer(row)).not.toContain('credits');

    // Aggregator clears stale credits/contextUsage from its cached row while keeping null markers on emitted SSE
    aggregator.applyEvent('cli_app', {
      type: 'session.update',
      body: {
        sessionId: 'tok-1',
        patch: {
          credits: 2.5,
          contextUsage: {
            usedTokens: 0,
            windowTokens: null,
            percentUsed: 12,
            compactions: null,
            measuredAt: MEASURED_AT,
            source: 'qoder-jsonl',
          },
        },
      },
    });
    expect(aggregator.getSession('tok-1')?.credits).toBe(2.5);

    aggregator.applyEvent('cli_app', {
      type: 'session.update',
      body: {
        sessionId: 'tok-1',
        patch: { credits: null, contextUsage: null },
      },
    });
    const afterClear = aggregator.getSession('tok-1')!;
    expect('credits' in afterClear).toBe(false);
    expect('contextUsage' in afterClear).toBe(false);
    expect(emitted.at(-1)).toEqual({
      type: 'session.update',
      body: {
        sessionId: 'tok-1',
        patch: { credits: null, contextUsage: null },
      },
    });

    // mergeSessionUpdatePatch handles undefined clear markers too
    const cleaned = mergeSessionUpdatePatch(
      { sessionId: 's', status: 'working', credits: 1.5, contextUsage: { percentUsed: 10 } },
      { credits: undefined, contextUsage: undefined },
    );
    expect('credits' in cleaned).toBe(false);
    expect('contextUsage' in cleaned).toBe(false);
  });
});

describe('Real loopback IPC SSE /api/events E2E for Qoder hosted ratio-only context & credits', () => {
  let rootDir: string;
  let workspaceDir: string;
  let qoderConfigDir: string;
  let prevQoderConfigDir: string | undefined;
  let handle: IpcServerHandle | null = null;
  let sse: LiveSseClient | null = null;

  beforeEach(() => {
    rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-sse-qoder-e2e-')));
    workspaceDir = join(rootDir, 'workspace');
    qoderConfigDir = join(rootDir, 'qoder-config');
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(qoderConfigDir, { recursive: true });
    prevQoderConfigDir = process.env.QODER_CONFIG_DIR;
    process.env.QODER_CONFIG_DIR = qoderConfigDir;
    __resetQoderUsageCacheForTest();
    __resetSessionUsageCachesForTest();
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (sse) {
      await sse.close();
      sse = null;
    }
    if (handle) {
      await handle.close();
      handle = null;
    }
    workerPool.setActiveSessionsRegistry(new Map());
    __testOnly_resetBotRegistry();
    if (prevQoderConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
    else process.env.QODER_CONFIG_DIR = prevQoderConfigDir;
    __resetQoderUsageCacheForTest();
    __resetSessionUsageCachesForTest();
    rmSync(rootDir, { recursive: true, force: true });
  });

  function createActiveQoderSession(sessionId: string, cliSessionId: string): DaemonSession {
    return {
      session: {
        sessionId,
        cliSessionId,
        cliId: 'qodercli',
        chatId: 'oc_qoder_e2e',
        rootMessageId: `om_${sessionId}`,
        title: 'Qoder E2E Session',
        status: 'active',
        createdAt: new Date(1_000).toISOString(),
        scope: 'thread',
        workingDir: workspaceDir,
      },
      worker: { pid: process.pid, killed: false } as any,
      workerReady: true,
      lastScreenStatus: 'working',
      workerPort: null,
      workerToken: null,
      larkAppId: 'cli_qoder_e2e',
      chatId: 'oc_qoder_e2e',
      chatType: 'group',
      scope: 'thread',
      spawnedAt: 1_000,
      cliVersion: '0.1.33',
      lastMessageAt: 2_000,
      hasHistory: true,
      workingDir: workspaceDir,
    } as DaemonSession;
  }

  function qoderJsonlPath(cliSessionId: string): string {
    const slug = qoderProjectSlug(workspaceDir);
    const dir = join(qoderConfigDir, 'projects', slug);
    mkdirSync(dir, { recursive: true });
    return join(dir, `${cliSessionId}.jsonl`);
  }

  it('streams live Qoder hosted turn 1 (12% / 1.50 credits) -> dedup -> turn 2 (24% / 2.81 credits) over loopback /api/events into Store + Table + Drawer', async () => {
    const sessionId = 'qoder-e2e-billable';
    const cliSessionId = 'f3c8e9a1-4b2d-4c1a-9e8f-111111111111';
    const ds = createActiveQoderSession(sessionId, cliSessionId);
    const registry = new Map<string, DaemonSession>([
      [sessionKey(ds.session.rootMessageId, ds.larkAppId), ds],
    ]);
    workerPool.setActiveSessionsRegistry(registry);

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    sse = new LiveSseClient(`http://127.0.0.1:${handle.port}/api/events`);

    const aggregator = new Aggregator();
    const clientStore = new Store();
    aggregator.on(ev => clientStore.applySse(ev.type, ev.body));

    // 1. Initial SSE connect replays active session (bulk mode: tokenUsage=null, no ctx/credits yet)
    const spawned = await sse.nextEvent(
      ev => ev.type === 'session.spawned' && ev.body?.session?.sessionId === sessionId,
    );
    aggregator.applyEvent(ds.larkAppId, spawned as any);
    let row = clientStore.sessions.get(sessionId)!;
    expect(extractTokenCells(renderTable([row]))).toEqual(['-', '-']);
    expect(renderDrawer(row)).not.toContain('drawer-usage');

    // 2. Turn 1 writes real Qoder JSONL: ratio 0.12, credits 1.50, zero tokens
    const jsonlPath = qoderJsonlPath(cliSessionId);
    writeFileSync(jsonlPath, [
      JSON.stringify({ type: 'runtime-config', model: 'auto', reasoningEffort: 'high', contextWindow: 200_000 }),
      makeQoderAssistantLine({ id: 'msg_1', requestId: 'req_1', ratio: 0.12, credits: 1.5, billable: true }),
    ].join('\n') + '\n', 'utf8');

    expect(workerPool.publishLiveSessionUsagePatch(ds)).toBe(true);
    const turn1Event = await sse.nextEvent(
      ev => ev.type === 'session.update' && ev.body?.sessionId === sessionId,
    );
    expect(turn1Event.body.patch).toMatchObject({
      tokenUsage: null,
      credits: 1.5,
      contextUsage: {
        usedTokens: 0,
        windowTokens: null,
        percentUsed: 12,
        compactions: null,
        source: 'qoder-jsonl',
      },
    });
    aggregator.applyEvent(ds.larkAppId, turn1Event as any);
    row = clientStore.sessions.get(sessionId)!;
    expect(extractTokenCells(renderTable([row]))).toEqual(['ctx 12%', '1.50 credits']);
    expect(renderDrawer(row)).toContain('ctx 12% · 1.50 credits');

    // 3. Unchanged JSONL snapshot MUST NOT spam duplicate SSE session.update frames
    expect(workerPool.publishLiveSessionUsagePatch(ds)).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(sse.drainMatching(ev => ev.type === 'session.update' && ev.body?.sessionId === sessionId)).toEqual([]);

    // 4. Turn 2 appends to real Qoder JSONL: ratio 0.24, +1.31 credits -> cumulative 2.81
    appendFileSync(
      jsonlPath,
      `${makeQoderAssistantLine({ id: 'msg_2', requestId: 'req_2', ratio: 0.24, credits: 1.31, billable: true })}\n`,
      'utf8',
    );
    expect(workerPool.publishLiveSessionUsagePatch(ds)).toBe(true);
    const turn2Event = await sse.nextEvent(
      ev => ev.type === 'session.update' && ev.body?.sessionId === sessionId,
    );
    expect(turn2Event.body.patch).toMatchObject({
      tokenUsage: null,
      credits: 2.81,
      contextUsage: {
        usedTokens: 0,
        windowTokens: null,
        percentUsed: 24,
        compactions: null,
        source: 'qoder-jsonl',
      },
    });
    aggregator.applyEvent(ds.larkAppId, turn2Event as any);
    row = clientStore.sessions.get(sessionId)!;
    expect(extractTokenCells(renderTable([row]))).toEqual(['ctx 24%', '2.81 credits']);
    expect(renderDrawer(row)).toContain('ctx 24% · 2.81 credits');
  });

  it('streams non-billable Qoder turn (billable: false, ratio: 0.15) with contextUsage.percentUsed=15 and omits credits over loopback /api/events', async () => {
    const sessionId = 'qoder-e2e-nonbillable';
    const cliSessionId = 'f3c8e9a1-4b2d-4c1a-9e8f-222222222222';
    const ds = createActiveQoderSession(sessionId, cliSessionId);
    const registry = new Map<string, DaemonSession>([
      [sessionKey(ds.session.rootMessageId, ds.larkAppId), ds],
    ]);
    workerPool.setActiveSessionsRegistry(registry);

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    sse = new LiveSseClient(`http://127.0.0.1:${handle.port}/api/events`);

    const aggregator = new Aggregator();
    const clientStore = new Store();
    aggregator.on(ev => clientStore.applySse(ev.type, ev.body));

    const spawned = await sse.nextEvent(
      ev => ev.type === 'session.spawned' && ev.body?.session?.sessionId === sessionId,
    );
    aggregator.applyEvent(ds.larkAppId, spawned as any);

    const jsonlPath = qoderJsonlPath(cliSessionId);
    writeFileSync(jsonlPath, [
      JSON.stringify({ type: 'runtime-config', model: 'lite', reasoningEffort: null, contextWindow: 200_000 }),
      makeQoderAssistantLine({ id: 'msg_nb_1', requestId: 'req_nb_1', ratio: 0.15, credits: 1.25, billable: false }),
    ].join('\n') + '\n', 'utf8');

    expect(workerPool.publishLiveSessionUsagePatch(ds)).toBe(true);
    const update = await sse.nextEvent(
      ev => ev.type === 'session.update' && ev.body?.sessionId === sessionId,
    );
    expect(update.body.patch).toMatchObject({
      tokenUsage: null,
      contextUsage: {
        usedTokens: 0,
        windowTokens: null,
        percentUsed: 15,
        compactions: null,
        source: 'qoder-jsonl',
      },
    });
    expect('credits' in update.body.patch).toBe(false);

    aggregator.applyEvent(ds.larkAppId, update as any);
    const row = clientStore.sessions.get(sessionId)!;
    expect(extractTokenCells(renderTable([row]))).toEqual(['ctx 15%', '-']);
    expect(renderDrawer(row)).toContain('ctx 15%');
    expect(renderDrawer(row)).not.toContain('credits');
  });

  it('clears stale credits over loopback /api/events when a Qoder session resets to non-billable and preserves token-based BYOK Qoder payloads', async () => {
    const hostedId = 'qoder-e2e-clear';
    const hostedCliId = 'f3c8e9a1-4b2d-4c1a-9e8f-333333333333';
    const byokId = 'qoder-e2e-byok';
    const byokCliId = 'f3c8e9a1-4b2d-4c1a-9e8f-444444444444';
    const hostedDs = createActiveQoderSession(hostedId, hostedCliId);
    const byokDs = createActiveQoderSession(byokId, byokCliId);
    workerPool.setActiveSessionsRegistry(new Map<string, DaemonSession>([
      [sessionKey(hostedDs.session.rootMessageId, hostedDs.larkAppId), hostedDs],
      [sessionKey(byokDs.session.rootMessageId, byokDs.larkAppId), byokDs],
    ]));

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    sse = new LiveSseClient(`http://127.0.0.1:${handle.port}/api/events`);

    const aggregator = new Aggregator();
    const clientStore = new Store();
    aggregator.on(ev => clientStore.applySse(ev.type, ev.body));

    aggregator.applyEvent(hostedDs.larkAppId, (await sse.nextEvent(
      ev => ev.type === 'session.spawned' && ev.body?.session?.sessionId === hostedId,
    )) as any);
    aggregator.applyEvent(byokDs.larkAppId, (await sse.nextEvent(
      ev => ev.type === 'session.spawned' && ev.body?.session?.sessionId === byokId,
    )) as any);

    // Hosted session starts billable -> then resets to non-billable
    const hostedJsonl = qoderJsonlPath(hostedCliId);
    writeFileSync(hostedJsonl, `${makeQoderAssistantLine({
      id: 'msg_c1', requestId: 'req_c1', ratio: 0.12, credits: 1.5, billable: true,
    })}\n`, 'utf8');
    expect(workerPool.publishLiveSessionUsagePatch(hostedDs)).toBe(true);
    aggregator.applyEvent(hostedDs.larkAppId, (await sse.nextEvent(
      ev => ev.type === 'session.update' && ev.body?.sessionId === hostedId,
    )) as any);
    expect(extractTokenCells(renderTable([clientStore.sessions.get(hostedId)!]))).toEqual(['ctx 12%', '1.50 credits']);

    // Replace transcript with non-billable turn (simulates session reset / model switch)
    writeFileSync(hostedJsonl, `${makeQoderAssistantLine({
      id: 'msg_c2', requestId: 'req_c2', ratio: 0.18, billable: false,
    })}\n`, 'utf8');
    expect(workerPool.publishLiveSessionUsagePatch(hostedDs)).toBe(true);
    const clearEv = await sse.nextEvent(
      ev => ev.type === 'session.update' && ev.body?.sessionId === hostedId,
    );
    expect(clearEv.body.patch.credits).toBeNull();
    expect(clearEv.body.patch.contextUsage?.percentUsed).toBe(18);
    aggregator.applyEvent(hostedDs.larkAppId, clearEv as any);
    expect('credits' in (aggregator.getSession(hostedId) ?? {})).toBe(false);
    expect('credits' in (clientStore.sessions.get(hostedId) ?? {})).toBe(false);
    expect(extractTokenCells(renderTable([clientStore.sessions.get(hostedId)!]))).toEqual(['ctx 18%', '-']);

    // Token-based BYOK Qoder session emits tokenUsage without credits and renders exact tokens
    const byokJsonl = qoderJsonlPath(byokCliId);
    writeFileSync(byokJsonl, JSON.stringify({
      type: 'assistant',
      message: {
        id: 'msg_byok_1',
        role: 'assistant',
        model: 'claude-sonnet-4',
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 1200,
          output_tokens: 567,
          cache_read_input_tokens: 34,
          cache_creation_input_tokens: 0,
        },
      },
    }) + '\n', 'utf8');
    expect(workerPool.publishLiveSessionUsagePatch(byokDs)).toBe(true);
    const byokEv = await sse.nextEvent(
      ev => ev.type === 'session.update' && ev.body?.sessionId === byokId,
    );
    expect('credits' in byokEv.body.patch).toBe(false);
    expect(byokEv.body.patch.tokenUsage).toMatchObject({ in: 1234, out: 567 });
    aggregator.applyEvent(byokDs.larkAppId, byokEv as any);
    const byokRow = clientStore.sessions.get(byokId)!;
    expect(extractTokenCells(renderTable([byokRow]))).toEqual(['1,234', '567']);
    expect(renderDrawer(byokRow)).toContain('1,234 / 567');
    expect(renderDrawer(byokRow)).not.toContain('credits');
  });

  it('includes validated contextUsage and credits on real status-edge screen_update session.update over loopback /api/events', async () => {
    const sessionId = 'qoder-e2e-status-edge';
    const cliSessionId = 'f3c8e9a1-4b2d-4c1a-9e8f-555555555555';
    const worker = Object.assign(new EventEmitter(), {
      pid: process.pid,
      killed: false,
      send: () => true,
      kill: () => true,
    });
    const ds = createActiveQoderSession(sessionId, cliSessionId);
    ds.worker = worker as any;
    ds.workerGeneration = 1;
    ds.session.workerGeneration = 1;
    ds.lastScreenStatus = 'working';
    ds.suppressRecoveryCard = true;
    registerBot({
      larkAppId: ds.larkAppId,
      larkAppSecret: 'test-secret',
      cliId: 'qodercli',
      privateCard: true,
    } as any);
    workerPool.initWorkerPool({
      sessionReply: async () => 'om_reply',
      getSessionWorkingDir: () => workspaceDir,
      getActiveCount: () => 1,
      closeSession: async () => ({ ok: true }),
    } as any);
    workerPool.setActiveSessionsRegistry(new Map<string, DaemonSession>([
      [sessionKey(ds.session.rootMessageId, ds.larkAppId), ds],
    ]));

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    sse = new LiveSseClient(`http://127.0.0.1:${handle.port}/api/events`);
    await sse.nextEvent(
      ev => ev.type === 'session.spawned' && ev.body?.session?.sessionId === sessionId,
    );

    const jsonlPath = qoderJsonlPath(cliSessionId);
    writeFileSync(jsonlPath, `${makeQoderAssistantLine({
      id: 'msg_edge_1', requestId: 'req_edge_1', ratio: 0.24, credits: 2.81, billable: true,
    })}\n`, 'utf8');

    workerPool.__testOnly_setupWorkerHandlers(ds, worker as any, { ready: true, failureNotified: false }, 1);
    ds.session.creationSource = 'other';
    ds.session.currentTurnTitle = '检查网关延迟';
    worker.emit('message', { type: 'screen_update', status: 'idle', content: 'done' });

    const edgeEvent = await sse.nextEvent(
      ev => ev.type === 'session.update' && ev.body?.sessionId === sessionId && ev.body?.patch?.status === 'idle',
    );
    expect(edgeEvent.body.patch).toMatchObject({
      status: 'idle',
      previewTaskTitle: '检查网关延迟',
      tokenUsage: null,
      credits: 2.81,
      contextUsage: {
        usedTokens: 0,
        windowTokens: null,
        percentUsed: 24,
        compactions: null,
        source: 'qoder-jsonl',
      },
    });
    ds.session.currentTurnTitle = undefined;
    worker.emit('message', { type: 'screen_update', status: 'working', content: 'working' });
    const cleared = await sse.nextEvent(
      ev => ev.type === 'session.update' && ev.body?.sessionId === sessionId && ev.body?.patch?.status === 'working',
    );
    expect(cleared.body.patch.previewTaskTitle).toBeNull();
  });

  it('arms and publishes on a real working→working screen_update when the Feishu streaming card is disabled', async () => {
    const sessionId = 'qoder-e2e-no-card';
    const cliSessionId = 'f3c8e9a1-4b2d-4c1a-9e8f-666666666666';
    const worker = Object.assign(new EventEmitter(), {
      pid: process.pid,
      killed: false,
      send: () => true,
      kill: () => true,
    });
    const ds = createActiveQoderSession(sessionId, cliSessionId);
    ds.worker = worker as any;
    ds.workerGeneration = 1;
    ds.session.workerGeneration = 1;
    ds.streamCardId = 'om_card_disabled';
    registerBot({
      larkAppId: ds.larkAppId,
      larkAppSecret: 'test-secret',
      cliId: 'qodercli',
      privateCard: true,
      disableStreamingCard: true,
    } as any);
    workerPool.initWorkerPool({
      sessionReply: async () => 'om_reply',
      getSessionWorkingDir: () => workspaceDir,
      getActiveCount: () => 1,
      closeSession: async () => ({ ok: true }),
    } as any);
    workerPool.setActiveSessionsRegistry(new Map<string, DaemonSession>([
      [sessionKey(ds.session.rootMessageId, ds.larkAppId), ds],
    ]));
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    sse = new LiveSseClient(`http://127.0.0.1:${handle.port}/api/events`);
    await sse.nextEvent(
      ev => ev.type === 'session.spawned' && ev.body?.session?.sessionId === sessionId,
    );
    writeFileSync(qoderJsonlPath(cliSessionId), `${makeQoderAssistantLine({
      id: 'msg_no_card', requestId: 'req_no_card', ratio: 0.12, credits: 1.5, billable: true,
    })}\n`, 'utf8');
    sessionStore.init(ds.larkAppId);
    sessionStore.updateSession(ds.session);
    workerPool.__testOnly_setupWorkerHandlers(ds, worker as any, { ready: true, failureNotified: false }, 1);

    expect(workerPool.usageRefreshShouldRun(ds)).toBe(false);
    vi.useFakeTimers();
    try {
      // Production entry: no manual pre-arm and no status edge (working→working).
      worker.emit('message', { type: 'screen_update', status: 'working', content: 'still working' });
      expect(ds.usageRefreshTimer).toBeDefined();
      await vi.advanceTimersByTimeAsync(workerPool.USAGE_REFRESH_INTERVAL_MS);
      vi.useRealTimers();
      const update = await sse.nextEvent(
        ev => ev.type === 'session.update' && ev.body?.sessionId === sessionId
          && ev.body?.patch?.contextUsage?.percentUsed === 12,
      );
      expect(update.body.patch).toMatchObject({
        tokenUsage: null,
        credits: 1.5,
        contextUsage: { percentUsed: 12, source: 'qoder-jsonl' },
      });
    } finally {
      vi.useRealTimers();
      ds.lastScreenStatus = 'idle';
      workerPool.syncUsageRefreshTimer(ds);
      expect(ds.usageRefreshTimer).toBeUndefined();
      sessionStore.init(ds.larkAppId, { owner: false });
    }
  });

  it('keeps remembered usage across late attach, reconnect, and primary REST reconcile without changing the dedup baseline', async () => {
    const sessionId = 'qoder-e2e-reconnect';
    const cliSessionId = 'f3c8e9a1-4b2d-4c1a-9e8f-777777777777';
    const ds = createActiveQoderSession(sessionId, cliSessionId);
    workerPool.setActiveSessionsRegistry(new Map<string, DaemonSession>([
      [sessionKey(ds.session.rootMessageId, ds.larkAppId), ds],
    ]));
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    writeFileSync(qoderJsonlPath(cliSessionId), `${makeQoderAssistantLine({
      id: 'msg_reconnect', requestId: 'req_reconnect', ratio: 0.24, credits: 2.81, billable: true,
    })}\n`, 'utf8');

    // No SSE client is attached yet. The daemon remembers the latest publication.
    expect(workerPool.publishLiveSessionUsagePatch(ds)).toBe(true);
    const aggregator = new Aggregator();
    const clientStore = new Store();
    aggregator.on(ev => clientStore.applySse(ev.type, ev.body));

    function expectCurrentUsage(): void {
      const aggregated = aggregator.getSession(sessionId)!;
      expect(extractTokenCells(renderTable([aggregated]))).toEqual(['ctx 24%', '2.81 credits']);
      const browser = clientStore.sessions.get(sessionId)!;
      expect(extractTokenCells(renderTable([browser]))).toEqual(['ctx 24%', '2.81 credits']);
    }

    async function reconcilePrimaryBulkRows(): Promise<void> {
      const refreshed = await reconcileDaemonSessions(
        { larkAppId: ds.larkAppId, ipcPort: handle!.port } as any,
        aggregator,
        new AbortController().signal,
        async port => {
          const response = await fetch(`http://127.0.0.1:${port}/api/sessions`);
          if (!response.ok) throw new Error(`snapshot HTTP ${response.status}`);
          return await response.json() as { sessions: any[] };
        },
      );
      expect(refreshed).toBeDefined();
      // hydrateSessions does not emit to listeners; the browser's following
      // primary-mode GET installs the reconciled aggregate as a new snapshot.
      clientStore.replaceSnapshot(aggregator.getSessions() as any, []);
    }

    async function attachAndReconcile(): Promise<void> {
      sse = new LiveSseClient(`http://127.0.0.1:${handle!.port}/api/events`);
      const spawned = await sse.nextEvent(
        ev => ev.type === 'session.spawned' && ev.body?.session?.sessionId === sessionId,
      );
      // The bulk row itself carries the remembered projection; no extra update
      // frame or fresh transcript read is needed for this connection.
      expect(spawned.body.session).toMatchObject({
        tokenUsage: null,
        credits: 2.81,
        contextUsage: { percentUsed: 24, source: 'qoder-jsonl' },
      });
      aggregator.applyEvent(ds.larkAppId, spawned as any);
      expectCurrentUsage();
      await reconcilePrimaryBulkRows();
      expectCurrentUsage();
    }

    // Late attach and reconnect both survive the primary REST reconcile that
    // immediately follows them in the real dashboard. Keep the first connection
    // open during the second attach to prove replay is not broadcast to others.
    await attachAndReconcile();
    const earlierConnection = sse;
    await attachAndReconcile();
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(earlierConnection!.drainMatching(
      ev => ev.type === 'session.update' && ev.body?.sessionId === sessionId,
    )).toEqual([]);
    await earlierConnection!.close();
    expect(workerPool.publishLiveSessionUsagePatch(ds)).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(sse.drainMatching(ev => ev.type === 'session.update' && ev.body?.sessionId === sessionId)).toEqual([]);

    // A restarted daemon has no remembered baseline. The next authoritative
    // bulk snapshot must clear stale browser values rather than preserve them.
    clearRememberedSessionUsage(ds);
    await reconcilePrimaryBulkRows();
    for (const afterRestart of [aggregator.getSession(sessionId)!, clientStore.sessions.get(sessionId)!]) {
      expect('contextUsage' in afterRestart).toBe(false);
      expect('credits' in afterRestart).toBe(false);
      expect(extractTokenCells(renderTable([afterRestart]))).toEqual(['-', '-']);
    }
  });
});
