import { AsyncLocalStorage } from 'node:async_hooks';
import { hostedTurnProvenance } from '../../../core/hosted-turn-provenance.js';
import type { EventDispatcher, WSConnectionStatus } from '@larksuiteoapi/node-sdk';
import type { LarkConnection } from './connection.js';
import { registerLarkConnectionHealth, type LarkConnectionHealth } from './connection-health.js';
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

export interface HostedConnectionOptions {
  appId: string;
  eventDispatcher: EventDispatcher;
  credentialProvider?: HostedCredentialProvider;
  generationProvider?: HostedGenerationProvider;
  hostedBotId?: string;
  brand?: Brand;
  openApiBaseUrl?: string;
  lifecycle?: {
    onReady?: () => void;
    onReconnecting?: () => void;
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
    this.activeDomain = sdkDomain(options.brand ?? 'feishu', options.openApiBaseUrl);
    this.health = { state: 'connected', since: this.startedAt, attempts: 1, lastInboundAt: null };
    this.unregisterHealth = registerLarkConnectionHealth(options.appId, () => ({ ...this.health }));
    hostedConnections.set(options.appId, this);
    // The local ingress listener is ready synchronously. Platform registration
    // controls whether deliveries arrive; no local Feishu socket is constructed.
    queueMicrotask(() => {
      if (!this.closed) options.lifecycle?.onReady?.();
    });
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
    return {
      state: this.closed ? 'idle' : 'connected',
      reconnectAttempts: 0,
      lastConnectTime: this.startedAt,
    };
  }

  close(_options?: { force?: boolean }): void {
    if (this.closed) return;
    this.closed = true;
    this.health.state = 'disconnected';
    this.health.since = this.now();
    this.unregisterHealth();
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
