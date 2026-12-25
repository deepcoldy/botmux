import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { sanitizeWikiSingleLine } from '../wiki/inbox-format.js';
import { lintCompiledWiki, writeWikiInboxNote } from '../wiki/index.js';
import {
  queryWikiOverlayGraph,
  type WikiOverlayLayerSpec,
} from '../wiki/overlay.js';
import type { WikiOntologyReadPrincipal } from '../wiki/ontology.js';
import {
  COGNITION_BLACKBOARD_MAX_RECENT_SIGNALS,
  renderHotBlackboard,
  type BlackboardSignal,
  type BlackboardSnapshot,
} from './blackboard.js';
import {
  COGNITION_CONTRACT_SCHEMA_VERSION,
  TRUST_LEVELS,
  type AttentionBudgetDecision,
  type AttentionBudgetPolicy,
  type AttentionBudgetSnapshot,
  type CognitionPresenceMode,
  type OpenLoop,
  type OpenLoopKind,
  type PluginCognitionHealthSnapshot,
  type PluginCognitionTopLoopItem,
  type PluginMicroFeedbackPayload,
  type PluginObservationBatchEnvelope,
  type PluginObservationEvent,
  type TrustLevel,
} from './types.js';

export const DEFAULT_ATTENTION_BUDGET_POLICY: Readonly<AttentionBudgetPolicy> = {
  trustLevel: 'L0',
  dailyNudgeCap: 3,
  cooldownMinutes: 60,
  snoozeMinutes: 120,
};

const PRESENCE_DEFERRING_MODES = new Set<CognitionPresenceMode>(['focus', 'meeting', 'creative']);
const MAX_DEDUP_KEYS = 2_048;
const MAX_OPEN_LOOPS = 256;

export interface EvaluateAttentionBudgetInput {
  policy: AttentionBudgetPolicy;
  now: Date;
  nudgesUsedToday: number;
  presenceMode?: CognitionPresenceMode;
  loop?: Pick<OpenLoop, 'lastNotifiedAt' | 'lastNotifiedHash' | 'snoozedUntil'>;
  candidateHash?: string;
  urgent?: boolean;
}

function utcDayOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Checks whether `utcHour` (0..23) falls within `[start, end)` UTC quiet hours,
 * properly supporting midnight wraparound (e.g. `22..6` UTC).
 */
export function isUtcQuietHour(
  utcHour: number,
  quietStartUtc: number | undefined,
  quietEndUtc: number | undefined,
): boolean {
  if (
    typeof quietStartUtc !== 'number' ||
    typeof quietEndUtc !== 'number' ||
    !Number.isInteger(quietStartUtc) ||
    !Number.isInteger(quietEndUtc) ||
    quietStartUtc < 0 ||
    quietStartUtc > 23 ||
    quietEndUtc < 0 ||
    quietEndUtc > 23 ||
    quietStartUtc === quietEndUtc
  ) {
    return false;
  }
  if (quietStartUtc < quietEndUtc) {
    return utcHour >= quietStartUtc && utcHour < quietEndUtc;
  }
  return utcHour >= quietStartUtc || utcHour < quietEndUtc;
}

/**
 * Deterministic Ring 0 attention-budget adjudicator guarding all outward
 * proactive interventions (L0 shadow-only, L1 digest, L2 live-with-quota, L3 autonomous).
 */
export function evaluateAttentionBudget(
  input: EvaluateAttentionBudgetInput,
): AttentionBudgetDecision {
  const { policy, now, nudgesUsedToday } = input;
  const nowMs = now.getTime();
  const presence = input.presenceMode ?? 'available';
  const inQuiet = isUtcQuietHour(now.getUTCHours(), policy.quietHoursStartUtc, policy.quietHoursEndUtc);

  if (policy.trustLevel === 'L0') {
    return {
      allowed: false,
      delivery: 'shadow',
      reason: 'trust_level_L0_shadow_only',
      deferToDigest: false,
      countsAgainstQuota: false,
    };
  }

  if (input.loop?.snoozedUntil) {
    const snoozeMs = Date.parse(input.loop.snoozedUntil);
    if (Number.isFinite(snoozeMs) && nowMs < snoozeMs) {
      return {
        allowed: false,
        delivery: 'suppressed',
        reason: 'loop_snoozed',
        deferToDigest: false,
        countsAgainstQuota: false,
      };
    }
  }

  if (
    input.candidateHash &&
    input.loop?.lastNotifiedHash &&
    input.candidateHash === input.loop.lastNotifiedHash
  ) {
    return {
      allowed: false,
      delivery: 'suppressed',
      reason: 'duplicate_content_hash',
      deferToDigest: false,
      countsAgainstQuota: false,
    };
  }

  if (input.loop?.lastNotifiedAt && policy.cooldownMinutes > 0) {
    const lastMs = Date.parse(input.loop.lastNotifiedAt);
    const cooldownMs = policy.cooldownMinutes * 60_000;
    if (Number.isFinite(lastMs) && nowMs - lastMs < cooldownMs) {
      return {
        allowed: false,
        delivery: 'suppressed',
        reason: 'cooldown_active',
        deferToDigest: true,
        countsAgainstQuota: false,
      };
    }
  }

  if (policy.trustLevel === 'L1') {
    return {
      allowed: true,
      delivery: 'digest',
      reason: 'trust_level_L1_digest_only',
      deferToDigest: true,
      countsAgainstQuota: false,
    };
  }

  if (!input.urgent && PRESENCE_DEFERRING_MODES.has(presence)) {
    return {
      allowed: false,
      delivery: 'digest',
      reason: `presence_${presence}_defer`,
      deferToDigest: true,
      countsAgainstQuota: false,
    };
  }

  if (!input.urgent && inQuiet) {
    return {
      allowed: false,
      delivery: 'digest',
      reason: 'quiet_hours_defer',
      deferToDigest: true,
      countsAgainstQuota: false,
    };
  }

  if (nudgesUsedToday >= policy.dailyNudgeCap) {
    return {
      allowed: false,
      delivery: 'digest',
      reason: 'daily_nudge_cap_reached',
      deferToDigest: true,
      countsAgainstQuota: false,
    };
  }

  return {
    allowed: true,
    delivery: policy.trustLevel === 'L3' ? 'autonomous' : 'live',
    reason: 'budget_granted',
    deferToDigest: false,
    countsAgainstQuota: true,
  };
}

export interface ProactiveCognitionEngineOptions {
  /** Optional primary Compiled Wiki root (used for wiki health stats & optional correction inbox notes). */
  wikiRoot?: string;
  /** Optional overlay layers (base -> primary) for 1-2 hop ontology grounding. */
  ontologyLayers?: readonly WikiOverlayLayerSpec[];
  /** Principal boundary applied when grounding events against the relational ontology. */
  ontologyPrincipal?: WikiOntologyReadPrincipal;
  /** Initial attention-budget policy (defaults to L0 shadow-only, dailyNudgeCap=3). */
  policy?: Partial<AttentionBudgetPolicy>;
  /** Consecutive or windowed noisy dismissals that trigger automatic trust-level demotion (default: 2). */
  noisyDemoteThreshold?: number;
  /** Minimum accepted micro-feedback verdicts with precision >= 0.8 required before promoting trust level (default: 3). */
  promoteMinAccepted?: number;
  /** Allow `corrected` micro-feedback to stage a sanitized note into `<wikiRoot>/inbox/`. Default: false (explicit opt-in). */
  stageCorrectionsToInbox?: boolean;
  now?: () => Date;
}

export interface IngestObservationOutcome {
  deliveryId: string;
  ingested: number;
  deduplicated: number;
  openedLoops: OpenLoop[];
  decisions: Array<{ loopId: string; decision: AttentionBudgetDecision }>;
  blackboardRevision: number;
}

export interface ApplyMicroFeedbackOutcome {
  duplicate: boolean;
  targetId: string;
  verdict: PluginMicroFeedbackPayload['verdict'];
  trustLevelBefore: TrustLevel;
  trustLevelAfter: TrustLevel;
  trustChanged: boolean;
  inboxNoteFilename?: string;
}

function stepTrustDown(level: TrustLevel): TrustLevel {
  const idx = TRUST_LEVELS.indexOf(level);
  return idx > 0 ? TRUST_LEVELS[idx - 1]! : 'L0';
}

function stepTrustUp(level: TrustLevel): TrustLevel {
  const idx = TRUST_LEVELS.indexOf(level);
  return idx >= 0 && idx < TRUST_LEVELS.length - 1 ? TRUST_LEVELS[idx + 1]! : level;
}

function inferOpenLoopKind(event: PluginObservationEvent): OpenLoopKind {
  if (event.state === 'failed') return 'watch';
  if (event.source === 'vc.meeting') return 'commitment';
  if (event.source === 'im.message') return 'question';
  if (event.source === 'trace.settled') return 'contradiction';
  return 'watch';
}

function describeChannelRef(ref: PluginObservationEvent['channelRef']): string {
  if (ref.chatId) return `chat:${ref.chatId}`;
  if (ref.meetingId) return `meeting:${ref.meetingId}`;
  if (ref.scheduleId) return `schedule:${ref.scheduleId}`;
  if (ref.sessionId) return `session:${ref.sessionId}`;
  return 'channel:unknown';
}

function buildEventSummary(event: PluginObservationEvent): string {
  const base = event.textPreview
    ? sanitizeWikiSingleLine(event.textPreview).slice(0, 120)
    : `${event.source}/${event.kind} (${event.state}) on ${describeChannelRef(event.channelRef)}`;
  return base || `${event.source}/${event.kind}`;
}

function extractOntologySeedTerms(event: PluginObservationEvent): string[] {
  const terms: string[] = [];
  if (event.meta) {
    for (const key of ['entity', 'service', 'topic', 'target', 'repo']) {
      const val = Object.hasOwn(event.meta, key) ? event.meta[key] : undefined;
      if (typeof val === 'string' && val.trim().length > 0) {
        terms.push(val.trim());
      }
    }
  }
  const ch = event.channelRef.scheduleId ?? event.channelRef.meetingId ?? event.channelRef.chatId;
  if (ch) {
    terms.push(ch);
  }
  return terms.slice(0, 3);
}

/**
 * Domain-agnostic Proactive Cognition runtime engine connecting:
 *   observations -> Ontology 1-hop grounding -> Hot World Blackboard (<= 6 KiB)
 *   -> OpenLoop tracking -> AttentionBudget -> MicroFeedback calibration
 *   -> Read-only `PluginCognitionHealthSnapshot` for `<CognitionHealthPanel />`.
 */
export class ProactiveCognitionEngine {
  private readonly wikiRoot?: string;
  private readonly ontologyLayers: WikiOverlayLayerSpec[];
  private readonly ontologyPrincipal?: WikiOntologyReadPrincipal;
  private readonly noisyDemoteThreshold: number;
  private readonly promoteMinAccepted: number;
  private readonly stageCorrectionsToInbox: boolean;
  private readonly nowFn: () => Date;

  private policy: AttentionBudgetPolicy;
  private presenceMode: CognitionPresenceMode = 'available';
  private presenceUpdatedAt?: string;
  private deferredCount = 0;

  private utcDay: string;
  private nudgesUsedToday = 0;
  private blackboardRevision = 0;

  private readonly seenEventIds = new Set<string>();
  private readonly seenFeedbackKeys = new Set<string>();
  private readonly loopsById = new Map<string, OpenLoop>();
  private readonly recentSignals: BlackboardSignal[] = [];
  private readonly groundedAnchors = new Set<string>();

  private eventsIngested = 0;
  private eventsDeduplicated = 0;
  private droppedReported = 0;
  private lastDeliveryAt?: string;

  private acceptedCount = 0;
  private snoozedCount = 0;
  private noisyCount = 0;
  private correctedCount = 0;
  private consecutiveNoisy = 0;

  constructor(opts?: ProactiveCognitionEngineOptions) {
    this.wikiRoot = opts?.wikiRoot;
    this.ontologyLayers = opts?.ontologyLayers
      ? [...opts.ontologyLayers]
      : opts?.wikiRoot
        ? [{ id: 'primary', role: 'override', root: opts.wikiRoot }]
        : [];
    this.ontologyPrincipal = opts?.ontologyPrincipal;
    this.noisyDemoteThreshold = Math.max(1, Math.floor(opts?.noisyDemoteThreshold ?? 2));
    this.promoteMinAccepted = Math.max(1, Math.floor(opts?.promoteMinAccepted ?? 3));
    this.stageCorrectionsToInbox = opts?.stageCorrectionsToInbox === true;
    this.nowFn = opts?.now ?? (() => new Date());
    this.policy = {
      ...DEFAULT_ATTENTION_BUDGET_POLICY,
      ...(opts?.policy ?? {}),
    };
    this.utcDay = utcDayOf(this.nowFn());
  }

  private rollUtcDay(now: Date): void {
    const day = utcDayOf(now);
    if (day !== this.utcDay) {
      this.utcDay = day;
      this.nudgesUsedToday = 0;
    }
  }

  private recordBoundedKey(set: Set<string>, key: string): boolean {
    if (set.has(key)) return false;
    if (set.size >= MAX_DEDUP_KEYS) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(key);
    return true;
  }

  setPresenceMode(mode: CognitionPresenceMode): void {
    this.presenceMode = mode;
    this.presenceUpdatedAt = this.nowFn().toISOString();
    this.blackboardRevision += 1;
  }

  getTrustLevel(): TrustLevel {
    return this.policy.trustLevel;
  }

  getAttentionBudgetSnapshot(): AttentionBudgetSnapshot {
    const now = this.nowFn();
    this.rollUtcDay(now);
    return {
      trustLevel: this.policy.trustLevel,
      utcDay: this.utcDay,
      nudgesUsedToday: this.nudgesUsedToday,
      dailyNudgeCap: this.policy.dailyNudgeCap,
      remainingNudges: Math.max(0, this.policy.dailyNudgeCap - this.nudgesUsedToday),
      inQuietHours: isUtcQuietHour(
        now.getUTCHours(),
        this.policy.quietHoursStartUtc,
        this.policy.quietHoursEndUtc,
      ),
    };
  }

  getOpenLoops(): OpenLoop[] {
    return [...this.loopsById.values()];
  }

  private groundAgainstOntology(event: PluginObservationEvent): {
    entities: string[];
    anchors: string[];
  } {
    if (this.ontologyLayers.length === 0) {
      return { entities: [], anchors: [] };
    }
    const seeds = extractOntologySeedTerms(event);
    const entityIds = new Set<string>();
    const anchors = new Set<string>();

    for (const seed of seeds) {
      try {
        const graph = queryWikiOverlayGraph(this.ontologyLayers, seed, {
          hops: 1,
          principal: this.ontologyPrincipal,
          maxNodes: 8,
          maxEdges: 12,
        });
        if (!graph.present) continue;
        for (const node of graph.nodes) {
          entityIds.add(node.id);
          if (node.fact) {
            anchors.add(`${node.id} (${node.title}): ${node.fact}`);
          } else {
            anchors.add(`${node.id} (${node.title})`);
          }
        }
        for (const edge of graph.edges) {
          anchors.add(`${edge.s} -[${edge.r}]-> ${edge.t}`);
        }
      } catch {
        // Ontology grounding is strictly fail-safe and read-only; never break observation ingestion.
      }
    }

    return {
      entities: [...entityIds].slice(0, 8),
      anchors: [...anchors].slice(0, 8),
    };
  }

  ingestObservationBatch(envelope: PluginObservationBatchEnvelope): IngestObservationOutcome {
    const now = this.nowFn();
    const nowIso = now.toISOString();
    this.rollUtcDay(now);

    if (Number.isSafeInteger(envelope.droppedSinceLastDelivery) && envelope.droppedSinceLastDelivery > 0) {
      this.droppedReported += envelope.droppedSinceLastDelivery;
    }
    this.lastDeliveryAt = envelope.sentAt || nowIso;

    let ingested = 0;
    let deduplicated = 0;
    const openedLoops: OpenLoop[] = [];
    const decisions: Array<{ loopId: string; decision: AttentionBudgetDecision }> = [];

    for (const event of envelope.events) {
      if (!this.recordBoundedKey(this.seenEventIds, event.eventId)) {
        deduplicated += 1;
        this.eventsDeduplicated += 1;
        continue;
      }
      ingested += 1;
      this.eventsIngested += 1;

      const summary = buildEventSummary(event);
      const grounded = this.groundAgainstOntology(event);
      for (const anchor of grounded.anchors) {
        if (this.groundedAnchors.size >= 24) {
          const first = this.groundedAnchors.values().next().value;
          if (first !== undefined) this.groundedAnchors.delete(first);
        }
        this.groundedAnchors.add(anchor);
      }

      this.recentSignals.unshift({
        signalId: event.eventId,
        observedAt: event.ts || nowIso,
        source: event.source,
        kind: event.kind,
        state: event.state,
        summary,
        groundedEntities: grounded.entities,
      });
      if (this.recentSignals.length > COGNITION_BLACKBOARD_MAX_RECENT_SIGNALS) {
        this.recentSignals.length = COGNITION_BLACKBOARD_MAX_RECENT_SIGNALS;
      }

      const loopKey = createHash('sha256')
        .update(`${event.source}|${describeChannelRef(event.channelRef)}|${event.channelRef.sessionId ?? ''}|${grounded.entities[0] ?? event.kind}`)
        .digest('hex')
        .slice(0, 16);
      const loopId = `loop-${loopKey}`;
      const existing = this.loopsById.get(loopId);

      if (event.state === 'resolved') {
        if (existing) {
          existing.status = 'resolved';
          existing.updatedAt = nowIso;
          existing.lastEvidenceAt = event.ts || nowIso;
        }
        continue;
      }

      // Create or update hot OpenLoop on actionable states (failed / opened / updated with grounded entities)
      if (event.state === 'failed' || event.state === 'opened' || (event.state === 'updated' && grounded.entities.length > 0)) {
        const candidateHash = createHash('sha256').update(`${loopId}|${summary}`).digest('hex').slice(0, 16);
        let loop: OpenLoop;
        if (existing && existing.status !== 'resolved' && existing.status !== 'dismissed') {
          existing.updatedAt = nowIso;
          existing.lastEvidenceAt = event.ts || nowIso;
          existing.entities = [...new Set([...existing.entities, ...grounded.entities])].slice(0, 8);
          loop = existing;
        } else {
          if (this.loopsById.size >= MAX_OPEN_LOOPS) {
            const oldestKey = this.loopsById.keys().next().value;
            if (oldestKey !== undefined) this.loopsById.delete(oldestKey);
          }
          loop = {
            schemaVersion: COGNITION_CONTRACT_SCHEMA_VERSION,
            loopId,
            kind: inferOpenLoopKind(event),
            title: summary.slice(0, 140),
            entities: grounded.entities,
            status: 'watching',
            openedAt: nowIso,
            updatedAt: nowIso,
            lastEvidenceAt: event.ts || nowIso,
            evidenceRefs: [event.eventId],
          };
          this.loopsById.set(loopId, loop);
          openedLoops.push(loop);
        }

        const decision = evaluateAttentionBudget({
          policy: this.policy,
          now,
          nudgesUsedToday: this.nudgesUsedToday,
          presenceMode: this.presenceMode,
          loop,
          candidateHash,
          urgent: event.state === 'failed' && grounded.entities.length > 0,
        });
        decisions.push({ loopId, decision });

        if (decision.countsAgainstQuota && decision.allowed) {
          this.nudgesUsedToday += 1;
          loop.status = 'nudged';
          loop.lastNotifiedAt = nowIso;
          loop.lastNotifiedHash = candidateHash;
        } else if (decision.deferToDigest) {
          this.deferredCount += 1;
        }
      }
    }

    if (ingested > 0) {
      this.blackboardRevision += 1;
    }

    return {
      deliveryId: envelope.deliveryId,
      ingested,
      deduplicated,
      openedLoops,
      decisions,
      blackboardRevision: this.blackboardRevision,
    };
  }

  /**
   * Idempotently applies a host-verified 4-state human micro-feedback verdict
   * (`accepted` / `snoozed` / `dismissed_noisy` / `corrected`), auto-calibrating
   * `TrustLevel` (fast demotion safety brake on noise, conservative promotion on precision).
   */
  applyMicroFeedback(payload: PluginMicroFeedbackPayload): ApplyMicroFeedbackOutcome {
    const trustBefore = this.policy.trustLevel;
    if (!this.recordBoundedKey(this.seenFeedbackKeys, payload.idempotencyKey)) {
      return {
        duplicate: true,
        targetId: payload.targetId,
        verdict: payload.verdict,
        trustLevelBefore: trustBefore,
        trustLevelAfter: trustBefore,
        trustChanged: false,
      };
    }

    const now = this.nowFn();
    const nowIso = now.toISOString();
    const loop = this.loopsById.get(payload.targetId);
    let inboxNoteFilename: string | undefined;

    switch (payload.verdict) {
      case 'accepted': {
        this.acceptedCount += 1;
        this.consecutiveNoisy = 0;
        if (loop) {
          loop.status = 'resolved';
          loop.updatedAt = nowIso;
        }
        const totalEvaluated = this.acceptedCount + this.noisyCount;
        const precision = totalEvaluated > 0 ? this.acceptedCount / totalEvaluated : 0;
        if (
          this.acceptedCount >= this.promoteMinAccepted &&
          precision >= 0.8 &&
          this.policy.trustLevel !== 'L3'
        ) {
          this.policy = { ...this.policy, trustLevel: stepTrustUp(this.policy.trustLevel) };
        }
        break;
      }
      case 'snoozed': {
        this.snoozedCount += 1;
        const minutes = payload.snoozeMinutes ?? this.policy.snoozeMinutes;
        if (loop) {
          loop.status = 'waiting_human';
          loop.snoozedUntil = new Date(now.getTime() + minutes * 60_000).toISOString();
          loop.updatedAt = nowIso;
        }
        break;
      }
      case 'dismissed_noisy': {
        this.noisyCount += 1;
        this.consecutiveNoisy += 1;
        if (loop) {
          loop.status = 'dismissed';
          loop.updatedAt = nowIso;
        }
        // Fast safety brake: demote trust level when noise threshold is breached
        if (this.consecutiveNoisy >= this.noisyDemoteThreshold) {
          this.policy = { ...this.policy, trustLevel: stepTrustDown(this.policy.trustLevel) };
          this.consecutiveNoisy = 0;
        }
        break;
      }
      case 'corrected': {
        this.correctedCount += 1;
        this.consecutiveNoisy = 0;
        if (loop) {
          loop.status = 'resolved';
          loop.updatedAt = nowIso;
        }
        if (this.stageCorrectionsToInbox && this.wikiRoot && payload.correctionText) {
          try {
            const note = writeWikiInboxNote(this.wikiRoot, {
              source: 'micro_feedback',
              entity: loop?.entities[0] ?? payload.targetId,
              kind: 'corrected',
              title: `Correction for ${payload.targetId}`,
              body: payload.correctionText,
              refs: [payload.idempotencyKey],
              confidence: 'high',
              createdAt: nowIso,
            });
            inboxNoteFilename = note.filename;
          } catch {
            // Never fail micro-feedback ack due to optional inbox staging.
          }
        }
        break;
      }
    }

    this.blackboardRevision += 1;
    const trustAfter = this.policy.trustLevel;
    return {
      duplicate: false,
      targetId: payload.targetId,
      verdict: payload.verdict,
      trustLevelBefore: trustBefore,
      trustLevelAfter: trustAfter,
      trustChanged: trustBefore !== trustAfter,
      ...(inboxNoteFilename ? { inboxNoteFilename } : {}),
    };
  }

  /**
   * Atomically purges all references to a forgotten entity from hot OpenLoops,
   * recent signals, and grounded ontology anchors on the L3 Hot World Blackboard.
   */
  purgeEntity(entityId: string): {
    removedLoops: number;
    scrubbedSignals: number;
    removedAnchors: number;
  } {
    const target = sanitizeWikiSingleLine(entityId);
    if (!target) {
      return { removedLoops: 0, scrubbedSignals: 0, removedAnchors: 0 };
    }
    let removedLoops = 0;
    for (const [id, loop] of this.loopsById.entries()) {
      if (loop.entities.includes(target) || loop.title.includes(target)) {
        this.loopsById.delete(id);
        removedLoops += 1;
      }
    }
    let scrubbedSignals = 0;
    for (let i = this.recentSignals.length - 1; i >= 0; i -= 1) {
      const sig = this.recentSignals[i]!;
      if (sig.groundedEntities.includes(target) || sig.summary.includes(target)) {
        this.recentSignals.splice(i, 1);
        scrubbedSignals += 1;
      }
    }
    let removedAnchors = 0;
    for (const anchor of [...this.groundedAnchors]) {
      if (anchor.includes(target)) {
        this.groundedAnchors.delete(anchor);
        removedAnchors += 1;
      }
    }
    if (removedLoops > 0 || scrubbedSignals > 0 || removedAnchors > 0) {
      this.blackboardRevision += 1;
    }
    return { removedLoops, scrubbedSignals, removedAnchors };
  }

  /** Renders the L3 Hot World Blackboard strictly bounded to `<= 6 KiB`. */
  readBlackboard(maxBytes?: number): BlackboardSnapshot {
    return renderHotBlackboard({
      revision: this.blackboardRevision,
      updatedAt: this.nowFn().toISOString(),
      trustLevel: this.policy.trustLevel,
      presenceMode: this.presenceMode,
      budget: this.getAttentionBudgetSnapshot(),
      openLoops: [...this.loopsById.values()],
      recentSignals: this.recentSignals,
      ontologyAnchors: [...this.groundedAnchors],
      maxBytes,
    });
  }

  /**
   * Produces a canonical read-only `PluginCognitionHealthSnapshot` guaranteed to
   * satisfy `parsePluginCognitionHealthSnapshot` for Dashboard `<CognitionHealthPanel />`.
   */
  getHealthSnapshot(): PluginCognitionHealthSnapshot {
    const now = this.nowFn();
    const nowMs = now.getTime();
    this.rollUtcDay(now);

    const byStatus = {
      watching: 0,
      nudged: 0,
      waiting_human: 0,
      escalated: 0,
    };
    const activeLoops: OpenLoop[] = [];
    let overdueCount = 0;

    for (const loop of this.loopsById.values()) {
      if (loop.status === 'resolved' || loop.status === 'dismissed') continue;
      activeLoops.push(loop);
      byStatus[loop.status] += 1;
      if (loop.dueAt && Date.parse(loop.dueAt) < nowMs) {
        overdueCount += 1;
      }
    }

    const topItems: PluginCognitionTopLoopItem[] = activeLoops
      .slice(0, 20)
      .map((loop) => ({
        loopId: loop.loopId,
        kind: loop.kind,
        title: loop.title,
        status: loop.status,
        ...(loop.dueAt ? { dueAt: loop.dueAt } : {}),
      }));

    let wikiHealth: PluginCognitionHealthSnapshot['wikiHealth'] = {
      lintStatus: 'unknown',
      lintErrorCount: 0,
      indexLines: 0,
      indexBytes: 0,
      pendingInboxNotes: 0,
    };
    if (this.wikiRoot) {
      try {
        const lint = lintCompiledWiki(this.wikiRoot);
        let indexBytes = 0;
        try {
          const idxSt = lstatSync(join(this.wikiRoot, 'index.md'));
          if (!idxSt.isSymbolicLink() && idxSt.isFile()) {
            indexBytes = idxSt.size;
          }
        } catch {
          indexBytes = 0;
        }
        wikiHealth = {
          lintStatus: lint.ok ? 'pass' : 'fail',
          lintErrorCount: lint.errors.length,
          indexLines: lint.stats.indexLines,
          indexBytes,
          pendingInboxNotes: lint.stats.inboxNotes,
        };
      } catch {
        wikiHealth.lintStatus = 'unknown';
      }
    }

    const evaluated = this.acceptedCount + this.noisyCount;
    const precisionRate = evaluated > 0 ? this.acceptedCount / evaluated : undefined;

    return {
      schemaVersion: COGNITION_CONTRACT_SCHEMA_VERSION,
      observedAt: nowMs,
      trustLevel: this.policy.trustLevel,
      openLoops: {
        totalActive: activeLoops.length,
        byStatus,
        overdueCount,
        topItems,
      },
      wikiHealth,
      shadowMetrics: {
        windowDays: 7,
        ...(precisionRate !== undefined ? { precisionRate } : {}),
        quietDayFalseNudges: this.noisyCount,
        dailyBudgetUsed: this.nudgesUsedToday,
        dailyBudgetLimit: this.policy.dailyNudgeCap,
      },
      presence: {
        mode: this.presenceMode,
        deferringNudges: PRESENCE_DEFERRING_MODES.has(this.presenceMode),
        deferredCount: this.deferredCount,
        ...(this.presenceUpdatedAt ? { updatedAt: this.presenceUpdatedAt } : {}),
      },
      observationStream: {
        eventsIngested: this.eventsIngested,
        eventsDeduplicated: this.eventsDeduplicated,
        droppedReported: this.droppedReported,
        ...(this.lastDeliveryAt ? { lastDeliveryAt: this.lastDeliveryAt } : {}),
      },
    };
  }
}
