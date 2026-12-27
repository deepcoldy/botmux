import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createCliAdapterSync, resolveEffectiveCliId } from '../../adapters/cli/registry.js';
import { getBot, getBotOpenId, getLoadedConfigPath, getStrictOwnerOpenId, listOncallChats, type BotConfig } from '../../bot-registry.js';
import { config } from '../../config.js';
import { resolveBotsConfigFile } from '../../core/config-dir.js';
import { buildPlatformDashboardLoginUrl } from '../../core/dashboard-url.js';
import { collectCompiledWikiCliCredentialRoots } from '../../core/wiki/cli-credential-roots.js';
import { pluginRegistryPath, pluginsHome } from '../../core/plugins/paths.js';
import { readGlobalConfig } from '../../global-config.js';
import { resolveDashboardOrigin } from '../../core/workbench-link.js';
import { botAppUserOAuthConfigured, boundLarkPlatformPolicy, platformIncrementalAuthorizeUrl, resolveBoundLarkUserCredential } from '../../core/lark-tool-platform-credential.js';
import { askPlatformToAuthorize } from '../../core/platform-authorization-request.js';
import { platformAuthorizeUrl } from '../../core/platform-credential-source.js';
import { hasReason, NOT_AUTHORIZED_REASONS } from '../../core/refusal-reasons.js';
import { larkHosts, normalizeBrand } from '../../im/lark/lark-runtime-hosts.js';
import { getLarkGatePriorAttemptErrors } from '../../im/lark/api-gate.js';
import { classifyLarkError } from '../../im/lark/error-classify.js';
import { extractLarkBusinessCode, LARK_CODE_APP_SCOPE_MISSING, LARK_CODE_CHAT_RATE_LIMITED,
  LARK_CODE_FREQUENCY_LIMITED, LARK_CODE_USER_OUT_OF_AVAILABILITY, LARK_CODE_USER_SCOPE_MISSING,
  LARK_CODE_BOT_NOT_IN_CHAT, structuredLarkCode } from '../../im/lark/lark-errors.js';
import { sendUserMessage, updateMessage } from '../../im/lark/client.js';
import { syncHostedOAuthTransport } from '../../im/lark/hosted/hosted-oauth-client.js';
import { localeForBot } from '../../i18n/index.js';
import { buildOncallImprovementCard, buildOncallImprovementStartedCard, buildOncallImprovementFailureCard, buildOncallImprovementEmptyCard, buildSkillPublicationCard, ONCALL_IMPROVEMENT_PAIR_ACTION } from '../../im/lark/oncall-improvement-card.js';
import { generateAuthUrl, handleCallbackUrlDetailed, isCallbackUrl, resolveUserTokenWithScopes } from '../../utils/user-token.js';
import { larkScopeSatisfies } from '../../utils/lark-scope-match.js';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import { withFileLock, FileLockTimeoutError } from '../../utils/file-lock.js';
import { logger } from '../../utils/logger.js';
import { resolveDashboardCompiledWikiHostDenyRoots } from '../compiled-wiki-config-store.js';
import { rmwBotEntry } from '../config-store.js';
import { recoveryNoticeRetryDelayMs, recoveryNoticeSendNeverLanded } from '../ordinary-recovery-notice.js';
import { getSessionFresh, listSessionsStrict } from '../session-store.js';
import { expireOncallTraces } from '../oncall-trace-view.js';
import { recordOncallSkillPublication } from '../oncall-trace.js';
import { ProtectedResultStore } from '../protected-result-store.js';
import { ANALYZER_TIMEOUT_MS, analyzeImprovement, analyzerFor, prepareImprovementTargets, selectImprovementChats, currentBotCliConfigReason, currentBotCliUnavailableReason, type AnalyzerProvider, type DroppedEdit } from './analyzer.js';
import {
  abortPendingWikiInbox,
  applyImprovement,
  collectKnownWikiFactDigests,
  formatWikiInboxNotePreview,
  improvementSkillCandidates,
  readImprovementTargets,
  recoverImprovement,
  rollbackImprovement,
  validateWikiInboxTarget,
  type WikiInboxApplyInput,
} from './apply.js';
import { collectImprovementEvidence, improvementChatCandidates, type ImprovementExpansion, type ReadLark } from './collector.js';
import { authorizationScopes, improvementWindow, normalizeOncallSelfImprovementConfig, ONCALL_APP_SCOPES, requiredScopes, type OncallSelfImprovementConfig } from './policy.js';
import { createOncallBotReader } from './lark-reader.js';
import {
  IMPROVEMENT_RESULT_NOTICE_UUID_WINDOW_MS,
  ImprovementStore,
  isResultDeliveryParked,
  parkResultDelivery,
  resultNoticeUnconfirmed,
  sha256,
  type ImprovementProposal,
  type ImprovementResultNotice,
  type ImprovementRun,
  type ImprovementState,
  type ImprovementWikiNote,
} from './store.js';
import { processSkillPublications } from './skill-publication.js';
import { publicationPending } from './skill-source.js';
import { ensurePlaybookSkill, inspectPlaybookSkill } from './playbook-skill.js';
import { repairOncallPermissions } from './permission-repair.js';
import { oncallAuthorizationDiagnostics } from './authorization-diagnostics.js';

type ReadinessState = 'authorized' | 'ready' | 'disabled' | 'paused' | 'owner_unresolved' | 'user_authorization_required'
  | 'app_permissions_required' | 'no_oncall_groups' | 'no_expansion_groups' | 'group_history_unavailable'
  | 'temporarily_unavailable' | 'expansion_include_required';
export interface ImprovementReadiness {
  state: ReadinessState;
  source?: 'local' | 'platform';
  missingScopes?: string[];
  /** Tenant scopes needed for Bot-owned group-history reads. */
  missingAppScopes?: string[];
  /** Additional consent for auto-follow. Never blocks review admission. */
  missingFollowScopes?: string[];
  larkCode?: number;
  checkedAt: number;
}

interface CredentialCheck {
  readiness: ImprovementReadiness;
  read?: ReadLark;
  /** Owner identity is used only to enumerate expansion groups. */
  readChats?: ReadLark;
  /** Existing legacy grants may cover expansion groups the Bot has not joined. */
  readFallback?: ReadLark;
  authorizeUrl?: string;
}

function eligible(bot: BotConfig): boolean {
  return !bot.apiOnly && normalizeBrand(bot.brand) === 'feishu';
}

function expansionFor(settings: OncallSelfImprovementConfig, bot: BotConfig): ImprovementExpansion | undefined {
  if (settings.expansion?.kind === 'all') return { kind: 'all', excludeChatIds: bot.ownerGroupFollow?.excludeChatIds };
  return settings.expansion?.kind === 'rules' ? settings.expansion.rules
    : settings.expansion?.kind === 'follow' ? bot.ownerGroupFollow : undefined;
}

type OncallCredentialDeps = {
  local: typeof resolveUserTokenWithScopes;
  resolve: typeof resolveBoundLarkUserCredential;
  fetch: typeof fetch;
  createExecutor?: Parameters<typeof createOncallBotReader>[2];
};

export async function checkOncallImprovementCredential(bot: BotConfig, owner: string, groups: string[], settings: OncallSelfImprovementConfig,
  signal: AbortSignal, now: number, deps: OncallCredentialDeps = { local: resolveUserTokenWithScopes,
    resolve: resolveBoundLarkUserCredential, fetch: globalThis.fetch }, mode: 'probe' | 'grant' = 'probe'): Promise<CredentialCheck> {
  const scopes = requiredScopes(settings);
  const brand = normalizeBrand(bot.brand);
  const policy = boundLarkPlatformPolicy(bot);
  const rules = expansionFor(settings, bot);
  const followScopes = authorizationScopes(settings, bot.ownerGroupFollow).filter(scope => !scopes.includes(scope));
  let source: ImprovementReadiness['source'];
  let local: Awaited<ReturnType<typeof resolveUserTokenWithScopes>> = null;
  let credential: Awaited<ReturnType<typeof resolveBoundLarkUserCredential>> | undefined;
  let granted: readonly string[] | undefined;
  let missingFollowScopes: string[] | undefined;

  // Bound-only reviews never resolve or require owner OAuth. Auto-follow still
  // exposes its own optional consent without blocking the Bot-owned review.
  if (!scopes.length && followScopes.length) {
    // Auto-follow is optional for a bound-only review. Read its local grant
    // metadata for display, but never resolve platform credentials or let a
    // store failure prevent the Bot-owned history probe.
    source = policy === 'platform-only' ? 'platform' : 'local';
    if (policy !== 'platform-only') {
      try { local = await deps.local(bot.larkAppId, bot.larkAppSecret, brand, owner, signal); }
      catch { signal.throwIfAborted(); }
    }
    granted = local?.scopes;
    missingFollowScopes = granted ? followScopes.filter(scope =>
      !granted!.some(value => larkScopeSatisfies(scope, value))) : followScopes;
  } else if (scopes.length) {
    local = policy === 'platform-only' ? null
      : await deps.local(bot.larkAppId, bot.larkAppSecret, brand, owner, signal);
    const missing = scopes.filter(scope => !(local?.scopes ?? []).some(value => larkScopeSatisfies(scope, value)));
    credential = await deps.resolve({ bot, openId: owner, delegated: false,
      sessionId: `oncall-improvement:${bot.larkAppId}`, botAppToken: async () => missing.length ? null : local?.accessToken ?? null });
    signal.throwIfAborted();
    if (!credential.ok) {
      const platform = credential.reason === 'platform';
      source = platform ? 'platform' : 'local';
      if (scopes.length) {
        const requestable = credential.reason !== 'platform' || hasReason(credential.error, NOT_AUTHORIZED_REASONS);
        return { readiness: {
          state: requestable ? 'user_authorization_required' : 'temporarily_unavailable',
          source, checkedAt: now, missingScopes: platform ? scopes : missing,
        }, authorizeUrl: credential.reason === 'platform' ? credential.authorizeUrl : undefined };
      }
      missingFollowScopes = followScopes;
    } else {
      source = credential.issuer === 'platform' ? 'platform' : 'local';
      granted = credential.issuer === 'platform' ? credential.grantedScopes : local?.scopes;
      missingFollowScopes = granted ? followScopes.filter(scope =>
        !granted!.some(value => larkScopeSatisfies(scope, value))) : undefined;
      const missingGranted = granted
        ? scopes.filter(scope => !granted!.some(value => larkScopeSatisfies(scope, value)))
        : source === 'local' ? missing : [];
      if (scopes.length && missingGranted.length) {
        return { readiness: { state: 'user_authorization_required', source, checkedAt: now,
          missingScopes: missingGranted.length ? missingGranted : scopes,
          ...(missingFollowScopes?.length ? { missingFollowScopes } : {}) } };
      }
    }
  }

  const read = createOncallBotReader(bot, signal, deps.createExecutor);
  const requestUser = async (resource: Parameters<ReadLark>[0], params: URLSearchParams) => {
    if (!credential?.ok) throw new Error('user_authorization_required');
    const path = resource === 'message' ? `messages/${encodeURIComponent(params.get('message_id') ?? '')}` : `${resource}?${params}`;
    const response = await deps.fetch(`${larkHosts(brand, bot.openApiBaseUrl).openApi}/open-apis/im/v1/${path}`, {
      redirect: 'error', headers: { Authorization: `Bearer ${credential.credential}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (response.status >= 500 || response.status === 429) throw new Error('lark_temporarily_unavailable');
    const body = await response.json().catch(error => {
      if (response.status !== 401 && response.status !== 403) throw error;
      return null;
    });
    if (!response.ok && body?.code === 0) throw new Error('lark_temporarily_unavailable');
    return { body, status: response.status };
  };
  const readChats: ReadLark | undefined = credential?.ok
    ? async (resource, params) => (await requestUser(resource, params)).body : undefined;
  const canFallback = !!rules && !!readChats && !!granted?.some(value =>
    larkScopeSatisfies('im:message.group_msg:get_as_user', value));
  const readFallback = canFallback ? readChats : undefined;

  function checked(state: ReadinessState, details?: Pick<ImprovementReadiness, 'missingScopes' | 'missingAppScopes' | 'larkCode'>): CredentialCheck {
    return { readiness: { state, ...(source ? { source } : {}), checkedAt: now,
      ...(missingFollowScopes?.length ? { missingFollowScopes } : {}), ...details },
    ...(state === 'ready' ? { read, ...(readChats && rules ? { readChats } : {}), ...(readFallback ? { readFallback } : {}) } : {}) };
  }
  // OAuth issuance must not depend on IM availability, membership, or chat enumeration.
  if (mode === 'grant') return checked('authorized');
  if (settings.expansion && (!rules || (!('kind' in rules) && !rules.includeRules?.length))) return checked('expansion_include_required');

  let authFailure: CredentialCheck | undefined;
  let appFailure: CredentialCheck | undefined;
  let historyCode: number | undefined;
  let transient = false;
  const codeOf = (body: unknown) => {
    const code = structuredLarkCode(body);
    return code !== undefined && Number.isSafeInteger(code) ? code : undefined;
  };
  const probeChats: ReadLark = async (resource, params) => {
    if (resource !== 'chats') throw new Error('invalid_chat_probe');
    const { body, status } = await requestUser(resource, params);
    const code = codeOf(body);
    const userScopeDenied = code === LARK_CODE_USER_SCOPE_MISSING || code === 99991668 || code === 99991676
      || code === 99991677 || code === 230027;
    if (code === LARK_CODE_APP_SCOPE_MISSING || userScopeDenied || status === 401 || status === 403 && code === undefined) {
      const violations = body?.error?.permission_violations;
      const missing = Array.isArray(violations) ? scopes.filter(scope => violations.some(entry => entry?.subject === scope)) : [];
      authFailure ??= checked(code === LARK_CODE_APP_SCOPE_MISSING ? 'app_permissions_required' : 'user_authorization_required',
        { missingScopes: missing.length ? missing : scopes, larkCode: code });
    } else if (code === undefined || code === 0 && !Array.isArray(body?.data?.items)
      || code !== 0 && classifyLarkError(body).classification === 'transient') {
      transient = true;
    }
    return body;
  };
  const probeHistory = async (chatId: string, chatSource: 'oncall' | 'expansion') => {
    const params = new URLSearchParams({ container_id_type: 'chat', container_id: chatId, page_size: '1' });
    const result = await read('messages', params);
    const code = codeOf(result);
    if (code === LARK_CODE_APP_SCOPE_MISSING) {
      appFailure ??= checked('app_permissions_required', { missingAppScopes: [...ONCALL_APP_SCOPES], larkCode: code });
    } else if (code === undefined || code === 0 && !Array.isArray(result?.data?.items)
      || code !== 0 && classifyLarkError(result).classification === 'transient') {
      transient = true;
    } else if (code !== 0) {
      historyCode ??= code;
    }
    if (result?.code === 0 && Array.isArray(result?.data?.items)) return result;
    // Only an already-granted legacy scope may cover an expansion group the Bot
    // has not joined. Failure of this optional fallback never asks for new OAuth.
    if (code === LARK_CODE_BOT_NOT_IN_CHAT && chatSource === 'expansion' && readFallback) {
      try {
        const fallback = await readFallback('messages', params);
        if (fallback?.code === 0 && Array.isArray(fallback?.data?.items)) return fallback;
      } catch {
        signal.throwIfAborted();
      }
    }
    return result;
  };

  if (rules && groups.length) {
    // A readable Oncall chat alone does not prove that expansion can list the owner's groups.
    try {
      const result = await probeChats('chats', new URLSearchParams({ page_size: '1' }));
      if (result?.code !== 0 || !Array.isArray(result?.data?.items)) return authFailure ?? checked('temporarily_unavailable');
    } catch {
      signal.throwIfAborted();
      return authFailure ?? checked('temporarily_unavailable');
    }
  }
  let historyProbes = 0;
  let boundHistoryFailure = false;
  let expansionMembershipGap = false;
  let otherHistoryFailure = false;
  const incompleteListing = () => { transient = true; };
  for await (const [id, chatSource] of improvementChatCandidates(groups, rules, probeChats, signal, incompleteListing, incompleteListing)) {
    // Directory construction may see more than the historical 24-chat budget;
    // readiness keeps its own bounded admission work instead.
    if (historyProbes >= 24) break;
    historyProbes++;
    try {
      const result = await probeHistory(id, chatSource);
      if (result?.code === 0 && Array.isArray(result?.data?.items)) return checked('ready');
      if (chatSource === 'oncall') boundHistoryFailure = true;
      else if (result?.code === LARK_CODE_BOT_NOT_IN_CHAT) expansionMembershipGap = true;
      else otherHistoryFailure = true;
    } catch {
      signal.throwIfAborted();
      transient = true;
    }
  }
  if (authFailure) return authFailure;
  if (appFailure) return appFailure;
  if (transient) return checked('temporarily_unavailable');
  if (!historyProbes) return checked(rules ? 'no_expansion_groups' : 'no_oncall_groups');
  // Expansion-only membership gaps are collectible coverage, not a failed
  // authorization gate. The collector will record each skipped chat and finish.
  if (expansionMembershipGap && !boundHistoryFailure && !otherHistoryFailure && historyCode === LARK_CODE_BOT_NOT_IN_CHAT) return checked('ready');
  return checked('group_history_unavailable', { larkCode: historyCode });
}

type RuntimeDeps = {
  bot: () => BotConfig; botOpenId?: () => string | undefined; owner: () => string | undefined; groups: () => string[];
  sessions: typeof listSessionsStrict; now: () => number; credential: typeof checkOncallImprovementCredential;
  diagnostics?: typeof oncallAuthorizationDiagnostics;
  exchangeCallback?: typeof handleCallbackUrlDetailed;
  collect: typeof collectImprovementEvidence; analyzer: typeof analyzerFor;
  refreshCard?: (proposal: ImprovementProposal, current: () => boolean) => Promise<void>;
  pair?: (owner: string, nonce: string, code: string) => Promise<string>;
  notify: (proposal: ImprovementProposal, current: () => boolean) => Promise<string>;
  notifyResult?: (notice: Exclude<ImprovementResultNotice, { proposal: true }>, beforeWrite: () => void) => Promise<unknown>;
  notifyStarted?: (owner: string, runId: string, current: () => boolean, signal: AbortSignal) => Promise<unknown>;
};

export function canAuthorizeDraft(readiness: ImprovementReadiness, diagnostics: Awaited<ReturnType<typeof oncallAuthorizationDiagnostics>>): boolean {
  const userScopes = diagnostics.userPermissions.scopes;
  if (!userScopes.length || !readiness.source || diagnostics.appPermissions.status === 'missing'
    || diagnostics.appPermissions.status === 'pending_publication' || diagnostics.userPermissions.status === 'missing'
    || diagnostics.userPermissions.status === 'pending_publication'
    || userScopes.length > 0 && diagnostics.redirect.status === 'missing'
    || diagnostics.publication.status === 'unpublished') return false;
  if (readiness.missingFollowScopes?.length) return true;
  switch (readiness.state) {
    case 'authorized':
    case 'user_authorization_required':
    case 'app_permissions_required':
    case 'no_oncall_groups':
    case 'no_expansion_groups':
    case 'group_history_unavailable':
    case 'temporarily_unavailable':
      return true;
    default:
      return false;
  }
}

function waitingForGroups(readiness: ImprovementReadiness | undefined): boolean {
  return readiness?.state === 'no_oncall_groups' || readiness?.state === 'no_expansion_groups';
}

function stableFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /^[a-z][a-z0-9_]{0,64}$/.test(message) ? message : 'run_failed';
}

// Feishu deduplicates message UUIDs for one hour. Replay only within that window.
const noticeUuidWindowMs = IMPROVEMENT_RESULT_NOTICE_UUID_WINDOW_MS;
const blockedDeliveryCodes = new Set([LARK_CODE_APP_SCOPE_MISSING, LARK_CODE_USER_SCOPE_MISSING, LARK_CODE_USER_OUT_OF_AVAILABILITY]);
const rejectedDeliveryCodes = new Set([...blockedDeliveryCodes, LARK_CODE_FREQUENCY_LIMITED, LARK_CODE_CHAT_RATE_LIMITED]);
const noticeIsUnconfirmed = resultNoticeUnconfirmed;
const resultDeliveryBlocked = isResultDeliveryParked;
const LOCAL_DELIVERY_GUARD_ABORT = Symbol('oncallImprovementLocalDeliveryGuardAbort');

class LocalDeliveryGuardAbortError extends Error {
  readonly [LOCAL_DELIVERY_GUARD_ABORT] = true;
  constructor(readonly reason: 'owner_changed' | 'stale_result_notice') {
    super(reason);
    this.name = 'LocalDeliveryGuardAbortError';
  }
}

function isLocalDeliveryGuardAbort(error: unknown): error is LocalDeliveryGuardAbortError {
  return error instanceof Error && LOCAL_DELIVERY_GUARD_ABORT in error;
}

function attemptDefinitelyUnsent(attempt: unknown): boolean {
  return recoveryNoticeSendNeverLanded(attempt) || rejectedDeliveryCodes.has(extractLarkBusinessCode(attempt) ?? 0);
}

function definitelyUnsent(error: unknown): boolean {
  return [...getLarkGatePriorAttemptErrors(error), error].every(attemptDefinitelyUnsent);
}

const REVOKED_AUTHORITY_STATES = new Set<ImprovementReadiness['state']>([
  'user_authorization_required',
  'app_permissions_required',
  'disabled',
  'paused',
  'owner_unresolved',
]);

function isPendingWikiOnlyApplying(proposal: ImprovementState['proposals'][number]): boolean {
  return proposal.state === 'applying' && !proposal.hasSnapshot && proposal.wikiInbox?.status === 'pending';
}

function hasPendingWikiContinuation(proposals: ImprovementState['proposals']): boolean {
  return proposals.some(
    p => isPendingWikiOnlyApplying(p) || (p.state === 'applied' && p.wikiInbox?.status === 'pending'),
  );
}

function recoverInterrupted(
  options: Parameters<typeof recoverImprovement>[0],
  opts?: { allowWikiContinuation?: boolean },
): { settled: boolean; deferredWiki: boolean } {
  const allowWikiContinuation = opts?.allowWikiContinuation !== false;
  const proposals = options.store.read().proposals;
  let deferredWiki = false;
  for (const proposal of proposals) {
    if (proposal.state !== 'applying' && proposal.state !== 'rolling_back') continue;
    if (isPendingWikiOnlyApplying(proposal) && !allowWikiContinuation && options.current(proposal)) {
      // Wait for persisted fallback evidence authority re-confirmation before
      // writing additional wiki notes, without blocking the probe itself.
      deferredWiki = true;
      continue;
    }
    recoverImprovement(options, proposal.id);
  }
  for (const proposal of proposals) {
    if (proposal.state === 'applied' && proposal.wikiInbox?.status === 'pending' && !options.current(proposal)) {
      try { applyImprovement(options, proposal.id); }
      catch { /* Retry on the next tick. */ }
    }
  }
  const remaining = options.store.read().proposals;
  const hasBlockingActive = remaining.some(p => {
    if (p.state !== 'applying' && p.state !== 'rolling_back') return false;
    if (isPendingWikiOnlyApplying(p) && !allowWikiContinuation && options.current(p)) {
      deferredWiki = true;
      return false;
    }
    return true;
  });
  return { settled: !hasBlockingActive, deferredWiki };
}

function resolveWikiInboxInput(bot: BotConfig, dataDir: string): WikiInboxApplyInput {
  const root = bot.compiledWiki?.root;
  if (typeof root !== 'string' || !root.trim()) {
    return { root: undefined };
  }
  const homeDir = homedir();
  let protectedMcpCapabilities: ReturnType<typeof readGlobalConfig>['protectedMcpCapabilities'];
  try {
    protectedMcpCapabilities = readGlobalConfig().protectedMcpCapabilities;
  } catch {
    return { root, homeDir, denyRootsUnavailable: true };
  }
  const botCliRoots: string[] = [];
  if (bot.cliId) {
    try {
      const adapter = createCliAdapterSync(
        resolveEffectiveCliId(bot.cliId, bot.dshRuntime),
        bot.cliPathOverride,
        { configDir: bot.cliConfigDir },
      );
      botCliRoots.push(...collectCompiledWikiCliCredentialRoots({
        cliConfigDir: bot.cliConfigDir,
        env: bot.env,
        claudeDataDir: adapter.claudeDataDir,
        authPaths: adapter.authPaths,
        spawnEnv: adapter.spawnEnv,
      }));
    } catch {
      return { root, homeDir, denyRootsUnavailable: true };
    }
  } else {
    botCliRoots.push(...collectCompiledWikiCliCredentialRoots({
      cliConfigDir: bot.cliConfigDir,
      env: bot.env,
    }));
  }
  const extraHostRoots = [
    ...botCliRoots,
    pluginsHome(),
    pluginRegistryPath(),
    process.env.BYTEDCLI_HOME?.trim(),
    process.env.BYTEDCLI_CONFIG_DIR?.trim(),
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);
  const extraDenyRoots = resolveDashboardCompiledWikiHostDenyRoots({
    homeDir,
    dataDir,
    loadedBotsConfigPath: getLoadedConfigPath() ?? resolveBotsConfigFile(),
    sandboxDenyPaths: bot.sandboxPaths?.deny,
    readDenyExtraPaths: bot.readDenyExtraPaths,
    protectedMcpCapabilities,
    extraDenyRoots: extraHostRoots,
  });
  if (!extraDenyRoots) {
    return { root, homeDir, denyRootsUnavailable: true };
  }
  return { root, homeDir, extraDenyRoots };
}

export function createOncallImprovementRuntime(appId: string, dataDir: string, deps: RuntimeDeps) {
  const store = new ImprovementStore(dataDir, appId, deps.now);
  const protection = new ProtectedResultStore(dataDir);
  let readiness: ImprovementReadiness | undefined;
  let readinessEpoch: number | undefined;
  // A persisted user issuer may change when a probe settles. Hold its approvals
  // during that probe; malformed stores retain the existing tick retry path.
  let evidenceAuthoritySettled = false;
  try { evidenceAuthoritySettled = store.read().readySource === undefined; } catch { /* retried by tick */ }
  let launchPendingProbe = false;
  let probeGeneration = 0;
  let checkedGroups: string[] | undefined;
  let checking: { epoch: number; groups: string[]; result: Promise<CredentialCheck> } | undefined;
  let running = false;
  let closed = false;
  let controller: AbortController | undefined;
  let deliveringResults = false;
  let pairing: { browser: string; owner: string; nonce: string; code: string; until: number; messageId?: string } | undefined;
  let paired: { browser: string; owner: string; until: number } | undefined;

  const scope = () => {
    const bot = deps.bot(), owner = deps.owner(), config = bot.oncallSelfImprovement;
    const available = eligible(bot) && bot.defaultOncall?.enabled === true;
    const fingerprint = config ? sha256(JSON.stringify([owner, available, bot.defaultOncall?.since,
      bot.defaultOncall?.workingDir, config, boundLarkPlatformPolicy(bot), expansionFor(config, bot),
      ...(config.wikiInboxEnabled === true ? [bot.compiledWiki?.root ?? null] : [])])) : '';
    return { bot, config, owner, available, fingerprint };
  };
  function reconcile() {
    const current = scope();
    const old = store.read();
    if (!current.config && !old.authority) return { ...current, state: old };
    const config = current.config;
    const activeSchedule = current.available && config?.enabled
      ? `${config.time}:${config.timezone}${config.weekdays ? ':' + config.weekdays.join(',') : ''}` : '';
    const state = store.syncAuthority(current.fingerprint, activeSchedule, deps.now());
    if (state.configEpoch !== old.configEpoch || readiness && readinessEpoch !== state.configEpoch) {
      readiness = undefined;
      controller?.abort();
    }
    return { ...current, state };
  }
  const valid = (epoch: number, owner: string) => {
    const ctx = scope();
    const state = store.read();
    return !closed && ctx.available && ctx.config?.enabled === true && ctx.owner === owner
      && ctx.fingerprint === state.authority && epoch === state.configEpoch;
  };
  const canContinueWikiApply = (): boolean => evidenceAuthoritySettled || store.read().readySource === undefined;
  const currentRun = (id: string, epoch: number, owner: string, expected: ImprovementRun['state']) => {
    if (!valid(epoch, owner)) return undefined;
    const run = store.read().run;
    return run?.id === id && run.epoch === epoch && run.state === expected ? run : undefined;
  };
  function migratePendingFailure(ctx: ReturnType<typeof reconcile>) {
    const { owner, state } = ctx;
    const run = state.run;
    if (!owner || !run?.id || run.state !== 'failed' || run.epoch !== state.configEpoch || !valid(run.epoch, owner)) return;
    if (run.resultQueued || (!run.startedNoticeSent || run.manualFailureNotice?.sent) && !state.failureNotice) return;
    store.transaction(disk => {
      if (disk.run?.id !== run.id || disk.run.state !== 'failed' || disk.run.resultQueued || disk.configEpoch !== run.epoch) {
        return { value: undefined, changed: false };
      }
      const manual = disk.run.manualFailureNotice;
      const scheduled = disk.failureNotice;
      // Only upgrade an existing notification obligation. Historical runs
      // without one cannot be distinguished from results already seen.
      if (disk.run.startedNoticeSent && !manual?.sent) {
        (disk.resultNotices ??= []).push({ runId: run.id, owner, error: run.error ?? 'run_failed',
          attemptedAt: manual?.attemptedAt, recordedAt: deps.now(), legacyUuid: `failed-${run.id}` });
      }
      if (scheduled?.epoch === run.epoch && !scheduled.sent && (!disk.run.startedNoticeSent || scheduled.runId !== run.id)) {
        // Old releases could reuse the first failure's ID for subsequent runs.
        // Without that run's timestamps, preserve the unknown receipt without
        // retrying outside a provable deduplication window.
        (disk.resultNotices ??= []).push({ runId: scheduled.runId, owner, error: scheduled.error,
          recordedAt: deps.now(), legacyUuid: `failure-${scheduled.runId}`,
          ...(scheduled.runId === run.id ? { attemptedAt: run.startedAt } : { legacyUnconfirmed: true }) });
      }
      delete disk.run.manualFailureNotice;
      disk.run.resultQueued = true;
      delete disk.failureNotice;
      return { value: undefined };
    });
  }

  function migratePendingProposals(state: ImprovementState) {
    const needsNotice = (proposal: ImprovementState['proposals'][number]) =>
      (proposal.state === 'pending' || proposal.notification.state === 'sending')
      && proposal.notification.state !== 'sent' && proposal.notification.state !== 'failed';
    const queued = new Set(state.resultNotices?.map(notice => notice.runId));
    if (!state.proposals.some(proposal => needsNotice(proposal) && !queued.has(proposal.id))) return;
    store.transaction(disk => {
      const existing = new Set(disk.resultNotices?.map(notice => notice.runId));
      const pending = disk.proposals.filter(proposal => needsNotice(proposal) && !existing.has(proposal.id));
      for (const p of pending) {
        (disk.resultNotices ??= []).push({ proposal: true, runId: p.id, owner: p.owner,
          attemptedAt: p.notification.attemptedAt, recordedAt: deps.now() });
      }
      return { value: undefined, changed: pending.length > 0 };
    });
  }

  async function deliverResults() {
    if (deliveringResults || closed) return;
    const owner = deps.owner();
    if (!owner || !eligible(deps.bot())) return;
    const due = (notice: ImprovementResultNotice) => {
      const now = deps.now();
      const delay = recoveryNoticeRetryDelayMs(notice.retryCount ?? 1);
      return (notice.proposal || !!deps.notifyResult) && notice.owner === owner && !noticeIsUnconfirmed(notice, now)
        && (notice.lastAttemptAt === undefined || now - notice.lastAttemptAt >= delay);
    };
    const snapshot = store.read();
    if (resultDeliveryBlocked(snapshot, owner) || !snapshot.resultNotices?.some(due)) return;
    deliveringResults = true;
    try {
      // Run completion and future ticks can overlap, including across runtime
      // replacement. Only one sender may update a receipt at a time.
      await withFileLock(store.path + '.result-notice', async () => {
        const state = store.read();
        if (resultDeliveryBlocked(state, owner)) return;
        for (const notice of state.resultNotices?.filter(due) ?? []) {
          const ownsResult = () => !closed && deps.owner() === owner && eligible(deps.bot());
          if (!ownsResult()) break;
          const priorAttempt = notice.attemptedAt;
          const proposal = notice.proposal ? store.readProposal(notice.runId) : undefined;
          if (notice.proposal && !proposal) continue;
          let wrote = false;
          let messageId: string | undefined;
          const beforeWrite = () => {
            if (!ownsResult()) throw new LocalDeliveryGuardAbortError('owner_changed');
            const current = store.transaction(state => {
              if (resultDeliveryBlocked(state, owner)) return { value: false, changed: false };
              const record = state.resultNotices?.find(item => item.runId === notice.runId);
              // The transport may call beforeWrite again on an API retry.
              const index = proposal && state.proposals.find(item => item.id === proposal.id);
              if (proposal && (!index || index.state !== proposal.state
                || index.state === 'pending' && !valid(index.epoch, owner))) return { value: false, changed: false };
              if (!record || (wrote
                ? deps.now() - record.attemptedAt! >= noticeUuidWindowMs
                : !due(record))) return { value: false, changed: false };
              record.attemptedAt ??= deps.now();
              record.lastAttemptAt = deps.now();
              if (index) index.notification = { state: 'sending', attemptedAt: record.attemptedAt };
              return { value: true };
            });
            if (!current) throw new LocalDeliveryGuardAbortError('stale_result_notice');
            wrote = true;
          };
          try {
            if (proposal) {
              messageId = await deps.notify(proposal, () => { beforeWrite(); return true; });
            } else if (!notice.proposal) {
              await deps.notifyResult!(notice, beforeWrite);
            }
          } catch (error) {
            if (isLocalDeliveryGuardAbort(error)) {
              const stillOwns = ownsResult();
              if (!wrote) {
                if (error.reason === 'owner_changed' || !stillOwns) {
                  // Local ownership/close guard aborted before any attempt wrote
                  // a receipt: leave the previous owner's notice untouched.
                  break;
                }
                // Same-owner stale notice before any write: keep existing backoff
                // bookkeeping so the superseded/updated notice retries on a later tick.
                store.transaction(state => {
                  const record = state.resultNotices?.find(item => item.runId === notice.runId);
                  if (!record) return { value: undefined, changed: false };
                  record.retryCount = (record.retryCount ?? 0) + 1;
                  record.lastAttemptAt = deps.now();
                  return { value: undefined };
                });
                continue;
              }
              // A prior transport attempt already wrote `attemptedAt` before the
              // retry's `beforeWrite` guard aborted. Evaluate only the prior
              // attempt errors so the local abort itself never strands a provably
              // unsent notice in permanent `unconfirmed`.
              const priorErrors = getLarkGatePriorAttemptErrors(error);
              const priorDefinitelyUnsent = priorErrors.length > 0 && priorErrors.every(attemptDefinitelyUnsent);
              if (priorAttempt === undefined && priorDefinitelyUnsent) {
                store.transaction(state => {
                  const record = state.resultNotices?.find(item => item.runId === notice.runId);
                  if (!record) return { value: undefined, changed: false };
                  delete record.attemptedAt;
                  const index = proposal && state.proposals.find(item => item.id === proposal.id);
                  if (index) index.notification = { state: 'pending' };
                  return { value: undefined };
                });
              }
              if (!stillOwns) break;
              continue;
            }
            const blocked = blockedDeliveryCodes.has(extractLarkBusinessCode(error) ?? 0);
            store.transaction(state => {
              const record = state.resultNotices?.find(item => item.runId === notice.runId);
              if (!record) return { value: undefined, changed: false };
              // Clear the timestamp only for a first, provably unsent attempt.
              // A subsequent transport error cannot settle an earlier attempt.
              if (priorAttempt === undefined && definitelyUnsent(error)) {
                delete record.attemptedAt;
                const index = proposal && state.proposals.find(item => item.id === proposal.id);
                if (index) index.notification = { state: 'pending' };
              }
              record.retryCount = (record.retryCount ?? 0) + 1;
              if (blocked) record.blocked = true;
              record.lastAttemptAt = deps.now();
              if (blocked) parkResultDelivery(state, owner, record.lastAttemptAt);
              return { value: undefined };
            });
            // These responses apply to the app or recipient, so writing more
            // result cards for the same Owner will hit the same rejection.
            if (blocked) break;
            continue;
          }
          const refresh = store.transaction(state => {
            const receipt = state.resultNotices?.find(item => item.runId === notice.runId);
            if (!receipt) return { value: false, changed: false };
            state.resultNotices = state.resultNotices!.filter(item => item.runId !== notice.runId);
            const index = proposal && state.proposals.find(item => item.id === proposal.id);
            if (index && messageId) index.notification = { state: 'sent', messageId, attemptedAt: receipt.attemptedAt };
            // A replay may return the message sent with an older proposal state.
            return { value: !!index && !!messageId && index.state !== 'pending' };
          });
          if (refresh) void refreshCard(notice.runId);
        }
      }, { maxWaitMs: 20, minStaleAgeMs: 1000 });
    } finally { deliveringResults = false; }
  }
  function retryResultDelivery(owner: string): void {
    if (closed || deps.owner() !== owner || !eligible(deps.bot())) throw new Error('owner_required');
    store.transaction(state => {
      const notices = state.resultNotices?.filter(notice => notice.owner === owner) ?? [];
      if (!resultDeliveryBlocked(state, owner) && !notices.some(notice => notice.retiredAt !== undefined)) {
        return { value: undefined, changed: false };
      }
      state.resultDeliveryParked = state.resultDeliveryParked?.filter(entry => entry.owner !== owner);
      if (!state.resultDeliveryParked?.length) delete state.resultDeliveryParked;
      for (const notice of notices) {
        delete notice.blocked;
        delete notice.retiredAt;
        delete notice.lastAttemptAt;
        if (!notice.proposal || noticeIsUnconfirmed(notice, deps.now())) continue;
        const proposal = state.proposals.find(item => item.id === notice.runId);
        if (proposal?.notification.state === 'failed') {
          proposal.notification = { state: 'pending', attemptedAt: notice.attemptedAt };
        }
      }
      return { value: undefined };
    });
    void deliverResults().catch(() => {});
  }

  const draftAuthority = () => {
    const current = scope(), bot = current.bot;
    // 草稿诊断 / 补权 / 授权是在未落盘配置上跑的长链路异步操作。首次配置时没有已保存的
    // oncallSelfImprovement，scope().fingerprint 固定为 ''，若只拼 current.fingerprint 就会漏掉
    // Oncall 启停与工作目录变化：补权写链中途 owner 关闭 Oncall，围栏仍判 current 并继续建版发布。
    // 这里无条件纳入 Oncall 资格与目录的实时状态，使 current() 在任何配置形态下都能发现人工干预。
    return sha256(JSON.stringify([current.fingerprint, current.owner, current.available,
      bot.apiOnly === true, normalizeBrand(bot.brand),
      bot.defaultOncall?.enabled === true, bot.defaultOncall?.since ?? null, bot.defaultOncall?.workingDir ?? null,
      bot.larkAppId, bot.larkAppSecret, bot.openApiBaseUrl,
      boundLarkPlatformPolicy(bot), bot.ownerGroupFollow]));
  };
  async function inspectDraft(bot: BotConfig, owner: string, settings: OncallSelfImprovementConfig, mode: 'grant' | 'probe' = 'probe') {
    const signal = AbortSignal.timeout(28_000);
    const checkedAt = deps.now();
    const policy = boundLarkPlatformPolicy(bot);
    const auth = await deps.credential(bot, owner, mode === 'grant' ? [] : deps.groups(), settings, signal, checkedAt, undefined, mode)
      .catch((): CredentialCheck => ({ readiness: { state: 'temporarily_unavailable', checkedAt,
        source: policy === 'platform-only' ? 'platform' : 'local' } }));
    const diagnostics = await (deps.diagnostics ?? oncallAuthorizationDiagnostics)(bot, settings, auth.readiness.source,
      { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
    const canAuthorize = canAuthorizeDraft(auth.readiness, diagnostics);
    return { auth, diagnostics, canAuthorize };
  }
  const candidates = (includeAllCliSkills = false) => {
    const bot = deps.bot();
    return improvementSkillCandidates(bot.defaultOncall?.workingDir, {
      cliId: bot.cliId, includeUserSkills: true, includeAllCliSkills,
    });
  };
  const publishing = () => {
    const registries = deps.bot().oncallSelfImprovement?.skillRegistries;
    if (!registries) return;
    const paths = new Set(candidates().filter(candidate => candidate.scope === 'project'
      && candidate.sourceLabel === '.botmux/skills').map(candidate => candidate.path));
    return { registries, paths };
  };
  const applyOptions = {
    appId, dataDir, store, publishing,
    wikiInbox: () => resolveWikiInboxInput(deps.bot(), dataDir),
    current: (proposal: Pick<ImprovementProposal, 'epoch' | 'owner'>) => valid(proposal.epoch, proposal.owner),
    allowedSkills: () => new Set(candidates(true).map(c => c.path)
      .filter(path => deps.bot().oncallSelfImprovement?.skillPaths.includes(path))),
  };

  async function permission(ctx: ReturnType<typeof reconcile>, signal: AbortSignal, groups = deps.groups(),
    options: { fresh?: boolean } = {}): Promise<CredentialCheck> {
    const checkedAt = deps.now();
    if (!ctx.available || !ctx.config?.enabled || !ctx.owner) return { readiness: {
      state: !ctx.config?.enabled ? 'disabled' : !ctx.available ? 'paused' : 'owner_unresolved', checkedAt,
    } };
    const epoch = ctx.state.configEpoch;
    // A joining launch needs its own long-lived probe: a cached entry may belong
    // to a 28s dashboard/tick check whose signal aborts mid-collection, and its
    // returned `read` is bound to that short signal.
    if (!options.fresh && checking?.epoch === epoch && isDeepStrictEqual(checking.groups, groups)) return checking.result;
    if (ctx.state.readySource) evidenceAuthoritySettled = false;
    probeGeneration++;
    const result = deps.credential(ctx.bot, ctx.owner, groups, ctx.config, signal, checkedAt)
      .catch((): CredentialCheck => ({ readiness: { state: 'temporarily_unavailable', checkedAt } }));
    const entry = { epoch, groups, result };
    checking = entry;
    try {
      const check = await result;
      if (signal.aborted || !valid(epoch, ctx.owner)) return { readiness: { state: 'paused', checkedAt } };
      if (checking !== entry) return check;
      checkedGroups = groups;
      readiness = check.readiness;
      const previous = store.read();
      const ready = readiness.state === 'ready';
      // Optional follow consent and expansion listing do not supply message
      // evidence. Only a usable legacy fallback makes the user issuer part of
      // the evidence authority and therefore worth invalidating proposals for.
      const readySource = ready && check.readFallback ? readiness.source : undefined;
      if (previous.readyEpoch !== (ready ? epoch : undefined) || previous.readySource !== readySource) {
        store.transaction(state => {
          if (state.configEpoch !== epoch) return { value: undefined, changed: false };
          if (!ready) {
            delete state.readyEpoch;
            return { value: undefined };
          }
          if (state.readySource && state.readySource !== readySource) {
            state.configEpoch++;
            for (const p of state.proposals) if (p.state === 'pending' || p.state === 'approved') p.state = 'superseded';
            store.supersedeRun(state);
          }
          state.readyEpoch = state.configEpoch;
          state.readySource = readySource;
          return { value: undefined };
        });
      }
      const settled = store.read();
      readinessEpoch = settled.configEpoch;
      if (ready && settled.readyEpoch === settled.configEpoch && settled.readySource === readySource) {
        evidenceAuthoritySettled = true;
      }
      return check;
    } finally { if (checking === entry) checking = undefined; }
  }

  const wikiCardRefreshInFlight = new Set<string>();
  async function refreshCard(id: string): Promise<void> {
    if (wikiCardRefreshInFlight.has(id)) return;
    wikiCardRefreshInFlight.add(id);
    try {
      if (closed || !eligible(deps.bot())) return;
      const proposal = store.readProposal(id);
      if (!proposal || deps.owner() !== proposal.owner) return;
      const clearWikiRefresh = () => {
        if (!proposal.wikiCardRefreshPending) return;
        store.transaction(state => {
          const current = state.proposals.find(item => item.id === id);
          if (!current?.wikiCardRefreshPending || current.state !== proposal.state
            || current.version !== proposal.version
            || JSON.stringify(current.wikiInbox) !== JSON.stringify(proposal.wikiInbox)) {
            return { value: undefined, changed: false };
          }
          delete current.wikiCardRefreshPending;
          return { value: undefined };
        });
      };
      if (proposal.state === 'pending' || !proposal.notification.messageId) {
        clearWikiRefresh();
        return;
      }
      await deps.refreshCard?.(proposal, () => !closed && eligible(deps.bot()) && deps.owner() === proposal.owner);
      clearWikiRefresh();
    } catch { /* Decisions and batch outcomes are persisted independently of the DM. */ }
    finally { wikiCardRefreshInFlight.delete(id); }
  }

  function refreshSettledWikiCards(): void {
    for (const proposal of store.read().proposals) {
      if (proposal.wikiCardRefreshPending) void refreshCard(proposal.id);
    }
  }

  type Start = { status: string; id?: string };
  async function launch(key?: string, actor?: string): Promise<Start> {
    if (closed) return { status: 'paused' };
    const replay = key && store.manualRun(key);
    if (replay) return { status: 'duplicate', id: replay };
    if (running) return { status: 'busy' };
    running = true;
    let respond!: (result: Start) => void;
    const started = new Promise<Start>(resolve => { respond = resolve; });
    const cancel = new AbortController();
    let holdingAuthority = false;
    try {
      const pre = scope();
      const preState = store.read();
      const preEligible = pre.available && pre.config?.enabled === true && !!pre.owner && (!actor || pre.owner === actor);
      const preDue = preEligible && (key !== undefined || (() => {
        const w = improvementWindow(pre.config!, deps.now());
        const r = preState.run;
        const resuming = r?.state === 'running' && r.date === w.date && r.epoch === preState.configEpoch;
        return resuming || (w.dueAt !== undefined && w.dueAt <= deps.now()
          && w.dueAt > (preState.scheduleSince ?? 0) && preState.daily[w.date] === undefined);
      })());
      if (preDue && preState.readySource) {
        launchPendingProbe = true;
        holdingAuthority = true;
      }
      mkdirSync(dirname(store.path), { recursive: true, mode: 0o700 });
      void withFileLock(store.path + '.run', async () => {
        const recovery = recoverInterrupted(applyOptions, { allowWikiContinuation: canContinueWikiApply() });
        refreshSettledWikiCards();
        if (!eligible(deps.bot()) || !recovery.settled || recovery.deferredWiki) { respond({ status: 'paused' }); return; }
        const initial = reconcile();
        controller = cancel;
        if (!initial.owner || (actor && initial.owner !== actor) || !initial.available || !initial.config?.enabled) { respond({ status: 'paused' }); return; }
        const { config: settings, owner } = initial;
        const window = improvementWindow(settings, deps.now());
        const dueAt = window.dueAt;
        migratePendingFailure(initial);
        migratePendingProposals(initial.state);
        void deliverResults().catch(() => {});
        const oldRun = initial.state.run;
        const resume = oldRun?.state === 'running' && oldRun.date === window.date && oldRun.epoch === initial.state.configEpoch;
        if (oldRun?.state === 'running' && !resume) {
          store.transaction(state => {
            if (state.run?.id === oldRun.id && state.run.state === 'running') {
              state.run.state = 'failed';
              state.run.error = 'run_interrupted';
              delete state.run.progress;
              store.enqueueResult(state, state.run, state.run.owner ?? owner, { error: state.run.error });
            }
            return { value: undefined };
          });
          void deliverResults().catch(() => {});
        }
        if (!key && !resume && (dueAt === undefined || dueAt > deps.now()
          || dueAt <= (initial.state.scheduleSince ?? 0) || initial.state.daily[window.date] !== undefined)) {
          respond({ status: 'not_due' }); return;
        }
        const expansion = expansionFor(settings, initial.bot);
        const batches = settings.skillPaths.length + Number(settings.teamRole) + Number(!!expansion);
        const budget = 150_000 + ANALYZER_TIMEOUT_MS * batches;
        const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(budget)]);
        const groups = deps.groups();
        const checkingPermission = permission(initial, signal, groups, { fresh: true });
        if (holdingAuthority) {
          launchPendingProbe = false;
          holdingAuthority = false;
        }
        const generation = probeGeneration;
        const check = await checkingPermission;
        const current = reconcile();
        const epoch = current.state.configEpoch;
        if (generation !== probeGeneration || !valid(epoch, owner) || initial.fingerprint !== current.fingerprint) {
          respond({ status: 'stale' }); return;
        }
        const currentResume = resume && oldRun.epoch === epoch;
        // No evidence source yet. Leave today's automatic slot unclaimed so a later
        // binding can run in this window. Previously claimed runs must still settle.
        if (!key && !currentResume && (waitingForGroups(check.readiness) || !isDeepStrictEqual(groups, deps.groups()))) {
          respond({ status: 'waiting_for_groups' }); return;
        }
        const claimed = currentResume ? { status: 'claimed', id: oldRun.id }
          : store.claim(key ?? window.date, window.date, epoch, deps.now(), key !== undefined, owner);
        respond(key && currentResume ? { status: 'busy', id: claimed.id } : claimed);
        if (claimed.status !== 'claimed' || !claimed.id) return;
        const runId = claimed.id;
        const manual = currentResume ? initial.state.daily[oldRun.date] !== oldRun.id : key !== undefined;
        const progress = (next: NonNullable<ImprovementRun['progress']>) => {
          try {
            store.transaction(state => {
              if (state.run?.id !== runId || state.run.state !== 'running') return { value: undefined, changed: false };
              state.run.progress = next;
              return { value: undefined };
            });
          } catch { /* Progress is display only; never fail the run over it. */ }
        };
        let startWriteAttempted = false;
        let startDelivery: Promise<unknown> | undefined;
        // An interrupted start can reuse the same UUID while the run is still active.
        if (manual && !resultDeliveryBlocked(store.read(), owner)
          && (!currentResume || !oldRun.startedNoticeSent && deps.now() - oldRun.startedAt < noticeUuidWindowMs)) {
          startDelivery = deps.notifyStarted?.(owner, runId, () => {
            const run = currentRun(runId, epoch, owner, 'running');
            const allowed = !!run && !run.startedNoticeSent && !resultDeliveryBlocked(store.read(), owner)
              && (!currentResume || deps.now() - run.startedAt < noticeUuidWindowMs);
            if (allowed) startWriteAttempted = true;
            return allowed;
          }, signal).then(() => {
            store.transaction(state => {
              if (state.run?.id !== runId || state.configEpoch !== epoch
                || state.run.state !== 'running') {
                return { value: undefined, changed: false };
              }
              state.run.startedNoticeSent = true;
              return { value: undefined };
            });
          }).catch(() => {});
        }
        progress({ stage: 'reading' });
        try {
          if (signal.aborted) throw new Error('run_timeout');
          if (!check.read) throw new Error(check.readiness.state);
          const analyzer = deps.analyzer(settings.analyzer, current.bot, dataDir);
          const targets = readImprovementTargets(appId, dataDir, settings.teamRole, settings.skillPaths.filter(path => applyOptions.allowedSkills().has(path)));
          if (targets.length !== settings.skillPaths.length + Number(settings.teamRole)) throw new Error('skill_not_allowed');
          // The next automatic window owns the scheduled boundary itself.
          const end = !manual && dueAt !== undefined ? dueAt - 1 : deps.now();
          const provider: AnalyzerProvider = {
            analyze: async (system, payload, analysisSignal) => {
              if (!valid(epoch, owner)) throw new Error('authority_changed');
              // Follow the Bot's live launch for each model call, including directory selection.
              const active = settings.analyzer.kind === 'bot-cli' || (process.platform === 'darwin' && settings.analyzer.kind === 'isolated-cli')
                ? deps.analyzer(settings.analyzer, deps.bot(), dataDir, () => {
                  if (!valid(epoch, owner)) throw new Error('authority_changed');
                  return deps.bot();
                }) : analyzer;
              const result = await active.analyze(system, payload, analysisSignal);
              if (!valid(epoch, owner)) throw new Error('authority_changed');
              return result;
            },
          };
          if (expansion) prepareImprovementTargets(targets, settings.analyzer.kind);
          const { evidence, coverage } = await deps.collect({ appId, botOpenId: deps.botOpenId?.(), owner, from: window.startAt,
            to: end, groups: deps.groups(), sessions: deps.sessions(), expansion,
            read: check.read, ...(check.readChats ? { readChats: check.readChats } : {}),
            ...(check.readFallback ? { readFallback: check.readFallback } : {}), protection, signal,
            traceBot: settings.analyzer.kind === 'bot-cli' ? current.bot : undefined,
            selectExpansionChats: expansion
              ? payload => selectImprovementChats(provider, payload, signal, settings.reviewPrompt)
              : undefined });
          if (!valid(epoch, owner)) throw new Error('authority_changed');
          const dropped: DroppedEdit[] = [];
          const wikiNotes: ImprovementWikiNote[] = [];
          const wikiTarget = settings.wikiInboxEnabled === true
            ? validateWikiInboxTarget(resolveWikiInboxInput(deps.bot(), dataDir))
            : undefined;
          const wikiInboxEnabled = wikiTarget?.ok === true;
          const wikiRoot = wikiTarget?.ok ? wikiTarget.canonicalRoot : undefined;
          const existingWikiFactDigests = wikiTarget?.ok
            ? collectKnownWikiFactDigests(store, wikiTarget)
            : undefined;
          const budgetGaps = new Set(coverage.chatsSkipped.filter(gap => gap.reason === 'evidence_budget').map(gap => gap.chatId));
          const edits = await analyzeImprovement(provider, targets, evidence, signal, dropped,
            (done, total) => progress({ stage: 'analyzing', done, total }), {
              reviewPrompt: settings.reviewPrompt, analyzerKind: settings.analyzer.kind,
              ...(wikiInboxEnabled ? { wikiInboxEnabled: true, wikiNotes, existingWikiFactDigests } : {}),
              onEvidenceOmitted: omitted => {
                coverage.truncated = true;
                for (const { chatId } of omitted) {
                  if (!chatId || budgetGaps.has(chatId)) continue;
                  budgetGaps.add(chatId);
                  coverage.chatsSkipped.push({ chatId, reason: 'evidence_budget' });
                }
              },
            });
          signal.throwIfAborted();
          if (startWriteAttempted) await startDelivery;
          store.transaction(state => {
            if (state.run?.id !== runId || state.run.state !== 'running' || closed) return { value: undefined, changed: false };
            if (!valid(epoch, owner)) {
              store.supersedeRun(state);
              return { value: undefined };
            }
            state.run.coverage = coverage;
            delete state.run.progress;
            if (!evidence.length && !coverage.chatsRead
              && coverage.chatsSkipped.some(gap => gap.reason === 'history_permission_denied')) {
              state.run.state = 'failed';
              state.run.error = 'history_permission_denied';
              store.enqueueResult(state, state.run, owner, { error: state.run.error });
              return { value: undefined };
            }
            state.run.state = 'done';
            if (edits.length || wikiNotes.length) {
              const ids = new Set([
                ...edits.flatMap(edit => edit.evidenceIds),
                ...wikiNotes.flatMap(note => note.evidenceIds),
              ]);
              const versionPayload = wikiNotes.length ? { edits, wikiNotes } : edits;
              store.addProposal(state, { id: runId, version: sha256(JSON.stringify(versionPayload)), nonce: randomUUID(),
                epoch, owner, createdAt: deps.now(), state: 'pending', edits,
                ...(wikiNotes.length ? { wikiNotes, ...(wikiRoot ? { wikiRoot } : {}) } : {}),
                coverage,
                evidence: evidence.filter(e => ids.has(e.id))
                  .map(({ text: _text, context: _context, archivedTrace: _archive, ...ref }) => ref),
                notification: { state: 'pending' }, ...(dropped.length ? { dropped: dropped.slice(0, 12) } : {}) });
              store.enqueueResult(state, state.run, owner, { proposal: true });
            } else {
              store.enqueueResult(state, state.run, owner, { coverage });
            }
            return { value: undefined };
          });
          void deliverResults().catch(() => {});
        } catch (error) {
          // If the start card already reached the send path, settle its receipt
          // first. A restart during that send can then still resume the run.
          if (startWriteAttempted) await startDelivery;
          const failure = signal.aborted && !cancel.signal.aborted ? 'run_timeout' : stableFailure(error);
          const output = (error as { analyzerOutput?: unknown } | undefined)?.analyzerOutput;
          if (typeof output === 'string') {
            try {
              atomicWriteFileSync(`${store.path}.last-rejected-output.json`,
                JSON.stringify({ runId, at: deps.now(), error: failure, output: output.slice(0, 250_000) }, null, 1), { mode: 0o600 });
            } catch { /* Diagnostics must never change the run outcome. */ }
          }
          store.transaction(state => {
            if (closed || state.run?.id !== runId || state.run.state !== 'running') return { value: undefined, changed: false };
            if (valid(epoch, owner)) {
              state.run.state = 'failed';
              state.run.error = failure;
              delete state.run.progress;
              store.enqueueResult(state, state.run, owner, { error: failure });
            } else {
              store.supersedeRun(state);
            }
            return { value: undefined };
          });
          void deliverResults().catch(() => {});
        }
      }, { maxWaitMs: 20, minStaleAgeMs: 1000 }).catch(error => {
        respond({ status: error instanceof FileLockTimeoutError ? 'busy' : 'temporarily_unavailable' });
      }).finally(() => {
        if (holdingAuthority) {
          launchPendingProbe = false;
          holdingAuthority = false;
        }
        if (controller === cancel) controller = undefined;
        running = false;
      });
    } catch {
      if (holdingAuthority) {
        launchPendingProbe = false;
        holdingAuthority = false;
      }
      running = false;
      if (controller === cancel) controller = undefined;
      respond({ status: 'temporarily_unavailable' });
    }
    return started;
  }

  function decide(input: { id: string; version: string; owner: string; decision: 'approve' | 'reject';
    selected?: string[]; includeWikiNotes?: boolean; card?: { nonce: string; messageId: string } }): string {
    reconcile();
    return store.transaction(state => {
      const proposal = state.proposals.find(p => p.id === input.id);
      if (!proposal || proposal.version !== input.version || proposal.owner !== input.owner || deps.owner() !== input.owner
        || (input.card && (input.card.nonce !== proposal.nonce || input.card.messageId !== proposal.notification.messageId))) {
        return { value: 'invalid_proposal', changed: false };
      }
      if (proposal.state !== 'pending') return { value: proposal.state, changed: false };
      if (!valid(proposal.epoch, proposal.owner)) return { value: 'superseded', changed: false };
      if (input.includeWikiNotes !== undefined && typeof input.includeWikiNotes !== 'boolean') {
        return { value: 'invalid_targets', changed: false };
      }
      const hasWikiNotes = proposal.hasWikiNotes === true;
      const includeWikiNotes = input.decision === 'approve' && hasWikiNotes && input.includeWikiNotes === true;
      if (input.selected && !input.selected.every(id => proposal.targetIds.includes(id))) {
        return { value: 'invalid_targets', changed: false };
      }
      const effectiveEditCount = input.selected ? input.selected.length : proposal.targetIds.length;
      if (input.decision === 'approve') {
        if (hasWikiNotes && effectiveEditCount === 0 && !includeWikiNotes) {
          return { value: 'wiki_notes_confirmation_required', changed: false };
        }
        if (input.selected && !input.selected.length && !includeWikiNotes) {
          return { value: 'invalid_targets', changed: false };
        }
      } else if (input.selected && !input.selected.length && !hasWikiNotes) {
        return { value: 'invalid_targets', changed: false };
      }
      if (input.selected) proposal.selected = [...new Set(input.selected)];
      if (input.decision === 'approve' && hasWikiNotes) {
        proposal.includeWikiNotes = includeWikiNotes;
      }
      proposal.state = input.decision === 'approve' ? 'approved' : 'rejected';
      return { value: proposal.state };
    });
  }

  let publishingSkills = false;
  async function processPublications(): Promise<void> {
    if (publishingSkills || closed) return;
    const jobs = store.read().proposals.filter(p => p.publicationTracePending || p.publications?.some(publicationPending));
    if (!jobs.length) return;
    publishingSkills = true;
    try {
      for (const proposal of jobs) {
        if (closed) break;
        await processSkillPublications({
          store,
          current: (p, job) => {
            if (!valid(p.epoch, p.owner)) return;
            const configured = publishing();
            const target = p.edits.find(edit => edit.targetId === job.targetId)?.target;
            if (target?.kind === 'skill' && configured?.paths.has(target.path)) return configured.registries[job.registry];
          },
          trace: p => recordOncallSkillPublication(deps.bot(), p),
        }, proposal.id);
        if (proposal.publications?.some(publicationPending)) void refreshCard(proposal.id);
      }
    } catch (error) {
      if (!(error instanceof FileLockTimeoutError)) logger.warn('[oncall-improvement] skill publication unavailable');
    } finally {
      publishingSkills = false;
      void deliverResults().catch(() => {});
    }
  }

  function processApproved(proposals: ImprovementState['proposals']): void {
    // A fallback loss may supersede approvals while its probe is in flight.
    // Applied-proposal publications are independent and must keep progressing;
    // interrupted wiki-only and pending wikiInbox continuations wait until
    // fallback authority is settled, or settle immediately on invalidation/revocation.
    const wikiAllowed = canContinueWikiApply();
    for (const proposal of proposals) {
      try {
        if (evidenceAuthoritySettled && !launchPendingProbe && proposal.state === 'approved') {
          applyImprovement(applyOptions, proposal.id);
        } else if (isPendingWikiOnlyApplying(proposal)) {
          if (wikiAllowed || !applyOptions.current(proposal)) {
            recoverImprovement(applyOptions, proposal.id);
          } else if (readiness && readinessEpoch === proposal.epoch && REVOKED_AUTHORITY_STATES.has(readiness.state)) {
            abortPendingWikiInbox(applyOptions, proposal.id, readiness.state);
          }
        } else if (proposal.state === 'applied' && proposal.wikiInbox?.status === 'pending') {
          if (wikiAllowed || !applyOptions.current(proposal)) {
            applyImprovement(applyOptions, proposal.id);
          } else if (readiness && readinessEpoch === proposal.epoch && REVOKED_AUTHORITY_STATES.has(readiness.state)) {
            abortPendingWikiInbox(applyOptions, proposal.id, readiness.state);
          }
        }
      } catch {
        logger.warn('[oncall-improvement] proposal application unavailable');
      }
    }
    void processPublications().catch(() => {});
  }

  function processApplies(): void {
    try {
      const recovery = recoverInterrupted(applyOptions, { allowWikiContinuation: canContinueWikiApply() });
      if (!recovery.settled || !eligible(deps.bot())) return;
      processApproved(store.read().proposals);
    } finally {
      refreshSettledWikiCards();
    }
  }

  function status(owner: string, before?: string) {
    const ctx = reconcile();
    const storedRun = ctx.state.run;
    const run = storedRun?.owner && storedRun.owner !== owner ? undefined : storedRun;
    const owned = ctx.state.proposals.filter(p => p.owner === owner).reverse();
    const offset = before ? owned.findIndex(p => p.id === before) + 1 : 0;
    const page = owned.slice(offset, offset + 6);
    const visible = page.flatMap(entry => store.loadProposal(entry) ?? []);
    const botCliUnavailableReason = currentBotCliUnavailableReason(ctx.bot, dataDir);
    const resultDelivery = { blocked: 0, retired: 0, unconfirmed: 0 };
    const now = deps.now();
    const parked = resultDeliveryBlocked(ctx.state, owner);
    for (const notice of ctx.state.resultNotices ?? []) {
      if (notice.owner !== owner) continue;
      if (noticeIsUnconfirmed(notice, now)) resultDelivery.unconfirmed++;
      else if (parked || notice.retiredAt !== undefined) resultDelivery.retired++;
      else if (notice.blocked) resultDelivery.blocked++;
    }
    return {
      config: ctx.config ?? null, available: ctx.available, readiness: readiness ?? null,
      botCliEligible: !botCliUnavailableReason, botCliUnavailableReason,
      nextAt: ctx.config?.enabled && ctx.available ? improvementWindow(ctx.config, deps.now()).nextAt : null,
      pendingCount: owned.filter(entry => entry.state === 'pending').length,
      candidates: candidates(), run: run ?? null, resultDelivery,
      ...(run?.id ? { runHasProposal: owned.some(entry => entry.id === run.id) } : {}),
      cursorExpired: !!before && offset === 0,
      nextCursor: owned.length > offset + page.length ? page.at(-1)?.id : undefined,
      proposals: visible.map(p => ({
        id: p.id, version: p.version, createdAt: p.createdAt, state: p.state, coverage: p.coverage, evidence: p.evidence,
        notification: p.notification.state, error: p.error, hasSnapshot: !!p.snapshots?.length, selected: p.selected, dropped: p.dropped,
        publications: p.publications,
        ...(p.wikiNotes?.length ? {
          wikiNotes: p.wikiNotes,
          wikiNotePreviews: p.wikiNotes.map(note => {
            try { return formatWikiInboxNotePreview(p.id, p.createdAt, note); }
            catch { return { markdown: note.body, lineCount: note.body.split('\n').length, maxLines: 50, truncated: false, sha256: '', factDigest: '' }; }
          }),
        } : {}),
        ...(p.includeWikiNotes !== undefined ? { includeWikiNotes: p.includeWikiNotes } : {}),
        ...(p.wikiRoot ? { wikiRoot: p.wikiRoot } : {}),
        ...(p.wikiInbox ? { wikiInbox: p.wikiInbox } : {}),
        snapshot: p.snapshots?.map(s => ({ kind: s.file.kind, path: s.file.kind === 'skill' ? s.file.path : undefined,
          existed: s.before !== null, expectedNewSha256: s.expectedNewSha256 })),
        edits: p.edits.map(e => ({ targetId: e.targetId, kind: e.target.kind, path: e.target.kind === 'skill' ? e.target.path : undefined,
          rationale: e.rationale, evidenceIds: e.evidenceIds, diff: e.diff })),
      })),
    };
  }

  async function authorizeDraft(settings: OncallSelfImprovementConfig) {
    const bot = deps.bot(), owner = deps.owner();
    if (!eligible(bot) || !owner) throw new Error('owner_required');
    const fingerprint = draftAuthority();
    const current = () => !closed && draftAuthority() === fingerprint;
    const { auth, diagnostics, canAuthorize } = await inspectDraft(bot, owner, settings, 'grant');
    if (!current()) throw new Error('configuration_changed');
    if (!canAuthorize) return { readiness: auth.readiness, diagnostics, canAuthorize };
    const scopes = authorizationScopes(settings, bot.ownerGroupFollow);
    if (auth.readiness.source === 'local') {
      const brand = normalizeBrand(bot.brand);
      // Reconcile the hosted proxy transport before minting the direct OAuth
      // URL: generateAuthUrl requires it for a hosted app and this retries a
      // transport that was unavailable at startup.
      syncHostedOAuthTransport(bot);
      return { readiness: auth.readiness, diagnostics, canAuthorize,
        authUrl: generateAuthUrl(appId, bot.larkAppSecret, brand, scopes, owner, bot.openApiBaseUrl,
          bot.clientAssertion, { includeDefaultScopes: false }).authUrl };
    }
    const result = await askPlatformToAuthorize({ botConfig: bot, openId: owner, scopes, tools: ['lark-cli'], isCurrent: current });
    if (!current()) throw new Error('configuration_changed');
    if (result.kind === 'scope_not_enabled' && boundLarkPlatformPolicy(bot) === 'prefer-bot-app' && botAppUserOAuthConfigured(bot)) {
      logger.info(`[oncall-improvement] using bot-app OAuth after platform rejected scopes: ${result.notEnabledScopes.join(' ')}`);
      const brand = normalizeBrand(bot.brand);
      syncHostedOAuthTransport(bot);
      return { readiness: auth.readiness, diagnostics, canAuthorize,
        authUrl: generateAuthUrl(appId, bot.larkAppSecret, brand, scopes, owner, bot.openApiBaseUrl,
          bot.clientAssertion, { includeDefaultScopes: false }).authUrl };
    }
    const page = auth.authorizeUrl ?? platformAuthorizeUrl();
    if (result.kind === 'ready') {
      const rechecked = await deps.credential(bot, owner, deps.groups(), settings, AbortSignal.timeout(28_000), deps.now());
      if (!current()) throw new Error('configuration_changed');
      const canReauthorize = canAuthorizeDraft(rechecked.readiness, diagnostics);
      return { readiness: rechecked.readiness, diagnostics,
        canAuthorize: canReauthorize, delivery: result.kind,
        ...(canReauthorize && page ? { authUrl: platformIncrementalAuthorizeUrl(page, scopes) } : {}) };
    }
    return { readiness: auth.readiness, diagnostics, canAuthorize, delivery: result.kind,
      ...(result.kind === 'legacy' && page ? { authUrl: platformIncrementalAuthorizeUrl(page, scopes) } : {}) };
  }

  return {
    status,
    async repairPermissions(settings: OncallSelfImprovementConfig) {
      const ctx = scope();
      if (!ctx.available || !ctx.owner) throw new Error('owner_required');
      const fingerprint = draftAuthority();
      const current = () => !closed && draftAuthority() === fingerprint;
      const result = await repairOncallPermissions({ bot: ctx.bot, settings, current });
      if (!current()) throw new Error('configuration_changed');
      const checked = await inspectDraft(ctx.bot, ctx.owner, settings, 'grant');
      if (!current()) throw new Error('configuration_changed');
      return { ...result, readiness: checked.auth.readiness, diagnostics: checked.diagnostics,
        canAuthorize: result.ok && checked.canAuthorize };
    },
    async requestDashboardPair(browser: string) {
      const owner = deps.owner();
      if (closed || !owner || !deps.pair || !eligible(deps.bot())) return undefined;
      if (pairing && pairing.until > deps.now() && pairing.owner === owner) {
        return pairing.browser === browser && pairing.messageId ? pairing.code : undefined;
      }
      const nonce = randomUUID();
      const request: NonNullable<typeof pairing> = { browser, owner, nonce, code: nonce.slice(-6).toUpperCase(), until: deps.now() + 180_000 };
      pairing = request;
      try {
        const messageId = await deps.pair(owner, request.nonce, request.code);
        if (closed || pairing !== request || deps.owner() !== owner || !eligible(deps.bot()) || !messageId) {
          if (pairing === request) pairing = undefined;
          return undefined;
        }
        pairing.messageId = messageId;
        return request.code;
      } catch {
        if (pairing === request) pairing = undefined;
        return undefined;
      }
    },
    confirmDashboardPair(owner: string, messageId: string, nonce: string) {
      if (closed || !eligible(deps.bot()) || !pairing || !Boolean(pairing.messageId)
        || pairing.until <= deps.now() || pairing.owner !== owner || deps.owner() !== owner
        || pairing.messageId !== messageId || pairing.nonce !== nonce) return false;
      paired = { browser: pairing.browser, owner, until: deps.now() + 3_600_000 };
      pairing = undefined;
      return true;
    },
    dashboardPaired(browser: string, owner: string) {
      return !closed && eligible(deps.bot()) && paired?.browser === browser
        && paired.owner === owner && deps.owner() === owner && paired.until > deps.now();
    },
    decide,
    processApplies,
    retryResultDelivery,
    refreshCard,
    run: launch,
    configChanged: reconcile,
    stop() { closed = true; pairing = undefined; paired = undefined; controller?.abort(); },
    async check() {
      return (await permission(reconcile(), AbortSignal.timeout(28_000))).readiness;
    },
    async checkDraft(settings: OncallSelfImprovementConfig) {
      const bot = deps.bot(), owner = deps.owner();
      if (!eligible(bot) || !owner) throw new Error('owner_required');
      const fingerprint = draftAuthority();
      const { auth, diagnostics, canAuthorize } = await inspectDraft(bot, owner, settings);
      if (closed || draftAuthority() !== fingerprint) throw new Error('configuration_changed');
      return { readiness: auth.readiness, diagnostics, canAuthorize };
    },
    authorizeDraft,
    async completeAuthorization(callbackUrl: string, settings?: OncallSelfImprovementConfig) {
      const bot = deps.bot(), owner = deps.owner();
      if (!eligible(bot) || !owner) throw new Error('owner_required');
      const trimmed = callbackUrl.trim();
      if (!isCallbackUrl(trimmed)) throw new Error('invalid_callback_url');
      const fingerprint = draftAuthority();
      const current = () => !closed && draftAuthority() === fingerprint;
      if (!current()) throw new Error('configuration_changed');
      syncHostedOAuthTransport(bot);
      const detailed = await (deps.exchangeCallback ?? handleCallbackUrlDetailed)(trimmed, { expectedAppId: appId });
      if (!current()) throw new Error('configuration_changed');
      const exchanged = !!detailed?.message.startsWith('✅');
      const checked = settings ? await inspectDraft(bot, owner, settings) : undefined;
      const fallbackReadiness = !settings
        ? (await permission(reconcile(), AbortSignal.timeout(28_000), undefined, { fresh: true })).readiness
        : undefined;
      if (!current()) throw new Error('configuration_changed');
      const nextReadiness = checked?.auth.readiness ?? fallbackReadiness!;
      const ok = exchanged || nextReadiness.state === 'ready';
      return {
        ok,
        ...(exchanged && detailed?.message ? { message: detailed.message } : !ok && detailed?.message ? { message: detailed.message } : {}),
        ...(exchanged && detailed?.warning ? { warning: detailed.warning } : {}),
        readiness: nextReadiness,
        ...(checked ? { diagnostics: checked.diagnostics, canAuthorize: checked.canAuthorize } : {}),
      };
    },
    async requestAuthorization() {
      const ctx = reconcile();
      if (!ctx.config?.enabled || !ctx.owner || !ctx.available) {
        return { readiness: (await permission(ctx, AbortSignal.timeout(28_000))).readiness };
      }
      return authorizeDraft(ctx.config);
    },
    rollback(id: string, owner: string, version: string) {
      return deps.owner() === owner && rollbackImprovement(applyOptions, id, owner, version);
    },
    async tick() {
      if (closed) return;
      try {
        const recovery = recoverInterrupted(applyOptions, { allowWikiContinuation: canContinueWikiApply() });
        if (!recovery.settled || !eligible(deps.bot())) return;
        const ctx = reconcile();
        if (!ctx.config && !ctx.state.proposals.length && !ctx.state.resultNotices?.length) return;
        migratePendingFailure(ctx);
        migratePendingProposals(ctx.state);
        void deliverResults().catch(() => {});
        if (ctx.available && ctx.owner && ctx.config?.enabled) {
          const due = improvementWindow(ctx.config, deps.now());
          const canRun = ctx.state.run?.state === 'running' || (due.dueAt !== undefined && due.dueAt <= deps.now()
            && due.dueAt > (ctx.state.scheduleSince ?? 0) && ctx.state.daily[due.date] === undefined);
          const refreshDue = !readiness || deps.now() - readiness.checkedAt >= 120_000
            || waitingForGroups(readiness) && ((canRun && due.dueAt !== undefined && readiness.checkedAt < due.dueAt)
              || !isDeepStrictEqual(checkedGroups, deps.groups()));
          const needsWikiAuthorityProbe = hasPendingWikiContinuation(ctx.state.proposals)
            && !canContinueWikiApply()
            && (!readiness || readinessEpoch !== ctx.state.configEpoch
              || (!REVOKED_AUTHORITY_STATES.has(readiness.state) && readiness.state !== 'temporarily_unavailable'));
          if (canRun && !recovery.deferredWiki && (ctx.state.run?.state === 'running' || !waitingForGroups(readiness) || refreshDue)) void launch();
          else if (!running && !checking && (refreshDue || needsWikiAuthorityProbe)) {
            await permission(ctx, AbortSignal.timeout(28_000));
          }
        }
        if (closed) return;
        // Run against fresh store proposals after any probe started above so a
        // pending authority transition (or revocation) cannot race an approval or
        // wiki-only continuation into writing.
        processApproved(store.read().proposals);
      } finally {
        refreshSettledWikiCards();
      }
    },
  };
}

const runtimes = new Map<string, ReturnType<typeof createOncallImprovementRuntime>>();
export function getOncallImprovementRuntime(appId: string) { return runtimes.get(appId); }

export function startOncallImprovement(appId: string, dataDir: string) {
  if (!eligible(getBot(appId).config)) {
    const options = { appId, dataDir, store: new ImprovementStore(dataDir, appId),
      current: () => false, allowedSkills: () => new Set<string>() };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const recover = () => {
      timer = undefined;
      try { if (recoverInterrupted(options).settled) return; }
      catch { /* Local store/lock errors are retried without starting the runtime. */ }
      timer = setTimeout(recover, 5000);
      timer.unref?.();
    };
    recover();
    return { stop() { clearTimeout(timer); } };
  }
  const card = (proposal: ImprovementProposal) =>
    buildOncallImprovementCard(proposal, localeForBot(appId) === 'en', improvementDashboardUrl(appId));
  const runtime = createOncallImprovementRuntime(appId, dataDir, {
    bot: () => getBot(appId).config, botOpenId: () => getBotOpenId(appId), owner: () => getStrictOwnerOpenId(appId),
    groups: () => listOncallChats(appId).map(chat => chat.chatId),
    sessions: listSessionsStrict, now: Date.now, credential: checkOncallImprovementCredential,
    collect: collectImprovementEvidence, analyzer: analyzerFor,
    refreshCard: (proposal, current) => updateMessage(appId, proposal.notification.messageId!,
      card(proposal),
      { beforeWrite: () => { if (!current()) throw new Error('owner_changed'); } }),
    pair: (owner, nonce, code) => {
      const english = localeForBot(appId) === 'en';
      const title = english ? 'Verify the Dashboard for Oncall improvements' : '验证 Dashboard 的 Oncall 自我改进权限';
      return sendUserMessage(appId, owner, JSON.stringify({
        header: { title: { tag: 'plain_text', content: title } },
        elements: [
          { tag: 'div', text: { tag: 'plain_text', content: english
            ? `Confirm only when your Dashboard tab shows ${code}.` : `仅当 Dashboard 标签页显示 ${code} 时确认。` } },
          { tag: 'action', actions: [{ tag: 'button', type: 'primary',
          text: { tag: 'plain_text', content: english ? 'Confirm my Dashboard session' : '确认我的 Dashboard 会话' },
          value: { action: ONCALL_IMPROVEMENT_PAIR_ACTION, nonce },
        }] }],
      }), 'interactive', nonce, undefined, {
        beforeWrite: () => { if (getStrictOwnerOpenId(appId) !== owner) throw new Error('owner_changed'); },
      });
    },
    notify: (proposal, current) => sendUserMessage(appId, proposal.owner,
      card(proposal), 'interactive',
      proposal.id, undefined, { beforeWrite: () => { if (!current()) throw new Error('stale_proposal'); } }),
    notifyStarted: (owner, runId, current, signal) => sendUserMessage(appId, owner,
      buildOncallImprovementStartedCard(localeForBot(appId) === 'en', improvementDashboardUrl(appId)),
      'interactive', `started-${runId}`, { signal }, { beforeWrite: () => { if (!current()) throw new Error('owner_changed'); } }),
    notifyResult: (notice, beforeWrite) => {
      const english = localeForBot(appId) === 'en';
      const url = improvementDashboardUrl(appId);
      const card = notice.coverage
        ? buildOncallImprovementEmptyCard(notice.coverage, english, url)
        : notice.publication ? buildSkillPublicationCard(notice.publication, english, url)
          : buildOncallImprovementFailureCard(notice.error, english, url);
      return sendUserMessage(appId, notice.owner, card, 'interactive',
        notice.legacyUuid ?? `result-${notice.runId}`, undefined, { beforeWrite });
    },
  });
  runtimes.set(appId, runtime);
  const tick = () => { void runtime.tick().catch(() => logger.warn('[oncall-improvement] background operation unavailable')); };
  const timer = setInterval(tick, 5000);
  timer.unref?.();
  tick();
  let sweeping = false;
  let stopped = false;
  const sweep = async () => {
    if (sweeping || stopped) return;
    sweeping = true;
    try {
      const bot = getBot(appId).config;
      if (bot.defaultOncall?.traceRetentionDays) {
        await expireOncallTraces(bot, listSessionsStrict(), id => stopped || getBot(appId).config !== bot ? undefined : getSessionFresh(id), Date.now());
      }
    } catch { logger.warn('[oncall-trace] retention check unavailable'); }
    finally { sweeping = false; }
  };
  const retention = setInterval(sweep, 3600_000);
  retention.unref?.();
  void sweep();
  return { stop() { stopped = true; clearInterval(retention); clearInterval(timer); runtime.stop(); if (runtimes.get(appId) === runtime) runtimes.delete(appId); } };
}

export async function saveOncallImprovementConfig(appId: string, owner: string, raw: unknown) {
  const bot = getBot(appId);
  const draft = normalizeOncallSelfImprovementConfig(raw);
  if (!eligible(bot.config) || getStrictOwnerOpenId(appId) !== owner) throw new Error('owner_required');
  const scannedWorkingDir = bot.config.defaultOncall?.workingDir;
  let projectSkillSelected = false;
  if (draft?.skillPaths.length) {
    const allowedCandidates = improvementSkillCandidates(scannedWorkingDir, {
      cliId: bot.config.cliId, includeUserSkills: true, includeAllCliSkills: true,
    });
    const allowed = new Set(allowedCandidates.map(c => c.path));
    if (!draft.skillPaths.every(path => allowed.has(path))) throw new Error('skill_not_allowed');
    projectSkillSelected = allowedCandidates.some(candidate => candidate.scope === 'project' && draft.skillPaths.includes(candidate.path));
  }
  if (draft?.enabled) {
    prepareImprovementTargets(readImprovementTargets(appId, config.session.dataDir, draft.teamRole, draft.skillPaths), draft.analyzer.kind);
  }
  const result = await rmwBotEntry(appId, entry => {
    const liveBot = getBot(appId).config;
    if (getStrictOwnerOpenId(appId) !== owner) throw new Error('owner_required');
    // A disk owner or eligibility change can precede hot reload of the registry.
    if (entry.ownerOpenId !== bot.config.ownerOpenId || entry.ownerUnionId !== bot.config.ownerUnionId
      || !isDeepStrictEqual(entry.allowedUsers, bot.config.allowedUsers)) throw new Error('owner_required');
    const merged = { ...bot.config, ...entry };
    if (!eligible(liveBot) || !eligible(merged)) throw new Error('owner_required');
    if (draft?.analyzer.kind === 'bot-cli') {
      const reason = draft.enabled && currentBotCliConfigReason(merged, config.session.dataDir);
      if (reason) throw new Error(reason);
    }
    // The allowlist was scanned against this entry's original workspace. Never mix
    // project paths from that stale draft with a newer working directory published while waiting for the config lock.
    if (projectSkillSelected && entry.defaultOncall?.workingDir !== scannedWorkingDir) throw new Error('configuration_changed');
    if (draft?.enabled && !bot.config.oncallSelfImprovement?.enabled && entry.defaultOncall?.enabled !== true) throw new Error('oncall_required');
    if (draft?.expansion?.kind === 'follow' && !entry.ownerGroupFollow?.includeRules?.length) throw new Error('expansion_include_required');
    let value = draft;
    if (draft?.enabled && draft.playbookSkillName) {
      const directory = entry.defaultOncall?.workingDir;
      if (!entry.defaultOncall?.enabled || !directory) throw new Error('oncall_required');
      if (directory !== scannedWorkingDir) throw new Error('configuration_changed');
      const locale = localeForBot(appId) === 'en' ? 'en' : 'zh';
      const inspected = inspectPlaybookSkill(directory, draft.playbookSkillName, locale);
      // Only the exact workspace playbook occupies the managed slot. A user-level
      // skill with the same suffix is an ordinary selection and must not bypass the cap.
      if (draft.skillPaths.filter(path => path !== inspected.path).length >= 12) throw new Error('invalid_skill_path');
      const playbook = ensurePlaybookSkill(directory, draft.playbookSkillName, locale);
      const skillPaths = [...new Set([...draft.skillPaths.filter(path => path !== playbook.path), playbook.path])].sort();
      if (skillPaths.length > 12) throw new Error('invalid_skill_path');
      value = { ...draft, skillPaths };
    }
    if (value?.enabled && value.playbookSkillName) prepareImprovementTargets(readImprovementTargets(appId, config.session.dataDir, value.teamRole, value.skillPaths), value.analyzer.kind);
    if (value) entry.oncallSelfImprovement = value;
    else delete entry.oncallSelfImprovement;
    return { write: true, result: value };
  });
  if (!result.ok) throw new Error('config_save_failed');
  bot.config.oncallSelfImprovement = result.result;
  const runtime = getOncallImprovementRuntime(appId);
  runtime?.configChanged();
  return runtime?.check();
}

/**
 * Where the card buttons open this bot's self-improvement section. The central
 * platform's login link when remote access is on; otherwise the Dashboard's
 * own address (LAN, Devbox or reverse proxy). Neither carries the Dashboard
 * token: the browser's existing login or the platform's SSO lets the owner in.
 */
export function improvementDashboardUrl(appId: string,
  platform = buildPlatformDashboardLoginUrl, origin = resolveDashboardOrigin): string | undefined {
  const path = `/#/bot-defaults?bot=${encodeURIComponent(appId)}&section=oncall-self-improve`;
  const login = platform(path);
  if (login?.startsWith('https://')) return login;
  const base = origin();
  return base && /^https?:\/\//.test(base) ? base + path : undefined;
}
