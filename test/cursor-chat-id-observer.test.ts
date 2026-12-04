import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import * as cursorHooks from '../src/services/cursor-usage-hook.js';
import { findCursorChatIdByPid } from '../src/services/cursor-transcript.js';
import { processOpenFilesDenial } from '../src/utils/process-open-files.js';
import { findLaunchedCliPid } from '../src/core/session-discovery.js';
import { cursorChatIdObserveDelayMs, shouldObserveCursorChatId, shouldPersistObservedCursorChatId } from '../src/services/cursor-resume-policy.js';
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
    cursorChatSpawn: undefined,
    cursorObservedChat: undefined,
    statuslineLaunchGenAtSpawn: undefined,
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
    processOpenFilesDenial: () => undefined,
    readCursorSessionChatId: (...args: Parameters<typeof cursorHooks.readCursorSessionChatId>) => cursorHooks.readCursorSessionChatId(...args),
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
    backend,
    // What observeCursorCliSessionId records when this spawn armed it.
    cursorChatSpawn: { generation: 1, backend },
    cursorObservedChat: undefined,
    codexBridgeRolloutPath: undefined,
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

describe('Cursor native launch receipts without readable descriptors', () => {
  const launch = 'aaaaaaaa-1111-4222-8333-444455556666';
  const oldLaunch = 'bbbbbbbb-1111-4222-8333-444455556666';
  const sessionId = 'managed-cursor-session';
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  function setup() {
    const dataDir = mkdtempSync(join(tmpdir(), 'cursor-receipt-observer-'));
    roots.push(dataDir);
    const procs = scopedCursorTree();
    delete procs[CURSOR].chatId;
    const state = harness({ procs, backend: { getChildPid: () => PANE, cliPid: CURSOR } });
    state.scope.lastInitConfig = { cliId: 'cursor', sessionId };
    state.scope.config = { session: { dataDir } };
    state.scope.statuslineLaunchGenAtSpawn = { generation: 1, token: launch };
    state.scope.codexBridgeFallbackActive = () => true;
    state.scope.processOpenFilesDenial = () => ({ code: 'EACCES', stage: 'readdir' });
    const receipt = (token = launch, owner = sessionId) => cursorHooks.runCursorUsageHook(
      Readable.from([JSON.stringify({ hook_event_name: 'sessionStart', conversation_id: CHAT })]),
      { SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: owner, BOTMUX_STATUSLINE_GEN: token },
    );
    return { ...state, receipt };
  }

  it('persists and attaches the exact current launch after the native hook arrives', async () => {
    const state = setup();
    state.observe(PANE);
    state.scheduler.runNext();
    expect(state.persistCliSessionId).not.toHaveBeenCalled();
    await state.receipt();
    state.scheduler.runAll();
    expect(state.persistCliSessionId).toHaveBeenCalledExactlyOnceWith(CHAT);
    expect(state.scope.codexBridgeNotifyCliSessionId).toHaveBeenCalledExactlyOnceWith(CHAT);
    expect(state.scope.ensureCursorCotReader).toHaveBeenCalledWith(CHAT);
    expect(state.scheduler.pending()).toBe(0);
  });

  it.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)('attaches despite a real non-dumpable process fd denial', async () => {
    expect(spawnSync('python3', ['--version']).status).toBe(0);
    const child = spawn('python3', ['-u', '-c',
      'import ctypes, sys\nassert ctypes.CDLL(None).prctl(4, 0, 0, 0, 0) == 0\nprint("ready", flush=True)\nsys.stdin.read()'],
    { stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      await once(child.stdout, 'data');
      const pid = child.pid!;
      const state = setup();
      state.scope.currentCursorObservedPid = () => pid;
      state.scope.findCursorChatIdByPid = findCursorChatIdByPid;
      state.scope.processOpenFilesDenial = processOpenFilesDenial;
      expect(findCursorChatIdByPid(pid)).toBeUndefined();
      expect(processOpenFilesDenial(pid)).toMatchObject({ code: 'EACCES', stage: 'readdir' });
      state.observe(pid);
      state.scheduler.runNext();
      expect(state.persistCliSessionId).not.toHaveBeenCalled();
      await state.receipt();
      state.scheduler.runAll();
      expect(state.persistCliSessionId).toHaveBeenCalledExactlyOnceWith(CHAT);
      expect(state.scope.codexBridgeNotifyCliSessionId).toHaveBeenCalledExactlyOnceWith(CHAT);
      expect(processOpenFilesDenial(pid)).toMatchObject({ code: 'EACCES' });
    } finally {
      const exited = once(child, 'exit');
      child.stdin.end();
      child.kill();
      await exited;
    }
  });

  it('ignores a prior launch and a sibling session even when they wrote later', async () => {
    const state = setup();
    await state.receipt(oldLaunch);
    await state.receipt(launch, 'sibling-session');
    state.observe(PANE);
    state.scheduler.runNext();
    expect(state.persistCliSessionId).not.toHaveBeenCalled();
    await state.receipt();
    state.scheduler.runAll();
    expect(state.persistCliSessionId).toHaveBeenCalledExactlyOnceWith(CHAT);
  });

  it('does not override an ambiguous or empty readable fd table with a receipt', async () => {
    const state = setup();
    state.scope.processOpenFilesDenial = () => undefined;
    await state.receipt();
    state.observe(PANE);
    state.scheduler.runNext();
    expect(state.persistCliSessionId).not.toHaveBeenCalled();
  });

  it('keeps old persistent panes without a known launch token unresolved', async () => {
    const state = setup();
    state.scope.statuslineLaunchGenAtSpawn = undefined;
    await state.receipt();
    state.observe(PANE);
    state.scheduler.runNext();
    expect(state.persistCliSessionId).not.toHaveBeenCalled();
  });

  it.each(['close', 'generation', 'backend', 'receipt-generation'])('rejects a late hook after %s changes', async change => {
    const state = setup();
    state.observe(PANE);
    state.scheduler.runNext();
    if (change === 'close') state.scope.backend = null;
    if (change === 'generation') state.scope.cliSpawnGeneration = 2;
    if (change === 'backend') state.scope.backend = { getChildPid: () => PANE };
    if (change === 'receipt-generation') state.scope.statuslineLaunchGenAtSpawn = { generation: 0, token: launch };
    await state.receipt();
    state.scheduler.runNext();
    expect(state.persistCliSessionId).not.toHaveBeenCalled();
    expect(state.scope.codexBridgeNotifyCliSessionId).not.toHaveBeenCalled();
  });
});

describe('cursorBridgeLateAttach (bridge ticker)', () => {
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
