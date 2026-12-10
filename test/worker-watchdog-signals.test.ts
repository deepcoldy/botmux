import { describe, expect, it, vi } from 'vitest';
import type { WorkerWatchdogEvidence } from '../src/core/worker-watchdog.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import type { CodexBridgeEvent } from '../src/services/codex-transcript.js';
import { filterHermesEventsForBotmuxSession } from '../src/services/hermes-session-filter.js';
import { isUnsentInputReplayable } from '../src/services/unsent-input-journal.js';
import { PROC_STAT_STARTTIME_INDEX, procStatFieldsAfterComm } from '../src/utils/proc-stat.js';
import { PtyOutputGeneration } from '../src/utils/runtime-screen-status.js';
import { TerminalRenderer } from '../src/utils/terminal-renderer.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

function fixture(piped = false) {
  const queue = new CodexBridgeQueue(() => 1000);
  const renderer = new TerminalRenderer(40, 12);
  const send = vi.fn((_value: unknown) => {});
  const output = new PtyOutputGeneration();
  const backend = {};
  const prompt = '<session_id>watchdog-fixture</session_id>\nsynthetic start';
  let events: CodexBridgeEvent[] = [];
  let rendered: Promise<void> | undefined;
  let seq = 0;
  let idle = false;
  const scope = {
    lastInitConfig: { cliId: 'hermes', adoptMode: false }, effectiveBackendType: piped ? 'tmux' : 'pty',
    isPipeMode: piped, backend, renderer, backendScreenRevision: 1, ptyOutputGeneration: output,
    ptyOutputSeenThisSpawn: true, cliSpawnGeneration: 7, captureRevision: 1,
    watchdogBusyHeads: new WeakMap(), watchdogHeadSequence: 0, watchdogBridgeSequence: 0,
    watchdogCli: { pid: 42, birth: '100', generation: 7, backend },
    promptReadyEdges: 1, promptReadyEdgesAtFreshCliStart: 0, initPromptMaterialized: true,
    isPromptReady: false, pendingSessionRename: null, readyGate: { shouldHold: () => false },
    nativeSessionForkPending: () => false, pendingRawInputs: [], pendingInjections: [],
    sessionRenameInFlight: () => false, rpcLifecycleFailClosedOwners: new Set(),
    pendingMessages: [{ content: 'synthetic successor' }], isUnsentInputReplayable,
    backgroundWaitTasks: 0,
    idleDetector: {
      isStartupPending: () => false, programStatusBlock: () => null,
      programStatusHeldWorking: () => false, isIdleNow: () => idle,
      // Inject a lost ready callback: detector idle does not release the real queue gate.
      fireIdle: () => { idle = true; },
    },
    send, sessionId: 'watchdog-fixture', codexBridgeQueue: queue,
    hermesBridgeBaselineDone: true, hermesBridgeOffset: 0,
    drainHermesStateDb: () => ({ events, newOffset: events.length }),
    currentHermesBridgeDbPath: () => 'fixture-state', filterHermesEventsForBotmuxSession,
    restoreFilteredHermesUserEvents: (values: CodexBridgeEvent[]) => values,
    persistCliSessionId: () => {}, log: () => {},
    pruneExpiredStructuredHeadsAndEmit: () => { queue.drainEmittable(); },
    readProcessStartIdentity: () => '100', isLinuxZombie: () => false,
    procStatFieldsAfterComm, PROC_STAT_STARTTIME_INDEX,
    readFileSync: vi.fn((_path: string, _encoding: string) =>
      `42 (fixture cli) S ${Array(18).fill('0').join(' ')} 100`),
    handlePtyDataChunk: (text: string) => {
      scope.backendScreenRevision++;
      output.observe();
      rendered = renderer.writeAndFlush(text);
    },
  } satisfies Record<string, unknown>;
  const load = <T extends (...args: any[]) => any>(name: string) => loadWorkerFunction<T>(name, scope);
  Object.assign(scope, {
    watchdogLocalHermes: load('watchdogLocalHermes'), watchdogWorkerHold: load('watchdogWorkerHold'),
    readLocalWorkerWatchdogEvidence: load('readLocalWorkerWatchdogEvidence'),
  });
  const capture = load<(turn: string) => void>('setCaptureIdentity');
  const observe = load<(text: string, live: boolean) => void>('onPtyData');
  const ingest = load<() => void>('hermesBridgeIngest');
  const note = load<() => void>('noteWatchdogBusyHead');
  const ipc = loadWorkerMessageHandler('worker_watchdog_probe', scope);
  capture('phase2-turn');
  queue.mark('phase2-turn', prompt, 1000);
  queue.confirmPendingTurn('phase2-turn', 1000);
  const push = (kind: 'user' | 'assistant_final', source = 'native-fixture') => {
    events = [{ kind, text: kind === 'user' ? prompt : 'synthetic terminal',
      uuid: `fixture-${++seq}`, timestampMs: 1000 + seq, sourceSessionId: source }];
    ingest();
  };
  push('user');
  note();
  return {
    scope, push, capture, close: () => renderer.dispose(),
    paint: async (text: string, live = true) => {
      observe(text, live);
      await rendered;
    },
    sample: async (): Promise<WorkerWatchdogEvidence | undefined> => {
      const sequence = ++seq;
      const calls = send.mock.calls.length;
      await ipc({ type: 'worker_watchdog_probe', sequence });
      expect(send.mock.calls.length).toBe(calls + 1);
      const frame = send.mock.calls[calls][0] as { type: string; sequence: number; evidence?: WorkerWatchdogEvidence };
      expect(frame).toMatchObject({ type: 'worker_watchdog_sample', sequence });
      return frame.evidence;
    },
  };
}

describe('worker watchdog signal composition with the production IPC case', () => {
  for (const piped of [false, true]) {
    it(`attributes native terminal and stable composer in a managed ${piped ? 'tmux pipe' : 'PTY'} worker`, async () => {
      const f = fixture(piped);
      try {
        expect(await f.sample()).toMatchObject({ turn: 'open', wait: 'unknown', queueGate: 'busy' });
        f.push('assistant_final', 'foreign-fixture');
        expect(await f.sample()).toMatchObject({ turn: 'open', composer: 'unknown' });
        await f.paint('\r\x1b[2K❯ ');
        f.push('assistant_final');
        expect(await f.sample()).toMatchObject({ turn: 'ended', composer: 'ready', wait: 'clear', cliAlive: true });
        f.scope.backgroundWaitTasks = 1;
        expect(await f.sample()).toMatchObject({ wait: 'waiting', queueGate: 'other' });
        f.scope.backgroundWaitTasks = 0;
        f.scope.cliSpawnGeneration++;
        expect(await f.sample()).toMatchObject({ turn: 'unknown', composer: 'unknown', queueGate: 'unknown' });
      } finally {
        f.close();
      }
    });
  }

  it('does not accept a catch-up screen as post-input composer output', async () => {
    const f = fixture();
    try {
      await f.paint('\r\x1b[2K❯ ', false);
      f.push('assistant_final');
      expect(await f.sample()).toMatchObject({ turn: 'ended', composer: 'unknown' });
    } finally {
      f.close();
    }
  });

  it('keeps process-read failure unknown and distinguishes zombies from a live PID', async () => {
    const f = fixture();
    try {
      f.scope.readFileSync.mockImplementationOnce(() => { throw new Error('vanished'); });
      expect((await f.sample())?.cliAlive).toBeUndefined();
      f.scope.readFileSync.mockReturnValueOnce(`42 (fixture cli) Z ${Array(18).fill('0').join(' ')} 100`);
      expect((await f.sample())?.cliAlive).toBe(false);
    } finally {
      f.close();
    }
  });
});
