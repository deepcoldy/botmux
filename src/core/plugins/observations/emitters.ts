import { createHash, randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import type {
  PluginObservationActorRef,
  PluginObservationEvent,
  PluginObservationState,
} from '../../cognition/types.js';
import type { ScheduledTask } from '../../../types.js';
import { scrubSecrets } from '../../../services/insight/scrub.js';
import { scrubTraceArtifactText } from '../../../services/oncall-trace-scrub.js';
import type { TriggerRequest, TriggerResponse } from '../../../services/trigger-types.js';
import type {
  NormalizedVcMeetingItem,
  VcMeetingActor,
  VcTranscriptStateEntry,
} from '../../../vc-agent/types.js';
import {
  containsSensitiveCallbackSecret,
  sanitizeObservationMeta,
  sanitizeObservationTextPreview,
} from './protocol.js';

function isoFromEpochMs(raw: unknown, fallbackNowMs: number): string {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return new Date(raw).toISOString();
  }
  if (typeof raw === 'string' && /^\d{10,16}$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      // Lark create_time is milliseconds (13 digits); support seconds (10 digits) defensively.
      const ms = parsed < 1_000_000_000_000 ? parsed * 1000 : parsed;
      return new Date(ms).toISOString();
    }
  }
  return new Date(fallbackNowMs).toISOString();
}

function buildActorRefFromLarkSender(sender: unknown): PluginObservationActorRef | undefined {
  if (!sender || typeof sender !== 'object' || Array.isArray(sender)) return undefined;
  const rec = sender as {
    sender_id?: { open_id?: unknown; union_id?: unknown };
    sender_type?: unknown;
  };
  const openId = typeof rec.sender_id?.open_id === 'string' && rec.sender_id.open_id.trim()
    ? rec.sender_id.open_id.trim()
    : undefined;
  const unionId = typeof rec.sender_id?.union_id === 'string' && rec.sender_id.union_id.trim()
    ? rec.sender_id.union_id.trim()
    : undefined;
  const isBot = rec.sender_type === 'app' ? true : rec.sender_type === 'user' ? false : undefined;
  if (!openId && !unionId && isBot === undefined) return undefined;
  return {
    ...(openId ? { openId } : {}),
    ...(unionId ? { unionId } : {}),
    ...(isBot !== undefined ? { isBot } : {}),
  };
}

function buildActorRefFromVcActor(actor: VcMeetingActor | undefined): PluginObservationActorRef | undefined {
  if (!actor) return undefined;
  const openId = typeof actor.openId === 'string' && actor.openId.trim() ? actor.openId.trim() : undefined;
  const unionId = typeof actor.unionId === 'string' && actor.unionId.trim() ? actor.unionId.trim() : undefined;
  if (!openId && !unionId) return undefined;
  return {
    ...(openId ? { openId } : {}),
    ...(unionId ? { unionId } : {}),
  };
}

/**
 * Normalize an admitted IM message event into a read-only observation.
 * Actor identity comes strictly from the SDK-verified sender envelope.
 * Never attaches raw binaries, OAuth URLs, or credentials.
 */
export function buildImMessageObservation(input: {
  messageId: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  scope: 'thread' | 'chat';
  msgType?: string;
  createTime?: unknown;
  sender?: unknown;
  textPreview?: string;
  nowMs?: number;
}): PluginObservationEvent {
  const nowMs = input.nowMs ?? Date.now();
  const actorRef = buildActorRefFromLarkSender(input.sender);
  const textPreview = containsSensitiveCallbackSecret(input.textPreview)
    ? undefined
    : sanitizeObservationTextPreview(input.textPreview);
  const meta = sanitizeObservationMeta({
    chatType: input.chatType,
    scope: input.scope,
    ...(input.msgType ? { msgType: input.msgType } : {}),
  });
  return {
    eventId: `im.message:${input.messageId}`,
    ts: isoFromEpochMs(input.createTime, nowMs),
    source: 'im.message',
    channelRef: { chatId: input.chatId },
    ...(actorRef ? { actorRef } : {}),
    kind: 'message',
    state: 'info',
    ...(textPreview !== undefined ? { textPreview } : {}),
    ...(meta ? { meta } : {}),
  };
}

/**
 * Normalize a deduplicated non-transcript VC meeting activity item.
 */
export function buildVcActivityObservation(
  meetingId: string,
  item: Exclude<NormalizedVcMeetingItem, { type: 'transcript_received' }>,
  nowMs = Date.now(),
): PluginObservationEvent {
  let state: PluginObservationState = 'info';
  let actor: VcMeetingActor | undefined;
  let rawPreview: string | undefined;
  const rawMeta: Record<string, unknown> = {
    activityType: item.type,
    vcSource: item.source,
  };

  if (item.type === 'participant_joined' || item.type === 'participant_left') {
    state = item.type === 'participant_joined' ? 'opened' : 'resolved';
    actor = item.participant;
    if (item.role) rawMeta.role = item.role;
  } else if (item.type === 'chat_received') {
    state = 'info';
    actor = item.sender;
    rawPreview = item.text;
    if (item.messageId) rawMeta.messageId = item.messageId;
    if (item.messageType) rawMeta.messageType = item.messageType;
  } else if (item.type === 'magic_share_started' || item.type === 'magic_share_ended') {
    state = item.type === 'magic_share_started' ? 'opened' : 'resolved';
    actor = item.operator;
    rawPreview = item.title;
    if (item.shareId) rawMeta.shareId = item.shareId;
  }

  const actorRef = buildActorRefFromVcActor(actor);
  const textPreview = containsSensitiveCallbackSecret(rawPreview)
    ? undefined
    : sanitizeObservationTextPreview(rawPreview);
  const meta = sanitizeObservationMeta(rawMeta);
  return {
    eventId: `vc:${meetingId}:${item.itemKey}`,
    ts: isoFromEpochMs(item.occurredAtMs, nowMs),
    source: 'vc.meeting',
    channelRef: { meetingId },
    ...(actorRef ? { actorRef } : {}),
    kind: 'vc_activity',
    state,
    ...(textPreview !== undefined ? { textPreview } : {}),
    ...(meta ? { meta } : {}),
  };
}

/**
 * Normalize a changed VC meeting transcript sentence revision.
 */
export function buildVcTranscriptObservation(
  meetingId: string,
  entry: VcTranscriptStateEntry,
  nowMs = Date.now(),
): PluginObservationEvent {
  const actorRef = buildActorRefFromVcActor(entry.speaker);
  const textPreview = containsSensitiveCallbackSecret(entry.text)
    ? undefined
    : sanitizeObservationTextPreview(entry.text);
  const meta = sanitizeObservationMeta({
    sentenceId: entry.sentenceId,
    revision: entry.revision,
    isFinal: entry.final,
    ...(entry.language ? { language: entry.language } : {}),
  });
  const ts = entry.lastChangedAt && Number.isFinite(Date.parse(entry.lastChangedAt))
    ? entry.lastChangedAt
    : isoFromEpochMs(entry.startTimeMs, nowMs);
  return {
    eventId: `vc:${meetingId}:transcript:${entry.sentenceId}:r${entry.revision}`,
    ts,
    source: 'vc.meeting',
    channelRef: { meetingId },
    ...(actorRef ? { actorRef } : {}),
    kind: 'vc_transcript',
    state: entry.final ? 'resolved' : 'updated',
    ...(textPreview !== undefined ? { textPreview } : {}),
    ...(meta ? { meta } : {}),
  };
}

/**
 * Normalize a settled scheduled task run (ok / skipped / error).
 */
export function buildScheduleSettledObservation(input: {
  task: Pick<ScheduledTask, 'id' | 'name' | 'chatId' | 'parsed'>;
  status: 'ok' | 'error' | 'skipped';
  runId?: string;
  error?: unknown;
  nowMs?: number;
}): PluginObservationEvent {
  const nowMs = input.nowMs ?? Date.now();
  const state: PluginObservationState = input.status === 'error'
    ? 'failed'
    : input.status === 'ok'
      ? 'resolved'
      : 'info';
  const errorText = input.error
    ? (input.error instanceof Error ? input.error.message : String(input.error))
    : undefined;
  const rawSchedulePreview = errorText ? `${input.task.name}: ${errorText}` : input.task.name;
  const textPreview = containsSensitiveCallbackSecret(rawSchedulePreview)
    ? undefined
    : sanitizeObservationTextPreview(rawSchedulePreview);
  const meta = sanitizeObservationMeta({
    status: input.status,
    scheduleKind: input.task.parsed.kind,
    ...(input.runId ? { runId: input.runId } : {}),
  });
  return {
    eventId: `schedule.run:${input.task.id}:${input.runId ?? nowMs}`,
    ts: new Date(nowMs).toISOString(),
    source: 'schedule.run',
    channelRef: {
      scheduleId: input.task.id,
      ...(input.task.chatId ? { chatId: input.task.chatId } : {}),
    },
    kind: 'schedule_settled',
    state,
    ...(textPreview !== undefined ? { textPreview } : {}),
    ...(meta ? { meta } : {}),
  };
}

/**
 * Normalize a settled synchronous/immediate Trigger execution.
 * Deliberately excludes `webTerminalUrl`, `terminalErrorDetail`, headers, and
 * raw webhook secrets.
 */
export function buildTriggerSessionObservation(
  req: Pick<TriggerRequest, 'source' | 'target'>,
  result: Pick<TriggerResponse, 'ok' | 'triggerId' | 'action' | 'errorCode' | 'target' | 'message' | 'error' | 'output' | 'finishedAt'>,
  nowMs = Date.now(),
): PluginObservationEvent {
  const sessionId = result.target?.sessionId ?? req.target.sessionId;
  const chatId = result.target?.chatId ?? req.target.chatId;
  const state: PluginObservationState = !result.ok
    ? 'failed'
    : result.action === 'completed' || result.action === 'delivered'
      ? 'resolved'
      : 'info';
  const idPart = result.triggerId ?? req.source.requestId ?? randomUUID();
  const rawTriggerPreview = result.output?.content ?? result.message ?? result.error;
  const textPreview = containsSensitiveCallbackSecret(rawTriggerPreview)
    ? undefined
    : sanitizeObservationTextPreview(rawTriggerPreview);
  const meta = sanitizeObservationMeta({
    ok: result.ok,
    sourceType: req.source.type,
    ...(req.source.connectorId ? { connectorId: req.source.connectorId } : {}),
    ...(result.action ? { action: result.action } : {}),
    ...(result.errorCode ? { errorCode: result.errorCode } : {}),
  });
  const ts = result.finishedAt && Number.isFinite(Date.parse(result.finishedAt))
    ? result.finishedAt
    : new Date(nowMs).toISOString();
  return {
    eventId: `trigger.result:${idPart}`,
    ts,
    source: 'trigger.result',
    channelRef: {
      ...(sessionId ? { sessionId } : {}),
      ...(chatId ? { chatId } : {}),
    },
    kind: 'trigger_settled',
    state,
    ...(textPreview !== undefined ? { textPreview } : {}),
    ...(meta ? { meta } : {}),
  };
}

/**
 * Normalize a settled asynchronous Trigger execution once its worker turn
 * completes, fails, or is interrupted.
 */
export function buildAsyncTriggerSettledObservation(input: {
  triggerId: string;
  sessionId: string;
  chatId?: string;
  status: 'completed' | 'failed' | 'interrupted';
  settledAtMs?: number;
  content?: string;
  errorCode?: string;
}): PluginObservationEvent {
  const nowMs = input.settledAtMs ?? Date.now();
  const state: PluginObservationState = input.status === 'completed' ? 'resolved' : 'failed';
  const textPreview = containsSensitiveCallbackSecret(input.content)
    ? undefined
    : sanitizeObservationTextPreview(input.content);
  const meta = sanitizeObservationMeta({
    ok: input.status === 'completed',
    asyncStatus: input.status,
    ...(input.errorCode ? { errorCode: input.errorCode } : {}),
  });
  return {
    eventId: `trigger.result:${input.triggerId}`,
    ts: new Date(nowMs).toISOString(),
    source: 'trigger.result',
    channelRef: {
      sessionId: input.sessionId,
      ...(input.chatId ? { chatId: input.chatId } : {}),
    },
    kind: 'trigger_settled',
    state,
    ...(textPreview !== undefined ? { textPreview } : {}),
    ...(meta ? { meta } : {}),
  };
}

export type TraceSettledMode = 'oncall' | 'general' | 'unknown';

export interface TraceSettledObservationInput {
  sessionId: string;
  chatId?: string;
  traceDir: string;
  /** Optional parent archive root; also stripped if echoed inside `summarySignal`. */
  traceRoot?: string;
  mode: TraceSettledMode;
  status: 'updated' | 'closed' | 'failed';
  updatedAt?: string;
  turnCount: number;
  hasSummary: boolean;
  loadedSkillCount: number;
  /** Pre-redacted summary signal; further scrubbed and gated by subscriber `includeTextPreview`. */
  summarySignal?: string;
  /** Explicit idempotency revision (otherwise derived deterministically via sha256). */
  revision?: string;
  /** Optional summary digest included when deriving `revision` so in-place summary updates advance `eventId`. */
  summaryDigest?: string;
  nowMs?: number;
}

const SAFE_TRACE_REVISION_RE = /^[A-Za-z0-9._-]{1,64}$/;
const TRACE_PREVIEW_SCRUB_LIMIT = 65_536;
const STRIP_PREVIEW_INVISIBLE_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const PREVIEW_WHITESPACE_RE = /[\r\n\t]+/g;
const AUTH_SCHEME_SECRET_RE = /\b(?:bearer\s+|authorization\s*:\s*(?:basic|token)\s+)[A-Za-z0-9._~+/=-]+/gi;
const RAW_FEISHU_ID_RE = /(?<![A-Za-z0-9_-])(?:cli|ou|oc|on|om|omt)_[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g;

function normalizeTracePreviewText(value: string): string {
  return value.replace(STRIP_PREVIEW_INVISIBLE_RE, '').replace(PREVIEW_WHITESPACE_RE, ' ');
}

function collectTracePathTokens(traceDir: string, traceRoot?: string): string[] {
  const tokens = new Set<string>();
  const add = (raw: string | undefined, requireDepth: boolean): void => {
    if (!raw || raw.length <= 1) return;
    const trimmed = raw.replace(/[\\/]+$/, '');
    const depth = (p: string) => p.split(/[\\/]/).filter(Boolean).length;
    if (!requireDepth) {
      tokens.add(raw);
      if (trimmed.length > 1) tokens.add(trimmed);
    } else if (trimmed.length > 1 && depth(trimmed) >= 2) {
      tokens.add(trimmed);
    }
    const resolved = resolve(raw).replace(/[\\/]+$/, '');
    if (resolved.length > 1 && (!requireDepth || depth(resolved) >= 2)) {
      tokens.add(resolved);
    }
  };
  add(traceDir, false);
  add(traceRoot, true);
  if (traceDir.length > 1) {
    const resolved = resolve(traceDir);
    const parent = dirname(resolved);
    if (parent !== resolved) add(parent, true);
    const grandParent = dirname(parent);
    if (grandParent !== parent) add(grandParent, true);
  }
  return [...tokens].sort((a, b) => b.length - a.length);
}

/**
 * Normalize a settled trace update/close event into a read-only observation.
 * Never exposes the raw host `traceDir` path (only `sha256(traceDir).slice(0, 16)`),
 * callback/token secrets, or raw Feishu IDs inside `textPreview` (while keeping
 * `channelRef.chatId` / `sessionId` raw for routing per Contract §2.1).
 *
 * Delivery semantics: `trace.settled` is a best-effort wakeup notification with
 * a deterministic `eventId` for downstream idempotent deduplication. Durable
 * completeness is guaranteed by downstream incremental cursor scanning of the
 * trace archive directory (graceful daemon shutdown performs a bounded drain;
 * abrupt process exits cannot await in-flight async emissions).
 */
export function buildTraceSettledObservation(
  input: TraceSettledObservationInput,
): PluginObservationEvent {
  const nowMs = input.nowMs ?? Date.now();
  const parsedUpdatedAt = input.updatedAt ? Date.parse(input.updatedAt) : Number.NaN;
  const normalizedUpdatedAt = Number.isFinite(parsedUpdatedAt)
    ? new Date(parsedUpdatedAt).toISOString()
    : undefined;
  const ts = normalizedUpdatedAt ?? new Date(nowMs).toISOString();
  const turnCount = Number.isFinite(input.turnCount) && input.turnCount >= 0
    ? Math.floor(input.turnCount)
    : 0;
  const loadedSkillCount = Number.isFinite(input.loadedSkillCount) && input.loadedSkillCount >= 0
    ? Math.floor(input.loadedSkillCount)
    : 0;
  const hasSummary = input.hasSummary === true;
  const mode: TraceSettledMode = input.mode === 'general'
    ? 'general'
    : input.mode === 'oncall'
      ? 'oncall'
      : 'unknown';
  const state: PluginObservationState = input.status === 'failed'
    ? 'failed'
    : input.status === 'closed'
      ? 'resolved'
      : 'updated';
  const trimmedRevision = typeof input.revision === 'string' ? input.revision.trim() : '';
  const revision = trimmedRevision
    ? (SAFE_TRACE_REVISION_RE.test(trimmedRevision)
        ? trimmedRevision
        : `h-${createHash('sha256').update(`rev:${trimmedRevision}`, 'utf8').digest('hex').slice(0, 14)}`)
    : createHash('sha256')
        .update(JSON.stringify([
          input.status,
          normalizedUpdatedAt ?? '',
          turnCount,
          hasSummary,
          loadedSkillCount,
          input.summaryDigest ?? '',
        ]), 'utf8')
        .digest('hex')
        .slice(0, 16);
  const traceDirHash = createHash('sha256').update(input.traceDir, 'utf8').digest('hex').slice(0, 16);
  let textPreview: string | undefined;
  if (typeof input.summarySignal === 'string') {
    // Strip control/invisible characters BEFORE secret and path redaction so
    // C0/C1/Cf-split tokens or paths cannot reassemble during final sanitization.
    const bounded = input.summarySignal.slice(0, TRACE_PREVIEW_SCRUB_LIMIT);
    const stripped = normalizeTracePreviewText(bounded);
    if (!containsSensitiveCallbackSecret(bounded) && !containsSensitiveCallbackSecret(stripped)) {
      let pathSafe = scrubSecrets(scrubTraceArtifactText(stripped))
        .replace(AUTH_SCHEME_SECRET_RE, '<redacted>');
      for (const token of collectTracePathTokens(input.traceDir, input.traceRoot)) {
        const normalizedToken = normalizeTracePreviewText(token);
        if (normalizedToken && pathSafe.includes(normalizedToken)) {
          pathSafe = pathSafe.split(normalizedToken).join('<trace>');
        }
      }
      pathSafe = pathSafe.replace(RAW_FEISHU_ID_RE, '<im_id>');
      const sanitized = sanitizeObservationTextPreview(pathSafe);
      if (sanitized !== undefined && !containsSensitiveCallbackSecret(sanitized)) {
        textPreview = sanitized;
      }
    }
  }
  const meta = sanitizeObservationMeta({
    mode,
    turnCount,
    hasSummary,
    loadedSkillCount,
    traceDirHash,
  });
  return {
    eventId: `trace.settled:${input.sessionId}:${revision}`,
    ts,
    source: 'trace.settled',
    channelRef: {
      ...(input.chatId ? { chatId: input.chatId } : {}),
      sessionId: input.sessionId,
    },
    kind: 'trace_settled',
    state,
    ...(textPreview !== undefined ? { textPreview } : {}),
    ...(meta ? { meta } : {}),
  };
}
