/**
 * Worker-level replies to Lark messages Claude Code folded into the running
 * turn (adopt): the real live observer (`observeBridgeAttribution` →
 * `observeAbsorbedReplies`) and `emitReadyTurns`, via the worker function
 * harness, over the real BridgeTurnQueue and transcript reader, fed a
 * transcript file the test appends to as Claude would. Plus the Codex
 * mid-turn reply observer (`observeCodexMidTurnReply`).
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as queueModule from '../src/services/bridge-turn-queue.js';
import * as gateModule from '../src/services/bridge-fallback-gate.js';
import * as transcriptModule from '../src/services/claude-transcript.js';
import * as localFailureModule from '../src/services/local-turn-failure.js';
import { CodexMidTurnReplyCollector, type CodexPendingTurn } from '../src/services/codex-bridge-queue.js';
import type { CodexBridgeEvent } from '../src/services/codex-transcript.js';
import * as restoredLabelModule from '../src/services/restored-turn-label.js';
import type { TranscriptEvent } from '../src/services/claude-transcript.js';
import { t } from '../src/i18n/index.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const PROMPT_A = '<user_message>把整套用例跑一遍</user_message>';
const PROMPT_B = '<user_message>现在用的是什么模型？</user_message>';
const PROMPT_C = '<user_message>CI 绿了吗？</user_message>';
const dir = mkdtempSync(join(tmpdir(), 'bmx-absorbed-reply-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let clock = Date.now() + 1_000;
const at = () => new Date(clock += 10).toISOString();
const user = (uuid: string, content: string): TranscriptEvent =>
  ({ type: 'user', uuid, timestamp: at(), message: { role: 'user', content } }) as TranscriptEvent;
const assistant = (uuid: string, block: Record<string, unknown>, extra: Record<string, unknown> = {}): TranscriptEvent =>
  ({ type: 'assistant', uuid, timestamp: at(), message: { role: 'assistant', content: [block], ...extra } }) as TranscriptEvent;
const text = (uuid: string, value: string, stop?: string) =>
  assistant(uuid, { type: 'text', text: value }, stop ? { stop_reason: stop } : {});
const thinking = (uuid: string, value: string) => assistant(uuid, { type: 'thinking', thinking: value, signature: 'sig' });
const tool = (uuid: string) => assistant(uuid, { type: 'tool_use', id: `tu-${uuid}`, name: 'Bash', input: {} });
const result = (uuid: string): TranscriptEvent =>
  ({ type: 'user', uuid, timestamp: at(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } }) as TranscriptEvent;
const fold = (uuid: string, prompt: string): TranscriptEvent => ({
  type: 'attachment', uuid, timestamp: at(), renderedRole: 'system',
  attachment: { type: 'queued_command', prompt, commandMode: 'prompt' },
  rendered: [{ content: `<system-reminder>\nThe user sent a new message while you were working:\n${prompt}\n</system-reminder>` }],
}) as TranscriptEvent;
const apiError = (uuid: string): TranscriptEvent => ({
  ...text(uuid, 'API Error: 500 {"type":"error","error":{"type":"api_error"}}', 'stop_sequence'), isApiErrorMessage: true,
}) as TranscriptEvent;
const duration = (uuid: string): TranscriptEvent =>
  ({ type: 'system', subtype: 'turn_duration', uuid, timestamp: at() }) as TranscriptEvent;
/** Claude Code ≥ 2.1.31x: a uuid-less copy of the request's user content,
 *  written after a fold and before the model's answer to it. */
const requestCopy = (prompt: string): TranscriptEvent => ({
  type: 'api-request-blob', sessionId: 's', hash: 'h',
  message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'x', content: 'ok' },
    { type: 'text', text: `<system-reminder>\nThe user sent a new message while you were working:\n${prompt}\n</system-reminder>` },
  ] },
}) as unknown as TranscriptEvent;

/** Cap on a terminal-typed turn's mirrored answer in this fixture (the worker's
 *  LOCAL_TURN_ASSISTANT_MAX), small so a test can exceed it. */
const LOCAL_CAP = 200;

function harness(opts: {
  adoptMode?: boolean; folds?: string[]; followUpReply?: boolean; replyDelivery?: 'send' | 'transcript';
  /** Lark turn the host prompt binds to; null leaves it unmarked (a terminal-typed turn). */
  host?: string | null;
  hostDispatchAttempt?: number;
  apiOnly?: boolean;
  chatId?: string;
  replyMarkers?: gateModule.BridgeSendMarker[];
  /** Final outputs go through the worker's final-output handoff. */
  handoff?: boolean;
  /** Whether the daemon confirms each non-progress reply's actual delivery. */
  autoAcknowledge?: boolean;
  /** Extra queued turns (e.g. a second HTTP trigger folded into the host). */
  members?: Array<{ id: string; prompt?: string; attempt?: number }>;
} = {}) {
  const sent: Array<Record<string, unknown>> = [];
  const acknowledgedReplies = new Set<Record<string, unknown>>();
  const offers: Array<{ turnId: string; content: string }> = [];
  let failLinkRefFor: string | undefined;
  const terminals: Array<{ turnId: string; status: string; disposition?: string }> = [];
  const reads: number[] = [];
  let failReplySends = 0;
  let acknowledgeAbsorbedReply: (msg: Record<string, unknown>) => void = () => {};
  const queue = new queueModule.BridgeTurnQueue();
  const path = join(dir, `${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(path, '');
  const scope: Record<string, unknown> = {
    ...transcriptModule, ...gateModule, ...queueModule, ...localFailureModule, ...restoredLabelModule, t,
    bridgeQueue: queue,
    bridgeFingerprintScanLastMs: new Map(),
    bridgeFingerprintLastFullScanMs: new Map(),
    bridgeFingerprintLastAbstain: new Map(),
    journalBridgeTurnClear: () => {},
    rememberTurnLinkRefMode: (turnId: string) => {
      if (turnId === failLinkRefFor) { failLinkRefFor = undefined; throw new Error('journal write failed'); }
    },
    readSendMarkers: () => opts.replyMarkers ?? [],
    lastInitConfig: {
      cliId: 'claude-code', chatId: opts.chatId ?? 'oc_chat', rootMessageId: 'om_root', adoptMode: opts.adoptMode ?? true,
      apiOnly: opts.apiOnly,
      ...(opts.followUpReply ?? true ? { followUpReply: true } : {}),
    },
    log: () => {},
    cliName: () => 'Claude',
    zeroPromptTerminalSync: () => false,
    WORKER_STARTED_AT_MS: Date.now() - 1_000,
    send: (msg: Record<string, unknown>) => {
      if (msg.type === 'absorbed_reply' && failReplySends > 0) { failReplySends--; throw new Error('IPC channel closed'); }
      sent.push(msg);
      if (msg.type === 'absorbed_reply' && !msg.progress && (opts.autoAcknowledge ?? true)) acknowledgeAbsorbedReply(msg);
    },
    emitTurnTerminal: (turnId: string, status: string, _code?: string, _attempt?: number, disposition?: string) => {
      terminals.push({ turnId, status, ...(disposition ? { disposition } : {}) });
    },
    drainTranscript: (file: string, offset: number) => { reads.push(offset); return transcriptModule.drainTranscript(file, offset); },
    foldReadOffsets: new Map(),
    FOLD_READ_OFFSETS_MAX: 32,
    replyDeliveryMode: () => opts.replyDelivery ?? 'transcript',
    sessionId: 'session-under-test',
    bridgeJsonlPath: path,
    bridgeBaselineDone: true,
    bridgeWatcher: null,
    bridgeFallbackTimer: null,
    bridgeKnownSessionIds: new Set(),
    bridgeCliProvenSessionIds: new Set(),
    bridgeSecondaryPaths: new Set(),
    bridgeBlindTurnWatch: { reset: () => {} },
    bridgeRestoreGate: { markGenerationRetired: () => {} },
    clearHerdrAdoptBridgeQuietTimer: () => {},
    settleUnreadClaudeTurnLookOnTeardown: () => {},
    beginNewBridgeTranscriptGeneration: () => {},
    resetThinkingChannel: () => {},
    workerFinalOutputHandoff: opts.handoff
      ? { offer: (out: { turnId: string; content: string }) => { offers.push(out); }, hasTurn: () => false }
      : undefined,
    bridgeTurnJournalFilePath: () => join(dir, 'journal.jsonl'),
    readBridgeTurnJournal: () => [],
    canAdmitFinalOutputHandoff: () => true,
    canHandoffFinalOutput: () => true,
    LOCAL_TURN_USER_MAX: 1_000,
    LOCAL_TURN_ASSISTANT_MAX: LOCAL_CAP,
    universalOutputHandoff: false,
    finalHandoffAdmissionEnabled: opts.handoff === true,
    usageLimitTracker: { noteTurnCompleted: () => {} },
    notifyExplicitRepliesObserved: () => {},
    observeThinkingAttribution: () => {},
    absorbedReplyCollectors: new WeakMap(),
    followUpReplyLive: undefined,
    pendingAbsorbedReplyDeliveries: new Map(),
    PENDING_ABSORBED_REPLY_DELIVERIES_MAX: 32,
    deferredAbsorbedReplyFinals: new Map(),
    ABSORBED_REPLY_DELIVERY_WAIT_MS: 100,
  };
  if (opts.apiOnly) scope.notifyExplicitRepliesObserved = loadWorkerFunction('notifyExplicitRepliesObserved', scope);
  scope.attributableExplicitReplyMarkersForTurnWindow = loadWorkerFunction('attributableExplicitReplyMarkersForTurnWindow', scope);
  scope.followUpReplyEnabled = loadWorkerFunction('followUpReplyEnabled', scope);
  scope.foldReplyEnabled = loadWorkerFunction('foldReplyEnabled', scope);
  const setFollowUpReplyLive = loadWorkerFunction<(enabled: boolean) => void>('setFollowUpReplyLive', scope);
  scope.absorbedReplyDeliveryKey = loadWorkerFunction('absorbedReplyDeliveryKey', scope);
  scope.hostWithPendingAbsorbedReply = loadWorkerFunction('hostWithPendingAbsorbedReply', scope);
  scope.deferredHostForAbsorbedReply = loadWorkerFunction('deferredHostForAbsorbedReply', scope);
  scope.runDeferredAbsorbedReplyFinal = loadWorkerFunction('runDeferredAbsorbedReplyFinal', scope);
  scope.timeOutDeferredAbsorbedReplyFinal = loadWorkerFunction('timeOutDeferredAbsorbedReplyFinal', scope);
  scope.deferAbsorbedReplyFinal = loadWorkerFunction('deferAbsorbedReplyFinal', scope);
  const noteAbsorbedReplyDelivered = loadWorkerFunction<(turnId: string, dispatchAttempt: number | undefined, replyUuid: string) => void>('noteAbsorbedReplyDelivered', scope);
  acknowledgeAbsorbedReply = msg => {
    acknowledgedReplies.add(msg);
    noteAbsorbedReplyDelivered(String(msg.turnId), msg.dispatchAttempt as number | undefined, String(msg.replyUuid));
  };
  scope.truncatePreambleText = loadWorkerFunction('truncatePreambleText', scope);
  scope.formatLocalTurnFields = loadWorkerFunction('formatLocalTurnFields', scope);
  scope.formatHeadlessLocalTurnContent = loadWorkerFunction('formatHeadlessLocalTurnContent', scope);
  scope.sendAbsorbedReply = loadWorkerFunction('sendAbsorbedReply', scope);
  scope.readFoldReply = loadWorkerFunction('readFoldReply', scope);
  const noteFoldReadOffsets = loadWorkerFunction<(events: TranscriptEvent[], file: string, offset: number) => void>('noteFoldReadOffsets', scope);
  scope.observeAbsorbedReplies = loadWorkerFunction('observeAbsorbedReplies', scope);
  const observe = loadWorkerFunction<(ev: TranscriptEvent, turn: queueModule.BridgePendingTurn) => void>('observeBridgeAttribution', scope);
  const emitReadyTurns = loadWorkerFunction<(opts?: { explicitTerminalOnly?: boolean }) => void>('emitReadyTurns', scope);
  scope.emitReadyTurns = emitReadyTurns;
  const stopBridgeWatcher = loadWorkerFunction<() => void>('stopBridgeWatcher', scope);
  /** The polling read pops turns at a screen-idle edge too, without waiting for terminal records. */
  const emitAtIdle = () => emitReadyTurns({});
  const host = opts.host === undefined ? 'om_A' : opts.host;
  if (host) queue.mark(host, queueModule.makeFingerprint(PROMPT_A), clock - 500,
    queueModule.normaliseForFingerprint(PROMPT_A), opts.hostDispatchAttempt);
  for (const [i, prompt] of (opts.folds ?? [PROMPT_B]).entries()) {
    queue.mark(`om_${String.fromCharCode(66 + i)}`, queueModule.makeFingerprint(prompt), clock - 400 + i, queueModule.normaliseForFingerprint(prompt));
  }
  for (const member of opts.members ?? []) {
    const prompt = member.prompt ?? PROMPT_B;
    queue.mark(member.id, queueModule.makeFingerprint(prompt), clock - 400,
      queueModule.normaliseForFingerprint(prompt), member.attempt);
  }
  /** Claude writes these records; the worker's polling read ingests them. */
  const liveOn = (file: string, events: TranscriptEvent[]) => {
    const batchOffset = statSync(file).size;
    appendFileSync(file, events.map(ev => `${JSON.stringify(ev)}\n`).join(''));
    scope.bridgeJsonlPath = file;
    noteFoldReadOffsets(events, file, batchOffset);
    queue.ingest(events, file, observe);
  };
  const live = (events: TranscriptEvent[]) => liveOn(path, events);
  /** Records the live read ingested without the observer (another read path). */
  const unobserved = (events: TranscriptEvent[]) => {
    appendFileSync(path, events.map(ev => `${JSON.stringify(ev)}\n`).join(''));
    queue.ingest(events, path);
  };
  const emit = () => emitReadyTurns({ explicitTerminalOnly: true });
  const replies = () => sent.filter(msg => msg.type === 'absorbed_reply')
    .map(msg => [msg.turnId, msg.answer, msg.source] as const);
  const finals = () => sent.filter(msg => msg.type === 'final_output').map(msg => [msg.turnId, msg.content] as const);
  /** The CLI rewrote the transcript (shorter) without the worker reading it. */
  const rewrite = (events: TranscriptEvent[]) => writeFileSync(path, events.map(ev => `${JSON.stringify(ev)}\n`).join(''));
  /** The daemon pushed a change of the bot's followUpReply (set_follow_up_reply). */
  const setFollowUpReply = (enabled: boolean) => setFollowUpReplyLive(enabled);
  const markBackgroundWake = (replyAnchorTurnId: string) => {
    const hostTurn = queue.peek().find(turn => turn.started && !turn.absorbedIntoTurnId);
    if (!hostTurn) throw new Error('no running host');
    hostTurn.isBackgroundWake = true;
    hostTurn.replyAnchorTurnId = replyAnchorTurnId;
  };
  const failNextReplySend = () => { failReplySends = 1; };
  const acknowledgeReplies = () => {
    for (const msg of sent) {
      if (msg.type === 'absorbed_reply' && !msg.progress && !acknowledgedReplies.has(msg)) acknowledgeAbsorbedReply(msg);
    }
  };
  /** The next emit throws while it handles `turnId` (a journal write failing). */
  const failEmitAt = (turnId: string) => { failLinkRefFor = turnId; };
  const finalKinds = () => sent.filter(msg => msg.type === 'final_output').map(msg => [msg.turnId, msg.kind ?? 'turn'] as const);
  return {
    live, liveOn, unobserved, rewrite, emit, emitAtIdle, stopBridgeWatcher, replies, finals, finalKinds, offers, sent, terminals, reads, path,
    setFollowUpReply, markBackgroundWake, acknowledgeReplies, failNextReplySend, failEmitAt,
  };
}

describe('worker: Claude transcript HTTP terminal without a captured answer', () => {
  const host = 'trg_fixture';
  const managed = { adoptMode: false, folds: [], host, apiOnly: true, chatId: 'http_async_fixture' };
  const finalMarker = (): gateModule.BridgeSendMarker => ({
    turnId: host, sessionId: 'session-under-test', sentAtMs: clock + 40,
    responseKind: 'final', messageId: 'answer-message', attachmentsExpected: 0,
    deliveryKind: 'current_session_send', targetChatId: managed.chatId, targetRootMessageId: 'om_root',
  });

  it('terminalizes a bodyless completed API-only turn without inventing a reply', () => {
    const h = harness(managed);
    h.live([user('start', PROMPT_A), duration('end')]);
    h.emit();
    expect(h.terminals).toEqual([{ turnId: host, status: 'completed', disposition: 'boundary_unobserved' }]);
    expect(h.finals()).toEqual([]);
  });

  it('keeps a confirmed explicit final and a captured answer deliverable', () => {
    const marked = harness({ ...managed, replyMarkers: [finalMarker()] });
    marked.live([user('start', PROMPT_A), duration('end')]);
    marked.emit();
    expect(marked.terminals).toEqual([{ turnId: host, status: 'completed', disposition: 'explicit_final_delivered' }]);
    expect(marked.finals()).toEqual([]);

    const captured = harness(managed);
    captured.live([user('start', PROMPT_A), text('answer', 'captured answer', 'end_turn'), duration('end')]);
    captured.emit();
    expect(captured.terminals).toEqual([{ turnId: host, status: 'completed' }]);
    expect(captured.finals()).toEqual([[host, 'captured answer']]);
  });

  const unconfirmedFinals: Array<[string, Partial<gateModule.BridgeSendMarker>]> = [
    ['a detoured final', { deliveryKind: 'detoured_send', targetChatId: 'oc_elsewhere' }],
    ['an auxiliary card', { replyCardResponseKind: 'auxiliary' }],
    ['no message ID', { messageId: undefined }],
    ['an incomplete attachment delivery', { attachmentsExpected: 1, deliveryReceipt: { status: 'partial', messages: [] } }],
    ['no attachment evidence', { attachmentsExpected: undefined }],
  ];
  it.each(unconfirmedFinals)('requires confirmed own-thread delivery instead of accepting %s', (_name, overrides) => {
    const h = harness({ ...managed, replyMarkers: [{ ...finalMarker(), ...overrides }] });
    h.live([user('start', PROMPT_A), duration('end')]);
    h.emit();
    expect(h.terminals).toEqual([{ turnId: host, status: 'completed', disposition: 'boundary_unobserved' }]);
    expect(h.sent.filter(msg => msg.type === 'explicit_reply_observed')).toEqual([]);
  });

  it('does not republish a previous attempt receipt for the current attempt', () => {
    const h = harness({ ...managed, hostDispatchAttempt: 2, replyMarkers: [{ ...finalMarker(), dispatchAttempt: 1 }] });
    h.live([user('start', PROMPT_A), duration('end')]);
    h.emit();
    expect(h.terminals).toEqual([{ turnId: host, status: 'completed', disposition: 'boundary_unobserved' }]);
    expect(h.sent.filter(msg => msg.type === 'explicit_reply_observed')).toEqual([]);
  });

  it('does not suppress a captured answer matching an incomplete send', () => {
    const answer = 'captured answer';
    const h = harness({ ...managed, replyMarkers: [{
      ...finalMarker(), attachmentsExpected: 1, previewText: answer, contentLength: answer.length,
    }] });
    h.live([user('start', PROMPT_A), text('answer', answer, 'end_turn'), duration('end')]);
    h.emit();
    expect(h.finals()).toEqual([[host, answer]]);
    expect(h.terminals).toEqual([{ turnId: host, status: 'completed' }]);
  });

  it.each([
    { chatId: 'oc_chat', apiOnly: true },
    { chatId: 'http_async_fixture', apiOnly: false },
    { chatId: 'headless_fixture', apiOnly: true },
  ])('preserves existing bodyless reporting for $chatId with apiOnly=$apiOnly', overrides => {
    const h = harness({ ...managed, ...overrides });
    h.live([user('start', PROMPT_A), duration('end')]);
    h.emit();
    expect(h.terminals).toEqual([{ turnId: host, status: 'completed' }]);
  });

  // A second HTTP trigger can be type-ahead folded into the running host turn
  // via an attachment(queued_command) record. Claude answers the merged inputs
  // with ONE shared final; the member has no assistantUuids/final_output of
  // its own. Each HTTP trigger still owns an independent Wait/Async sink, so
  // the host's shared answer must be fanned out to the member and the member
  // must not be labelled boundary_unobserved (review #4444 R1 blocker).
  const foldedHttp = {
    adoptMode: false, folds: [] as string[], host: 'trg_host',
    apiOnly: true, chatId: 'http_async_fixture',
  };
  const foldedTranscript = [
    user('uA', PROMPT_A), tool('t0'), result('r0'),
    fold('qB', PROMPT_B),
    text('a-shared', 'shared answer', 'end_turn'), duration('end'),
  ];
  const terminalByTurn = (h: ReturnType<typeof harness>) =>
    new Map(h.terminals.map(t => [t.turnId, t]));

  it('fans the host shared answer out to a folded HTTP member and settles both bare', () => {
    const h = harness({ ...foldedHttp, members: [{ id: 'trg_B', prompt: PROMPT_B }] });
    h.live(foldedTranscript);
    h.emit();
    expect(h.finals()).toEqual([
      ['trg_host', 'shared answer'],
      ['trg_B', 'shared answer'],
    ]);
    const hostFinal = h.sent.find(msg => msg.type === 'final_output' && msg.turnId === 'trg_host') as { lastUuid: string };
    const memberFanout = h.sent.find(msg => msg.type === 'final_output' && msg.turnId === 'trg_B') as { lastUuid: string };
    // The fanout must carry a member-scoped dedupe token: reusing the host
    // transcript uuid would be collapsed by the daemon's final_output dedupe.
    expect(hostFinal.lastUuid).toBe('a-shared');
    expect(memberFanout.lastUuid).toBe('a-shared#http-fanout:trg_B');
    const terms = terminalByTurn(h);
    expect(terms.get('trg_host')).toEqual({ turnId: 'trg_host', status: 'completed' });
    expect(terms.get('trg_B')).toEqual({ turnId: 'trg_B', status: 'completed' });
    expect(h.sent.filter(msg => msg.type === 'explicit_reply_observed')).toEqual([]);
  });

  it('keeps the fanout content identical for a folded http_wait member', () => {
    const h = harness({
      ...foldedHttp, chatId: 'http_wait_fixture',
      members: [{ id: 'trg_wait_B', prompt: PROMPT_B }],
    });
    h.live(foldedTranscript.map(ev => ev));
    h.emit();
    expect(h.finals()).toContainEqual(['trg_wait_B', 'shared answer']);
    expect(terminalByTurn(h).get('trg_wait_B')).toEqual({ turnId: 'trg_wait_B', status: 'completed' });
  });

  it('lets a folded member inherit the host confirmed explicit-final settlement', () => {
    const hostMarker: gateModule.BridgeSendMarker = {
      ...finalMarker(), turnId: 'trg_host', sentAtMs: clock + 45,
    };
    const h = harness({
      ...foldedHttp, replyMarkers: [hostMarker],
      members: [{ id: 'trg_B', prompt: PROMPT_B }],
    });
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), duration('end')]);
    h.emit();
    const terms = terminalByTurn(h);
    expect(terms.get('trg_host')).toEqual({ turnId: 'trg_host', status: 'completed', disposition: 'explicit_final_delivered' });
    expect(terms.get('trg_B')).toEqual({ turnId: 'trg_B', status: 'completed', disposition: 'explicit_final_delivered' });
    // The marker side-channel carries no transcript content: no fanout final.
    expect(h.finals()).toEqual([]);
  });

  it('fails closed for a folded HTTP group whose host produced no answer', () => {
    const h = harness({ ...foldedHttp, members: [{ id: 'trg_B', prompt: PROMPT_B }] });
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), duration('end')]);
    h.emit();
    const terms = terminalByTurn(h);
    expect(terms.get('trg_host')).toMatchObject({ disposition: 'boundary_unobserved' });
    expect(terms.get('trg_B')).toMatchObject({ disposition: 'boundary_unobserved' });
    expect(h.finals()).toEqual([]);
  });

  // R4 blocker (review 6167523101): when the merged execution ends on the
  // host's bare BOTMUX_NOTHING_TO_SEND sentinel, the host settles
  // completed-empty (nothing_to_send) but the folded member must inherit the
  // same legitimate silence instead of falling through to boundary_unobserved
  // (which would fail its independent Async/Wait sink).
  it('propagates the host bare nothing-to-send silence to a folded HTTP member', () => {
    const h = harness({ ...foldedHttp, members: [{ id: 'trg_B', prompt: PROMPT_B }] });
    h.live([
      user('uA', PROMPT_A), tool('t0'), result('r0'),
      fold('qB', PROMPT_B),
      text('a-silent', gateModule.BRIDGE_NOTHING_TO_SEND_SENTINEL, 'end_turn'),
      duration('end'),
    ]);
    h.emit();
    const terms = terminalByTurn(h);
    expect(terms.get('trg_host')).toEqual({ turnId: 'trg_host', status: 'completed', disposition: 'nothing_to_send' });
    expect(terms.get('trg_B')).toEqual({ turnId: 'trg_B', status: 'completed', disposition: 'nothing_to_send' });
    expect(h.finals()).toEqual([]);
  });

  it('propagates silence to every folded HTTP member with the fold before the sentinel', () => {
    const h = harness({
      ...foldedHttp,
      members: [{ id: 'trg_B', prompt: PROMPT_B }, { id: 'trg_C', prompt: PROMPT_C }],
    });
    h.live([
      user('uA', PROMPT_A), tool('t0'), result('r0'),
      fold('qB', PROMPT_B), fold('qC', PROMPT_C),
      text('a-silent', gateModule.BRIDGE_NOTHING_TO_SEND_SENTINEL, 'end_turn'),
      duration('end'),
    ]);
    h.emit();
    const terms = terminalByTurn(h);
    expect(terms.get('trg_B')).toMatchObject({ disposition: 'nothing_to_send' });
    expect(terms.get('trg_C')).toMatchObject({ disposition: 'nothing_to_send' });
  });
});

describe('worker: replies to folded Lark messages (adopt)', () => {
  it('answers a folded message live, once, and never again when the host turn ends', () => {
    const h = harness();
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', '用的是 gpt-6-astra。')]);
    expect(h.replies()).toEqual([]);
    h.live([tool('t1')]);
    expect(h.replies()).toEqual([['om_B', '用的是 gpt-6-astra。', 'text']]);
    h.live([result('r1'), text('a-final', 'all green', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.replies()).toHaveLength(1);
    expect(h.finals().map(([turnId]) => turnId)).toEqual(['om_A']);
    const reply = h.sent.find(msg => msg.type === 'absorbed_reply')!;
    expect(reply).toMatchObject({ replyUuid: 'aB', turnReply: true });
    expect(h.terminals).toEqual([{ turnId: 'om_A', status: 'completed' }, { turnId: 'om_B', status: 'completed' }]);
  });

  it('reads a live reply from where its fold was read, not the whole transcript', () => {
    const h = harness();
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0')]);
    const foldBatch = statSync(h.path).size;
    h.live([fold('qB', PROMPT_B), text('aB', '用的是 gpt-6-astra。')]);
    h.live([tool('t1')]);
    expect(h.replies()).toEqual([['om_B', '用的是 gpt-6-astra。', 'text']]);
    expect(foldBatch).toBeGreaterThan(0);
    expect(h.reads).toEqual([foldBatch]);
  });

  it('falls back to the whole transcript when its fold is no longer where it was read', () => {
    const h = harness();
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0')]);
    const batch = [fold('qB', PROMPT_B), text('aB', '用的是 gpt-6-astra。')];
    h.live(batch);
    h.rewrite(batch);
    h.live([tool('t1')]);
    expect(h.replies()).toEqual([['om_B', '用的是 gpt-6-astra。', 'text']]);
    expect(h.reads.at(-1)).toBe(0);
  });

  it('marks the reply as the turn\'s final only under transcript delivery', () => {
    const h = harness({ replyDelivery: 'send' });
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', 'answer'), tool('t1')]);
    expect(h.replies()).toEqual([['om_B', 'answer', 'text']]);
    expect(h.sent.find(msg => msg.type === 'absorbed_reply')).not.toHaveProperty('turnReply');
  });

  it('answers with a thinking summary, marked as such', () => {
    const h = harness();
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), thinking('aB', '对，用的是 gpt-6-astra。'), tool('t1')]);
    expect(h.replies()).toEqual([['om_B', '对，用的是 gpt-6-astra。', 'thinking']]);
  });

  it('lets the host turn\'s final carry an answer written at its end, posted once', () => {
    const h = harness();
    h.live([user('uA', PROMPT_A), text('a0', '先跑单测。'), tool('t0'), result('r0'), fold('qB', PROMPT_B),
      text('a-final', 'answer and summary', 'end_turn'), duration('dur')]);
    expect(h.replies()).toEqual([]);
    h.emit();
    expect(h.replies()).toEqual([]);
    expect(h.finals()).toEqual([['om_A', '先跑单测。\n\nanswer and summary']]);
    expect(h.terminals).toEqual([{ turnId: 'om_A', status: 'completed' }, { turnId: 'om_B', status: 'completed' }]);
  });

  it('answers at the end of the host turn with what the host\'s final does not carry', () => {
    const h = harness();
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), thinking('aB', '对，用的是 gpt-6-astra。'), duration('dur')]);
    expect(h.replies()).toEqual([]);
    h.emit();
    expect(h.replies()).toEqual([['om_B', '对，用的是 gpt-6-astra。', 'thinking']]);
    expect(h.finals()).toEqual([]);
  });

  it('keeps a live reply too long to post whole in the host turn\'s final', () => {
    const long = '长'.repeat(transcriptModule.ABSORBED_REPLY_MAX_CHARS + 1);
    const h = harness();
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', long), tool('t1'), result('r1')]);
    h.live([text('a-final', 'done', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.replies()).toEqual([['om_B', long, 'text']]);
    expect(h.finals()).toEqual([['om_A', `${long}\n\ndone`]]);
  });

  it('keeps an unconfirmed live reply in the host final when followUpReply is switched off', () => {
    const h = harness({ autoAcknowledge: false });
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', '收到，开始做。'), tool('t1')]);
    expect(h.replies()).toEqual([['om_B', '收到，开始做。', 'text']]);
    // Without a delivery ACK the daemon may have dropped or failed the reply.
    h.setFollowUpReply(false);
    h.live([result('r1'), text('a-final', 'done', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.finals()).toEqual([['om_A', '收到，开始做。\n\ndone']]);
    expect(h.terminals).toEqual([{ turnId: 'om_A', status: 'completed' }, { turnId: 'om_B', status: 'completed' }]);
  });

  it('does not repeat a confirmed live reply when followUpReply is switched off', () => {
    const h = harness();
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', '收到，开始做。'), tool('t1')]);
    // The daemon's successful POST is already a historical delivery fact.
    h.setFollowUpReply(false);
    h.live([result('r1'), text('a-final', 'done', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.finals()).toEqual([['om_A', 'done']]);
    expect(h.terminals).toEqual([{ turnId: 'om_A', status: 'completed' }, { turnId: 'om_B', status: 'completed' }]);
  });

  it('starts answering folded messages once followUpReply is switched on', () => {
    const h = harness({ followUpReply: false });
    h.setFollowUpReply(true);
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', '收到，开始做。'), tool('t1')]);
    expect(h.replies()).toEqual([['om_B', '收到，开始做。', 'text']]);
  });

  it('keeps a reply whose live send failed in the host turn\'s final, posted once', () => {
    const h = harness();
    h.failNextReplySend();
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', '收到，开始做。'), tool('t1')]);
    expect(h.replies()).toEqual([]);
    h.live([result('r1'), text('a-final', 'done', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.replies()).toEqual([]);
    expect(h.finals()).toEqual([['om_A', '收到，开始做。\n\ndone']]);
  });

  it('does not settle a folded turn apart from its host when its live reply failed to send', () => {
    const h = harness();
    h.failNextReplySend();
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', 'answer'), tool('t1'), result('r1')]);
    h.live([apiError('err'), duration('dur')]);
    h.emit();
    const status = (turnId: string) => h.terminals.find(term => term.turnId === turnId)?.status;
    expect(status('om_A')).not.toBe('completed');
    expect(status('om_B')).toBe(status('om_A'));
  });

  it('lets a terminal-typed host turn\'s mirrored final carry an answer written at its end', () => {
    const h = harness({ host: null });
    h.live([user('uL', 'terminal typed prompt'), tool('t0'), result('r0'), fold('qB', PROMPT_B),
      text('a-final', 'THE_ANSWER', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.replies()).toEqual([]);
    expect(h.finals()).toEqual([[expect.stringMatching(/^local-/), 'THE_ANSWER']]);
    expect(h.finalKinds()).toEqual([[expect.stringMatching(/^local-/), 'local-turn']]);
  });

  it('still answers the folded message when a terminal-typed host\'s mirror is cut before the answer', () => {
    const h = harness({ host: null });
    h.live([user('uL', 'terminal typed prompt'), text('a0', 'x'.repeat(LOCAL_CAP + 50)), tool('t0'), result('r0'),
      fold('qB', PROMPT_B), text('a-final', 'THE_ANSWER', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.finals()[0][1]).not.toContain('THE_ANSWER');
    expect(h.replies()).toEqual([['om_B', 'THE_ANSWER', 'text']]);
  });

  it('does not route an adopt background wake final through another topic\'s anchor', () => {
    const h = harness({ host: null });
    h.live([user('uL', 'terminal typed prompt'), tool('t0')]);
    h.markBackgroundWake('om_other_topic');
    h.live([result('r0'), fold('qB', PROMPT_B), text('a-final', 'THE_ANSWER', 'end_turn'), duration('dur')]);
    h.emit();
    const final = h.sent.find(msg => msg.type === 'final_output');
    expect(final).toMatchObject({ kind: 'local-turn' });
    expect(final).not.toHaveProperty('replyTurnId');
    expect(final?.content).toContain('THE_ANSWER');
    expect(h.replies()).toEqual([]);
  });

  it('lets a headless continuation host\'s final carry an answer written at its end', () => {
    const h = harness();
    h.live([user('uA', PROMPT_A), text('a0', 'step one'), tool('t0')]);
    h.emitAtIdle();
    h.live([result('r0'), text('a1', 'step two'), tool('t1'), result('r1'),
      fold('qB', PROMPT_B), text('a-final', 'THE_ANSWER', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.finalKinds().map(([, kind]) => kind)).toEqual(['turn', 'local-turn-headless']);
    expect(h.finals()[1][1]).toContain('THE_ANSWER');
    expect(h.replies()).toEqual([]);
  });

  it('still answers the folded message when the host is a headless continuation cut before the answer', () => {
    const h = harness();
    h.live([user('uA', PROMPT_A), text('a0', 'step one'), tool('t0')]);
    h.emitAtIdle();
    h.live([result('r0'), text('a1', 'x'.repeat(LOCAL_CAP + 50)), tool('t1'), result('r1'),
      fold('qB', PROMPT_B), text('a-final', 'THE_ANSWER', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.finalKinds().map(([, kind]) => kind)).toEqual(['turn', 'local-turn-headless']);
    expect(h.finals().some(([, content]) => content.includes('THE_ANSWER'))).toBe(false);
    expect(h.replies()).toEqual([['om_B', 'THE_ANSWER', 'text']]);
  });

  it('lets a handed-off host final carry an answer written at its end', () => {
    const h = harness({ handoff: true });
    h.live([user('uA', PROMPT_A), text('a0', 'pre'), tool('t0'), result('r0'), fold('qB', PROMPT_B),
      text('a-final', 'THE_ANSWER', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.offers.map(out => [out.turnId, out.content])).toEqual([['om_A', 'pre\n\nTHE_ANSWER']]);
    expect(h.replies()).toEqual([]);
  });

  it('answers the folded message itself when the host\'s final does not go to the chat (an HTTP trigger)', () => {
    const h = harness({ host: 'trg_A' });
    h.live([user('uA', PROMPT_A), text('a0', 'pre'), tool('t0'), result('r0'), fold('qB', PROMPT_B),
      text('a-final', 'THE_ANSWER', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.finals()).toEqual([['trg_A', 'pre\n\nTHE_ANSWER']]);
    expect(h.replies()).toEqual([['om_B', 'THE_ANSWER', 'text']]);
  });

  it('posts an answer its host\'s final carried only once when the emit is retried after a throw', () => {
    const h = harness();
    h.live([user('uA', PROMPT_A), text('a0', 'pre'), tool('t0'), result('r0'), fold('qB', PROMPT_B),
      text('a-final', 'THE_ANSWER', 'end_turn'), duration('dur')]);
    h.failEmitAt('om_B');
    expect(() => h.emit()).toThrow('journal write failed');
    h.emit();
    expect(h.finals()).toEqual([['om_A', 'pre\n\nTHE_ANSWER']]);
    expect(h.replies()).toEqual([]);
  });

  it('leaves a reply it sent live out of the host turn\'s final', () => {
    const h = harness();
    h.live([user('uA', PROMPT_A), text('a0', '先跑单测。'), tool('t0'), result('r0'),
      fold('qB', PROMPT_B), text('aB', '收到，开始做。'), tool('t1'), result('r1')]);
    h.live([text('a-final', 'all green', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.replies()).toEqual([['om_B', '收到，开始做。', 'text']]);
    expect(h.finals()).toEqual([['om_A', '先跑单测。\n\nall green']]);
  });

  it('keeps a live reply in the host final when delivery confirmation never arrives', () => {
    // No absorbed_reply_delivered: this is the daemon retry-exhaustion shape.
    // After a bounded wait the normal host final must retain the missing answer.
    vi.useFakeTimers();
    try {
      const h = harness({ autoAcknowledge: false });
      h.live([user('uA', PROMPT_A), tool('t0'), result('r0'),
        fold('qB', PROMPT_B), text('aB', '收到，开始做。'), tool('t1'), result('r1')]);
      h.live([text('a-final', 'done', 'end_turn'), duration('dur')]);
      h.emit();
      expect(h.finals()).toEqual([]);
      expect(h.terminals).toEqual([]);
      vi.advanceTimersByTime(100);
      expect(h.replies()).toEqual([['om_B', '收到，开始做。', 'text']]);
      expect(h.finals()).toEqual([['om_A', '收到，开始做。\n\ndone']]);
      expect(h.terminals).toEqual([{ turnId: 'om_A', status: 'completed' }, { turnId: 'om_B', status: 'completed' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('defers a same-batch host final until delivery is confirmed, then excludes the reply', () => {
    const h = harness({ autoAcknowledge: false });
    h.live([user('uA', PROMPT_A), text('a0', '先跑单测。'), tool('t0'), result('r0'),
      fold('qB', PROMPT_B), text('aB', '收到，开始做。'), tool('t1'), result('r1')]);
    h.live([text('a-final', 'all green', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.finals()).toEqual([]);
    expect(h.terminals).toEqual([]);
    h.acknowledgeReplies();
    expect(h.finals()).toEqual([['om_A', '先跑单测。\n\nall green']]);
    expect(h.terminals).toEqual([{ turnId: 'om_A', status: 'completed' }, { turnId: 'om_B', status: 'completed' }]);
  });

  it('settles a deferred host final before bridge watcher teardown clears the queue', () => {
    const h = harness({ autoAcknowledge: false });
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'),
      fold('qB', PROMPT_B), text('aB', '收到，开始做。'), tool('t1'), result('r1')]);
    h.live([text('a-final', 'done', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.finals()).toEqual([]);
    h.stopBridgeWatcher();
    expect(h.finals()).toEqual([['om_A', '收到，开始做。\n\ndone']]);
    expect(h.terminals).toEqual([{ turnId: 'om_A', status: 'completed' }, { turnId: 'om_B', status: 'completed' }]);
    // A receipt arriving after teardown cannot retract the conservative final.
    h.acknowledgeReplies();
    expect(h.finals()).toHaveLength(1);
  });

  it('releases a duration-held host during teardown without starting a new ACK wait', () => {
    const h = harness({ autoAcknowledge: false });
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'),
      fold('qB', PROMPT_B), text('aB', '收到，开始做。'), tool('t1'), result('r1')]);
    // stop_reason without turn_duration: the ordinary drain still holds the host,
    // so no deferred host exists before stopBridgeWatcher's release-held pass.
    h.live([text('a-final', 'done', 'end_turn')]);
    h.emit();
    expect(h.finals()).toEqual([]);
    h.stopBridgeWatcher();
    expect(h.finals()).toEqual([['om_A', '收到，开始做。\n\ndone']]);
    expect(h.terminals).toEqual([{ turnId: 'om_A', status: 'completed' }, { turnId: 'om_B', status: 'completed' }]);
    h.acknowledgeReplies();
    expect(h.finals()).toHaveLength(1);
  });

  it('resets a stale live switch on the real accepted-init path', async () => {
    const run = async (liveBeforeInit: boolean, configured: boolean) => {
      const scope: Record<string, unknown> = {
        lastInitConfig: undefined,
        followUpReplyLive: liveBeforeInit,
        pendingAbsorbedReplyDeliveries: new Map([['stale', { turn: {}, uuids: ['old'] }]]),
        deferredAbsorbedReplyFinals: new Map(),
        WORKFLOW_NODE_SESSION_ENV: 'BOTMUX_ABSORBED_INIT_TEST_UNUSED',
        initializeWorkerSessionContract: () => {},
        configureTraexAutoModel: () => {},
        isCodexAppCliId: () => false,
        isCodexFamilyCliId: () => false,
        applyCodexInstanceEnv: () => {},
        // Stop immediately after the init baseline; no CLI process is needed.
        seedInitTurnTerminals: () => { throw new Error('stop-after-init-baseline'); },
        log: () => {},
      };
      scope.resetFollowUpReplyStateForInit = loadWorkerFunction('resetFollowUpReplyStateForInit', scope);
      scope.followUpReplyEnabled = loadWorkerFunction('followUpReplyEnabled', scope);
      scope.foldReplyEnabled = loadWorkerFunction('foldReplyEnabled', scope);
      const handle = loadWorkerFunction<(msg: unknown) => Promise<void>>('handleContractDaemonMessage', scope);
      await expect(handle({
        type: 'init', adoptMode: true, prompt: '', cliId: 'claude-code',
        followUpReply: configured || undefined,
      })).rejects.toThrow('stop-after-init-baseline');
      expect((scope.pendingAbsorbedReplyDeliveries as Map<string, unknown>).size).toBe(0);
      return (scope.foldReplyEnabled as () => boolean)();
    };
    expect(await run(true, false)).toBe(false);
    expect(await run(false, true)).toBe(true);
  });

  it('posts a folded answer from a rotated jsonl that its host final cannot carry', () => {
    const h = harness();
    const rotated = join(dir, `${Math.random().toString(36).slice(2)}-rotated.jsonl`);
    writeFileSync(rotated, '');
    h.live([user('uA', PROMPT_A), text('a0', 'old file only'), tool('t0')]);
    // The host stays bound to the first file; the fold and its answer are read
    // after the sessionId rotation and therefore belong to the second file.
    h.liveOn(rotated, [result('r0'), fold('qB', PROMPT_B), text('a-final', 'THE_ANSWER', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.finals()).toEqual([['om_A', 'old file only']]);
    expect(h.replies()).toEqual([['om_B', 'THE_ANSWER', 'text']]);
  });

  it('posts no second copy of a live reply when an idle edge cuts the host while it still works', () => {
    // The live reply is all the host has said when the screen looks idle mid-turn.
    const h = harness();
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', '收到，开始做。'), tool('t1')]);
    expect(h.replies()).toEqual([['om_B', '收到，开始做。', 'text']]);
    h.live([result('r1'), tool('t2')]);
    h.emitAtIdle();
    expect(h.replies()).toHaveLength(1);
    expect(h.finals()).toEqual([]);
    // Its output went out as the reply: not a turn cut off without output.
    expect(h.terminals).toEqual([{ turnId: 'om_A', status: 'completed' }, { turnId: 'om_B', status: 'completed' }]);
  });

  it('reads the reply from the transcript even when another read path ingested the fold', () => {
    const h = harness();
    h.unobserved([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', '用的是 gpt-6-astra。')]);
    h.live([tool('t1'), result('r1'), text('a2', 'Now running the integration suite.'), tool('t2')]);
    expect(h.replies()).toEqual([['om_B', '用的是 gpt-6-astra。', 'text']]);
    expect(h.reads).toEqual([0]);
  });

  it('does not mark a folded turn it answered as ending without output when the host is cut at an idle edge', () => {
    const h = harness();
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', 'answer')]);
    h.emitAtIdle();
    // Not yet answered live: the host's final carries the answer, once.
    expect(h.replies()).toEqual([]);
    expect(h.finals()).toEqual([['om_A', 'answer']]);
    expect(h.terminals).toEqual([{ turnId: 'om_A', status: 'completed' }, { turnId: 'om_B', status: 'completed' }]);
  });

  it('reads past the request copy Claude Code writes before the answer, live and at the turn end', () => {
    const h = harness();
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), requestCopy(PROMPT_B), text('aB', '用的是 gpt-6-astra。')]);
    h.live([tool('t1')]);
    expect(h.replies()).toEqual([['om_B', '用的是 gpt-6-astra。', 'text']]);
    const atEnd = harness();
    atEnd.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), requestCopy(PROMPT_B),
      thinking('aB', 'answer'), duration('dur')]);
    atEnd.emit();
    expect(atEnd.replies()).toEqual([['om_B', 'answer', 'thinking']]);
  });

  it('gives a later folded message its own answer and the earlier silent one none', () => {
    const h = harness({ folds: [PROMPT_B, PROMPT_C] });
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), thinking('aB', ''), tool('t1'), result('r1')]);
    h.live([fold('qC', PROMPT_C), text('aC', 'CI 全绿。'), tool('t2'), result('r2')]);
    h.live([text('a-final', 'done', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.replies()).toEqual([['om_C', 'CI 全绿。', 'text']]);
    expect(h.finals()).toEqual([['om_A', 'done']]);
  });

  it('suppresses ambiguous answers after consecutive folds without assistant activity, live and at turn end', () => {
    const live = harness({ folds: [PROMPT_B, PROMPT_C] });
    live.live([user('uA', PROMPT_A), tool('t0'), result('r0'),
      fold('qB', PROMPT_B), fold('qC', PROMPT_C), text('aC', '用的是 gpt-x。'), tool('t1'), result('r1')]);
    expect(live.replies()).toEqual([]);
    live.live([text('a-final', 'done', 'end_turn'), duration('dur')]);
    live.emit();
    expect(live.replies()).toEqual([]);
    // Unposted as a reply, it stays in the host's final.
    expect(live.finals()).toEqual([['om_A', '用的是 gpt-x。\n\ndone']]);

    const atEnd = harness({ folds: [PROMPT_B, PROMPT_C] });
    atEnd.live([user('uA', PROMPT_A), tool('t0'), result('r0'),
      fold('qB', PROMPT_B), fold('qC', PROMPT_C), text('a-final', '用的是 gpt-x。', 'end_turn'), duration('dur')]);
    atEnd.emit();
    expect(atEnd.replies()).toEqual([]);
    expect(atEnd.finals()).toEqual([['om_A', '用的是 gpt-x。']]);
  });

  it('does not fail a folded turn it answered when the host turn then fails', () => {
    const h = harness();
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', 'answer'), tool('t1'), result('r1')]);
    h.live([apiError('err'), duration('dur')]);
    h.emit();
    const status = (turnId: string) => h.terminals.find(term => term.turnId === turnId)?.status;
    expect(status('om_A')).not.toBe('completed');
    expect(status('om_B')).toBe('completed');
  });

  it('gives an unconfirmed folded reply its own final when the host fails', () => {
    vi.useFakeTimers();
    try {
      const h = harness({ autoAcknowledge: false });
      h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', 'answer'), tool('t1'), result('r1')]);
      h.live([apiError('err'), duration('dur')]);
      h.emit();
      expect(h.finals()).toEqual([]);
      expect(h.terminals).toEqual([]);
      vi.advanceTimersByTime(100);
      expect(h.finals()).toEqual([['om_B', 'answer']]);
      const status = (turnId: string) => h.terminals.find(term => term.turnId === turnId)?.status;
      expect(status('om_A')).not.toBe('completed');
      expect(status('om_B')).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles a folded message exactly as before while followUpReply is off', () => {
    const answered = harness({ followUpReply: false });
    answered.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', 'answer'), tool('t1'), result('r1')]);
    answered.live([text('a-final', 'done', 'end_turn'), duration('dur')]);
    answered.emit();
    expect(answered.replies()).toEqual([]);
    expect(answered.finals()).toEqual([['om_A', 'answer\n\ndone']]);
    // An answered fold no longer settles apart from its host: it takes the host's failure.
    const failing = harness({ followUpReply: false });
    failing.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', 'answer'), tool('t1'), result('r1')]);
    failing.live([apiError('err'), duration('dur')]);
    failing.emit();
    const status = (turnId: string) => failing.terminals.find(term => term.turnId === turnId)?.status;
    expect(status('om_B')).toBe(status('om_A'));
    expect(status('om_A')).not.toBe('completed');
  });

  it('keeps /config and the worker on the same live followUpReply value', async () => {
    const h = harness();
    const configDir = mkdtempSync(join(tmpdir(), 'bmx-absorbed-config-sync-'));
    const configPath = join(configDir, 'bots.json');
    const appId = 'worker-absorbed-config-sync';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const workerPool = await import('../src/core/worker-pool.js');
    const change = await import('../src/services/follow-up-reply-change.js');
    const unregister = change.registerFollowUpReplyChangeHandler((larkAppId, enabled) => {
      change.broadcastFollowUpReplyToWorkers(workerPool.getActiveSessionsRegistry()?.values() ?? [], larkAppId, enabled);
    });
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'claude-code', followUpReply: true }]));
      const registry = await import('../src/bot-registry.js');
      registry.loadBotConfigs().forEach(c => registry.registerBot(c));
      const pushes: Array<{ type: string; enabled: boolean }> = [];
      workerPool.setActiveSessionsRegistry(new Map([['config-sync', {
        larkAppId: appId,
        worker: { killed: false, send: (msg: { type: string; enabled: boolean }) => {
          pushes.push(msg);
          if (msg.type === 'set_follow_up_reply') h.setFollowUpReply(msg.enabled);
          return true;
        } },
      }]]));
      const configStore = await import('../src/services/bot-config-store.js');
      const applied = await configStore.applyConfigField(appId, configStore.findConfigField('followUpReply')!, false);
      expect(applied.ok).toBe(true);
      expect(pushes).toEqual([{ type: 'set_follow_up_reply', enabled: false }]);

      // The write precedes the model's answer, so this is not a toggle race.
      h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', '收到，开始做。'), tool('t1'), result('r1')]);
      h.live([text('a-final', 'done', 'end_turn'), duration('dur')]);
      h.emit();
      expect(h.replies()).toEqual([]);
      expect(h.finals()).toEqual([['om_A', '收到，开始做。\n\ndone']]);
    } finally {
      unregister();
      workerPool.setActiveSessionsRegistry(undefined);
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it('leaves a session that is not adopted alone', () => {
    const h = harness({ adoptMode: false });
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B), text('aB', 'answer'), tool('t1'), result('r1')]);
    h.live([text('a-final', 'done', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.replies()).toEqual([]);
  });
});

describe('worker: replies to Lark messages folded into a private terminal-typed turn (not adopted)', () => {
  const localTurn = (afterFold: TranscriptEvent[]) => [
    user('uL', 'terminal typed prompt'), text('a0', 'LOCAL_NOTES'), tool('t0'), result('r0'),
    fold('qB', PROMPT_B), ...afterFold, duration('dur'),
  ];

  it('answers the folded message with the model\'s first text after the fold and keeps the rest of the terminal turn private', () => {
    const h = harness({ adoptMode: false, host: null });
    h.live(localTurn([text('aB', 'THE_ANSWER'), tool('t1'), result('r1'), text('a-final', 'LOCAL_WRAP_UP', 'end_turn')]));
    h.emit();
    expect(h.finals()).toEqual([['om_B', 'THE_ANSWER']]);
    expect(h.replies()).toEqual([]);
    expect(h.terminals.filter(term => term.turnId === 'om_B').map(term => term.status)).toEqual(['completed']);
  });

  it('answers it with followUpReply switched off: it is the message\'s only reply', () => {
    const h = harness({ adoptMode: false, host: null, followUpReply: false });
    h.live(localTurn([text('aB', 'THE_ANSWER', 'end_turn')]));
    h.emit();
    expect(h.finals()).toEqual([['om_B', 'THE_ANSWER']]);
  });

  it('does not post a reply the model gave only in a thinking summary', () => {
    const h = harness({ adoptMode: false, host: null });
    h.live(localTurn([thinking('thB', 'PLAN_ONLY'), tool('t1'), result('r1'), text('a-final', 'LOCAL_WRAP_UP', 'end_turn')]));
    h.emit();
    expect(h.finals()).toEqual([]);
  });

  it('leaves a message folded into a Lark message turn to that turn\'s final', () => {
    const h = harness({ adoptMode: false });
    h.live([user('uA', PROMPT_A), tool('t0'), result('r0'), fold('qB', PROMPT_B),
      text('aB', 'ANSWER_TO_BOTH', 'end_turn'), duration('dur')]);
    h.emit();
    expect(h.finals()).toEqual([['om_A', 'ANSWER_TO_BOTH']]);
  });

  it('posts nothing when the model went back to the terminal task before saying anything', () => {
    const h = harness({ adoptMode: false, host: null });
    h.live(localTurn([tool('t1'), result('r1'), text('a-final', 'LOCAL_WRAP_UP', 'end_turn')]));
    h.emit();
    expect(h.finals()).toEqual([]);
  });

  it('posts nothing when only an empty thinking block came before the tool call', () => {
    const h = harness({ adoptMode: false, host: null });
    h.live(localTurn([thinking('thB', ''), tool('t1'), result('r1'), text('a-final', 'LOCAL_WRAP_UP', 'end_turn')]));
    h.emit();
    expect(h.finals()).toEqual([]);
  });

  it.each(['server_tool_use', 'mcp_tool_use'])('posts nothing when the model first called a %s tool', type => {
    const h = harness({ adoptMode: false, host: null });
    const search = { id: 'msg_search', stop_reason: 'pause_turn' };
    h.live(localTurn([assistant('sB', { type, id: 'srv_1', name: 'web_search', input: { query: 'q' } }, search),
      assistant('sR', { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [] }, search),
      assistant('a-final', { type: 'text', text: 'LOCAL_WRAP_UP' }, { id: 'msg_wrap_up', stop_reason: 'end_turn' })]));
    h.emit();
    expect(h.finals()).toEqual([]);
  });

  it('ends the answer at a server tool call inside the same response', () => {
    const h = harness({ adoptMode: false, host: null });
    const same = { id: 'msg_answer', stop_reason: 'end_turn' };
    h.live(localTurn([assistant('aB', { type: 'text', text: 'THE_ANSWER' }, same),
      assistant('sB', { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'q' } }, same),
      assistant('sR', { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [] }, same),
      assistant('a-more', { type: 'text', text: 'LOCAL_FINDINGS' }, same)]));
    h.emit();
    expect(h.finals()).toEqual([['om_B', 'THE_ANSWER']]);
  });

  it('answers through a redacted thinking block before the text', () => {
    const h = harness({ adoptMode: false, host: null });
    h.live(localTurn([assistant('rB', { type: 'redacted_thinking', data: 'opaque' }), text('aB', 'THE_ANSWER', 'end_turn')]));
    h.emit();
    expect(h.finals()).toEqual([['om_B', 'THE_ANSWER']]);
  });

  it('stops the answer at the end of the first response: a Stop-hook continuation stays private', () => {
    const h = harness({ adoptMode: false, host: null });
    const stopHookSummary = { type: 'system', subtype: 'stop_hook_summary', uuid: 'shs', timestamp: at() } as TranscriptEvent;
    const stopHookFeedback = { ...user('shf', 'Stop hook feedback:\ncheck failed, keep going'), isMeta: true } as TranscriptEvent;
    h.live(localTurn([text('aB', 'THE_ANSWER', 'end_turn'), stopHookSummary, stopHookFeedback,
      text('a-cont', 'SECRET_CONTINUATION', 'end_turn')]));
    h.emit();
    expect(h.finals()).toEqual([['om_B', 'THE_ANSWER']]);
  });

  it('keeps every block of that first response, written as separate records', () => {
    const h = harness({ adoptMode: false, host: null });
    const same = { id: 'msg_answer', stop_reason: 'end_turn' };
    h.live(localTurn([assistant('thB', { type: 'thinking', thinking: 'PLAN', signature: 'sig' }, same),
      assistant('aB', { type: 'text', text: 'THE_ANSWER' }, same)]));
    h.emit();
    expect(h.finals()).toEqual([['om_B', 'THE_ANSWER']]);
  });

  it.each(['local-uL', 'om_B'])('does not repeat an answer sent with botmux send after the fold (credited to %s)', creditedTurnId => {
    const h = harness({ adoptMode: false, host: null, replyDelivery: 'send', replyMarkers: [{
      turnId: creditedTurnId, sessionId: 'session-under-test', sentAtMs: clock + 1_000,
      responseKind: 'final', messageId: 'sent-answer', attachmentsExpected: 0,
      deliveryKind: 'current_session_send', targetChatId: 'oc_chat', targetRootMessageId: 'om_root',
    }] });
    h.live(localTurn([text('aB', 'THE_ANSWER'), tool('t1'), result('r1'), text('a-final', 'LOCAL_WRAP_UP', 'end_turn')]));
    h.emit();
    expect(h.finals()).toEqual([]);
  });
});

describe('worker: Codex mid-turn replies', () => {
  const steered = (overrides: Partial<CodexPendingTurn> = {}): CodexPendingTurn =>
    ({ turnId: 'om_followup', started: true, steeredMidTurn: true, transcriptStartTimeMs: 0, ...overrides }) as CodexPendingTurn;
  const ordinary = (overrides: Partial<CodexPendingTurn> = {}): CodexPendingTurn =>
    ({ turnId: 'om_task', started: true, ...overrides }) as CodexPendingTurn;
  const message = (uuid: string, value: string): CodexBridgeEvent =>
    ({ uuid, timestampMs: 0, kind: 'cot', text: '', cotEntries: [], assistantMessage: value });
  const toolCall = (uuid: string): CodexBridgeEvent =>
    ({ uuid, timestampMs: 0, kind: 'cot', text: '', cotEntries: [{ kind: 'tool_call', id: uuid, name: 'js', args: '' }] });

  function observer(initConfig: Record<string, unknown>, replyDelivery: 'send' | 'transcript' = 'transcript', workerStartedAtMs = 0) {
    const sent: Array<Record<string, unknown>> = [];
    const scope: Record<string, unknown> = {
      lastInitConfig: { cliId: 'codex', followUpReply: true, ...initConfig },
      replyDeliveryMode: () => replyDelivery,
      send: (msg: Record<string, unknown>) => { sent.push(msg); },
      log: () => {},
      CodexMidTurnReplyCollector,
      codexMidTurnReplyCollectors: new WeakMap(),
      WORKER_STARTED_AT_MS: workerStartedAtMs,
    };
    scope.followUpReplyEnabled = loadWorkerFunction('followUpReplyEnabled', scope);
    scope.structuredBridgeIs = loadWorkerFunction('structuredBridgeIs', scope);
    const observe = loadWorkerFunction<(ev: CodexBridgeEvent, turn: CodexPendingTurn) => void>('observeCodexMidTurnReply', scope);
    const say = (turn: CodexPendingTurn, uuid: string, text: string, saidAtMs = 0) => {
      observe({ ...message(uuid, text), timestampMs: saidAtMs }, turn);
      observe(toolCall(`${uuid}-tool`), turn);
      return sent;
    };
    return { answer: (turn = steered()) => say(turn, 'm1', '可以关闭下载窗口。'), say, observe, sent };
  }

  it('only forwards live public TraeX commentary for the bound IM turn as display information', () => {
    const ev: CodexBridgeEvent = { uuid: 'm1', timestampMs: 5, kind: 'cot', text: '', sourceTurnId: 'live', publicCommentary: '核对 CI' };
    const turn = ordinary({ sourceTurnId: 'live', dispatchAttempt: 2 });
    const o = observer({ cliId: 'traex' }, 'send', 4);
    o.observe({ ...ev, timestampMs: 3 }, turn);
    o.observe({ ...ev, sourceTurnId: 'old' }, turn);
    o.observe(ev, ordinary());
    o.observe(ev, { ...turn, isLocal: true });
    o.observe(ev, turn);
    expect(o.sent).toEqual([{ type: 'codex_commentary', text: '核对 CI', turnId: 'om_task', dispatchAttempt: 2 }]);
    const adopted = observer({ cliId: 'traex', adoptMode: true });
    adopted.observe(ev, turn);
    expect(adopted.sent).toEqual([]);
  });

  it('answers the steered message once the model goes back to work, then posts what it says next as progress', () => {
    const o = observer({});
    const turn = steered();
    o.say(turn, 'm1', '可以关闭下载窗口。');
    expect(o.say(turn, 'm2', '继续跑剩下的用例。')).toEqual([
      { type: 'absorbed_reply', turnId: 'om_followup', answer: '可以关闭下载窗口。', replyUuid: 'm1', source: 'text' },
      { type: 'absorbed_reply', turnId: 'om_followup', answer: '继续跑剩下的用例。', replyUuid: 'm2', source: 'text', progress: true },
    ]);
    expect(observer({ adoptMode: true }, 'send').answer()).toHaveLength(1);
  });

  it('posts an ordinary turn\'s mid-work messages as progress', () => {
    const o = observer({ adoptMode: true });
    const turn = ordinary({ dispatchAttempt: 2 });
    o.say(turn, 'm1', '我先确认终端里实际使用的 Codex CLI 版本。');
    expect(o.say(turn, 'm2', '正在安装 0.171.0。')).toEqual([
      { type: 'absorbed_reply', turnId: 'om_task', dispatchAttempt: 2, answer: '我先确认终端里实际使用的 Codex CLI 版本。', replyUuid: 'm1', source: 'text', progress: true },
      { type: 'absorbed_reply', turnId: 'om_task', dispatchAttempt: 2, answer: '正在安装 0.171.0。', replyUuid: 'm2', source: 'text', progress: true },
    ]);
  });

  it('does not re-post what was said before this worker started, and calls a steer taken before it progress', () => {
    const o = observer({ adoptMode: true }, 'transcript', 1_000);
    const turn = ordinary();
    expect(o.say(turn, 'm1', 'replayed from the previous worker', 999)).toEqual([]);
    expect(o.say(turn, 'm2', 'said now', 1_000)).toMatchObject([{ answer: 'said now', progress: true }]);
    const earlier = observer({ adoptMode: true }, 'transcript', 1_000);
    expect(earlier.say(steered({ transcriptStartTimeMs: 500 }), 'm1', 'after the restart', 1_500))
      .toMatchObject([{ answer: 'after the restart', progress: true }]);
    const live = observer({ adoptMode: true }, 'transcript', 1_000);
    expect(live.say(steered({ transcriptStartTimeMs: 1_200 }), 'm1', 'the answer', 1_500)[0]).not.toHaveProperty('progress');
  });

  it('stays quiet when off, for other CLIs, local turns, and botmux-send delivery outside adopt', () => {
    expect(observer({ followUpReply: undefined }).answer()).toEqual([]);
    expect(observer({ followUpReply: undefined }).answer(ordinary())).toEqual([]);
    expect(observer({ cliId: 'traex' }).answer()).toEqual([]);
    expect(observer({}).answer(steered({ isLocal: true }))).toEqual([]);
    expect(observer({}).answer(ordinary({ isLocal: true }))).toEqual([]);
    expect(observer({}, 'send').answer()).toEqual([]);
    expect(observer({}, 'send').answer(ordinary())).toEqual([]);
  });
});

it('independent #4444: retry of the exact previously folded member keeps the delivered host answer', () => {
  const host = 'trg_retry_host';
  const member = 'trg_retry_member';
  const h = harness({ adoptMode: false, apiOnly: true, chatId: 'http_async_fixture', host, folds: [], members: [{ id: member }] });
  h.live([
    user('fold-host', PROMPT_A), tool('fold-tool'), result('fold-result'),
    fold('fold-input', PROMPT_B), text('fold-answer', 'shared answer', 'end_turn'), duration('fold-end'),
  ]);
  h.failEmitAt(member);
  expect(() => h.emit()).toThrow('journal write failed');
  expect(h.finals()).toEqual([[host, 'shared answer']]);
  h.emit();
  expect(h.finals()).toEqual([[host, 'shared answer'], [member, 'shared answer']]);
  expect(h.terminals).toContainEqual({ turnId: member, status: 'completed' });
});

it('independent #4444: final marker written before the fold does not settle a later member', () => {
  const host = 'trg_marker_host';
  const member = 'trg_marker_member';
  const managed = { adoptMode: false, apiOnly: true, chatId: 'http_async_fixture', host, folds: [], members: [{ id: member }] };
  const hostInput = user('marker-host', PROMPT_A);
  const beforeFoldMs = clock + 3;
  const h = harness({ ...managed, replyMarkers: [{
    turnId: host, sessionId: 'session-under-test', sentAtMs: beforeFoldMs,
    responseKind: 'final', messageId: 'answer-message', attachmentsExpected: 0,
    deliveryKind: 'current_session_send', targetChatId: managed.chatId, targetRootMessageId: 'om_root',
  }] });
  h.live([hostInput, tool('marker-tool'), result('marker-result'), fold('marker-fold', PROMPT_B), duration('marker-end')]);
  h.emit();
  expect(h.terminals).toContainEqual({ turnId: host, status: 'completed', disposition: 'explicit_final_delivered' });
  expect(h.terminals).toContainEqual({ turnId: member, status: 'completed', disposition: 'boundary_unobserved' });
});
