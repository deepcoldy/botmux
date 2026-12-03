import { describe, expect, it, vi } from 'vitest';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';
import { loadWorkerPoolClosure } from './helpers/worker-pool-function-harness.js';
import {
  applyCliAutoTitleToSession,
  createCliAutoTitlePoller,
  currentCliAutoTitle,
  resolveStreamingCardTitle,
} from '../src/core/cli-auto-title.js';

function setup() {
  const ds = {
    session: {
      cliSessionId: 'parent', pendingForkSession: true as boolean | undefined,
      codexCleanupTarget: undefined, projectRouteRevision: 1, projectImportPending: true,
      title: '首轮标题', titleSource: 'initial' as 'initial' | 'user' | 'agent' | 'cli' | 'dashboard' | 'system',
      cliAutoTitle: '父会话自动摘要', cliTitleNativeSessionId: 'parent' as string | undefined,
    },
    initConfig: { forkSession: true },
    currentTurnTitle: '当前轮输入',
  };
  const update = vi.fn();
  const ownership = vi.fn();
  const associationChanged = vi.fn();
  const trigger = vi.fn();
  const titlePatch = vi.fn();
  const handle = loadWorkerPoolMessageHandlers(['cli_session_id'], {
    ds, effectiveCliId: 'antigravity', isLocalCliOpenReady: () => false,
    sessionStore: { updateSession: update }, recordOwnershipForDaemonSession: ownership,
    noteProjectAssociationChanged: associationChanged,
    managedAuxUiSuppressed: () => true,
    syncAntigravityGroupTitle: vi.fn(),
    cliAutoTitlePoller: { trigger },
    scheduleStreamingCardTitlePatch: titlePatch,
  });
  return { ds, update, ownership, associationChanged, handle, trigger, titlePatch };
}

describe('fork identity acknowledgement', () => {
  it('an early observation of the parent cannot consume the persisted fork intent', () => {
    const h = setup();
    h.handle({ type: 'cli_session_id', cliSessionId: 'parent' });
    expect(h.ds.session.pendingForkSession).toBe(true);
    expect(h.ds.initConfig.forkSession).toBe(true);
    expect(h.update).not.toHaveBeenCalled();
    expect(h.ownership).not.toHaveBeenCalled();
    expect(h.associationChanged).not.toHaveBeenCalled();
  });

  it('acknowledges an independent child and permits normal same-id refreshes afterwards', () => {
    const h = setup();
    h.handle({ type: 'cli_session_id', cliSessionId: 'child' });
    expect(h.ds.session.cliSessionId).toBe('child');
    expect(h.ds.session.pendingForkSession).toBeUndefined();
    expect(h.ds.initConfig.forkSession).toBe(false);
    expect(h.update).toHaveBeenCalledTimes(1);
    expect(h.associationChanged).toHaveBeenCalledExactlyOnceWith(h.ds.session);
    expect(h.ds.session.projectRouteRevision).toBe(1);
    h.handle({ type: 'cli_session_id', cliSessionId: 'child' });
    expect(h.update).toHaveBeenCalledTimes(2);
    expect(h.ownership).toHaveBeenCalledTimes(2);
    expect(h.associationChanged).toHaveBeenCalledTimes(1);
  });

  it('invalidates the association episode only when an acknowledged native session changes', () => {
    const h = setup();
    h.ds.session.pendingForkSession = undefined;
    h.ds.initConfig.forkSession = false;
    h.handle({ type: 'cli_session_id', cliSessionId: 'replacement' });
    expect(h.ds.session).toMatchObject({
      cliSessionId: 'replacement', projectRouteRevision: 2, projectImportPending: false,
    });
    expect(h.update).toHaveBeenCalledExactlyOnceWith(h.ds.session);
    expect(h.associationChanged).toHaveBeenCalledExactlyOnceWith(h.ds.session);
    h.handle({ type: 'cli_session_id', cliSessionId: 'replacement' });
    expect(h.ds.session.projectRouteRevision).toBe(2);
    expect(h.associationChanged).toHaveBeenCalledTimes(1);
    expect(h.ownership).toHaveBeenCalledTimes(2);
  });

  it('invalidates automatic and CLI-canonical card promotion on /clear or /resume only', () => {
    const h = setup();
    h.ds.session.pendingForkSession = undefined;
    h.ds.initConfig.forkSession = false;
    h.ds.session.title = '旧 CLI canonical';
    h.ds.session.titleSource = 'cli';
    h.ds.session.cliTitleNativeSessionId = undefined; // legacy cache: bind it to the outgoing id
    h.handle({ type: 'cli_session_id', cliSessionId: 'replacement' });

    expect(h.ds.session.cliTitleNativeSessionId).toBe('parent');
    expect(h.ds.session.title).toBe('旧 CLI canonical'); // canonical session.title is not rewritten
    expect(h.titlePatch).toHaveBeenCalledTimes(1);
    expect(resolveStreamingCardTitle(h.ds.session as any, h.ds.currentTurnTitle, 'Claude', { autoTitle: true }))
      .toBe('当前轮输入');

    h.handle({ type: 'cli_session_id', cliSessionId: 'replacement' });
    expect(h.titlePatch).toHaveBeenCalledTimes(1); // same-id refresh is not another episode edge
    expect(h.trigger).toHaveBeenCalledTimes(2);
  });

  it('keeps same-id titles, invalidates them for a fork child, and never overrides manual titles', () => {
    const same = setup();
    same.ds.session.pendingForkSession = undefined;
    same.ds.initConfig.forkSession = false;
    same.handle({ type: 'cli_session_id', cliSessionId: 'parent' });
    expect(same.ds.session.cliTitleNativeSessionId).toBe('parent');
    expect(same.titlePatch).not.toHaveBeenCalled();
    expect(resolveStreamingCardTitle(same.ds.session as any, same.ds.currentTurnTitle, 'Claude', { autoTitle: true }))
      .toBe('父会话自动摘要');

    const forked = setup();
    forked.handle({ type: 'cli_session_id', cliSessionId: 'child' });
    expect(forked.ds.session.projectRouteRevision).toBe(1); // preserve existing fork routing semantics
    expect(forked.ds.session.cliTitleNativeSessionId).toBe('parent');
    expect(forked.titlePatch).toHaveBeenCalledTimes(1);
    expect(resolveStreamingCardTitle(forked.ds.session as any, forked.ds.currentTurnTitle, 'Claude', { autoTitle: true }))
      .toBe('当前轮输入');

    const manual = setup();
    manual.ds.session.title = '手动标题';
    manual.ds.session.titleSource = 'user';
    manual.handle({ type: 'cli_session_id', cliSessionId: 'child' });
    expect(resolveStreamingCardTitle(manual.ds.session as any, manual.ds.currentTurnTitle, 'Claude', { autoTitle: true }))
      .toBe('手动标题');
  });
});

describe('native episode transition during an in-flight title read', () => {
  it.each(['persist', 'patch'] as const)('rejects the old episode after a %s failure', async failure => {
    const worker = {};
    const workerGeneration = 1;
    const ds = {
      worker,
      workerGeneration,
      initConfig: {},
      currentTurnTitle: 'B 当前输入',
      session: {
        sessionId: 'botmux-session', cliSessionId: 'parent', cliAutoTitle: 'A baseline',
        cliTitleNativeSessionId: 'parent', title: '首轮标题', titleSource: 'initial',
        pendingForkSession: undefined, projectRouteRevision: 1, projectImportPending: false,
      },
    };
    const writes: Array<Record<string, unknown>> = [];
    let failNextNativeWrite = failure === 'persist';
    const updateSession = vi.fn((session: Record<string, unknown>) => {
      if (failNextNativeWrite) {
        failNextNativeWrite = false;
        throw new Error('injected native-id persistence failure');
      }
      writes.push(JSON.parse(JSON.stringify(session)) as Record<string, unknown>);
    });
    let failNextPatch = failure === 'patch';
    const titlePatch = vi.fn(() => {
      if (failNextPatch) {
        failNextPatch = false;
        throw new Error('injected title repaint failure');
      }
      return true;
    });
    const record = loadWorkerPoolClosure<(rawTitle: string) => boolean>('recordCliAutoTitle', {
      ds, worker, workerGeneration, applyCliAutoTitleToSession,
      sessionStore: { updateSession }, logger: { warn: vi.fn() },
      scheduleStreamingCardTitlePatch: titlePatch, t: 'test-native-episode',
    });
    const reads: Array<(title: string) => void> = [];
    const poller = createCliAutoTitlePoller({
      isEligible: () => true,
      getCurrentTitle: () => currentCliAutoTitle(ds.session as any),
      readTitle: () => new Promise<string>(resolve => { reads.push(resolve); }),
      onTitleChanged: title => { record(title); },
      retryDelaysMs: [],
    });
    const handle = loadWorkerPoolMessageHandlers(['cli_session_id'], {
      ds, effectiveCliId: 'claude-code', isLocalCliOpenReady: () => false,
      sessionStore: { updateSession }, recordOwnershipForDaemonSession: vi.fn(),
      noteProjectAssociationChanged: vi.fn(), managedAuxUiSuppressed: () => true,
      syncAntigravityGroupTitle: vi.fn(), cliAutoTitlePoller: poller,
      scheduleStreamingCardTitlePatch: titlePatch,
    });
    const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

    poller.trigger(); // A is now in flight.
    await flush();
    expect(reads).toHaveLength(1);
    expect(() => handle({ type: 'cli_session_id', cliSessionId: 'child' })).toThrow(`injected ${failure === 'persist' ? 'native-id persistence' : 'title repaint'} failure`);
    await flush();
    // finally must start B even when native-id persistence or repaint failed.
    expect(reads).toHaveLength(2);

    reads[0]('A revised late title');
    await flush();
    expect(ds.session.cliAutoTitle).toBe('A baseline');
    expect(ds.session.cliTitleNativeSessionId).toBe('parent');
    expect(writes.some(write => write.cliAutoTitle === 'A revised late title')).toBe(false);

    reads[1]('B native title');
    await flush();
    expect(ds.session.cliAutoTitle).toBe('B native title');
    expect(ds.session.cliTitleNativeSessionId).toBe('child');
    expect(writes.at(-1)).toMatchObject({ cliSessionId: 'child', cliAutoTitle: 'B native title', cliTitleNativeSessionId: 'child' });
    poller.dispose();
  });
});
