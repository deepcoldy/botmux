import { randomUUID } from 'node:crypto';
import type { ExternalActor } from './external-actor-authorizer.js';
import type { DurableJson } from './durable-coordination.js';
import {
  boundedId,
  externalAuthorizationRecord,
  externalAuthorizationStateKey,
  jsonObject,
  mutateExternalAuthorizationState,
  type ExternalAuthorizationStateOptions,
} from './external-authorization-state.js';

export const MAX_EXTERNAL_AUTHORIZATION_CARDS = 32;
export const MAX_EXTERNAL_AUTHORIZATION_COMPLETED_GENERATIONS = 32;

export interface ExternalAuthorizationCardRef {
  messageId: string;
  /** Originating topic/session/DM dedupe key; never an authority. */
  anchor: string;
}

export interface ExternalAuthorizationCardRecord {
  larkAppId: string;
  openId: string;
  generation: string;
  state: 'needed' | 'opening' | 'done' | 'failed';
  /** Bounded proof of generations completed before the current registry head.
   * A wait accepts only its own id, never another generation's completion. */
  completedGenerations?: string[];
  cards: ExternalAuthorizationCardRef[];
  link?: { url: string; expiresAt: string };
  failure?: 'start_failed' | 'expired' | 'unavailable';
  updatedAt: number;
}

function parseRef(value: unknown): ExternalAuthorizationCardRef | undefined {
  const ref = jsonObject(value);
  return boundedId(ref?.messageId, 256) && typeof ref.anchor === 'string'
    && ref.anchor.length > 0 && ref.anchor.length <= 512
    ? { messageId: ref.messageId, anchor: ref.anchor }
    : undefined;
}

function parseLink(value: unknown): ExternalAuthorizationCardRecord['link'] | undefined {
  const link = jsonObject(value);
  if (typeof link?.url !== 'string' || typeof link.expiresAt !== 'string') return undefined;
  try {
    const parsed = new URL(link.url);
    if (parsed.protocol !== 'https:' || !Number.isFinite(Date.parse(link.expiresAt))) return undefined;
  } catch {
    return undefined;
  }
  return { url: link.url, expiresAt: link.expiresAt };
}

export function parseExternalAuthorizationCard(
  value: unknown,
  larkAppId: string,
  openId: string,
): ExternalAuthorizationCardRecord | undefined {
  const raw = jsonObject(value);
  if (raw?.version !== 1 || raw.type !== 'botmux.external-authorization-card'
    || raw.larkAppId !== larkAppId || raw.openId !== openId
    || !boundedId(raw.generation, 64)
    || !['needed', 'opening', 'done', 'failed'].includes(String(raw.state))
    || !Array.isArray(raw.cards) || typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) return undefined;
  const cards = raw.cards.map(parseRef).filter((ref): ref is ExternalAuthorizationCardRef => !!ref).slice(-MAX_EXTERNAL_AUTHORIZATION_CARDS);
  const completedGenerations = Array.isArray(raw.completedGenerations)
    ? [...new Set(raw.completedGenerations.filter((id): id is string => boundedId(id, 64)))]
      .slice(-MAX_EXTERNAL_AUTHORIZATION_COMPLETED_GENERATIONS)
    : [];
  const link = parseLink(raw.link);
  const failure = ['start_failed', 'expired', 'unavailable'].includes(String(raw.failure))
    ? raw.failure as ExternalAuthorizationCardRecord['failure']
    : undefined;
  return {
    larkAppId,
    openId,
    generation: raw.generation,
    state: raw.state as ExternalAuthorizationCardRecord['state'],
    cards,
    ...(completedGenerations.length ? { completedGenerations } : {}),
    ...(link ? { link } : {}),
    ...(failure ? { failure } : {}),
    updatedAt: raw.updatedAt,
  };
}

function serialized(record: ExternalAuthorizationCardRecord): DurableJson {
  return externalAuthorizationRecord('botmux.external-authorization-card', {
    larkAppId: record.larkAppId,
    openId: record.openId,
    generation: record.generation,
    state: record.state,
    cards: record.cards,
    ...(record.completedGenerations?.length ? { completedGenerations: record.completedGenerations } : {}),
    ...(record.link ? { link: record.link } : {}),
    ...(record.failure ? { failure: record.failure } : {}),
    updatedAt: record.updatedAt,
  });
}

export class ExternalAuthorizationCardStore {
  constructor(
    private readonly options: ExternalAuthorizationStateOptions,
    private readonly now: () => number = Date.now,
  ) {}

  key(person: ExternalActor): string {
    return externalAuthorizationStateKey('card', person.larkAppId, person.openId);
  }

  async read(person: ExternalActor): Promise<ExternalAuthorizationCardRecord | undefined> {
    const current = await this.options.store.readAuxiliaryState(this.key(person));
    return parseExternalAuthorizationCard(current?.value, person.larkAppId, person.openId);
  }

  private mutate<T>(person: ExternalActor, update: (
    current: ExternalAuthorizationCardRecord | undefined,
  ) => { record?: ExternalAuthorizationCardRecord; result: T }): Promise<T> {
    return mutateExternalAuthorizationState(this.options, this.key(person), value => {
      const next = update(parseExternalAuthorizationCard(value, person.larkAppId, person.openId));
      return { ...(next.record ? { value: serialized(next.record) } : {}), result: next.result };
    });
  }

  /** Add one visible copy. A completed generation is never reopened by adding a
   * copy unless forceNew explicitly starts a genuinely new authorization cycle. */
  addCard(person: ExternalActor, ref: ExternalAuthorizationCardRef, forceNew = false): Promise<ExternalAuthorizationCardRecord> {
    return this.mutate(person, current => {
      const active = current && current.state !== 'done' ? current : undefined;
      const base = active ?? (current && !forceNew ? current : undefined);
      const generation = base?.generation ?? randomUUID();
      const state = base?.state ?? 'needed';
      const completedGenerations = [...new Set([
        ...(current?.completedGenerations ?? []),
        ...(current?.state === 'done' ? [current.generation] : []),
      ])].slice(-MAX_EXTERNAL_AUTHORIZATION_COMPLETED_GENERATIONS);
      const cards = [...(base?.cards ?? []).filter(card =>
        card.messageId !== ref.messageId && card.anchor !== ref.anchor), ref].slice(-MAX_EXTERNAL_AUTHORIZATION_CARDS);
      const record: ExternalAuthorizationCardRecord = {
        larkAppId: person.larkAppId,
        openId: person.openId,
        generation,
        state,
        cards,
        ...(completedGenerations.length ? { completedGenerations } : {}),
        ...(base?.link ? { link: base.link } : {}),
        ...(base?.failure ? { failure: base.failure } : {}),
        updatedAt: this.now(),
      };
      return { record, result: record };
    });
  }

  /** Attach a provider-accepted message only to the generation that initiated
   * delivery. A late send must not replace references in a newer generation. */
  attachDelivered(
    person: ExternalActor,
    generation: string,
    placeholder: string | undefined,
    ref: ExternalAuthorizationCardRef,
  ): Promise<ExternalAuthorizationCardRecord | undefined> {
    return this.mutate(person, current => {
      if (!current || current.generation !== generation) return { result: undefined };
      if (current.cards.some(card => card.messageId === ref.messageId)) return { result: current };
      const cards = [
        ...current.cards.filter(card => card.messageId !== placeholder),
        ref,
      ].slice(-MAX_EXTERNAL_AUTHORIZATION_CARDS);
      const record = { ...current, cards, updatedAt: this.now() };
      return { record, result: record };
    });
  }

  /** A late begin/failure may update only its own still-unfinished generation. */
  completeBegin(
    person: ExternalActor,
    generation: string,
    result: { kind: 'url'; url: string; expiresAt: string } | { kind: 'unavailable'; reason: 'start_failed' | 'expired' | 'unavailable' },
  ): Promise<ExternalAuthorizationCardRecord | undefined> {
    return this.mutate(person, current => {
      if (!current || current.generation !== generation || current.state === 'done') return { result: undefined };
      const record: ExternalAuthorizationCardRecord = result.kind === 'url'
        ? { ...current, state: 'opening', link: { url: result.url, expiresAt: result.expiresAt }, failure: undefined, updatedAt: this.now() }
        : { ...current, state: 'failed', link: undefined, failure: result.reason, updatedAt: this.now() };
      return { record, result: record };
    });
  }

  settleDone(person: ExternalActor, generation: string): Promise<ExternalAuthorizationCardRecord | undefined> {
    return this.mutate(person, current => {
      if (!current || current.generation !== generation) return { result: undefined };
      const completedGenerations = [...new Set([...(current.completedGenerations ?? []), generation])]
        .slice(-MAX_EXTERNAL_AUTHORIZATION_COMPLETED_GENERATIONS);
      if (current.state === 'done' && !current.link
        && current.completedGenerations?.includes(generation)) return { result: current };
      const record: ExternalAuthorizationCardRecord = {
        ...current, state: 'done', completedGenerations, link: undefined, failure: undefined, updatedAt: this.now(),
      };
      return { record, result: record };
    });
  }
}
