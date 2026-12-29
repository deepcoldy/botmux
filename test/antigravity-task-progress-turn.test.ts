import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as registry from '../src/bot-registry.js';
import { getDaemonStreamingCardUsageSnapshot } from '../src/core/worker-pool.js';
import { noteTurnStarted } from '../src/core/turn-outcome.js';
import type { DaemonSession } from '../src/core/types.js';
import { readSessionTaskProgress, __resetTaskProgressCacheForTest } from '../src/services/session-task-progress.js';
import { __resetTodoStateCacheForTest } from '../src/services/todo-state.js';
import { __resetTranscriptResolverCacheForTest } from '../src/services/transcript-resolver.js';

const previousHome = process.env.HOME;
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'antigravity-task-progress-turn-'));
  process.env.HOME = root;
  __resetTodoStateCacheForTest();
  __resetTaskProgressCacheForTest();
  __resetTranscriptResolverCacheForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  __resetTodoStateCacheForTest();
  __resetTaskProgressCacheForTest();
  __resetTranscriptResolverCacheForTest();
  rmSync(root, { recursive: true, force: true });
});

function transcript(sessionId: string) {
  const logs = join(root, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const path = join(logs, 'transcript_full.jsonl');
  const append = (entry: unknown) => appendFileSync(path, JSON.stringify(entry) + '\n');
  const plan = (status: string, created_at: string, stepIndex?: number) => append({
    type: 'PLANNER_RESPONSE', created_at,
    ...(stepIndex === undefined ? {} : { step_index: stepIndex }),
    tool_calls: [{ name: 'update_steps', args: { steps: JSON.stringify([1, 2, 3].map(n => ({ title: `Review ${n}`, status }))) } }],
  });
  return { path, append, plan };
}

function legacyCard(sessionId: string, opts: { receivedAtMs?: number; startedAtMs?: number } = {}) {
  vi.spyOn(registry, 'getBot').mockImplementation(() => ({
    config: {
      cliId: 'antigravity', taskProgressInCard: true, cotEnabled: true, noCotChats: [],
      ...(opts.receivedAtMs === undefined ? {} : { showReplyTiming: true }),
    },
  }) as any);
  const ds = {
    chatId: 'oc_chat', larkAppId: 'app_test', currentTurnId: 'om_new', workerGeneration: 1,
    session: { cliId: 'antigravity', sessionId: `agy-${sessionId}`, cliSessionId: sessionId, rootMessageId: 'om_root', status: 'active' },
    replyExecutionStarts: new Map(),
    turnReceivedAtMs: opts.receivedAtMs === undefined ? undefined : new Map([['om_new', opts.receivedAtMs]]),
  } as unknown as DaemonSession;
  if (opts.startedAtMs !== undefined) noteTurnStarted(ds, 'om_new', opts.startedAtMs);
  return {
    ds,
    snapshot: () => getDaemonStreamingCardUsageSnapshot(ds, 'antigravity'),
  };
}

it('hides an old completed plan on the default legacy card before execution starts', () => {
  const sessionId = '01234567-89ab-4def-8123-456789abce21';
  const h = transcript(sessionId);
  const card = legacyCard(sessionId, { startedAtMs: Date.parse('2026-12-29T03:21:19.817Z') });
  h.plan('done', '2026-12-28T13:42:20Z');

  expect(card.snapshot().taskProgress?.todos).toBeUndefined();
});

it('does not attribute a queued predecessor completion written after the new receipt to the new card', () => {
  const sessionId = '01234567-89ab-4def-8123-456789abce22';
  const receivedAtMs = Date.parse('2026-12-29T03:21:19.000Z');
  const h = transcript(sessionId);
  const card = legacyCard(sessionId, { receivedAtMs, startedAtMs: receivedAtMs });
  h.append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 1, created_at: '2026-12-29T03:21:17Z', content: '<USER_REQUEST>old</USER_REQUEST>' });
  h.plan('in_progress', '2026-12-29T03:21:18Z', 2);
  expect(card.snapshot().taskProgress?.todos?.remaining).toBe(3);

  h.plan('done', '2026-12-29T03:21:19.500Z', 4);
  expect(card.snapshot().taskProgress?.todos).toBeUndefined();

  h.append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 5, created_at: '2026-12-29T03:21:20Z', content: '<USER_REQUEST>new</USER_REQUEST>' });
  h.plan('done', '2026-12-29T03:21:21Z', 6);
  expect(card.snapshot().taskProgress?.todos?.done).toBe(3);
});

it('hides a completed lower-step plan after a newer input on a cold read without changing the dashboard read', () => {
  const sessionId = '01234567-89ab-4def-8123-456789abce23';
  const session = { sessionId: 'agy-cold', cliId: 'antigravity' as const, cliSessionId: sessionId };
  const h = transcript(sessionId);
  h.append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 1, created_at: '2026-12-29T03:21:18Z', content: '<USER_REQUEST>old</USER_REQUEST>' });
  h.plan('in_progress', '2026-12-29T03:21:18Z', 2);
  h.append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 5, created_at: '2026-12-29T03:21:19Z', content: '<USER_REQUEST>new</USER_REQUEST>' });
  h.plan('done', '2026-12-29T03:21:19Z', 4);

  expect(readSessionTaskProgress({ ...session, turnReceivedAtMs: Date.parse('2026-12-29T03:21:19.817Z') }).todos).toBeNull();
  expect(readSessionTaskProgress(session).todos?.done).toBe(3);
});

it('keeps the newer-input boundary through incremental reads and accepts a subsequent current-turn plan', () => {
  const sessionId = '01234567-89ab-4def-8123-456789abce24';
  const session = { sessionId: 'agy-incremental', cliId: 'antigravity' as const, cliSessionId: sessionId };
  const turn = { ...session, turnReceivedAtMs: Date.parse('2026-12-29T03:21:19.817Z') };
  const h = transcript(sessionId);
  h.append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 1, created_at: '2026-12-29T03:21:18Z', content: '<USER_REQUEST>old</USER_REQUEST>' });
  h.plan('in_progress', '2026-12-29T03:21:18Z', 2);
  expect(readSessionTaskProgress(turn).todos?.remaining).toBe(3);

  h.append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 5, created_at: '2026-12-29T03:21:19Z', content: '<USER_REQUEST>new</USER_REQUEST>' });
  h.plan('done', '2026-12-29T03:21:19Z', 4);
  expect(readSessionTaskProgress(turn).todos).toBeNull();
  expect(readSessionTaskProgress(session).todos?.done).toBe(3);

  h.plan('done', '2026-12-29T03:21:20Z', 6);
  const live = { ...turn, turnStartedAtMs: Date.parse('2026-12-29T03:21:20.100Z'), turnNativeInputObserved: true };
  expect(readSessionTaskProgress(live).todos?.done).toBe(3);
});

it('shows a current same-second completed plan only after exact native input proof', () => {
  const sessionId = '01234567-89ab-4def-8123-456789abce25';
  const receivedAtMs = Date.parse('2026-12-29T03:21:19.817Z');
  const executionAtMs = Date.parse('2026-12-29T03:21:19.897Z');
  const h = transcript(sessionId);
  const card = legacyCard(sessionId, { receivedAtMs, startedAtMs: receivedAtMs });
  h.append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 5, created_at: '2026-12-29T03:21:19Z', content: '<USER_REQUEST>current</USER_REQUEST>' });
  h.plan('done', '2026-12-29T03:21:19Z', 6);

  expect(card.snapshot().taskProgress?.todos).toBeUndefined();
  card.ds.replyExecutionStarts = new Map([
    [JSON.stringify(['om_new', null]), { startedAtMs: executionAtMs, firstStartedAtMs: executionAtMs, workerGeneration: 1 }],
  ]);
  // Execution starts before the literal CLI write and must not resolve ownership alone.
  expect(card.snapshot().taskProgress?.todos).toBeUndefined();
  card.ds.turnNativeTurnIds = new Map([['om_new', 'native-user-step-5']]);
  expect(card.snapshot().taskProgress?.todos?.done).toBe(3);
  __resetTodoStateCacheForTest();
  __resetTranscriptResolverCacheForTest();
  expect(card.snapshot().taskProgress?.todos?.done).toBe(3);
});

it('does not revive a predecessor plan with execution but without current native input proof', () => {
  const sessionId = '01234567-89ab-4def-8123-456789abce30';
  const receivedAtMs = Date.parse('2026-12-29T03:21:19.100Z');
  const executionAtMs = Date.parse('2026-12-29T03:21:19.850Z');
  const h = transcript(sessionId);
  const card = legacyCard(sessionId, { receivedAtMs, startedAtMs: receivedAtMs });
  h.append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 1, created_at: '2026-12-29T03:21:19Z', content: '<USER_REQUEST>old</USER_REQUEST>' });
  h.plan('done', '2026-12-29T03:21:19.900Z', 4);
  expect(card.snapshot().taskProgress?.todos).toBeUndefined();

  card.ds.replyExecutionStarts = new Map([
    [JSON.stringify(['om_new', null]), { startedAtMs: executionAtMs, firstStartedAtMs: executionAtMs, workerGeneration: 1 }],
  ]);
  expect(card.snapshot().taskProgress?.todos).toBeUndefined();
  __resetTodoStateCacheForTest();
  __resetTranscriptResolverCacheForTest();
  expect(card.snapshot().taskProgress?.todos).toBeUndefined();

  h.append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 5, created_at: '2026-12-29T03:21:20Z', content: '<USER_REQUEST>current</USER_REQUEST>' });
  h.plan('done', '2026-12-29T03:21:20.200Z', 6);
  card.ds.turnNativeTurnIds = new Map([['om_new', 'native-user-step-5']]);
  expect(card.snapshot().taskProgress?.todos?.done).toBe(3);
});

it('uses the observed execution start to exclude a predecessor plan written after receipt', () => {
  const sessionId = '01234567-89ab-4def-8123-456789abce29';
  const session = { sessionId: 'agy-execution-boundary', cliId: 'antigravity' as const, cliSessionId: sessionId };
  const turn = {
    ...session,
    turnReceivedAtMs: Date.parse('2026-12-29T03:21:19.000Z'),
    turnStartedAtMs: Date.parse('2026-12-29T03:21:20.000Z'),
    turnNativeInputObserved: true,
  };
  const h = transcript(sessionId);
  h.append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 1, created_at: '2026-12-29T03:21:19Z', content: '<USER_REQUEST>old</USER_REQUEST>' });
  h.plan('done', '2026-12-29T03:21:19.900Z', 4);
  expect(readSessionTaskProgress(turn).todos).toBeNull();

  h.append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 5, created_at: '2026-12-29T03:21:20.100Z', content: '<USER_REQUEST>current</USER_REQUEST>' });
  h.plan('done', '2026-12-29T03:21:20.200Z', 6);
  expect(readSessionTaskProgress(turn).todos?.done).toBe(3);
});

it.each([
  { label: 'sub-second admission', receivedAtMs: Date.parse('2026-12-29T03:21:19.817Z') },
  { label: 'exact-second admission equality', receivedAtMs: Date.parse('2026-12-29T03:21:19.000Z') },
])('hides a predecessor completion when its same-second input cannot prove current ownership: $label', ({ receivedAtMs }) => {
  const sessionId = '01234567-89ab-4def-8123-456789abce26';
  const session = { sessionId: 'agy-ambiguous', cliId: 'antigravity' as const, cliSessionId: sessionId };
  const turn = { ...session, turnReceivedAtMs: receivedAtMs };
  const h = transcript(sessionId);
  h.append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 1, created_at: '2026-12-29T03:21:19Z', content: '<USER_REQUEST>old</USER_REQUEST>' });
  expect(readSessionTaskProgress(turn).todos).toBeNull();
  h.plan('done', '2026-12-29T03:21:19.900Z', 4);
  expect(readSessionTaskProgress(turn).todos).toBeNull();

  __resetTodoStateCacheForTest();
  __resetTranscriptResolverCacheForTest();
  expect(readSessionTaskProgress(turn).todos).toBeNull();
});

it('recognizes a stepped current plan whose physical append precedes its owning input', () => {
  const sessionId = '01234567-89ab-4def-8123-456789abce27';
  const session = { sessionId: 'agy-plan-first', cliId: 'antigravity' as const, cliSessionId: sessionId };
  const turn = { ...session, turnReceivedAtMs: Date.parse('2026-12-29T03:21:19.817Z'), turnNativeInputObserved: true };
  const h = transcript(sessionId);
  h.plan('done', '2026-12-29T03:21:19.900Z', 6);
  h.append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 5, created_at: '2026-12-29T03:21:20Z', content: '<USER_REQUEST>current</USER_REQUEST>' });
  expect(readSessionTaskProgress(turn).todos?.done).toBe(3);
  expect(readSessionTaskProgress(session).todos?.done).toBe(3);

  __resetTodoStateCacheForTest();
  __resetTranscriptResolverCacheForTest();
  expect(readSessionTaskProgress(turn).todos?.done).toBe(3);
});

it('does not let delayed older snapshots displace an established newer scoped plan', () => {
  const sessionId = '01234567-89ab-4def-8123-456789abce28';
  const session = { sessionId: 'agy-logical-latest', cliId: 'antigravity' as const, cliSessionId: sessionId };
  const turn = { ...session, turnReceivedAtMs: Date.parse('2026-12-29T03:21:18.817Z'), turnNativeInputObserved: true };
  const h = transcript(sessionId);
  h.append({ type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 5, created_at: '2026-12-29T03:21:19Z', content: '<USER_REQUEST>current</USER_REQUEST>' });
  h.plan('done', '2026-12-29T03:21:19.100Z', 6);
  expect(readSessionTaskProgress(turn).todos?.done).toBe(3);

  h.plan('done', '2026-12-29T03:21:19.200Z', 4);
  expect(readSessionTaskProgress(turn).todos?.done).toBe(3);
  h.plan('in_progress', '2026-12-29T03:21:19.300Z', 3);
  expect(readSessionTaskProgress(turn).todos?.done).toBe(3);
  // The unscoped dashboard still follows the latest physical append.
  expect(readSessionTaskProgress(session).todos?.remaining).toBe(3);

  __resetTodoStateCacheForTest();
  __resetTranscriptResolverCacheForTest();
  expect(readSessionTaskProgress(turn).todos?.done).toBe(3);
  expect(readSessionTaskProgress(session).todos?.remaining).toBe(3);
});
