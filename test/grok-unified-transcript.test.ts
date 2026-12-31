import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, openSync, closeSync,
  renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { grokBridgeSpec } from '../src/adapters/cli/grok.js';
import { checkpointCodexAdoptTurns, restoreCodexAdoptTurns } from '../src/services/codex-adopt-recovery.js';
import { CodexBridgeQueue, pruneExpiredPreStartHeadsAndEmit, selectStaleRestoredJournalTurns } from '../src/services/codex-bridge-queue.js';
import {
  planBridgeTurnRecovery,
  readBridgeTurnJournal,
  selectRestorableBridgeTurns,
} from '../src/services/bridge-turn-journal.js';
import { resolveFileBridgePath } from '../src/services/file-bridge-path.js';
import {
  discoverGrokSessions,
  drainGrokTranscript,
  findGrokSessionByPid,
  findGrokTranscriptBySessionId,
  grokSessionDirExists,
  grokSessionExists,
  grokSessionIdFromPath,
} from '../src/services/grok-transcript.js';
import {
  baselineGrokUnifiedTranscript,
  cleanGrokUnifiedUserText,
  drainGrokUnifiedTranscript,
} from '../src/services/grok-unified-transcript.js';
import { GrokUnifiedFixture, type UnifiedFixtureTurn } from './helpers/grok-unified-store.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const SID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const OTHER_SID = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
let home: string;
let cwd: string;
let fixtures: GrokUnifiedFixture[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'botmux-grok-unified-'));
  cwd = join(home, 'workspace');
  mkdirSync(cwd);
  fixtures = [];
  vi.stubEnv('GROK_HOME', home);
});

afterEach(() => {
  for (const fixture of fixtures) {
    try { fixture.close(); } catch { /* already closed by a symlink test */ }
  }
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function fixture(sessionId = SID, workspace = cwd, origin: 'host-native' | 'migrated-from-renderer-cas' = 'host-native') {
  const value = new GrokUnifiedFixture(home, { sessionId, cwd: workspace, origin });
  fixtures.push(value);
  return value;
}

function turn(promptId: string, userText: string, assistantText?: string): UnifiedFixtureTurn {
  return { promptId, requestId: `request-${promptId}`, userText, assistantText };
}

function writeLegacy(sessionId: string, text: string, mtimeMs: number): string {
  const dir = join(home, 'sessions', encodeURIComponent(cwd), sessionId);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'updates.jsonl');
  writeFileSync(path, `${JSON.stringify({
    timestamp: mtimeMs / 1000,
    params: { sessionId, update: {
      sessionUpdate: 'user_message_chunk', content: { type: 'text', text },
      _meta: { eventId: 'legacy-user', agentTimestampMs: mtimeMs },
    } },
  })}\n`);
  writeFileSync(join(dir, 'summary.json'), JSON.stringify({ info: { id: sessionId, cwd } }));
  utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
  return path;
}

function checkpointNativeRecovery(env: Record<string, any>, journalPath: string, queue: CodexBridgeQueue): void {
  if (!env.codexBridgeRolloutPath || !env.structuredBridgeRecoveryAttempted) return;
  checkpointCodexAdoptTurns(journalPath, env.codexBridgeRolloutPath, queue, env.codexBridgeOffset);
}

function loadRecoveryPrune(env: Record<string, any>): (source: string) => boolean {
  Object.assign(env, {
    antigravityEligibilityRecoveryEvalDepth: 0,
    cliSubmissionInFlight: null, cliSpawnGeneration: 0, cliRestartInProgress: false,
    holdStructuredStartLeasesWhileCliStarting: () => {},
    holdStructuredStartLeasesWhileCliHoldsInput: () => {},
    holdStructuredStartLeaseWhileDriverAwaitsInput: () => {},
    holdStructuredStartLeasesWhileProgramStatusBusy: () => {},
    holdStructuredStartLeasesWhileTraexNativeContinuation: () => {},
    maybeRecoverAntigravityEligibilityFailure: () => 'none',
    pruneExpiredPreStartHeadsAndEmit,
    checkpointCodexAdoptRecovery: () => {},
    rpcTurnOwnerKey: (id: unknown) => JSON.stringify(id),
    rpcLifecycleFailClosedOwners: new Map(),
    clearRpcLifecycleFailClosedOwner: () => false,
    clearAwaitingRpcActivation: () => {},
    deferredFreshRpcTurn: undefined, codexRpcEngine: undefined,
    openCodeOpeningPrompt: undefined,
    preStartDiagnosticReaders: new Map(),
    structuredTurnHasFinalSendEvidence: () => false,
    retireStructuredTurnAttribution: () => {},
    uncollectedTurnsNeedingNotice: () => [],
    structuredTurnsWithSubmitNotice: new Set(),
    inputDeliveryEvidence: { writeStartedAtMs: () => undefined },
    submitActivityEvidenceSince: () => undefined,
    notifyUncollectedStructuredTurns: () => {},
    redriveRejectedStructuredReady: () => {},
    uncollectedStructuredTurnNotice: () => 'expired',
  });
  return loadWorkerFunction<(source: string) => boolean>('pruneExpiredStructuredHeadsAndEmit', env);
}

describe('Grok unified host-native transcript', () => {
  it.each(['host-native', 'migrated-from-renderer-cas'] as const)('reads final text from field 1 under a real WAL writer (%s)', origin => {
    const store = fixture(SID, cwd, origin);
    store.setTurns([{ ...turn('prompt-1', 'hello unified', 'visible answer'), reasoningText: 'private final reasoning' }], 1_800_000_100_000);
    expect(existsSync(`${store.sqlitePath}-wal`)).toBe(true);

    const result = drainGrokUnifiedTranscript(store.sqlitePath, 0, { includePublicActivity: true });
    expect(result.events.map(event => event.kind)).toEqual(['user', 'assistant_final']);
    expect(result.events[0]).toMatchObject({
      kind: 'user', text: 'hello unified', sourceSessionId: SID, timestampMs: 1_800_000_100_000,
    });
    expect(result.events[1]).toMatchObject({
      kind: 'assistant_final', text: 'visible answer', terminalStatus: 'completed', sourceSessionId: SID,
    });
    expect(result.newOffset).toBe(1);
    expect(result.pendingTail).toBe('');
    expect(JSON.stringify(result.events)).not.toContain('private final reasoning');
    expect(drainGrokUnifiedTranscript(store.sqlitePath, result.newOffset).events).toEqual([]);
    expect(grokBridgeSpec.drain(store.sqlitePath, 0, { adoptMode: false, state: undefined }).events)
      .toEqual(result.events);
    expect(grokBridgeSpec.baselineExisting?.(store.sqlitePath)).toEqual({ newOffset: 1, pendingTail: '' });

    // A pinned read transaction must roll back and close, leaving the native
    // writer free to commit the next WAL generation immediately.
    store.setTurns([
      turn('prompt-1', 'hello unified', 'visible answer'),
      turn('prompt-2', 'next question', 'next answer'),
    ]);
    const next = drainGrokUnifiedTranscript(store.sqlitePath, 1);
    expect(next.events.map(event => [event.kind, event.text])).toEqual([
      ['user', 'next question'], ['assistant_final', 'next answer'],
    ]);
    expect(next.newOffset).toBe(2);
  });

  it('holds an unfinished turn even when assistant text is already in model context', () => {
    const store = fixture();
    store.setTurns([turn('prompt-1', 'first', 'one')]);
    const first = drainGrokTranscript(store.sqlitePath, 0);
    expect(first.newOffset).toBe(1);

    store.setTurns([
      turn('prompt-1', 'first', 'one'),
      { ...turn('prompt-2', 'second', 'not yet terminal'), statusCode: null },
    ]);
    const active = drainGrokTranscript(store.sqlitePath, first.newOffset, { includePublicActivity: true });
    expect(active.events.map(event => event.kind)).toEqual(['user']);
    expect(active.newOffset).toBe(1);
    const replay = drainGrokTranscript(store.sqlitePath, active.newOffset, {
      includePublicActivity: true, state: active.state,
    });
    expect(replay.events).toEqual([]);

    store.setTurns([
      turn('prompt-1', 'first', 'one'),
      {
        ...turn('prompt-2', 'second', 'final answer'),
        narrationText: 'I will inspect the file.',
        reasoningText: 'private reasoning must not leak',
        toolCall: {
          callId: 'call-read', toolName: 'Read',
          args: { target_file: 'README.md' }, resultText: 'file contents',
        },
      },
    ]);
    const completed = drainGrokTranscript(store.sqlitePath, active.newOffset, {
      includePublicActivity: true, state: replay.state,
    });
    expect(completed.events.map(event => event.kind)).toEqual([
      'cot', 'cot', 'cot', 'assistant_final',
    ]);
    expect(completed.events.at(-1)).toMatchObject({ text: 'final answer', terminalStatus: 'completed' });
    expect(completed.events.filter(event => event.kind === 'cot').flatMap(event => event.cotEntries ?? [])).toEqual([
      { kind: 'text', text: 'I will inspect the file.' },
      { kind: 'tool_call', id: 'call-read', name: 'Read', args: '{"target_file":"README.md"}', subject: 'README.md' },
      { kind: 'tool_result', id: 'call-read', result: 'file contents' },
    ]);
    expect(JSON.stringify(completed.events)).not.toContain('private reasoning');
    expect(completed.newOffset).toBe(2);
    expect(drainGrokTranscript(store.sqlitePath, 2).events).toEqual([]);
  });

  it.each([[2, 'grok_turn_cancelled'], [3, 'grok_turn_error']] as const)('maps explicit unified terminal failure %s', (statusCode, code) => {
    const store = fixture();
    store.setTurns([{ ...turn('prompt-fail', 'do work', 'partial'), statusCode }]);
    const result = drainGrokTranscript(store.sqlitePath, 0);
    expect(result.events.at(-1)).toMatchObject({
      kind: 'assistant_final', text: 'partial', terminalStatus: 'failed', terminalErrorCode: code,
    });
  });

  it('treats a cancelled turn with a real successor as superseded, not a failure card', () => {
    const store = fixture();
    store.setTurns([
      { ...turn('prompt-old', 'old request', 'old partial'), statusCode: 2 },
      turn('prompt-new', 'new request', 'new answer'),
    ]);
    const result = drainGrokTranscript(store.sqlitePath, 0);
    expect(result.events.map(event => event.kind)).toEqual([
      'user', 'assistant_final', 'user', 'assistant_final',
    ]);
    expect(result.events[1]).toMatchObject({
      text: '', terminalStatus: 'ambiguous', terminalErrorCode: 'grok_turn_cancelled',
    });
    expect(result.events[3]).toMatchObject({
      text: 'new answer', terminalStatus: 'completed', nativeTurnId: 'request-prompt-new',
    });
    expect(result.newOffset).toBe(2);
  });

  it('treats a cancelled turn with an unfinished successor as superseded before the new terminal', () => {
    const store = fixture();
    store.setTurns([
      { ...turn('prompt-old-running', 'old request', 'stale partial'), statusCode: 2 },
      { ...turn('prompt-new-running', 'new request', 'still running'), statusCode: null },
    ]);
    const result = drainGrokTranscript(store.sqlitePath, 0);
    expect(result.events).toMatchObject([
      { kind: 'user', text: 'old request' },
      {
        kind: 'assistant_final', text: '', terminalStatus: 'ambiguous',
        terminalErrorCode: 'grok_turn_cancelled',
      },
      { kind: 'user', text: 'new request' },
    ]);
    expect(result.newOffset).toBe(1);
  });

  it('filters harness-only user blocks without rewriting the literal query', () => {
    const literal = 'explain <system_reminder>as user text</system_reminder>';
    expect(cleanGrokUnifiedUserText(`<user_info>host data</user_info>\n<user_query>\n${literal}\n</user_query>`))
      .toBe(literal);
    expect(cleanGrokUnifiedUserText('<system_reminder>background wake</system_reminder>')).toBe('');
    expect(cleanGrokUnifiedUserText('before<manually_attached_skills>private</manually_attached_skills>after'))
      .toBe('beforeafter');

    const store = fixture();
    store.setTurns([{
      ...turn('prompt-noise', literal, 'clean answer'),
      userParts: [
        { type: 'text', text: '<user_info>host data</user_info>' },
        { type: 'text', text: '<manually_attached_skills>skill data</manually_attached_skills>' },
        { type: 'text', text: `<user_query>\n${literal}\n</user_query>` },
      ],
    }]);
    const result = drainGrokTranscript(store.sqlitePath, 0);
    expect(result.events[0]).toMatchObject({ kind: 'user', text: literal });
  });

  it('uses optional usage timestamps and ignores passive notification turns', () => {
    const store = fixture();
    const endedAt = '2027-01-02T03:04:05.000Z';
    store.setTurns([
      turn('prompt-old', 'old question', 'old answer'),
      { ...turn('wake', 'background wake', 'hidden'), notification: true },
      turn('prompt-new', 'new question', 'new answer'),
    ]);
    store.writeUsage([
      { turnId: 'request-prompt-old', turnNumber: 1, endedAt },
      { turnId: 'request-prompt-new', turnNumber: 3, endedAt: Date.parse(endedAt) + 1000 },
    ]);
    const result = drainGrokTranscript(store.sqlitePath, 0);
    expect(result.events.map(event => [event.kind, event.text])).toEqual([
      ['user', 'old question'], ['assistant_final', 'old answer'],
      ['user', 'new question'], ['assistant_final', 'new answer'],
    ]);
    expect(result.events[0]!.timestampMs).toBe(Date.parse(endedAt));
    expect(result.events.at(-1)!.timestampMs).toBe(Date.parse(endedAt) + 1000);
    expect(result.newOffset).toBe(2);
  });
});

describe('Grok dual-layout discovery and resume', () => {
  it('accepts an empty unified root without letting it shadow non-empty legacy history', () => {
    const store = fixture();
    expect(drainGrokTranscript(store.sqlitePath, 0)).toMatchObject({ events: [], newOffset: 0 });
    expect(baselineGrokUnifiedTranscript(store.sqlitePath)).toEqual({ newOffset: 0, pendingTail: '' });
    expect(grokSessionExists(SID, cwd)).toBe(true);
    expect(grokSessionDirExists(SID, cwd)).toBe(true);
    expect(findGrokTranscriptBySessionId(SID, cwd)).toBe(store.sqlitePath);

    const legacy = writeLegacy(SID, 'legacy prompt', 1_800_000_200_000);
    expect(findGrokTranscriptBySessionId(SID, cwd)).toBe(legacy);

    store.setTurns([turn('prompt-unified', 'unified prompt', 'answer')], 1_800_000_100_000);
    expect(findGrokTranscriptBySessionId(SID, cwd)).toBe(legacy);
    // meta.updatedAtMs, not a host-rewrite mtime, breaks the freshness tie.
    const actualLegacyMtime = statSync(legacy).mtimeMs;
    store.setTurns([turn('prompt-unified', 'unified prompt', 'answer')], actualLegacyMtime);
    expect(findGrokTranscriptBySessionId(SID, cwd)).toBe(store.sqlitePath);
  });

  it('matches unified workspacePaths through a symlinked logical cwd', () => {
    const physical = join(home, 'physical', 'project');
    const logical = join(home, 'logical-project');
    mkdirSync(physical, { recursive: true });
    symlinkSync(physical, logical);
    const store = fixture(SID, physical);
    store.setTurns([turn('prompt-link', 'linked', 'answer')]);
    expect(findGrokTranscriptBySessionId(SID, logical)).toBe(store.sqlitePath);
    expect(findGrokTranscriptBySessionId(SID, join(home, 'other'))).toBeUndefined();
  });

  it('fails closed on a corrupted content-addressed root and retries after repair', () => {
    const store = fixture();
    const originalTurn = turn('prompt-integrity', 'integrity', 'valid answer');
    store.setTurns([originalTurn]);
    const rootHex = JSON.parse(readFileSync(store.metaPath, 'utf8')).latestRootBlobIdHex as string;
    store.db.prepare('UPDATE cursorDiskKV SET value = ? WHERE key = ?')
      .run(Buffer.from('corrupted root bytes'), `agentKv:blob:${rootHex}`);
    expect(drainGrokTranscript(store.sqlitePath, 0)).toMatchObject({
      events: [], newOffset: 0, readKind: 'skip',
    });
    store.setTurns([originalTurn]);
    expect(drainGrokTranscript(store.sqlitePath, 0).events.map(event => event.text))
      .toEqual(['integrity', 'valid answer']);
  });

  it('keeps legacy resume valid and rejects a unified SQLite symlink', () => {
    const legacySid = OTHER_SID;
    const legacy = writeLegacy(legacySid, 'legacy', Date.now());
    expect(grokSessionExists(legacySid, cwd)).toBe(true);
    expect(grokBridgeSpec.baselineExisting?.(legacy)).toBeUndefined();

    const store = fixture();
    store.setTurns([turn('prompt-safe', 'safe', 'answer')]);
    store.close();
    const real = join(store.sessionDir, 'actual.sqlite');
    renameSync(store.sqlitePath, real);
    symlinkSync(real, store.sqlitePath);
    expect(grokSessionExists(SID, cwd)).toBe(false);
    expect(findGrokTranscriptBySessionId(SID, cwd)).toBeUndefined();
    expect(drainGrokTranscript(store.sqlitePath, 0)).toMatchObject({ events: [], newOffset: 0, readKind: 'skip' });
  });

  it('discovers unified sessions for adopt while filtering managed and subagent sessions', async () => {
    const external = fixture(SID);
    external.setTurns([turn('prompt-external', 'external question', 'answer')]);
    const managed = fixture(OTHER_SID);
    managed.setTurns([turn('prompt-managed', '<user_message>managed</user_message><botmux_routing>x</botmux_routing>', 'answer')]);
    const child = fixture('cccccccc-cccc-4ccc-8ccc-cccccccccccc');
    child.setTurns([{
      ...turn('subagent-task-call-1', 'child work', 'child answer'),
      userParts: [
        { type: 'text', text: '<system_reminder>\nYou are running as a subagent under a parent agent.\n</system_reminder>' },
        { type: 'text', text: '<user_query>child work</user_query>' },
      ],
    }]);
    const sessions = await discoverGrokSessions(10);
    expect(sessions.map(session => session.cliSessionId)).toEqual([SID]);
    expect(sessions[0]).toMatchObject({ cwd: resolve(cwd), title: 'external question' });
  });
});

describe('Grok unified worker baseline', () => {
  it('uses settled turns instead of SQLite byte size on a resume attach', () => {
    const store = fixture();
    store.setTurns([
      turn('prompt-history-1', 'old one', 'answer one'),
      turn('prompt-history-2', 'old two', 'answer two'),
    ]);
    const env: Record<string, any> = {
      lastInitConfig: { cliId: 'grok', adoptMode: false },
      structuredBridgeIs: (id: string) => id === 'grok',
      bridgeSpecFor: () => grokBridgeSpec,
      nativeSessionForkPending: () => false,
      baselineJsonlCursor: () => { throw new Error('JSONL byte baseline must not be called'); },
      scanRestartInterruption: () => {},
      structuredBridgeJournalPath: () => undefined,
      codexAdoptJournalPath: () => undefined,
      reconcileAntigravityDaemonStateAfterAttach: () => {},
      codexSubagentLimitTracker: { clear() {} },
      fsWatch: () => ({ close() {} }),
      codexBridgeStartTimer: () => {},
      checkpointStructuredBridgeRecovery: () => {},
      log: vi.fn(),
      existsSync,
    };
    const attach = loadWorkerFunction<(path: string, mode: string) => void>('codexBridgeAttach', env);
    attach(store.sqlitePath, 'baseline-existing');
    expect(env.codexBridgeOffset).toBe(2);
    expect(env.codexBridgePendingTail).toBe('');
    expect(env.codexBridgeBaselineDone).toBe(true);
  });

  it.each([false, true])('defers a torn unified baseline without changing recovery latch=%s', recoveryAttempted => {
    const store = fixture();
    store.setTurns([turn('prompt-retry', 'retry me', 'eventual answer')]);
    let baselineCalls = 0;
    const unavailableSpec = {
      ...grokBridgeSpec,
      baselineExisting: () => {
        baselineCalls++;
        throw new Error('torn meta.json');
      },
    };
    const startTimer = vi.fn();
    const env: Record<string, any> = {
      structuredBridgeRecoveryAttempted: recoveryAttempted,
      lastInitConfig: { cliId: 'grok', adoptMode: false },
      structuredBridgeIs: (id: string) => id === 'grok',
      bridgeSpecFor: () => unavailableSpec,
      grokSessionIdFromPath,
      nativeSessionForkPending: () => false,
      baselineJsonlCursor: () => { throw new Error('JSONL byte baseline must not be called'); },
      scanRestartInterruption: () => {},
      structuredBridgeJournalPath: () => undefined,
      codexAdoptJournalPath: () => undefined,
      reconcileAntigravityDaemonStateAfterAttach: () => {},
      codexSubagentLimitTracker: { clear() {} },
      fsWatch: () => ({ close() {} }),
      codexBridgeStartTimer: startTimer,
      checkpointStructuredBridgeRecovery: () => {},
      log: vi.fn(),
      existsSync,
    };
    const attach = loadWorkerFunction<(path: string, mode: string) => void>('codexBridgeAttach', env);
    expect(() => attach(store.sqlitePath, 'baseline-existing')).not.toThrow();
    expect(baselineCalls).toBe(1);
    expect(env.codexBridgeRolloutPath).toBeUndefined();
    expect(env.codexBridgePendingSessionId).toBe(SID);
    expect(env.piPendingSessionAttachMode).toBe('baseline-existing');
    expect(env.codexBridgeBaselineDone).toBe(false);
    expect(env.structuredBridgeRecoveryAttempted).toBe(recoveryAttempted);
    expect(startTimer).toHaveBeenCalledOnce();
  });

  it.each(['drain', 'ingest'] as const)('retries the same journal after a deferred recovery %s failure', failureAt => {
    let now = Date.now();
    const store = fixture();
    store.setTurns([turn('prompt-recovery-retry', 'recover me', 'recovered answer')], now);
    const journalPath = join(home, 'structured-journal.json');
    const previous = new CodexBridgeQueue(() => now);
    previous.mark('om_recover', 'recover me', now - 1_000, undefined, {
      jsonlPath: store.sqlitePath,
      offsetAtMark: 0,
    });
    checkpointCodexAdoptTurns(journalPath, store.sqlitePath, previous);

    const queue = new CodexBridgeQueue(() => now);
    let drainCalls = 0;
    let ingestCalls = 0;
    let journalReads = 0;
    const ingest = queue.ingest.bind(queue);
    queue.ingest = ((...args: Parameters<CodexBridgeQueue['ingest']>) => {
      ingestCalls++;
      if (failureAt === 'ingest' && ingestCalls === 1) throw new Error('transient queue ingest failure');
      return ingest(...args);
    }) as CodexBridgeQueue['ingest'];
    const env: Record<string, any> = {
      lastInitConfig: { cliId: 'grok', adoptMode: false },
      structuredBridgeIs: (id: string) => id === 'grok',
      bridgeSpecFor: () => grokBridgeSpec,
      grokSessionIdFromPath,
      nativeSessionForkPending: () => false,
      baselineJsonlCursor: () => { throw new Error('JSONL byte baseline must not be called'); },
      scanRestartInterruption: () => {},
      structuredBridgeJournalPath: () => journalPath,
      codexAdoptJournalPath: () => undefined,
      reconcileAntigravityDaemonStateAfterAttach: () => {},
      codexSubagentLimitTracker: { clear() {} },
      fsWatch: () => ({ close() {} }),
      codexBridgeStartTimer: () => {},
      checkpointStructuredBridgeRecovery: () => checkpointNativeRecovery(env, journalPath, queue),
      log: vi.fn(),
      existsSync,
      statSync,
      readBridgeTurnJournal: (path: string) => {
        journalReads++;
        return readBridgeTurnJournal(path);
      },
      selectRestorableBridgeTurns,
      antigravityScheduledEntriesForAttach: () => [],
      planBridgeTurnRecovery,
      structuredBridgeIngestPath: (path: string, offset: number) => {
        drainCalls++;
        if (failureAt === 'drain' && drainCalls === 1) throw new Error('transient SQLite snapshot failure');
        return drainGrokUnifiedTranscript(path, offset);
      },
      restoreCodexAdoptTurns,
      codexBridgeQueue: queue,
      reapplyAntigravityScheduledFireRouting: () => {},
      selectStaleRestoredJournalTurns,
      shouldSynthesizeJournalInterruption: () => false,
      emitReadyCodexTurns: () => {},
      idleDetector: { fireIdle: vi.fn() },
      refreshActiveRuntimeContract: () => {},
      send: vi.fn(),
    };
    const attach = loadWorkerFunction<(path: string, mode: string) => void>('codexBridgeAttach', env);

    attach(store.sqlitePath, 'baseline-existing');
    expect(env.codexBridgeBaselineDone).toBe(false);
    expect(env.structuredBridgeRecoveryAttempted).toBe(false);
    expect(drainCalls).toBe(1);
    expect(queue.drainEmittable()).toEqual([]);

    now += 21_000;
    loadRecoveryPrune(env)('deferred recovery test tick');
    expect(env.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_input_superseded' }));
    expect(readBridgeTurnJournal(journalPath).map(entry => entry.turnId)).toEqual(['om_recover']);
    expect(queue.peek().map(turn => turn.turnId)).toEqual(failureAt === 'ingest' ? ['om_recover'] : []);

    attach(store.sqlitePath, 'baseline-existing');
    expect(drainCalls).toBe(2);
    expect(ingestCalls).toBe(failureAt === 'ingest' ? 2 : 1);
    expect(journalReads).toBeGreaterThan(1);
    expect(env.codexBridgeOffset).toBe(1);
    expect(env.codexBridgeBaselineDone).toBe(true);
    expect(queue.drainEmittable()).toMatchObject([{
      turnId: 'om_recover', finalText: 'recovered answer', terminalStatus: 'completed',
    }]);
    expect(env.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'user_notify' }));
    expect(env.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_input_superseded' }));
  });

  it('defers a real skip recovery snapshot without expiring its journal owner', () => {
    let now = Date.now();
    const store = fixture();
    const nativeTurn = turn('prompt-skip-retry', 'recover me', 'recovered answer');
    store.setTurns([nativeTurn], now);
    const journalPath = join(home, 'skip-journal.json');
    const previous = new CodexBridgeQueue(() => now);
    previous.mark('om_skip', 'recover me', now - 1_000, undefined, {
      jsonlPath: store.sqlitePath,
      offsetAtMark: 0,
    });
    checkpointCodexAdoptTurns(journalPath, store.sqlitePath, previous);

    const queue = new CodexBridgeQueue(() => now);
    let corruptOnNextDrain = true;
    let drainResult: ReturnType<typeof drainGrokUnifiedTranscript> | undefined;
    const spec = {
      ...grokBridgeSpec,
      baselineExisting: (path: string) => {
        const cursor = baselineGrokUnifiedTranscript(path);
        if (corruptOnNextDrain) {
          corruptOnNextDrain = false;
          const rootHex = JSON.parse(readFileSync(store.metaPath, 'utf8')).latestRootBlobIdHex as string;
          store.db.prepare('UPDATE cursorDiskKV SET value = ? WHERE key = ?')
            .run(Buffer.from('torn root'), `agentKv:blob:${rootHex}`);
        }
        return cursor;
      },
    };
    const env: Record<string, any> = {
      lastInitConfig: { cliId: 'grok', adoptMode: false },
      structuredBridgeIs: (id: string) => id === 'grok',
      bridgeSpecFor: () => spec,
      grokSessionIdFromPath,
      nativeSessionForkPending: () => false,
      baselineJsonlCursor: () => { throw new Error('JSONL byte baseline must not be called'); },
      scanRestartInterruption: () => {},
      structuredBridgeJournalPath: () => journalPath,
      codexAdoptJournalPath: () => undefined,
      reconcileAntigravityDaemonStateAfterAttach: () => {},
      codexSubagentLimitTracker: { clear() {} },
      fsWatch: () => ({ close() {} }),
      codexBridgeStartTimer: () => {},
      checkpointStructuredBridgeRecovery: () => checkpointNativeRecovery(env, journalPath, queue),
      log: vi.fn(),
      existsSync,
      statSync,
      readBridgeTurnJournal,
      selectRestorableBridgeTurns,
      antigravityScheduledEntriesForAttach: () => [],
      planBridgeTurnRecovery,
      structuredBridgeIngestPath: (path: string, offset: number) => {
        drainResult = drainGrokUnifiedTranscript(path, offset);
        return drainResult;
      },
      restoreCodexAdoptTurns,
      codexBridgeQueue: queue,
      reapplyAntigravityScheduledFireRouting: () => {},
      selectStaleRestoredJournalTurns,
      shouldSynthesizeJournalInterruption: () => false,
      emitReadyCodexTurns: () => {},
      idleDetector: { fireIdle: vi.fn() },
      refreshActiveRuntimeContract: () => {},
      send: vi.fn(),
    };
    const attach = loadWorkerFunction<(path: string, mode: string) => void>('codexBridgeAttach', env);

    attach(store.sqlitePath, 'baseline-existing');
    expect(drainResult?.readKind).toBe('skip');
    expect(env.codexBridgeBaselineDone).toBe(false);
    expect(env.structuredBridgeRecoveryAttempted).toBe(false);
    expect(env.codexBridgeRolloutPath).toBeUndefined();
    expect(queue.peek()).toEqual([]);

    now += 21_000;
    loadRecoveryPrune(env)('deferred skip test tick');
    expect(env.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'turn_input_superseded' }));
    expect(readBridgeTurnJournal(journalPath).map(entry => entry.turnId)).toEqual(['om_skip']);

    store.setTurns([nativeTurn], now + 1_000);
    attach(store.sqlitePath, 'baseline-existing');
    expect(env.codexBridgeBaselineDone).toBe(true);
    expect(env.codexBridgeOffset).toBe(1);
    expect(queue.drainEmittable()).toMatchObject([{
      turnId: 'om_skip', finalText: 'recovered answer', terminalStatus: 'completed',
    }]);
  });

  it('keeps baseline-existing across consecutive deferred late retries', () => {
    const store = fixture();
    store.setTurns([turn('prompt-retry-forever', 'still pending', 'eventual answer')]);
    let baselineCalls = 0;
    let tick = () => {};
    const modes: string[] = [];
    const unavailableSpec = {
      ...grokBridgeSpec,
      baselineExisting: () => {
        baselineCalls++;
        throw new Error('meta still torn');
      },
    };
    const env: Record<string, any> = {
      lastInitConfig: { cliId: 'grok', adoptMode: false, workingDir: cwd },
      structuredBridgeIs: (id: string) => id === 'grok',
      bridgeSpecFor: () => unavailableSpec,
      grokSessionIdFromPath,
      nativeSessionForkPending: () => false,
      baselineJsonlCursor: () => { throw new Error('JSONL byte baseline must not be called'); },
      scanRestartInterruption: () => {},
      structuredBridgeJournalPath: () => undefined,
      codexAdoptJournalPath: () => undefined,
      reconcileAntigravityDaemonStateAfterAttach: () => {},
      codexSubagentLimitTracker: { clear() {} },
      fsWatch: () => ({ close() {} }),
      checkpointStructuredBridgeRecovery: () => {},
      log: vi.fn(),
      existsSync,
      setInterval: (callback: () => void) => {
        tick = callback;
        return { fakeTimer: true };
      },
      codexBridgePendingSessionId: SID,
      piPendingSessionAttachMode: 'baseline-existing',
      codexBridgeBaselineDone: false,
      resolveFileBridgePath: () => store.sqlitePath,
      bridgeNativeSessionDir: () => undefined,
      codexBridgeUsesSplitLiveAttach: () => false,
      maybeFollowGrokSessionRotationViaPid: () => {},
      maybeFollowCodebuddySessionRotation: () => {},
      maybeFollowTraexSessionRotationViaPid: () => {},
      maybeFollowOmpTranscriptRotation: () => {},
      maybeFollowEbsdTranscriptRotation: () => {},
      maybeFollowPiSessionRotation: () => {},
      maybeFollowCodexRolloutRotation: () => {},
      codexBridgeIngest: () => {},
      maybeFlushOmpTrailingFinalOnQuietTick: () => {},
      maybeFlushAntigravityTrailingFinalOnQuietTick: () => {},
      pruneExpiredStructuredHeadsAndEmit: () => {},
      isPromptReady: false,
    };
    const realAttach = loadWorkerFunction<(path: string, mode: string, offset?: number) => void>('codexBridgeAttach', env);
    env.codexBridgeAttach = (path: string, mode: string, offset?: number) => {
      modes.push(mode);
      realAttach(path, mode, offset);
    };
    const startTimer = loadWorkerFunction<() => void>('codexBridgeStartTimer', env);
    env.codexBridgeStartTimer = startTimer;
    startTimer();
    tick();
    tick();
    tick();
    expect(modes).toEqual(['baseline-existing', 'baseline-existing', 'baseline-existing']);
    expect(baselineCalls).toBe(3);
    expect(env.piPendingSessionAttachMode).toBe('baseline-existing');
    expect(env.codexBridgePendingSessionId).toBe(SID);
    expect(env.codexBridgeBaselineDone).toBe(false);
  });
});

describe('Grok unified PID and lease binding', () => {
  it('uses the lease client pid even though the TUI has no session fd', async () => {
    const store = fixture();
    store.setTurns([
      turn('prompt-lease', 'leased', 'answer'),
      {
        ...turn('subagent-task-completion-notice', 'background notice', 'hidden'),
        notification: true,
      },
    ]);
    store.close();
    store.writeLease(999_999, process.pid);
    expect(findGrokSessionByPid(process.pid, cwd)).toEqual({ sessionId: SID, updatesPath: store.sqlitePath });
    expect(resolveFileBridgePath('grok', { pid: process.pid, cwd })).toBe(store.sqlitePath);
    expect(grokSessionIdFromPath(store.sqlitePath)).toBe(SID);
    expect(grokSessionIdFromPath(`${store.sqlitePath}-wal`)).toBe(SID);
    expect((await discoverGrokSessions(10)).map(session => session.cliSessionId)).toContain(SID);
  });

  it('filters a shared daemon lease set by workspace and excludes subagents', () => {
    const parent = fixture();
    parent.setTurns([turn('prompt-parent', 'parent', 'answer')]);
    parent.close();
    const otherCwd = join(home, 'other-workspace');
    mkdirSync(otherCwd);
    const other = fixture(OTHER_SID, otherCwd);
    other.setTurns([turn('prompt-other', 'other', 'answer')]);
    other.close();
    parent.writeLease(process.pid, 999_999);
    other.writeLease(process.pid, 999_999);
    expect(findGrokSessionByPid(process.pid, cwd)?.sessionId).toBe(SID);
    expect(findGrokSessionByPid(process.pid, otherCwd)?.sessionId).toBe(OTHER_SID);
    expect(findGrokSessionByPid(process.pid)).toBeUndefined();

    const child = fixture('cccccccc-cccc-4ccc-8ccc-cccccccccccc');
    child.setTurns([{
      ...turn('subagent-task-call-1', 'child', 'answer'),
      userParts: [{ type: 'text', text: '<system_reminder>You are running as a subagent under a parent agent.</system_reminder><user_query>child</user_query>' }],
    }]);
    child.close();
    child.writeLease(process.pid, 999_999);
    expect(findGrokSessionByPid(process.pid, cwd)?.sessionId).toBe(SID);
  });

  it('reads a session fd held by the TUI process itself', () => {
    const store = fixture();
    store.setTurns([turn('prompt-fd', 'fd', 'answer')]);
    store.close();
    const fd = openSync(store.sqlitePath, 'r');
    try {
      expect(findGrokSessionByPid(process.pid, cwd)).toEqual({ sessionId: SID, updatesPath: store.sqlitePath });
    } finally {
      closeSync(fd);
    }
  });

  it.skipIf(process.platform !== 'linux')('follows an agent-host child process holding the SQLite fd', async () => {
    const store = fixture();
    store.setTurns([turn('prompt-child', 'child fd', 'answer')]);
    store.close();
    const child = spawnTsEvalWithRepoImports(`
      import { openSync } from 'node:fs';
      const fd = openSync(${JSON.stringify(store.sqlitePath)}, 'r');
      process.stdout.write('ready\\n');
      process.stdin.on('data', () => {});
      process.on('disconnect', () => process.exit(0));
    `, { stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('child fd fixture did not start')), 5000);
        timer.unref?.();
      });
      try {
        await Promise.race([once(child.stdout!, 'data'), timeout]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      expect(child.pid).toBeGreaterThan(0);
      // The test process plays the TUI parent; its direct child holds only the
      // agent-host session fd and no lease file is needed for this binding.
      expect(findGrokSessionByPid(process.pid, cwd)).toEqual({ sessionId: SID, updatesPath: store.sqlitePath });
    } finally {
      child.kill('SIGKILL');
      await once(child, 'exit').catch(() => []);
    }
  });
});
