import { existsSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { dirname, join } from 'node:path';
import { readBotsJsonOrEmpty, writeBotsJsonAtomic, mutateBotsJsonAtomic } from '../setup/bots-store.js';
import { validateBotConfigEntries } from '../setup/bots-config-validation.js';
import { parseBotConfigsFromText } from '../bot-registry.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { resolveDurableConfigMutationPath } from '../utils/durable-config-path.js';
import { logger } from '../utils/logger.js';
import {
  assertUniqueBotProcessNames,
  cloneBotConfig,
  normalizeBotConfig,
  parseBotConfigsJson,
  findInvalidAllowedUserEntries,
  hasOwnerEntry,
} from '../setup/bot-config-editor.js';
import {
  detectUnusableOwnerEntries,
  resolveScannerAllowedUser,
  resolveSessionEmailAllowedUser,
} from '../setup/owner-identity.js';
import { completeRegisteredApp, createRegistrationOptions } from '../setup/registration-manifest.js';
import { tryRegisterApp, type RegisterAppOptions, type RegisterAppResult } from '../setup/register-app.js';
import {
  validateCredentials,
  probeManualBotCapability,
  readCriticalScopesFromApplicationInfo,
  buildRemainingSteps,
  type CredentialValidation,
  type CredentialValidationFailure,
  type CriticalScopeReadbackResult,
  type ManualBotCapabilityProbeResult,
  type RemainingStep,
} from '../setup/verify-permissions.js';
import {
  classifyLarkNetworkError,
  formatLarkSetupFailureFeedback,
  isDeterministicBotCapabilityFailure,
  isNetworkLikeError,
  manualOnboardingErrorCodeForKind,
  sanitizeLarkNetworkDetail,
  sanitizeLarkSetupText,
  sanitizeLarkStructuredDetail,
  type LarkNetworkFailureSubtype,
} from '../setup/lark-setup-feedback.js';
import { resolveCloneAppName, resolveSetupAppName } from '../setup/app-name.js';
import {
  automateOpenPlatformSetup,
  BOT_BASELINE_APP_EVENTS,
  BOT_BASELINE_CALLBACKS,
  buildApprovalConsoleUrl,
  createFeishuOpenPlatformApp,
  readFeishuOpenPlatformAppCredential,
  listFeishuOpenPlatformApps,
  deferredScopesToBuckets,
  inspectCachedFeishuOpenPlatformSession,
  withOpenPlatformAppLock,
  mergeDeferredApprovalScopes,
  resolveNextPersistedApprovalDeferredScopes,
  type ApprovalDeferredScopeBuckets,
  type CreateFeishuOpenPlatformAppOptions,
  type CreateFeishuOpenPlatformAppResult,
  type ReadFeishuOpenPlatformAppCredentialOptions,
  type FeishuOpenPlatformAppListResult,
  type DeferredApprovalScope,
  type FeishuOpenPlatformSessionInspectionResult,
  type FeishuWebSessionIdentity,
  type OpenPlatformAutomationOptions,
  type OpenPlatformAutomationResult,
} from '../setup/open-platform-automation.js';
import type { CliId } from '../adapters/cli/types.js';
import type { Brand } from '../im/lark/lark-hosts.js';
import { validateCliLaunchModeConfig } from '../core/cli-launch-mode.js';
import { resolveBotmuxConfigDir } from '../core/config-dir.js';
import { writeScopeImportFile } from '../utils/lark-scope-catalog.js';
import { errorMessage } from '../utils/error-message.js';
import { buildLocalBotRecord, reallocateLocalBotId } from '../setup/local-bot.js';
import { checkCliAvailability } from '../setup/cli-availability.js';
import { validateNewBotWorkingDir } from '../core/working-dir.js';
import { invalidWorkingDirs } from '../utils/working-dir.js';
import {
  HostedEnrollmentError,
  type HostedBotEnrollmentRequest,
  type HostedBotEnrollmentResult,
  type HostedEnrollmentLocalOptions,
  type HostedMachineClaim,
} from '../im/lark/hosted/hosted-enrollment.js';
import type { LarkTransportConfig } from '../im/lark/hosted/transport-config.js';

// Static default-imports of qrcode-terminal's vendored QRCode class (its public
// API only prints to a terminal; we need the low-level class to render a QR into
// a data structure). Explicit `.js` file specifiers — NOT `createRequire(...)`
// with a bare dir path — so `bun build --compile` traces and EMBEDS them into
// the single-file binary. The old dynamic require left them unbundled, and the
// compiled dashboard crashed at runtime with "Cannot find module
// 'qrcode-terminal/vendor/QRCode' from /$bunfs/…". Both files are `module.exports
// = …` CJS; ESM default-import interop gives the export on both Node and Bun.
import QRCode from 'qrcode-terminal/vendor/QRCode/index.js';
import QRErrorCorrectLevel from 'qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js';

export const MANUAL_FEISHU_APP_ID_RE = /^cli_[A-Za-z0-9]{1,64}$/;
export const MANUAL_APP_SECRET_MAX_LENGTH = 256;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export class DuplicateAppIdError extends Error {
  readonly code = 'DUPLICATE_APP_ID' as const;
  constructor(readonly appId: string) {
    super(`应用 ${appId} 已存在于 bots.json 中，请勿重复添加。`);
    this.name = 'DuplicateAppIdError';
  }
}

export class InvalidBotsJsonError extends Error {
  readonly code = 'INVALID_BOTS_JSON' as const;
  constructor(message: string) {
    super(message);
    this.name = 'InvalidBotsJsonError';
  }
}

class OnboardingCancelledError extends Error {
  readonly code = 'ONBOARDING_CANCELLED' as const;
  constructor() {
    super('已取消本次添加');
    this.name = 'OnboardingCancelledError';
  }
}

export type CancelBotOnboardingResult =
  | { ok: true; job: BotOnboardingSnapshot }
  | {
      ok: false;
      error: 'unknown_onboarding_job' | 'already_completed' | 'not_cancellable';
      job?: BotOnboardingSnapshot;
      message?: string;
    };

/** Validate a candidate bots.json array against BOTH the pure validator AND the real daemon loader (`parseBotConfigsFromText`). */
function assertBotsArrayValidForDaemon(entries: unknown): void {
  const validation = validateBotConfigEntries(entries);
  if (!validation.ok) {
    throw new InvalidBotsJsonError(validation.message);
  }
  try {
    parseBotConfigsFromText(JSON.stringify(entries));
  } catch (err) {
    throw new InvalidBotsJsonError(err instanceof Error ? err.message : String(err));
  }
}

/** Exact JSON-record equality shared by manual/local/generic uncertain-commit reconciliation. */
function sameBotRecord(candidate: unknown, expected: Record<string, any>): boolean {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
  try {
    // bots.json is JSON, so compare the value that would actually be persisted:
    // object key order and optional undefined fields do not create false drift,
    // while nested env/sandbox and every scalar/array value remain significant.
    const canonical = (value: unknown) => JSON.parse(JSON.stringify(value));
    return isDeepStrictEqual(canonical(candidate), canonical(expected));
  } catch {
    return false;
  }
}

/** Fail closed if `bots.json` exists on disk and is malformed, non-array, unreadable, or rejected by the daemon loader. */
export function assertBotsJsonValidOrAbsent(botsJsonPath: string): void {
  if (!existsSync(botsJsonPath)) return;
  let parsed: unknown;
  try {
    parsed = parseBotConfigsJson(readFileSync(botsJsonPath, 'utf-8'), botsJsonPath);
  } catch (err) {
    throw new InvalidBotsJsonError(err instanceof Error ? err.message : String(err));
  }
  assertBotsArrayValidForDaemon(parsed);
}

export function isValidManualAppSecret(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MANUAL_APP_SECRET_MAX_LENGTH && !CONTROL_CHAR_RE.test(trimmed);
}

export type BotOnboardingStatus =
  | 'starting'
  | 'waiting_for_scan'
  | 'verifying'
  // 正在自动配置开放平台权限 (导入 scope / redirect / 发版).
  | 'configuring_permissions'
  // 网页补配需要 owner 确认。
  | 'waiting_for_platform_scan'
  // 扫码人身份无法被新 app 验证 → 不落盘空 allowedUsers 的开放 bot, 等用户在
  // Dashboard 手动填写并通过校验的 owner 后才进入 completed (fail-closed).
  | 'needs_owner'
  // 应用/owner/权限进度均保留，只缺平台绑定或一次性托管接入；重试绝不重建应用。
  | 'needs_hosted_enrollment'
  | 'completed'
  | 'failed';

/** 开放平台权限自动配置结果, 供前端展示成功摘要或手动兜底步骤. */
export interface BotOnboardingPermission {
  ok: boolean;
  /** 成功导入的权限数 */
  scopeCount?: number;
  /** 当前租户目录里没有、被跳过的权限数 */
  skippedScopeCount?: number;
  /** 已提交发布的版本号 */
  versionId?: string;
  /** 提交后回读仍是草稿或状态未知；有值时不能显示「已可使用 / 已提交发布」。 */
  versionWarning?: string;
  /** 部分权限注册失败的告警 */
  scopeWarning?: string;
  eventWarning?: string;
  /** Exact same-session event mode ACK for MOSA-managed activation. */
  eventMode?: number;
  /** Exact baseline event + callback count ACK for MOSA-managed activation. */
  verifiedEventCount?: number;
  /**
   * redirect 白名单是否写成功。**独立于 ok**：权限/发版全绿但白名单没写上时，这个
   * bot 一点授权就 20029（群聊模式 / 会话群标签 / `/login` 全都用不了），前端必须
   * 能把这一步单独讲出来，不能被一句「权限配置完成」盖过去。
   */
  redirectConfigured?: boolean;
  /** redirect 白名单未配置成功的原因。 */
  redirectWarning?: string;
  /**
   * 版本已提交，但停在「审核中」等企业管理员审批（自动化提交后回读得到的事实）。审核通过前
   * 新权限不生效——前端要明确说「在等审核」，否则用户会以为 botmux 卡住了。
   */
  versionPendingReview?: boolean;
  /** 停在审核中的版本号（形如 1.0.1）。 */
  pendingReviewAppVersion?: string;
  /** 审批预判里的真人审批人（拿得到时）。 */
  approvalHumanApprovers?: string[];
  /** 注册/配置时因触发企业管理员审批而自动跳过的权限列表（供前端提示用户按需手动开通）。 */
  approvalDeferredScopes?: DeferredApprovalScope[];
  /** 为避开企业审批而自动关闭了应用的刷新 user_access_token 开关。 */
  approvalDisabledRefreshToken?: boolean;
  /** 初始预判命中人工审批时的审批人列表（用于向用户解释为何跳过了上述权限）。 */
  approvalInitialApprovers?: string[];
  /** 开放平台权限管理页深链（供用户按需手动勾选并提交审批）。 */
  approvalConsoleUrl?: string;
  /** 失败原因 / 信息 (失败时给出手动步骤) */
  reason?: string;
  message?: string;
}

export interface BotOnboardingSnapshot {
  id: string;
  status: BotOnboardingStatus;
  createdAt: number;
  updatedAt: number;
  // 建应用扫码（Feishu 主路径仅此一个二维码）
  qrUrl?: string;
  qrDataUrl?: string;
  expireAt?: number;
  // 显式兼容模式的开放平台登录扫码；主路径不会出现。
  platformQrDataUrl?: string;
  /** Exact second Open Platform QR was observed as scanned by Feishu polling. */
  platformQrScanConfirmedAt?: number;
  /** 自动配置进度文案 (来自 automation onStatus) */
  permissionStatusMsg?: string;
  appId?: string;
  appName?: string;
  registrationMode?: 'sdk' | 'web' | 'compat' | 'local' | 'manual';
  appSource?: 'create' | 'existing';
  accessMode?: 'auto' | 'hosted' | 'direct';
  keylessTspRequired?: boolean;
  hostedBotId?: string;
  transportMode?: 'direct' | 'hosted';
  /** Short-lived same-origin platform SSO handoff; cleared after apply. */
  hostedHandoffUrl?: string;
  hostedClaimExpiresAt?: string;
  /** Existing onboarding job whose exact App permission setup is being resumed. */
  recoveryOfJobId?: string;
  /** Monotonic permission-recovery attempt within the same immutable target lineage. */
  recoveryAttempt?: number;
  /** Exact terminal/interrupted recovery attempt that authorized this fresh QR. */
  previousRecoveryJobId?: string;
  brand?: 'feishu' | 'lark';
  // 实际写入的 CLI / 工作目录, 供前端完成页回显
  cliId?: string;
  workingDir?: string;
  addedBotIndex?: number;
  /**
   * 新 bot 是否已自动上线（`botmux start-bot`，无需整组 botmux restart）。
   * true = 已拉起单个 daemon 进程并开始收飞书消息；false = 尝试失败（回退到
   * 「请重启」提示）；undefined = 未尝试（无 startBotLive 注入，如单测）。
   */
  liveStarted?: boolean;
  /** 自动上线的诊断信息（成功给进程名，失败给原因），供前端提示。 */
  liveStartMessage?: string;
  /** Managed recovery stopped the exact existing daemon before issuing a fresh owner QR. */
  liveStopped?: boolean;
  /** Exact single-bot stop diagnostic. */
  liveStopMessage?: string;
  /**
   * MOSA-managed onboarding only: the bot remains present in the private
   * configuration for exact permission recovery but is excluded from daemon
   * registration until every critical scope is observable.
   */
  activationPending?: boolean;
  /** A durable exact-daemon stop is required before recovery can proceed. */
  activationDeactivating?: boolean;
  /** A durable activation ledger exists but the config marker is not yet final. */
  activationCommitting?: boolean;
  /** The caller explicitly requires the critical-scope activation gate. */
  criticalScopeActivationRequired?: boolean;
  permission?: BotOnboardingPermission;
  /** 自动配置失败时的手动权限步骤 (深链) */
  remainingSteps?: RemainingStep[];
  /**
   * needs_owner 时的预填建议：创建应用所用 Web session 的账号邮箱。前端已在表单
   * 顶部展示过该邮箱，不算新增暴露；仅当自动确认失败需要用户复核时给出。
   */
  suggestedOwner?: string;
  error?: string;
  message?: string;
  /** Sanitized technical detail (e.g. Feishu API reason + code or HTTP status), never secrets/tokens/proxy URLs. */
  errorDetail?: string;
  apiCode?: number;
  networkSubtype?: LarkNetworkFailureSubtype;
  httpStatus?: number;
  posixCode?: string;
  nonJsonResponse?: boolean;
  /** Non-deterministic bot-info probe warning while setup still completes. */
  botCapabilityWarning?: BotCapabilityProbeWarning;
}

export interface BotCapabilityProbeWarning {
  error: string;
  detail?: string;
  apiCode?: number;
  networkSubtype?: LarkNetworkFailureSubtype;
  httpStatus?: number;
  posixCode?: string;
  nonJsonResponse?: boolean;
}

/** 调用方 (dashboard) 已校验过的表单输入: CLI / 工作目录 / model. */
export interface BotOnboardingInput {
  /** 飞书应用名称；普通创建留空生成 botmux-N，克隆留空生成 源名称-copy-时间戳。 */
  appName?: string;
  cloneSourceAppId?: string;
  /** 默认 Feishu 单码主路径；compat 是 SDK 兼容模式；sdk 是官方注册清单（仅显式传入）；local 不创建飞书应用；manual 手动填入已有飞书/Lark App ID 与 Secret。 */
  registrationMode?: 'sdk' | 'web' | 'compat' | 'local' | 'manual';
  /** Web existing-app flow; absent preserves create-new behavior for legacy clients. */
  appSource?: 'create' | 'existing';
  existingAppId?: string;
  accessMode?: 'auto' | 'hosted' | 'direct';
  /** manual 模式：租户品牌（feishu | lark），默认 feishu。 */
  brand?: Brand;
  /** manual 模式：已有飞书/Lark 应用的 App ID（cli_...）。 */
  appId?: string;
  /** manual 模式：已有飞书/Lark 应用的 App Secret（绝不进入 snapshot/日志）。 */
  appSecret?: string;
  /** manual 模式：应用 owner 白名单（邮箱/手机号/on_/ou_），经目标应用校验后落盘。 */
  allowedUsers?: string[];
  /**
   * reuse: 使用表单已展示并确认的身份，缓存失效时不静默弹码；
   * qr: 用户明确选择首次登录/更换账号，强制生成新二维码。
   */
  sessionMode?: 'reuse' | 'qr';
  expectedIdentity?: Pick<FeishuWebSessionIdentity, 'userId' | 'tenantId'>;
  cliId?: CliId;
  /** 通用启动前缀（如 "aiden x claude"）；aiden×* 选项解析所得，普通 CLI 为空。 */
  wrapperCli?: string;
  cliLaunchMode?: 'forge-traex';
  workingDir?: string;
  /**
   * 新话题工作目录模式：'fixed' → 落 defaultWorkingDir（直接启动、不弹卡片）；
   * 'card' → 落 workingDir（仓库选择卡片的扫描根）。缺省按 'card' 处理——
   * 老前端 / 脚本不带该字段时行为不变；新 Web 表单默认发 'fixed'（推荐）。
   */
  dirMode?: 'fixed' | 'card';
  model?: string;
  /**
   * 飞书开放平台卡审批时是否草稿态自动二分避开需审权限（默认 true；false 关闭并落盘到 bots.json）。
   */
  autoAvoidApproval?: boolean;
  /**
   * MOSA-managed onboarding only. When true, a bot with incomplete critical
   * scope readback is persisted as activation-pending and cannot be loaded by
   * a daemon. The exact permission-recovery job clears the marker and starts
   * the bot only after all critical scopes are readable.
   */
  requireCriticalScopesBeforeActivation?: boolean;
}

type RegisterAppFn = (opts?: RegisterAppOptions) => Promise<RegisterAppResult>;
type CreateAppFn = (opts: CreateFeishuOpenPlatformAppOptions) => Promise<CreateFeishuOpenPlatformAppResult>;
type ReadExistingAppFn = (opts: ReadFeishuOpenPlatformAppCredentialOptions) => Promise<CreateFeishuOpenPlatformAppResult>;
type ListExistingAppsFn = () => Promise<FeishuOpenPlatformAppListResult>;
type InspectSessionFn = () => Promise<FeishuOpenPlatformSessionInspectionResult>;
type ValidateCredentialsFn = (
  appId: string,
  appSecret: string,
  brand?: 'feishu' | 'lark',
) => Promise<CredentialValidation | { ok: true }>;
type ProbeBotCapabilityFn = (
  appId: string,
  appSecret: string,
  brand: 'feishu' | 'lark',
  opts: { tenantAccessToken: string; signal?: AbortSignal },
) => Promise<ManualBotCapabilityProbeResult>;
type AutomateOpenPlatformFn = (opts: OpenPlatformAutomationOptions) => Promise<OpenPlatformAutomationResult>;
type VerifyCriticalScopesFn = (
  appId: string,
  appSecret: string,
  brand: 'feishu' | 'lark',
  opts?: { larkTransport?: LarkTransportConfig },
) => Promise<CriticalScopeReadbackResult>;
type ApplyHostedEnrollmentFn = (
  request: HostedBotEnrollmentRequest,
  local?: HostedEnrollmentLocalOptions,
) => Promise<HostedBotEnrollmentResult>;
type RunBotsMutation = <T>(mutation: () => T | Promise<T>) => Promise<T>;

const MANAGED_VERIFIED_EVENT_COUNT = BOT_BASELINE_APP_EVENTS.length + BOT_BASELINE_CALLBACKS.length;

function hasExactManagedAutomationAck(result: OpenPlatformAutomationResult): boolean {
  return result.ok
    && result.eventMode === 4
    && result.verifiedEventCount === MANAGED_VERIFIED_EVENT_COUNT
    && typeof result.versionId === 'string'
    && result.versionId.trim().length > 0;
}

type ManagedActivationState =
  | 'initial_scope_propagation_pending'
  | 'scope_propagation_pending'
  | 'activation_committing'
  | 'completed';

function hasExactManagedPermissionAck(permission: BotOnboardingPermission | undefined): boolean {
  return permission?.eventMode === 4
    && permission.verifiedEventCount === MANAGED_VERIFIED_EVENT_COUNT
    && typeof permission.versionId === 'string'
    && permission.versionId.trim().length > 0;
}

function managedActivationStateForSnapshot(
  job: BotOnboardingSnapshot,
): ManagedActivationState | undefined {
  if (
    job.criticalScopeActivationRequired !== true
    || !job.appId
    || !job.workingDir
    || job.platformQrScanConfirmedAt === undefined
    || !hasExactManagedPermissionAck(job.permission)
  ) {
    return undefined;
  }
  if (
    job.status === 'failed'
    && job.recoveryOfJobId
    && job.error === 'permission_recovery_failed'
    && job.permission?.ok === false
    && job.permission.reason === 'scope_mapping_failed'
  ) {
    return 'scope_propagation_pending';
  }
  if (
    job.status === 'completed'
    && job.permission?.ok === true
    && job.activationPending === true
    && job.activationCommitting === true
  ) {
    return 'activation_committing';
  }
  if (
    job.status === 'completed'
    && job.permission?.ok === true
    && job.activationPending === true
  ) {
    return 'initial_scope_propagation_pending';
  }
  if (
    job.status === 'completed'
    && job.permission?.ok === true
    && job.activationPending !== true
    && job.liveStarted === true
  ) {
    return 'completed';
  }
  return undefined;
}

function isExactManagedActivationMarker(
  value: unknown,
  appId: string,
  jobId?: string,
): boolean {
  return !!value
    && typeof value === 'object'
    && !Array.isArray(value)
    && (value as Record<string, unknown>).appId === appId
    && typeof (value as Record<string, unknown>).jobId === 'string'
    && (jobId === undefined || (value as Record<string, unknown>).jobId === jobId);
}

function managedActivationMarker(
  bot: unknown,
): { phase: 'deactivating' | 'starting' | 'committed'; appId: string; jobId: string } | undefined {
  if (!bot || typeof bot !== 'object' || Array.isArray(bot)) return undefined;
  const record = bot as Record<string, unknown>;
  const appId = typeof record.larkAppId === 'string' ? record.larkAppId : '';
  const markers = ([
    ['deactivating', record.activationDeactivating],
    ['starting', record.activationStarting],
    ['committed', record.activationCommitted],
  ] as const).filter(([, value]) => value !== undefined);
  if (markers.length !== 1) return undefined;
  const [phase, value] = markers[0];
  if (!isExactManagedActivationMarker(value, appId)) return undefined;
  return {
    phase,
    appId,
    jobId: (value as Record<string, unknown>).jobId as string,
  };
}

export interface BotOnboardingManagerOptions {
  botsJsonPath: string;
  /**
   * needs_owner 的私有恢复文件。默认与 bots.json 同目录，权限固定 0600；仅用于
   * Dashboard 进程重启后继续完成已经创建、但尚未写入 bots.json 的应用。
   */
  pendingStorePath?: string;
  /** Private, secret-free recovery lineage used to turn restart into a fresh owner QR. */
  permissionRecoveryStorePath?: string;
  /** 显式网页创建和受管 onboarding 使用。 */
  createApp?: CreateAppFn;
  readExistingApp?: ReadExistingAppFn;
  listExistingApps?: ListExistingAppsFn;
  inspectSession?: InspectSessionFn;
  /** 官方注册接口。 */
  registerApp?: RegisterAppFn;
  validateCredentials?: ValidateCredentialsFn;
  probeBotCapability?: ProbeBotCapabilityFn;
  detectUnusableOwners?: typeof detectUnusableOwnerEntries;
  automateOpenPlatform?: AutomateOpenPlatformFn;
  completeRegisteredApp?: typeof completeRegisteredApp;
  verifyCriticalScopes?: VerifyCriticalScopesFn;
  /**
   * A single complete application-info response is not an activation ACK:
   * Feishu permission propagation can briefly expose an incomplete or stale
   * view after the owner scan. Require consecutive complete observations
   * before removing activationPending.
   */
  criticalScopeStableReads?: number;
  /** Maximum bounded application-info observations for the stable gate. */
  criticalScopeMaxAttempts?: number;
  /** Delay between stable-gate observations. Tests may set this to zero. */
  criticalScopePollIntervalMs?: number;
  renderQrDataUrl?: (url: string) => string;
  now?: () => number;
  /**
   * Bring the just-persisted bot online without a fleet-wide restart. Wired in
   * the dashboard to spawn `botmux start-bot <appId>`: the new daemon
   * self-registers, opens its Feishu WSClient long-connection, and publishes a
   * descriptor the dashboard auto-discovers — so a newly added bot works with no
   * `botmux restart`. Best-effort: a rejection/`ok:false` just falls back to the
   * restart hint. Omitted in tests → onboarding behaves as before (persist only,
   * `liveStarted` stays undefined).
   */
  startBotLive?: (appId: string) => Promise<{ ok: boolean; message?: string }>;
  /** Stop only the exact existing bot before a managed permission recovery QR. */
  stopBotLive?: (appId: string) => Promise<{ ok: boolean; message?: string }>;
  /**
   * Serialize every bots.json read-modify-write through the deployment's
   * durable config coordinator. Tests and non-primary callers may omit it.
   */
  runBotsMutation?: RunBotsMutation;
  /** Platform onboard + local apply, with an owner-bearing createBot kept off the public request. */
  applyHostedEnrollment?: ApplyHostedEnrollmentFn;
  /** Create a short-lived platform SSO claim. No Secret is sent to the platform. */
  createHostedHandoff?: (appId: string) => Promise<HostedMachineClaim>;
  /** Test seam ONLY: where the manual scope import file is written. Production uses `~/.botmux`. */
  scopeImportDir?: string;
}

export interface BotOnboardingJob {
  id: string;
  done: Promise<void>;
}

interface PersistedPendingOnboardingJob {
  snapshot: BotOnboardingSnapshot;
  bot: Record<string, any>;
}

interface PersistedPendingOnboardingStore {
  version: 1;
  jobs: PersistedPendingOnboardingJob[];
}

export type StartPermissionRecoveryResult =
  | { ok: true; job: BotOnboardingJob }
  | {
      ok: false;
      error:
        | 'permission_recovery_target_missing'
        | 'permission_recovery_target_ambiguous'
        | 'permission_recovery_target_invalid'
        | 'permission_recovery_state_unavailable';
    };

export type CompleteScopePropagationResult =
  | { ok: true }
  | {
      ok: false;
      error:
        | 'permission_recovery_target_missing'
        | 'permission_recovery_target_ambiguous'
        | 'permission_recovery_target_invalid'
        | 'permission_recovery_scopes_pending'
        | 'permission_recovery_activation_failed'
        | 'permission_recovery_state_unavailable';
    };

export type BotOnboardingSessionStatus =
  | { status: 'ready'; source: string; identity: FeishuWebSessionIdentity }
  | { status: 'scan_required'; reason?: string };

function svgEscape(value: string): string {
  return value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

export function renderQrSvgDataUrl(value: string): string {
  const qrcode = new QRCode(-1, QRErrorCorrectLevel.L);
  qrcode.addData(value);
  qrcode.make();

  const moduleCount = qrcode.getModuleCount();
  const quiet = 4;
  const size = moduleCount + quiet * 2;
  const rects: string[] = [];
  for (let row = 0; row < moduleCount; row++) {
    for (let col = 0; col < moduleCount; col++) {
      if (qrcode.modules[row][col]) {
        rects.push(`<rect x="${col + quiet}" y="${row + quiet}" width="1" height="1"/>`);
      }
    }
  }
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR code">`,
    `<title>${svgEscape(value)}</title>`,
    `<rect width="${size}" height="${size}" fill="#fff"/>`,
    `<g fill="#111">${rects.join('')}</g>`,
    '</svg>',
  ].join('');
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

export class BotOnboardingManager {
  private readonly jobs = new Map<string, BotOnboardingSnapshot>();
  private readonly cancelledJobs = new Set<string>();
  private readonly committedJobs = new Set<string>();
  // Refcount of platform apply calls still unresolved per onboarding job.
  // A status poll must not finalize the job (and delete the owner draft) while
  // an apply is between commit and lifecycle settlement; a later start failure
  // rolls the row back and the draft must survive for retry.
  private readonly hostedApplyInFlight = new Map<string, number>();
  private readonly jobAbortControllers = new Map<string, AbortController>();
  // needs_owner 状态下「待落盘」的 bot 配置（含 secret）——故意不写进 bots.json,
  // 避免在 owner 确认前就有一个空 allowlist 的可启动 bot 留在磁盘上（重启即 fail-open）。
  // 也不放进 jobs 快照（那个会序列化给前端、会泄漏 secret）。owner 校验通过后才 append。
  private readonly pendingBots = new Map<string, Record<string, any>>();
  private readonly createApp: CreateAppFn;
  private readonly readExistingApp: ReadExistingAppFn;
  private readonly listApps: ListExistingAppsFn;
  private readonly inspectSession: InspectSessionFn;
  private readonly registerApp: RegisterAppFn;
  private readonly validateCredentials: ValidateCredentialsFn;
  private readonly probeBotCapability?: ProbeBotCapabilityFn;
  private readonly detectUnusableOwners: typeof detectUnusableOwnerEntries;
  private readonly automateOpenPlatform: AutomateOpenPlatformFn;
  private readonly completeRegisteredApp: typeof completeRegisteredApp;
  private readonly verifyCriticalScopes: VerifyCriticalScopesFn;
  private readonly criticalScopeStableReads: number;
  private readonly criticalScopeMaxAttempts: number;
  private readonly criticalScopePollIntervalMs: number;
  private readonly renderQrDataUrl: (url: string) => string;
  private readonly now: () => number;
  private readonly startBotLive?: (appId: string) => Promise<{ ok: boolean; message?: string }>;
  private readonly pendingStorePath: string;
  private readonly stopBotLive?: (appId: string) => Promise<{ ok: boolean; message?: string }>;
  private readonly permissionRecoveryStorePath: string;
  private readonly runBotsMutation: RunBotsMutation;
  private readonly applyHostedEnrollmentFn?: ApplyHostedEnrollmentFn;
  private readonly createHostedHandoff?: (appId: string) => Promise<HostedMachineClaim>;
  private readonly scopePropagationFlights = new Map<string, Promise<CompleteScopePropagationResult>>();
  private activationStartupReconciliation: Promise<void> = Promise.resolve();
  private permissionRecoveryStateError?: string;
  private readonly opts: BotOnboardingManagerOptions;

  constructor(opts: BotOnboardingManagerOptions) {
    this.opts = {
      ...opts,
      get botsJsonPath() { return resolveDurableConfigMutationPath(opts.botsJsonPath); },
    };
    this.createApp = opts.createApp ?? createFeishuOpenPlatformApp;
    this.readExistingApp = opts.readExistingApp ?? readFeishuOpenPlatformAppCredential;
    this.listApps = opts.listExistingApps ?? (() => listFeishuOpenPlatformApps());
    this.inspectSession = opts.inspectSession ?? (() => inspectCachedFeishuOpenPlatformSession());
    this.registerApp = opts.registerApp ?? tryRegisterApp;
    this.validateCredentials = opts.validateCredentials ?? validateCredentials;
    this.probeBotCapability = opts.probeBotCapability;
    this.detectUnusableOwners = opts.detectUnusableOwners ?? detectUnusableOwnerEntries;
    this.automateOpenPlatform = opts.automateOpenPlatform ?? automateOpenPlatformSetup;
    this.completeRegisteredApp = opts.completeRegisteredApp ?? completeRegisteredApp;
    this.verifyCriticalScopes = opts.verifyCriticalScopes ?? readCriticalScopesFromApplicationInfo;
    this.criticalScopeStableReads = Number.isInteger(opts.criticalScopeStableReads)
      && (opts.criticalScopeStableReads ?? 0) > 0
      ? opts.criticalScopeStableReads!
      : 3;
    const configuredMaxAttempts = Number.isInteger(opts.criticalScopeMaxAttempts)
      && (opts.criticalScopeMaxAttempts ?? 0) > 0
      ? opts.criticalScopeMaxAttempts!
      : 12;
    this.criticalScopeMaxAttempts = Math.max(
      this.criticalScopeStableReads,
      configuredMaxAttempts,
    );
    this.criticalScopePollIntervalMs = Number.isInteger(opts.criticalScopePollIntervalMs)
      && (opts.criticalScopePollIntervalMs ?? -1) >= 0
      ? opts.criticalScopePollIntervalMs!
      : 5_000;
    this.renderQrDataUrl = opts.renderQrDataUrl ?? renderQrSvgDataUrl;
    this.now = opts.now ?? (() => Date.now());
    this.startBotLive = opts.startBotLive;
    this.pendingStorePath = opts.pendingStorePath ?? `${opts.botsJsonPath}.onboarding-pending.json`;
    this.stopBotLive = opts.stopBotLive;
    this.permissionRecoveryStorePath = opts.permissionRecoveryStorePath ?? `${opts.botsJsonPath}.permission-recoveries.json`;
    this.runBotsMutation = opts.runBotsMutation ?? (async mutation => mutation());
    this.applyHostedEnrollmentFn = opts.applyHostedEnrollment;
    this.createHostedHandoff = opts.createHostedHandoff;
    this.restorePendingJobs();
    this.restorePermissionRecoveryJobs();
    this.requireDurableManagedInitialJobs();
    // A dashboard crash after PM2 has accepted the start but before the
    // durable marker is cleared must converge to pending, never assume the
    // daemon is safe to keep online.
    this.activationStartupReconciliation = this.reconcileInterruptedManagedActivations();
  }

  /**
   * 恢复 owner 待确认任务。凭证只存在 0600 私有文件和内存中，公开 job snapshot
   * 仍不包含 secret；bot 也仍未进入 bots.json，因此重启不会把空 allowlist bot
   * 启起来。若上次进程在写入 bots.json 后、清理恢复文件前退出，则把该 job 恢复
   * 为 completed，避免前端得到 unknown_onboarding_job。
   */
  private restorePendingJobs(): void {
    if (!existsSync(this.pendingStorePath)) return;
    let parsed: PersistedPendingOnboardingStore;
    try {
      parsed = JSON.parse(readFileSync(this.pendingStorePath, 'utf-8')) as PersistedPendingOnboardingStore;
    } catch {
      return;
    }
    if (parsed?.version !== 1 || !Array.isArray(parsed.jobs)) return;

    const persistedBots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
    for (const record of parsed.jobs) {
      const snapshot = record?.snapshot;
      const bot = record?.bot;
      if (!snapshot || !['needs_owner', 'needs_hosted_enrollment'].includes(snapshot.status) || typeof snapshot.id !== 'string') continue;
      if (!bot || typeof bot.larkAppId !== 'string' || typeof bot.larkAppSecret !== 'string') continue;
      if (snapshot.appId && snapshot.appId !== bot.larkAppId) continue;

      const existingIndex = persistedBots.findIndex((entry: any) => entry?.larkAppId === bot.larkAppId);
      if (existingIndex >= 0) {
        const existing = persistedBots[existingIndex];
        this.jobs.set(snapshot.id, {
          ...snapshot,
          status: 'completed',
          ...(existing.activationPending === true ? { activationPending: true } : {}),
          ...(existing.larkTransport?.mode === 'hosted' ? {
            transportMode: 'hosted' as const,
            hostedBotId: existing.larkTransport.hostedBotId,
          } : {}),
          addedBotIndex: existingIndex,
          updatedAt: this.now(),
        });
        continue;
      }
      this.jobs.set(snapshot.id, { ...snapshot });
      this.pendingBots.set(snapshot.id, { ...bot });
    }
    // 丢弃损坏项，以及「bot 已落盘但恢复文件尚未来得及清理」的旧凭证。
    this.savePendingJobs();
  }

  /** 原子保存所有 needs_owner 任务；文件不为空时始终是 0600。 */
  private savePendingJobs(): void {
    const jobs: PersistedPendingOnboardingJob[] = [];
    for (const [id, bot] of this.pendingBots) {
      const snapshot = this.jobs.get(id);
      if (snapshot && ['needs_owner', 'needs_hosted_enrollment'].includes(snapshot.status)) {
        jobs.push({ snapshot: { ...snapshot }, bot: { ...bot } });
      }
    }
    if (jobs.length === 0) {
      try {
        unlinkSync(this.pendingStorePath);
      } catch (err: any) {
        if (err?.code !== 'ENOENT') logger.warn(`[bot-onboarding] 无法清理 owner 待确认恢复文件: ${err?.message ?? String(err)}`);
      }
      return;
    }
    const store: PersistedPendingOnboardingStore = { version: 1, jobs };
    try {
      atomicWriteFileSync(this.pendingStorePath, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
    } catch (err: any) {
      // 保留内存态继续让当前页面完成；仅失去进程重启恢复能力，不把已创建应用误报失败。
      logger.warn(`[bot-onboarding] 无法持久化 owner 待确认任务: ${err?.message ?? String(err)}`);
    }
  }

  private restorePermissionRecoveryJobs(): void {
    if (!existsSync(this.permissionRecoveryStorePath)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.permissionRecoveryStorePath, 'utf8'));
    } catch (err) {
      this.permissionRecoveryStateError = `permission recovery ledger is unreadable: ${err instanceof Error ? err.message : String(err)}`;
      return;
    }
    if ((parsed as any)?.version !== 1 || !Array.isArray((parsed as any).jobs) || (parsed as any).jobs.length > 128) {
      this.permissionRecoveryStateError = 'permission recovery ledger schema is invalid';
      return;
    }
    const records = (parsed as any).jobs;
    const restored: BotOnboardingSnapshot[] = [];
    const ids = new Set<string>();
    for (const raw of records) {
      const isRecovery = (
        typeof raw?.recoveryOfJobId === 'string'
        && raw.recoveryOfJobId.length > 0
      );
      const isManagedInitial = (
        !isRecovery
        && ['initial_scope_propagation_pending', 'activation_committing', 'completed'].includes(
          raw?.managedActivationState,
        )
      );
      if (
        !raw || typeof raw !== 'object'
        || typeof raw.id !== 'string'
        || (
          isRecovery
            ? !/^botperm_[A-Za-z0-9_-]{1,160}$/.test(raw.id)
            : !/^bot_[A-Za-z0-9_-]{1,160}$/.test(raw.id)
        )
        || (!isRecovery && !isManagedInitial)
        || ids.has(raw.id)
        || typeof raw.appId !== 'string' || !raw.appId
        || typeof raw.workingDir !== 'string' || !raw.workingDir
        || !Number.isFinite(raw.createdAt) || !Number.isFinite(raw.updatedAt)
        || (
          isRecovery
            ? (!Number.isInteger(raw.recoveryAttempt) || raw.recoveryAttempt < 1)
            : raw.recoveryAttempt !== undefined
        )
        || !['starting', 'configuring_permissions', 'waiting_for_platform_scan', 'completed', 'failed'].includes(raw.status)
        || (isManagedInitial && raw.status !== 'completed')
        || !['feishu', 'lark'].includes(raw.brand)
        || (
          raw.previousRecoveryJobId !== undefined
          && (!isRecovery || typeof raw.previousRecoveryJobId !== 'string')
        )
        || (raw.platformQrScanConfirmedAt !== undefined
          && (!Number.isInteger(raw.platformQrScanConfirmedAt) || raw.platformQrScanConfirmedAt <= 0))
        || (raw.activationDeactivating !== undefined && raw.activationDeactivating !== true)
        || (raw.activationCommitting !== undefined && raw.activationCommitting !== true)
      ) {
        this.permissionRecoveryStateError = 'permission recovery ledger contains an invalid record';
        return;
      }
      ids.add(raw.id);
      const status: BotOnboardingStatus = ['completed', 'failed'].includes(raw.status)
        ? raw.status
        : 'failed';
      const snapshot: BotOnboardingSnapshot = {
        id: raw.id,
        status,
        createdAt: raw.createdAt,
        updatedAt: this.now(),
        appId: raw.appId,
        brand: raw.brand === 'lark' ? 'lark' : 'feishu',
        cliId: 'traex',
        workingDir: raw.workingDir,
        registrationMode: 'compat',
        ...(isRecovery
          ? {
              recoveryOfJobId: raw.recoveryOfJobId,
              recoveryAttempt: raw.recoveryAttempt,
              ...(typeof raw.previousRecoveryJobId === 'string'
                ? { previousRecoveryJobId: raw.previousRecoveryJobId }
                : {}),
            }
          : {}),
        ...(raw.criticalScopeActivationRequired === true
          ? { criticalScopeActivationRequired: true }
          : {}),
        ...(raw.activationPending === true
          || raw.managedActivationState === 'initial_scope_propagation_pending'
          ? { activationPending: true }
          : {}),
        ...(raw.activationDeactivating === true
          ? { activationDeactivating: true, activationPending: true }
          : {}),
        ...(raw.activationCommitting === true
          ? { activationCommitting: true, activationPending: true }
          : {}),
        ...(Number.isInteger(raw.platformQrScanConfirmedAt)
          ? { platformQrScanConfirmedAt: raw.platformQrScanConfirmedAt }
          : {}),
        ...(raw.managedActivationState === 'initial_scope_propagation_pending'
          ? {
              permission: {
                ok: true,
                eventMode: raw.managedActivationAck?.eventMode,
                verifiedEventCount: raw.managedActivationAck?.verifiedEventCount,
                versionId: raw.managedActivationAck?.versionId,
              },
            }
          : {}),
        ...(raw.managedActivationState === 'scope_propagation_pending'
          ? {
              permission: {
                ok: false,
                reason: 'scope_mapping_failed',
                message: '关键权限发布后仍在传播，等待 botmux 精确回读并启动',
                eventMode: raw.managedActivationAck?.eventMode,
                verifiedEventCount: raw.managedActivationAck?.verifiedEventCount,
                versionId: raw.managedActivationAck?.versionId,
              },
            }
          : {}),
        ...(raw.managedActivationState === 'activation_committing'
          ? {
              activationPending: true,
              activationCommitting: true,
              permission: {
                ok: true,
                eventMode: raw.managedActivationAck?.eventMode,
                verifiedEventCount: raw.managedActivationAck?.verifiedEventCount,
                versionId: raw.managedActivationAck?.versionId,
              },
            }
          : {}),
        ...(raw.managedActivationState === 'completed'
          ? {
              liveStarted: true,
              activationPending: false,
              permission: {
                ok: true,
                eventMode: raw.managedActivationAck?.eventMode,
                verifiedEventCount: raw.managedActivationAck?.verifiedEventCount,
                versionId: raw.managedActivationAck?.versionId,
              },
            }
          : {}),
        ...(status === 'failed'
          ? {
              error: raw.status === 'failed' && typeof raw.error === 'string'
                ? raw.error
                : 'permission_recovery_interrupted',
              message: raw.status === 'failed' && typeof raw.message === 'string'
                ? raw.message
                : 'Dashboard restarted before permission recovery reached a terminal result',
            }
          : {}),
      };
      if (
        (
          raw.managedActivationState !== undefined
          && ![
            'initial_scope_propagation_pending',
            'scope_propagation_pending',
            'activation_committing',
            'completed',
          ].includes(raw.managedActivationState)
        )
        || (
          raw.managedActivationState === 'initial_scope_propagation_pending'
          && (
            raw.status !== 'completed'
            || raw.activationPending !== true
          )
        )
        || (
          raw.managedActivationState === 'scope_propagation_pending'
          && (
            !isRecovery
            || raw.status !== 'failed'
            || raw.error !== 'permission_recovery_failed'
          )
        )
        || (
          raw.managedActivationState === 'activation_committing'
          && (
            raw.status !== 'completed'
            || raw.activationPending !== true
            || raw.activationDeactivating === true
            || raw.activationCommitting !== true
          )
        )
        || (
          raw.managedActivationState === 'completed'
          && raw.status !== 'completed'
        )
        || (
          (raw.managedActivationState !== undefined)
          !== (
            raw.criticalScopeActivationRequired === true
            && Number.isInteger(raw.platformQrScanConfirmedAt)
            && raw.managedActivationAck?.eventMode === 4
            && raw.managedActivationAck?.verifiedEventCount === MANAGED_VERIFIED_EVENT_COUNT
            && typeof raw.managedActivationAck?.versionId === 'string'
            && raw.managedActivationAck.versionId.trim().length > 0
          )
        )
      ) {
        this.permissionRecoveryStateError = 'permission recovery ledger contains an invalid activation ACK';
        return;
      }
      restored.push(snapshot);
    }
    const groups = new Map<string, BotOnboardingSnapshot[]>();
    for (const snapshot of restored.filter(item => item.recoveryOfJobId)) {
      const key = JSON.stringify([snapshot.recoveryOfJobId, snapshot.workingDir, snapshot.appId]);
      const group = groups.get(key) ?? [];
      group.push(snapshot);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      group.sort((a, b) => (a.recoveryAttempt ?? 0) - (b.recoveryAttempt ?? 0));
      for (let index = 0; index < group.length; index += 1) {
        if (
          group[index].recoveryAttempt !== index + 1
          || (index === 0 && group[index].previousRecoveryJobId !== undefined)
          || (index > 0 && group[index].previousRecoveryJobId !== group[index - 1].id)
        ) {
          this.permissionRecoveryStateError = 'permission recovery ledger lineage is ambiguous';
          return;
        }
      }
    }
    try {
      for (const snapshot of restored) {
        if (snapshot.error === 'permission_recovery_interrupted') {
          rmSync(join(dirname(this.opts.botsJsonPath), 'onboarding-sessions', `${snapshot.id}.json`), { force: true });
        }
      }
    } catch (err) {
      this.permissionRecoveryStateError = `interrupted owner session could not be cleaned: ${err instanceof Error ? err.message : String(err)}`;
      return;
    }
    for (const snapshot of restored) {
      this.jobs.set(snapshot.id, snapshot);
    }
    try {
      this.persistPermissionRecoveryJobs();
    } catch (err) {
      this.permissionRecoveryStateError = `permission recovery ledger cannot be updated: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  private persistPermissionRecoveryJobs(): void {
    const jobs = [...this.jobs.values()]
      .filter(job => (
        (job.recoveryOfJobId && job.appId && job.workingDir && job.recoveryAttempt)
        || managedActivationStateForSnapshot(job) !== undefined
      ))
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(-128)
      .map(job => {
        const managedActivationState = managedActivationStateForSnapshot(job);
        return {
          id: job.id,
          status: job.status,
          createdAt: job.createdAt,
          updatedAt: job.updatedAt,
          appId: job.appId,
          brand: job.brand,
          workingDir: job.workingDir,
          recoveryOfJobId: job.recoveryOfJobId,
          recoveryAttempt: job.recoveryAttempt,
          previousRecoveryJobId: job.previousRecoveryJobId,
          criticalScopeActivationRequired: job.criticalScopeActivationRequired,
          activationPending: job.activationPending,
          ...(job.activationDeactivating === true
            ? { activationDeactivating: true }
            : {}),
          ...(job.activationCommitting === true
            ? { activationCommitting: true }
            : {}),
          platformQrScanConfirmedAt: job.platformQrScanConfirmedAt,
          error: job.error,
          message: job.message,
          ...(managedActivationState && hasExactManagedPermissionAck(job.permission)
            ? {
                managedActivationState,
                managedActivationAck: {
                  eventMode: job.permission!.eventMode,
                  verifiedEventCount: job.permission!.verifiedEventCount,
                  versionId: job.permission!.versionId,
                },
              }
            : {}),
        };
      });
    if (jobs.length === 0) return;
    atomicWriteFileSync(this.permissionRecoveryStorePath, `${JSON.stringify({ version: 1, jobs }, null, 2)}\n`, { mode: 0o600 });
  }

  private savePermissionRecoveryJobsBestEffort(): void {
    try {
      this.persistPermissionRecoveryJobs();
    } catch (err: any) {
      logger.warn(`[bot-onboarding] 无法更新权限恢复 lineage: ${err?.message ?? String(err)}`);
    }
  }

  /**
   * A managed initial ACK is restart authority, not optional UI history.
   * Refuse activation when its first durable write cannot be proven.
   */
  private requireDurableManagedInitialJobs(): void {
    if (this.permissionRecoveryStateError) return;
    const hasPendingInitial = [...this.jobs.values()].some(job => (
      !job.recoveryOfJobId
      && managedActivationStateForSnapshot(job) === 'initial_scope_propagation_pending'
    ));
    if (!hasPendingInitial) return;
    try {
      this.persistPermissionRecoveryJobs();
    } catch (err) {
      this.permissionRecoveryStateError = `managed initial activation ledger could not be persisted: ${
        err instanceof Error ? err.message : String(err)
      }`;
    }
  }

  /**
   * Best-effort auto-start of the just-persisted bot's daemon (no fleet restart).
   * Records the outcome on the job snapshot so the frontend shows "已自动上线"
   * instead of the restart hint. Never throws.
   */
  private async runLiveStart(
    id: string,
    appId: string,
    recordOutcome = true,
  ): Promise<{ attempted: boolean; ok?: boolean; message?: string }> {
    if (!this.startBotLive) return { attempted: false };
    try {
      const r = await this.startBotLive(appId);
      if (recordOutcome) {
        this.patch(id, { liveStarted: r.ok, liveStartMessage: r.message });
      }
      return { attempted: true, ok: r.ok, message: r.message };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (recordOutcome) {
        this.patch(id, { liveStarted: false, liveStartMessage: message });
      }
      return { attempted: true, ok: false, message };
    }
  }

  private async runLiveStop(
    id: string,
    appId: string,
  ): Promise<{ attempted: boolean; ok?: boolean; message?: string }> {
    if (!this.stopBotLive) return { attempted: false };
    try {
      const r = await this.stopBotLive(appId);
      this.patch(id, { liveStopped: r.ok, liveStopMessage: r.message });
      return { attempted: true, ok: r.ok, message: r.message };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.patch(id, { liveStopped: false, liveStopMessage: message });
      return { attempted: true, ok: false, message };
    }
  }

  private async stableCriticalScopeReadback(
    id: string,
    appId: string,
    appSecret: string,
    brand: 'feishu' | 'lark',
    larkTransport?: LarkTransportConfig,
  ): Promise<{ ready: boolean; readback: CriticalScopeReadbackResult }> {
    let consecutiveComplete = 0;
    let readback: CriticalScopeReadbackResult = {
      ok: false,
      error: 'network',
      message: '尚未读取权限状态',
    };
    for (let attempt = 1; attempt <= this.criticalScopeMaxAttempts; attempt += 1) {
      try {
        readback = await this.verifyCriticalScopes(appId, appSecret, brand, { larkTransport });
      } catch (err) {
        readback = {
          ok: false,
          error: 'network',
          message: err instanceof Error ? err.message : String(err),
        };
      }
      if (readback.ok && readback.missingCritical.length === 0) {
        consecutiveComplete += 1;
      } else {
        consecutiveComplete = 0;
      }
      this.patch(id, {
        permissionStatusMsg: consecutiveComplete > 0
          ? `正在确认 9 项核心权限稳定生效（${consecutiveComplete}/${this.criticalScopeStableReads}）`
          : `正在等待 9 项核心权限生效（${attempt}/${this.criticalScopeMaxAttempts}）`,
      });
      if (consecutiveComplete >= this.criticalScopeStableReads) {
        return { ready: true, readback };
      }
      if (
        attempt < this.criticalScopeMaxAttempts
        && this.criticalScopePollIntervalMs > 0
      ) {
        await new Promise<void>(resolve => {
          setTimeout(resolve, this.criticalScopePollIntervalMs);
        });
      }
    }
    return { ready: false, readback };
  }

  private async activateRecoveredBot(
    id: string,
    appId: string,
    addedBotIndex: number,
    ensureLiveStart = false,
  ): Promise<void> {
    const bots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
    const current = bots[addedBotIndex];
    if (
      !current
      || typeof current !== 'object'
      || current.larkAppId !== appId
      || current.activationStarting !== undefined
      || current.activationCommitted !== undefined
      || current.activationCommitting !== undefined
    ) {
      throw new Error('permission_recovery_activation_target_drift');
    }
    // Existing pre-gate bots were already daemon-visible. Their exact App may
    // recover permissions without performing a second activation transition.
    if (current.activationPending !== true && !ensureLiveStart) {
      return;
    }
    await this.beginManagedActivation(id, appId, addedBotIndex);
    const live = await this.runLiveStart(id, appId, false);
    if (live.attempted && live.ok === true) {
      try {
        this.patch(id, {
          activationPending: true,
          activationCommitting: true,
          liveStarted: false,
          liveStartMessage: live.message,
        });
        this.persistPermissionRecoveryJobs();
        await this.commitManagedActivation(id, appId, addedBotIndex);
        await this.completeManagedActivation(id, appId, addedBotIndex);
        return;
      } catch (err) {
        const stopped = await this.runLiveStop(id, appId);
        if (stopped.attempted && stopped.ok === true) {
          await this.restoreManagedActivationPending(id, appId, addedBotIndex);
        }
        throw err;
      }
    }

    // An exit/timeout from start-bot is an unknown PM2 outcome. Stop and
    // re-read the exact App before returning it to pending; otherwise a daemon
    // could remain online while the durable config says it is blocked.
    const stopped = await this.runLiveStop(id, appId);
    if (!stopped.attempted || stopped.ok !== true) {
      throw new Error(
        `permission_recovery_activation_stop_not_acknowledged${stopped.message ? `: ${stopped.message}` : ''}`,
      );
    }
    await this.restoreManagedActivationPending(id, appId, addedBotIndex);
    throw new Error(
      `permission_recovery_activation_not_acknowledged${live.message ? `: ${live.message}` : ''}`,
    );
  }

  private async beginManagedActivation(id: string, appId: string, addedBotIndex: number): Promise<void> {
    await this.runBotsMutation(() => {
      const bots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
      const current = bots[addedBotIndex];
      if (
        !current
        || typeof current !== 'object'
        || current.larkAppId !== appId
        || current.activationPending !== true
      ) {
        throw new Error('permission_recovery_activation_target_drift');
      }
      const next = [...bots];
      const activating = {
        ...current,
        activationStarting: { appId, jobId: id },
      };
      delete activating.activationPending;
      delete activating.activationDeactivating;
      delete activating.activationCommitting;
      next[addedBotIndex] = activating;
      writeBotsJsonAtomic(this.opts.botsJsonPath, next, bots);
    });
  }

  private async commitManagedActivation(id: string, appId: string, addedBotIndex: number): Promise<void> {
    await this.runBotsMutation(() => {
      const bots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
      const current = bots[addedBotIndex];
      if (
        !current
        || typeof current !== 'object'
        || current.larkAppId !== appId
        || current.activationPending === true
        || !isExactManagedActivationMarker(current.activationStarting, appId, id)
      ) {
        throw new Error('permission_recovery_activation_ack_target_drift');
      }
      const next = [...bots];
      const ready = { ...current, activationCommitted: { appId, jobId: id } };
      delete ready.activationStarting;
      next[addedBotIndex] = ready;
      writeBotsJsonAtomic(this.opts.botsJsonPath, next, bots);
    });
  }

  private async restoreManagedActivationPending(id: string, appId: string, addedBotIndex: number): Promise<void> {
    await this.runBotsMutation(() => {
      const bots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
      const current = bots[addedBotIndex];
      if (
        !current
        || typeof current !== 'object'
        || current.larkAppId !== appId
        || (
          !isExactManagedActivationMarker(current.activationStarting, appId, id)
          && !isExactManagedActivationMarker(current.activationDeactivating, appId, id)
          && !isExactManagedActivationMarker(current.activationCommitted, appId, id)
        )
      ) {
        throw new Error('permission_recovery_activation_rollback_target_drift');
      }
      const next = [...bots];
      const pending = { ...current, activationPending: true };
      delete pending.activationStarting;
      delete pending.activationDeactivating;
      delete pending.activationCommitted;
      next[addedBotIndex] = pending;
      writeBotsJsonAtomic(this.opts.botsJsonPath, next, bots);
    });
    this.patch(id, {
      activationPending: true,
      activationDeactivating: false,
      activationCommitting: false,
      liveStarted: false,
    });
  }

  private async completeManagedActivation(id: string, appId: string, addedBotIndex: number): Promise<void> {
    await this.runBotsMutation(() => {
      const bots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
      const current = bots[addedBotIndex];
      if (
        !current
        || typeof current !== 'object'
        || current.larkAppId !== appId
        || current.activationPending === true
        || current.activationStarting !== undefined
        || current.activationDeactivating !== undefined
        || !isExactManagedActivationMarker(current.activationCommitted, appId, id)
      ) {
        throw new Error('permission_recovery_activation_completion_target_drift');
      }
      const next = [...bots];
      const ready = { ...current };
      delete ready.activationCommitted;
      next[addedBotIndex] = ready;
      writeBotsJsonAtomic(this.opts.botsJsonPath, next, bots);
    });
    this.finalizeManagedActivationJob(id);
  }

  private finalizeManagedActivationJob(id: string): void {
    this.patch(id, {
      activationPending: false,
      activationCommitting: false,
      liveStarted: true,
    });
    this.persistPermissionRecoveryJobs();
  }

  private async clearManagedActivationCommitted(id: string, appId: string, addedBotIndex: number): Promise<void> {
    await this.runBotsMutation(() => {
      const bots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
      const current = bots[addedBotIndex];
      if (
        !current
        || typeof current !== 'object'
        || current.larkAppId !== appId
        || !isExactManagedActivationMarker(current.activationCommitted, appId, id)
      ) {
        throw new Error('permission_recovery_activation_committed_target_drift');
      }
      const next = [...bots];
      const ready = { ...current };
      delete ready.activationCommitted;
      next[addedBotIndex] = ready;
      writeBotsJsonAtomic(this.opts.botsJsonPath, next, bots);
    });
  }

  private async reconcileInterruptedManagedActivations(): Promise<void> {
    try {
      assertBotsJsonValidOrAbsent(this.opts.botsJsonPath);
    } catch (err) {
      this.permissionRecoveryStateError = err instanceof Error ? err.message : String(err);
      return;
    }
    const targets = readBotsJsonOrEmpty(this.opts.botsJsonPath).flatMap((bot: any, index) => {
      const marker = managedActivationMarker(bot);
      if (!marker) {
        if (
          bot
          && typeof bot === 'object'
          && (
            bot.activationDeactivating !== undefined
            || bot.activationStarting !== undefined
            || bot.activationCommitted !== undefined
            || bot.activationCommitting !== undefined
          )
        ) {
          this.permissionRecoveryStateError = 'managed activation marker is invalid';
        }
        return [];
      }
      if (
        marker.phase === 'deactivating'
        || marker.phase === 'starting'
        || marker.phase === 'committed'
      ) {
        return [{ index, ...marker }];
      }
      if (!marker.appId) {
        this.permissionRecoveryStateError = 'managed activation marker is invalid';
        return [];
      }
      return [];
    });
    if (this.permissionRecoveryStateError) return;
    for (const target of targets) {
      try {
        const job = this.jobs.get(target.jobId);
        if (
          target.phase === 'committed'
          && job?.status === 'completed'
          && job.activationPending !== true
          && job.liveStarted === true
        ) {
          await this.clearManagedActivationCommitted(target.jobId, target.appId, target.index);
          continue;
        }
        const stopped = await this.runLiveStop(target.jobId, target.appId);
        if (!stopped.attempted || stopped.ok !== true) {
          this.permissionRecoveryStateError = `managed activation stop could not be confirmed for ${target.appId}`;
          return;
        }
        await this.restoreManagedActivationPending(target.jobId, target.appId, target.index);
      } catch (err) {
        this.permissionRecoveryStateError = `managed activation rollback failed: ${
          err instanceof Error ? err.message : String(err)
        }`;
        return;
      }
    }
    for (const job of this.jobs.values()) {
      if (
        job.activationCommitting !== true
        || job.status !== 'completed'
        || !job.appId
        || !job.workingDir
      ) {
        continue;
      }
      const matches = readBotsJsonOrEmpty(this.opts.botsJsonPath).flatMap((bot: any, index) => {
        const committed = isExactManagedActivationMarker(
          bot?.activationCommitted,
          job.appId!,
          job.id,
        );
        return bot
          && typeof bot === 'object'
          && bot.larkAppId === job.appId
          && bot.cliId === 'traex'
          && bot.defaultWorkingDir === job.workingDir
          && bot.activationPending !== true
          && bot.activationStarting === undefined
          && bot.activationDeactivating === undefined
          && (bot.activationCommitted === undefined || committed)
          ? [{ index, committed }]
          : [];
      });
      if (matches.length !== 1) {
        this.permissionRecoveryStateError = `managed activation commit could not be reconciled for ${job.appId}`;
        return;
      }
      try {
        if (matches[0]!.committed) {
          await this.completeManagedActivation(job.id, job.appId, matches[0]!.index);
        } else {
          // completeManagedActivation clears the durable marker before it
          // updates the private recovery ledger. A crash in that narrow window
          // leaves no marker; the missing marker is the atomic-write ACK, so
          // finish the job snapshot without touching bots.json again.
          this.finalizeManagedActivationJob(job.id);
        }
      } catch (err) {
        this.permissionRecoveryStateError = `managed activation commit reconciliation failed: ${
          err instanceof Error ? err.message : String(err)
        }`;
        return;
      }
    }
  }

  private async holdRecoveryActivation(id: string, appId: string, addedBotIndex: number): Promise<void> {
    await this.runBotsMutation(() => {
      const bots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
      const current = bots[addedBotIndex];
      if (
        !current
        || typeof current !== 'object'
        || current.larkAppId !== appId
      ) {
        throw new Error('permission_recovery_activation_target_drift');
      }
      if (
        current.activationStarting !== undefined
        || current.activationCommitted !== undefined
        || (
          current.activationDeactivating !== undefined
          && !isExactManagedActivationMarker(current.activationDeactivating, appId, id)
        )
      ) {
        throw new Error('permission_recovery_activation_target_drift');
      }
      const next = [...bots];
      next[addedBotIndex] = {
        ...current,
        activationPending: true,
        activationDeactivating: { appId, jobId: id },
      };
      writeBotsJsonAtomic(this.opts.botsJsonPath, next, bots);
    });
    this.patch(id, { activationPending: true, activationDeactivating: true });
    this.persistPermissionRecoveryJobs();
  }

  private async markManagedDeactivated(id: string, appId: string, addedBotIndex: number): Promise<void> {
    await this.runBotsMutation(() => {
      const bots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
      const current = bots[addedBotIndex];
      if (
        !current
        || typeof current !== 'object'
        || current.larkAppId !== appId
        || !isExactManagedActivationMarker(current.activationDeactivating, appId, id)
      ) {
        throw new Error('permission_recovery_deactivation_target_drift');
      }
      const next = [...bots];
      const pending = { ...current, activationPending: true };
      delete pending.activationDeactivating;
      next[addedBotIndex] = pending;
      writeBotsJsonAtomic(this.opts.botsJsonPath, next, bots);
    });
    this.patch(id, { activationPending: true, activationDeactivating: false });
  }

  /**
   * 剩余步骤第一步让用户粘贴 `~/.botmux/<按品牌的权限清单>`，这个文件原先只有 CLI setup
   * 会写；只用 Dashboard 添加 Bot 的机器上没有它。列出步骤前按品牌写出，和 CLI 同一份内容。
   * 写失败只记日志：步骤照常列出，onboarding 结果不受影响。
   */
  private remainingStepsWithScopeFile(appId: string, brand: Brand): RemainingStep[] {
    try {
      writeScopeImportFile(brand, this.opts.scopeImportDir ?? resolveBotmuxConfigDir());
    } catch (err) {
      logger.warn(`[bot-onboarding] ${appId}: 写权限导入清单失败: ${errorMessage(err)}`);
    }
    return buildRemainingSteps(appId, brand);
  }

  private isCancelled(id: string): boolean {
    return this.cancelledJobs.has(id);
  }

  /**
   * Cooperatively cancel an in-flight onboarding job so switching from QR scan to
   * manual entry (or closing the modal) can never leave an abandoned background
   * job creating an app, persisting `bots.json`, or starting an unexpected bot.
   */
  cancel(id: string): CancelBotOnboardingResult {
    const current = this.jobs.get(id);
    if (!current) {
      return { ok: false, error: 'unknown_onboarding_job', message: '找不到对应的添加任务。' };
    }
    if (current.recoveryOfJobId) {
      return { ok: false, error: 'not_cancellable', job: { ...current }, message: '权限恢复任务不支持取消。' };
    }
    if (current.status === 'failed') {
      return { ok: true, job: { ...current } };
    }
    if (current.status === 'completed' || this.committedJobs.has(id)) {
      return { ok: false, error: 'already_completed', job: { ...current }, message: '该机器人已写入配置，无法取消。' };
    }

    this.cancelledJobs.add(id);
    const hadPending = this.pendingBots.delete(id);
    const next: BotOnboardingSnapshot = {
      ...current,
      status: 'failed',
      error: 'cancelled',
      message: '已取消本次添加',
      qrUrl: undefined,
      qrDataUrl: undefined,
      platformQrDataUrl: undefined,
      updatedAt: this.now(),
    };
    this.jobs.set(id, next);
    if (hadPending) {
      this.savePendingJobs();
    }
    const controller = this.jobAbortControllers.get(id);
    if (controller && !controller.signal.aborted) {
      controller.abort(new OnboardingCancelledError());
    }
    return { ok: true, job: { ...next } };
  }

  start(input: BotOnboardingInput = {}): BotOnboardingJob {
    const id = `bot_${Math.random().toString(36).slice(2)}_${this.now().toString(36)}`;
    const createdAt = this.now();
    const secretToRedact = typeof input.appSecret === 'string' && input.appSecret.trim()
      ? input.appSecret.trim()
      : '';
    const sanitizeErrorMessage = (raw: string): string => (
      sanitizeLarkSetupText(raw, [secretToRedact])
    );
    const abortController = new AbortController();
    this.jobAbortControllers.set(id, abortController);
    this.jobs.set(id, { id, status: 'starting', createdAt, updatedAt: createdAt });
    const done = this.run(id, input, abortController.signal)
      .catch(err => {
        if (err instanceof OnboardingCancelledError || this.isCancelled(id)) return;
        const error = err instanceof InvalidBotsJsonError
          ? 'invalid_bots_json'
          : err instanceof DuplicateAppIdError
            ? 'duplicate_app'
            : 'unexpected_error';
        const rawMessage = err instanceof Error ? err.message : String(err);
        const sanitizedMessage = sanitizeErrorMessage(rawMessage);
        const rawErrorCode = err && typeof err === 'object'
          ? (err as { code?: unknown }).code
          : undefined;
        const safeErrorCode = typeof rawErrorCode === 'string'
          && /^[A-Z0-9_]{1,64}$/.test(rawErrorCode)
          ? rawErrorCode
          : undefined;
        logger.error(
          `[bot-onboarding] unexpected job failure (${error}${safeErrorCode ? `, code=${safeErrorCode}` : ''})`,
        );
        const message = error === 'unexpected_error' ? undefined : sanitizedMessage;
        this.patch(id, {
          status: 'failed',
          error,
          ...(message ? { message } : {}),
        });
      })
      .finally(() => {
        this.jobAbortControllers.delete(id);
      });
    return { id, done };
  }

  /**
   * Resume only Open Platform authorization for one already-persisted Space
   * Agent. The exact neutral working directory is the durable target anchor:
   * zero or multiple matching bots fail closed, and this path never creates an
   * App or registers another Bot. A managed caller may place the exact existing
   * row behind the critical-scope activation marker before the fresh QR.
   */
  startPermissionRecovery(input: {
    workingDir: string;
    predecessorJobId: string;
    expectedAppId: string;
    priorRecoveryJobId?: string;
    requireCriticalScopesBeforeActivation?: boolean;
  }): StartPermissionRecoveryResult {
    if (this.permissionRecoveryStateError) {
      return { ok: false, error: 'permission_recovery_state_unavailable' };
    }
    const configuredBots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
    if (configuredBots.some((bot: any) => (
      bot?.activationDeactivating !== undefined
      || bot?.activationStarting !== undefined
      || bot?.activationCommitted !== undefined
    ))) {
      return { ok: false, error: 'permission_recovery_state_unavailable' };
    }
    const candidates = configuredBots.flatMap((bot: any, index) => {
      if (
        !bot
        || typeof bot !== 'object'
        || bot.cliId !== 'traex'
        || bot.defaultWorkingDir !== input.workingDir
      ) {
        return [];
      }
      const appId = typeof bot.larkAppId === 'string' ? bot.larkAppId.trim() : '';
      const appSecret = typeof bot.larkAppSecret === 'string' ? bot.larkAppSecret : '';
      const larkTransport = bot.larkTransport?.mode === 'hosted' ? bot.larkTransport as LarkTransportConfig : undefined;
      if (!appId || (!appSecret && !larkTransport) || !Array.isArray(bot.allowedUsers) || !hasOwnerEntry(bot.allowedUsers)) return [];
      return [{ appId, appSecret, brand: bot.brand === 'lark' ? 'lark' as const : 'feishu' as const, index, larkTransport }];
    });
    if (candidates.length === 0) return { ok: false, error: 'permission_recovery_target_missing' };
    if (candidates.length !== 1) return { ok: false, error: 'permission_recovery_target_ambiguous' };
    if (!input.predecessorJobId || !input.workingDir || !input.expectedAppId || candidates[0].appId !== input.expectedAppId) {
      return { ok: false, error: 'permission_recovery_target_invalid' };
    }

    const lineage = [...this.jobs.values()].filter(job =>
      job.recoveryOfJobId === input.predecessorJobId
      && job.workingDir === input.workingDir
      && job.appId === input.expectedAppId,
    ).sort((a, b) => (a.recoveryAttempt ?? 0) - (b.recoveryAttempt ?? 0));
    const latest = lineage.at(-1);
    if (!input.priorRecoveryJobId) {
      if (latest) return { ok: true, job: { id: latest.id, done: Promise.resolve() } };
    } else {
      if (!latest || latest.id !== input.priorRecoveryJobId) {
        return { ok: false, error: 'permission_recovery_target_invalid' };
      }
      if (!['completed', 'failed'].includes(latest.status)) {
        return { ok: true, job: { id: latest.id, done: Promise.resolve() } };
      }
    }

    const target = candidates[0];
    const id = `botperm_${Math.random().toString(36).slice(2)}_${this.now().toString(36)}`;
    const createdAt = this.now();
    this.jobs.set(id, {
      id,
      status: 'starting',
      createdAt,
      updatedAt: createdAt,
      appId: target.appId,
      brand: target.brand,
      cliId: 'traex',
      workingDir: input.workingDir,
      registrationMode: 'compat',
      recoveryOfJobId: input.predecessorJobId,
      recoveryAttempt: (latest?.recoveryAttempt ?? 0) + 1,
      ...(input.requireCriticalScopesBeforeActivation === true
        ? { criticalScopeActivationRequired: true }
        : {}),
      ...(latest ? { previousRecoveryJobId: latest.id } : {}),
    });
    try {
      this.persistPermissionRecoveryJobs();
    } catch {
      this.jobs.delete(id);
      this.permissionRecoveryStateError = 'permission recovery intent could not be persisted';
      return { ok: false, error: 'permission_recovery_state_unavailable' };
    }
    const done = this.runPermissionRecovery(
      id,
      target.appId,
      target.appSecret,
      target.brand,
      target.index,
      input.requireCriticalScopesBeforeActivation === true,
      target.larkTransport,
    ).catch(err => {
      this.patch(id, {
        status: 'failed',
        error: 'permission_recovery_failed',
        message: err instanceof Error ? err.message : String(err),
      });
    });
    return { ok: true, job: { id, done } };
  }

  /**
   * Finish only the exact activation-pending tail of an already-scanned
   * managed initial/recovery job. This never opens SSO, creates an App, or
   * issues another owner QR. botmux itself re-reads stable scopes, removes
   * activationPending, and requires an idempotent exact-daemon start ACK
   * before returning success.
   */
  async completeScopePropagation(input: {
    jobId: string;
    workingDir: string;
    expectedAppId: string;
  }): Promise<CompleteScopePropagationResult> {
    await this.activationStartupReconciliation;
    if (this.permissionRecoveryStateError) {
      return { ok: false, error: 'permission_recovery_state_unavailable' };
    }
    const job = this.jobs.get(input.jobId);
    if (!job) return { ok: false, error: 'permission_recovery_target_missing' };
    const exactTarget = (
      job.workingDir === input.workingDir
      && job.appId === input.expectedAppId
      && job.criticalScopeActivationRequired === true
    );
    if (!exactTarget) {
      return { ok: false, error: 'permission_recovery_target_invalid' };
    }
    if (
      job.status === 'completed'
      && job.activationPending !== true
      && job.liveStarted === true
      && job.permission?.ok === true
      && job.permission.eventMode === 4
      && job.permission.verifiedEventCount === MANAGED_VERIFIED_EVENT_COUNT
      && typeof job.permission.versionId === 'string'
      && job.permission.versionId.trim().length > 0
    ) {
      return { ok: true };
    }
    const exactAck = (
      job.permission?.eventMode === 4
      && job.permission.verifiedEventCount === MANAGED_VERIFIED_EVENT_COUNT
      && typeof job.permission.versionId === 'string'
      && job.permission.versionId.trim().length > 0
    );
    const initialPropagationPending = (
      job.status === 'completed'
      && job.activationPending === true
      && job.liveStarted !== true
      && job.permission?.ok === true
      && job.activationCommitting !== true
    );
    const recoveryPropagationPending = (
      job.status === 'failed'
      && job.error === 'permission_recovery_failed'
      && job.permission?.ok === false
      && job.permission.reason === 'scope_mapping_failed'
    );
    if (
      job.platformQrScanConfirmedAt === undefined
      || !exactAck
      || (!initialPropagationPending && !recoveryPropagationPending)
    ) {
      return { ok: false, error: 'permission_recovery_target_invalid' };
    }
    const existingFlight = this.scopePropagationFlights.get(job.id);
    if (existingFlight) return existingFlight;
    const flight = this.finishScopePropagation(job, input);
    this.scopePropagationFlights.set(job.id, flight);
    try {
      return await flight;
    } finally {
      if (this.scopePropagationFlights.get(job.id) === flight) {
        this.scopePropagationFlights.delete(job.id);
      }
    }
  }

  private async finishScopePropagation(
    job: BotOnboardingSnapshot,
    input: {
      jobId: string;
      workingDir: string;
      expectedAppId: string;
    },
  ): Promise<CompleteScopePropagationResult> {
    const managedPermission = job.permission;
    if (!managedPermission) {
      return { ok: false, error: 'permission_recovery_target_invalid' };
    }
    const candidates = readBotsJsonOrEmpty(this.opts.botsJsonPath).flatMap((bot: any, index) => {
      if (
        !bot
        || typeof bot !== 'object'
        || bot.cliId !== 'traex'
        || bot.defaultWorkingDir !== input.workingDir
        || bot.larkAppId !== input.expectedAppId
        || !Array.isArray(bot.allowedUsers)
        || !hasOwnerEntry(bot.allowedUsers)
      ) return [];
      const hosted = bot.larkTransport?.mode === 'hosted';
      const appSecret = typeof bot.larkAppSecret === 'string' ? bot.larkAppSecret : '';
      if (!hosted && !appSecret) return [];
      return [{
        index,
        appSecret,
        brand: bot.brand === 'lark' ? 'lark' as const : 'feishu' as const,
        larkTransport: hosted ? bot.larkTransport as LarkTransportConfig : undefined,
      }];
    });
    if (candidates.length === 0) {
      return { ok: false, error: 'permission_recovery_target_missing' };
    }
    if (candidates.length !== 1) {
      return { ok: false, error: 'permission_recovery_target_ambiguous' };
    }
    const target = candidates[0];
    const stable = await this.stableCriticalScopeReadback(
      job.id,
      input.expectedAppId,
      target.appSecret,
      target.brand,
      target.larkTransport,
    );
    if (!stable.ready) {
      return { ok: false, error: 'permission_recovery_scopes_pending' };
    }
    const permissionAck: OpenPlatformAutomationResult = {
      ok: true,
      sessionFile: 'permission-recovery-ledger',
      sessionSource: 'qr_login',
      cookieCount: 0,
      scopeCount: 9,
      skippedScopeCount: 0,
      subscribedEventCount: MANAGED_VERIFIED_EVENT_COUNT,
      missingVcEvents: [],
      eventModeReady: true,
      // 这份 ACK 是从权限台账重建的，本次并没有碰 redirect 白名单。宁可报「没配」
      // 让人去核一眼，也不能凭空报「配好了」——那正是 20029 静默失败的来源。
      redirectConfigured: false,
      // 同上：本次没有读/写「权限可访问的数据范围」。0 + warning 才是诚实的
      // 「没碰过」，报 0 而不带 warning 会被下游读成「本来就没有待配的」。
      privilegeRangeCount: 0,
      privilegeRangeWarning: '本次从权限台账重建，未读写权限数据范围',
      eventMode: managedPermission.eventMode,
      verifiedEventCount: managedPermission.verifiedEventCount,
      versionId: managedPermission.versionId,
    };
    this.finalizePermissions(
      job.id,
      input.expectedAppId,
      target.brand,
      target.index,
      permissionAck,
      'completed',
    );
    try {
      await this.activateRecoveredBot(job.id, input.expectedAppId, target.index, true);
    } catch {
      return { ok: false, error: 'permission_recovery_activation_failed' };
    }
    this.patch(job.id, {
      error: undefined,
      message: undefined,
      remainingSteps: undefined,
    });
    return { ok: true };
  }

  get(id: string): BotOnboardingSnapshot | undefined {
    let job = this.jobs.get(id);
    // While an apply is unresolved (commit → stop/start), a hosted row is not
    // yet the final state: lifecycle failure rolls the row back. Finalizing
    // here would delete the owner draft before the rollback, bricking retry.
    const applyInFlight = (this.hostedApplyInFlight.get(id) ?? 0) > 0;
    if (!applyInFlight
      && job?.status === 'needs_hosted_enrollment' && job.error !== 'rollback_failed' && job.appId) {
      const appId = job.appId;
      const hosted = readBotsJsonOrEmpty(this.opts.botsJsonPath)
        .find(entry => entry?.larkAppId === appId && entry.larkTransport?.mode === 'hosted');
      if (hosted) {
        this.completeHostedJob(id, hosted.larkTransport.hostedBotId);
        job = this.jobs.get(id);
      }
    }
    return job ? { ...job } : undefined;
  }

  suggestedAppName(): string {
    return resolveSetupAppName(undefined, readBotsJsonOrEmpty(this.opts.botsJsonPath).length);
  }

  async sessionStatus(): Promise<BotOnboardingSessionStatus> {
    const inspected = await this.inspectSession();
    return inspected.ok
      ? { status: 'ready', source: inspected.source, identity: inspected.identity }
      : { status: 'scan_required', reason: inspected.reason };
  }

  listExistingApps(): Promise<FeishuOpenPlatformAppListResult> {
    return this.listApps();
  }

  private patch(id: string, patch: Partial<BotOnboardingSnapshot>): void {
    if (this.cancelledJobs.has(id)) return;
    const current = this.jobs.get(id);
    if (!current) return;
    const next = { ...current, ...patch, updatedAt: this.now() };
    this.jobs.set(id, next);
    if (
      current.recoveryOfJobId
      || next.recoveryOfJobId
      || managedActivationStateForSnapshot(current) !== undefined
      || managedActivationStateForSnapshot(next) !== undefined
    ) {
      this.savePermissionRecoveryJobsBestEffort();
    }
  }

  private confirmPlatformQrScan(id: string, confirmedAt: number): void {
    if (this.cancelledJobs.has(id)) return;
    const current = this.jobs.get(id);
    if (!current || current.platformQrScanConfirmedAt !== undefined) return;
    if (!Number.isInteger(confirmedAt) || confirmedAt <= 0) {
      throw new Error('platform_qr_scan_confirmation_invalid');
    }
    this.patch(id, { platformQrScanConfirmedAt: confirmedAt });
  }

  /** Persist a local bot. Does not call Feishu, scan a QR, or create an app. */
  private async runLocal(id: string, input: BotOnboardingInput): Promise<void> {
    this.patch(id, { registrationMode: 'local' });
    assertBotsJsonValidOrAbsent(this.opts.botsJsonPath);
    if (input.cloneSourceAppId) {
      this.patch(id, {
        status: 'failed',
        error: 'local_clone_unsupported',
        message: '克隆会新建飞书应用。本地模式只创建不关联飞书的机器人。',
      });
      return;
    }
    const workingDir = input.workingDir?.trim() || '~';
    const bad = invalidWorkingDirs({ workingDir });
    if (bad.length > 0) {
      this.patch(id, {
        status: 'failed',
        error: 'invalid_working_dir',
        message: `目录不存在或不是目录: ${bad.join(', ')}`,
      });
      return;
    }
    const displayName = input.appName?.trim();
    const cliId: CliId = input.cliId ?? 'claude-code';
    const record = buildLocalBotRecord({
      displayName,
      cliId,
      wrapperCli: input.wrapperCli,
      cliLaunchMode: input.cliLaunchMode,
      ...(input.dirMode === 'fixed' ? { defaultWorkingDir: workingDir } : { workingDir }),
      model: input.model,
      existingIds: readBotsJsonOrEmpty(this.opts.botsJsonPath)
        .map((bot: { larkAppId?: string }) => bot?.larkAppId)
        .filter((appId: string | undefined): appId is string => typeof appId === 'string' && appId.length > 0),
    });
    try {
      validateCliLaunchModeConfig({
        cliId: record.cliId,
        cliLaunchMode: record.cliLaunchMode,
        wrapperCli: record.wrapperCli,
        cliRuntime: record.cliRuntime,
        cliPathOverride: record.cliPathOverride,
      }, 'Dashboard local bot');
    } catch (error) {
      this.patch(id, {
        status: 'failed',
        error: 'invalid_launch_mode_config',
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const availability = checkCliAvailability({
      cliId: record.cliId,
      cliPathOverride: record.cliPathOverride,
      wrapperCli: record.wrapperCli,
      cliLaunchMode: record.cliLaunchMode,
    });
    if (!availability.available) {
      this.patch(id, {
        status: 'failed',
        error: 'cli_not_found',
        message: `所选 Agent 当前无法启动：${availability.reason ?? '本地启动依赖不可用'}。未写入配置。`,
      });
      return;
    }
    if (this.isCancelled(id)) return;
    const persisted = await this.persistNewLocalBot(id, record);
    if (this.isCancelled(id)) return;
    await this.runLiveStart(id, String(persisted.bot.larkAppId));
    this.patch(id, {
      status: 'completed',
      appId: String(persisted.bot.larkAppId),
      appName: displayName || String(persisted.bot.larkAppId),
      cliId,
      workingDir,
      addedBotIndex: persisted.index,
      message: 'larkAppId 是稳定的本地身份，不是飞书 App ID。',
    });
  }

  private patchManualValidationFailure(
    id: string,
    step: 'validate_credentials' | 'bot_info',
    appId: string,
    brand: Brand,
    appSecret: string,
    failure: Partial<CredentialValidationFailure> & { ok: false; error: string; message?: string },
    extraSecrets: readonly (string | undefined)[] = [],
  ): void {
    const secrets = [appSecret, ...extraSecrets];
    const mappedError = manualOnboardingErrorCodeForKind(failure.error);
    const isNetwork = failure.error === 'network';
    const derivedNet = isNetwork && !failure.networkSubtype
      ? classifyLarkNetworkError(
        { message: `${failure.message ?? ''} ${failure.detail ?? ''}` },
        { httpStatus: failure.httpStatus },
      )
      : undefined;
    const networkSubtype = isNetwork ? (failure.networkSubtype ?? derivedNet?.subtype) : failure.networkSubtype;
    const httpStatus = failure.httpStatus ?? derivedNet?.httpStatus;
    const posixCode = failure.posixCode ?? derivedNet?.posixCode;
    const sanitizedDetail = isNetwork
      ? sanitizeLarkNetworkDetail(failure.detail, {
          networkSubtype,
          httpStatus,
          posixCode,
          budgetMs: failure.budgetMs,
        })
      : sanitizeLarkStructuredDetail(failure.detail, {
          apiCode: failure.apiCode,
          httpStatus,
        });
    const useFormattedStructuredMessage = isNetwork
      || failure.apiCode !== undefined
      || failure.nonJsonResponse === true
      || !failure.message?.trim();
    const message = useFormattedStructuredMessage
      ? formatLarkSetupFailureFeedback({
          kind: failure.error === 'invalid_credentials'
            || failure.error === 'bot_feature_disabled'
            || failure.error === 'platform_policy'
            || failure.error === 'api_refused'
            || failure.error === 'network'
            ? failure.error
            : 'unknown',
          brand,
          apiCode: failure.apiCode,
          detail: sanitizedDetail,
          networkSubtype,
          httpStatus,
          posixCode,
          budgetMs: failure.budgetMs,
          nonJsonResponse: failure.nonJsonResponse,
        }, 'zh')
      : sanitizeLarkSetupText(failure.message!, secrets);
    logger.warn(
      `[bot-onboarding] manual setup failed (${appId}, brand=${brand}, step=${step}, error=${mappedError}`
        + `${failure.apiCode !== undefined ? `, code=${failure.apiCode}` : ''}`
        + `${httpStatus !== undefined ? `, http=${httpStatus}` : ''}`
        + `${networkSubtype ? `, net=${networkSubtype}` : ''})`,
    );
    this.patch(id, {
      status: 'failed',
      error: mappedError,
      message,
      ...(sanitizedDetail ? { errorDetail: sanitizedDetail } : {}),
      ...(failure.apiCode !== undefined ? { apiCode: failure.apiCode } : {}),
      ...(networkSubtype ? { networkSubtype } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(posixCode ? { posixCode } : {}),
      ...(failure.nonJsonResponse ? { nonJsonResponse: true } : {}),
    });
  }

  private patchManualThrownFailure(
    id: string,
    step: 'validate_credentials' | 'bot_info',
    appId: string,
    brand: Brand,
    appSecret: string,
    err: unknown,
    extraSecrets: readonly (string | undefined)[] = [],
  ): void {
    if (isNetworkLikeError(err)) {
      const net = classifyLarkNetworkError(err);
      this.patchManualValidationFailure(id, step, appId, brand, appSecret, {
        ok: false,
        error: 'network',
        networkSubtype: net.subtype,
        httpStatus: net.httpStatus,
        posixCode: net.posixCode,
        detail: net.detail,
        message: formatLarkSetupFailureFeedback({
          kind: 'network',
          brand,
          networkSubtype: net.subtype,
          httpStatus: net.httpStatus,
          posixCode: net.posixCode,
        }, 'zh'),
      }, extraSecrets);
      return;
    }
    this.patchManualValidationFailure(id, step, appId, brand, appSecret, {
      ok: false,
      error: 'unknown',
      message: formatLarkSetupFailureFeedback({ kind: 'unknown', brand }, 'zh'),
    }, extraSecrets);
  }

  /**
   * Persist an existing Feishu/Lark app supplied via manual App ID + App Secret.
   *
   * Security boundaries:
   * - Fail-closed on corrupt/non-array `bots.json` before any remote call or write.
   * - Validates credentials via `validateCredentials` and verifies owner entries
   *   against the target app via `src/setup/owner-identity.ts` (`detectUnusableOwnerEntries`).
   * - Create-only atomic append under lock (rejects duplicate `larkAppId` instead of
   *   silently overwriting an existing bot).
   * - `appSecret` never enters job snapshots, logs, pending files, or error messages.
   */
  private async runManual(id: string, input: BotOnboardingInput, signal?: AbortSignal): Promise<void> {
    this.patch(id, { registrationMode: 'manual' });
    assertBotsJsonValidOrAbsent(this.opts.botsJsonPath);
    if (input.cloneSourceAppId) {
      this.patch(id, {
        status: 'failed',
        error: 'manual_clone_unsupported',
        message: '手动填入已有应用凭证不支持克隆其他机器人配置。',
      });
      return;
    }
    if (input.requireCriticalScopesBeforeActivation === true) {
      this.patch(id, {
        status: 'failed',
        error: 'manual_scope_gate_unsupported',
        message: '手动模式不走开放平台自动权限激活。',
      });
      return;
    }
    const brand: Brand = input.brand === 'lark' ? 'lark' : 'feishu';
    const appId = typeof input.appId === 'string' ? input.appId.trim() : '';
    const appSecret = typeof input.appSecret === 'string' ? input.appSecret.trim() : '';
    if (!MANUAL_FEISHU_APP_ID_RE.test(appId)) {
      this.patch(id, {
        status: 'failed',
        error: 'invalid_app_id',
        message: 'App ID 格式无效，请填写飞书/Lark 开放平台提供的 cli_ 开头 App ID。',
      });
      return;
    }
    if (!isValidManualAppSecret(appSecret)) {
      this.patch(id, {
        status: 'failed',
        error: 'invalid_app_secret',
        message: 'App Secret 不能为空且不能包含控制字符。',
      });
      return;
    }
    const workingDir = input.workingDir?.trim() || '~';
    const bad = invalidWorkingDirs({ workingDir });
    if (bad.length > 0) {
      this.patch(id, {
        status: 'failed',
        error: 'invalid_working_dir',
        message: `目录不存在或不是目录: ${bad.join(', ')}`,
      });
      return;
    }
    const entries = (input.allowedUsers ?? []).map(entry => entry.trim()).filter(Boolean);
    const invalidOwners = findInvalidAllowedUserEntries(entries);
    if (invalidOwners.length > 0) {
      this.patch(id, {
        status: 'failed',
        error: 'invalid_entries',
        message: `不是完整邮箱、手机号（大陆 11 位 / 海外带 + 国家码）、union_id(on_) 或 open_id(ou_)：${invalidOwners.join(', ')}`,
      });
      return;
    }
    if (!hasOwnerEntry(entries)) {
      this.patch(id, {
        status: 'failed',
        error: 'no_owner',
        message: '至少需要填写一个完整邮箱、手机号（大陆 11 位 / 海外带 + 国家码）、union_id(on_) 或 open_id(ou_) 作为管理员。',
      });
      return;
    }
    const configuredBots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
    if (configuredBots.some((bot: any) => bot?.larkAppId === appId)) {
      throw new DuplicateAppIdError(appId);
    }
    const cliId: CliId = input.cliId ?? 'claude-code';
    const appName = input.appName?.trim() || undefined;
    try {
      validateCliLaunchModeConfig({
        cliId,
        cliLaunchMode: input.cliLaunchMode,
        wrapperCli: input.wrapperCli,
      }, 'Dashboard manual bot');
    } catch (error) {
      this.patch(id, {
        status: 'failed',
        error: 'invalid_launch_mode_config',
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    this.patch(id, {
      status: 'verifying',
      appId,
      brand,
      cliId,
      workingDir,
      ...(appName ? { appName } : {}),
    });

    if (this.isCancelled(id)) return;
    let cred: Awaited<ReturnType<ValidateCredentialsFn>>;
    try {
      cred = await this.validateCredentials(appId, appSecret, brand);
    } catch (err) {
      if (this.isCancelled(id)) return;
      this.patchManualThrownFailure(id, 'validate_credentials', appId, brand, appSecret, err);
      return;
    }
    if (this.isCancelled(id)) return;
    if (!cred.ok) {
      this.patchManualValidationFailure(id, 'validate_credentials', appId, brand, appSecret, cred);
      return;
    }

    const tokenForProbe = 'tenantAccessToken' in cred && typeof cred.tenantAccessToken === 'string'
      ? cred.tenantAccessToken
      : undefined;
    let botCapabilityWarning: BotCapabilityProbeWarning | undefined;
    if (this.probeBotCapability || tokenForProbe) {
      const probeFn = this.probeBotCapability ?? probeManualBotCapability;
      const probeSecrets = tokenForProbe ? [tokenForProbe] : [];
      let botProbe: ManualBotCapabilityProbeResult | undefined;
      try {
        botProbe = await probeFn(appId, appSecret, brand, {
          tenantAccessToken: tokenForProbe ?? '',
          ...(signal ? { signal } : {}),
        });
      } catch (err) {
        if (this.isCancelled(id)) return;
        if (isNetworkLikeError(err)) {
          const net = classifyLarkNetworkError(err);
          const safeDetail = sanitizeLarkNetworkDetail(net.detail, {
            networkSubtype: net.subtype,
            httpStatus: net.httpStatus,
            posixCode: net.posixCode,
          });
          botCapabilityWarning = {
            error: manualOnboardingErrorCodeForKind('network'),
            networkSubtype: net.subtype,
            ...(net.httpStatus !== undefined ? { httpStatus: net.httpStatus } : {}),
            ...(net.posixCode ? { posixCode: net.posixCode } : {}),
            ...(safeDetail ? { detail: safeDetail } : {}),
          };
        } else {
          botCapabilityWarning = { error: manualOnboardingErrorCodeForKind('unknown') };
        }
        logger.warn(`[bot-onboarding] manual bot-info probe inconclusive (${appId}, brand=${brand})`);
      }
      if (this.isCancelled(id)) return;
      if (botProbe && !botProbe.ok) {
        if (isDeterministicBotCapabilityFailure(botProbe.error)) {
          this.patchManualValidationFailure(
            id,
            'bot_info',
            appId,
            brand,
            appSecret,
            botProbe,
            probeSecrets,
          );
          return;
        }
        const isNetWarning = botProbe.error === 'network';
        const sanitizedDetail = isNetWarning
          ? sanitizeLarkNetworkDetail(botProbe.detail, {
              networkSubtype: botProbe.networkSubtype,
              httpStatus: botProbe.httpStatus,
              posixCode: botProbe.posixCode,
              budgetMs: botProbe.budgetMs,
            })
          : sanitizeLarkStructuredDetail(botProbe.detail, {
              apiCode: botProbe.apiCode,
              httpStatus: botProbe.httpStatus,
            });
        botCapabilityWarning = {
          error: manualOnboardingErrorCodeForKind(botProbe.error),
          ...(sanitizedDetail ? { detail: sanitizedDetail } : {}),
          ...(botProbe.apiCode !== undefined ? { apiCode: botProbe.apiCode } : {}),
          ...(botProbe.networkSubtype ? { networkSubtype: botProbe.networkSubtype } : {}),
          ...(botProbe.httpStatus !== undefined ? { httpStatus: botProbe.httpStatus } : {}),
          ...(botProbe.posixCode ? { posixCode: botProbe.posixCode } : {}),
          ...(botProbe.nonJsonResponse ? { nonJsonResponse: true } : {}),
        };
        logger.warn(
          `[bot-onboarding] manual bot-info probe inconclusive (${appId}, brand=${brand}, error=${botCapabilityWarning.error}`
          + `${botProbe.apiCode !== undefined ? `, code=${botProbe.apiCode}` : ''})`,
        );
      }
    }

    const unusable = await this.detectUnusableOwners(appId, appSecret, brand, entries);
    if (this.isCancelled(id)) return;
    if (unusable.length > 0) {
      this.patch(id, {
        status: 'failed',
        error: 'unusable_owner',
        message: `以下管理员身份在当前应用中无法解析（可能是其他应用的 open_id，或邮箱/手机号不在本企业）：${unusable.join(', ')}。请改用本企业邮箱、手机号或 union_id(on_)。`,
      });
      return;
    }

    const bot: Record<string, any> = {
      larkAppId: appId,
      larkAppSecret: appSecret,
      cliId,
      ...(input.wrapperCli ? { wrapperCli: input.wrapperCli } : {}),
      ...(input.cliLaunchMode ? { cliLaunchMode: input.cliLaunchMode } : {}),
      ...(input.dirMode === 'fixed' ? { defaultWorkingDir: workingDir } : { workingDir }),
      ...(input.model ? { model: input.model } : {}),
      // Match web/sdk onboarding: keep free-text user labels in `displayName`,
      // never copying them into supervisor process identifier `name` (where
      // "dashboard", "plugin-*", or duplicate labels would break live start/restart).
      ...(appName ? { displayName: appName } : {}),
      ...(brand === 'lark' ? { brand: 'lark' } : {}),
      allowedUsers: entries,
    };

    const addedBotIndex = await this.persistNewManualBot(id, bot);
    if (this.isCancelled(id)) return;
    await this.runLiveStart(id, appId);
    this.patch(id, {
      status: 'completed',
      appId,
      appName: appName ?? appId,
      brand,
      cliId,
      workingDir,
      addedBotIndex,
      remainingSteps: this.remainingStepsWithScopeFile(appId, brand),
      ...(botCapabilityWarning ? { botCapabilityWarning } : {}),
    });
  }

  private async run(id: string, input: BotOnboardingInput = {}, signal?: AbortSignal): Promise<void> {
    if (this.isCancelled(id)) return;
    // Fill only the NEW blank fixed default before any remote app/credential
    // work. Explicit paths keep their existing per-flow validation, and clones
    // use their source config without creating an unused default workspace.
    if (!input.cloneSourceAppId && input.dirMode === 'fixed' && !input.workingDir?.trim()) {
      const directory = validateNewBotWorkingDir(input.workingDir, input.dirMode);
      if (!directory.validation.ok) {
        this.patch(id, {
          status: 'failed',
          error: 'invalid_working_dir',
          message: `目录不存在或不是目录: ${directory.validation.path}`,
        });
        return;
      }
      input = { ...input, workingDir: directory.workingDir };
    }
    if (input.registrationMode === 'local') {
      await this.runLocal(id, input);
      return;
    }
    if (input.registrationMode === 'manual') {
      await this.runManual(id, input, signal);
      return;
    }
    assertBotsJsonValidOrAbsent(this.opts.botsJsonPath);
    const configuredBots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
    const cloneSource = input.cloneSourceAppId
      ? configuredBots.find((bot: any) => bot?.larkAppId === input.cloneSourceAppId)
      : undefined;
    if (input.cloneSourceAppId && !cloneSource) {
      this.patch(id, { status: 'failed', error: 'clone_source_not_found', message: '源机器人不存在' });
      return;
    }
    if (cloneSource?.localIdentity === true) {
      this.patch(id, {
        status: 'failed',
        error: 'local_clone_unsupported',
        message: '本地机器人不支持克隆；未创建飞书应用。',
      });
      return;
    }
    // Freeze the resolved name before any asynchronous work. Later bot list
    // changes must not make the name drift midway through onboarding.
    const appName = cloneSource
      ? resolveCloneAppName(
          input.appName,
          [cloneSource.displayName, cloneSource.name, input.cloneSourceAppId]
            .find(value => typeof value === 'string' && value.trim()),
          this.now(),
        )
      : resolveSetupAppName(input.appName, configuredBots.length);
    const registrationMode = input.registrationMode ?? 'web';
    const appSource = registrationMode === 'web' && input.appSource === 'existing' ? 'existing' : 'create';
    const accessMode = input.accessMode ?? 'auto';
    this.patch(id, {
      registrationMode,
      appSource,
      accessMode,
      ...(input.requireCriticalScopesBeforeActivation
        ? { criticalScopeActivationRequired: true }
        : {}),
      // SDK/Lark compatibility mode cannot apply a custom application name, so
      // do not claim that the resolved Feishu name was used.
      ...(input.registrationMode === 'compat' ? {} : { appName }),
    });

    if (this.isCancelled(id)) return;

    let result: RegisterAppResult;
    // 网页创建使用已验证的会话邮箱作为 owner 候选。
    let sessionEmail: string | undefined;
    let initialApprovalDeferredScopes: DeferredApprovalScope[] | undefined;
    let initialApprovalDisabledRefreshToken = false;
    let initialApprovalApprovers: string[] | undefined;
    let keylessTspRequired = false;
    const autoAvoidApproval = input.autoAvoidApproval !== false;
    const registration = registrationMode === 'sdk' ? createRegistrationOptions(appName) : undefined;
    if (registrationMode !== 'web') {
      result = await this.registerWithSdk(id, registration, signal);
    } else {
      const sessionCallbacks = {
        ...(input.sessionMode === 'reuse'
          ? { disableQrLogin: true, expectedIdentity: input.expectedIdentity }
          : { forceQrLogin: true }),
        disableBytedcliFallback: true,
        autoAvoidApproval,
        ...(signal ? { signal } : {}),
        onQrCode: (info: { qrText: string; qrPayload: string }) => {
          if (this.isCancelled(id)) return;
          this.patch(id, {
            status: 'waiting_for_scan' as const,
            qrUrl: undefined,
            qrDataUrl: this.renderQrDataUrl(info.qrPayload),
            expireAt: this.now() + 120_000,
          });
        },
        onStatus: (message: string) => {
          if (this.isCancelled(id)) return;
          this.patch(id, { message });
        },
      };
      const created = appSource === 'existing'
        ? await this.readExistingApp({ appId: input.existingAppId!, ...sessionCallbacks })
        : await this.createApp({ name: appName, ...sessionCallbacks });
      if (this.isCancelled(id)) return;
      if (created.ok) {
        result = created;
        keylessTspRequired = created.keylessTspRequired === true;
        sessionEmail = created.sessionIdentity?.email?.trim() || undefined;
        if (created.approvalDeferredScopes?.length) {
          initialApprovalDeferredScopes = created.approvalDeferredScopes;
        }
        if (created.approvalDisabledRefreshToken) {
          initialApprovalDisabledRefreshToken = true;
        }
        if (created.approvalCompatibility?.initialHumanApprovers.length) {
          initialApprovalApprovers = created.approvalCompatibility.initialHumanApprovers;
        }
      } else if (created.appId) {
        this.patch(id, {
          status: 'failed',
          appId: created.appId,
          error: created.reason,
          permission: {
            ok: false,
            reason: created.reason,
            message: created.message,
            ...(created.approvalDeferredScopes?.length
              ? { approvalDeferredScopes: created.approvalDeferredScopes }
              : {}),
            ...(created.approvalDeferredScopes?.length || created.approvalDisabledRefreshToken
              ? { approvalConsoleUrl: buildApprovalConsoleUrl(created.appId, 'feishu') }
              : {}),
            ...(created.approvalDisabledRefreshToken ? { approvalDisabledRefreshToken: true } : {}),
            ...(created.approvalCompatibility?.initialHumanApprovers.length
              ? { approvalInitialApprovers: created.approvalCompatibility.initialHumanApprovers }
              : {}),
          },
          message: appSource === 'existing'
            ? `${created.message}；已有应用 ${created.appId} 的进度已保留，可重试同一应用，不会创建第二个应用。`
            : `${created.message}；应用已经创建。为避免重复创建，本任务不会重试创建。可在开放平台读取 App Secret 后运行 botmux setup add --app-id ${created.appId} --app-secret <APP_SECRET> --allowed-users <OWNER_EMAIL> --open-platform-auto 继续。`,
        });
        return;
      } else {
        // Never surprise the user with a second QR. The frontend may offer a
        // clearly labelled compatibility action that starts a separate job.
        this.patch(id, { status: 'failed', error: created.reason, message: created.message });
        return;
      }
    }

    if (this.isCancelled(id)) return;

    if (!result.ok) {
      this.patch(id, { status: 'failed', error: result.error, message: result.message, qrUrl: undefined, qrDataUrl: undefined });
      return;
    }
    // brand (feishu / lark) 由扫码 tenant_brand 自动识别后落盘；daemon 链路
    // 全程从 BotConfig.brand 派生域名，feishu / lark 都能直接跑。
    this.patch(id, {
      status: 'verifying', appId: result.appId, brand: result.brand,
      keylessTspRequired: keylessTspRequired || undefined,
      message: undefined, qrUrl: undefined, qrDataUrl: undefined,
    });
    const requiresHosted = keylessTspRequired || accessMode === 'hosted';
    // Enforced keyless apps have no Secret to validate. Explicit hosted mode is
    // validated through the proxy immediately after enrollment instead.
    const validation = requiresHosted
      ? { ok: true as const }
      : await this.validateCredentials(result.appId, result.appSecret, result.brand);
    if (this.isCancelled(id)) return;
    if (!validation.ok) {
      this.patch(id, {
        status: 'failed',
        error: 'credential_validation_failed',
        message: 'message' in validation ? validation.message : 'credential validation failed',
      });
      return;
    }

    const bots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
    if (bots.some((bot: any) => bot?.larkAppId === result.appId)) {
      this.patch(id, { status: 'failed', error: 'duplicate_app', message: 'App ID already exists in bots.json' });
      return;
    }

    // CLI / 工作目录 / model 来自前端表单。run() 已填充 fixed 空值；
    // card/旧调用方空值仍是扫描根 ~，显式路径沿用各入口原有校验。
    let cliId: CliId = input.cliId ?? 'claude-code';
    let workingDir = input.workingDir?.trim() || '~';
    let bot: Record<string, any> = {
      larkAppId: result.appId,
      larkAppSecret: result.appSecret,
      cliId,
      // aiden × claude/codex 等启动前缀；普通 CLI 不写此字段。
      ...(input.wrapperCli ? { wrapperCli: input.wrapperCli } : {}),
      ...(input.cliLaunchMode ? { cliLaunchMode: input.cliLaunchMode } : {}),
      // 'fixed' → defaultWorkingDir（新话题直接启动、不弹卡片，扫描根回退 ~）；
      // 'card'/缺省 → workingDir（仓库选择卡片扫描根，兼容旧调用方语义）。
      ...(input.dirMode === 'fixed' ? { defaultWorkingDir: workingDir } : { workingDir }),
    };
    if (input.model && input.model.trim()) bot.model = input.model.trim();
    // brand 落盘：只在国际版写字段，feishu 留空（向后兼容，见 normalizeBrand）。
    if (result.brand === 'lark') {
      bot.brand = 'lark';
    }
    if (cloneSource) {
      bot = cloneBotConfig(cloneSource, bot);
      cliId = bot.cliId ?? 'claude-code';
      workingDir = bot.defaultWorkingDir ?? bot.workingDir ?? '~';
    }
    if (input.autoAvoidApproval === false) {
      bot.autoAvoidApproval = false;
    } else if (input.autoAvoidApproval === true) {
      delete bot.autoAvoidApproval;
    }
    const effectiveAutoAvoidApproval = bot.autoAvoidApproval !== false;
    try {
      validateCliLaunchModeConfig({
        cliId: bot.cliId,
        cliLaunchMode: bot.cliLaunchMode,
        wrapperCli: bot.wrapperCli,
        cliRuntime: bot.cliRuntime,
        cliPathOverride: bot.cliPathOverride,
        sandbox: bot.sandbox,
        readIsolation: bot.readIsolation,
      }, 'Dashboard onboarding bot');
    } catch (e) {
      this.patch(id, {
        status: 'failed',
        error: 'invalid_launch_mode_config',
        message: (e as Error).message,
      });
      return;
    }
    // 注意：此处 **不** 立刻把 bot 写进 bots.json。空 allowedUsers 的 bot 一旦落盘,
    // 就是一个「可被 botmux start/restart 读取、运行时按无白名单全开放」的 fail-open
    // 隐患（哪怕没出 restart hint, 关弹窗 / 重启 / pm2 重启都会以开放模式起）。
    // 只有「能确认 owner」时才落盘——见下方两条路径。

    // 跑 setup 同款开放平台自动配置 (导入权限 / 配 redirect / 建并发版)。
    if (this.isCancelled(id)) return;
    const rawAuto = await this.runPermissionAutomation(id, result.appId, result.brand, {
      cliId,
      workingDir,
      registrationMode,
      appJustCreated: appSource === 'create',
      registration: registration?.addons && { credentials: result, addons: registration.addons },
      requireVerifiedEvents: input.requireCriticalScopesBeforeActivation === true,
      excludeScopes: deferredScopesToBuckets(initialApprovalDeferredScopes),
      autoAvoidApproval: effectiveAutoAvoidApproval,
      signal,
    });
    if (this.isCancelled(id)) return;
    const mergedDeferredScopes = mergeDeferredApprovalScopes(
      initialApprovalDeferredScopes,
      rawAuto.approvalDeferredScopes,
    );
    const mergedDisabledRefreshToken = Boolean(
      initialApprovalDisabledRefreshToken || rawAuto.approvalDisabledRefreshToken,
    );
    const auto: OpenPlatformAutomationResult = rawAuto.ok
      ? {
          ...rawAuto,
          ...(mergedDeferredScopes.length > 0 ? { approvalDeferredScopes: mergedDeferredScopes } : {}),
          ...(mergedDisabledRefreshToken ? { approvalDisabledRefreshToken: true } : {}),
          ...(initialApprovalApprovers?.length && !rawAuto.approvalCompatibility?.initialHumanApprovers.length
            ? {
                approvalCompatibility: rawAuto.approvalCompatibility ?? {
                  triggered: true,
                  resolvedAutoApproved: true,
                  deferredScopes: mergedDeferredScopes,
                  disabledRefreshToken: mergedDisabledRefreshToken,
                  initialHumanApprovers: initialApprovalApprovers,
                  remainingHumanApprovers: [],
                  probeCount: 0,
                  stopReason: 'resolved_exact',
                },
              }
            : {}),
        }
      : {
          ...rawAuto,
          ...(mergedDeferredScopes.length > 0 ? { approvalDeferredScopes: mergedDeferredScopes } : {}),
          ...(mergedDisabledRefreshToken ? { approvalDisabledRefreshToken: true } : {}),
        };
    const deferredBuckets = deferredScopesToBuckets(mergedDeferredScopes);
    if (deferredBuckets) {
      // 落盘到 bots.json（含 needs_owner → submitOwner 路径），避免 daemon 启动权限自愈
      // 把这些需审批权限悄悄补回去把应用锁进审核中。
      bot.approvalDeferredScopes = deferredBuckets;
    }
    // Every managed initial App first reaches one durable activation-pending
    // snapshot. Even when scopes are immediately stable, starting here would
    // leave a crash window between the exact PM2 ACK and persistence of the
    // owner-session event/version ACK. The Web helper always completes this
    // same job through the singleflight scope-propagation endpoint.
    const activationPending = input.requireCriticalScopesBeforeActivation === true;
    if (activationPending) {
      bot.activationPending = true;
      this.patch(id, { activationPending: true });
    }

    // 关键顺序：先确认 owner, 再决定是否落盘 + 终态。completed 必须意味着「bots.json
    // 里这个 bot 带着至少一个 owner」, 绝不产出空 allowedUsers 的可启动 bot。
    let ownerEntry: string | undefined;
    // Native ou_ to persist as the resolve-independent fail-safe recipient —
    // only when the scanner path verifies it belongs to THIS app (below).
    let ownerOpenId: string | undefined;
    if (requiresHosted && sessionEmail) {
      // The Open Platform session was already authenticated and identity-checked.
      // Keep the full email as owner; never copy an app-scoped ou_ from another app
      // and do not call contact APIs with an empty Secret.
      ownerEntry = sessionEmail;
    }
    if (!requiresHosted && result.userOpenId) {
      if (this.isCancelled(id)) return;
      // registerApp 返回的 open_id 来自扫码链路; 用新 app 自身凭证验证, 失败不
      // fallback 写入该 (常为跨 app 的) ou_——避免把其他 app 视角的 open_id 固化
      // 成 owner, 导致 /grant 和授权卡片一直判 non-owner。
      ownerEntry = await resolveScannerAllowedUser(result.appId, result.appSecret, result.userOpenId, result.brand);
      if (this.isCancelled(id)) return;
      // Verified against this app (ownerEntry set) → the native open_id is a
      // trustworthy owner anchor; store it raw so a boot-time contact-API blip
      // can't strip our only DM recipient. (Skip on the email path below: no
      // native open_id there, only an on_/email that still needs resolving.)
      if (ownerEntry) ownerOpenId = result.userOpenId;
    }
    if (!ownerEntry && sessionEmail) {
      if (this.isCancelled(id)) return;
      // Web 主路径：创建应用的登录账号邮箱就是 owner（表单第一步已展示并确认），
      // 不再让用户手填一遍。能解析成 union_id 就落 on_；无法证伪（scope 未生效 /
      // 网络错误）直接落邮箱，运行时 resolveAllowedUsers 会再解析成本 app open_id；
      // 只有确凿不在本企业时才回落 needs_owner。
      ownerEntry = await resolveSessionEmailAllowedUser(result.appId, result.appSecret, sessionEmail, result.brand);
      if (this.isCancelled(id)) return;
    }

    if (this.isCancelled(id)) return;
    if (ownerEntry) {
      const ownedBot = { ...bot, allowedUsers: [ownerEntry], ...(ownerOpenId ? { ownerOpenId } : {}) };
      if (requiresHosted) {
        this.pendingBots.set(id, ownedBot);
        this.finalizePermissions(id, result.appId, result.brand, undefined, auto, 'needs_hosted_enrollment');
        if (keylessTspRequired && accessMode === 'direct') {
          this.patch(id, {
            error: 'keyless_tsp_requires_hosted',
            message: '该应用已强制无密钥认证，不能选择本地直连；点击“重新检测并完成托管”将保留此 App ID 并改走中心化托管。',
          });
          this.savePendingJobs();
          return;
        }
        this.patch(id, {
          message: keylessTspRequired
            ? '已识别为强制无密钥应用；owner、权限与 App ID 均已保留，请在中心化平台一步确认完成托管。'
            : '已保留应用与权限进度，请在中心化平台确认托管接入。',
        });
        this.savePendingJobs();
        await this.prepareHostedHandoff(id);
        return;
      }
      const addedBotIndex = await this.persistBot(id, ownedBot);
      if (this.isCancelled(id)) return;
      if (!activationPending) {
        await this.runLiveStart(id, result.appId);
      }
      this.finalizePermissions(id, result.appId, result.brand, addedBotIndex, auto, 'completed');
    } else {
      // owner 没法自动确认：bot 先不落盘, 暂存内存等用户手动填 owner 校验通过后再写。
      this.pendingBots.set(id, bot);
      if (sessionEmail) this.patch(id, { suggestedOwner: sessionEmail });
      this.finalizePermissions(id, result.appId, result.brand, undefined, auto, 'needs_owner');
      this.savePendingJobs();
    }
  }

  private async prepareHostedHandoff(id: string): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job?.appId || job.status !== 'needs_hosted_enrollment'
      || this.isCancelled(id) || !this.pendingBots.has(id)) return false;
    try {
      if (!this.createHostedHandoff) {
        throw new HostedEnrollmentError(
          'platform_not_bound',
          '该飞书应用已启用无密钥（TSP）认证。请先执行 botmux bind <平台地址> 绑定中心化平台，再点击重试。',
          403,
        );
      }
      const claim = await this.createHostedHandoff(job.appId);
      if (this.isCancelled(id) || this.jobs.get(id)?.status !== 'needs_hosted_enrollment'
        || !this.pendingBots.has(id)) return false;
      this.patch(id, {
        status: 'needs_hosted_enrollment',
        accessMode: 'hosted',
        hostedHandoffUrl: claim.handoffUrl,
        hostedClaimExpiresAt: claim.expiresAt,
        error: undefined,
        message: '托管确认链接已就绪；请在打开的开放平台页面用当前账号确认，完成后本机将自动接入。',
      });
      this.savePendingJobs();
      return true;
    } catch (error) {
      if (this.isCancelled(id)) return false;
      this.patch(id, {
        status: 'needs_hosted_enrollment',
        hostedHandoffUrl: undefined,
        hostedClaimExpiresAt: undefined,
        error: error instanceof HostedEnrollmentError ? error.code : 'hosted_enrollment_failed',
        message: error instanceof HostedEnrollmentError
          ? error.message
          : '托管确认链接创建失败；App ID 与 owner 进度已保留，可安全重试',
      });
      this.savePendingJobs();
      return false;
    }
  }

  /** Re-probe the exact existing app, then hand off to platform SSO; never creates another app. */
  async retryHostedEnrollment(id: string): Promise<{ ok: boolean; error?: string; message?: string }> {
    const job = this.jobs.get(id);
    const pending = this.pendingBots.get(id);
    if (!job || !pending) return { ok: false, error: 'unknown_onboarding_job' };
    if (job.status !== 'needs_hosted_enrollment') return { ok: false, error: 'not_awaiting_hosted_enrollment' };
    if (this.isCancelled(id) || !job.appId) return { ok: false, error: 'onboarding_cancelled' };
    const detected = await this.readExistingApp({
      appId: job.appId,
      disableQrLogin: true,
      disableBytedcliFallback: true,
    });
    if (this.isCancelled(id)) return { ok: false, error: 'onboarding_cancelled' };
    if (this.pendingBots.get(id) !== pending) return { ok: false, error: 'hosted_retry_superseded' };
    if (this.jobs.get(id)?.status !== 'needs_hosted_enrollment') {
      return { ok: false, error: 'hosted_retry_superseded' };
    }
    if (!detected.ok) {
      const message = `${detected.message}；已保留 App ID ${job.appId}，不会重复创建应用。`;
      this.patch(id, { error: detected.reason, message });
      this.savePendingJobs();
      return { ok: false, error: detected.reason, message };
    }
    this.pendingBots.set(id, { ...pending, larkAppSecret: detected.appSecret });
    const message = detected.keylessTspRequired
      ? '重新检测确认该应用仍强制无密钥；请在中心化平台一步确认完成托管。'
      : '凭证检测完成；按当前选择继续通过中心化平台完成托管。';
    this.patch(id, {
      accessMode: 'hosted',
      keylessTspRequired: detected.keylessTspRequired === true,
      error: undefined,
      message,
    });
    this.savePendingJobs();
    const ready = await this.prepareHostedHandoff(id);
    const current = this.jobs.get(id);
    return ready
      ? { ok: true, message: current?.message }
      : { ok: false, error: current?.error, message: current?.message };
  }

  /** Platform-tunnel apply entry. The request never carries owner; only the private pending store supplies it. */
  async applyHostedEnrollment(request: HostedBotEnrollmentRequest): Promise<HostedBotEnrollmentResult> {
    const pendingMatches = [...this.pendingBots.entries()].filter(([id, bot]) => (
      bot.larkAppId === request.appId && this.jobs.get(id)?.status === 'needs_hosted_enrollment'
    ));
    if (pendingMatches.length > 1) {
      throw new HostedEnrollmentError('enrollment_conflict', '同一应用存在多个待托管任务', 409);
    }
    const pending = pendingMatches[0];
    const existingHosted = readBotsJsonOrEmpty(this.opts.botsJsonPath)
      .some(entry => entry?.larkAppId === request.appId && entry.larkTransport?.mode === 'hosted');
    const jobId = pending?.[0];
    if (jobId) this.beginHostedApply(jobId);
    try {
      if (!this.applyHostedEnrollmentFn) {
        throw new HostedEnrollmentError('platform_not_bound', '本机托管接入尚未就绪', 503);
      }
      const result = await this.applyHostedEnrollmentFn(request, {
        ...(existingHosted ? {} : pending ? { createBot: pending[1] } : {}),
        beforeCommit: () => {
          if (pending && this.isCancelled(pending[0])) throw new OnboardingCancelledError();
        },
        onCommitted: () => {
          if (pending) this.committedJobs.add(pending[0]);
        },
      });
      if (pending) this.completeHostedJob(pending[0], result.hostedBotId);
      return result;
    } catch (error) {
      if (pending && !(error instanceof OnboardingCancelledError)) {
        // A serialized concurrent apply (or a platform redelivery) may already
        // have committed this app while this call lost or rolled back. Reconcile
        // with the durable row before touching the shared job: a loser must not
        // delete the winner's commit marker or reopen a completed job.
        const rowStillHosted = readBotsJsonOrEmpty(this.opts.botsJsonPath)
          .some(entry => entry?.larkAppId === request.appId && entry.larkTransport?.mode === 'hosted');
        if (rowStillHosted) {
          this.committedJobs.add(pending[0]);
        } else {
          // This apply's commit was rolled back or never landed. Re-arm the
          // private owner draft so the job stays retryable instead of becoming
          // an orphan that returns unknown_onboarding_job after a restart.
          this.committedJobs.delete(pending[0]);
          this.pendingBots.set(pending[0], pending[1]);
          this.patch(pending[0], {
            status: 'needs_hosted_enrollment',
            error: error instanceof HostedEnrollmentError ? error.code : 'hosted_enrollment_failed',
            message: error instanceof HostedEnrollmentError
              ? error.message
              : '托管接入失败；已保留 App ID，可重试且不会重复创建应用',
          });
          this.savePendingJobs();
        }
      }
      throw error;
    } finally {
      if (jobId) this.endHostedApply(jobId);
    }
  }

  private beginHostedApply(id: string): void {
    this.hostedApplyInFlight.set(id, (this.hostedApplyInFlight.get(id) ?? 0) + 1);
  }

  private endHostedApply(id: string): void {
    const next = (this.hostedApplyInFlight.get(id) ?? 1) - 1;
    if (next <= 0) this.hostedApplyInFlight.delete(id);
    else this.hostedApplyInFlight.set(id, next);
  }

  private completeHostedJob(id: string, hostedBotId: string): void {
    const configured = readBotsJsonOrEmpty(this.opts.botsJsonPath);
    const addedBotIndex = configured.findIndex(entry => entry?.larkAppId === this.jobs.get(id)?.appId);
    if (addedBotIndex < 0) throw new Error('hosted enrollment committed row is missing');
    const persisted = configured[addedBotIndex];
    this.pendingBots.delete(id);
    this.committedJobs.add(id);
    this.patch(id, {
      status: 'completed',
      accessMode: 'hosted',
      transportMode: 'hosted',
      hostedBotId,
      hostedHandoffUrl: undefined,
      hostedClaimExpiresAt: undefined,
      addedBotIndex,
      activationPending: persisted.activationPending === true,
      liveStarted: persisted.activationPending === true ? false : true,
      liveStartMessage: '已通过中心化平台托管并启动',
      error: undefined,
      message: persisted.activationPending === true ? '托管接入完成，等待关键权限稳定回读' : undefined,
    });
    this.savePendingJobs();
    this.requireDurableManagedInitialJobs();
  }

  private async registerWithSdk(id: string, options?: RegisterAppOptions, signal?: AbortSignal): Promise<RegisterAppResult> {
    return this.registerApp({
      ...options,
      ...(signal ? { signal } : {}),
      onQRCodeReady: info => {
        if (this.isCancelled(id)) return;
        this.patch(id, {
          status: 'waiting_for_scan',
          qrUrl: info.url,
          qrDataUrl: options?.addons ? undefined : this.renderQrDataUrl(info.url),
          expireAt: this.now() + info.expireIn * 1000,
        });
      },
      onStatusChange: info => {
        if (this.isCancelled(id)) return;
        if (info.status === 'slow_down') this.patch(id, { message: 'slow_down' });
        if (info.status === 'domain_switched') this.patch(id, { message: 'domain_switched' });
      },
    });
  }

  /**
   * Locked read-modify-write that re-validates BOTH `previous` AND `next`
   * against the full daemon loader (`parseBotConfigsFromText` + pure checks)
   * INSIDE the file lock, closing TOCTOU gaps and preventing corrupt/drifted
   * generations from ever being written to `bots.json`.
   */
  private mutateBotsJsonValidated<T>(
    mutation: (previous: any[]) => { bots: any[]; result: T },
  ): T {
    let callbackEntered = false;
    try {
      return mutateBotsJsonAtomic(this.opts.botsJsonPath, previous => {
        callbackEntered = true;
        assertBotsArrayValidForDaemon(previous);
        const outcome = mutation(previous);
        assertBotsArrayValidForDaemon(outcome.bots);
        return outcome;
      });
    } catch (err) {
      if (
        !callbackEntered
        && (
          err instanceof SyntaxError
          || (err instanceof Error && err.message === `${this.opts.botsJsonPath} must contain a JSON array`)
        )
      ) {
        throw new InvalidBotsJsonError(err.message);
      }
      throw err;
    }
  }

  /** Create-only local append: allocate against the locked generation, never upsert. */
  private async persistNewLocalBot<T extends {
    larkAppId?: string;
    displayName?: string;
    name?: string;
  }>(id: string, record: T): Promise<{ bot: T & { larkAppId: string }; index: number }> {
    if (this.isCancelled(id)) throw new OnboardingCancelledError();
    let allocated: (T & { larkAppId: string }) | undefined;
    try {
      return await this.runBotsMutation(() => this.mutateBotsJsonValidated(bots => {
        if (this.isCancelled(id)) throw new OnboardingCancelledError();
        allocated = normalizeBotConfig(reallocateLocalBotId(
          record,
          bots.map((bot: any) => String(bot?.larkAppId ?? '')).filter(Boolean),
        ));
        const index = bots.length;
        this.committedJobs.add(id);
        return {
          bots: [...bots, allocated],
          result: { bot: allocated, index },
        };
      }));
    } catch (error) {
      // The file rename may already have succeeded when a coordinator's
      // post-write commit fails. Reconcile that exact record instead of letting
      // a no-appId failure trigger a second create/append on local retry.
      if (!allocated || error instanceof OnboardingCancelledError) {
        throw error;
      }
      const expected = allocated as Record<string, any>;
      const bots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
      const index = bots.findIndex((bot: any) => sameBotRecord(bot, expected));
      if (index < 0) {
        this.committedJobs.delete(id);
        throw error;
      }
      return { bot: bots[index], index };
    }
  }

  /** Create-only atomic append for manual onboarding: rejects duplicate larkAppId & colliding process names under lock, and reconciles uncertain post-rename commits. */
  private async persistNewManualBot(id: string, bot: Record<string, any>): Promise<number> {
    if (this.isCancelled(id)) throw new OnboardingCancelledError();
    const normalized = normalizeBotConfig(bot);
    let writeAttempted = false;
    try {
      return await this.runBotsMutation(() => this.mutateBotsJsonValidated(previous => {
        if (this.isCancelled(id)) throw new OnboardingCancelledError();
        if (previous.some((entry: any) => entry?.larkAppId === normalized.larkAppId)) {
          throw new DuplicateAppIdError(String(normalized.larkAppId));
        }
        const index = previous.length;
        const next = [...previous, normalized];
        assertUniqueBotProcessNames(next);
        writeAttempted = true;
        this.committedJobs.add(id);
        return {
          bots: next,
          result: index,
        };
      }));
    } catch (error) {
      if (
        !writeAttempted
        || error instanceof OnboardingCancelledError
        || error instanceof DuplicateAppIdError
      ) {
        throw error;
      }
      // If `renameSync` already committed the file before a coordinator post-write
      // error threw, reconcile our exact record and continue to live-start instead
      // of stranding the user with `duplicate_app` on retry.
      const bots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
      const index = bots.findIndex(entry => sameBotRecord(entry, normalized));
      if (index < 0) {
        this.committedJobs.delete(id);
        throw error;
      }
      return index;
    }
  }

  /** 把 bot append/更新进 bots.json（按 larkAppId upsert, 幂等），返回它的行号。 */
  private async persistBot(id: string, bot: Record<string, any>): Promise<number> {
    if (this.isCancelled(id)) throw new OnboardingCancelledError();
    const normalized = normalizeBotConfig(bot);
    let writeAttempted = false;
    try {
      return await this.runBotsMutation(() => this.mutateBotsJsonValidated(previous => {
        if (this.isCancelled(id)) throw new OnboardingCancelledError();
        const existing = previous.findIndex((b: any) => b?.larkAppId === bot.larkAppId);
        writeAttempted = true;
        this.committedJobs.add(id);
        if (existing >= 0) {
          const next = [...previous];
          next[existing] = normalized;
          return { bots: next, result: existing };
        }
        const index = previous.length;
        return { bots: [...previous, normalized], result: index };
      }));
    } catch (error) {
      if (!writeAttempted || error instanceof OnboardingCancelledError) throw error;
      // A coordinator may lose its post-rename ACK. Reconcile the complete record
      // before reporting failure, and never leave a failed next-generation check
      // looking like a committed job to cancel().
      const bots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
      const index = bots.findIndex(entry => sameBotRecord(entry, normalized));
      if (index < 0) {
        this.committedJobs.delete(id);
        throw error;
      }
      return index;
    }
  }

  /**
   * 用户在 needs_owner 状态下手动提交 owner。先做格式校验, 再用新 app 凭证 best-effort
   * 校验「填的身份在本应用里是否可用」：只对能确凿判定的错误 (跨 app 的 ou_ / 不在本
   * 企业的邮箱) 拒绝；scope 未生效 / 权限不足 / 网络错误等无法证伪的情况不拦截, 避免把
   * 用户永久卡在 needs_owner。校验通过才落盘 allowedUsers 并进入 completed。
   */
  async submitOwner(id: string, rawEntries: string[]): Promise<{ ok: boolean; error?: string; message?: string }> {
    if (this.isCancelled(id)) return { ok: false, error: 'onboarding_cancelled', message: '该添加任务已取消。' };
    const job = this.jobs.get(id);
    if (!job) return { ok: false, error: 'unknown_onboarding_job' };
    if (job.status !== 'needs_owner') return { ok: false, error: 'not_awaiting_owner' };
    const pending = this.pendingBots.get(id);
    if (!pending) return { ok: false, error: 'missing_app' };

    const entries = rawEntries.map(e => e.trim()).filter(Boolean);
    const invalid = findInvalidAllowedUserEntries(entries);
    if (invalid.length > 0) {
      return { ok: false, error: 'invalid_entries', message: `不是完整邮箱、手机号（大陆 11 位 / 海外带 + 国家码）、union_id(on_) 或 open_id(ou_)：${invalid.join(', ')}` };
    }
    if (!hasOwnerEntry(entries)) {
      return { ok: false, error: 'no_owner', message: '至少需要一个完整邮箱、手机号（大陆 11 位 / 海外带 + 国家码）、union_id(on_) 或 open_id(ou_) 作为 owner。' };
    }

    if (job.keylessTspRequired && entries.some(entry => /^ou_/.test(entry))) {
      return {
        ok: false,
        error: 'cross_app_open_id_unverifiable',
        message: '无密钥应用尚未取得托管凭证，不能验证其它应用视角的 open_id(ou_)；请改用当前已验证账号的完整邮箱、手机号或 union_id(on_)。',
      };
    }

    const appId = typeof pending.larkAppId === 'string' ? pending.larkAppId : '';
    const appSecret = typeof pending.larkAppSecret === 'string' ? pending.larkAppSecret : '';
    const brand: Brand = job.brand ?? 'feishu';

    try {
      assertBotsJsonValidOrAbsent(this.opts.botsJsonPath);
    } catch (err) {
      return {
        ok: false,
        error: 'invalid_bots_json',
        message: err instanceof Error ? err.message : String(err),
      };
    }

    const unusable = await this.detectUnusableOwners(appId, appSecret, brand, entries);
    if (this.isCancelled(id)) return { ok: false, error: 'onboarding_cancelled', message: '该添加任务已取消。' };
    if (unusable.length > 0) {
      return {
        ok: false,
        error: 'unusable_owner',
        message: `以下身份在当前应用里无法解析（可能是其他应用的 open_id，或邮箱/手机号不在本企业）：${unusable.join(', ')}。请改用本企业邮箱、手机号或 union_id(on_)。`,
      };
    }

    if (job.keylessTspRequired || job.accessMode === 'hosted') {
      // Owner is now confirmed, but the bot still stays out of bots.json until
      // the platform's signed apply supplies hosted credentials.
      this.pendingBots.set(id, { ...pending, allowedUsers: entries });
      this.patch(id, {
        status: 'needs_hosted_enrollment',
        error: undefined,
        message: 'owner 已确认；请在中心化平台一步确认完成托管，App ID 与权限进度均已保留。',
      });
      this.savePendingJobs();
      await this.prepareHostedHandoff(id);
      return { ok: true };
    }

    // 校验通过才落盘：此刻 bot 第一次进入 bots.json, 且带着非空 allowedUsers。
    let addedBotIndex: number;
    try {
      addedBotIndex = await this.persistBot(id, { ...pending, allowedUsers: entries });
    } catch (err) {
      if (err instanceof OnboardingCancelledError) {
        return { ok: false, error: 'onboarding_cancelled', message: '该添加任务已取消。' };
      }
      if (err instanceof InvalidBotsJsonError) {
        return { ok: false, error: 'invalid_bots_json', message: err.message };
      }
      throw err;
    }
    this.pendingBots.delete(id);
    if (pending.activationPending === true) {
      this.patch(id, { activationPending: true });
    } else if (!this.isCancelled(id)) {
      await this.runLiveStart(id, appId);
    }
    this.patch(id, { status: 'completed', addedBotIndex });
    this.requireDurableManagedInitialJobs();
    this.savePendingJobs();
    return { ok: true };
  }

  /**
   * 跑开放平台权限自动配置 (复用 setup 的 automateOpenPlatformSetup)。只负责把进度
   * 推给前端 (configuring_permissions / waiting_for_platform_scan) 并返回结果——终态
   * 由调用方在 owner 落盘后统一决定 (见 finalizePermissions)。
   */
  private async runPermissionAutomation(
    id: string,
    appId: string,
    brand: 'feishu' | 'lark',
    meta: {
      cliId: string;
      workingDir: string;
      registrationMode: 'sdk' | 'web' | 'compat';
      appJustCreated: boolean;
      registration?: { credentials: Extract<RegisterAppResult, { ok: true }>; addons: NonNullable<RegisterAppOptions['addons']> };
      requireVerifiedEvents: boolean;
      excludeScopes?: ApprovalDeferredScopeBuckets;
      autoAvoidApproval?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<OpenPlatformAutomationResult> {
    if (this.isCancelled(id)) {
      return { ok: false, reason: 'aborted', message: '用户已取消操作' };
    }
    this.patch(id, {
      status: 'configuring_permissions',
      appId,
      cliId: meta.cliId,
      workingDir: meta.workingDir,
    });

    const callbacks = {
      onQrCode: (info: { qrText: string; qrPayload: string }) => {
        if (this.isCancelled(id)) return;
        this.patch(id, {
          status: 'waiting_for_platform_scan',
          platformQrDataUrl: this.renderQrDataUrl(info.qrPayload),
        });
      },
      onQrScanConfirmed: (info: { confirmedAt: number }) => {
        if (this.isCancelled(id)) return;
        this.confirmPlatformQrScan(id, info.confirmedAt);
      },
      onStatus: (msg: string) => {
        if (this.isCancelled(id)) return;
        // onStatus follows onQrCode while polling; keep the QR visible.
        this.patch(id, { permissionStatusMsg: msg });
      },
    };

    try {
      if (meta.registration && !meta.requireVerifiedEvents) {
        const sessionFilePath = join(dirname(this.opts.botsJsonPath), 'onboarding-sessions', `${id}.json`);
        try {
          return await this.completeRegisteredApp(meta.registration.credentials, meta.registration.addons, this.automateOpenPlatform, {
            ...callbacks,
            sessionFilePath,
            disableBytedcliFallback: true,
            ...(meta.excludeScopes ? { excludeScopes: meta.excludeScopes } : {}),
            ...(meta.autoAvoidApproval !== undefined ? { autoAvoidApproval: meta.autoAvoidApproval } : {}),
            ...(meta.signal ? { signal: meta.signal } : {}),
          });
        } finally {
          rmSync(sessionFilePath, { force: true });
        }
      }
      if (meta.registrationMode !== 'web') {
        const sessionFilePath = join(
          dirname(this.opts.botsJsonPath),
          'onboarding-sessions',
          `${id}.json`,
        );
        return await this.runOwnerPermissionAutomation(
          id,
          appId,
          brand,
          callbacks,
          sessionFilePath,
          meta.requireVerifiedEvents,
          true,
          meta.registrationMode === 'sdk' ? false : undefined,
          meta.autoAvoidApproval,
          meta.signal,
        );
      }
      const first = await this.automateOpenPlatform({
        appId,
        brand,
        // 网页创建已取得会话，补配直接复用。
        disableQrLogin: true,
        disableBytedcliFallback: true,
        requireVerifiedEvents: meta.requireVerifiedEvents,
        // 这条链路只在 run() 的建应用流程里被调到（应用几分钟前刚由本任务创建），
        // 所以允许 redirect 白名单在读失败时覆盖写；存量 bot 的权限恢复走
        // runPermissionRecovery，那边不传。
        appJustCreated: meta.appJustCreated,
        ...(meta.excludeScopes ? { excludeScopes: meta.excludeScopes } : {}),
        ...(meta.autoAvoidApproval !== undefined ? { autoAvoidApproval: meta.autoAvoidApproval } : {}),
        ...(meta.signal ? { signal: meta.signal } : {}),
        ...callbacks,
      });
      return first;
    } catch (err) {
      // automation 不应抛 (内部已结构化返回), 兜底当作失败 → 手动步骤.
      return {
        ok: false,
        reason: 'api_error',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async runPermissionRecovery(
    id: string,
    appId: string,
    appSecret: string,
    brand: 'feishu' | 'lark',
    addedBotIndex: number,
    requireCriticalScopesBeforeActivation: boolean,
    larkTransport?: LarkTransportConfig,
  ): Promise<void> {
    if (requireCriticalScopesBeforeActivation) {
      await this.holdRecoveryActivation(id, appId, addedBotIndex);
      const stopped = await this.runLiveStop(id, appId);
      if (!stopped.attempted || stopped.ok !== true) {
        throw new Error(
          `permission_recovery_deactivation_not_acknowledged${stopped.message ? `: ${stopped.message}` : ''}`,
        );
      }
      await this.markManagedDeactivated(id, appId, addedBotIndex);
    }
    this.patch(id, { status: 'configuring_permissions' });
    const sessionFilePath = join(dirname(this.opts.botsJsonPath), 'onboarding-sessions', `${id}.json`);
    const configuredBots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
    const targetBot = configuredBots[addedBotIndex]?.larkAppId === appId
      ? configuredBots[addedBotIndex]
      : configuredBots.find(b => b?.larkAppId === appId);
    const targetAutoAvoidApproval = targetBot?.autoAvoidApproval !== false;
    const auto = await withOpenPlatformAppLock(appId, async () => {
      const result = await this.runOwnerPermissionAutomation(id, appId, brand, {
        onQrCode: (info: { qrText: string; qrPayload: string }) => {
          this.patch(id, {
            status: 'waiting_for_platform_scan',
            platformQrDataUrl: this.renderQrDataUrl(info.qrPayload),
          });
        },
        onQrScanConfirmed: (info: { confirmedAt: number }) => {
          this.confirmPlatformQrScan(id, info.confirmedAt);
        },
        onStatus: (msg: string) => this.patch(id, { permissionStatusMsg: msg }),
      }, sessionFilePath, requireCriticalScopesBeforeActivation, false, undefined, targetAutoAvoidApproval);
      if (result.ok || result.approvalDeferredScopes?.length) {
        await this.syncBotApprovalDeferredScopes(appId, addedBotIndex, result);
      }
      return result;
    });
    if (!auto.ok) {
      this.finalizePermissions(id, appId, brand, addedBotIndex, auto, 'failed', 'permission_recovery_failed');
      return;
    }
    if (requireCriticalScopesBeforeActivation && !hasExactManagedAutomationAck(auto)) {
      this.finalizePermissions(id, appId, brand, addedBotIndex, {
        ok: false,
        reason: 'event_verification_failed',
        message: '受管权限恢复缺少同一 owner 会话的事件与版本精确 ACK',
      }, 'failed', 'permission_recovery_failed');
      return;
    }
    if (
      requireCriticalScopesBeforeActivation
      && this.jobs.get(id)?.platformQrScanConfirmedAt === undefined
    ) {
      throw new Error('platform_qr_scan_not_confirmed');
    }
    const stableScopeReadback = await this.stableCriticalScopeReadback(
      id,
      appId,
      appSecret,
      brand,
      larkTransport,
    );
    const scopeReadback = stableScopeReadback.readback;
    if (!stableScopeReadback.ready) {
      const failed: OpenPlatformAutomationResult = {
        ok: false,
        reason: scopeReadback.ok ? 'scope_mapping_failed' : 'api_error',
        message: scopeReadback.ok
          ? scopeReadback.missingCritical.length > 0
            ? `关键权限回读仍缺失: ${scopeReadback.missingCritical.map(scope => scope.name).join(', ')}`
            : `9 项核心权限尚未连续稳定生效（需要连续 ${this.criticalScopeStableReads} 次）`
          : `关键权限回读失败: ${scopeReadback.message}`,
        eventMode: auto.eventMode,
        verifiedEventCount: auto.verifiedEventCount,
        versionId: auto.versionId,
      };
      this.finalizePermissions(id, appId, brand, addedBotIndex, failed, 'failed', 'permission_recovery_failed');
      return;
    }
    this.finalizePermissions(id, appId, brand, addedBotIndex, auto, 'completed');
    await this.activateRecoveredBot(id, appId, addedBotIndex);
  }

  private async syncBotApprovalDeferredScopes(
    appId: string,
    addedBotIndex: number,
    auto: OpenPlatformAutomationResult,
  ): Promise<void> {
    // 快路径：新旧都没有任何 approvalDeferredScopes 时不触发额外的持久化写事务。
    const preRead = readBotsJsonOrEmpty(this.opts.botsJsonPath);
    const preEntry = preRead[addedBotIndex]?.larkAppId === appId
      ? preRead[addedBotIndex]
      : preRead.find(b => b?.larkAppId === appId);
    if (!auto.approvalDeferredScopes?.length && !preEntry?.approvalDeferredScopes) {
      return;
    }
    await this.runBotsMutation(() => {
      const bots = readBotsJsonOrEmpty(this.opts.botsJsonPath);
      const current = bots[addedBotIndex]?.larkAppId === appId
        ? bots[addedBotIndex]
        : bots.find(b => b?.larkAppId === appId);
      if (!current || typeof current !== 'object') return;
      const idx = bots.indexOf(current);
      const existing = current.approvalDeferredScopes as ApprovalDeferredScopeBuckets | undefined;
      const decision = resolveNextPersistedApprovalDeferredScopes(
        existing,
        auto,
        auto.approvalDeferredScopes ?? [],
      );
      if (decision.action === 'keep') return;
      const next = [...bots];
      const updated = { ...current };
      if (decision.action === 'set') updated.approvalDeferredScopes = decision.buckets;
      else delete updated.approvalDeferredScopes;
      if (JSON.stringify(current.approvalDeferredScopes ?? null) === JSON.stringify(updated.approvalDeferredScopes ?? null)) {
        return;
      }
      next[idx] = updated;
      writeBotsJsonAtomic(this.opts.botsJsonPath, next, bots);
    });
  }

  private async runOwnerPermissionAutomation(
    id: string,
    appId: string,
    brand: 'feishu' | 'lark',
    callbacks: Pick<OpenPlatformAutomationOptions, 'onQrCode' | 'onQrScanConfirmed' | 'onStatus'>,
    sessionFilePath: string,
    requireVerifiedEvents: boolean,
    appJustCreated = false,
    allowBlindRedirectWrite?: false,
    autoAvoidApproval?: boolean,
    signal?: AbortSignal,
  ): Promise<OpenPlatformAutomationResult> {
    try {
      return await this.automateOpenPlatform({
        appId,
        brand,
        sessionFilePath,
        forceQrLogin: true,
        disableQrLogin: false,
        disableBytedcliFallback: true,
        requireVerifiedEvents,
        appJustCreated,
        ...(allowBlindRedirectWrite === false ? { allowBlindRedirectWrite } : {}),
        ...(autoAvoidApproval !== undefined ? { autoAvoidApproval } : {}),
        ...(signal ? { signal } : {}),
        ...callbacks,
      });
    } finally {
      rmSync(sessionFilePath, { force: true });
    }
  }

  /**
   * 统一落终态：completed (已落盘 + 有 owner) 或 needs_owner (尚未落盘、待用户手动填)。
   * needs_owner 时 addedBotIndex 为 undefined——bot 还没进 bots.json, 没有行号。
   */
  private finalizePermissions(
    id: string,
    appId: string,
    brand: 'feishu' | 'lark',
    addedBotIndex: number | undefined,
    auto: OpenPlatformAutomationResult,
    status: 'completed' | 'needs_owner' | 'needs_hosted_enrollment' | 'failed',
    error?: string,
  ): void {
    if (this.cancelledJobs.has(id)) return;
    const permission: BotOnboardingPermission = auto.ok
      ? {
          ok: true,
          scopeCount: auto.scopeCount,
          skippedScopeCount: auto.skippedScopeCount,
          versionId: auto.versionId,
          versionWarning: auto.versionWarning,
          scopeWarning: auto.scopeWarning,
          eventWarning: auto.eventWarning,
          eventMode: auto.eventMode,
          verifiedEventCount: auto.verifiedEventCount,
          // 白名单状态与 ok 分开透传：ok:true 也可能没写成 redirect（见类型注释）。
          redirectConfigured: auto.redirectConfigured,
          redirectWarning: auto.redirectWarning,
          ...(auto.versionPendingReview
            ? {
                versionPendingReview: true,
                pendingReviewAppVersion: auto.pendingReviewAppVersion,
                approvalHumanApprovers: auto.approvalHumanApprovers,
              }
            : {}),
          ...(auto.approvalDeferredScopes?.length
            ? { approvalDeferredScopes: auto.approvalDeferredScopes }
            : {}),
          ...(auto.approvalDeferredScopes?.length || auto.approvalDisabledRefreshToken
            ? { approvalConsoleUrl: buildApprovalConsoleUrl(appId, brand) }
            : {}),
          ...(auto.approvalDisabledRefreshToken ? { approvalDisabledRefreshToken: true } : {}),
          ...(auto.approvalCompatibility?.initialHumanApprovers.length
            ? { approvalInitialApprovers: auto.approvalCompatibility.initialHumanApprovers }
            : {}),
        }
      : {
          ok: false,
          reason: auto.reason,
          message: auto.message,
          eventMode: auto.eventMode,
          verifiedEventCount: auto.verifiedEventCount,
          versionId: auto.versionId,
          redirectConfigured: auto.redirectConfigured,
          redirectWarning: auto.redirectWarning,
          ...(auto.approvalDeferredScopes?.length
            ? { approvalDeferredScopes: auto.approvalDeferredScopes }
            : {}),
          ...(auto.approvalDeferredScopes?.length || auto.approvalDisabledRefreshToken
            ? { approvalConsoleUrl: buildApprovalConsoleUrl(appId, brand) }
            : {}),
          ...(auto.approvalDisabledRefreshToken ? { approvalDisabledRefreshToken: true } : {}),
          ...(auto.approvalCompatibility?.initialHumanApprovers.length
            ? { approvalInitialApprovers: auto.approvalCompatibility.initialHumanApprovers }
            : {}),
        };
    // 「卡在企业审核」要落日志：Dashboard 弹窗一关就看不到了，排查时日志是唯一记录。
    if (auto.ok && auto.versionPendingReview) {
      logger.info(
        `[bot-onboarding] ${appId}: 版本 ${auto.pendingReviewAppVersion ?? auto.versionId ?? 'n/a'} 已提交，`
        + '等待企业管理员审核（审核通过前新权限不生效，进度可在飞书「审批」里查看）',
      );
    } else if (!auto.ok && auto.reason === 'app_under_review') {
      logger.info(
        `[bot-onboarding] ${appId}: 应用有版本正在等待企业管理员审核，开放平台审核期间锁定配置，`
        + '自动配置暂停（审核通过后再补齐剩余配置）',
      );
    }
    this.patch(id, {
      status,
      ...(addedBotIndex !== undefined ? { addedBotIndex } : {}),
      platformQrDataUrl: undefined,
      qrUrl: undefined,
      qrDataUrl: undefined,
      permission,
      ...(error ? { error } : {}),
      ...(auto.ok ? {} : { remainingSteps: this.remainingStepsWithScopeFile(appId, brand) }),
    });
    this.requireDurableManagedInitialJobs();
  }
}
