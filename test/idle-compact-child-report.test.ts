/**
 * A lead session woken only by its sub-sessions' reports: each report is a turn
 * delivered by triggerSessionTurn, which never told the idle auto-compact that
 * a turn had started, so no idle stretch was ever timed.
 *
 * Real triggerSessionTurn, screen-edge bookkeeping and sweep; lark, stores and
 * the worker boundary are mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { validateTriggerRequest } from '../src/services/trigger-types.js';
import { buildOrchestratorReportTrigger } from '../src/core/report-session-relay.js';
import type { DaemonSession } from '../src/core/types.js';

let tempDir: string;
let prevDataDir: string | undefined;

vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../src/im/lark/client.js', () => ({
  getMessageChatId: vi.fn(),
  getChatMode: vi.fn(async () => 'group'),
  sendMessage: vi.fn(async () => 'om_x'),
  replyMessage: vi.fn(async () => 'om_x'),
  listChatBotMembers: vi.fn(async () => []),
}));

vi.mock('../src/bot-registry.js', () => ({
  getBot: () => ({ config: { cliId: 'claude-code', disableStreamingCard: true } }),
  effectiveDefaultWorkingDir: vi.fn(() => '/tmp'),
}));

vi.mock('../src/services/groups-store.js', () => ({ botInChat: vi.fn(async () => true) }));
vi.mock('../src/services/oncall-store.js', () => ({ getOncallStatus: vi.fn(() => undefined) }));

const existingRows: any[] = [];
vi.mock('../src/services/session-store.js', () => ({
  createSession: vi.fn(),
  updateSession: vi.fn(),
  getSession: vi.fn((id: string) => existingRows.find(s => s.sessionId === id)),
  getOwnedSession: vi.fn((id: string) => existingRows.find(s => s.sessionId === id)),
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
}));

vi.mock('../src/services/message-queue.js', () => ({ ensureQueue: vi.fn() }));
vi.mock('../src/core/session-manager.js', () => ({
  buildFollowUpContent: vi.fn((p: string) => p),
  buildFollowUpCliInput: vi.fn((p: string) => ({ content: p })),
  buildNewTopicPrompt: vi.fn((p: string) => p),
  buildNewTopicCliInput: vi.fn((p: string) => ({ content: p })),
  ensureSessionWhiteboard: vi.fn(),
  getAvailableBots: vi.fn(async () => []),
  rememberLastCliInput: vi.fn(),
}));
vi.mock('../src/services/default-worktree.js', () => ({ botAutoWorktreeEnabled: vi.fn(() => false) }));
vi.mock('../src/im/lark/card-handler.js', () => ({ runAutoWorktreeCommit: vi.fn(async () => {}) }));

// The two dispatch side effects: a live worker takes the input, a dormant
// session forks one. Either can be refused on demand.
let sendAccepted = true;
let forkAdmission: 'accepted' | 'deferred' | 'rejected' = 'accepted';
let forkThrows = false;
let lastForkOptions: any;
const mockForkWorker = vi.fn((_ds: any, _input: any, _init: any, opts: any) => {
  if (forkThrows) throw new Error('injected fork failure');
  lastForkOptions = opts;
  opts?.onAdmission?.(forkAdmission);
  return forkAdmission !== 'rejected';
});
const mockSendWorkerInput = vi.fn(() => sendAccepted);
vi.mock('../src/core/worker-pool.js', () => ({
  dshRuntimeForSession: vi.fn((): 'official' | 'tui' | undefined => undefined),
  forkWorker: (...a: any[]) => (mockForkWorker as any)(...a),
  sendWorkerInput: (...a: any[]) => (mockSendWorkerInput as any)(...a),
  getCurrentCliVersion: vi.fn(() => 'test'),
  setActiveSessionIfActive: (map: Map<string, any>, key: string, ds: any) => { map.set(key, ds); return true; },
  closeSession: vi.fn(),
  getDaemonBootId: () => 'boot-CURRENT',
  withActiveSessionKeyLock: (_map: any, _key: string, action: () => any) => action(),
  hasQueuedActivationAdmissionGate: () => false,
}));

import { triggerSessionTurn } from '../src/core/trigger-session.js';
import {
  applyIdleAutoCompactSetting, idleAutoCompactTurnStarting, noteIdleAutoCompactScreenStatus, runIdleAutoCompactSweep,
} from '../src/core/idle-auto-compact.js';
import { sessionKey } from '../src/core/types.js';
import { updateSession } from '../src/services/session-store.js';

const APP = 'cli_lead';
const SID = 'sess_lead';
const CHAT = 'oc_lead';
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 23, 1, 0, 0);
const live = { killed: false, send: vi.fn() } as any;

function lead(worker: any): DaemonSession {
  const ds = {
    session: { sessionId: SID, chatId: CHAT, rootMessageId: 'om_lead', scope: 'chat', status: 'active',
      createdAt: '2026-06-01T00:00:00.000Z' },
    worker, workerPort: null, workerToken: null, larkAppId: APP, chatId: CHAT, chatType: 'group', scope: 'chat',
    spawnedAt: 1, cliVersion: 'test', lastMessageAt: 1, hasHistory: true,
    // A live CLI that has only booted: idle, and no turn to time from.
    ...(worker ? { lastScreenStatus: 'idle', idleSinceAt: T0 - 300 * MIN } : {}),
  } as unknown as DaemonSession;
  applyIdleAutoCompactSetting(ds.session, { enabled: true });
  return ds;
}

/** What `botmux report` posts to the lead's daemon. */
async function report(ds: DaemonSession, key: string, options: Record<string, unknown> = {}) {
  const built = buildOrchestratorReportTrigger({
    ok: true, source: { sessionId: 'sub', larkAppId: 'cli_sub' }, target: { sessionId: SID, larkAppId: APP },
    dispatchRoot: 'om_dispatch', sourceName: 'review', content: `result ${key}`, projectUpdate: {},
  } as any, { requestId: key, receivedAt: new Date().toISOString(), turnIdempotencyKey: key } as any);
  const shape = validateTriggerRequest(built);
  if (!shape.ok) throw new Error('bad report request');
  shape.request.options = { ...shape.request.options, ...options };
  return triggerSessionTurn(shape.request, { larkAppId: APP, activeSessions: new Map([[sessionKey(CHAT, APP), ds]]) });
}

function screen(ds: DaemonSession, status: 'idle' | 'working', at: number): void {
  const prev = ds.lastScreenStatus;
  ds.lastScreenStatus = status;
  if (status !== 'idle') ds.idleSinceAt = undefined;
  else if (prev !== 'idle') ds.idleSinceAt = at;
  noteIdleAutoCompactScreenStatus(ds, prev, at);
}

function sweep(ds: DaemonSession, at: number): number {
  vi.setSystemTime(at);
  const compact = vi.fn(() => true);
  runIdleAutoCompactSweep([ds], {
    now: () => at, supported: () => true, contextTokens: () => 150_000, persist: () => {}, compact,
    blockers: d => (idleAutoCompactTurnStarting(d, at) ? ['turn_starting'] : []),
    notify: () => {}, log: () => {},
  });
  return compact.mock.calls.length;
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ['Date'] });
  tempDir = mkdtempSync(join(tmpdir(), 'idle-compact-report-'));
  prevDataDir = process.env.SESSION_DATA_DIR;
  process.env.SESSION_DATA_DIR = tempDir;
  existingRows.length = 0;
  existingRows.push({ sessionId: SID, chatId: CHAT, scope: 'chat', status: 'active' });
  sendAccepted = true; forkThrows = false; forkAdmission = 'accepted'; lastForkOptions = undefined;
  mockForkWorker.mockClear(); mockSendWorkerInput.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR; else process.env.SESSION_DATA_DIR = prevDataDir;
  rmSync(tempDir, { recursive: true, force: true });
});

const variants: Array<[string, Record<string, unknown>]> = [
  ['as sent by botmux report', {}],
  ['without a turn key', { turnIdempotencyKey: undefined }],
  ['polled by the caller', { asyncReturnSessionId: true, suppressFinalOutput: undefined }],
];

describe('a lead session woken only by sub-session reports', () => {
  it.each(variants)('live worker: the idle time after the report is timed and compacted once (%s)', async (_l, options) => {
    const ds = lead(live);
    expect((await report(ds, 'r1', options)).ok).toBe(true);
    expect(mockSendWorkerInput).toHaveBeenCalledTimes(1);
    screen(ds, 'working', T0 + 1_000);
    screen(ds, 'idle', T0 + 5 * MIN);
    expect(sweep(ds, T0 + 59 * MIN)).toBe(0);
    expect(sweep(ds, T0 + 60 * MIN)).toBe(1);
    expect(sweep(ds, T0 + 61 * MIN)).toBe(0);
  });

  it.each(variants)('suspended session: the report that wakes it counts as well (%s)', async (_l, options) => {
    const ds = lead(null);
    expect((await report(ds, 'r1', options)).ok).toBe(true);
    expect(mockForkWorker).toHaveBeenCalledTimes(1);
    // --resume boot shows the prompt first, then the report runs.
    screen(ds, 'idle', T0 + 7_000);
    screen(ds, 'working', T0 + 8_000);
    screen(ds, 'idle', T0 + 5 * MIN);
    expect(sweep(ds, T0 + 59 * MIN)).toBe(0);
    expect(sweep(ds, T0 + 60 * MIN)).toBe(1);
  });

  it('a report that lands as the idle time runs out is not compacted under, nor while it runs', async () => {
    const ds = lead(live);
    await report(ds, 'r1');
    screen(ds, 'working', T0 + 1_000);
    screen(ds, 'idle', T0 + MIN);
    vi.setSystemTime(T0 + 56 * MIN - 1_000);
    await report(ds, 'r2');
    expect(ds.lastScreenStatus).toBe('idle'); // delivered, not on screen yet
    expect(sweep(ds, T0 + 56 * MIN)).toBe(0);
    screen(ds, 'working', T0 + 56 * MIN + 500);
    for (let m = 57; m <= 150; m += 1) expect(sweep(ds, T0 + m * MIN)).toBe(0);
    // A report queued into the running turn does not end it either.
    vi.setSystemTime(T0 + 151 * MIN);
    await report(ds, 'r3');
    for (let m = 151; m <= 240; m += 1) expect(sweep(ds, T0 + m * MIN)).toBe(0);
    screen(ds, 'idle', T0 + 241 * MIN);
    expect(sweep(ds, T0 + 295 * MIN)).toBe(0);
    expect(sweep(ds, T0 + 296 * MIN)).toBe(1);
  });

  it('a report the worker refuses starts no timing', async () => {
    sendAccepted = false;
    const ds = lead(live);
    expect((await report(ds, 'r1')).ok).toBe(false);
    expect(ds.idleAutoCompactArm).toBeUndefined();
    forkAdmission = 'rejected';
    const dormant = lead(null);
    await report(dormant, 'r2');
    expect(dormant.idleAutoCompactArm).toBeUndefined();
    // A bare cold start afterwards repaints busy then idle: still no model request.
    screen(dormant, 'working', T0 + MIN);
    screen(dormant, 'idle', T0 + 2 * MIN);
    for (let m = 3; m <= 120; m += 1) expect(sweep(dormant, T0 + m * MIN)).toBe(0);
  });

  it('a report the worker already has is not reported as failed when saving the timing fails', async () => {
    const ds = lead(live);
    // A refused compact waits for another try: this turn ends it, which is saved at once.
    ds.session.idleAutoCompact!.retry = { stretch: T0 - 60 * MIN, attempts: 1, reason: 'busy' };
    let failed = 0;
    vi.mocked(updateSession).mockImplementation(() => {
      if (mockSendWorkerInput.mock.calls.length && !failed) { failed += 1; throw new Error('disk full'); }
    });
    try { expect((await report(ds, 'r1')).ok).toBe(true); } finally { vi.mocked(updateSession).mockReset(); }
    expect(failed).toBe(1);
    expect(mockSendWorkerInput).toHaveBeenCalledTimes(1);
    expect(ds.idleAutoCompactArm).toBeDefined();
  });

  it('only watches the launch of a session it wakes: the launch keeps settling a resumed session itself', async () => {
    await report(lead(null), 'r1', { turnIdempotencyKey: undefined });
    expect(lastForkOptions.preserveResumeImportSettlement).toBe(true);
    // A caller that settles the launch itself still does.
    await report(lead(null), 'r2', { asyncReturnSessionId: true, suppressFinalOutput: undefined });
    expect(lastForkOptions.preserveResumeImportSettlement).toBeUndefined();
  });

  it('a wake whose launch throws leaves no timing behind', async () => {
    forkThrows = true;
    const ds = lead(null);
    await report(ds, 'r1').catch(() => undefined);
    expect(mockForkWorker).toHaveBeenCalledTimes(1);
    expect(ds.idleAutoCompactArm).toBeUndefined();
  });

  it('a deferred wake keeps its timing until the launch is decided', async () => {
    forkAdmission = 'deferred';
    const ds = lead(null);
    await report(ds, 'r1');
    expect(ds.idleAutoCompactArm).toBeDefined();
    lastForkOptions.onAdmission('rejected');
    expect(ds.idleAutoCompactArm).toBeUndefined();
  });
});
