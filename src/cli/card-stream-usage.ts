import type { CliId } from '../adapters/cli/types.js';
import {
  getSessionUsageSnapshot,
  type SessionUsageSnapshot,
  type SessionTokenUsageQuery,
} from '../core/cost-calculator.js';
import { sessionTraexHome } from '../services/transcript-resolver.js';
import type { CardStreamUsageSnapshot } from './card-stream-dispatch.js';

export interface CardStreamUsageSession {
  sessionId: string;
  cliId?: string;
  cliSessionId?: string;
  workingDir?: string;
  projectImportSource?: string;
  adoptedFrom?: { cliId?: string; sessionId?: string; cwd?: string };
  /**
   * Legacy compact-row adoption flag. Older daemon projections expose only
   * `adopt:true` (no adoptedFrom/traeHome); treat it as the authoritative
   * adopted signal for the local fallback so an old-daemon row does not get
   * the bot-managed child TRAE_HOME.
   */
  adopt?: boolean;
  /**
   * Daemon-resolved TraeX child home from the IPC session projection. When
   * present it is authoritative: the compact projection omits adoptedFrom and
   * cliLaunchSnapshot, so a local re-derivation could miss and fall back to the
   * wrong bot one-shot env.
   */
  traeHome?: string;
}

/**
 * Read native cumulative usage for an explicitly-authorized custom CardKit
 * stream. This is intentionally independent from `usageDisplay`: that setting
 * controls Botmux's built-in reply/control cards, while `card stream snapshot`
 * is an opt-in capability consumed by the custom card that owns the stream.
 */
export function readCardStreamUsageSnapshot(
  session: CardStreamUsageSession,
  larkAppId: string,
  reader: (query: SessionTokenUsageQuery) => SessionUsageSnapshot = getSessionUsageSnapshot,
): CardStreamUsageSnapshot | null {
  const isManagedResumeImport = session.projectImportSource === 'resume_import';
  const cliId = (session.cliId ?? session.adoptedFrom?.cliId ?? 'unknown') as CliId | 'unknown';
  const cwd = session.workingDir ?? session.adoptedFrom?.cwd;
  // `adopt` covers rows from older daemons that project only the boolean.
  const isAdopted = !isManagedResumeImport && Boolean(session.adoptedFrom || session.adopt);
  // The daemon projection resolves the TraeX root with its authoritative
  // adoption/launch facts. Prefer it: the compact IPC row omits those facts, so
  // re-deriving here can miss and pick the wrong bot child home. Its presence
  // can infer TraeX only when the row left the CLI unknown; an explicit
  // non-TraeX id (e.g. after a TraeX→Codex switch) must never be overridden.
  const projectedTraeHome = session.traeHome || undefined;
  const effectiveCliId: CliId | 'unknown' = projectedTraeHome && cliId === 'unknown' ? 'traex' : cliId;
  const snapshot = reader({
    cliId: effectiveCliId,
    sessionId: session.sessionId,
    // Managed resume-import addresses its selected native id even while the
    // old adoption metadata is retained for live routing until replacement ready.
    cliSessionId: isManagedResumeImport
      ? session.cliSessionId
      : session.adoptedFrom?.sessionId ?? session.cliSessionId,
    cwd,
    larkAppId,
    ...(effectiveCliId === 'traex'
      ? {
          traeHome: projectedTraeHome
            ?? sessionTraexHome(session.sessionId, larkAppId, cwd, { adopted: isAdopted }),
        }
      : {}),
    fresh: true,
  });
  const usage = snapshot.tokens;
  if (!usage) return null;
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheCreateTokens: usage.cacheCreateTokens,
    totalTokens: usage.inputTokens + usage.outputTokens
      + usage.cacheReadTokens + usage.cacheCreateTokens,
  };
}
