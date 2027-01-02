import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const request = vi.fn();
vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({ config: { cotEnabled: true, cliId: 'antigravity' } })),
  getBotClient: vi.fn(() => ({ request })),
}));
import { getBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import {
  abortCotMessage, canResumeCotMessage, cotRecoveryMatches, cotSweepDisposition, stageAppCotCompletion, finalizeCotMessage,
  handleCotThinkingUpdate, resumeCotMessage, settleCotMessageForShutdown, sweepOrphanCotMessages, prepareCotMessageBeforeReply,
} from '../src/im/lark/cot-message.js';

let dataDir: string;
let sequence = 0;
let entities: Map<string, { status: string; events: Array<{ type: string; content: any; timestamp: number }> }>;
let intercept: ((req: any) => Promise<any> | undefined) | undefined;
let sessionCliId = 'antigravity';
const makeDs = (over: any = {}): any => ({
  larkAppId: 'app1', chatId: 'oc_chat', ...over,
  session: { sessionId: 'session1', rootMessageId: 'om_root', status: 'active',
    cliId: sessionCliId, cliSessionId: 'native1', backendType: 'tmux', ...(over.session ?? {}) },
});
const update = (ds: any, text: string, turnId = 'om_turn', dispatchAttempt?: number): boolean =>
  handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId, dispatchAttempt, entries: [{ kind: 'thinking', text }] });
const flush = async () => { await vi.advanceTimersByTimeAsync(1); };
/** Wait for the observable protocol result, not a runtime-specific microtask
 * count. Bun's fake-clock bridge may publish terminal before the final unlink. */
async function settled(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !check(); attempt++) await flush();
  expect(check()).toBe(true);
}

const completes = () => request.mock.calls.filter(([req]) => req.url.includes('/complete/'));
const markers = () => {
  const dir = join(dataDir, 'cot-orphans');
  return existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.json')) : [];
};
const marker = () => JSON.parse(readFileSync(join(dataDir, 'cot-orphans', 'cot1.json'), 'utf8'));
const decisionFiles = () => markers().filter(file => file.startsWith('decision-'));
const decisionMarker = () => JSON.parse(readFileSync(join(dataDir, 'cot-orphans', decisionFiles()[0]), 'utf8'));

function deliver(req: any): any {
  if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
    const id = `cot${++sequence}`;
    entities.set(id, { status: 'open', events: [] });
    return { code: 0, data: { cot_id: id, message_id: `om_${id}` } };
  }
  const id = req.data?.cot_id ?? req.url.split('/').at(-1);
  const entity = entities.get(id);
  if (!entity) throw new Error('unknown entity');
  if (entity.status !== 'open') throw new Error('COT already in terminal state');
  if (req.method === 'PUT') {
    const events = req.data.events.map((e: any) => ({ type: e.event_type, content: JSON.parse(e.content), timestamp: e.timestamp }));
    entity.events.push(...events);
    if (events.some((e: any) => e.type === 'RUN_FINISHED')) entity.status = 'done';
  } else entity.status = req.params.reason;
  return { code: 0, data: {} };
}

beforeEach(() => {
  vi.useFakeTimers();
  dataDir = mkdtempSync(join(tmpdir(), 'cot-recovery-'));
  config.session.dataDir = dataDir;
  entities = new Map(); sequence = 0; intercept = undefined;
  vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, cliId: 'antigravity' } } as any);
  request.mockReset().mockImplementation(async req => intercept?.(req) ?? deliver(req));
});
afterEach(() => { vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true }); });

describe('Codex App persistent progress', () => {
  const app = (attempt = 2, backendType = 'tmux') => makeDs({ session: { cliId: 'codex-app', backendType,
    codexAppDispatchLedger: [{ dispatchId: 'dispatch', state: 'prepared', turnId: 'om_turn', dispatchAttempt: attempt }] } });

  it.each(['graceful', 'crash', 'hc'])('continues a single bubble and only closes on the real final (%s)', async mode => {
    const session = () => app(2, mode === 'hc' ? 'hc' : 'tmux');
    const old = session();
    update(old, 'before', 'om_turn', 2);
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'REASONING_MESSAGE_START') === true);
    if (mode !== 'crash') { abortCotMessage(old); await settleCotMessageForShutdown(old); }
    const next = session();
    await sweepOrphanCotMessages('app1', binding => cotRecoveryMatches(next, binding));
    expect(completes()).toHaveLength(0);
    expect(resumeCotMessage(next)).toBe(true);
    expect(resumeCotMessage(next)).toBe(true);
    update(next, 'after', 'om_turn', 2);
    const starts = () => entities.get('cot1')!.events.filter(e => e.type === 'REASONING_MESSAGE_START');
    await settled(() => starts().length === 2);
    expect(new Set(starts().map(e => e.content.messageId)).size).toBe(2);
    expect(sequence).toBe(1);
    expect(entities.get('cot1')!.status).toBe('open');
    next.session.codexAppDispatchLedger = [];
    finalizeCotMessage(next, 'om_turn', 'completed', 2);
    await settled(() => entities.get('cot1')!.status === 'done');
    expect(markers()).toEqual([]);
  });

  it.each(['sweep', 'shutdown', 'abort'])('honors a committed App final before late terminal IPC (%s)', async mode => {
    const old = app();
    update(old, 'before', 'om_turn', 2);
    await settled(() => markers().includes('cot1.json'));
    old.session.codexAppDispatchLedger = [];
    stageAppCotCompletion(old, { turnId: 'om_turn', dispatchAttempt: 2 });
    const next = mode === 'sweep' ? app() : old;
    if (mode === 'sweep') {
      next.session = JSON.parse(JSON.stringify(old.session));
      await sweepOrphanCotMessages('app1', binding => cotSweepDisposition(next, binding));
      expect(resumeCotMessage(next)).toBe(false);
    } else if (mode === 'shutdown') await settleCotMessageForShutdown(old);
    else abortCotMessage(old);
    await settled(() => entities.get('cot1')?.status === 'done');
    finalizeCotMessage(next, 'om_turn', 'completed', 2);
    await flush();
    expect(entities.get('cot1')?.status).toBe('done');
    expect(markers()).toEqual([]);
  });

  it.each(['attemptless', 'resume-revoked'] as const)('commits legacy/revoked recovery success as done (%s)', async mode => {
    const old = app();
    if (mode === 'attemptless') old.session.codexAppDispatchLedger![0]!.dispatchAttempt = undefined;
    const attempt = mode === 'attemptless' ? undefined : 2;
    update(old, 'before', 'om_turn', attempt);
    await settled(() => markers().includes('cot1.json'));
    if (mode === 'resume-revoked') old.initConfig = { readIsolation: true };
    old.session.codexAppDispatchLedger = [];
    stageAppCotCompletion(old, { turnId: 'om_turn', dispatchAttempt: attempt });
    expect(old.session.codexAppCotCompletions?.[0]?.turnKey).toBe(`om_turn|${attempt ?? ''}`);
    abortCotMessage(old);
    await settled(() => entities.get('cot1')?.status === 'done');
    await settled(() => markers().length === 0);
    expect(markers()).toEqual([]);
  });

  it('retains committed success through a failed sweep and receipt eviction', async () => {
    const ds = app();
    update(ds, 'before', 'om_turn', 2);
    await settled(() => markers().includes('cot1.json'));
    await settleCotMessageForShutdown(ds);
    ds.session.codexAppDispatchLedger = [];
    stageAppCotCompletion(ds, { turnId: 'om_turn', dispatchAttempt: 2 });
    intercept = () => Promise.reject(new Error('offline'));
    await sweepOrphanCotMessages('app1', binding => cotSweepDisposition(ds, binding));
    expect(markers()).toEqual(['cot1.json']);
    intercept = undefined;
    ds.session.codexAppCotCompletions = [];
    await sweepOrphanCotMessages('app1', binding => cotSweepDisposition(ds, binding));
    expect(entities.get('cot1')?.status).toBe('done');
  });

  it('settles only the old entity when the ledger pops before its final on a newer display', async () => {
    const old = app();
    update(old, 'before', 'om_turn', 2); await flush();
    await settleCotMessageForShutdown(old);
    const next = app();
    next.currentTurnId = 'om_new';
    await sweepOrphanCotMessages('app1', binding => cotRecoveryMatches(next, binding));
    expect(resumeCotMessage(next)).toBe(false);
    next.session.codexAppDispatchLedger = [];
    expect(finalizeCotMessage(next, 'om_turn', 'completed', 2)).toBe(true);
    await settled(() => entities.get('cot1')?.status === 'done');
    expect(sequence).toBe(1);
  });

  it('retires a late create acknowledgement after a superseding attempt has already finished', async () => {
    let release!: () => void;
    intercept = req => {
      if (req.method !== 'POST') return;
      intercept = undefined;
      const ack = deliver(req);
      return new Promise(resolve => { release = () => resolve(ack); });
    };
    const old = app(1);
    update(old, 'before', 'om_turn', 1); await flush();
    await settleCotMessageForShutdown(old);
    const next = app();
    next.currentTurnId = 'om_turn';
    update(next, 'after', 'om_turn', 2); await flush();
    finalizeCotMessage(next, 'om_turn', 'completed', 2); await flush();
    release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect([entities.get('cot1')?.status, entities.get('cot2')?.status]).toEqual(['done', 'done']);
    expect(markers()).toEqual([]);
  });

  it.each([true, false])('never reposts a missing bubble on silent recovery (inherited CLI: %s)', async inherited => {
    const next = app();
    if (inherited) {
      next.session.cliId = undefined;
      vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, cliId: 'codex-app' } } as any);
    }
    next.suppressRecoveryCard = true;
    update(next, 'fresh', 'om_turn', 2); await flush();
    expect(sequence).toBe(0);
    next.suppressRecoveryCard = undefined;
    update(next, 'new user input', 'om_turn', 2); await flush();
    expect(sequence).toBe(1);
  });

  it.each(['retry', 'cancel', 'cold', 'isolate', 'inherited'])('does not attach to an invalidated reservation (%s)', async mode => {
    const old = app();
    update(old, 'before', 'om_turn', 2);
    await settled(() => markers().includes('cot1.json'));
    await settleCotMessageForShutdown(old);
    const next = app(mode === 'retry' ? 3 : 2);
    if (mode === 'inherited') {
      next.session.cliId = undefined;
      vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, cliId: 'codex-app' } } as any);
    }
    if (mode === 'cancel' || mode === 'inherited') next.session.codexAppDispatchLedger = [];
    if (mode === 'cold') next.session.suspendedColdResume = true;
    if (mode === 'isolate') next.initConfig = { readIsolation: true };
    await sweepOrphanCotMessages('app1', binding => cotRecoveryMatches(next, binding));
    expect(resumeCotMessage(next)).toBe(false);
    expect(entities.get('cot1')?.status).toBe('error');
  });
});

describe.each(['antigravity', 'codex'])('surviving %s thinking stream', cliId => {
  beforeEach(() => {
    sessionCliId = cliId;
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, cliId } } as any);
  });
  it('retries the real terminal after its checkpoint write and remote delivery both fail', async () => {
    const ds = makeDs(); update(ds, 'before'); await flush();
    await settled(() => markers().includes('cot1.json'));
    const blockedCheckpoint = join(dataDir, 'cot-orphans', `cot1.json.${process.pid}.tmp`);
    mkdirSync(blockedCheckpoint);
    intercept = () => Promise.reject(new Error('offline'));
    finalizeCotMessage(ds, 'om_turn', 'completed'); await flush();
    expect(entities.get('cot1')!.status).toBe('open');
    rmSync(blockedCheckpoint, { recursive: true });
    await vi.advanceTimersByTimeAsync(1001);
    expect(marker()).toMatchObject({ finishStatus: 'done', resumable: false });
    expect(entities.get('cot1')!.status).toBe('open');
    intercept = undefined;
    const next = makeDs();
    await sweepOrphanCotMessages('app1', binding => cotRecoveryMatches(next, binding));
    expect(entities.get('cot1')!.status).toBe('done');
    expect(markers()).toEqual([]);
  });

  it('keeps a terminal checkpoint retry alive when an older append fails in flight', async () => {
    const ds = makeDs(); update(ds, 'before'); await flush();
    let failAppend!: (error: Error) => void;
    intercept = req => {
      if (req.method !== 'PUT') return;
      return new Promise((_resolve, reject) => { failAppend = reject; });
    };
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn', entries: [
      { kind: 'thinking', text: 'before' }, { kind: 'thinking', text: 'pending' },
    ] }); await flush();
    const blockedCheckpoint = join(dataDir, 'cot-orphans', `cot1.json.${process.pid}.tmp`);
    mkdirSync(blockedCheckpoint);
    finalizeCotMessage(ds, 'om_turn', 'completed');
    intercept = () => Promise.reject(new Error('offline'));
    failAppend(new Error('append response lost')); await flush();
    rmSync(blockedCheckpoint, { recursive: true });
    await vi.advanceTimersByTimeAsync(1001);
    expect(marker()).toMatchObject({ finishStatus: 'done', resumable: false });
    intercept = undefined;
    const next = makeDs();
    await sweepOrphanCotMessages('app1', binding => cotRecoveryMatches(next, binding));
    expect(entities.get('cot1')!.status).toBe('done');
    expect(markers()).toEqual([]);
  });

  it('persists a superseded disabled stream terminal before retrying its delivery', async () => {
    const ds = makeDs({ currentTurnId: 'om_old' }); update(ds, 'before', 'om_old'); await flush();
    intercept = req => req.method === 'PUT' ? Promise.reject(new Error('append offline')) : undefined;
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_old', entries: [
      { kind: 'thinking', text: 'before' }, { kind: 'thinking', text: 'unsent' },
    ] }); await flush();
    const blockedCheckpoint = join(dataDir, 'cot-orphans', `cot1.json.${process.pid}.tmp`);
    mkdirSync(blockedCheckpoint);
    intercept = req => req.url.endsWith('/cot1') ? Promise.reject(new Error('completion offline')) : undefined;
    ds.currentTurnId = 'om_new'; update(ds, 'successor', 'om_new'); await flush();
    rmSync(blockedCheckpoint, { recursive: true });
    await vi.advanceTimersByTimeAsync(1001);
    expect(marker()).toMatchObject({ finishStatus: 'done', resumable: false });
    intercept = undefined;
    await sweepOrphanCotMessages('app1', binding => cotRecoveryMatches(ds, binding));
    expect(entities.get('cot1')!.status).toBe('done');
    expect(entities.get('cot2')!.status).toBe('open');
  });

  it.each(['successor', 'closed'] as const)('serializes checkpoint retries with a %s and a late terminal ACK', async mode => {
    const ds = makeDs({ currentTurnId: 'om_old' }); update(ds, 'before', 'om_old'); await flush();
    const blockedCheckpoint = join(dataDir, 'cot-orphans', `cot1.json.${process.pid}.tmp`);
    mkdirSync(blockedCheckpoint);
    finalizeCotMessage(ds, 'om_old', 'completed');
    if (mode === 'successor') { ds.currentTurnId = 'om_new'; update(ds, 'new', 'om_new'); }
    else { ds.session.status = 'closed'; await settleCotMessageForShutdown(ds); }
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      if (mode === 'successor') update(ds, 'new updates', 'om_new');
    }
    const oldTerminalRequests = () => request.mock.calls.filter(([req]) =>
      req.url.endsWith('/cot1') || (req.data?.cot_id === 'cot1' && req.data.events?.some((event: any) => event.event_type === 'RUN_FINISHED')));
    expect(oldTerminalRequests()).toHaveLength(0);
    rmSync(blockedCheckpoint, { recursive: true });
    let release!: () => void;
    intercept = req => {
      if (!req.url.endsWith('/cot1') && !(req.data?.cot_id === 'cot1'
        && req.data.events?.some((event: any) => event.event_type === 'RUN_FINISHED'))) return;
      const response = deliver(req); intercept = undefined;
      return new Promise(resolve => { release = () => resolve(response); });
    };
    await vi.advanceTimersByTimeAsync(1001);
    expect(oldTerminalRequests()).toHaveLength(1);
    for (let i = 0; i < 10; i++) { finalizeCotMessage(ds, 'om_old', 'completed'); await vi.advanceTimersByTimeAsync(1000); }
    expect(oldTerminalRequests()).toHaveLength(1);
    release(); await flush();
    expect(entities.get('cot1')!.status).toBe('done');
    expect(markers()).not.toContain('cot1.json');
    if (mode === 'successor') expect(entities.get('cot2')!.status).toBe('open');
    else expect(ds.session.status).toBe('closed');
  });

  it.each(['closed', 'suspended', 'sandbox', 'cot-off'] as const)('respects an operator %s change while the old append ACK is delayed', async change => {
    const ds = makeDs(); update(ds, 'before'); await flush();
    let release!: () => void;
    intercept = req => {
      if (req.method !== 'PUT') return;
      const response = deliver(req); intercept = undefined;
      return new Promise(resolve => { release = () => resolve(response); });
    };
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn', entries: [
      { kind: 'thinking', text: 'before' }, { kind: 'thinking', text: 'pending' },
    ] });
    await flush(); abortCotMessage(ds);
    if (change === 'closed') ds.session.status = 'closed';
    if (change === 'suspended') ds.session.suspendedColdResume = true;
    if (change === 'sandbox') ds.session.sandbox = 'scratch';
    if (change === 'cot-off') vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: false, cliId } } as any);
    await settleCotMessageForShutdown(ds);
    const requestsAtChange = request.mock.calls.length;
    release(); await vi.advanceTimersByTimeAsync(30_000);
    expect(request.mock.calls.length).toBe(requestsAtChange);
    expect(sequence).toBe(1);
    if (change === 'cot-off') {
      expect(update(ds, 'hidden by operator')).toBe(false);
      expect(entities.get('cot1')!.status).toBe('open');
      finalizeCotMessage(ds, 'om_turn', 'completed'); await flush();
      expect(entities.get('cot1')!.status).toBe('done');
    } else {
      expect(canResumeCotMessage(ds)).toBe(false);
      expect(entities.get('cot1')!.status).toBe('error');
      expect(markers()).toEqual([]);
    }
  });

  it.each(['graceful', 'crash'] as const)('resumes the same entity after %s daemon replacement', async mode => {
    const old = makeDs({ session: { cliId } }); update(old, 'before'); await flush();
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'REASONING_MESSAGE_START') === true);
    const oldIds = entities.get('cot1')!.events.filter(e => e.type === 'REASONING_MESSAGE_START').map(e => e.content.messageId);
    if (mode === 'graceful') await settleCotMessageForShutdown(old);
    const next = makeDs({ session: { cliId } });
    await sweepOrphanCotMessages('app1', binding => cotRecoveryMatches(next, binding));
    expect(entities.get('cot1')!.status).toBe('open'); expect(completes()).toHaveLength(0);
    expect(resumeCotMessage(next)).toBe(true);
    update(next, 'after'); await flush();
    await settled(() => entities.get('cot1')!.events.filter(e => e.type === 'REASONING_MESSAGE_START').length > oldIds.length);
    expect(sequence).toBe(1);
    const ids = entities.get('cot1')!.events.filter(e => e.type === 'REASONING_MESSAGE_START').map(e => e.content.messageId);
    expect(ids).toHaveLength(oldIds.length + 1); expect(new Set(ids).size).toBe(ids.length);
    expect(finalizeCotMessage(next, 'om_turn', 'completed')).toBe(true); await flush();
    expect(entities.get('cot1')!.status).toBe('done'); await settled(() => markers().length === 0); expect(markers()).toEqual([]);
    finalizeCotMessage(next, 'om_turn', 'completed'); await flush(); await settled(() => markers().length === 0); expect(markers()).toEqual([]);
  });

  it('resumes an hc session only on the core its terminal was frozen onto', async () => {
    const hcTarget = { backendType: 'hc', sessionName: 'bmx-session1', hcSession: 'botmux', socket: '/tmp/hc-a/botmux.sock' };
    const hcDs = (target: object) => makeDs({ session: { backendType: 'hc', persistentBackendTarget: target } });
    const old = hcDs(hcTarget); expect(canResumeCotMessage(old)).toBe(true);
    update(old, 'before'); await flush(); await settleCotMessageForShutdown(old);
    expect(resumeCotMessage(hcDs({ ...hcTarget, socket: '/tmp/hc-b/botmux.sock' }))).toBe(false);
    expect(resumeCotMessage(hcDs({ ...hcTarget, hcSession: 'other' }))).toBe(false);
    expect(resumeCotMessage(hcDs(hcTarget))).toBe(true);
    expect(entities.get('cot1')!.status).toBe('open'); expect(sequence).toBe(1);
  });

  it.each(['thinking', 'terminal', 'cot-off'] as const)('retires an unbound older marker on a proven successor %s', async event => {
    const old = makeDs(); update(old, 'old progress', 'om_old', 1); await flush();
    await settleCotMessageForShutdown(old);
    const next = makeDs({ currentTurnId: 'om_new' });
    await sweepOrphanCotMessages('app1', binding => cotRecoveryMatches(next, binding));
    expect(entities.get('cot1')!.status).toBe('open');
    if (event === 'cot-off') vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: false, cliId: 'antigravity' } } as any);
    if (event === 'terminal') finalizeCotMessage(next, 'om_new', 'completed', 1);
    else update(next, 'new progress', 'om_new', 1);
    await flush();
    expect(entities.get('cot1')!.status).toBe('done');
    await settled(() => !markers().includes('cot1.json')); expect(markers()).not.toContain('cot1.json');
    expect(next.session.status).toBe('active');
    expect(completes().filter(([r]) => r.url.endsWith('/cot1'))).toHaveLength(1);
    if (event === 'thinking') expect(entities.get('cot2')!.status).toBe('open');
  });

  it('does not retire old display state for a late update that is not the host current turn', async () => {
    const old = makeDs(); update(old, 'old progress', 'om_old', 1); await flush(); await settleCotMessageForShutdown(old);
    const next = makeDs({ currentTurnId: 'om_current' }); request.mockClear();
    expect(update(next, 'late stale progress', 'om_stale', 1)).toBe(false); await flush();
    expect(entities.get('cot1')!.status).toBe('open'); expect(request).not.toHaveBeenCalled();
  });

  it('retires a late create ACK even after the successor already completed', async () => {
    let release!: () => void;
    intercept = req => {
      if (req.method !== 'POST' || req.url !== '/open-apis/im/v1/message_cot') return;
      const created = deliver(req); intercept = undefined;
      return new Promise(resolve => { release = () => resolve(created); });
    };
    const old = makeDs(); update(old, 'old progress', 'om_old', 1); await flush(); await settleCotMessageForShutdown(old);
    const next = makeDs({ currentTurnId: 'om_new' }); update(next, 'new progress', 'om_new', 1); await flush();
    finalizeCotMessage(next, 'om_new', 'completed', 1); await flush();
    expect(entities.get('cot2')!.status).toBe('done'); expect(entities.get('cot1')!.status).toBe('open');
    release(); await flush();
    expect(entities.get('cot1')!.status).toBe('done'); await settled(() => markers().length === 0); expect(markers()).toEqual([]); expect(sequence).toBe(2);
  });

  it('settles an exact old terminal without replacing a newer current turn', async () => {
    const old = makeDs(); update(old, 'old progress', 'om_old', 1); await flush(); await settleCotMessageForShutdown(old);
    const next = makeDs({ currentTurnId: 'om_new' });
    expect(finalizeCotMessage(next, 'om_old', 'completed', 1)).toBe(true); await flush();
    expect(entities.get('cot1')!.status).toBe('done'); await settled(() => markers().length === 0); expect(markers()).toEqual([]);
    expect(next.currentTurnId).toBe('om_new'); expect(next.session.status).toBe('active');
    update(next, 'new progress', 'om_new', 1); await flush();
    expect(entities.get('cot2')!.status).toBe('open');
  });

  it('does not retire a surviving marker from an unconfirmed or older attempt', async () => {
    const old = makeDs(); update(old, 'current', 'om_turn', 2); await flush(); await settleCotMessageForShutdown(old);
    const next = makeDs({ currentTurnId: 'om_turn' });
    update(next, 'late earlier attempt', 'om_turn', 1); await flush();
    expect(entities.get('cot1')!.status).toBe('open'); expect(sequence).toBe(1); expect(completes()).toHaveLength(0);
    const unknown = makeDs(); resumeCotMessage(unknown); await flush();
    expect(entities.get('cot1')!.status).toBe('open');
  });

  it('persists an orphan display supersession before an uncertain completion', async () => {
    const old = makeDs(); update(old, 'old progress', 'om_old', 1); await flush(); await settleCotMessageForShutdown(old);
    const next = makeDs({ currentTurnId: 'om_new' });
    intercept = req => req.url.endsWith('/cot1') ? Promise.reject(new Error('offline')) : undefined;
    update(next, 'new progress', 'om_new', 1); await flush();
    expect(marker()).toMatchObject({ resumable: false, finishStatus: 'done' });
    expect(entities.get('cot1')!.status).toBe('open');
    intercept = undefined;
    await sweepOrphanCotMessages('app1', binding => cotRecoveryMatches(next, binding));
    expect(entities.get('cot1')!.status).toBe('done'); await settled(() => !markers().includes('cot1.json')); expect(markers()).not.toContain('cot1.json');
    expect(entities.get('cot2')!.status).toBe('open');
  });

  it('keeps a worker replacement open and closes it only on the matching terminal', async () => {
    const ds = makeDs(); update(ds, 'before', 'om_turn', 2); await flush();
    abortCotMessage(ds); await flush();
    expect(entities.get('cot1')!.status).toBe('open'); expect(marker().resumable).toBe(true);
    expect(resumeCotMessage(ds)).toBe(true); update(ds, 'after', 'om_turn', 2); await flush();
    expect(finalizeCotMessage(ds, 'om_turn', 'failed', 1)).toBe(false);
    expect(finalizeCotMessage(ds, 'om_turn', 'failed')).toBe(false);
    await flush(); expect(entities.get('cot1')!.status).toBe('open');
    finalizeCotMessage(ds, 'om_turn', 'completed', 2); await flush();
    expect(sequence).toBe(1); expect(entities.get('cot1')!.status).toBe('done');
  });

  it('lets a genuine success win over disconnect while an append is in flight', async () => {
    const ds = makeDs(); update(ds, 'before'); await flush();
    let release!: () => void;
    intercept = req => {
      if (req.method !== 'PUT') return;
      const result = deliver(req); intercept = undefined;
      return new Promise(resolve => { release = () => resolve(result); });
    };
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn', entries: [
      { kind: 'thinking', text: 'before' }, { kind: 'thinking', text: 'after' },
    ] });
    await flush(); abortCotMessage(ds); finalizeCotMessage(ds, 'om_turn', 'completed');
    release(); await flush();
    expect(entities.get('cot1')!.status).toBe('done'); expect(completes().some(([r]) => r.params.reason === 'error')).toBe(false);
  });

  it('reserves node identities before a partially acknowledged batch', async () => {
    const ds = makeDs(); update(ds, 'before'); await flush();
    let batches = 0;
    intercept = req => {
      if (req.method === 'PUT' && ++batches === 2) return Promise.reject(new Error('lost append ACK'));
    };
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn', entries:
      Array.from({ length: 26 }, (_, i) => ({ kind: 'thinking' as const, text: `step ${i}` })) });
    await flush(); abortCotMessage(ds); intercept = undefined;
    expect(entities.get('cot1')!.status).toBe('open');
    const next = makeDs(); expect(resumeCotMessage(next)).toBe(true);
    update(next, 'new reader segment'); await flush();
    const ids = entities.get('cot1')!.events.filter(e => e.type === 'REASONING_MESSAGE_START').map(e => e.content.messageId);
    expect(new Set(ids).size).toBe(ids.length); expect(sequence).toBe(1);
    finalizeCotMessage(next, 'om_turn', 'completed'); await flush(); expect(entities.get('cot1')!.status).toBe('done');
  });

  it('retains an unresolved create and adopts the IDs when its old response arrives', async () => {
    let release!: () => void;
    intercept = req => {
      if (req.method !== 'POST') return;
      const result = deliver(req); intercept = undefined;
      return new Promise(resolve => { release = () => resolve(result); });
    };
    const old = makeDs(); update(old, 'before'); await flush();
    await settleCotMessageForShutdown(old);
    const next = makeDs(); update(next, 'during handoff'); await flush();
    expect(sequence).toBe(1); expect(markers().some(f => f.startsWith('create-'))).toBe(true);
    release(); await flush();
    update(next, 'after handoff'); await flush();
    expect(sequence).toBe(1); expect(markers()).toEqual(['cot1.json']);
    expect(entities.get('cot1')!.events.some(e => e.type === 'REASONING_MESSAGE_CONTENT' && e.content.delta === 'after handoff')).toBe(true);
    finalizeCotMessage(next, 'om_turn', 'completed'); await flush(); expect(entities.get('cot1')!.status).toBe('done');
  });

  it('never retries a create whose successful remote outcome is unknown', async () => {
    intercept = req => {
      if (req.method !== 'POST') return;
      deliver(req); intercept = undefined;
      return Promise.reject(new Error('create response lost'));
    };
    const old = makeDs(); update(old, 'before'); await flush();
    const next = makeDs(); await sweepOrphanCotMessages('app1');
    update(next, 'after'); await flush(); update(next, 'after again'); await flush();
    expect(sequence).toBe(1); expect(completes()).toHaveLength(0);
    expect(markers()).toHaveLength(1); expect(markers()[0]).toMatch(/^create-/);
  });

  it.each(['larkAppId', 'chatId', 'sessionId', 'cliSessionId', 'target', 'turn', 'attempt'] as const)('does not adopt across a changed %s binding', async field => {
    const ds = makeDs(); update(ds, 'before', 'om_turn', 2); await flush(); await settleCotMessageForShutdown(ds);
    const over: any = field === 'larkAppId' ? { larkAppId: 'app2' } : field === 'chatId' ? { chatId: 'oc_other' }
      : { session: field === 'target' ? { persistentBackendTarget: { backendType: 'tmux', sessionName: 'other' } }
        : field === 'sessionId' || field === 'cliSessionId' ? { [field]: 'other' } : {} };
    const binding = { turnId: field === 'turn' ? 'om_other' : 'om_turn', dispatchAttempt: field === 'attempt' ? 1 : 2 };
    expect(resumeCotMessage(makeDs(over), binding)).toBe(false);
    expect(entities.get('cot1')!.status).toBe('open'); expect(sequence).toBe(1);
  });

  it('ignores a retired turn and attempt without closing the new stream', async () => {
    const ds = makeDs(); update(ds, 'old', 'om_old', 1); await flush();
    update(ds, 'new', 'om_new', 2); await flush();
    update(ds, 'late old', 'om_old', 1); await flush();
    expect(sequence).toBe(2); expect(entities.get('cot2')!.status).toBe('open');
    expect(finalizeCotMessage(ds, 'om_new', 'failed', 1)).toBe(false);
    const replacement = makeDs();
    update(replacement, 'late old after restart', 'om_old', 1); await flush();
    expect(sequence).toBe(2); expect(entities.get('cot2')!.status).toBe('open');
  });

  it('lets a later turn open its own stream after the paused native task is replaced', async () => {
    const ds = makeDs({ currentTurnId: 'om_turn' }); update(ds, 'before'); await flush();
    abortCotMessage(ds); await flush(); request.mockClear();
    ds.session.cliSessionId = 'native2'; ds.currentTurnId = 'om_next';
    expect(update(ds, 'next turn', 'om_next')).toBe(true); await flush();
    expect(entities.get('cot2')?.status).toBe('open');
    // The replaced task's stream is left, with its own identity, to the next generation's sweep.
    expect(request.mock.calls.some(([req]) => (req.data?.cot_id ?? req.url.split('/').at(-1)) === 'cot1')).toBe(false);
    expect(entities.get('cot1')!.status).toBe('open'); expect(marker().nativeSessionId).toBe('native1');
  });

  it.each(['app', 'chat', 'native'] as const)('rejects updates after the live %s identity changes', async field => {
    const ds = makeDs(); update(ds, 'before'); await flush(); request.mockClear();
    if (field === 'app') ds.larkAppId = 'other';
    else if (field === 'chat') ds.chatId = 'other';
    else ds.session.cliSessionId = 'other';
    expect(update(ds, 'after')).toBe(false);
    expect(finalizeCotMessage(ds, 'om_turn', 'completed')).toBe(false);
    abortCotMessage(ds); await settleCotMessageForShutdown(ds); await flush();
    expect(request).not.toHaveBeenCalled(); expect(entities.get('cot1')!.status).toBe('open');
    expect(marker().nativeSessionId).toBe('native1');
  });

  it.each(['failed', 'cancelled', 'ambiguous'] as const)('still completes a real %s terminal as error after restore', async status => {
    const ds = makeDs(); update(ds, 'before'); await flush(); await settleCotMessageForShutdown(ds);
    const next = makeDs(); finalizeCotMessage(next, 'om_turn', status); await flush();
    expect(entities.get('cot1')!.status).toBe('error'); await settled(() => markers().length === 0); expect(markers()).toEqual([]);
  });

  it('retains terminal intent on API failure and retries the original success after restart', async () => {
    const ds = makeDs(); update(ds, 'before'); await flush();
    intercept = () => Promise.reject(new Error('offline'));
    finalizeCotMessage(ds, 'om_turn', 'completed'); await flush();
    await settled(() => completes().some(([req]) => req.params.reason === 'done'));
    expect(entities.get('cot1')!.status).toBe('open'); expect(marker().finishStatus).toBe('done');
    intercept = undefined; await sweepOrphanCotMessages('app1');
    expect(entities.get('cot1')!.status).toBe('done'); await settled(() => markers().length === 0); expect(markers()).toEqual([]);
  });

  it.each(['response-json', 'business-code'] as const)('keeps a valid marker when sweep fails with %s', async failure => {
    const ds = makeDs(); update(ds, 'before'); await flush();
    intercept = () => failure === 'response-json'
      ? Promise.reject(new SyntaxError('invalid JSON response')) : Promise.resolve({ code: 123, data: {} });
    await sweepOrphanCotMessages('app1');
    expect(markers()).toEqual(['cot1.json']); expect(entities.get('cot1')!.status).toBe('open');
    intercept = undefined; await sweepOrphanCotMessages('app1');
    await settled(() => markers().length === 0); expect(markers()).toEqual([]); expect(entities.get('cot1')!.status).toBe('error');
  });

  it('does not resend a retired marker on each successor update while its completion hangs or fails', async () => {
    const old = makeDs(); update(old, 'old work', 'om_old', 1); await flush();
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'REASONING_MESSAGE_START') === true);
    await settleCotMessageForShutdown(old);
    let rejectCompletion!: (error: Error) => void; let attempts = 0;
    intercept = req => {
      if (!req.url.endsWith('/cot1')) return;
      attempts++;
      return new Promise((_resolve, reject) => { rejectCompletion = reject; });
    };
    const next = makeDs({ currentTurnId: 'om_new' }); update(next, 'successor', 'om_new', 1); await flush();
    await settled(() => attempts === 1);
    for (let i = 0; i < 20; i++) { update(next, 'successor update', 'om_new', 1); await vi.advanceTimersByTimeAsync(1000); }
    expect(attempts).toBe(1); expect(marker().finishStatus).toBe('done');
    rejectCompletion(new Error('offline')); await flush();
    for (let i = 0; i < 20; i++) { update(next, 'successor update', 'om_new', 1); await vi.advanceTimersByTimeAsync(1000); }
    expect(attempts).toBe(1); expect(entities.get('cot1')!.status).toBe('open');
    intercept = undefined; await sweepOrphanCotMessages('app1', binding => cotRecoveryMatches(next, binding));
    expect(entities.get('cot1')!.status).toBe('done');
    expect(entities.get('cot2')!.status).toBe('open');
  });

  it('retries a persisted successful display terminal without an interrupted notice', async () => {
    const old = makeDs(); update(old, 'old work', 'om_old', 1); await flush(); await settleCotMessageForShutdown(old);
    const next = makeDs({ currentTurnId: 'om_new' });
    intercept = req => req.url.endsWith('/cot1') ? Promise.reject(new Error('offline')) : undefined;
    update(next, 'successor', 'om_new', 1); await flush();
    expect(marker().finishStatus).toBe('done');
    intercept = undefined; request.mockClear();
    await sweepOrphanCotMessages('app1', binding => cotRecoveryMatches(next, binding));
    expect(request.mock.calls.some(([req]) => req.method === 'PUT' && req.data?.cot_id === 'cot1')).toBe(false);
    expect(completes()[0][0].params.reason).toBe('done');
    expect(entities.get('cot1')!.status).toBe('done');
  });

  it.each(['notice', 'completion'] as const)('consumes a retained marker on an explicit provider terminal receipt from %s', async endpoint => {
    const ds = makeDs(); update(ds, 'before'); await flush();
    intercept = () => Promise.reject(new Error('offline'));
    finalizeCotMessage(ds, 'om_turn', endpoint === 'notice' ? 'failed' : 'completed'); await flush();
    expect(markers()).toEqual(['cot1.json']);
    intercept = req => {
      if ((endpoint === 'notice' && req.method === 'PUT') || req.url.includes('/complete/')) {
        return Promise.resolve({ code: 987654, msg: 'COT already in terminal state' });
      }
      return Promise.reject(new Error('notice unavailable'));
    };
    request.mockClear();
    await sweepOrphanCotMessages('app1');
    await settled(() => markers().length === 0); expect(markers()).toEqual([]); expect(sequence).toBe(1);
    expect(request.mock.calls.some(([req]) => req.method === 'PUT')).toBe(endpoint === 'notice');
  });

  it('does not confuse a transport message or generic provider failure with a terminal receipt', async () => {
    const ds = makeDs(); update(ds, 'before'); await flush();
    intercept = () => Promise.reject(new Error('COT already in terminal state'));
    await sweepOrphanCotMessages('app1'); expect(markers()).toEqual(['cot1.json']);
    intercept = () => Promise.resolve({ code: 987654, msg: 'invalid request: COT already in terminal state' });
    await sweepOrphanCotMessages('app1'); expect(markers()).toEqual(['cot1.json']);
  });

  it('uses the real success even if progress delivery had already failed', async () => {
    const ds = makeDs(); update(ds, 'before'); await flush();
    intercept = () => Promise.reject(new Error('offline'));
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn', entries: [
      { kind: 'thinking', text: 'before' }, { kind: 'thinking', text: 'more' },
    ] }); await flush(); intercept = undefined;
    finalizeCotMessage(ds, 'om_turn', 'completed'); await flush();
    expect(entities.get('cot1')!.status).toBe('done'); await settled(() => markers().length === 0); expect(markers()).toEqual([]);
  });

  it.each([{ cliId: 'claude-code' }, { backendType: 'pty' }, { sandbox: 'oncall' }, { sandbox: 'scratch' },
    { suspendedColdResume: true }, { cliSessionId: undefined }, { adoptedFrom: { tmuxTarget: 'external:0.0' } }])('retains legacy shutdown semantics for %o', async session => {
    const ds = makeDs({ session }); expect(canResumeCotMessage(ds)).toBe(false);
    update(ds, 'before'); await flush(); await settleCotMessageForShutdown(ds);
    expect(entities.get('cot1')!.status).toBe('error');
  });

  it('preserves text parentMessageId and closed reasoning span across daemon restart', async () => {
    const before = makeDs();
    handleCotThinkingUpdate(before, {
      type: 'thinking_update',
      turnId: 'om_turn',
      entries: [
        { kind: 'thinking', text: '先查一下' },
        { kind: 'text', text: '准备执行测试' },
      ],
    });
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'TEXT_MESSAGE_START') === true);
    await settleCotMessageForShutdown(before);
    expect(entities.get('cot1')!.status).toBe('open');

    // Simulate a fresh DaemonSession after daemon restart resuming the marker.
    const after = makeDs();
    handleCotThinkingUpdate(after, {
      type: 'thinking_update',
      turnId: 'om_turn',
      entries: [
        { kind: 'tool_call', id: 'tc_after', name: 'Bash', args: '{"command":"bun test"}' },
      ],
    });
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'TOOL_CALL_START') === true);
    finalizeCotMessage(after, 'om_turn', 'completed');
    await settled(() => entities.get('cot1')?.status === 'done');

    const events = entities.get('cot1')!.events;
    const textStart = events.find(e => e.type === 'TEXT_MESSAGE_START')!;
    const toolStart = events.find(e => e.type === 'TOOL_CALL_START')!;
    expect(toolStart.content.parentMessageId).toBe(textStart.content.messageId);
    // REASONING_START and REASONING_END must stay balanced across restart.
    const reasoningStarts = events.filter(e => e.type === 'REASONING_START');
    const reasoningEnds = events.filter(e => e.type === 'REASONING_END');
    expect(reasoningStarts).toHaveLength(1);
    expect(reasoningEnds).toHaveLength(1);
    expect(events.at(-1)?.type).toBe('RUN_FINISHED');
  });

  it('recovers legacy v2 markers missing reasoningOpenId and emits balanced REASONING_START/END on orphan sweep with closed reasoning span', async () => {
    const { writeFileSync } = await import('node:fs');
    const orphanDir = join(dataDir, 'cot-orphans');
    mkdirSync(orphanDir, { recursive: true });
    // 1. Legacy v2 marker (pre-change) with prologueStarted: true and no reasoningOpenId field:
    entities.set('cot_legacy', { status: 'open', events: [] });
    writeFileSync(join(orphanDir, 'cot_legacy.json'), JSON.stringify({
      version: 2,
      larkAppId: 'app1',
      cotId: 'cot_legacy',
      messageId: 'om_cot_legacy',
      sessionId: 'session1',
      chatId: 'oc_chat',
      turnId: 'om_turn',
      turnKey: 'om_turn|',
      nextNodeIndex: 2,
      resumable: true,
      nativeSessionId: 'native1',
      targetKey: JSON.stringify(['bmx-session1', '']),
      prologueStarted: true,
      lastReasoningId: 'reasoning-om_turn-1',
    }));
    const ds = makeDs();
    expect(resumeCotMessage(ds, { turnId: 'om_turn' })).toBe(true);
    finalizeCotMessage(ds, 'om_turn', 'completed');
    await settled(() => entities.get('cot_legacy')?.status === 'done');
    expect(entities.get('cot_legacy')!.events.map(e => e.type)).toEqual(['REASONING_END', 'RUN_FINISHED']);

    // 2. Orphan marker with reasoningOpenId: null (e.g. cotShowThinking: false or last entry was text):
    // sweepOrphanCotMessages must wrap interruptedNoticeEvents in REASONING_START / REASONING_END.
    entities.set('cot_closed_span', { status: 'open', events: [] });
    writeFileSync(join(orphanDir, 'cot_closed_span.json'), JSON.stringify({
      version: 2,
      larkAppId: 'app1',
      cotId: 'cot_closed_span',
      messageId: 'om_cot_closed_span',
      prologueStarted: true,
      reasoningOpenId: null,
    }));
    await sweepOrphanCotMessages('app1');
    expect(entities.get('cot_closed_span')!.status).toBe('error');
    const types = entities.get('cot_closed_span')!.events.map(e => e.type);
    expect(types[0]).toBe('REASONING_START');
    expect(types.at(-1)).toBe('REASONING_END');
    expect(types).toContain('REASONING_MESSAGE_CONTENT');
  });

  it('restores a pre-create suppressed CALL without an orphan RESULT and hands off to a real create', async () => {
    const cfg = { cotEnabled: true, cliId, replyCardNativeCot: true, cotShowThinking: false, replyCardShowTools: false };
    vi.mocked(getBot).mockReturnValue({ config: cfg } as any);
    const before = makeDs({ currentTurnId: 'om_turn' });
    const call = { kind: 'tool_call' as const, id: 'tc_pre_create', name: 'Read', args: '{"file_path":"/repo/old.ts"}' };
    const result = { kind: 'tool_result' as const, id: 'tc_pre_create', result: 'OLD_HIDDEN_RESULT' };
    expect(await prepareCotMessageBeforeReply(before, { turnId: 'om_turn' })).toBe(false);
    handleCotThinkingUpdate(before, { type: 'thinking_update', turnId: 'om_turn', entries: [call] }, 'unified');
    await settled(() => decisionFiles().length === 1);
    await settleCotMessageForShutdown(before);
    expect(decisionMarker()).toMatchObject({ decisionPending: true, sentCount: 1, toolCallStates: [['tc_pre_create', 'suppressed']] });

    cfg.replyCardShowTools = true;
    const after = makeDs({ currentTurnId: 'om_turn' });
    handleCotThinkingUpdate(after, { type: 'thinking_update', turnId: 'om_turn', entries: [result] }, 'unified');
    // A result-only fresh segment also has length 1: the restored cursor must not
    // rewind, and a suppressed result must not create or advance a visible bubble.
    await settled(() => {
      try { return decisionMarker().sentCount === 1 && decisionMarker().toolCallStates[0][1] === 'suppressed'; } catch { return false; }
    });
    expect(entities.size).toBe(0);
    expect(request.mock.calls.filter(([req]) => req.method === 'POST')).toHaveLength(0);

    const nextCall = { kind: 'tool_call' as const, id: 'tc_new_after_restart', name: 'Read', args: '{"file_path":"/repo/new.ts"}' };
    const nextResult = { kind: 'tool_result' as const, id: 'tc_new_after_restart', result: 'NEW_VISIBLE_RESULT' };
    handleCotThinkingUpdate(after, {
      type: 'thinking_update', turnId: 'om_turn', entries: [result, nextCall, nextResult],
    }, 'unified');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === 'tc_new_after_restart') === true);
    const events = entities.get('cot1')!.events;
    expect(events.some(e => e.content.toolCallId === 'tc_pre_create')).toBe(false);
    expect(events.some(e => e.type === 'TOOL_CALL_RESULT' && e.content.toolCallId === 'tc_new_after_restart')).toBe(true);
    expect(decisionFiles()).toEqual([]);
    finalizeCotMessage(after, 'om_turn', 'completed');
    await settled(() => entities.get('cot1')?.status === 'done');
  });

  it('starts a replacement worker at a fresh cursor after decision recovery', async () => {
    const cfg = { cotEnabled: true, cliId, replyCardNativeCot: true, cotShowThinking: false, replyCardShowTools: false };
    vi.mocked(getBot).mockReturnValue({ config: cfg } as any);
    const before = makeDs({ currentTurnId: 'om_turn' });
    const oldCall = { kind: 'tool_call' as const, id: 'tc_old_hidden', name: 'Read', args: '{}' };
    const oldResult = { kind: 'tool_result' as const, id: 'tc_old_hidden', result: 'old' };
    expect(await prepareCotMessageBeforeReply(before, { turnId: 'om_turn' })).toBe(false);
    handleCotThinkingUpdate(before, {
      type: 'thinking_update', turnId: 'om_turn', entries: [oldCall, oldResult],
    }, 'unified');
    await settled(() => decisionFiles().length === 1 && decisionMarker().sentCount === 2);
    await settleCotMessageForShutdown(before);

    cfg.replyCardShowTools = true;
    const after = makeDs({ currentTurnId: 'om_turn' });
    const nextCall = { kind: 'tool_call' as const, id: 'tc_fresh_segment', name: 'Read', args: '{}' };
    const nextResult = { kind: 'tool_result' as const, id: 'tc_fresh_segment', result: 'fresh' };
    // A replacement reader starts at EOF: the first new segment has length 1 and
    // must not inherit the old segment's two-entry cursor.
    handleCotThinkingUpdate(after, {
      type: 'thinking_update', turnId: 'om_turn', entries: [nextCall],
    }, 'unified');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'TOOL_CALL_END') === true);
    handleCotThinkingUpdate(after, {
      type: 'thinking_update', turnId: 'om_turn', entries: [nextCall, nextResult],
    }, 'unified');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'TOOL_CALL_RESULT') === true);
    const events = entities.get('cot1')!.events;
    expect(events.filter(e => e.content.toolCallId === 'tc_fresh_segment').map(e => e.type)).toEqual([
      'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT',
    ]);
    expect(events.some(e => e.content.toolCallId === 'tc_old_hidden')).toBe(false);
    finalizeCotMessage(after, 'om_turn', 'completed');
    await settled(() => entities.get('cot1')?.status === 'done');
  });

  it('clears a stale pre-create decision when adopting an orphan and never resumes it after terminal', async () => {
    const cfg = { cotEnabled: true, cliId, replyCardNativeCot: true, cotShowThinking: false, replyCardShowTools: false };
    vi.mocked(getBot).mockReturnValue({ config: cfg } as any);
    const before = makeDs({ currentTurnId: 'om_turn' });
    expect(await prepareCotMessageBeforeReply(before, { turnId: 'om_turn' })).toBe(false);
    handleCotThinkingUpdate(before, {
      type: 'thinking_update', turnId: 'om_turn',
      entries: [{ kind: 'tool_call', id: 'tc_coexist', name: 'Read', args: '{}' }],
    }, 'unified');
    await settled(() => decisionFiles().length === 1);
    const stalePath = join(dataDir, 'cot-orphans', decisionFiles()[0]);
    const staleBytes = readFileSync(stalePath, 'utf8');

    cfg.replyCardShowTools = true;
    handleCotThinkingUpdate(before, {
      type: 'thinking_update', turnId: 'om_turn',
      entries: [
        { kind: 'tool_call', id: 'tc_coexist', name: 'Read', args: '{}' },
        { kind: 'text', text: 'visible content creates the orphan' },
      ],
    }, 'unified');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'TEXT_MESSAGE_END') === true);
    // Crash injection: the orphan rename won, but decision unlink never ran.
    writeFileSync(stalePath, staleBytes);

    const adopted = makeDs({ currentTurnId: 'om_turn' });
    expect(resumeCotMessage(adopted, { turnId: 'om_turn' })).toBe(true);
    expect(decisionFiles()).toEqual([]);
    finalizeCotMessage(adopted, 'om_turn', 'completed');
    await settled(() => entities.get('cot1')?.status === 'done');
    const nextGeneration = makeDs({ currentTurnId: 'om_turn' });
    expect(resumeCotMessage(nextGeneration, { turnId: 'om_turn' })).toBe(false);
  });

  it('replays a restored suppressed pair exactly once on /cot show', async () => {
    const cfg = { cotEnabled: true, cliId, replyCardNativeCot: true, cotShowThinking: false, replyCardShowTools: false };
    vi.mocked(getBot).mockReturnValue({ config: cfg } as any);
    const before = makeDs({ currentTurnId: 'om_turn' });
    const call = { kind: 'tool_call' as const, id: 'tc_show_restore', name: 'Read', args: '{"file_path":"/repo/show.ts"}' };
    const result = { kind: 'tool_result' as const, id: 'tc_show_restore', result: 'RESTORED_RESULT' };
    expect(await prepareCotMessageBeforeReply(before, { turnId: 'om_turn' })).toBe(false);
    handleCotThinkingUpdate(before, { type: 'thinking_update', turnId: 'om_turn', entries: [call, result] }, 'unified');
    await settled(() => decisionFiles().length === 1);
    await settleCotMessageForShutdown(before);

    const after = makeDs({ currentTurnId: 'om_turn', cotForced: true });
    handleCotThinkingUpdate(after, { type: 'thinking_update', turnId: 'om_turn', entries: [call, result] }, 'unified');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'TOOL_CALL_RESULT') === true);
    handleCotThinkingUpdate(after, { type: 'thinking_update', turnId: 'om_turn', entries: [call, result] }, 'unified');
    await flush();
    const events = entities.get('cot1')!.events.filter(e => e.content.toolCallId === 'tc_show_restore');
    expect(events.map(e => e.type)).toEqual([
      'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT',
    ]);
    expect(decisionFiles()).toEqual([]);
    finalizeCotMessage(after, 'om_turn', 'completed');
    await settled(() => entities.get('cot1')?.status === 'done');
  });

  it.each(['write-failure', 'owner-mismatch'] as const)('disables pre-create native publishing on decision checkpoint %s', async failure => {
    const cfg = { cotEnabled: true, cliId, replyCardNativeCot: true, cotShowThinking: false, replyCardShowTools: false };
    vi.mocked(getBot).mockReturnValue({ config: cfg } as any);
    const ds = makeDs({ currentTurnId: 'om_turn' });
    expect(await prepareCotMessageBeforeReply(ds, { turnId: 'om_turn' })).toBe(false);
    const path = join(dataDir, 'cot-orphans', decisionFiles()[0]);
    if (failure === 'write-failure') {
      rmSync(path);
      mkdirSync(path);
    } else {
      const prior = JSON.parse(readFileSync(path, 'utf8'));
      writeFileSync(path, JSON.stringify({ ...prior, owner: 'another-generation' }));
    }
    handleCotThinkingUpdate(ds, {
      type: 'thinking_update', turnId: 'om_turn',
      entries: [{ kind: 'tool_call', id: 'tc_checkpoint', name: 'Read', args: '{}' }],
    }, 'unified');
    await flush();
    expect(handleCotThinkingUpdate(ds, {
      type: 'thinking_update', turnId: 'om_turn', entries: [],
    }, 'unified')).toBe(false);
    expect(entities.size).toBe(0);
    expect(request).not.toHaveBeenCalled();
  });

  it('clears a pre-create decision on an empty terminal without any remote write', async () => {
    const cfg = { cotEnabled: true, cliId, replyCardNativeCot: true, cotShowThinking: false, replyCardShowTools: false };
    vi.mocked(getBot).mockReturnValue({ config: cfg } as any);
    const ds = makeDs({ currentTurnId: 'om_turn' });
    expect(await prepareCotMessageBeforeReply(ds, { turnId: 'om_turn' })).toBe(false);
    handleCotThinkingUpdate(ds, {
      type: 'thinking_update', turnId: 'om_turn',
      entries: [{ kind: 'tool_call', id: 'tc_empty', name: 'Read', args: '{}' }],
    }, 'unified');
    await settled(() => decisionFiles().length === 1);
    finalizeCotMessage(ds, 'om_turn', 'completed');
    await settled(() => decisionFiles().length === 0);
    expect(entities.size).toBe(0);
    expect(request).not.toHaveBeenCalled();
  });

  it('settles a started unified tool call across restart after the switch closes', async () => {    const cfg = { cotEnabled: true, cliId, replyCardNativeCot: true, cotShowThinking: false, replyCardShowTools: true };
    vi.mocked(getBot).mockReturnValue({ config: cfg } as any);
    const before = makeDs({ currentTurnId: 'om_turn' });
    handleCotThinkingUpdate(before, {
      type: 'thinking_update', turnId: 'om_turn',
      entries: [
        { kind: 'text', text: '第一步' },
        { kind: 'tool_call', id: 'tc_started', name: 'Read', args: '{"file_path":"/repo/app.ts"}' },
      ],
    }, 'unified');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'TOOL_CALL_END') === true);
    await settleCotMessageForShutdown(before);
    expect(marker().toolCallStates).toEqual([['tc_started', 'started']]);

    cfg.replyCardShowTools = false;
    const after = makeDs({ currentTurnId: 'om_turn' });
    handleCotThinkingUpdate(after, {
      type: 'thinking_update', turnId: 'om_turn',
      entries: [{ kind: 'tool_result', id: 'tc_started', result: 'done' }],
    }, 'unified');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'TOOL_CALL_RESULT') === true);
    expect(marker().toolCallStates).toEqual([['tc_started', 'completed']]);
    const result = entities.get('cot1')!.events.find(e => e.type === 'TOOL_CALL_RESULT')!;
    expect(result.content.status).toBe('done');
    expect(JSON.parse(result.content.content).type).toBe('text');
    finalizeCotMessage(after, 'om_turn', 'completed');
    await settled(() => entities.get('cot1')?.status === 'done');
  });

  it('keeps a suppressed unified tool result suppressed across restart after the switch reopens', async () => {
    const cfg = { cotEnabled: true, cliId, replyCardNativeCot: true, cotShowThinking: false, replyCardShowTools: false };
    vi.mocked(getBot).mockReturnValue({ config: cfg } as any);
    const before = makeDs({ currentTurnId: 'om_turn' });
    handleCotThinkingUpdate(before, {
      type: 'thinking_update', turnId: 'om_turn',
      entries: [
        { kind: 'text', text: '只显示旁白' },
        { kind: 'tool_call', id: 'tc_hidden', name: 'Read', args: '{"file_path":"/repo/app.ts"}' },
      ],
    }, 'unified');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'TEXT_MESSAGE_END') === true);
    await settleCotMessageForShutdown(before);
    expect(marker().toolCallStates).toEqual([['tc_hidden', 'suppressed']]);

    cfg.replyCardShowTools = true;
    const after = makeDs({ currentTurnId: 'om_turn' });
    handleCotThinkingUpdate(after, {
      type: 'thinking_update', turnId: 'om_turn',
      entries: [{ kind: 'tool_result', id: 'tc_hidden', result: 'must not be orphaned' }],
    }, 'unified');
    // The all-hidden batch still checkpoints the consumed decision, retained so
    // an explicit /cot show can replay the complete pair later.
    await settled(() => {
      try { return marker().toolCallStates?.length === 1 && marker().toolCallStates[0][1] === 'suppressed'; } catch { return false; }
    });
    expect(entities.get('cot1')!.events.some(e => e.type === 'TOOL_CALL_RESULT')).toBe(false);
    finalizeCotMessage(after, 'om_turn', 'completed');
    await settled(() => entities.get('cot1')?.status === 'done');
  });

  it('persists lastEventTimestamp and toolParentIds across daemon restart and cleans up consumed tool mappings', async () => {
    vi.setSystemTime(1_700_000_000_000);
    const before = makeDs();
    handleCotThinkingUpdate(before, {
      type: 'thinking_update',
      turnId: 'om_turn',
      entries: [
        { kind: 'text', text: '第一步' },
        { kind: 'tool_call', id: 'tc_1', name: 'Read', args: '{"file_path":"/repo/app.ts"}' },
      ],
    });
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'TOOL_CALL_END') === true);
    await settleCotMessageForShutdown(before);

    const firstTextId = entities.get('cot1')!.events.find(e => e.type === 'TEXT_MESSAGE_START')!.content.messageId;
    const savedBeforeRestart = marker();
    expect(savedBeforeRestart.lastEventTimestamp).toBeGreaterThanOrEqual(1_700_000_000_000);
    expect(savedBeforeRestart.toolParentIds).toEqual([['tc_1', firstTextId]]);
    expect(savedBeforeRestart.resultLanguages).toEqual([['tc_1', 'typescript']]);

    // Simulate clock skew backward across restart; timestamps must still stay strictly monotonic.
    vi.setSystemTime(1_699_999_990_000);
    const after = makeDs();
    handleCotThinkingUpdate(after, {
      type: 'thinking_update',
      turnId: 'om_turn',
      entries: [
        { kind: 'text', text: '第二步' },
        { kind: 'tool_result', id: 'tc_1', result: 'export const ok = true;' },
      ],
    });
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'TOOL_CALL_RESULT') === true);

    // Consumed tool metadata must be pruned from the persisted marker to avoid unbounded growth.
    const savedAfterResult = marker();
    expect(savedAfterResult.toolParentIds).toEqual([]);
    expect(savedAfterResult.resultLanguages).toEqual([]);

    finalizeCotMessage(after, 'om_turn', 'completed');
    await settled(() => entities.get('cot1')?.status === 'done');

    const events = entities.get('cot1')!.events;
    const textStarts = events.filter(e => e.type === 'TEXT_MESSAGE_START');
    expect(textStarts).toHaveLength(2);
    expect(textStarts[1].content.messageId).not.toBe(firstTextId);

    const toolEvents = events.filter(e => e.type.startsWith('TOOL_CALL_') && e.content.toolCallId === 'tc_1');
    expect(toolEvents.map(e => e.type)).toEqual([
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
      'TOOL_CALL_RESULT',
    ]);
    for (const event of toolEvents) {
      expect(event.content.parentMessageId).toBe(firstTextId);
    }
    const resultEvent = toolEvents.find(e => e.type === 'TOOL_CALL_RESULT')!;
    expect(resultEvent.content.status).toBe('done');
    expect(JSON.parse(resultEvent.content.content)).toEqual({
      type: 'code',
      language: 'typescript',
      code: 'export const ok = true;',
    });
    for (let i = 1; i < events.length; i++) {
      expect(events[i].timestamp).toBeGreaterThan(events[i - 1].timestamp);
    }
  });

  it('keeps orphan sweep interrupted notice timestamps strictly greater than pre-crash lastEventTimestamp', async () => {
    vi.setSystemTime(1_700_000_000_000);
    const ds = makeDs();
    handleCotThinkingUpdate(ds, {
      type: 'thinking_update',
      turnId: 'om_turn',
      entries: [{ kind: 'text', text: '正在执行长任务' }],
    });
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'TEXT_MESSAGE_END') === true);
    const preCrashCount = entities.get('cot1')!.events.length;
    const lastBeforeCrash = entities.get('cot1')!.events.at(-1)!.timestamp;

    // Simulate crash + immediate restart with clock skew backward.
    vi.setSystemTime(1_699_999_995_000);
    await sweepOrphanCotMessages('app1');
    expect(entities.get('cot1')!.status).toBe('error');

    const allEvents = entities.get('cot1')!.events;
    expect(allEvents.length).toBeGreaterThan(preCrashCount);
    expect(allEvents[preCrashCount].timestamp).toBeGreaterThan(lastBeforeCrash);
    for (let i = 1; i < allEvents.length; i++) {
      expect(allEvents[i].timestamp).toBeGreaterThan(allEvents[i - 1].timestamp);
    }
  });

  it('recovers legacy v2 markers without per-call state when the unified tool switch is off', async () => {
    const { writeFileSync } = await import('node:fs');
    const orphanDir = join(dataDir, 'cot-orphans');
    mkdirSync(orphanDir, { recursive: true });
    vi.setSystemTime(1_700_000_010_000);

    entities.set('cot_legacy_fields', { status: 'open', events: [] });
    writeFileSync(join(orphanDir, 'cot_legacy_fields.json'), JSON.stringify({
      version: 2,
      larkAppId: 'app1',
      cotId: 'cot_legacy_fields',
      messageId: 'om_cot_legacy_fields',
      sessionId: 'session1',
      chatId: 'oc_chat',
      turnId: 'om_turn',
      turnKey: 'om_turn|',
      nextNodeIndex: 2,
      resumable: true,
      nativeSessionId: 'native1',
      targetKey: JSON.stringify(['bmx-session1', '']),
      prologueStarted: true,
      lastParentId: 'text-om_turn-1',
      reasoningOpenId: null,
    }));

    // This marker predates toolCallStates. Its possibly visible tools must still
    // settle even if the upgraded unified turn currently has the switch off.
    vi.mocked(getBot).mockReturnValue({ config: {
      cotEnabled: true, cliId, replyCardNativeCot: true, replyCardShowTools: false,
    } } as any);
    const ds = makeDs({ currentTurnId: 'om_turn' });
    expect(resumeCotMessage(ds, { turnId: 'om_turn' })).toBe(true);
    handleCotThinkingUpdate(ds, {
      type: 'thinking_update',
      turnId: 'om_turn',
      entries: [{ kind: 'tool_result', id: 'tc_legacy', result: 'ok' }],
    }, 'unified');
    await settled(() => entities.get('cot_legacy_fields')?.events.some(e => e.type === 'TOOL_CALL_RESULT') === true);
    finalizeCotMessage(ds, 'om_turn', 'completed');
    await settled(() => entities.get('cot_legacy_fields')?.status === 'done');

    const events = entities.get('cot_legacy_fields')!.events;
    const resultEvent = events.find(e => e.type === 'TOOL_CALL_RESULT')!;
    expect(resultEvent.content.status).toBe('done');
    expect('parentMessageId' in resultEvent.content).toBe(false);
    for (let i = 1; i < events.length; i++) {
      expect(events[i].timestamp).toBeGreaterThan(events[i - 1].timestamp);
    }
  });

  it('settles a legacy unknown CALL+RESULT without duplicating START or leaking its body', async () => {
    const orphanDir = join(dataDir, 'cot-orphans');
    mkdirSync(orphanDir, { recursive: true });
    entities.set('cot_legacy_pair', { status: 'open', events: [] });
    writeFileSync(join(orphanDir, 'cot_legacy_pair.json'), JSON.stringify({
      version: 2, larkAppId: 'app1', cotId: 'cot_legacy_pair', messageId: 'om_cot_legacy_pair',
      sessionId: 'session1', chatId: 'oc_chat', turnId: 'om_turn', turnKey: 'om_turn|',
      nextNodeIndex: 2, resumable: true, nativeSessionId: 'native1',
      targetKey: JSON.stringify(['bmx-session1', '']), prologueStarted: true, reasoningOpenId: null,
    }));
    vi.mocked(getBot).mockReturnValue({ config: {
      cotEnabled: true, cliId, replyCardNativeCot: true, cotShowThinking: false, replyCardShowTools: false,
    } } as any);
    const ds = makeDs({ currentTurnId: 'om_turn' });
    expect(resumeCotMessage(ds, { turnId: 'om_turn' })).toBe(true);
    const call = { kind: 'tool_call' as const, id: 'tc_legacy_pair', name: 'Read', args: '{"file_path":"/repo/old.ts"}' };
    handleCotThinkingUpdate(ds, {
      type: 'thinking_update', turnId: 'om_turn',
      entries: [call, { kind: 'tool_result', id: 'tc_legacy_pair', result: 'LEGACY_RESULT_BODY' }],
    }, 'unified');
    await settled(() => entities.get('cot_legacy_pair')?.events.some(e => e.type === 'TOOL_CALL_RESULT') === true);
    const events = entities.get('cot_legacy_pair')!.events;
    expect(events.some(e => e.type === 'TOOL_CALL_START')).toBe(false);
    const result = events.find(e => e.type === 'TOOL_CALL_RESULT')!;
    expect(JSON.parse(result.content.content).type).toBe('text');
    expect(JSON.stringify(result)).not.toContain('LEGACY_RESULT_BODY');
    finalizeCotMessage(ds, 'om_turn', 'completed');
    await settled(() => entities.get('cot_legacy_pair')?.status === 'done');
  });

  it('does not leak result bodies for new calls recovered from an old marker after the switch closes', async () => {
    const orphanDir = join(dataDir, 'cot-orphans');
    mkdirSync(orphanDir, { recursive: true });
    entities.set('cot_legacy_new', { status: 'open', events: [] });
    writeFileSync(join(orphanDir, 'cot_legacy_new.json'), JSON.stringify({
      version: 2, larkAppId: 'app1', cotId: 'cot_legacy_new', messageId: 'om_cot_legacy_new',
      sessionId: 'session1', chatId: 'oc_chat', turnId: 'om_turn', turnKey: 'om_turn|',
      nextNodeIndex: 1, resumable: true, nativeSessionId: 'native1',
      targetKey: JSON.stringify(['bmx-session1', '']), prologueStarted: true, reasoningOpenId: null,
    }));
    const cfg = { cotEnabled: true, cliId, replyCardNativeCot: true, cotShowThinking: false, replyCardShowTools: true };
    vi.mocked(getBot).mockReturnValue({ config: cfg } as any);
    const ds = makeDs({ currentTurnId: 'om_turn' });
    expect(resumeCotMessage(ds, { turnId: 'om_turn' })).toBe(true);
    const call = { kind: 'tool_call' as const, id: 'tc_new', name: 'Read', args: '{"file_path":"/repo/new.ts"}' };
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn', entries: [call] }, 'unified');
    await settled(() => entities.get('cot_legacy_new')?.events.some(e => e.type === 'TOOL_CALL_END') === true);

    cfg.replyCardShowTools = false;
    handleCotThinkingUpdate(ds, {
      type: 'thinking_update', turnId: 'om_turn',
      entries: [call, { kind: 'tool_result', id: 'tc_new', result: 'NEW_SECRET_AFTER_SWITCH_CLOSE' }],
    }, 'unified');
    await settled(() => entities.get('cot_legacy_new')?.events.some(e => e.type === 'TOOL_CALL_RESULT') === true);
    const result = entities.get('cot_legacy_new')!.events.find(e => e.type === 'TOOL_CALL_RESULT')!;
    expect(result.content.status).toBe('done');
    expect(JSON.parse(result.content.content).type).toBe('text');
    expect(JSON.stringify(result)).not.toContain('NEW_SECRET_AFTER_SWITCH_CLOSE');
    finalizeCotMessage(ds, 'om_turn', 'completed');
    await settled(() => entities.get('cot_legacy_new')?.status === 'done');
  });

  it('persists codemode script across daemon restart and prunes it after tool_result', async () => {
    vi.setSystemTime(1_700_000_020_000);
    const script = 'const res = await check();\nreturn res;';
    const before = makeDs();
    handleCotThinkingUpdate(before, {
      type: 'thinking_update',
      turnId: 'om_turn',
      entries: [
        { kind: 'text', text: '准备执行 codemode' },
        { kind: 'tool_call', id: 'cm_r1', name: 'codemode', args: JSON.stringify({ code: script }) },
      ],
    });
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'TOOL_CALL_END') === true);
    await settleCotMessageForShutdown(before);

    expect(marker().toolCallScripts).toEqual([['cm_r1', script]]);

    const after = makeDs();
    handleCotThinkingUpdate(after, {
      type: 'thinking_update',
      turnId: 'om_turn',
      entries: [{ kind: 'tool_result', id: 'cm_r1', result: '{"ok":true}' }],
    });
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'TOOL_CALL_RESULT') === true);
    expect(marker().toolCallScripts).toEqual([]);

    const resultEvent = entities.get('cot1')!.events.find(e => e.type === 'TOOL_CALL_RESULT')!;
    expect(JSON.parse(resultEvent.content.content)).toEqual([
      { type: 'code', language: 'javascript', code: script },
      { type: 'code', code: '{"ok":true}' },
    ]);
  });

  it('keeps reasoningOpenId intact when shutdown notice fails and avoids duplicate notices when complete fails after notice succeeds', async () => {
    vi.setSystemTime(1_700_000_030_000);
    // Use non-recoverable claude-code session so settleCotMessageForShutdown sends an interrupted notice.
    const ds1 = makeDs({ session: { cliId: 'claude-code' } });
    update(ds1, 'thinking before failed shutdown');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'REASONING_MESSAGE_END') === true);

    // Sub-case A: both notice PUT and complete POST fail → marker keeps reasoningOpenId open so sweep closes cleanly.
    intercept = () => Promise.reject(new Error('offline'));
    await settleCotMessageForShutdown(ds1);
    expect(marker().reasoningOpenId).toBeTruthy();
    expect(marker().noticeSent).toBeUndefined();

    intercept = undefined;
    await sweepOrphanCotMessages('app1');
    expect(entities.get('cot1')!.status).toBe('error');
    const evs1 = entities.get('cot1')!.events;
    expect(evs1.filter(e => e.type === 'REASONING_START')).toHaveLength(1);
    expect(evs1.filter(e => e.type === 'REASONING_END')).toHaveLength(1);
    for (let i = 1; i < evs1.length; i++) {
      expect(evs1[i].timestamp).toBeGreaterThan(evs1[i - 1].timestamp);
    }

    // Sub-case B: orphan sweep notice PUT succeeds, complete POST fails → retry sweep skips duplicate notice.
    const ds2 = makeDs({ session: { cliId: 'claude-code' } });
    update(ds2, 'thinking before crash');
    await settled(() => entities.get('cot2')?.events.some(e => e.type === 'REASONING_MESSAGE_END') === true);
    intercept = req => req.url.includes('/complete/') ? Promise.reject(new Error('503')) : undefined;
    await sweepOrphanCotMessages('app1');
    expect(entities.get('cot2')!.status).toBe('open');

    // Clock jumps backward before retry sweep.
    vi.setSystemTime(1_699_999_990_000);
    intercept = undefined;
    await sweepOrphanCotMessages('app1');
    expect(entities.get('cot2')!.status).toBe('error');
    const evs2 = entities.get('cot2')!.events;
    expect(evs2.filter(e => e.type === 'REASONING_START')).toHaveLength(1);
    expect(evs2.filter(e => e.type === 'REASONING_END')).toHaveLength(1);
    expect(evs2.filter(e => e.type === 'REASONING_MESSAGE_START')).toHaveLength(2); // 1 real thinking + 1 interrupted notice (never duplicated)
    for (let i = 1; i < evs2.length; i++) {
      expect(evs2[i].timestamp).toBeGreaterThan(evs2[i - 1].timestamp);
    }
  });
});

describe('legacy explicit error completion', () => {
  it.each(['shutdown', 'disconnect'] as const)('retains a rejected %s close until a sweep confirms it', async cause => {
    const ds = makeDs({ session: { cliId: 'claude-code' } });
    update(ds, 'before interruption');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'REASONING_MESSAGE_END') === true);

    intercept = req => req.url.includes('/complete/')
      ? Promise.resolve({ code: 123, msg: 'completion rejected' }) : undefined;
    if (cause === 'shutdown') await settleCotMessageForShutdown(ds);
    else abortCotMessage(ds);
    await settled(() => completes().length > 0);
    await flush();

    expect(completes()).toHaveLength(1);
    expect(entities.get('cot1')!.status).toBe('open');
    expect(markers()).toEqual(['cot1.json']);
    expect(marker()).toMatchObject({ finishStatus: 'interrupted', resumable: false, noticeSent: true });
    const sent = entities.get('cot1')!.events.slice();

    await sweepOrphanCotMessages('app1');
    expect(markers()).toEqual(['cot1.json']);
    intercept = undefined;
    await sweepOrphanCotMessages('app1');
    await sweepOrphanCotMessages('app1');
    expect(entities.get('cot1')!.status).toBe('error');
    expect(entities.get('cot1')!.events).toEqual(sent);
    expect(completes().map(([req]) => req.params)).toEqual(
      Array(3).fill({ message_id: 'om_cot1', reason: 'error' }),
    );
    expect(markers()).toEqual([]);
  });

  it.each([230011, 230110])('stops retrying if the target disappears after rejection (%s)', async code => {
    const ds = makeDs({ session: { cliId: 'claude-code' } });
    update(ds, 'before shutdown');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'REASONING_MESSAGE_END') === true);
    intercept = req => req.url.includes('/complete/') ? Promise.resolve({ code: 123 }) : undefined;
    await settleCotMessageForShutdown(ds);
    expect(markers()).toEqual(['cot1.json']);

    intercept = req => req.url.includes('/complete/') ? Promise.resolve({ code }) : undefined;
    await sweepOrphanCotMessages('app1');
    await sweepOrphanCotMessages('app1');
    expect(markers()).toEqual([]);
    expect(completes()).toHaveLength(2);
  });

  it('keeps a recovery-bound interruption retryable on withdrawal', async () => {
    const ds = makeDs({ session: { cliId: 'codex' } });
    update(ds, 'before interruption');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'REASONING_MESSAGE_END') === true);
    intercept = req => req.url.includes('/complete/') ? Promise.resolve({ code: 230011 }) : undefined;
    finalizeCotMessage(ds, 'om_turn', 'failed');
    await settled(() => completes().length > 0);
    await flush();
    expect(marker()).toMatchObject({ finishStatus: 'interrupted', nativeSessionId: 'native1' });
    await sweepOrphanCotMessages('app1');
    expect(markers()).toEqual(['cot1.json']);
    intercept = undefined;
    await sweepOrphanCotMessages('app1');
    expect(markers()).toEqual([]);
  });

  it.each([
    { code: 123, msg: 'COT already in terminal state' },
    { code: 230011, msg: 'withdrawn' },
    { code: 230110, msg: 'deleted' },
  ])('does not retry a closed or removed legacy bubble (%s)', async receipt => {
    const ds = makeDs({ session: { cliId: 'claude-code' } });
    update(ds, 'before shutdown');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'REASONING_MESSAGE_END') === true);
    intercept = req => req.url.includes('/complete/') ? Promise.resolve(receipt) : undefined;
    await settleCotMessageForShutdown(ds);
    expect(markers()).toEqual([]);
    await sweepOrphanCotMessages('app1');
    expect(completes()).toHaveLength(1);
  });
});

describe('PR #5499 review fixes: notice delivery confirmation and resume flag', () => {
  it('does not mark the interrupted notice sent when legacy mode accepts a non-zero code, then sweep retries once', async () => {
    vi.setSystemTime(1_700_000_040_000);
    const ds = makeDs({ session: { cliId: 'claude-code' } });
    update(ds, 'before rejected notice');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'REASONING_MESSAGE_END') === true);

    // Legacy (non-stop-policy, non-recovery) mode tolerates a non-zero business
    // code in assertCotResponse; the notice must still count as undelivered.
    intercept = (req: any) => {
      if (req.method === 'PUT') return Promise.resolve({ code: 230099, msg: 'business rejected' });
      if (req.method === 'POST' && req.url.includes('/complete/')) return Promise.reject(new Error('503'));
      return undefined; // fall through to deliver() for the create POST
    };
    await settleCotMessageForShutdown(ds);
    const retained = marker();
    expect(retained.noticeSent).toBeUndefined();
    expect(retained.reasoningOpenId).toBeTruthy();

    // Healthy retry sweep delivers exactly one interrupted notice.
    intercept = undefined;
    await sweepOrphanCotMessages('app1');
    expect(entities.get('cot1')!.status).toBe('error');
    const evs = entities.get('cot1')!.events;
    expect(evs.filter(e => e.type === 'REASONING_MESSAGE_START')).toHaveLength(2); // real thinking + one notice
    expect(evs.filter(e => e.type === 'REASONING_END')).toHaveLength(1);
  });

  it('restores noticeSent on resume so re-recording the marker does not strip it', () => {
    const dir = join(dataDir, 'cot-orphans');
    mkdirSync(dir, { recursive: true });
    // Default tmux target key for makeDs()'s sessionId ('session1').
    const targetKey = JSON.stringify(['bmx-session1', '']);
    writeFileSync(join(dir, 'cot1.json'), JSON.stringify({
      version: 2, larkAppId: 'app1', cotId: 'cot1', messageId: 'om_cot1',
      sessionId: 'session1', chatId: 'oc_chat', turnId: 'om_turn', turnKey: 'om_turn|',
      resumable: true, nativeSessionId: 'native1', targetKey, nextNodeIndex: 1,
      reasoningOpenId: null, noticeSent: true, lastEventTimestamp: 1_700_000_000_000,
    }), { mode: 0o600 });

    const ds = makeDs();
    expect(resumeCotMessage(ds, { turnId: 'om_turn' })).toBe(true);
    expect(marker().noticeSent).toBe(true);
  });

  it('worker-disconnect path does not record noticeSent when the legacy PUT rejects, and sweep retries', async () => {
    vi.setSystemTime(1_700_000_050_000);
    const ds = makeDs({ session: { cliId: 'claude-code' } });
    update(ds, 'before worker loss');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'REASONING_MESSAGE_END') === true);

    intercept = (req: any) => {
      if (req.method === 'PUT') return Promise.resolve({ code: 230099, msg: 'business rejected' });
      if (req.method === 'POST' && req.url.includes('/complete/')) return Promise.reject(new Error('503'));
      return undefined;
    };
    abortCotMessage(ds);
    await flush();
    await flush();
    const retained = marker();
    expect(retained.noticeSent).toBeUndefined();
    expect(retained.reasoningOpenId).toBeTruthy();

    intercept = undefined;
    await sweepOrphanCotMessages('app1');
    expect(entities.get('cot1')!.status).toBe('error');
    const evs = entities.get('cot1')!.events;
    expect(evs.filter(e => e.type === 'REASONING_MESSAGE_START')).toHaveLength(2); // real thinking + one notice
  });

  it('advances and persists the sweep clock before the PUT so an ACK-lost retry never reuses timestamps', async () => {
    vi.setSystemTime(1_700_000_060_000);
    const dir = join(dataDir, 'cot-orphans');
    mkdirSync(dir, { recursive: true });
    const base = 1_700_000_000_000;
    writeFileSync(join(dir, 'cot1.json'), JSON.stringify({
      version: 2, larkAppId: 'app1', cotId: 'cot1', messageId: 'om_cot1',
      sessionId: 'session1', chatId: 'oc_chat', turnId: 'om_turn', turnKey: 'om_turn|',
      reasoningOpenId: 'r-open', lastReasoningId: 'r-open', lastParentId: 'r-open',
      nextNodeIndex: 1, lastEventTimestamp: base,
    }), { mode: 0o600 });

    // First sweep: notice PUT reaches the wire but the ACK is lost; complete fails.
    let firstPutEvents: any[] = [];
    intercept = (req: any) => {
      if (req.method === 'PUT') {
        firstPutEvents = req.data.events.map((e: any) => e.timestamp);
        return Promise.reject(new Error('ACK lost'));
      }
      if (req.method === 'POST' && req.url.includes('/complete/')) return Promise.reject(new Error('503'));
      return undefined;
    };
    await sweepOrphanCotMessages('app1');
    const afterFirst = JSON.parse(readFileSync(join(dir, 'cot1.json'), 'utf8'));
    expect(afterFirst.lastEventTimestamp).toBeGreaterThan(base);
    expect(afterFirst.noticeSent).toBeUndefined();
    expect(firstPutEvents.length).toBeGreaterThan(0);

    // Second healthy sweep: its timestamps must be strictly after the first attempt.
    intercept = undefined;
    request.mockClear();
    await sweepOrphanCotMessages('app1');
    const secondTs = request.mock.calls
      .filter(([r]: any) => r.method === 'PUT')
      .flatMap(([r]: any) => r.data.events.map((e: any) => e.timestamp));
    expect(secondTs.length).toBeGreaterThan(0);
    expect(Math.min(...secondTs)).toBeGreaterThan(Math.max(...firstPutEvents));
  });

  it('invalidates a recovered noticeSent flag once new work arrives after resume', async () => {
    const dir = join(dataDir, 'cot-orphans');
    mkdirSync(dir, { recursive: true });
    const targetKey = JSON.stringify(['bmx-session1', '']);
    writeFileSync(join(dir, 'cot1.json'), JSON.stringify({
      version: 2, larkAppId: 'app1', cotId: 'cot1', messageId: 'om_cot1',
      sessionId: 'session1', chatId: 'oc_chat', turnId: 'om_turn', turnKey: 'om_turn|',
      resumable: true, nativeSessionId: 'native1', targetKey, nextNodeIndex: 2,
      reasoningOpenId: 'reasoning-om_turn-2', noticeSent: true, lastEventTimestamp: 1_700_000_000_000,
    }), { mode: 0o600 });

    const ds = makeDs();
    // The first real update after resume is a new generation of work.
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn', entries: [{ kind: 'text', text: 'new work' }] });
    await flush();
    expect(marker().noticeSent).toBeUndefined();
  });

  it('does not send the orphan notice when the pre-PUT clock checkpoint cannot be written', async () => {
    const dir = join(dataDir, 'cot-orphans');
    mkdirSync(dir, { recursive: true });
    const markerPath = join(dir, 'cot1.json');
    writeFileSync(markerPath, JSON.stringify({
      version: 2, larkAppId: 'app1', cotId: 'cot1', messageId: 'om_cot1',
      sessionId: 'session1', chatId: 'oc_chat', turnId: 'om_turn', turnKey: 'om_turn|',
      reasoningOpenId: 'r-open', lastEventTimestamp: 1_700_000_000_000,
    }), { mode: 0o600 });
    // Block the mandatory `.pretmp` checkpoint with a directory.
    const pretmp = `${markerPath}.${process.pid}.pretmp`;
    mkdirSync(pretmp);
    try {
      await sweepOrphanCotMessages('app1');
      const putCalls = request.mock.calls.filter(([r]: any) => r.method === 'PUT');
      expect(putCalls).toHaveLength(0);
    } finally {
      rmSync(pretmp, { recursive: true, force: true });
    }
  });

  it('checkpoints the advanced terminal clock before the terminal PUT so recovery cannot reuse it', async () => {
    vi.setSystemTime(1_700_000_070_000);
    const ds = makeDs({ session: { cliId: 'claude-code' } });
    update(ds, 'terminal clock');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'REASONING_MESSAGE_END') === true);

    let checkpointDuringTerminalPut: number | undefined;
    let terminalTs: number | undefined;
    intercept = (req: any) => {
      if (req.method === 'PUT' && req.data.events?.some((e: any) => e.event_type === 'REASONING_END')) {
        terminalTs = Math.max(...req.data.events.map((e: any) => e.timestamp));
        try { checkpointDuringTerminalPut = JSON.parse(readFileSync(join(dataDir, 'cot-orphans', 'cot1.json'), 'utf8')).lastEventTimestamp; } catch { /* marker may be gone */ }
      }
      return undefined; // deliver
    };
    finalizeCotMessage(ds, 'om_turn', 'completed');
    await settled(() => entities.get('cot1')?.status === 'done');
    expect(terminalTs).toBeDefined();
    // The marker observed inside the terminal PUT already carries the advanced
    // terminal clock (>= the last terminal event), not the pre-terminal value.
    expect(checkpointDuringTerminalPut).toBeGreaterThanOrEqual(terminalTs!);
  });

  it('keeps recovered noticeSent when an empty unified resume update arrives', async () => {
    const dir = join(dataDir, 'cot-orphans');
    mkdirSync(dir, { recursive: true });
    // The recovered bubble already exists remotely; seed the harness entity so
    // the resumed pump's prologue/batch PUTs are accepted instead of disabling.
    entities.set('cot1', { status: 'open', events: [] });
    const targetKey = JSON.stringify(['bmx-session1', '']);
    writeFileSync(join(dir, 'cot1.json'), JSON.stringify({
      version: 2, larkAppId: 'app1', cotId: 'cot1', messageId: 'om_cot1',
      sessionId: 'session1', chatId: 'oc_chat', turnId: 'om_turn', turnKey: 'om_turn|',
      resumable: true, nativeSessionId: 'native1', targetKey, nextNodeIndex: 2,
      prologueStarted: true, reasoningOpenId: 'reasoning-om_turn-2', noticeSent: true, lastEventTimestamp: 1_700_000_000_000,
    }), { mode: 0o600 });

    const ds = makeDs();
    // Unified prepareCotMessageBeforeReply() resumes via an empty barrier update.
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn', entries: [] });
    await flush();
    expect(marker().noticeSent).toBe(true);

    // A real update with new entries does invalidate the generation.
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn', entries: [{ kind: 'text', text: 'new work' }] });
    await flush();
    expect(marker().noticeSent).toBeUndefined();
  });

  it('blocks the terminal PUT when the advanced-clock checkpoint cannot be written', async () => {
    vi.setSystemTime(1_700_000_080_000);
    const ds = makeDs({ session: { cliId: 'claude-code' } });
    update(ds, 'terminal checkpoint failure');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'REASONING_MESSAGE_END') === true);

    // Block recordCotOrphanMarker's tmp file with a directory.
    const tmpPath = join(dataDir, 'cot-orphans', `cot1.json.${process.pid}.tmp`);
    mkdirSync(tmpPath);
    const reasoningEndPutsBefore = request.mock.calls
      .filter(([r]: any) => r.method === 'PUT' && r.data.events?.some((e: any) => e.event_type === 'REASONING_END')).length;
    try {
      finalizeCotMessage(ds, 'om_turn', 'completed');
      await flush();
      await flush();
      const reasoningEndPutsAfter = request.mock.calls
        .filter(([r]: any) => r.method === 'PUT' && r.data.events?.some((e: any) => e.event_type === 'REASONING_END')).length;
      expect(reasoningEndPutsAfter - reasoningEndPutsBefore).toBe(0);
      // The terminal batch was not completed/cleared: the marker survives with
      // its open span for the bounded retry.
      const m = marker();
      expect(m.reasoningOpenId).toBeTruthy();
    } finally {
      rmSync(tmpPath, { recursive: true, force: true });
    }
  });

  it('blocks the shutdown notice PUT when the advanced-clock checkpoint cannot be written', async () => {
    vi.setSystemTime(1_700_000_090_000);
    const ds = makeDs({ session: { cliId: 'claude-code' } });
    update(ds, 'shutdown prewrite');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'REASONING_MESSAGE_END') === true);

    const tmpPath = join(dataDir, 'cot-orphans', `cot1.json.${process.pid}.tmp`);
    mkdirSync(tmpPath);
    const endPutsBefore = request.mock.calls
      .filter(([r]: any) => r.method === 'PUT' && r.data.events?.some((e: any) => e.event_type === 'REASONING_END')).length;
    try {
      await settleCotMessageForShutdown(ds);
      const endPutsAfter = request.mock.calls
        .filter(([r]: any) => r.method === 'PUT' && r.data.events?.some((e: any) => e.event_type === 'REASONING_END')).length;
      expect(endPutsAfter - endPutsBefore).toBe(0);
    } finally {
      rmSync(tmpPath, { recursive: true, force: true });
    }
  });

  it('blocks the worker-disconnect notice PUT when the advanced-clock checkpoint cannot be written', async () => {
    vi.setSystemTime(1_700_000_095_000);
    const ds = makeDs({ session: { cliId: 'claude-code' } });
    update(ds, 'worker prewrite');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'REASONING_MESSAGE_END') === true);

    const tmpPath = join(dataDir, 'cot-orphans', `cot1.json.${process.pid}.tmp`);
    mkdirSync(tmpPath);
    const endPutsBefore = request.mock.calls
      .filter(([r]: any) => r.method === 'PUT' && r.data.events?.some((e: any) => e.event_type === 'REASONING_END')).length;
    try {
      abortCotMessage(ds);
      await flush();
      await flush();
      const endPutsAfter = request.mock.calls
        .filter(([r]: any) => r.method === 'PUT' && r.data.events?.some((e: any) => e.event_type === 'REASONING_END')).length;
      expect(endPutsAfter - endPutsBefore).toBe(0);
    } finally {
      rmSync(tmpPath, { recursive: true, force: true });
    }
  });

  it('does not synchronously re-enter the pump when recovery identity changes at terminal', async () => {
    vi.setSystemTime(1_700_000_100_000);
    const ds = makeDs(); // resumable codex/antigravity binding
    update(ds, 'identity reentry');
    await settled(() => entities.get('cot1')?.events.some(e => e.type === 'REASONING_MESSAGE_END') === true);
    // Change the owner identity after the state was created so recovery checks fail.
    ds.chatId = 'oc_identity_changed';
    expect(() => finalizeCotMessage(ds, 'om_turn', 'completed')).not.toThrow();
    await flush();
    await flush();
    // The mismatch must not leave a retry timer armed or throw; a fresh sweep
    // for the new identity simply ignores the stale marker.
    expect(markers().some(f => f.startsWith('cot1'))).toBe(true);
  });

  it('clears the create-pending orphan marker on explicit Feishu business rejection', async () => {
    intercept = req => {
      if (req.method !== 'POST') return;
      return Promise.resolve({ code: 10011, msg: 'request rejected' });
    };
    const ds = makeDs();
    update(ds, 'rejected create');
    await flush();
    await flush();
    expect(markers()).toEqual([]);
  });
});
