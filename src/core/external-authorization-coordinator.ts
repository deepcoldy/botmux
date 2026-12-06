import { randomUUID } from 'node:crypto';
import type { DaemonSession } from './types.js';
import {
  externalActorAuthorizationPollMs,
  externalActorAuthorizationWaitMs,
  type ExternalActor,
  type ExternalActorAuthorizationConfig,
  type ExternalActorAuthorizer,
} from '../services/external-actor-authorizer.js';
import {
  ExternalAuthorizationCardStore,
  type ExternalAuthorizationCardRecord,
} from '../services/external-authorization-card-store.js';
import {
  ExternalActorHeldStore,
  HELD_ACTOR_MESSAGE_TTL_MS,
} from '../services/external-actor-held-store.js';
import { ExternalAuthorizationWaitStore, type ExternalAuthorizationWait } from '../services/external-authorization-wait-store.js';
import type { ExternalAuthorizationStateOptions } from '../services/external-authorization-state.js';
import { createExternalAuthorizationWatch } from './external-authorization-wait-watch.js';
import { failedTurnCaller } from './failed-turn-recovery.js';
import { logger } from '../utils/logger.js';

export type ExternalActorGateResult = 'pass' | 'park' | 'retry';

export interface ExternalAuthorizationCardTransport {
  render(record: ExternalAuthorizationCardRecord): string;
  send(person: ExternalActor, anchor: string, card: string, uuid: string): Promise<string>;
  update(person: ExternalActor, messageId: string, card: string): Promise<void>;
  notifyRaw(person: ExternalActor, data: Record<string, unknown>, kind: 'delivery_failed' | 'full' | 'expired'): Promise<void>;
}

export interface ExternalAuthorizationCoordinatorDeps {
  larkAppId: string;
  authorizer: ExternalActorAuthorizer;
  config?: ExternalActorAuthorizationConfig;
  state: ExternalAuthorizationStateOptions;
  transport: ExternalAuthorizationCardTransport;
  replayMessage(data: Record<string, unknown>, input: { larkAppId: string; messageId: string }): Promise<void>;
  setIngressHold(person: ExternalActor, anchor: string, until: number | undefined): void;
  isLocal(ds: DaemonSession): boolean;
  ownsSession(ds: DaemonSession): boolean;
  ensureOwner(ds: DaemonSession): Promise<boolean>;
  reattachWorker(ds: DaemonSession, stillWaiting: () => boolean): Promise<void>;
  beginWait(ds: DaemonSession, wait: ExternalAuthorizationWait, turnIds: readonly string[]): void;
  settleWait(ds: DaemonSession, wait: ExternalAuthorizationWait, turnIds: readonly string[], result: 'submitted' | 'expired' | 'authorized_without_continuation' | 'dispatch_unknown', stillCurrent: () => boolean): Promise<void>;
  now?: () => number;
}

export class ExternalAuthorizationCoordinator {
  readonly cards: ExternalAuthorizationCardStore;
  readonly held: ExternalActorHeldStore;
  readonly waits: ExternalAuthorizationWaitStore;
  private readonly watch: ReturnType<typeof createExternalAuthorizationWatch>;
  private readonly now: () => number;
  private readonly rawTimers = new Map<string, NodeJS.Timeout>();
  private readonly ingressAnchors = new Map<string, Set<string>>();
  private readonly ingressSyncs = new Map<string, Promise<void>>();
  private readonly checks = new Map<string, Promise<boolean>>();
  private readonly expirations = new Map<string, Promise<void>>();
  private readonly settlements = new Map<string, Promise<void>>();
  private readonly begins = new Map<string, Promise<ExternalAuthorizationCardRecord | undefined>>();
  private active = true;

  get larkAppId(): string { return this.deps.larkAppId; }

  constructor(private readonly deps: ExternalAuthorizationCoordinatorDeps) {
    this.now = deps.now ?? Date.now;
    this.cards = new ExternalAuthorizationCardStore(deps.state, this.now);
    this.held = new ExternalActorHeldStore(deps.state, this.now);
    this.waits = new ExternalAuthorizationWaitStore(deps.state, this.now);
    this.watch = createExternalAuthorizationWatch({
      store: this.waits,
      isLocal: deps.isLocal,
      ownsSession: deps.ownsSession,
      ensureOwner: deps.ensureOwner,
      readDone: async (_ds, wait) => {
        const completed = (record: ExternalAuthorizationCardRecord | undefined): boolean => !!record
          && (record.generation === wait.cardGeneration
            ? record.state === 'done'
            : record.completedGenerations?.includes(wait.cardGeneration) === true);
        const current = await this.cards.read(this.person(wait.openId));
        if (completed(current)) return true;
        await this.checkNow(this.person(wait.openId));
        const latest = await this.cards.read(this.person(wait.openId));
        return completed(latest);
      },
      reattachWorker: deps.reattachWorker,
      begin: deps.beginWait,
      settle: deps.settleWait,
      warn: (ds, error) => logger.warn(`[external-authorization] wait ${ds.session.sessionId.slice(0, 8)} failed: ${error instanceof Error ? error.message : String(error)}`),
      now: this.now,
      pollMs: externalActorAuthorizationPollMs(deps.config),
    });
  }

  private person(openId: string): ExternalActor {
    return { larkAppId: this.deps.larkAppId, openId };
  }

  private async syncIngressHolds(person: ExternalActor): Promise<void> {
    const previous = this.ingressSyncs.get(person.openId) ?? Promise.resolve();
    const job = previous.catch(() => undefined).then(async () => {
      const record = await this.held.read(person);
      const deadlines = new Map<string, number>();
      for (const message of record?.messages ?? []) {
        if (!message.anchor) continue;
        const until = message.heldAt + HELD_ACTOR_MESSAGE_TTL_MS;
        deadlines.set(message.anchor, Math.max(deadlines.get(message.anchor) ?? 0, until));
      }
      const anchors = this.ingressAnchors.get(person.openId) ?? new Set<string>();
      for (const anchor of anchors) {
        if (!deadlines.has(anchor)) this.deps.setIngressHold(person, anchor, undefined);
      }
      for (const [anchor, until] of deadlines) this.deps.setIngressHold(person, anchor, until);
      if (deadlines.size) this.ingressAnchors.set(person.openId, new Set(deadlines.keys()));
      else this.ingressAnchors.delete(person.openId);
    });
    this.ingressSyncs.set(person.openId, job);
    try {
      await job;
    } finally {
      if (this.ingressSyncs.get(person.openId) === job) this.ingressSyncs.delete(person.openId);
    }
  }

  private actorFromData(data: Record<string, unknown>): ExternalActor | undefined {
    const sender = data.sender && typeof data.sender === 'object' && !Array.isArray(data.sender)
      ? data.sender as Record<string, unknown> : undefined;
    const senderId = sender?.sender_id && typeof sender.sender_id === 'object' && !Array.isArray(sender.sender_id)
      ? sender.sender_id as Record<string, unknown> : undefined;
    return sender?.sender_type === 'user' && typeof senderId?.open_id === 'string' && senderId.open_id
      ? this.person(senderId.open_id) : undefined;
  }

  private messageId(data: Record<string, unknown>): string | undefined {
    const message = data.message && typeof data.message === 'object' && !Array.isArray(data.message)
      ? data.message as Record<string, unknown> : undefined;
    return typeof message?.message_id === 'string' && message.message_id ? message.message_id : undefined;
  }

  private authorizedReplayState(
    data: Record<string, unknown>,
    card: ExternalAuthorizationCardRecord | undefined,
  ): 'none' | 'pass' | 'expired' | 'stale' {
    const marker = data.__externalAuthorizationReplay;
    if (marker === undefined) return 'none';
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return 'expired';
    const value = marker as Record<string, unknown>;
    if (typeof value.expiresAt !== 'number' || !Number.isFinite(value.expiresAt)
      || this.now() >= value.expiresAt) return 'expired';
    return card?.state === 'done' && value.larkAppId === this.deps.larkAppId
      && value.openId === card.openId && value.cardGeneration === card.generation
      ? 'pass' : 'stale';
  }

  async gate(data: Record<string, unknown>, anchor: string): Promise<ExternalActorGateResult> {
    if (!this.active) return 'retry';
    const person = this.actorFromData(data);
    const messageId = this.messageId(data);
    if (!person || !messageId) return 'retry';
    await this.expireRaw(person);
    const existingCard = await this.cards.read(person);
    const replay = this.authorizedReplayState(data, existingCard);
    if (replay === 'pass') return 'pass';
    // An expired replay is never reinterpreted as a fresh inbound request.
    if (replay === 'expired') return 'park';
    if (replay === 'stale') {
      const { __externalAuthorizationReplay: _stale, ...current } = data;
      data = current;
    }
    let held = await this.held.read(person);
    if (held?.messages.length) {
      const generation = existingCard?.generation ?? held.cardGeneration;
      if (held.cardGeneration !== generation) {
        held = await this.held.rehome(person, generation);
      }
      const put = await this.held.put(person, generation, data, anchor);
      if (put === 'full' || put === 'oversized') {
        await this.deps.transport.notifyRaw(person, data, 'full').catch(() => undefined);
        return 'park';
      }
      await this.syncIngressHolds(person);
      await this.ensureCard(person, `ingress:${anchor}`, false, generation);
      this.scheduleRaw(person, true);
      return 'park';
    }
    if (await this.checkOnly(person, true)) {
      await this.afterAuthorized(person);
      return 'pass';
    }
    const card = await this.ensureCard(person, `ingress:${anchor}`, existingCard?.state === 'done');
    if (!card) {
      await this.deps.transport.notifyRaw(person, data, 'delivery_failed').catch(() => undefined);
      return 'retry';
    }
    const put = await this.held.put(person, card.generation, data, anchor);
    if (put === 'full' || put === 'oversized') {
      await this.deps.transport.notifyRaw(person, data, 'full').catch(() => undefined);
      return 'park';
    }
    // Close the authorize-versus-park race. If authorization completed while
    // the payload was being stored, the replay loop can claim it immediately.
    await this.syncIngressHolds(person);
    void this.checkNow(person).catch(() => undefined);
    this.scheduleRaw(person);
    return 'park';
  }

  private async checkOnly(person: ExternalActor, force: boolean): Promise<boolean> {
    if (!force) {
      const current = await this.cards.read(person);
      if (current?.state === 'done') return true;
    }
    const existing = this.checks.get(person.openId);
    if (existing) return existing;
    const job = (async () => {
      const before = await this.cards.read(person);
      const result = await this.deps.authorizer.check(person);
      if (result !== 'valid') return false;
      if (before) {
        const done = await this.cards.settleDone(person, before.generation);
        if (done) await this.refresh(done);
      }
      return true;
    })();
    this.checks.set(person.openId, job);
    try {
      return await job;
    } catch {
      return false;
    } finally {
      if (this.checks.get(person.openId) === job) this.checks.delete(person.openId);
    }
  }

  private async afterAuthorized(person: ExternalActor): Promise<void> {
    const existing = this.settlements.get(person.openId);
    if (existing) return existing;
    const job = (async () => {
      const card = await this.cards.read(person);
      if (card?.state === 'done') {
        await this.held.rehome(person, card.generation);
        await this.replayHeld(person, card.generation);
      }
      this.watch.nudge(person);
    })();
    this.settlements.set(person.openId, job);
    try {
      await job;
    } finally {
      if (this.settlements.get(person.openId) === job) this.settlements.delete(person.openId);
    }
  }

  private async expireRaw(person: ExternalActor): Promise<void> {
    const existing = this.expirations.get(person.openId);
    if (existing) return existing;
    const job = this.expireRawNow(person);
    this.expirations.set(person.openId, job);
    try {
      await job;
    } finally {
      if (this.expirations.get(person.openId) === job) this.expirations.delete(person.openId);
    }
  }

  private async expireRawNow(person: ExternalActor): Promise<void> {
    const current = await this.held.read(person);
    const expired = current?.messages.filter(message => this.now() - message.heldAt >= HELD_ACTOR_MESSAGE_TTL_MS) ?? [];
    for (const message of expired) {
      try {
        await this.deps.transport.notifyRaw(person, message.data, 'expired');
        if (await this.held.ackExpired(person, message.messageId, message.heldAt)) {
          await this.syncIngressHolds(person);
        }
      } catch { /* retain the payload and retry its only resend notice */ }
    }
  }

  async checkNow(person: ExternalActor): Promise<boolean> {
    if (!this.active) return false;
    await this.expireRaw(person);
    const valid = await this.checkOnly(person, true);
    if (valid) await this.afterAuthorized(person);
    return valid;
  }

  private scheduleRaw(person: ExternalActor, soon = false): void {
    if (!this.active) return;
    const previous = this.rawTimers.get(person.openId);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      this.rawTimers.delete(person.openId);
      void this.checkNow(person).catch(() => undefined).finally(async () => {
        if (!this.active) return;
        const current = await this.held.read(person).catch(() => undefined);
        if (current?.messages.some(message => this.now() - message.heldAt < HELD_ACTOR_MESSAGE_TTL_MS)) this.scheduleRaw(person);
      });
    }, soon ? 0 : externalActorAuthorizationPollMs(this.deps.config));
    timer.unref?.();
    this.rawTimers.set(person.openId, timer);
  }

  private async replayHeld(person: ExternalActor, cardGeneration: string): Promise<void> {
    const claimId = randomUUID();
    const messages = await this.held.claim(person, cardGeneration, claimId);
    for (const message of messages) {
      if (this.now() - message.heldAt >= HELD_ACTOR_MESSAGE_TTL_MS) {
        try {
          await this.deps.transport.notifyRaw(person, message.data, 'expired');
        } catch {
          return; // no ACK: the next recovery retries the notice
        }
        if (await this.held.ack(person, claimId, message.messageId)) await this.syncIngressHolds(person);
        continue;
      }
      const data = {
        ...message.data,
        __externalAuthorizationReplay: {
          larkAppId: person.larkAppId,
          openId: person.openId,
          cardGeneration,
          expiresAt: message.heldAt + HELD_ACTOR_MESSAGE_TTL_MS,
        },
      };
      try {
        await this.deps.replayMessage(data, { larkAppId: person.larkAppId, messageId: message.messageId });
      } catch {
        // Claimed payloads survive process loss and are reclaimed on restore.
        return;
      }
      if (await this.held.ack(person, claimId, message.messageId)) await this.syncIngressHolds(person);
    }
  }

  /** Send or reuse a private card. Placeholder refs are replaced after Lark
   * accepts the real message; they are never clickable or patchable. */
  private async ensureCard(
    person: ExternalActor,
    anchor: string,
    forceNew: boolean,
    generation?: string,
  ): Promise<ExternalAuthorizationCardRecord | undefined> {
    const current = await this.cards.read(person);
    if (generation && current?.generation === generation && current.cards.some(ref => ref.anchor === anchor && !ref.messageId.startsWith('pending-'))) return current;
    if (!forceNew && current && current.state !== 'done' && current.cards.some(ref => ref.anchor === anchor && !ref.messageId.startsWith('pending-'))) return current;
    const placeholder = `pending-${randomUUID()}`;
    const draft = await this.cards.addCard(person, { messageId: placeholder, anchor }, forceNew);
    if (generation && draft.generation !== generation) return draft;
    try {
      const messageId = await this.deps.transport.send(
        person,
        anchor,
        this.deps.transport.render(draft),
        `external-authorization:${person.larkAppId}:${person.openId}:${anchor}:${draft.generation}`,
      );
      const attached = await this.cards.attachDelivered(person, draft.generation, placeholder, { messageId, anchor });
      if (attached) return attached;
      // The generation changed while Lark was accepting this message. Never
      // mutate the newer registry with stale content. First redraw the late
      // visible card as the current generation, then append its reference.
      const latest = await this.cards.read(person);
      if (!latest) return undefined;
      await this.deps.transport.update(person, messageId, this.deps.transport.render(latest));
      return await this.cards.attachDelivered(person, latest.generation, undefined, { messageId, anchor });
    } catch {
      return undefined;
    }
  }

  private async refresh(record: ExternalAuthorizationCardRecord): Promise<void> {
    for (const ref of record.cards) {
      if (ref.messageId.startsWith('pending-')) continue;
      try {
        await this.deps.transport.update(this.person(record.openId), ref.messageId, this.deps.transport.render(record));
      } catch { /* one stale copy never blocks the other topics */ }
    }
  }

  async cardForAction(input: { openId: string; messageId: string; generation: string }): Promise<ExternalAuthorizationCardRecord | undefined> {
    const record = await this.cards.read(this.person(input.openId));
    return record?.generation === input.generation && record.cards.some(ref => ref.messageId === input.messageId)
      ? record : undefined;
  }

  async beginFromCard(record: ExternalAuthorizationCardRecord): Promise<ExternalAuthorizationCardRecord | undefined> {
    const person = this.person(record.openId);
    const existing = this.begins.get(record.generation);
    if (existing) return existing;
    const job = (async () => {
      const result = await this.deps.authorizer.begin(person);
      if (result.kind === 'not_needed') {
        const done = await this.cards.settleDone(person, record.generation);
        if (done) await this.refresh(done);
        await this.afterAuthorized(person);
        return done;
      }
      const next = await this.cards.completeBegin(person, record.generation, result);
      if (next) await this.refresh(next);
      return next;
    })();
    this.begins.set(record.generation, job);
    try {
      return await job;
    } finally {
      if (this.begins.get(record.generation) === job) this.begins.delete(record.generation);
    }
  }

  async checkFromCard(record: ExternalAuthorizationCardRecord): Promise<ExternalAuthorizationCardRecord | undefined> {
    await this.checkNow(this.person(record.openId));
    return this.cards.read(this.person(record.openId));
  }

  async requestTurnAuthorization(ds: DaemonSession, turnId: string): Promise<'sent' | 'not_sent'> {
    if (!this.active || ds.authorizationContinuation?.turnId === turnId) return 'not_sent';
    const caller = failedTurnCaller(ds, turnId, { includeRecordedCaller: true });
    if (!caller || caller.senderType !== 'user' || caller.requestLarkAppId !== this.deps.larkAppId
      || !caller.requestUserOpenId) return 'not_sent';
    const person = this.person(caller.requestUserOpenId);
    const current = await this.cards.read(person);
    const card = await this.ensureCard(person, `session:${ds.session.sessionId}`, current?.state === 'done');
    if (!card) return 'not_sent';
    this.watch.register(ds, {
      larkAppId: this.deps.larkAppId,
      openId: person.openId,
      cardGeneration: card.generation,
      turnId,
      until: this.now() + externalActorAuthorizationWaitMs(this.deps.config),
    });
    return 'sent';
  }

  async restoreSession(ds: DaemonSession): Promise<void> {
    if (this.active) await this.watch.restore(ds);
  }

  async recoverHeld(): Promise<void> {
    if (!this.active) return;
    const people = await this.held.listPeople(this.deps.larkAppId);
    for (const person of people) {
      await this.syncIngressHolds(person);
      this.scheduleRaw(person, true);
    }
  }

  async tickSessionForTest(ds: DaemonSession): Promise<void> {
    await this.watch.tickSession(ds);
  }

  close(): void {
    this.active = false;
    this.watch.dispose();
    for (const [openId, anchors] of this.ingressAnchors) {
      for (const anchor of anchors) this.deps.setIngressHold(this.person(openId), anchor, undefined);
    }
    this.ingressAnchors.clear();
    for (const timer of this.rawTimers.values()) clearTimeout(timer);
    this.rawTimers.clear();
  }
}
