/**
 * Domain-agnostic Proactive Cognition core contracts shared across Botmux host
 * observation delivery (PR-2), micro-feedback routing (PR-3), and read-only
 * Dashboard telemetry (PR-4).
 *
 * Pure TypeScript definitions and protocol enums only: zero business-domain
 * assumptions and zero runtime disk/network side effects.
 */

export const COGNITION_CONTRACT_SCHEMA_VERSION = 1 as const;

/** Four-level progressive trust ladder (new workspaces start at L0). */
export const TRUST_LEVELS = ['L0', 'L1', 'L2', 'L3'] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];

/** Canonical categories for hot-state unresolved items tracked outside Compiled Wiki. */
export const OPEN_LOOP_KINDS = [
  'commitment',
  'question',
  'contradiction',
  'watch',
  'opportunity',
] as const;
export type OpenLoopKind = (typeof OPEN_LOOP_KINDS)[number];

export const OPEN_LOOP_STATUSES = [
  'watching',
  'nudged',
  'waiting_human',
  'escalated',
  'resolved',
  'dismissed',
] as const;
export type OpenLoopStatus = (typeof OPEN_LOOP_STATUSES)[number];

/** Delivery outcome produced by deterministic attention-budget enforcement. */
export const ATTENTION_DELIVERY_CHANNELS = [
  'shadow',
  'digest',
  'live',
  'autonomous',
  'suppressed',
] as const;
export type AttentionDeliveryChannel = (typeof ATTENTION_DELIVERY_CHANNELS)[number];

/** First-class hot working-memory item (never dumped raw into Compiled Wiki pages). */
export interface OpenLoop {
  schemaVersion: typeof COGNITION_CONTRACT_SCHEMA_VERSION;
  loopId: string;
  kind: OpenLoopKind;
  title: string;
  entities: string[];
  status: OpenLoopStatus;
  openedAt: string;
  updatedAt: string;
  dueAt?: string;
  lastEvidenceAt?: string;
  hypothesis?: string;
  evidenceRefs?: string[];
  lastNotifiedAt?: string;
  lastNotifiedHash?: string;
  snoozedUntil?: string;
}

/** Deterministic attention-budget policy guarding outward proactive interventions. */
export interface AttentionBudgetPolicy {
  trustLevel: TrustLevel;
  dailyNudgeCap: number;
  quietHoursStartUtc?: number;
  quietHoursEndUtc?: number;
  cooldownMinutes: number;
  snoozeMinutes: number;
}

export interface AttentionBudgetDecision {
  allowed: boolean;
  delivery: AttentionDeliveryChannel;
  reason: string;
  deferToDigest: boolean;
  countsAgainstQuota: boolean;
}

export interface AttentionBudgetSnapshot {
  trustLevel: TrustLevel;
  utcDay: string;
  nudgesUsedToday: number;
  dailyNudgeCap: number;
  remainingNudges: number;
  inQuietHours: boolean;
}

/** Allowed normalized host event sources exposed to read-only observation plugins. */
export const PLUGIN_OBSERVATION_SOURCES = [
  'im.message',
  'vc.meeting',
  'schedule.run',
  'trigger.result',
  'trace.settled',
] as const;
export type PluginObservationSource = (typeof PLUGIN_OBSERVATION_SOURCES)[number];

export const PLUGIN_OBSERVATION_EVENT_KINDS = [
  'message',
  'vc_transcript',
  'vc_activity',
  'schedule_settled',
  'trigger_settled',
  'trace_settled',
] as const;
export type PluginObservationEventKind = (typeof PLUGIN_OBSERVATION_EVENT_KINDS)[number];

export const PLUGIN_OBSERVATION_STATES = [
  'info',
  'opened',
  'updated',
  'resolved',
  'failed',
] as const;
export type PluginObservationState = (typeof PLUGIN_OBSERVATION_STATES)[number];

export interface PluginObservationChannelRef {
  chatId?: string;
  meetingId?: string;
  scheduleId?: string;
  sessionId?: string;
}

/** Authoritative actor identity populated strictly from host/SDK-verified envelopes. */
export interface PluginObservationActorRef {
  openId?: string;
  unionId?: string;
  isBot?: boolean;
}

export type PluginObservationMetaValue = string | number | boolean;

/** Normalized read-only observation emitted across Botmux channels. */
export interface PluginObservationEvent {
  eventId: string;
  ts: string;
  source: PluginObservationSource;
  channelRef: PluginObservationChannelRef;
  actorRef?: PluginObservationActorRef;
  kind: PluginObservationEventKind;
  state: PluginObservationState;
  /** Present only when the subscribed plugin explicitly declares `includeTextPreview: true`. */
  textPreview?: string;
  meta?: Record<string, PluginObservationMetaValue>;
}

/** Host POST -> http://127.0.0.1:<port><endpoint> wire envelope (<= 64 KiB). */
export interface PluginObservationBatchEnvelope {
  schemaVersion: typeof COGNITION_CONTRACT_SCHEMA_VERSION;
  deliveryId: string;
  larkAppId: string;
  sentAt: string;
  /** Events dropped for this (plugin, bot) since the previous successful 2xx delivery. */
  droppedSinceLastDelivery: number;
  events: PluginObservationEvent[];
}

/** Reserved host-owned card action prefix for structured plugin micro-feedback. */
export const PLUGIN_MICRO_FEEDBACK_PREFIX = 'botmux.micro_feedback.' as const;

/** Canonical 4-state human micro-feedback verdicts routed by card provenance. */
export const PLUGIN_MICRO_FEEDBACK_VERDICTS = [
  'accepted',
  'snoozed',
  'dismissed_noisy',
  'corrected',
] as const;
export type PluginMicroFeedbackVerdict = (typeof PLUGIN_MICRO_FEEDBACK_VERDICTS)[number];

/** Normalized, host-verified micro-feedback payload attached to card action requests. */
export interface PluginMicroFeedbackPayload {
  schemaVersion: typeof COGNITION_CONTRACT_SCHEMA_VERSION;
  verdict: PluginMicroFeedbackVerdict;
  /** Logical target object ID supplied by the card sender (`^[A-Za-z0-9._:/-]{1,128}$`). */
  targetId: string;
  /** Present only for `verdict === 'snoozed'`: integer minutes in `5..10080`. */
  snoozeMinutes?: number;
  /** Present only for `verdict === 'corrected'`: sanitized text, `<= 1000` Unicode code points. */
  correctionText?: string;
  /** Deterministic host-derived sha256 hex key for business-side idempotency. */
  idempotencyKey: string;
}

/** Allowed wiki lint states reported by read-only cognition telemetry plugins. */
export const COGNITION_TELEMETRY_LINT_STATUSES = [
  'pass',
  'fail',
  'unknown',
] as const;
export type CognitionTelemetryLintStatus = (typeof COGNITION_TELEMETRY_LINT_STATUSES)[number];

/** Optional operator focus/presence mode reported by a cognition plugin. */
export const COGNITION_PRESENCE_MODES = [
  'available',
  'focus',
  'meeting',
  'creative',
  'away',
  'unknown',
] as const;
export type CognitionPresenceMode = (typeof COGNITION_PRESENCE_MODES)[number];

/** Sanitized top open-loop summary item displayed in the read-only Dashboard panel. */
export interface PluginCognitionTopLoopItem {
  loopId: string;
  kind: OpenLoopKind;
  title: string;
  status: OpenLoopStatus;
  dueAt?: string;
}

export interface PluginCognitionOpenLoopsSnapshot {
  totalActive: number;
  byStatus: {
    watching: number;
    nudged: number;
    waiting_human: number;
    escalated: number;
  };
  overdueCount: number;
  topItems: PluginCognitionTopLoopItem[];
}

export interface PluginCognitionWikiHealthSnapshot {
  lintStatus: CognitionTelemetryLintStatus;
  lintErrorCount: number;
  indexLines: number;
  indexBytes: number;
  pendingInboxNotes: number;
  lastCompiledAt?: string;
  revision?: string;
}

export interface PluginCognitionShadowMetricsSnapshot {
  windowDays: number;
  precisionRate?: number;
  quietDayFalseNudges?: number;
  dailyBudgetUsed: number;
  dailyBudgetLimit: number;
}

export interface PluginCognitionPresenceSnapshot {
  mode: CognitionPresenceMode;
  deferringNudges: boolean;
  deferredCount?: number;
  updatedAt?: string;
}

export interface PluginCognitionObservationStreamSnapshot {
  eventsIngested: number;
  eventsDeduplicated: number;
  droppedReported: number;
  lastDeliveryAt?: string;
}

/** Validated read-only health snapshot fetched from a plugin over literal loopback. */
export interface PluginCognitionHealthSnapshot {
  schemaVersion: typeof COGNITION_CONTRACT_SCHEMA_VERSION;
  observedAt: number;
  trustLevel: TrustLevel;
  openLoops: PluginCognitionOpenLoopsSnapshot;
  wikiHealth: PluginCognitionWikiHealthSnapshot;
  shadowMetrics: PluginCognitionShadowMetricsSnapshot;
  presence?: PluginCognitionPresenceSnapshot;
  observationStream?: PluginCognitionObservationStreamSnapshot;
}

export interface CognitionOverviewPluginEntry {
  pluginId: string;
  displayName?: string;
  health: PluginCognitionHealthSnapshot;
}

export interface CognitionOverviewDegradedPlugin {
  pluginId: string;
  displayName?: string;
  error: string;
}

/** Dashboard aggregate read-only response for `GET /api/cognition/overview`. */
export interface CognitionOverviewApiSnapshot {
  ok: true;
  observedAt: number;
  plugins: CognitionOverviewPluginEntry[];
  degradedPlugins: CognitionOverviewDegradedPlugin[];
}
