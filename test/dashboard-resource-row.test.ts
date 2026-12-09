import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import { deriveSessionTaskStatus } from '../src/core/session-task-status.js';
import { selectReplyMessageId } from '../src/core/reply-message.js';

const pendingAsks: Array<Record<string, unknown>> = [];
vi.mock('../src/core/ask-broker.js', () => ({ listPendingAsks: () => pendingAsks }));
afterEach(() => { pendingAsks.length = 0; });

vi.mock('../src/core/cost-calculator.js', () => ({
  getSessionUsageWithContext: vi.fn(() => ({ snapshot: { context: null, tokens: null, turnTokens: null } })),
}));

import {
  composeRowFromActive,
  composeRowFromClosed,
  composeRowFromPersistedActive,
} from '../src/core/dashboard-rows.js';

describe('dashboard resource row fields', () => {
  it('projects a pending native permission card as needs-you without a TUI card', () => {
    const session = { sessionId: 'approval-session', larkAppId: 'app', cliId: 'claude-code',
      status: 'active', createdAt: '2026-07-09T00:00:00.000Z', chatId: 'oc_chat', rootMessageId: 'om_root' };
    const ds = { session, larkAppId: 'app', chatId: 'oc_chat', chatType: 'group',
      worker: { pid: 1234 }, lastScreenStatus: 'working', spawnedAt: 1, lastMessageAt: 2 } as unknown as DaemonSession;
    const ask = { larkAppId: 'app', sessionId: 'approval-session', originKind: 'hook',
      questions: [{ allowCustom: false, options: [{ key: 'allow' }, { key: 'deny' }] }] };
    expect(deriveSessionTaskStatus(composeRowFromActive(ds)).kind).toBe('working');
    for (const unrelated of [{ ...ask, larkAppId: 'other' }, { ...ask, sessionId: 'other' },
      { ...ask, originKind: 'explicit' }]) {
      pendingAsks.splice(0, pendingAsks.length, unrelated);
      expect(deriveSessionTaskStatus(composeRowFromActive(ds)).kind).toBe('working');
    }
    pendingAsks.splice(0, pendingAsks.length, ask);
    const row = composeRowFromActive(ds);
    expect(row.tuiPromptActive).toBe(false);
    expect(deriveSessionTaskStatus(row)).toMatchObject({ kind: 'needs_you', reason: 'tui_prompt' });
    pendingAsks.length = 0;
    expect(deriveSessionTaskStatus(composeRowFromActive(ds)).kind).toBe('working');
  });

  it('keeps retained incoming reply contexts on active, persisted-active and closed rows', () => {
    // `botmux send` resolves its session through the daemon's GET /api/sessions/:id,
    // which serves these rows; --reply-to accepts only a retained om_ id.
    const session = { sessionId: 'sid', larkAppId: 'app', cliId: 'codex' as const,
      status: 'active' as const, createdAt: '2026-07-09T00:00:00.000Z',
      chatId: 'oc_chat', rootMessageId: 'om_first', title: 'topic',
      turnReplyContexts: { om_question: { target: { mode: 'plain' as const, chatId: 'oc_chat' } } } };
    const ds = { session, larkAppId: 'app', chatId: 'oc_chat', chatType: 'group', scope: 'chat',
      workerPort: null, workerToken: null, spawnedAt: 1, lastMessageAt: 2 } as unknown as DaemonSession;
    for (const composed of [composeRowFromActive(ds), composeRowFromPersistedActive(session),
      composeRowFromClosed({ ...session, status: 'closed' })]) {
      const row = JSON.parse(JSON.stringify(composed));
      expect(selectReplyMessageId(row, undefined, undefined, 'om_question')).toBe('om_question');
      expect(() => selectReplyMessageId(row, undefined, undefined, 'om_unknown')).toThrow();
    }
  });

  it('exposes active worker and adopted CLI pids', () => {
    const ds = {
      session: {
        sessionId: 's1',
        larkAppId: 'app',
        cliId: 'codex',
        status: 'active',
        createdAt: '2026-07-09T00:00:00.000Z',
        lastMessageAt: '2026-07-09T00:00:02.000Z',
        chatId: 'oc_1',
        rootMessageId: 'om_1',
        title: 'topic',
      },
      larkAppId: 'app',
      chatId: 'oc_1',
      chatType: 'group',
      scope: 'thread',
      worker: { pid: 1234 },
      workerPort: null,
      workerToken: null,
      spawnedAt: 1,
      lastMessageAt: 2,
      cliVersion: 'x',
      hasHistory: false,
      agentAttention: { kind: 'blocked', reason: 'need input', at: 3 },
      adoptedFrom: { originalCliPid: 4321, cwd: '/repo' },
    } as unknown as DaemonSession;

    const row = composeRowFromActive(ds);

    expect(row.spawnedAt).toBe(Date.parse('2026-07-09T00:00:00.000Z'));
    expect(row.lastMessageAt).toBe(Date.parse('2026-07-09T00:00:02.000Z'));
    expect(row.agentAttention).toEqual({ kind: 'blocked', reason: 'need input', at: 3 });
    expect(row.workerPid).toBe(1234);
    expect(row.adoptCliPid).toBe(4321);
  });

  it('does not expose a stale persisted session pid when no live worker exists', () => {
    const ds = {
      session: {
        sessionId: 's1',
        larkAppId: 'app',
        cliId: 'codex',
        status: 'active',
        createdAt: '2026-07-09T00:00:00.000Z',
        chatId: 'oc_1',
        rootMessageId: 'om_1',
        pid: 9876,
      },
      larkAppId: 'app',
      chatId: 'oc_1',
      chatType: 'group',
      scope: 'thread',
      workerPort: null,
      workerToken: null,
      spawnedAt: 1,
      lastMessageAt: 2,
    } as unknown as DaemonSession;

    const row = composeRowFromActive(ds);

    expect(row).not.toHaveProperty('workerPid');
  });

  it('does not add resource pid fields to closed rows', () => {
    const row = composeRowFromClosed({
      sessionId: 's1',
      larkAppId: 'app',
      cliId: 'codex',
      status: 'closed',
      createdAt: '2026-07-09T00:00:00.000Z',
      closedAt: '2026-07-09T00:01:00.000Z',
      chatId: 'oc_1',
      rootMessageId: 'om_1',
      title: 'topic',
      adoptedFrom: { originalCliPid: 4321, cwd: '/repo' },
    });

    expect(row).not.toHaveProperty('workerPid');
    expect(row).not.toHaveProperty('adoptCliPid');
  });

  it('publishes native topic id as threadId for active thread-scope rows', () => {
    const ds = {
      session: {
        sessionId: 's_thread',
        larkAppId: 'app',
        cliId: 'codex',
        status: 'active',
        createdAt: '2026-07-09T00:00:00.000Z',
        chatId: 'oc_thread',
        rootMessageId: 'om_thread',
        scope: 'thread',
        larkThreadId: 'omt_native_thread_active',
      },
      larkAppId: 'app',
      chatId: 'oc_thread',
      chatType: 'group',
      scope: 'thread',
      workerPort: null,
      workerToken: null,
      spawnedAt: 1,
      lastMessageAt: 2,
    } as unknown as DaemonSession;

    const row = composeRowFromActive(ds);
    expect(row.threadId).toBe('omt_native_thread_active');
    expect(row.feishuThreadLink).toBeDefined();
  });

  it('publishes native topic id as threadId for closed thread-scope rows', () => {
    const row = composeRowFromClosed({
      sessionId: 's_closed_thread',
      larkAppId: 'app',
      cliId: 'codex',
      status: 'closed',
      createdAt: '2026-07-09T00:00:00.000Z',
      closedAt: '2026-07-09T00:01:00.000Z',
      chatId: 'oc_thread',
      rootMessageId: 'om_thread',
      scope: 'thread',
      larkThreadId: 'omt_native_thread_closed',
      title: 'topic',
    } as never);
    expect(row.threadId).toBe('omt_native_thread_closed');
  });

  it('publishes native topic id as threadId for persisted-active thread-scope rows', () => {
    const row = composeRowFromPersistedActive({
      sessionId: 's_persisted_thread',
      larkAppId: 'app',
      cliId: 'codex',
      status: 'active',
      createdAt: '2026-07-09T00:00:00.000Z',
      chatId: 'oc_thread',
      rootMessageId: 'om_thread',
      scope: 'thread',
      larkThreadId: 'omt_native_thread_persisted',
      title: 'topic',
    } as never);
    expect(row.threadId).toBe('omt_native_thread_persisted');
  });

  it('does not fabricate threadId for chat-scope sessions even with larkThreadId set', () => {
    const row = composeRowFromClosed({
      sessionId: 's_chat',
      larkAppId: 'app',
      cliId: 'codex',
      status: 'closed',
      createdAt: '2026-07-09T00:00:00.000Z',
      chatId: 'oc_chat',
      rootMessageId: 'om_chat',
      scope: 'chat',
      larkThreadId: 'omt_should_be_ignored',
    } as never);
    expect(row.threadId).toBeUndefined();
  });

  it('rejects non-native topic id shapes (only omt_* is durable identity)', () => {
    const ds = {
      session: {
        sessionId: 's_bad',
        larkAppId: 'app',
        cliId: 'codex',
        status: 'active',
        createdAt: '2026-07-09T00:00:00.000Z',
        chatId: 'oc_bad',
        rootMessageId: 'om_bad',
        scope: 'thread',
        larkThreadId: 'om_not_native',
      },
      larkAppId: 'app',
      chatId: 'oc_bad',
      chatType: 'group',
      scope: 'thread',
      workerPort: null,
      workerToken: null,
      spawnedAt: 1,
      lastMessageAt: 2,
    } as unknown as DaemonSession;

    const row = composeRowFromActive(ds);
    expect(row.threadId).toBeUndefined();
    expect(row.feishuThreadLink).toBeUndefined();
  });
});
