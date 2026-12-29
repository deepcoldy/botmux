import { AsyncLocalStorage } from 'node:async_hooks';
import { hostedTurnProvenance } from '../../../core/hosted-turn-provenance.js';
import type { EventDispatcher, WSConnectionStatus } from '@larksuiteoapi/node-sdk';
import type { LarkConnection } from './connection.js';
import { getLarkConnectionHealth, registerLarkConnectionHealth, type LarkConnectionHealth } from './connection-health.js';
import { clearLarkMonthlyQuotaHealth } from '../monthly-quota.js';
import { sdkDomain, type Brand } from '../lark-runtime-hosts.js';
import { normalizeOpenApiBaseUrl } from '../open-api-base-url.js';
import {
  normalizeHostedCredential,
  normalizeHostedGenerationState,
  type HostedCredentialProvider,
  type HostedGenerationProvider,
} from '../hosted/hosted-credential.js';
import {
  hostedCardResponse,
  HOSTED_LARK_CARD_EVENT_TYPE,
  type HostedLarkEnvelope,
  type ParsedHostedLarkEnvelope,
} from '../hosted/hosted-delivery.js';
import {
  hostedTunnelSnapshotConnected,
  type HostedTunnelStateSnapshot,
} from '../hosted/tunnel-state.js';

const HOSTED_CARD_MACHINE_BUDGET_MS = 2_200;
const HOSTED_CARD_OUTER_BUDGET_MS = 2_250;
const HOSTED_CARD_INNER_RESERVE_MS = 300;
const HOSTED_CARD_OUTER_RESERVE_MS = 50;
const HOSTED_RETRY_AFTER_MS = 500;
const HOSTED_CARD_TIMEOUT = Symbol('hosted-card-timeout');

export type HostedLarkDeliveryResult =
  | { status: 'accepted' | 'duplicate'; response?: Record<string, unknown> }
  | { status: 'conflict'; error: string }
  | { status: 'retry'; error: string; retryAfterMs: number };

interface HostedIngressObservation {
  duplicate: boolean;
  cardAckBudgetMs?: number;
  turnSourceRef?: string;
}

const ingressObservation = new AsyncLocalStorage<HostedIngressObservation>();

export function markHostedIngressDuplicate(): void {
  const current = ingressObservation.getStore();
  if (current) current.duplicate = true;
}

export function hostedIngressCardAckBudgetMs(): number | undefined {
  return ingressObservation.getStore()?.cardAckBudgetMs;
}

export function hostedIngressTurnSourceRef(): string | undefined {
  return ingressObservation.getStore()?.turnSourceRef;
}

/**
 * Run work that is not part of the current hosted delivery. An approver's grant
 * card click replays the requester's held message; that message must not
 * inherit the click's platform turn, which belongs to the approver.
 */
export function runOutsideHostedIngress<T>(work: () => T): T {
  return ingressObservation.exit(work);
}

export interface HostedConnectionOptions {
  appId: string;
  /** Exact hosted platform origin; snapshots for siblings are ignored. */
  platformUrl: string;
  eventDispatcher: EventDispatcher;
  credentialProvider?: HostedCredentialProvider;
  generationProvider?: HostedGenerationProvider;
  hostedBotId?: string;
  brand?: Brand;
  openApiBaseUrl?: string;
  lifecycle?: {
    onReady?: () => void;
    /**
     * Optional only for hosted data-path outages; direct WS callers pass no argument.
     * `connectedAnchor` is the last confirmed-connected state start, used by the
     * ingress tracker only when no frame/checkpoint boundary is available.
     */
    onReconnecting?: (outageSince?: number, connectedAnchor?: number) => void;
    onReconnected?: () => void;
    onRestarting?: () => void;
  };
  now?: () => number;
}

function retry(error: string): HostedLarkDeliveryResult {
  return { status: 'retry', error, retryAfterMs: HOSTED_RETRY_AFTER_MS };
}

function conflict(error = 'hosted_binding_changed'): HostedLarkDeliveryResult {
  return { status: 'conflict', error };
}

function pendingCardResult(): HostedLarkDeliveryResult {
  return {
    status: 'accepted',
    response: { toast: { type: 'info', content: '仍在处理，请稍后查看卡片更新' } },
  };
}

function innerEventAppId(event: Record<string, unknown>): unknown {
  const header = event.header;
  if (header && typeof header === 'object' && !Array.isArray(header)) {
    const appId = (header as Record<string, unknown>).app_id;
    if (appId !== undefined) return appId;
  }
  return event.app_id;
}

export class HostedConnection implements LarkConnection {
  private closed = false;
  private readonly platformUrl: string;
  private tunnelSnapshot?: HostedTunnelStateSnapshot;
  private everConnected = false;
  private readyNotified = false;
  private transportInterrupted = false;
  /** Timestamp of the start of the current/last confirmed-connected episode. */
  private connectedSince?: number;
  /** Whether an interrupt boundary was already forwarded for this episode. */
  private episodeBoundarySent = false;
  /** Earliest boundary timestamp forwarded in the current interrupt episode. */
  private episodeBoundarySince?: number;
  private activeDomain: string;
  private readonly startedAt: number;
  private lastInboundAt: number | null = null;
  private highestGeneration = 0;
  private highestLeaseEpoch = 0;
  private activeIncarnation?: string;
  private activeHostedBotId?: string;
  private deliveryTail: Promise<void> = Promise.resolve();
  private readonly unregisterHealth: () => void;
  private readonly health: LarkConnectionHealth;
  private readonly now: () => number;

  constructor(private readonly options: HostedConnectionOptions) {
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
    this.platformUrl = normalizeOpenApiBaseUrl(options.platformUrl);
    this.activeDomain = sdkDomain(options.brand ?? 'feishu', options.openApiBaseUrl);
    this.health = { state: 'connecting', since: this.startedAt, attempts: 0, lastInboundAt: null };
    this.unregisterHealth = registerLarkConnectionHealth(options.appId, () => ({ ...this.health }));
    hostedConnections.set(options.appId, this);
    // No synthetic ready edge: readiness must follow a real Dashboard snapshot.
    // Otherwise startup recovery can finish while the hosted platform is offline.
  }

  getActiveDomain(): string {
    return this.activeDomain;
  }

  switchDomain(nextDomain: string): boolean {
    if (this.closed) return false;
    const normalized = normalizeOpenApiBaseUrl(nextDomain);
    if (normalized === this.activeDomain) return false;
    // Domain changes affect OpenAPI clients, not the hosted ingress or its fence.
    this.activeDomain = normalized;
    return true;
  }

  getConnectionStatus(): WSConnectionStatus {
    const state = this.closed
      ? 'idle'
      : this.health.state === 'connected'
        ? 'connected'
        : this.health.state === 'connecting'
          ? 'connecting'
          : this.health.state === 'failed'
            ? 'failed'
            : 'reconnecting';
    return {
      state,
      reconnectAttempts: this.health.attempts,
      lastConnectTime: this.startedAt,
    };
  }

  applyTunnelState(snapshot: HostedTunnelStateSnapshot): 'applied' | 'stale' | 'wrong_platform' {
    if (this.closed) return 'stale';
    if (snapshot.platformUrl !== this.platformUrl) return 'wrong_platform';
    const previous = this.tunnelSnapshot;
    if (previous?.tunnelId === snapshot.tunnelId && snapshot.revision <= previous.revision) return 'stale';
    const missedTransition = !!previous && (previous.tunnelId !== snapshot.tunnelId
      || snapshot.revision > previous.revision + 1);
    const wasConnected = previous ? hostedTunnelSnapshotConnected(previous) : false;
    const connected = hostedTunnelSnapshotConnected(snapshot);
    this.tunnelSnapshot = snapshot;

    const contiguous = !missedTransition;

    if (!previous) {
      // A daemon can start long after the current tunnel. An initial online
      // snapshot drives only the ordinary startup onReady pass. An initial
      // offline snapshot must instead arm a startup outage so the first real
      // registered/connected edge cannot silently skip that recovery window.
      this.everConnected = connected;
      this.transportInterrupted = false;
      this.updateTunnelHealth(snapshot);
      if (connected) this.notifyTunnelConnected();
      else this.beginInterrupt(this.snapshotBoundary(snapshot) ?? this.startedAt);
      return 'applied';
    }

    if (!connected) {
      if (wasConnected) {
        // Fresh connected -> offline edge.
        this.markTunnelInterrupted(this.resolveInterruptBoundary(snapshot, contiguous));
      } else {
        // Offline -> offline: keep health current, but a later snapshot may reveal
        // an earlier control/data outage start; merge that earlier evidence (min).
        this.updateTunnelHealth(snapshot);
        this.forwardBoundary(this.snapshotBoundary(snapshot));
      }
      return 'applied';
    }

    if ((this.everConnected || this.transportInterrupted) && (!wasConnected || missedTransition)) {
      // If the disconnect POST was lost but a later connected replay arrived,
      // reconstruct the edge before recovery. Otherwise ingress-gap sees only a
      // no-op connected callback and has no outage window to scan.
      if (!this.transportInterrupted) {
        this.markTunnelInterrupted(this.resolveInterruptBoundary(snapshot, contiguous));
      } else {
        // Already interrupting: a recovery snapshot may carry earlier evidence.
        this.forwardBoundary(this.snapshotBoundary(snapshot));
      }
      this.notifyTunnelConnected();
      return 'applied';
    }

    this.everConnected = true;
    this.transportInterrupted = false;
    this.updateTunnelHealth(snapshot);
    return 'applied';
  }

  /** Earliest authoritative outage timestamp carried by a snapshot. */
  private snapshotBoundary(snapshot: HostedTunnelStateSnapshot): number | undefined {
    const authoritative = [snapshot.controlOutageSince, snapshot.dataOutageSince]
      .filter((x): x is number => typeof x === 'number');
    return authoritative.length ? Math.min(...authoritative) : undefined;
  }

  /**
   * Choose the boundary timestamp for an interrupt edge.
   *
   * A contiguous observed data outage with an explicit `dataOutageSince` keeps
   * that precise start (avoid widening a quiet bot's window to its old connected
   * anchor). In every ambiguous case (revision/tunnel gap, control-only disconnect
   * without a data T) use the earliest reliable evidence: the revealed data T and
   * the last confirmed-connected anchor. The anchor is immune to a late real-time
   * delivery advancing the mutable `lastInboundAt` after the hidden disconnect.
   */
  private resolveInterruptBoundary(
    snapshot: HostedTunnelStateSnapshot,
    contiguous: boolean,
  ): number | undefined {
    const { controlOutageSince: controlT, dataOutageSince: dataT } = snapshot;
    // The Dashboard-recorded control disconnect time is fixed in the payload and
    // therefore immune to health/delivery IPC reordering. It is precise enough to
    // suppress sub-2-minute blips even after a long connected episode; merge an
    // overlapping earlier data outage start.
    if (controlT !== undefined) {
      return dataT !== undefined ? Math.min(controlT, dataT) : controlT;
    }
    // Older Dashboard without controlOutageSince: a contiguous pure-data edge keeps
    // its precise data T. Control-only edges and ambiguous gaps stay conservative
    // with the ordering-immune connected anchor, merging a revealed earlier data T.
    if (contiguous && dataT !== undefined) return dataT;
    const evidence = [dataT, this.connectedSince].filter((x): x is number => typeof x === 'number');
    return evidence.length ? Math.min(...evidence) : undefined;
  }

  /**
   * Forward an outage boundary to the dispatcher. The first edge always notifies
   * (it also re-arms primary recovery); later evidence is forwarded only when it
   * widens the window (strictly earlier), so redundant snapshots do not abort a
   * running backfill. `connectedAnchor` is the last confirmed-connected start and
   * is only used by the dispatcher when no frame/checkpoint boundary exists.
   */
  private forwardBoundary(since: number | undefined): void {
    const anchor = this.connectedSince;
    if (!this.episodeBoundarySent) {
      this.episodeBoundarySent = true;
      this.episodeBoundarySince = since;
      this.options.lifecycle?.onReconnecting?.(since, anchor);
      return;
    }
    if (since !== undefined
      && (this.episodeBoundarySince === undefined || since < this.episodeBoundarySince)) {
      this.episodeBoundarySince = since;
      this.options.lifecycle?.onReconnecting?.(since, anchor);
    }
  }

  /** First interrupt edge for an episode that had no prior connected snapshot. */
  private beginInterrupt(outageSince?: number): void {
    this.transportInterrupted = true;
    this.health.attempts += 1;
    this.updateTunnelHealth({ state: 'reconnecting', dataState: 'reconnecting', dataOutageSince: outageSince });
    this.forwardBoundary(outageSince);
  }

  private notifyTunnelConnected(): void {
    if (this.closed) return;
    this.everConnected = true;
    this.transportInterrupted = false;
    this.connectedSince = this.now();
    // Recovery closes the interrupt episode; a later outage starts fresh.
    this.episodeBoundarySent = false;
    this.episodeBoundarySince = undefined;
    if (this.tunnelSnapshot) this.updateTunnelHealth(this.tunnelSnapshot);
    if (!this.readyNotified) {
      this.readyNotified = true;
      this.options.lifecycle?.onReady?.();
    } else {
      this.options.lifecycle?.onReconnected?.();
    }
  }

  private markTunnelInterrupted(outageSince?: number): void {
    if (!this.transportInterrupted) {
      this.transportInterrupted = true;
      this.health.attempts += 1;
      this.updateTunnelHealth({ state: 'reconnecting', dataState: 'reconnecting', dataOutageSince: outageSince });
    }
    this.forwardBoundary(outageSince);
  }

  private updateTunnelHealth(
    snapshot: Pick<HostedTunnelStateSnapshot, 'state' | 'dataState' | 'dataOutageSince'>,
  ): void {
    const connected = hostedTunnelSnapshotConnected(snapshot);
    const state: LarkConnectionHealth['state'] = connected
      ? 'connected'
      : snapshot.state === 'disconnected'
        ? 'disconnected'
        : snapshot.state === 'connecting' && !this.everConnected && !this.transportInterrupted
          ? 'connecting'
          : 'reconnecting';
    if (this.health.state !== state) {
      this.health.state = state;
      this.health.since = this.now();
    }
    if (connected) {
      this.everConnected = true;
      this.health.attempts = Math.max(1, this.health.attempts);
    }
  }

  close(_options?: { force?: boolean }): void {
    if (this.closed) return;
    this.closed = true;
    this.health.state = 'disconnected';
    this.health.since = this.now();
    this.unregisterHealth();
    if (!getLarkConnectionHealth(this.options.appId)) clearLarkMonthlyQuotaHealth(this.options.appId);
    if (hostedConnections.get(this.options.appId) === this) hostedConnections.delete(this.options.appId);
  }

  deliver(parsed: ParsedHostedLarkEnvelope): Promise<HostedLarkDeliveryResult> {
    const { envelope } = parsed;
    const card = envelope.eventType === HOSTED_LARK_CARD_EVENT_TYPE;
    let expired = false;
    let timer: NodeJS.Timeout | undefined;
    const timeout = card
      ? new Promise<typeof HOSTED_CARD_TIMEOUT>(resolve => {
          const budget = Math.max(0, Math.min(
            HOSTED_CARD_OUTER_BUDGET_MS,
            envelope.deadlineAt - this.now() - HOSTED_CARD_OUTER_RESERVE_MS,
          ));
          timer = setTimeout(() => {
            expired = true;
            resolve(HOSTED_CARD_TIMEOUT);
          }, budget);
        })
      : undefined;
    // Serialize binding fences and dispatcher starts, not business completion.
    // Durable ordering remains owned by enqueuePrimaryInArrivalOrder; a hung
    // enqueue must not prevent a later card from reaching its deadline fallback.
    const started = this.deliveryTail.then(() => this.startDelivery(parsed, () => expired));
    this.deliveryTail = started.then(() => undefined, () => undefined);
    const completion = started.then(start => start.completion);
    if (!timeout) return completion;
    return Promise.race([completion, timeout])
      .then(result => result === HOSTED_CARD_TIMEOUT ? pendingCardResult() : result)
      .catch(() => pendingCardResult())
      .finally(() => {
        if (timer) clearTimeout(timer);
      });
  }

  private async currentBinding(envelope: HostedLarkEnvelope): Promise<HostedLarkDeliveryResult | undefined> {
    try {
      const provider = this.options.credentialProvider
        ?? (() => { throw new Error('Hosted credential provider is not configured'); });
      const credential = normalizeHostedCredential(await provider());
      const hostedBotId = this.options.hostedBotId ?? credential.hostedBotId;
      if (!hostedBotId || (this.options.hostedBotId && credential.hostedBotId
        && this.options.hostedBotId !== credential.hostedBotId)) return conflict();
      const generation = this.options.generationProvider
        ? normalizeHostedGenerationState(await this.options.generationProvider())
        : normalizeHostedGenerationState(credential);
      if (envelope.appId !== this.options.appId
        || envelope.hostedBotId !== hostedBotId
        || String(envelope.generation) !== String(generation.generation)
        || String(envelope.incarnation) !== String(generation.incarnation)) return conflict();
      if (envelope.generation < this.highestGeneration
        || (envelope.generation === this.highestGeneration
          && (String(envelope.incarnation) !== this.activeIncarnation
            || envelope.hostedBotId !== this.activeHostedBotId
            || envelope.leaseEpoch < this.highestLeaseEpoch))) return conflict();
      const eventAppId = innerEventAppId(envelope.event);
      if (eventAppId !== undefined && eventAppId !== this.options.appId) return conflict('hosted_event_app_mismatch');
      if (envelope.generation > this.highestGeneration) this.highestLeaseEpoch = 0;
      this.highestGeneration = envelope.generation;
      this.highestLeaseEpoch = envelope.leaseEpoch;
      this.activeIncarnation = String(envelope.incarnation);
      this.activeHostedBotId = envelope.hostedBotId;
      return undefined;
    } catch {
      return retry('hosted_binding_unavailable');
    }
  }

  private async startDelivery(
    parsed: ParsedHostedLarkEnvelope,
    isExpired: () => boolean,
  ): Promise<{ completion: Promise<HostedLarkDeliveryResult> }> {
    const immediate = (result: HostedLarkDeliveryResult) => ({ completion: Promise.resolve(result) });
    if (this.closed) return immediate(retry('hosted_connection_closed'));
    this.lastInboundAt = this.now();
    this.health.lastInboundAt = this.lastInboundAt;
    const { envelope } = parsed;
    const card = envelope.eventType === HOSTED_LARK_CARD_EVENT_TYPE;
    if (card && (isExpired() || envelope.deadlineAt <= this.now())) return immediate(pendingCardResult());
    const bindingError = await this.currentBinding(envelope);
    if (bindingError) return immediate(bindingError);
    if (this.closed) return immediate(retry('hosted_connection_closed'));
    if (card && (isExpired() || envelope.deadlineAt <= this.now())) return immediate(pendingCardResult());
    let turnSourceRef: string | undefined;
    if (envelope.turnProof && envelope.turnGrantId && envelope.eventId) {
      try {
        turnSourceRef = hostedTurnProvenance.capture({
          appId: envelope.appId,
          eventId: envelope.eventId,
          eventType: envelope.eventType,
          ...(envelope.messageId ? { messageId: envelope.messageId } : {}),
          bodySha256: envelope.bodySha256,
          generation: envelope.generation,
          incarnation: envelope.incarnation,
          turnProof: envelope.turnProof,
          turnGrantId: envelope.turnGrantId,
        });
      } catch {
        // Invalid/incomplete source identity removes credential authority only;
        // the authenticated ordinary event keeps its existing UI behavior.
      }
    }
    const observation: HostedIngressObservation = { duplicate: false, ...(turnSourceRef ? { turnSourceRef } : {}) };
    if (card) {
      observation.cardAckBudgetMs = Math.max(0, Math.min(
        HOSTED_CARD_MACHINE_BUDGET_MS,
        envelope.deadlineAt - this.now() - HOSTED_CARD_INNER_RESERVE_MS,
      ));
    }
    const work = ingressObservation.run(observation, () => {
      try {
        return Promise.resolve(this.options.eventDispatcher.invoke(envelope.event, { needCheck: false }));
      } catch (error) {
        return Promise.reject(error);
      }
    });
    return { completion: this.settleDelivery(work, envelope, observation) };
  }

  private async settleDelivery(
    work: Promise<unknown>,
    envelope: HostedLarkEnvelope,
    observation: HostedIngressObservation,
  ): Promise<HostedLarkDeliveryResult> {
    if (envelope.eventType !== HOSTED_LARK_CARD_EVENT_TYPE) {
      try {
        await work;
        return { status: observation.duplicate ? 'duplicate' : 'accepted' };
      } catch {
        return retry('hosted_event_dispatch_unavailable');
      }
    }
    try {
      return { status: 'accepted', response: hostedCardResponse(await work) };
    } catch {
      return pendingCardResult();
    }
  }
}

const hostedConnections = new Map<string, HostedConnection>();

/** Daemon IPC entry: versioned Dashboard health for this exact hosted origin. */
export function updateHostedLarkTunnelState(
  appId: string,
  snapshot: HostedTunnelStateSnapshot,
): 'applied' | 'stale' | 'wrong_platform' | 'not_found' {
  const connection = hostedConnections.get(appId);
  return connection ? connection.applyTunnelState(snapshot) : 'not_found';
}

/** Daemon IPC entry: the Dashboard has already verified the signed HTTP bytes. */
export function deliverHostedLarkEnvelope(
  appId: string,
  parsed: ParsedHostedLarkEnvelope,
): Promise<HostedLarkDeliveryResult> {
  const connection = hostedConnections.get(appId);
  return connection ? connection.deliver(parsed) : Promise.resolve(retry('hosted_ingress_not_ready'));
}

export function startHostedLarkConnection(options: HostedConnectionOptions): HostedConnection {
  return new HostedConnection(options);
}
