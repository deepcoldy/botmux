import { rmwBotEntry } from './config-store.js';
import {
  deferredScopesToBuckets,
  normalizeApprovalDeferredScopes,
  type ApprovalDeferredScopeBuckets,
  type DeferredApprovalScope,
} from '../setup/approval-scope-resolver.js';

export function approvalAutomationOptionsForBot(config: {
  approvalDeferredScopes?: ApprovalDeferredScopeBuckets;
  autoAvoidApproval?: boolean;
}): {
  excludeScopes: ApprovalDeferredScopeBuckets | undefined;
  autoAvoidApproval: boolean;
} {
  return {
    excludeScopes: config.approvalDeferredScopes,
    autoAvoidApproval: config.autoAvoidApproval !== false,
  };
}

export function mergeApprovalDeferredScopeBuckets(
  ...sources: Array<ApprovalDeferredScopeBuckets | undefined>
): ApprovalDeferredScopeBuckets | undefined {
  return normalizeApprovalDeferredScopes({
    tenant: sources.flatMap(source => source?.tenant ?? []),
    user: sources.flatMap(source => source?.user ?? []),
  });
}

const STALE_DEFERRAL_GENERATION = Symbol('stale_deferral_generation');

/**
 * Merge newly discovered deferrals into the latest bots.json entry.
 *
 * This is deliberately union-only: daemon self-healing and VC preflight run with
 * partial manifests, so a clean run proves nothing about historical deferrals
 * outside that manifest. Only a full configure flow may clear those records.
 */
export async function persistNewApprovalDeferredScopes(
  larkAppId: string,
  deferred: readonly DeferredApprovalScope[],
  options: {
    path?: string;
    isCurrent?: () => boolean | Promise<boolean>;
    onCommitted?: (buckets: ApprovalDeferredScopeBuckets) => void | Promise<void>;
  } = {},
): Promise<
  | { ok: true; buckets: ApprovalDeferredScopeBuckets | undefined }
  | { ok: false; reason: string }
> {
  const incoming = deferredScopesToBuckets(deferred);
  if (!incoming) return { ok: true, buckets: undefined };
  const assertCurrent = async () => {
    if ((await options.isCurrent?.()) === false) throw STALE_DEFERRAL_GENERATION;
  };
  let mergedForCommit: ApprovalDeferredScopeBuckets | undefined;
  let wroteDisk = false;
  try {
    const result = await rmwBotEntry(larkAppId, async entry => {
      await assertCurrent();
      const existing = normalizeApprovalDeferredScopes(entry.approvalDeferredScopes);
      const merged = mergeApprovalDeferredScopeBuckets(existing, incoming)!;
      mergedForCommit = merged;
      const changed = JSON.stringify(existing ?? null) !== JSON.stringify(merged);
      wroteDisk = changed;
      if (changed) entry.approvalDeferredScopes = merged;
      return { write: changed, result: merged };
    }, {
      ...(options.path ? { path: options.path } : {}),
      // The logical generation is checked both immediately before the visible
      // rename and before publishing its in-memory counterpart under the lock.
      beforeCommit: assertCurrent,
      onCommitted: async () => {
        await assertCurrent();
        if (mergedForCommit) await options.onCommitted?.(mergedForCommit);
      },
    });
    if (!result.ok) return { ok: false, reason: result.reason };
    if (!wroteDisk) {
      // No rename is needed when the incoming set is already durable, but the
      // caller still needs its live snapshot reconciled as before.
      await assertCurrent();
      if (result.result) await options.onCommitted?.(result.result);
    }
    if ((await options.isCurrent?.()) === false) return { ok: false, reason: 'stale_generation' };
    return { ok: true, buckets: result.result };
  } catch (err) {
    if (err === STALE_DEFERRAL_GENERATION) return { ok: false, reason: 'stale_generation' };
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
