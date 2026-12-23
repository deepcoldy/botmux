import type { ExternalActor } from './external-actor-authorizer.js';
import type { DurableJson } from './durable-coordination.js';
import {
  boundedId,
  externalAuthorizationRecord,
  externalAuthorizationStateKey,
  jsonObject,
  listExternalAuthorizationStateKeys,
  mutateExternalAuthorizationState,
  type ExternalAuthorizationStateOptions,
} from './external-authorization-state.js';

export const MAX_HELD_ACTOR_MESSAGES = 10;
export const MAX_HELD_ACTOR_MESSAGE_BYTES = 64 * 1024;
export const HELD_ACTOR_MESSAGE_TTL_MS = 24 * 60 * 60_000;

export interface HeldActorMessage {
  messageId: string;
  heldAt: number;
  data: Record<string, unknown>;
  anchor?: string;
  claimId?: string;
}

export interface HeldActorRecord {
  larkAppId: string;
  openId: string;
  cardGeneration: string;
  messages: HeldActorMessage[];
}

function parseMessage(value: unknown): HeldActorMessage | undefined {
  const raw = jsonObject(value);
  const data = jsonObject(raw?.data);
  if (!boundedId(raw?.messageId, 256) || typeof raw.heldAt !== 'number'
    || !Number.isFinite(raw.heldAt) || !data) return undefined;
  try {
    if (Buffer.byteLength(JSON.stringify(data), 'utf8') > MAX_HELD_ACTOR_MESSAGE_BYTES) return undefined;
  } catch {
    return undefined;
  }
  return {
    messageId: raw.messageId,
    heldAt: raw.heldAt,
    data,
    ...(typeof raw.anchor === 'string' && raw.anchor.length > 0 && raw.anchor.length <= 512 ? { anchor: raw.anchor } : {}),
    ...(boundedId(raw.claimId, 64) ? { claimId: raw.claimId } : {}),
  };
}

export function parseHeldActorRecord(
  value: unknown,
  larkAppId: string,
  openId: string,
): HeldActorRecord | undefined {
  const raw = jsonObject(value);
  if (raw?.version !== 1 || raw.type !== 'botmux.external-actor-held'
    || raw.larkAppId !== larkAppId || raw.openId !== openId
    || !boundedId(raw.cardGeneration, 64) || !Array.isArray(raw.messages)) return undefined;
  const messages = raw.messages.map(parseMessage).filter((message): message is HeldActorMessage => !!message)
    .slice(-MAX_HELD_ACTOR_MESSAGES);
  return { larkAppId, openId, cardGeneration: raw.cardGeneration, messages };
}

function serialized(record: HeldActorRecord): DurableJson {
  return externalAuthorizationRecord('botmux.external-actor-held', {
    larkAppId: record.larkAppId,
    openId: record.openId,
    cardGeneration: record.cardGeneration,
    messages: record.messages,
  });
}

export type HeldMessagePut = 'held' | 'duplicate' | 'full' | 'oversized';

export class ExternalActorHeldStore {
  constructor(
    private readonly options: ExternalAuthorizationStateOptions,
    private readonly now: () => number = Date.now,
  ) {}

  key(person: ExternalActor): string {
    return externalAuthorizationStateKey('held', person.larkAppId, person.openId);
  }

  async read(person: ExternalActor): Promise<HeldActorRecord | undefined> {
    const value = await this.options.store.readAuxiliaryState(this.key(person));
    return parseHeldActorRecord(value?.value, person.larkAppId, person.openId);
  }

  private mutate<T>(person: ExternalActor, update: (
    current: HeldActorRecord | undefined,
  ) => { record?: HeldActorRecord; result: T }): Promise<T> {
    return mutateExternalAuthorizationState(this.options, this.key(person), value => {
      const next = update(parseHeldActorRecord(value, person.larkAppId, person.openId));
      return { ...(next.record ? { value: serialized(next.record) } : {}), result: next.result };
    });
  }

  put(person: ExternalActor, cardGeneration: string, data: Record<string, unknown>, anchor?: string): Promise<HeldMessagePut> {
    let bytes: number;
    try {
      bytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
    } catch {
      return Promise.resolve('oversized' as const);
    }
    if (bytes > MAX_HELD_ACTOR_MESSAGE_BYTES) return Promise.resolve('oversized' as const);
    const messageId = typeof data.message === 'object' && data.message && !Array.isArray(data.message)
      ? (data.message as Record<string, unknown>).message_id
      : undefined;
    if (!boundedId(messageId, 256)) return Promise.resolve('oversized' as const);
    return this.mutate(person, current => {
      const base: HeldActorRecord = current ?? { larkAppId: person.larkAppId, openId: person.openId, cardGeneration, messages: [] };
      if (base.messages.some(message => message.messageId === messageId)) {
        // A replay can be refused by a newer authorization state. Re-holding the
        // same id invalidates the old claim so its later ACK cannot drop it.
        const record = {
          ...base,
          cardGeneration,
          messages: base.messages.map(message => message.messageId === messageId
            ? { ...message, claimId: undefined, data, heldAt: this.now(), ...(anchor !== undefined ? { anchor } : {}) }
            : message),
        };
        return { record, result: 'duplicate' as const };
      }
      const fresh = base.messages.filter(message => this.now() - message.heldAt < HELD_ACTOR_MESSAGE_TTL_MS);
      if (fresh.length >= MAX_HELD_ACTOR_MESSAGES) return { result: 'full' as const };
      const record = {
        ...base,
        cardGeneration,
        messages: [...fresh, { messageId, heldAt: this.now(), data, ...(anchor ? { anchor } : {}) }],
      };
      return { record, result: 'held' as const };
    });
  }

  /** Claiming retains every payload. ACK is the only operation that removes it. */
  claim(person: ExternalActor, cardGeneration: string, claimId: string): Promise<HeldActorMessage[]> {
    return this.mutate(person, current => {
      if (!current || current.cardGeneration !== cardGeneration || current.messages.length === 0) return { result: [] };
      const record = {
        ...current,
        messages: current.messages.map(message => ({ ...message, claimId })),
      };
      return { record, result: record.messages };
    });
  }

  ack(person: ExternalActor, claimId: string, messageId: string): Promise<boolean> {
    return this.mutate(person, current => {
      if (!current) return { result: false };
      const target = current.messages.find(message => message.messageId === messageId && message.claimId === claimId);
      if (!target) return { result: false };
      const record = { ...current, messages: current.messages.filter(message => message !== target) };
      return { record, result: true };
    });
  }

  release(person: ExternalActor, claimId: string): Promise<void> {
    return this.mutate(person, current => {
      if (!current || !current.messages.some(message => message.claimId === claimId)) return { result: undefined };
      return {
        record: {
          ...current,
          messages: current.messages.map(message => message.claimId === claimId ? { ...message, claimId: undefined } : message),
        },
        result: undefined,
      };
    });
  }

  /** Move every retained payload to the actor's authoritative card generation.
   * Old claims are invalidated so their late ACK cannot remove re-homed work. */
  rehome(person: ExternalActor, cardGeneration: string): Promise<HeldActorRecord | undefined> {
    return this.mutate(person, current => {
      if (!current) return { result: undefined };
      if (current.cardGeneration === cardGeneration) return { result: current };
      const record = {
        ...current,
        cardGeneration,
        messages: current.messages.map(message => ({ ...message, claimId: undefined })),
      };
      return { record, result: record };
    });
  }

  /** Remove an expired payload only after its resend notice was accepted. The
   * timestamp fence prevents deleting a fresh re-hold of the same message id. */
  ackExpired(person: ExternalActor, messageId: string, heldAt: number): Promise<boolean> {
    return this.mutate(person, current => {
      const target = current?.messages.find(message => message.messageId === messageId
        && message.heldAt === heldAt && this.now() - message.heldAt >= HELD_ACTOR_MESSAGE_TTL_MS);
      if (!current || !target) return { result: false };
      return {
        record: { ...current, messages: current.messages.filter(message => message !== target) },
        result: true,
      };
    });
  }

  async listPeople(larkAppId: string): Promise<ExternalActor[]> {
    const prefix = `external-authorization-held:${larkAppId}:`;
    const keys = await listExternalAuthorizationStateKeys(this.options.store, prefix);
    return [...new Set(keys.filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length)))]
      .filter(openId => boundedId(openId)).map(openId => ({ larkAppId, openId }));
  }
}
