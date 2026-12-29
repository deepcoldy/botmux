import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import type { PendingAsk } from '../src/core/ask-types.js';
import type { Session } from '../src/types.js';

vi.mock('../src/core/cost-calculator.js', () => ({
  getSessionUsageWithContext: vi.fn(() => ({
    snapshot: {
      context: { usedTokens: 500, windowTokens: 1000 },
      turnTokens: null,
      tokens: {
        in: 500,
        out: 100,
        inputTokens: 500,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        turns: 1,
        model: 'host-model',
      },
    },
    contextObservation: {
      measuredAtMs: 1_700_000_000_000,
      compactions: 0,
      source: 'claude-transcript',
    },
  })),
}));

vi.mock('../src/services/todo-state.js', () => ({
  readSessionOpenTodos: vi.fn(() => ({
    total: 2,
    done: 1,
    remaining: 1,
    hasInProgress: true,
    items: [{ status: 'in_progress', text: 'host secret todo' }],
  })),
}));

vi.mock('../src/core/ask-broker.js', () => ({
  listPendingAsks: vi.fn(() => []),
}));

vi.mock('../src/services/transcript-resolver.js', () => ({
  sessionTraexHome: vi.fn(() => '/host/traex-home'),
  traexHomeFromSpawn: vi.fn(() => '/spawn/traex-home'),
}));

vi.mock('../src/services/qoder-live-notifications.js', () => ({
  sanitizeQoderRuntimeMode: (raw: unknown) => (typeof raw === 'string' && raw.trim() ? raw.trim() : undefined),
  boundQoderAvailableCommands: (raw: unknown) => (Array.isArray(raw) ? raw : undefined),
  mergeQoderLiveUsageWithRowUsage: vi.fn((base: unknown) => base),
}));

vi.mock('../src/services/atomcode-live-notifications.js', () => ({
  mergeAtomcodeLiveUsageWithRowUsage: vi.fn((base: unknown) => base),
}));

import { getSessionUsageWithContext } from '../src/core/cost-calculator.js';
import { readSessionOpenTodos } from '../src/services/todo-state.js';
import { listPendingAsks } from '../src/core/ask-broker.js';
import { sessionTraexHome } from '../src/services/transcript-resolver.js';
import { mergeQoderLiveUsageWithRowUsage } from '../src/services/qoder-live-notifications.js';
import { mergeAtomcodeLiveUsageWithRowUsage } from '../src/services/atomcode-live-notifications.js';
import {
  MAX_FAILED_RESTORE_ROWS,
  composeRowFromActive,
  composeRowFromClosed,
  composeRowFromPersistedActive,
  safeRiffAccessUrl,
  setDashboardRestoreFailure,
} from '../src/core/dashboard-rows.js';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'sess-hardening-1',
    cliSessionId: 'native-cli-1',
    cliId: 'claude-code',
    larkAppId: 'cli_app_hardening',
    chatId: 'oc_chat_hardening',
    rootMessageId: 'om_root_hardening',
    title: 'hardening',
    status: 'active',
    createdAt: '2026-08-01T00:00:00.000Z',
    lastMessageAt: '2026-08-01T00:05:00.000Z',
    workingDir: '/repo/project',
    ...overrides,
  };
}

function makeDs(
  dsOverrides: Partial<DaemonSession> = {},
  sessionOverrides: Partial<Session> = {},
): DaemonSession {
  const session = makeSession(sessionOverrides);
  return {
    session,
    worker: { pid: 4321, killed: false } as DaemonSession['worker'],
    workerPort: 9123,
    workerToken: 'tok',
    larkAppId: session.larkAppId ?? 'cli_app_hardening',
    chatId: session.chatId,
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.parse('2026-08-01T00:00:00.000Z'),
    cliVersion: '1.0.0',
    lastMessageAt: Date.parse('2026-08-01T00:05:00.000Z'),
    hasHistory: false,
    workingDir: session.workingDir,
    ...dsOverrides,
  } as DaemonSession;
}

const restoreFailureCleanupIds: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  while (restoreFailureCleanupIds.length > 0) {
    setDashboardRestoreFailure(restoreFailureCleanupIds.pop()!, false);
  }
});

describe('remote-runner host boundary isolation', () => {
  it('short-circuits host transcript, traex home, and host TODO readers for remote-runner rows', () => {
    const activeDs = makeDs({}, {
      cliId: 'traex',
      backendType: 'remote-runner',
      sessionId: 'remote-active-1',
    });
    const activeRow = composeRowFromActive(activeDs);
    expect(activeRow.tokenUsage).toBeNull();
    expect(activeRow.contextUsage).toBeUndefined();
    expect(activeRow.openTodos).toBeUndefined();
    expect(activeRow.traeHome).toBeUndefined();

    const persistedRow = composeRowFromPersistedActive(makeSession({
      cliId: 'traex',
      backendType: 'remote-runner',
      sessionId: 'remote-persisted-1',
    }));
    expect(persistedRow.tokenUsage).toBeNull();
    expect(persistedRow.contextUsage).toBeUndefined();
    expect(persistedRow.traeHome).toBeUndefined();

    const closedRow = composeRowFromClosed(makeSession({
      cliId: 'traex',
      backendType: 'remote-runner',
      status: 'closed',
      sessionId: 'remote-closed-1',
    }));
    expect(closedRow.tokenUsage).toBeNull();
    expect(closedRow.contextUsage).toBeUndefined();
    expect(closedRow.traeHome).toBeUndefined();

    expect(getSessionUsageWithContext).not.toHaveBeenCalled();
    expect(readSessionOpenTodos).not.toHaveBeenCalled();
    expect(sessionTraexHome).not.toHaveBeenCalled();
  });

  it('keeps valid persisted remote-runner openTodos without falling through to host reader', () => {
    const ds = makeDs({}, {
      backendType: 'remote-runner',
      openTodos: {
        total: 1,
        done: 0,
        remaining: 1,
        hasInProgress: true,
        items: [{ status: 'in_progress', text: 'remote task' }],
      },
    });
    const row = composeRowFromActive(ds);
    expect(row.openTodos).toEqual({
      total: 1,
      done: 0,
      remaining: 1,
      hasInProgress: true,
      items: [{ status: 'in_progress', text: 'remote task' }],
    });
    expect(readSessionOpenTodos).not.toHaveBeenCalled();
  });
});

describe('per-row fault tolerance across usage, TODO, pending asks, and backend target', () => {
  it('degrades gracefully when usage, live merge, TODO, ask broker, and backend target throw', () => {
    vi.mocked(getSessionUsageWithContext).mockImplementationOnce(() => {
      throw new Error('corrupt transcript jsonl');
    });
    vi.mocked(readSessionOpenTodos).mockImplementationOnce(() => {
      throw new Error('todo fs permission denied');
    });
    vi.mocked(listPendingAsks).mockImplementationOnce(() => {
      throw new Error('ask broker failure');
    });

    const ds = makeDs({}, {
      backendType: 'zmx',
      // Corrupt persisted backend target triggers TypeError inside resolvePersistentBackendTarget
      persistentBackendTarget: {
        backendType: 'zmx',
        sessionName: null as unknown as string,
      },
    });
    const row = composeRowFromActive(ds);
    expect(row.tokenUsage).toBeNull();
    expect(row.contextUsage).toBeUndefined();
    expect(row.openTodos).toBeUndefined();
    expect(row.permissionPromptActive).toBe(false);
    expect(row.backendSessionName).toBeUndefined();
  });

  it('catches corrupt openTodos getters and preserves cached observedTodos when readSessionOpenTodos later throws', () => {
    const ds = makeDs();
    const first = composeRowFromActive(ds);
    expect(first.openTodos?.items[0]?.text).toBe('host secret todo');

    vi.mocked(readSessionOpenTodos).mockImplementationOnce(() => {
      throw new Error('transient read error');
    });
    const fallback = composeRowFromActive(ds);
    expect(fallback.openTodos).toEqual(first.openTodos);

    const corruptRemoteDs = makeDs({}, {
      backendType: 'remote-runner',
      openTodos: Object.defineProperty({}, 'items', {
        enumerable: true,
        get() {
          throw new Error('poisoned getter');
        },
      }) as Session['openTodos'],
    });
    expect(() => composeRowFromActive(corruptRemoteDs)).not.toThrow();
    expect(composeRowFromActive(corruptRemoteDs).openTodos).toBeUndefined();
  });

  it('preserves base usage when Qoder or AtomCode live usage merge throws', () => {
    vi.mocked(mergeQoderLiveUsageWithRowUsage).mockImplementationOnce(() => {
      throw new Error('qoder merge boom');
    });
    const qoderDs = makeDs({
      qoderLiveUsage: { contextUsed: 1 } as unknown as DaemonSession['qoderLiveUsage'],
    }, { cliId: 'qodercli' });
    const qoderRow = composeRowFromActive(qoderDs);
    expect(qoderRow.tokenUsage?.model).toBe('host-model');

    vi.mocked(mergeAtomcodeLiveUsageWithRowUsage).mockImplementationOnce(() => {
      throw new Error('atomcode merge boom');
    });
    const atomDs = makeDs({
      atomcodeLiveUsage: { contextUsed: 1 } as unknown as DaemonSession['atomcodeLiveUsage'],
    }, { cliId: 'atomcode' });
    const atomRow = composeRowFromActive(atomDs);
    expect(atomRow.tokenUsage?.model).toBe('host-model');
  });

  it('reuses caller-supplied pendingAsks snapshot without calling listPendingAsks per row', () => {
    const matchingAsk = {
      larkAppId: 'cli_app_hardening',
      sessionId: 'sess-hardening-1',
      originKind: 'hook',
      questions: [{ allowCustom: false, options: [{ key: 'allow' }, { key: 'deny' }] }],
    } as unknown as PendingAsk;
    const otherAsk = {
      larkAppId: 'cli_app_hardening',
      sessionId: 'sess-other',
      originKind: 'hook',
      questions: [{ allowCustom: false, options: [{ key: 'allow' }, { key: 'deny' }] }],
    } as unknown as PendingAsk;

    const matchedRow = composeRowFromActive(makeDs(), { pendingAsks: [otherAsk, matchingAsk] });
    const unmatchedRow = composeRowFromActive(makeDs(), { pendingAsks: [otherAsk] });
    expect(matchedRow.permissionPromptActive).toBe(true);
    expect(unmatchedRow.permissionPromptActive).toBe(false);
    expect(listPendingAsks).not.toHaveBeenCalled();
  });

  it('uses authoritative effectiveNativeSessionId and confirmedTraeHome for usage and live merge', () => {
    const adoptedDs = makeDs({
      adoptedFrom: { source: 'tmux', tmuxTarget: '0:0', sessionId: 'adopted-native-id', cwd: '/adopted' },
      confirmedTraeHome: '/confirmed/traex-home',
      qoderLiveUsage: { contextUsed: 1 } as unknown as DaemonSession['qoderLiveUsage'],
    }, {
      cliId: 'traex',
      cliSessionId: 'stale-managed-id',
      adoptedFrom: { source: 'tmux', tmuxTarget: '0:0', sessionId: 'adopted-native-id', cwd: '/adopted' },
    });

    composeRowFromActive(adoptedDs);
    expect(getSessionUsageWithContext).toHaveBeenCalledWith(expect.objectContaining({
      cliId: 'traex',
      cliSessionId: 'adopted-native-id',
      traeHome: '/confirmed/traex-home',
    }));
    expect(readSessionOpenTodos).toHaveBeenCalledWith(expect.objectContaining({
      cliSessionId: 'adopted-native-id',
    }));
    expect(sessionTraexHome).not.toHaveBeenCalled();

    const qoderAdopted = makeDs({
      adoptedFrom: { source: 'tmux', tmuxTarget: '0:1', sessionId: 'qoder-adopted-id', cwd: '/repo' },
      qoderLiveUsage: { contextUsed: 2 } as unknown as DaemonSession['qoderLiveUsage'],
    }, {
      cliId: 'qodercli',
      cliSessionId: 'qoder-stale-id',
    });
    composeRowFromActive(qoderAdopted);
    expect(mergeQoderLiveUsageWithRowUsage).toHaveBeenCalledWith(
      expect.anything(),
      qoderAdopted.qoderLiveUsage,
      'qoder-adopted-id',
    );
  });
});

describe('URL validation, runtime path sanitization, process residency gating, and adopt parity', () => {
  it('rejects dangerous schemes, credentials, control characters, and malformed riffAccessUrl values', () => {
    const rejected = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'file://sandbox.example/etc/passwd',
      'ftp://sandbox.example/term',
      'ws://sandbox.example/term',
      'wss://sandbox.example/term',
      'custom+proto://sandbox.example/open',
      'vbscript:msgbox(1)',
      'https://user:secret@sandbox.example/term',
      'https://user@sandbox.example/term',
      'https://:secret@sandbox.example/term',
      'https://sandbox.example/term\r\nX-Injected: 1',
      'https://sandbox.example/term\nnext',
      'https://sandbox.example/term\u0000',
      'not-a-valid-url',
      '',
      '   ',
      123 as unknown as string,
      null as unknown as string,
    ];
    for (const candidate of rejected) {
      expect(safeRiffAccessUrl(candidate)).toBeUndefined();
      const row = composeRowFromActive(makeDs({ riffAccessUrl: candidate }));
      expect(row.riffAccessUrl).toBeUndefined();
    }

    const validHttps = 'https://abc123.sandbox.example/term?token=opaque';
    const validHttp = 'http://127.0.0.1:8080/terminal';
    expect(safeRiffAccessUrl(validHttps)).toBe(validHttps);
    expect(safeRiffAccessUrl(validHttp)).toBe(validHttp);
    expect(composeRowFromActive(makeDs({ riffAccessUrl: validHttps })).riffAccessUrl).toBe(validHttps);
  });

  it('gates workerPid and webPort on live worker residency', () => {
    const liveRow = composeRowFromActive(makeDs({
      worker: { pid: 5678, killed: false } as DaemonSession['worker'],
      workerPort: 9443,
      lastScreenStatus: 'working',
    }));
    expect(liveRow.status).toBe('working');
    expect(liveRow.webPort).toBe(9443);
    expect(liveRow.workerPid).toBe(5678);

    const killedRow = composeRowFromActive(makeDs({
      worker: { pid: 5678, killed: true } as DaemonSession['worker'],
      workerPort: 9443,
      lastScreenStatus: 'working',
    }));
    expect(killedRow.status).toBe('dormant');
    expect(killedRow.webPort).toBeNull();
    expect('workerPid' in killedRow).toBe(false);

    const queuedRow = composeRowFromActive(makeDs({
      worker: { pid: 5678, killed: false } as DaemonSession['worker'],
      workerPort: 9443,
    }, { queued: true }));
    expect(queuedRow.status).toBe('idle');
    expect(queuedRow.webPort).toBeNull();
    expect('workerPid' in queuedRow).toBe(false);

    const workerlessRow = composeRowFromActive(makeDs({
      worker: null,
      workerPort: 9443,
    }));
    expect(workerlessRow.status).toBe('dormant');
    expect(workerlessRow.webPort).toBeNull();
    expect('workerPid' in workerlessRow).toBe(false);

    for (const badPid of [0, -10, Number.NaN, Number.POSITIVE_INFINITY, 12.5]) {
      const badPidRow = composeRowFromActive(makeDs({
        worker: { pid: badPid, killed: false } as DaemonSession['worker'],
        workerPort: 9443,
      }));
      expect(badPidRow.webPort).toBe(9443);
      expect('workerPid' in badPidRow).toBe(false);
    }
  });

  it('aligns adopt flag across live ds.adoptedFrom, persisted session.adoptedFrom, and resume_import', () => {
    const persistedOnlyAdopt = composeRowFromActive(makeDs(
      { adoptedFrom: undefined },
      { adoptedFrom: { source: 'tmux', tmuxTarget: 'u:0.0', cwd: '/repo' } },
    ));
    expect(persistedOnlyAdopt.adopt).toBe(true);

    const resumeImportRow = composeRowFromActive(makeDs(
      { adoptedFrom: { source: 'tmux', tmuxTarget: 'u:0.0', cwd: '/repo' } },
      {
        adoptedFrom: { source: 'tmux', tmuxTarget: 'u:0.0', cwd: '/repo' },
        projectImportSource: 'resume_import',
      },
    ));
    expect(resumeImportRow.adopt).toBe(false);
  });

  it('sanitizes invalid legacy cliPathOverride path segments in sessionRuntimeFields', () => {
    for (const invalidPath of ['/', '///', '.', '..', 'foo/..', 'foo/.', '   ', '/opt/bin/bad\nname', '/opt/bin/bad\u0000']) {
      const row = composeRowFromClosed(makeSession({
        status: 'closed',
        cliRuntime: undefined,
        cliPathOverride: invalidPath,
      }));
      expect(row.runtimeId).toBeUndefined();
      expect(row.runtimeDisplayName).toBeUndefined();
    }

    const valid = composeRowFromClosed(makeSession({
      status: 'closed',
      cliRuntime: undefined,
      cliPathOverride: '/usr/local/bin/custom-codex/',
    }));
    expect(valid.runtimeId).toBe('custom-codex');
    expect(valid.runtimeDisplayName).toBe('custom-codex');
  });
});

describe('finite timestamp sanitization', () => {
  it('never emits NaN closedAt on malformed closedAt strings while preserving valid ISO timestamps', () => {
    const badClosed = composeRowFromClosed(makeSession({
      status: 'closed',
      closedAt: 'not-a-valid-date',
    }));
    expect(badClosed.closedAt).toBeUndefined();
    expect(Number.isNaN(badClosed.closedAt)).toBe(false);
    expect(Number.isFinite(badClosed.lastMessageAt)).toBe(true);
    expect(JSON.parse(JSON.stringify(badClosed)).closedAt).toBeUndefined();

    const validIso = '2026-08-01T01:02:03.000Z';
    const goodClosed = composeRowFromClosed(makeSession({
      status: 'closed',
      closedAt: validIso,
    }));
    expect(goodClosed.closedAt).toBe(Date.parse(validIso));
    expect(goodClosed.lastMessageAt).toBe(Date.parse(validIso));
  });

  it('sanitizes NaN/Infinity active timestamps including execution progress and busySinceAt', () => {
    const ds = makeDs({
      spawnedAt: Number.NaN,
      lastMessageAt: Number.POSITIVE_INFINITY,
      busySinceAt: Number.NaN,
      lastScreenStatus: 'working',
      executionActivity: {
        phase: 'tool',
        toolName: 'bash',
        startedAtMs: Number.NaN,
        lastProgressAtMs: Number.NaN,
      } as unknown as DaemonSession['executionActivity'],
    }, {
      createdAt: 'invalid-created',
      lastMessageAt: 'invalid-last-msg',
    });

    const row = composeRowFromActive(ds);
    expect(row.spawnedAt).toBe(0);
    expect(row.lastMessageAt).toBe(0);
    expect(row.lastActivityAt).toBeUndefined();
    expect(row.busySinceAt).toBeUndefined();
    expect(Number.isFinite(row.spawnedAt)).toBe(true);
    expect(Number.isFinite(row.lastMessageAt)).toBe(true);
  });
});

describe('defensive cloning prevents downstream mutation from corrupting authoritative Session state', () => {
  it('isolates nested routing, dispatch, turn, continuity, headless, and TODO objects on active/persisted/closed rows', () => {
    const session = makeSession({
      replyTargets: {
        turn_1: { mode: 'reply', messageId: 'om_turn_1', chatId: 'oc_chat_hardening' },
      },
      turnReplyContexts: {
        om_in_1: { target: { mode: 'plain', chatId: 'oc_chat_hardening' } },
      },
      currentReplyTarget: { mode: 'reply', messageId: 'om_cur', chatId: 'oc_chat_hardening' },
      codexAppDispatchLedger: [
        {
          turnId: 't-1',
          requestId: 'req-1',
          state: 'accepted',
          createdAt: '2026-08-01T00:00:00.000Z',
        } as NonNullable<Session['codexAppDispatchLedger']>[number],
      ],
      turnDeliveryBlocks: {
        current: { at: 2000, messageId: 'om_block', reason: 'original reason' },
      },
      lastTurn: { turnId: 't-1', outcome: 'delivered', at: 2000, summary: 'original summary' },
      continuity: { mode: 'fresh', reason: 'initial' } as unknown as Session['continuity'],
      headless: { boundChatId: 'oc_bound_orig' } as unknown as Session['headless'],
      dispatchLaunchSpec: {
        version: 1,
        targetLarkAppId: 'cli_app_hardening',
        chatId: 'oc_chat_hardening',
        rootMessageId: 'om_root_hardening',
        requested: { model: 'orig-model', reasoningEffort: 'high' },
        effective: { model: 'orig-model', reasoningEffort: 'high' },
        effectiveRuntime: { model: 'orig-runtime', reasoningEffort: 'medium', workerGeneration: 1 },
        createdAt: '2026-08-01T00:00:00.000Z',
        expiresAt: '2026-08-01T01:00:00.000Z',
      },
      tokenUsage: {
        in: 10,
        out: 20,
        inputTokens: 10,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        turns: 1,
        model: 'persisted-orig',
      },
    });

    const ds = makeDs({ session, currentReplyTarget: session.currentReplyTarget });
    const activeRow = composeRowFromActive(ds);
    activeRow.replyTargets!.turn_1.messageId = 'om_tampered';
    activeRow.turnReplyContexts!.om_in_1.target.chatId = 'oc_tampered';
    activeRow.currentReplyTarget!.chatId = 'oc_tampered';
    activeRow.codexAppDispatchLedger!.push({ turnId: 'evil' } as never);
    activeRow.turnDeliveryBlocks!.current.reason = 'tampered reason';
    activeRow.lastTurn!.summary = 'tampered summary';
    (activeRow.continuity as Record<string, unknown>).reason = 'tampered';
    (activeRow.headless as Record<string, unknown>).boundChatId = 'oc_tampered';
    activeRow.requestedLaunch!.model = 'tampered-model';
    activeRow.effectiveRuntime!.model = 'tampered-runtime';
    activeRow.openTodos!.items[0]!.text = 'tampered todo';

    expect(session.replyTargets!.turn_1.messageId).toBe('om_turn_1');
    expect(session.turnReplyContexts!.om_in_1.target.chatId).toBe('oc_chat_hardening');
    expect(session.currentReplyTarget!.chatId).toBe('oc_chat_hardening');
    expect(session.codexAppDispatchLedger).toHaveLength(1);
    expect(session.turnDeliveryBlocks!.current.reason).toBe('original reason');
    expect(session.lastTurn!.summary).toBe('original summary');
    expect((session.continuity as Record<string, unknown>).reason).toBe('initial');
    expect((session.headless as Record<string, unknown>).boundChatId).toBe('oc_bound_orig');
    expect(session.dispatchLaunchSpec!.requested.model).toBe('orig-model');
    expect(session.dispatchLaunchSpec!.effectiveRuntime!.model).toBe('orig-runtime');

    // Cached observedTodos must also be isolated from downstream mutation
    const cachedTodosRow = composeRowFromActive(ds, { includeTranscriptTodos: false });
    expect(cachedTodosRow.openTodos?.items[0]?.text).toBe('host secret todo');

    const persistedRow = composeRowFromPersistedActive(session);
    persistedRow.replyTargets!.turn_1.messageId = 'om_tampered_persisted';
    persistedRow.turnDeliveryBlocks!.current.reason = 'tampered persisted';
    expect(session.replyTargets!.turn_1.messageId).toBe('om_turn_1');
    expect(session.turnDeliveryBlocks!.current.reason).toBe('original reason');

    const closedRow = composeRowFromClosed({ ...session, status: 'closed' });
    closedRow.replyTargets!.turn_1.messageId = 'om_tampered_closed';
    closedRow.tokenUsage!.model = 'tampered-token-model';
    expect(session.replyTargets!.turn_1.messageId).toBe('om_turn_1');
    expect(session.tokenUsage!.model).toBe('persisted-orig');
  });
});

describe('setDashboardRestoreFailure input hygiene and bounded eviction', () => {
  it('ignores blank sessionIds and evicts oldest entries beyond MAX_FAILED_RESTORE_ROWS', () => {
    setDashboardRestoreFailure('', true);
    setDashboardRestoreFailure('   \t\n ', true);
    expect(composeRowFromPersistedActive(makeSession({ sessionId: '' })).restoreFailed).toBeUndefined();
    expect(composeRowFromPersistedActive(makeSession({ sessionId: '   ' })).restoreFailed).toBeUndefined();

    const overflowCount = 5;
    const total = MAX_FAILED_RESTORE_ROWS + overflowCount;
    const prefix = 'bounded-restore-evict-';
    for (let i = 0; i < total; i += 1) {
      const id = `${prefix}${i}`;
      restoreFailureCleanupIds.push(id);
      setDashboardRestoreFailure(id, true);
    }

    for (let i = 0; i < overflowCount; i += 1) {
      const row = composeRowFromPersistedActive(makeSession({ sessionId: `${prefix}${i}` }), {
        includeTokenUsage: false,
      });
      expect(row.restoreFailed).toBeUndefined();
    }

    const newest = composeRowFromPersistedActive(
      makeSession({ sessionId: `${prefix}${total - 1}` }),
      { includeTokenUsage: false },
    );
    expect(newest.restoreFailed).toBe(true);

    setDashboardRestoreFailure(`${prefix}${total - 1}`, false);
    const cleared = composeRowFromPersistedActive(
      makeSession({ sessionId: `${prefix}${total - 1}` }),
      { includeTokenUsage: false },
    );
    expect(cleared.restoreFailed).toBeUndefined();
  });
});
