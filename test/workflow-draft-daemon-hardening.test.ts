/**
 * Hardening regression tests for `src/core/workflow-draft-daemon.ts`:
 *   - daemon lifecycle fail-closed install, single-flight idle sweep & error logging
 *   - production clarifier lifecycleInFlight mutual exclusion, rollback & zombie cleanup
 *   - fail-closed root card lookup on missing details, invalid ids & pagination duplicates
 *   - IPC route boundary validation (path params, safe baseVersion, 413 handling, error envelope)
 *   - cross-daemon grant/revoke/resolveSubject & email open_id validation + requestId dedup
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  messages: [] as any[],
  details: new Map<string, any>(),
  detailCalls: [] as string[],
  resolveUsers: {
    map: new Map<string, string>(),
    errored: false,
    calls: [] as string[][],
  },
  grantIpc: {
    calls: [] as any[],
    answer: { ok: true } as Record<string, unknown>,
  },
  loggerWarn: vi.fn(),
}));

vi.mock('../src/im/lark/client.js', async (orig) => ({
  ...(await orig() as any),
  resolveAllowedUsersWithMap: vi.fn(async (_app: string, raw: string[]) => {
    mocks.resolveUsers.calls.push([...raw]);
    return {
      resolved: [],
      map: new Map(mocks.resolveUsers.map),
      entryStatus: new Map(),
      definitiveMisses: [],
      errored: mocks.resolveUsers.errored,
    };
  }),
  listChatMessagesUntil: vi.fn(async (_app: string, _chat: string, options: { stopAfter?: (m: any, n: number) => boolean }) => {
    // Mirrors src/im/lark/client.ts: the API walks newest-first, and the
    // helper reverses the accumulated page before returning chronological order.
    const out: any[] = [];
    for (const message of mocks.messages) {
      out.push(message);
      if (options.stopAfter?.(message, out.length)) break;
    }
    return out.reverse();
  }),
  getMessageDetail: vi.fn(async (_app: string, id: string, options: { userCardContent?: boolean }) => {
    expect(options.userCardContent).toBe(true);
    mocks.detailCalls.push(id);
    return mocks.details.get(id);
  }),
}));

vi.mock('../src/bot-registry.js', async (orig) => ({
  ...(await orig() as any),
  getBotOpenId: () => 'ou_main_self',
}));

vi.mock('../src/cli/exact-chat-grant-client.js', async (orig) => ({
  ...(await orig() as any),
  requestExactChatGrant: vi.fn(async (input: any) => {
    mocks.grantIpc.calls.push(input);
    return mocks.grantIpc.answer;
  }),
}));

vi.mock('../src/utils/daemon-discovery.js', async (orig) => ({
  ...(await orig() as any),
  findOnlineDaemon: (larkAppId: string) => ({ larkAppId, ipcPort: 12345 }),
}));

vi.mock('../src/core/daemon-ipc-auth.js', async (orig) => ({
  ...(await orig() as any),
  loadDaemonIpcSecret: () => 'test-ipc-secret',
}));

vi.mock('../src/utils/logger.js', async (orig) => {
  const actual = await orig() as any;
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: (...args: unknown[]) => mocks.loggerWarn(...args),
    },
  };
});

import {
  createProductionDraftClarifier,
  createProductionDraftLaunchDeps,
  installWorkflowDraftService,
  registerWorkflowDraftIpcRoutes,
  resetWorkflowDraftServiceForTests,
  WORKFLOW_DRAFTS_PATH,
  WORKFLOW_LIBRARY_PATH,
  workflowDraftService,
  type WorkflowDraftIpcContext,
} from '../src/core/workflow-draft-daemon.js';
import { buildV3LaunchRootCard } from '../src/im/lark/v3-launch-card.js';
import { WorkflowDraftError, type WorkflowDraftService } from '../src/workflows/v3/draft-service.js';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  mocks.messages = [];
  mocks.details = new Map();
  mocks.detailCalls = [];
  mocks.resolveUsers.map = new Map();
  mocks.resolveUsers.errored = false;
  mocks.resolveUsers.calls = [];
  mocks.grantIpc.calls = [];
  mocks.grantIpc.answer = { ok: true };
  mocks.loggerWarn.mockReset();
  resetWorkflowDraftServiceForTests();
});

afterEach(() => {
  resetWorkflowDraftServiceForTests();
  vi.useRealTimers();
});

describe('daemon lifecycle: installWorkflowDraftService & single-flight sweep', () => {
  it('enforces single-flight on idle sweep when a prior sweep outlasts the interval', async () => {
    vi.useFakeTimers();
    const firstSweep = deferred<string[]>();
    let calls = 0;
    const service = {
      recoverInterrupted: vi.fn(),
      sweepIdleClarify: vi.fn(() => {
        calls += 1;
        if (calls === 1) return firstSweep.promise;
        return Promise.resolve([]);
      }),
    } as unknown as WorkflowDraftService;

    installWorkflowDraftService(service);
    expect(workflowDraftService()).toBe(service);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(service.sweepIdleClarify).toHaveBeenCalledTimes(1);

    // While the first sweep is still pending, two more ticks must not re-enter.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(service.sweepIdleClarify).toHaveBeenCalledTimes(1);

    firstSweep.resolve([]);
    await Promise.resolve();
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(service.sweepIdleClarify).toHaveBeenCalledTimes(2);
  });

  it('cancels a wedged sweep and fences its late finally from the next round token', async () => {
    vi.useFakeTimers();
    const firstSweep = deferred<string[]>();
    const secondSweep = deferred<string[]>();
    const signals: AbortSignal[] = [];
    let calls = 0;
    const service = {
      recoverInterrupted: vi.fn(),
      // Deliberately ignore AbortSignal: the scheduler must still fence a late
      // finally even when a dependency fails to honour cooperative cancellation.
      sweepIdleClarify: vi.fn((signal?: AbortSignal) => {
        signals.push(signal!);
        calls += 1;
        if (calls === 1) return firstSweep.promise;
        if (calls === 2) return secondSweep.promise;
        return Promise.resolve([]);
      }),
    } as unknown as WorkflowDraftService;

    installWorkflowDraftService(service);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls).toBe(1);

    // Three sweep intervals elapse: intermediate ticks still do not re-enter,
    // then the bounded round is aborted instead of wedging every future tick.
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(signals[0]!.aborted).toBe(true);
    expect(mocks.loggerWarn).toHaveBeenCalledWith(expect.stringContaining('idle sweep timed out'));

    // The next regular tick starts a distinct round while round 1 is still pending.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls).toBe(2);
    expect(signals[1]!.aborted).toBe(false);

    // Round 1 finally arrives now. It must not release round 2's token.
    firstSweep.resolve([]);
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls).toBe(2);

    resetWorkflowDraftServiceForTests();
    expect(signals[1]!.aborted).toBe(true);
    secondSweep.resolve([]);
    await Promise.resolve();
    await Promise.resolve();
  });

  it('keeps workflowDraftService undefined (fail-closed) when recoverInterrupted throws', () => {
    const previous = {
      recoverInterrupted: vi.fn(),
      sweepIdleClarify: vi.fn(async () => []),
    } as unknown as WorkflowDraftService;
    installWorkflowDraftService(previous, { sweep: false });
    expect(workflowDraftService()).toBe(previous);

    const broken = {
      recoverInterrupted: vi.fn(() => {
        throw new Error('corrupt draft store');
      }),
      sweepIdleClarify: vi.fn(async () => []),
    } as unknown as WorkflowDraftService;

    expect(() => installWorkflowDraftService(broken, { sweep: false })).toThrow('corrupt draft store');
    expect(workflowDraftService()).toBeUndefined();
  });

  it('logs idle sweep failures and isolates sweep generations across reinstalls', async () => {
    vi.useFakeTimers();
    const oldSweep = deferred<string[]>();
    let oldSignal: AbortSignal | undefined;
    const oldService = {
      recoverInterrupted: vi.fn(),
      sweepIdleClarify: vi.fn((signal?: AbortSignal) => {
        oldSignal = signal;
        return oldSweep.promise;
      }),
    } as unknown as WorkflowDraftService;

    installWorkflowDraftService(oldService);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(oldService.sweepIdleClarify).toHaveBeenCalledTimes(1);

    // Reinstall while old sweep is still pending.
    const newSweep = deferred<string[]>();
    const newService = {
      recoverInterrupted: vi.fn(),
      sweepIdleClarify: vi.fn(() => newSweep.promise),
    } as unknown as WorkflowDraftService;
    installWorkflowDraftService(newService);
    expect(oldSignal!.aborted).toBe(true);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(newService.sweepIdleClarify).toHaveBeenCalledTimes(1);

    // Settling the superseded sweep must NOT unlock the new generation's single-flight lock.
    oldSweep.reject(new Error('old sweep boom'));
    await Promise.resolve();
    await Promise.resolve();
    expect(mocks.loggerWarn).toHaveBeenCalledWith(expect.stringContaining('old sweep boom'));

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(newService.sweepIdleClarify).toHaveBeenCalledTimes(1);

    newSweep.resolve([]);
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(newService.sweepIdleClarify).toHaveBeenCalledTimes(2);
  });
});

describe('production clarifier: concurrency, rollback, zombie cleanup & requestId dedup', () => {
  function makeClarifier(overrides: {
    ds?: Record<string, unknown>;
    status?: string | undefined;
    killWorker?: () => void;
    closeSession?: (sessionId: string) => Promise<unknown>;
    triggerSessionTurn?: (req: any) => Promise<any>;
  } = {}) {
    const calls: string[] = [];
    const active = new Map<string, any>();
    if (overrides.ds) active.set('k', overrides.ds);
    const sessionStatus = vi.fn(() => overrides.status);
    const closeSession = vi.fn(overrides.closeSession ?? (async () => ({ ok: true })));
    const deleteHeadlessRecord = vi.fn((id: string) => { calls.push(`delete:${id}`); });
    const suspendWorker = vi.fn(() => { calls.push('suspend'); return true; });
    const killWorker = vi.fn(overrides.killWorker ?? (() => { calls.push('kill'); }));
    const triggerSessionTurn = vi.fn(overrides.triggerSessionTurn ?? (async () => ({ ok: true, triggerId: 'trg-1' })));

    const clarifier = createProductionDraftClarifier({
      activeSessions: () => active,
      createHeadlessSession: async () => ({ ok: false, error: 'unused' }),
      triggerSessionTurn: (req) => triggerSessionTurn(req),
      lookupTriggerResult: () => ({ ok: true }),
      sessionStatus,
      suspendWorker,
      isSuspendable: (session) => (session as any).backend === 'tmux',
      canRetireWorker: (session) => (session as any).backend !== 'riff',
      killWorker,
      lifecycleInFlight: (session) => (session as any).retiring === true,
      closeSession,
      deleteHeadlessRecord,
    });

    return { clarifier, calls, sessionStatus, closeSession, deleteHeadlessRecord, suspendWorker, killWorker, triggerSessionTurn };
  }

  it('refuses suspend when lifecycleInFlight is true (both live worker and restart window with no worker)', async () => {
    const liveRetiring = { session: { sessionId: 's1' }, worker: { killed: false }, backend: 'tmux', retiring: true, hasHistory: false };
    const h1 = makeClarifier({ ds: liveRetiring, status: 'active' });
    expect(await h1.clarifier.suspend('s1')).toBe(false);
    expect(h1.suspendWorker).not.toHaveBeenCalled();
    expect(h1.killWorker).not.toHaveBeenCalled();

    const restartWindow = { session: { sessionId: 's1' }, worker: undefined, backend: 'pty', retiring: true, hasHistory: false };
    const h2 = makeClarifier({ ds: restartWindow, status: 'active' });
    expect(await h2.clarifier.suspend('s1')).toBe(false);
    expect(h2.suspendWorker).not.toHaveBeenCalled();
    expect(h2.killWorker).not.toHaveBeenCalled();
  });

  it('rolls back ds.hasHistory when killWorker throws during pty retirement', () => {
    const ds = { session: { sessionId: 's1' }, worker: { killed: false }, backend: 'pty', retiring: false, hasHistory: false };
    const h = makeClarifier({
      ds,
      status: 'active',
      killWorker: () => { throw new Error('EPERM'); },
    });
    expect(() => h.clarifier.suspend('s1')).toThrow('EPERM');
    expect(ds.hasHistory).toBe(false);
  });

  it('closes live in-memory sessions even when persisted sessionStatus is undefined or closed, reading status once', async () => {
    const ds = { session: { sessionId: 's1' }, worker: { killed: false }, backend: 'tmux', retiring: false, hasHistory: false };
    const h1 = makeClarifier({ ds, status: undefined });
    await h1.clarifier.close({ sessionId: 's1', headlessId: 'hl_1' });
    expect(h1.sessionStatus).toHaveBeenCalledTimes(1);
    expect(h1.closeSession).toHaveBeenCalledWith('s1');
    expect(h1.deleteHeadlessRecord).toHaveBeenCalledWith('hl_1');

    // When refused while active in memory, still throws and keeps headless record.
    const h2 = makeClarifier({ ds, status: undefined, closeSession: async () => ({ ok: false, error: 'busy' }) });
    await expect(h2.clarifier.close({ sessionId: 's1', headlessId: 'hl_2' })).rejects.toThrow(/close refused: busy/);
    expect(h2.deleteHeadlessRecord).not.toHaveBeenCalled();

    // When both persisted status is closed and no live worker exists, skips closeSession and deletes record.
    const h3 = makeClarifier({ ds: undefined, status: 'closed' });
    await h3.clarifier.close({ sessionId: 's1', headlessId: 'hl_3' });
    expect(h3.closeSession).not.toHaveBeenCalled();
    expect(h3.deleteHeadlessRecord).toHaveBeenCalledWith('hl_3');
  });

  it('prevents idempotency requestId collisions when headlessId exceeds 256 characters', async () => {
    const ds = { session: { sessionId: 's1' }, worker: { killed: false }, backend: 'tmux', retiring: false, hasHistory: false };
    const seenRequestIds: string[] = [];
    const h = makeClarifier({
      ds,
      status: 'active',
      triggerSessionTurn: async (req) => {
        seenRequestIds.push(req.source.requestId);
        return { ok: true, triggerId: `trg-${seenRequestIds.length}` };
      },
    });
    const longHeadlessId = `hl_${'a'.repeat(260)}`;
    const r1 = await h.clarifier.send({ larkAppId: 'cli_main', sessionId: 's1', headlessId: longHeadlessId, prompt: 'p1', requestId: 'r1' });
    const r2 = await h.clarifier.send({ larkAppId: 'cli_main', sessionId: 's1', headlessId: longHeadlessId, prompt: 'p2', requestId: 'r2' });
    expect(r1).toEqual({ ok: true, triggerId: 'trg-1' });
    expect(r2).toEqual({ ok: true, triggerId: 'trg-2' });
    expect(seenRequestIds).toHaveLength(2);
    expect(seenRequestIds[0]!.length).toBeLessThanOrEqual(256);
    expect(seenRequestIds[1]!.length).toBeLessThanOrEqual(256);
    expect(seenRequestIds[0]).not.toBe(seenRequestIds[1]);

    // Deterministic for identical inputs.
    await h.clarifier.send({ larkAppId: 'cli_main', sessionId: 's1', headlessId: longHeadlessId, prompt: 'p1', requestId: 'r1' });
    expect(seenRequestIds[2]).toBe(seenRequestIds[0]);

    // Short ids keep the plain `${headlessId}:${requestId}` shape.
    await h.clarifier.send({ larkAppId: 'cli_main', sessionId: 's1', headlessId: 'hl_short', prompt: 'p', requestId: 'req-9' });
    expect(seenRequestIds[3]).toBe('hl_short:req-9');
  });
});

describe('production findRootCards: fail-closed invariants & deduplication', () => {
  const RUN = 'run-261105-1000-abcdef12';
  const SINCE = '2026-11-05T10:00:00.000Z';
  const T0 = Date.parse(SINCE);
  const deps = () => createProductionDraftLaunchDeps({
    appId: 'cli_main',
    startRun: async () => ({ ok: true }),
    bindSession: async () => ({ ok: true }),
    mainTopicAvailability: () => ({ ok: true }),
  });
  const card = (id: unknown, at: number, extra: Record<string, unknown> = {}) => ({
    message_id: id,
    msg_type: 'interactive',
    create_time: String(at),
    sender: { id: 'cli_main', id_type: 'app_id', sender_type: 'app' },
    body: { content: '{}' },
    ...extra,
  });
  const rootCardContent = (runId: string) => buildV3LaunchRootCard({ runId, title: 't', initiatorOpenId: 'ou_x', nodeCount: 2 });

  it('throws inconclusive when getMessageDetail returns empty items or missing body.content', async () => {
    mocks.messages = [card('om_root', T0 + 1_000)];
    mocks.details.set('om_root', { items: [] });
    await expect(deps().findRootCards('oc_x', RUN, SINCE)).rejects.toThrow(/inconclusive/);

    mocks.details.set('om_root', { items: [{ message_id: 'om_root', body: {} }] });
    await expect(deps().findRootCards('oc_x', RUN, SINCE)).rejects.toThrow(/inconclusive/);
  });

  it('ignores a candidate withdrawn between list and detail lookup', async () => {
    mocks.messages = [card('om_withdrawn', T0 + 1_000)];
    mocks.details.set('om_withdrawn', { items: [{ message_id: 'om_withdrawn', deleted: true, body: {} }] });
    expect(await deps().findRootCards('oc_x', RUN, SINCE)).toEqual([]);
  });

  it('deduplicates overlapping pagination message_ids before detail lookups and cap checks', async () => {
    mocks.messages = [card('om_root', T0 + 1_000), card('om_root', T0 + 1_000)];
    mocks.details.set('om_root', { items: [{ message_id: 'om_root', body: { content: rootCardContent(RUN) } }] });
    expect(await deps().findRootCards('oc_x', RUN, SINCE)).toEqual(['om_root']);
    expect(mocks.detailCalls).toEqual(['om_root']);

    // 30 unique candidates duplicated twice (= 60 entries) stay within ROOT_CARD_DETAIL_MAX.
    mocks.detailCalls = [];
    mocks.messages = [];
    mocks.details = new Map();
    for (let i = 0; i < 30; i++) {
      const id = `om_c${i}`;
      mocks.messages.push(card(id, T0 + 1_000 + i), card(id, T0 + 1_000 + i));
      mocks.details.set(id, { items: [{ message_id: id, body: { content: i === 0 ? rootCardContent(RUN) : '{}' } }] });
    }
    expect(await deps().findRootCards('oc_x', RUN, SINCE)).toEqual(['om_c0']);
    expect(mocks.detailCalls).toHaveLength(30);
  });

  it('throws inconclusive when a main-bot top-level interactive card lacks a valid message_id', async () => {
    mocks.messages = [card('', T0 + 1_000)];
    await expect(deps().findRootCards('oc_x', RUN, SINCE)).rejects.toThrow(/inconclusive/);

    mocks.messages = [card('bad_id', T0 + 1_000)];
    await expect(deps().findRootCards('oc_x', RUN, SINCE)).rejects.toThrow(/inconclusive/);
  });

  it('does not report the scan cap when the last newest-first page already crossed the boundary', async () => {
    // Constructed newest-first (the helper reverses it to chronological order,
    // like production): the 500th scanned item is older than sinceMs. The cap
    // check must use the oldest timestamp (index 0 after reversal), not the
    // newest item at the end of the chronological array.
    mocks.messages = Array.from({ length: 500 }, (_, i) => ({
      message_id: `om_t${i}`,
      msg_type: 'text',
      create_time: String(i === 499 ? T0 - 120_000 : T0 + 2_000 + i),
      sender: { sender_type: 'user', id: 'ou_u' },
    }));
    expect(await deps().findRootCards('oc_x', RUN, SINCE)).toEqual([]);
  });
});

describe('IPC route boundary validation', () => {
  type Handler = (req: IncomingMessage, res: ServerResponse, params: Record<string, string>) => Promise<void> | void;

  function setupRoutes(overrides: {
    readJsonBody?: (req: IncomingMessage) => Promise<unknown>;
    resolveInitiator?: WorkflowDraftIpcContext['resolveInitiator'];
    service?: Partial<WorkflowDraftService>;
  } = {}) {
    const handlers = new Map<string, Handler>();
    const resolveInitiator = vi.fn(overrides.resolveInitiator ?? (async () => ({
      ok: true as const,
      initiator: { openId: 'ou_owner', source: 'dashboard-local' as const },
    })));
    const serviceMock = {
      view: vi.fn(async (runId: string) => ({ runId })),
      sendMessage: vi.fn(async (runId: string) => ({ runId })),
      setNodeBot: vi.fn(async (runId: string) => ({ runId })),
      createFromTemplate: vi.fn(async () => ({ runId: 'run-1' })),
      ...overrides.service,
    } as unknown as WorkflowDraftService;

    let lastResponse: { status: number; body: any } | undefined;
    registerWorkflowDraftIpcRoutes(
      (method, path, handler) => { handlers.set(`${method} ${path}`, handler); },
      {
        appId: () => 'cli_main',
        featureEnabled: () => true,
        trustedHost: () => true,
        resolveInitiator,
        service: () => serviceMock,
        readJsonBody: overrides.readJsonBody ?? (async () => ({ text: 'hi' })),
        jsonRes: (_res, status, body) => { lastResponse = { status, body }; },
      },
    );

    const invoke = async (
      method: string,
      path: string,
      params: Record<string, string> = {},
      headers: Record<string, string | string[] | undefined> = { 'content-length': '12' },
    ) => {
      lastResponse = undefined;
      const handler = handlers.get(`${method} ${path}`);
      if (!handler) throw new Error(`missing route ${method} ${path}`);
      await handler({ headers } as IncomingMessage, {} as ServerResponse, params);
      return lastResponse!;
    };

    return { invoke, resolveInitiator, serviceMock };
  }

  it('rejects malformed or traversal path params with 400 bad_request before resolving initiator or calling service', async () => {
    const { invoke, resolveInitiator, serviceMock } = setupRoutes();
    const badIds = ['%E0%A4%A', '..%2Fescape', '..', '.', 'a%5Cb', 'bad%00id', ''];

    for (const bad of badIds) {
      const post = await invoke('POST', `${WORKFLOW_DRAFTS_PATH}/:runId/messages`, { runId: bad });
      expect(post, `POST runId=${bad}`).toMatchObject({ status: 400, body: { ok: false, error: 'bad_request' } });

      const get = await invoke('GET', `${WORKFLOW_DRAFTS_PATH}/:runId`, { runId: bad }, {});
      expect(get, `GET runId=${bad}`).toMatchObject({ status: 400, body: { ok: false, error: 'bad_request' } });

      const node = await invoke('POST', `${WORKFLOW_DRAFTS_PATH}/:runId/nodes/:nodeId/bot`, { runId: 'run-ok', nodeId: bad });
      expect(node, `POST nodeId=${bad}`).toMatchObject({ status: 400, body: { ok: false, error: 'bad_request' } });

      const tpl = await invoke('POST', `${WORKFLOW_LIBRARY_PATH}/:workflowId/run`, { workflowId: bad });
      expect(tpl, `POST workflowId=${bad}`).toMatchObject({ status: 400, body: { ok: false, error: 'bad_request' } });
    }

    expect(resolveInitiator).not.toHaveBeenCalled();
    expect(serviceMock.sendMessage).not.toHaveBeenCalled();
    expect(serviceMock.view).not.toHaveBeenCalled();
    expect(serviceMock.setNodeBot).not.toHaveBeenCalled();
    expect(serviceMock.createFromTemplate).not.toHaveBeenCalled();
  });

  it('accepts legal ids equal to the former "bad" error sentinel (literal and percent-decoded)', async () => {
    const { invoke, serviceMock } = setupRoutes();
    for (const id of ['bad', '%62%61%64']) {
      const get = await invoke('GET', `${WORKFLOW_DRAFTS_PATH}/:runId`, { runId: id }, {});
      expect(get, `GET runId=${id}`).toMatchObject({ status: 200, body: { ok: true } });

      const post = await invoke('POST', `${WORKFLOW_DRAFTS_PATH}/:runId/messages`, { runId: id });
      expect(post, `POST runId=${id}`).toMatchObject({ status: 200, body: { ok: true } });

      const node = await invoke('POST', `${WORKFLOW_DRAFTS_PATH}/:runId/nodes/:nodeId/bot`, { runId: 'run-ok', nodeId: id });
      expect(node, `POST nodeId=${id}`).toMatchObject({ status: 200, body: { ok: true } });

      const tpl = await invoke('POST', `${WORKFLOW_LIBRARY_PATH}/:workflowId/run`, { workflowId: id });
      expect(tpl, `POST workflowId=${id}`).toMatchObject({ status: 200, body: { ok: true } });
    }
    expect(serviceMock.view).toHaveBeenCalledWith('bad');
    expect(serviceMock.sendMessage).toHaveBeenCalledWith('bad', expect.anything(), expect.anything());
    expect(serviceMock.setNodeBot).toHaveBeenCalledWith('run-ok', expect.anything(), 'bad', expect.anything());
    expect(serviceMock.createFromTemplate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ workflowId: 'bad' }));
  });

  it('rejects unsafe integers for baseVersion while accepting positive safe integers', async () => {
    let body: Record<string, unknown> = { text: 'hi', baseVersion: Number.MAX_SAFE_INTEGER + 1 };
    const { invoke, serviceMock } = setupRoutes({ readJsonBody: async () => body });

    for (const invalid of [Number.MAX_SAFE_INTEGER + 1, 0, -1, 1.5, Number.POSITIVE_INFINITY, '1']) {
      body = { text: 'hi', baseVersion: invalid };
      const res = await invoke('POST', `${WORKFLOW_DRAFTS_PATH}/:runId/messages`, { runId: 'run-1' });
      expect(res, `baseVersion=${String(invalid)}`).toMatchObject({ status: 400, body: { ok: false, error: 'bad_request' } });
    }
    expect(serviceMock.sendMessage).not.toHaveBeenCalled();

    body = { text: 'hi', baseVersion: Number.MAX_SAFE_INTEGER };
    const ok = await invoke('POST', `${WORKFLOW_DRAFTS_PATH}/:runId/messages`, { runId: 'run-1' });
    expect(ok).toMatchObject({ status: 200, body: { ok: true } });
    expect(serviceMock.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('maps 413 payload-too-large body errors to 413 payload_too_large and keeps parse errors at 400 invalid_json', async () => {
    const err413 = Object.assign(new Error('too large'), { status: 413 });
    const h1 = setupRoutes({ readJsonBody: async () => { throw err413; } });
    expect(await h1.invoke('POST', `${WORKFLOW_DRAFTS_PATH}/:runId/messages`, { runId: 'run-1' }))
      .toMatchObject({ status: 413, body: { ok: false, error: 'payload_too_large' } });

    const errNamed = Object.assign(new Error('JSON request body exceeds 1048576 bytes'), { name: 'JsonBodyTooLargeError' });
    const h2 = setupRoutes({ readJsonBody: async () => { throw errNamed; } });
    expect(await h2.invoke('POST', `${WORKFLOW_DRAFTS_PATH}/:runId/messages`, { runId: 'run-1' }))
      .toMatchObject({ status: 413, body: { ok: false, error: 'payload_too_large' } });

    const h3 = setupRoutes({ readJsonBody: async () => { throw new SyntaxError('bad json'); } });
    expect(await h3.invoke('POST', `${WORKFLOW_DRAFTS_PATH}/:runId/messages`, { runId: 'run-1' }))
      .toMatchObject({ status: 400, body: { ok: false, error: 'invalid_json' } });
  });

  it('validates content-length / transfer-encoding headers strictly when checking request body presence', async () => {
    const { invoke } = setupRoutes();
    expect(await invoke('POST', `${WORKFLOW_DRAFTS_PATH}/:runId/messages`, { runId: 'run-1' }, { 'content-length': ' 16 ' }))
      .toMatchObject({ status: 200, body: { ok: true } });
    expect(await invoke('POST', `${WORKFLOW_DRAFTS_PATH}/:runId/messages`, { runId: 'run-1' }, { 'transfer-encoding': 'chunked' }))
      .toMatchObject({ status: 200, body: { ok: true } });
    expect(await invoke('POST', `${WORKFLOW_DRAFTS_PATH}/:runId/messages`, { runId: 'run-1' }, { 'content-length': ['10', '10'] }))
      .toMatchObject({ status: 400, body: { ok: false, error: 'json_body_required' } });
    expect(await invoke('POST', `${WORKFLOW_DRAFTS_PATH}/:runId/messages`, { runId: 'run-1' }, { 'content-length': '999999999999999999999' }))
      .toMatchObject({ status: 400, body: { ok: false, error: 'json_body_required' } });
    expect(await invoke('POST', `${WORKFLOW_DRAFTS_PATH}/:runId/messages`, { runId: 'run-1' }, { 'transfer-encoding': '   ' }))
      .toMatchObject({ status: 400, body: { ok: false, error: 'json_body_required' } });
  });

  it('prevents WorkflowDraftError.details from overwriting response envelope fields', async () => {
    const { invoke } = setupRoutes({
      service: {
        sendMessage: vi.fn(async () => {
          throw new WorkflowDraftError('state_conflict', '状态冲突', {
            ok: true,
            error: 'hijack',
            message: 'hijacked',
            retryable: true,
            hint: 'keep-me',
          });
        }),
      },
    });
    const res = await invoke('POST', `${WORKFLOW_DRAFTS_PATH}/:runId/messages`, { runId: 'run-1' });
    expect(res).toEqual({
      status: 409,
      body: {
        ok: false,
        error: 'state_conflict',
        message: '状态冲突',
        retryable: false,
        hint: 'keep-me',
      },
    });
  });
});

describe('cross-boundary validation: grants & resolveEmails', () => {
  const deps = () => createProductionDraftLaunchDeps({
    appId: 'cli_main',
    startRun: async () => ({ ok: true }),
    bindSession: async () => ({ ok: true }),
    mainTopicAvailability: () => ({ ok: true }),
  });

  it('rejects malformed grant and resolveSubject IPC responses', async () => {
    const badAnswers: Array<Record<string, unknown>> = [
      { ok: true, subjectMappings: [{ larkAppId: 'cli_doc', subjectOpenId: 'cli_not_open_id' }] },
      { ok: true, subjectMappings: [{ larkAppId: 'cli_doc', subjectOpenId: 'ou_' }] },
      { ok: true, subjectMappings: [{ larkAppId: 'cli_doc', subjectOpenId: 'ou_bad\nid' }] },
      { ok: true, subjectMappings: 'not-an-array' },
      { ok: false, subjectMappings: [{ larkAppId: 'cli_doc', subjectOpenId: 'ou_valid' }] },
    ];
    for (const answer of badAnswers) {
      mocks.grantIpc.answer = answer;
      await expect(deps().grant('oc_x', 'cli_recv', 'cli_doc')).rejects.toThrow();
      await expect(deps().resolveSubject('oc_x', 'cli_recv', 'cli_doc')).rejects.toThrow();
    }

    mocks.grantIpc.answer = { ok: true, subjectMappings: [{ larkAppId: 'cli_doc', subjectOpenId: 'ou_valid_123' }] };
    expect(await deps().grant('oc_x', 'cli_recv', 'cli_doc')).toEqual({ subjectOpenId: 'ou_valid_123' });
    expect(await deps().resolveSubject('oc_x', 'cli_recv', 'cli_doc')).toBe('ou_valid_123');
  });

  it('validates subjectOpenId input and response ok flag on revoke', async () => {
    await expect(deps().revoke('oc_x', 'cli_recv', 'cli_not_open_id')).rejects.toThrow();
    await expect(deps().revoke('oc_x', 'cli_recv', 'ou_')).rejects.toThrow();
    expect(mocks.grantIpc.calls).toHaveLength(0);

    mocks.grantIpc.answer = { ok: false };
    await expect(deps().revoke('oc_x', 'cli_recv', 'ou_valid_123')).rejects.toThrow();
    expect(mocks.grantIpc.calls).toHaveLength(1);

    mocks.grantIpc.answer = { ok: true };
    await expect(deps().revoke('oc_x', 'cli_recv', 'ou_valid_123')).resolves.toBeUndefined();
  });

  it('deduplicates emails before checking transient lookup errors and strictly validates open_id format', async () => {
    mocks.resolveUsers.map = new Map([['a@x.com', 'ou_abc']]);
    mocks.resolveUsers.errored = true;

    const dedupResult = await deps().resolveEmails(['a@x.com', 'a@x.com']);
    expect(dedupResult).toEqual({ ok: true, openIds: new Map([['a@x.com', 'ou_abc']]) });
    expect(mocks.resolveUsers.calls[0]).toEqual(['a@x.com']);

    // Malformed open_id values (bare "ou_" or control characters) must not be accepted.
    mocks.resolveUsers.map = new Map([
      ['empty@x.com', 'ou_'],
      ['ctrl@x.com', 'ou_abc\n123'],
    ]);
    mocks.resolveUsers.errored = true;
    const badResult = await deps().resolveEmails(['empty@x.com', 'ctrl@x.com']);
    expect(badResult).toMatchObject({ ok: false, retryable: true });
  });
});
