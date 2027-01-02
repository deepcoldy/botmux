/**
 * Unit tests for Pi's per-session JSONL transcript drain (drainPiTranscript).
 *
 * Focus: the turn-terminal contract that re-enables type-ahead. Record shapes
 * mirror real pi 0.80.6 transcripts captured live:
 *   - stopReason lives on `message.stopReason` (not the top-level record).
 *   - a turn is assistant(toolUse) → toolResult pairs closed by ONE assistant
 *     record whose stopReason ∈ {stop, length, error, aborted}.
 *   - error/aborted finals carry EMPTY content but MUST still emit so the
 *     type-ahead queue head (CodexBridgeQueue) is released, never wedged.
 *   - queued/steered input writes its user record at dequeue time (user1 →
 *     tools → user2 → single assistant_final).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CodexBridgeQueue, resolveStructuredBridgeReplyRuntime } from '../src/services/codex-bridge-queue.js';
import { drainPiTranscript, piAnswerCanPublishWhileBusy, readLatestPiRuntime, resetPiPendingTurnState, unwrapPiInitialPromptFileExpansion, PI_TURN_BOUNDARY_TIMEOUT_MS, type PiBridgeEvent } from '../src/services/pi-transcript.js';
import { PI_TURN_BOUNDARY_CUSTOM_TYPE } from '../src/adapters/cli/pi-turn-boundary-extension.js';
import { shouldEmitEmptyCompletedBridgeFallback } from '../src/services/bridge-fallback-gate.js';

const ROOT = join(tmpdir(), `botmux-pi-transcript-test-${process.pid}`);
const SESSION_ID = 'eef935b5-4201-4e59-8bc7-06f03aa3388c';

/** Write JSONL records to a path that matches Pi's on-disk naming so
 *  piSessionIdFromPath can extract sourceSessionId (…_<uuid>.jsonl). */
function writeTranscript(records: object[]): string {
  const dir = join(ROOT, '--tmp-pi-probe--');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `2026-08-03T05-13-01-270Z_${SESSION_ID}.jsonl`);
  writeFileSync(path, records.map((o) => JSON.stringify(o)).join('\n') + '\n');
  return path;
}

const sessionHeader = () => ({ type: 'session', version: 1, id: SESSION_ID, timestamp: '2026-08-03T05:13:00.000Z', cwd: '/tmp/x' });

function userMsg(text: string, ts = '2026-08-03T05:13:39.839Z') {
  return { type: 'message', timestamp: ts, message: { role: 'user', content: [{ type: 'text', text }] } };
}
/** Mid-turn assistant: a tool call. Never a boundary. */
function assistantToolUse(ts = '2026-08-03T05:13:42.051Z') {
  return {
    type: 'message', timestamp: ts,
    message: { role: 'assistant', content: [{ type: 'thinking', text: '…' }, { type: 'toolCall', name: 'bash' }], stopReason: 'toolUse' },
  };
}
function toolResult(text: string, ts = '2026-08-03T05:14:04.060Z') {
  return { type: 'message', timestamp: ts, message: { role: 'toolResult', content: [{ type: 'text', text }] } };
}
/** Terminal assistant record. stopReason on message (real shape). */
function assistantFinal(stopReason: string, text: string, ts = '2026-08-03T05:14:05.024Z', errorMessage?: string) {
  const content = text ? [{ type: 'text', text }] : [];
  return {
    type: 'message', timestamp: ts,
    message: { role: 'assistant', content, stopReason, ...(errorMessage ? { errorMessage } : {}) },
  };
}
/** Assistant message that carries BOTH a terminal-looking stopReason AND a tool
 *  call — Pi's loop keeps running here (a truncated `length` fails its calls and
 *  loops; a `stop` with calls is a normal tool step), so it is NOT a boundary. */
function assistantTerminalWithTool(stopReason: string, ts = '2026-08-03T05:13:50.000Z') {
  return {
    type: 'message', timestamp: ts,
    message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }, { type: 'toolCall', name: 'bash' }], stopReason },
  };
}

/** Turn-boundary marker written by pi-turn-boundary-extension on agent_settled.
 *  `lastStopReason` is the final assistant stopReason of the settled turn. */
function turnSettled(lastStopReason: string | null, ts = '2026-08-03T05:14:06.000Z') {
  return { type: 'custom', timestamp: ts, customType: PI_TURN_BOUNDARY_CUSTOM_TYPE, data: { lastStopReason } };
}

function drainAll(path: string): PiBridgeEvent[] {
  return drainPiTranscript(path, 0).events;
}

describe('drainPiTranscript: turn terminal contract', () => {
  // Held-error state is keyed by transcript path and every case here reuses the
  // same path, so it must be cleared or one case's held error leaks into the
  // next and silently changes what is being asserted.
  beforeEach(() => { rmSync(ROOT, { recursive: true, force: true }); resetPiPendingTurnState(); });
  afterEach(() => { rmSync(ROOT, { recursive: true, force: true }); resetPiPendingTurnState(); });

  it.each([
    ['error', 'partial text'], ['aborted', 'interrupted draft'], ['stop', '   '], ['stop', 'BOTMUX_NOTHING_TO_SEND'],
  ])('keeps the FIFO boundary around %s / %j while the Pi viewport remains busy', (reason, otherText) => {
    for (const answerFirst of [true, false]) {
      const queue = new CodexBridgeQueue();
      const firstAt = '2026-08-03T05:14:01.000Z';
      const secondAt = '2026-08-03T05:14:02.000Z';
      const rows: object[] = [sessionHeader(), turnSettled(null)];
      for (const [index, at] of [firstAt, secondAt].entries()) {
        const isAnswer = (index === 0) === answerFirst;
        const prompt = `Request number ${index + 1}`;
        queue.mark(`turn-${index + 1}`, prompt, Date.parse(at));
        rows.push(userMsg(prompt, at), assistantFinal(isAnswer ? 'stop' : reason, isAnswer ? 'answer' : otherText, at));
        if (!isAnswer && reason === 'error') rows.push(turnSettled('error', at));
      }
      queue.ingest(drainAll(writeTranscript(rows)));
      expect(queue.drainEmittable(piAnswerCanPublishWhileBusy).map(turn => turn.turnId))
        .toEqual(answerFirst ? ['turn-1'] : []);
      expect(queue.drainEmittable().map(turn => turn.turnId))
        .toEqual(answerFirst ? ['turn-2'] : ['turn-1', 'turn-2']);
    }
  });

  it('emits user + a single assistant_final on stopReason:stop (normal turn)', () => {
    const path = writeTranscript([
      sessionHeader(),
      userMsg('Reply with ALPHA'),
      assistantToolUse(),
      toolResult('done'),
      assistantFinal('stop', 'ALPHA'),
    ]);
    const events = drainAll(path);
    expect(events.map((e) => e.kind)).toEqual(['user', 'assistant_final']);
    const [user, final] = events;
    expect(user.text).toBe('Reply with ALPHA');
    expect(final.text).toBe('ALPHA');
    expect(final.sourceSessionId).toBe(SESSION_ID);
    // stop → completed default: no explicit terminalStatus (empty-final
    // fallback + historical behavior preserved).
    expect(final.terminalStatus).toBeUndefined();
    expect(final.terminalErrorCode).toBeUndefined();
  });

  it('keeps the empty-final fallback for a completed Pi turn with no successful send/report marker', () => {
    const path = writeTranscript([
      sessionHeader(),
      userMsg('finish without sending'),
      assistantFinal('stop', ''),
    ]);
    const final = drainAll(path).find(event => event.kind === 'assistant_final');
    expect(final?.text).toBe('');
    expect(final?.terminalStatus).toBeUndefined();
    expect(shouldEmitEmptyCompletedBridgeFallback({
      turnId: 'turn-pi-no-send',
      markTimeMs: Date.parse('2026-08-03T05:13:39.839Z'),
      isLocal: false,
      finalText: final?.text,
      terminalStatus: final?.terminalStatus,
    }, undefined, [], false)).toBe(true);
  });

  it('does NOT emit for a mid-turn toolUse assistant record (only the terminal record closes)', () => {
    const path = writeTranscript([
      sessionHeader(),
      userMsg('do work'),
      assistantToolUse('2026-08-03T05:13:42.000Z'),
      toolResult('r1'),
      assistantToolUse('2026-08-03T05:13:44.000Z'),
      toolResult('r2'),
    ]);
    // No terminal record yet: exactly one user event, no assistant_final.
    const events = drainAll(path);
    expect(events.filter((e) => e.kind === 'assistant_final')).toHaveLength(0);
    expect(events.filter((e) => e.kind === 'user')).toHaveLength(1);
  });

  it('emits assistant_final on stopReason:aborted with EMPTY text → ambiguous/pi_turn_aborted (releases the queue head)', () => {
    // Real captured shape: user → toolUse → toolResult("Command aborted") →
    // assistant(stopReason:aborted, content:[], errorMessage:"Operation aborted").
    const path = writeTranscript([
      sessionHeader(),
      userMsg('sleep 40 && echo NEVER'),
      assistantToolUse(),
      toolResult('Command aborted'),
      assistantFinal('aborted', '', '2026-08-03T05:14:05.000Z', 'Operation aborted'),
    ]);
    const finals = drainAll(path).filter((e) => e.kind === 'assistant_final');
    expect(finals).toHaveLength(1);
    expect(finals[0].text).toBe('');
    // ambiguous (not failed): Esc may land after a tool side effect ran.
    expect(finals[0].terminalStatus).toBe('ambiguous');
    expect(finals[0].terminalErrorCode).toBe('pi_turn_aborted');
  });

  it('classifies a settled-as-error turn via its errorMessage → failed/codex_upstream_error + redacted summary (model-gateway outage)', () => {
    // Real captured shape (pi 0.84.2, live incident): the model gateway
    // cancelled the stream mid-turn; errorMessage sits on `message`. The
    // boundary marker says the turn really ended that way, so it is reported.
    const path = writeTranscript([
      sessionHeader(),
      userMsg('trigger a backend error'),
      assistantFinal('error', '', '2026-08-03T05:14:05.000Z',
        'upstream stream error: rpc error: code = 1 desc = Cancelled by backend [biz error]'),
      turnSettled('error'),
    ]);
    const finals = drainAll(path).filter((e) => e.kind === 'assistant_final');
    expect(finals).toHaveLength(1);
    expect(finals[0].terminalStatus).toBe('failed');
    // Shared Codex-family classifier: gateway/upstream failure, NOT the
    // opaque pi_turn_error → the failure card names the real cause.
    expect(finals[0].terminalErrorCode).toBe('codex_upstream_error');
    expect(finals[0].terminalErrorSummary).toContain('Cancelled by backend');
  });

  it('keeps failed/pi_turn_error (no summary) when the settled-as-error record has NO errorMessage', () => {
    const path = writeTranscript([
      sessionHeader(),
      userMsg('trigger a backend error'),
      assistantFinal('error', '', '2026-08-03T05:14:05.000Z'),
      turnSettled('error'),
    ]);
    const finals = drainAll(path).filter((e) => e.kind === 'assistant_final');
    expect(finals).toHaveLength(1);
    expect(finals[0].terminalStatus).toBe('failed');
    expect(finals[0].terminalErrorCode).toBe('pi_turn_error');
    expect(finals[0].terminalErrorSummary).toBeUndefined();
  });

  // ── The regression this whole mechanism exists for ────────────────────────
  //
  // Pi retries a transient provider failure INSIDE the same turn. Reading the
  // error record as a terminal posted a gateway-failure card (and @mentioned a
  // human) for a turn that then succeeded. Measured on 231 real sessions:
  // 229/339 error records were followed by that same turn continuing.

  it('does NOT emit a failure when a mid-turn error is followed by a successful answer', () => {
    const path = writeTranscript([
      sessionHeader(),
      userMsg('say PROBE_OK'),
      assistantFinal('error', '', '2026-08-03T05:14:01.000Z', 'upstream stream error: service unavailable'),
      assistantFinal('error', '', '2026-08-03T05:14:02.000Z', 'upstream stream error: service unavailable'),
      assistantFinal('stop', 'PROBE_OK', '2026-08-03T05:14:03.000Z'),
      turnSettled('stop'),
    ]);
    const finals = drainAll(path).filter((e) => e.kind === 'assistant_final');
    // Exactly one final, and it is the ANSWER — not a failure card, and not
    // one card per failed request attempt.
    expect(finals).toHaveLength(1);
    expect(finals[0].text).toBe('PROBE_OK');
    expect(finals[0].terminalStatus).toBeUndefined();
    expect(finals[0].terminalErrorCode).toBeUndefined();
  });

  it('reports only ONE failure for a turn whose every attempt errored', () => {
    // Retry exhausted: 3 error records, one settled-as-error boundary. The user
    // must be told once, not three times.
    const path = writeTranscript([
      sessionHeader(),
      userMsg('say PROBE_OK'),
      assistantFinal('error', '', '2026-08-03T05:14:01.000Z', 'upstream stream error: service unavailable'),
      assistantFinal('error', '', '2026-08-03T05:14:02.000Z', 'upstream stream error: service unavailable'),
      assistantFinal('error', '', '2026-08-03T05:14:03.000Z', 'upstream stream error: service unavailable'),
      turnSettled('error'),
    ]);
    const finals = drainAll(path).filter((e) => e.kind === 'assistant_final');
    expect(finals).toHaveLength(1);
    expect(finals[0].terminalStatus).toBe('failed');
    // The newest attempt's detail is the one reported.
    expect(finals[0].timestampMs).toBe(Date.parse('2026-08-03T05:14:03.000Z'));
  });

  it('holds an error across drains and resolves it on the LATER boundary (records straddle two reads)', () => {
    // The poller reads whatever is on disk; a turn's records routinely span
    // several drains. A held error must survive the gap.
    const dir = join(ROOT, '--tmp-pi-probe--');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `2026-08-03T05-13-01-270Z_${SESSION_ID}.jsonl`);
    const head = [sessionHeader(), userMsg('say PROBE_OK'),
      assistantFinal('error', '', '2026-08-03T05:14:01.000Z', 'upstream stream error: service unavailable')];
    writeFileSync(path, head.map((o) => JSON.stringify(o)).join('\n') + '\n');

    const first = drainPiTranscript(path, 0);
    expect(first.events.filter((e) => e.kind === 'assistant_final')).toHaveLength(0);

    appendFileSync(path, [assistantFinal('stop', 'PROBE_OK', '2026-08-03T05:14:03.000Z'), turnSettled('stop')]
      .map((o) => JSON.stringify(o)).join('\n') + '\n');
    const second = drainPiTranscript(path, first.newOffset);
    const finals = second.events.filter((e) => e.kind === 'assistant_final');
    expect(finals).toHaveLength(1);
    expect(finals[0].text).toBe('PROBE_OK');
    expect(finals[0].terminalStatus).toBeUndefined();
  });

  it('reports a held error once the boundary is overdue, so a Pi killed mid-retry is not silent', () => {
    // No boundary will ever arrive (Pi was SIGKILLed). Waiting forever would
    // turn a real outage into silence — worse than the false alarm this change
    // removes. The timeout is anchored on the drain clock.
    const path = writeTranscript([
      sessionHeader(),
      userMsg('say PROBE_OK'),
      assistantFinal('error', '', '2026-08-03T05:14:01.000Z', 'upstream stream error: service unavailable'),
    ]);
    const t0 = 1_000_000;
    const first = drainPiTranscript(path, 0, t0);
    expect(first.events.filter((e) => e.kind === 'assistant_final')).toHaveLength(0);

    // Still within the window: nothing yet (and no new bytes on disk).
    const early = drainPiTranscript(path, first.newOffset, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS - 1);
    expect(early.events).toHaveLength(0);

    // Overdue → the failure surfaces even though the file never grew again.
    const late = drainPiTranscript(path, first.newOffset, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS);
    const finals = late.events.filter((e) => e.kind === 'assistant_final');
    expect(finals).toHaveLength(1);
    expect(finals[0].terminalStatus).toBe('failed');
    expect(finals[0].terminalErrorCode).toBe('codex_upstream_error');

    // …and only once: the held state is cleared, not re-reported every drain.
    const after = drainPiTranscript(path, late.newOffset, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS * 3);
    expect(after.events).toHaveLength(0);
  });

  it('never reports an error the turn has already worked past, however long the turn then runs', () => {
    // Live shape (PR review session, pi 1.3.0): `terminated` mid-turn, Pi
    // retried, and the turn kept running tool steps for half an hour. Only
    // stop/length used to drop the hold, so the backstop fired 300s later and
    // the card flipped to 「执行失败」 while Pi was visibly still working.
    const dir = join(ROOT, '--tmp-pi-probe--');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `2026-08-03T05-13-01-270Z_${SESSION_ID}.jsonl`);
    writeFileSync(path, [
      sessionHeader(),
      turnSettled(null, '2026-08-03T05:13:30.000Z'),
      userMsg('复审 PR'),
      assistantToolUse('2026-08-03T05:13:42.000Z'),
      toolResult('r1', '2026-08-03T05:13:43.000Z'),
      assistantFinal('error', '', '2026-08-03T05:14:01.000Z', 'terminated'),
    ].map((o) => JSON.stringify(o)).join('\n') + '\n');
    const t0 = 7_000_000;
    const first = drainPiTranscript(path, 0, t0);
    expect(first.events.filter((e) => e.kind === 'assistant_final')).toHaveLength(0);

    // The retry lands a couple of minutes later as an ordinary tool step.
    appendFileSync(path, [
      assistantToolUse('2026-08-03T05:17:06.000Z'),
      toolResult('r2', '2026-08-03T05:17:07.000Z'),
    ].map((o) => JSON.stringify(o)).join('\n') + '\n');
    const second = drainPiTranscript(path, first.newOffset, t0 + 180_000);
    expect(second.events.filter((e) => e.kind === 'assistant_final')).toHaveLength(0);

    // Long past the backstop with the turn still running: still no failure.
    const late = drainPiTranscript(path, second.newOffset, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS * 3);
    expect(late.events.filter((e) => e.kind === 'assistant_final')).toHaveLength(0);
  });

  it('a turn that recovers once and then really fails reports only the later error', () => {
    const path = writeTranscript([
      sessionHeader(),
      turnSettled(null, '2026-08-03T05:13:30.000Z'),
      userMsg('复审 PR'),
      assistantFinal('error', '', '2026-08-03T05:14:01.000Z', 'terminated'),
      assistantToolUse('2026-08-03T05:14:20.000Z'),
      toolResult('r1', '2026-08-03T05:14:21.000Z'),
      assistantFinal('error', '', '2026-08-03T05:20:00.000Z',
        'API key auth failed for provider super-relay: Failed to resolve API key for provider "super-relay" from shell command: bytedcli auth get-bytecloud-jwt-token'),
      turnSettled('error', '2026-08-03T05:20:00.010Z'),
    ]);
    const fails = drainAll(path).filter((e) => e.terminalStatus === 'failed');
    expect(fails).toHaveLength(1);
    expect(fails[0].timestampMs).toBe(Date.parse('2026-08-03T05:20:00.000Z'));
    expect(fails[0].terminalErrorCode).toBe('pi_credential_unavailable');
  });

  it('classifies an unresolvable provider credential as pi_credential_unavailable, keeping the detail', () => {
    // Pi re-runs a models.json `!command` key before every request under a
    // 10s timeout; on a loaded box the token helper overruns, the request never
    // leaves the machine, and Pi ends the turn without retrying. The shared
    // classifier would call it a generic task failure.
    const errorMessage = 'API key auth failed for provider super-relay: Failed to resolve API key for provider "super-relay" from shell command: bytedcli auth get-bytecloud-jwt-token';
    const path = writeTranscript([
      sessionHeader(),
      userMsg('复审 PR'),
      assistantFinal('error', '', '2026-08-03T05:14:05.000Z', errorMessage),
      turnSettled('error'),
    ]);
    const finals = drainAll(path).filter((e) => e.kind === 'assistant_final');
    expect(finals).toHaveLength(1);
    expect(finals[0].terminalStatus).toBe('failed');
    expect(finals[0].terminalErrorCode).toBe('pi_credential_unavailable');
    expect(finals[0].terminalErrorSummary).toContain('Failed to resolve API key');
  });

  it('drops a held error when the turn settles as anything other than error', () => {
    // Defensive: a boundary whose lastStopReason is absent/unknown must not be
    // read as failure. Only the explicit 'error' value reports.
    const path = writeTranscript([
      sessionHeader(),
      userMsg('say PROBE_OK'),
      assistantFinal('error', '', '2026-08-03T05:14:01.000Z', 'upstream stream error: service unavailable'),
      turnSettled(null),
    ]);
    expect(drainAll(path).filter((e) => e.kind === 'assistant_final')).toHaveLength(0);
  });

  it('a successful answer clears the held error even if the boundary never arrives', () => {
    // Success first, boundary lost (Pi killed right after answering, or the
    // extension failed to load). The backstop must NOT resurrect the earlier
    // mid-turn error — that would reintroduce the exact false failure this
    // change removes, just delayed by the timeout.
    const path = writeTranscript([
      sessionHeader(),
      userMsg('say PROBE_OK'),
      assistantFinal('error', '', '2026-08-03T05:14:01.000Z', 'upstream stream error: service unavailable'),
      assistantFinal('stop', 'PROBE_OK', '2026-08-03T05:14:03.000Z'),
    ]);
    const t0 = 2_000_000;
    const first = drainPiTranscript(path, 0, t0);
    const finals = first.events.filter((e) => e.kind === 'assistant_final');
    expect(finals).toHaveLength(1);
    expect(finals[0].text).toBe('PROBE_OK');

    // Long past the timeout: still nothing — no phantom failure card.
    const late = drainPiTranscript(path, first.newOffset, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS * 3);
    expect(late.events).toHaveLength(0);
  });

  // ── /adopt: a user-started Pi never receives --extension ──────────────────
  //
  // Those sessions produce NO boundary marker at all, so this is the shape the
  // change degrades to when it gets no help from Pi. It must degrade to "late
  // but correct", never to "wrong" or "silent".

  it('without any boundary marker (adopt), a recovered turn still suppresses its mid-turn error', () => {
    // Suppression here rides on the real terminal, not the marker — so adopt
    // sessions get the false-alarm fix for free.
    const path = writeTranscript([
      sessionHeader(),
      userMsg('say PROBE_OK'),
      assistantFinal('error', '', '2026-08-03T05:14:01.000Z', 'upstream stream error: service unavailable'),
      assistantFinal('stop', 'PROBE_OK', '2026-08-03T05:14:03.000Z'),
    ]);
    const t0 = 3_000_000;
    const first = drainPiTranscript(path, 0, t0);
    const late = drainPiTranscript(path, first.newOffset, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS * 3);
    const all = [...first.events, ...late.events];
    expect(all.filter((e) => e.terminalStatus === 'failed')).toHaveLength(0);
    expect(all.some((e) => e.text === 'PROBE_OK')).toBe(true);
  });

  it('without any boundary marker (adopt), a genuinely failed turn is still reported via the timeout', () => {
    const path = writeTranscript([
      sessionHeader(),
      userMsg('say PROBE_OK'),
      assistantFinal('error', '', '2026-08-03T05:14:01.000Z', 'upstream stream error: service unavailable'),
    ]);
    const t0 = 4_000_000;
    const first = drainPiTranscript(path, 0, t0);
    const late = drainPiTranscript(path, first.newOffset, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS);
    const fails = [...first.events, ...late.events].filter((e) => e.terminalStatus === 'failed');
    expect(fails).toHaveLength(1);
    expect(fails[0].terminalErrorCode).toBe('codex_upstream_error');
  });

  // ── Steer during retry backoff (found in review) ──────────────────────────
  //
  // Pi's retry entry re-reads the steering queue at the TOP of the loop
  // ("Check for steering messages at start", agent-loop.ts), so input that
  // lands during the 2s/4s/8s backoff writes its user record BETWEEN the error
  // and its retry. Releasing a held error there posts a failure card for a turn
  // that then succeeds — the exact false alarm this mechanism exists to remove.
  // Botmux runs Pi with supportsTypeAhead, so this is a live path.

  it('does not report a failure when a steer lands between an error and its retry', () => {
    const path = writeTranscript([
      sessionHeader(),
      turnSettled(null, '2026-08-03T05:13:30.000Z'),   // session_start announce
      userMsg('原始问题'),
      assistantFinal('error', '', '2026-08-03T05:14:01.000Z', 'upstream stream error: service unavailable'),
      userMsg('补一句（steer，落在 backoff 期间）', '2026-08-03T05:14:03.000Z'),
      assistantFinal('stop', 'ANSWER', '2026-08-03T05:14:06.000Z'),
      turnSettled('stop'),
    ]);
    const events = drainAll(path);
    const finals = events.filter((e) => e.kind === 'assistant_final');
    expect(finals).toHaveLength(1);
    expect(finals[0].text).toBe('ANSWER');
    expect(events.filter((e) => e.terminalStatus === 'failed')).toHaveLength(0);
  });

  it('still reports a first-turn failure even though the announce marker carries no verdict', () => {
    // The session_start announcement uses lastStopReason:null purely to say
    // "the extension is live". It must never be mistaken for "this turn ended
    // cleanly", or a held error would be silently dropped.
    const path = writeTranscript([
      sessionHeader(),
      userMsg('原始问题'),
      assistantFinal('error', '', '2026-08-03T05:14:01.000Z', 'upstream stream error: service unavailable'),
      turnSettled(null, '2026-08-03T05:14:02.000Z'),   // announce arrives late
      turnSettled('error', '2026-08-03T05:14:03.000Z'),
    ]);
    const fails = drainAll(path).filter((e) => e.terminalStatus === 'failed');
    expect(fails).toHaveLength(1);
    expect(fails[0].terminalErrorCode).toBe('codex_upstream_error');
  });

  it('without any marker, a failed turn the user simply retyped after is still reported', () => {
    // Marker-less transcripts (adopt, compiled binary, sessions predating the
    // extension) have no boundary to resolve the hold, and the NEXT turn's
    // terminal would clear it — so the user record must still release. Measured
    // on real transcripts: 104 error records are immediately followed by a new
    // user record. Gating this on a marker silently swallowed 109 of 120 real
    // failures when first attempted.
    const path = writeTranscript([
      sessionHeader(),
      userMsg('第一个问题'),
      assistantFinal('error', '', '2026-08-03T05:14:01.000Z', 'upstream stream error: service unavailable'),
      userMsg('（放弃，重新问）', '2026-08-03T05:20:00.000Z'),
      assistantFinal('stop', 'ANSWER', '2026-08-03T05:20:10.000Z'),
    ]);
    const events = drainAll(path);
    const fails = events.filter((e) => e.terminalStatus === 'failed');
    expect(fails).toHaveLength(1);
    expect(events.some((e) => e.text === 'ANSWER')).toBe(true);
  });

  it('a SECOND declaration marker (resume re-fires session_start) does not swallow a held failure', () => {
    // `session_start` fires on every Pi start, resume included, so declaration
    // markers are not unique. Guarding only the FIRST one let a later
    // declaration fall through to the "turn settled cleanly" branch and drop
    // the hold — turning "pi died mid-turn, then botmux resumed it" into a
    // silently lost failure. Reported in review after the first-declaration-only
    // guard shipped; verified against this exact shape.
    const path = writeTranscript([
      sessionHeader(),
      turnSettled(null, '2026-08-03T05:13:30.000Z'),   // announce (first start)
      userMsg('原始问题'),
      assistantFinal('error', '', '2026-08-03T05:14:01.000Z', 'upstream stream error: service unavailable'),
      turnSettled(null, '2026-08-03T05:14:30.000Z'),   // announce again (resume)
    ]);
    const t0 = 6_000_000;
    const first = drainPiTranscript(path, 0, t0);
    expect(first.events.filter((e) => e.terminalStatus === 'failed')).toHaveLength(0);
    // The hold must survive the second declaration and still reach the backstop.
    const late = drainPiTranscript(path, first.newOffset, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS);
    const fails = late.events.filter((e) => e.terminalStatus === 'failed');
    expect(fails).toHaveLength(1);
    expect(fails[0].terminalErrorCode).toBe('codex_upstream_error');
  });

  it('emits assistant_final on stopReason:length as a completed (truncated) answer', () => {
    const path = writeTranscript([
      sessionHeader(),
      userMsg('write a very long essay'),
      assistantFinal('length', 'Partial answer that hit the token cap'),
    ]);
    const finals = drainAll(path).filter((e) => e.kind === 'assistant_final');
    expect(finals).toHaveLength(1);
    expect(finals[0].text).toBe('Partial answer that hit the token cap');
    // length is a real answer → completed default (no failed status).
    expect(finals[0].terminalStatus).toBeUndefined();
  });

  it('does NOT close the turn on a LENGTH message that still carries tool calls (Pi fails truncated calls and loops)', () => {
    // A `length` whose message has tool calls: Pi runs
    // failToolCallsFromTruncatedMessage → terminate:false and KEEPS looping.
    // Not a boundary; only the later terminal record closes the turn.
    const path = writeTranscript([
      sessionHeader(),
      userMsg('do a big multi-step task'),
      assistantTerminalWithTool('length', '2026-08-03T05:13:50.000Z'),
      toolResult('tool failed: truncated args'),
      assistantToolUse('2026-08-03T05:13:55.000Z'),
      toolResult('ok'),
      assistantFinal('stop', 'All done'),
    ]);
    const finals = drainAll(path).filter((e) => e.kind === 'assistant_final');
    // Exactly ONE final — the tool-call-free `stop` at the end. The mid-turn
    // `length`+toolCall record is skipped.
    expect(finals).toHaveLength(1);
    expect(finals[0].text).toBe('All done');
    expect(finals[0].terminalStatus).toBeUndefined();
  });

  it('does NOT close the turn on a STOP message that carries a tool call (agent-loop keeps looping)', () => {
    // A `stop`+toolCall enters executeToolCalls; unless the batch returns
    // terminate:true the agent loops and the REAL final comes later. Emitting on
    // the stop+toolCall would publish a premature final and orphan the true one,
    // breaking type-ahead attribution — so it must be skipped (only a
    // tool-call-free terminal closes the turn).
    const path = writeTranscript([
      sessionHeader(),
      userMsg('run a tool then answer'),
      assistantTerminalWithTool('stop', '2026-08-03T05:13:50.000Z'),
      toolResult('tool output'),
      assistantFinal('stop', 'Final answer'),
    ]);
    const finals = drainAll(path).filter((e) => e.kind === 'assistant_final');
    // Exactly ONE final — the tool-call-free `stop`. The stop+toolCall is skipped.
    expect(finals).toHaveLength(1);
    expect(finals[0].text).toBe('Final answer');
    expect(finals[0].terminalStatus).toBeUndefined();
  });

  it('steer-merge shape: user1 → tools → user2 (dequeue time) → one assistant_final', () => {
    // Verified live on pi 0.80.6: a message submitted while busy is steered into
    // the active turn; its user record is written at dequeue time and the turn
    // emits ONE final. The drain surfaces both user events + the single final;
    // CodexBridgeQueue's HOL-drop attributes the final to the newest turn.
    const path = writeTranscript([
      sessionHeader(),
      userMsg('slow first turn', '2026-08-03T05:13:39.000Z'),
      assistantToolUse('2026-08-03T05:13:42.000Z'),
      toolResult('FIRST_TURN_DONE', '2026-08-03T05:14:04.000Z'),
      // user2 written at dequeue time (same ts as the unblocking toolResult).
      userMsg('queued while busy', '2026-08-03T05:14:04.060Z'),
      assistantFinal('stop', 'SECOND_QUEUED_REPLY', '2026-08-03T05:14:05.000Z'),
    ]);
    const events = drainAll(path);
    expect(events.map((e) => e.kind)).toEqual(['user', 'user', 'assistant_final']);
    expect(events[1].text).toBe('queued while busy');
    expect(events[2].text).toBe('SECOND_QUEUED_REPLY');
  });

  it('ignores non-message rows and bashExecution/toolResult roles', () => {
    const path = writeTranscript([
      sessionHeader(),
      { type: 'model_change', provider: 'p', modelId: 'm' },
      { type: 'thinking_level_change', thinkingLevel: 'medium' },
      { type: 'message', timestamp: '2026-08-03T05:13:00.100Z', message: { role: 'bashExecution', content: null } },
      userMsg('hi'),
      assistantFinal('stop', 'hello'),
    ]);
    const events = drainAll(path);
    expect(events.map((e) => e.kind)).toEqual(['user', 'assistant_final']);
  });

  it('is incremental + uuid-stable: re-draining from the new offset yields no duplicates', () => {
    const records = [
      sessionHeader(),
      userMsg('m1'),
      assistantFinal('stop', 'r1'),
    ];
    const path = writeTranscript(records);
    const first = drainPiTranscript(path, 0);
    expect(first.events).toHaveLength(2);
    // Re-drain from the advanced offset: nothing new.
    const second = drainPiTranscript(path, first.newOffset);
    expect(second.events).toHaveLength(0);
    expect(second.newOffset).toBe(first.newOffset);
    // uuids are <path>:<byteOffset> — stable and unique per record.
    expect(new Set(first.events.map((e) => e.uuid)).size).toBe(2);
  });

  it('reads only complete lines; a partial trailing line is left as pendingTail', () => {
    const path = writeTranscript([sessionHeader(), userMsg('m1'), assistantFinal('stop', 'r1')]);
    // Append a partial (newline-less) record; the drain must not parse it.
    writeFileSync(path, JSON.stringify(sessionHeader()) + '\n'
      + JSON.stringify(userMsg('m1')) + '\n'
      + JSON.stringify(assistantFinal('stop', 'r1')) + '\n'
      + '{"type":"message","message":{"role":"assis');
    const result = drainPiTranscript(path, 0);
    expect(result.events.map((e) => e.kind)).toEqual(['user', 'assistant_final']);
    expect(result.pendingTail.startsWith('{"type":"message"')).toBe(true);
  });

  it('parses numeric epoch milliseconds timestamp correctly', () => {
    const numTs = 1791510055869;
    const records = [
      sessionHeader(),
      { type: 'message', timestamp: numTs, message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
      { type: 'message', timestamp: numTs + 1000, message: { role: 'assistant', content: [{ type: 'text', text: 'world' }], stopReason: 'stop' } },
    ];
    const path = writeTranscript(records);
    const result = drainPiTranscript(path, 0);
    expect(result.events).toHaveLength(2);
    expect(result.events[0].timestampMs).toBe(numTs);
    expect(result.events[1].timestampMs).toBe(numTs + 1000);
  });
});

// Before retrying a failed request Pi appends a `context_edit` that drops that
// record from the model's context (`replacement: null`); when it gives up it
// writes none. Live shape (10-28): a provider stream hung
// for an hour, ended with `Stream ended without finish_reason`, Pi retried and
// the retry hung again — the 300s backstop reported the turn as failed while
// Pi was still retrying it.
describe('drainPiTranscript: retries Pi records', () => {
  beforeEach(() => { rmSync(ROOT, { recursive: true, force: true }); resetPiPendingTurnState(); });
  afterEach(() => { rmSync(ROOT, { recursive: true, force: true }); resetPiPendingTurnState(); });

  const STREAM_ENDED = 'Stream ended without finish_reason';
  function withId<T extends object>(id: string, record: T): T & { id: string } {
    return { ...record, id };
  }
  function retryEdit(targetId: string, ts: string, replacement: unknown = null) {
    return { type: 'context_edit', id: `edit-${targetId}`, timestamp: ts, targetId, replacement };
  }
  function append(path: string, records: object[]): void {
    appendFileSync(path, records.map((o) => JSON.stringify(o)).join('\n') + '\n');
  }

  it('keeps a retried error unreported past the timeout until the retry lands', () => {
    const path = writeTranscript([
      sessionHeader(),
      turnSettled(null, '2026-10-28T13:00:00.000Z'),
      userMsg('复审 PR', '2026-10-28T13:00:01.000Z'),
      assistantToolUse('2026-10-28T13:00:03.000Z'),
      toolResult('r1', '2026-10-28T13:00:03.100Z'),
      withId('e1', assistantFinal('error', '', '2026-10-28T14:00:03.953Z', STREAM_ENDED)),
      retryEdit('e1', '2026-10-28T14:00:03.957Z'),
    ]);
    const t0 = 20_000_000;
    const first = drainPiTranscript(path, 0, t0);
    // An hour of retrying, polled the whole way: never reported.
    let offset = first.newOffset;
    const quiet: PiBridgeEvent[] = [...first.events];
    for (let now = t0 + 1_000; now <= t0 + 3_600_000; now += 60_000) {
      const r = drainPiTranscript(path, offset, now);
      quiet.push(...r.events);
      offset = r.newOffset;
    }
    expect(quiet.filter((e) => e.kind === 'assistant_final')).toHaveLength(0);

    append(path, [
      assistantToolUse('2026-10-28T15:00:07.000Z'),
      toolResult('r2', '2026-10-28T15:00:07.100Z'),
      assistantFinal('stop', 'REVIEW_DONE', '2026-10-28T15:10:00.000Z'),
      turnSettled('stop', '2026-10-28T15:10:00.010Z'),
    ]);
    const finals = drainPiTranscript(path, offset, t0 + 3_700_000).events.filter((e) => e.kind === 'assistant_final');
    expect(finals).toHaveLength(1);
    expect(finals[0].text).toBe('REVIEW_DONE');
    expect(finals[0].terminalStatus).toBeUndefined();
  });

  it('a steer during a recorded retry is not read as a new turn, even before any marker was seen', () => {
    // A worker that re-attached mid-turn reads from the restored turn onward,
    // so it has not seen this session's markers.
    const path = writeTranscript([
      userMsg('复审 PR', '2026-10-28T13:00:01.000Z'),
      assistantToolUse('2026-10-28T13:00:03.000Z'),
      toolResult('r1', '2026-10-28T13:00:03.100Z'),
      withId('e1', assistantFinal('error', '', '2026-10-28T14:00:03.953Z', STREAM_ENDED)),
      retryEdit('e1', '2026-10-28T14:00:03.957Z'),
      userMsg('重新请你复审（重试期间发来，被 Pi 当作 steer）', '2026-10-28T14:00:05.000Z'),
      assistantFinal('stop', 'REVIEW_DONE', '2026-10-28T14:30:00.000Z'),
    ]);
    const events = drainAll(path);
    expect(events.filter((e) => e.terminalStatus === 'failed')).toHaveLength(0);
    expect(events.filter((e) => e.kind === 'assistant_final').map((e) => e.text)).toEqual(['REVIEW_DONE']);
  });

  it('reports the last error once when Pi gives up after retrying', () => {
    // With the boundary marker…
    const marked = writeTranscript([
      sessionHeader(),
      turnSettled(null, '2026-10-28T13:00:00.000Z'),
      userMsg('复审 PR', '2026-10-28T13:00:01.000Z'),
      withId('e1', assistantFinal('error', '', '2026-10-28T14:00:03.953Z', STREAM_ENDED)),
      retryEdit('e1', '2026-10-28T14:00:03.957Z'),
      withId('e2', assistantFinal('error', '', '2026-10-28T15:00:06.504Z', 'upstream stream error: service unavailable')),
      turnSettled('error', '2026-10-28T15:00:06.510Z'),
    ]);
    const fails = drainAll(marked).filter((e) => e.terminalStatus === 'failed');
    expect(fails).toHaveLength(1);
    expect(fails[0].timestampMs).toBe(Date.parse('2026-10-28T15:00:06.504Z'));
    expect(fails[0].terminalErrorCode).toBe('codex_upstream_error');

    // …and without it: the error Pi did not retry falls back to the timeout.
    resetPiPendingTurnState();
    const bare = writeTranscript([
      userMsg('复审 PR', '2026-10-28T13:00:01.000Z'),
      withId('e1', assistantFinal('error', '', '2026-10-28T14:00:03.953Z', STREAM_ENDED)),
      retryEdit('e1', '2026-10-28T14:00:03.957Z'),
      withId('e2', assistantFinal('error', '', '2026-10-28T15:00:06.504Z', 'upstream stream error: service unavailable')),
    ]);
    const t0 = 30_000_000;
    const first = drainPiTranscript(bare, 0, t0);
    expect(first.events.filter((e) => e.kind === 'assistant_final')).toHaveLength(0);
    const late = drainPiTranscript(bare, first.newOffset, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS).events
      .filter((e) => e.terminalStatus === 'failed');
    expect(late).toHaveLength(1);
    expect(late[0].timestampMs).toBe(Date.parse('2026-10-28T15:00:06.504Z'));
  });

  it('a retry the user cancels is reported by the boundary marker', () => {
    // Escape during the backoff cancels the retry; Pi settles the turn on the
    // error it was about to retry.
    const path = writeTranscript([
      sessionHeader(),
      turnSettled(null, '2026-10-28T13:00:00.000Z'),
      userMsg('复审 PR', '2026-10-28T13:00:01.000Z'),
      withId('e1', assistantFinal('error', '', '2026-10-28T14:00:03.953Z', STREAM_ENDED)),
      retryEdit('e1', '2026-10-28T14:00:03.957Z'),
      turnSettled('error', '2026-10-28T14:00:05.000Z'),
    ]);
    const fails = drainAll(path).filter((e) => e.terminalStatus === 'failed');
    expect(fails).toHaveLength(1);
    expect(fails[0].timestampMs).toBe(Date.parse('2026-10-28T14:00:03.953Z'));
  });

  it('an edit that does not drop the held error is not a retry', () => {
    for (const edit of [
      retryEdit('some-other-entry', '2026-10-28T14:00:03.957Z'),
      retryEdit('e1', '2026-10-28T14:00:03.957Z', { role: 'assistant', content: [] }),
    ]) {
      resetPiPendingTurnState();
      const path = writeTranscript([
        userMsg('复审 PR', '2026-10-28T13:00:01.000Z'),
        withId('e1', assistantFinal('error', '', '2026-10-28T14:00:03.953Z', STREAM_ENDED)),
        edit,
      ]);
      const t0 = 40_000_000;
      const first = drainPiTranscript(path, 0, t0);
      const late = drainPiTranscript(path, first.newOffset, t0 + PI_TURN_BOUNDARY_TIMEOUT_MS).events;
      expect(late.filter((e) => e.terminalStatus === 'failed')).toHaveLength(1);
    }
  });
});

// Pi writes input it accepted while busy only once it dequeues it; the
// extension's marker is the in-band evidence the turn is queued, and the
// settle marker says Pi has finished every queued continuation.
describe('drainPiTranscript: queued input and settle markers', () => {
  it('surfaces the queued-input marker and the settle marker in file order', () => {
    resetPiPendingTurnState();
    const path = writeTranscript([
      sessionHeader(),
      userMsg('first turn', '2026-08-03T05:13:39.000Z'),
      assistantToolUse('2026-08-03T05:13:40.000Z'),
      { type: 'custom', timestamp: '2026-08-03T05:13:41.000Z', customType: 'botmux-input-queued', data: { behavior: 'steer' } },
      toolResult('done', '2026-08-03T05:13:50.000Z'),
      userMsg('queued turn', '2026-08-03T05:13:50.001Z'),
      assistantFinal('stop', 'answer', '2026-08-03T05:13:51.000Z'),
      turnSettled('stop', '2026-08-03T05:13:52.000Z'),
    ]);
    const events = drainAll(path).filter(ev => ev.kind !== 'cot');
    expect(events.map(ev => ev.kind)).toEqual(['user', 'input_queued', 'user', 'assistant_final', 'cli_settled']);
    expect(events[1]).toMatchObject({ timestampMs: Date.parse('2026-08-03T05:13:41.000Z'), sourceSessionId: SESSION_ID });
  });
});

describe('drainPiTranscript & readLatestPiRuntime: per-turn model propagation', () => {
  beforeEach(() => { rmSync(ROOT, { recursive: true, force: true }); resetPiPendingTurnState(); });
  afterEach(() => { rmSync(ROOT, { recursive: true, force: true }); resetPiPendingTurnState(); });

  it('captures per-turn replyModel across mid-session model switches and tracks latestModel', () => {
    const path = writeTranscript([
      sessionHeader(),
      { type: 'model_change', timestamp: '2026-08-03T05:13:01.000Z', provider: 'relay', modelId: 'deepseek-4.1-flash' },
      userMsg('turn one', '2026-08-03T05:13:10.000Z'),
      {
        type: 'message',
        timestamp: '2026-08-03T05:13:12.000Z',
        message: { role: 'assistant', provider: 'relay', model: 'deepseek-4.1-flash', content: [{ type: 'text', text: 'first answer' }], stopReason: 'stop' },
      },
      { type: 'model_change', timestamp: '2026-08-03T05:13:20.000Z', provider: 'relay', modelId: 'gpt-6.2-sol' },
      userMsg('turn two', '2026-08-03T05:13:21.000Z'),
      {
        type: 'message',
        timestamp: '2026-08-03T05:13:23.000Z',
        message: { role: 'assistant', provider: 'relay', model: 'gpt-6.2-sol', content: [{ type: 'text', text: 'second answer' }], stopReason: 'stop' },
      },
    ]);
    const drained = drainPiTranscript(path, 0);
    const finals = drained.events.filter(ev => ev.kind === 'assistant_final');
    expect(finals.map(ev => ({ text: ev.text, replyModel: ev.replyModel }))).toEqual([
      { text: 'first answer', replyModel: 'deepseek-4.1-flash' },
      { text: 'second answer', replyModel: 'gpt-6.2-sol' },
    ]);
    expect(drained.latestModel).toBe('gpt-6.2-sol');
    expect(readLatestPiRuntime(path)).toEqual({ model: 'gpt-6.2-sol' });
  });

  it('preserves replyModel on held error flushes and ignores empty or synthetic model placeholders', () => {
    const path = writeTranscript([
      sessionHeader(),
      turnSettled(null, '2026-08-03T05:13:00.000Z'),
      userMsg('synthetic turn', '2026-08-03T05:13:01.000Z'),
      {
        type: 'message',
        timestamp: '2026-08-03T05:13:02.000Z',
        message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' },
      },
      userMsg('failing turn', '2026-08-03T05:13:10.000Z'),
      {
        type: 'message',
        id: 'err-1',
        timestamp: '2026-08-03T05:13:11.000Z',
        message: { role: 'assistant', model: 'deepseek-4.1-flash', content: [], stopReason: 'error', errorMessage: 'gateway 502' },
      },
      turnSettled('error', '2026-08-03T05:13:12.000Z'),
    ]);
    const drained = drainPiTranscript(path, 0);
    const finals = drained.events.filter(ev => ev.kind === 'assistant_final');
    expect(finals).toHaveLength(2);
    expect(finals[0].replyModel).toBeUndefined();
    expect(finals[1].terminalStatus).toBe('failed');
    expect(finals[1].replyModel).toBe('deepseek-4.1-flash');
    expect(drained.latestModel).toBe('deepseek-4.1-flash');
  });

  it('reads mid-turn toolUse and model_change records while ignoring an incomplete trailing line', () => {
    const path = writeTranscript([
      sessionHeader(),
      { type: 'model_change', timestamp: '2026-08-03T05:13:01.000Z', provider: 'relay', modelId: 'deepseek-4.1-flash' },
      userMsg('run send', '2026-08-03T05:13:10.000Z'),
      {
        type: 'message',
        timestamp: '2026-08-03T05:13:11.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'toolCall', name: 'bash', arguments: { command: 'botmux send --response-kind final hi' } }],
          stopReason: 'toolUse',
        },
      },
    ]);
    appendFileSync(path, '{"type":"model_change","modelId":"partial-unterminated-model"');
    expect(readLatestPiRuntime(path)).toEqual({ model: 'claude-sonnet-4-6' });

    const drained = drainPiTranscript(path, 0);
    expect(drained.latestModel).toBe('claude-sonnet-4-6');
    expect(drained.events.filter(ev => ev.kind === 'assistant_final')).toHaveLength(0);

    const switchOnlyPath = writeTranscript([
      sessionHeader(),
      { type: 'model_change', timestamp: '2026-08-03T05:13:01.000Z', provider: 'relay', modelId: 'deepseek-4.1-flash' },
      { type: 'model_change', timestamp: '2026-08-03T05:13:05.000Z', provider: 'relay', modelId: 'gemini-4-neon' },
    ]);
    expect(readLatestPiRuntime(switchOnlyPath)).toEqual({ model: 'gemini-4-neon' });
    expect(readLatestPiRuntime(join(ROOT, 'does-not-exist.jsonl'))).toEqual({});
  });

  it('gates structured-bridge replyRuntime propagation to ordinary Pi turns and adopt turns', () => {
    expect(resolveStructuredBridgeReplyRuntime({ replyModel: 'deepseek-4.1-flash' }, { adoptMode: false, cliId: 'pi' }))
      .toEqual({ replyModel: 'deepseek-4.1-flash' });
    expect(resolveStructuredBridgeReplyRuntime({ replyModel: 'gpt-6.2-sol', replyReasoningEffort: 'high' }, { adoptMode: false, cliId: 'codex' }))
      .toEqual({});
    expect(resolveStructuredBridgeReplyRuntime({ replyModel: 'gpt-6.2-sol', replyReasoningEffort: 'high' }, { adoptMode: true, cliId: 'codex' }))
      .toEqual({ replyModel: 'gpt-6.2-sol', replyReasoningEffort: 'high' });
    expect(resolveStructuredBridgeReplyRuntime({ replyModel: '   ' }, { adoptMode: true, cliId: 'pi' }))
      .toEqual({});
  });

  it('unwraps Botmux pi-initial-prompts @file expansion so first-turn exactUserInputMatch succeeds', () => {
    const promptBody = '<role context="team">Botmux</role>\n请帮我排查下 `</file>` 相关问题。';
    const promptPath = '/home/tester/.botmux/data/pi-initial-prompts/sess-first/initial.prompt.md';
    const wrapped = `<file name="${promptPath}">\n${promptBody}\n</file>\n`;
    const transcriptPath = writeTranscript([
      sessionHeader(),
      { type: 'model_change', timestamp: '2026-08-03T05:13:01.000Z', provider: 'airouterk2', modelId: 'deepseek-4.1-flash' },
      {
        type: 'message',
        id: 'dd84cdc8',
        timestamp: '2026-08-03T05:13:02.000Z',
        message: { role: 'user', content: [{ type: 'text', text: wrapped }] },
      },
    ]);

    const drained = drainPiTranscript(transcriptPath, 0);
    expect(drained.events).toHaveLength(1);
    expect(drained.events[0]).toMatchObject({
      kind: 'user',
      text: promptBody,
      nativeTurnId: 'dd84cdc8',
      sourceSessionId: SESSION_ID,
    });

    const queue = new CodexBridgeQueue();
    const observed: Array<{ turnId: string; nativeTurnId?: string; exactUserInputMatch: boolean }> = [];
    queue.setTurnStartObserver((turn, evidence) => {
      observed.push({
        turnId: turn.turnId,
        nativeTurnId: turn.nativeTurnId,
        exactUserInputMatch: evidence?.exactUserInputMatch === true,
      });
    });
    queue.mark('turn-1', promptBody, Date.parse('2026-08-03T05:13:01.500Z'), 1, undefined, undefined, false, `@${promptPath}`);
    queue.ingest(drained.events);

    expect(queue.peek()[0]?.exactUserInputMatch).toBe(true);
    expect(observed).toEqual([{ turnId: 'turn-1', nativeTurnId: 'dd84cdc8', exactUserInputMatch: true }]);
  });

  it('leaves ordinary <file> user messages, multi-@file expansions, and empty wrappers intact', () => {
    const literalUserXml = '<file name="/tmp/user-notes.md">\nhello\n</file>';
    expect(unwrapPiInitialPromptFileExpansion(literalUserXml)).toBe(literalUserXml);

    const multiFile = '<file name="/tmp/a.txt">\nalpha\n</file>\n<file name="/tmp/b.txt">\nbeta\n</file>';
    expect(unwrapPiInitialPromptFileExpansion(multiFile)).toBe(multiFile);

    const emptyWrapper = '<file name="/data/pi-initial-prompts/sess-empty/initial.prompt.md">\n   \n</file>';
    expect(unwrapPiInitialPromptFileExpansion(emptyWrapper)).toBe(emptyWrapper);

    const windowsWrapper = '<file name="C:\\data\\pi-initial-prompts\\sess-win\\initial.prompt.md">\r\nhello win\r\n</file>\r\n';
    expect(unwrapPiInitialPromptFileExpansion(windowsWrapper)).toBe('hello win');

    // A literal <file> message sent in chat must still exact-match when not wrapped by initial.prompt.md.
    const transcriptPath = writeTranscript([
      sessionHeader(),
      {
        type: 'message',
        id: 'u-literal',
        timestamp: '2026-08-03T05:13:02.000Z',
        message: { role: 'user', content: [{ type: 'text', text: literalUserXml }] },
      },
    ]);
    const queue = new CodexBridgeQueue();
    queue.mark('turn-literal', literalUserXml, Date.parse('2026-08-03T05:13:01.000Z'));
    queue.ingest(drainPiTranscript(transcriptPath, 0).events);
    expect(queue.peek()[0]?.exactUserInputMatch).toBe(true);
  });

  it('preserves a target initial.prompt.md block followed by another @file block verbatim', () => {
    const promptPath = '/home/tester/.botmux/data/pi-initial-prompts/sess-multi/initial.prompt.md';
    const otherPath = '/tmp/extra-context.txt';
    // Exact Pi processFileArguments concatenation for two @file argv args:
    // each block is `<file name="...">\n${content}\n</file>\n`.
    const multiBlock =
      `<file name="${promptPath}">\nfirst prompt body\n</file>\n`
      + `<file name="${otherPath}">\nsecond file body\n</file>`;
    expect(unwrapPiInitialPromptFileExpansion(multiBlock)).toBe(multiBlock);

    const transcriptPath = writeTranscript([
      sessionHeader(),
      {
        type: 'message',
        id: 'u-multi',
        timestamp: '2026-08-03T05:13:02.000Z',
        message: { role: 'user', content: [{ type: 'text', text: multiBlock }] },
      },
    ]);
    const drained = drainPiTranscript(transcriptPath, 0);
    expect(drained.events).toHaveLength(1);
    // The greedy capture must not leave a residual `</file>` / second `<file>` tag.
    expect(drained.events[0]).toMatchObject({ kind: 'user', text: multiBlock });

    // The logical Botmux prompt is only the initial-prompt body; the extra @file
    // block makes whole-input equality fail, as it did before unwrapping.
    const queue = new CodexBridgeQueue();
    queue.mark('turn-multi', 'first prompt body', Date.parse('2026-08-03T05:13:01.500Z'));
    queue.ingest(drained.events);
    expect(queue.peek()[0]?.exactUserInputMatch).toBe(false);
  });
});
