import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetForTest,
  _setHookReclaimGraceForTest,
  listPendingAsks,
  registerAsk,
  restorePersistedAsks,
  setAskPersistStore,
  setCanTalkChecker,
  setCardDispatcher,
  submitAsk,
} from '../src/core/ask-broker.js';
import { createAskPersistStore } from '../src/core/ask-persist-store.js';
import type { CreateAskInput } from '../src/core/ask-types.js';
import { composeRowFromActive } from '../src/core/dashboard-rows.js';
import { dashboardEventBus, type DashboardEvent } from '../src/core/dashboard-events.js';
import { deriveSessionTaskStatus } from '../src/core/session-task-status.js';
import type { DaemonSession } from '../src/core/types.js';
import { Store } from '../src/dashboard/web/store.js';

const sessionId = 'permission-dashboard-lifecycle';
const ds = {
  session: {
    sessionId, larkAppId: 'cli_permission_dashboard', cliId: 'claude-code',
    status: 'active', createdAt: '2026-12-07T00:00:00.000Z', chatId: 'oc_permission', rootMessageId: 'om_root',
  },
  larkAppId: 'cli_permission_dashboard', chatId: 'oc_permission', chatType: 'group',
  worker: { pid: 1234 }, lastScreenStatus: 'working', spawnedAt: 1, lastMessageAt: 2,
} as unknown as DaemonSession;

function permissionInput(requestId?: string): CreateAskInput {
  return {
    larkAppId: 'cli_permission_dashboard', chatId: 'oc_permission', rootMessageId: 'om_root', sessionId,
    originKind: 'hook', timeoutMs: 60_000,
    ...(requestId ? { requestId, backendSurvivesRestart: true } : {}),
    questions: [{ prompt: 'Allow?', allowCustom: false, multiSelect: false,
      options: [{ key: 'allow', label: 'Allow' }, { key: 'deny', label: 'Deny' }] }],
  };
}

const unsubscribe: Array<() => void> = [];
function cachedSessionStore(): Store {
  const store = new Store();
  store.replaceSessionsSnapshot([composeRowFromActive(ds)]);
  unsubscribe.push(dashboardEventBus.subscribe((event: DashboardEvent) => {
    if (event.type.startsWith('session.')) store.applySse(event.type, event.body);
  }));
  return store;
}

function cachedFlag(store: Store): boolean | undefined {
  return store.sessions.get(sessionId)?.permissionPromptActive;
}

function wireDispatcher(): void {
  setCanTalkChecker(() => true);
  setCardDispatcher({ send: async ask => ({ messageId: `om_card_${ask.askId}` }) });
}

beforeEach(() => {
  _resetForTest();
  wireDispatcher();
});

afterEach(() => {
  while (unsubscribe.length) unsubscribe.pop()!();
  _resetForTest();
  vi.useRealTimers();
});

describe('native permission prompt dashboard lifecycle', () => {
  it('drives a real cached row false→true→false through the real broker and event bus', async () => {
    const store = cachedSessionStore();
    expect(cachedFlag(store)).toBe(false);

    const waiting = registerAsk(permissionInput());
    const ask = listPendingAsks()[0]!;
    expect(cachedFlag(store)).toBe(true);
    expect(cachedFlag(store)).toBe(composeRowFromActive(ds).permissionPromptActive);
    expect(deriveSessionTaskStatus(store.sessions.get(sessionId))).toMatchObject({ kind: 'needs_you', reason: 'tui_prompt' });

    expect(submitAsk({ askId: ask.askId, nonce: ask.nonce, selections: [['allow']], by: 'ou_answerer' })).toBe('accepted');
    await expect(waiting).resolves.toMatchObject({ kind: 'answered' });
    expect(cachedFlag(store)).toBe(false);
    expect(cachedFlag(store)).toBe(composeRowFromActive(ds).permissionPromptActive);
    expect(deriveSessionTaskStatus(store.sessions.get(sessionId)).kind).toBe('working');
  });

  it('keeps the cached row true when one of two overlapping permission cards settles', async () => {
    const store = cachedSessionStore();
    const first = registerAsk(permissionInput());
    const second = registerAsk(permissionInput());
    const [a, b] = listPendingAsks();
    expect(cachedFlag(store)).toBe(true);

    expect(submitAsk({ askId: a!.askId, nonce: a!.nonce, selections: [['allow']], by: 'ou_answerer' })).toBe('accepted');
    await first;
    expect(cachedFlag(store)).toBe(true);
    expect(cachedFlag(store)).toBe(composeRowFromActive(ds).permissionPromptActive);

    expect(submitAsk({ askId: b!.askId, nonce: b!.nonce, selections: [['deny']], by: 'ou_answerer' })).toBe('accepted');
    await second;
    expect(cachedFlag(store)).toBe(false);
  });

  it('clears the cached row when an unclaimed hook ask is reaped after a fake-clock grace', async () => {
    vi.useFakeTimers();
    _setHookReclaimGraceForTest(1_000);
    const store = cachedSessionStore();
    const abort = new AbortController();
    const waiting = registerAsk(permissionInput('abandoned-permission'), abort.signal);
    expect(cachedFlag(store)).toBe(true);

    abort.abort();
    await expect(waiting).resolves.toMatchObject({ kind: 'invalidated', reason: 'ask caller disconnected' });
    expect(cachedFlag(store)).toBe(true); // dormant but still answerable; not a settlement

    await vi.advanceTimersByTimeAsync(1_000);
    expect(cachedFlag(store)).toBe(false);
    expect(cachedFlag(store)).toBe(composeRowFromActive(ds).permissionPromptActive);
  });

  it('publishes a restored unanswered permission ask into an already-cached false row', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-permission-dashboard-restore-'));
    try {
      setAskPersistStore(createAskPersistStore(dir));
      const abort = new AbortController();
      const disconnected = registerAsk(permissionInput('restored-permission'), abort.signal);
      abort.abort();
      await disconnected; // resumable hook stays dormant + persisted after its caller disconnects

      _resetForTest();
      wireDispatcher();
      setAskPersistStore(createAskPersistStore(dir));
      const store = cachedSessionStore();
      expect(cachedFlag(store)).toBe(false);
      expect(restorePersistedAsks(Date.now(), 'cli_permission_dashboard')).toBe(1);
      expect(cachedFlag(store)).toBe(true);
      expect(cachedFlag(store)).toBe(composeRowFromActive(ds).permissionPromptActive);

      const restored = listPendingAsks()[0]!;
      expect(submitAsk({ askId: restored.askId, nonce: restored.nonce,
        selections: [['allow']], by: 'ou_answerer' })).toBe('accepted');
      expect(cachedFlag(store)).toBe(false);
    } finally {
      _resetForTest();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
