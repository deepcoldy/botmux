import type {
  DurableAuxiliaryStateStore,
  DurableJson,
  DurableSessionLeaseStore,
} from './durable-coordination.js';

export type ExternalAuthorizationStateBackend = DurableAuxiliaryStateStore & DurableSessionLeaseStore;

export interface ExternalAuthorizationStateOptions {
  store: ExternalAuthorizationStateBackend;
  ownerId: string;
}

const updates = new Map<string, Promise<unknown>>();

/** Lease + revision CAS shared by card, held-message, and wait records. Local
 * calls for one key are serialized because releasing a reentrant lease is not
 * reference counted. Cross-process writers race on the durable revision. */
export function mutateExternalAuthorizationState<T>(
  options: ExternalAuthorizationStateOptions,
  stateKey: string,
  mutate: (current: DurableJson | undefined) => { value?: DurableJson; result: T },
): Promise<T> {
  const job = (updates.get(stateKey) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    const acquired = await options.store.acquireSessionLease({
      sessionKey: stateKey,
      ownerId: options.ownerId,
      leaseDurationMs: 30_000,
    });
    if (acquired.kind !== 'acquired') throw new Error('external authorization state is being updated by another owner');
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        const current = await options.store.readAuxiliaryState(stateKey);
        const next = mutate(current?.value);
        if (next.value === undefined) return next.result;
        const written = await options.store.writeAuxiliaryState({
          lease: acquired.lease,
          expectedRevision: current?.revision ?? null,
          value: next.value,
        });
        if (written.kind === 'written') return next.result;
        if (written.kind !== 'conflict') throw new Error(`external authorization state write failed: ${written.kind}`);
      }
      throw new Error('external authorization state write failed: revision conflict');
    } finally {
      await options.store.releaseSessionLease(acquired.lease).catch(() => undefined);
    }
  });
  updates.set(stateKey, job);
  const clear = () => { if (updates.get(stateKey) === job) updates.delete(stateKey); };
  void job.then(clear, clear);
  return job;
}

export function externalAuthorizationRecord(
  type: string,
  extra: Record<string, unknown>,
): DurableJson {
  return { version: 1, type, ...extra } as unknown as DurableJson;
}

export function jsonObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function boundedId(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(value);
}

export function externalAuthorizationStateKey(
  kind: 'card' | 'held' | 'wait',
  larkAppId: string,
  subject: string,
): string {
  return `external-authorization-${kind}:${larkAppId}:${subject}`;
}

export async function listExternalAuthorizationStateKeys(
  store: DurableAuxiliaryStateStore,
  prefix: string,
): Promise<string[]> {
  if (!store.listAuxiliaryStates) return [];
  const keys: string[] = [];
  let afterStateKey: string | undefined;
  do {
    const page = await store.listAuxiliaryStates({ prefix, ...(afterStateKey ? { afterStateKey } : {}), limit: 200 });
    keys.push(...page.records.map(record => record.stateKey));
    afterStateKey = page.nextStateKey ?? undefined;
  } while (afterStateKey);
  return keys;
}
