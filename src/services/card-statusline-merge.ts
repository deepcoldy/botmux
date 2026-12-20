/**
 * Shared Claude Code / Antigravity statusline merge for card usage snapshots.
 *
 * Keeps daemon (`worker-pool.ts`), unified reply cards (`turn-reply-card.ts`),
 * and offline CLI send fallback (`cli.ts`) on one identical decision path for:
 *   - model compatibility & launch generation fencing
 *   - Claude native session identity matching (`/clear` & `/compact` zero frames)
 *   - quota projection (`ctx` / `5h` / `7d`)
 *   - native `cost.total_cost_usd` precedence & stale-cost suppression
 */
import type { CliId } from '../adapters/cli/types.js';
import type { SessionUsageSnapshot } from '../core/cost-calculator.js';
import type { CardUsageSnapshot } from '../im/lark/md-card.js';
import { resolveCardCost, type CostDisplayMode, type PricingOverrides } from './model-pricing.js';
import {
  classifyStatuslineClaudeSession,
  cliReportsStatuslineQuota,
  isStatuslineModelCompatible,
  readStatuslineSnapshot,
  resolveStatuslineCostOverlay,
  shouldSuppressStaleTranscriptContext,
  toCardQuota,
  type StatuslineClaudeSessionIdentity,
  type StatuslineQuota,
} from './statusline-snapshot.js';
import { resolveSessionTranscriptPath } from './transcript-resolver.js';

export interface MergeStatuslineCardUsageInput {
  snapshot: SessionUsageSnapshot;
  cliId: CliId | 'unknown' | undefined;
  dataDir: string;
  sessionId: string;
  cliSessionId?: string;
  cwd?: string;
  larkAppId?: string;
  expectedModel?: string;
  notBefore?: number;
  launchGen?: string;
  includeQuota: boolean;
  includeRateLimits: boolean;
  costDisplay: CostDisplayMode;
  pricing?: PricingOverrides;
  /** Final reply boundaries prefer a usable fresh transcript estimate because
   * statusline arrival time cannot prove the native cost content is current. */
  preferTranscriptCost?: boolean;
}

export function mergeStatuslineAndCostIntoCardUsage(
  input: MergeStatuslineCardUsageInput,
): CardUsageSnapshot {
  let effectiveSnapshot = input.snapshot;
  let quota: StatuslineQuota | undefined;
  let statuslineCostUsd: number | undefined;

  if (cliReportsStatuslineQuota(input.cliId)) {
    try {
      const snap = readStatuslineSnapshot(input.dataDir, input.sessionId, {
        ...(input.notBefore !== undefined ? { notBefore: input.notBefore } : {}),
        ...(input.launchGen !== undefined ? { launchGen: input.launchGen } : {}),
      });
      if (snap && isStatuslineModelCompatible(input.cliId, snap.model, input.expectedModel)) {
        let claudeIdentity: StatuslineClaudeSessionIdentity | undefined;
        let staleTranscriptContext = false;
        let clearTranscriptCost = false;
        let compactConfirmedEmpty = false;
        if (input.cliId === 'claude-code') {
          let transcriptPath: string | undefined;
          if (snap.transcriptPath && (snap.contextPlaceholderZero || snap.contextEmpty || snap.claudeSessionId || snap.costUsd !== undefined)) {
            try {
              transcriptPath = resolveSessionTranscriptPath({
                cliId: 'claude-code',
                sessionId: input.sessionId,
                cliSessionId: input.cliSessionId,
                cwd: input.cwd,
                larkAppId: input.larkAppId,
              })?.path;
            } catch { /* best-effort */ }
          }
          claudeIdentity = {
            claudeSessionId: input.cliSessionId ?? input.sessionId,
            ...(transcriptPath ? { transcriptPath } : {}),
          };
          const relation = classifyStatuslineClaudeSession(snap, claudeIdentity);
          const compactResetPending = input.snapshot.contextCompactResetPending === true;
          staleTranscriptContext = shouldSuppressStaleTranscriptContext({ snap, relation, compactResetPending });
          compactConfirmedEmpty = snap.contextPlaceholderZero === true
            && snap.contextEmpty !== true
            && compactResetPending
            && relation === 'match';
          const overlay = resolveStatuslineCostOverlay(snap, relation, {
            transcriptObservedAtMs: input.snapshot.usageObservedAtMs,
          });
          statuslineCostUsd = overlay.statuslineCostUsd;
          clearTranscriptCost = overlay.clearTranscriptCost;
        }
        if (input.includeQuota) {
          quota = toCardQuota(snap, {
            includeRateLimits: input.includeRateLimits,
            ...(compactConfirmedEmpty ? { confirmedEmptyReset: true } : {}),
            ...(claudeIdentity && input.snapshot.context?.usedTokens !== undefined && !compactConfirmedEmpty
              ? {
                fallbackContext: {
                  usedTokens: input.snapshot.context.usedTokens,
                  ...claudeIdentity,
                },
              }
              : {}),
          });
        }
        if (staleTranscriptContext || clearTranscriptCost) {
          effectiveSnapshot = {
            ...input.snapshot,
            ...(staleTranscriptContext ? { context: null } : {}),
            ...(clearTranscriptCost ? { costUsd: undefined, costCny: undefined } : {}),
          };
        }
      }
    } catch { /* best-effort */ }
  }

  const hasTranscriptCost = [effectiveSnapshot.costUsd, effectiveSnapshot.costCny]
    .some(value => value !== undefined && Number.isFinite(value) && value > 0);
  const cost = resolveCardCost({
    costDisplay: input.costDisplay,
    pricing: input.pricing,
    snapshot: effectiveSnapshot,
    statuslineCostUsd: input.preferTranscriptCost === true && hasTranscriptCost
      ? undefined : statuslineCostUsd,
  });
  if (quota || cost) {
    return {
      ...effectiveSnapshot,
      ...(quota ? { quota } : {}),
      ...(cost ? { cost } : {}),
    };
  }
  return effectiveSnapshot;
}
