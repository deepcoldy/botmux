import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexGenerationSessionIdFromRolloutPath, codexSessionIdFromRolloutPath, drainCodexRollout, findCodexRolloutBySessionId, type CodexBridgeEvent } from '../src/services/codex-transcript.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { codexConsumedRolloutEvents, codexEventsWithStableIds } from '../src/services/codex-rollout-replay.js';
import { CodexBridgeQueue, CodexMidTurnReplyCollector, type CodexPendingTurn } from '../src/services/codex-bridge-queue.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const SID = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
const GENERATION = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb';
const FOREIGN = 'cccccccc-cccc-7ccc-8ccc-cccccccccccc';
let home: string;
const line = (value: unknown) => JSON.stringify(value) + '\n';
const meta = (sid = SID) => line({ type: 'session_meta', payload: { id: sid } });

function metaWithByteLength(id: string, bytes: number): string {
  const record = { type: 'session_meta', payload: { id, base_instructions: { text: '' } } };
  record.payload.base_instructions.text = 'x'.repeat(bytes - Buffer.byteLength(line(record)));
  return line(record);
}

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'codex-generation-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function rollout(day: string, suffix = '', sid = SID, content = meta(sid)): string {
  const dir = join(home, 'sessions', '2026', '09', day);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-2026-09-${day}T01-00-00-${sid}${suffix}.jsonl`);
  writeFileSync(path, content);
  return path;
}

function index(path: string): void {
  const db = openDatabaseSyncOrThrow(join(home, 'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
    db.prepare('INSERT OR REPLACE INTO threads VALUES (?, ?)').run(SID, path);
  } finally { db.close(); }
}

describe('Codex rollout generations', () => {
  it('extracts the original session id from a suffixed filename, never the generation id', () => {
    const path = rollout('30', `_${GENERATION}`);
    // The Codex-scoped parser accepts the resumed-generation suffix and keeps
    // the original session id.
    expect(codexGenerationSessionIdFromRolloutPath(path)).toBe(SID);
    // The shared strict parser must keep rejecting the suffix: the identical
    // shape is a resumed TRAE segment (#1854), so non-Codex-scoped callers may
    // never interpret it as a Codex session.
    expect(codexSessionIdFromRolloutPath(path)).toBeUndefined();
    expect(codexGenerationSessionIdFromRolloutPath(path.replace('.jsonl', '_bad.jsonl'))).toBeUndefined();
    expect(codexGenerationSessionIdFromRolloutPath(join(path, 'unrelated.jsonl'))).toBeUndefined();
    expect(findCodexRolloutBySessionId(GENERATION, { codexHome: home })).toBeUndefined();
  });

  it('prefers the exact indexed path even over a later filename or mtime', () => {
    const active = rollout('29', `_${GENERATION}`);
    const stale = rollout('30');
    utimesSync(stale, new Date('2030-01-01'), new Date('2030-01-01'));
    index(active);
    expect(findCodexRolloutBySessionId(SID, { codexHome: home })).toBe(active);
    index(stale);
    expect(findCodexRolloutBySessionId(SID, { codexHome: home })).toBe(stale);
  });

  it.each([65_535, 65_536, 65_537, 70 * 1024])(
    'keeps the indexed generation authoritative with a %i-byte session_meta line', bytes => {
      // A large base_instructions payload is still a valid session_meta row.
      // The index may point at an older filename, as in the small-header case.
      const active = rollout('29', `_${GENERATION}`, SID, metaWithByteLength(SID, bytes));
      rollout('30');
      index(active);
      expect(findCodexRolloutBySessionId(SID, { codexHome: home })).toBe(active);
    },
  );

  it.each([false, true])(
    'rejects a conflicting session_meta id even in a large header (noFollow=%s)', noFollow => {
      const owned = rollout('29');
      const foreign = rollout('30', `_${GENERATION}`, SID, metaWithByteLength(FOREIGN, 70 * 1024));
      index(foreign);
      expect(findCodexRolloutBySessionId(SID, { codexHome: home, noFollow })).toBe(owned);
    },
  );

  it.each(['absent', 'corrupt', 'missing table', 'missing file'])('falls back when the index is %s', state => {
    const old = rollout('29');
    const active = rollout('30', `_${GENERATION}`);
    utimesSync(old, new Date('2030-01-01'), new Date('2030-01-01'));
    if (state === 'corrupt') writeFileSync(join(home, 'state_5.sqlite'), 'not sqlite');
    if (state === 'missing table') openDatabaseSyncOrThrow(join(home, 'state_5.sqlite')).close();
    if (state === 'missing file') index(join(home, 'missing.jsonl'));
    expect(findCodexRolloutBySessionId(SID, { codexHome: home })).toBe(active);
  });

  it('rejects a foreign session even when the index points to it', () => {
    const active = rollout('29');
    index(rollout('30', `_${GENERATION}`, FOREIGN));
    expect(findCodexRolloutBySessionId(SID, { codexHome: home })).toBe(active);
    index(rollout('30', `_${GENERATION}`, SID, meta(FOREIGN)));
    expect(findCodexRolloutBySessionId(SID, { codexHome: home })).toBe(active);
  });

  it('rejects an indexed path outside this home and skips symlink traversal in noFollow mode', () => {
    const active = rollout('29');
    const outside = join(home, `rollout-2026-09-30T01-00-00-${SID}_${GENERATION}.jsonl`);
    writeFileSync(outside, meta());
    index(outside);
    expect(findCodexRolloutBySessionId(SID, { codexHome: home })).toBe(active);
    symlinkSync(outside, join(home, 'sessions', `rollout-2026-09-30T01-00-00-${SID}_${GENERATION}.jsonl`));
    expect(findCodexRolloutBySessionId(SID, { codexHome: home, noFollow: true })).toBe(active);
  });

  it('resolves suffixed files in noFollow BOT_HOME without opening an untrusted SQLite index', () => {
    const old = rollout('29');
    const active = rollout('30', `_${GENERATION}`);
    index(old);
    expect(findCodexRolloutBySessionId(SID, { codexHome: home, noFollow: true })).toBe(active);
  });

  it.each([false, true])(
    'never selects a generation whose session_meta cannot be verified (noFollow=%s)', noFollow => {
      // A generation candidate with a first line larger than the reader cap
      // cannot identify its session: the index path must refuse it and the
      // scan must skip it, rather than trust the filename.
      const owned = rollout('29');
      const oversized = rollout('30', `_${GENERATION}`, SID, metaWithByteLength(SID, 1024 * 1024 + 256));
      index(oversized);
      expect(findCodexRolloutBySessionId(SID, { codexHome: home, noFollow })).toBe(owned);

      // A still-being-written generation (complete first line, no newline)
      // is likewise unverifiable.
      writeFileSync(oversized, metaWithByteLength(SID, 70 * 1024).replace(/\n$/, ''));
      expect(findCodexRolloutBySessionId(SID, { codexHome: home, noFollow })).toBe(owned);
    },
  );
});

const start = (turn: string, timestamp: string) => line({ timestamp, type: 'event_msg', payload: { type: 'task_started', turn_id: turn } });
const user = (text: string, timestamp: string) => line({ timestamp, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
const final = (turn: string, text: string, timestamp: string) => line({ timestamp, type: 'event_msg', payload: { type: 'task_complete', turn_id: turn, last_agent_message: text } });
const T0 = '2026-09-30T01:00:00Z';
const T1 = '2026-09-30T01:00:01Z';
const T2 = '2026-09-30T01:00:02Z';

describe('Codex bridge replay across file generations', () => {
  it.each(['missing', 'invalid', 'valid'] as const)(
    'does not create a blocking local turn when replaying history with %s timestamps', timestampCase => {
      const timestamp = timestampCase === 'missing' ? undefined
        : timestampCase === 'invalid' ? 'not-a-timestamp' : T0;
      const history = line({ timestamp, type: 'response_item', payload: {
        type: 'message', role: 'user', content: [{ type: 'input_text', text: 'completed work' }],
      } }) + line({ timestamp, type: 'event_msg', payload: {
        type: 'task_complete', turn_id: 'completed-turn', last_agent_message: 'finished',
      } });
      const old = rollout('29', '', SID, meta() + history);
      const next = rollout('30', `_${GENERATION}`, SID, meta() + history);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(T0));
      try {
        const q = new CodexBridgeQueue();
        q.setLocalTurns(true, Date.parse(T0));
        const consumed = drainCodexRollout(old, 0);
        q.ingest(codexEventsWithStableIds(old, consumed.events));
        expect(q.drainEmittable().map(turn => turn.finalText)).toEqual(['finished']);
        expect(q.hasBlockingTurn()).toBe(false);
        q.absorb(codexConsumedRolloutEvents(old, consumed.newOffset));

        // Real polling drains happen at different wall-clock times. The same
        // copied records must remain historical across those drains, including
        // the parser's supported missing/invalid-timestamp fallback path.
        clock.mockReturnValue(Date.parse(T0) + 1_000);
        q.ingest(codexEventsWithStableIds(next, drainCodexRollout(next, 0).events));
        expect(q.drainEmittable()).toEqual([]);
        expect(q.hasBlockingTurn()).toBe(false);
        expect(q.peek()).toEqual([]);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it('keeps a collecting turn and emits its new final exactly once despite copied user/start records', () => {
    const q = new CodexBridgeQueue();
    q.mark('delivery', 'continue work', Date.parse(T0));
    const history = start('native-turn', T0) + user('continue work', T1);
    const old = rollout('29', '', SID, meta() + history);
    q.ingest(codexEventsWithStableIds(old, drainCodexRollout(old, 0).events));
    expect(q.peek()[0].started).toBe(true);
    const next = rollout('30', `_${GENERATION}`, SID, meta() + '\n' + history + final('native-turn', 'finished', T2));
    q.noteCodexRolloutRotation(next, SID);
    const events = codexEventsWithStableIds(next, drainCodexRollout(next, 0).events);
    q.ingest(events);
    expect(q.drainEmittable()).toEqual([expect.objectContaining({ turnId: 'delivery', finalText: 'finished' })]);
    q.ingest(events);
    expect(q.drainEmittable()).toEqual([]);
    expect(q.peek()).toEqual([]);
  });

  it.each([T0, T1])('delivers later replies after a rollout handoff with successor timestamp %s', successorAt => {
    let now = Date.parse(T1);
    const q = new CodexBridgeQueue(() => now);
    q.setLocalTurns(true, Date.parse(T0));
    const old = rollout('29', '', SID, meta() + start('interrupted', T0) + user('previous work', T0));
    const consumed = drainCodexRollout(old, 0);
    q.ingest(codexEventsWithStableIds(old, consumed.events));
    expect(q.hasBlockingTurn()).toBe(true);
    q.absorb(codexConsumedRolloutEvents(old, consumed.newOffset));

    const next = rollout('30', `_${GENERATION}`, SID, meta()
      + start('resumed', successorAt) + user('resume work', successorAt));
    q.noteCodexRolloutRotation(next, SID);
    const live = drainCodexRollout(next, 0);
    q.ingest(codexEventsWithStableIds(next, live.events));
    expect(q.drainEmittable()).toEqual([]);
    expect(q.hasBlockingTurn()).toBe(true);

    appendFileSync(next, final('resumed', 'resumed answer', T1));
    const resumed = drainCodexRollout(next, live.newOffset, live.state);
    q.ingest(codexEventsWithStableIds(next, resumed.events));
    expect(q.drainEmittable()).toEqual([]);
    now += 10_000;
    expect(q.ingest([])).toBe(true);
    expect(q.drainEmittable()).toEqual([
      expect.objectContaining({ sourceTurnId: 'interrupted', terminalStatus: 'ambiguous', finalText: '' }),
      expect.objectContaining({ sourceTurnId: 'resumed', finalText: 'resumed answer' }),
    ]);
    expect(q.hasBlockingTurn()).toBe(false);

    q.mark('feishu-follow-up', 'follow-up', Date.parse(T2));
    appendFileSync(next, start('follow-up', T2) + user('follow-up', T2) + final('follow-up', 'next answer', T2));
    q.ingest(codexEventsWithStableIds(next, drainCodexRollout(next, resumed.newOffset).events));
    expect(q.drainEmittable()).toEqual([expect.objectContaining({
      turnId: 'feishu-follow-up', finalText: 'next answer',
    })]);
    expect(q.hasBlockingTurn()).toBe(false);
  });

  it.each([false, true])('preserves an exact predecessor terminal after successor completion (split=%s)', split => {
    let now = Date.parse(T1);
    const q = new CodexBridgeQueue(() => now);
    q.setLocalTurns(true, Date.parse(T0));
    const old = rollout('29', '', SID, meta() + start('first', T0) + user('first prompt', T0));
    const consumed = drainCodexRollout(old, 0);
    q.ingest(codexEventsWithStableIds(old, consumed.events));
    q.absorb(codexConsumedRolloutEvents(old, consumed.newOffset));

    const next = rollout('30', `_${GENERATION}`, SID, meta()
      + start('second', T1) + user('second prompt', T1)
      + final('second', 'second answer', T1) + (split ? '' : final('first', 'first answer', T2)));
    q.noteCodexRolloutRotation(next, SID);
    const completed = drainCodexRollout(next, 0);
    q.ingest(codexEventsWithStableIds(next, completed.events));
    if (split) {
      expect(q.drainEmittable()).toEqual([]);
      now += 1_000;
      appendFileSync(next, final('first', 'first answer', T2));
      q.ingest(codexEventsWithStableIds(next, drainCodexRollout(next, completed.newOffset, completed.state).events));
    }
    expect(q.drainEmittable().map(turn => turn.finalText)).toEqual(['first answer', 'second answer']);
    expect(q.hasBlockingTurn()).toBe(false);
  });

  it('keeps an unarmed predecessor waiting through empty ticks inside the grace window', () => {
    let now = Date.parse(T1);
    const q = new CodexBridgeQueue(() => now);
    q.setLocalTurns(true, Date.parse(T0));
    const old = rollout('29', '', SID, meta() + start('first', T0) + user('first prompt', T0));
    q.ingest(codexEventsWithStableIds(old, drainCodexRollout(old, 0).events));

    const next = rollout('30', `_${GENERATION}`, SID, meta()
      + start('second', T1) + user('second prompt', T1) + final('second', 'second answer', T1));
    q.noteCodexRolloutRotation(next, SID);
    q.ingest(codexEventsWithStableIds(next, drainCodexRollout(next, 0).events));

    // The 1s bridge tick calls ingest even when no bytes were appended. The
    // exact predecessor terminal may still land in a later separate append,
    // so an empty tick inside the 5s grace must not settle it.
    now += 1_000;
    expect(q.ingest([])).toBe(false);
    expect(q.peek().some(turn => turn.sourceTurnId === 'first' && turn.finalText === undefined)).toBe(true);

    now += 4_001;
    expect(q.ingest([])).toBe(true);
    expect(q.drainEmittable().map(turn => [turn.sourceTurnId, turn.finalText, turn.terminalStatus])).toEqual([
      ['first', '', 'ambiguous'],
      ['second', 'second answer', undefined],
    ]);
    expect(q.hasBlockingTurn()).toBe(false);
  });

  it('does not reset an armed grace deadline when another rotation follows', () => {
    let now = Date.parse(T1);
    const q = new CodexBridgeQueue(() => now);
    q.setLocalTurns(true, Date.parse(T0));
    const old = rollout('29', '', SID, meta() + start('first', T0) + user('first prompt', T0));
    q.ingest(codexEventsWithStableIds(old, drainCodexRollout(old, 0).events));

    const second = rollout('30', `_${GENERATION}`, SID, meta()
      + start('second', T1) + user('second prompt', T1) + final('second', 'second answer', T1));
    q.noteCodexRolloutRotation(second, SID);
    q.ingest(codexEventsWithStableIds(second, drainCodexRollout(second, 0).events));

    // A further rotation lands while the first grace is still running (the
    // rotation checker is throttled on the same scale as the grace window).
    now += 1_000;
    const third = rollout('31', `_${GENERATION}`, SID, meta());
    q.noteCodexRolloutRotation(third, SID);
    q.ingest(codexEventsWithStableIds(third, drainCodexRollout(third, 0).events));

    // No later terminal ever arrives on the newest file; the original deadline
    // must still release the predecessor so the completed successor is not
    // trapped behind it.
    now += 5_000;
    expect(q.ingest([])).toBe(true);
    expect(q.drainEmittable().map(turn => turn.sourceTurnId)).toEqual(['first', 'second']);
    expect(q.hasBlockingTurn()).toBe(false);
  });

  it('keeps an RPC-hydration turn out of the rollout handoff until its own window settles it', () => {
    let now = Date.parse(T1);
    const q = new CodexBridgeQueue(() => now);
    q.setLocalTurns(true, Date.parse(T0));
    const old = rollout('29', '', SID, meta() + start('rpc-old', T0) + user('rpc task', T0));
    q.ingest(codexEventsWithStableIds(old, drainCodexRollout(old, 0).events));
    const rpcTurn = q.peek()[0]!;
    q.markRpcActive(rpcTurn.turnId, rpcTurn.dispatchAttempt);
    // settleRpcTurnTerminal clears rpcActive and opens the ~11.6s hydration
    // window; the worker tracks those owners separately.
    q.stopRpcActive(rpcTurn.turnId, rpcTurn.dispatchAttempt);
    const hydrating = new Set([`${rpcTurn.turnId}\0${rpcTurn.dispatchAttempt ?? ''}`]);
    const isProtected = (turn: CodexPendingTurn) =>
      hydrating.has(`${turn.turnId}\0${turn.dispatchAttempt ?? ''}`);

    const next = rollout('30', `_${GENERATION}`, SID, meta()
      + start('second', T1) + user('second prompt', T1) + final('second', 'second answer', T1));
    q.noteCodexRolloutRotation(next, SID, isProtected);
    q.ingest(codexEventsWithStableIds(next, drainCodexRollout(next, 0).events));

    // The 5s handoff deadline passes while hydration is still open: the RPC
    // turn must not be abandoned/tombstoned.
    now += 6_000;
    expect(q.ingest([])).toBe(false);
    expect(q.peek().some(turn => turn.sourceTurnId === 'rpc-old')).toBe(true);

    // Its real output hydrates inside the longer RPC window and is delivered.
    appendFileSync(next, final('rpc-old', 'the real rpc answer', T2));
    const hydrated = drainCodexRollout(next, 0);
    q.ingest(codexEventsWithStableIds(next, hydrated.events.filter(event => event.sourceTurnId === 'rpc-old')));
    expect(q.drainEmittable().map(turn => [turn.sourceTurnId, turn.finalText])).toEqual([
      ['rpc-old', 'the real rpc answer'],
      ['second', 'second answer'],
    ]);
    expect(q.hasBlockingTurn()).toBe(false);
  });

  it('releases a turn that enters RPC hydration after the handoff was armed', () => {
    let now = Date.parse(T1);
    const q = new CodexBridgeQueue(() => now);
    q.setLocalTurns(true, Date.parse(T0));
    const old = rollout('29', '', SID, meta() + start('rpc-late', T0) + user('rpc task', T0));
    q.ingest(codexEventsWithStableIds(old, drainCodexRollout(old, 0).events));
    const rpcTurn = q.peek()[0]!;
    const hydrating = new Set<string>();
    const isProtected = (turn: CodexPendingTurn) =>
      hydrating.has(`${turn.turnId}\0${turn.dispatchAttempt ?? ''}`);

    const next = rollout('30', `_${GENERATION}`, SID, meta()
      + start('second', T1) + user('second prompt', T1) + final('second', 'second answer', T1));
    q.noteCodexRolloutRotation(next, SID, isProtected);
    q.ingest(codexEventsWithStableIds(next, drainCodexRollout(next, 0).events));

    hydrating.add(`${rpcTurn.turnId}\0${rpcTurn.dispatchAttempt ?? ''}`);
    now += 6_000;
    expect(q.ingest([])).toBe(false);
    expect(q.peek().some(turn => turn.sourceTurnId === 'rpc-late' && turn.finalText === undefined)).toBe(true);
  });

  it('does not compare bare byte offsets across rollout generations for a live steer reply', () => {
    const assistant = line({ timestamp: T2, type: 'response_item', payload: {
      type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'answer' }],
    } });
    const history = start('native-steer', T0) + user('main task', T0) + user('question', T1) + assistant;
    const old = rollout('29', '', SID, metaWithByteLength(SID, 16_384) + history);
    const next = rollout('30', `_${GENERATION}`, SID, meta() + history + line({
      timestamp: '2026-09-30T01:00:03Z', type: 'response_item', payload: {
        type: 'custom_tool_call', name: 'exec', call_id: 'new-tool',
        input: 'await tools.exec_command({ cmd: "npm test" })',
      },
    }));
    const oldEvents = codexEventsWithStableIds(old, drainCodexRollout(old, 0).events);
    const nextEvents = codexEventsWithStableIds(next, drainCodexRollout(next, 0).events);
    const oldAnswerOffset = oldEvents.find(event => event.assistantMessage === 'answer')?.rolloutOffset;
    const newToolOffset = nextEvents.find(event => event.toolCallBoundary)?.rolloutOffset;
    expect(Number(oldAnswerOffset)).toBeGreaterThan(Number(newToolOffset));

    const q = new CodexBridgeQueue();
    q.mark('om_host', 'main task', Date.parse(T0));
    q.mark('om_followup', 'question', Date.parse(T0));
    const collectors = new WeakMap<CodexPendingTurn, CodexMidTurnReplyCollector>();
    const replies: string[] = [];
    q.setMidTurnReplyObserver((ev, turn) => {
      let collector = collectors.get(turn);
      if (!collector) collectors.set(turn, collector = new CodexMidTurnReplyCollector(turn));
      const reply = collector.feed(ev);
      if (reply) replies.push(`${reply.answersSteer ? 'steer answer' : 'progress'}: ${reply.text}`);
    });
    q.ingest(oldEvents);
    q.ingest(nextEvents);
    expect(replies).toEqual(['steer answer: answer']);
  });

  it('suppresses baseline history but does not absorb a terminal beyond the consumed cursor', () => {
    const q = new CodexBridgeQueue();
    q.setLocalTurns(true, 0);
    const history = start('old', T0) + user('previous', T0) + final('old', 'old answer', T1);
    const old = rollout('29', '', SID, meta() + history);
    const offset = drainCodexRollout(old, 0).newOffset;
    const live = start('new', T2) + user('new work', T2) + final('new', 'new answer', T2);
    appendFileSync(old, live);
    q.absorb(codexConsumedRolloutEvents(old, offset));
    const next = rollout('30', `_${GENERATION}`, SID, meta() + history + live);
    q.ingest(codexEventsWithStableIds(next, drainCodexRollout(next, 0).events));
    expect(q.drainEmittable().map(turn => turn.finalText)).toEqual(['new answer']);
  });

  it('keeps event identities separate for sibling sessions and repeated text at different timestamps', () => {
    const first = rollout('29', '', SID, user('same text', T0) + user('same text', T1));
    const sibling = rollout('30', '', FOREIGN, user('same text', T0));
    const a = codexEventsWithStableIds(first, drainCodexRollout(first, 0).events);
    const b = codexEventsWithStableIds(sibling, drainCodexRollout(sibling, 0).events);
    expect(new Set([...a, ...b].map(event => event.uuid)).size).toBe(3);
  });

  it('does not lose a final whose incomplete old line completes in the new generation', () => {
    const q = new CodexBridgeQueue();
    q.mark('delivery', 'work', Date.parse(T0));
    const history = start('turn', T0) + user('work', T1);
    const terminal = final('turn', 'done', T2);
    const old = rollout('29', '', SID, meta() + history + terminal.slice(0, -1));
    const consumed = drainCodexRollout(old, 0);
    q.ingest(codexEventsWithStableIds(old, consumed.events));
    q.absorb(codexConsumedRolloutEvents(old, consumed.newOffset));
    const next = rollout('30', `_${GENERATION}`, SID, meta() + history + terminal);
    q.ingest(codexEventsWithStableIds(next, drainCodexRollout(next, 0).events));
    expect(q.drainEmittable()).toEqual([expect.objectContaining({ turnId: 'delivery', finalText: 'done' })]);
  });

  it('deduplicates previously ingested events even if the retired file has been removed', () => {
    const q = new CodexBridgeQueue();
    q.setLocalTurns(true, 0);
    const history = start('old', T0) + user('work', T0) + final('old', 'done', T1);
    const old = rollout('29', '', SID, meta() + history);
    const consumed = drainCodexRollout(old, 0);
    q.ingest(codexEventsWithStableIds(old, consumed.events));
    expect(q.drainEmittable()).toHaveLength(1);
    rmSync(old);
    q.absorb(codexConsumedRolloutEvents(old, consumed.newOffset));
    const next = rollout('30', `_${GENERATION}`, SID, meta() + history);
    q.ingest(codexEventsWithStableIds(next, drainCodexRollout(next, 0).events));
    expect(q.drainEmittable()).toEqual([]);
    expect(q.peek()).toEqual([]);
  });

  it('gives one tool-output record the same raw id from the forward reader and the backward scan', () => {
    // The rotation absorb drains forward (string lines); a mid-turn late
    // attach synthesizes the same cot event from a backward byte scan. The
    // two identities must match, including non-ASCII output bytes.
    const execCall = line({ timestamp: T0, type: 'response_item', payload: {
      type: 'custom_tool_call', name: 'exec', call_id: 'outer-x',
      input: 'await tools.exec_command({ cmd: "echo 你好" })',
    } });
    const execOutput = line({ timestamp: T1, type: 'response_item', payload: {
      type: 'custom_tool_call_output', call_id: 'outer-x',
      output: JSON.stringify({ output: '结果：完成 ✅' }),
    } });
    const file = rollout('29', '', SID, '');
    appendFileSync(file, meta() + user('run', T0) + execCall + execOutput);
    const splitAt = statSync(file).size;
    appendFileSync(file, final('native-turn-x', 'done', T2));

    // Timeline records only: the forward read also marks the call line itself
    // (a bare toolCallBoundary), a different record a late attach never sees.
    const timelineCots = (events: CodexBridgeEvent[]) => events.filter(e => e.kind === 'cot' && e.toolCallBoundary !== true);
    const forwardCots = timelineCots(drainCodexRollout(file, 0).events);
    expect(forwardCots.length).toBeGreaterThan(0);
    const lateDrain = drainCodexRollout(file, splitAt);
    const backwardCots = timelineCots(lateDrain.events);
    expect(backwardCots.length).toBeGreaterThan(0);
    expect(backwardCots.map(e => e.rawId).sort()).toEqual(forwardCots.map(e => e.rawId).sort());
    expect(forwardCots.every(e => typeof e.rawId === 'string' && e.rawId.length === 64)).toBe(true);
  });
});

describe('Codex rollout handoff adversarial overlaps', () => {
  const oldPath = '/sessions/old.jsonl';
  const newPath = '/sessions/new.jsonl';
  let sequence = 0;
  const ev = (kind: 'user' | 'assistant_final' | 'turn_started', turn: string, timestampMs: number,
    text: string, path = oldPath, uuid = `handoff-${sequence++}`): CodexBridgeEvent => ({
    uuid, timestampMs, kind, text, sourceSessionId: SID, sourceTurnId: turn, rolloutPath: path,
    ...(kind === 'user' ? { sourceMessageId: `message-${uuid}` } : {}),
  });
  const localQueue = (now: () => number) => {
    const queue = new CodexBridgeQueue(now);
    queue.setLocalTurns(true, -10_000);
    return queue;
  };
  const rpcRig = () => {
    const scope: Record<string, unknown> = {
      rpcTurnsAwaitingActivation: new Map(),
      pendingRpcTurnTerminals: new Map(),
      rpcLifecycleFailClosedOwners: new Map(),
      rpcActiveOwners: new Map(),
      settlingRpcTerminalOwners: new Map(),
      rpcTerminalHydrationOwners: new Map(),
    };
    scope.rpcTurnOwnerKey = loadWorkerFunction('rpcTurnOwnerKey', scope);
    const predicate = loadWorkerFunction<(turn: CodexPendingTurn) => boolean>(
      'codexRolloutTurnHasRpcOwnership', scope,
    );
    const key = (turnId: string, dispatchAttempt?: number) =>
      (scope.rpcTurnOwnerKey as (identity: { turnId: string; dispatchAttempt?: number }) => string)({
        turnId, ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
      });
    return { scope, predicate, key };
  };

  it('never lets an older final arm or tombstone a newer live turn with the same timestamp', () => {
    let now = 0;
    const q = localQueue(() => now);
    q.ingest([ev('user', 'A', 1, 'A'), ev('user', 'B', 1, 'B')]);
    q.noteCodexRolloutRotation(newPath, SID);
    q.ingest([ev('assistant_final', 'A', 2, 'A done', newPath)]);

    now = 6_000;
    expect(q.ingest([])).toBe(false);
    q.ingest([ev('assistant_final', 'B', 7, 'B live answer', newPath)]);
    expect(q.drainEmittable().map(turn => [turn.sourceTurnId, turn.finalText, turn.terminalStatus])).toEqual([
      ['A', 'A done', undefined], ['B', 'B live answer', undefined],
    ]);
  });

  it('lets a newer tracked predecessor final release an older one after the whole batch', () => {
    let now = 0;
    const q = localQueue(() => now);
    q.ingest([ev('user', 'A', 1, 'A'), ev('user', 'B', 2, 'B')]);
    q.noteCodexRolloutRotation(newPath, SID);
    q.ingest([ev('assistant_final', 'B', 3, 'B done', newPath)]);
    expect(q.drainEmittable()).toEqual([]);

    now = 10_000;
    expect(q.ingest([])).toBe(true);
    expect(q.drainEmittable().map(turn => [turn.sourceTurnId, turn.finalText, turn.terminalStatus])).toEqual([
      ['A', '', 'ambiguous'], ['B', 'B done', undefined],
    ]);
  });

  it('arms at note time from an already-final successor consumed by the pre-rotation drain', () => {
    let now = 0;
    const q = localQueue(() => now);
    const copiedFinal = ev('assistant_final', 'B', 3, 'B done', oldPath, 'stable-final-B');
    q.ingest([ev('user', 'A', 1, 'A'), ev('user', 'B', 2, 'B'), copiedFinal]);
    expect(q.drainEmittable()).toEqual([]);

    q.noteCodexRolloutRotation(newPath, SID);
    // No copied event or fresh terminal is needed: the note itself must arm
    // from queue state left by the worker's pre-rotation drain.
    now = 5_000;
    expect(q.ingest([])).toBe(true);
    expect(q.drainEmittable().map(turn => [turn.sourceTurnId, turn.finalText])).toEqual([
      ['A', ''], ['B', 'B done'],
    ]);
  });

  it('preserves a delayed same-native RPC steer and resumes if its owner clears', () => {
    let now = 0;
    const q = localQueue(() => now);
    q.ingest([ev('user', 'shared-native', 1, 'A')]);
    q.mark('rpc-B', 'steer B', 1, 1);
    q.markRpcActive('rpc-B', 1);
    const rpc = rpcRig();
    q.noteCodexRolloutRotation(newPath, SID, rpc.predicate);
    q.ingest([
      ev('user', 'other-C', 2, 'C', newPath),
      ev('assistant_final', 'other-C', 3, 'C done', newPath),
    ]);
    // Arm first; only then does the same-native RPC owner enter.
    (rpc.scope.rpcActiveOwners as Map<string, unknown>).set(rpc.key('rpc-B', 1), {
      steerNativeTurnId: 'shared-native',
    });

    now = 6_000;
    expect(q.ingest([])).toBe(false);
    // A further rotation during ownership must carry the protected edge too.
    q.noteCodexRolloutRotation('/sessions/third.jsonl', SID, rpc.predicate);
    (rpc.scope.rpcActiveOwners as Map<string, unknown>).clear();
    q.stopRpcActive('rpc-B', 1);
    // A periodic empty tick can beat the delayed transcript. Release must
    // open a fresh bounded window rather than tombstoning at the old deadline.
    expect(q.ingest([])).toBe(false);
    q.ingest([
      ev('user', 'shared-native', 4, 'steer B', newPath),
      ev('assistant_final', 'shared-native', 5, 'B answer', newPath),
    ]);
    const beforeDrain = q.peek().map(turn => ({ ...turn }));
    const drained = q.drainEmittable();
    expect(drained.some(turn => turn.turnId === 'rpc-B' && turn.finalText === 'B answer'),
      JSON.stringify({ beforeDrain, drained, remaining: q.peek() })).toBe(true);
  });

  it('does not tombstone a live same-native successor even without a worker owner map', () => {
    let now = 0;
    const q = localQueue(() => now);
    q.ingest([ev('user', 'shared-native', 1, 'A')]);
    q.mark('rpc-B', 'steer B', 1, 1);
    q.markRpcActive('rpc-B', 1);
    q.noteCodexRolloutRotation(newPath, SID);
    q.ingest([
      { ...ev('user', 'shared-native', 2, 'steer B', newPath), preserveCollecting: true },
      ev('user', 'other-C', 3, 'C', newPath),
      ev('assistant_final', 'other-C', 4, 'C done', newPath),
    ]);

    now = 6_000;
    expect(q.ingest([])).toBe(false);
    expect(q.peek().find(turn => turn.turnId === 'rpc-B')?.started).toBe(true);
    expect(q.peek()[0]?.finalText).toBeUndefined();

    // Even if the user-side preserve flag left both owners open, the shared
    // terminal must settle the newest exact owner and supersede older A.
    q.stopRpcActive('rpc-B', 1);
    q.ingest([ev('assistant_final', 'shared-native', 5, 'B answer', newPath)]);
    expect(q.drainEmittable().map(turn => [turn.turnId, turn.finalText])).toEqual([
      ['rpc-B', 'B answer'], [expect.any(String), 'C done'],
    ]);
  });

  it('routes a shared-native final to the newest steer after provisional corroboration', () => {
    const q = localQueue(() => 0);
    q.ingest([
      ev('user', 'shared-native', 1, 'A'),
      ev('user', 'other-C', 2, 'C'),
    ]);
    q.mark('rpc-B', 'steer B', 2, 1);
    // task_started claims B provisionally before its fingerprinted user row.
    q.ingest([ev('turn_started', 'shared-native', 2, '', newPath)]);
    q.ingest([
      ev('user', 'shared-native', 3, 'steer B', newPath),
      ev('assistant_final', 'other-C', 4, 'C done', newPath),
    ]);
    q.ingest([ev('assistant_final', 'shared-native', 5, 'B answer', newPath)]);
    expect(q.drainEmittable().map(turn => [turn.sourceTurnId, turn.finalText])).toEqual([
      ['other-C', 'C done'], ['shared-native', 'B answer'],
    ]);
    expect(q.hasBlockingTurn()).toBe(false);
  });

  it.each([
    'rpcTurnsAwaitingActivation', 'pendingRpcTurnTerminals', 'rpcLifecycleFailClosedOwners',
    'rpcActiveOwners', 'settlingRpcTerminalOwners', 'rpcTerminalHydrationOwners',
  ])('protects the exact attempt while %s owns it', owner => {
    const rpc = rpcRig();
    (rpc.scope[owner] as Map<string, unknown>).set(rpc.key('exact-turn', 3), {});
    expect(rpc.predicate({ turnId: 'exact-turn', dispatchAttempt: 3, started: true })).toBe(true);
    expect(rpc.predicate({ turnId: 'exact-turn', dispatchAttempt: 4, started: true })).toBe(false);
  });

  it('parks a fail-closed RPC predecessor and resumes its deadline after owner release', () => {
    let now = 0;
    const q = localQueue(() => now);
    q.mark('ambiguous-A', 'A', 0, 1);
    q.ingest([ev('user', 'native-A', 1, 'A')]);
    const rpc = rpcRig();
    const owners = rpc.scope.rpcLifecycleFailClosedOwners as Map<string, unknown>;
    owners.set(rpc.key('ambiguous-A', 1), {});
    q.noteCodexRolloutRotation(newPath, SID, rpc.predicate);
    q.ingest([
      ev('user', 'external-B', 2, 'B', newPath),
      ev('assistant_final', 'external-B', 3, 'B done', newPath),
    ]);

    now = 10_000;
    expect(q.ingest([])).toBe(false);
    expect(q.peek().find(turn => turn.turnId === 'ambiguous-A')?.finalText).toBeUndefined();

    owners.clear();
    // Release does not lose the handoff: existing final evidence re-arms now.
    expect(q.ingest([])).toBe(false);
    now = 15_000;
    expect(q.ingest([])).toBe(true);
    expect(q.drainEmittable().map(turn => [turn.turnId, turn.terminalStatus])).toEqual([
      ['ambiguous-A', 'ambiguous'], [expect.any(String), undefined],
    ]);
  });

  it('refreshes a type-ahead lease when synthetic settlement follows a long stall', () => {
    let now = 0;
    const q = localQueue(() => now);
    q.ingest([ev('user', 'A', 1, 'A')]);
    q.mark('typeahead-C', 'queued C', 0, 1);
    q.confirmPendingTurn('typeahead-C', 0, 1);
    q.noteCodexRolloutRotation(newPath, SID);
    q.ingest([
      ev('user', 'B', 2, 'B', newPath),
      ev('assistant_final', 'B', 3, 'B done', newPath),
    ]);

    now = 30_000;
    expect(q.ingest([])).toBe(true);
    expect(q.pruneExpiredPreStartHeads(now)).toEqual([]);
    expect(q.hasPendingTurn('typeahead-C', 1)).toBe(true);
  });
});
