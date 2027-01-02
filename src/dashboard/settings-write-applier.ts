/**
 * Settings write applier — single source of truth for what
 * `PUT /api/settings` (`dashboard.ts:460-498`) used to do inline.
 *
 * Lives in `src/dashboard/` so both:
 *   - the existing browser-facing `PUT /api/settings` route
 *   - the new HMAC-gated `PUT /__daemon/settings-write` route
 * share the same validation + persistence path. Behaviour is byte-equivalent
 * to the original inline implementation; the only change is that all IO is
 * funnelled through `deps`, so tests don't touch `~/.botmux`.
 */

import { loosensGuestAccess, widensPersonalSubstituteAudience } from '../core/guest-tool-policy.js';
import type {
  DashboardGlobalConfig,
  GlobalConfig,
  MaintenanceConfig,
  CodexNotifierGlobalConfig,
  HostOverloadAlertGlobalConfig,
} from '../global-config.js';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isSessionTitleMode, type SessionTitleMode } from '../core/session-title-mode.js';
import { parseSidebarLinkDomains } from '../im/lark/lark-hosts.js';
import { isValidEnterLoadRatio, isValidEnterMemUsedFrac } from '../core/host-overload-alert.js';
import { getLoadedConfigPath, loadBotConfigs, type SubstituteTarget } from '../bot-registry.js';
import { resolveGuestToolPolicy, type GuestToolPolicy, type ResolvedGuestToolPolicy } from '../core/guest-tool-policy.js';
import { config } from '../config.js';
import { resolveBotsConfigFile } from '../core/config-dir.js';
import {
  normalizeCompiledWikiConfig,
  validateCompiledWikiHostRoot,
  type CompiledWikiConfig,
} from '../core/wiki/index.js';
import { resolveDashboardCompiledWikiHostDenyRoots } from '../services/compiled-wiki-config-store.js';
import {
  normalizeGroupNamePrefix,
  normalizeWorktreeRoot,
  mergeDashboardConfig,
  mergeGlobalConfig,
  mergeMaintenanceConfig,
  normalizeGlobalConfig,
  parseMaintenancePatch,
  readGlobalConfig,
  setGlobalLocale,
  writeScheduleBotGrantConfig,
  writeGlobalTaskRoutingConfig,
  patchGlobalTaskRoutingConfig,
  writeGlobalLarkOpenApiBaseUrls,
  type LarkOpenApiBaseUrls,
  type ScheduleBotGrant,
  SESSION_CLEANUP_HOUR_OPTIONS,
  SESSION_CLEANUP_MIN_INTERVAL_MINUTES,
  type SessionCleanupGlobalConfig,
  type SessionCleanupHours,
  updateGlobalConfigBlock,
} from '../global-config.js';
import {
  BOT_LOOP_BREAKER_LIMIT_MAX,
  BOT_LOOP_BREAKER_LIMIT_MIN,
  type BotLoopBreakerConfig,
} from '../core/bot-loop-breaker-config.js';
import {
  installCodexNotifierHook,
  isCodexNotifierHookInstalled,
} from '../features/codex-notifier/index.js';
import { isLocale } from '../i18n/types.js';
import { expandHomePath } from '../utils/working-dir.js';
import { canonicalScheduleBotGrant, isScheduleBotGrant, overlappingScheduleBotGrants } from '../core/schedule-bot-grant.js';
import { normalizePromptCacheConfig, type PromptCacheConfig } from '../services/prompt-cache-policy.js';
import { normalizeProviderRecoveryConfig, type ProviderRecoveryConfig } from '../services/provider-recovery-policy.js';
import { normalizeExecutionConcurrencyConfig, type ExecutionConcurrencyConfig } from '../core/execution-capacity-policy.js';
import { isLocalDevInstall } from '../utils/install-info.js';
import { isAutoUpdateSupportedInstall } from '../utils/global-install.js';
import { isValidTimeZone } from '../utils/timezone.js';
import { isValidSessionTmpIdleMaxDays, validateSessionTmpRootWrite } from '../core/session-temp-config.js';
import {
  normalizePersonalSubstituteConfig,
  nextPersonalSubstituteNativeP2pEpoch,
  nextPersonalSubstituteNativeGroupEpoch,
  personalSubstituteNativeP2pActive,
  personalSubstituteNativeGroupActive,
  personalSubstituteNativeP2pOwner,
  PERSONAL_SUBSTITUTE_CONFIG_KEYS,
  type PersonalSubstituteGlobalConfig,
} from '../core/personal-substitute-config.js';
import { checkPersonalSubstituteRevision } from '../core/personal-substitute-revision.js';
import { canonicalJson } from '../utils/canonical-input-hash.js';

/**
 * Snapshot returned by `resolveDashboardSettings` — mirrors the existing
 * `ResolvedDashboardSettings` interface in `dashboard.ts:69-80`. We redeclare
 * it locally rather than reaching across that boundary because the applier
 * doesn't know how the host computes the snapshot (it just calls a closure).
 */
export interface ResolvedDashboardSettingsView {
  groupNamePrefix: string;
  /** Whether new groups @-mention their owner with the "group is ready" notice. Default ON. */
  groupOwnerNotice: boolean;
  /** Machine-wide default for bot-to-bot serial queueing (#4583). Default ON;
   *  only an explicit stored `false` shows the switch off. Per-bot
   *  `botToBotSerialInput` tri-state overrides it. */
  botToBotSerialInput: boolean;
  worktreeRoot: string;
  /** Backing root for per-session TMPDIR; '' = historical user cache. */
  sessionTmpRoot: string;
  /** 0/OFF keeps every active session's scratch; positive = opt-in idle days. */
  sessionTmpIdleMaxDays: number;
  /** User-owned per-brand OpenAPI origins; empty string means unset. */
  larkOpenApiBaseUrls?: { feishu: string; lark: string };
  publicReadOnly: boolean;
  /** Default-OFF switch: local TCP peers auto-resolve as legacy owner. */
  trustLocalPeer: boolean;
  openTerminalInFeishu: boolean;
  sidebarLinkDomains?: string[];
  taskProgressInCard: boolean;
  taskProgressMinSteps: number;
  enableLocalCliOpen: boolean;
  localCliOpenMode: 'attach' | 'resume';
  sessionTitleMode: SessionTitleMode;
  chatBotDiscovery: boolean;
  codexRpcInput: boolean;
  autoUpgradeCodexSessions: boolean;
  terminalEffortWriteback?: boolean;
  reapOrphanTmuxServers: boolean;
  tmuxOrphanSessionSweep: boolean;
  tmuxOrphanSessionBareWrapperKill: boolean;
  bypassCodexHookTrust: boolean;
  hideCodexRateLimitModelNudge: boolean;
  /** Machine-wide reply-card footer brand signature switch. Default ON. */
  cardBrandLabel: boolean;
  /** Whether the turn initiator may press the safe keys on a stuck card. Default ON. */
  stuckCardInitiatorKeys: boolean;
  modelQueueNotify?: boolean;
  codexNotifier: {
    enabled: boolean;
    targetBotAppId: string | null;
    notifyWhen: 'locked_only' | 'always';
    platformSupported: boolean;
    hookInstalled: boolean;
    botOptions?: Array<{
      larkAppId: string;
      botName: string | null;
      cliId: string;
      recipientConfigured: boolean;
      recipientVerified: boolean;
      recipientHint: string | null;
    }>;
    targetDaemonOnline?: boolean;
    pendingCount?: number;
    workerOnline?: boolean;
    lastError?: { at: string; message: string; retryAt: string } | null;
  };
  hostOverloadAlert: {
    enabled: boolean;
    targetBotAppId: string | null;
    enterLoadRatio: number;
    enterMemUsedFrac: number;
    /** Bots eligible as the overload notifier (any non-apiOnly bot with a
     *  resolvable admin recipient). Unlike codexNotifier this is NOT codex-only. */
    botOptions?: Array<{
      larkAppId: string;
      botName: string | null;
      cliId: string;
      apiOnly: boolean;
      recipientConfigured: boolean;
      recipientVerified: boolean;
      recipientHint: string | null;
    }>;
    /** Whether the selected target bot's daemon is currently online (else the
     *  alert can't be delivered — the UI surfaces this). */
    targetDaemonOnline?: boolean;
  };
  personalSubstitute?: { revision?: string } & Omit<import('../global-config.js').PersonalSubstituteGlobalConfig, 'targetBotAppId'> & {
    targetBotAppId: string | null;
    botOptions?: Array<{
      larkAppId: string;
      botName: string | null;
      cliId: string;
      online: boolean;
      legacyReplyAsOwner: boolean;
      readOnlySupported: boolean;
    }>;
    legacyOwnerBotAppIds?: string[];
  };
  noVisibleOutputHint: boolean;
  crossPrincipalInterruption: boolean;
  recallSessionAction: boolean;
  /** Schedule delegation switches and host bot grants. */
  scheduleBotGrants?: {
    createEnabled: boolean;
    selfManageEnabled: boolean;
    childOneShotEnabled: boolean;
    grants: ScheduleBotGrant[];
    ignoredCount?: number;
    botOptions?: Array<{ larkAppId: string; botName: string | null }>;
  };
  vcMeetingAgent: {
    enabled: boolean;
    larkCliVersion?: string | null;
    larkCliMeetsRequirement?: boolean;
    larkCliProbePending?: boolean;
    larkCliMinVersion?: string;
  };
  maintenance: MaintenanceConfig;
  localDevInstall: boolean;
  autoUpdateSupported?: boolean;
  remoteAccess?: boolean;
  /** Machine-wide v3 Workflow feature switch (default OFF), the
   *  experimental node executor for newly authorized runs (default
   *  `ephemeral`) and whether their handoffs carry the initiator's identity
   *  (default off). */
  workflow: { enabled: boolean; nodeExecutor?: 'ephemeral' | 'bot'; handoffIdentity?: boolean };
  /** Machine-wide execution admission defaults; null = not configured (off). */
  executionConcurrency: ExecutionConcurrencyConfig | null;
  /** Machine-wide Claude Code prompt-cache default (TTL + idle keep-alive);
   *  null = not configured (off). Bots override it field by field. */
  promptCache: PromptCacheConfig | null;
  /** Machine-wide automatic continuation after transient provider failures;
   *  null = not configured (off). Bots override it field by field. */
  providerRecovery: ProviderRecoveryConfig | null;
  /** Machine-wide Compiled Wiki L1 index defaults; null = not configured (off). */
  compiledWiki: CompiledWikiConfig | null;
  /** 定时自动清理空闲会话。默认关闭。olderThanHours/intervalMinutes 反映当前
   *  生效值（含默认回退），供设置页回显。 */
  sessionCleanup: {
    archiveCodex?: boolean;
    enabled: boolean;
    olderThanHours: SessionCleanupHours;
    intervalMinutes: number;
  };
  /** Machine-wide multi-topic orchestration switch. Default OFF. The nested
   *  task-tree card switch is default OFF and optional. */
  multiTopic: { enabled: boolean; taskTreeCard?: boolean };
  /** Machine-wide task-routing config; enabled defaults false. */
  taskRouting: import('../core/task-routing/model.js').TaskRoutingGlobalConfig & {
    enabled: boolean;
    botOptions?: Array<{
      larkAppId: string;
      botName: string | null;
      cliId: string;
      online: boolean;
      oneShotAllowed: boolean;
    }>;
  };
  /** OAuth 授权回跳基址（`<base>/oauth/callback`），null/absent = 未配置。 */
  oauthRedirectBase?: string | null;
  /** Proxy for binary self-update downloads, null/absent = unset. */
  httpProxy?: string | null;
  /** Configured schedule-task timezone override (IANA), or null/absent when
   *  unset ⇒ the scheduler follows `hostTimeZone`. */
  scheduleTimeZone?: string | null;
  /** Host's auto-detected local zone. */
  hostTimeZone?: string;
  /** The TRUE effective zone (scheduleTimeZone(): env → config → host). The UI
   *  must use this for "currently effective", not configured||host. */
  effectiveScheduleTimeZone?: string;
}

/** Group-creation fields of the Dashboard settings snapshot. `groupOwnerNotice`
 *  must agree with what group creation reads (config.ts `groupOwnerNotice`):
 *  only an explicit stored `false` shows the switch off. */
export function resolveGroupCreationSettings(
  global: Pick<GlobalConfig, 'groupNamePrefix' | 'groupOwnerNotice'>,
): Pick<ResolvedDashboardSettingsView, 'groupNamePrefix' | 'groupOwnerNotice'> {
  return {
    groupNamePrefix: global.groupNamePrefix ?? '',
    groupOwnerNotice: global.groupOwnerNotice !== false,
  };
}

export type ParseMaintenanceResult =
  | { ok: true; patch: MaintenanceConfig }
  | { ok: false; error: string };

/** All IO this helper needs — injected so tests use mocks, production wires real impls. */
export interface SettingsWriteApplierDeps {
  /** Optional outer transaction used by durable multi-replica deployments. */
  runConfigMutation?: <T>(mutation: () => Promise<T>) => Promise<T>;
  /** Snapshot of `~/.botmux/config.json`. Used to look up the persisted autoUpdate state when the incoming patch doesn't change it. */
  readGlobalConfig: () => GlobalConfig;
  /** Atomic write of dashboard-level fields. */
  mergeDashboardConfig: (patch: DashboardGlobalConfig) => DashboardGlobalConfig;
  /** Atomic write of global-level fields (repoPickerMode / scheduleTimeZone / …).
   *  Mirrors the real `mergeGlobalConfig`: a `null` value deletes that key. */
  mergeGlobalConfig: (patch: Partial<Record<keyof GlobalConfig, GlobalConfig[keyof GlobalConfig] | null>>) => void;
  /** Locked read-latest → mutate one block → atomic write (#5997). Used for
   *  partial block merges so concurrent edits to sibling subfields survive.
   *  Pass `readNormalized` to compose from the normalized projection (matching
   *  the legacy `readGlobalConfig()` source) so invalid hand-edited fields the
   *  normalizer drops are not carried into the write. */
  updateGlobalConfigBlock: <K extends keyof GlobalConfig>(
    key: K,
    update: (current: unknown) => GlobalConfig[K] | null | undefined,
    options?: { readNormalized?: boolean },
  ) => GlobalConfig[K] | undefined;
  /** Write the bot-grant entry; defaults are removed, other scheduleDelegation keys kept. */
  writeScheduleBotGrantConfig: (patch: Parameters<typeof writeScheduleBotGrantConfig>[0]) => void;
  /** Validate and write the machine-wide task-routing block (null clears it). */
  writeGlobalTaskRoutingConfig: (raw: unknown) => ReturnType<typeof writeGlobalTaskRoutingConfig>;
  /** Atomically patch explicit fields against the latest on-disk taskRouting block. */
  patchGlobalTaskRoutingConfig: (raw: unknown) => ReturnType<typeof patchGlobalTaskRoutingConfig>;
  /** Strict locked write of per-brand OpenAPI origins. */
  writeGlobalLarkOpenApiBaseUrls: (patch: { feishu?: unknown; lark?: unknown }) => LarkOpenApiBaseUrls;
  /** Atomic write of maintenance-level fields (autoUpdate / autoRestart). */
  mergeMaintenanceConfig: (patch: MaintenanceConfig) => MaintenanceConfig;
  /** Set global UI locale (null = clear). Fans out to daemons via IPC. */
  setGlobalLocale: (locale: 'zh' | 'en' | null) => void;
  /** Type-strict body validator for the maintenance segment. */
  parseMaintenancePatch: (body: unknown) => ParseMaintenanceResult;
  /** True iff the current install is a source-checkout (auto-update unavailable). */
  isLocalDevInstall: () => boolean;
  /** True iff the current global install is owned by a supported updater. */
  isAutoUpdateSupportedInstall: () => boolean;
  /** Returns the post-merge view the response body echoes back to the caller. */
  resolveDashboardSettings: () => ResolvedDashboardSettingsView;
  /** Validate locale string. */
  isLocale: (v: unknown) => v is 'zh' | 'en';
  /** Fan out locale reload to all online daemons. */
  reloadLocaleOnAllDaemons?: () => Promise<void>;
  /** After persisting XPI=false, terminalise every daemon's staged runtime
   * queue so historical records cannot keep notifying or revive later. */
  disableCrossPrincipalInterruptionOnAllDaemons?: () => Promise<void>;
  /** 校验通知 Bot；保存关闭态配置时只校验静态配置，启用时再要求 daemon 与收件人就绪。 */
  validateCodexNotifierTargetBotAppId?: (
    appId: string,
    options?: { requireReady?: boolean },
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** 校验过载告警通知 Bot：拒 unknown / apiOnly / 无可解析管理员收件人；启用时
   *  额外要求目标 daemon 在线(否则告警发不出)。复用管理员解析但无 codex-only 约束。 */
  validateHostOverloadAlertTargetBotAppId?: (
    appId: string,
    options?: { requireReady?: boolean },
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Validate the selected Bot, inherited targets and launch/read-only support. */
  validatePersonalSubstituteTarget?: (
    appId: string,
    config: import('../global-config.js').PersonalSubstituteGlobalConfig,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Resolve the current target Bot policy for the access-expansion gate. */
  resolveGuestToolPolicy?: (
    appId: string,
    config: PersonalSubstituteGlobalConfig,
  ) => GuestToolPolicy | ResolvedGuestToolPolicy | undefined;
  /** Live fail-closed probe used only when enabling the central platform transport. */
  validatePersonalSubstitutePlatform?: (
    config: import('../global-config.js').PersonalSubstituteGlobalConfig,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Reconcile the stable core Hook command before enabling notification. */
  installCodexNotifierHook?: () => void;
  /** locked_only currently depends on macOS IORegistry. */
  isCodexNotifierPlatformSupported?: () => boolean;
  /** Optional host path context for validating `compiledWiki.root` deny boundaries. */
  compiledWikiHostContext?: {
    homeDir?: string;
    dataDir?: string;
    loadedBotsConfigPath?: string;
    extraDenyRoots?: readonly string[];
  };
}

/** Production deps wiring — call once per dashboard process. */
export function defaultSettingsWriteApplierDeps(
  resolveDashboardSettings: () => ResolvedDashboardSettingsView,
  reloadLocaleOnAllDaemons?: () => Promise<void>,
  disableCrossPrincipalInterruptionOnAllDaemons?: () => Promise<void>,
): SettingsWriteApplierDeps {
  return {
    readGlobalConfig,
    mergeDashboardConfig,
    mergeGlobalConfig,
    updateGlobalConfigBlock,
    writeScheduleBotGrantConfig,
    writeGlobalTaskRoutingConfig,
    patchGlobalTaskRoutingConfig,
    writeGlobalLarkOpenApiBaseUrls,
    mergeMaintenanceConfig,
    setGlobalLocale,
    parseMaintenancePatch,
    isLocalDevInstall,
    isAutoUpdateSupportedInstall,
    resolveDashboardSettings,
    resolveGuestToolPolicy: (appId, personal) => {
      const bot = loadBotConfigs().find(candidate => candidate.larkAppId === appId);
      return bot ? resolveGuestToolPolicy(bot, personal) : undefined;
    },
    isLocale,
    reloadLocaleOnAllDaemons,
    disableCrossPrincipalInterruptionOnAllDaemons,
    installCodexNotifierHook: () => {
      installCodexNotifierHook();
      if (!isCodexNotifierHookInstalled()) throw new Error('codex_notifier_hook_not_executable');
    },
    isCodexNotifierPlatformSupported: () => process.platform === 'darwin',
  };
}

export type ApplySettingsWriteResult =
  | { ok: true; settings: ResolvedDashboardSettingsView }
  | { ok: false; error: ApplySettingsWriteError; feishuLoginQr?: string };

/**
 * Discrete error codes — every one of these MUST match the strings the old
 * inline `PUT /api/settings` route returned, so callers (browser SPA, tests,
 * PR2 Route B) see the same wire vocabulary they had before.
 */
export type ApplySettingsWriteError =
  | 'invalid_groupNamePrefix'
  | 'invalid_groupOwnerNotice'
  | 'invalid_botToBotSerialInput'
  | 'invalid_worktreeRoot'
  | 'invalid_sessionTmpRoot'
  | 'invalid_sessionTmpIdleMaxDays'
  | 'invalid_publicReadOnly'
  | 'invalid_trustLocalPeer'
  | 'invalid_openTerminalInFeishu'
  | 'invalid_sidebarLinkDomains'
  | 'invalid_taskProgressInCard'
  | 'invalid_taskProgressMinSteps'
  | 'invalid_enableLocalCliOpen'
  | 'invalid_localCliOpenMode'
  | 'invalid_sessionTitleMode'
  | 'invalid_chatBotDiscovery'
  | 'invalid_codexRpcInput'
  | 'invalid_autoUpgradeCodexSessions'
  | 'invalid_terminalEffortWriteback'
  | 'invalid_reapOrphanTmuxServers'
  | 'invalid_tmuxOrphanSessionSweep'
  | 'invalid_tmuxOrphanSessionBareWrapperKill'
  | 'invalid_bypassCodexHookTrust'
  | 'invalid_hideCodexRateLimitModelNudge'
  | 'invalid_cardBrandLabel'
  | 'invalid_stuckCardInitiatorKeys'
  | 'invalid_modelQueueNotify'
  | 'invalid_codexNotifier'
  | `personalSubstitute_${string}`
  | 'invalid_personalSubstitute'
  | 'invalid_personalSubstitute_dmReplyMode'
  | 'invalid_personalSubstitute_replyFormat'
  | 'invalid_personalSubstitute_nativeP2pReactionEmoji'
  | 'invalid_personalSubstitute_nativeP2pDoneReactionEmoji'
  | 'personalSubstitute_self_chat_signature_required'
  | 'personalSubstitute_unprefixed_internal_required'
  | 'invalid_codexNotifier_enabled'
  | 'invalid_codexNotifier_targetBotAppId'
  | 'invalid_codexNotifier_notifyWhen'
  | 'codexNotifier_target_required'
  | 'codexNotifier_target_unknown'
  | 'codexNotifier_target_owner_missing'
  | 'codexNotifier_platform_unsupported'
  | 'codexNotifier_hook_install_failed'
  | 'codexNotifier_config_changed'
  | 'codexNotifier_mixed_patch_unsupported'
  | 'invalid_hostOverloadAlert'
  | 'invalid_hostOverloadAlert_enabled'
  | 'invalid_hostOverloadAlert_targetBotAppId'
  | 'invalid_hostOverloadAlert_enterLoadRatio'
  | 'invalid_hostOverloadAlert_enterMemUsedFrac'
  | 'hostOverloadAlert_target_required'
  | 'hostOverloadAlert_target_unknown'
  | 'hostOverloadAlert_target_apiOnly'
  | 'hostOverloadAlert_target_owner_missing'
  | 'hostOverloadAlert_target_offline'
  | 'hostOverloadAlert_config_changed'
  | 'hostOverloadAlert_mixed_patch_unsupported'
  | 'invalid_noVisibleOutputHint'
  | 'invalid_crossPrincipalInterruption'
  | 'invalid_recallSessionAction'
  | 'invalid_scheduleBotGrants'
  | 'invalid_scheduleBotGrants_createEnabled'
  | 'invalid_scheduleBotGrants_selfManageEnabled'
  | 'invalid_scheduleBotGrants_childOneShotEnabled'
  | 'invalid_scheduleBotGrants_grant'
  | 'scheduleBotGrants_duplicate_id'
  | 'scheduleBotGrants_overlap'
  | 'scheduleBotGrants_stale'
  | 'invalid_repoPickerMode'
  | 'invalid_remoteAccess'
  | 'invalid_vcMeetingAgent'
  | 'invalid_vcMeetingAgent_enabled'
  | 'invalid_vcMeetingAgent_listenerBotAppId'
  | 'invalid_workflow'
  | 'invalid_workflow_enabled'
  | 'invalid_workflow_nodeExecutor'
  | 'invalid_workflow_handoffIdentity'
  | 'invalid_executionConcurrency'
  | 'invalid_promptCache'
  | 'invalid_providerRecovery'
  | 'invalid_compiledWiki'
  | 'compiled_wiki_denied_root'
  | 'invalid_sessionCleanup'
  | 'invalid_sessionCleanup_enabled'
  | 'invalid_sessionCleanup_archiveCodex'
  | 'invalid_sessionCleanup_olderThanHours'
  | 'invalid_sessionCleanup_intervalMinutes'
  | 'invalid_botLoopBreaker'
  | 'invalid_botLoopBreaker_enabled'
  | 'invalid_botLoopBreaker_limit'
  | 'invalid_scheduleTimeZone'
  | 'invalid_oauthRedirectBase'
  | 'invalid_httpProxy'
  | 'invalid_larkOpenApiBaseUrls'
  | 'invalid_larkOpenApiBaseUrls_feishu'
  | 'invalid_larkOpenApiBaseUrls_lark'
  | 'invalid_whiteboard'
  | 'invalid_whiteboard_enabled'
  | 'invalid_lang'
  | 'invalid_maintenance' // ← never returned literally; surfaces parseMaintenancePatch's reason instead
  | 'local_dev_no_autoupdate'
  | 'unsupported_install_no_autoupdate'
  | 'autoupdate_required'
  | 'legacy_owner_required'
  | 'empty_patch'
  | string;          // catch-all: parseMaintenancePatch error strings

/**
 * Settings keys that control host-level credentials, loopback owner auth,
 * binary self-updates, or host hook installation. Platform co-managers
 * (`dashboard:manage`, `!legacyAuthed`) may maintain operational settings but
 * must never modify these keys.
 */
export const HOST_OWNER_ONLY_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  'larkOpenApiBaseUrls',
  'trustLocalPeer',
  'httpProxy',
  'oauthRedirectBase',
  'maintenance',
  'codexNotifier',
  'bypassCodexHookTrust',
]);

/** Returns all host-owner-only settings keys present on a raw `PUT /api/settings` payload. */
export function findHostOwnerOnlySettingsKeys(body: unknown): string[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const obj = body as Record<string, unknown>;
  const matched: string[] = [];
  for (const key of HOST_OWNER_ONLY_SETTINGS_KEYS) {
    if (Object.hasOwn(obj, key)) matched.push(key);
  }
  return matched;
}

/** True when a `PUT /api/settings` payload touches any host-owner-only key. */
export function hasHostOwnerOnlySettingsKey(body: unknown): boolean {
  return findHostOwnerOnlySettingsKeys(body).length > 0;
}

/**
 * 归一化 OAuth 回跳基址：只接受 http(s) 的 **origin**（协议 + 主机 + 可选端口），
 * 返回去掉尾斜杠的规范形式；不合法返回 null。
 *
 * 为什么只收 origin 而不放行路径：`resolveOAuthRedirectUri` 是拿 `<base>/oauth/callback`
 * 直接拼的，而 dashboard 侧的回调接收器是 `url.pathname === '/oauth/callback'` 精确匹配
 * （dashboard.ts）。带路径的 base 只有在反代恰好剥掉前缀时才成立，用户填错却要等到
 * 授权跳回来才看得出错——那个时机排障成本最高。前缀反代这种高级场景仍可用
 * `BOTMUX_PUBLIC_URL`（publicReverseProxyBaseUrl）表达。
 *
 * 同样拒掉 query / fragment / 用户名密码：它们拼上 `/oauth/callback` 后必然是坏地址。
 * 走 `new URL(...).origin` 顺带把 `HTTP://Host:80` 这类写法归一（大小写、默认端口）。
 */
function normalizeOAuthRedirectBase(raw: string): string | null {
  const value = raw.trim();
  if (!/^https?:\/\//i.test(value)) return null;
  let url: URL;
  try {
    // 先削尾斜杠：用户从地址栏复制多半带一条，`https://host/` 与 `https://host`
    // 应当等价（多条也一并吃掉）。削完仍解析不出 URL 的（如裸 `http://`）落到 null。
    url = new URL(value.replace(/\/+$/, ''));
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== '' && url.pathname !== '/') return null;
  // origin 天然不含尾斜杠；'null' 只会出现在 opaque origin（非 http(s)）上，这里已排除。
  return url.origin;
}

/** 与 daemon 实际私聊收件人选择保持一致：只要求存在首个可用 open_id。 */
export function hasResolvedCodexNotifierRecipient(resolvedAllowedUsers: readonly string[] | undefined): boolean {
  return resolvedAllowedUsers?.some(user => typeof user === 'string' && user.startsWith('ou_')) === true;
}

function maskCodexNotifierRecipient(value: string | undefined): string | null {
  const normalized = value?.trim();
  if (!normalized) return null;
  if (normalized.length <= 12) return `${normalized.slice(0, 2)}***`;
  return `${normalized.slice(0, 8)}…${normalized.slice(-4)}`;
}

/** 收件人提示只取 daemon 实际会私聊的首个 open_id，不能展示未解析的原始账号。 */
export function resolveCodexNotifierRecipientView(
  configuredAllowedUsers: readonly string[] | undefined,
  resolvedAllowedUsers: readonly string[] | undefined,
): {
  recipientConfigured: boolean;
  recipientVerified: boolean;
  recipientHint: string | null;
} {
  const configured = configuredAllowedUsers?.some(user =>
    typeof user === 'string' && !!user.trim()) === true;
  const resolved = resolvedAllowedUsers?.find(user =>
    typeof user === 'string' && user.startsWith('ou_'));
  return {
    recipientConfigured: configured,
    recipientVerified: !!resolved,
    recipientHint: maskCodexNotifierRecipient(resolved),
  };
}

/**
 * Apply a parsed (object) settings patch. Returns success with the post-merge
 * snapshot, or an error code string on validation failure.
 *
 * Behaviour mirrors `dashboard.ts:460-498` exactly:
 *   - Validates dashboard toggles are booleans.
 *   - Validates `repoPickerMode` is 'all' | 'repos'.
 *   - Validates `lang` is a valid locale or null.
 *   - Defers maintenance validation to `parseMaintenancePatch` (returns its error verbatim).
 *   - Forbids enabling `autoUpdate` on a local-dev install.
 *   - Forbids enabling `autoRestart` unless `autoUpdate` is (or is being) enabled.
 *   - Returns `empty_patch` when no fields changed.
 */
function isWritableDirectory(path: string): boolean {
  try {
    if (!statSync(path).isDirectory()) return false;
    accessSync(path, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

type BlockValidation<T> = (candidate: T) => Promise<
  { ok: true } | { ok: false; error: ApplySettingsWriteError }
>;

interface ValidatedBlockChange<T> {
  /** Fully normalized candidate that has passed the current validation round. */
  candidate: T;
  /** Apply only this request's explicit operations to a freshly read raw block. */
  apply: (current: unknown) => Record<string, unknown>;
  revalidate: BlockValidation<T>;
}

/** The locked composition observed a different candidate. Carry that latest
 * candidate out of the synchronous lock so the original async validators can
 * run against it before the next write attempt; never write the stale one. */
class ConfigCandidateChanged<T> extends Error {
  constructor(readonly candidate: T) {
    super('settings_config_candidate_changed');
  }
}

class SettingsWriteFailure extends Error {
  constructor(readonly reason: ApplySettingsWriteError) {
    super(reason);
  }
}

function mutableConfigBlock(current: unknown): Record<string, unknown> {
  return current && typeof current === 'object' && !Array.isArray(current)
    ? { ...(current as Record<string, unknown>) }
    : {};
}

/** Persist the normalized known fields over the latest raw block, preserving
 * unknown/future keys but never copying stale known fields from the request. */
function replaceKnownBlock<T extends object>(
  current: unknown,
  knownKeys: readonly string[],
  normalized: T,
): T {
  const next = mutableConfigBlock(current);
  for (const key of knownKeys) delete next[key];
  return { ...next, ...normalized } as T;
}

/** Optimistic validation without holding the synchronous file lock across
 * async bot/platform probes. A concurrent sibling write causes a revalidation
 * of the NEW combined candidate, so both requests can succeed without losing
 * either update. Continuous contention fails closed after a bounded number of
 * rounds instead of writing a candidate that was never validated. */
async function persistValidatedBlock<T>(
  change: ValidatedBlockChange<T>,
  persist: (expected: T) => void,
  changedError: ApplySettingsWriteError,
): Promise<{ ok: true } | { ok: false; error: ApplySettingsWriteError }> {
  let expected = change.candidate;
  const maxRevalidations = 3;
  for (let round = 0; ; round += 1) {
    try {
      persist(expected);
      return { ok: true };
    } catch (error) {
      if (error instanceof SettingsWriteFailure) return { ok: false, error: error.reason };
      if (!(error instanceof ConfigCandidateChanged)) throw error;
      if (round >= maxRevalidations) return { ok: false, error: changedError };
      const candidate = error.candidate as T;
      const validation = await change.revalidate(candidate);
      if (!validation.ok) return validation;
      expected = candidate;
    }
  }
}

export async function applySettingsWrite(
  body: unknown,
  deps: SettingsWriteApplierDeps,
  options?: { allowHostOwnerKeys?: boolean },
): Promise<ApplySettingsWriteResult> {
  if (deps.runConfigMutation) {
    const { runConfigMutation, ...innerDeps } = deps;
    return runConfigMutation(() => applySettingsWrite(body, innerDeps, options));
  }
  const obj = body && typeof body === 'object' && !Array.isArray(body)
    ? body as Record<string, unknown>
    : {};
  if (options?.allowHostOwnerKeys === false && hasHostOwnerOnlySettingsKey(obj)) {
    return { ok: false, error: 'legacy_owner_required' };
  }
  if (
    Object.hasOwn(obj, 'codexNotifier')
    && Object.keys(obj).some(key => key !== 'codexNotifier')
  ) {
    return { ok: false, error: 'codexNotifier_mixed_patch_unsupported' };
  }
  // These blocks may need another async validation round after locked
  // composition. Keep them single-block requests: returning that late failure
  // after an unrelated section committed would falsely report the whole PUT as
  // unsuccessful. Reject before any section can persist (no rollback of a
  // concurrent sibling save is ever attempted).
  if (
    Object.hasOwn(obj, 'hostOverloadAlert')
    && Object.keys(obj).some(key => key !== 'hostOverloadAlert')
  ) {
    return { ok: false, error: 'hostOverloadAlert_mixed_patch_unsupported' };
  }
  if (
    Object.hasOwn(obj, 'personalSubstitute')
    && Object.keys(obj).some(key => key !== 'personalSubstitute')
  ) {
    return { ok: false, error: 'personalSubstitute_mixed_patch_unsupported' };
  }

  let groupNamePrefixPatch: string | null | undefined;
  if ('groupNamePrefix' in obj) {
    if (typeof obj.groupNamePrefix !== 'string') {
      return { ok: false, error: 'invalid_groupNamePrefix' };
    }
    const rawPrefix = obj.groupNamePrefix;
    const groupNamePrefix = normalizeGroupNamePrefix(rawPrefix);
    if (rawPrefix !== '' && !groupNamePrefix) {
      return { ok: false, error: 'invalid_groupNamePrefix' };
    }
    groupNamePrefixPatch = groupNamePrefix ?? null;
  }

  // Default ON: only `false` is stored; writing `true` deletes the key so the
  // file never pins the default (same shape as stuckCardInitiatorKeys).
  let groupOwnerNoticePatch: false | null | undefined;
  if ('groupOwnerNotice' in obj) {
    if (typeof obj.groupOwnerNotice !== 'boolean') {
      return { ok: false, error: 'invalid_groupOwnerNotice' };
    }
    groupOwnerNoticePatch = obj.groupOwnerNotice ? null : false;
  }

  // Bot-to-bot serial queue global default (#4583 companion switch). Same
  // default-ON storage convention: an explicit `false` persists, `true`
  // removes the top-level key so untouched installs keep the legacy behaviour
  // and a future default change still reaches them.
  let botToBotSerialInputPatch: false | null | undefined;
  if ('botToBotSerialInput' in obj) {
    if (typeof obj.botToBotSerialInput !== 'boolean') {
      return { ok: false, error: 'invalid_botToBotSerialInput' };
    }
    botToBotSerialInputPatch = obj.botToBotSerialInput ? null : false;
  }

  // The directory must already exist: a typo would otherwise have the next
  // `git worktree add` create it, on whatever disk holds its nearest parent.
  // Unwritable would fail every later `git worktree add`.
  let worktreeRootPatch: string | null | undefined;
  if ('worktreeRoot' in obj) {
    if (typeof obj.worktreeRoot !== 'string') {
      return { ok: false, error: 'invalid_worktreeRoot' };
    }
    if (obj.worktreeRoot.trim() === '') {
      worktreeRootPatch = null;
    } else {
      const worktreeRoot = normalizeWorktreeRoot(obj.worktreeRoot);
      if (!worktreeRoot || !isWritableDirectory(expandHomePath(worktreeRoot))) {
        return { ok: false, error: 'invalid_worktreeRoot' };
      }
      worktreeRootPatch = worktreeRoot;
    }
  }

  let sessionTmpRootPatch: string | null | undefined;
  if ('sessionTmpRoot' in obj) {
    const validated = validateSessionTmpRootWrite(obj.sessionTmpRoot);
    if (!validated.ok) return { ok: false, error: 'invalid_sessionTmpRoot' };
    sessionTmpRootPatch = validated.value;
  }

  let sessionTmpIdleMaxDaysPatch: number | null | undefined;
  if ('sessionTmpIdleMaxDays' in obj) {
    if (!isValidSessionTmpIdleMaxDays(obj.sessionTmpIdleMaxDays)) {
      return { ok: false, error: 'invalid_sessionTmpIdleMaxDays' };
    }
    sessionTmpIdleMaxDaysPatch = obj.sessionTmpIdleMaxDays === 0 ? null : obj.sessionTmpIdleMaxDays;
  }

  let compiledWikiPatch: CompiledWikiConfig | null | undefined;
  if ('compiledWiki' in obj) {
    if (obj.compiledWiki === null) {
      compiledWikiPatch = null;
    } else {
      const next = normalizeCompiledWikiConfig(obj.compiledWiki, { strictBounds: true });
      if (!next) {
        return { ok: false, error: 'invalid_compiledWiki' };
      }
      const hostCtx = deps.compiledWikiHostContext;
      const homeDir = hostCtx?.homeDir ?? homedir();
      const extraDenyRoots = resolveDashboardCompiledWikiHostDenyRoots({
        homeDir,
        dataDir: hostCtx?.dataDir ?? config.session.dataDir,
        loadedBotsConfigPath: hostCtx?.loadedBotsConfigPath ?? (getLoadedConfigPath() ?? resolveBotsConfigFile()),
        protectedMcpCapabilities: deps.readGlobalConfig().protectedMcpCapabilities,
        extraDenyRoots: hostCtx?.extraDenyRoots,
      });
      if (!extraDenyRoots) return { ok: false, error: 'invalid_compiledWiki' };
      const hostCheck = validateCompiledWikiHostRoot(next.root, {
        homeDir,
        extraDenyRoots,
      });
      if (!hostCheck.ok) {
        return {
          ok: false,
          error: hostCheck.reason === 'wiki_root_denied'
            ? 'compiled_wiki_denied_root'
            : 'invalid_compiledWiki',
        };
      }
      compiledWikiPatch = next;
    }
  }

  const patch: DashboardGlobalConfig = {};
  if ('publicReadOnly' in obj) {
    if (typeof obj.publicReadOnly !== 'boolean') {
      return { ok: false, error: 'invalid_publicReadOnly' };
    }
    patch.publicReadOnly = obj.publicReadOnly;
  }
  if ('trustLocalPeer' in obj) {
    if (typeof obj.trustLocalPeer !== 'boolean') {
      return { ok: false, error: 'invalid_trustLocalPeer' };
    }
    patch.trustLocalPeer = obj.trustLocalPeer;
  }
  if ('openTerminalInFeishu' in obj) {
    if (typeof obj.openTerminalInFeishu !== 'boolean') {
      return { ok: false, error: 'invalid_openTerminalInFeishu' };
    }
    patch.openTerminalInFeishu = obj.openTerminalInFeishu;
  }
  if ('sidebarLinkDomains' in obj) {
    const domains = parseSidebarLinkDomains(obj.sidebarLinkDomains);
    if (!domains) {
      return { ok: false, error: 'invalid_sidebarLinkDomains' };
    }
    patch.sidebarLinkDomains = domains.length > 0 ? domains : undefined;
  }
  if ('taskProgressInCard' in obj) {
    if (typeof obj.taskProgressInCard !== 'boolean') {
      return { ok: false, error: 'invalid_taskProgressInCard' };
    }
    patch.taskProgressInCard = obj.taskProgressInCard;
  }
  if ('taskProgressMinSteps' in obj) {
    if (typeof obj.taskProgressMinSteps !== 'number'
      || !Number.isInteger(obj.taskProgressMinSteps)
      || obj.taskProgressMinSteps < 2
      || obj.taskProgressMinSteps > 10) {
      return { ok: false, error: 'invalid_taskProgressMinSteps' };
    }
    patch.taskProgressMinSteps = obj.taskProgressMinSteps;
  }
  if ('enableLocalCliOpen' in obj) {
    if (typeof obj.enableLocalCliOpen !== 'boolean') {
      return { ok: false, error: 'invalid_enableLocalCliOpen' };
    }
    patch.enableLocalCliOpen = obj.enableLocalCliOpen;
  }
  if ('sessionTitleMode' in obj) {
    if (!isSessionTitleMode(obj.sessionTitleMode)) return { ok: false, error: 'invalid_sessionTitleMode' };
    patch.sessionTitleMode = obj.sessionTitleMode;
  }
  if ('localCliOpenMode' in obj) {
    if (obj.localCliOpenMode !== 'attach' && obj.localCliOpenMode !== 'resume') {
      return { ok: false, error: 'invalid_localCliOpenMode' };
    }
    patch.localCliOpenMode = obj.localCliOpenMode;
  }
  if ('chatBotDiscovery' in obj) {
    if (typeof obj.chatBotDiscovery !== 'boolean') {
      return { ok: false, error: 'invalid_chatBotDiscovery' };
    }
    patch.chatBotDiscovery = obj.chatBotDiscovery;
  }
  if ('codexRpcInput' in obj) {
    if (typeof obj.codexRpcInput !== 'boolean') {
      return { ok: false, error: 'invalid_codexRpcInput' };
    }
    patch.codexRpcInput = obj.codexRpcInput;
  }
  if ('terminalEffortWriteback' in obj) {
    if (typeof obj.terminalEffortWriteback !== 'boolean') return { ok: false, error: 'invalid_terminalEffortWriteback' };
    patch.terminalEffortWriteback = obj.terminalEffortWriteback;
  }
  if ('autoUpgradeCodexSessions' in obj) {
    if (typeof obj.autoUpgradeCodexSessions !== 'boolean') {
      return { ok: false, error: 'invalid_autoUpgradeCodexSessions' };
    }
    patch.autoUpgradeCodexSessions = obj.autoUpgradeCodexSessions;
  }
  if ('reapOrphanTmuxServers' in obj) {
    if (typeof obj.reapOrphanTmuxServers !== 'boolean') {
      return { ok: false, error: 'invalid_reapOrphanTmuxServers' };
    }
    patch.reapOrphanTmuxServers = obj.reapOrphanTmuxServers;
  }
  if ('tmuxOrphanSessionSweep' in obj) {
    if (typeof obj.tmuxOrphanSessionSweep !== 'boolean') {
      return { ok: false, error: 'invalid_tmuxOrphanSessionSweep' };
    }
    patch.tmuxOrphanSessionSweep = obj.tmuxOrphanSessionSweep;
  }
  if ('tmuxOrphanSessionBareWrapperKill' in obj) {
    if (typeof obj.tmuxOrphanSessionBareWrapperKill !== 'boolean') {
      return { ok: false, error: 'invalid_tmuxOrphanSessionBareWrapperKill' };
    }
    patch.tmuxOrphanSessionBareWrapperKill = obj.tmuxOrphanSessionBareWrapperKill;
  }
  if ('bypassCodexHookTrust' in obj) {
    if (typeof obj.bypassCodexHookTrust !== 'boolean') {
      return { ok: false, error: 'invalid_bypassCodexHookTrust' };
    }
    patch.bypassCodexHookTrust = obj.bypassCodexHookTrust;
  }
  if ('hideCodexRateLimitModelNudge' in obj) {
    if (typeof obj.hideCodexRateLimitModelNudge !== 'boolean') {
      return { ok: false, error: 'invalid_hideCodexRateLimitModelNudge' };
    }
    patch.hideCodexRateLimitModelNudge = obj.hideCodexRateLimitModelNudge;
  }
  if ('cardBrandLabel' in obj) {
    if (typeof obj.cardBrandLabel !== 'boolean') {
      return { ok: false, error: 'invalid_cardBrandLabel' };
    }
    patch.cardBrandLabel = obj.cardBrandLabel;
  }
  if ('stuckCardInitiatorKeys' in obj) {
    if (typeof obj.stuckCardInitiatorKeys !== 'boolean') {
      return { ok: false, error: 'invalid_stuckCardInitiatorKeys' };
    }
    // Default ON: only `false` is stored. Writing the default removes the key
    // (mergeDashboardConfig drops undefined), so the file never pins the
    // default and a future default change still reaches untouched installs.
    patch.stuckCardInitiatorKeys = obj.stuckCardInitiatorKeys ? undefined : false;
  }
  if ('modelQueueNotify' in obj) {
    if (typeof obj.modelQueueNotify !== 'boolean') {
      return { ok: false, error: 'invalid_modelQueueNotify' };
    }
    patch.modelQueueNotify = obj.modelQueueNotify;
  }
  if ('noVisibleOutputHint' in obj) {
    if (typeof obj.noVisibleOutputHint !== 'boolean') {
      return { ok: false, error: 'invalid_noVisibleOutputHint' };
    }
    patch.noVisibleOutputHint = obj.noVisibleOutputHint;
  }

  if ('crossPrincipalInterruption' in obj) {
    if (typeof obj.crossPrincipalInterruption !== 'boolean') {
      return { ok: false, error: 'invalid_crossPrincipalInterruption' };
    }
    patch.crossPrincipalInterruption = obj.crossPrincipalInterruption;
  }

  if ('recallSessionAction' in obj) {
    if (typeof obj.recallSessionAction !== 'boolean') {
      return { ok: false, error: 'invalid_recallSessionAction' };
    }
    patch.recallSessionAction = obj.recallSessionAction;
  }

  let codexNotifierChange: ValidatedBlockChange<CodexNotifierGlobalConfig> | undefined;
  if ('codexNotifier' in obj) {
    const raw = obj.codexNotifier;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'invalid_codexNotifier' };
    }
    const incoming = raw as Record<string, unknown>;
    if ('enabled' in incoming && typeof incoming.enabled !== 'boolean') {
      return { ok: false, error: 'invalid_codexNotifier_enabled' };
    }
    if ('targetBotAppId' in incoming
      && incoming.targetBotAppId !== null
      && incoming.targetBotAppId !== ''
      && !(typeof incoming.targetBotAppId === 'string' && incoming.targetBotAppId.trim())) {
      return { ok: false, error: 'invalid_codexNotifier_targetBotAppId' };
    }
    if ('notifyWhen' in incoming && incoming.notifyWhen !== 'locked_only' && incoming.notifyWhen !== 'always') {
      return { ok: false, error: 'invalid_codexNotifier_notifyWhen' };
    }
    if (!('enabled' in incoming) && !('targetBotAppId' in incoming) && !('notifyWhen' in incoming)) {
      return { ok: false, error: 'invalid_codexNotifier' };
    }
    // Reuse the request's explicit operations for the preview and the locked
    // write. The pre-await preview is never itself handed to a full-block writer.
    const apply = (current: unknown): Record<string, unknown> => {
      const next = mutableConfigBlock(current);
      if ('enabled' in incoming) next.enabled = incoming.enabled as boolean;
      if ('targetBotAppId' in incoming) {
        if (incoming.targetBotAppId === null || incoming.targetBotAppId === '') delete next.targetBotAppId;
        else next.targetBotAppId = (incoming.targetBotAppId as string).trim();
      }
      if ('notifyWhen' in incoming) next.notifyWhen = incoming.notifyWhen as 'locked_only' | 'always';
      return next;
    };
    const next = apply(deps.readGlobalConfig().codexNotifier ?? {}) as CodexNotifierGlobalConfig;
    const shouldValidateTarget = 'targetBotAppId' in incoming
      || ('enabled' in incoming && incoming.enabled === true);
    const revalidate: BlockValidation<CodexNotifierGlobalConfig> = async candidate => {
      if (candidate.targetBotAppId && shouldValidateTarget && deps.validateCodexNotifierTargetBotAppId) {
        const validation = await deps.validateCodexNotifierTargetBotAppId(candidate.targetBotAppId, {
          requireReady: candidate.enabled === true,
        });
        if (!validation.ok) return { ok: false, error: (validation.error || 'codexNotifier_target_unknown') as ApplySettingsWriteError };
      }
      if (candidate.enabled === true) {
        if (!candidate.targetBotAppId) return { ok: false, error: 'codexNotifier_target_required' };
        const notifyWhen = candidate.notifyWhen === 'always' ? 'always' : 'locked_only';
        if (notifyWhen === 'locked_only' && deps.isCodexNotifierPlatformSupported?.() === false) {
          return { ok: false, error: 'codexNotifier_platform_unsupported' };
        }
      }
      return { ok: true };
    };
    const validation = await revalidate(next);
    if (!validation.ok) return validation;
    codexNotifierChange = { candidate: next, apply, revalidate };
  }

  let hostOverloadAlertChange: ValidatedBlockChange<HostOverloadAlertGlobalConfig> | undefined;
  if ('hostOverloadAlert' in obj) {
    const raw = obj.hostOverloadAlert;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'invalid_hostOverloadAlert' };
    }
    const incoming = raw as Record<string, unknown>;
    if ('enabled' in incoming && typeof incoming.enabled !== 'boolean') {
      return { ok: false, error: 'invalid_hostOverloadAlert_enabled' };
    }
    if ('targetBotAppId' in incoming
      && incoming.targetBotAppId !== null
      && incoming.targetBotAppId !== ''
      && !(typeof incoming.targetBotAppId === 'string' && incoming.targetBotAppId.trim())) {
      return { ok: false, error: 'invalid_hostOverloadAlert_targetBotAppId' };
    }
    if ('enterLoadRatio' in incoming
      && incoming.enterLoadRatio !== null
      && incoming.enterLoadRatio !== undefined
      && !(typeof incoming.enterLoadRatio === 'number' && isValidEnterLoadRatio(incoming.enterLoadRatio))) {
      return { ok: false, error: 'invalid_hostOverloadAlert_enterLoadRatio' };
    }
    if ('enterMemUsedFrac' in incoming
      && incoming.enterMemUsedFrac !== null
      && incoming.enterMemUsedFrac !== undefined
      && !(typeof incoming.enterMemUsedFrac === 'number' && isValidEnterMemUsedFrac(incoming.enterMemUsedFrac))) {
      return { ok: false, error: 'invalid_hostOverloadAlert_enterMemUsedFrac' };
    }
    if (!('enabled' in incoming) && !('targetBotAppId' in incoming)
      && !('enterLoadRatio' in incoming) && !('enterMemUsedFrac' in incoming)) {
      return { ok: false, error: 'invalid_hostOverloadAlert' };
    }
    const apply = (current: unknown): Record<string, unknown> => {
      const next = mutableConfigBlock(current);
      if ('enabled' in incoming) next.enabled = incoming.enabled as boolean;
      if ('targetBotAppId' in incoming) {
        if (incoming.targetBotAppId === null || incoming.targetBotAppId === '') delete next.targetBotAppId;
        else next.targetBotAppId = (incoming.targetBotAppId as string).trim();
      }
      for (const key of ['enterLoadRatio', 'enterMemUsedFrac'] as const) {
        if (!(key in incoming)) continue;
        if (incoming[key] === null || incoming[key] === undefined) delete next[key];
        else next[key] = incoming[key] as number;
      }
      return next;
    };
    const next = apply(deps.readGlobalConfig().hostOverloadAlert ?? {}) as HostOverloadAlertGlobalConfig;
    // Validate the target when it's being set OR when enabling. On enable the
    // target daemon must be online (requireReady) or the alert can't be sent.
    const shouldValidateTarget = 'targetBotAppId' in incoming
      || ('enabled' in incoming && incoming.enabled === true);
    const revalidate: BlockValidation<HostOverloadAlertGlobalConfig> = async candidate => {
      if (candidate.targetBotAppId && shouldValidateTarget && deps.validateHostOverloadAlertTargetBotAppId) {
        const validation = await deps.validateHostOverloadAlertTargetBotAppId(candidate.targetBotAppId, {
          requireReady: candidate.enabled === true,
        });
        if (!validation.ok) return { ok: false, error: (validation.error as ApplySettingsWriteError) || 'hostOverloadAlert_target_unknown' };
      }
      if (candidate.enabled === true && !candidate.targetBotAppId) {
        return { ok: false, error: 'hostOverloadAlert_target_required' };
      }
      return { ok: true };
    };
    const validation = await revalidate(next);
    if (!validation.ok) return validation;
    hostOverloadAlertChange = { candidate: next, apply, revalidate };
  }

  let personalSubstituteChange: ValidatedBlockChange<PersonalSubstituteGlobalConfig> | undefined;
  if ('personalSubstitute' in obj) {
    const raw = obj.personalSubstitute;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'invalid_personalSubstitute' };
    }
    const { revision, confirmAccessExpansion, ...incoming } = raw as Record<string, unknown>;
    // Runtime-only policy is never client authority. Only the server-side Bot
    // resolver below may recreate it for the expansion comparison.
    delete incoming.effectiveGuestToolPolicy;
    // Deleting a window silently opens automatic replies all day. Require an explicit switch.
    if (incoming.activeHours === null) return { ok: false, error: 'invalid_personalSubstitute' };
    if (incoming.replyFormat === null) return { ok: false, error: 'invalid_personalSubstitute_replyFormat' };
    // Preserve the legacy merge/default/delete rules, but reapply them to the
    // latest raw block in the write lock. Unknown keys from the REQUEST are
    // still dropped by strict normalization; unknown keys already on disk survive.
    const apply = (current: unknown): Record<string, unknown> => {
      checkPersonalSubstituteRevision(current, revision, incoming);
      const currentBlock = mutableConfigBlock(current);
      // A raw/competing write cannot smuggle runtime-only authority into the
      // locked comparison either; it is stripped again before normalization.
      delete currentBlock.effectiveGuestToolPolicy;
      const merged: Record<string, unknown> = {
        ...currentBlock,
        ...incoming,
        enabled: (incoming.enabled as boolean | undefined) ?? currentBlock.enabled ?? false,
      };
      const nativeOwner = (value: unknown): string | undefined => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
        const block = value as Record<string, unknown>;
        const targets = Array.isArray(block.targets)
          ? block.targets.filter((target): target is SubstituteTarget => !!target && typeof target === 'object' && !Array.isArray(target))
          : [];
        return personalSubstituteNativeP2pOwner({ targets })?.openId;
      };
      const nativeAuthorityChanged = currentBlock.targetBotAppId !== merged.targetBotAppId
        || nativeOwner(currentBlock) !== nativeOwner(merged);
      // This is server-managed activation authority. Ignore a stale browser value,
      // then increment on an actual activation edge or active Bot/owner transition.
      if (currentBlock.nativeP2pEpoch !== undefined) merged.nativeP2pEpoch = currentBlock.nativeP2pEpoch;
      else delete merged.nativeP2pEpoch;
      const nativeActive = (block: Record<string, unknown>): boolean =>
        personalSubstituteNativeP2pActive(block as unknown as PersonalSubstituteGlobalConfig);
      const wasNativeActive = nativeActive(currentBlock);
      const isNativeActive = nativeActive(merged);
      // Both edges are authority transitions. Advancing on disable makes an
      // interrupted write/old cursor unusable before a later re-enable; an
      // unchanged active generation survives unrelated edits and restarts.
      if (isNativeActive !== wasNativeActive || (isNativeActive && nativeAuthorityChanged)) {
        merged.nativeP2pEpoch = nextPersonalSubstituteNativeP2pEpoch(currentBlock.nativeP2pEpoch);
      }
      if (currentBlock.nativeGroupEpoch !== undefined) merged.nativeGroupEpoch = currentBlock.nativeGroupEpoch;
      else delete merged.nativeGroupEpoch;
      const wasNativeGroupActive = personalSubstituteNativeGroupActive(currentBlock as unknown as PersonalSubstituteGlobalConfig);
      const isNativeGroupActive = personalSubstituteNativeGroupActive(merged as unknown as PersonalSubstituteGlobalConfig);
      if (isNativeGroupActive !== wasNativeGroupActive || (isNativeGroupActive && nativeAuthorityChanged)) {
        merged.nativeGroupEpoch = nextPersonalSubstituteNativeGroupEpoch(currentBlock.nativeGroupEpoch);
      }
      for (const [key, value] of Object.entries(incoming)) {
        // Managed activation generations are restored/advanced above from the
        // latest locked block. A form null is not authority to reset cursors.
        if (key === 'nativeP2pEpoch' || key === 'nativeGroupEpoch') continue;
        if (value === null || (key === 'customPrompt' && value === '')) {
          delete merged[key];
        }
      }
      // Legacy unique-owner evidence is server-managed migration authority, not
      // a browser preference. Ignore incoming null/false/true and restore the
      // latest locked value (including derivation from a raw retired block).
      if (currentBlock.legacyUniqueOwnerRequired === true || currentBlock.tieredAccessEnabled === true) {
        merged.legacyUniqueOwnerRequired = true;
      } else if (currentBlock.legacyUniqueOwnerRequired === false) {
        merged.legacyUniqueOwnerRequired = false;
      } else {
        delete merged.legacyUniqueOwnerRequired;
      }
      const withTargetPolicy = (block: Record<string, unknown>): Record<string, unknown> => {
        const appId = typeof block.targetBotAppId === 'string' ? block.targetBotAppId : '';
        const resolved = appId && deps.resolveGuestToolPolicy
          ? deps.resolveGuestToolPolicy(appId, block as unknown as PersonalSubstituteGlobalConfig) : undefined;
        const mode = typeof resolved === 'string' ? resolved
          : resolved?.source === 'configured' ? resolved.mode : undefined;
        // Only an explicit Bot policy overrides the legacy read-only preference.
        return mode ? {
          ...block,
          effectiveGuestToolPolicy: mode,
          readOnlyTools: mode !== 'off',
        } : block;
      };
      if ((loosensGuestAccess(withTargetPolicy(currentBlock), withTargetPolicy(merged))
          || widensPersonalSubstituteAudience(currentBlock, merged)) && confirmAccessExpansion !== true) {
        throw new Error('personalSubstitute_confirm_access_expansion');
      }
      if (incoming.targetBotAppId === null || incoming.targetBotAppId === '') delete merged.targetBotAppId;
      return merged;
    };
    let candidate: PersonalSubstituteGlobalConfig;
    try {
      candidate = normalizePersonalSubstituteConfig(
        apply(deps.readGlobalConfig().personalSubstitute ?? { enabled: false }),
        { strict: true },
      )!;
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'invalid_personalSubstitute';
      return { ok: false, error: reason as ApplySettingsWriteError };
    }
    const revalidate: BlockValidation<PersonalSubstituteGlobalConfig> = async next => {
      if (next.targetBotAppId && deps.validatePersonalSubstituteTarget) {
        const validation = await deps.validatePersonalSubstituteTarget(next.targetBotAppId, next);
        if (!validation.ok) return { ok: false, error: validation.error as ApplySettingsWriteError };
      }
      if (deps.validatePersonalSubstitutePlatform) {
        const validation = await deps.validatePersonalSubstitutePlatform(next);
        if (!validation.ok) return { ok: false, error: validation.error as ApplySettingsWriteError };
      }
      return { ok: true };
    };
    const validation = await revalidate(candidate);
    if (!validation.ok) return validation;
    personalSubstituteChange = { candidate, apply, revalidate };
  }

  let scheduleBotGrantPatch: Parameters<typeof writeScheduleBotGrantConfig>[0] | undefined;
  if ('scheduleBotGrants' in obj) {
    const raw = obj.scheduleBotGrants;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'invalid_scheduleBotGrants' };
    }
    const incoming = raw as Record<string, unknown>;
    const next: Parameters<typeof writeScheduleBotGrantConfig>[0] = {};
    for (const key of ['createEnabled', 'selfManageEnabled', 'childOneShotEnabled'] as const) {
      if (!(key in incoming)) continue;
      if (typeof incoming[key] !== 'boolean') return { ok: false, error: `invalid_scheduleBotGrants_${key}` };
      next[key] = incoming[key] as boolean;
    }
    if ('grants' in incoming) {
      // Unlike the config reader, which drops a bad entry and keeps the rest,
      // a Dashboard save is refused as a whole: the editor must not appear to
      // keep a grant that would never apply.
      const grants = incoming.grants;
      if (!Array.isArray(grants) || !grants.every(isScheduleBotGrant)) {
        return { ok: false, error: 'invalid_scheduleBotGrants_grant' };
      }
      if (new Set(grants.map(grant => grant.id)).size !== grants.length) {
        return { ok: false, error: 'scheduleBotGrants_duplicate_id' };
      }
      if (overlappingScheduleBotGrants(grants).length > 0) {
        return { ok: false, error: 'scheduleBotGrants_overlap' };
      }
      // The list is written whole, so it must be based on what is on disk now:
      // a page opened before another tab (or a hand edit) revoked a grant would
      // otherwise write that grant straight back.
      const base = incoming.baseGrants;
      const onDisk = deps.readGlobalConfig().scheduleDelegation?.botGrants ?? [];
      const canonical = (list: ScheduleBotGrant[]) => JSON.stringify(list.map(canonicalScheduleBotGrant));
      if (!Array.isArray(base) || !base.every(isScheduleBotGrant) || canonical(base) !== canonical(onDisk)) {
        return { ok: false, error: 'scheduleBotGrants_stale' };
      }
      next.botGrants = grants;
    }
    if (Object.keys(next).length === 0) return { ok: false, error: 'invalid_scheduleBotGrants' };
    scheduleBotGrantPatch = next;
  }

  let touched = false;
  if ('repoPickerMode' in obj) {
    const v = obj.repoPickerMode;
    if (v !== 'all' && v !== 'repos') {
      return { ok: false, error: 'invalid_repoPickerMode' };
    }
    deps.mergeGlobalConfig({ repoPickerMode: v });
    touched = true;
  }

  if ('remoteAccess' in obj) {
    if (typeof obj.remoteAccess !== 'boolean') {
      return { ok: false, error: 'invalid_remoteAccess' };
    }
    deps.mergeGlobalConfig({ remoteAccess: obj.remoteAccess });
    touched = true;
  }

  if ('workflow' in obj) {
    const raw = obj.workflow;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'invalid_workflow' };
    }
    const wf = raw as Record<string, unknown>;
    const hasEnabled = 'enabled' in wf;
    const hasNodeExecutor = 'nodeExecutor' in wf;
    const hasHandoffIdentity = 'handoffIdentity' in wf;
    if ((hasEnabled || (!hasNodeExecutor && !hasHandoffIdentity)) && typeof wf.enabled !== 'boolean') {
      return { ok: false, error: 'invalid_workflow_enabled' };
    }
    if (hasNodeExecutor && wf.nodeExecutor !== 'ephemeral' && wf.nodeExecutor !== 'bot') {
      return { ok: false, error: 'invalid_workflow_nodeExecutor' };
    }
    if (hasHandoffIdentity && typeof wf.handoffIdentity !== 'boolean') {
      return { ok: false, error: 'invalid_workflow_handoffIdentity' };
    }
    // Merge over the latest on-disk block inside the global lock so a concurrent
    // edit to another workflow subkey (or a future sibling) cannot be lost (#5997).
    deps.updateGlobalConfigBlock('workflow', (currentBlock) => {
      const next: Record<string, unknown> = {
        ...(currentBlock && typeof currentBlock === 'object' && !Array.isArray(currentBlock)
          ? currentBlock as Record<string, unknown>
          : {}),
      };
      if (hasEnabled) next.enabled = wf.enabled;
      if (hasNodeExecutor) {
        // Only the non-default value is stored: switching back to `ephemeral`
        // removes the key so an untouched install keeps no trace of it.
        if (wf.nodeExecutor === 'bot') next.nodeExecutor = 'bot';
        else delete next.nodeExecutor;
      }
      if (hasHandoffIdentity) {
        // Same rule: off is the default and leaves no key behind.
        if (wf.handoffIdentity === true) next.handoffIdentity = true;
        else delete next.handoffIdentity;
      }
      return Object.keys(next).length > 0 ? next as GlobalConfig['workflow'] : null;
    }, { readNormalized: true });
    touched = true;
  }

  if ('sessionCleanup' in obj) {
    const raw = obj.sessionCleanup;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'invalid_sessionCleanup' };
    }
    const sc = raw as Record<string, unknown>;
    // Validate the incoming patch first (returns the outer error code); the
    // disk block is read and merged inside the global lock below (#5997).
    const patch: Partial<SessionCleanupGlobalConfig> = {};
    if ('archiveCodex' in sc) {
      if (typeof sc.archiveCodex !== 'boolean') return { ok: false, error: 'invalid_sessionCleanup_archiveCodex' };
      patch.archiveCodex = sc.archiveCodex;
    }
    if ('enabled' in sc) {
      if (typeof sc.enabled !== 'boolean') {
        return { ok: false, error: 'invalid_sessionCleanup_enabled' };
      }
      patch.enabled = sc.enabled;
    }
    if ('olderThanHours' in sc) {
      if (
        typeof sc.olderThanHours !== 'number'
        || !(SESSION_CLEANUP_HOUR_OPTIONS as readonly number[]).includes(sc.olderThanHours)
      ) {
        return { ok: false, error: 'invalid_sessionCleanup_olderThanHours' };
      }
      patch.olderThanHours = sc.olderThanHours as SessionCleanupHours;
    }
    if ('intervalMinutes' in sc) {
      if (
        typeof sc.intervalMinutes !== 'number'
        || !Number.isFinite(sc.intervalMinutes)
        || sc.intervalMinutes < SESSION_CLEANUP_MIN_INTERVAL_MINUTES
      ) {
        return { ok: false, error: 'invalid_sessionCleanup_intervalMinutes' };
      }
      patch.intervalMinutes = Math.floor(sc.intervalMinutes);
    }
    if (Object.keys(patch).length === 0) {
      return { ok: false, error: 'invalid_sessionCleanup' };
    }
    deps.updateGlobalConfigBlock('sessionCleanup', (currentBlock) => ({
      ...(currentBlock && typeof currentBlock === 'object' && !Array.isArray(currentBlock)
        ? currentBlock as SessionCleanupGlobalConfig
        : {}),
      ...patch,
    }), { readNormalized: true });
    touched = true;
  }

  if ('botLoopBreaker' in obj) {
    // null clears the machine-wide block (back to resolver defaults). Otherwise
    // merge over the existing block so a partial patch keeps the other field.
    if (obj.botLoopBreaker === null) {
      deps.mergeGlobalConfig({ botLoopBreaker: null });
      touched = true;
    } else {
      const raw = obj.botLoopBreaker;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, error: 'invalid_botLoopBreaker' };
      }
      const blb = raw as Record<string, unknown>;
      // Validate the patch first; merge over the latest disk block inside the
      // global lock so a concurrent partial edit keeps both fields (#5997).
      const patch: Partial<BotLoopBreakerConfig> = {};
      if ('enabled' in blb) {
        if (typeof blb.enabled !== 'boolean') {
          return { ok: false, error: 'invalid_botLoopBreaker_enabled' };
        }
        patch.enabled = blb.enabled;
      }
      if ('limit' in blb) {
        if (
          typeof blb.limit !== 'number'
          || !Number.isSafeInteger(blb.limit)
          || blb.limit < BOT_LOOP_BREAKER_LIMIT_MIN
          || blb.limit > BOT_LOOP_BREAKER_LIMIT_MAX
        ) {
          return { ok: false, error: 'invalid_botLoopBreaker_limit' };
        }
        patch.limit = blb.limit;
      }
      if (Object.keys(patch).length === 0) {
        return { ok: false, error: 'invalid_botLoopBreaker' };
      }
      deps.updateGlobalConfigBlock('botLoopBreaker', (currentBlock) => ({
        ...(currentBlock && typeof currentBlock === 'object' && !Array.isArray(currentBlock)
          ? currentBlock as BotLoopBreakerConfig
          : {}),
        ...patch,
      }), { readNormalized: true });
      touched = true;
    }
  }

  if ('promptCache' in obj) {
    // Whole-block replacement (the Settings form always sends every field it
    // shows); null clears the machine-wide default. Same strict normalizer as
    // the per-bot layer, so both doors reject the same typos.
    let next: PromptCacheConfig | undefined;
    try { next = normalizePromptCacheConfig(obj.promptCache); } catch {
      return { ok: false, error: 'invalid_promptCache' };
    }
    deps.mergeGlobalConfig({ promptCache: next ?? null });
    touched = true;
  }

  if ('providerRecovery' in obj) {
    // Whole-block replacement like promptCache; null clears the machine-wide
    // default (off). Same strict normalizer as the per-bot layer.
    let next: ProviderRecoveryConfig | undefined;
    try { next = normalizeProviderRecoveryConfig(obj.providerRecovery); } catch {
      return { ok: false, error: 'invalid_providerRecovery' };
    }
    deps.mergeGlobalConfig({ providerRecovery: next ?? null });
    touched = true;
  }

  if ('executionConcurrency' in obj) {
    // The form replaces the complete visible global layer; null clears it.
    let next: ExecutionConcurrencyConfig | undefined;
    try { next = normalizeExecutionConcurrencyConfig(obj.executionConcurrency); } catch {
      return { ok: false, error: 'invalid_executionConcurrency' };
    }
    deps.mergeGlobalConfig({ executionConcurrency: next ?? null });
    touched = true;
  }

  if ('multiTopic' in obj) {
    const raw = obj.multiTopic;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'invalid_multiTopic' };
    }
    const multiTopic = raw as Record<string, unknown>;
    if (typeof multiTopic.enabled !== 'boolean') {
      return { ok: false, error: 'invalid_multiTopic_enabled' };
    }
    const multiTopicEnabled = multiTopic.enabled;
    const taskTreeCard = multiTopic.taskTreeCard;
    if (taskTreeCard !== undefined && typeof taskTreeCard !== 'boolean') {
      return { ok: false, error: 'invalid_multiTopic_taskTreeCard' };
    }
    deps.updateGlobalConfigBlock('multiTopic', (currentBlock) => ({
      ...(currentBlock && typeof currentBlock === 'object' && !Array.isArray(currentBlock)
        ? currentBlock as Record<string, unknown>
        : {}),
      enabled: multiTopicEnabled,
      ...(typeof taskTreeCard === 'boolean' ? { taskTreeCard } : {}),
    }), { readNormalized: true });
    touched = true;
  }

  if ('taskRouting' in obj) {
    const raw = obj.taskRouting;
    if (raw === null) {
      const result = deps.writeGlobalTaskRoutingConfig(null);
      if (!result.ok) return { ok: false, error: `invalid_taskRouting: ${result.reason}` };
      touched = true;
    } else {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length === 0) {
        return { ok: false, error: 'invalid_taskRouting' };
      }
      // Merge explicit fields against the latest disk generation inside the
      // shared config lock; a pre-read Dashboard snapshot must not win a race.
      const result = deps.patchGlobalTaskRoutingConfig(raw);
      if (!result.ok) return { ok: false, error: `invalid_taskRouting: ${result.reason}` };
      touched = true;
    }
  }

  if ('vcMeetingAgent' in obj) {
    const raw = obj.vcMeetingAgent;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'invalid_vcMeetingAgent' };
    }
    const vc = raw as Record<string, unknown>;
    if (!('enabled' in vc)) {
      return { ok: false, error: 'invalid_vcMeetingAgent_enabled' };
    }
    if (typeof vc.enabled !== 'boolean') {
      return { ok: false, error: 'invalid_vcMeetingAgent_enabled' };
    }
    // Read-merge-write the block inside the global lock so the form toggle does
    // not clobber concurrent sibling subfields (e.g. consumerCatalog written
    // by the shared-catalog path) (#5997).
    deps.updateGlobalConfigBlock('vcMeetingAgent', (currentBlock) => {
      const next: Record<string, unknown> = {
        ...(currentBlock && typeof currentBlock === 'object' && !Array.isArray(currentBlock)
          ? currentBlock as Record<string, unknown>
          : {}),
      };
      next.enabled = vc.enabled;
      // 全局「会议事件接收 Bot」已退役（daemon 侧 2026-08 起忽略该 pin，见
      // vcMeetingAgentGlobalListenerAppId）：每个 VC-active 的 bot 处理自己收到的
      // 会议事件，接不接收改由 bots.json 的 per-bot `vcMeetingAgent.enabled` 控制。
      // 这里显式擦掉历史残留，避免配置里留一个谁都不读的字段误导人。
      delete next.listenerBotAppId;
      return next;
    }, { readNormalized: true });
    touched = true;
  }

  if ('scheduleTimeZone' in obj) {
    const v = obj.scheduleTimeZone;
    if (v === null || v === '') {
      // Clear the override → the scheduler falls back to the host local zone.
      deps.mergeGlobalConfig({ scheduleTimeZone: null });
      touched = true;
    } else if (typeof v === 'string' && isValidTimeZone(v.trim())) {
      deps.mergeGlobalConfig({ scheduleTimeZone: v.trim() });
      touched = true;
    } else {
      return { ok: false, error: 'invalid_scheduleTimeZone' };
    }
  }

  if ('oauthRedirectBase' in obj) {
    const v = obj.oauthRedirectBase;
    if (v === null || (typeof v === 'string' && v.trim() === '')) {
      // 清除 → resolveOAuthRedirectUri 退回 http://127.0.0.1:9768/callback 粘贴流程。
      deps.mergeGlobalConfig({ oauthRedirectBase: null });
      touched = true;
    } else if (typeof v === 'string') {
      const normalized = normalizeOAuthRedirectBase(v);
      if (!normalized) return { ok: false, error: 'invalid_oauthRedirectBase' };
      deps.mergeGlobalConfig({ oauthRedirectBase: normalized });
      touched = true;
    } else {
      return { ok: false, error: 'invalid_oauthRedirectBase' };
    }
  }

  if ('httpProxy' in obj) {
    const v = obj.httpProxy;
    if (v === null || (typeof v === 'string' && v.trim() === '')) {
      // 清除 → release-download 退回 HTTPS_PROXY / HTTP_PROXY 环境变量。
      deps.mergeGlobalConfig({ httpProxy: null });
      touched = true;
    } else if (typeof v === 'string') {
      const normalized = normalizeHttpProxy(v);
      if (!normalized) return { ok: false, error: 'invalid_httpProxy' };
      deps.mergeGlobalConfig({ httpProxy: normalized });
      touched = true;
    } else {
      return { ok: false, error: 'invalid_httpProxy' };
    }
  }

  if ('larkOpenApiBaseUrls' in obj) {
    const value = obj.larkOpenApiBaseUrls;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, error: 'invalid_larkOpenApiBaseUrls' };
    }
    try {
      // The shared writer validates BOTH supplied brands before acquiring the
      // lock, so one invalid value cannot partially apply its sibling.
      deps.writeGlobalLarkOpenApiBaseUrls(value as { feishu?: unknown; lark?: unknown });
      touched = true;
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code === 'invalid_larkOpenApiBaseUrls_feishu' || code === 'invalid_larkOpenApiBaseUrls_lark') {
        return { ok: false, error: code };
      }
      return { ok: false, error: 'invalid_larkOpenApiBaseUrls' };
    }
  }

  if ('whiteboard' in obj) {
    const raw = obj.whiteboard;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'invalid_whiteboard' };
    }
    const wb = raw as Record<string, unknown>;
    if (typeof wb.enabled !== 'boolean') {
      return { ok: false, error: 'invalid_whiteboard_enabled' };
    }
    deps.mergeGlobalConfig({ whiteboard: { enabled: wb.enabled } });
    touched = true;
  }

  if ('maintenance' in obj) {
    const r = deps.parseMaintenancePatch(obj.maintenance);
    if (!r.ok) return { ok: false, error: r.error };
    // Auto-update is global-package only; refuse enabling it on a source checkout.
    if (r.patch.autoUpdate?.enabled && deps.isLocalDevInstall()) {
      return { ok: false, error: 'local_dev_no_autoupdate' };
    }
    if (r.patch.autoUpdate?.enabled && !deps.isAutoUpdateSupportedInstall()) {
      return { ok: false, error: 'unsupported_install_no_autoupdate' };
    }
    // Auto-restart only applies an auto-update — it's meaningless without it.
    if (r.patch.autoRestart?.enabled) {
      const autoUpdateOn =
        r.patch.autoUpdate?.enabled
        ?? deps.readGlobalConfig().maintenance?.autoUpdate?.enabled
        ?? false;
      if (!autoUpdateOn) return { ok: false, error: 'autoupdate_required' };
    }
    deps.mergeMaintenanceConfig(r.patch);
    touched = true;
  }

  if ('lang' in obj) {
    const v = obj.lang;
    if (v !== null && !deps.isLocale(v)) {
      return { ok: false, error: 'invalid_lang' };
    }
    deps.setGlobalLocale(v === null ? null : v);
    if (deps.reloadLocaleOnAllDaemons) {
      await deps.reloadLocaleOnAllDaemons();
    }
    touched = true;
  }

  // 群名前缀等整份请求校验通过后再落盘，避免同一 PUT 的后续字段非法时
  // 返回失败却已经改变了 `/group` 的建群命名。
  if (groupNamePrefixPatch !== undefined) {
    deps.mergeGlobalConfig({ groupNamePrefix: groupNamePrefixPatch });
    touched = true;
  }

  if (groupOwnerNoticePatch !== undefined) {
    deps.mergeGlobalConfig({ groupOwnerNotice: groupOwnerNoticePatch });
    touched = true;
  }

  if (botToBotSerialInputPatch !== undefined) {
    deps.mergeGlobalConfig({ botToBotSerialInput: botToBotSerialInputPatch });
    touched = true;
  }

  if (worktreeRootPatch !== undefined) {
    deps.mergeGlobalConfig({ worktreeRoot: worktreeRootPatch });
    touched = true;
  }

  if (sessionTmpRootPatch !== undefined) {
    deps.mergeGlobalConfig({ sessionTmpRoot: sessionTmpRootPatch });
    touched = true;
  }

  if (sessionTmpIdleMaxDaysPatch !== undefined) {
    deps.mergeGlobalConfig({ sessionTmpIdleMaxDays: sessionTmpIdleMaxDaysPatch });
    touched = true;
  }

  if (compiledWikiPatch !== undefined) {
    deps.mergeGlobalConfig({ compiledWiki: compiledWikiPatch });
    touched = true;
  }

  if (codexNotifierChange) {
    const change = codexNotifierChange;
    const result = await persistValidatedBlock(change, expected => {
      deps.updateGlobalConfigBlock('codexNotifier', current => {
        const candidate = normalizeGlobalConfig({ codexNotifier: change.apply(current) }).codexNotifier ?? {};
        if (canonicalJson(candidate) !== canonicalJson(expected)) throw new ConfigCandidateChanged(candidate);
        // Install the Hook only after the latest combined candidate has passed
        // the stability check, immediately before its config write. The updater
        // throw aborts persistence when installation fails, as before.
        if (candidate.enabled === true) {
          try {
            deps.installCodexNotifierHook?.();
          } catch {
            throw new SettingsWriteFailure('codexNotifier_hook_install_failed');
          }
        }
        return replaceKnownBlock(current, ['enabled', 'targetBotAppId', 'notifyWhen'], candidate);
      });
    }, 'codexNotifier_config_changed');
    if (!result.ok) return result;
    touched = true;
  }

  if (hostOverloadAlertChange) {
    const change = hostOverloadAlertChange;
    const result = await persistValidatedBlock(change, expected => {
      deps.updateGlobalConfigBlock('hostOverloadAlert', current => {
        const candidate = normalizeGlobalConfig({ hostOverloadAlert: change.apply(current) }).hostOverloadAlert ?? {};
        if (canonicalJson(candidate) !== canonicalJson(expected)) throw new ConfigCandidateChanged(candidate);
        return replaceKnownBlock(
          current,
          ['enabled', 'targetBotAppId', 'enterLoadRatio', 'enterMemUsedFrac'],
          candidate,
        );
      });
    }, 'hostOverloadAlert_config_changed');
    if (!result.ok) return result;
    touched = true;
  }

  if (personalSubstituteChange) {
    const change = personalSubstituteChange;
    const result = await persistValidatedBlock(change, expected => {
      deps.updateGlobalConfigBlock('personalSubstitute', current => {
        let candidate: PersonalSubstituteGlobalConfig;
        try {
          candidate = normalizePersonalSubstituteConfig(change.apply(current), { strict: true })!;
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'invalid_personalSubstitute';
          throw new SettingsWriteFailure(reason as ApplySettingsWriteError);
        }
        if (canonicalJson(candidate) !== canonicalJson(expected)) throw new ConfigCandidateChanged(candidate);
        return replaceKnownBlock(current, PERSONAL_SUBSTITUTE_CONFIG_KEYS, candidate);
      });
    }, 'personalSubstitute_config_changed');
    if (!result.ok) return result;
    touched = true;
  }

  if (scheduleBotGrantPatch) {
    deps.writeScheduleBotGrantConfig(scheduleBotGrantPatch);
    touched = true;
  }

  // Commit the dashboard patch only once all other sections have validated.
  if (Object.keys(patch).length > 0) {
    deps.mergeDashboardConfig(patch);
    touched = true;
  }

  if (patch.crossPrincipalInterruption === false
    && deps.disableCrossPrincipalInterruptionOnAllDaemons) {
    await deps.disableCrossPrincipalInterruptionOnAllDaemons();
  }

  if (!touched) return { ok: false, error: 'empty_patch' };
  return { ok: true, settings: deps.resolveDashboardSettings() };
}

/** `http://[user:pass@]host[:port]` with no path / query — what
 *  release-download's CONNECT tunnel accepts. It always dials the proxy over
 *  plain HTTP (then TLS to GitHub inside the tunnel), so an `https://` proxy
 *  URL would only fail later with an opaque socket error; reject it here.
 *  Returns the trimmed value without a trailing slash, or null. */
export function normalizeHttpProxy(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  let url: URL;
  try { url = new URL(trimmed); } catch { return null; }
  if (url.protocol !== 'http:') return null;
  if (!url.hostname || url.pathname !== '/' || url.search || url.hash) return null;
  return trimmed;
}
