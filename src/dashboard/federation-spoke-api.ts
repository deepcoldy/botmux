/**
 * Federation SPOKE endpoints, mounted INSIDE the dashboard's token gate (these
 * are owner actions — the dashboard token already proves the owner). The spoke
 * makes OUTBOUND calls to a hub; it never needs to expose anything inbound.
 *   - POST /api/team/join-remote   { hubUrl, inviteCode }
 *   - GET  /api/team/remote-roster
 *   - POST /api/team/sync-remote
 *   - POST /api/team/leave-remote  { hubUrl, teamId }
 *
 * The long-lived syncToken is sent in the `Authorization: Bearer` header (never
 * in a URL, so it stays out of access/proxy logs). All hub calls have a timeout.
 * See docs/federation-design.md.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { formatUrlHost } from '../core/dashboard-url.js';
import { jsonRes } from './http.js';
import { buildTeamRoster, type LiveBot } from '../services/team-roster.js';
import { buildFederatedRoster } from '../services/federation-roster.js';
import { advertisedBotAdminUnions, advertisedDispatchAdminUnions } from '../services/federated-bot-admins.js';
import { getDeploymentIdentity, setDeploymentName } from '../services/deployment-identity.js';
import { addMembership, listMemberships, removeMembership, type RemoteMembership } from '../services/federation-membership-store.js';
import { refreshFederationHubRosters } from '../services/federation-hub-roster.js';
import { getBotUnionId } from '../services/bot-union-ids-store.js';
import type { FederatedBot } from '../services/federation-store.js';
import { ensureDefaultTeam, DEFAULT_TEAM_ID, listTeams, createTeam, deleteTeam, getTeam, setTeamFeedbackPolicy } from '../services/team-store.js';
import { listTeamGroups, recordTeamGroup } from '../services/team-groups-store.js';
import { createInvite, deleteInvitesForTeam } from '../services/invite-store.js';
import { removeTeamFederation, removeDeployment } from '../services/federation-store.js';
import { loadBotConfigs, getBot, type BotConfig } from '../bot-registry.js';
import { ensureDashboardLarkClient } from './lark-client.js';
import { setBotCapability, clearBotCapability } from '../services/bot-profile-store.js';
import { MAX_ROLE_BYTES, TeamRoleReadError, readTeamRoleInjectMode, readTeamRoleForDisplay, updateTeamRole, withTeamRoleLock } from '../core/role-resolver.js';
import { isRoleInjectMode } from '../core/role-inject-mode.js';
import { setBotOwner } from '../services/bot-owner-store.js';
import { setDeploymentOwner } from '../services/deployment-identity.js';
import { createPairing, getPairingStatus, consumePairing } from '../services/pairing-store.js';
import { resolveAllowedUsersWithMap, resolveUserUnionId } from '../im/lark/client.js';
import { logger } from '../utils/logger.js';
import {
  fetchWithTimeout,
  hubError,
  orchestrateFederatedGroup,
  type Fetcher,
  type TeamGroupCreateResult,
  type TeamGroupOwnerTransferResult,
} from './federated-group-core.js';

export interface OwnerCandidate { unionId: string; name: string }

/** A contact response that crossed a registry client generation cannot establish
 * an owner: open_id is app-scoped, and a removed/apiOnly bot has no current app. */
class StaleOwnerCandidateGenerationError extends Error {}

/** Injectable seams for the owner resolver (defaults hit Feishu via the bot's
 *  own credentials). Lets the resolver's registry/iteration logic be unit-tested
 *  without network. */
interface OwnerResolveDeps {
  configs?: () => BotConfig[];
  /** Auth-only callers only need union_id membership and should not pay a
   *  best-effort contact lookup just to decorate direct `on_` candidates. */
  skipNames?: boolean;
  /** Ensure a usable Lark client and return its generation token. The DASHBOARD
   * process has no boot-time registry, so this lazily registers cfg and lets the
   * resolver reject results if a later await observes a different client. */
  ensureClient?: (cfg: BotConfig) => unknown;
  resolveAllowed?: (larkAppId: string, allowed: string[]) => Promise<string[]>;
  resolveUnion?: (larkAppId: string, openId: string) => Promise<{ unionId?: string; name?: string }>;
}

/** Resolve this deployment's owner identity from bots.json `allowedUsers` using
 *  each bot's OWN app credentials (no /pair, no shared pairings.json — immune to
 *  the dataDir-split that broke /pair). Iterates ALL bots with non-empty
 *  allowedUsers, resolves each independently, then aggregates and deduplicates by
 *  union_id across all bots. The UI auto-binds when there's exactly one candidate,
 *  else lets the owner pick. A bot failing (no scope / API error) is skipped so
 *  one mis-config doesn't hide the rest.
 *
 *  allowedUsers 支持三种格式：
 *  - `on_xxx` (union_id)  — 跨应用稳定 ID，直接使用，无需 API 解析（推荐）
 *  - 邮箱                 — 通过 bot 凭证查询 open_id 再转 union_id
 *  - `ou_xxx` (open_id)   — 仅对签发该 open_id 的同一应用有效；跨应用会报 99992361 */
export async function resolveOwnerCandidatesFromAllowedUsers(d: OwnerResolveDeps = {}): Promise<OwnerCandidate[]> {
  const loadConfigs = d.configs ?? loadBotConfigs;
  const ensureClient = d.ensureClient ?? ((cfg: BotConfig) => ensureDashboardLarkClient(cfg.larkAppId));
  const resolveAllowed = d.resolveAllowed ?? (async (id, a) => (await resolveAllowedUsersWithMap(id, a)).resolved);
  const resolveUnion = d.resolveUnion ?? resolveUserUnionId;
  const skipNames = d.skipNames === true;
  let configs: BotConfig[] = [];
  try { configs = loadConfigs(); } catch { return []; }
  const byUnion = new Map<string, OwnerCandidate>();
  for (const cfg of configs) {
    const allowed = cfg.allowedUsers ?? [];
    if (allowed.length === 0) continue;

    // Buffer the whole bot until every contact await has been revalidated. Both
    // email/open_id resolution and union-id name decoration can otherwise mix
    // app identity domains when another request rotates the shared registry.
    const botCandidates = new Map<string, OwnerCandidate>();
    let lookupClient: unknown;
    let lookupStarted = false;
    const validateClientGeneration = (): void => {
      let current: unknown;
      try { current = ensureClient(cfg); } catch { throw new StaleOwnerCandidateGenerationError(); }
      if (current !== lookupClient) throw new StaleOwnerCandidateGenerationError();
    };
    const startOrValidateClient = (): void => {
      if (lookupStarted) { validateClientGeneration(); return; }
      lookupClient = ensureClient(cfg);
      lookupStarted = true;
    };
    const validateAfterAwait = (): void => { if (lookupStarted) validateClientGeneration(); };
    const commitBotCandidates = (): void => {
      for (const [unionId, candidate] of botCandidates) {
        if (!byUnion.has(unionId)) byUnion.set(unionId, candidate);
      }
    };

    try {
      // on_ union_id: 跨应用稳定，直接加入候选列表，无需 bot 凭证（best-effort 补名字）。
      // A name response that crossed a client generation invalidates the buffer too.
      for (const v of allowed) {
        if (!v.startsWith('on_') || byUnion.has(v) || botCandidates.has(v)) continue;
        let name = '';
        if (!skipNames) {
          let attemptedLookup = false;
          try {
            startOrValidateClient();
            attemptedLookup = true;
            const res = await (getBot(cfg.larkAppId).client as any).contact.v3.user.get({
              path: { user_id: v }, params: { user_id_type: 'union_id' },
            });
            if (res.code === 0) name = res.data?.user?.name ?? '';
          } catch (error) {
            if (error instanceof StaleOwnerCandidateGenerationError) throw error;
            // Initial registration/contact failures remain best-effort nameless.
          }
          if (attemptedLookup) validateAfterAwait();
        }
        botCandidates.set(v, { unionId: v, name });
      }

      // 邮箱 / ou_ open_id: 通过 bot 自身凭证解析。Do not expose any candidate
      // from this bot until every open_id → union_id stage has kept one client.
      const nonUnion = allowed.filter(v => !v.startsWith('on_'));
      if (nonUnion.length > 0) {
        try { startOrValidateClient(); } catch (error) {
          if (error instanceof StaleOwnerCandidateGenerationError) throw error;
          commitBotCandidates();
          continue;
        }
        let openIds: string[] = [];
        try { openIds = await resolveAllowed(cfg.larkAppId, nonUnion); } catch (error) {
          // A contact outage keeps prior best-effort behavior; a config generation
          // failure must instead discard every buffered candidate from this bot.
          validateAfterAwait();
          logger.warn(`resolveOwnerCandidates [${cfg.larkAppId}]: resolveAllowed 失败，跳过该 bot`);
          commitBotCandidates();
          continue;
        }
        validateAfterAwait();
        for (const oid of openIds) {
          if (!oid.startsWith('ou_')) continue;
          const u = await resolveUnion(cfg.larkAppId, oid);
          validateAfterAwait();
          if (u.unionId && !byUnion.has(u.unionId) && !botCandidates.has(u.unionId)) {
            botCandidates.set(u.unionId, { unionId: u.unionId, name: u.name ?? '' });
          }
        }
      }
      commitBotCandidates();
    } catch (error) {
      if (!(error instanceof StaleOwnerCandidateGenerationError)) throw error;
      logger.warn(`resolveOwnerCandidates [${cfg.larkAppId}]: client generation changed or became unavailable; discarding stale owner candidates`);
    }
  }
  return [...byUnion.values()];
}



async function readBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<any> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const b = c as Buffer;
    total += b.length;
    if (total > maxBytes) throw new Error('too_large');
    chunks.push(b);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ENCODED_TRAVERSAL_RE = /%2e|%2f|%5c/i;
const SAFE_GROUP_CHAT_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const HUB_DEPLOYMENT_ID_RE = /^[A-Za-z0-9_-]{1,240}$/;
const MAX_SYNCED_GROUP_CHAT_IDS = 500;
const MAX_TEAM_ID_LEN = 128;
const MAX_TEAM_NAME_LEN = 128;
const MAX_SYNC_TOKEN_LEN = 512;

/** Normalize a hub base URL (strip trailing slash); only http/https allowed,
 *  rejecting credentials, query/hash truncation, path traversal, control chars,
 *  and the composite membership key delimiter `::`. */
function normalizeHubUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (CONTROL_CHAR_RE.test(s) || /\s/.test(s)) return null;
  if (s.includes('?') || s.includes('#') || s.includes('::') || s.includes('\\')) return null;
  const schemeEnd = s.indexOf('://');
  if (schemeEnd < 0) return null;
  const pathStart = s.indexOf('/', schemeEnd + 3);
  const rawAuthority = pathStart >= 0 ? s.slice(schemeEnd + 3, pathStart) : s.slice(schemeEnd + 3);
  if (rawAuthority.includes('@')) return null;
  const rawPath = pathStart >= 0 ? s.slice(pathStart) : '';
  if (rawPath && (rawPath.split('/').some(seg => seg === '..') || ENCODED_TRAVERSAL_RE.test(rawPath))) {
    return null;
  }
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!u.hostname || u.username || u.password) return null;
  if (u.search !== '' || u.hash !== '') return null;
  if (u.pathname.split('/').some(seg => seg === '..')) return null;
  const cleanPath = u.pathname.replace(/\/+$/, '');
  const normalized = `${u.origin}${cleanPath}`;
  if (normalized.includes('::') || normalized.includes('?') || normalized.includes('#')) return null;
  return normalized;
}

/** Outbound hub call wrapper: always disables redirects to prevent 307/308 SSRF
 *  and Authorization/body credential forwarding. */
function fetchHub(fetcher: Fetcher, url: string, init: RequestInit = {}): Promise<Response> {
  return fetchWithTimeout(fetcher, url, { ...init, redirect: 'error' });
}

type MembershipTrustError = 'hub_identity_conflict' | 'bad_hub_url';

function getMembershipTrustError(m: RemoteMembership): MembershipTrustError | null {
  if (m.hubIdentityConflict === true) return 'hub_identity_conflict';
  if (!normalizeHubUrl(m.hubUrl)) return 'bad_hub_url';
  return null;
}

function sanitizeSyncedGroupChatIds(raw: unknown, teamId: string): string[] {
  if (!Array.isArray(raw)) return [];
  const valid: string[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (const item of raw) {
    if (typeof item !== 'string' || !SAFE_GROUP_CHAT_ID_RE.test(item)) continue;
    if (seen.has(item)) continue;
    if (valid.length >= MAX_SYNCED_GROUP_CHAT_IDS) {
      truncated = true;
      break;
    }
    seen.add(item);
    valid.push(item);
  }
  if (truncated) {
    logger.warn(`[federation] syncAllMemberships: groupChatIds for team=${teamId} exceeded limit (${MAX_SYNCED_GROUP_CHAT_IDS}); truncated`);
  }
  return valid;
}

function isValidTeamId(raw: unknown): raw is string {
  return typeof raw === 'string'
    && raw.length > 0
    && raw.length <= MAX_TEAM_ID_LEN
    && raw.trim() === raw
    && !CONTROL_CHAR_RE.test(raw)
    && !raw.includes('::');
}

function isValidSyncToken(raw: unknown): raw is string {
  return typeof raw === 'string'
    && raw.length > 0
    && raw.length <= MAX_SYNC_TOKEN_LEN
    && !CONTROL_CHAR_RE.test(raw)
    && !/\s/.test(raw);
}

/** bots.json (config) order of larkAppIds, so federated rosters match the dashboard. */
function botConfigOrder(): string[] {
  try { return loadBotConfigs().map(b => b.larkAppId); } catch { return []; }
}

/** This deployment's bots, in the shape the hub federates (bots.json order).
 *  Prefer the live daemon registry (authoritative) over bots-info.json. */
function localBots(dataDir: string, live?: LiveBot[]): FederatedBot[] {
  // apiOnly (core-only) bots have no Feishu transport → federate that capability
  // so a hub/remote deployment won't try to invite them as group members. Read
  // from local config (the source of truth). FAIL-CLOSED: if the config can't be
  // read we cannot confirm a bot HAS transport, so we federate transport=false
  // for every bot this round (a remote hub then won't invite any of them —
  // safe-but-degraded) rather than fail-open and mislabel a core-only bot as
  // normal. A healthy spoke reads config fine and federates the real per-bot value.
  let apiOnlyIds = new Set<string>();
  let configReadable = true;
  try {
    apiOnlyIds = new Set(loadBotConfigs().filter(b => b.apiOnly === true).map(b => b.larkAppId));
  } catch { configReadable = false; }
  return buildTeamRoster(dataDir, undefined, undefined, live).bots.map(b => ({
    larkAppId: b.larkAppId,
    botName: b.name,
    cliId: b.cliId,
    capability: b.capability,
    hasTeamRole: b.hasTeamRole,
    larkTransportEnabled: configReadable ? !apiOnlyIds.has(b.larkAppId) : false,
    // owner (union_id+name) federated so the hub can pull owners into 拉群
    ownerUnionId: b.owner?.unionId,
    ownerName: b.owner?.name,
    botUnionId: getBotUnionId(dataDir, b.larkAppId),
    adminUnionIds: advertisedBotAdminUnions(dataDir, b.larkAppId),
    dispatchAdminUnionIds: advertisedDispatchAdminUnions(dataDir, b.larkAppId),
  }));
}

/** 上报给团队看板的会话裁剪行所需的最小字段（来源 SessionRow）。 */
export interface TeamSessionRowLike {
  sessionId: string;
  botName?: string;
  cliId?: string;
  status?: string;
  title?: string;
  chatId: string;
  scope?: string;
  adopt?: boolean;
  lastMessageAt?: number;
}

/** Push this deployment's current bots to every joined hub. Best-effort.
 *  传 sessionsProvider 时顺带上报团队看板的会话裁剪行：hub 在 sync 响应里下发
 *  该团队的协作群清单，按 chatId 过滤本地会话 POST 回 hub（活跃优先，截 200）。 */
export async function syncAllMemberships(
  dataDir: string,
  fetcher: Fetcher = fetch,
  live?: LiveBot[],
  sessionsProvider?: () => TeamSessionRowLike[],
): Promise<{ synced: number; failed: number }> {
  const bots = localBots(dataDir, live);
  const me = getDeploymentIdentity(dataDir);
  let synced = 0, failed = 0;
  for (const m of listMemberships(dataDir)) {
    const trustErr = getMembershipTrustError(m);
    if (trustErr) { failed++; continue; }
    const safeHubUrl = normalizeHubUrl(m.hubUrl)!;
    try {
      const r = await fetchHub(fetcher, `${safeHubUrl}/api/federation/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${m.syncToken}` },
        body: JSON.stringify({ syncToken: m.syncToken, bots, ownerUnionId: me.ownerUnionId, ownerName: me.ownerName, name: me.name }),
      });
      if (r.ok) synced++; else failed++;
      if (r.ok) {
        try {
          const j = await r.json().catch(() => ({} as any));
          const groupChatIds = sanitizeSyncedGroupChatIds(j?.groupChatIds, m.teamId);
          // Mirror this team's 拉群 groups onto THIS (member) deployment so its
          // auth gate sees the same trust boundary as the hub — a teammate bot
          // talking in one of these groups is then learned + trusted locally
          // (see [[team-bots-store]] / isLegacyTeamGroupChat). Recorded regardless of
          // sessionsProvider; the session-report below is the separate concern.
          for (const cid of groupChatIds) recordTeamGroup(dataDir, m.teamId, cid);
          if (groupChatIds.length && sessionsProvider) {
            const teamChats = new Set(groupChatIds);
            const sessions = sessionsProvider()
              .filter(s => teamChats.has(String(s.chatId)))
              .sort((a, b) => {
                // 活跃优先，再按最近活跃倒序——截断时先丢最旧的已关闭会话
                const ac = a.status === 'closed' ? 1 : 0;
                const bc = b.status === 'closed' ? 1 : 0;
                if (ac !== bc) return ac - bc;
                return Number(b.lastMessageAt ?? 0) - Number(a.lastMessageAt ?? 0);
              })
              .slice(0, 200)
              .map(s => ({
                sessionId: s.sessionId,
                botName: s.botName,
                cliId: s.cliId,
                status: s.status,
                title: s.title,
                chatId: s.chatId,
                scope: s.scope,
                adopt: s.adopt || undefined,
                lastMessageAt: Number(s.lastMessageAt ?? 0),
              }));
            await fetchHub(fetcher, `${safeHubUrl}/api/federation/team-sessions`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${m.syncToken}` },
              body: JSON.stringify({ sessions }),
            });
          }
        } catch { /* 上报失败不影响心跳同步本身 */ }
      }
    } catch { failed++; }
  }
  return { synced, failed };
}

/** Persist a resolved owner as THIS deployment's identity, claim its unassigned
 *  bots (no-steal: only bots without a manual owner), then push the new identity
 *  to every joined hub. Shared verbatim by the interactive bind paths (/pair
 *  consume, dashboard auto-bind) and the headless startup auto-bind, so the three
 *  never drift apart. */
export async function bindDeploymentOwnerAndClaim(
  dataDir: string,
  owner: { unionId?: string; name?: string },
  opts: { fetcher?: Fetcher; live?: LiveBot[] } = {},
): Promise<{ synced: number; failed: number }> {
  setDeploymentOwner(dataDir, owner);
  for (const b of buildTeamRoster(dataDir, undefined, undefined, opts.live).bots) {
    setBotOwner(dataDir, b.larkAppId, { unionId: owner.unionId, name: owner.name }, { override: false });
  }
  return syncAllMemberships(dataDir, opts.fetcher ?? fetch, opts.live).catch(() => ({ synced: 0, failed: 0 }));
}

/** Headless single-candidate auto-bind, for a standalone (non-team) deployment so
 *  the owner identity gets set WITHOUT a manual dashboard click — the left-rail
 *  avatar then shows, 拉群 can pull the operator in, and bots are claimed. Resolves
 *  the owner from the bots' OWN allowedUsers (no /pair, immune to the dataDir-split
 *  that /pair has). Only acts when there is exactly ONE candidate (unambiguous); a
 *  multi-person deployment still needs the dashboard picker. Idempotent: a no-op
 *  once bound (cheap local read, no network). */
export async function autoBindOwnerIfUnambiguous(
  dataDir: string,
  opts: { fetcher?: Fetcher; live?: LiveBot[]; ownerCandidates?: () => Promise<OwnerCandidate[]> } = {},
): Promise<{ status: 'already_bound' | 'bound' | 'need_choice' | 'no_candidates'; owner?: OwnerCandidate; candidates?: OwnerCandidate[] }> {
  if (getDeploymentIdentity(dataDir).ownerUnionId) return { status: 'already_bound' };
  const candidates = await (opts.ownerCandidates ?? resolveOwnerCandidatesFromAllowedUsers)();
  if (candidates.length === 0) return { status: 'no_candidates' };
  if (candidates.length > 1) return { status: 'need_choice', candidates };
  const owner = candidates[0];
  await bindDeploymentOwnerAndClaim(dataDir, owner, opts);
  return { status: 'bound', owner };
}

export interface FederationSpokeDeps {
  dataDir?: string;
  fetcher?: Fetcher;
  /** Live daemon-registry bots (injected by dashboard.ts) — authoritative source
   *  for THIS deployment's bots, so an empty/stale bots-info.json never hides
   *  running bots from the team roster / federation sync. */
  liveBots?: () => LiveBot[];
  /** Injected by dashboard.ts — picks a local online creator + proxies to its
   *  daemon's /api/groups/create (federated bots are added by larkAppId). */
  createTeamGroup?: (args: { name: string; larkAppIds: string[]; ownerUnionIds?: string[]; transferOwnerUnionId?: string }) => Promise<TeamGroupCreateResult>;
  transferTeamGroupOwner?: (args: {
    creatorLarkAppId: string;
    chatId: string;
    transferOwnerUnionId: string;
  }) => Promise<TeamGroupOwnerTransferResult>;
  /** Test seam: resolve owner candidates from allowedUsers (defaults to the real
   *  Feishu-backed resolver). */
  ownerCandidates?: () => Promise<OwnerCandidate[]>;
  /** Test seam: refresh cached hub rosters after joining a hub. */
  refreshHubRosters?: typeof refreshFederationHubRosters;
}

export async function handleFederationSpokeApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: FederationSpokeDeps = {},
): Promise<boolean> {
  const path = url.pathname;
  const LOCAL = new Set(['/api/team/local', '/api/team/local-invite', '/api/team/rename-deployment', '/api/team/federated-group',
    '/api/team/identity/start', '/api/team/identity/status', '/api/team/identity/consume', '/api/team/identity/auto-bind', '/api/team/federation-status',
    '/api/team/hosted']);
  const REMOTE = new Set(['/api/team/join-remote', '/api/team/remote-roster', '/api/team/sync-remote', '/api/team/leave-remote', '/api/team/remote-group',
    '/api/team/remote-board', '/api/team/remote-board-move']);
  const localBotEdit = path.match(/^\/api\/team\/local-bots\/([^/]+)\/(capability|role)$/);
  const memberDel = path.match(/^\/api\/team\/hosted\/([^/]+)\/members\/([^/]+)$/);
  const hostedDel = path.match(/^\/api\/team\/hosted\/([^/]+)$/);
  const hostedFeedback = path.match(/^\/api\/team\/hosted\/([^/]+)\/feedback$/);
  if (!LOCAL.has(path) && !REMOTE.has(path) && !localBotEdit && !memberDel && !hostedDel && !hostedFeedback) return false;
  const dataDir = deps.dataDir ?? config.session.dataDir;
  const fetcher = deps.fetcher ?? fetch;
  const method = req.method ?? 'GET';
  const live = deps.liveBots?.(); // live registry bots (authoritative over bots-info.json)
  const safeDecodePathParam = (raw: string): string | null => {
    try { return decodeURIComponent(raw); } catch { return null; }
  };

  if (path === '/api/team/federation-status' && method === 'GET') {
    jsonRes(res, 200, { ok: true, memberships: listMemberships(dataDir).map(member => ({
      teamId: member.teamId, teamName: member.teamName, hubDeploymentId: member.hubDeploymentId,
      hubIdentityConflict: member.hubIdentityConflict === true,
    })) });
    return true;
  }

  // Edit a LOCAL bot's capability label / team role (federated bots are read-only
  // — they're owned by another deployment and synced over). Local bots only.
  if (localBotEdit) {
    const larkAppId = safeDecodePathParam(localBotEdit[1]);
    if (larkAppId === null) { jsonRes(res, 400, { ok: false, error: 'bad_request' }); return true; }
    const field = localBotEdit[2];
    const localIds = new Set(buildTeamRoster(dataDir, undefined, undefined, live).bots.map(b => b.larkAppId));
    if (!localIds.has(larkAppId)) { jsonRes(res, 404, { ok: false, error: 'not_a_local_bot' }); return true; }
    if (field === 'role' && method === 'GET') {
      try {
        const value = withTeamRoleLock(larkAppId, () => readTeamRoleForDisplay(larkAppId, dataDir), dataDir);
        jsonRes(res, 200, { ok: true, ...value });
      } catch {
        jsonRes(res, 500, { ok: false, error: 'role_read_failed' });
      }
      return true;
    }
    if (method === 'PUT') {
      let body: any;
      // Conditional role writes carry old and new values; JSON can escape each
      // byte as six characters. Keep the persisted role's own limit unchanged.
      const bodyLimit = field === 'role' ? 2 * MAX_ROLE_BYTES * 6 + 1024 : undefined;
      try { body = await readBody(req, bodyLimit); } catch { jsonRes(res, 400, { ok: false, error: 'bad_json' }); return true; }
      if (field === 'capability') {
        const cap = String(body?.capability ?? '').trim();
        if (cap) setBotCapability(dataDir, larkAppId, cap); else clearBotCapability(dataDir, larkAppId);
      } else {
        const conditional = body?.expectedRole !== undefined || body?.expectedInjectMode !== undefined;
        const mode = body?.injectMode;
        const expectedMode = body?.expectedInjectMode;
        if (conditional && (typeof body.expectedRole !== 'string' || !isRoleInjectMode(expectedMode))) {
          jsonRes(res, 409, { ok: false, error: 'role_changed' });
          return true;
        }
        try {
          const value = updateTeamRole(larkAppId, {
            role: String(body?.role ?? ''), ...(isRoleInjectMode(mode) ? { injectMode: mode } : {}),
          }, conditional ? { role: body.expectedRole, injectMode: expectedMode } : undefined, dataDir);
          if (!value) {
            jsonRes(res, 409, { ok: false, error: 'role_changed' });
            return true;
          }
          jsonRes(res, 200, { ok: true, role: value.role, injectMode: value.injectMode });
          return true;
        } catch (error) {
          if (!(error instanceof TeamRoleReadError)) throw error;
          jsonRes(res, 500, { ok: false, error: 'role_read_failed' });
          return true;
        }
      }
      jsonRes(res, 200, { ok: true, injectMode: readTeamRoleInjectMode(larkAppId, dataDir) });
      return true;
    }
    jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  }

  // Cross-deployment 拉群: create a Feishu group with selected bots (local +
  // federated). Bots are added by larkAppId (app_id) — the creator is picked
  // from local online bots; federated bots (other apps, same tenant) are added
  // as members. See docs/federation-design.md.
  if (path === '/api/team/federated-group' && method === 'POST') {
    if (!deps.createTeamGroup) { jsonRes(res, 501, { ok: false, error: 'group_create_unavailable' }); return true; }
    let body: any;
    try { body = await readBody(req); } catch { jsonRes(res, 400, { ok: false, error: 'bad_json' }); return true; }
    const larkAppIds: string[] = Array.isArray(body?.larkAppIds) ? body.larkAppIds.filter((x: any) => typeof x === 'string') : [];
    const name = String(body?.name ?? '').trim() || '协作群';
    // Operator = THIS deployment's bound owner (local initiation). Hub-derived
    // operator (for spoke-initiated /api/federation/group) is handled separately.
    const operatorUnionId = getDeploymentIdentity(dataDir).ownerUnionId;
    const teamId = String(body?.teamId ?? '').trim() || DEFAULT_TEAM_ID; // which hosted team's roster gates the selection
    // Validate the team exists — buildFederatedRoster falls back to the default
    // team for an unknown teamId, so a stale/deleted teamId must be refused here
    // (else 拉群 would silently use the default team's roster). ensureDefaultTeam
    // first so the implicit default team always passes.
    ensureDefaultTeam(dataDir);
    if (!getTeam(dataDir, teamId)) { jsonRes(res, 404, { ok: false, error: 'team_not_found' }); return true; }
    // Operator must end up in the group; only a bot in the operator's OWN
    // deployment+scope can add them. If this deployment HAS online bots but the
    // user selected none, the group would be built by a remote bot that can't add
    // the operator → make them pick one. (If there are no local online bots at
    // all, fall through to delegate-build — degenerate case, operator may not be
    // addable, surfaced as missingOperatorIdentity.)
    const localOnline = new Set((live ?? []).map(b => b.larkAppId));
    if (localOnline.size > 0 && !larkAppIds.some(id => localOnline.has(id))) {
      jsonRes(res, 400, { ok: false, error: 'no_local_online_bot' }); return true;
    }
    const out = await orchestrateFederatedGroup(
      dataDir,
      { name, larkAppIds, operatorUnionId, requestId: randomUUID(), teamId },
      {
        createTeamGroup: deps.createTeamGroup,
        transferTeamGroupOwner: deps.transferTeamGroupOwner,
        fetcher,
        live,
      },
    );
    jsonRes(res, out.status, out.body);
    return true;
  }

  // ── Bind THIS deployment's owner Feishu identity (reuse /pair) ─────────────
  // Owner sends `/pair <code>` to one of our bots; we capture their union_id so
  // 拉群 can pull the operator into groups, and own our bots (no-steal).
  if (path === '/api/team/identity/start' && method === 'POST') {
    const p = createPairing(dataDir, 5 * 60 * 1000);
    jsonRes(res, 200, { ok: true, pairingId: p.pairingId, code: p.code, browserToken: p.browserToken, expiresAt: p.expiresAt });
    return true;
  }
  if (path === '/api/team/identity/status' && method === 'POST') {
    let body: any;
    try { body = await readBody(req); } catch { jsonRes(res, 400, { ok: false, error: 'bad_json' }); return true; }
    const v = getPairingStatus(dataDir, String(body?.pairingId ?? ''), String(body?.browserToken ?? ''));
    if (v.status === 'not_found') { jsonRes(res, 200, { ok: true, status: 'not_found' }); return true; }
    jsonRes(res, 200, { ok: true, status: v.status, name: v.status === 'claimed' ? v.claimedBy.name : undefined });
    return true;
  }
  if (path === '/api/team/identity/consume' && method === 'POST') {
    let body: any;
    try { body = await readBody(req); } catch { jsonRes(res, 400, { ok: false, error: 'bad_json' }); return true; }
    const c = consumePairing(dataDir, String(body?.pairingId ?? ''), String(body?.browserToken ?? ''));
    if (!c.ok) { jsonRes(res, 409, { ok: false, error: c.reason }); return true; }
    const owner = { unionId: c.claimedBy.unionId, name: c.claimedBy.name };
    // Bind + claim bots + push to hubs NOW (best-effort) so a 拉群 immediately after
    // binding can derive the operator — don't wait for the 2-min periodic sync,
    // otherwise #3 (operator not invited) reproduces.
    const sync = await bindDeploymentOwnerAndClaim(dataDir, owner, { fetcher, live });
    jsonRes(res, 200, { ok: true, owner, hubsSynced: sync.synced, hubsFailed: sync.failed });
    return true;
  }

  // ── Bind owner WITHOUT /pair: resolve allowedUsers via the bots' own creds ──
  // No code to copy, no shared pairings.json (immune to dataDir-split). If the
  // bots' allowedUsers resolve to exactly one person, bind them; if several,
  // return candidates for the owner to pick (re-POST with {unionId}).
  if (path === '/api/team/identity/auto-bind' && method === 'POST') {
    let body: any;
    try { body = await readBody(req); } catch { jsonRes(res, 400, { ok: false, error: 'bad_json' }); return true; }
    const candidates = await (deps.ownerCandidates ?? resolveOwnerCandidatesFromAllowedUsers)();
    if (candidates.length === 0) { jsonRes(res, 200, { ok: false, error: 'no_candidates' }); return true; }
    const want = String(body?.unionId ?? '').trim();
    const chosen = want ? candidates.find(c => c.unionId === want) : (candidates.length === 1 ? candidates[0] : undefined);
    if (!chosen) { jsonRes(res, 200, { ok: true, needChoice: true, candidates }); return true; }
    const owner = { unionId: chosen.unionId, name: chosen.name };
    const sync = await bindDeploymentOwnerAndClaim(dataDir, owner, { fetcher, live });
    jsonRes(res, 200, { ok: true, owner, hubsSynced: sync.synced, hubsFailed: sync.failed });
    return true;
  }

  // ── Initiate 拉群 on a JOINED remote team (spoke → hub orchestrates) ────────
  if (path === '/api/team/remote-group' && method === 'POST') {
    let body: any;
    try { body = await readBody(req); } catch { jsonRes(res, 400, { ok: false, error: 'bad_json' }); return true; }
    const hubUrl = normalizeHubUrl(body?.hubUrl);
    const teamId = String(body?.teamId ?? '').trim();
    const larkAppIds: string[] = Array.isArray(body?.larkAppIds) ? body.larkAppIds.filter((x: any) => typeof x === 'string') : [];
    const name = String(body?.name ?? '').trim() || '协作群';
    if (!hubUrl || !teamId) { jsonRes(res, 400, { ok: false, error: 'bad_request' }); return true; }
    if (larkAppIds.length === 0) { jsonRes(res, 400, { ok: false, error: 'no_bots_selected' }); return true; }
    const m = listMemberships(dataDir).find(x => x.hubUrl === hubUrl && x.teamId === teamId);
    if (!m) { jsonRes(res, 404, { ok: false, error: 'not_a_member' }); return true; }
    const trustErr = getMembershipTrustError(m);
    if (trustErr) {
      jsonRes(res, trustErr === 'hub_identity_conflict' ? 409 : 400, { ok: false, error: trustErr });
      return true;
    }
    const safeHubUrl = normalizeHubUrl(m.hubUrl)!;
    // Push our latest owner + bots to the hub BEFORE it orchestrates, so the
    // operator union_id (hub-derived from our synced record) is fresh — otherwise
    // a 拉群 right after binding could still see a stale/empty owner (the periodic
    // sync is every 2 min) → operator not invited.
    await syncAllMemberships(dataDir, fetcher, live).catch(() => { /* best-effort; group still works without it */ });
    try {
      const r = await fetchHub(fetcher, `${safeHubUrl}/api/federation/group`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${m.syncToken}` },
        body: JSON.stringify({ name, larkAppIds, requestId: randomUUID() }),
      });
      const j = await r.json().catch(() => ({} as any));
      jsonRes(res, r.ok ? 200 : (r.status === 400 || r.status === 403 ? r.status : 502), j);
    } catch (e) {
      const he = hubError(e);
      jsonRes(res, he.status, { ok: false, error: he.error });
    }
    return true;
  }

  // ── Local team (this deployment as a Hub: identity + own roster + invites) ──
  if (path === '/api/team/local' && method === 'GET') {
    ensureDefaultTeam(dataDir);
    const me = getDeploymentIdentity(dataDir);
    const suggestedHubUrl = `http://${formatUrlHost(config.dashboard.externalHost)}:${config.dashboard.port}`;
    jsonRes(res, 200, { ok: true, deployment: me, suggestedHubUrl, ...buildFederatedRoster(dataDir, DEFAULT_TEAM_ID, botConfigOrder(), undefined, live) });
    return true;
  }
  // All teams THIS deployment hosts (default + any created), each with its
  // aggregated roster — the SPA「我的团队」renders one block per team.
  if (path === '/api/team/hosted' && method === 'GET') {
    ensureDefaultTeam(dataDir);
    const me = getDeploymentIdentity(dataDir);
    const suggestedHubUrl = `http://${formatUrlHost(config.dashboard.externalHost)}:${config.dashboard.port}`;
    const teams = listTeams(dataDir).map(t => ({
      teamId: t.id, name: t.name, isDefault: t.id === DEFAULT_TEAM_ID, feedback: t.feedback ?? null,
      // dashboard 团队页发起过的协作群 —— 看板团队筛选的白名单之一
      groupChatIds: listTeamGroups(dataDir, t.id).map(b => b.chatId),
      ...buildFederatedRoster(dataDir, t.id, botConfigOrder(), undefined, live),
    }));
    jsonRes(res, 200, { ok: true, deployment: me, suggestedHubUrl, teams });
    return true;
  }
  if (path === '/api/team/hosted' && method === 'POST') {
    let body: any; try { body = await readBody(req); } catch { jsonRes(res, 400, { ok: false, error: 'bad_json' }); return true; }
    const name = String(body?.name ?? '').trim();
    if (!name) { jsonRes(res, 400, { ok: false, error: 'name_required' }); return true; }
    if (name.length > 64) { jsonRes(res, 400, { ok: false, error: 'name_too_long' }); return true; }
    if (listTeams(dataDir).length >= 100) { jsonRes(res, 400, { ok: false, error: 'too_many_teams' }); return true; } // guardrail (team-internal trust, not a security boundary)
    const t = createTeam(dataDir, name);
    jsonRes(res, 200, { ok: true, teamId: t.id, name: t.name });
    return true;
  }
  if (hostedFeedback && method === 'PUT') {
    const teamId = safeDecodePathParam(hostedFeedback[1]);
    if (teamId === null) { jsonRes(res, 400, { ok: false, error: 'bad_request' }); return true; }
    if (!getTeam(dataDir, teamId)) { jsonRes(res, 404, { ok: false, error: 'team_not_found' }); return true; }
    let body: any; try { body = await readBody(req); } catch { jsonRes(res, 400, { ok: false, error: 'bad_json' }); return true; }
    try {
      const team = setTeamFeedbackPolicy(dataDir, teamId, body?.feedback ?? null);
      jsonRes(res, 200, { ok: true, feedback: team?.feedback ?? null });
    } catch { jsonRes(res, 400, { ok: false, error: 'invalid_policy' }); }
    return true;
  }
  // Remove a member deployment from a team I host (hub kicks a joined spoke).
  if (memberDel && method === 'DELETE') {
    const teamId = safeDecodePathParam(memberDel[1]);
    const deploymentId = safeDecodePathParam(memberDel[2]);
    if (teamId === null || deploymentId === null) { jsonRes(res, 400, { ok: false, error: 'bad_request' }); return true; }
    if (deploymentId === getDeploymentIdentity(dataDir).deploymentId) { jsonRes(res, 400, { ok: false, error: 'cannot_remove_self' }); return true; }
    const removed = removeDeployment(dataDir, teamId, deploymentId);
    jsonRes(res, removed ? 200 : 404, { ok: removed, ...(removed ? {} : { error: 'member_not_found' }) });
    return true;
  }
  if (hostedDel && method === 'DELETE') {
    const teamId = safeDecodePathParam(hostedDel[1]);
    if (teamId === null) { jsonRes(res, 400, { ok: false, error: 'bad_request' }); return true; }
    if (teamId === DEFAULT_TEAM_ID) { jsonRes(res, 400, { ok: false, error: 'cannot_delete_default' }); return true; }
    if (!getTeam(dataDir, teamId)) { jsonRes(res, 404, { ok: false, error: 'team_not_found' }); return true; }
    deleteTeam(dataDir, teamId);
    removeTeamFederation(dataDir, teamId); // drop joined spokes' records for this team
    deleteInvitesForTeam(dataDir, teamId); // invalidate its outstanding invites
    jsonRes(res, 200, { ok: true });
    return true;
  }
  // Generate an invite for a hosted team (defaults to the default team).
  if (path === '/api/team/local-invite' && method === 'POST') {
    // Empty body → default team (readBody returns {}); malformed/oversized JSON
    // throws → reject with bad_json (don't silently fall back to default team).
    let body: any; try { body = await readBody(req); } catch { jsonRes(res, 400, { ok: false, error: 'bad_json' }); return true; }
    ensureDefaultTeam(dataDir);
    const teamId = String(body?.teamId ?? '').trim() || DEFAULT_TEAM_ID;
    if (!getTeam(dataDir, teamId)) { jsonRes(res, 404, { ok: false, error: 'team_not_found' }); return true; }
    const inv = createInvite(dataDir, teamId, getDeploymentIdentity(dataDir).deploymentId);
    jsonRes(res, 200, { ok: true, code: inv.code, expiresAt: inv.expiresAt, teamId });
    return true;
  }
  if (path === '/api/team/rename-deployment' && method === 'POST') {
    let body: any;
    try { body = await readBody(req); } catch { jsonRes(res, 400, { ok: false, error: 'bad_json' }); return true; }
    const name = String(body?.name ?? '').trim();
    if (!name) { jsonRes(res, 400, { ok: false, error: 'name_required' }); return true; }
    jsonRes(res, 200, { ok: true, deployment: setDeploymentName(dataDir, name) });
    return true;
  }

  // Accept an invite from another deployment's hub: register our bots there.
  if (path === '/api/team/join-remote' && method === 'POST') {
    let body: any;
    try { body = await readBody(req); } catch { jsonRes(res, 400, { ok: false, error: 'bad_json' }); return true; }
    const hubUrl = normalizeHubUrl(body?.hubUrl);
    const inviteCode = String(body?.inviteCode ?? '').trim();
    if (!hubUrl) { jsonRes(res, 400, { ok: false, error: 'bad_hub_url' }); return true; }
    if (!inviteCode) { jsonRes(res, 400, { ok: false, error: 'code_required' }); return true; }
    const me = getDeploymentIdentity(dataDir);
    // Issue a delegationToken to the hub + tell it our callback URL, so the hub
    // can delegate 拉群 back to us (hub→spoke) when it has no local creator.
    const delegationToken = randomBytes(24).toString('base64url');
    const callbackUrl = `http://${formatUrlHost(config.dashboard.externalHost)}:${config.dashboard.port}`;
    let hubRes: Response;
    try {
      hubRes = await fetchHub(fetcher, `${hubUrl}/api/federation/join`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ inviteCode, deployment: { deploymentId: me.deploymentId, name: me.name, ownerUnionId: me.ownerUnionId, ownerName: me.ownerName, bots: localBots(dataDir, live), callbackUrl, delegationToken } }),
      });
    } catch (e) {
      const he = hubError(e);
      jsonRes(res, he.status, { ok: false, error: he.error });
      return true;
    }
    const j = await hubRes.json().catch(() => ({} as any));
    if (!hubRes.ok || j?.ok !== true) {
      const status = [400, 403, 409].includes(hubRes.status) ? hubRes.status : 502;
      const errMsg = typeof j?.error === 'string' && j.error ? j.error : (hubRes.ok ? 'invalid_hub_response' : `hub_${hubRes.status}`);
      jsonRes(res, status, { ok: false, error: errMsg });
      return true;
    }
    if (!isValidTeamId(j.teamId) || !isValidSyncToken(j.syncToken)) {
      jsonRes(res, 502, { ok: false, error: 'invalid_hub_response' });
      return true;
    }
    let hubDeploymentId: string | undefined;
    if (j.hubDeploymentId !== undefined) {
      if (typeof j.hubDeploymentId !== 'string' || !HUB_DEPLOYMENT_ID_RE.test(j.hubDeploymentId)) {
        jsonRes(res, 502, { ok: false, error: 'invalid_hub_response' });
        return true;
      }
      hubDeploymentId = j.hubDeploymentId;
    }
    const teamId = j.teamId;
    const syncToken = j.syncToken;
    const cleanedName = typeof j.teamName === 'string' ? j.teamName.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
    const teamName = (cleanedName || teamId).slice(0, MAX_TEAM_NAME_LEN);
    const existing = listMemberships(dataDir).find(m => m.hubUrl === hubUrl && m.teamId === teamId);
    if (existing?.hubIdentityConflict === true) {
      jsonRes(res, 409, { ok: false, error: 'hub_identity_conflict' });
      return true;
    }
    try {
      addMembership(dataDir, {
        hubUrl,
        teamId,
        teamName,
        syncToken,
        deploymentId: me.deploymentId,
        delegationToken,
        ...(hubDeploymentId ? { hubDeploymentId } : {}),
      });
    } catch (e) {
      if (e instanceof Error && e.message === 'hub_identity_conflict') {
        jsonRes(res, 409, { ok: false, error: 'hub_identity_conflict' });
        return true;
      }
      throw e;
    }
    try {
      await (deps.refreshHubRosters ?? refreshFederationHubRosters)(dataDir, fetcher as typeof fetch);
    } catch (e) {
      logger.warn(`[federation] join-remote: refreshFederationHubRosters failed after join (team=${teamId}): ${e instanceof Error ? e.message : String(e)}`);
    }
    jsonRes(res, 200, { ok: true, hubUrl, teamId, teamName });
    return true;
  }

  // Pull each joined hub's aggregated roster for display (token in header).
  if (path === '/api/team/remote-roster' && method === 'GET') {
    const out: any[] = [];
    for (const m of listMemberships(dataDir)) {
      const trustErr = getMembershipTrustError(m);
      if (trustErr) {
        out.push({ hubUrl: m.hubUrl, teamId: m.teamId, teamName: m.teamName, ok: false, roster: null, error: trustErr });
        continue;
      }
      const safeHubUrl = normalizeHubUrl(m.hubUrl)!;
      try {
        const r = await fetchHub(fetcher, `${safeHubUrl}/api/federation/roster`, {
          headers: { authorization: `Bearer ${m.syncToken}` },
        });
        const j = await r.json().catch(() => ({} as any));
        out.push({ hubUrl: m.hubUrl, teamId: m.teamId, teamName: m.teamName, ok: r.ok && j?.ok, roster: j?.ok ? { deployments: j.deployments, bots: j.bots, team: j.team } : null, error: j?.error });
      } catch (e) {
        out.push({ hubUrl: m.hubUrl, teamId: m.teamId, teamName: m.teamName, ok: false, roster: null, error: hubError(e).error });
      }
    }
    jsonRes(res, 200, { ok: true, memberships: out });
    return true;
  }

  // ── 远程团队看板代理：成员的浏览器 → 本地 dashboard → hub ──────────────────
  // key = `${hubUrl}::${teamId}`（与 membership 存储键、前端团队 key 同构）。
  if (path === '/api/team/remote-board' && method === 'GET') {
    const key = String(url.searchParams.get('key') ?? '');
    const m = listMemberships(dataDir).find(mm => `${mm.hubUrl}::${mm.teamId}` === key);
    if (!m) { jsonRes(res, 404, { ok: false, error: 'membership_not_found' }); return true; }
    const trustErr = getMembershipTrustError(m);
    if (trustErr) {
      jsonRes(res, trustErr === 'hub_identity_conflict' ? 409 : 400, { ok: false, error: trustErr });
      return true;
    }
    const safeHubUrl = normalizeHubUrl(m.hubUrl)!;
    try {
      const r = await fetchHub(fetcher, `${safeHubUrl}/api/federation/team-board`, {
        headers: { authorization: `Bearer ${m.syncToken}` },
      });
      const j = await r.json().catch(() => ({} as any));
      jsonRes(res, r.ok ? 200 : 502, j);
    } catch (e) {
      const he = hubError(e);
      jsonRes(res, he.status, { ok: false, error: he.error });
    }
    return true;
  }

  if (path === '/api/team/remote-board-move' && method === 'POST') {
    let body: any;
    try { body = await readBody(req); } catch { jsonRes(res, 400, { ok: false, error: 'bad_json' }); return true; }
    const key = String(body?.key ?? '');
    const m = listMemberships(dataDir).find(mm => `${mm.hubUrl}::${mm.teamId}` === key);
    if (!m) { jsonRes(res, 404, { ok: false, error: 'membership_not_found' }); return true; }
    const trustErr = getMembershipTrustError(m);
    if (trustErr) {
      jsonRes(res, trustErr === 'hub_identity_conflict' ? 409 : 400, { ok: false, error: trustErr });
      return true;
    }
    const safeHubUrl = normalizeHubUrl(m.hubUrl)!;
    try {
      const r = await fetchHub(fetcher, `${safeHubUrl}/api/federation/team-board-move`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${m.syncToken}` },
        body: JSON.stringify({ sessionId: body?.sessionId, column: body?.column, position: body?.position }),
      });
      const j = await r.json().catch(() => ({} as any));
      jsonRes(res, r.ok ? 200 : 502, j);
    } catch (e) {
      const he = hubError(e);
      jsonRes(res, he.status, { ok: false, error: he.error });
    }
    return true;
  }

  // Manually push bots + heartbeat to all joined hubs.
  if (path === '/api/team/sync-remote' && method === 'POST') {
    const r = await syncAllMemberships(dataDir, fetcher, live);
    jsonRes(res, 200, { ok: true, ...r });
    return true;
  }

  // Leave a remote team: best-effort revoke at the hub (so it drops our
  // deployment + token + stale bots), then forget the membership locally.
  if (path === '/api/team/leave-remote' && method === 'POST') {
    let body: any;
    try { body = await readBody(req); } catch { jsonRes(res, 400, { ok: false, error: 'bad_json' }); return true; }
    const hubUrl = normalizeHubUrl(body?.hubUrl);
    const teamId = String(body?.teamId ?? '').trim();
    if (!hubUrl || !teamId) { jsonRes(res, 400, { ok: false, error: 'bad_request' }); return true; }
    const m = listMemberships(dataDir).find(x => x.hubUrl === hubUrl && x.teamId === teamId);
    let hubRevoked = false;
    if (m && !getMembershipTrustError(m)) {
      const safeHubUrl = normalizeHubUrl(m.hubUrl)!;
      try {
        const r = await fetchHub(fetcher, `${safeHubUrl}/api/federation/leave`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${m.syncToken}` },
          body: JSON.stringify({ syncToken: m.syncToken }),
        });
        hubRevoked = r.ok;
      } catch { /* hub unreachable — still forget locally below */ }
    }
    const removed = removeMembership(dataDir, hubUrl, teamId);
    jsonRes(res, removed ? 200 : 404, { ok: removed, hubRevoked });
    return true;
  }

  return false;
}
