import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import { DropdownMenu, FieldTitle, LoadingState, ToggleRow as BaseToggleRow, dropdownLabel } from './dashboard-components.js';
import { VcConsumerProfilesGate } from './vc-consumer-profiles-section.js';
import { useStoreSelector, useT } from './react-hooks.js';
import { DEFAULT_SESSION_TITLE_MODE, isSessionTitleMode, SESSION_TITLE_MODES, type SessionTitleMode } from '../../core/session-title-mode.js';
import { isValidEnterLoadRatio, isValidEnterMemUsedFrac } from '../../core/host-overload-alert.js';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { clearHashQueryParam, hashQueryParam } from './dashboard-routes.js';
import { store } from './store.js';
import {
  updateResponseNeedsRestart,
  pollUpdateStatus,
  classifyOtherUpdate,
  observedInstallCompleted,
  binaryProgressText,
  confirmLocalForceUpdate,
  localForceUpdateError,
  fetchBotmuxUpdate,
  updateActionErrorCode,
} from './update-action.js';
import { dashboardVersionStatus } from './version-status.js';
import { ui } from './ui.js';
import { acceptDashboardSettingsRead, acceptDashboardSettingsSnapshot, beginDashboardSettingsRead } from './settings-snapshot.js';
import { SessionEnvEditor, type SessionEnvScope } from './session-env-editor.js';
import { ApiTokensSection } from './api-tokens-section.js';
import { ScheduleBotGrantsEditor, type ScheduleBotGrantBotOption } from './schedule-bot-grants-editor.js';
import type { ScheduleBotGrant } from '../../global-config.js';
import type { OAuthRedirectBaseSource } from '../../utils/oauth-redirect.js';
import { platformMachineBaseUrlForBinding } from '../../platform/machine-url.js';
import { FeishuLoginModal } from './feishu-login-modal.js';
import { callRepairRedirects } from './open-platform-redirect-repair-ui.js';
import { SETTINGS_SECTIONS, type SettingsSection } from './settings-sections.js';
import {
  PersonalSubstituteSettingsEditor,
  parsePersonalSubstituteSettings,
  type PersonalSubstituteSettingsValue,
} from './personal-substitute-settings.js';
import { PromptCacheEditor } from './prompt-cache-editor.js';
import { readPromptCacheConfig, resolvePromptCachePolicy, type PromptCacheConfig } from '../../services/prompt-cache-policy.js';
import { ProviderRecoveryEditor } from './provider-recovery-editor.js';
import { ExecutionConcurrencyEditor } from './execution-concurrency-editor.js';
import { readProviderRecoveryConfig, type ProviderRecoveryConfig } from '../../services/provider-recovery-policy.js';
import {
  normalizeCompiledWikiConfig,
  WIKI_L1_HARD_MAX_BYTES,
  WIKI_L1_HARD_MAX_LINES,
  type CompiledWikiConfig,
} from '../../core/wiki/types.js';
import { confirm } from './confirm-modal.js';
import { toast } from './toast.js';
import { TASK_ROUTING_LIMITS, type TaskRoutingMatcherMode } from '../../core/task-routing/model.js';
import { dispatchTaskRoutingChanged } from './task-routing-model.js';
import { normalizeOpenApiBaseUrl } from '../../im/lark/open-api-base-url.js';
import { larkHosts } from '../../im/lark/lark-hosts.js';
import {
  AUTO_CLEANUP_HOUR_OPTIONS as IDLE_CLEANUP_HOUR_OPTIONS,
  idleCleanupHoursLabel,
  type IdleCleanupHours,
} from '../session-cleanup.js';

const GLOBAL_SESSION_ENV_SCOPE: SessionEnvScope = { kind: 'global' };
// The server owns a 60s single-flight deadline. A browser timeout must not turn
// a queued latest-address repair into one immediate 409 followed by silence.
const REDIRECT_REPAIR_IN_FLIGHT_RETRY_DELAY_MS = 2_000;
const REDIRECT_REPAIR_IN_FLIGHT_MAX_RETRIES = 40;

interface MaintenanceTaskCfg { enabled?: boolean; time?: string }
interface MaintenanceCfg { autoUpdate?: MaintenanceTaskCfg; autoRestart?: MaintenanceTaskCfg; notifyOnNewVersion?: boolean; builtinCodexUpdateSource?: 'internal' | 'none' }

export interface SettingsPlatformOption {
  platformUrl: string;
  machineId: string;
  running: boolean;
  primary: boolean;
  machineBaseUrl: string;
}

/** Safe projection returned at the authenticated GET /api/settings top level.
 * Older daemons omit it; malformed entries simply do not become selectable. */
export function parseSettingsPlatforms(raw: unknown): SettingsPlatformOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const platforms: SettingsPlatformOption[] = [];
  for (const value of raw) {
    if (!value || typeof value !== 'object') continue;
    const item = value as Record<string, unknown>;
    if (typeof item.platformUrl !== 'string' || typeof item.machineId !== 'string') continue;
    const machineBaseUrl = platformMachineBaseUrlForBinding({ platformUrl: item.platformUrl, machineId: item.machineId });
    if (!machineBaseUrl || seen.has(machineBaseUrl)) continue;
    seen.add(machineBaseUrl);
    platforms.push({
      platformUrl: item.platformUrl,
      machineId: item.machineId,
      running: item.running === true,
      primary: item.primary === true,
      machineBaseUrl,
    });
  }
  return platforms;
}

interface DashboardSettings {
  groupNamePrefix: string;
  groupOwnerNotice: boolean;
  /** Machine-wide default for the #4583 bot-to-bot serial queue (default ON). */
  botToBotSerialInput: boolean;
  /** Machine-wide bot↔Bot loop breaker (default ON, 100/30min, sender-isolated). */
  botLoopBreaker: { enabled: boolean; limit: number };
  worktreeRoot: string;
  sessionTmpRoot: string;
  sessionTmpIdleMaxDays: number;
  larkOpenApiBaseUrls: { feishu: string; lark: string };
  publicReadOnly: boolean;
  /** Default-OFF: local TCP peers (loopback / host NIC addresses) auto-owner. */
  trustLocalPeer: boolean;
  openTerminalInFeishu: boolean;
  sidebarLinkDomains?: string[];
  taskProgressInCard?: boolean;
  taskProgressMinSteps?: number;
  enableLocalCliOpen: boolean;
  localCliOpenMode: 'attach' | 'resume';
  sessionTitleMode: SessionTitleMode;
  chatBotDiscovery: boolean;
  codexRpcInput: boolean;
  autoUpgradeCodexSessions: boolean;
  terminalEffortWriteback: boolean;
  reapOrphanTmuxServers: boolean;
  tmuxOrphanSessionSweep: boolean;
  tmuxOrphanSessionBareWrapperKill: boolean;
  bypassCodexHookTrust: boolean;
  hideCodexRateLimitModelNudge: boolean;
  cardBrandLabel: boolean;
  stuckCardInitiatorKeys: boolean;
  modelQueueNotify: boolean;
  codexNotifier: {
    enabled: boolean;
    targetBotAppId: string | null;
    notifyWhen: 'locked_only' | 'always';
    platformSupported: boolean;
    hookInstalled: boolean;
    botOptions: Array<{
      larkAppId: string;
      botName: string | null;
      cliId: string;
      recipientConfigured: boolean;
      recipientVerified: boolean;
      recipientHint: string | null;
    }>;
    targetDaemonOnline: boolean;
    pendingCount: number;
    workerOnline: boolean;
    lastError: { at: string; message: string; retryAt: string } | null;
  };
  hostOverloadAlert: {
    enabled: boolean;
    targetBotAppId: string | null;
    enterLoadRatio: number;
    enterMemUsedFrac: number;
    botOptions: Array<{
      larkAppId: string;
      botName: string | null;
      cliId: string;
      apiOnly: boolean;
      recipientConfigured: boolean;
      recipientVerified: boolean;
      recipientHint: string | null;
    }>;
    targetDaemonOnline: boolean;
  };
  personalSubstitute: PersonalSubstituteSettingsValue;
  noVisibleOutputHint: boolean;
  crossPrincipalInterruption: boolean;
  recallSessionAction: boolean;
  /** scheduleDelegation switches / botGrants. */
  scheduleBotGrants: {
    createEnabled: boolean;
    selfManageEnabled: boolean;
    childOneShotEnabled: boolean;
    grants: ScheduleBotGrant[];
    ignoredCount: number;
    botOptions: ScheduleBotGrantBotOption[];
  };
  vcMeetingAgent: {
    enabled: boolean;
    larkCliVersion?: string | null;
    larkCliMeetsRequirement?: boolean;
    larkCliProbePending?: boolean;
    larkCliMinVersion?: string;
  };
  repoPickerMode: 'all' | 'repos';
  maintenance: MaintenanceCfg;
  localDevInstall: boolean;
  autoUpdateSupported: boolean;
  whiteboard: { enabled: boolean };
  workflow: { enabled: boolean; nodeExecutor: 'ephemeral' | 'bot'; handoffIdentity: boolean };
  sessionCleanup: { archiveCodex?: boolean; enabled: boolean; olderThanHours: IdleCleanupHours; intervalMinutes: number };
  executionConcurrency: import('../../core/execution-capacity-policy.js').ExecutionConcurrencyConfig | null;
  promptCache: PromptCacheConfig | null;
  providerRecovery: ProviderRecoveryConfig | null;
  compiledWiki: CompiledWikiConfig | null;
  multiTopic: { enabled: boolean; taskTreeCard: boolean };
  taskRouting: import('../../core/task-routing/model.js').TaskRoutingGlobalConfig & {
    enabled: boolean;
    botOptions?: Array<{
      larkAppId: string;
      botName: string | null;
      cliId: string;
      online: boolean;
      oneShotAllowed: boolean;
    }>;
  };
  remoteAccess: boolean;
  /** 持久化的手填 OAuth 回跳基址；'' = 未手填。 */
  oauthRedirectBase: string;
  /** 实际生效的 OAuth 回跳基址；null = 本机回环。 */
  effectiveOAuthRedirectBase: string | null;
  oauthRedirectBaseSource: OAuthRedirectBaseSource;
  /** GitHub Release 下载代理（二进制自更新）；'' = 未配置（读 HTTPS_PROXY / HTTP_PROXY）。 */
  httpProxy: string;
  scheduleTimeZone: string;
  hostTimeZone: string;
  effectiveScheduleTimeZone: string;
}

const COMMON_TIMEZONES = [
  'Asia/Shanghai', 'Asia/Hong_Kong', 'Asia/Tokyo', 'Asia/Singapore', 'Asia/Kolkata',
  'UTC', 'Europe/London', 'Europe/Paris', 'Europe/Moscow',
  'America/Los_Angeles', 'America/New_York', 'America/Sao_Paulo', 'Australia/Sydney',
];

type InstallKind = 'npm-global' | 'pnpm-global' | 'yarn-global' | 'bun-global' | 'source-checkout' | 'unknown';
interface InstallEntry { binPath: string; root: string; kind: InstallKind }
interface NodeCheck { version: string; major: number; required: number; ok: boolean }
interface CliRuntimeUpdateStatus {
  cliId: 'codex' | 'claude-code' | 'antigravity' | 'cursor';
  runtimeId?: string;
  displayName?: string;
  binPath: string;
  provider: 'internal' | 'auto' | 'self' | 'npm' | 'vendor';
  managed: boolean;
  current: string | null;
  latest: string | null;
  updateAvailable: boolean;
  updateCommand: string | null;
  installTarget?: string;
  lastCheckedAt: number;
}
interface UpdateStatus {
  current: string;
  latest: string | null;
  latestSource?: 'configured' | 'public' | 'configured-fallback' | null;
  behind: boolean;
  cliBehind: boolean;
  cliUpdates: CliRuntimeUpdateStatus[];
  localDevInstall: boolean;
  /** Local-dev checkout is a git worktree → self-update via git pull + build. */
  localDevUpdatable?: boolean;
  updateSupported: boolean;
  releaseInstallRequired?: boolean;
  sourceReleaseAvailable?: boolean;
  sourceReleasePending?: boolean;
  sourceReleaseBackup?: string;
  // 'binary' = 编译版独立二进制（install.sh 形态），不归任何包管理器所有，
  // 自己下载 release 资产替换自身。
  updateManager: 'npm' | 'pnpm' | 'yarn' | 'bun' | 'binary' | 'unknown';
  updateCommand: string | null;
  node: NodeCheck;
  installs: { entries: InstallEntry[]; multiple: boolean };
  runningDaemons?: Array<{ larkAppId: string; version?: string }>;
  runningDaemonRestartHint?: string;
}
interface ReleaseNote { version: string; name: string; body: string; url: string; publishedAt: string | null }

type StatusMessage = { text: string; cls?: string } | null;

interface AutostartState {
  supported: boolean;
  enabled: boolean;
}

function parseAutostartState(value: unknown): AutostartState | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const state = value as Record<string, unknown>;
  return typeof state.supported === 'boolean' && typeof state.enabled === 'boolean'
    ? { supported: state.supported, enabled: state.enabled }
    : null;
}

export function parseSettings(s: any): DashboardSettings {
  return {
    groupNamePrefix: typeof s?.groupNamePrefix === 'string' ? s.groupNamePrefix : '',
    // default ON — only an explicit persisted false disables (server snapshot)
    groupOwnerNotice: s?.groupOwnerNotice !== false,
    // default ON — only an explicit persisted false disables (server snapshot)
    botToBotSerialInput: s?.botToBotSerialInput !== false,
    botLoopBreaker: {
      enabled: s?.botLoopBreaker?.enabled !== false,
      limit: typeof s?.botLoopBreaker?.limit === 'number'
        && Number.isSafeInteger(s.botLoopBreaker.limit)
        && s.botLoopBreaker.limit >= 1 && s.botLoopBreaker.limit <= 10000
        ? s.botLoopBreaker.limit
        : 100,
    },
    worktreeRoot: typeof s?.worktreeRoot === 'string' ? s.worktreeRoot : '',
    sessionTmpRoot: typeof s?.sessionTmpRoot === 'string' ? s.sessionTmpRoot : '',
    sessionTmpIdleMaxDays: Number.isSafeInteger(s?.sessionTmpIdleMaxDays) && s.sessionTmpIdleMaxDays >= 0
      ? s.sessionTmpIdleMaxDays
      : 0,
    larkOpenApiBaseUrls: {
      feishu: typeof s?.larkOpenApiBaseUrls?.feishu === 'string' ? s.larkOpenApiBaseUrls.feishu : '',
      lark: typeof s?.larkOpenApiBaseUrls?.lark === 'string' ? s.larkOpenApiBaseUrls.lark : '',
    },
    publicReadOnly: s?.publicReadOnly === true,
    trustLocalPeer: s?.trustLocalPeer === true,
    openTerminalInFeishu: s?.openTerminalInFeishu === true,
    sidebarLinkDomains: Array.isArray(s?.sidebarLinkDomains)
      ? s.sidebarLinkDomains.filter((d: unknown): d is string => typeof d === 'string')
      : [],
    taskProgressInCard: s?.taskProgressInCard === true,
    taskProgressMinSteps: typeof s?.taskProgressMinSteps === 'number'
      && Number.isFinite(s.taskProgressMinSteps)
      && s.taskProgressMinSteps >= 2 && s.taskProgressMinSteps <= 10
      ? Math.round(s.taskProgressMinSteps)
      : 3,
    enableLocalCliOpen: s?.enableLocalCliOpen === true,
    localCliOpenMode: s?.localCliOpenMode === 'resume' ? 'resume' : 'attach',
    sessionTitleMode: isSessionTitleMode(s?.sessionTitleMode) ? s.sessionTitleMode : DEFAULT_SESSION_TITLE_MODE,
    chatBotDiscovery: s?.chatBotDiscovery !== false,
    codexRpcInput: s?.codexRpcInput === true,
    autoUpgradeCodexSessions: s?.autoUpgradeCodexSessions === true,
    terminalEffortWriteback: s?.terminalEffortWriteback === true,
    reapOrphanTmuxServers: s?.reapOrphanTmuxServers === true,
    tmuxOrphanSessionSweep: s?.tmuxOrphanSessionSweep !== false,
    tmuxOrphanSessionBareWrapperKill: s?.tmuxOrphanSessionBareWrapperKill === true,
    // default ON — only an explicit persisted false disables (matches server snapshot)
    bypassCodexHookTrust: s?.bypassCodexHookTrust !== false,
    hideCodexRateLimitModelNudge: s?.hideCodexRateLimitModelNudge !== false,
    // default ON — only an explicit persisted false disables (server snapshot)
    cardBrandLabel: s?.cardBrandLabel !== false,
    // default ON — only an explicit persisted false disables (server snapshot)
    stuckCardInitiatorKeys: s?.stuckCardInitiatorKeys !== false,
    modelQueueNotify: s?.modelQueueNotify === true,
    codexNotifier: {
      enabled: s?.codexNotifier?.enabled === true,
      targetBotAppId: typeof s?.codexNotifier?.targetBotAppId === 'string'
        ? s.codexNotifier.targetBotAppId
        : null,
      notifyWhen: s?.codexNotifier?.notifyWhen === 'always' ? 'always' : 'locked_only',
      platformSupported: s?.codexNotifier?.platformSupported === true,
      hookInstalled: s?.codexNotifier?.hookInstalled === true,
      botOptions: Array.isArray(s?.codexNotifier?.botOptions) ? s.codexNotifier.botOptions : [],
      targetDaemonOnline: s?.codexNotifier?.targetDaemonOnline === true,
      pendingCount: Number.isSafeInteger(s?.codexNotifier?.pendingCount)
        ? Math.max(0, s.codexNotifier.pendingCount)
        : 0,
      workerOnline: s?.codexNotifier?.workerOnline === true,
      lastError: s?.codexNotifier?.lastError
        && typeof s.codexNotifier.lastError.message === 'string'
        ? s.codexNotifier.lastError
        : null,
    },
    hostOverloadAlert: {
      enabled: s?.hostOverloadAlert?.enabled === true,
      targetBotAppId: typeof s?.hostOverloadAlert?.targetBotAppId === 'string'
        ? s.hostOverloadAlert.targetBotAppId
        : null,
      enterLoadRatio: typeof s?.hostOverloadAlert?.enterLoadRatio === 'number'
        ? s.hostOverloadAlert.enterLoadRatio
        : 1.5,
      enterMemUsedFrac: typeof s?.hostOverloadAlert?.enterMemUsedFrac === 'number'
        ? s.hostOverloadAlert.enterMemUsedFrac
        : 0.92,
      botOptions: Array.isArray(s?.hostOverloadAlert?.botOptions) ? s.hostOverloadAlert.botOptions : [],
      targetDaemonOnline: s?.hostOverloadAlert?.targetDaemonOnline === true,
    },
    personalSubstitute: parsePersonalSubstituteSettings(s?.personalSubstitute),
    noVisibleOutputHint: s?.noVisibleOutputHint === true,
    crossPrincipalInterruption: s?.crossPrincipalInterruption === true,
    recallSessionAction: s?.recallSessionAction === true,
    scheduleBotGrants: {
      createEnabled: s?.scheduleBotGrants?.createEnabled === true,
      selfManageEnabled: s?.scheduleBotGrants?.selfManageEnabled === true,
      childOneShotEnabled: s?.scheduleBotGrants?.childOneShotEnabled === true,
      grants: Array.isArray(s?.scheduleBotGrants?.grants) ? s.scheduleBotGrants.grants : [],
      ignoredCount: Number.isSafeInteger(s?.scheduleBotGrants?.ignoredCount)
        ? Math.max(0, s.scheduleBotGrants.ignoredCount)
        : 0,
      botOptions: Array.isArray(s?.scheduleBotGrants?.botOptions) ? s.scheduleBotGrants.botOptions : [],
    },
    vcMeetingAgent: {
      enabled: s?.vcMeetingAgent?.enabled !== false,
      larkCliVersion: s?.vcMeetingAgent?.larkCliVersion === undefined ? undefined : (s.vcMeetingAgent.larkCliVersion ?? null),
      larkCliMeetsRequirement: s?.vcMeetingAgent?.larkCliMeetsRequirement === true,
      larkCliProbePending: s?.vcMeetingAgent?.larkCliProbePending === true,
      larkCliMinVersion: typeof s?.vcMeetingAgent?.larkCliMinVersion === 'string' ? s.vcMeetingAgent.larkCliMinVersion : undefined,
    },
    repoPickerMode: s?.repoPickerMode === 'repos' ? 'repos' : 'all',
    maintenance: (s?.maintenance && typeof s.maintenance === 'object') ? s.maintenance : {},
    localDevInstall: s?.localDevInstall === true,
    autoUpdateSupported: s?.autoUpdateSupported !== false,
    whiteboard: { enabled: s?.whiteboard?.enabled === true },
    workflow: {
      enabled: s?.workflow?.enabled === true,
      nodeExecutor: s?.workflow?.nodeExecutor === 'bot' ? 'bot' : 'ephemeral',
      handoffIdentity: s?.workflow?.handoffIdentity === true,
    },
    sessionCleanup: {
      archiveCodex: s?.sessionCleanup?.archiveCodex === true,
      enabled: s?.sessionCleanup?.enabled === true,
      olderThanHours: (IDLE_CLEANUP_HOUR_OPTIONS as readonly unknown[]).includes(s?.sessionCleanup?.olderThanHours)
        ? s.sessionCleanup.olderThanHours as IdleCleanupHours
        : 168,
      intervalMinutes: typeof s?.sessionCleanup?.intervalMinutes === 'number' && s.sessionCleanup.intervalMinutes >= 5
        ? Math.floor(s.sessionCleanup.intervalMinutes)
        : 60,
    },
    executionConcurrency: s?.executionConcurrency && typeof s.executionConcurrency === 'object'
      ? s.executionConcurrency as import('../../core/execution-capacity-policy.js').ExecutionConcurrencyConfig : null,
    promptCache: readPromptCacheConfig(s?.promptCache) ?? null,
    providerRecovery: readProviderRecoveryConfig(s?.providerRecovery) ?? null,
    compiledWiki: normalizeCompiledWikiConfig(s?.compiledWiki) ?? null,
    multiTopic: { enabled: s?.multiTopic?.enabled === true, taskTreeCard: s?.multiTopic?.taskTreeCard === true },
    taskRouting: {
      ...s?.taskRouting,
      enabled: s?.taskRouting?.enabled === true,
      botOptions: Array.isArray(s?.taskRouting?.botOptions) ? s.taskRouting.botOptions : [],
    },
    remoteAccess: s?.remoteAccess === true,
    oauthRedirectBase: typeof s?.oauthRedirectBase === 'string' ? s.oauthRedirectBase : '',
    effectiveOAuthRedirectBase: typeof s?.effectiveOAuthRedirectBase === 'string' && s.effectiveOAuthRedirectBase
      ? s.effectiveOAuthRedirectBase
      : null,
    oauthRedirectBaseSource: s?.oauthRedirectBaseSource === 'manual'
      || s?.oauthRedirectBaseSource === 'platform_auto'
      || s?.oauthRedirectBaseSource === 'loopback'
      ? s.oauthRedirectBaseSource
      : (typeof s?.oauthRedirectBase === 'string' && s.oauthRedirectBase.trim() ? 'manual' : 'loopback'),
    httpProxy: typeof s?.httpProxy === 'string' ? s.httpProxy : '',
    scheduleTimeZone: typeof s?.scheduleTimeZone === 'string' ? s.scheduleTimeZone : '',
    hostTimeZone: typeof s?.hostTimeZone === 'string' && s.hostTimeZone ? s.hostTimeZone : 'UTC',
    effectiveScheduleTimeZone:
      typeof s?.effectiveScheduleTimeZone === 'string' && s.effectiveScheduleTimeZone
        ? s.effectiveScheduleTimeZone
        : (typeof s?.scheduleTimeZone === 'string' && s.scheduleTimeZone
            ? s.scheduleTimeZone
            : (typeof s?.hostTimeZone === 'string' && s.hostTimeZone ? s.hostTimeZone : 'UTC')),
  };
}

function taskUi(m: MaintenanceCfg, key: 'autoUpdate' | 'autoRestart'): { enabled: boolean; time: string } {
  const task = m?.[key] ?? {};
  return { enabled: task.enabled === true, time: typeof task.time === 'string' ? task.time : '04:00' };
}

function installKindLabel(kind: string, tr: ReturnType<typeof useT>): string {
  if (kind === 'npm-global') return tr('update.kindNpm');
  if (kind === 'pnpm-global') return tr('update.kindPnpm');
  if (kind === 'yarn-global') return tr('update.kindYarn');
  if (kind === 'bun-global') return tr('update.kindBun');
  if (kind === 'source-checkout') return tr('update.kindSource');
  return tr('update.kindUnknown');
}

export function SettingsPage() {
  const tr = useT();
  const mountedRef = useRef(false);
  const timersRef = useRef<Set<number>>(new Set());
  const updatePollStopRef = useRef<(() => void) | null>(null);
  const [settings, setSettings] = useState<DashboardSettings | null>(null);
  const sharedTitleMode = useStoreSelector(snapshot => snapshot.sessionTitleMode);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [canWrite, setCanWrite] = useState(true);
  const [bound, setBound] = useState(false);
  const [platforms, setPlatforms] = useState<SettingsPlatformOption[]>([]);
  const [redirectRepairBusy, setRedirectRepairBusy] = useState(false);
  const [redirectRepairMsg, setRedirectRepairMsg] = useState<StatusMessage>(null);
  const [redirectRepairLoginOpen, setRedirectRepairLoginOpen] = useState(false);
  const redirectRepairInFlightRef = useRef(false);
  const redirectRepairQueuedRef = useRef(false);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [settingsMsg, setSettingsMsg] = useState<StatusMessage>(null);
  const [feishuLoginQr, setFeishuLoginQr] = useState<string | null>(null);
  const larkProbeStartedAtRef = useRef<number | undefined>(undefined);
  const larkProbeWasPendingRef = useRef(false);
  const larkProbeTrailingDueRef = useRef(false);
  const [settingsPollRetry, setSettingsPollRetry] = useState(0);

  const versionSnapshot = useSyncExternalStore(dashboardVersionStatus.subscribe, dashboardVersionStatus.getSnapshot);
  const upStatus = versionSnapshot.status as UpdateStatus | null;
  const upStatusError = versionSnapshot.error ? tr(versionSnapshot.error) : null;
  const [upChangelog, setUpChangelog] = useState<ReleaseNote[] | null>(null);
  const [upChangelogOpen, setUpChangelogOpen] = useState(false);
  const [upChangelogOk, setUpChangelogOk] = useState(true);
  const [upChangelogRateLimited, setUpChangelogRateLimited] = useState(false);
  const [upReleasesUrl, setUpReleasesUrl] = useState('');
  const [upBusy, setUpBusy] = useState(false);
  const [upMsg, setUpMsg] = useState<StatusMessage>(null);

  const [autostartState, setAutostartState] = useState<AutostartState | null>(null);
  const [autostartLoading, setAutostartLoading] = useState(false);
  const [autostartError, setAutostartError] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [autostartMsg, setAutostartMsg] = useState<StatusMessage>(null);

  // `#/settings?section=<区块 id>&field=<字段标题 i18n key>`（⌘K 全局搜索）：区块要等
  // /api/settings 回来才渲染，所以在 settings 首次就绪后滚过去并闪烁定位，然后清掉参数。
  const focusTargetRef = useRef<{ section: string; field: string | null } | null>(null);
  if (focusTargetRef.current === null && !settings) {
    const section = hashQueryParam('section');
    if (section) focusTargetRef.current = { section, field: hashQueryParam('field') };
  }
  useEffect(() => {
    const target = focusTargetRef.current;
    if (!settings || !target) return;
    focusTargetRef.current = null;
    clearHashQueryParam('section');
    clearHashQueryParam('field');
    window.requestAnimationFrame(() => focusSettingsTarget(target.section, target.field ? tr(target.field) : null));
  }, [settings, tr]);

  const clearTimers = useCallback(() => {
    for (const id of timersRef.current) window.clearTimeout(id);
    timersRef.current.clear();
  }, []);

  const setTimer = useCallback((fn: () => void, ms: number): number => {
    const id = window.setTimeout(() => {
      timersRef.current.delete(id);
      fn();
    }, ms);
    timersRef.current.add(id);
    return id;
  }, []);

  const fetchStatus = useCallback(async () => {
    await dashboardVersionStatus.refresh();
  }, []);

  const fetchAutostart = useCallback(async () => {
    setAutostartLoading(true);
    try {
      const response = await fetch('/api/autostart', { cache: 'no-store' });
      const body = await response.json().catch(() => ({}));
      const state = response.ok ? parseAutostartState(body.state) : null;
      if (!state) throw new Error('invalid_state');
      if (!mountedRef.current) return;
      setAutostartState(state);
      setAutostartError(false);
    } catch {
      if (!mountedRef.current) return;
      setAutostartError(true);
    } finally {
      if (mountedRef.current) setAutostartLoading(false);
    }
  }, []);

  const runRedirectRepair = useCallback(async (): Promise<void> => {
    if (redirectRepairInFlightRef.current) {
      // If the user saves another address during a slow batch, run once more with
      // the newest server-side config instead of silently losing that trigger.
      redirectRepairQueuedRef.current = true;
      return;
    }
    redirectRepairInFlightRef.current = true;
    setRedirectRepairBusy(true);
    let inFlightRetries = 0;
    try {
      let repeat = true;
      while (repeat && mountedRef.current) {
        redirectRepairQueuedRef.current = false;
        setRedirectRepairMsg({ text: tr('settings.oauthRedirectRepairRunning') });
        const outcome = await callRepairRedirects();
        if (!mountedRef.current) return;
        if (outcome.kind === 'login_required') {
          redirectRepairQueuedRef.current = false;
          setRedirectRepairMsg({ text: tr('settings.oauthRedirectRepairNeedLogin'), cls: 'hint-warn-inline' });
          setRedirectRepairLoginOpen(true);
          repeat = false;
          continue;
        }
        if (outcome.kind === 'error' && outcome.code === 'repair_in_flight'
          && inFlightRetries < REDIRECT_REPAIR_IN_FLIGHT_MAX_RETRIES) {
          inFlightRetries += 1;
          setRedirectRepairMsg({ text: tr('settings.oauthRedirectRepairWaiting') });
          await new Promise<void>(resolve => window.setTimeout(resolve, REDIRECT_REPAIR_IN_FLIGHT_RETRY_DELAY_MS));
          // Keep the current intent alive even when this was the request queued
          // by a newer save. The next attempt reads the latest persisted config.
          repeat = mountedRef.current;
          continue;
        }
        inFlightRetries = 0;
        if (outcome.kind === 'error') {
          setRedirectRepairMsg({
            text: tr('settings.oauthRedirectRepairFailed', { reason: outcome.message }),
            cls: 'hint-warn-inline',
          });
        } else if (outcome.items.length === 0) {
          // 服务端成功但没有任何可修复目标（bots.json 可读但无符合条件的飞书 Bot）。
          // 这不是「已补齐」：一个 Bot 都没检查，用中性提示而不是绿色成功。
          setRedirectRepairMsg({ text: tr('settings.oauthRedirectRepairNoTargets'), cls: 'hint-muted' });
        } else {
          const incomplete = outcome.items.filter(item => item.status !== 'fixed' && item.status !== 'unchanged').length;
          setRedirectRepairMsg(incomplete > 0
            ? { text: tr('settings.oauthRedirectRepairPartial', { count: incomplete }), cls: 'hint-warn-inline' }
            : { text: tr('settings.oauthRedirectRepairSuccess'), cls: 'hint-ok' });
        }
        repeat = redirectRepairQueuedRef.current;
      }
    } finally {
      redirectRepairInFlightRef.current = false;
      if (mountedRef.current) setRedirectRepairBusy(false);
    }
  }, [tr]);

  const closeRedirectRepairLogin = useCallback(() => setRedirectRepairLoginOpen(false), []);
  const resumeRedirectRepairAfterLogin = useCallback(() => {
    setRedirectRepairLoginOpen(false);
    void runRedirectRepair();
  }, [runRedirectRepair]);

  const loadSettings = useCallback(async (background = false, trailing = false) => {
    const revision = store.sessionTitleModeRevision;
    const scheduleBackgroundRetry = () => {
      if (trailing) larkProbeTrailingDueRef.current = true;
      setSettingsPollRetry(value => value + 1);
    };
    // If a PUT or another read supersedes this one, retry once with a fresh
    // generation rather than committing the older document to the page.
    for (let attempt = 0; attempt < 2; attempt++) {
      const generation = beginDashboardSettingsRead();
      try {
        const r = await fetch('/api/settings');
        const body = await r.json().catch(() => ({}));
        if (!mountedRef.current) return;
        if (!r.ok) {
          if (background) {
            scheduleBackgroundRetry();
          } else {
            setSettings(null);
            setLoadError(body?.error ?? `HTTP ${r.status}`);
            setSettingsLoaded(true);
          }
          return;
        }
        if (!acceptDashboardSettingsRead(body.settings, generation)) continue;
        setSettings(parseSettings(body.settings));
        setPlatforms(parseSettingsPlatforms(body.platforms));
        store.acceptTitleMode(body.settings?.sessionTitleMode, revision);
        setCanWrite(body.authed === true);
        setBound(body.bound === true);
        setLoadError(null);
        setSettingsLoaded(true);
        return;
      } catch (e) {
        if (!mountedRef.current) return;
        if (background) {
          // A network rejection must restore the trailing flag too, otherwise a
          // failed final read stops the trailing lifecycle unlike an HTTP error.
          scheduleBackgroundRetry();
        } else {
          setSettings(null);
          setLoadError(e instanceof Error ? e.message : String(e));
          setSettingsLoaded(true);
        }
        return;
      }
    }
    if (background) scheduleBackgroundRetry();
    else {
      setLoadError('settings_read_superseded');
      setSettingsLoaded(true);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadSettings();
    return () => {
      mountedRef.current = false;
      clearTimers();
      updatePollStopRef.current?.();
      updatePollStopRef.current = null;
    };
  }, [clearTimers, loadSettings]);

  // Refresh only this editor. Ignore a GET superseded by another read or a save.
  useEffect(() => {
    if (!settings || savingKey || typeof document === 'undefined') return;
    let pending: AbortController | undefined;
    const refresh = async () => {
      if (document.hidden) return;
      pending?.abort();
      const request = pending = new AbortController();
      try {
        const response = await fetch('/api/settings', { signal: request.signal, cache: 'no-store' });
        if (!response.ok) return;
        const raw = (await response.json()).settings?.personalSubstitute;
        if (!raw?.revision || request.signal.aborted) return;
        const fresh = parsePersonalSubstituteSettings(raw);
        setSettings(current => current === settings && fresh.revision !== current.personalSubstitute.revision
          ? { ...current, personalSubstitute: fresh } : current);
      } catch { /* offline or superseded: the next focus retries */ }
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      pending?.abort();
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [settings, savingKey]);

  // A cold settings response deliberately does not wait for lark-cli. Keep
  // following pending state through the full delay + chained-probe budget, then
  // back off without stopping. A final read after pending=false closes the race
  // between the last snapshot and a just-completing background probe.
  useEffect(() => {
    if (settings?.vcMeetingAgent.larkCliProbePending === true) {
      larkProbeWasPendingRef.current = true;
      larkProbeTrailingDueRef.current = false;
      larkProbeStartedAtRef.current ??= Date.now();
      const elapsed = Date.now() - larkProbeStartedAtRef.current;
      const timer = window.setTimeout(() => { void loadSettings(true); }, elapsed >= 11_000 ? 1_000 : 250);
      return () => window.clearTimeout(timer);
    }
    larkProbeStartedAtRef.current = undefined;
    if (larkProbeWasPendingRef.current) {
      larkProbeWasPendingRef.current = false;
      larkProbeTrailingDueRef.current = true;
    }
    if (!larkProbeTrailingDueRef.current) return;
    const timer = window.setTimeout(() => {
      larkProbeTrailingDueRef.current = false;
      void loadSettings(true, true);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [settings, settingsPollRetry, loadSettings]);

  useEffect(() => {
    if (!settingsLoaded) return;
    setUpBusy(false);
    setUpMsg(null);
    setUpChangelogOpen(false);
    setAutostartMsg(null);
    if (canWrite) {
      void fetchStatus();
      void fetchAutostart();
    }
  }, [canWrite, fetchAutostart, fetchStatus, settingsLoaded]);

  async function setAutostartEnabled(enabled: boolean): Promise<void> {
    if (!autostartState || autostartBusy) return;
    const before = autostartState;
    setAutostartBusy(true);
    setAutostartState({ ...before, enabled });
    setAutostartMsg({ text: tr('settings.autostartSaving') });
    try {
      const response = await fetch('/api/autostart', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const body = await response.json().catch(() => ({}));
      const state = response.ok ? parseAutostartState(body.state) : null;
      if (!state) throw new Error('save_failed');
      if (!mountedRef.current) return;
      setAutostartState(state);
      setAutostartMsg({ text: tr('settings.autostartSaved'), cls: 'hint-ok' });
    } catch {
      if (!mountedRef.current) return;
      setAutostartState(before);
      setAutostartMsg({ text: tr('settings.autostartSaveFailed'), cls: 'hint-warn-inline' });
      void fetchAutostart();
    } finally {
      if (mountedRef.current) setAutostartBusy(false);
    }
  }

  async function saveSettings(
    key: string,
    payload: unknown,
    optimistic: (settings: DashboardSettings) => DashboardSettings,
  ): Promise<void> {
    if (!settings) return;
    const before = settings;
    const revision = store.sessionTitleModeRevision;
    if (key !== 'personalSubstitute') setSettings(optimistic(settings));
    setSavingKey(key);
    setSettingsMsg({ text: tr('settings.saving') });
    try {
      const r = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await r.json().catch(() => ({}));
      if (!mountedRef.current) return;
      if (!r.ok || body.ok === false) {
        if (typeof body?.feishuLoginQr === 'string' && body.feishuLoginQr) setFeishuLoginQr(body.feishuLoginQr);
        throw new Error(body?.error ?? `HTTP ${r.status}`);
      }
      setFeishuLoginQr(null);
      const saved = parseSettings(body.settings);
      acceptDashboardSettingsSnapshot(body.settings);
      if (key === 'sessionTitleMode') store.acceptTitleMode(body.settings?.sessionTitleMode, revision);
      setSettings(saved);
      ui.publicReadOnly = saved.publicReadOnly;
      store.setScheduleTimeZone(saved.effectiveScheduleTimeZone);
      if (key === 'taskRouting') {
        dispatchTaskRoutingChanged(saved.taskRouting.enabled);
      }
      setSettingsMsg({ text: tr('settings.saved'), cls: 'hint-ok' });
      // 成功轻反馈 1.5s 后淡出；错误不自动清
      setTimer(() => { if (mountedRef.current) setSettingsMsg(null); }, 1500);
      if (key === 'oauthRedirectBase' && saved.oauthRedirectBase.trim()) {
        // The setting is already committed. Repair is a separate best-effort
        // operation: QR/login/network outcomes never enter this save's catch path.
        void runRedirectRepair();
      }
    } catch (e) {
      if (!mountedRef.current) return;
      // The PUT may have committed before a proxy/browser timeout dropped its
      // response (some settings writes run best-effort local hooks). Re-read
      // the server before deciding whether to roll back the optimistic state.
      let reconciled = false;
      let confirmationSuperseded = false;
      try {
        const currentRevision = store.sessionTitleModeRevision;
        const confirmedGeneration = beginDashboardSettingsRead();
        const confirmedResponse = await fetch('/api/settings');
        const confirmedBody = await confirmedResponse.json().catch(() => ({}));
        if (mountedRef.current && confirmedResponse.ok && confirmedBody?.settings) {
          if (acceptDashboardSettingsRead(confirmedBody.settings, confirmedGeneration)) {
            const confirmed = parseSettings(confirmedBody.settings);
            setPlatforms(parseSettingsPlatforms(confirmedBody.platforms));
            store.acceptTitleMode(confirmedBody.settings.sessionTitleMode, currentRevision);
            setSettings(confirmed);
            ui.publicReadOnly = confirmed.publicReadOnly;
            store.setScheduleTimeZone(confirmed.effectiveScheduleTimeZone);
            if (key === 'taskRouting') {
              dispatchTaskRoutingChanged(confirmed.taskRouting.enabled);
            }
            reconciled = true;
          } else {
            confirmationSuperseded = true;
          }
        }
      } catch { /* still offline: fall back to the pre-save snapshot */ }
      if (!mountedRef.current) return;
      if (!reconciled) {
        // A newer read/write already owns the page. Never roll it back to the
        // pre-PUT snapshot; converge through one fresh read instead.
        if (confirmationSuperseded) void loadSettings(true);
        else setSettings(before);
      }
      const code = e instanceof Error ? e.message : String(e);
      // Known error codes have a sentence; anything else is shown as is.
      const known = tr(`settings.saveError.${code}`);
      const detail = known === `settings.saveError.${code}` ? code : known;
      setSettingsMsg({
        text: reconciled
          ? `${tr('settings.saveReconciled')}: ${detail}`
          : `${tr('settings.saveFailed')}: ${detail}`,
        cls: 'hint-warn-inline',
      });
    } finally {
      if (mountedRef.current) setSavingKey(null);
    }
  }

  async function loadChangelog(): Promise<void> {
    setUpChangelog(null);
    setUpChangelogOk(true);
    setUpChangelogRateLimited(false);
    try {
      const r = await fetch('/api/update/changelog');
      const body = await r.json().catch(() => ({}));
      if (!mountedRef.current) return;
      setUpReleasesUrl(typeof body?.releasesUrl === 'string' ? body.releasesUrl : '');
      if (!r.ok) {
        setUpChangelog([]);
        setUpChangelogOk(false);
      } else {
        setUpChangelog(Array.isArray(body.releases) ? body.releases : []);
        setUpChangelogOk(body.ok !== false);
        setUpChangelogRateLimited(body.rateLimited === true);
      }
    } catch {
      if (!mountedRef.current) return;
      setUpChangelog([]);
      setUpChangelogOk(false);
    }
  }

  function pollReconnect(): void {
    const start = Date.now();
    const tick = async (): Promise<void> => {
      if (!mountedRef.current) return;
      if (Date.now() - start > 90_000) {
        setUpBusy(false);
        setUpMsg({ text: tr('update.restartSlow'), cls: 'hint-warn-inline' });
        return;
      }
      try {
        const r = await fetch('/__health', { cache: 'no-store' });
        if (!mountedRef.current) return;
        if (r.ok) {
          location.reload();
          return;
        }
      } catch { /* still down; keep polling */ }
      if (mountedRef.current) setTimer(() => void tick(), 2000);
    };
    setTimer(() => void tick(), 3000);
  }

  async function doRestart(updatePayload: { oldVersion: string; newVersion: string } | null): Promise<void> {
    setUpBusy(true);
    setUpMsg({ text: tr('update.restarting') });
    try {
      const response = await fetch('/api/update/restart', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(updatePayload ? { update: updatePayload } : {}),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || body.ok === false) {
        // Local-dev drift/absence between run and restart: the built checkout is
        // gone or moved (e.g. a concurrent `use:here`). Surface an actionable
        // message and re-read status rather than a raw error code.
        if (body.error === 'update_target_unavailable' || body.error === 'update_target_drifted') {
          if (!mountedRef.current) return;
          setUpBusy(false);
          setUpMsg({ text: tr(`update.${body.error}`, { dir: String(body.dir ?? '') }), cls: 'hint-warn-inline' });
          void fetchStatus();
          return;
        }
        throw new Error(String(body.detail ?? body.error ?? `HTTP ${response.status}`));
      }
      if (!mountedRef.current) return;
    } catch (e) {
      if (!mountedRef.current) return;
      setUpBusy(false);
      setUpMsg({ text: updatePayload
        ? tr('update.installedRestartFailed', { version: `v${updatePayload.newVersion}`, detail: e instanceof Error ? e.message : String(e) })
        : tr('update.restartFailed', { detail: e instanceof Error ? e.message : String(e) }), cls: 'hint-warn-inline' });
      return;
    }
    pollReconnect();
  }

  async function doUpdate(forceLocal = false, installRelease = false): Promise<void> {
    const s = upStatus;
    if (!s) return;
    if (!installRelease && !s.node.ok) {
      toast(tr('update.nodeTooOldAlert', { version: s.node.version, required: s.node.required }), { kind: 'warning' });
      return;
    }
    const localDev = s.localDevInstall === true;
    if (installRelease) {
      if (!localDev || !s.sourceReleaseAvailable || !s.latest) return;
    } else if (localDev) {
      if (!s.localDevUpdatable) { toast(tr('update.localDev'), { kind: 'warning' }); return; }
    } else if (!s.updateSupported || !s.updateCommand) {
      toast(tr('update.unsupportedInstall'), { kind: 'warning' });
      return;
    }
    if (s.installs.multiple) {
      const paths = s.installs.entries.map(e => `• ${e.binPath} (${installKindLabel(e.kind, tr)})`).join('\n');
      if (!await confirm({ title: tr('update.confirmMultiInstallTitle'), message: tr('update.confirmMultiInstall', { paths }), confirmLabel: tr('update.btnContinue'), cancelLabel: tr('update.btnCancel') })) return;
    }
    let forceToken: string | null = null;
    if (forceLocal) {
      if (!localDev) return;
      setUpBusy(true);
      setUpMsg({ text: tr('update.forcePreviewing') });
      try { forceToken = await confirmLocalForceUpdate(fetch, confirm, tr); }
      catch (e) {
        setUpMsg({ text: tr('update.updateFailed', { detail: e instanceof Error ? e.message : String(e) }), cls: 'hint-warn-inline' });
        return;
      } finally { if (mountedRef.current) setUpBusy(false); }
      if (!forceToken || !mountedRef.current) return;
    }
    const confirmMsg = installRelease
      ? tr('update.confirmSourceRelease', { version: `v${s.latest}` })
      : localDev
      ? tr('update.confirmUpdateLocalDev')
      : s.latest
        ? tr('update.confirmUpdate', { version: `v${s.latest}`, command: s.updateCommand! })
        : tr('update.confirmUpdateNoVer', { command: s.updateCommand! });
    if (!forceLocal && !await confirm({ title: tr('update.confirmUpdateTitle'), message: confirmMsg, confirmLabel: tr('update.btnRunUpdate'), cancelLabel: tr('update.btnCancel') })) return;
    setUpBusy(true);
    setUpMsg({ text: installRelease ? tr('update.binaryDownloading', { version: `v${s.latest}` }) : localDev ? tr('update.updatingLocalDev') : tr('update.updating', { command: s.updateCommand! }) });
    const stopUpdatePoll = (): void => {
      updatePollStopRef.current?.();
      updatePollStopRef.current = null;
    };
    // Standalone-binary updates download a ~174MB asset; surface measured byte
    // progress from /api/update/status while the background task is running.
    updatePollStopRef.current = pollUpdateStatus(fetch, snap => {
      if (mountedRef.current && snap.binaryUpdate) {
        setUpMsg({ text: binaryProgressText(snap.binaryUpdate, tr) });
      }
    }, 1000);
    try {
      const r = await fetchBotmuxUpdate(fetch, installRelease ? {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ installRelease: true, version: s.latest }),
      } : forceToken ? {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ forceLocal: true, previewToken: forceToken }),
      } : { method: 'POST' });
      const body = await r.json().catch(() => ({}));
      if (!mountedRef.current) { stopUpdatePoll(); return; }
      if (!r.ok || body.ok === false) {
        // Another update (another dashboard tab, the CLI, or scheduled
        // maintenance) owns the shared install lock. Track it via status rather
        // than reporting a failure: the cross-process flag is invisible, so
        // install completion is decided from version state. "Installed" does NOT
        // reload the page — the winner may be sitting on its own restart
        // confirmation, and a CLI update never restarts; surface the pending
        // restart and let the existing restart flow apply it.
        if (body?.error === 'update_in_flight') {
          const startVersion = String(s.current);
          stopUpdatePoll();
          updatePollStopRef.current = pollUpdateStatus(fetch, snap => {
            if (!mountedRef.current) return;
            const kind = classifyOtherUpdate(snap);
            if (observedInstallCompleted(snap, startVersion, false)) {
              stopUpdatePoll();
              setUpBusy(false);
              setUpMsg({ text: tr('update.noRestartHint'), cls: 'hint-ok' });
              void fetchStatus();
              return;
            }
            if (kind === 'progress' && snap.binaryUpdate) {
              setUpMsg({ text: binaryProgressText(snap.binaryUpdate, tr) });
            } else {
              setUpMsg({ text: tr(kind === 'busy' ? 'update.inProgressBusy' : 'update.inProgressExternal') });
            }
          }, 1000, 10 * 60_000, () => {
            // Independent of status responses: persistent 503s, a dead
            // network, or a hung request must still reach this terminal state.
            if (!mountedRef.current) return;
            updatePollStopRef.current = null;
            setUpBusy(false);
            setUpMsg({ text: tr('update.inProgressSlow'), cls: 'hint-warn-inline' });
          });
          return;
        }
        stopUpdatePoll();
        // Dirty worktree fails closed — surface the file list so the user can act.
        if (body?.error === 'dirty_worktree') {
          setUpBusy(false);
          setUpMsg({ text: tr('update.dirtyWorktree', { detail: String(body.detail ?? '') }), cls: 'hint-warn-inline' });
          return;
        }
        const detail = localForceUpdateError(body, tr)
          + (body.backupRef ? '\n' + tr('update.forceBackup', { ref: String(body.backupRef) }) : '')
          + (body.backupStash ? '\n' + tr('update.forceBackupFallback', { ref: String(body.backupStash) }) : '');
        setUpBusy(false);
        setUpMsg({ text: tr('update.updateFailed', { detail }), cls: 'hint-warn-inline' });
        return;
      }
      stopUpdatePoll();
      if (body.sourceReleaseInstalled) {
        await fetchStatus();
        if (!mountedRef.current) return;
      }
      // A restart is needed when the server says so (local-dev build always
      // regenerates dist/, even when HEAD didn't move) or when the version
      // changed (generic npm/pnpm/bun path, which sets no restartRequired).
      const needsRestart = updateResponseNeedsRestart(body);
      const backupNotice = (body.backupRef ? '\n' + tr('update.forceBackup', { ref: String(body.backupRef) }) : '')
        + (body.backupLauncher ? '\n' + tr('update.sourceReleaseBackup', { path: String(body.backupLauncher) }) : '');
      if (needsRestart) {
        setUpBusy(false);
        // `changed` reflects whether the source actually advanced; a build-only
        // local-dev update (HEAD unchanged) still needs a restart to apply.
        setUpMsg({
          text: (body.changed
            ? tr('update.updatedChanged', { old: `v${body.oldVersion}`, new: `v${body.newVersion}` })
            : tr('update.builtNeedsRestart')) + backupNotice,
          cls: 'hint-ok',
        });
        if (await confirm({ title: tr('update.confirmRestartTitle'), message: tr('update.confirmRestart'), confirmLabel: tr('update.btnRestartNow'), cancelLabel: tr('update.btnLater') })) {
          await doRestart({ oldVersion: body.oldVersion, newVersion: body.newVersion });
        } else if (mountedRef.current) {
          setUpMsg({ text: tr('update.noRestartHint') + backupNotice, cls: 'hint-ok' });
        }
      } else {
        setUpBusy(false);
        setUpMsg({ text: tr('update.alreadyLatestRun', { version: `v${body.newVersion}` }), cls: 'hint-ok' });
        await fetchStatus();
      }
    } catch (e) {
      stopUpdatePoll();
      if (!mountedRef.current) return;
      setUpBusy(false);
      setUpMsg({ text: updateActionErrorCode(e) === 'update_result_unknown'
        ? tr('update.resultUnknown')
        : tr('update.updateFailed', { detail: e instanceof Error ? e.message : String(e) }), cls: 'hint-warn-inline' });
    }
  }

  const autostartBlock = (
    <AutostartCard
      canWrite={canWrite}
      state={autostartState}
      loading={autostartLoading}
      error={autostartError}
      busy={autostartBusy}
      message={autostartMsg}
      onChange={enabled => { void setAutostartEnabled(enabled); }}
      onRetry={() => { void fetchAutostart(); }}
    />
  );

  const updateBlock = (
    <UpdateCard
      canWrite={canWrite}
      status={upStatus}
      statusError={upStatusError}
      changelog={upChangelog}
      changelogOpen={upChangelogOpen}
      changelogOk={upChangelogOk}
      changelogRateLimited={upChangelogRateLimited}
      releasesUrl={upReleasesUrl}
      busy={upBusy}
      message={upMsg}
      onCheck={() => {
        setUpChangelog(null);
        setUpChangelogOpen(false);
        setUpMsg(null);
        void fetchStatus();
      }}
      onToggleChangelog={() => {
        const next = !upChangelogOpen;
        setUpChangelogOpen(next);
        if (next && upChangelog === null) void loadChangelog();
      }}
      onUpdate={() => void doUpdate()}
      onForceUpdate={() => void doUpdate(true)}
      onInstallRelease={() => void doUpdate(false, true)}
      onRestart={() => { void (async () => { if (await confirm({ title: tr('update.confirmRestartTitle'), message: tr('update.confirmPlainRestart'), confirmLabel: tr('update.btnRestartNow'), cancelLabel: tr('update.btnCancel') })) void doRestart(null); })(); }}
    />
  );

  const completePersonalSubstituteMigration = useCallback((rawSettings: unknown) => {
    const saved = parseSettings(rawSettings);
    acceptDashboardSettingsSnapshot(rawSettings);
    setSettings(saved);
    setSettingsMsg(null);
    ui.publicReadOnly = saved.publicReadOnly;
    store.setScheduleTimeZone(saved.effectiveScheduleTimeZone);
  }, []);

  const settingsBody = settings ? (
    <SettingsBody
      settings={savingKey === 'sessionTitleMode' ? settings : { ...settings, sessionTitleMode: sharedTitleMode }}
      canWrite={canWrite}
      bound={bound}
      platforms={platforms}
      redirectRepairBusy={redirectRepairBusy}
      redirectRepairMessage={redirectRepairMsg}
      onRepairRedirects={() => void runRedirectRepair()}
      savingKey={savingKey}
      message={settingsMsg}
      autostartBlock={autostartBlock}
      updateBlock={updateBlock}
      feishuLoginQr={feishuLoginQr}
      onCloseFeishuLoginQr={() => setFeishuLoginQr(null)}
      onFeishuLoginQr={setFeishuLoginQr}
      onPersonalSubstituteMigrationComplete={completePersonalSubstituteMigration}
      onSave={saveSettings}
    />
  ) : loadError ? (
    <p className="hint-warn">{tr('settings.loadFailed')}: {loadError}</p>
  ) : (
    <LoadingState label={tr('settings.loading')} />
  );

  return (
    <section className="page settings-page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">{tr('nav.settings')}</p>
          <h1>{tr('settings.title')}</h1>
        </div>
      </div>
      {settingsBody}
      {redirectRepairLoginOpen ? (
        <FeishuLoginModal onClose={closeRedirectRepairLogin} onSuccess={resumeRedirectRepairAfterLogin} />
      ) : null}
    </section>
  );
}

type ScheduleBotGrantsPatch = Partial<Pick<DashboardSettings['scheduleBotGrants'],
  'createEnabled' | 'selfManageEnabled' | 'childOneShotEnabled' | 'grants'>>;

/** PUT body for the bot-grant entry. A list write names the list it was edited
 *  from, so the server can refuse it (and the page re-reads) when that is no
 *  longer what is on disk — e.g. another tab revoked a grant meanwhile. */
export function scheduleBotGrantsPayload(
  shown: ScheduleBotGrant[],
  patch: ScheduleBotGrantsPatch,
): ScheduleBotGrantsPatch & { baseGrants?: ScheduleBotGrant[] } {
  return patch.grants ? { ...patch, baseGrants: shown } : patch;
}

export function SettingsBody(props: {
  settings: DashboardSettings;
  canWrite: boolean;
  bound: boolean;
  platforms?: SettingsPlatformOption[];
  redirectRepairBusy?: boolean;
  redirectRepairMessage?: StatusMessage;
  onRepairRedirects?(): void;
  savingKey: string | null;
  message: StatusMessage;
  autostartBlock: ReactNode;
  updateBlock: ReactNode;
  feishuLoginQr: string | null;
  onCloseFeishuLoginQr(): void;
  /** per-bot 前置配置失败且需要重新登录开放平台时，把二维码顶到本页已有的扫码面板。 */
  onFeishuLoginQr(qr: string | null): void;
  onPersonalSubstituteMigrationComplete?(settings: unknown): void;
  onSave(key: string, payload: unknown, optimistic: (settings: DashboardSettings) => DashboardSettings): Promise<void>;
}) {
  const tr = useT();
  const { settings, canWrite, bound, savingKey } = props;
  const dis = !canWrite;
  const autoUpdate = taskUi(settings.maintenance, 'autoUpdate');
  const autoUpdateDisabled = !canWrite || settings.localDevInstall || !settings.autoUpdateSupported;
  const autoRestartDisabled = !canWrite || settings.maintenance.autoUpdate?.enabled !== true;

  const saveBoolean = (key: 'groupOwnerNotice' | 'botToBotSerialInput' | 'publicReadOnly' | 'trustLocalPeer' | 'openTerminalInFeishu' | 'taskProgressInCard' | 'enableLocalCliOpen' | 'chatBotDiscovery' | 'codexRpcInput' | 'autoUpgradeCodexSessions' | 'terminalEffortWriteback' | 'reapOrphanTmuxServers' | 'tmuxOrphanSessionSweep' | 'tmuxOrphanSessionBareWrapperKill' | 'bypassCodexHookTrust' | 'hideCodexRateLimitModelNudge' | 'cardBrandLabel' | 'modelQueueNotify' | 'stuckCardInitiatorKeys' | 'noVisibleOutputHint' | 'crossPrincipalInterruption' | 'recallSessionAction' | 'remoteAccess', value: boolean) => {
    void props.onSave(key, { [key]: value }, s => ({ ...s, [key]: value }));
  };
  const saveCodexNotifier = (patch: Partial<Pick<DashboardSettings['codexNotifier'], 'enabled' | 'targetBotAppId' | 'notifyWhen'>>) => {
    return props.onSave(
      'codexNotifier',
      { codexNotifier: patch },
      s => ({ ...s, codexNotifier: { ...s.codexNotifier, ...patch } }),
    );
  };
  const saveHostOverloadAlert = (patch: Partial<Pick<DashboardSettings['hostOverloadAlert'], 'enabled' | 'targetBotAppId' | 'enterLoadRatio' | 'enterMemUsedFrac'>>) => {
    return props.onSave(
      'hostOverloadAlert',
      { hostOverloadAlert: patch },
      s => ({ ...s, hostOverloadAlert: { ...s.hostOverloadAlert, ...patch } }),
    );
  };
  const saveScheduleBotGrants = (patch: ScheduleBotGrantsPatch) => {
    return props.onSave(
      'scheduleBotGrants',
      { scheduleBotGrants: scheduleBotGrantsPayload(settings.scheduleBotGrants.grants, patch) },
      s => ({ ...s, scheduleBotGrants: { ...s.scheduleBotGrants, ...patch } }),
    );
  };
  const builtinSource = settings.maintenance.builtinCodexUpdateSource ?? 'internal';
  const builtinSources = [
    { value: 'internal' as const, label: tr('settings.builtinCodexOfficial') },
    { value: 'none' as const, label: tr('botDefaults.runtimeProviderNone') },
  ];
  const repoModeOptions = useMemo(() => [
    { value: 'all' as const, label: tr('settings.repoPickerModeAll') },
    { value: 'repos' as const, label: tr('settings.repoPickerModeRepos') },
  ], [tr]);
  const titleOptions = SESSION_TITLE_MODES.map(value => ({ value, label: tr(`settings.sessionTitleMode.${value}`) }));
  const localCliModeOptions = useMemo(() => [
    { value: 'attach' as const, label: tr('settings.localCliOpenModeAttach') },
    { value: 'resume' as const, label: tr('settings.localCliOpenModeResume') },
  ], [tr]);
  return (
    <div className="settings-layout">
      <SettingsNav tr={tr} />
      <div className="settings-content">
      {canWrite ? null : (
        <article className="bd-card settings-card settings-alert-card">
          <p className="hint-warn">{tr('settings.readOnlyVisitor')}</p>
        </article>
      )}
      <SettingsModule
        title={tr('settings.moduleGeneral')}
        description={tr('settings.moduleGeneralHelp')}
      >
      <SettingsGroup className="settings-group-main">
        <SettingsBlock id="settings-access" title={tr('settings.sectionAccess')}>
          <ToggleRow
            title={tr('settings.publicReadOnly')}
            help={tr('settings.publicReadOnlyHelp')}
            checked={settings.publicReadOnly}
            disabled={dis || savingKey === 'publicReadOnly'}
            onChange={value => saveBoolean('publicReadOnly', value)}
          />
          <ToggleRow
            title={tr('settings.trustLocalPeer')}
            help={tr('settings.trustLocalPeerHelp')}
            checked={settings.trustLocalPeer}
            disabled={dis || savingKey === 'trustLocalPeer'}
            dataAction="toggle-trust-local-peer"
            onChange={value => saveBoolean('trustLocalPeer', value)}
          />
          {bound ? (
            <ToggleRow
              title={tr('settings.remoteAccess')}
              help={tr('settings.remoteAccessHelp')}
              checked={settings.remoteAccess}
              disabled={dis || savingKey === 'remoteAccess'}
              onChange={value => saveBoolean('remoteAccess', value)}
            />
          ) : null}
          <OAuthRedirectBaseRow
            value={settings.oauthRedirectBase}
            effectiveOAuthRedirectBase={settings.effectiveOAuthRedirectBase}
            oauthRedirectBaseSource={settings.oauthRedirectBaseSource}
            platforms={props.platforms ?? []}
            repairBusy={props.redirectRepairBusy ?? false}
            repairMessage={props.redirectRepairMessage ?? null}
            onRepair={props.onRepairRedirects}
            disabled={dis || savingKey === 'oauthRedirectBase'}
            onSave={value => props.onSave(
              'oauthRedirectBase',
              { oauthRedirectBase: value },
              s => ({
                ...s,
                oauthRedirectBase: value,
                effectiveOAuthRedirectBase: value || null,
                oauthRedirectBaseSource: value ? 'manual' : 'loopback',
              }),
            )}
          />
        </SettingsBlock>
        <SettingsBlock id="settings-lark-openapi" title={tr('settings.sectionLarkOpenApi')}>
          <p className="muted">{tr('settings.openApiBaseUrlHelp')}</p>
          <OpenApiBaseUrlRow
            brand="feishu"
            value={settings.larkOpenApiBaseUrls.feishu}
            disabled={dis || savingKey === 'larkOpenApiBaseUrls'}
            onSave={value => props.onSave(
              'larkOpenApiBaseUrls',
              { larkOpenApiBaseUrls: { feishu: value } },
              s => ({ ...s, larkOpenApiBaseUrls: { ...s.larkOpenApiBaseUrls, feishu: value } }),
            )}
          />
          <OpenApiBaseUrlRow
            brand="lark"
            value={settings.larkOpenApiBaseUrls.lark}
            disabled={dis || savingKey === 'larkOpenApiBaseUrls'}
            onSave={value => props.onSave(
              'larkOpenApiBaseUrls',
              { larkOpenApiBaseUrls: { lark: value } },
              s => ({ ...s, larkOpenApiBaseUrls: { ...s.larkOpenApiBaseUrls, lark: value } }),
            )}
          />
        </SettingsBlock>
        <SettingsBlock id="settings-sessions" title={tr('settings.sectionSessions')}>
          <div className="settings-field-row">
            <FieldTitle>{tr('settings.sessionTitleMode')}</FieldTitle>
            <DropdownMenu
              className="settings-field-menu"
              ariaLabel={tr('settings.sessionTitleMode')}
              disabled={dis || savingKey === 'sessionTitleMode'}
              value={settings.sessionTitleMode}
              label={dropdownLabel(titleOptions, settings.sessionTitleMode)}
              options={titleOptions}
              onChange={value => {
                void props.onSave('sessionTitleMode', { sessionTitleMode: value }, s => ({ ...s, sessionTitleMode: value }));
              }}
            />
          </div>
          <p className="hint">{tr('settings.sessionTitleModeHelp')}</p>
          {settings.sessionTitleMode === 'summary' && <p className="hint">{tr('settings.sessionTitleSummaryHelp')}</p>}
        </SettingsBlock>
        <SettingsBlock id="settings-cards" title={tr('settings.sectionCards')}>
          <ToggleRow
            title={tr('settings.modelQueueNotify')}
            help={tr('settings.modelQueueNotifyHelp')}
            checked={settings.modelQueueNotify}
            disabled={dis || savingKey === 'modelQueueNotify'}
            dataAction="toggle-model-queue-notify"
            onChange={value => saveBoolean('modelQueueNotify', value)}
          />
          <ToggleRow
            title={tr('settings.cardBrandLabel')}
            help={tr('settings.cardBrandLabelHelp')}
            checked={settings.cardBrandLabel}
            disabled={dis || savingKey === 'cardBrandLabel'}
            onChange={value => saveBoolean('cardBrandLabel', value)}
          />
          <ToggleRow
            title={tr('settings.openTerminalInFeishu')}
            help={tr('settings.openTerminalInFeishuHelp')}
            checked={settings.openTerminalInFeishu}
            disabled={dis || savingKey === 'openTerminalInFeishu'}
            onChange={value => saveBoolean('openTerminalInFeishu', value)}
          />
          <SidebarLinkDomainsRow
            value={settings.sidebarLinkDomains ?? []}
            disabled={dis || savingKey === 'sidebarLinkDomains'}
            onSave={domains => props.onSave(
              'sidebarLinkDomains',
              { sidebarLinkDomains: domains },
              s => ({ ...s, sidebarLinkDomains: domains }),
            )}
          />
          <ToggleRow
            title={tr('settings.taskProgressInCard')}
            help={tr('settings.taskProgressInCardHelp')}
            checked={settings.taskProgressInCard === true}
            disabled={dis || savingKey === 'taskProgressInCard'}
            dataAction="toggle-task-progress-in-card"
            onChange={value => saveBoolean('taskProgressInCard', value)}
          />
          <div className="settings-field-row">
            <FieldTitle help={tr('settings.taskProgressMinStepsHelp')}>{tr('settings.taskProgressMinSteps')}</FieldTitle>
            <DropdownMenu
              id="settings-menu-taskProgressMinSteps"
              className="settings-field-menu"
              ariaLabel={tr('settings.taskProgressMinSteps')}
              disabled={dis || savingKey === 'taskProgressMinSteps'}
              value={String(settings.taskProgressMinSteps ?? 3)}
              label={tr('settings.taskProgressMinStepsOption', { steps: settings.taskProgressMinSteps ?? 3 })}
              options={[2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => ({
                value: String(n),
                label: tr('settings.taskProgressMinStepsOption', { steps: n }),
              }))}
              onChange={value => {
                const nextSteps = Number(value);
                if (!Number.isInteger(nextSteps) || nextSteps < 2 || nextSteps > 10) return;
                void props.onSave(
                  'taskProgressMinSteps',
                  { taskProgressMinSteps: nextSteps },
                  cur => ({ ...cur, taskProgressMinSteps: nextSteps }),
                );
              }}
            />
          </div>
          <ToggleRow
            title={tr('settings.stuckCardInitiatorKeys')}
            help={tr('settings.stuckCardInitiatorKeysHelp')}
            checked={settings.stuckCardInitiatorKeys}
            disabled={dis || savingKey === 'stuckCardInitiatorKeys'}
            onChange={value => saveBoolean('stuckCardInitiatorKeys', value)}
          />
          <ToggleRow
            title={tr('settings.enableLocalCliOpen')}
            help={tr('settings.enableLocalCliOpenHelp')}
            checked={settings.enableLocalCliOpen}
            disabled={dis || savingKey === 'enableLocalCliOpen'}
            onChange={value => saveBoolean('enableLocalCliOpen', value)}
          />
          <div className="settings-field-row">
            <FieldTitle help={tr('settings.localCliOpenModeHelp')}>{tr('settings.localCliOpenMode')}</FieldTitle>
            <DropdownMenu
              className="settings-field-menu"
              ariaLabel={tr('settings.localCliOpenMode')}
              disabled={dis || !settings.enableLocalCliOpen || savingKey === 'localCliOpenMode'}
              value={settings.localCliOpenMode}
              label={dropdownLabel(localCliModeOptions, settings.localCliOpenMode)}
              options={localCliModeOptions}
              onChange={value => {
                void props.onSave('localCliOpenMode', { localCliOpenMode: value }, s => ({ ...s, localCliOpenMode: value }));
              }}
            />
          </div>
        </SettingsBlock>
        <SettingsBlock id="settings-group-creation" title={tr('settings.sectionGroupCreation')}>
          <GroupNamePrefixRow
            value={settings.groupNamePrefix}
            disabled={dis || savingKey === 'groupNamePrefix'}
            onSave={value => props.onSave(
              'groupNamePrefix',
              { groupNamePrefix: value },
              s => ({ ...s, groupNamePrefix: value }),
            )}
          />
          <ToggleRow
            title={tr('settings.groupOwnerNotice')}
            help={tr('settings.groupOwnerNoticeHelp')}
            checked={settings.groupOwnerNotice}
            disabled={dis || savingKey === 'groupOwnerNotice'}
            dataAction="toggle-group-owner-notice"
            onChange={value => saveBoolean('groupOwnerNotice', value)}
          />
        </SettingsBlock>
        <SettingsBlock id="settings-bot-to-bot" title={tr('settings.sectionBotToBot')}>
          <ToggleRow
            title={tr('settings.botToBotSerialInput')}
            help={tr('settings.botToBotSerialInputHelp')}
            checked={settings.botToBotSerialInput}
            disabled={dis || savingKey === 'botToBotSerialInput'}
            dataAction="toggle-bot-to-bot-serial-input"
            onChange={value => saveBoolean('botToBotSerialInput', value)}
          />
          <BotLoopBreakerRow
            value={settings.botLoopBreaker}
            disabled={dis || savingKey === 'botLoopBreaker'}
            onSave={patch => {
              void props.onSave(
                'botLoopBreaker',
                { botLoopBreaker: patch },
                s => ({ ...s, botLoopBreaker: { ...s.botLoopBreaker, ...patch } }),
              );
            }}
          />
        </SettingsBlock>
        <SettingsBlock id="settings-experimental" title={tr('settings.sectionExperimental')}>
          <ToggleRow
            title={tr('settings.chatBotDiscovery')}
            help={tr('settings.chatBotDiscoveryHelp')}
            checked={settings.chatBotDiscovery}
            disabled={dis || savingKey === 'chatBotDiscovery'}
            onChange={value => saveBoolean('chatBotDiscovery', value)}
          />
          <ToggleRow
            title={tr('settings.codexRpcInput')}
            help={tr('settings.codexRpcInputHelp')}
            checked={settings.codexRpcInput}
            disabled={dis || savingKey === 'codexRpcInput'}
            onChange={value => saveBoolean('codexRpcInput', value)}
          />
          <ToggleRow
            title={tr('settings.terminalEffortWriteback')}
            help={tr('settings.terminalEffortWritebackHelp')}
            checked={settings.terminalEffortWriteback}
            disabled={dis || savingKey === 'terminalEffortWriteback'}
            onChange={value => saveBoolean('terminalEffortWriteback', value)}
          />
          <ToggleRow
            title={tr('settings.autoUpgradeCodexSessions')}
            help={tr('settings.autoUpgradeCodexSessionsHelp')}
            checked={settings.autoUpgradeCodexSessions}
            disabled={dis || savingKey === 'autoUpgradeCodexSessions'}
            onChange={value => saveBoolean('autoUpgradeCodexSessions', value)}
          />
          <ToggleRow
            title={tr('settings.reapOrphanTmuxServers')}
            help={tr('settings.reapOrphanTmuxServersHelp')}
            checked={settings.reapOrphanTmuxServers}
            disabled={dis || savingKey === 'reapOrphanTmuxServers'}
            onChange={value => saveBoolean('reapOrphanTmuxServers', value)}
          />
          <ToggleRow
            title={tr('settings.tmuxOrphanSessionSweep')}
            help={tr('settings.tmuxOrphanSessionSweepHelp')}
            checked={settings.tmuxOrphanSessionSweep}
            disabled={dis || savingKey === 'tmuxOrphanSessionSweep'}
            onChange={value => saveBoolean('tmuxOrphanSessionSweep', value)}
          />
          <ToggleRow
            title={tr('settings.tmuxOrphanSessionBareWrapperKill')}
            help={tr('settings.tmuxOrphanSessionBareWrapperKillHelp')}
            checked={settings.tmuxOrphanSessionBareWrapperKill}
            disabled={dis || savingKey === 'tmuxOrphanSessionBareWrapperKill'}
            onChange={value => saveBoolean('tmuxOrphanSessionBareWrapperKill', value)}
          />
          <ToggleRow
            title={tr('settings.bypassCodexHookTrust')}
            help={tr('settings.bypassCodexHookTrustHelp')}
            checked={settings.bypassCodexHookTrust}
            disabled={dis || savingKey === 'bypassCodexHookTrust'}
            onChange={value => saveBoolean('bypassCodexHookTrust', value)}
          />
          <ToggleRow
            title={tr('settings.hideCodexRateLimitModelNudge')}
            help={tr('settings.hideCodexRateLimitModelNudgeHelp')}
            checked={settings.hideCodexRateLimitModelNudge}
            disabled={dis || savingKey === 'hideCodexRateLimitModelNudge'}
            onChange={value => saveBoolean('hideCodexRateLimitModelNudge', value)}
          />
          <CodexNotifierSettingsEditor
            value={settings.codexNotifier}
            disabled={dis}
            saving={savingKey === 'codexNotifier'}
            onSave={saveCodexNotifier}
          />
          <ToggleRow
            title={tr('settings.noVisibleOutputHint')}
            help={tr('settings.noVisibleOutputHintHelp')}
            checked={settings.noVisibleOutputHint}
            disabled={dis || savingKey === 'noVisibleOutputHint'}
            onChange={value => saveBoolean('noVisibleOutputHint', value)}
          />
          <ToggleRow
            title={tr('settings.crossPrincipalInterruption')}
            help={tr('settings.crossPrincipalInterruptionHelp')}
            checked={settings.crossPrincipalInterruption}
            disabled={dis || savingKey === 'crossPrincipalInterruption'}
            onChange={value => saveBoolean('crossPrincipalInterruption', value)}
          />
          <ToggleRow
            title={tr('settings.recallSessionAction')}
            help={tr('settings.recallSessionActionHelp')}
            checked={settings.recallSessionAction}
            disabled={dis || savingKey === 'recallSessionAction'}
            onChange={value => saveBoolean('recallSessionAction', value)}
          />
          <ToggleRow
            title={tr('settings.scheduleChildOneShot')}
            dataAction="toggle-schedule-child-one-shot"
            help={tr('settings.scheduleChildOneShotHelp')}
            checked={settings.scheduleBotGrants.childOneShotEnabled}
            disabled={dis || savingKey === 'scheduleBotGrants'}
            onChange={value => { void saveScheduleBotGrants({ childOneShotEnabled: value }); }}
          />
          <ToggleRow
            title={tr('settings.scheduleDelegationCreate')}
            dataAction="toggle-schedule-delegation-create"
            help={tr('settings.scheduleDelegationCreateHelp')}
            checked={settings.scheduleBotGrants.createEnabled}
            disabled={dis || savingKey === 'scheduleBotGrants'}
            onChange={value => { void saveScheduleBotGrants({ createEnabled: value }); }}
          />
          <ToggleRow
            title={tr('settings.scheduleDelegationSelfManage')}
            dataAction="toggle-schedule-delegation-self-manage"
            help={tr('settings.scheduleDelegationSelfManageHelp')}
            checked={settings.scheduleBotGrants.selfManageEnabled}
            disabled={dis || savingKey === 'scheduleBotGrants'}
            onChange={value => { void saveScheduleBotGrants({ selfManageEnabled: value }); }}
          />
          <ScheduleBotGrantsEditor
            grants={settings.scheduleBotGrants.grants}
            ignoredCount={settings.scheduleBotGrants.ignoredCount}
            botOptions={settings.scheduleBotGrants.botOptions}
            createEnabled={settings.scheduleBotGrants.createEnabled}
            disabled={dis || savingKey === 'scheduleBotGrants'}
            onSave={grants => saveScheduleBotGrants({ grants })}
          />
        </SettingsBlock>
        <SettingsBlock id="settings-overload" title={tr('settings.sectionHostOverloadAlert')}>
          <HostOverloadAlertSettingsEditor
            value={settings.hostOverloadAlert}
            disabled={dis}
            saving={savingKey === 'hostOverloadAlert'}
            onSave={saveHostOverloadAlert}
          />
        </SettingsBlock>
        <SettingsBlock id="settings-whiteboard" title={tr('settings.sectionWhiteboard')}>
          <ToggleRow
            title={tr('settings.whiteboardEnable')}
            help={tr('settings.whiteboardEnableHelp')}
            checked={settings.whiteboard.enabled}
            disabled={dis || savingKey === 'whiteboard'}
            onChange={value => {
              void props.onSave('whiteboard', { whiteboard: { enabled: value } }, s => ({ ...s, whiteboard: { enabled: value } }));
            }}
          />
        </SettingsBlock>
        <SettingsBlock id="settings-workflow" title={tr('settings.sectionWorkflow')}>
          <ToggleRow
            title={tr('settings.workflowEnable')}
            help={tr('settings.workflowEnableHelp')}
            checked={settings.workflow.enabled}
            disabled={dis || savingKey === 'workflow'}
            onChange={value => {
              void props.onSave('workflow', { workflow: { enabled: value } }, s => ({ ...s, workflow: { ...s.workflow, enabled: value } }));
            }}
          />
          <ToggleRow
            title={tr('settings.workflowNodeExecutorBot')}
            help={tr('settings.workflowNodeExecutorBotHelp')}
            checked={settings.workflow.nodeExecutor === 'bot'}
            disabled={dis || savingKey === 'workflow'}
            onChange={value => {
              const nodeExecutor = value ? 'bot' as const : 'ephemeral' as const;
              void props.onSave('workflow', { workflow: { nodeExecutor } }, s => ({ ...s, workflow: { ...s.workflow, nodeExecutor } }));
            }}
          />
          <ToggleRow
            title={tr('settings.workflowHandoffIdentity')}
            help={tr('settings.workflowHandoffIdentityHelp')}
            checked={settings.workflow.handoffIdentity}
            disabled={dis || savingKey === 'workflow'}
            onChange={value => {
              void props.onSave('workflow', { workflow: { handoffIdentity: value } }, s => ({ ...s, workflow: { ...s.workflow, handoffIdentity: value } }));
            }}
          />
        </SettingsBlock>
        <SettingsBlock id="settings-multi-topic" title={tr('settings.sectionMultiTopic')}>
          <ToggleRow
            title={tr('settings.multiTopicEnable')}
            help={tr('settings.multiTopicEnableHelp')}
            checked={settings.multiTopic.enabled}
            disabled={dis || savingKey === 'multiTopic'}
            onChange={value => {
              void props.onSave('multiTopic', { multiTopic: { enabled: value, taskTreeCard: settings.multiTopic.taskTreeCard } }, s => ({ ...s, multiTopic: { enabled: value, taskTreeCard: s.multiTopic.taskTreeCard } }));
            }}
          />
          <ToggleRow
            title={tr('settings.multiTopicTaskTreeCard')}
            help={tr('settings.multiTopicTaskTreeCardHelp')}
            checked={settings.multiTopic.taskTreeCard}
            disabled={dis || !settings.multiTopic.enabled || savingKey === 'multiTopicTaskTreeCard'}
            onChange={value => {
              void props.onSave('multiTopicTaskTreeCard', { multiTopic: { enabled: settings.multiTopic.enabled, taskTreeCard: value } }, s => ({ ...s, multiTopic: { ...s.multiTopic, taskTreeCard: value } }));
            }}
          />
        </SettingsBlock>
        <SettingsBlock id="settings-task-routing" title={tr('settings.sectionTaskRouting')}>
          <TaskRoutingSettingsEditor
            value={settings.taskRouting}
            disabled={dis}
            saving={savingKey === 'taskRouting'}
            onSave={(patch, optimistic) => props.onSave(
              'taskRouting',
              { taskRouting: patch },
              s => ({ ...s, taskRouting: optimistic(s.taskRouting) }),
            )}
          />
        </SettingsBlock>
        <SettingsBlock id="settings-repo-picker" title={tr('settings.sectionRepoPicker')}>
          <div className="settings-field-row">
            <FieldTitle help={tr('settings.repoPickerModeHelp')}>{tr('settings.repoPickerMode')}</FieldTitle>
            <DropdownMenu
              className="settings-field-menu"
              ariaLabel={tr('settings.repoPickerMode')}
              disabled={dis || savingKey === 'repoPickerMode'}
              value={settings.repoPickerMode}
              label={dropdownLabel(repoModeOptions, settings.repoPickerMode)}
              options={repoModeOptions}
              onChange={value => {
                void props.onSave('repoPickerMode', { repoPickerMode: value }, s => ({ ...s, repoPickerMode: value }));
              }}
            />
          </div>
        </SettingsBlock>
        <SettingsBlock id="settings-worktree" title={tr('settings.sectionWorktree')}>
          <WorktreeRootRow
            value={settings.worktreeRoot}
            disabled={dis || savingKey === 'worktreeRoot'}
            onSave={value => props.onSave(
              'worktreeRoot',
              { worktreeRoot: value },
              s => ({ ...s, worktreeRoot: value }),
            )}
          />
        </SettingsBlock>
        <SettingsBlock id="settings-session-temp" title={tr('settings.sectionSessionTemp')}>
          <SessionTmpRootRow
            value={settings.sessionTmpRoot}
            disabled={dis || savingKey === 'sessionTmpRoot'}
            onSave={value => props.onSave(
              'sessionTmpRoot',
              { sessionTmpRoot: value },
              s => ({ ...s, sessionTmpRoot: value }),
            )}
          />
          <SessionTmpIdleMaxDaysRow
            value={settings.sessionTmpIdleMaxDays}
            disabled={dis || savingKey === 'sessionTmpIdleMaxDays'}
            onSave={value => props.onSave(
              'sessionTmpIdleMaxDays',
              { sessionTmpIdleMaxDays: value },
              s => ({ ...s, sessionTmpIdleMaxDays: value }),
            )}
          />
        </SettingsBlock>
        <SettingsBlock id="settings-schedule" title={tr('settings.sectionSchedule')}>
          <TimeZoneRow
            value={settings.scheduleTimeZone}
            host={settings.hostTimeZone}
            effective={settings.effectiveScheduleTimeZone}
            disabled={dis || savingKey === 'scheduleTimeZone'}
            onSave={tz => {
              void props.onSave(
                'scheduleTimeZone',
                { scheduleTimeZone: tz },
                s => ({ ...s, scheduleTimeZone: tz ?? '' }),
              );
            }}
          />
          <SessionCleanupRow
            value={settings.sessionCleanup}
            disabled={dis || savingKey === 'sessionCleanup'}
            onSave={patch => {
              void props.onSave(
                'sessionCleanup',
                { sessionCleanup: patch },
                s => ({ ...s, sessionCleanup: { ...s.sessionCleanup, ...patch } }),
              );
            }}
          />
        </SettingsBlock>
        <SettingsBlock id="settings-prompt-cache" title={tr('settings.sectionPromptCache')}>
          <p className="settings-help">{tr('settings.promptCacheNote')}</p>
          <PromptCacheEditor
            scope="global"
            value={settings.promptCache}
            disabled={dis || savingKey === 'promptCache'}
            onSave={next => props.onSave('promptCache', { promptCache: next }, s => ({ ...s, promptCache: next }))}
          />
        </SettingsBlock>
        <SettingsBlock id="settings-provider-recovery" title={tr('settings.sectionProviderRecovery')}>
          <p className="settings-help">{tr('settings.providerRecoveryNote')}</p>
          <ProviderRecoveryEditor
            scope="global"
            value={settings.providerRecovery}
            promptCacheTtl={resolvePromptCachePolicy(settings.promptCache ?? undefined, undefined).ttl}
            disabled={dis || savingKey === 'providerRecovery'}
            onSave={next => props.onSave('providerRecovery', { providerRecovery: next }, s => ({ ...s, providerRecovery: next }))}
          />
        </SettingsBlock>
        <SettingsBlock id="settings-execution-concurrency" title={tr('settings.sectionExecutionConcurrency')}>
          <p className="settings-help">{tr('settings.executionConcurrencyNote')}</p>
          <ExecutionConcurrencyEditor
            scope="global"
            value={settings.executionConcurrency}
            disabled={dis || savingKey === 'executionConcurrency'}
            onSave={next => props.onSave('executionConcurrency', { executionConcurrency: next }, s => ({ ...s, executionConcurrency: next }))}
          />
        </SettingsBlock>
        <SettingsBlock id="settings-compiled-wiki" title={tr('settings.sectionCompiledWiki')}>
          <p className="settings-help">{tr('settings.compiledWikiNote')}</p>
          <CompiledWikiSettingsRow
            value={settings.compiledWiki}
            disabled={dis || savingKey === 'compiledWiki'}
            onSave={next => props.onSave('compiledWiki', { compiledWiki: next }, s => ({ ...s, compiledWiki: next }))}
          />
        </SettingsBlock>
      </SettingsGroup>
      <SettingsGroup className="settings-group-personal-substitute">
        <SettingsBlock id="settings-personal-substitute" title={tr('settings.sectionPersonalSubstitute')}>
          <PersonalSubstituteSettingsEditor
            value={settings.personalSubstitute}
            disabled={dis}
            saving={savingKey === 'personalSubstitute'}
            onSave={config => props.onSave(
              'personalSubstitute',
              { personalSubstitute: config },
              current => current,
            )}
            onMigrationComplete={props.onPersonalSubstituteMigrationComplete}
          />
        </SettingsBlock>
      </SettingsGroup>
      <SettingsGroup className="settings-group-session-env">
        <SettingsBlock id="settings-session-env" title={tr('sessionEnv.sectionTitle')}>
          <SessionEnvEditor scope={GLOBAL_SESSION_ENV_SCOPE} />
        </SettingsBlock>
        <SettingsBlock id="settings-api-tokens" title={tr('apiTokens.sectionTitle')}>
          <ApiTokensSection />
        </SettingsBlock>
      </SettingsGroup>
      </SettingsModule>
      <SettingsModule
        className="settings-module-meeting"
        title={tr('settings.moduleMeeting')}
        description={tr('settings.moduleMeetingHelp')}
      >
      <SettingsGroup className="settings-group-meeting">
        <SettingsBlock id="settings-vc" className="settings-vc-block" title={tr('settings.sectionVcMeetingAgent')}>
          <ToggleRow
            title={tr('settings.vcMeetingAgent')}
            help={tr('settings.vcMeetingAgentHelp')}
            checked={settings.vcMeetingAgent.enabled}
            disabled={dis || savingKey === 'vcMeetingAgent'}
            onChange={value => {
              void props.onSave(
                'vcMeetingAgent',
                { vcMeetingAgent: { enabled: value } },
                s => ({ ...s, vcMeetingAgent: { ...s.vcMeetingAgent, enabled: value } }),
              );
            }}
          />
          <LarkCliStatus settings={settings.vcMeetingAgent} />
          <VcConsumerProfilesGate
            enabled={settings.vcMeetingAgent.enabled}
            canWrite={canWrite}
            onFeishuLoginQr={props.onFeishuLoginQr}
          />
          {props.feishuLoginQr ? (
            <div className="settings-feishu-login">
              <button
                type="button"
                className="settings-feishu-login-close"
                aria-label={tr('settings.feishuLoginClose')}
                title={tr('settings.feishuLoginClose')}
                onClick={props.onCloseFeishuLoginQr}
              />
              <p>{tr('settings.feishuLoginRequired')}</p>
              <img src={props.feishuLoginQr} alt={tr('settings.feishuLoginQrAlt')} />
            </div>
          ) : null}
        </SettingsBlock>
      </SettingsGroup>
      </SettingsModule>
      <SettingsModule
        title={tr('settings.moduleSystem')}
        description={tr('settings.moduleSystemHelp')}
      >
      <SettingsGroup className="settings-group-ops">
        {props.autostartBlock}
        <SettingsBlock
          id="settings-maintenance"
          title={tr('settings.sectionMaintenance')}
          titleExtra={settings.localDevInstall
            ? <span className="settings-title-note">{tr('settings.autoUpdateLocalDev')}</span>
            : !settings.autoUpdateSupported
              ? <span className="settings-title-note">{tr('settings.autoUpdateUnsupportedInstall')}</span>
              : null}
        >
          <div className="settings-maintenance-grid">
            <div className="settings-maintenance-update">
              <ToggleRow
                title={tr('settings.autoUpdate')}
                help={tr('settings.autoUpdateHelp')}
                checked={autoUpdate.enabled}
                disabled={autoUpdateDisabled || savingKey === 'autoUpdate'}
                onChange={value => {
                  const task = { enabled: value, time: autoUpdate.time };
                  void props.onSave('autoUpdate', { maintenance: { autoUpdate: task } }, s => ({
                    ...s,
                    maintenance: { ...s.maintenance, autoUpdate: task },
                  }));
                }}
              />
              <div className="maint-time">
                <label>
                  <span>{tr('settings.maintenanceTime')}</span>
                  <input
                    type="time"
                    value={autoUpdate.time}
                    disabled={autoUpdateDisabled || savingKey === 'autoUpdate'}
                    onChange={e => {
                      const task = { enabled: autoUpdate.enabled, time: e.currentTarget.value || '04:00' };
                      void props.onSave('autoUpdate', { maintenance: { autoUpdate: task } }, s => ({
                        ...s,
                        maintenance: { ...s.maintenance, autoUpdate: task },
                      }));
                    }}
                  />
                </label>
              </div>
            </div>
            <div className="settings-maintenance-restart">
              <ToggleRow
                title={tr('settings.autoRestart')}
                help={tr('settings.autoRestartHelp')}
                checked={settings.maintenance.autoRestart?.enabled === true}
                disabled={autoRestartDisabled || savingKey === 'autoRestart'}
                onChange={value => {
                  const task = { enabled: value };
                  void props.onSave('autoRestart', { maintenance: { autoRestart: task } }, s => ({
                    ...s,
                    maintenance: { ...s.maintenance, autoRestart: task },
                  }));
                }}
              />
            </div>
          </div>
          <ToggleRow
            dataAction="toggle-new-version-notify"
            title={tr('settings.notifyOnNewVersion')}
            help={tr('settings.notifyOnNewVersionHelp')}
            checked={settings.maintenance.notifyOnNewVersion === true}
            disabled={!canWrite || savingKey === 'notifyOnNewVersion'}
            onChange={value => {
              void props.onSave('notifyOnNewVersion', { maintenance: { notifyOnNewVersion: value } }, s => ({
                ...s,
                maintenance: { ...s.maintenance, notifyOnNewVersion: value },
              }));
            }}
          />
          <div className="settings-field-row">
            <FieldTitle help={tr('settings.builtinCodexUpdateSourceHelp')}>{tr('settings.builtinCodexUpdateSource')}</FieldTitle>
            <DropdownMenu
              className="settings-field-menu"
              ariaLabel={tr('settings.builtinCodexUpdateSource')}
              disabled={!canWrite || savingKey === 'builtinCodexUpdateSource'}
              value={builtinSource}
              label={dropdownLabel(builtinSources, builtinSource)}
              options={builtinSources}
              onChange={value => {
                void props.onSave('builtinCodexUpdateSource', { maintenance: { builtinCodexUpdateSource: value } }, s => ({
                  ...s,
                  maintenance: { ...s.maintenance, builtinCodexUpdateSource: value },
                }));
              }}
            />
          </div>
          <HttpProxyRow
            value={settings.httpProxy}
            disabled={!canWrite || savingKey === 'httpProxy'}
            onSave={value => props.onSave(
              'httpProxy',
              { httpProxy: value },
              st => ({ ...st, httpProxy: value }),
            )}
          />
        </SettingsBlock>
        {props.updateBlock}
      </SettingsGroup>
      </SettingsModule>
      <div className="settings-status-row">
        <span className={`oncall-status ${props.message?.cls ?? ''}`} data-settings-status>{props.message?.text ?? ''}</span>
      </div>
      </div>
    </div>
  );
}

/** 滚到区块（有字段标题时定位到那一行）并闪一下，让人一眼看到落点。 */
function focusSettingsTarget(sectionId: string, fieldTitle: string | null): void {
  const section = document.getElementById(sectionId);
  if (!section) return;
  // 显式深链/命令面板已给出目标 intent：多列瀑布下几何判定无法唯一确定高亮列，
  // 必须让导航锁定该区块，避免同屏其他列在长收敛后抢走高亮。
  window.dispatchEvent(new CustomEvent(SETTINGS_NAV_INTENT_EVENT, { detail: sectionId }));
  let target: HTMLElement = section;
  let title: HTMLElement | undefined;
  if (fieldTitle) {
    title = [...section.querySelectorAll<HTMLElement>('.ui-field-title-text')]
      .find(el => el.textContent?.trim() === fieldTitle);
    const row = title?.closest<HTMLElement>('.toggle-row, .settings-field-row, .settings-subfield') ?? title;
    if (row) target = row;
  }
  // 字段可能收在默认关闭的模态弹窗里（如 AI 分身高级设置）：DOM 里能查到标题，
  // 但 closed <dialog> 不渲染，直接滚动/闪烁用户看不到。先点关联的打开按钮，等弹窗
  // 真正 showModal 后再定位。
  const dialog = title?.closest<HTMLDialogElement>('dialog');
  if (dialog && !dialog.open) {
    const opener = dialog.id
      ? section.querySelector<HTMLButtonElement>(`button[aria-controls="${dialog.id}"]`)
      : null;
    if (opener) {
      opener.click();
      revealRowAfterDialogOpen(dialog, target);
      return;
    }
  }
  flashSettingsTarget(target, target === section ? 'start' : 'center');
}

function flashSettingsTarget(target: HTMLElement, block: ScrollLogicalPosition): void {
  target.scrollIntoView({ behavior: 'smooth', block });
  target.classList.remove('palette-target-flash');
  void target.offsetWidth;
  target.classList.add('palette-target-flash');
  window.setTimeout(() => target.classList.remove('palette-target-flash'), 2_400);
}

/** 等待受控 <dialog> 完成 showModal（React effect 可能晚一帧），再滚动闪烁目标行。 */
function revealRowAfterDialogOpen(dialog: HTMLDialogElement, target: HTMLElement): void {
  let attempts = 0;
  const tick = (): void => {
    if (dialog.open) {
      window.requestAnimationFrame(() => flashSettingsTarget(target, 'center'));
      return;
    }
    // 按钮被禁用（保存/迁移进行中）或打开失败时不再无限轮询。
    attempts += 1;
    if (attempts >= 100) return;
    window.setTimeout(tick, 50);
  };
  tick();
}

/**
 * 滚动联动高亮的纯判定：返回顶部坐标已经越过判定线 anchorY 的区块中 top 最大的
 * 一个；滚到容器底部时强制高亮最后一个区块（末区块可能比判定线矮、永远越不过线）。
 * 不依赖 entries 顺序——设置页「通用设置」卡片是 CSS multi-column 瀑布
 * （columns: 300px 3），DOM 按列排布，后一列区块的 top 会跌回与第一列同高，
 * top 序列不单调，不能按顺序遇到第一个 top>anchorY 就停止。几何采集在 SettingsNav。
 */
export function pickActiveSettingsSection(
  entries: ReadonlyArray<{ id: string; top: number }>,
  anchorY: number,
  atBottom: boolean,
): string | null {
  if (entries.length === 0) return null;
  if (atBottom) return entries[entries.length - 1].id;
  let activeId: string | null = null;
  let bestTop = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    if (entry.top <= anchorY && entry.top > bestTop) {
      bestTop = entry.top;
      activeId = entry.id;
    }
  }
  // 判定线在所有区块之上时，回退到文档顺序的第一个区块。
  return activeId ?? entries[0].id;
}

/**
 * 依据真实滚动口几何计算设置导航的最大高度（px）。上界取「滚动到顶时导航的
 * 自然视口顶边」——必须用非 sticky 的布局祖先换算（见 SettingsNav），不能直接
 * 对 sticky 当前矩形加 scrollTop，否则吸顶后会把 sticky 位移重复计入、高度随
 * 滚动单调缩小。结果即该自然顶边到滚动口底边（扣除下内边距/呼吸）的可用高度；
 * 极矮视口下可用空间可能很小，也绝不能用硬性下限突破它，否则末项反被裁出滚动口。
 */
export function settingsNavMaxHeightPx(args: {
  mainBottom: number;
  navTopAtScrollZero: number;
  bottomReserve: number;
}): number {
  return Math.max(0, Math.round(args.mainBottom - args.navTopAtScrollZero - args.bottomReserve));
}

/** 深链/命令面板请求高亮某区块的窗口事件名：与导航点击复用同一 intent/锁定入口。 */
export const SETTINGS_NAV_INTENT_EVENT = 'botmux:settings-nav-intent';

/** 导航按 SETTINGS_SECTIONS 生成：它的顺序就是页面区块的顺序，导航与区块一一对应。 */
export function SettingsNav(props: { tr: ReturnType<typeof useT> }): React.JSX.Element {
  const tr = props.tr;
  const navRef = useRef<HTMLElement | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  // 点击锁定：多列瀑布里同一条判定线会穿过不同列的区块，纯几何无法唯一确定
  // 高亮项；点击意图优先，锁定的区块仍在滚动口内时不被几何判定改写。
  const clickPinRef = useRef<string | null>(null);
  const armClickRef = useRef<(id: string) => void>(() => {});
  const groups: Array<{ module: string; items: SettingsSection[] }> = [];
  for (const section of SETTINGS_SECTIONS) {
    const last = groups[groups.length - 1];
    if (last?.module === section.module) last.items.push(section);
    else groups.push({ module: section.module, items: [section] });
  }

  // 滚动联动：监听真正的页面滚动容器（桌面端是 <main>；无外壳的夹具/单测
  // 退回 window），用 rAF 节流。导航自身在桌面端也是独立滚动容器，但只调整
  // 自己的 scrollTop 把激活项带进可视区，不触发页面滚动。
  useEffect(() => {
    const nav = navRef.current;
    if (!nav || typeof document === 'undefined' || typeof nav.closest !== 'function') return;
    const scroller = nav.closest('main');
    const anchorGap = 96;
    let frame = 0;
    let settleTimer: number | null = null;
    // 仅在「点击触发的平滑滚动」窗口内为 true：此期间滚动回调不做几何改判，
    // 避免动画途中的中间坐标把点击项覆盖成别的列区块。首次收敛后即放开，之后
    // 用户手动滚动恢复实时几何（点击锁定仍按区块是否在滚动口内生效）。
    let suppressing = false;
    const desktopMQ = typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 981px)')
      : null;
    const scrollerPadBottom = scroller
      ? Number.parseFloat(window.getComputedStyle(scroller).paddingBottom) || 0
      : 0;

    const clearSettle = () => {
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
        settleTimer = null;
      }
    };

    const revealActiveLink = (id: string | null) => {
      if (!id || nav.scrollHeight <= nav.clientHeight + 1) return;
      const link = nav.querySelector<HTMLElement>(`[data-section="${id}"]`);
      if (!link) return;
      const navBox = nav.getBoundingClientRect();
      const linkBox = link.getBoundingClientRect();
      const edge = 8;
      if (linkBox.top < navBox.top + edge) {
        nav.scrollTop -= navBox.top + edge - linkBox.top;
      } else if (linkBox.bottom > navBox.bottom - edge) {
        nav.scrollTop += linkBox.bottom - (navBox.bottom - edge);
      }
    };

    const update = () => {
      frame = 0;
      const mainRect = scroller ? scroller.getBoundingClientRect() : null;
      const anchorY = mainRect ? mainRect.top + anchorGap : anchorGap;
      // P2 几何：按真实滚动口 + 导航在滚动到顶时的自然顶边约束高度，避免生产页
      // .page-heading 把导航下推之后，限高框在首屏超出 main 可视底边被裁。
      if (scroller && mainRect) {
        if (desktopMQ?.matches) {
          // nav 自身 sticky，吸顶后 rect.top 含 sticky 位移；用非 sticky 的
          // 父网格 .settings-layout 换算滚动到顶时的自然顶边（grid align-start，
          // 导航 border-top 与布局顶对齐），保证该值不随滚动变化。
          const layout = nav.parentElement;
          const naturalTopSource = layout ?? nav;
          const navTopAtScrollZero = naturalTopSource.getBoundingClientRect().top + scroller.scrollTop;
          const maxH = settingsNavMaxHeightPx({
            mainBottom: mainRect.bottom,
            navTopAtScrollZero,
            bottomReserve: scrollerPadBottom + 8,
          });
          const nextMax = `${maxH}px`;
          if (nav.style.maxHeight !== nextMax) nav.style.maxHeight = nextMax;
        } else if (nav.style.maxHeight) {
          nav.style.maxHeight = '';
        }
      }
      const atBottom = scroller
        ? scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4
        : window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4;
      const entries = SETTINGS_SECTIONS
        .map(section => {
          const el = document.getElementById(section.id);
          return el ? { id: section.id, top: el.getBoundingClientRect().top } : null;
        })
        .filter((entry): entry is { id: string; top: number } => entry !== null);
      let next = pickActiveSettingsSection(entries, anchorY, atBottom);

      const pinId = clickPinRef.current;
      if (pinId) {
        if (suppressing) {
          // 点击平滑滚动途中：无条件保留点击项。
          next = pinId;
        } else {
          const pinEl = document.getElementById(pinId);
          if (pinEl) {
            const r = pinEl.getBoundingClientRect();
            const topEdge = mainRect ? mainRect.top : 0;
            const bottomEdge = mainRect ? mainRect.bottom : window.innerHeight;
            // 收敛后点击区块仍与滚动口相交（还在读它）就以点击意图为准；
            // 已滚出可视区或跳到远处（如测试/锚点直接回顶）则交还几何 spy。
            const stillVisible = r.bottom > topEdge + 4 && r.top < bottomEdge - 4;
            if (stillVisible) next = pinId;
            else clickPinRef.current = null;
          } else {
            clickPinRef.current = null;
          }
        }
      }

      setActiveId(previous => (previous === next ? previous : next));
      revealActiveLink(next);
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(update);
    };
    // 滚动停止 160ms 后结束点击抑制窗口并做一次对账；抑制期间每次滚动事件都
    // 重置计时，长平滑滚动不会提前解锁。收敛后的手动滚动不再进入抑制。
    const armSettle = () => {
      clearSettle();
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        suppressing = false;
        schedule();
      }, 160);
    };
    const onScroll = () => {
      schedule();
      if (suppressing) armSettle();
    };
    const armClick = (id: string) => {
      clickPinRef.current = id;
      suppressing = true;
      setActiveId(id);
      armSettle();
    };
    armClickRef.current = armClick;
    const onIntent = (event: Event) => {
      const id = (event as CustomEvent<unknown>).detail;
      if (typeof id === 'string') armClick(id);
    };
    const onMQChange = () => schedule();

    update();
    window.addEventListener(SETTINGS_NAV_INTENT_EVENT, onIntent);
    if (scroller) scroller.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', schedule);
    desktopMQ?.addEventListener?.('change', onMQChange);
    const content = nav.parentElement?.querySelector('.settings-content') ?? null;
    const resizeObserver = typeof ResizeObserver !== 'undefined' && content
      ? new ResizeObserver(schedule)
      : null;
    if (resizeObserver && content) resizeObserver.observe(content);

    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      clearSettle();
      armClickRef.current = () => {};
      window.removeEventListener(SETTINGS_NAV_INTENT_EVENT, onIntent);
      scroller?.removeEventListener('scroll', onScroll);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', schedule);
      desktopMQ?.removeEventListener?.('change', onMQChange);
      resizeObserver?.disconnect();
    };
  }, []);

  return (
    <nav ref={navRef} className="settings-nav" aria-label={tr('settings.title')}>
      {groups.map(group => (
        <div key={group.module} className="settings-nav-group">
          <p className="settings-nav-group-label">{tr(group.module)}</p>
          {group.items.map(item => (
            <button
              key={item.id}
              type="button"
              className={`settings-nav-link${activeId === item.id ? ' is-active' : ''}`}
              data-section={item.id}
              aria-current={activeId === item.id ? 'location' : undefined}
              onClick={() => {
                armClickRef.current(item.id);
                document.getElementById(item.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }}
            >
              {tr(item.section)}
            </button>
          ))}
        </div>
      ))}
    </nav>
  );
}

function SettingsModule(props: {
  className?: string;
  title: string;
  description: string;
  children: ReactNode;
}): React.JSX.Element {
  const cls = ['settings-module', props.className].filter(Boolean).join(' ');
  return (
    <section className={cls}>
      <header className="settings-module-heading">
        <h2>{props.title}</h2>
        <p>{props.description}</p>
      </header>
      {props.children}
    </section>
  );
}

function LarkCliStatus(props: { settings: DashboardSettings['vcMeetingAgent'] }) {
  const tr = useT();
  const version = props.settings.larkCliVersion;
  const ready = typeof version === 'string' && props.settings.larkCliMeetsRequirement === true;
  const pending = props.settings.larkCliProbePending === true;
  const text = pending
    ? tr('settings.larkCliChecking')
    : ready
    ? tr('settings.larkCliReady', { version })
    : typeof version === 'string'
      ? tr('settings.larkCliOutdated', { version, minimum: props.settings.larkCliMinVersion ?? '-' })
      : tr('settings.larkCliMissing');

  return (
    <div
      className={`settings-lark-cli-status ${ready ? 'is-ready' : 'is-warning'}`}
      role="status"
      data-lark-cli-state={pending ? 'pending' : ready ? 'ready' : typeof version === 'string' ? 'outdated' : 'missing'}
    >
      <span aria-hidden="true" />
      <strong>{text}</strong>
      {ready || pending ? null : <code>npm i -g @larksuite/cli@latest</code>}
    </div>
  );
}

function SettingsGroup(props: {
  className?: string;
  children: ReactNode;
}): React.JSX.Element {
  const cls = ['settings-group', props.className].filter(Boolean).join(' ');
  return (
    <section className={cls}>
      <article className="bd-card settings-group-card">
        {props.children}
      </article>
    </section>
  );
}

function SettingsBlock(props: {
  className?: string;
  id?: string;
  title: ReactNode;
  titleExtra?: ReactNode;
  children: ReactNode;
}): React.JSX.Element {
  const cls = ['settings-block', props.className].filter(Boolean).join(' ');
  return (
    <section className={cls} id={props.id}>
      <article className="bd-card settings-card">
        <div className="settings-block-title-row">
          <h2 className="bd-section-title">{props.title}</h2>
          {props.titleExtra ? <div className="settings-block-title-extra">{props.titleExtra}</div> : null}
        </div>
        {props.children}
      </article>
    </section>
  );
}

export function CodexNotifierSettingsEditor(props: {
  value: DashboardSettings['codexNotifier'];
  disabled: boolean;
  saving: boolean;
  onSave(
    patch: Partial<Pick<DashboardSettings['codexNotifier'], 'enabled' | 'targetBotAppId' | 'notifyWhen'>>,
  ): Promise<void> | void;
}) {
  const tr = useT();
  const [enableRequested, setEnableRequested] = useState(false);
  const autoEnableStartedRef = useRef(false);
  const botOptions = useMemo(() => [
    { value: '', label: tr('settings.codexNotifierTargetPlaceholder') },
    ...props.value.botOptions.map(bot => ({
      value: bot.larkAppId,
      label: [
        bot.botName || bot.larkAppId,
        bot.cliId,
      ].filter(Boolean).join(' · '),
    })),
  ], [props.value.botOptions, tr]);
  const timingOptions = useMemo(() => [
    { value: 'locked_only' as const, label: tr('settings.codexNotifierLockedOnly') },
    { value: 'always' as const, label: tr('settings.codexNotifierAlways') },
  ], [tr]);
  const selectedBot = props.value.botOptions
    .find(bot => bot.larkAppId === props.value.targetBotAppId);
  const enableBlocked = !props.value.targetBotAppId
    || selectedBot?.recipientConfigured !== true
    || selectedBot?.recipientVerified !== true
    || !props.value.targetDaemonOnline
    || (!props.value.platformSupported && props.value.notifyWhen === 'locked_only');
  const showDetails = props.value.enabled || enableRequested;
  const controlsDisabled = props.disabled || props.saving;

  useEffect(() => {
    if (!enableRequested || props.value.enabled || enableBlocked) {
      autoEnableStartedRef.current = false;
      return;
    }
    if (controlsDisabled || autoEnableStartedRef.current) return;
    autoEnableStartedRef.current = true;
    void props.onSave({ enabled: true });
  }, [
    controlsDisabled,
    enableBlocked,
    enableRequested,
    props.onSave,
    props.value.enabled,
  ]);

  useEffect(() => {
    if (props.value.enabled && enableRequested) setEnableRequested(false);
  }, [enableRequested, props.value.enabled]);

  const setEnabled = (enabled: boolean) => {
    if (!enabled) {
      autoEnableStartedRef.current = false;
      setEnableRequested(false);
      if (props.value.enabled) void props.onSave({ enabled: false });
      return;
    }
    if (enableBlocked) {
      setEnableRequested(true);
      return;
    }
    void props.onSave({ enabled: true });
  };

  return (
    <>
      <ToggleRow
        title={tr('settings.codexNotifier')}
        help={tr('settings.codexNotifierHelp')}
        checked={props.value.enabled || enableRequested}
        disabled={controlsDisabled}
        onChange={setEnabled}
      />
      {showDetails ? (
        <div className="settings-codex-notifier-details">
          {!props.value.enabled ? (
            <p className="settings-subfield-hint">{tr('settings.codexNotifierEnablePending')}</p>
          ) : null}
          <div className="settings-field-row">
            <FieldTitle help={tr('settings.codexNotifierTargetHelp')}>{tr('settings.codexNotifierTarget')}</FieldTitle>
            <DropdownMenu
              className="settings-field-menu"
              ariaLabel={tr('settings.codexNotifierTarget')}
              disabled={controlsDisabled}
              searchable
              value={props.value.targetBotAppId ?? ''}
              label={dropdownLabel(botOptions, props.value.targetBotAppId ?? '')}
              options={botOptions}
              onChange={value => { void props.onSave({ targetBotAppId: value || null }); }}
            />
          </div>
          {selectedBot?.recipientHint ? (
            <p className="settings-subfield-hint">
              {tr('settings.codexNotifierRecipient', { recipient: selectedBot.recipientHint })}
            </p>
          ) : null}
          <div className="settings-field-row">
            <FieldTitle help={tr('settings.codexNotifierNotifyWhenHelp')}>{tr('settings.codexNotifierNotifyWhen')}</FieldTitle>
            <DropdownMenu
              className="settings-field-menu"
              ariaLabel={tr('settings.codexNotifierNotifyWhen')}
              disabled={controlsDisabled}
              value={props.value.notifyWhen}
              label={dropdownLabel(timingOptions, props.value.notifyWhen)}
              options={timingOptions}
              onChange={value => { void props.onSave({ notifyWhen: value }); }}
            />
          </div>
          {!props.value.targetBotAppId ? (
            <p className="hint-warn-inline">{tr('settings.codexNotifierTargetRequired')}</p>
          ) : selectedBot?.recipientConfigured !== true ? (
            <p className="hint-warn-inline">{tr('settings.codexNotifierRecipientMissing')}</p>
          ) : !props.value.targetDaemonOnline ? (
            <p className="hint-warn-inline">
              {tr(props.value.enabled
                ? 'settings.codexNotifierDaemonOffline'
                : 'settings.codexNotifierTargetOffline')}
            </p>
          ) : selectedBot?.recipientVerified !== true ? (
            <p className="hint-warn-inline">{tr('settings.codexNotifierRecipientUnverified')}</p>
          ) : !props.value.platformSupported && props.value.notifyWhen === 'locked_only' ? (
            <p className="hint-warn-inline">{tr('settings.codexNotifierUnsupported')}</p>
          ) : props.value.enabled ? (
            !props.value.hookInstalled ? (
              <p className="hint-warn-inline">{tr('settings.codexNotifierHookPending')}</p>
            ) : !props.value.workerOnline ? (
              <p className="hint-warn-inline">{tr('settings.codexNotifierWorkerPending')}</p>
            ) : props.value.lastError ? (
              <p className="hint-warn-inline">
                {tr('settings.codexNotifierLastError', { error: props.value.lastError.message })}
              </p>
            ) : props.value.pendingCount > 0 ? (
              <p className="hint-warn-inline">
                {tr('settings.codexNotifierPending', { count: props.value.pendingCount })}
              </p>
            ) : null
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export function TaskRoutingSettingsEditor(props: {
  value: DashboardSettings['taskRouting'];
  disabled: boolean;
  saving: boolean;
  onSave(
    patch: Record<string, unknown>,
    optimistic: (current: DashboardSettings['taskRouting']) => DashboardSettings['taskRouting'],
  ): Promise<void> | void;
}) {
  const tr = useT();
  const controlsDisabled = props.disabled || props.saving;
  const savedPolicy = props.value.policy ?? '';
  const savedMode: TaskRoutingMatcherMode = props.value.matcher?.mode === 'bot' ? 'bot' : 'rule';
  const savedBotAppId = props.value.matcher?.botAppId ?? '';
  const savedTimeoutSec = Math.round(
    (props.value.matcher?.timeoutMs ?? TASK_ROUTING_LIMITS.defaultMatcherTimeoutMs) / 1_000,
  );

  const [policyDraft, setPolicyDraft] = useState(savedPolicy);
  const [matcherModeDraft, setMatcherModeDraft] = useState<TaskRoutingMatcherMode>(savedMode);
  const [botDraft, setBotDraft] = useState(savedBotAppId);
  const [timeoutSecDraft, setTimeoutSecDraft] = useState(String(savedTimeoutSec));

  useEffect(() => { setPolicyDraft(savedPolicy); }, [savedPolicy]);
  useEffect(() => { setMatcherModeDraft(savedMode); }, [savedMode]);
  useEffect(() => { setBotDraft(savedBotAppId); }, [savedBotAppId]);
  useEffect(() => { setTimeoutSecDraft(String(savedTimeoutSec)); }, [savedTimeoutSec]);

  const rawBotOptions = props.value.botOptions ?? [];
  const botMenuOptions = useMemo(() => {
    const items = rawBotOptions.map(bot => ({
      value: bot.larkAppId,
      label: [bot.botName || bot.larkAppId, bot.cliId, !bot.online ? tr('taskRouting.pillOffline') : '']
        .filter(Boolean)
        .join(' · '),
    }));
    if (botDraft && !items.some(item => item.value === botDraft)) {
      items.push({ value: botDraft, label: botDraft });
    }
    return [
      { value: '', label: tr('settings.taskRoutingMatcherBotPlaceholder') },
      ...items,
    ];
  }, [botDraft, rawBotOptions, tr]);

  const modeOptions = useMemo(() => [
    { value: 'rule' as const, label: tr('settings.taskRoutingMatcherModeRule') },
    { value: 'bot' as const, label: tr('settings.taskRoutingMatcherModeBot') },
  ], [tr]);

  const selectedBotMeta = rawBotOptions.find(bot => bot.larkAppId === botDraft);
  const policyDirty = policyDraft.trim() !== savedPolicy.trim();
  const policyCharCount = Array.from(policyDraft).length;

  function resolveTimeoutMs(rawSec: string): number {
    const sec = Math.round(Number(rawSec));
    if (!Number.isFinite(sec)) return savedTimeoutSec * 1_000;
    const minSec = Math.ceil(TASK_ROUTING_LIMITS.minMatcherTimeoutMs / 1_000);
    const maxSec = Math.floor(TASK_ROUTING_LIMITS.maxMatcherTimeoutMs / 1_000);
    return Math.max(minSec, Math.min(maxSec, sec)) * 1_000;
  }

  function savePolicy(): void {
    const trimmed = policyDraft.trim();
    void props.onSave(
      { policy: trimmed },
      current => ({ ...current, ...(trimmed ? { policy: trimmed } : { policy: undefined }) }),
    );
  }

  function changeMatcherMode(nextMode: TaskRoutingMatcherMode): void {
    setMatcherModeDraft(nextMode);
    if (nextMode === 'rule') {
      void props.onSave(
        { matcher: { mode: 'rule' } },
        current => ({ ...current, matcher: { mode: 'rule' } }),
      );
      return;
    }
    if (botDraft) {
      const timeoutMs = resolveTimeoutMs(timeoutSecDraft);
      void props.onSave(
        { matcher: { mode: 'bot', botAppId: botDraft, timeoutMs } },
        current => ({ ...current, matcher: { mode: 'bot', botAppId: botDraft, timeoutMs } }),
      );
    }
  }

  function changeMatcherBot(nextBotAppId: string): void {
    setBotDraft(nextBotAppId);
    if (!nextBotAppId) {
      setMatcherModeDraft('rule');
      void props.onSave(
        { matcher: { mode: 'rule' } },
        current => ({ ...current, matcher: { mode: 'rule' } }),
      );
      return;
    }
    const timeoutMs = resolveTimeoutMs(timeoutSecDraft);
    void props.onSave(
      { matcher: { mode: 'bot', botAppId: nextBotAppId, timeoutMs } },
      current => ({ ...current, matcher: { mode: 'bot', botAppId: nextBotAppId, timeoutMs } }),
    );
  }

  function commitTimeoutSec(): void {
    const sec = Math.round(Number(timeoutSecDraft));
    const minSec = Math.ceil(TASK_ROUTING_LIMITS.minMatcherTimeoutMs / 1_000);
    const maxSec = Math.floor(TASK_ROUTING_LIMITS.maxMatcherTimeoutMs / 1_000);
    if (!Number.isFinite(sec) || sec < minSec || sec > maxSec) {
      setTimeoutSecDraft(String(savedTimeoutSec));
      return;
    }
    setTimeoutSecDraft(String(sec));
    const timeoutMs = sec * 1_000;
    if (matcherModeDraft !== 'bot' || !botDraft) return;
    if (timeoutMs === (props.value.matcher?.timeoutMs ?? TASK_ROUTING_LIMITS.defaultMatcherTimeoutMs)) return;
    void props.onSave(
      { matcher: { mode: 'bot', botAppId: botDraft, timeoutMs } },
      current => ({ ...current, matcher: { mode: 'bot', botAppId: botDraft, timeoutMs } }),
    );
  }

  return (
    <>
      <ToggleRow
        title={tr('settings.taskRoutingEnable')}
        help={tr('settings.taskRoutingEnableHelp')}
        checked={props.value.enabled}
        disabled={controlsDisabled}
        dataAction="toggle-task-routing"
        onChange={value => {
          void props.onSave({ enabled: value }, current => ({ ...current, enabled: value }));
        }}
      />
      <div className="settings-tr-details">
        <div className="settings-subfield settings-tr-policy-field">
          <div className="settings-tr-label-row">
            <FieldTitle help={tr('settings.taskRoutingPolicyHelp')}>{tr('settings.taskRoutingPolicy')}</FieldTitle>
            <span className="settings-tr-counter">{policyCharCount}/{TASK_ROUTING_LIMITS.maxPolicyChars}</span>
          </div>
          <textarea
            className="settings-tr-textarea"
            data-input="task-routing-policy"
            rows={3}
            maxLength={TASK_ROUTING_LIMITS.maxPolicyChars}
            disabled={controlsDisabled}
            value={policyDraft}
            placeholder={tr('settings.taskRoutingPolicyPlaceholder')}
            onChange={e => setPolicyDraft(e.currentTarget.value)}
          />
          <div className="settings-tr-actions">
            <button
              type="button"
              className="primary"
              data-action="save-task-routing-policy"
              disabled={controlsDisabled || !policyDirty}
              onClick={savePolicy}
            >
              {tr('settings.taskRoutingPolicySave')}
            </button>
            {props.value.enabled ? (
              <a className="settings-tr-open-link" href="#/assign">{tr('settings.taskRoutingOpenPage')} →</a>
            ) : null}
          </div>
        </div>

        <div className="settings-field-row">
          <FieldTitle help={tr('settings.taskRoutingMatcherModeHelp')}>{tr('settings.taskRoutingMatcherMode')}</FieldTitle>
          <DropdownMenu
            className="settings-field-menu"
            ariaLabel={tr('settings.taskRoutingMatcherMode')}
            disabled={controlsDisabled}
            value={matcherModeDraft}
            label={dropdownLabel(modeOptions, matcherModeDraft)}
            options={modeOptions}
            onChange={value => changeMatcherMode(value)}
          />
        </div>

        {matcherModeDraft === 'bot' ? (
          <>
            <div className="settings-field-row">
              <FieldTitle help={tr('settings.taskRoutingMatcherBotHelp')}>{tr('settings.taskRoutingMatcherBot')}</FieldTitle>
              <DropdownMenu
                className="settings-field-menu"
                ariaLabel={tr('settings.taskRoutingMatcherBot')}
                disabled={controlsDisabled}
                searchable
                value={botDraft}
                label={dropdownLabel(botMenuOptions, botDraft)}
                options={botMenuOptions}
                onChange={value => changeMatcherBot(value)}
              />
            </div>
            <div className="settings-field-row">
              <FieldTitle help={tr('settings.taskRoutingMatcherTimeoutHelp')}>{tr('settings.taskRoutingMatcherTimeout')}</FieldTitle>
              <input
                type="number"
                min={Math.ceil(TASK_ROUTING_LIMITS.minMatcherTimeoutMs / 1_000)}
                max={Math.floor(TASK_ROUTING_LIMITS.maxMatcherTimeoutMs / 1_000)}
                step={1}
                className="settings-text-input"
                data-input="task-routing-timeout"
                value={timeoutSecDraft}
                disabled={controlsDisabled}
                onChange={e => setTimeoutSecDraft(e.currentTarget.value)}
                onBlur={commitTimeoutSec}
                onKeyDown={e => { if (e.key === 'Enter') commitTimeoutSec(); }}
              />
            </div>
            {!botDraft ? (
              <p className="hint-warn-inline">{tr('settings.taskRoutingMatcherBotRequired')}</p>
            ) : selectedBotMeta && !selectedBotMeta.oneShotAllowed ? (
              <p className="hint-warn-inline">{tr('settings.taskRoutingMatcherBotOneShotUnsupported')}</p>
            ) : selectedBotMeta && !selectedBotMeta.online ? (
              <p className="settings-subfield-hint">{tr('settings.taskRoutingMatcherBotOffline')}</p>
            ) : null}
          </>
        ) : null}
      </div>
    </>
  );
}

// Move the decimal point of a decimal string by `places` (positive shifts right
// = ×10^places, negative shifts left = ÷10^|places|). Done on the string so the
// typed digits survive binary conversion: `92.3 / 100` lands on the neighboring
// double 0.9229999999999999, and a fixed toPrecision cap would truncate genuine
// precision such as 99.9999999999999 (rounded to 100).
function shiftDecimalPoint(text: string, places: number): string {
  const negative = text.startsWith('-');
  const t = negative ? text.slice(1) : text;
  const dot = t.indexOf('.');
  const intPart = dot === -1 ? t : t.slice(0, dot);
  const fracPart = dot === -1 ? '' : t.slice(dot + 1);
  const digits = intPart + fracPart;
  const dotAt = intPart.length + places;
  let out: string;
  if (dotAt <= 0) out = `0.${'0'.repeat(-dotAt)}${digits}`;
  else if (dotAt >= digits.length) out = `${digits}${'0'.repeat(dotAt - digits.length)}`;
  else out = `${digits.slice(0, dotAt)}.${digits.slice(dotAt)}`;
  return (negative ? '-' : '') + out;
}

// Display a stored fraction as a percent. Start from the exact shortest decimal
// of the double shifted to a percent (no multiplication artifact), then collapse
// only provable binary noise: accept a 15-significant-digit rounding solely when
// it moves the value by at most one ULP. A larger move is real precision the
// user entered and is shown unchanged. Legacy saves can hold division noise
// like 0.9229999999999999 for 92.3%; that is exactly one ULP from 92.3 and is
// cleaned, while 0.999999999999999 (nine ULPs from 1) is preserved.
const memFracToPct = (frac: number): number => {
  const asString = String(frac);
  const pct = /[eE]/.test(asString) ? frac * 100 : Number(shiftDecimalPoint(asString, 2));
  const rounded = Number(pct.toPrecision(15));
  const ulp = Number.EPSILON * 2 ** Math.floor(Math.log2(Math.abs(pct) || 1));
  return Math.abs(rounded - pct) <= ulp ? rounded : pct;
};

// Save a typed percent as a fraction by shifting the decimal string, so no
// precision is capped and no division artifact is introduced.
const memPctToFrac = (draft: string): number => {
  const trimmed = draft.trim();
  // <input type="number"> sanitizes to fixed-point decimal; exponent notation
  // is the only other form and is rare enough for the numeric fallback.
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) return Number(trimmed) / 100;
  return Number(shiftDecimalPoint(trimmed, -2));
};

export function HostOverloadAlertSettingsEditor(props: {
  value: DashboardSettings['hostOverloadAlert'];
  disabled: boolean;
  saving: boolean;
  onSave(
    patch: Partial<Pick<DashboardSettings['hostOverloadAlert'], 'enabled' | 'targetBotAppId' | 'enterLoadRatio' | 'enterMemUsedFrac'>>,
  ): Promise<void> | void;
}) {
  const tr = useT();
  const controlsDisabled = props.disabled || props.saving;
  const botOptions = useMemo(() => [
    { value: '', label: tr('settings.hostOverloadAlertTargetPlaceholder') },
    ...props.value.botOptions.map(bot => ({
      value: bot.larkAppId,
      label: [bot.botName || bot.larkAppId, bot.cliId].filter(Boolean).join(' · '),
    })),
  ], [props.value.botOptions, tr]);
  const selectedBot = props.value.botOptions.find(bot => bot.larkAppId === props.value.targetBotAppId);
  // Always show the target/threshold editor — even in the fresh default state
  // (disabled + no target). Gating it behind enabled||target would deadlock a
  // brand-new install: the dropdown would be hidden AND the toggle disabled
  // (see below), leaving no way to pick a target. The toggle stays disabled
  // until a target is chosen; the editor is how you choose one.
  // Local draft for the threshold inputs so typing doesn't fire a save per keystroke.
  const [loadDraft, setLoadDraft] = useState(String(props.value.enterLoadRatio));
  const storedMemPct = memFracToPct(props.value.enterMemUsedFrac);
  const [memDraft, setMemDraft] = useState(String(storedMemPct));
  useEffect(() => { setLoadDraft(String(props.value.enterLoadRatio)); }, [props.value.enterLoadRatio]);
  useEffect(() => { setMemDraft(String(storedMemPct)); }, [storedMemPct]);

  const commitLoad = () => {
    const n = Number(loadDraft);
    if (isValidEnterLoadRatio(n) && n !== props.value.enterLoadRatio) void props.onSave({ enterLoadRatio: n });
    else setLoadDraft(String(props.value.enterLoadRatio));
  };
  const commitMem = () => {
    const pct = Number(memDraft);
    const frac = memPctToFrac(memDraft);
    if (Number.isFinite(pct) && pct > 0 && pct <= 100 && isValidEnterMemUsedFrac(frac)
      && pct !== storedMemPct) {
      void props.onSave({ enterMemUsedFrac: frac });
    } else {
      setMemDraft(String(storedMemPct));
    }
  };

  return (
    <>
      <ToggleRow
        title={tr('settings.hostOverloadAlert')}
        help={tr('settings.hostOverloadAlertHelp')}
        checked={props.value.enabled}
        disabled={controlsDisabled || (!props.value.enabled && !props.value.targetBotAppId)}
        onChange={value => { void props.onSave({ enabled: value }); }}
      />
      <div className="settings-codex-notifier-details">
          <div className="settings-field-row">
            <FieldTitle help={tr('settings.hostOverloadAlertTargetHelp')}>{tr('settings.hostOverloadAlertTarget')}</FieldTitle>
            <DropdownMenu
              className="settings-field-menu"
              ariaLabel={tr('settings.hostOverloadAlertTarget')}
              disabled={controlsDisabled}
              searchable
              value={props.value.targetBotAppId ?? ''}
              label={dropdownLabel(botOptions, props.value.targetBotAppId ?? '')}
              options={botOptions}
              onChange={value => { void props.onSave({ targetBotAppId: value || null }); }}
            />
          </div>
          {selectedBot?.recipientHint ? (
            <p className="settings-subfield-hint">
              {tr('settings.hostOverloadAlertRecipient', { recipient: selectedBot.recipientHint })}
            </p>
          ) : null}
          <div className="settings-field-row">
            <FieldTitle help={tr('settings.hostOverloadAlertEnterLoadHelp')}>{tr('settings.hostOverloadAlertEnterLoad')}</FieldTitle>
            <input
              type="number" min={0.1} step={0.1} className="settings-text-input"
              value={loadDraft} disabled={controlsDisabled}
              onChange={e => setLoadDraft(e.currentTarget.value)}
              onBlur={commitLoad}
              onKeyDown={e => { if (e.key === 'Enter') commitLoad(); }}
            />
          </div>
          <div className="settings-field-row">
            <FieldTitle help={tr('settings.hostOverloadAlertEnterMemHelp')}>{tr('settings.hostOverloadAlertEnterMem')}</FieldTitle>
            <input
              type="number" min={1} max={100} step="any" className="settings-text-input"
              value={memDraft} disabled={controlsDisabled}
              onChange={e => setMemDraft(e.currentTarget.value)}
              onBlur={commitMem}
              onKeyDown={e => { if (e.key === 'Enter') commitMem(); }}
            />
          </div>
          {!props.value.targetBotAppId ? (
            <p className="hint-warn-inline">{tr('settings.hostOverloadAlertTargetRequired')}</p>
          ) : selectedBot?.recipientConfigured !== true ? (
            <p className="hint-warn-inline">{tr('settings.hostOverloadAlertRecipientMissing')}</p>
          ) : !props.value.targetDaemonOnline ? (
            <p className="hint-warn-inline">{tr('settings.hostOverloadAlertTargetOffline')}</p>
          ) : selectedBot?.recipientVerified !== true ? (
            <p className="hint-warn-inline">{tr('settings.hostOverloadAlertRecipientUnverified')}</p>
          ) : null}
        </div>
    </>
  );
}

export function TimeZoneRow(props: {
  value: string;
  host: string;
  effective: string;
  disabled: boolean;
  onSave(tz: string | null): void;
}) {
  const tr = useT();
  const value = props.value.trim();
  const effective = props.effective || props.value.trim() || props.host;
  const timeZoneOptions = useMemo(() => {
    const zones = value && !COMMON_TIMEZONES.includes(value) ? [value, ...COMMON_TIMEZONES] : COMMON_TIMEZONES;
    return [
      { value: '', label: tr('settings.scheduleTimeZoneHost', { host: props.host }) },
      ...zones.map(zone => ({ value: zone, label: zone })),
    ];
  }, [props.host, tr, value]);

  return (
    <div className="settings-field-row settings-timezone-row">
      <FieldTitle help={tr('settings.scheduleTimeZoneHelp', { host: props.host, effective })}>
        {tr('settings.scheduleTimeZone')}
      </FieldTitle>
      <DropdownMenu
        className="settings-field-menu settings-timezone-menu"
        ariaLabel={tr('settings.scheduleTimeZone')}
        value={value}
        label={dropdownLabel(timeZoneOptions, value)}
        options={timeZoneOptions}
        disabled={props.disabled}
        onChange={next => props.onSave(next === '' ? null : next)}
      />
    </div>
  );
}

/** settings 页的开关行：共享 ToggleRow + 本页的标题样式钩子。 */
function ToggleRow(props: Omit<ComponentProps<typeof BaseToggleRow>, 'TitleComponent' | 'titleClassName'>) {
  return <BaseToggleRow {...props} titleClassName="settings-toggle-title" />;
}

const GROUP_NAME_PREFIX_INPUT_MAX_LENGTH = 32;

/** 定时自动清理空闲会话：开关 + 空闲阈值（自动清理仅 24H/72H/7d/14d/30d；手动清理另有 1H 与全部）+ 检查频率。 */
function SessionCleanupRow(props: {
  value: { archiveCodex?: boolean; enabled: boolean; olderThanHours: IdleCleanupHours; intervalMinutes: number };
  disabled: boolean;
  onSave(patch: { archiveCodex?: boolean; enabled?: boolean; olderThanHours?: IdleCleanupHours; intervalMinutes?: number }): void;
}) {
  const tr = useT();
  const [intervalDraft, setIntervalDraft] = useState(String(props.value.intervalMinutes));
  useEffect(() => setIntervalDraft(String(props.value.intervalMinutes)), [props.value.intervalMinutes]);

  const parsedInterval = Number(intervalDraft);
  const intervalValid = Number.isFinite(parsedInterval) && parsedInterval >= 5 && Number.isInteger(parsedInterval);
  const intervalDirty = intervalValid && Math.floor(parsedInterval) !== props.value.intervalMinutes;

  return (
    <div className="settings-session-cleanup">
      <ToggleRow
        title={tr('settings.sessionCleanupArchiveCodex')}
        help={tr('settings.sessionCleanupArchiveCodexHelp')}
        checked={props.value.archiveCodex === true}
        disabled={props.disabled}
        onChange={value => props.onSave({ archiveCodex: value })}
      />
      <ToggleRow
        title={tr('settings.sessionCleanupEnable')}
        help={tr('settings.sessionCleanupEnableHelp')}
        checked={props.value.enabled}
        disabled={props.disabled}
        onChange={value => props.onSave({ enabled: value })}
      />
      <div className="settings-field-row">
        <FieldTitle help={tr('settings.sessionCleanupOlderThanHelp')}>{tr('settings.sessionCleanupOlderThan')}</FieldTitle>
        <div
          className="idle-cleanup-threshold-options"
          role="radiogroup"
          aria-label={tr('settings.sessionCleanupOlderThan')}
        >
          {IDLE_CLEANUP_HOUR_OPTIONS.map(hours => {
            const active = hours === props.value.olderThanHours;
            return (
              <button
                type="button"
                key={hours}
                className={active ? 'active' : undefined}
                aria-pressed={active ? 'true' : 'false'}
                disabled={props.disabled || !props.value.enabled}
                onClick={() => { if (hours !== props.value.olderThanHours) props.onSave({ olderThanHours: hours }); }}
              >
                {idleCleanupHoursLabel(hours)}
              </button>
            );
          })}
        </div>
      </div>
      <div className="settings-field-row">
        <FieldTitle help={tr('settings.sessionCleanupIntervalHelp')}>{tr('settings.sessionCleanupInterval')}</FieldTitle>
        <input
          type="number"
          min={5}
          step={1}
          inputMode="numeric"
          value={intervalDraft}
          disabled={props.disabled || !props.value.enabled}
          onChange={e => setIntervalDraft(e.currentTarget.value)}
          onBlur={() => {
            if (intervalDirty) props.onSave({ intervalMinutes: Math.floor(parsedInterval) });
            else setIntervalDraft(String(props.value.intervalMinutes));
          }}
          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
        />
      </div>
    </div>
  );
}

function BotLoopBreakerRow(props: {
  value: { enabled: boolean; limit: number };
  disabled: boolean;
  onSave(patch: { enabled?: boolean; limit?: number }): void;
}) {
  const tr = useT();
  const [limitDraft, setLimitDraft] = useState(String(props.value.limit));
  useEffect(() => setLimitDraft(String(props.value.limit)), [props.value.limit]);
  const parsedLimit = Number(limitDraft);
  const limitValid = Number.isSafeInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 10_000;
  const limitDirty = limitValid && parsedLimit !== props.value.limit;
  return (
    <div className="settings-bot-loop-breaker">
      <ToggleRow
        title={tr('settings.botLoopBreaker')}
        help={tr('settings.botLoopBreakerHelp')}
        checked={props.value.enabled}
        disabled={props.disabled}
        dataAction="toggle-bot-loop-breaker"
        onChange={value => props.onSave({ enabled: value })}
      />
      <div className="settings-field-row">
        <FieldTitle help={tr('settings.botLoopBreakerLimitHelp')}>
          {tr('settings.botLoopBreakerLimit')}
        </FieldTitle>
        <input
          type="number"
          min={1}
          max={10000}
          step={1}
          inputMode="numeric"
          value={limitDraft}
          disabled={props.disabled || !props.value.enabled}
          aria-label={tr('settings.botLoopBreakerLimit')}
          onChange={e => setLimitDraft(e.currentTarget.value)}
          onBlur={() => {
            if (limitDirty) props.onSave({ limit: parsedLimit });
            else setLimitDraft(String(props.value.limit));
          }}
          onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
        />
      </div>
    </div>
  );
}

export function GroupNamePrefixRow(props: {  value: string;
  disabled: boolean;
  onSave(value: string): Promise<void> | void;
}) {
  const tr = useT();
  const [draft, setDraft] = useState(props.value);
  useEffect(() => setDraft(props.value), [props.value]);

  const hasVisibleContent = draft.trim().length > 0;
  const valid = draft === '' || hasVisibleContent;
  const dirty = draft !== props.value;
  const submit = () => {
    if (props.disabled || !dirty || !valid) return;
    void props.onSave(draft);
  };

  return (
    <div className="settings-subfield settings-group-prefix-editor">
      <div className="settings-field-row">
        <FieldTitle help={tr('settings.groupNamePrefixHelp')}>{tr('settings.groupNamePrefix')}</FieldTitle>
        <input
          className="settings-text-input"
          type="text"
          value={draft}
          maxLength={GROUP_NAME_PREFIX_INPUT_MAX_LENGTH}
          placeholder={tr('settings.groupNamePrefixPlaceholder')}
          disabled={props.disabled}
          onChange={event => setDraft(event.currentTarget.value)}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submit(); } }}
        />
      </div>
      <p className="settings-subfield-hint" data-group-name-prefix-preview>
        {hasVisibleContent
          ? tr('settings.groupNamePrefixPreview', { name: `${draft}${tr('settings.groupNamePrefixPreviewName')}` })
          : tr('settings.groupNamePrefixDisabled')}
      </p>
      <div className="actions">
        <button
          type="button"
          className="page-primary-action"
          disabled={props.disabled || !dirty || !valid}
          onClick={submit}
        >
          {tr('settings.groupNamePrefixSave')}
        </button>
      </div>
    </div>
  );
}

export function WorktreeRootRow(props: {
  value: string;
  disabled: boolean;
  onSave(value: string): Promise<void> | void;
}) {
  const tr = useT();
  const [draft, setDraft] = useState(props.value);
  useEffect(() => setDraft(props.value), [props.value]);

  const dirty = draft.trim() !== props.value;
  const submit = () => {
    if (props.disabled || !dirty) return;
    void props.onSave(draft.trim());
  };

  return (
    <div className="settings-subfield">
      <div className="settings-field-row">
        <FieldTitle help={tr('settings.worktreeRootHelp')}>{tr('settings.worktreeRoot')}</FieldTitle>
        <input
          className="settings-text-input"
          type="text"
          value={draft}
          placeholder={tr('settings.worktreeRootPlaceholder')}
          disabled={props.disabled}
          onChange={event => setDraft(event.currentTarget.value)}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submit(); } }}
        />
      </div>
      <p className="settings-subfield-hint" data-worktree-root-hint>
        {props.value
          ? tr('settings.worktreeRootCurrent', { path: props.value })
          : tr('settings.worktreeRootDefault')}
      </p>
      <div className="actions">
        <button
          type="button"
          className="page-primary-action"
          disabled={props.disabled || !dirty}
          onClick={submit}
        >
          {tr('settings.worktreeRootSave')}
        </button>
      </div>
    </div>
  );
}

function SidebarLinkDomainsRow(props: {
  value: readonly string[];
  disabled: boolean;
  onSave(value: string[]): Promise<void> | void;
}) {
  const tr = useT();
  const formatted = props.value.join(', ');
  const [draft, setDraft] = useState(formatted);
  useEffect(() => setDraft(formatted), [props.value, formatted]);

  const parsed = draft.split(/[\s,，]+/).map(s => s.trim()).filter(Boolean);
  const dirty = parsed.join(',') !== props.value.join(',');
  const submit = () => {
    if (props.disabled || !dirty) return;
    void props.onSave(parsed);
  };

  return (
    <div className="settings-subfield">
      <div className="settings-field-row">
        <FieldTitle help={tr('settings.sidebarLinkDomainsHelp')}>{tr('settings.sidebarLinkDomains')}</FieldTitle>
        <input
          className="settings-text-input"
          type="text"
          value={draft}
          placeholder={tr('settings.sidebarLinkDomainsPlaceholder')}
          disabled={props.disabled}
          onChange={event => setDraft(event.currentTarget.value)}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submit(); } }}
        />
      </div>
      <div className="actions">
        <button
          type="button"
          className="page-primary-action"
          disabled={props.disabled || !dirty}
          onClick={submit}
        >
          {tr('settings.sidebarLinkDomainsSave')}
        </button>
      </div>
    </div>
  );
}

export function CompiledWikiSettingsRow(props: {
  value: CompiledWikiConfig | null;
  disabled: boolean;
  onSave(value: CompiledWikiConfig | null): Promise<void> | void;
}) {
  const tr = useT();
  const savedRoot = props.value?.root ?? '';
  const savedMaxLines = props.value?.maxIndexLines != null ? String(props.value.maxIndexLines) : '';
  const savedMaxBytes = props.value?.maxIndexBytes != null ? String(props.value.maxIndexBytes) : '';
  const [root, setRoot] = useState(savedRoot);
  const [maxLines, setMaxLines] = useState(savedMaxLines);
  const [maxBytes, setMaxBytes] = useState(savedMaxBytes);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    setRoot(savedRoot);
    setMaxLines(savedMaxLines);
    setMaxBytes(savedMaxBytes);
    setLocalError(null);
  }, [savedRoot, savedMaxLines, savedMaxBytes]);

  const submit = () => {
    if (props.disabled) return;
    const trimmedRoot = root.trim();
    if (!trimmedRoot) {
      setLocalError(tr('settings.compiledWikiInvalidBounds'));
      return;
    }
    let parsedLines: number | undefined;
    if (maxLines.trim() !== '') {
      const n = Number(maxLines.trim());
      if (!Number.isInteger(n) || n < 1 || n > WIKI_L1_HARD_MAX_LINES) {
        setLocalError(tr('settings.compiledWikiInvalidBounds'));
        return;
      }
      parsedLines = n;
    }
    let parsedBytes: number | undefined;
    if (maxBytes.trim() !== '') {
      const n = Number(maxBytes.trim());
      if (!Number.isInteger(n) || n < 1024 || n > WIKI_L1_HARD_MAX_BYTES) {
        setLocalError(tr('settings.compiledWikiInvalidBounds'));
        return;
      }
      parsedBytes = n;
    }
    const next: CompiledWikiConfig = {
      root: trimmedRoot,
      ...(parsedLines !== undefined ? { maxIndexLines: parsedLines } : {}),
      ...(parsedBytes !== undefined ? { maxIndexBytes: parsedBytes } : {}),
    };
    if (!normalizeCompiledWikiConfig(next, { strictBounds: true })) {
      setLocalError(tr('settings.compiledWikiInvalidBounds'));
      return;
    }
    setLocalError(null);
    void props.onSave(next);
  };

  return (
    <div className="settings-subfield">
      <div className="settings-field-row">
        <FieldTitle help={tr('settings.compiledWikiRootHelp')}>{tr('settings.compiledWikiRoot')}</FieldTitle>
        <input
          className="settings-text-input"
          data-input="compiledWiki.root"
          type="text"
          value={root}
          placeholder={tr('settings.compiledWikiRootPlaceholder')}
          disabled={props.disabled}
          onChange={event => { setRoot(event.currentTarget.value); setLocalError(null); }}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submit(); } }}
        />
      </div>
      <div className="settings-field-row">
        <FieldTitle help={tr('settings.compiledWikiMaxLinesHelp')}>{tr('settings.compiledWikiMaxLines')}</FieldTitle>
        <input
          className="settings-text-input"
          data-input="compiledWiki.maxIndexLines"
          type="number"
          min={1}
          max={WIKI_L1_HARD_MAX_LINES}
          step={1}
          value={maxLines}
          placeholder={String(WIKI_L1_HARD_MAX_LINES)}
          disabled={props.disabled}
          onChange={event => { setMaxLines(event.currentTarget.value); setLocalError(null); }}
        />
      </div>
      <div className="settings-field-row">
        <FieldTitle help={tr('settings.compiledWikiMaxBytesHelp')}>{tr('settings.compiledWikiMaxBytes')}</FieldTitle>
        <input
          className="settings-text-input"
          data-input="compiledWiki.maxIndexBytes"
          type="number"
          min={1024}
          max={WIKI_L1_HARD_MAX_BYTES}
          step={1}
          value={maxBytes}
          placeholder={String(WIKI_L1_HARD_MAX_BYTES)}
          disabled={props.disabled}
          onChange={event => { setMaxBytes(event.currentTarget.value); setLocalError(null); }}
        />
      </div>
      <p className="settings-subfield-hint" data-compiled-wiki-hint>
        {props.value
          ? tr('settings.compiledWikiCurrent', { path: props.value.root })
          : tr('settings.compiledWikiDisabled')}
      </p>
      <div className="actions">
        <button
          type="button"
          className="page-primary-action"
          data-action="compiled-wiki-save"
          disabled={props.disabled || !root.trim()}
          onClick={submit}
        >
          {tr('settings.compiledWikiSave')}
        </button>
        {props.value ? (
          <button
            type="button"
            data-action="compiled-wiki-clear"
            disabled={props.disabled}
            onClick={() => { setLocalError(null); void props.onSave(null); }}
          >
            {tr('settings.compiledWikiClear')}
          </button>
        ) : null}
        {localError ? <small className="is-error" data-compiled-wiki-error>{`✗ ${localError}`}</small> : null}
      </div>
    </div>
  );
}

export function SessionTmpRootRow(props: {
  value: string;
  disabled: boolean;
  onSave(value: string): Promise<void> | void;
}) {
  const tr = useT();
  const [draft, setDraft] = useState(props.value);
  useEffect(() => setDraft(props.value), [props.value]);
  const dirty = draft.trim() !== props.value;
  const submit = () => {
    if (props.disabled || !dirty) return;
    void props.onSave(draft.trim());
  };
  return (
    <div className="settings-subfield">
      <div className="settings-field-row">
        <FieldTitle help={tr('settings.sessionTmpRootHelp')}>{tr('settings.sessionTmpRoot')}</FieldTitle>
        <input
          className="settings-text-input"
          data-input="sessionTmpRoot"
          type="text"
          value={draft}
          placeholder={tr('settings.sessionTmpRootPlaceholder')}
          disabled={props.disabled}
          onChange={event => setDraft(event.currentTarget.value)}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submit(); } }}
        />
      </div>
      <p className="settings-subfield-hint" data-session-tmp-root-hint>
        {props.value
          ? tr('settings.sessionTmpRootCurrent', { path: props.value })
          : tr('settings.sessionTmpRootDefault')}
      </p>
      <div className="actions">
        <button type="button" className="page-primary-action" data-action="session-tmp-root-save"
          disabled={props.disabled || !dirty} onClick={submit}>
          {tr('settings.sessionTmpRootSave')}
        </button>
      </div>
    </div>
  );
}

export function SessionTmpIdleMaxDaysRow(props: {
  value: number;
  disabled: boolean;
  onSave(value: number): Promise<void> | void;
}) {
  const tr = useT();
  const [draft, setDraft] = useState(String(props.value));
  useEffect(() => setDraft(String(props.value)), [props.value]);
  const normalized = draft.trim();
  const parsed = Number(normalized);
  const valid = normalized !== '' && Number.isSafeInteger(parsed) && parsed >= 0;
  const dirty = valid && parsed !== props.value;
  const submit = () => {
    if (props.disabled || !dirty) return;
    void props.onSave(parsed);
  };
  return (
    <div className="settings-subfield">
      <div className="settings-field-row">
        <FieldTitle help={tr('settings.sessionTmpIdleMaxDaysHelp')}>{tr('settings.sessionTmpIdleMaxDays')}</FieldTitle>
        <input
          className="settings-text-input"
          data-input="sessionTmpIdleMaxDays"
          type="number"
          min="0"
          step="1"
          value={draft}
          disabled={props.disabled}
          onChange={event => setDraft(event.currentTarget.value)}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submit(); } }}
        />
      </div>
      <p className="settings-subfield-hint" data-session-tmp-idle-hint>
        {props.value > 0
          ? tr('settings.sessionTmpIdleMaxDaysCurrent', { days: props.value })
          : tr('settings.sessionTmpIdleMaxDaysDefault')}
      </p>
      <div className="actions">
        <button type="button" className="page-primary-action" data-action="session-tmp-idle-save"
          disabled={props.disabled || !dirty} onClick={submit}>
          {tr('settings.sessionTmpIdleMaxDaysSave')}
        </button>
      </div>
    </div>
  );
}

/** 从 `location.href` 取当前访问 origin。浏览器最清楚自己是从哪个地址打开的
 *  Dashboard —— 中心化平台的隧道会重写 Host 且不带 X-Forwarded-Host，服务端反而
 *  推不准（见 platform/binding.ts 的注释），所以「一键填入」这颗按钮的价值就在于
 *  用浏览器视角覆盖服务端视角。非浏览器宿主 / URL 解析失败时返回 ''。 */
export function currentBrowserOrigin(): string {
  try {
    if (typeof location === 'undefined' || !location?.href) return '';
    const origin = new URL(location.href).origin;
    // 只认 http(s) origin：opaque origin 会给出 'null'，本地打开的 file:// 页在
    // Chrome 下给出 'file://'——两者填进去都是废值，不如把按钮直接置灰。
    return isValidOAuthRedirectBase(origin) ? origin : '';
  } catch {
    return '';
  }
}

/** 与服务端 `normalizeOAuthRedirectBase` 同一套判定（http(s) origin，不带路径/
 *  query/fragment），只是提前到前端，避免用户点了保存才吃一个 error code。 */
/** Mirrors the server's normalizeHttpProxy: `http://[user:pass@]host[:port]`,
 *  no path / query (the download tunnel dials the proxy over plain HTTP). */
export function isValidHttpProxy(raw: string): boolean {
  const value = raw.trim().replace(/\/+$/, '');
  if (!/^http:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return !!url.hostname && url.pathname === '/' && !url.search && !url.hash;
  } catch {
    return false;
  }
}

/** Brand-scoped OpenAPI origin. Blank clears the user layer; a valid origin is
 *  canonicalized before saving so the returned snapshot and draft converge. */
export function OpenApiBaseUrlRow(props: {
  brand: 'feishu' | 'lark';
  value: string;
  disabled: boolean;
  onSave(value: string): Promise<void> | void;
}) {
  const tr = useT();
  const [draft, setDraft] = useState(props.value);
  useEffect(() => setDraft(props.value), [props.value]);
  let normalized = '';
  let valid = draft === '';
  if (!valid) {
    try { normalized = normalizeOpenApiBaseUrl(draft); valid = true; }
    catch { valid = false; }
  }
  const dirty = valid ? normalized !== props.value : true;
  const submit = () => {
    if (props.disabled || !dirty || !valid) return;
    void props.onSave(normalized);
  };
  const defaultUrl = larkHosts(props.brand).openApi;
  return (
    <div className="settings-subfield" data-open-api-base-url={props.brand}>
      <div className="settings-field-row">
        <FieldTitle>{tr(props.brand === 'lark' ? 'settings.larkOpenApiBaseUrl' : 'settings.feishuOpenApiBaseUrl')}</FieldTitle>
        <input
          className="settings-text-input"
          type="text"
          data-input={`${props.brand}OpenApiBaseUrl`}
          value={draft}
          placeholder={tr('settings.openApiBaseUrlPlaceholder')}
          disabled={props.disabled}
          autoComplete="off"
          spellCheck={false}
          onChange={event => setDraft(event.currentTarget.value)}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submit(); } }}
        />
      </div>
      <p className="settings-subfield-hint">
        {draft === ''
          ? tr('settings.openApiBaseUrlDefault', { url: defaultUrl })
          : valid ? normalized : tr('settings.openApiBaseUrlInvalid')}
      </p>
      <div className="actions">
        <button type="button" className="page-primary-action" data-action={`${props.brand}-open-api-save`}
          disabled={props.disabled || !dirty || !valid} onClick={submit}>
          {tr('settings.openApiBaseUrlSave')}
        </button>
      </div>
    </div>
  );
}

/** Proxy for downloading new botmux binaries from GitHub Releases. */
export function HttpProxyRow(props: {
  value: string;
  disabled: boolean;
  onSave(value: string): Promise<void> | void;
}) {
  const tr = useT();
  const [draft, setDraft] = useState(props.value);
  useEffect(() => setDraft(props.value), [props.value]);

  const trimmed = draft.trim().replace(/\/+$/, '');
  // 空串合法（= 清除配置，退回环境变量）。
  const valid = trimmed === '' || isValidHttpProxy(trimmed);
  const dirty = trimmed !== props.value.trim().replace(/\/+$/, '');
  const submit = () => {
    if (props.disabled || !dirty || !valid) return;
    void props.onSave(trimmed);
  };

  return (
    <div className="settings-subfield settings-http-proxy-editor">
      <div className="settings-field-row">
        <FieldTitle help={tr('settings.httpProxyHelp')}>{tr('settings.httpProxy')}</FieldTitle>
        <input
          className="settings-text-input"
          type="text"
          data-input="httpProxy"
          value={draft}
          placeholder={tr('settings.httpProxyPlaceholder')}
          disabled={props.disabled}
          autoComplete="off"
          spellCheck={false}
          onChange={event => setDraft(event.currentTarget.value)}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submit(); } }}
        />
      </div>
      <p className="settings-subfield-hint" data-http-proxy-hint>
        {trimmed === ''
          ? tr('settings.httpProxyUnset')
          : valid ? tr('settings.httpProxyActive') : tr('settings.httpProxyInvalid')}
      </p>
      <div className="actions">
        <button
          type="button"
          className="page-primary-action"
          data-action="http-proxy-save"
          disabled={props.disabled || !dirty || !valid}
          onClick={submit}
        >
          {tr('settings.httpProxySave')}
        </button>
      </div>
    </div>
  );
}

export function isValidOAuthRedirectBase(raw: string): boolean {
  const value = raw.trim();
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    const url = new URL(value.replace(/\/+$/, ''));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (!url.hostname) return false;
    if (url.username || url.password || url.search || url.hash) return false;
    return url.pathname === '' || url.pathname === '/';
  } catch {
    return false;
  }
}

/** OAuth 回跳基址：手工值与平台自动派生值分开展示，清除时显式选择本机回环。 */
export function OAuthRedirectBaseRow(props: {
  value: string;
  effectiveOAuthRedirectBase: string | null;
  oauthRedirectBaseSource: OAuthRedirectBaseSource;
  platforms?: SettingsPlatformOption[];
  repairBusy?: boolean;
  repairMessage?: StatusMessage;
  onRepair?(): void;
  disabled: boolean;
  onSave(value: string): Promise<void> | void;
}) {
  const tr = useT();
  const automatic = props.oauthRedirectBaseSource === 'platform_auto';
  const displayedValue = automatic ? (props.effectiveOAuthRedirectBase ?? '') : props.value;
  const [draft, setDraft] = useState(displayedValue);
  useEffect(() => setDraft(displayedValue), [props.value, props.effectiveOAuthRedirectBase, props.oauthRedirectBaseSource]);

  // 与服务端同款归一：削尾斜杠。这样「保存的」和「看到的」是同一个串，也不会因为
  // 多一条斜杠让保存按钮永远亮着（服务端存的是削过的）。
  const trimmed = draft.trim().replace(/\/+$/, '');
  // 空串是合法输入（=明确选择本机回环），只有「填了但不是 http(s) origin」才拦。
  const valid = trimmed === '' || isValidOAuthRedirectBase(trimmed);
  // 自动地址只是展示值，不是待保存的手填值；编辑后才允许保存为 manual。
  const dirty = trimmed !== displayedValue.trim().replace(/\/+$/, '');
  const submit = () => {
    if (props.disabled || !dirty || !valid) return;
    void props.onSave(trimmed);
  };
  const useLoopback = () => {
    if (props.disabled) return;
    void props.onSave('');
  };
  const platformOptions = [
    { value: '', label: tr('settings.oauthRedirectBaseSelectPlatform'), disabled: true },
    ...(props.platforms ?? []).map(platform => {
      const states = [
        platform.primary ? tr('settings.oauthRedirectBasePrimaryPlatform') : '',
        platform.running ? '' : tr('settings.oauthRedirectBaseOfflinePlatform'),
      ].filter(Boolean).join(' · ');
      return {
        value: platform.machineBaseUrl,
        label: `${new URL(platform.platformUrl).host} · ${platform.machineId}${states ? ` (${states})` : ''}`,
        hint: tr('settings.oauthRedirectBasePlatformOptionHint', { url: platform.machineBaseUrl }),
      };
    }),
  ];
  const selectedPlatform = platformOptions.some(option => option.value === trimmed) ? trimmed : '';

  return (
    <div className="settings-subfield settings-oauth-redirect-base-editor">
      <div className="settings-field-row">
        <FieldTitle help={tr('settings.oauthRedirectBaseHelp')}>{tr('settings.oauthRedirectBase')}</FieldTitle>
        <input
          className="settings-text-input"
          type="text"
          data-input="oauthRedirectBase"
          value={draft}
          placeholder={tr('settings.oauthRedirectBasePlaceholder')}
          disabled={props.disabled}
          onChange={event => setDraft(event.currentTarget.value)}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submit(); } }}
        />
      </div>
      {(props.platforms?.length ?? 0) > 0 ? (
        <div className="settings-field-row" data-oauth-platform-picker>
          <span>{tr('settings.oauthRedirectBaseBoundPlatforms')}</span>
          <DropdownMenu
            id="settings-oauth-platform-select"
            ariaLabel={tr('settings.oauthRedirectBaseBoundPlatforms')}
            disabled={props.disabled}
            value={selectedPlatform}
            label={dropdownLabel(platformOptions, selectedPlatform)}
            options={platformOptions}
            onChange={value => { if (value) setDraft(value); }}
          />
        </div>
      ) : null}
      <p className="settings-subfield-hint" data-oauth-redirect-base-preview>
        {automatic && !dirty && trimmed
          ? tr('settings.oauthRedirectBasePlatformAuto', { url: `${trimmed}/oauth/callback` })
          : trimmed === ''
            ? tr('settings.oauthRedirectBaseLoopback')
            : valid
              ? tr('settings.oauthRedirectBasePreview', { url: `${trimmed}/oauth/callback` })
              : tr('settings.oauthRedirectBaseInvalid')}
      </p>
      <div className="actions">
        <button
          type="button"
          data-action="oauth-redirect-base-use-current"
          disabled={props.disabled || !currentBrowserOrigin()}
          onClick={() => setDraft(currentBrowserOrigin())}
        >
          {tr('settings.oauthRedirectBaseUseCurrent')}
        </button>
        {automatic ? (
          <button
            type="button"
            data-action="oauth-redirect-base-use-loopback"
            disabled={props.disabled}
            onClick={useLoopback}
          >
            {tr('settings.oauthRedirectBaseUseLoopback')}
          </button>
        ) : null}
        {props.onRepair ? (
          <button
            type="button"
            data-action="oauth-redirect-repair-all"
            disabled={props.disabled || props.repairBusy}
            onClick={() => props.onRepair?.()}
          >
            {props.repairBusy ? tr('settings.oauthRedirectRepairBusy') : tr('settings.oauthRedirectRepairAll')}
          </button>
        ) : null}
        <button
          type="button"
          className="page-primary-action"
          data-action="oauth-redirect-base-save"
          disabled={props.disabled || !dirty || !valid}
          onClick={submit}
        >
          {tr('settings.oauthRedirectBaseSave')}
        </button>
      </div>
      {props.repairMessage ? (
        <p className={props.repairMessage.cls} data-oauth-redirect-repair-message>{props.repairMessage.text}</p>
      ) : null}
    </div>
  );
}

export function AutostartCard(props: {
  canWrite: boolean;
  state: AutostartState | null;
  loading: boolean;
  error: boolean;
  busy: boolean;
  message: StatusMessage;
  onChange(enabled: boolean): void;
  onRetry(): void;
}) {
  const tr = useT();
  let content: ReactNode;

  if (!props.canWrite) {
    content = <p className="hint-warn">{tr('settings.autostartLoginRequired')}</p>;
  } else if (props.loading && !props.state) {
    content = <LoadingState label={tr('settings.autostartLoading')} compact />;
  } else if (props.error && !props.state) {
    content = (
      <>
        <p className="hint-warn">{tr('settings.autostartLoadFailed')}</p>
        <div className="update-actions">
          <button type="button" onClick={props.onRetry}>{tr('settings.autostartRetry')}</button>
        </div>
      </>
    );
  } else if (props.state?.supported === false) {
    content = <p className="hint-warn">{tr('settings.autostartUnsupported')}</p>;
  } else if (props.state) {
    content = (
      <>
        <ToggleRow
          title={tr('settings.autostartToggle')}
          help={tr('settings.autostartHelp')}
          checked={props.state.enabled}
          disabled={props.busy}
          onChange={props.onChange}
        />
        {props.message ? (
          <p className={`oncall-status ${props.message.cls ?? ''}`} role="status" aria-live="polite">
            {props.message.text}
          </p>
        ) : null}
      </>
    );
  } else {
    content = null;
  }

  return <SettingsBlock id="settings-autostart" title={tr('settings.sectionAutostart')}>{content}</SettingsBlock>;
}

export function UpdateCard(props: {
  canWrite: boolean;
  status: UpdateStatus | null;
  statusError: string | null;
  changelog: ReleaseNote[] | null;
  changelogOpen: boolean;
  changelogOk: boolean;
  changelogRateLimited: boolean;
  releasesUrl: string;
  busy: boolean;
  message: StatusMessage;
  onCheck(): void;
  onToggleChangelog(): void;
  onUpdate(): void;
  onForceUpdate?(): void;
  onInstallRelease?(): void;
  onRestart(): void;
}) {
  const tr = useT();
  let inner: React.ReactNode;
  if (!props.canWrite) {
    inner = <p className="hint-warn">{tr('update.loginRequired')}</p>;
  } else if (props.statusError && !props.status) {
    // 首次读取就失败、没有任何缓存快照：只给错误与重试。
    inner = (
      <>
        <p className="hint-warn">{tr('update.checkFailed')}: {props.statusError}</p>
        <div className="update-actions"><button type="button" data-up="check" onClick={props.onCheck}>{tr('update.btnCheck')}</button></div>
      </>
    );
  } else if (!props.status) {
    inner = <LoadingState label={tr('update.loading')} compact />;
  } else {
    const s = props.status;
    // 已有缓存快照但最近一次读取失败（可能由顶部刷新等共享读取触发）：保留
    // 版本、待重启等必要动作，只把更新/回滚按 readFailed fail-closed，并在卡内
    // 显示失败原因与重试入口，不能用纯错误分支把 Restart 一并移除。
    const errorBanner = props.statusError ? (
      <p className="hint-warn" role="alert">{tr('update.checkFailed')}: {props.statusError}</p>
    ) : null;
    // 最近一次状态读取失败时，缓存快照的能力字段可能已过期：所有会改版本的
    // 动作（普通更新、本地更新、强制更新、Install Release）一律禁用，只保留
    // Check（重试）与 Restart（应用已安装版本）。store 失败时已把
    // updateSupported/rollbackSupported 置 false，但本地开发与 source-release
    // 分支不看这两个字段，这里用 statusError 统一兜住。
    const versionActionBlocked = props.statusError !== null;
    // Local-dev: enable the button only when the checkout is a git worktree we
    // can pull; the generic path still requires a supported package manager.
    const updateDisabled = props.busy || versionActionBlocked || s.sourceReleasePending === true
      || (s.localDevInstall ? !s.localDevUpdatable : !s.updateSupported);
    const updateLabel = s.localDevInstall ? tr('update.btnUpdateLocalDev') : tr('update.btnUpdate');
    inner = (
      <>
        {errorBanner}
        <p className="update-version">
          <span>{tr('update.current')}: <strong>v{s.current}</strong></span>{' '}
          <UpdateBadge status={s} />
        </p>
        {s.runningDaemonRestartHint ? <p className="hint-warn">{s.runningDaemonRestartHint}</p> : null}
        {s.sourceReleasePending ? <p className="hint-warn" data-source-release-pending>{tr('update.source_release_restart_required')}</p> : null}
        {s.sourceReleaseBackup && !props.message ? <p className="hint">{tr('update.sourceReleaseBackup', { path: s.sourceReleaseBackup })}</p> : null}
        {!s.node.ok ? <p className="hint-warn">{tr('update.nodeWarn', { version: s.node.version, required: s.node.required })}</p> : null}
        {!s.sourceReleasePending && !s.localDevInstall && !s.updateSupported ? <p className="hint-warn">{tr('update.unsupportedInstall')}</p> : null}
        {s.releaseInstallRequired ? <p className="hint">{tr('update.installReleaseHint')}</p> : null}
        {s.localDevInstall ? <p className="hint">{s.localDevUpdatable ? tr('update.localDevUpdatable') : tr('update.localDev')}</p> : null}
        {s.installs.multiple ? <MultiInstallWarning entries={s.installs.entries} /> : null}
        <div className="update-actions">
          <button type="button" data-up="check" disabled={props.busy} onClick={props.onCheck}>{tr('update.btnCheck')}</button>
          <button type="button" data-up="changelog" disabled={props.busy} onClick={props.onToggleChangelog}>
            {props.changelogOpen ? tr('update.btnChangelogHide') : tr('update.btnChangelog')}
          </button>
          <button type="button" className="page-primary-action" data-up="update" disabled={updateDisabled} onClick={props.onUpdate}>{updateLabel}</button>
          {s.localDevInstall && props.onForceUpdate ? <button type="button" data-up="force-update" disabled={updateDisabled} onClick={props.onForceUpdate}>{tr('update.forceButton')}</button> : null}
          {s.sourceReleaseAvailable && props.onInstallRelease ? <button type="button" data-up="install-release" disabled={props.busy || versionActionBlocked || !s.latest} onClick={props.onInstallRelease}>{tr('update.sourceReleaseButton')}</button> : null}
          <button type="button" data-up="restart" disabled={props.busy} onClick={props.onRestart}>{tr('update.btnRestart')}</button>
        </div>
        {s.localDevInstall && props.onForceUpdate ? <p className="hint-warn">{tr('update.forceHint')}</p> : null}
        {s.sourceReleaseAvailable ? <p className="hint">{tr('update.sourceReleaseHint')}</p> : null}
        {s.cliUpdates?.length ? <CliRuntimeUpdates entries={s.cliUpdates} /> : null}
        {props.changelogOpen ? (
          <ChangelogPanel
            changelog={props.changelog}
            ok={props.changelogOk}
            rateLimited={props.changelogRateLimited}
            releasesUrl={props.releasesUrl}
          />
        ) : null}
        {props.message ? <p className={`oncall-status ${props.message.cls ?? ''}`}>{props.message.text}</p> : null}
      </>
    );
  }
  return (
    <SettingsBlock
      id="settings-update"
      className="settings-update-block"
      title={tr('update.section')}
      titleExtra={props.status?.localDevInstall
        ? <span className="settings-title-note">{props.status.localDevUpdatable ? tr('update.localDevNote') : tr('update.localDev')}</span>
        : props.status && !props.status.sourceReleasePending && !props.status.updateSupported
          ? <span className="settings-title-note">{tr('update.unsupportedInstall')}</span>
          : null}
    >
      {inner}
    </SettingsBlock>
  );
}

export function CliRuntimeUpdates(props: { entries: CliRuntimeUpdateStatus[] }) {
  const tr = useT();
  return (
    <div className="cli-runtime-updates">
      <strong>{tr('update.runtimeTitle')}</strong>
      <ul>
        {props.entries.map(entry => (
          <li key={`${entry.runtimeId ?? entry.cliId}:${entry.binPath}`} className={entry.updateAvailable ? 'is-behind' : ''}>
            <div className="cli-runtime-update-head">
              <span>{entry.displayName ?? entry.cliId}</span>
              {entry.updateAvailable && entry.latest ? (
                <span className="update-badge update-badge-new">
                  {tr('update.runtimeAvailable', { current: entry.current ?? '?', latest: entry.latest })}
                </span>
              ) : !entry.managed ? (
                <span className="hint-warn-inline">{tr('update.runtimeUnmanaged')}</span>
              ) : entry.latest ? (
                <span className="update-badge update-badge-ok">{tr('update.upToDate')}</span>
              ) : (
                <span className="hint-warn-inline">{tr('update.checkUnavailable')}</span>
              )}
            </div>
            <code>{entry.binPath}</code>
            {entry.updateAvailable && entry.updateCommand ? (
              <small>{tr('update.runtimeCommand')}: <code>{entry.updateCommand}</code></small>
            ) : entry.updateAvailable ? (
              <small>{tr('update.runtimeCommandUnknown')}</small>
            ) : null}
          </li>
        ))}
      </ul>
      <p className="settings-help">{tr('update.runtimeHelp')}</p>
    </div>
  );
}

export function UpdateBadge(props: { status: UpdateStatus }) {
  const tr = useT();
  const s = props.status;
  if (!s.latest) return <span className="hint-warn-inline">{tr('update.checkUnavailable')}</span>;
  if (s.latestSource === 'configured-fallback') {
    return s.behind
      ? <span className="update-badge update-badge-new">{tr('update.mirrorNewAvailable', { version: `v${s.latest}` })}</span>
      : <span className="update-badge update-badge-ok">{tr('update.mirrorUpToDate')}</span>;
  }
  return s.behind
    ? <span className="update-badge update-badge-new">{tr('update.newAvailable', { version: `v${s.latest}` })}</span>
    : <span className="update-badge update-badge-ok">{tr('update.upToDate')}</span>;
}

function MultiInstallWarning(props: { entries: InstallEntry[] }) {
  const tr = useT();
  return (
    <div className="hint-warn">
      <p>{tr('update.multiInstallWarn')}</p>
      <ul className="update-install-list">
        {props.entries.map(e => (
          <li key={`${e.binPath}:${e.root}`}>
            <code>{e.binPath}</code>{' → '}{installKindLabel(e.kind, tr)} <small>{e.root}</small>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ChangelogPanel(props: {
  changelog: ReleaseNote[] | null;
  ok: boolean;
  rateLimited: boolean;
  releasesUrl: string;
}) {
  const tr = useT();
  if (props.changelog === null) return <LoadingState label={tr('update.changelogLoading')} compact />;
  if (!props.ok) {
    const reason = props.rateLimited ? tr('update.changelogRateLimited') : tr('update.changelogFailed');
    return (
      <p className="hint-warn-inline">
        {reason}
        {props.releasesUrl ? <> <a href={props.releasesUrl} target="_blank" rel="noopener">{tr('update.changelogViewOnGitHub')}</a></> : null}
      </p>
    );
  }
  if (props.changelog.length === 0) return <p className="empty">{tr('update.changelogEmpty')}</p>;
  return (
    <div className="update-changelog">
      {props.changelog.map(r => {
        const title = r.name && r.name !== `v${r.version}` ? r.name : '';
        const date = r.publishedAt ? new Date(r.publishedAt).toLocaleDateString() : '';
        return (
          <details className="update-release" open key={r.version}>
            <summary>
              <strong>v{r.version}</strong> {title} <small>{date}</small>{' '}
              <a href={r.url} target="_blank" rel="noopener">↗</a>
            </summary>
            <pre className="update-release-body">{r.body || ''}</pre>
          </details>
        );
      })}
    </div>
  );
}

export function renderSettingsPage(root: HTMLElement): PageDisposer {
  return mountReactPage(root, <SettingsPage />);
}
