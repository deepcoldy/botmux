import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BridgeTurnQueue, CLI_QUEUE_HOLD_MAX_MS, makeFingerprint, normaliseForFingerprint } from '../src/services/bridge-turn-queue.js';
import { sanitizeClaudeInput } from '../src/adapters/cli/claude-code.js';
import { appendBridgeTurnJournalEntry, BridgeRestoreGate, clearBridgeTurnJournal, planBridgeTurnRecovery, readBridgeTurnJournal, removeBridgeTurnJournalEntry, selectRestorableBridgeTurns, writeBridgeTurnJournal } from '../src/services/bridge-turn-journal.js';
import { drainTranscript, splitTranscriptEventsByCutoff, type TranscriptEvent } from '../src/services/claude-transcript.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const origin = Date.parse('2026-12-11T01:00:00Z');
const ttl = 120_000;
const text = 'Keep this exact pending request attributable';
const roots: string[] = [];
const iso = (offset: number) => new Date(origin + offset).toISOString();
const duration = (uuid: string, offset: number, extra: Partial<TranscriptEvent> = {}): TranscriptEvent => ({ type: 'system', subtype: 'turn_duration', uuid, timestamp: iso(offset), ...extra });
const user = (uuid: string, content: string, offset: number, parentUuid?: string): TranscriptEvent => ({ type: 'user', uuid, timestamp: iso(offset), parentUuid, message: { role: 'user', content } });
const answer = (uuid: string, offset: number, parentUuid?: string): TranscriptEvent => ({ type: 'assistant', uuid, timestamp: iso(offset), parentUuid, message: { role: 'assistant', content: [{ type: 'text', text: 'Exact answer' }], stop_reason: 'end_turn' } });

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(origin); });
afterEach(() => { roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); vi.useRealTimers(); });

function pending(at = origin, attempt?: number) {
  const q = new BridgeTurnQueue();
  q.mark('pending', makeFingerprint(text), at, text, attempt);
  return q;
}

function persisted(events: TranscriptEvent[], options: { attempt?: number; markAt?: number; text?: string } = {}) {
  const inputText = options.text ?? text;
  const root = mkdtempSync(join(tmpdir(), 'restart-grace-review-'));
  roots.push(root);
  const journal = join(root, 'turns.json');
  const transcript = join(root, 'native.jsonl');
  writeFileSync(transcript, events.map(event => JSON.stringify(event) + '\n').join(''));
  appendBridgeTurnJournalEntry(journal, { turnId: 'pending', markTimeMs: options.markAt ?? origin,
    fingerprint: makeFingerprint(inputText), contentNormalized: normaliseForFingerprint(inputText), dispatchAttempt: options.attempt,
    jsonlPath: transcript, offsetAtMark: 0 });
  function restore(options: { gate?: BridgeRestoreGate; cliStarted?: number } = {}) {
    const q = new BridgeTurnQueue();
    const scope: Record<string, any> = {
      bridgeRestoreGate: options.gate ?? new BridgeRestoreGate(), bridgeTurnJournalFilePath: () => journal,
      bridgeJsonlPath: transcript, bridgeLiveCliStartedAtMs: options.cliStarted,
      readBridgeTurnJournal, selectRestorableBridgeTurns, writeBridgeTurnJournal, clearBridgeTurnJournal,
      statSync, planBridgeTurnRecovery, drainTranscript, splitTranscriptEventsByCutoff,
      bridgeQueue: q, rememberTurnLinkRefMode: vi.fn(), backgroundTaskTracker: { liveSinceMsValue: () => 0 },
      observeModelFallbackEvents: vi.fn(), log: vi.fn(), send: vi.fn(),
    };
    const restored = loadWorkerFunction('tryRestoreInterruptedBridgeTurns', scope)();
    return { q, restored, scope };
  }
  return { journal, transcript, restore };
}

describe('independent restart grace review', () => {
  it('rebuilds the sanitized exact variant from a persisted raw journal mark', () => {
    const raw = '查卡片\u2061\u2062正文\u2064' + '\u2063'.repeat(13);
    const recorded = raw.replace(/[\u2060-\u2064]/g, '');
    expect(sanitizeClaudeInput(raw)).toBe(recorded);
    const wrapped = `<pasted_content id="paste-restart">\n${recorded}\n</pasted_content id="paste-restart">`;
    const h = persisted([
      user('restart-cleaned-user', wrapped, 1_000),
      answer('restart-cleaned-answer', 2_000, 'restart-cleaned-user'),
      duration('restart-cleaned-duration', 3_000),
    ], { text: raw });

    const { q, restored } = h.restore();
    expect(restored).toBe(true);
    const ready = q.drainEmittable({ explicitTerminalOnly: true });
    expect(ready.map(turn => turn.turnId)).toEqual(['pending']);
    expect(ready[0]).toMatchObject({
      restoredFromJournal: true, exactContentMatch: true,
      assistantUuids: ['restart-cleaned-answer'],
    });
    expect(ready[0]?.isLocal).not.toBe(true);
  });

  it('keeps the latest native boundary when older markers arrive after a newer one', () => {
    const q = pending();
    vi.setSystemTime(origin + 400_000);
    q.ingest([duration('new-end', 300_000), duration('old-end', 200_000)]);
    expect(q.pruneExpired(ttl)).toEqual([]);
    expect(q.peek().find(t => t.turnId === 'pending')?.started).toBe(false);
    expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
    vi.setSystemTime(origin + 300_000 + ttl + 1);
    expect(q.pruneExpired(ttl).map(t => t.turnId)).toEqual(['pending']);
  });

  it.each(['same-uuid', 'same-time-new-uuid'] as const)('does not renew a repeated boundary with %s', kind => {
    const q = pending();
    vi.setSystemTime(origin + 300_000);
    q.ingest([duration('end', 300_000)]);
    vi.setSystemTime(origin + 300_000 + ttl + 1);
    q.ingest([duration(kind === 'same-uuid' ? 'end' : 'end-copy', kind === 'same-uuid' ? 410_000 : 300_000)]);
    expect(q.pruneExpired(ttl).map(t => t.turnId)).toEqual(['pending']);
  });

  it('reconstructs a fixed deadline from unsorted journal replay on every restart', () => {
    const h = persisted([duration('new-end', 300_000), duration('old-end', 200_000), duration('duplicate-time', 300_000)]);
    for (const elapsed of [300_000, 370_000, 419_999, 420_000]) {
      vi.setSystemTime(origin + elapsed);
      const { q, restored } = h.restore();
      expect(restored).toBe(true);
      expect(q.pruneExpired(ttl)).toEqual([]);
      expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
    }
    vi.setSystemTime(origin + 420_001);
    expect(h.restore().q.pruneExpired(ttl).map(t => t.turnId)).toEqual(['pending']);
  });

  it('bounds many valid terminal renewals at the original mark cap, even after fresh restarts', () => {
    const events: TranscriptEvent[] = [];
    for (let offset = 60_000; offset <= CLI_QUEUE_HOLD_MAX_MS; offset += 60_000) events.push(duration(`end-${offset}`, offset));
    events.push(duration('over-cap', CLI_QUEUE_HOLD_MAX_MS + 60_000));
    const h = persisted(events);
    vi.setSystemTime(origin + CLI_QUEUE_HOLD_MAX_MS + ttl);
    expect(h.restore().q.pruneExpired(ttl)).toEqual([]);
    vi.setSystemTime(origin + CLI_QUEUE_HOLD_MAX_MS + ttl + 1);
    expect(h.restore().q.pruneExpired(ttl).map(t => t.turnId)).toEqual(['pending']);
  });

  it.each([
    ['missing', undefined], ['blank', ''], ['garbage', 'not-a-date'], ['numeric', origin + 300_000],
    ['null', null], ['infinite', 'Infinity'], ['future', iso(700_000)], ['before-mark', iso(-1)],
    ['over-cap', iso(CLI_QUEUE_HOLD_MAX_MS + 1)],
  ] as const)('rejects %s timestamp without inventing held input or receipt evidence', (_name, timestamp) => {
    const q = pending();
    vi.setSystemTime(origin + (_name === 'over-cap' ? CLI_QUEUE_HOLD_MAX_MS + 1 : 500_000));
    q.ingest([{ ...duration('invalid', 0), timestamp } as unknown as TranscriptEvent]);
    expect(q.hasPendingInputHold('pending')).toBe(false);
    expect(q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
    expect(q.pruneExpired(ttl).map(t => t.turnId)).toEqual(['pending']);
  });

  it('does not use a sidechain duration to hold an unstarted main input', () => {
    const q = pending();
    vi.setSystemTime(origin + 500_000);
    q.ingest([duration('subagent-end', 500_000, { isSidechain: true })]);
    expect(q.hasPendingInputHold('pending')).toBe(false);
    expect(q.pruneExpired(ttl).map(t => t.turnId)).toEqual(['pending']);
  });

  it('does not let an isolated old continuation duration renew a newly marked input', () => {
    const q = new BridgeTurnQueue();
    const prior = 'An already completed turn';
    q.mark('prior', makeFingerprint(prior), origin, prior);
    q.ingest([user('prior-user', prior, 1), answer('prior-answer', 2, 'prior-user'), duration('prior-end', 3, { parentUuid: 'prior-answer' })]);
    expect(q.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['prior']);
    vi.setSystemTime(origin + 10_000);
    q.ingest([user('stale-nudge', '[Your previous response had no visible output. Please continue and produce a user-visible response.]', 10_000, 'prior-answer')]);
    q.mark('pending', makeFingerprint(text), Date.now(), text);
    vi.setSystemTime(origin + 200_000);
    q.ingest([answer('isolated-answer', 190_000, 'stale-nudge'), duration('isolated-end', 200_000, { parentUuid: 'isolated-answer' })]);
    expect(q.hasPendingInputHold('pending')).toBe(false);
    expect(q.pruneExpired(ttl).map(t => t.turnId)).toEqual(['pending']);
  });

  it.each([0, 1, 2])('does not create speculative grace for durable attempt %s', attempt => {
    const q = pending(origin, attempt);
    vi.setSystemTime(origin + 500_000);
    q.ingest([duration('ordinary-end', 500_000)]);
    expect(q.hasPendingInputHold('pending', attempt)).toBe(false);
    expect(q.pruneExpired(ttl).map(t => t.turnId)).toEqual(['pending']);
  });

  it('leaves readonly capacity observation outside ordinary grace tracking', () => {
    const q = new BridgeTurnQueue();
    q.mark('pending', makeFingerprint(text), origin, text, undefined,
      { capacityObservation: { nativeSessionId: 'native-observed', awaitingLiveFrontier: true } as any });
    vi.setSystemTime(origin + 500_000);
    q.ingest([duration('ordinary-end', 500_000, { sessionId: 'native-observed' })]);
    expect(q.hasPendingInputHold('pending')).toBe(false);
    expect(q.pruneExpired(ttl)).toEqual([]);
  });

  it('does not resurrect a cancelled journal entry when its terminal later appears', () => {
    const h = persisted([]);
    const q = pending();
    expect(q.dropPendingTurn('pending')?.turnId).toBe('pending');
    removeBridgeTurnJournalEntry(h.journal, 'pending');
    vi.setSystemTime(origin + 300_000);
    const late = duration('end-after-cancel', 300_000);
    appendFileSync(h.transcript, JSON.stringify(late) + '\n');
    q.ingest([late]);
    expect(q.peek()).toEqual([]);
    expect(h.restore().restored).toBe(false);
  });

  it('does not transfer an old boundary to a later same-id replacement', () => {
    const q = pending();
    q.dropPendingTurn('pending');
    q.mark('pending', makeFingerprint('replacement input'), origin + 300_001, 'replacement input');
    vi.setSystemTime(origin + 500_000);
    q.ingest([duration('old-end', 300_000)]);
    expect(q.hasPendingInputHold('pending')).toBe(false);
    expect(q.pruneExpired(ttl).map(t => t.turnId)).toEqual(['pending']);
  });

  it.each(['retired-worker-generation', 'new-native-process'] as const)('does not restore grace across %s', scenario => {
    const h = persisted([duration('old-generation-end', 300_000)]);
    vi.setSystemTime(origin + 400_000);
    const gate = new BridgeRestoreGate();
    if (scenario === 'retired-worker-generation') gate.markGenerationRetired();
    const { q, restored } = h.restore({ gate, ...(scenario === 'new-native-process' ? { cliStarted: origin + 200_000 } : {}) });
    expect(restored).toBe(false);
    expect(q.peek()).toEqual([]);
  });

  it('waits for an atomically completed native line, then keeps its timestamp rather than read time', () => {
    const end = duration('split-end', 90_000);
    const line = JSON.stringify(end) + '\n';
    const h = persisted([]);
    writeFileSync(h.transcript, line.slice(0, Math.floor(line.length / 2)));
    vi.setSystemTime(origin + 100_000);
    const first = h.restore();
    expect(first.q.hasPendingInputHold('pending')).toBe(false);
    expect(first.q.pruneExpired(ttl)).toEqual([]);
    appendFileSync(h.transcript, line.slice(Math.floor(line.length / 2)));
    vi.setSystemTime(origin + 110_000);
    const drained = drainTranscript(h.transcript, first.scope.bridgeOffset);
    first.q.ingest(drained.events, h.transcript);
    expect(first.q.hasPendingInputHold('pending')).toBe(true);
    vi.setSystemTime(origin + 90_000 + ttl + 1);
    expect(first.q.pruneExpired(ttl).map(t => t.turnId)).toEqual(['pending']);
    expect(h.restore().q.pruneExpired(ttl).map(t => t.turnId)).toEqual(['pending']);
  });

  it('retains exact late attribution when recovery repeats before journal retirement commits', () => {
    const h = persisted([duration('predecessor-end', 300_000)]);
    vi.setSystemTime(origin + 350_000);
    const first = h.restore();
    expect(first.q.pruneExpired(ttl)).toEqual([]);
    // A second crash discards only volatile reconstruction; no new timestamp is persisted.
    vi.setSystemTime(origin + 400_000);
    const second = h.restore();
    expect(second.q.pruneExpired(ttl)).toEqual([]);
    const events = [user('pending-user', text, 400_000), answer('pending-answer', 400_001, 'pending-user'), duration('pending-end', 400_002, { parentUuid: 'pending-answer' })];
    appendFileSync(h.transcript, events.map(event => JSON.stringify(event) + '\n').join(''));
    vi.setSystemTime(origin + 400_003);
    second.q.ingest(events, h.transcript);
    expect(second.q.drainEmittable({ explicitTerminalOnly: true }).map(t => ({ id: t.turnId, uuids: t.assistantUuids })))
      .toEqual([{ id: 'pending', uuids: ['pending-answer'] }]);
    expect(second.q.drainEmittable({ explicitTerminalOnly: true })).toEqual([]);
  });
});
