import { describe, expect, it, vi } from 'vitest';
import { findLaunchedCliPid } from '../src/core/session-discovery.js';
import { cursorChatIdObserveDelayMs, shouldObserveCursorChatId, shouldPersistObservedCursorChatId } from '../src/services/cursor-resume-policy.js';
import type { CursorTranscriptIdentity } from '../src/services/cursor-transcript.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

// Runs the REAL observeCursorCliSessionId and currentCursorObservedPid from
// src/worker.ts against a synthetic process table. Measured on a live Linux
// host: the tmux pane is the session-scope supervisor `sh -c "$@"; status=$?;
// exit "$status" botmux-session-scope …`, which stays Cursor's parent instead of
// exec'ing into it, and Cursor 2026.11.19 runs as `node` with comm `MainThread`
// (argv[0] is still .../cursor-agent). Only Cursor holds the chat's store.db.

const PANE = 100;
const CURSOR = 101;
const CHAT = 'c0ffee00-1111-4222-8333-444455556666';

interface Proc { comm: string; cmdline: string[]; children: number[]; chatId?: string }

function makeScheduler() {
  const queue: Array<() => void> = [];
  const delays: number[] = [];
  return {
    setTimeout: (fn: () => void, ms: number) => { queue.push(fn); delays.push(ms); return 0; },
    runNext: () => { queue.shift()?.(); },
    runAll: (max = 200) => { for (let n = 0; queue.length && n < max; n++) queue.shift()!(); },
    pending: () => queue.length,
    delays,
  };
}

function harness(opts: {
  procs: Record<number, Proc>;
  backend: { getChildPid: () => number | null; cliPid?: number };
}) {
  const scheduler = makeScheduler();
  const persistCliSessionId = vi.fn();
  const scope: Record<string, unknown> = {
    lastInitConfig: { cliId: 'cursor' },
    lastSpawnEffectiveResume: false,
    lastSpawnEffectiveCliSessionId: undefined,
    codexAdoptPendingPid: undefined,
    cliSpawnGeneration: 1,
    cursorFreshSpawn: undefined,
    cursorFreshBoundGeneration: undefined,
    cursorChatSpawn: undefined,
    cursorObservedChat: undefined,
    backend: opts.backend,
    shouldObserveCursorChatId,
    shouldPersistObservedCursorChatId,
    cursorChatIdObserveDelayMs,
    findLaunchedCliPid: (pid: number, cliId: Parameters<typeof findLaunchedCliPid>[1]) => findLaunchedCliPid(pid, cliId, 6, {
      childrenOf: p => opts.procs[p]?.children ?? [],
      commOf: p => opts.procs[p]?.comm,
      cmdlineOf: p => opts.procs[p]?.cmdline ?? [],
      isZombie: () => false,
    }),
    findCursorChatIdByPid: (pid: number) => opts.procs[pid]?.chatId,
    persistCliSessionId,
    ensureCursorCotReader: vi.fn(),
    codexBridgeFallbackActive: () => false,
    codexBridgeNotifyCliSessionId: vi.fn(),
    log: vi.fn(),
    setTimeout: scheduler.setTimeout,
  };
  scope.currentCursorObservedPid = loadWorkerFunction('currentCursorObservedPid', scope);
  scope.recordObservedCursorChatId = loadWorkerFunction('recordObservedCursorChatId', scope);
  const observe = loadWorkerFunction<(pid: number, label?: string) => void>('observeCursorCliSessionId', scope);
  return { observe, scheduler, persistCliSessionId, scope };
}

const scopedCursorTree = (): Record<number, Proc> => ({
  [PANE]: { comm: 'sh', cmdline: ['/bin/sh', '-c', '"$@"; status=$?; exit "$status"', 'botmux-session-scope'], children: [CURSOR] },
  [CURSOR]: {
    comm: 'MainThread',
    cmdline: ['/home/u/.local/share/cursor-agent/versions/2026.11.19-f005e9d/cursor-agent', '--use-system-ca', 'index.js'],
    children: [],
    chatId: CHAT,
  },
});

describe('observeCursorCliSessionId behind botmux launch layers', () => {
  it('persists the chat id once launch-layer resolution rewires cliPid past the session-scope sh', () => {
    const backend: { getChildPid: () => number; cliPid?: number } = { getChildPid: () => PANE };
    const { observe, scheduler, persistCliSessionId } = harness({ procs: scopedCursorTree(), backend });

    observe(PANE);
    scheduler.runNext(); // the scope payload is not resolved yet
    expect(persistCliSessionId).not.toHaveBeenCalled();
    backend.cliPid = CURSOR; // what applyResolvedCliPid does for the session-scope layer
    scheduler.runAll();

    expect(persistCliSessionId).toHaveBeenCalledWith(CHAT);
  });

  it('keeps polling on a backend whose getChildPid aliases the rewired cliPid (Herdr/ZMX shape)', () => {
    const backend: { getChildPid: () => number; cliPid?: number } = { getChildPid: () => backend.cliPid ?? PANE };
    const { observe, scheduler, persistCliSessionId } = harness({ procs: scopedCursorTree(), backend });

    observe(PANE);
    scheduler.runNext();
    backend.cliPid = CURSOR;
    scheduler.runAll();

    expect(persistCliSessionId).toHaveBeenCalledWith(CHAT);
  });

  it.each([
    ['native comm', 'cursor-agent-local', ['/opt/cursor-agent-local', '--authless']],
    ['Linux-truncated comm', 'cursor-agent-lo', ['/opt/cursor-agent-local', '--authless']],
    ['MainThread executable argv', 'MainThread', ['/opt/cursor-agent-local', '--authless']],
  ])('persists Agent Local chat id below a persistent wrapper using %s', (_label, comm, cmdline) => {
    const procs: Record<number, Proc> = {
      [PANE]: { comm: 'sh', cmdline: ['sh'], children: [CURSOR] },
      [CURSOR]: { comm, cmdline, children: [], chatId: CHAT },
    };
    const backend = { getChildPid: () => PANE };
    const { observe, scheduler, persistCliSessionId } = harness({ procs, backend });

    observe(PANE);
    scheduler.runAll();

    expect(persistCliSessionId).toHaveBeenCalledWith(CHAT);
  });

  it('keeps an already-identified Agent Local main pid when its Electron helper shares the identity', () => {
    const procs: Record<number, Proc> = {
      [PANE]: {
        comm: 'MainThread',
        cmdline: ['/opt/cursor-agent-local', '--authless'],
        children: [CURSOR],
        chatId: CHAT,
      },
      [CURSOR]: {
        comm: 'MainThread',
        cmdline: ['/opt/cursor-agent-local', '--type=gpu-process'],
        children: [],
      },
    };
    const backend = { getChildPid: () => PANE };
    const { observe, scheduler, persistCliSessionId } = harness({ procs, backend });

    observe(PANE);
    scheduler.runAll();

    expect(persistCliSessionId).toHaveBeenCalledWith(CHAT);
  });

  it('does not bind a MainThread wrapper merely naming Agent Local in a program argument', () => {
    const procs: Record<number, Proc> = {
      [PANE]: { comm: 'sh', cmdline: ['sh'], children: [CURSOR] },
      [CURSOR]: {
        comm: 'MainThread',
        cmdline: ['node', '/srv/unrelated.js', '/opt/cursor-agent-local'],
        children: [],
        chatId: CHAT,
      },
    };
    const backend = { getChildPid: () => PANE };
    const { observe, scheduler, persistCliSessionId } = harness({ procs, backend });

    observe(PANE);
    scheduler.runAll();

    expect(persistCliSessionId).not.toHaveBeenCalled();
  });

  it('stops once a later spawn supersedes this one', () => {
    const backend: { getChildPid: () => number; cliPid?: number } = { getChildPid: () => PANE };
    const { observe, scheduler, persistCliSessionId, scope } = harness({ procs: scopedCursorTree(), backend });

    observe(PANE);
    scheduler.runNext();
    scope.cliSpawnGeneration = 2;
    backend.cliPid = CURSOR;
    scheduler.runAll();

    expect(persistCliSessionId).not.toHaveBeenCalled();
    expect(scheduler.pending()).toBe(0);
  });

  it('still persists when the pane is Cursor itself (no launch layer)', () => {
    const procs = { [PANE]: { ...scopedCursorTree()[CURSOR] } };
    const backend = { getChildPid: () => PANE };
    const { observe, scheduler, persistCliSessionId } = harness({ procs, backend });

    observe(PANE);
    scheduler.runAll();

    expect(persistCliSessionId).toHaveBeenCalledWith(CHAT);
  });
});

describe('observeCursorCliSessionId after its first 30 s', () => {
  it('still persists a chat whose store.db opens only once a typed opening prompt is submitted', () => {
    const procs = scopedCursorTree();
    delete procs[CURSOR]!.chatId;
    const backend = { getChildPid: () => PANE, cliPid: CURSOR };
    const { observe, scheduler, persistCliSessionId } = harness({ procs, backend });

    observe(PANE);
    for (let n = 0; n < 100; n++) scheduler.runNext();
    // Production: typed 85–110 line prompts opened store.db 38–41 s after spawn.
    expect(scheduler.delays.reduce((a, b) => a + b, 0)).toBeGreaterThan(41_000);
    expect(persistCliSessionId).not.toHaveBeenCalled();
    expect(scheduler.pending()).toBe(1);

    procs[CURSOR]!.chatId = CHAT;
    scheduler.runAll();
    expect(persistCliSessionId).toHaveBeenCalledExactlyOnceWith(CHAT);
    expect(scheduler.pending()).toBe(0);
  });

  it('stops polling once the session closes', () => {
    const procs = scopedCursorTree();
    delete procs[CURSOR]!.chatId;
    const backend = { getChildPid: () => PANE, cliPid: CURSOR };
    const { observe, scheduler, persistCliSessionId, scope } = harness({ procs, backend });

    observe(PANE);
    for (let n = 0; n < 70; n++) scheduler.runNext();
    scope.backend = null;
    procs[CURSOR]!.chatId = CHAT;
    scheduler.runAll();

    expect(persistCliSessionId).not.toHaveBeenCalled();
    expect(scheduler.pending()).toBe(0);
  });

  it('stops without a second persist once the bridge ticker recorded this spawn\'s chat', () => {
    const procs = scopedCursorTree();
    delete procs[CURSOR]!.chatId;
    const backend = { getChildPid: () => PANE, cliPid: CURSOR };
    const { observe, scheduler, persistCliSessionId, scope } = harness({ procs, backend });

    observe(PANE);
    for (let n = 0; n < 70; n++) scheduler.runNext();
    (scope.recordObservedCursorChatId as (chatId: string, source: string) => boolean)(CHAT, 'via bridge pid probe');
    procs[CURSOR]!.chatId = CHAT;
    scheduler.runAll();

    expect(persistCliSessionId).toHaveBeenCalledExactlyOnceWith(CHAT);
    expect(scope.ensureCursorCotReader).not.toHaveBeenCalled();
    expect(scheduler.pending()).toBe(0);
  });
});

// Runs the REAL cursorBridgeLateAttach (the bridge ticker's Cursor step) and
// recordObservedCursorChatId from src/worker.ts. Production 11-29/30: the
// spawn observer gave up before a typed opening prompt was submitted, the
// ticker then bound the transcript by pid and started the CoT reader, but the
// chat id was never persisted, so a closed session could not be resumed.
function lateAttachHarness(opts: {
  live?: { path: string; chatId: string };
  pendingChatId?: string;
  resume?: { effectiveResume: boolean; effectiveCliSessionId?: string };
  adoptMode?: boolean;
}) {
  const persistCliSessionId = vi.fn();
  const codexBridgeAttach = vi.fn();
  const cursorBridgeAttach = vi.fn();
  const ensureCursorCotReader = vi.fn();
  const backend = { getChildPid: () => PANE };
  const scope: Record<string, unknown> = {
    lastInitConfig: { cliId: 'cursor', adoptMode: opts.adoptMode },
    lastSpawnEffectiveResume: opts.resume?.effectiveResume ?? false,
    lastSpawnEffectiveCliSessionId: opts.resume?.effectiveCliSessionId,
    cliSpawnGeneration: 1,
    cursorFreshSpawn: undefined,
    cursorFreshBoundGeneration: undefined,
    backend,
    // What observeCursorCliSessionId records when this spawn armed it.
    cursorChatSpawn: { generation: 1, backend },
    cursorObservedChat: undefined,
    codexBridgeRolloutPath: undefined,
    closeRequested: false,
    codexBridgePendingSessionId: opts.pendingChatId,
    codexAdoptPendingPid: opts.adoptMode ? CURSOR : undefined,
    currentCursorObservedPid: () => CURSOR,
    findCursorTranscriptByChatId: (chatId: string) => (chatId === opts.live?.chatId ? opts.live.path : undefined),
    findCursorTranscriptByPid: (pid: number) => (pid === CURSOR ? opts.live : undefined),
    shouldPersistObservedCursorChatId,
    persistCliSessionId,
    ensureCursorCotReader,
    codexBridgeAttach,
    cursorBridgeAttach,
    cursorLateAttachMode: () => 'baseline-skip-tail',
    structuredSpawnAttachMode: () => 'fresh-empty',
    log: vi.fn(),
  };
  scope.recordObservedCursorChatId = loadWorkerFunction('recordObservedCursorChatId', scope);
  const tick = loadWorkerFunction<() => void>('cursorBridgeLateAttach', scope);
  return { tick, scope, persistCliSessionId, codexBridgeAttach, cursorBridgeAttach, ensureCursorCotReader };
}

const TRANSCRIPT = `/home/u/.cursor/projects/slug/agent-transcripts/${CHAT}/${CHAT}.jsonl`;

describe('cursorBridgeLateAttach (bridge ticker)', () => {
  it('attaches a confirmed fresh reservation once and persists its original turn and attempt', () => {
    const h = lateAttachHarness({});
    const first = 'A precise opening prompt\nwith another line';
    const identity = { path: TRANSCRIPT, device: 1, inode: 2 };
    const confirm = vi.fn<() => CursorTranscriptIdentity | undefined>()
      .mockReturnValueOnce(undefined).mockReturnValue(identity);
    h.scope.confirmCursorFreshTranscript = confirm;
    h.scope.cursorFreshSpawn = {
      generation: 1, backend: h.scope.backend, chatId: CHAT, openingInput: first,
      turnId: 'first-trigger', dispatchAttempt: 7, started: true,
    };
    h.codexBridgeAttach.mockImplementation(path => { h.scope.codexBridgeRolloutPath = path; });

    h.tick();
    expect(h.persistCliSessionId).not.toHaveBeenCalled();
    h.tick();
    h.tick();

    expect(confirm).toHaveBeenLastCalledWith(CHAT, first);
    expect(h.codexBridgeAttach).toHaveBeenCalledExactlyOnceWith(TRANSCRIPT, 'fresh-empty', identity);
    expect(h.persistCliSessionId).toHaveBeenCalledExactlyOnceWith(CHAT, {
      turnId: 'first-trigger', dispatchAttempt: 7,
    });
    expect(h.ensureCursorCotReader).toHaveBeenCalledExactlyOnceWith(CHAT);
    expect(h.scope.codexBridgePendingSessionId).toBeUndefined();
  });

  it('waits for an authoritative successor after the owned fresh transcript has attached', () => {
    const h = lateAttachHarness({ live: { path: TRANSCRIPT, chatId: CHAT } });
    const identity = { path: TRANSCRIPT, device: 1, inode: 2 };
    const successorId = 'fa15e88a-67ac-48f3-a083-3754164bc468';
    const successorPath = TRANSCRIPT.replaceAll(CHAT, successorId);
    let successorOnDisk = false;
    const findExact = (chatId: string) => successorOnDisk && chatId === successorId ? successorPath : undefined;
    const confirm = vi.fn(() => identity);
    const findByPid = vi.fn(() => ({ path: TRANSCRIPT, chatId: CHAT }));
    const scheduleObserver = vi.fn();
    Object.assign(h.scope, {
      cursorFreshSpawn: {
        generation: 1, backend: h.scope.backend, chatId: CHAT, openingInput: 'opening', started: true,
      },
      confirmCursorFreshTranscript: confirm,
      findCursorTranscriptByChatId: findExact,
      findCursorTranscriptByPid: findByPid,
      structuredBridgeIs: (id: string) => id === 'cursor',
      codexBridgeFallbackActive: () => true,
      resolveFileBridgePath: (_cli: string, input: { sessionId: string }) => findExact(input.sessionId),
      codexBridgeIngest: vi.fn(),
      emitReadyCodexTurns: vi.fn(),
      codexBridgeDetachFile: () => { h.scope.codexBridgeRolloutPath = undefined; },
      codexBridgeStartTimer: vi.fn(),
      shouldObserveCursorChatId,
      setTimeout: scheduleObserver,
    });
    h.codexBridgeAttach.mockImplementation(path => { h.scope.codexBridgeRolloutPath = path; });
    const notify = loadWorkerFunction<(chatId: string) => void>('codexBridgeNotifyCliSessionId', h.scope);
    const observe = loadWorkerFunction<(pid: number, label?: string) => void>('observeCursorCliSessionId', h.scope);

    h.tick();
    observe(CURSOR, 'async');
    notify(successorId);
    observe(CURSOR, 'async');
    h.tick();
    expect(h.scope.codexBridgePendingSessionId).toBe(successorId);
    expect(h.codexBridgeAttach).toHaveBeenCalledTimes(1);

    successorOnDisk = true;
    h.tick();
    h.tick();
    expect(h.scope.codexBridgePendingSessionId).toBeUndefined();
    expect(h.codexBridgeAttach).toHaveBeenCalledTimes(2);
    expect(h.codexBridgeAttach).toHaveBeenLastCalledWith(successorPath, 'fresh-empty');
    expect(h.scope.cursorFreshSpawn).toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(h.persistCliSessionId).toHaveBeenCalledTimes(1);
    expect(findByPid).not.toHaveBeenCalled();
    expect(scheduleObserver).not.toHaveBeenCalled();
  });

  it.each(['not started', 'replaced backend', 'retired generation', 'closing'] as const)(
    'cannot bind a reserved UUID while %s',
    state => {
      const h = lateAttachHarness({ live: { path: TRANSCRIPT, chatId: CHAT } });
      const confirm = vi.fn(() => TRANSCRIPT);
      h.scope.confirmCursorFreshTranscript = confirm;
      h.scope.cursorFreshSpawn = {
        generation: state === 'retired generation' ? 0 : 1,
        backend: state === 'replaced backend' ? {} : h.scope.backend,
        chatId: CHAT, openingInput: 'opening', started: state !== 'not started',
      };
      h.scope.closeRequested = state === 'closing';

      h.tick();

      expect(confirm).not.toHaveBeenCalled();
      expect(h.persistCliSessionId).not.toHaveBeenCalled();
      expect(h.codexBridgeAttach).not.toHaveBeenCalled();
    },
  );

  it('persists the chat id its pid probe found, then binds the transcript and the CoT reader', () => {
    const h = lateAttachHarness({ live: { path: TRANSCRIPT, chatId: CHAT } });

    h.tick();

    expect(h.persistCliSessionId).toHaveBeenCalledExactlyOnceWith(CHAT);
    expect(h.ensureCursorCotReader).toHaveBeenCalledWith(CHAT);
    expect(h.codexBridgeAttach).toHaveBeenCalledWith(TRANSCRIPT, 'fresh-empty');
    expect(h.scope.cursorObservedChat).toEqual({ generation: 1, chatId: CHAT });
  });

  it('persists on a resume launched without a stored id (started fresh)', () => {
    const h = lateAttachHarness({ live: { path: TRANSCRIPT, chatId: CHAT }, resume: { effectiveResume: true } });
    h.tick();
    expect(h.persistCliSessionId).toHaveBeenCalledExactlyOnceWith(CHAT);
  });

  it('keeps an exact resume target the live process does not hold', () => {
    const h = lateAttachHarness({
      live: { path: TRANSCRIPT, chatId: CHAT },
      resume: { effectiveResume: true, effectiveCliSessionId: 'ffffffff-1111-4222-8333-444455556666' },
    });
    h.tick();
    expect(h.persistCliSessionId).not.toHaveBeenCalled();
    expect(h.codexBridgeAttach).toHaveBeenCalledWith(TRANSCRIPT, 'fresh-empty');
  });

  it('leaves persisting to the spawn observer when it already reported the chat', () => {
    const h = lateAttachHarness({ live: { path: TRANSCRIPT, chatId: CHAT }, pendingChatId: CHAT });
    h.tick();
    expect(h.persistCliSessionId).not.toHaveBeenCalled();
    expect(h.codexBridgeAttach).toHaveBeenCalledWith(TRANSCRIPT, 'fresh-empty');
  });

  it('persists once while the transcript has not bound yet across ticks', () => {
    const h = lateAttachHarness({ live: { path: TRANSCRIPT, chatId: CHAT } });
    // codexBridgeAttach is a stub: the bound path never lands, so every tick
    // probes the pid again (as when an attach is refused).
    h.tick();
    h.tick();
    h.tick();
    expect(h.codexBridgeAttach).toHaveBeenCalledTimes(3);
    expect(h.persistCliSessionId).toHaveBeenCalledExactlyOnceWith(CHAT);
  });

  it('does not record a chat the outgoing process opens during an owned restart', () => {
    const h = lateAttachHarness({ live: { path: TRANSCRIPT, chatId: CHAT } });
    // restartCliProcess bumps the generation before destroySession; the old
    // backend stays installed and the ticker keeps running until killCli.
    h.scope.cliSpawnGeneration = 2;
    h.tick();
    expect(h.persistCliSessionId).not.toHaveBeenCalled();
    expect(h.scope.cursorObservedChat).toBeUndefined();
    expect(h.codexBridgeAttach).toHaveBeenCalledWith(TRANSCRIPT, 'fresh-empty');
  });

  it('leaves adopted sessions to their own attach path', () => {
    const h = lateAttachHarness({ live: { path: TRANSCRIPT, chatId: CHAT }, adoptMode: true });
    h.tick();
    expect(h.persistCliSessionId).not.toHaveBeenCalled();
    expect(h.cursorBridgeAttach).toHaveBeenCalledWith(TRANSCRIPT, 'baseline-skip-tail');
  });

  it('does nothing until the transcript exists', () => {
    const h = lateAttachHarness({});
    h.tick();
    expect(h.persistCliSessionId).not.toHaveBeenCalled();
    expect(h.codexBridgeAttach).not.toHaveBeenCalled();
  });
});
