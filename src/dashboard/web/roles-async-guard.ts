import type { RoleProfileApplyResult } from './roles.js';

export interface ApplyScope {
  profileId: string | null;
  groupId: string | null;
}

export interface ActiveApplyScope {
  profileId: string;
  groupId: string;
}

export interface ScopedApplyLease {
  readonly generation: number;
  readonly scopeKey: string;
  readonly profileId: string;
  readonly groupId: string;
  /** Returns true only while this batch still belongs to the active (profileId, groupId) generation. */
  isCurrent(): boolean;
  /** Releases the in-flight lock only if this lease still owns it; returns true when it released the active lock. */
  release(): boolean;
}

export interface ScopedApplyController {
  /** Updates the active (profileId, groupId) scope. Advances generation and invalidates any in-flight batch when the scope changes. */
  setScope(scope: ApplyScope): boolean;
  /** Starts a single-flight apply/preview batch for the scope, or returns null when the same scope already has an active batch. */
  begin(scope: ActiveApplyScope): ScopedApplyLease | null;
  /** Checks whether a previously issued lease still matches the active scope and generation. */
  isCurrent(lease: Pick<ScopedApplyLease, 'generation' | 'scopeKey'>): boolean;
  /** Invalidates any in-flight batch and releases the active lock (e.g. on unmount or reset). */
  invalidate(): void;
  /** Whether an un-invalidated batch is currently in flight. */
  isInFlight(): boolean;
  /** Current monotonic generation counter. */
  getGeneration(): number;
}

function encodeScopeKey(scope: ApplyScope): string {
  return JSON.stringify([scope.profileId ?? null, scope.groupId ?? null]);
}

function normalizeBatchError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.trim() || 'network_error';
  }
  if (typeof error === 'string') {
    return error.trim() || 'network_error';
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  }
  if (error != null) {
    const text = String(error).trim();
    if (text && text !== '[object Object]') return text;
  }
  return 'network_error';
}

/**
 * Manages single-flight submission locking and (profileId, groupId) generation
 * guarding for bulk role-profile preview/apply operations.
 */
export function createScopedApplyController(): ScopedApplyController {
  let generation = 0;
  let currentScopeKey = encodeScopeKey({ profileId: null, groupId: null });
  let activeGeneration: number | null = null;

  const isLeaseCurrent = (lease: Pick<ScopedApplyLease, 'generation' | 'scopeKey'>): boolean =>
    lease.generation === generation && lease.scopeKey === currentScopeKey;

  return {
    setScope(scope: ApplyScope): boolean {
      const nextKey = encodeScopeKey(scope);
      if (nextKey === currentScopeKey) return false;
      currentScopeKey = nextKey;
      generation += 1;
      activeGeneration = null;
      return true;
    },

    begin(scope: ActiveApplyScope): ScopedApplyLease | null {
      const nextKey = encodeScopeKey(scope);
      if (activeGeneration !== null && nextKey === currentScopeKey) {
        return null;
      }
      currentScopeKey = nextKey;
      generation += 1;
      const leaseGeneration = generation;
      activeGeneration = leaseGeneration;

      return {
        generation: leaseGeneration,
        scopeKey: nextKey,
        profileId: scope.profileId,
        groupId: scope.groupId,
        isCurrent: () => isLeaseCurrent({ generation: leaseGeneration, scopeKey: nextKey }),
        release: () => {
          if (activeGeneration !== leaseGeneration) return false;
          activeGeneration = null;
          return true;
        },
      };
    },

    isCurrent(lease: Pick<ScopedApplyLease, 'generation' | 'scopeKey'>): boolean {
      return isLeaseCurrent(lease);
    },

    invalidate(): void {
      generation += 1;
      activeGeneration = null;
    },

    isInFlight(): boolean {
      return activeGeneration !== null && activeGeneration === generation;
    },

    getGeneration(): number {
      return generation;
    },
  };
}

/**
 * Executes a batch of role-profile apply/preview requests across selected bots,
 * normalizing per-bot network rejections/throws into failed results instead of
 * rejecting the entire Promise.all batch.
 */
export async function runProfileApplyBatch(
  selectedBotIds: readonly string[],
  executor: (larkAppId: string) => Promise<RoleProfileApplyResult>,
): Promise<RoleProfileApplyResult[]> {
  return Promise.all(selectedBotIds.map(async (larkAppId): Promise<RoleProfileApplyResult> => {
    try {
      return await executor(larkAppId);
    } catch (error) {
      return {
        larkAppId,
        ok: false,
        status: 0,
        error: normalizeBatchError(error),
      };
    }
  }));
}

/**
 * Determines whether a failed optimistic toggle/select write should roll back
 * the UI state, while preserving any newer user edit made while in flight.
 */
export function shouldRollbackOptimisticToggle(
  ok: boolean,
  editSerial: number,
  latestEditSerial: number,
): boolean {
  return !ok && editSerial === latestEditSerial;
}
