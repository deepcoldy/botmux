/**
 * Tests for the JSONL transcript reader used by adopt-bridge mode.
 *
 *   - drainTranscript handles missing files, half-written tail lines,
 *     truncation, and malformed lines without throwing.
 *   - pickAssistantTextEvents filters out user / sidechain / tool-only events.
 *   - extractAssistantText / joinAssistantText concatenate multi-block text.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, openSync, writeSync, closeSync, ftruncateSync, utimesSync, mkdirSync, renameSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { hasTrailingBridgeSentinelLine, shouldSuppressBridgeEmit } from '../src/services/bridge-fallback-gate.js';
import {
  drainTranscript,
  normaliseForFingerprint,
  normaliseTranscriptFingerprintCandidates,
  pickAssistantTextEvents,
  extractAssistantText,
  joinAssistantText,
  trailingAssistantText,
  isClaudeMemoryToolUse,
  findLatestJsonl,
  findJsonlContainingFingerprint,
  jsonlContainsFingerprint,
  extractAssistantTurns,
  extractLastAssistantTurn,
  isMeaningfulUserEvent,
  isMeaningfulQueuedCommand,
  isMidTurnAbsorbedQueuedCommand,
  isIntraTurnAttachmentEvent,
  isScheduledTurnStartEvent,
  cronCreateToolUseIds,
  cronCreateAcks,
  findJsonlsContainingExactContent,
  splitTranscriptEventsByCutoff,
  isTranscriptRateLimitEvent,
  transcriptFilesSignature,
  classifyClaudeTerminalEvent,
  isClaudeTurnTerminalEvent,
  isClaudeRefusalErrorEvent,
  isSyntheticNoModelReplyEvent,
  apiErrorMessageText,
  claudeGoalAbortNotice,
  ClaudeGoalAbortWatch,
  transcriptShowsTurnDurationMarker,
  transcriptHoldsConversation,
  absorbedInputReplyText,
  AbsorbedReplyCollector,
  BackgroundTaskTracker,
  backgroundTaskStopsInSiblingTranscripts,
  BACKGROUND_TASK_AWAITING_ACK_MAX,
  BACKGROUND_TASK_ACK_BY_TOOL_USE_MAX,
  BACKGROUND_TASK_SETTLED_MAX,
  BACKGROUND_TASK_LIVE_MAX,
  SIBLING_STOP_SCAN_OFFSETS_MAX,
  type TranscriptEvent,
} from '../src/services/claude-transcript.js';

describe('queued command provenance', () => {
  const queued = (metadata: Record<string, unknown> = {}, prompt = 'Continue the request'): TranscriptEvent => ({
    type: 'attachment',
    uuid: 'queued-provenance',
    attachment: { type: 'queued_command', commandMode: 'prompt', prompt, ...metadata },
  });

  it.each([
    ['with nested metadata', { origin: { kind: 'peer' }, isMeta: true }],
    ['without the optional metadata flag', { origin: { kind: 'peer' } }],
    ['with a false metadata flag', { origin: { kind: 'peer' }, isMeta: false }],
    ['with additional sender fields', { origin: { kind: 'peer', from: 'worker', senderTaskId: 'agent-1' }, isMeta: true }],
  ])('keeps a peer report %s inside the current turn', (_name, metadata) => {
    const event = queued(metadata, '<agent-message from="worker">Partial result</agent-message>');
    expect(isMeaningfulQueuedCommand(event)).toBe(false);
    expect(isMidTurnAbsorbedQueuedCommand(event)).toBe(false);
    expect(isIntraTurnAttachmentEvent(event)).toBe(true);
  });

  it('recognizes peer provenance without relying on an XML wrapper', () => {
    const event = queued({ origin: { kind: 'peer' } }, 'Partial result without markup');
    expect(isMeaningfulQueuedCommand(event)).toBe(false);
    expect(isIntraTurnAttachmentEvent(event)).toBe(true);
  });

  it('does not treat a peer report rendered as a reminder as an absorbed human input', () => {
    const event = { ...queued({ origin: { kind: 'peer' }, isMeta: true }), renderedRole: 'system' };
    expect(isMeaningfulQueuedCommand(event)).toBe(false);
    expect(isMidTurnAbsorbedQueuedCommand(event)).toBe(false);
    expect(isIntraTurnAttachmentEvent(event)).toBe(true);
  });

  it.each([
    ['legacy input without provenance', {}],
    ['human input with metadata', { origin: { kind: 'human' }, isMeta: true }],
    ['human input without metadata', { origin: { kind: 'human' } }],
  ])('continues to recognize %s as a submitted prompt', (_name, metadata) => {
    const event = queued(metadata, '<agent-message from="worker">User-supplied literal text</agent-message>');
    expect(isMeaningfulQueuedCommand(event)).toBe(true);
    expect(isMidTurnAbsorbedQueuedCommand(event)).toBe(false);
    expect(isIntraTurnAttachmentEvent(event)).toBe(false);
  });

  it('preserves the existing mid-turn rendering of a real human input', () => {
    const event = { ...queued({ origin: { kind: 'human' }, isMeta: true }), renderedRole: 'system' };
    expect(isMeaningfulQueuedCommand(event)).toBe(false);
    expect(isMidTurnAbsorbedQueuedCommand(event)).toBe(true);
    expect(isIntraTurnAttachmentEvent(event)).toBe(true);
  });

  it.each([
    ['task notification', queued({ commandMode: 'task-notification' })],
    ['empty prompt', queued({}, '')],
    ['sidechain prompt', { ...queued(), isSidechain: true }],
    ['non-queued attachment', { type: 'attachment', attachment: { type: 'edited_text_file', prompt: 'changed' } }],
  ])('does not start a turn for a %s', (_name, event) => {
    expect(isMeaningfulQueuedCommand(event)).toBe(false);
    expect(isMidTurnAbsorbedQueuedCommand(event)).toBe(false);
    expect(isIntraTurnAttachmentEvent(event)).toBe((_name !== 'sidechain prompt'));
  });
});

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bmx-tx-'));
  path = join(dir, 'session.jsonl');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function appendLine(obj: unknown): void {
  appendFileSync(path, JSON.stringify(obj) + '\n', 'utf8');
}

describe('drainTranscript', () => {
  it('changes its transcript signature only when a history input changes', () => {
    writeFileSync(path, 'first\n');
    const first = transcriptFilesSignature([path, join(dir, 'missing.jsonl')]);
    expect(transcriptFilesSignature([path, join(dir, 'missing.jsonl')])).toBe(first);

    appendFileSync(path, 'second\n');
    expect(transcriptFilesSignature([path, join(dir, 'missing.jsonl')])).not.toBe(first);
  });

  it('returns empty result when file does not exist', () => {
    const r = drainTranscript('/no/such/file.jsonl', 0);
    expect(r.events).toEqual([]);
    expect(r.newOffset).toBe(0);
  });

  it('reads complete lines, leaves trailing partial line for next drain', () => {
    appendLine({ type: 'assistant', uuid: 'u1', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } });
    // half line at the end (no \n yet)
    appendFileSync(path, '{"type":"assistant","uuid":"u2"', 'utf8');
    const r = drainTranscript(path, 0);
    expect(r.events.length).toBe(1);
    expect(r.events[0].uuid).toBe('u1');
    expect(r.pendingTail).toContain('"u2"');
    // newOffset must point at end of complete line, not the partial tail
    expect(r.newOffset).toBeLessThan(JSON.stringify({ type: 'assistant', uuid: 'u1', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }).length + 50);
  });

  it('continues from newOffset on subsequent drains', () => {
    appendLine({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'one' } });
    const r1 = drainTranscript(path, 0);
    expect(r1.events.length).toBe(1);
    appendLine({ type: 'assistant', uuid: 'u2', message: { role: 'assistant', content: [{ type: 'text', text: 'two' }] } });
    const r2 = drainTranscript(path, r1.newOffset);
    expect(r2.events.length).toBe(1);
    expect(r2.events[0].uuid).toBe('u2');
  });

  it('tracks the file and the actual complete-byte origin across idle reads and replacement', () => {
    appendLine({ type: 'other', uuid: 'old-file-record-with-a-long-id' });
    expect(drainTranscript(path, 0).appendStream).toBeUndefined();
    const first = drainTranscript(path, 0, true);
    expect(first.appendStream?.start).toBe(0);
    expect(first.appendStream?.fileIdentity).toBeTruthy();
    const idle = drainTranscript(path, first.newOffset, true);
    expect(idle.events).toEqual([]);
    expect(idle.appendStream).toEqual({ start: first.newOffset, fileIdentity: first.appendStream?.fileIdentity });

    // Keep the old inode alive so a replacement cannot reuse it.
    renameSync(path, `${path}.old`);
    appendLine({ type: 'other', uuid: 'replacement' });
    const replaced = drainTranscript(path, first.newOffset, true);
    expect(replaced.events.map(event => event.uuid)).toEqual(['replacement']);
    expect(replaced.appendStream?.start).toBe(0);
    expect(replaced.appendStream?.fileIdentity).not.toBe(first.appendStream?.fileIdentity);
  });

  it('skips malformed JSON lines silently', () => {
    appendFileSync(path, 'not-json\n', 'utf8');
    appendLine({ type: 'assistant', uuid: 'u1', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
    const r = drainTranscript(path, 0);
    expect(r.events.length).toBe(1);
    expect(r.events[0].uuid).toBe('u1');
  });

  it('detects shrinkage (size < lastOffset) and re-reads from 0', () => {
    // We don't claim to handle full file rotation (rare in practice — Claude
    // Code keeps one JSONL per session and never truncates), but we DO need
    // to recover when the file's current size is smaller than the offset we
    // held — otherwise the next drain would read garbage from a stale offset.
    appendLine({ type: 'assistant', uuid: 'u1', message: { role: 'assistant', content: [{ type: 'text', text: 'this-is-quite-a-long-payload-here-for-bytes' }] } });
    const r1 = drainTranscript(path, 0);
    const fd = openSync(path, 'r+');
    try { ftruncateSync(fd, 0); } finally { closeSync(fd); }
    appendLine({ type: 'assistant', uuid: 'u2', message: { role: 'assistant', content: [{ type: 'text', text: 'short' }] } });
    const r2 = drainTranscript(path, r1.newOffset);
    expect(r2.events.find(e => e.uuid === 'u2')).toBeDefined();
  });
});

describe('transcriptShowsTurnDurationMarker', () => {
  it('finds a main-thread turn_duration in the history behind the baseline', () => {
    appendLine({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } });
    appendLine({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn' } });
    appendLine({ type: 'system', subtype: 'turn_duration', uuid: 'd1', durationMs: 1200 });
    appendLine({ type: 'last-prompt', leafUuid: 'a1' });
    expect(transcriptShowsTurnDurationMarker(path)).toBe(true);
  });

  it('is false for a transcript that never wrote one, a sidechain one, or only a half-written one', () => {
    appendLine({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'turn_duration is just a word here' }], stop_reason: 'end_turn' } });
    appendLine({ type: 'system', subtype: 'turn_duration', uuid: 'side-d', isSidechain: true });
    expect(transcriptShowsTurnDurationMarker(path)).toBe(false);
    // A record still being written sits past the baseline cursor.
    appendFileSync(path, '{"type":"system","subtype":"turn_duration","uuid":"d-partial"', 'utf8');
    expect(transcriptShowsTurnDurationMarker(path)).toBe(false);
    expect(transcriptShowsTurnDurationMarker(join(dir, 'missing.jsonl'))).toBe(false);
  });
});

describe('pickAssistantTextEvents', () => {
  it('keeps assistant text events with uuid', () => {
    const events: TranscriptEvent[] = [
      { type: 'assistant', uuid: 'a', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
    ];
    expect(pickAssistantTextEvents(events).map(e => e.uuid)).toEqual(['a']);
  });

  it('drops user events', () => {
    const events: TranscriptEvent[] = [
      { type: 'user', uuid: 'u', message: { role: 'user', content: 'hi' } },
    ];
    expect(pickAssistantTextEvents(events)).toEqual([]);
  });

  it('drops sidechain (sub-agent) events', () => {
    const events: TranscriptEvent[] = [
      { type: 'assistant', uuid: 's', message: { role: 'assistant', content: [{ type: 'text', text: 'sub' }] }, ...({ isSidechain: true } as any) },
    ];
    expect(pickAssistantTextEvents(events)).toEqual([]);
  });

  it('drops tool_use-only events (no text block)', () => {
    const events: TranscriptEvent[] = [
      { type: 'assistant', uuid: 't', message: { role: 'assistant', content: [{ type: 'tool_use', text: undefined } as any] } },
    ];
    expect(pickAssistantTextEvents(events)).toEqual([]);
  });

  it('drops events without uuid', () => {
    const events: TranscriptEvent[] = [
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'no-uuid' }] } },
    ];
    expect(pickAssistantTextEvents(events)).toEqual([]);
  });

  it('drops the rate_limit API-error record so its text is not forwarded as a reply', () => {
    // rate_limit is surfaced as a `limited` state, not an assistant answer.
    const events: TranscriptEvent[] = [
      { type: 'assistant', uuid: 'rl', isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429, message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your session limit · resets 10:40pm" }] } },
    ];
    expect(pickAssistantTextEvents(events)).toEqual([]);
  });

  it('drops non-rate API-error text because structured terminal handling owns it', () => {
    const events: TranscriptEvent[] = [
      { type: 'assistant', uuid: 'se', isApiErrorMessage: true, error: 'server_error', message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: 500 internal' }] } },
    ];
    expect(pickAssistantTextEvents(events)).toEqual([]);
  });
});

describe('isTranscriptRateLimitEvent', () => {
  it('is true for a rate_limit error record', () => {
    const ev: TranscriptEvent = { type: 'assistant', uuid: 'r', error: 'rate_limit', apiErrorStatus: 429, isApiErrorMessage: true, message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your session limit · resets 10:40pm" }] } };
    expect(isTranscriptRateLimitEvent(ev)).toBe(true);
  });

  it('is true when only apiErrorStatus is 429 (defensive)', () => {
    const ev: TranscriptEvent = { type: 'assistant', uuid: 'r2', apiErrorStatus: 429, isApiErrorMessage: true, message: { role: 'assistant', content: [] } };
    expect(isTranscriptRateLimitEvent(ev)).toBe(true);
  });

  it('is false for a normal assistant reply', () => {
    const ev: TranscriptEvent = { type: 'assistant', uuid: 'ok', message: { role: 'assistant', content: [{ type: 'text', text: 'here is your answer' }] } };
    expect(isTranscriptRateLimitEvent(ev)).toBe(false);
  });

  it('is false for other API errors (server_error, auth, terms-400)', () => {
    for (const error of ['server_error', 'authentication_failed', 'unknown', 'invalid_request']) {
      const ev: TranscriptEvent = { type: 'assistant', uuid: 'e', error, isApiErrorMessage: true, message: { role: 'assistant', content: [{ type: 'text', text: 'API Error' }] } };
      expect(isTranscriptRateLimitEvent(ev), `error=${error}`).toBe(false);
    }
  });

  it('is false for the system/turn_duration terminal marker', () => {
    const ev: TranscriptEvent = { type: 'system', subtype: 'turn_duration', uuid: 'td' };
    expect(isTranscriptRateLimitEvent(ev)).toBe(false);
  });

  it('apiErrorMessageText recovers the human retry clock from the record text', () => {
    const ev: TranscriptEvent = { type: 'assistant', uuid: 'r', error: 'rate_limit', message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your session limit · resets 10:40pm (America/Los_Angeles)" }] } };
    expect(apiErrorMessageText(ev)).toContain('resets 10:40pm');
  });
});

describe('synthetic no-model-reply records', () => {
  // Byte-shape of a record observed in a live Claude Code 2.1.263 transcript:
  // the bridge resumed a turn that had been cut mid-flight, wrote an `isMeta`
  // user "Continue from where you left off." and this assistant placeholder
  // with the same timestamp, and never called the model (no `requestId`,
  // usage all zero). The Lark message that started the turn got no answer.
  function syntheticNoReply(extra: Record<string, unknown> = {}): TranscriptEvent {
    return {
      type: 'assistant',
      uuid: 'a6e59f9c-8ca4-4907-bc62-b9ae78206e37',
      timestamp: '2026-09-08T10:56:21.981Z',
      isApiErrorMessage: false,
      message: {
        role: 'assistant',
        model: '<synthetic>',
        stop_reason: 'stop_sequence',
        content: [{ type: 'text', text: 'No response requested.' }],
      },
      ...extra,
    } as TranscriptEvent;
  }

  it('recognises the placeholder by model, not by text', () => {
    expect(isSyntheticNoModelReplyEvent(syntheticNoReply())).toBe(true);
    expect(isSyntheticNoModelReplyEvent(syntheticNoReply({
      message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'anything' }] },
    }))).toBe(true);
  });

  it('leaves API-error records to the API-error classifier', () => {
    const apiErr = syntheticNoReply({ isApiErrorMessage: true, error: 'unknown' });
    expect(isSyntheticNoModelReplyEvent(apiErr)).toBe(false);
    expect(classifyClaudeTerminalEvent(apiErr)).toEqual({
      status: 'ambiguous', errorCode: 'provider_unknown_error', retryable: false,
    });
  });

  it('a real model reply of the same shape is still a completed turn', () => {
    const real = syntheticNoReply({
      requestId: 'req_011CN',
      message: { role: 'assistant', model: 'claude-opus-4-8', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] },
    });
    expect(isSyntheticNoModelReplyEvent(real)).toBe(false);
    expect(classifyClaudeTerminalEvent(real)).toEqual({ status: 'completed' });
  });

  it('classifies the placeholder as a retryable failure, never as completed', () => {
    expect(classifyClaudeTerminalEvent(syntheticNoReply())).toEqual({
      status: 'failed', errorCode: 'provider_no_model_reply', retryable: true,
    });
  });

  it('ignores sidechain and non-assistant records', () => {
    expect(isSyntheticNoModelReplyEvent(syntheticNoReply({ type: 'user', message: { role: 'user', model: '<synthetic>', content: 'x' } }))).toBe(false);
    expect(classifyClaudeTerminalEvent(syntheticNoReply({ isSidechain: true }))).toBeUndefined();
  });
});

describe('classifyClaudeTerminalEvent', () => {
  it.each(['prohibited_content', 'end_turn', 'stop_sequence'])('keeps client tool calls open with stop_reason=%s', stopReason => {
    const call: TranscriptEvent = {
      type: 'assistant',
      message: {
        role: 'assistant', model: 'proxy-model', stop_reason: stopReason,
        content: [{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 'call_1', name: 'Bash' }],
      },
    };
    expect(classifyClaudeTerminalEvent(call)).toBeUndefined();
  });

  it('honors structured errors and terminal responses containing server-side tool blocks', () => {
    const call: TranscriptEvent = {
      type: 'assistant',
      message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'tool_use', id: 'call_1', name: 'Bash' }] },
    };
    expect(isClaudeTurnTerminalEvent({ ...call, isApiErrorMessage: true })).toBe(true);
    expect(isClaudeTurnTerminalEvent({ ...call, apiErrorStatus: 429 })).toBe(true);
    expect(classifyClaudeTerminalEvent({
      type: 'assistant',
      message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'server_tool_use', id: 'srv_1', name: 'web_search' }] },
    })).toEqual({ status: 'completed' });
  });

  it('classifies the observed unknown + unexpected EOF fixture as retryable failure', () => {
    const ev: TranscriptEvent = {
      type: 'assistant',
      uuid: 'fixture-error',
      isApiErrorMessage: true,
      error: 'unknown',
      message: {
        role: 'assistant',
        stop_reason: 'stop_sequence',
        content: [{ type: 'text', text: 'API Error: provider disconnected: unexpected EOF' }],
      },
    };

    expect(classifyClaudeTerminalEvent(ev)).toEqual({
      status: 'failed',
      errorCode: 'provider_unexpected_eof',
      retryable: true,
    });
  });

  it.each([
    ['authentication_failed', undefined, 'API Error: authentication failed', 'provider_authentication_failed'],
    ['invalid_request', 400, 'API Error: invalid request', 'provider_invalid_request'],
    ['permission_error', 403, 'API Error: permission denied', 'provider_permission_denied'],
    ['unknown', 404, 'API Error: endpoint not found', 'provider_invalid_request'],
  ])('classifies %s as non-retryable', (error, apiErrorStatus, text, errorCode) => {
    const ev: TranscriptEvent = {
      type: 'assistant',
      uuid: `non-retry-${error}`,
      isApiErrorMessage: true,
      error,
      apiErrorStatus,
      message: {
        role: 'assistant',
        stop_reason: 'stop_sequence',
        content: [{ type: 'text', text }],
      },
    };

    expect(classifyClaudeTerminalEvent(ev)).toEqual({
      status: 'failed',
      errorCode,
      retryable: false,
    });
  });

  describe('API safety refusal', () => {
    // Claude Code's terminal refusal frame (no fallback retry ran, or its own
    // fallback refused too): `error:"invalid_request"` plus the stream's
    // `stop_reason:"refusal"` and `stop_details`.
    const refusal = (extra: Partial<TranscriptEvent> = {}, message: Record<string, unknown> = {}): TranscriptEvent => ({
      type: 'assistant',
      uuid: 'refused-1',
      isApiErrorMessage: true,
      error: 'invalid_request',
      message: {
        role: 'assistant',
        model: '<synthetic>',
        stop_reason: 'refusal',
        stop_details: { category: 'cyber', explanation: null },
        content: [{ type: 'text', text: "API Error: Claude Code can't help with this. Start a new session to continue." }],
        ...message,
      } as any,
      ...extra,
    });

    it('flags the refusal frame on the unchanged invalid-request failure', () => {
      expect(isClaudeRefusalErrorEvent(refusal())).toBe(true);
      expect(classifyClaudeTerminalEvent(refusal())).toEqual({
        status: 'failed', errorCode: 'provider_invalid_request', retryable: false, safetyRefusal: true,
      });
    });

    it.each([
      ['a model declining in an ordinary reply', refusal({ isApiErrorMessage: false, error: undefined },
        { model: 'claude-opus-4-8', stop_reason: 'end_turn', content: [{ type: 'text', text: "I can't help with that." }] }),
      'completed'],
      ['a gateway error that names a refusal only in text', refusal({ apiErrorStatus: 400 },
        { stop_reason: 'stop_sequence', stop_details: undefined, content: [{ type: 'text', text: 'API Error: 400 content refused by safety policy' }] }),
      'provider_invalid_request'],
      ['a sub-agent refusal', refusal({ isSidechain: true }), undefined],
    ])('does not read %s as the turn refusal', (_name, ev, expected) => {
      expect(isClaudeRefusalErrorEvent(ev)).toBe(false);
      const outcome = classifyClaudeTerminalEvent(ev);
      if (expected === undefined) expect(outcome).toBeUndefined();
      else if (expected === 'completed') expect(outcome).toEqual({ status: 'completed' });
      else {
        expect(outcome).toMatchObject({ status: 'failed', errorCode: expected });
        expect(outcome).not.toHaveProperty('safetyRefusal');
      }
    });
  });

  it('classifies the under-sized image 400 as a poisoned-session failure, not generic invalid request', () => {
    const ev: TranscriptEvent = {
      type: 'assistant',
      uuid: 'image-too-small',
      isApiErrorMessage: true,
      error: 'unknown',
      apiErrorStatus: 400,
      message: {
        role: 'assistant',
        stop_reason: 'stop_sequence',
        content: [{
          type: 'text',
          text: 'API Error: 400 image data 0 failed: Image dimensions are too small. Minimum allowed dimension: 14 pixels. Current dimensions: width = 1, height = 1.',
        }],
      },
    };

    expect(classifyClaudeTerminalEvent(ev)).toEqual({
      status: 'failed',
      errorCode: 'provider_image_too_small',
      retryable: false,
    });
  });

  it('does not promote an unrecognized unknown API error into an automatic retry', () => {
    const ev: TranscriptEvent = {
      type: 'assistant',
      uuid: 'unknown-other',
      isApiErrorMessage: true,
      error: 'unknown',
      message: {
        role: 'assistant',
        stop_reason: 'stop_sequence',
        content: [{ type: 'text', text: 'API Error: something unfamiliar happened' }],
      },
    };

    expect(classifyClaudeTerminalEvent(ev)).toEqual({
      status: 'ambiguous',
      errorCode: 'provider_unknown_error',
      retryable: false,
    });
  });

  it('does not let transient-looking text override an explicit auth failure', () => {
    const ev: TranscriptEvent = {
      type: 'assistant',
      uuid: 'auth-eof',
      isApiErrorMessage: true,
      error: 'authentication_failed',
      apiErrorStatus: 401,
      message: {
        role: 'assistant',
        stop_reason: 'stop_sequence',
        content: [{ type: 'text', text: 'authentication failed after unexpected EOF' }],
      },
    };

    expect(classifyClaudeTerminalEvent(ev)).toEqual({
      status: 'failed',
      errorCode: 'provider_authentication_failed',
      retryable: false,
    });
  });

  it('keeps 429 on the existing rate-limit path instead of ordinary recovery', () => {
    const ev: TranscriptEvent = {
      type: 'assistant',
      uuid: 'rate-limit',
      isApiErrorMessage: true,
      error: 'rate_limit',
      apiErrorStatus: 429,
      message: {
        role: 'assistant',
        stop_reason: 'stop_sequence',
        content: [{ type: 'text', text: 'rate limited' }],
      },
    };

    expect(classifyClaudeTerminalEvent(ev)).toEqual({
      status: 'rate_limited',
      errorCode: 'provider_rate_limited',
      retryable: false,
    });
  });

  it.each([
    ['server_error', 524, 'API Error: upstream timed out'],
    ['unknown', undefined, 'API Error: 厂商资源问题断连：http2: client connection lost'],
    ['unknown', undefined, 'API Error: Connection closed mid-response. The response above may be incomplete.'],
    ['unknown', undefined, 'API Error: InternalServerException: Try your request again.'],
  ])('classifies verified transient provider shape %s/%s as retryable', (error, apiErrorStatus, text) => {
    const ev: TranscriptEvent = {
      type: 'assistant',
      uuid: `transient-${error}-${apiErrorStatus ?? 'none'}`,
      isApiErrorMessage: true,
      error,
      apiErrorStatus,
      message: {
        role: 'assistant',
        stop_reason: 'stop_sequence',
        content: [{ type: 'text', text }],
      },
    };

    expect(classifyClaudeTerminalEvent(ev)).toEqual({
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
    });
  });

  it('carries the provider\'s own retry time on a retryable failure (11-13 gateway record)', () => {
    const ev: TranscriptEvent = {
      type: 'assistant',
      uuid: 'gateway-503',
      timestamp: '2026-11-13T11:08:18.238Z',
      isApiErrorMessage: true,
      error: 'server_error',
      apiErrorStatus: 503,
      message: {
        role: 'assistant',
        model: '<synthetic>',
        stop_reason: 'stop_sequence',
        content: [{ type: 'text', text: 'API Error: 503 no eligible upstream account is currently available; '
          + 'the earliest account is expected to be available at 2026-11-13T11:10:16Z. This is a server-side '
          + 'issue, usually temporary — try again in a moment.' }],
      },
    };
    expect(classifyClaudeTerminalEvent(ev)).toEqual({
      status: 'failed',
      errorCode: 'provider_server_error',
      retryable: true,
      retryAtMs: Date.parse('2026-11-13T11:10:16Z'),
    });
    // A relative hint is anchored at the record, not at whenever it is read.
    expect(classifyClaudeTerminalEvent({
      ...ev,
      message: { ...ev.message!, content: [{ type: 'text', text: 'API Error: 529 overloaded, retry after 40s' }] },
    })).toMatchObject({ retryAtMs: Date.parse('2026-11-13T11:08:58.238Z') });
  });

  it('keeps a retry time off a failure that is not retryable', () => {
    const outcome = classifyClaudeTerminalEvent({
      type: 'assistant',
      uuid: 'auth-401',
      timestamp: '2026-11-13T11:08:18.238Z',
      isApiErrorMessage: true,
      error: 'authentication_failed',
      apiErrorStatus: 401,
      message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: 401 try again in 30 seconds' }] },
    });
    expect(outcome).toEqual({ status: 'failed', errorCode: 'provider_authentication_failed', retryable: false });
  });
});

describe('extractAssistantText / joinAssistantText', () => {
  it('joins multiple text blocks of one event with blank lines', () => {
    const ev: TranscriptEvent = {
      type: 'assistant',
      uuid: 'a',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'part-one' },
          { type: 'tool_use' } as any,
          { type: 'text', text: 'part-two' },
        ],
      },
    };
    expect(extractAssistantText(ev)).toBe('part-one\n\npart-two');
  });

  it('handles bare-string content (legacy schema)', () => {
    const ev: TranscriptEvent = {
      type: 'assistant',
      uuid: 'a',
      message: { role: 'assistant', content: 'hi-from-old-schema' as any },
    };
    expect(extractAssistantText(ev)).toBe('hi-from-old-schema');
  });

  it('joinAssistantText filters then concatenates multiple events', () => {
    const events: TranscriptEvent[] = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'q' } },
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'first' }] } },
      { type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: [{ type: 'text', text: 'second' }] } },
    ];
    expect(joinAssistantText(events)).toBe('first\n\nsecond');
  });

  it('returns empty string for empty input', () => {
    expect(joinAssistantText([])).toBe('');
  });
});

describe('findLatestJsonl', () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), 'bmx-latest-'));
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  function writeJsonl(name: string, mtimeSec: number): string {
    const full = join(projectDir, name);
    writeFileSync(full, '');
    utimesSync(full, mtimeSec, mtimeSec);
    return full;
  }

  it('returns null when the directory does not exist', () => {
    expect(findLatestJsonl('/no/such/dir')).toBeNull();
  });

  it('returns null when the directory has no jsonl files', () => {
    writeFileSync(join(projectDir, 'README.md'), '');
    writeFileSync(join(projectDir, 'something.txt'), '');
    expect(findLatestJsonl(projectDir)).toBeNull();
  });

  it('picks the most recently modified jsonl', () => {
    writeJsonl('old.jsonl', 1_000_000);
    const newer = writeJsonl('new.jsonl', 2_000_000);
    writeJsonl('older.jsonl', 500_000);
    expect(findLatestJsonl(projectDir)).toBe(newer);
  });

  it('detects /clear scenario: a new jsonl appears, latest result follows it', () => {
    const original = writeJsonl('aaa.jsonl', 1_000_000);
    expect(findLatestJsonl(projectDir)).toBe(original);
    // user runs /clear → Claude Code creates a brand-new sessionId.jsonl
    const fresh = writeJsonl('bbb.jsonl', 2_000_000);
    expect(findLatestJsonl(projectDir)).toBe(fresh);
    expect(findLatestJsonl(projectDir)).not.toBe(original);
  });

  it('ignores non-.jsonl files even when they are newer', () => {
    writeJsonl('session.jsonl', 1_000_000);
    const txt = join(projectDir, 'note.txt');
    writeFileSync(txt, '');
    utimesSync(txt, 5_000_000, 5_000_000);
    expect(findLatestJsonl(projectDir)).toBe(join(projectDir, 'session.jsonl'));
  });

  it('skips candidates rejected by acceptCandidate (sibling-pane hijack guard)', () => {
    const ours = writeJsonl('ours.jsonl', 1_000_000);
    const sibling = writeJsonl('sibling.jsonl', 5_000_000);
    const trustSet = new Set([basename(ours, '.jsonl')]);
    const accept = (p: string) => trustSet.has(basename(p, '.jsonl'));
    // Without the predicate, sibling wins the mtime race.
    expect(findLatestJsonl(projectDir)).toBe(sibling);
    // With the predicate, the sibling is rejected and we stay on `ours`.
    expect(findLatestJsonl(projectDir, { acceptCandidate: accept })).toBe(ours);
  });

  it('returns null when acceptCandidate rejects every jsonl', () => {
    writeJsonl('a.jsonl', 1_000_000);
    writeJsonl('b.jsonl', 2_000_000);
    expect(findLatestJsonl(projectDir, { acceptCandidate: () => false })).toBeNull();
  });
});

describe('findJsonlContainingFingerprint', () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), 'bmx-fp-'));
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  function writeJsonl(name: string, body: string, mtimeSec = 1_000_000): string {
    const full = join(projectDir, name);
    writeFileSync(full, body);
    utimesSync(full, mtimeSec, mtimeSec);
    return full;
  }

  it('returns null when nothing contains the fingerprint', () => {
    writeJsonl('a.jsonl', '{"type":"user","message":{"role":"user","content":"hello world"}}\n');
    expect(findJsonlContainingFingerprint(projectDir, 'lark-specific-string')).toBeNull();
  });

  it('finds the file whose payload includes the fingerprint', () => {
    writeJsonl('a.jsonl', '{"type":"user","message":{"role":"user","content":"random chatter"}}\n');
    const target = writeJsonl('b.jsonl', '{"type":"user","message":{"role":"user","content":"please review the new patch"}}\n');
    expect(findJsonlContainingFingerprint(projectDir, 'please review the new patch')).toBe(target);
  });

  it('skips the excluded path (the current watcher target)', () => {
    const userEv = '{"type":"user","message":{"role":"user","content":"please review the new patch"}}\n';
    const current = writeJsonl('current.jsonl', userEv, 1_000_000);
    const newer = writeJsonl('newer.jsonl', userEv, 2_000_000);
    expect(findJsonlContainingFingerprint(projectDir, 'please review the new patch', current)).toBe(newer);
  });

  it('prefers the newer jsonl when multiple contain the fingerprint', () => {
    const userEv = '{"type":"user","message":{"role":"user","content":"hello world"}}\n';
    writeJsonl('older.jsonl', userEv, 1_000_000);
    const newer = writeJsonl('newer.jsonl', userEv, 5_000_000);
    expect(findJsonlContainingFingerprint(projectDir, 'hello world')).toBe(newer);
  });

  it('returns null when the directory does not exist', () => {
    expect(findJsonlContainingFingerprint('/no/such/dir', 'anything')).toBeNull();
  });

  it('returns null on empty fingerprint (defensive — would otherwise match every file)', () => {
    writeJsonl('a.jsonl', 'whatever');
    expect(findJsonlContainingFingerprint(projectDir, '')).toBeNull();
  });

  it('matches across JSON-escaped newlines (multi-line Lark message)', () => {
    // Lark message has real newlines: "please\nreview\nthe patch"
    // makeFingerprint() collapses → "please review the patch"
    // Claude jsonl writes content as a JSON-encoded string, so newlines are
    // serialized as \n on disk. Raw includes() would miss; parse + normalise
    // must succeed.
    const fp = 'please review the patch';
    const writer = (path: string) => {
      const ev = { type: 'user', uuid: 'u1', message: { role: 'user', content: 'please\nreview\nthe patch — extra context appended' } };
      writeFileSync(path, JSON.stringify(ev) + '\n');
    };
    const target = join(projectDir, 'multiline.jsonl');
    writer(target);
    utimesSync(target, 1_000_000, 1_000_000);
    expect(findJsonlContainingFingerprint(projectDir, fp)).toBe(target);
  });

  it('matches user content stored as an array of blocks', () => {
    // Some user events use the array-of-blocks form: content: [{type:'text',text:'...'}]
    // stringifyUserContent must extract text from the blocks before compare.
    const fp = 'review my patch';
    const ev = {
      type: 'user',
      uuid: 'u2',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'review my patch please' },
          { type: 'image', source: { type: 'base64', data: '...' } },
        ],
      },
    };
    const target = join(projectDir, 'array-content.jsonl');
    writeFileSync(target, JSON.stringify(ev) + '\n');
    utimesSync(target, 1_000_000, 1_000_000);
    expect(findJsonlContainingFingerprint(projectDir, fp)).toBe(target);
  });

  it('does NOT match fingerprint that only appears in non-user events', () => {
    // A jsonl where the fingerprint string appears in an assistant or
    // system event but never in a user event must not be selected — we
    // only key off user input to identify the active session.
    const fp = 'spurious-fingerprint';
    const target = join(projectDir, 'red-herring.jsonl');
    writeFileSync(
      target,
      JSON.stringify({ type: 'user', uuid: 'u', message: { role: 'user', content: 'completely different' } }) + '\n' +
      JSON.stringify({ type: 'assistant', uuid: 'a', message: { role: 'assistant', content: [{ type: 'text', text: 'spurious-fingerprint mentioned in reply' }] } }) + '\n',
    );
    utimesSync(target, 1_000_000, 1_000_000);
    expect(findJsonlContainingFingerprint(projectDir, fp)).toBeNull();
  });

  it('matches queue-operation enqueue content only when explicitly enabled', () => {
    const fp = 'queued follow-up';
    const target = join(projectDir, 'queued.jsonl');
    writeFileSync(
      target,
      JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: 'queued follow-up for Claude' }) + '\n',
    );
    utimesSync(target, 1_000_000, 1_000_000);

    expect(findJsonlContainingFingerprint(projectDir, fp)).toBeNull();
    expect(findJsonlContainingFingerprint(projectDir, fp, { includeQueueOperations: true })).toBe(target);
  });

  it('can ignore stale jsonl files by mtime', () => {
    writeJsonl(
      'old.jsonl',
      '{"type":"user","message":{"role":"user","content":"repeatable short prompt"}}\n',
      1_000_000,
    );
    const fresh = writeJsonl(
      'fresh.jsonl',
      '{"type":"user","message":{"role":"user","content":"repeatable short prompt"}}\n',
      2_000_000,
    );

    expect(findJsonlContainingFingerprint(projectDir, 'repeatable short prompt', {
      minMtimeMs: 1_500_000_000,
    })).toBe(fresh);
  });

  it('skips malformed jsonl lines gracefully', () => {
    // A half-flushed line at the head + a real user event after it.
    const fp = 'real fingerprint';
    const target = join(projectDir, 'mixed.jsonl');
    writeFileSync(
      target,
      'this-is-not-json-at-all\n' +
      JSON.stringify({ type: 'user', uuid: 'u', message: { role: 'user', content: 'real fingerprint here' } }) + '\n',
    );
    utimesSync(target, 1_000_000, 1_000_000);
    expect(findJsonlContainingFingerprint(projectDir, fp)).toBe(target);
  });

  it('does not hijack on sibling pane traffic in the same cwd', () => {
    const userPane = writeJsonl(
      'user-session.jsonl',
      '{"type":"user","message":{"role":"user","content":"please run the bridge tests"}}\n',
      2_000_000,
    );
    writeJsonl(
      'sibling-pane.jsonl',
      '{"type":"user","message":{"role":"user","content":"refactor the UI components"}}\n'.repeat(50),
      3_000_000,
    );
    expect(findJsonlContainingFingerprint(projectDir, 'please run the bridge tests')).toBe(userPane);
  });

  // Regression: while the TUI views a Task/Agent subagent, a submitted prompt
  // goes to that agent and is recorded only in
  // <projectDir>/<sid>/subagents/agent-*.jsonl; the session jsonl the bridge
  // watches gets nothing, so a top-level-only fingerprint scan produced a
  // false submit_unconfirmed although the prompt landed. Record shapes below
  // are the ones Claude Code 2.1.319 wrote in a live run: a stopped agent is
  // resumed with a meta user record, a running agent gets a queued_command
  // attachment once it takes its next step.
  const SID = '11111111-2222-3333-4444-555555555555';

  function writeSubagentJsonl(
    records: object[],
    { sid = SID, name = 'agent-aaaaaaaa.jsonl', mtimeSec = 2_000_000 } = {},
  ): string {
    const subDir = join(projectDir, sid, 'subagents');
    mkdirSync(subDir, { recursive: true });
    const full = join(subDir, name);
    writeFileSync(full, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    utimesSync(full, mtimeSec, mtimeSec);
    return full;
  }

  function writeTopLevelJsonl(name: string, records: object[], mtimeSec = 2_000_000): string {
    return writeJsonl(name, records.map((r) => JSON.stringify(r)).join('\n') + '\n', mtimeSec);
  }

  const resumedAgentMessage = (text: string, timestamp = '2026-11-08T07:35:42.818Z') => ({
    isSidechain: true,
    agentId: 'a0123456789abcdef',
    type: 'user',
    message: {
      role: 'user',
      content: `The user sent a new message while you were working:\n${text}\n\n`
        + 'This is how Claude Code surfaces messages the user sends mid-turn.',
    },
    isMeta: true,
    timestamp,
    origin: { kind: 'human' },
  });

  const queuedCommand = (
    prompt: string,
    attachment: Record<string, unknown>,
    timestamp = '2026-11-08T07:36:04.465Z',
  ) => ({
    type: 'attachment',
    timestamp,
    attachment: { type: 'queued_command', prompt, source_uuid: 'b1d1e0c4-0000-4000-8000-000000000001', ...attachment },
  });
  const runningAgentMessage = (text: string, timestamp?: string) => ({
    isSidechain: true,
    agentId: 'a0123456789abcdef',
    ...queuedCommand(text, { origin: { kind: 'human' }, isMeta: true }, timestamp),
  });

  it('finds a prompt forwarded to a stopped subagent only when subagent scan is enabled', () => {
    const subagent = writeSubagentJsonl([resumedAgentMessage('那先提交&push 一波把')]);

    expect(findJsonlContainingFingerprint(projectDir, '那先提交&push 一波把')).toBeNull();
    expect(findJsonlContainingFingerprint(projectDir, '那先提交&push 一波把', {
      includeSubagentTranscripts: true,
    })).toBe(subagent);
  });

  it('finds a prompt queued to a running subagent only with the queued_command opt-in', () => {
    const fp = 'please also cover the retry path';
    const subagent = writeSubagentJsonl([runningAgentMessage(fp)]);

    expect(findJsonlContainingFingerprint(projectDir, fp, {
      includeSubagentTranscripts: true,
      includeQueueOperations: true,
    })).toBeNull();
    expect(findJsonlContainingFingerprint(projectDir, fp, {
      includeQueuedCommandAttachments: true,
    })).toBeNull();
    expect(findJsonlContainingFingerprint(projectDir, fp, {
      includeSubagentTranscripts: true,
      includeQueuedCommandAttachments: true,
    })).toBe(subagent);
  });

  it('does not accept queued_command records a subagent gets from its parent agent or as task notifications', () => {
    const fp = 'please also cover the retry path';
    writeSubagentJsonl([
      queuedCommand(`coordinator says: ${fp}`, { origin: { kind: 'coordinator' }, isMeta: true }),
      queuedCommand(`<task-notification>${fp}</task-notification>`, {
        commandMode: 'task-notification',
        origin: { kind: 'task-notification' },
      }),
    ]);

    expect(findJsonlContainingFingerprint(projectDir, fp, {
      includeSubagentTranscripts: true,
      includeQueuedCommandAttachments: true,
    })).toBeNull();
  });

  it('matches top-level queued_command prompts with the opt-in but never task notifications', () => {
    const fp = 'please also cover the retry path';
    writeTopLevelJsonl('notified.jsonl', [
      queuedCommand(`<task-notification>${fp}</task-notification>`, {
        commandMode: 'task-notification',
        origin: { kind: 'task-notification' },
      }),
    ], 3_000_000);
    expect(findJsonlContainingFingerprint(projectDir, fp, {
      includeQueuedCommandAttachments: true,
    })).toBeNull();

    const typedAhead = writeTopLevelJsonl('typed-ahead.jsonl', [
      queuedCommand(fp, { commandMode: 'prompt', origin: { kind: 'human' } }),
    ]);
    expect(findJsonlContainingFingerprint(projectDir, fp, {
      includeQueuedCommandAttachments: true,
    })).toBe(typedAhead);
  });

  it('keeps queued_command records out of scans that do not opt in', () => {
    // Shape of the worker session-switch scan and the confirmSubmit pin
    // fallback: a match there re-pins the bridge, so a sibling pane's queued
    // human prompt must not count.
    const fp = 'please also cover the retry path';
    const watched = writeTopLevelJsonl('watched.jsonl', [
      { type: 'user', timestamp: '2026-11-08T07:30:00.000Z', message: { role: 'user', content: 'earlier prompt' } },
    ]);
    const sibling = writeTopLevelJsonl('sibling.jsonl', [
      queuedCommand(fp, { commandMode: 'prompt', origin: { kind: 'human' } }),
    ], 3_000_000);
    const workerScan = {
      excludePath: watched,
      includeQueueOperations: true,
      minEventTimestampMs: Date.parse('2026-11-08T07:35:00.000Z'),
    };

    expect(findJsonlContainingFingerprint(projectDir, fp, workerScan)).toBeNull();
    expect(findJsonlContainingFingerprint(projectDir, fp, {
      ...workerScan,
      includeQueuedCommandAttachments: true,
    })).toBe(sibling);
  });

  it('applies the event timestamp floor to subagent queued_command records', () => {
    const fp = 'please also cover the retry path';
    const subagent = writeSubagentJsonl([runningAgentMessage(fp, '2026-11-08T07:36:04.465Z')]);
    const opts = { includeSubagentTranscripts: true, includeQueuedCommandAttachments: true };

    expect(findJsonlContainingFingerprint(projectDir, fp, {
      ...opts,
      minEventTimestampMs: Date.parse('2026-11-08T07:36:00.000Z'),
    })).toBe(subagent);
    expect(findJsonlContainingFingerprint(projectDir, fp, {
      ...opts,
      minEventTimestampMs: Date.parse('2026-11-08T07:37:00.000Z'),
    })).toBeNull();
  });

  it('does not treat the initial subagent task instruction as forwarded delivery', () => {
    const submittedFingerprint = 'review the exact submission marker';
    writeSubagentJsonl([
      {
        type: 'user',
        isSidechain: true,
        timestamp: '2026-09-17T03:39:54.000Z',
        message: { role: 'user', content: `Initial agent task: ${submittedFingerprint}` },
      },
      resumedAgentMessage('unrelated follow-up', '2026-09-17T03:39:55.000Z'),
    ]);

    expect(findJsonlContainingFingerprint(projectDir, submittedFingerprint, {
      includeSubagentTranscripts: true,
      includeQueuedCommandAttachments: true,
    })).toBeNull();
  });

  it('accepts only meta user records from a human in a subagent transcript', () => {
    const fp = 'review the exact submission marker';
    writeSubagentJsonl([
      // Parent agent (coordinator) message and task notification: meta, not human.
      { type: 'user', isSidechain: true, isMeta: true, origin: { kind: 'coordinator' }, message: { role: 'user', content: `coordinator says: ${fp}` } },
      { type: 'user', isSidechain: true, isMeta: true, origin: { kind: 'task-notification' }, message: { role: 'user', content: `<task-notification>${fp}</task-notification>` } },
      // System reminder: meta without origin.
      { type: 'user', isSidechain: true, isMeta: true, message: { role: 'user', content: `<system-reminder>${fp}</system-reminder>` } },
      // Human origin but not meta: not a forwarded message.
      { type: 'user', isSidechain: true, origin: { kind: 'human' }, message: { role: 'user', content: `task: ${fp}` } },
    ]);

    expect(findJsonlContainingFingerprint(projectDir, fp, {
      includeSubagentTranscripts: true,
      includeQueuedCommandAttachments: true,
    })).toBeNull();
  });

  it('does not match queue-operation records in subagent transcripts', () => {
    const fp = 'queued follow-up for Claude';
    writeSubagentJsonl([{ type: 'queue-operation', operation: 'enqueue', content: fp }]);
    const opts = {
      includeQueueOperations: true,
      includeSubagentTranscripts: true,
      includeQueuedCommandAttachments: true,
    };
    expect(findJsonlContainingFingerprint(projectDir, fp, opts)).toBeNull();

    // Positive control: the same record still counts in a top-level file.
    const topLevel = writeTopLevelJsonl('queued.jsonl', [{ type: 'queue-operation', operation: 'enqueue', content: fp }]);
    expect(findJsonlContainingFingerprint(projectDir, fp, opts)).toBe(topLevel);
  });

  it('respects minMtimeMs for otherwise eligible forwarded subagent messages', () => {
    const subagent = writeSubagentJsonl([resumedAgentMessage('repeatable short prompt')], { mtimeSec: 1_000_000 });

    // Positive control: without the mtime floor, this forwarded event matches.
    expect(findJsonlContainingFingerprint(projectDir, 'repeatable short prompt', {
      includeSubagentTranscripts: true,
    })).toBe(subagent);
    expect(findJsonlContainingFingerprint(projectDir, 'repeatable short prompt', {
      includeSubagentTranscripts: true,
      minMtimeMs: 1_500_000_000,
    })).toBeNull();
  });

  it('does not descend into non-session-named subdirectories', () => {
    writeSubagentJsonl([resumedAgentMessage('fingerprint-in-nested-folder')], { sid: 'some-other-folder', name: 'agent-x.jsonl' });
    const validFile = writeSubagentJsonl([resumedAgentMessage('valid-session-folder-control')], { name: 'agent-control.jsonl' });

    // Positive control: the same forwarded-event shape is eligible under a
    // UUID-named session directory.
    expect(findJsonlContainingFingerprint(projectDir, 'valid-session-folder-control', {
      includeSubagentTranscripts: true,
    })).toBe(validFile);
    expect(findJsonlContainingFingerprint(projectDir, 'fingerprint-in-nested-folder', {
      includeSubagentTranscripts: true,
    })).toBeNull();
  });
});

// ─── Bridge rotation integration ───────────────────────────────────────────
//
// Reproduces the P1 case from review of 0926f3d: when sessionId rotation
// switches the watched jsonl mid-flight, any unread bytes on the OLD path
// must still drive an emit. The fix is two-part:
//   1. drainPathInto(oldPath) before switching — pulls trailing events into
//      the queue so they participate in attribution.
//   2. BridgePendingTurn.sourceJsonlPath stamped at start-time — lets emit-
//      time uuid → text resolution read from the original transcript even
//      after the global current path has moved.
// The test exercises both via the real filesystem (no fs.watch / IPC).
import { BridgeTurnQueue } from '../src/services/bridge-turn-queue.js';

describe('bridge rotation: drain + emit before switch', () => {
  it('does not lose an in-flight reply when pid resolver switches paths', () => {
    const oldPath = join(dir, 'old-session.jsonl');
    const newPath = join(dir, 'new-session.jsonl');
    writeFileSync(oldPath, '');
    writeFileSync(newPath, '');

    const queue = new BridgeTurnQueue();
    queue.mark('t1', 'hello bridge');

    // Claude writes the user event AND the assistant reply to the OLD jsonl.
    // The fallback poller hasn't seen the assistant yet — only the user
    // event has been ingested. Then a sessionId rotation flips the pid
    // file, the resolver wants to switch to newPath, and the assistant
    // line is "still" on oldPath.
    appendFileSync(
      oldPath,
      JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello bridge — please reply' } }) + '\n',
      'utf8',
    );
    let oldOffset = 0;
    {
      const r = drainTranscript(oldPath, oldOffset);
      queue.ingest(r.events, oldPath);
      oldOffset = r.newOffset;
    }
    // Turn should be started but text not yet known.
    const startedTurn = queue.peek().find(t => t.turnId === 't1');
    expect(startedTurn?.started).toBe(true);
    expect(startedTurn?.sourceJsonlPath).toBe(oldPath);
    expect(startedTurn?.assistantUuids).toEqual([]);

    // Now Claude appends the assistant text to oldPath — fs.watch missed
    // it (best-effort). The pid resolver fires before the fallback poll.
    appendFileSync(
      oldPath,
      JSON.stringify({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'reply text from rotated jsonl' }] } }) + '\n',
      'utf8',
    );

    // Pre-switch protocol: drain remaining bytes on oldPath one last time.
    {
      const r = drainTranscript(oldPath, oldOffset);
      queue.ingest(r.events, oldPath);
    }

    // Switch to newPath: future ingests stamp newPath, but emits for
    // turns started on oldPath must still resolve there.
    const ready = queue.drainEmittable();
    expect(ready).toHaveLength(1);
    expect(ready[0].sourceJsonlPath).toBe(oldPath);
    expect(ready[0].assistantUuids).toEqual(['a1']);

    // Emit-time text resolution: read the source path of each turn, NOT
    // the global current path. Without sourceJsonlPath, draining newPath
    // here would return zero events and the reply would be lost.
    const drainedFromSource = drainTranscript(ready[0].sourceJsonlPath!, 0);
    const matched = drainedFromSource.events.filter(e => e.uuid && ready[0].assistantUuids.includes(e.uuid));
    expect(joinAssistantText(matched)).toBe('reply text from rotated jsonl');
  });

  it('rotation drain+switch does NOT emit ready turns; only idle path emits', () => {
    // Codex review of 4036fcc P1.1: drainEmittable's contract is "has visible
    // text", not "model finished". If the rotation helper invoked emit
    // during a non-idle fs.watch / poll tick, half-finished assistant text
    // would be flushed to Lark prematurely. The rotation helpers must only
    // ingest into the queue; emit is reserved for idle-driven ticks.
    const oldPath = join(dir, 'old-session.jsonl');
    writeFileSync(oldPath, '');

    const queue = new BridgeTurnQueue();
    queue.mark('t1', 'hello bridge');

    // Mid-turn snapshot: user landed + a *partial* assistant text block.
    // (Claude often emits multiple assistant events within one turn —
    // drainEmittable can't distinguish "finished" from "still streaming".)
    appendFileSync(
      oldPath,
      JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello bridge — please reply' } }) + '\n' +
      JSON.stringify({ type: 'assistant', uuid: 'a-partial', message: { role: 'assistant', content: [{ type: 'text', text: 'thinking...' }] } }) + '\n',
      'utf8',
    );

    // Simulate the rotation-helper code path: drain into queue, do NOT
    // call drainEmittable. The original-design "emit only at idle" rule
    // means publication is gated on the idle handler.
    const r = drainTranscript(oldPath, 0);
    queue.ingest(r.events, oldPath);

    // Until idle fires, the turn must remain in the queue (not be popped
    // and emitted by the rotation tick).
    expect(queue.peek()).toHaveLength(1);
    expect(queue.peek()[0].started).toBe(true);
    expect(queue.peek()[0].assistantUuids).toEqual(['a-partial']);
  });

  it('keeps polling old path until in-flight turn arrives, then emits', () => {
    // Codex P1.2: after rotation switches the primary path away, an
    // in-flight turn whose assistant text hasn't landed yet must still
    // get its append picked up. Modeled here as the secondary-path
    // polling loop the worker uses: drain each retained path on every
    // tick, queue ingests with that path as the source stamp.
    const oldPath = join(dir, 'old-session.jsonl');
    const newPath = join(dir, 'new-session.jsonl');
    writeFileSync(oldPath, '');
    writeFileSync(newPath, '');

    const queue = new BridgeTurnQueue();
    queue.mark('t1', 'hello bridge');

    // tick 1 — user lands on old path; turn starts there.
    appendFileSync(
      oldPath,
      JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello bridge — please reply' } }) + '\n',
      'utf8',
    );
    let oldOffset = 0;
    {
      const r = drainTranscript(oldPath, oldOffset);
      queue.ingest(r.events, oldPath);
      oldOffset = r.newOffset;
    }
    // Rotation: pid file now points at newPath. We drain old once more
    // (still no assistant) and retain it as a secondary path because the
    // turn started there.
    {
      const r = drainTranscript(oldPath, oldOffset);
      queue.ingest(r.events, oldPath);
      oldOffset = r.newOffset;
    }
    const secondaryPaths = new Map<string, number>();
    if (queue.peek().some(t => t.sourceJsonlPath === oldPath)) {
      secondaryPaths.set(oldPath, oldOffset);
    }
    expect(secondaryPaths.has(oldPath)).toBe(true);

    // tick 2 — assistant finally lands on old path (Claude finished
    // mid-rotation). The secondary-path drain picks it up.
    appendFileSync(
      oldPath,
      JSON.stringify({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'late but valid reply' }] } }) + '\n',
      'utf8',
    );
    for (const [path, off] of secondaryPaths) {
      const r = drainTranscript(path, off);
      queue.ingest(r.events, path);
      secondaryPaths.set(path, r.newOffset);
    }

    // Idle tick: emit. Turn resolves text from oldPath via sourceJsonlPath.
    const ready = queue.drainEmittable();
    expect(ready).toHaveLength(1);
    expect(ready[0].sourceJsonlPath).toBe(oldPath);
    const drained = drainTranscript(ready[0].sourceJsonlPath!, 0);
    const matched = drained.events.filter(e => e.uuid && ready[0].assistantUuids.includes(e.uuid));
    expect(joinAssistantText(matched)).toBe('late but valid reply');
  });
});

// ─── Fingerprint tool_result false-positive guard ─────────────────────────
//
// Live failure observed: user sent "hello" via Lark to an /adopt-bridged
// Claude. Bridge fingerprint fallback found "hello" in an unrelated
// sibling jsonl whose tool_result block contained log output mentioning
// "hello", and switched the watcher away from the correct adopt target
// — final_output was lost. The fix is to skip pure tool_result user
// events in both fingerprint scanners, matching what
// BridgeTurnQueue.ingest already does.

describe('fingerprint search: tool_result content must not false-match', () => {
  it('jsonlContainsFingerprint ignores tool_result blocks', () => {
    const path = join(dir, 'sibling.jsonl');
    appendFileSync(
      path,
      // role:user with content as array of tool_result blocks. The
      // tool_result.content includes the substring "hello" (e.g. a log
      // line that was the result of an earlier Bash tool_use). No real
      // user typed "hello" here, so the fingerprint must NOT match.
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'log dump line that mentions hello and other stuff' },
          ],
        },
      }) + '\n',
      'utf8',
    );
    expect(jsonlContainsFingerprint(path, 'hello')).toBe(false);
  });

  it('findJsonlContainingFingerprint skips tool_result-only sibling jsonls', () => {
    const sibling = join(dir, 'sibling-tool.jsonl');
    const realUser = join(dir, 'real-user.jsonl');
    appendFileSync(
      sibling,
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'noise mentioning hello in tool output' },
          ],
        },
      }) + '\n',
      'utf8',
    );
    // A *real* user event in another file with the actual fingerprint —
    // this is what should be returned, not the tool_result-only sibling.
    appendFileSync(
      realUser,
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: 'hello bridge' },
      }) + '\n',
      'utf8',
    );
    expect(findJsonlContainingFingerprint(dir, 'hello')).toBe(realUser);
  });

  it('jsonlContainsFingerprint still matches genuine string-content user events', () => {
    const path = join(dir, 'genuine-user.jsonl');
    appendFileSync(
      path,
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: 'hello bridge — typed by the user' },
      }) + '\n',
      'utf8',
    );
    expect(jsonlContainsFingerprint(path, 'hello')).toBe(true);
  });
});

// ─── /clear in-process rotation: bridge must follow new jsonl ─────────────
//
// Live failure: pid file's sessionId is set ONCE at process start. Verified
// empirically on Claude Code 2.1.123: in-pane `/clear` rotates to a new
// jsonl in the same project dir, refreshes the pid file's `updatedAt` /
// `status`, but does NOT rewrite `sessionId`. So pid resolver returning
// 'same' is NOT proof that no rotation happened. The fingerprint fallback
// must run anyway, with the per-event timestamp guard protecting against
// short fingerprints matching old user lines in unrelated sibling jsonls.
//
// (`--resume` is a fresh spawn and DOES rewrite the pid file's sessionId,
// so it's covered by the pid resolver alone — separate scope from this
// test.)

describe('fingerprint fallback: /clear rotation + short fingerprint guard', () => {
  it('finds the new post-/clear jsonl despite pid file still pointing at old sessionId', () => {
    const oldPath = join(dir, 'old-session-d82e0b04.jsonl');
    const newPath = join(dir, 'new-session-dd529008.jsonl');
    // Pre-populate old session with the prior turn (pid resolver still
    // points here because /clear doesn't update the pid file).
    appendFileSync(
      oldPath,
      JSON.stringify({
        type: 'user',
        timestamp: '2026-04-29T05:45:02.778Z',
        message: { role: 'user', content: 'Hello again,how are you' },
      }) + '\n' +
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-04-29T05:45:06.133Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Doing well' }] },
      }) + '\n',
      'utf8',
    );
    // After /clear, Claude rotates to a new jsonl. First lines are the
    // synthetic local-command-caveat + command-name wrappers, then the
    // real user prompt + assistant reply.
    appendFileSync(
      newPath,
      JSON.stringify({
        type: 'user',
        timestamp: '2026-04-29T05:45:14.092Z',
        isMeta: true,
        message: { role: 'user', content: '<local-command-caveat>noise</local-command-caveat>' },
      }) + '\n' +
      JSON.stringify({
        type: 'user',
        timestamp: '2026-04-29T05:45:14.027Z',
        message: { role: 'user', content: '<command-name>/clear</command-name>' },
      }) + '\n' +
      JSON.stringify({
        type: 'user',
        timestamp: '2026-04-29T05:45:32.224Z',
        message: { role: 'user', content: 'test' },
      }) + '\n' +
      JSON.stringify({
        type: 'assistant',
        uuid: 'a2',
        timestamp: '2026-04-29T05:45:34.239Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'reply after clear' }] },
      }) + '\n',
      'utf8',
    );

    // Lark turn's mark time was right before the user pressed enter on
    // "test" (~05:45:32 UTC). The fallback must find "test" in newPath
    // and NOT in oldPath (whose user events are older).
    const markTimeMs = Date.parse('2026-04-29T05:45:30.000Z');
    const matched = findJsonlContainingFingerprint(dir, 'test', {
      excludePath: oldPath,
      minEventTimestampMs: markTimeMs - 5_000,
      includeQueueOperations: true,
    });
    expect(matched).toBe(newPath);
  });

  it('time guard rejects sibling jsonl whose stale user event coincidentally contains the fingerprint', () => {
    const watched = join(dir, 'watched.jsonl');
    const sibling = join(dir, 'sibling-old.jsonl');
    // Watched (current) path is empty — no user events yet in this turn.
    writeFileSync(watched, '');
    // Sibling jsonl (another Claude pane) has an OLD user event whose
    // content contains "test". Without the timestamp guard the
    // fingerprint scan would hijack us into the wrong file.
    appendFileSync(
      sibling,
      JSON.stringify({
        type: 'user',
        timestamp: '2026-04-29T03:00:00.000Z', // hours before mark
        message: { role: 'user', content: 'test' },
      }) + '\n',
      'utf8',
    );
    const markTimeMs = Date.parse('2026-04-29T05:45:30.000Z');
    const matched = findJsonlContainingFingerprint(dir, 'test', {
      excludePath: watched,
      minEventTimestampMs: markTimeMs - 5_000,
      includeQueueOperations: true,
    });
    expect(matched).toBeNull();
  });

  it('jsonlContainsFingerprint also honours minEventTimestampMs', () => {
    const path = join(dir, 'mixed.jsonl');
    appendFileSync(
      path,
      // Old hit: should be rejected by time guard.
      JSON.stringify({
        type: 'user',
        timestamp: '2026-04-29T03:00:00.000Z',
        message: { role: 'user', content: 'hello world from yesterday' },
      }) + '\n' +
      // Fresh hit: this is the one we want.
      JSON.stringify({
        type: 'user',
        timestamp: '2026-04-29T05:45:32.000Z',
        message: { role: 'user', content: 'hello world fresh' },
      }) + '\n',
      'utf8',
    );
    const markTimeMs = Date.parse('2026-04-29T05:45:30.000Z');
    expect(jsonlContainsFingerprint(path, 'hello world', {
      minEventTimestampMs: markTimeMs - 5_000,
    })).toBe(true);
    // Bumping mark to after both events disqualifies both.
    expect(jsonlContainsFingerprint(path, 'hello world', {
      minEventTimestampMs: Date.parse('2026-04-29T06:00:00.000Z'),
    })).toBe(false);
  });
});

describe('time floor: records without a timestamp cannot pass it', () => {
  const floorMs = Date.parse('2026-10-29T10:35:00.000Z');
  // Shape Claude Code writes next to a prompt: role:user content, no timestamp, no uuid.
  const blob = (text: string) => JSON.stringify({
    type: 'api-request-blob',
    hash: 'abc',
    message: { role: 'user', content: [{ type: 'text', text }] },
  }) + '\n';
  const stalePrompt = (text: string) => JSON.stringify({
    type: 'user',
    timestamp: '2026-10-29T10:08:04.933Z',
    message: { role: 'user', content: text },
  }) + '\n';

  it('a stale prompt and its blob copy in another session do not match a new turn', () => {
    const closed = join(dir, 'closed-session.jsonl');
    appendFileSync(closed, stalePrompt('run the daily report') + blob('run the daily report'), 'utf8');
    const options = { minEventTimestampMs: floorMs, includeQueueOperations: true };
    expect(findJsonlsContainingExactContent(dir, 'run the daily report', options)).toEqual([]);
    expect(findJsonlContainingFingerprint(dir, 'run the daily', options)).toBeNull();
    expect(jsonlContainsFingerprint(closed, 'run the daily', options)).toBe(false);
  });

  it('a record with an unparseable timestamp does not pass either', () => {
    const path = join(dir, 'bad-ts.jsonl');
    appendFileSync(path, JSON.stringify({
      type: 'user',
      timestamp: 'not-a-date',
      message: { role: 'user', content: 'run the daily report' },
    }) + '\n', 'utf8');
    expect(jsonlContainsFingerprint(path, 'run the daily', { minEventTimestampMs: floorMs })).toBe(false);
  });

  it('a fresh prompt still matches when the file also holds blob copies', () => {
    const live = join(dir, 'live-session.jsonl');
    appendFileSync(live, blob('run the daily report') + JSON.stringify({
      type: 'user',
      timestamp: '2026-10-29T10:35:43.733Z',
      message: { role: 'user', content: 'run the daily report' },
    }) + '\n', 'utf8');
    expect(findJsonlsContainingExactContent(dir, 'run the daily report', { minEventTimestampMs: floorMs })).toEqual([live]);
  });

  it('a record exactly at the floor passes (the floor is inclusive)', () => {
    const path = join(dir, 'at-floor.jsonl');
    appendFileSync(path, JSON.stringify({
      type: 'user',
      timestamp: new Date(floorMs).toISOString(),
      message: { role: 'user', content: 'run the daily report' },
    }) + '\n', 'utf8');
    expect(jsonlContainsFingerprint(path, 'run the daily', { minEventTimestampMs: floorMs })).toBe(true);
  });

  it('without a floor, the blob copy still counts (behaviour unchanged)', () => {
    const path = join(dir, 'no-floor.jsonl');
    appendFileSync(path, blob('run the daily report'), 'utf8');
    expect(jsonlContainsFingerprint(path, 'run the daily')).toBe(true);
  });
});

// ─── isMeaningfulUserEvent / extractLastAssistantTurn ──────────────────────
//
// Powers the /adopt preamble: when /adopt fires, the bridge baselines the
// transcript and surfaces the last completed user → assistant exchange to
// Lark so the user can pick up the conversation without scrolling the
// pane. The predicate centralises filtering of internal events
// (tool_result, isMeta, isCompactSummary, sidechain, slash-command
// wrappers) so the queue and the extractor never disagree about what
// counts as "real user input".

function userEv(content: any, extra: Record<string, unknown> = {}): TranscriptEvent {
  return { type: 'user', message: { role: 'user', content }, ...extra } as TranscriptEvent;
}
function assistantEv(text: string, extra: Record<string, unknown> = {}): TranscriptEvent {
  return {
    type: 'assistant',
    uuid: `a-${text.slice(0, 8)}`,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    ...extra,
  } as TranscriptEvent;
}
function assistantToolUseEv(): TranscriptEvent {
  return {
    type: 'assistant',
    uuid: 'a-tool-use',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read' }] as any },
  } as TranscriptEvent;
}
function toolResultUserEv(): TranscriptEvent {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 't1', content: 'tool output' }] as any,
    },
  } as TranscriptEvent;
}

describe('isMeaningfulUserEvent', () => {
  it('accepts plain string-content user events', () => {
    expect(isMeaningfulUserEvent(userEv('hello there'))).toBe(true);
  });
  it('rejects pure tool_result user events', () => {
    expect(isMeaningfulUserEvent(toolResultUserEv())).toBe(false);
  });
  it('rejects events flagged with isMeta', () => {
    expect(isMeaningfulUserEvent(userEv('meta noise', { isMeta: true }))).toBe(false);
  });
  it('rejects events flagged with isCompactSummary', () => {
    expect(isMeaningfulUserEvent(userEv('summary blob', { isCompactSummary: true }))).toBe(false);
  });
  it('rejects sidechain user events', () => {
    expect(isMeaningfulUserEvent(userEv('sub-agent input', { isSidechain: true }))).toBe(false);
  });
  it('rejects empty / whitespace-only content', () => {
    expect(isMeaningfulUserEvent(userEv(''))).toBe(false);
    expect(isMeaningfulUserEvent(userEv('   \n  '))).toBe(false);
  });
  it('rejects slash-command wrappers even without isMeta flag', () => {
    expect(isMeaningfulUserEvent(userEv('<command-name>/clear</command-name>'))).toBe(false);
    expect(isMeaningfulUserEvent(userEv('<local-command-caveat>note</local-command-caveat>'))).toBe(false);
    expect(isMeaningfulUserEvent(userEv('<command-message>...</command-message>'))).toBe(false);
  });
  it('rejects assistant-role events', () => {
    expect(isMeaningfulUserEvent(assistantEv('hi'))).toBe(false);
  });
  it('rejects non-user record types (such as api-request-blob) carrying message.role:"user"', () => {
    const blob = {
      type: 'api-request-blob',
      hash: 'deadbeef',
      message: { role: 'user', content: [{ type: 'text', text: 'check PR status' }] },
    } as unknown as TranscriptEvent;
    expect(isMeaningfulUserEvent(blob)).toBe(false);
  });
  it('still accepts synthetic user events that omit ev.type', () => {
    const synthetic = { message: { role: 'user', content: 'synthetic prompt' } } as TranscriptEvent;
    expect(isMeaningfulUserEvent(synthetic)).toBe(true);
  });
  it('trailingAssistantText ignores interleaved api-request-blob records', () => {
    const events: TranscriptEvent[] = [
      userEv('hello'),
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] } } as TranscriptEvent,
      { type: 'api-request-blob', hash: 'h1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-blob', name: 'Bash', input: {} }] } } as unknown as TranscriptEvent,
      { type: 'api-request-blob', hash: 'h2', message: { role: 'user', content: 'copied prompt' } } as unknown as TranscriptEvent,
    ];
    expect(trailingAssistantText(events, ['a1'])).toBe('final answer');
  });
});

describe('isScheduledTurnStartEvent', () => {
  const fire = (extra: Record<string, unknown> = {}): TranscriptEvent =>
    userEv('cron prompt', {
      isMeta: true,
      turnOrigin: 'scheduled',
      scheduledTaskId: 'task-1',
      scheduledFireId: 'fire-uuid-1',
      ...extra,
    });
  it('recognises a real CronCreate fire record', () => {
    expect(isScheduledTurnStartEvent(fire())).toBe(true);
  });
  it('stays excluded from meaningful human input (no fingerprint bind)', () => {
    expect(isMeaningfulUserEvent(fire())).toBe(false);
  });
  it('rejects a plain isMeta record without turnOrigin scheduled', () => {
    expect(isScheduledTurnStartEvent(userEv('x', { isMeta: true }))).toBe(false);
  });
  it('rejects turnOrigin scheduled without a fire id', () => {
    expect(isScheduledTurnStartEvent(
      userEv('x', { isMeta: true, turnOrigin: 'scheduled' }),
    )).toBe(false);
  });
  it('rejects sidechain / compact records', () => {
    expect(isScheduledTurnStartEvent(fire({ isSidechain: true }))).toBe(false);
    expect(isScheduledTurnStartEvent(fire({ isCompactSummary: true }))).toBe(false);
  });
  it('rejects assistant / nullish events', () => {
    expect(isScheduledTurnStartEvent(assistantEv('hi'))).toBe(false);
    expect(isScheduledTurnStartEvent(null)).toBe(false);
    expect(isScheduledTurnStartEvent(undefined)).toBe(false);
  });

  // Legacy fire records (Claude Code ≤2.1.280) carry no turnOrigin; they mark
  // the prompt with promptSource:"system". The predicate must accept that
  // shape while staying strict about isMeta and the mandatory fire id.
  it('recognises a LEGACY fire: isMeta + promptSource system, no turnOrigin', () => {
    const legacy = userEv('cron prompt', {
      isMeta: true,
      promptSource: 'system',
      scheduledTaskId: 'task-1',
      scheduledFireId: 'fire-legacy-1',
    });
    expect(isScheduledTurnStartEvent(legacy)).toBe(true);
  });
  it('rejects a turnOrigin other than scheduled even with a fire id', () => {
    expect(isScheduledTurnStartEvent(fire({ turnOrigin: 'human' }))).toBe(false);
  });
  it('rejects a non-isMeta record even when promptSource is system and a fire id exists', () => {
    const sneaky = userEv('cron prompt', {
      promptSource: 'system',
      scheduledFireId: 'fire-x',
    });
    expect(isScheduledTurnStartEvent(sneaky)).toBe(false);
  });
  it('rejects a legacy-shaped isMeta+system record without a fire id', () => {
    expect(isScheduledTurnStartEvent(
      userEv('x', { isMeta: true, promptSource: 'system' }),
    )).toBe(false);
  });
  it('requires promptSource system for a legacy (no-turnOrigin) isMeta record', () => {
    expect(isScheduledTurnStartEvent(
      userEv('x', { isMeta: true, scheduledFireId: 'fire-y' }),
    )).toBe(false);
  });
});

describe('cronCreateToolUseIds / cronCreateAcks', () => {
  const callEv = (blockId: string, name = 'CronCreate'): TranscriptEvent => ({
    type: 'assistant',
    uuid: `call-${blockId}`,
    message: { role: 'assistant', content: [{ type: 'tool_use', id: blockId, name }] as any },
  } as TranscriptEvent);
  const resultEv = (blockId: string, text: string): TranscriptEvent => ({
    type: 'user',
    uuid: `res-${blockId}`,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: blockId, content: text }] as any },
  } as TranscriptEvent);

  it('collects CronCreate tool_use block ids and ignores other tools', () => {
    expect(cronCreateToolUseIds(callEv('b1'))).toEqual(['b1']);
    expect(cronCreateToolUseIds(callEv('b2', 'Read'))).toEqual([]);
    expect(cronCreateToolUseIds(assistantEv('hi'))).toEqual([]);
    expect(cronCreateToolUseIds(null)).toEqual([]);
  });

  it('parses the recurring and one-shot ack task ids using REAL CLI wording', () => {
    const recurring = resultEv('b1', 'Scheduled recurring job 08e02324 (7,37 * * * *). Use CronDelete to cancel sooner.');
    // Real one-shot success text uses TASK, not job (Claude Code 2.1.276/2.1.284).
    const oneshotTask = resultEv('b2', 'Scheduled one-shot task bf15f538 (34 18 20 9 *). Use CronDelete to cancel sooner.');
    expect(cronCreateAcks(recurring)).toEqual([{ toolUseId: 'b1', taskId: '08e02324' }]);
    expect(cronCreateAcks(oneshotTask)).toEqual([{ toolUseId: 'b2', taskId: 'bf15f538' }]);
  });

  it('still accepts the older "one-shot job" wording and rejects lookalikes', () => {
    const oneshotLegacy = resultEv('b3', 'Scheduled one-shot job abc_12-3 (2026-10-01 ...). Use CronDelete to cancel sooner.');
    expect(cronCreateAcks(oneshotLegacy)).toEqual([{ toolUseId: 'b3', taskId: 'abc_12-3' }]);
    // A different noun must not match (defence in depth beyond the pending gate).
    expect(cronCreateAcks(resultEv('b4', 'Scheduled one-shot thing 02b077c4 (x)'))).toEqual([]);
    expect(cronCreateAcks(resultEv('b5', 'Scheduled recurring task 02b077c4 (x)'))).toEqual([]);
  });

  it('ignores unrelated tool_results and array-of-block content', () => {
    expect(cronCreateAcks(resultEv('b1', 'tool ran successfully'))).toEqual([]);
    const arrayContent: TranscriptEvent = {
      type: 'user',
      uuid: 'res-x',
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'b9',
          content: [{ type: 'text', text: 'Scheduled recurring job de137a7b (x).' }],
        }] as any,
      },
    } as TranscriptEvent;
    expect(cronCreateAcks(arrayContent)).toEqual([{ toolUseId: 'b9', taskId: 'de137a7b' }]);
    expect(cronCreateAcks(assistantEv('hi'))).toEqual([]);
    expect(cronCreateAcks(null)).toEqual([]);
  });
});

describe('extractLastAssistantTurn', () => {
  it('extracts every completed turn while omitting an unfinished tail', () => {
    expect(extractAssistantTurns([
      userEv('first prompt'),
      assistantEv('first reply'),
      userEv('second prompt'),
      assistantEv('second reply'),
      userEv('still running'),
      assistantToolUseEv(),
    ])).toEqual([
      { userText: 'first prompt', assistantText: 'first reply' },
      { userText: 'second prompt', assistantText: 'second reply' },
    ]);
  });

  it('happy path: real prompt + multi-block assistant text + interleaved tool_use', () => {
    const turn = extractLastAssistantTurn([
      userEv('first prompt'),
      assistantEv('first reply'),
      userEv('second prompt — the latest'),
      assistantEv('thinking it through'),
      assistantToolUseEv(),
      toolResultUserEv(),
      assistantEv('here is the answer'),
    ]);
    expect(turn).not.toBeNull();
    expect(turn!.userText).toBe('second prompt — the latest');
    expect(turn!.assistantText).toBe('thinking it through\n\nhere is the answer');
  });

  it('returns null when last user prompt has no visible assistant text yet', () => {
    // Mid-tool-use snapshot — Claude is busy when /adopt fired. We don't
    // want to publish a half-formed turn ("(空)"), so return null and
    // suppress the preamble.
    const turn = extractLastAssistantTurn([
      userEv('first prompt'),
      assistantEv('first reply'),
      userEv('second prompt'),
      assistantToolUseEv(),
      toolResultUserEv(),
    ]);
    expect(turn).toBeNull();
  });

  it('filters out isMeta / sidechain / wrapper noise when picking the last user', () => {
    const turn = extractLastAssistantTurn([
      userEv('genuine prompt'),
      assistantEv('reply A'),
      // Slash command + caveat: must NOT be treated as a fresh user turn.
      userEv('<command-name>/clear</command-name>'),
      userEv('<local-command-caveat>noise</local-command-caveat>', { isMeta: true }),
      // Sidechain assistant message: must NOT be folded into the parent turn.
      assistantEv('sub-agent reply', { isSidechain: true }),
      // Continuation of the genuine prompt.
      assistantEv('reply B'),
    ]);
    expect(turn).not.toBeNull();
    expect(turn!.userText).toBe('genuine prompt');
    expect(turn!.assistantText).toBe('reply A\n\nreply B');
  });

  it('regression: tool_result-only user after assistant text does NOT reset the turn', () => {
    // The same false-reset bug pattern that motivated isPureToolResultUserEvent
    // in the bridge queue. Here too, the extractor must keep accumulating.
    const turn = extractLastAssistantTurn([
      userEv('the prompt'),
      assistantEv('first chunk'),
      assistantToolUseEv(),
      toolResultUserEv(), // <-- intra-turn machinery, not a new turn
      assistantEv('second chunk'),
    ]);
    expect(turn).not.toBeNull();
    expect(turn!.userText).toBe('the prompt');
    expect(turn!.assistantText).toBe('first chunk\n\nsecond chunk');
  });

  it('returns null on empty events list / no meaningful user', () => {
    expect(extractLastAssistantTurn([])).toBeNull();
    expect(extractLastAssistantTurn([assistantEv('orphan reply')])).toBeNull();
    expect(extractLastAssistantTurn([toolResultUserEv(), assistantEv('orphan')])).toBeNull();
  });
});

// ─── findJsonlContainingFingerprint: acceptCandidate skip-and-continue ─────
//
// Sibling-pane hijack guard wants to reject candidates whose sessionId
// isn't trusted. The newest jsonl in the project dir is usually the busy
// sibling, so the scanner must keep going past a rejected candidate to find
// a legitimate older one (e.g. a fresh /clear-induced jsonl).
describe('findJsonlContainingFingerprint: acceptCandidate', () => {
  it('skips a rejected candidate and returns a later valid one', () => {
    const newer = join(dir, 'newer.jsonl');
    const older = join(dir, 'older.jsonl');
    appendFileSync(
      newer,
      JSON.stringify({
        type: 'user',
        timestamp: '2026-04-29T05:45:14.092Z',
        message: { role: 'user', content: 'test' },
      }) + '\n',
      'utf8',
    );
    appendFileSync(
      older,
      JSON.stringify({
        type: 'user',
        timestamp: '2026-04-29T05:30:00.000Z',
        message: { role: 'user', content: 'test' },
      }) + '\n',
      'utf8',
    );
    // Make `newer.jsonl` win the mtime sort but reject it via the
    // callback. Expect the scanner to fall through to `older.jsonl`.
    const future = Date.now() / 1000 + 60;
    utimesSync(newer, future, future);
    utimesSync(older, future - 30, future - 30);

    const got = findJsonlContainingFingerprint(dir, 'test', {
      acceptCandidate: (path) => path === older,
    });
    expect(got).toBe(older);
  });

  it('returns null when every fingerprint match is rejected', () => {
    appendFileSync(
      path,
      JSON.stringify({
        type: 'user',
        timestamp: '2026-04-29T05:45:14.092Z',
        message: { role: 'user', content: 'test' },
      }) + '\n',
      'utf8',
    );
    const got = findJsonlContainingFingerprint(dir, 'test', {
      acceptCandidate: () => false,
    });
    expect(got).toBeNull();
  });

  it('default behaviour preserved when acceptCandidate is omitted', () => {
    appendFileSync(
      path,
      JSON.stringify({
        type: 'user',
        timestamp: '2026-04-29T05:45:14.092Z',
        message: { role: 'user', content: 'test' },
      }) + '\n',
      'utf8',
    );
    const got = findJsonlContainingFingerprint(dir, 'test');
    expect(got).toBe(path);
  });
});

describe('soft-newline residue in transcript fingerprint searches', () => {
  const sent = 'echo foo\\\nbar with enough content to identify the turn';
  const recorded = 'echo foo\\\\\nbar with enough content to identify the turn';
  const fingerprint = normaliseForFingerprint(sent).slice(0, 30);

  it('keeps raw candidate positions stable and appends unwrapped variants', () => {
    const logical = '<pasted_content id="literal">\nline one\nline two\n</pasted_content id="literal">';
    const recorded = '<pasted_content id="literal">\\\nline one\nline two\n</pasted_content id="literal">';
    expect(normaliseTranscriptFingerprintCandidates(recorded)).toEqual([
      normaliseForFingerprint(recorded),
      normaliseForFingerprint(logical),
      '\\ line one line two',
      'line one line two',
    ]);
  });

  it('matches residue-bearing user records in direct, fan-out, and exact-content searches', () => {
    appendLine({ type: 'user', message: { role: 'user', content: recorded } });
    expect(jsonlContainsFingerprint(path, fingerprint)).toBe(true);
    expect(findJsonlContainingFingerprint(dir, fingerprint)).toBe(path);
    expect(findJsonlsContainingExactContent(dir, normaliseForFingerprint(sent))).toEqual([path]);
  });

  it('matches residue-bearing queue operations when the caller opts in', () => {
    appendLine({ type: 'queue-operation', operation: 'enqueue', content: recorded });
    expect(jsonlContainsFingerprint(path, fingerprint, { includeQueueOperations: true })).toBe(true);
    expect(findJsonlsContainingExactContent(dir, normaliseForFingerprint(sent), { includeQueueOperations: true })).toEqual([path]);
  });

  it('does not match a different record missing the genuine backslash', () => {
    appendLine({ type: 'user', message: { role: 'user', content: 'echo foo\nbar with enough content to identify the turn' } });
    expect(jsonlContainsFingerprint(path, fingerprint)).toBe(false);
    expect(findJsonlContainingFingerprint(dir, fingerprint)).toBeNull();
    expect(findJsonlsContainingExactContent(dir, normaliseForFingerprint(sent))).toEqual([]);
  });
});

// ─── findJsonlsContainingExactContent ──────────────────────────────────────
//
// The unknown-sid /clear recovery path must accept ONLY candidates whose
// user/queue events normalise to the pending Lark turn's *full* normalised
// content — substring matches (the failure mode of the existing fingerprint
// scanner) are explicitly off-limits, so "test" must not match "run tests"
// across sibling pane jsonls. The search must also collect every match so
// the caller can abstain when more than one untrusted file looks valid.
describe('findJsonlsContainingExactContent', () => {
  it('returns the single matching path when exactly one jsonl has the exact content', () => {
    const a = join(dir, 'a.jsonl');
    const b = join(dir, 'b.jsonl');
    appendFileSync(
      a,
      JSON.stringify({
        type: 'user',
        timestamp: '2026-04-29T05:45:14.092Z',
        message: { role: 'user', content: 'who are you' },
      }) + '\n',
      'utf8',
    );
    appendFileSync(
      b,
      JSON.stringify({
        type: 'user',
        timestamp: '2026-04-29T05:45:14.092Z',
        message: { role: 'user', content: 'something else entirely' },
      }) + '\n',
      'utf8',
    );
    const got = findJsonlsContainingExactContent(dir, 'who are you');
    expect(got).toEqual([a]);
  });

  it('rejects substring-only matches: "test" does NOT match "run tests" in a sibling jsonl', () => {
    const sibling = join(dir, 'sibling.jsonl');
    appendFileSync(
      sibling,
      JSON.stringify({
        type: 'user',
        timestamp: '2026-04-29T05:45:14.092Z',
        message: { role: 'user', content: 'run tests' },
      }) + '\n' +
      JSON.stringify({
        type: 'user',
        timestamp: '2026-04-29T05:45:14.193Z',
        message: { role: 'user', content: 'test bridge' },
      }) + '\n',
      'utf8',
    );
    expect(findJsonlsContainingExactContent(dir, 'test')).toEqual([]);
  });

  it('returns ALL exact matches when multiple files contain the same normalised content (caller abstains)', () => {
    const a = join(dir, 'a.jsonl');
    const b = join(dir, 'b.jsonl');
    for (const p of [a, b]) {
      appendFileSync(
        p,
        JSON.stringify({
          type: 'user',
          timestamp: '2026-04-29T05:45:14.092Z',
          message: { role: 'user', content: 'hello' },
        }) + '\n',
        'utf8',
      );
    }
    const got = findJsonlsContainingExactContent(dir, 'hello');
    expect(got.length).toBe(2);
    expect(got).toEqual(expect.arrayContaining([a, b]));
  });

  it('respects acceptCandidate to filter the candidate set', () => {
    const knownSid = '11111111-1111-4111-8111-111111111111';
    const known = join(dir, `${knownSid}.jsonl`);
    const unknown = join(dir, 'unknown.jsonl');
    for (const p of [known, unknown]) {
      appendFileSync(
        p,
        JSON.stringify({
          type: 'user',
          timestamp: '2026-04-29T05:45:14.092Z',
          message: { role: 'user', content: 'who are you' },
        }) + '\n',
        'utf8',
      );
    }
    const onlyUnknown = findJsonlsContainingExactContent(dir, 'who are you', {
      acceptCandidate: (path) => !path.includes(knownSid),
    });
    expect(onlyUnknown).toEqual([unknown]);
  });

  it('respects minEventTimestampMs (rejects events older than the gate)', () => {
    const a = join(dir, 'a.jsonl');
    appendFileSync(
      a,
      JSON.stringify({
        type: 'user',
        timestamp: '2026-04-29T05:00:00.000Z',
        message: { role: 'user', content: 'who are you' },
      }) + '\n',
      'utf8',
    );
    const cutoffMs = Date.parse('2026-04-29T06:00:00.000Z');
    expect(
      findJsonlsContainingExactContent(dir, 'who are you', {
        minEventTimestampMs: cutoffMs,
      }),
    ).toEqual([]);
  });

  it('matches a queue-operation/enqueue event when includeQueueOperations is set', () => {
    const a = join(dir, 'a.jsonl');
    appendFileSync(
      a,
      JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: '2026-04-29T05:45:14.092Z',
        content: 'queued message',
      }) + '\n',
      'utf8',
    );
    expect(
      findJsonlsContainingExactContent(dir, 'queued message', {
        includeQueueOperations: true,
      }),
    ).toEqual([a]);
    expect(
      findJsonlsContainingExactContent(dir, 'queued message'),
    ).toEqual([]); // off by default
  });

  it('returns empty list on missing dir / empty content', () => {
    expect(findJsonlsContainingExactContent(join(dir, 'nope'), 'x')).toEqual([]);
    expect(findJsonlsContainingExactContent(dir, '')).toEqual([]);
  });
});

// ─── splitTranscriptEventsByCutoff ─────────────────────────────────────────
//
// Lock down the split-live behaviour the bridge fingerprint switch and the
// pid-fd rotation switch both depend on. Without this, switching to a
// long-lived /clear-induced jsonl re-emits every prior iTerm-typed turn as
// a "🖥️ 终端本地对话" card (the user-reported "把之前所有轮的会话给我先发
// 过来" symptom).
describe('splitTranscriptEventsByCutoff', () => {
  const cutoffMs = Date.parse('2026-04-29T13:00:00.000Z');
  const userEv = (timestamp: string | undefined, uuid: string, content = 'msg'): TranscriptEvent => ({
    type: 'user',
    uuid,
    timestamp,
    message: { role: 'user', content },
  } as TranscriptEvent);
  const assistantEv = (timestamp: string | undefined, uuid: string, text = 'reply'): TranscriptEvent => ({
    type: 'assistant',
    uuid,
    timestamp,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  } as TranscriptEvent);
  // Backwards-compat alias for the simpler tests below — most cases
  // don't care about role, only timestamp.
  const ev = userEv;

  it('partitions events by timestamp <= cutoff', () => {
    const before = ev('2026-04-29T12:00:00.000Z', 'a');
    const at = ev('2026-04-29T13:00:00.000Z', 'b');
    const after = ev('2026-04-29T13:00:01.000Z', 'c');
    const { history, live } = splitTranscriptEventsByCutoff([before, at, after], cutoffMs);
    expect(history.map((e) => e.uuid)).toEqual(['a', 'b']);
    expect(live.map((e) => e.uuid)).toEqual(['c']);
  });

  it('events with no timestamp fall into live (better forward once than drop)', () => {
    const noTs = ev(undefined, 'd');
    const { history, live } = splitTranscriptEventsByCutoff([noTs], cutoffMs);
    expect(history).toEqual([]);
    expect(live).toEqual([noTs]);
  });

  it('events with malformed timestamp fall into live', () => {
    const bad = ev('not-a-date', 'e');
    const { history, live } = splitTranscriptEventsByCutoff([bad], cutoffMs);
    expect(history).toEqual([]);
    expect(live).toEqual([bad]);
  });

  it('all-history input: live array empty', () => {
    const a = ev('2026-04-29T11:00:00.000Z', 'a');
    const b = ev('2026-04-29T11:30:00.000Z', 'b');
    const { history, live } = splitTranscriptEventsByCutoff([a, b], cutoffMs);
    expect(history).toEqual([a, b]);
    expect(live).toEqual([]);
  });

  it('all-live input: history array empty', () => {
    const a = ev('2026-04-29T13:01:00.000Z', 'a');
    const b = ev('2026-04-29T13:02:00.000Z', 'b');
    const { history, live } = splitTranscriptEventsByCutoff([a, b], cutoffMs);
    expect(history).toEqual([]);
    expect(live).toEqual([a, b]);
  });

  it('the post-/clear scenario: history of iTerm turns absorbed, fresh Lark user event ingested', () => {
    // Mirrors the production flow: user has been talking in iTerm in the
    // post-/clear jsonl for a while; sends a Lark message; the file now
    // contains all the iTerm history PLUS the freshly-written Lark
    // user event. Cutoff is markTimeMs - 5s. After the split:
    //   - all iTerm-typed user/assistant events go to history → absorbed
    //     (no "🖥️ 终端本地对话" replay)
    //   - the Lark user event is in live → ingest can match its
    //     fingerprint and start the pending turn
    const itermUserPriorA = userEv('2026-04-29T11:00:00.000Z', 'iterm-u-a', 'hi from iterm');
    const itermAsstPriorA = assistantEv('2026-04-29T11:00:01.000Z', 'iterm-a-a', 'hello');
    const itermUserPriorB = userEv('2026-04-29T12:00:00.000Z', 'iterm-u-b', 'another iterm prompt');
    const itermAsstPriorB = assistantEv('2026-04-29T12:00:01.000Z', 'iterm-a-b', 'sure');
    const larkUser = userEv('2026-04-29T13:00:05.000Z', 'lark-u', 'who are you');
    const { history, live } = splitTranscriptEventsByCutoff(
      [itermUserPriorA, itermAsstPriorA, itermUserPriorB, itermAsstPriorB, larkUser],
      cutoffMs,
    );
    expect(history.map((e) => e.uuid)).toEqual([
      'iterm-u-a', 'iterm-a-a', 'iterm-u-b', 'iterm-a-b',
    ]);
    expect(live.map((e) => e.uuid)).toEqual(['lark-u']);
  });

  it("regression: split history cutoff must be < scanner's inclusive lower bound so a boundary event lands in live", () => {
    // The fingerprint scanner accepts events with timestamp >=
    // (markTimeMs - 5_000) — INCLUSIVE. If split's history cutoff used
    // the same value, an event at exactly that timestamp (e.g. a
    // freshly-written Lark user event whose `timestamp` happens to
    // align with our 5s skew) would be eligible for fingerprint match
    // (driving the switch) AND absorbed as history (preventing the
    // pending turn from ever starting). The worker must therefore pass
    // `(markTimeMs - 5_000) - 1` as the split cutoff. This test locks
    // that contract: with the worker's actual cutoff calculation, a
    // boundary event lands in live.
    const markTimeMs = 1_700_000_000_000;
    const scannerLowerBoundMs = markTimeMs - 5_000;       // scanner accepts >= this
    const splitHistoryCutoffMs = scannerLowerBoundMs - 1; // worker passes this
    const boundaryLarkEvent = userEv(
      new Date(scannerLowerBoundMs).toISOString(),
      'lark-boundary',
      'who are you',
    );
    const { history, live } = splitTranscriptEventsByCutoff(
      [boundaryLarkEvent],
      splitHistoryCutoffMs,
    );
    expect(history).toEqual([]);
    expect(live).toEqual([boundaryLarkEvent]);
  });
});

// ─── trailingAssistantText：误兜底回归（PR#174 material-longer 闸 × 整轮拼接） ──
//
// 2026-06-11 现场：一个长工作轮（多次 tool_use、13 段过程旁白）结束时模型已
// 显式 `botmux send`（窗口内最大 contentLength=749），但 joinAssistantText 把
// 整轮旁白拼成 normalized 1530 当 finalText，material-longer 闸（≥2× 且 +120）
// 判「未被覆盖」放行兜底，把整轮旁白拼贴发进了群。
// 修复：非 adopt 的兜底 final 改取「最后一次 tool_use 之后的尾部 assistant
// 文本」= 真正的收尾回答（该现场 normalized 903 < 749×2 → 正确抑制）。
describe('trailingAssistantText', () => {
  const aText = (uuid: string, text: string): TranscriptEvent => ({
    type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'text', text }] },
  });
  const aTool = (uuid: string): TranscriptEvent => ({
    type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'tool_use', id: `tu-${uuid}`, name: 'Bash', input: {} } as any] },
  });
  const aThinking = (uuid: string): TranscriptEvent => ({
    type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' } as any] },
  });
  const toolResult = (uuid: string): TranscriptEvent => ({
    type: 'user', uuid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x' } as any] },
  });
  const metaLine = (type: string): TranscriptEvent => ({ type } as TranscriptEvent);

  it('pure-text turn (no tool_use): identical to joinAssistantText', () => {
    const events = [aText('a1', 'first'), aText('a2', 'second')];
    expect(trailingAssistantText(events, ['a1', 'a2'])).toBe('first\n\nsecond');
    expect(trailingAssistantText(events, ['a1', 'a2'])).toBe(joinAssistantText(events));
  });

  it('narration + tool_use + final: returns ONLY the text after the last tool_use', () => {
    const events = [
      aText('a1', '旁白：我先看看代码。'),
      aTool('t1'), toolResult('r1'),
      aText('a2', '旁白：红了，10 个失败。'),
      aTool('t2'), toolResult('r2'),
      aText('a3', '修复完成，PR 已开。'),
    ];
    expect(trailingAssistantText(events, ['a1', 'a2', 'a3'])).toBe('修复完成，PR 已开。');
  });

  it('multi-segment final after the last tool_use is fully collected', () => {
    const events = [
      aTool('t1'), toolResult('r1'),
      aText('a1', '结论第一段。'),
      aText('a2', '结论第二段。'),
    ];
    expect(trailingAssistantText(events, ['a1', 'a2'])).toBe('结论第一段。\n\n结论第二段。');
  });

  it('thinking lines and non-message meta lines inside the tail are crossed, not boundaries', () => {
    const events = [
      aText('a1', '旁白'),
      aTool('t1'), toolResult('r1'),
      aText('a2', '收尾上半'),
      aThinking('th1'),
      metaLine('last-prompt'), metaLine('ai-title'),
      aText('a3', '收尾下半'),
    ];
    expect(trailingAssistantText(events, ['a1', 'a2', 'a3'])).toBe('收尾上半\n\n收尾下半');
  });

  it('turn ending in a tool_use (no final text): returns empty — nothing to fall back with', () => {
    const events = [aText('a1', '旁白'), aTool('t1'), toolResult('r1')];
    expect(trailingAssistantText(events, ['a1'])).toBe('');
  });

  it('only collects uuids belonging to THIS turn (a previous turn final right before is not swept in)', () => {
    const events = [
      aText('prev', '上一轮的收尾。'),
      aText('a1', '本轮收尾。'),
    ];
    expect(trailingAssistantText(events, ['a1'])).toBe('本轮收尾。');
  });

  it('field replay of the 2026-06-11 leak: gate passes the joined narration (bug) but suppresses the trailing final (fix)', () => {
    // 形状还原：旁白若干段 + 多次工具调用 + 精炼收尾；窗口内已有
    // contentLength=749 的显式 send marker。
    const narration = Array.from({ length: 12 }, (_, i) => `过程旁白第 ${i} 段：`.padEnd(60, '细'));
    const finalText = '最终收尾回答：'.padEnd(900, '答');
    const events: TranscriptEvent[] = [];
    const uuids: string[] = [];
    narration.forEach((t, i) => {
      events.push(aText(`n${i}`, t), aTool(`t${i}`), toolResult(`r${i}`));
      uuids.push(`n${i}`);
    });
    events.push(aText('final', finalText));
    uuids.push('final');

    const markers = [{ sentAtMs: 5_000, contentLength: 749 }];
    const turnBase = { markTimeMs: 1_000, isLocal: false };

    const joined = joinAssistantText(events);
    const trailing = trailingAssistantText(events, uuids);
    expect(trailing).toBe(finalText);

    // 旧行为：整轮拼接远超 749×2 → 闸放行 → 误兜底（这就是回归本体）
    expect(shouldSuppressBridgeEmit({ ...turnBase, finalText: joined }, undefined, markers, false)).toBe(false);
    // 新行为：尾段 900 < 749×2 → 抑制 ✓
    expect(shouldSuppressBridgeEmit({ ...turnBase, finalText: trailing }, undefined, markers, false)).toBe(true);
  });
});

// ─── transcript 投递：回答之后的 Claude Code memory 写入不得截掉回答 ──
//
// 2026-10-20 现场（零注入 bot，后台任务回调轮）：模型先写出 1278 字的分配结果，
// 再 Write ×2 + Bash 维护自身 memory，最后补一句 240 字附言。尾段算法停在 memory
// 写入处，只把附言发进了群，分配结果丢失。
describe('trailingAssistantText across memory writes', () => {
  const projects = '/root/.claude-api/projects/';
  const transcriptPath = `${projects}-root-iserver-edenx/359e31a6.jsonl`;
  const aText = (uuid: string, text: string): TranscriptEvent => ({
    type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'text', text }] },
  });
  const aTool = (uuid: string, name: string, input: Record<string, unknown>): TranscriptEvent => ({
    type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'tool_use', id: `tu-${uuid}`, name, input } as any] },
  });
  const toolResult = (uuid: string, toolUseUuid: string): TranscriptEvent => ({
    type: 'user', uuid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu-${toolUseUuid}` } as any] },
  });
  const opts = {
    isHousekeepingToolUse: (block: { name?: unknown; input?: unknown }) => isClaudeMemoryToolUse(block, transcriptPath),
    endsWithSentinel: hasTrailingBridgeSentinelLine,
  };
  const memWrite = (uuid: string) => aTool(uuid, 'Write', { file_path: `${projects}-root-iserver-edenx/memory/${uuid}.md` });
  const answer = '已写进文档：末尾新增了「十、Reviewer 分配」一节。'.padEnd(400, '表');
  const postscript = 'I also saved two notes in memory.';

  const fieldTurn = (): TranscriptEvent[] => [
    aTool('w0', 'Bash', { command: 'cat /tmp/out.log' }), toolResult('r0', 'w0'),
    aText('ans', answer),
    memWrite('m1'), toolResult('r1', 'm1'),
    { type: 'attachment' } as TranscriptEvent,
    memWrite('m2'), toolResult('r2', 'm2'),
    aTool('m3', 'Bash', { command: `cd ${projects}-root-iserver-edenx/memory && printf '%s\\n' x >> MEMORY.md` }),
    toolResult('r3', 'm3'),
    aText('ps', postscript),
  ];
  const fieldUuids = ['w0', 'ans', 'm1', 'm2', 'm3', 'ps'];

  it('field replay: answer before the memory writes is delivered together with the postscript', () => {
    expect(trailingAssistantText(fieldTurn(), fieldUuids)).toBe(postscript);
    expect(trailingAssistantText(fieldTurn(), fieldUuids, opts)).toBe(`${answer}\n\n${postscript}`);
  });

  it('a short "saving memory" note before the writes stays out when the answer follows them', () => {
    const final = '结论：'.padEnd(300, '答');
    const events = [aText('n', '先把这次结论记到 memory。'), memWrite('m1'), toolResult('r1', 'm1'), aText('f', final)];
    expect(trailingAssistantText(events, ['n', 'm1', 'f'], opts)).toBe(final);
  });

  it('a substantive run is not prepended when the trailing run is longer', () => {
    const before = '中间分析：'.padEnd(300, '析');
    const final = '最终结论：'.padEnd(500, '答');
    const events = [aText('a', before), memWrite('m1'), toolResult('r1', 'm1'), aText('f', final)];
    expect(trailingAssistantText(events, ['a', 'm1', 'f'], opts)).toBe(final);
  });

  it('a trailing run ending with the sentinel is returned unchanged', () => {
    for (const tail of ['BOTMUX_NOTHING_TO_SEND', 'CI 还在跑，继续等。\n\nBOTMUX_NOTHING_TO_SEND']) {
      const events = [aText('a', answer), memWrite('m1'), toolResult('r1', 'm1'), aText('f', tail)];
      expect(trailingAssistantText(events, ['a', 'm1', 'f'], opts)).toBe(tail);
    }
  });

  it('any non-memory tool call between the runs keeps the trailing run alone', () => {
    const events = [
      aText('a', answer),
      memWrite('m1'), toolResult('r1', 'm1'),
      aTool('w', 'Write', { file_path: '/root/iserver/edenx/notes.md' }), toolResult('r2', 'w'),
      aText('f', postscript),
    ];
    expect(trailingAssistantText(events, ['a', 'm1', 'w', 'f'], opts)).toBe(postscript);
  });

  it('text from another turn before the memory writes is never swept in', () => {
    const events = [aText('prev', answer), memWrite('m1'), toolResult('r1', 'm1'), aText('f', postscript)];
    expect(trailingAssistantText(events, ['m1', 'f'], opts)).toBe(postscript);
  });

  it('isClaudeMemoryToolUse: only writes into the owning data dir\'s project memory', () => {
    const home = homedir();
    const homePath = `${home}/.claude-api/projects/-root-iserver-botmux-wt-3/s.jsonl`;
    const mem = `${home}/.claude-api/projects/-root-iserver-botmux/memory`;
    // 工作树会话的 memory 落在主仓库的 project 目录下，不要求 slug 一致。
    expect(isClaudeMemoryToolUse({ name: 'Write', input: { file_path: `${mem}/a.md` } }, homePath)).toBe(true);
    expect(isClaudeMemoryToolUse({ name: 'Edit', input: { file_path: `${mem}/MEMORY.md` } }, homePath)).toBe(true);
    expect(isClaudeMemoryToolUse({ name: 'Bash', input: { command: `cd ${mem} && ls` } }, homePath)).toBe(true);
    expect(isClaudeMemoryToolUse({ name: 'Bash', input: { command: 'cat ~/.claude-api/projects/-root-iserver-botmux/memory/MEMORY.md' } }, homePath)).toBe(true);
    expect(isClaudeMemoryToolUse({ name: 'Write', input: { file_path: '/root/iserver/botmux/memory/a.md' } }, homePath)).toBe(false);
    expect(isClaudeMemoryToolUse({ name: 'Write', input: { file_path: `${home}/.claude/projects/-root-iserver-botmux/memory/a.md` } }, homePath)).toBe(false);
    expect(isClaudeMemoryToolUse({ name: 'Bash', input: { command: `cat ${mem}-backup/a.md` } }, homePath)).toBe(false);
    expect(isClaudeMemoryToolUse({ name: 'Read', input: { file_path: `${mem}/a.md` } }, homePath)).toBe(false);
    expect(isClaudeMemoryToolUse({ name: 'Write', input: { file_path: `${mem}/a.md` } }, undefined)).toBe(false);
  });
});

describe('transcriptHoldsConversation', () => {
  // The records a Claude 2.1.308 transcript opens with before any conversation.
  const preamble = [
    { type: 'mode', mode: 'normal', sessionId: 's' },
    { type: 'permission-mode', permissionMode: 'bypassPermissions', sessionId: 's' },
    { type: 'file-history-snapshot', messageId: 'm', snapshot: { messageId: 'm', trackedFileBackups: {}, timestamp: '2026-10-22T00:00:00.000Z' }, isSnapshotUpdate: false },
  ];

  it('is false while the file holds only the metadata a fork child starts with', () => {
    for (const record of preamble) appendLine(record);
    expect(transcriptHoldsConversation(path)).toBe(false);
  });

  it('is true from the first user record — the /clear command Claude writes counts', () => {
    for (const record of preamble) appendLine(record);
    appendLine({ type: 'user', isMeta: true, message: { role: 'user', content: '<local-command-caveat>…</local-command-caveat>' } });
    expect(transcriptHoldsConversation(path)).toBe(true);
  });

  it('is true for an assistant record, and false for a missing file or a half-written first line', () => {
    appendLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } });
    expect(transcriptHoldsConversation(path)).toBe(true);
    expect(transcriptHoldsConversation(join(dir, 'missing.jsonl'))).toBe(false);
    writeFileSync(path, JSON.stringify({ type: 'user', message: { role: 'user', content: 'still being written' } }));
    expect(transcriptHoldsConversation(path)).toBe(false);
  });

  it('does not take a nested "type":"user" for a conversation record', () => {
    appendLine({ type: 'file-history-snapshot', snapshot: { note: { type: 'user' } } });
    expect(transcriptHoldsConversation(path)).toBe(false);
  });
});

describe('absorbedInputReplyText', () => {
  const block = (uuid: string, content: unknown, extra: Record<string, unknown> = {}): TranscriptEvent => ({
    type: 'assistant', uuid, message: { role: 'assistant', content: [content] }, ...extra,
  } as TranscriptEvent);
  const text = (uuid: string, t: string) => block(uuid, { type: 'text', text: t });
  const thinking = (uuid: string, t: string) => block(uuid, { type: 'thinking', thinking: t, signature: 'sig' });
  const tool = (uuid: string) => block(uuid, { type: 'tool_use', id: `tu-${uuid}`, name: 'Bash', input: {} });
  const toolResult = (uuid: string): TranscriptEvent => ({
    type: 'user', uuid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' } as any] },
  });
  const folded = (uuid: string): TranscriptEvent => ({
    type: 'attachment', uuid, attachment: { type: 'queued_command', prompt: '现在用的是什么模型？', commandMode: 'prompt' },
  } as TranscriptEvent);
  const duration: TranscriptEvent = { type: 'system', subtype: 'turn_duration', uuid: 'dur' };

  it('answers with a thinking summary when the model wrote no text after the fold', () => {
    // Shape of the reported session: redacted thinking + a lookup, then the
    // answer only as a thinking summary, then the turn keeps working.
    const events = [
      text('a0', 'Verifying which code each kernel runs.'),
      tool('t0'), toolResult('r0'),
      folded('q1'),
      thinking('a1', ''), tool('t1'), toolResult('r1'),
      thinking('a2', ''),
      thinking('a3', '这 3 个 case 用的是 gpt-6-astra，评分用 gpt-6.1-sol。\n\n'),
      tool('t2'), toolResult('r2'),
      thinking('a4', 'Both builds differ, so the identical result is real.'),
      text('a5', 'Final summary of the whole turn.'),
      duration,
    ];
    expect(absorbedInputReplyText(events, 'q1')).toEqual({
      text: '这 3 个 case 用的是 gpt-6-astra，评分用 gpt-6.1-sol。',
      lastUuid: 'a3',
      uuids: ['a3'],
      source: 'thinking',
    });
  });

  it('prefers text over the thinking that precedes it in the same run', () => {
    const events = [
      folded('q1'),
      thinking('a1', 'The user asks which model; the rollout says gpt-6-astra.'),
      text('a2', 'Cases run on gpt-6-astra.'),
      text('a3', 'Grading uses gpt-6.1-sol.'),
      tool('t1'),
      text('a4', 'Back to the audit.'),
    ];
    expect(absorbedInputReplyText(events, 'q1')).toEqual({
      text: 'Cases run on gpt-6-astra.\n\nGrading uses gpt-6.1-sol.',
      lastUuid: 'a3',
      uuids: ['a2', 'a3'],
      source: 'text',
    });
  });

  it('ignores output before the fold, sidechain chatter and API-error records', () => {
    const events = [
      text('a0', 'said before the message arrived'),
      folded('q1'),
      text('s1', 'sub-agent chatter'),
      { ...text('e1', 'API Error: 500'), isApiErrorMessage: true } as TranscriptEvent,
      text('a1', 'the answer'),
    ];
    (events[2] as any).isSidechain = true;
    expect(absorbedInputReplyText(events, 'q1')).toEqual({ text: 'the answer', lastUuid: 'a1', uuids: ['a1'], source: 'text' });
  });

  it('does not reach past the end of the host turn', () => {
    const userPrompt: TranscriptEvent = { type: 'user', uuid: 'u2', message: { role: 'user', content: 'next question' } };
    expect(absorbedInputReplyText([folded('q1'), tool('t1'), duration, text('a1', 'next turn')], 'q1')).toBeUndefined();
    expect(absorbedInputReplyText([folded('q1'), tool('t1'), userPrompt, text('a1', 'next turn')], 'q1')).toBeUndefined();
  });

  it('returns undefined when the fold record is not in the transcript', () => {
    expect(absorbedInputReplyText([text('a1', 'anything')], 'missing')).toBeUndefined();
  });

  it('stops at the next folded input: what follows answers that one', () => {
    // Claude Code renders a folded input to the model as a system reminder.
    const reminder = (uuid: string, prompt: string): TranscriptEvent => ({
      type: 'attachment', uuid, renderedRole: 'system',
      attachment: { type: 'queued_command', prompt, commandMode: 'prompt' },
    } as TranscriptEvent);
    const events = [
      reminder('qB', 'which model?'), thinking('aB', ''), tool('t1'), toolResult('r1'),
      reminder('qC', 'is CI green?'), text('aC', 'CI is green.'), tool('t2'),
    ];
    expect(absorbedInputReplyText(events, 'qB')).toBeUndefined();
    expect(absorbedInputReplyText(events, 'qC')).toEqual({ text: 'CI is green.', lastUuid: 'aC', uuids: ['aC'], source: 'text' });
  });

  it('stops a human fold at a later peer reminder instead of taking the peer answer', () => {
    const reminder = (uuid: string, kind: 'human' | 'peer', prompt: string): TranscriptEvent => ({
      type: 'attachment', uuid, renderedRole: 'system',
      attachment: {
        type: 'queued_command', prompt, commandMode: 'prompt',
        origin: { kind }, isMeta: true,
      },
    } as TranscriptEvent);
    const events = [
      reminder('human-fold', 'human', 'is CI green?'),
      reminder('peer-fold', 'peer', 'acknowledge the worker'),
      text('peer-answer', 'Acknowledged'),
      duration,
    ];
    expect(absorbedInputReplyText(events, 'human-fold')).toBeUndefined();
    // The reply boundary must not turn the internal peer into an absorbed
    // human turn; only the collector's attribution window changes.
    expect(isMidTurnAbsorbedQueuedCommand(events[1])).toBe(false);
  });

  it('reads past the request copy Claude Code writes before the answer', () => {
    // Shape of a live 2.1.323 transcript: two messages folded together, then
    // a uuid-less copy of the request's user content, then the answer.
    const reminder = (uuid: string, prompt: string): TranscriptEvent => ({
      type: 'attachment', uuid, renderedRole: 'system',
      attachment: { type: 'queued_command', prompt, commandMode: 'prompt' },
    } as TranscriptEvent);
    const requestCopy = {
      type: 'api-request-blob', sessionId: 's', hash: 'h',
      message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'x', content: 'ok' },
        { type: 'text', text: '<system-reminder>\nThe user sent a new message while you were working:\n等一下，先让我登录\n</system-reminder>' },
        { type: 'text', text: '<system-reminder>\nThe user sent a new message while you were working:\n你先启动一个 case\n</system-reminder>' },
      ] },
    } as unknown as TranscriptEvent;
    const events = [
      tool('t0'), toolResult('r0'),
      reminder('q1', '等一下，先让我登录'), reminder('q2', '你先启动一个 case'),
      requestCopy, { type: 'api-request' } as unknown as TranscriptEvent,
      thinking('a1', ''), thinking('a2', '已登录，先启动一个 case。'), tool('t1'),
    ];
    expect(absorbedInputReplyText(events, 'q1')).toBeUndefined();
    expect(absorbedInputReplyText(events, 'q2')).toEqual({ text: '已登录，先启动一个 case。', lastUuid: 'a2', uuids: ['a2'], source: 'thinking' });
  });
});

describe('AbsorbedReplyCollector (live feed)', () => {
  const ev = (uuid: string, block: unknown): TranscriptEvent => ({
    type: 'assistant', uuid, message: { role: 'assistant', content: [block] },
  } as TranscriptEvent);

  it('completes at the first tool call after output and ignores what follows', () => {
    const c = new AbsorbedReplyCollector();
    expect(c.feed(ev('a1', { type: 'tool_use', id: 't1', name: 'Bash', input: {} }))).toBe(false);
    expect(c.reply()).toBeUndefined();
    expect(c.feed(ev('a2', { type: 'thinking', thinking: 'it is gpt-6-astra' }))).toBe(false);
    expect(c.reply()).toEqual({ text: 'it is gpt-6-astra', lastUuid: 'a2', uuids: ['a2'], source: 'thinking' });
    expect(c.feed(ev('a3', { type: 'tool_use', id: 't2', name: 'Bash', input: {} }))).toBe(true);
    expect(c.feed(ev('a4', { type: 'text', text: 'later narration' }))).toBe(true);
    expect(c.reply()).toEqual({ text: 'it is gpt-6-astra', lastUuid: 'a2', uuids: ['a2'], source: 'thinking' });
  });

  it('stops at a peer reminder and ignores the peer answer in the previous fold', () => {
    const c = new AbsorbedReplyCollector();
    const peer = {
      type: 'attachment', uuid: 'peer-fold', renderedRole: 'system',
      attachment: {
        type: 'queued_command', commandMode: 'prompt', prompt: 'acknowledge the worker',
        origin: { kind: 'peer' }, isMeta: true,
      },
    } as TranscriptEvent;
    expect(c.feed(peer)).toBe(true);
    expect(c.feed(ev('peer-answer', { type: 'text', text: 'Acknowledged' }))).toBe(true);
    expect(c.reply()).toBeUndefined();
  });
});

describe('Claude /goal abort record', () => {
  // Shape of the records Claude Code writes when it gives up a goal: the API
  // error reply, then the system notice that clears the goal.
  const apiError = {
    type: 'assistant', isApiErrorMessage: true, error: 'authentication_failed', apiErrorStatus: 403, isSidechain: false,
    message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'Please run /login · API Error: 403 Forbidden' }] },
  } as TranscriptEvent;
  const cleared = {
    type: 'system', subtype: 'informational', level: 'warning', isMeta: false, isSidechain: false,
    content: 'Goal cleared after an unrecoverable error (authentication failed): "Read $BOTMUX_GOAL_PATH…". Run /goal again to continue.',
  } as TranscriptEvent;

  it('recognizes only the main-thread system notice', () => {
    expect(claudeGoalAbortNotice(cleared)).toBe((cleared as any).content);
    expect(claudeGoalAbortNotice({ ...cleared, content: 'Goal set: write the report' } as TranscriptEvent)).toBeUndefined();
    expect(claudeGoalAbortNotice({ ...cleared, isSidechain: true } as TranscriptEvent)).toBeUndefined();
    expect(claudeGoalAbortNotice({ type: 'user', message: { content: (cleared as any).content } } as TranscriptEvent)).toBeUndefined();
    expect(claudeGoalAbortNotice({ ...cleared, subtype: 'local_command' })).toBeUndefined();
    expect(claudeGoalAbortNotice(undefined)).toBeUndefined();
  });

  it('reports the abort once, naming the API error that caused it', () => {
    const watch = new ClaudeGoalAbortWatch();
    expect(watch.observe([apiError])).toBeUndefined();
    expect(watch.observe([cleared])).toBe(`${(cleared as any).content} Cause: Please run /login · API Error: 403 Forbidden`);
    expect(watch.observe([apiError, cleared])).toBeUndefined();
  });

  it('does not attribute a newer error without text to an older error', () => {
    const watch = new ClaudeGoalAbortWatch();
    const newer = { ...apiError, error: 'billing_error', message: { role: 'assistant', content: [] } } as TranscriptEvent;
    expect(watch.observe([apiError, newer, cleared])).toBe((cleared as any).content);
  });

  it('does not blame an API error the CLI already recovered from', () => {
    const watch = new ClaudeGoalAbortWatch();
    const reply = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } } as TranscriptEvent;
    expect(watch.observe([apiError, reply, cleared])).toBe((cleared as any).content);
  });
});

describe('BackgroundTaskTracker bounded memory & sibling offset pruning', () => {
  const dispatchToolUse = (uuid: string, toolUseId: string, name: 'Agent' | 'Task' = 'Agent', timestamp?: string): TranscriptEvent => ({
    type: 'assistant',
    uuid,
    ...(timestamp ? { timestamp } : {}),
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: toolUseId, name, input: { description: 'd', prompt: 'p' } }],
      stop_reason: 'tool_use',
    },
  } as TranscriptEvent);

  const syncToolResult = (uuid: string, toolUseId: string, text = 'sync result'): TranscriptEvent => ({
    type: 'user',
    uuid,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content: text }],
    },
  } as TranscriptEvent);

  const legacyLaunchAck = (
    uuid: string,
    toolUseId: string,
    agentId: string,
    extra: Record<string, unknown> = {},
  ): TranscriptEvent => ({
    type: 'user',
    uuid,
    message: {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: toolUseId,
        content: `Async agent launched successfully.\nagentId: ${agentId} (internal ID)\nThe agent is working in the background.`,
      }],
    },
    ...extra,
  } as TranscriptEvent);

  const structuredLaunch = (
    uuid: string,
    toolUseId: string,
    toolUseResult: Record<string, unknown>,
    timestamp: string,
  ): TranscriptEvent => ({
    type: 'user',
    uuid,
    timestamp,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'started' }] },
    toolUseResult,
  } as TranscriptEvent);

  const taskCompleted = (uuid: string, taskId: string, timestamp?: string): TranscriptEvent => ({
    type: 'queue-operation',
    operation: 'enqueue',
    uuid,
    ...(timestamp ? { timestamp } : {}),
    content: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>`,
  } as TranscriptEvent);

  it('clears synchronous Agent/Task tool_use ids on tool_result so awaitingAck never accumulates', () => {
    const tracker = new BackgroundTaskTracker();
    // Pending real background dispatch waiting for its async ack.
    tracker.observe(dispatchToolUse('a-real', 'tu-real', 'Agent'));

    // Flood more than BACKGROUND_TASK_AWAITING_ACK_MAX synchronous Agent/Task calls.
    for (let i = 0; i < BACKGROUND_TASK_AWAITING_ACK_MAX + 50; i++) {
      const id = `tu-sync-${i}`;
      tracker.observe(dispatchToolUse(`a-sync-${i}`, id, i % 2 === 0 ? 'Agent' : 'Task'));
      tracker.observe(syncToolResult(`u-sync-${i}`, id, 'completed synchronously'));
    }

    // Combined tool_result + interrupt record also clears its pending tool_use id.
    tracker.observe(dispatchToolUse('a-int', 'tu-interrupted', 'Agent'));
    tracker.observe({
      type: 'user',
      uuid: 'u-int',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu-interrupted', content: 'aborted' },
          { type: 'text', text: '[Request interrupted by user for tool use]' },
        ],
      },
    } as TranscriptEvent);

    // Because synchronous/interrupted calls were deleted from awaitingAck,
    // tu-real was never evicted by FIFO and still pairs cleanly.
    tracker.observe(legacyLaunchAck('u-real-ack', 'tu-real', 'agent-real'));
    expect(tracker.liveTaskIds()).toEqual(['agent-real']);

    // A stale/spurious ack for an already-completed synchronous or interrupted
    // call must not falsely launch a background task.
    tracker.observe(legacyLaunchAck('u-late-sync', 'tu-sync-0', 'agent-ghost-sync'));
    tracker.observe(legacyLaunchAck('u-late-int', 'tu-interrupted', 'agent-ghost-int'));
    expect(tracker.liveTaskIds()).toEqual(['agent-real']);
  });

  it('bounds orphan awaitingAck entries with FIFO eviction', () => {
    const tracker = new BackgroundTaskTracker();
    for (let i = 0; i <= BACKGROUND_TASK_AWAITING_ACK_MAX; i++) {
      tracker.observe(dispatchToolUse(`a-orphan-${i}`, `tu-orphan-${i}`, 'Agent'));
    }

    // The oldest orphan was evicted when the (MAX + 1)-th arrived.
    tracker.observe(legacyLaunchAck('u-ack-0', 'tu-orphan-0', 'agent-evicted'));
    expect(tracker.pending()).toBe(0);

    // Entries still inside the FIFO window pair normally.
    tracker.observe(legacyLaunchAck('u-ack-1', 'tu-orphan-1', 'agent-kept-first'));
    tracker.observe(legacyLaunchAck('u-ack-last', `tu-orphan-${BACKGROUND_TASK_AWAITING_ACK_MAX}`, 'agent-kept-last'));
    expect(tracker.liveTaskIds()).toEqual(['agent-kept-first', 'agent-kept-last']);
  });

  it('avoids redundant ackByToolUse writes on forward pairing and deletes consumed reverse-order entries', () => {
    // 1. Forward pairing (tool_use -> ack) must not write into ackByToolUse.
    const fwd = new BackgroundTaskTracker();
    fwd.observe(legacyLaunchAck('u-sentinel', 'tu-sentinel', 'agent-sentinel'));
    for (let i = 0; i < BACKGROUND_TASK_ACK_BY_TOOL_USE_MAX + 20; i++) {
      const id = `tu-fwd-${i}`;
      const agentId = `agent-fwd-${i}`;
      fwd.observe(dispatchToolUse(`a-fwd-${i}`, id, 'Agent'));
      fwd.observe(legacyLaunchAck(`u-fwd-${i}`, id, agentId));
      fwd.observe(taskCompleted(`s-fwd-${i}`, agentId));
    }
    // Modern structured launch + legacy ack text without prior tool_use must not pollute ackByToolUse either.
    for (let i = 0; i < BACKGROUND_TASK_ACK_BY_TOOL_USE_MAX + 5; i++) {
      const agentId = `agent-struct-${i}`;
      fwd.observe(legacyLaunchAck(`u-struct-${i}`, `tu-struct-${i}`, agentId, {
        toolUseResult: { isAsync: true, status: 'async_launched', agentId },
      }));
      fwd.observe(taskCompleted(`s-struct-${i}`, agentId));
    }
    // Sentinel remained intact in ackByToolUse because forward & structured launches did not fill it.
    fwd.observe(dispatchToolUse('a-sentinel', 'tu-sentinel', 'Agent'));
    expect(fwd.liveTaskIds()).toEqual(['agent-sentinel']);

    // 2. Reverse pairing (ack -> tool_use) must delete the matched entry from ackByToolUse.
    const rev = new BackgroundTaskTracker();
    rev.observe(legacyLaunchAck('u-rev-sentinel', 'tu-rev-sentinel', 'agent-rev-sentinel'));
    for (let i = 0; i < BACKGROUND_TASK_ACK_BY_TOOL_USE_MAX + 20; i++) {
      const id = `tu-rev-${i}`;
      const agentId = `agent-rev-${i}`;
      rev.observe(legacyLaunchAck(`u-rev-${i}`, id, agentId));
      rev.observe(dispatchToolUse(`a-rev-${i}`, id, 'Agent'));
      expect(rev.liveTaskIds()).toEqual([agentId]);
      rev.observe(taskCompleted(`s-rev-${i}`, agentId));
    }
    rev.observe(dispatchToolUse('a-rev-sentinel', 'tu-rev-sentinel', 'Agent'));
    expect(rev.liveTaskIds()).toEqual(['agent-rev-sentinel']);

    // 3. Unpaired orphan acks are FIFO-bounded.
    const orphan = new BackgroundTaskTracker();
    for (let i = 0; i <= BACKGROUND_TASK_ACK_BY_TOOL_USE_MAX; i++) {
      orphan.observe(legacyLaunchAck(`u-oa-${i}`, `tu-oa-${i}`, `agent-oa-${i}`));
    }
    orphan.observe(dispatchToolUse('a-oa-0', 'tu-oa-0', 'Agent'));
    expect(orphan.pending()).toBe(0);
    orphan.observe(dispatchToolUse('a-oa-1', 'tu-oa-1', 'Agent'));
    orphan.observe(dispatchToolUse('a-oa-last', `tu-oa-${BACKGROUND_TASK_ACK_BY_TOOL_USE_MAX}`, 'Agent'));
    expect(orphan.liveTaskIds()).toEqual(['agent-oa-1', `agent-oa-${BACKGROUND_TASK_ACK_BY_TOOL_USE_MAX}`]);
  });

  it('bounds settled ids with FIFO eviction while preserving recent dedupe, resume, and live tasks', () => {
    const tracker = new BackgroundTaskTracker();
    const base = Date.parse('2026-12-01T00:00:00.000Z');
    const ts = (sec: number) => new Date(base + sec * 1_000).toISOString();

    // Keep one long-running background task live throughout.
    tracker.observe(structuredLaunch('u-alive', 'tu-alive', { backgroundTaskId: 'shell-alive' }, ts(0)));

    for (let i = 0; i <= BACKGROUND_TASK_SETTLED_MAX; i++) {
      const taskId = `task-${i}`;
      tracker.observe(structuredLaunch(`u-l-${i}`, `tu-l-${i}`, { isAsync: true, status: 'async_launched', agentId: taskId }, ts(i * 2 + 1)));
      tracker.observe(taskCompleted(`u-s-${i}`, taskId, ts(i * 2 + 2)));
    }

    // Live task is unaffected.
    expect(tracker.liveTaskIds()).toEqual(['shell-alive']);

    // Recently settled tasks within the FIFO window still suppress re-drained launches.
    tracker.observe(structuredLaunch('u-replay-1', 'tu-replay-1', { isAsync: true, status: 'async_launched', agentId: 'task-1' }, ts(3)));
    const lastIdx = BACKGROUND_TASK_SETTLED_MAX;
    tracker.observe(structuredLaunch('u-replay-last', 'tu-replay-last', { isAsync: true, status: 'async_launched', agentId: `task-${lastIdx}` }, ts(lastIdx * 2 + 1)));
    expect(tracker.liveTaskIds()).toEqual(['shell-alive']);

    // Resuming a recently settled agent after its stop time still works.
    tracker.observe(structuredLaunch('u-resume-last', 'tu-resume-last', {
      success: true, resumedAgentId: `task-${lastIdx}`,
    }, ts(lastIdx * 2 + 10)));
    expect(tracker.liveTaskIds()).toEqual(['shell-alive', `task-${lastIdx}`]);
    tracker.observe(taskCompleted('u-s-last-2', `task-${lastIdx}`, ts(lastIdx * 2 + 20)));
    expect(tracker.liveTaskIds()).toEqual(['shell-alive']);

    // The oldest settled entry (task-0) was evicted by FIFO, so settled does not grow unboundedly.
    tracker.observe(structuredLaunch('u-after-evict', 'tu-after-evict', { isAsync: true, status: 'async_launched', agentId: 'task-0' }, ts(lastIdx * 2 + 30)));
    expect(tracker.liveTaskIds()).toEqual(['shell-alive', 'task-0']);
  });

  it('prunes expired monitors before FIFO-evicting live tasks when live exceeds its bound', () => {
    const tracker = new BackgroundTaskTracker();
    const base = Date.parse('2026-12-01T00:00:00.000Z');
    const ts = (msOffset: number) => new Date(base + msOffset).toISOString();

    // Launch a long-lived agent first, followed by (BACKGROUND_TASK_LIVE_MAX - 1) short-lived monitors
    // so the live map is exactly at capacity before expiry.
    tracker.observe(structuredLaunch('u-keep', 'tu-keep', { isAsync: true, status: 'async_launched', agentId: 'agent-keep' }, ts(0)));
    for (let i = 0; i < BACKGROUND_TASK_LIVE_MAX - 1; i++) {
      tracker.observe(structuredLaunch(`u-m-${i}`, `tu-m-${i}`, {
        taskId: `mon-${i}`, timeoutMs: 1_000, persistent: false,
      }, ts(100)));
    }
    // After monitors expire, launching one more task triggers live-map pruning:
    // expired monitors are reclaimed first so agent-keep is preserved.
    tracker.observe(structuredLaunch('u-new', 'tu-new', { isAsync: true, status: 'async_launched', agentId: 'agent-new' }, ts(5_000)));
    expect(tracker.liveTaskIds(base + 5_000)).toEqual(['agent-keep', 'agent-new']);
    expect(tracker.liveTaskIds(-Infinity)).toEqual(['agent-keep', 'agent-new']);

    // Pure non-expiring orphan launches still hit the hard FIFO cap.
    const orphanLive = new BackgroundTaskTracker();
    for (let i = 0; i <= BACKGROUND_TASK_LIVE_MAX; i++) {
      orphanLive.launch(`live-${i}`, 'shell', { atMs: base + i });
    }
    const kept = orphanLive.liveTaskIds(base + BACKGROUND_TASK_LIVE_MAX + 10);
    expect(kept.length).toBe(BACKGROUND_TASK_LIVE_MAX);
    expect(kept[0]).toBe('live-1');
    expect(kept[kept.length - 1]).toBe(`live-${BACKGROUND_TASK_LIVE_MAX}`);
  });

  it('prunes removed, excluded, and stale-mtime keys from sibling stop-scan offsets and caps size', () => {
    const dir = mkdtempSync(join(tmpdir(), 'claude-sibling-offsets-'));
    try {
      const queueStopLine = (taskId: string) => JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: new Date().toISOString(),
        content: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>completed</status>\n<summary>s</summary>\n</task-notification>`,
      }) + '\n';

      const current = join(dir, 'current.jsonl');
      const removedFile = join(dir, 'removed.jsonl');
      const promotedFile = join(dir, 'promoted.jsonl');
      const staleFile = join(dir, 'stale.jsonl');
      const activeFile = join(dir, 'active.jsonl');

      writeFileSync(current, '');
      writeFileSync(removedFile, queueStopLine('t-rem'));
      writeFileSync(promotedFile, queueStopLine('t-pro'));
      writeFileSync(staleFile, queueStopLine('t-stale'));
      writeFileSync(activeFile, queueStopLine('t-act-1'));

      const offsets = new Map<string, number>();
      const firstIds = backgroundTaskStopsInSiblingTranscripts(dir, current, 0, offsets);
      expect(new Set(firstIds)).toEqual(new Set(['t-rem', 't-pro', 't-stale', 't-act-1']));
      expect(offsets.size).toBe(4);

      // Remove one file, promote another to excludePath, age a third below sinceMs, and keep one active.
      rmSync(removedFile);
      const sinceMs = Date.now() + 10_000;
      utimesSync(staleFile, new Date(sinceMs - 5_000), new Date(sinceMs - 5_000));
      appendFileSync(activeFile, queueStopLine('t-act-2'));
      utimesSync(activeFile, new Date(sinceMs + 1_000), new Date(sinceMs + 1_000));

      const secondIds = backgroundTaskStopsInSiblingTranscripts(dir, promotedFile, sinceMs, offsets);
      expect(secondIds).toEqual(['t-act-2']);
      expect([...offsets.keys()]).toEqual([activeFile]);

      // Subsequent scan reads activeFile incrementally without replaying t-act-2.
      expect(backgroundTaskStopsInSiblingTranscripts(dir, promotedFile, sinceMs, offsets)).toEqual([]);
      expect([...offsets.keys()]).toEqual([activeFile]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Hard cap when a project dir holds more active sibling jsonl files than SIBLING_STOP_SCAN_OFFSETS_MAX.
    const crowdedDir = mkdtempSync(join(tmpdir(), 'claude-sibling-cap-'));
    try {
      const total = SIBLING_STOP_SCAN_OFFSETS_MAX + 5;
      for (let i = 0; i < total; i++) {
        writeFileSync(join(crowdedDir, `s-${String(i).padStart(4, '0')}.jsonl`), '');
      }
      const offsets = new Map<string, number>();
      backgroundTaskStopsInSiblingTranscripts(crowdedDir, join(crowdedDir, 'self.jsonl'), 0, offsets);
      expect(offsets.size).toBe(SIBLING_STOP_SCAN_OFFSETS_MAX);
    } finally {
      rmSync(crowdedDir, { recursive: true, force: true });
    }
  });
});
