/**
 * Shared collection + short-TTL cache for the /adopt V2 picker.
 *
 * The picker card is re-rendered on every search / page click, and Lark cards
 * are stateless server-side — so each click would otherwise re-run discovery.
 * Live discovery shells out to tmux (`tmux list-panes` + per-pane process-tree
 * walks) and scans the on-disk resume store, which is wasteful to repeat just
 * to flip a page. We snapshot candidates at first render, keyed by the card's
 * root message id, and serve search / page re-renders from that snapshot.
 *
 * Confirmation does NOT trust the cache: a live pane may have exited between
 * render and click, so the card-handler re-discovers and re-validates the
 * chosen target before committing (mirrors the legacy adopt_select path). The
 * resume confirm borrows the snapshot's live session ids for its re-discovery
 * (an ID-targeted query for AtomCode), so the exclusion set matches the one the
 * rendered card used.
 */
import type { DaemonSession } from '../core/types.js';
import type { AdoptableSession } from '../core/session-discovery.js';
import type { ZellijAdoptableSession } from '../core/zellij-adopt-discovery.js';
import type { OrcaAdoptableSession } from '../core/orca-adopt-discovery.js';
import type { ResumableSession } from '../adapters/cli/types.js';
import {
  discoverAdoptableSessions,
  excludeOwnedHerdrAdoptTargets,
} from '../core/session-discovery.js';
import { discoverAdoptableZellijSessions } from '../core/zellij-adopt-discovery.js';
import { discoverAdoptableOrcaSessions } from '../core/orca-adopt-discovery.js';
import { codexHome } from './codex-paths.js';
import { findCodexRolloutSetByPid } from './codex-transcript.js';
import { processOpenFilesDenial } from '../utils/process-open-files.js';
import { enrichAdoptLiveSessions } from './adopt-live-enrich.js';

export type LiveAdoptableSession = AdoptableSession | ZellijAdoptableSession | OrcaAdoptableSession;

/** Card callbacks that re-collect on a cache miss pass `deadlineMs` = callback
 *  start + this, leaving the rest of Lark's 3 s budget to render and reply. */
export const ADOPT_CALLBACK_COLLECT_BUDGET_MS = 2500;

export interface CollectAdoptCandidatesOptions {
  /** Absolute epoch-ms deadline; bounds the live-name enrichment (see adopt-live-enrich). */
  deadlineMs?: number;
  /** Effective bot env for adapters whose on-disk session store relocates with
   *  per-bot env (for example `ATOMCODE_HOME`). */
  botEnv?: NodeJS.ProcessEnv;
  /** Exact session target for direct `/adopt <id>` lookup. Forwarded to
   *  `discoverResumable` so adapters that support ID-targeted lookup avoid a
   *  full on-disk store scan before matching the target. */
  targetId?: string;
  /** Live-name enrichment, injectable for tests. */
  enrichLive?: (
    sessions: LiveAdoptableSession[],
    opts: { deadlineMs?: number },
  ) => Promise<LiveAdoptableSession[]>;
}

export interface AdoptCandidates {
  /** Invalidate old card pages immediately when the operator sets or clears the override. */
  codexAdoptHistoryDir?: string | null;
  sessions: LiveAdoptableSession[];
  resumable: ResumableSession[];
  /** The resume cap applied, so the card can show a truncation hint. */
  resumeLimit: number;
  /** Live-pane session ids used as `extraExclude` for the resume discovery
   *  inside collection (including the single targeted `/adopt <id>` query), so
   *  a running pane is not re-imported as history. The adopt-confirm card
   *  re-discovery borrows the same set from the cached snapshot. */
  liveSessionIds: Set<string>;
  /** A live Codex pid's rollout table was unreadable during collection. The
   *  cached exclusion set is then incomplete; a fresh snapshot must still
   *  block resume confirmations (see card-handler) rather than fail open. */
  liveEnumerationFailed?: boolean;
}

/** Result of building the live-pane exclusion set. */
export interface LiveExclusionSet {
  ids: Set<string>;
  /** A Codex pane pid's open rollout table could not be proven readable
   *  (fd enumeration unavailable or denied). An exact-ID resume must fail
   *  closed rather than import a session that may still be live. */
  codexEnumerationFailed: boolean;
}

/** Build the live-pane exclusion set for disk-resume discovery.
 *
 *  Codex exclusion is membership-based over EVERY rollout fd held by each
 *  pane pid — top-level, internal/subagent, and ambiguous multi-top-level
 *  tables alike — so it never depends on selecting a single top-level id
 *  (which is undefined precisely in those ambiguous cases). Other CLIs use
 *  their reported `sessionId`. Shared by the initial collection and any later
 *  ID-precise re-query so the two cannot drift. */
export function collectLiveExclusionSet(sessions: readonly LiveAdoptableSession[]): LiveExclusionSet {
  const ids = new Set<string>();
  let codexEnumerationFailed = false;
  for (const session of sessions) {
    if (session.sessionId) ids.add(session.sessionId);
    if (session.cliId !== 'codex' || typeof session.cliPid !== 'number') continue;
    const rolloutIds = findCodexRolloutSetByPid(session.cliPid);
    if (rolloutIds === undefined || processOpenFilesDenial(session.cliPid)) {
      codexEnumerationFailed = true;
      continue;
    }
    for (const id of rolloutIds) ids.add(id);
  }
  return { ids, codexEnumerationFailed };
}

/** Back-compat id-only view; use {@link collectLiveExclusionSet} for targeted
 *  lookups that must fail closed when Codex fd enumeration is unreadable. */
export function collectLiveSessionIds(sessions: readonly LiveAdoptableSession[]): Set<string> {
  return collectLiveExclusionSet(sessions).ids;
}

/** Enumerate this bot CLI's currently live adoptable panes (tmux/herdr,
 *  zellij, orca), excluding herdr targets already owned by active botmux
 *  sessions. Shared by first render and cache-miss confirm re-validation so
 *  both build the same live-session exclusion set. */
export async function collectLiveAdoptableSessions(
  botCliId: string | undefined,
  runtimeExecutable: string | undefined,
  activeSessions: Map<string, DaemonSession>,
): Promise<LiveAdoptableSession[]> {
  const ownedHerdrTargets = [...activeSessions.values()].flatMap((active) => {
    const target = active.session.persistentBackendTarget;
    return active.session.status === 'active'
      && !active.adoptedFrom
      && target?.backendType === 'herdr'
      && !!target.agentName
      ? [{ sessionName: target.sessionName, agentName: target.agentName }]
      : [];
  });
  // Only a structured cliRuntime asserts exact process identity. A legacy
  // cliPathOverride may be a wrapper/router whose child is still stock Codex;
  // preserving the one-argument path keeps those existing bots discoverable.
  const tmuxAndHerdr = runtimeExecutable
    ? discoverAdoptableSessions(botCliId as any, runtimeExecutable)
    : discoverAdoptableSessions(botCliId as any);
  const zellij = runtimeExecutable
    ? discoverAdoptableZellijSessions(botCliId as any, runtimeExecutable)
    : discoverAdoptableZellijSessions(botCliId as any);
  const orca = await discoverAdoptableOrcaSessions(botCliId as any, runtimeExecutable);
  orca.sort((a, b) => (b.lastOutputAt ?? 0) - (a.lastOutputAt ?? 0));
  return [
    ...excludeOwnedHerdrAdoptTargets(
      tmuxAndHerdr,
      ownedHerdrTargets,
    ),
    ...zellij,
    ...orca,
  ];
}

/**
 * Discover adopt candidates for a bot: live panes (only this bot's CLI) plus
 * disk-resumable sessions. `discoverResumable` is injected to avoid a static
 * import cycle with command-handler (which owns the resume-discovery + limit).
 */
export async function collectAdoptCandidates(
  botCliId: string | undefined,
  cliPathOverride: string | undefined,
  activeSessions: Map<string, DaemonSession>,
  discoverResumable: (
    cliId: any,
    cliPathOverride: string | undefined,
    activeSessions: Map<string, DaemonSession>,
    limit?: number,
    extraExclude?: ReadonlySet<string>,
    botEnv?: NodeJS.ProcessEnv,
    targetId?: string,
  ) => Promise<ResumableSession[]>,
  resumeLimit: number,
  /** Exact live-process identity asserted only by a structured cliRuntime.
   *  Kept separate from cliPathOverride because legacy paths may be wrappers. */
  runtimeExecutable?: string,
  options: CollectAdoptCandidatesOptions = {},
): Promise<AdoptCandidates> {
  // Only offer live panes for THIS bot's configured CLI (adopting another
  // CLI's pane would silently change the agent behind the bot).
  const sessions = await collectLiveAdoptableSessions(botCliId, runtimeExecutable, activeSessions);
  // A session running in a pane is offered above as a live entry; don't list
  // its transcript again as history (resuming it would start a second CLI on
  // the same session). Excluded inside the adapter, before the resume cap.
  const liveExclusion = collectLiveExclusionSet(sessions);
  const liveSessionIds = liveExclusion.ids;
  // Names for the live herdr entries are looked up alongside the history scan,
  // not after it, and on the final list (owned panes already excluded) so tab
  // counts match the card. It never rejects and never outlasts its budget.
  const enrichLive = options.enrichLive ?? enrichAdoptLiveSessions;
  const enriched = enrichLive(sessions, { deadlineMs: options.deadlineMs });
  // Resume needs the bot's own CLI binary, so only offer it when known.
  const resumable = botCliId
    ? options.targetId !== undefined
      // Cannot prove the target is not live when a Codex fd table is unreadable:
      // fail closed and let the caller reply not-found instead of duplicating.
      ? liveExclusion.codexEnumerationFailed
        ? []
        : await discoverResumable(botCliId, cliPathOverride, activeSessions, resumeLimit, liveSessionIds, options.botEnv, options.targetId)
      : options.botEnv
        ? await discoverResumable(botCliId, cliPathOverride, activeSessions, resumeLimit, liveSessionIds, options.botEnv)
        : await discoverResumable(botCliId, cliPathOverride, activeSessions, resumeLimit, liveSessionIds)
    : [];
  return { sessions: await enriched, resumable, resumeLimit, liveSessionIds, liveEnumerationFailed: liveExclusion.codexEnumerationFailed };
}

// ─── Snapshot cache (keyed by card root message id) ─────────────────────────

// A visible root can host more than one session. Keep Codex history and
// live exclusions scoped to the account whose files were actually scanned.
// This key is daemon-local and never becomes a card action value.
export function adoptPickerCacheKey(
  rootId: string,
  cliId: string | undefined,
  ds: DaemonSession | undefined,
  botEnv: NodeJS.ProcessEnv | undefined,
): string {
  if (cliId !== 'codex') return rootId;
  return JSON.stringify([rootId, ds?.larkAppId, ds?.session.sessionId, botEnv?.CODEX_HOME ?? codexHome()]);
}

interface CacheEntry {
  at: number;
  candidates: AdoptCandidates;
}

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 min — long enough for a browse session
const cache = new Map<string, CacheEntry>();

/** Store the candidates snapshot for a rendered picker card. */
export function cacheAdoptCandidates(rootId: string, candidates: AdoptCandidates, nowMs: number): void {
  cache.set(rootId, { at: nowMs, candidates });
  // Opportunistic sweep of stale entries so the map doesn't grow unbounded
  // across many /adopt invocations.
  for (const [k, v] of cache) {
    if (nowMs - v.at > CACHE_TTL_MS) cache.delete(k);
  }
}

/** Read a cached snapshot for search / page re-renders. Returns undefined when
 *  absent or expired — caller re-discovers in that case. */
export function getCachedAdoptCandidates(rootId: string, nowMs: number): AdoptCandidates | undefined {
  const hit = cache.get(rootId);
  if (!hit) return undefined;
  if (nowMs - hit.at > CACHE_TTL_MS) {
    cache.delete(rootId);
    return undefined;
  }
  return hit.candidates;
}

/** Drop a card's snapshot (call on confirm / detach so it doesn't linger). */
export function clearAdoptCandidates(rootId: string): void {
  cache.delete(rootId);
}
