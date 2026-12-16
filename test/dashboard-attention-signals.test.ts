// test/dashboard-attention-signals.test.ts
//
// Attention signals for the dashboard sessions board (needs-you column):
//   - composeRowFromActive carries pendingRepo / tuiPromptActive
//   - publishAttentionPatch emits a session.update derived from live state
//   - announcePendingRepoSession announces card-waiting sessions (which have
//     no worker yet, so the normal spawn-time announce never fires) and
//     no-ops for non-pending sessions
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { resolveSessionDisplayTitle } from '../src/core/session-display-title.js';
import {
  composeRowFromActive,
  composeRowFromClosed,
  composeRowFromPersistedActive,
} from '../src/core/dashboard-rows.js';
import {
  announcePendingRepoSession,
  announceSessionRow,
  clearAgentAttention,
  publishAttentionPatch,
  publishClosedSessionPatch,
  publishLastInputFromBotPatch,
  publishNativeTopicLinkPatch,
  publishSessionMessagePreviewPatch,
} from '../src/core/session-activity.js';
import { publishSessionCliTitlePreview, publishSessionRuntimePreview } from '../src/core/session-display-preview.js';
import { dashboardEventBus, type DashboardEvent } from '../src/core/dashboard-events.js';
import { deriveSessionTaskStatus } from '../src/core/session-task-status.js';
import { Aggregator } from '../src/dashboard/aggregator.js';
import { fillNativeTopicId } from '../src/core/native-topic-id.js';
import { attentionWaitSince } from '../src/dashboard/web/ui.js';
import {
  setTerminalProxyPort,
  setTerminalExternalPort,
  resetTerminalProxy,
} from '../src/core/terminal-url.js';
import type { DaemonSession } from '../src/core/types.js';
import { recordWorkerCliInputBacklog } from '../src/core/cli-input-backlog.js';

function makeDs(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    session: {
      sessionId: 'sess-1',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      title: 't',
      status: 'active',
      createdAt: new Date(1000).toISOString(),
    },
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: 'cli_app',
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: 1000,
    cliVersion: 'test',
    lastMessageAt: 1000,
    hasHistory: false,
    ...overrides,
  } as DaemonSession;
}

function collectEvents(): DashboardEvent[] {
  const seen: DashboardEvent[] = [];
  const off = dashboardEventBus.subscribe(e => seen.push(e));
  // vitest runs this file in one process — detach after each test via closure
  collectEvents.off = off;
  return seen;
}
collectEvents.off = () => {};

describe('attention signals', () => {
  it('refreshes the title and observed effort over SSE without replaying unchanged runtime updates', () => {
    const ds = makeDs({ activeModel: 'test-model', activeReasoningEffort: 'medium' });
    const events = collectEvents();
    publishSessionRuntimePreview(ds);
    publishSessionRuntimePreview(ds);
    ds.activeReasoningEffort = 'high';
    publishSessionRuntimePreview(ds);
    Object.assign(ds.session, { cliId: 'codex', cliSessionId: 'now', cliTitleNativeSessionId: 'now', cliAutoTitle: '网关排障' });
    publishSessionCliTitlePreview(ds);
    ds.session.cliSessionId = 'new';
    ds.session.dashboardTaskSinceMs = Date.now();
    publishSessionCliTitlePreview(ds);
    ds.workerGeneration = 2;
    publishSessionRuntimePreview(ds);
    ds.session.status = 'closed';
    ds.activeReasoningEffort = 'low';
    publishSessionRuntimePreview(ds);
    expect(events.map(event => event.body)).toMatchObject([
      { patch: { previewRuntime: { reasoningEffort: 'medium' } } },
      { patch: { previewRuntime: { reasoningEffort: 'high' } } },
      { patch: { previewCliTitle: '网关排障' } },
      { patch: { previewCliTitle: null, previewTaskSince: ds.session.dashboardTaskSinceMs, previewTaskTitle: null } },
      { patch: { previewRuntime: { reasoningEffort: 'high' } } },
    ]);
  });

  it('takes launch model and effort from a single source even when one field is absent', () => {
    const ds = makeDs({ initConfig: { reasoningEffort: 'high' } as DaemonSession['initConfig'] });
    Object.assign(ds.session, { model: 'old-model', reasoningEffort: 'low', creationSource: 'other',
      cliSessionId: 'now', cliTitleNativeSessionId: 'now', cliAutoTitle: '本周成本' });
    const row = composeRowFromActive(ds);
    expect(row.previewRuntime?.model).toBeUndefined();
    expect(row.previewRuntime?.reasoningEffort).toBe('high');
    expect(row.previewCliTitle).toBe('本周成本');
    ds.initConfig = { model: 'new-model' } as DaemonSession['initConfig'];
    expect(composeRowFromActive(ds).previewRuntime?.reasoningEffort).toBeUndefined();
  });

  it('keeps a meeting receiver from adopting the group title or a delivery summary', () => {
    const ds = makeDs({});
    Object.assign(ds.session, { title: '', creationSource: 'other', cliSessionId: 'now',
      cliTitleNativeSessionId: 'now', cliAutoTitle: '群内自动标题',
      vcMeetingReceiver: { listenerAppId: 'app', meetingId: 'meet', memberId: 'user', memberEpoch: 1 } });
    const row = composeRowFromActive(ds);
    expect(row.previewCliTitle).toBeNull();
    expect(resolveSessionDisplayTitle({ ...row, title: '', lastMessageAt: 10,
      lastTurn: { outcome: 'delivered', summary: '群内的最新回复', at: 11 } }, 'task', '会议群')).toBe('会议群');
  });

  it('projects current native titles and separates observed model/effort from saved settings', () => {
    const ds = makeDs({ activeModel: 'live-model', activeReasoningEffort: 'high' });
    Object.assign(ds.session, { cliId: 'codex', cliSessionId: 'now', cliTitleNativeSessionId: 'now',
      cliAutoTitle: '[BotMux·Lark] 网关排障', model: 'saved-model', reasoningEffort: 'medium' });
    const row = composeRowFromActive(ds);
    expect(row.previewCliTitle).toBe('网关排障');
    expect(row.title).toBe('t');
    expect(row.previewRuntime).toMatchObject({ model: 'live-model', reasoningEffort: 'high' });
    ds.activeReasoningEffort = undefined;
    expect(composeRowFromActive(ds).previewRuntime?.reasoningEffort).toBeUndefined();
    expect(composeRowFromPersistedActive(ds.session).previewRuntime).toMatchObject({ model: 'saved-model', reasoningEffort: 'medium' });
    expect(composeRowFromClosed({ ...ds.session, status: 'closed' }).previewCliTitle).toBe('网关排障');
    ds.session.cliSessionId = 'new';
    expect(composeRowFromActive(ds).previewCliTitle).toBeFalsy();
    ds.session.cliSessionId = 'now';
    ds.session.nativeSessionTitleUserDefined = true;
    expect(composeRowFromActive(ds).previewCliTitle).toBeFalsy();
  });

  beforeEach(() => {
    collectEvents.off();
  });

  it('composeRowFromActive exposes pendingRepo and tuiPromptActive', () => {
    const row = composeRowFromActive(makeDs({ pendingRepo: true, tuiPromptCardId: 'om_card' }));
    expect(row.pendingRepo).toBe(true);
    expect(row.tuiPromptActive).toBe(true);

    const quiet = composeRowFromActive(makeDs());
    expect(quiet.pendingRepo).toBe(false);
    expect(quiet.tuiPromptActive).toBe(false);
  });

  it('restored rows retain an in-flight blocker and its human-readable reason', () => {
    const ds = makeDs();
    ds.session.lastMessageAt = new Date(1000).toISOString();
    ds.session.lastTurn = { turnId: 'old', outcome: 'delivered', at: 900, summary: '上一轮' };
    ds.session.turnDeliveryBlocks = {
      current: { at: 1100, messageId: 'om_block', reason: '缺生产库权限' },
    };
    const row = composeRowFromPersistedActive(ds.session);
    expect(row.turnDeliveryBlocks).toEqual(ds.session.turnDeliveryBlocks);
    expect(deriveSessionTaskStatus(row, 1200)).toEqual({
      kind: 'needs_you', reason: 'attention', detail: '缺生产库权限', at: 1100,
    });
  });

  it('exposes live queued input separately from parked-session queued state', () => {
    const worker = {} as any;
    const ds = makeDs({ worker, workerReady: true, cliReady: true, lastScreenStatus: 'idle' });
    recordWorkerCliInputBacklog(worker, { pending: true });
    try {
      const row = composeRowFromActive(ds, { includeTokenUsage: false });
      expect(row).toMatchObject({ status: 'idle', queued: false, inputPending: true });
      expect(row.waiting).toMatchObject({ reason: 'cli_input' });

      recordWorkerCliInputBacklog(worker, { pending: false });
      const drained = composeRowFromActive(ds, { includeTokenUsage: false });
      expect(drained.inputPending).toBeUndefined();
      expect(drained.waiting).toBeNull();
    } finally {
      recordWorkerCliInputBacklog(worker, { pending: false });
    }
  });

  it('composeRowFromActive exposes live background work for the kanban keep-on-board rule', () => {
    const active = makeDs({ worker: {} as any, lastScreenStatus: 'idle', backgroundTaskCount: 2 });
    expect(composeRowFromActive(active).backgroundTaskCount).toBe(2);
    expect(composeRowFromActive(makeDs({ worker: {} as any, lastScreenStatus: 'idle' })).backgroundTaskCount).toBeUndefined();
  });

  it('projects the frozen runtime identity without changing the adapter id', () => {
    const ds = makeDs();
    ds.session.cliId = 'codex';
    ds.session.cliRuntime = {
      id: 'vendor-codex',
      displayName: 'Vendor Codex',
      executable: '/opt/vendor-codex',
      source: 'configured',
      update: { provider: 'none' },
    };
    expect(composeRowFromActive(ds)).toMatchObject({
      cliId: 'codex',
      runtimeId: 'vendor-codex',
      runtimeDisplayName: 'Vendor Codex',
    });

    const legacy = structuredClone(ds.session);
    delete legacy.cliRuntime;
    legacy.cliPathOverride = 'C:\\tools\\legacy-codex.exe';
    expect(composeRowFromClosed(legacy)).toMatchObject({
      cliId: 'codex',
      runtimeId: 'legacy-codex.exe',
      runtimeDisplayName: 'legacy-codex.exe',
    });
  });

  it('composeRowFromActive marks restored workerless active sessions as dormant', () => {
    expect(composeRowFromActive(makeDs()).status).toBe('dormant');
    expect(composeRowFromActive(makeDs({ worker: {} as any })).status).toBe('starting');
    // Stale screen state belongs to the process that was suspended. Without a
    // live process the logical session is dormant; with one it remains idle.
    expect(composeRowFromActive(makeDs({ lastScreenStatus: 'idle' })).status).toBe('dormant');
    expect(composeRowFromActive(makeDs({ worker: {} as any, lastScreenStatus: 'idle' })).status).toBe('idle');

    const queued = makeDs();
    queued.session.queued = true;
    expect(composeRowFromActive(queued).status).toBe('idle');
  });

  it('composeRowFromActive carries the agent raise-hand signal with its reason', () => {
    const raised = composeRowFromActive(makeDs({
      agentAttention: { kind: 'authz', reason: '需要 prod 部署授权', at: 1234 },
    }));
    // `at` (raise time) is exposed so the UI shows a true "waiting since" time
    expect(raised.agentAttention).toEqual({ kind: 'authz', reason: '需要 prod 部署授权', at: 1234 });

    // quiet sessions omit the field entirely (not a needs-you row)
    expect(composeRowFromActive(makeDs()).agentAttention).toBeUndefined();
  });

  it('composeRowFromActive carries the session scope (locate vs open-chat)', () => {
    const chatScoped = makeDs();
    chatScoped.session.scope = 'chat';
    expect(composeRowFromActive(chatScoped).scope).toBe('chat');

    const threadScoped = makeDs();
    threadScoped.session.scope = 'thread';
    expect(composeRowFromActive(threadScoped).scope).toBe('thread');

    // legacy sessions persisted before the scope field existed
    expect(composeRowFromActive(makeDs()).scope).toBeUndefined();
  });

  it('composeRowFromActive exposes the latest Bot-authored inbound turn as an inferred signal', () => {
    const botTriggered = makeDs();
    botTriggered.session.quoteTargetSenderIsBot = true;
    expect(composeRowFromActive(botTriggered).lastInputFromBot).toBe(true);

    const humanTriggered = makeDs();
    humanTriggered.session.quoteTargetSenderIsBot = false;
    expect(composeRowFromActive(humanTriggered).lastInputFromBot).toBe(false);
  });

  it('publishLastInputFromBotPatch updates the inferred sender signal in real time', () => {
    const seen = collectEvents();
    const ds = makeDs();
    ds.session.quoteTargetSenderIsBot = true;
    publishLastInputFromBotPatch(ds);
    ds.session.quoteTargetSenderIsBot = false;
    publishLastInputFromBotPatch(ds);

    expect(seen).toEqual([
      {
        type: 'session.update',
        body: { sessionId: 'sess-1', patch: { lastInputFromBot: true } },
      },
      {
        type: 'session.update',
        body: { sessionId: 'sess-1', patch: { lastInputFromBot: false } },
      },
    ]);
  });

  it('immediately adds a direct topic link to an already-hydrated active row', () => {
    const ds = makeDs();
    ds.session.scope = 'thread';
    const aggregator = new Aggregator();
    aggregator.hydrateSessions(ds.larkAppId, [composeRowFromActive(ds)]);
    expect(aggregator.getSession('sess-1')?.feishuThreadLink).toBeUndefined();

    const seen = collectEvents();
    expect(fillNativeTopicId(ds.session, 'thread', 'omt_original')).toBe(true);
    expect(publishNativeTopicLinkPatch(ds)).toBe(true);
    expect(seen).toEqual([{
      type: 'session.update',
      body: {
        sessionId: 'sess-1',
        patch: { feishuThreadLink: expect.stringContaining('open_thread_id=omt_original') },
      },
    }]);
    aggregator.applyEvent(ds.larkAppId, seen[0]);
    expect(aggregator.getSession('sess-1')?.feishuThreadLink).toContain('open_thread_id=omt_original');

    // A repeated message cannot overwrite the original topic or emit another
    // Dashboard patch; malformed/chat ids are rejected before this helper.
    expect(fillNativeTopicId(ds.session, 'thread', 'omt_other')).toBe(false);
    expect(fillNativeTopicId(ds.session, 'chat', 'omt_chat')).toBe(false);
    expect(seen).toHaveLength(1);
  });

  it('does not publish a native topic patch without a valid link', () => {
    const seen = collectEvents();
    expect(publishNativeTopicLinkPatch(makeDs())).toBe(false);
    expect(seen).toEqual([]);
  });

  it('publishSessionMessagePreviewPatch refreshes the exchange after queue append', () => {
    const previousDataDir = process.env.SESSION_DATA_DIR;
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-preview-patch-'));
    config.session.dataDir = dataDir;
    try {
      mkdirSync(join(dataDir, 'queues'), { recursive: true });
      writeFileSync(join(dataDir, 'queues', 'om_root.jsonl'), `${JSON.stringify({
        senderType: 'user',
        content: 'latest question',
        createTime: '2000',
      })}\n`);
      const seen = collectEvents();

      publishSessionMessagePreviewPatch(makeDs());

      expect(seen).toEqual([{
        type: 'session.update',
        body: {
          sessionId: 'sess-1',
          patch: expect.objectContaining({
            previewUserText: 'latest question',
            previewUserAt: 2_000,
            previewBotState: 'waiting',
          }),
        },
      }]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousDataDir;
    }
  });

  it('publishClosedSessionPatch clears every merged preview field', () => {
    const seen = collectEvents();

    publishClosedSessionPatch('sess-1', 2_000, { tokenUsage: null });

    expect(seen).toEqual([{
      type: 'session.update',
      body: {
        sessionId: 'sess-1',
        patch: {
          status: 'closed',
          closedAt: 2_000,
          tokenUsage: null,
          previewTaskTitle: null,
          previewUserText: null,
          previewBotText: null,
          previewUserFullText: null,
          previewBotFullText: null,
          previewUserAt: null,
          previewBotAt: null,
          previewBotState: null,
          queuedActivationPending: null,
          queuedActivationTailCount: null,
          // #4053 waiting projection is cleared explicitly on close.
          waiting: null,
          // PR #4131 follow-up: the boot-local restore-failure marker is cleared too.
          restoreFailed: null,
        },
      },
    }]);
  });

  it('composeRowFromActive exposes backend metadata for external session bridges', () => {
    const zmx = makeDs();
    zmx.session.backendType = 'zmx';
    zmx.session.titleUpdatedAt = '2026-07-13T10:00:00.000Z';
    zmx.session.titleSource = 'agent';
    expect(composeRowFromActive(zmx)).toMatchObject({
      backendType: 'zmx',
      backendSessionName: 'bmx-sess-1',
      titleUpdatedAt: '2026-07-13T10:00:00.000Z',
      titleSource: 'agent',
    });

    const herdr = makeDs();
    herdr.session.backendType = 'herdr';
    herdr.session.persistentBackendTarget = {
      backendType: 'herdr',
      sessionName: 'botmux',
      agentName: 'botmux-sess-1',
    };
    expect(composeRowFromActive(herdr)).toMatchObject({
      backendType: 'herdr',
      backendSessionName: 'botmux',
    });

    const adopted = makeDs();
    adopted.session.backendType = 'zmx';
    adopted.session.adoptedFrom = { source: 'tmux', tmuxTarget: 'user:1.0', cwd: '/repo' };
    expect(composeRowFromActive(adopted).backendSessionName).toBeUndefined();

    const closed = { ...zmx.session, status: 'closed' as const, closedAt: '2026-07-13T11:00:00.000Z' };
    expect(composeRowFromClosed(closed)).toMatchObject({
      status: 'closed',
      backendType: 'zmx',
      backendSessionName: 'bmx-sess-1',
    });

    const legacy = { ...closed, backendType: undefined };
    expect(composeRowFromClosed(legacy).backendSessionName).toBeUndefined();
  });

  it('composeRowFromPersistedActive keeps quarantined backend metadata and previews', () => {
    const previousDataDir = process.env.SESSION_DATA_DIR;
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-persisted-row-'));
    config.session.dataDir = dataDir;
    try {
      mkdirSync(join(dataDir, 'queues'), { recursive: true });
      writeFileSync(join(dataDir, 'queues', 'om_root.jsonl'), `${JSON.stringify({
        senderType: 'user',
        content: 'pending recovery question',
        createTime: '3000',
      })}\n`);

      const ds = makeDs();
      ds.session.backendType = 'zmx';
      ds.session.restoreQuarantinedAt = '2026-07-31T00:00:00.000Z';
      const row = composeRowFromPersistedActive(ds.session);

      expect(row).toMatchObject({
        status: 'dormant',
        backendType: 'zmx',
        backendSessionName: 'bmx-sess-1',
        quarantined: true,
        previewUserText: 'pending recovery question',
        previewUserAt: 3_000,
        previewBotState: 'waiting',
      });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousDataDir;
    }
  });

  it('publishAttentionPatch emits session.update derived from session state', () => {
    const seen = collectEvents();
    publishAttentionPatch(makeDs({ tuiPromptCardId: 'om_card' }));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({
      type: 'session.update',
      body: {
        sessionId: 'sess-1',
        // The tuiPromptCardId fixture derives the user_input wait projection;
        // timestamps are clock-derived, so assert the reason contract only.
        patch: {
          pendingRepo: false,
          tuiPromptActive: true,
          agentAttention: null,
          waiting: expect.objectContaining({ reason: 'user_input' }),
        },
      },
    });
  });

  it('publishAttentionPatch carries agentAttention (object when raised, null to clear)', () => {
    const seen = collectEvents();
    const ds = makeDs({ agentAttention: { kind: 'decision', reason: '要删 old_users 表', at: 5 } });
    publishAttentionPatch(ds);
    ds.agentAttention = undefined;
    publishAttentionPatch(ds);
    expect(seen.map(e => (e as any).body.patch.agentAttention)).toEqual([
      { kind: 'decision', reason: '要删 old_users 表', at: 5 },
      null,
    ]);
  });

  it('clearAgentAttention clears once and publishes the null patch', () => {
    const seen = collectEvents();
    const ds = makeDs({ agentAttention: { kind: 'blocked', reason: '缺权限', at: 5 } });

    expect(clearAgentAttention(ds)).toBe(true);
    expect(ds.agentAttention).toBeUndefined();
    expect(clearAgentAttention(ds)).toBe(false);
    expect(seen.map(e => (e as any).body.patch.agentAttention)).toEqual([null]);
  });

  it('publishAttentionPatch reflects cleared signals (idempotent re-derive)', () => {
    const seen = collectEvents();
    const ds = makeDs({ pendingRepo: true });
    publishAttentionPatch(ds);
    ds.pendingRepo = false;
    publishAttentionPatch(ds);
    expect(seen.map(e => (e as any).body.patch.pendingRepo)).toEqual([true, false]);
  });

  it('announcePendingRepoSession publishes a full session.spawned row when pending', () => {
    const seen = collectEvents();
    announcePendingRepoSession(makeDs({ pendingRepo: true }));
    expect(seen).toHaveLength(1);
    expect(seen[0].type).toBe('session.spawned');
    const row = (seen[0] as any).body.session;
    expect(row.sessionId).toBe('sess-1');
    expect(row.pendingRepo).toBe(true);
    expect(row.status).toBe('dormant'); // no live worker/screen yet; pendingRepo still routes it to needs-you
  });

  it('announceSessionRow publishes a full session.spawned row for restored active sessions', () => {
    const seen = collectEvents();
    announceSessionRow(makeDs({ hasHistory: true }));
    expect(seen).toHaveLength(1);
    expect(seen[0].type).toBe('session.spawned');
    const row = (seen[0] as any).body.session;
    expect(row.sessionId).toBe('sess-1');
    expect(row.hasHistory).toBe(true);
    expect(row.status).toBe('dormant');
  });

  it('announcePendingRepoSession is a no-op when the session is not pending', () => {
    const seen = collectEvents();
    announcePendingRepoSession(makeDs({ pendingRepo: false }));
    announcePendingRepoSession(makeDs());
    expect(seen).toHaveLength(0);
  });

  it('attentionWaitSince prefers agent raise time and falls back safely', () => {
    expect(attentionWaitSince({ agentAttention: { at: 1234 }, lastMessageAt: 9999 })).toBe(1234);
    expect(attentionWaitSince({ pendingRepo: true, lastMessageAt: 9999 })).toBe(9999);
    expect(attentionWaitSince({ agentAttention: { at: 'bad' }, lastMessageAt: 9999 })).toBe(9999);
    expect(attentionWaitSince({})).toBe(0);
  });
});

// The dashboard "open terminal" link is built from row.proxyPort (sessions.ts
// terminalHref), NOT buildTerminalUrl — so the row must carry the SAME advertised
// port the card links use, or the relay scenario gives a broken dashboard link.
describe('composeRowFromActive — advertised proxy port (WEB_EXTERNAL_PORT)', () => {
  afterEach(() => resetTerminalProxy());

  it('advertises WEB_EXTERNAL_PORT (relay port) to the dashboard, not the local proxy port', () => {
    setTerminalProxyPort(8800);     // local bound proxy port
    setTerminalExternalPort(9000);  // WEB_EXTERNAL_PORT + botIndex
    expect(composeRowFromActive(makeDs()).proxyPort).toBe(9000);
  });

  it('advertises the bound proxy port when WEB_EXTERNAL_PORT is unset', () => {
    setTerminalProxyPort(8800);
    expect(composeRowFromActive(makeDs()).proxyPort).toBe(8800);
  });

  it('omits proxyPort (→ frontend uses direct webPort) when the proxy never bound', () => {
    resetTerminalProxy();
    setTerminalExternalPort(9000);
    expect(composeRowFromActive(makeDs()).proxyPort).toBeUndefined();
  });
});
