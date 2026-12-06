import { randomUUID } from 'node:crypto';
import {
  boundedId,
  externalAuthorizationRecord,
  externalAuthorizationStateKey,
  jsonObject,
  mutateExternalAuthorizationState,
  type ExternalAuthorizationStateOptions,
} from './external-authorization-state.js';

export const MAX_EXTERNAL_AUTHORIZATION_TURNS = 8;

export interface ExternalAuthorizationDispatch {
  turnId: string;
  status: 'reserved' | 'submitted';
}

export interface ExternalAuthorizationWait {
  waitId: string;
  openId: string;
  cardGeneration: string;
  turnIds: string[];
  until: number;
  confirmed?: true;
  dispatch?: ExternalAuthorizationDispatch;
  cards?: Array<{ turnId: string; messageId: string }>;
}

export function mergeExternalAuthorizationTurns(previous: readonly string[], next: readonly string[]): string[] {
  return [...new Set([...previous.filter(id => !next.includes(id)), ...next])].slice(-MAX_EXTERNAL_AUTHORIZATION_TURNS);
}

export function parseExternalAuthorizationWaits(
  value: unknown,
  larkAppId: string,
  sessionId: string,
): ExternalAuthorizationWait[] {
  const raw = jsonObject(value);
  if (raw?.version !== 1 || raw.type !== 'botmux.external-authorization-wait'
    || raw.larkAppId !== larkAppId || raw.sessionId !== sessionId || !Array.isArray(raw.waits)) return [];
  return raw.waits.flatMap(entry => {
    const wait = jsonObject(entry);
    const turnIds = Array.isArray(wait?.turnIds)
      ? wait.turnIds.filter(id => boundedId(id)).slice(-MAX_EXTERNAL_AUTHORIZATION_TURNS)
      : [];
    if (!boundedId(wait?.waitId, 64) || !boundedId(wait.openId, 256)
      || !boundedId(wait.cardGeneration, 64) || turnIds.length === 0
      || typeof wait.until !== 'number' || !Number.isFinite(wait.until)) return [];
    const dispatchRaw = jsonObject(wait.dispatch);
    const dispatch: ExternalAuthorizationDispatch | undefined = boundedId(dispatchRaw?.turnId)
      && (dispatchRaw.status === 'reserved' || dispatchRaw.status === 'submitted')
      ? { turnId: dispatchRaw.turnId, status: dispatchRaw.status }
      : undefined;
    const cards = Array.isArray(wait.cards) ? wait.cards.flatMap(value => {
      const card = jsonObject(value);
      return boundedId(card?.turnId) && turnIds.includes(card.turnId) && boundedId(card.messageId)
        ? [{ turnId: card.turnId, messageId: card.messageId }]
        : [];
    }).slice(-MAX_EXTERNAL_AUTHORIZATION_TURNS) : [];
    return [{
      waitId: wait.waitId,
      openId: wait.openId,
      cardGeneration: wait.cardGeneration,
      turnIds,
      until: wait.until,
      ...(wait.confirmed === true ? { confirmed: true as const } : {}),
      ...(dispatch ? { dispatch } : {}),
      ...(cards.length ? { cards } : {}),
    }];
  });
}

export class ExternalAuthorizationWaitStore {
  constructor(
    private readonly options: ExternalAuthorizationStateOptions,
    private readonly now: () => number = Date.now,
  ) {}

  key(larkAppId: string, sessionId: string): string {
    return externalAuthorizationStateKey('wait', larkAppId, sessionId);
  }

  async read(larkAppId: string, sessionId: string): Promise<ExternalAuthorizationWait[]> {
    const current = await this.options.store.readAuxiliaryState(this.key(larkAppId, sessionId));
    return parseExternalAuthorizationWaits(current?.value, larkAppId, sessionId);
  }

  private mutate<T>(larkAppId: string, sessionId: string, update: (
    waits: ExternalAuthorizationWait[],
  ) => { waits?: ExternalAuthorizationWait[]; result: T }): Promise<T> {
    return mutateExternalAuthorizationState(this.options, this.key(larkAppId, sessionId), value => {
      const next = update(parseExternalAuthorizationWaits(value, larkAppId, sessionId));
      return {
        ...(next.waits ? {
          value: externalAuthorizationRecord('botmux.external-authorization-wait', {
            larkAppId, sessionId, waits: next.waits,
          }),
        } : {}),
        result: next.result,
      };
    });
  }

  put(larkAppId: string, sessionId: string, wait: ExternalAuthorizationWait): Promise<ExternalAuthorizationWait> {
    return this.mutate(larkAppId, sessionId, waits => {
      const previous = waits.find(other => other.openId === wait.openId);
      if (previous?.waitId === wait.waitId) return { result: previous };
      const reusable = previous && previous.until > this.now() && !previous.dispatch ? previous : undefined;
      const turnIds = mergeExternalAuthorizationTurns(reusable?.turnIds ?? [], wait.turnIds);
      const cards = (wait.cards ?? reusable?.cards ?? []).filter(card => turnIds.includes(card.turnId));
      const result: ExternalAuthorizationWait = {
        ...wait,
        turnIds,
        ...(cards.length ? { cards } : {}),
      };
      return { waits: [...waits.filter(other => other.openId !== wait.openId), result], result };
    });
  }

  private static matches(left: ExternalAuthorizationWait, right: ExternalAuthorizationWait): boolean {
    return left.waitId === right.waitId && left.openId === right.openId
      && left.cardGeneration === right.cardGeneration;
  }

  remove(larkAppId: string, sessionId: string, wait: ExternalAuthorizationWait): Promise<boolean> {
    return this.mutate(larkAppId, sessionId, waits => {
      const next = waits.filter(other => !(ExternalAuthorizationWaitStore.matches(other, wait)
        && other.dispatch?.turnId === wait.dispatch?.turnId
        && other.dispatch?.status === wait.dispatch?.status));
      return next.length === waits.length ? { result: false } : { waits: next, result: true };
    });
  }

  confirm(larkAppId: string, sessionId: string, wait: ExternalAuthorizationWait): Promise<boolean> {
    return this.mutate(larkAppId, sessionId, waits => {
      const current = waits.find(other => ExternalAuthorizationWaitStore.matches(other, wait));
      if (!current) return { result: false };
      if (current.confirmed) return { result: true };
      return {
        waits: waits.map(other => other === current ? { ...current, confirmed: true as const } : other),
        result: true,
      };
    });
  }

  changeDispatch(
    larkAppId: string,
    sessionId: string,
    wait: ExternalAuthorizationWait,
    expected: ExternalAuthorizationDispatch | undefined,
    next: ExternalAuthorizationDispatch | undefined,
  ): Promise<boolean> {
    return this.mutate(larkAppId, sessionId, waits => {
      const current = waits.find(other => ExternalAuthorizationWaitStore.matches(other, wait));
      if (!current || current.dispatch?.turnId !== expected?.turnId
        || current.dispatch?.status !== expected?.status) return { result: false };
      const { dispatch: _dispatch, ...rest } = current;
      const replacement = next ? { ...rest, dispatch: next } : rest;
      return { waits: waits.map(other => other === current ? replacement : other), result: true };
    });
  }

  addCard(larkAppId: string, sessionId: string, card: { turnId: string; messageId: string }): Promise<void> {
    return this.mutate(larkAppId, sessionId, waits => {
      if (!waits.some(wait => wait.turnIds.includes(card.turnId))) return { result: undefined };
      return {
        waits: waits.map(wait => wait.turnIds.includes(card.turnId) ? {
          ...wait,
          cards: [...(wait.cards ?? []).filter(other => other.turnId !== card.turnId), card].slice(-MAX_EXTERNAL_AUTHORIZATION_TURNS),
        } : wait),
        result: undefined,
      };
    });
  }

  static newWait(openId: string, cardGeneration: string, turnId: string, until: number): ExternalAuthorizationWait {
    return { waitId: randomUUID(), openId, cardGeneration, turnIds: [turnId], until };
  }
}
