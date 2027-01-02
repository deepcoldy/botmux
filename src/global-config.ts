import { normalizeExecutionConcurrencyConfig } from './core/execution-capacity-policy.js';
import { isSessionTitleMode, type SessionTitleMode } from './core/session-title-mode.js';
import { detectSandboxContext } from './cli/sandbox-host-hint.js';
import { parseBytedcliMachineProfile } from './core/bytedcli-broker-credentials.js';
import { parseDeploymentValidationConfig, type DeploymentValidationConfig } from './core/deployment-validation-config.js';
import { normalizeBotLoopBreakerConfig, type BotLoopBreakerConfig } from './core/bot-loop-breaker-config.js';
import { parseHostReadOnlyMcpTools } from './core/plugins/mcp/read-only-policy.js';
import { normalizeVcMeetingListenerPolicy, type VcMeetingListenerPolicy } from './services/vc-meeting-listener-policy.js';
import { normalizeOpenApiBaseUrl, type LarkOpenApiBaseUrls, type OpenApiBaseUrlBrand } from './im/lark/open-api-base-url.js';
import { normalizeSidebarLinkDomains } from './im/lark/lark-hosts.js';
import { normalizeSessionTmpRoot, isValidSessionTmpIdleMaxDays } from './core/session-temp-config.js';
import { readPlatformBinding } from './platform/binding.js';
import {
  normalizePersonalSubstituteConfig,
  PERSONAL_SUBSTITUTE_CONFIG_KEYS,
  type PersonalSubstituteGlobalConfig,
} from './core/personal-substitute-config.js';
export type { PersonalSubstituteGlobalConfig, PersonalSubstituteReplyFormat } from './core/personal-substitute-config.js';
import { normalizeOwnerReadDelegationConfig, type OwnerReadDelegationGlobalConfig } from './core/owner-read-delegation.js';
import { isValidEnterLoadRatio, isValidEnterMemUsedFrac } from './core/host-overload-alert.js';
export type { OwnerReadDelegationGlobalConfig } from './core/owner-read-delegation.js';
export type { LarkOpenApiBaseUrls } from './im/lark/open-api-base-url.js';
/**
 * Global botmux configuration stored at `~/.botmux/config.json`.
 *
 * This is a single place for "machine-wide, non-bot-specific" settings. The
 * first field is `lang` (UI language). Future settings (log level, dashboard
 * defaults, etc.) can extend the same file without proliferating env vars or
 * sidecar files.
 *
 * Read path: missing file → empty defaults. First malformed capacity/JSON or
 * unmasked read error is refused; hot failures retain that file's last-valid
 * complete snapshot. Daemon startup always performs a fresh strict read.
 * Write path is conservative: only the keys the caller actually passes get
 * touched; unknown keys in the on-disk file are preserved across writes so
 * a future client that adds a setting we don't know about doesn't lose it.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { ProjectScanOptions } from './services/project-scanner.js';
import { join, dirname, isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
import { isLocale, type Locale } from './i18n/types.js';
import type { VoiceConfig } from './services/voice/types.js';
import { parseVolcengineConfig } from './services/voice/volcengine-config.js';
import type { VcMeetingConsumerProfileConfig } from './types.js';
import { normalizePluginIdList } from './core/plugins/ids.js';
import { normalizeCompiledWikiConfig, type CompiledWikiConfig } from './core/wiki/index.js';
import { assertDurableConfigMutationAllowed } from './services/durable-config-mutation.js';
import { withFileLockSync } from './utils/file-lock.js';
import { resolveDurableConfigMutationPath } from './utils/durable-config-path.js';
import { normalizeCodexAppTitlePrefix } from './utils/codex-app-title-prefix.js';
import { normalizeLinkRefConfig } from './services/link-ref-config.js';
import type { LinkRefConfig } from './services/link-ref-types.js';
import { applyEnvOps, envLayerWithinBudget, globalEnvLayer, isEmptyEnvLayer, type EnvLayer, type EnvOp } from './core/session-env.js';
import { globalSessionEnvChangeError, type ZeroPromptCandidateEntry } from './services/bot-config-invariants.js';
import { readPromptCacheConfig, type PromptCacheConfig } from './services/prompt-cache-policy.js';
import { readProviderRecoveryConfig, type ProviderRecoveryConfig } from './services/provider-recovery-policy.js';
import { readIdleAutoCompactConfig, type IdleAutoCompactConfig } from './services/idle-auto-compact-policy.js';
import { AUTO_COMPACT_NOTIFY_MODES, type AutoCompactNotifyMode } from './services/auto-compact-policy.js';
import { normalizeMcpGatewayMaxToolTimeoutMs } from './core/plugins/mcp/runtime-options.js';
import { canonicalScheduleBotGrant, isScheduleBotGrant } from './core/schedule-bot-grant.js';
import { canonicalScheduleBotTurnFollowUpGrant, isScheduleBotTurnFollowUpGrant } from './core/schedule-bot-turn-follow-up.js';
import {
  normalizeProtectedMcpCapabilities,
  protectedMcpConfiguredEnvKeys,
  type ProtectedMcpCapabilityConfigMap,
} from './core/protected-mcp-capabilities.js';
import {
  readGlobalTaskRoutingConfigFromRaw,
  validateGlobalTaskRoutingConfig,
  type TaskRoutingGlobalConfig,
} from './core/task-routing/model.js';

export type { TaskRoutingGlobalConfig } from './core/task-routing/model.js';

export type RepoPickerMode = 'all' | 'repos';
export type LocalCliOpenMode = 'attach' | 'resume';
export type CodexNotifierNotifyWhen = 'locked_only' | 'always';

/** Keep the configurable prefix short enough to leave useful room for the
 *  caller-provided group name. Count UTF-16 code units to match HTML
 *  `maxLength` and the rest of the dashboard's string validation. */
export const GROUP_NAME_PREFIX_MAX_LENGTH = 32;

/** Normalize the machine-wide prefix used by the `/group` slash command.
 *  Missing/blank/invalid values are treated as disabled on the forgiving read
 *  path; the Dashboard write path rejects invalid non-blank values. */
export function normalizeGroupNamePrefix(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw;
  if (!value.trim()) return undefined;
  if (value.length > GROUP_NAME_PREFIX_MAX_LENGTH) return undefined;
  // 覆盖 C0(U+0000–001F) + DEL(U+007F) + C1(U+0080–009F) 全部控制字符。
  if (/\p{Cc}/u.test(value)) return undefined;
  return value;
}

/** A usable `worktreeRoot`: trimmed, absolute or `~`/`~/`-prefixed. */
export function normalizeWorktreeRoot(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  return value && (isAbsolute(value) || value === '~' || value.startsWith('~/')) ? value : undefined;
}

export interface WhiteboardConfig {
  /** Optional local project whiteboard. Off by default; enabling it must not create boards by itself. */
  enabled?: boolean;
}

export interface CodexNotifierGlobalConfig {
  /** 实验性机器级开关。缺省关闭；关闭后保留已信任 Hook，但 Hook 会快速跳过。 */
  enabled?: boolean;
  /** 发送完成通知的 Bot App ID；启用时必须显式选择。 */
  targetBotAppId?: string;
  /** 默认仅锁屏时发送飞书消息；always 表示每次任务完成都发送。 */
  notifyWhen?: CodexNotifierNotifyWhen;
}

export interface HostOverloadAlertGlobalConfig {
  /** 机器级过载告警开关。缺省关闭。开启后由所选「通知 Bot」的 daemon 每 30s
   *  采样整机 load/内存，越过过载线时给该 Bot 的管理员发飞书私信、恢复时再发一条。 */
  enabled?: boolean;
  /** 发送过载告警的 Bot App ID；启用时必须显式选择。只有该 Bot 自己的 daemon
   *  会采样并发送(它就跑在本机),故无需跨 daemon 投递队列。 */
  targetBotAppId?: string;
  /** 进入过载的 load 阈值:load15 > cpuCount * 此值。缺省 1.5。退出线按固定
   *  比例(95%)从它派生,保证 hysteresis(exit < enter)。 */
  enterLoadRatio?: number;
  /** 进入过载的已用内存占比阈值(0..1)。缺省 0.92。退出线同样按 95% 派生。 */
  enterMemUsedFrac?: number;
  /** 过载卡上「重启浏览器」按钮的可配置目标清单。缺省内置 Arc / Chrome / Edge
   *  （见 core/browser-restart.ts 的 DEFAULT_BROWSER_TARGETS）。此处按 bundleId
   *  合并覆盖：同 bundleId 覆盖 label/openArgs/enabled；新 bundleId 追加；
   *  enabled:false 关闭某个默认项。绝不写死浏览器，加新浏览器只改配置。 */
  browserRestartTargets?: HostOverloadBrowserTargetConfig[];
}

/** 后端异常日志修复 Bot（bugfix-bot）。机器级、默认关闭。
 *  由 supervisor 增量监听本机 daemon 日志与存活信号，按规则表归并异常后交给
 *  所选 Bot 的 daemon：私信该 Bot 的管理员；同时配置了诊断 Bot 与模型时，
 *  再经诊断 Bot 的 model-only 受限调用（无宿主工具）给出根因判断。
 *  平时休眠：没有新异常时零模型调用。 */
export interface BugfixBotGlobalConfig {
  enabled?: boolean;
  /** 承担诊断与通知的 Bot App ID；启用时必须显式选择，不按名称或序号推断。 */
  targetBotAppId?: string;
  /** 做根因诊断的受限调用 Bot（必须是支持 model-only 受限调用的 apiOnly Bot）。
   *  与 diagnosisModel 同时配置才会调用模型；缺省时只做规则归类与通知。 */
  diagnosisBotAppId?: string;
  /** 受限调用使用的模型 ID。 */
  diagnosisModel?: string;
  /** 自动修复策略。自动重启卡死 daemon 属自主进程动作，缺省关闭，需显式
   *  `bugfix-bot auto on`（enabled=true）；代码级自动修复另须显式配置
   *  仓库与 Agent 命令（codeFix.enabled）后才会运行。 */
  autoRemediation?: BugfixAutoRemediationConfig;
}

export interface BugfixAutoRemediationConfig {
  /** 自动重启的总开关，也是 `auto off` 紧急停止开关。缺省（未设置）按关闭
   *  处理：重启需显式 `auto on`；显式 false 同时阻止已配置的代码修复。 */
  enabled?: boolean;
  /** 卡死 daemon（进程在、事件循环不转）自动重启的细粒度开关。仅在
   *  enabled=true 时生效，缺省 true。 */
  restartStalledDaemon?: boolean;
  codeFix?: BugfixCodeFixConfig;
}

/** 代码级自动修复：在 repoDir 的隔离 worktree 里运行 Agent 出补丁，经门禁验证
 *  （先红后绿、类型检查、改动范围、密钥扫描）后调用 submitCommand 提 PR。 */
export interface BugfixCodeFixConfig {
  enabled?: boolean;
  /** BotMux 源码仓库（git 仓库根目录，须已安装依赖）。 */
  repoDir?: string;
  /** 修复分支的基线，缺省 origin/master。 */
  baseRef?: string;
  /** Agent 命令（argv），由 confinedRunnerCommand 包装执行；提示词经 stdin 传入，
   *  并以 BUGFIX_PROMPT_FILE 提供文件路径。裸 CLI 不受支持。 */
  agentCommand?: string[];
  /** `external` 表示 Agent 与所有门禁都由可信的 OS 级文件/网络隔离 runner 执行。
   *  未显式标记的旧配置不得启动；BotMux 不把该声明当作沙箱有效性的证明。 */
  agentIsolation?: 'external';
  /** 外部隔离 runner 的命令前缀，原 Agent/门禁 argv 追加其后。
   *  BUGFIX_CONFINED_ROLE=agent|gate 区分模型鉴权/受控网络与断网门禁。 */
  confinedRunnerCommand?: string[];
  /** 运行测试的命令（argv），`{files}` 展开为改动的测试文件。缺省 bun test {files}。 */
  testCommand?: string[];
  /** 类型检查命令（argv）。缺省 bun scripts/tsc.mjs -p tsconfig.json --noEmit。 */
  typecheckCommand?: string[];
  /** 额外必须通过的门禁命令。 */
  extraGateCommands?: string[][];
  /** 提交 PR 的命令（argv），以环境变量接收分支与 PR 文案，stdout 最后一行为 PR 链接。
   *  缺省不提交：门禁通过后停在本地分支并交人处理。 */
  submitCommand?: string[];
  /** 每天最多发起的修复任务数，缺省 2。 */
  maxPerDay?: number;
}

/** 单个可重启浏览器目标的配置项（全部可选，仅 bundleId 必填才生效）。 */
export interface HostOverloadBrowserTargetConfig {
  /** macOS CFBundleIdentifier，如 company.thebrowser.Browser。唯一定位键。 */
  bundleId: string;
  /** 卡片显示名，如 Arc / Chrome / Edge。缺省回退为 bundleId。 */
  label?: string;
  /** 重启时透传给 `open -b <id> --args …` 的额外参数（如 Chromium 的
   *  --restore-last-session 强制恢复标签）。 */
  openArgs?: string[];
  /** 置 false 则该浏览器永不出现在卡片上（用于关掉某个默认项）。 */
  enabled?: boolean;
}

/**
 * 共享会议角色预设条目。刻意不带 `agentAppId`：执行方永远是「被拉进这场会议的
 * 那个 bot」，在合并进 per-bot 配置时才绑定。历史上预设把 `agentAppId` 写死，
 * 结果拉 A 进会却把 B 拉进监听群——共享目录从类型上就消灭了这条路径。
 */
export type VcMeetingSharedConsumerProfile =
  Omit<VcMeetingConsumerProfileConfig, 'agentAppId'>;

/** 全 fleet 共享的会议角色预设目录。任何没有自己 `consumerProfiles` 的 bot
 *  都继承这份目录。 */
export interface VcMeetingSharedConsumerCatalog {
  profiles: VcMeetingSharedConsumerProfile[];
  defaultMode: 'listenOnly' | 'agents';
  defaultConsumerIds: string[];
}

export interface VcMeetingAgentGlobalConfig {
  /** Defaults for future meetings; each meeting freezes its effective policy. */
  listenerPolicy?: Partial<VcMeetingListenerPolicy>;
  /** Machine-wide VC meeting listener kill-switch. Missing means enabled for
   *  backwards compatibility; per-bot vcMeetingAgent.enabled still controls
   *  whether a given bot responds to meetings. */
  enabled?: boolean;
  /** DEPRECATED (2026-08): the single-listener pin is retired — every bot with
   *  VC active handles the meeting events it receives. Kept only so an existing
   *  config round-trips without data loss; readers must ignore it. */
  listenerBotAppId?: string;
  /** 共享角色预设目录，见 {@link VcMeetingSharedConsumerCatalog}。 */
  consumerCatalog?: VcMeetingSharedConsumerCatalog;
}

export interface WorkflowFeatureGlobalConfig {
  /** Machine-wide v3 Workflow kill-switch. Missing / `enabled !== true`
   *  keeps the feature OFF (disabled by default). Set true to turn the whole
   *  workflow feature on for this host: the `/workflow` grill + Saved-Workflow
   *  run/save entries are accepted, the `botmux-workflow` family of skills can
   *  be read on demand (`botmux skill show`; never resident in session prompts),
   *  and the CLI authoring/run subcommands work.
   *  In-flight run management (cancel / retry / grant) stays available so a run
   *  started before a flip can still be wound down. The multi-bot
   *  `botmux-orchestrate` skill is intentionally NOT gated by this — it is a
   *  separate long-running-orchestration capability, not a v3 workflow. */
  enabled?: boolean;
  /** Experimental (design 2026-11-03 §15.5): who executes goal nodes of runs
   *  authorized from now on. Absent = `ephemeral` (today's temporary CLI
   *  workers). `bot` hands each node to a bot's own session in the run's chat.
   *  Frozen into `run.json` at authorization, so flipping it never changes a
   *  run that already started. Only the non-default value is ever stored. */
  nodeExecutor?: 'bot';
  /** Experimental (design 2026-11-03 §10, §15.5, D5): a bot-executed run
   *  authorized from now on freezes its initiator's identity, and every
   *  handoff of that run carries a delegation signed from it, so the node bot
   *  runs its `triggerUserAuth` tools as the initiator. Absent = off (the node
   *  bot runs as itself). Frozen into `run.json` at authorization; only `true`
   *  is ever stored. */
  handoffIdentity?: true;
  /** v3 runtime concurrency caps, per run (design 2026-06-01 Q5/R3:
   *  "conservative defaults, configurable"). Every field is optional; a
   *  missing field keeps the code default (V3_DEFAULT_CONCURRENCY). Read
   *  when a run is driven, so a change applies to the next drive. Invalid
   *  values are dropped on read, so a later Dashboard write of the workflow
   *  block does not keep them. */
  concurrency?: WorkflowConcurrencyConfig;
}

export interface WorkflowConcurrencyConfig {
  /** Max nodes (goal, gate and host) in flight for one run. */
  global?: number;
  /** Max nodes in flight on the same bot (Lark app). */
  perBot?: number;
  /** Max nodes in flight on the same CLI type, for any CLI not listed in
   *  `perCliById`. */
  perCli?: number;
  /** Per-CLI override keyed by cliId (e.g. `{ "claude-code": 8 }`) — an
   *  API-billed CLI can run wide while a subscription CLI stays at 2. */
  perCliById?: Record<string, number>;
}

export type WorkflowNodeExecutorMode = 'ephemeral' | 'bot';

export interface MultiTopicGlobalConfig {
  /** Machine-wide multi-topic orchestration switch. Missing / enabled !== true
   *  means disabled (default OFF); set enabled: true to opt in. When disabled,
   *  botmux-orchestrate is hidden and `botmux dispatch` may only append to an
   *  existing topic via `--into`. */
  enabled?: boolean;
  /** Dispatch task-tree card. Default OFF (missing !== true): the first
   *  dispatch posts no card, no dispatch-task-tree-cards.json is written, and
   *  reports record nothing — exactly the pre-card behaviour. Opt in from
   *  Dashboard 全局设置 → 多话题编排 → 任务树卡片. Read live, so turning it
   *  off stops new card posts/updates immediately (a kill switch). */
  taskTreeCard?: boolean;
}

export interface WorkerConfig {
  /** Default-on switch for fresh/resumed worker memory admission. */
  memoryAdmissionEnabled?: boolean;
  /** Refuse a fresh/resumed worker while available memory is below this value. */
  minAvailableMemoryBytes?: number;
  /** Refuse a fresh/resumed worker while memory full PSI avg10 reaches this percentage. */
  maxMemoryFullAvg10?: number;
  /** Optional per-session hard limit. Applied only after cgroup-v2 placement is verified. */
  sessionMemoryMaxBytes?: number;
}

/** Supported idle thresholds (hours) for scheduled auto-cleanup ONLY.
 *  Deliberately a strict subset of the manual button's options
 *  (session-cleanup IDLE_CLEANUP_HOUR_OPTIONS additionally offers 1 and 0 =
 *  "all"); never align the two — a 0 leaking into unattended sweeps means
 *  "close every eligible session". The invariant is
 *  AUTO_CLEANUP_HOUR_OPTIONS === SESSION_CLEANUP_HOUR_OPTIONS (unit-tested). */
export const SESSION_CLEANUP_HOUR_OPTIONS = [24, 72, 168, 336, 720] as const;
export type SessionCleanupHours = typeof SESSION_CLEANUP_HOUR_OPTIONS[number];
/** Bounds for the check cadence. A 5-minute floor keeps a hand-edited config
 *  from turning the sweep into a hot loop; the default matches "once an hour". */
export const SESSION_CLEANUP_MIN_INTERVAL_MINUTES = 5;
export const SESSION_CLEANUP_DEFAULT_INTERVAL_MINUTES = 60;
export const SESSION_CLEANUP_DEFAULT_HOURS: SessionCleanupHours = 168;

export interface SessionCleanupGlobalConfig {
  /** 手动关闭或手动/定时清理时归档有明确归属的 Codex 会话；默认关闭。 */
  archiveCodex?: boolean;
  /** 定时自动清理空闲会话开关。缺省关闭 —— 不开启则完全保持既有（纯手动）行为。 */
  enabled?: boolean;
  /** 空闲阈值（小时）。定时自动清理仅接受 24 / 72 / 168 / 336 / 720；手动清理按钮另提供
   *  1 与 0（全部）。缺省 168（7 天）。 */
  olderThanHours?: SessionCleanupHours;
  /** 检查频率（分钟）。缺省 60，最小 5（低于则回退到最小值）。 */
  intervalMinutes?: number;
}

/** Host service authority letting one bot request schedule:create for others,
 * without a human administrator driving the turn. It conveys scheduling only:
 * no personal tool credentials, no persistent run scopes. */
export interface ScheduleBotGrant {
  /** Stable host-managed grant id; never supplied by a worker. */
  id: string;
  sourceAppId: string;
  targetAppIds: string[];
  chatIds: string[];
  /** Accountable administrator, resolved separately in each app. No tool credentials are delegated. */
  controllerUnionId: string;
}

/** Host service authority letting a bot schedule a bounded one-shot follow-up
 * for ITSELF from a turn another bot opened (a report, a relay reply, a review
 * result). Nothing is handed to another bot, so no dispatch capability exists
 * to carry it: the grant is matched on the bot alone, and the task may only
 * wake the same bot in the same chat, conversation position and working
 * directory. It conveys scheduling only: no personal tool credentials, no
 * persistent run scopes, no self-management, no descendants. */
export interface ScheduleBotTurnFollowUpGrant {
  /** Stable host-managed grant id; never supplied by a worker. */
  id: string;
  /** Bots that may wake themselves under this grant. */
  appIds: string[];
  /** Accountable administrator, resolved in each app. Creation and every run
   *  require them to still be a bot administrator and a member of the chat. */
  controllerUnionId: string;
}

/** Host policy for delegating creation of persistent scheduled work across bots.
 * Creation is opt-in and independent from triggerUserAuth.  Disabling execution
 * is a separate emergency revocation switch so stopping new grants does not
 * silently change the meaning of already committed tasks. */
export interface ScheduleDelegationGlobalConfig {
  /** Explicit bot service grants. Default empty; effective only while
   *  `createEnabled` is on. A grant matches on source app, every target app and
   *  chat — not on who drives the source turn — and applies only to a dispatch
   *  made from one of its chats into one of them. The dispatch route sets it aside
   *  only for a source-bot administrator's own turn, which keeps its own
   *  identity and rules. Every other turn in a granted chat gets it: bot,
   *  report and scheduled turns, and also any person who is not an
   *  administrator but can talk to the source bot there. Their dispatch is then
   *  signed for `controllerUnionId` with no personal tool credentials (a bot
   *  turn's inherited delegation included), and requests schedule:create
   *  unless it passes `--no-delegate schedule:create`. */
  botGrants?: ScheduleBotGrant[];
  /** Allow schedule:create via a current human administrator or an explicit
   *  bot grant. Default off. Turning it off also stops later admission of
   *  already committed bot-grant tasks (their grant no longer matches);
   *  `runEnabled` remains the one emergency stop for every delegated task. */
  createEnabled?: boolean;
  /** Allow already committed delegated schedules to run. Missing means on. */
  runEnabled?: boolean;
  /** Source orchestrator app ids whose managed dispatches request schedule:create by default. */
  defaultOnDispatchFromBotAppIds?: string[];
  /** Maximum distinct delegated tasks one target turn may commit. Default 64. */
  maxTasksPerTurn?: number;
  /** Personal CLI scopes a delegated schedule may retain for future runs. */
  runScopes?: Array<'bytedcli'>;
  /** Let a delegated scheduled turn pause or remove its own task. Default off. */
  selfManageEnabled?: boolean;
  /** Allow an authenticated scheduled turn to create a bounded one-shot child
   *  in its current topic. Independent from cross-bot createEnabled. */
  childOneShotEnabled?: boolean;
  /** Latest allowed child fire time relative to creation. Default 24h, capped at 7d. */
  childOneShotMaxDelayMinutes?: number;
  /** Distinct child tasks one scheduled turn may commit. Default 1, capped at 16. */
  childOneShotMaxTasksPerTurn?: number;
  /** Bot-turn follow-up grants. Default empty (off). Independent from the
   *  cross-bot `createEnabled`; `runEnabled=false` stops creation and runs. */
  botTurnFollowUpGrants?: ScheduleBotTurnFollowUpGrant[];
  /** Latest allowed follow-up fire time relative to creation. Default 24h, capped at 7d. */
  botTurnFollowUpMaxDelayMinutes?: number;
  /** Distinct follow-ups one bot turn may commit. Default 1, capped at 16. */
  botTurnFollowUpMaxTasksPerTurn?: number;
}

export const SCHEDULE_DELEGATION_DEFAULT_MAX_TASKS_PER_TURN = 64;
export const SCHEDULE_CHILD_ONE_SHOT_DEFAULT_MAX_DELAY_MINUTES = 24 * 60;
export const SCHEDULE_CHILD_ONE_SHOT_MAX_DELAY_MINUTES = 7 * 24 * 60;
export const SCHEDULE_CHILD_ONE_SHOT_DEFAULT_MAX_TASKS_PER_TURN = 1;
export const SCHEDULE_CHILD_ONE_SHOT_MAX_TASKS_PER_TURN = 16;
export const SCHEDULE_BOT_TURN_FOLLOW_UP_DEFAULT_MAX_DELAY_MINUTES = 24 * 60;
export const SCHEDULE_BOT_TURN_FOLLOW_UP_MAX_DELAY_MINUTES = 7 * 24 * 60;
export const SCHEDULE_BOT_TURN_FOLLOW_UP_DEFAULT_MAX_TASKS_PER_TURN = 1;
export const SCHEDULE_BOT_TURN_FOLLOW_UP_MAX_TASKS_PER_TURN = 16;

/** Invalid host identity selection must never silently become the default account. */
export interface BytedcliBrokerConfig {
  machineProfile?: string;
  cliEntrypoint?: string;
  /** Audited, fixed-purpose machine reads. No wildcards; new grants need a cold worker. */
  hostReadOnlyMcpTools?: import('./core/plugins/mcp/read-only-policy.js').HostReadOnlyMcpTools;
}
export function parseBytedcliBrokerConfig(raw: unknown): BytedcliBrokerConfig | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !['machineProfile', 'cliEntrypoint', 'hostReadOnlyMcpTools'].includes(key))) {
    throw new Error('invalid bytedcliBroker config');
  }
  const machineProfile = parseBytedcliMachineProfile((raw as { machineProfile?: unknown }).machineProfile);
  const cliEntrypoint = (raw as { cliEntrypoint?: unknown }).cliEntrypoint;
  if (cliEntrypoint !== undefined && (typeof cliEntrypoint !== 'string' || !isAbsolute(cliEntrypoint)
    || resolve(cliEntrypoint) !== cliEntrypoint || cliEntrypoint === '/' || cliEntrypoint.startsWith('/$bunfs/')
    || /[\u0000-\u001f\u007f]/.test(cliEntrypoint))) throw new Error('invalid bytedcliBroker CLI entrypoint');
  const hostReadOnlyMcpTools = parseHostReadOnlyMcpTools((raw as BytedcliBrokerConfig).hostReadOnlyMcpTools);
  return { ...(machineProfile ? { machineProfile } : {}), ...(cliEntrypoint !== undefined ? { cliEntrypoint: cliEntrypoint as string } : {}),
    ...(hostReadOnlyMcpTools === undefined ? {} : { hostReadOnlyMcpTools }) };
}

export interface GlobalConfig {
  /** Host deployment gate; strict reads happen before wrapper/fleet mutation. */
  deploymentValidation?: DeploymentValidationConfig;
  /** Host only. Credential/runtime selection freezes per daemon; MCP grants freeze per cold worker. */
  bytedcliBroker?: BytedcliBrokerConfig;
  lang?: Locale;
  /** Defaults applied independently by each Bot's execution-capacity authority. */
  executionConcurrency?: import('./core/execution-capacity-policy.js').ExecutionConcurrencyConfig;
  /** User-owned, brand-scoped OpenAPI origins. Missing values preserve the
   *  official public endpoints; per-Bot and environment layers take precedence. */
  larkOpenApiBaseUrls?: LarkOpenApiBaseUrls;
  codexAppTitlePrefix?: string;
  /** Machine-wide LinkRef rollout setting. Missing keeps legacy behavior. */
  linkRefs?: LinkRefConfig;
  /** Machine-wide default prefix for groups created via `/group` or `/g`.
   *  Other creation paths intentionally ignore it. Missing means disabled. */
  groupNamePrefix?: string;
  /** Machine-wide switch for the @-mention notice a freshly created group posts
   *  to its new owner (「群已创建，后续进展将在本群同步。」, plus the bare @ a
   *  deferred team-group owner transfer posts). Missing / `true` keeps the
   *  notice; only an explicit `false` suppresses it on every creation path.
   *  Owner transfer, invites and managers are unaffected. Only `false` is ever
   *  written (turning it back on deletes the key). Read per creation, so a flip
   *  applies without restarting any daemon — see config.ts `groupOwnerNotice`. */
  groupOwnerNotice?: boolean;
  /** Machine-wide repo picker display mode. Missing / 'all' preserves legacy
   *  behavior (repos + linked worktrees). 'repos' lists only main worktrees in
   *  selection cards; explicit /repo /abs/path/to/worktree still works. */
  repoPickerMode?: RepoPickerMode;
  /** Machine-wide directory botmux creates new worktrees under, e.g. a large
   *  data disk. Absolute or `~/`-prefixed. Missing keeps worktrees next to the
   *  main checkout (services/git-worktree.ts `worktreeTargetPath`). */
  worktreeRoot?: string;
  /** Machine-wide backing directory for per-session TMPDIR trees. Missing or an
   * explicit default path keeps ~/.cache/botmux/session-tmp. A configured path
   * that later becomes unavailable fails closed rather than remounting it on
   * the system disk or silently moving live scratch. */
  sessionTmpRoot?: string;
  /** Internal retention inventory, accumulated only after a custom root is
   * written. Clearing/switching the active root must not forget old trees. */
  sessionTmpRootHistory?: string[];
  /** Default 0/OFF. When positive, an active session's scratch is collectable
   * only after the whole tree is idle for this many days, no live process
   * references any spelling, and the removal-time recheck still passes. */
  sessionTmpIdleMaxDays?: number;
  /** Machine-wide dashboard settings. These are intentionally global rather
   *  than per-bot: they govern the dashboard security boundary and the default
   *  terminal-opening behavior of cards emitted by all daemons on this host. */
  dashboard?: DashboardGlobalConfig;
  /** TTS engine + credentials for the voice-summary feature. See
   *  services/voice/types.ts. Presence (with usable creds) gates the
   *  "🔊 语音总结" button. */
  voice?: VoiceConfig;
  /** Machine-wide worker admission and containment policy. */
  worker?: WorkerConfig;
  /** Machine-wide auto-update / auto-restart schedule. Off unless explicitly
   *  enabled. Only the primary daemon (bot-0) acts on it — see core/maintenance.ts. */
  maintenance?: MaintenanceConfig;
  /** Optional local project whiteboard. Disabled unless explicitly enabled. */
  whiteboard?: WhiteboardConfig;
  /** Codex App/CLI 独立任务完成通知。机器级、默认关闭，由 Dashboard 管理。 */
  codexNotifier?: CodexNotifierGlobalConfig;
  /** 机器过载告警。机器级、默认关闭，由 Dashboard 管理;走所选「通知 Bot」发送。 */
  hostOverloadAlert?: HostOverloadAlertGlobalConfig;
  /** 个人替身（以本人身份代答）。机器级唯一目标 Bot，默认关闭；开启后压制其它
   *  Bot 遗留的 replyAsOwner，Bot 自身身份代答仍走原 per-bot substituteMode。
   *  私聊由 enableDm 统一控制；未设置的 dmReplyMode 不在这里补写默认值。 */
  personalSubstitute?: PersonalSubstituteGlobalConfig;
  /** 后端异常日志修复 Bot。机器级、默认关闭；supervisor 监听、所选 Bot 通知与诊断。 */
  bugfixBot?: BugfixBotGlobalConfig;
  /** 定时自动清理空闲会话。机器级、默认关闭，由 Dashboard 管理。开启后由 dashboard
   *  聚合进程周期性调用与手动「清理空闲」按钮完全相同的判定/关闭逻辑
   *  （dashboard/session-cleanup.ts），无人值守地关掉空闲超过阈值的会话。 */
  sessionCleanup?: SessionCleanupGlobalConfig;
  /** Bot↔Bot 互@熔断的机器级默认（高阈值兜底，默认开启、上限 100/30 分钟）。
   *  单个 Bot 的 `botLoopBreaker`（bots.json）逐字段覆盖；缺省值见
   *  core/bot-loop-breaker-config.ts。关闭用 enabled:false，不用 limit:0。 */
  botLoopBreaker?: BotLoopBreakerConfig;
  /** Claude Code prompt-cache defaults (TTL + idle keep-alive) for every bot.
   *  Machine-level, default OFF, managed from the Dashboard; a bot's own
   *  `promptCache` in bots.json overrides it field by field
   *  (services/prompt-cache-policy.ts). */
  promptCache?: PromptCacheConfig;
  /** Automatic continuation after a transient model-provider failure (Claude
   *  Code). Machine-level, default OFF, managed from the Dashboard; a bot's own
   *  `providerRecovery` in bots.json overrides it field by field
   *  (services/provider-recovery-policy.ts). */
  providerRecovery?: ProviderRecoveryConfig;
  /** Default `/idlecompact` for sessions that set none themselves, and which
   *  idle-compact notices reach the topic. Machine-level, default OFF (and
   *  every notice sent); a bot's own `idleAutoCompact` in bots.json overrides
   *  it field by field (services/idle-auto-compact-policy.ts). */
  idleAutoCompact?: IdleAutoCompactConfig;
  /** Machine-wide meeting listener kill-switch. Missing / enabled !== false
   *  preserves legacy behavior; set false to stop accepting new VC meetings
   *  and skip restore/readiness for this host. */
  vcMeetingAgent?: VcMeetingAgentGlobalConfig;
  /** Machine-wide v3 Workflow switch. Missing / enabled !== true keeps the
   *  feature OFF; set true to enable it host-wide. The
   *  `BOTMUX_WORKFLOW_ENABLED` env var overrides this when set. */
  workflow?: WorkflowFeatureGlobalConfig;
  /** Machine-wide multi-topic orchestration switch. Missing / enabled !== true
   *  keeps the feature OFF (default closed since 2026-12); explicit
   *  `enabled: true` opts in. `BOTMUX_MULTI_TOPIC_ENABLED` overrides it. */
  multiTopic?: MultiTopicGlobalConfig;
  /** Machine-wide task routing (`botmux assign`). Missing / enabled !== true keeps
   *  the feature OFF by default. */
  taskRouting?: TaskRoutingGlobalConfig;
  /** Optional proxy for GitHub release assets and checksums, preferred over
   *  HTTP_PROXY/HTTPS_PROXY. Registry metadata and platform-package downloads
   *  use only environment proxies + NO_PROXY; package-manager installs use
   *  the manager's own proxy settings. Form: `http://host:port` or
   *  `http://user:pass@host:port`. */
  httpProxy?: string;
  /** OAuth redirect base for user authorization (/login). A non-empty value
   *  redirects to `<base>/oauth/callback`. Undefined means never configured and
   *  may derive the bound platform's machine Dashboard origin while remote
   *  access is enabled. Null (or a legacy empty string) is an explicit loopback
   *  choice and must survive upgrades, restarts and later bind operations. */
  oauthRedirectBase?: string | null;
  /** Internal provenance for a value written by `botmux bind`. Absent on every
   *  user-saved value; manual Dashboard writes clear this marker. */
  oauthRedirectBaseSource?: 'platform_auto';
  /** Machine-wide user skill registry policy. Skill package storage itself lives under
   *  ~/.botmux/skills and is managed by services/skill-registry-store.ts. */
  skills?: GlobalSkillConfig;
  /** Machine-wide Compiled Wiki fallback configuration. Per-bot `compiledWiki`
   *  in `bots.json` overrides this when configured. */
  compiledWiki?: CompiledWikiConfig;
  /** Plugin ids enabled for every bot. Per-bot plugin ids are additive. */
  plugins?: string[];
  /** Operator-owned bindings for optional protected local MCP capabilities. */
  protectedMcpCapabilities?: ProtectedMcpCapabilityConfigMap;
  /** Host-wide ceiling for per-plugin MCP tool calls. Missing defaults to 10 minutes. */
  mcpGatewayMaxToolTimeoutMs?: number;
  /** 远程访问. Effective only while this machine is bound to the central
   *  platform: missing/`true` means ON (bound ⇒ platform links by default,
   *  including machines bound by an older release or whose config.json was
   *  rebuilt), explicit `false` means OFF and keeps local/reverse-proxy links.
   *  When unbound the effective state is always OFF regardless of this value.
   *  Gates session web-terminal links, Feishu card terminal buttons, and
   *  connector webhook URLs via isRemoteAccessEnabled(). */
  remoteAccess?: boolean;
  /** Machine-wide timezone for USER scheduled tasks (scheduler). An IANA name
   *  (e.g. 'Asia/Shanghai'). Overrides the host's auto-detected local zone for
   *  cron firing, one-shot「明天HH:MM」parsing, and all schedule displays —
   *  see utils/timezone.ts `scheduleTimeZone()`. Absent ⇒ follow the host zone.
   *  Stored lenient here; final IANA validity is enforced on write
   *  (settings-write-applier) and re-checked at resolve time. */
  scheduleTimeZone?: string;
  /** Machine-wide cross-bot schedule delegation policy. */
  scheduleDelegation?: ScheduleDelegationGlobalConfig;
  /** Owner-authorized read-only delegation for allowlisted collaborating Super-Agent workers. */
  ownerReadDelegation?: OwnerReadDelegationGlobalConfig;
  /** Session environment overlay for every bot's sessions, applied after the
   *  inherited baseline and before each bot's own layer (core/session-env.ts).
   *  Managed from Dashboard「设置 → 会话环境变量」. Values may be credentials. */
  sessionEnv?: EnvLayer;
  /** Machine-wide default for serializing messages from OTHER bots behind the
   *  active CLI turn (#4583 bot-to-bot Queue). Missing / `true` keeps the
   *  legacy behaviour: ordinary peer-bot messages wait for the current turn
   *  (only a first-line `@steer` cuts in). An explicit `false` lets foreign-bot
   *  messages enter the normal busy-input/steer path exactly like human
   *  messages on steer-capable CLIs (Claude Code, Codex, Codex App, Remote
   *  Runner). Each bot's `bots.json` `botToBotSerialInput` tri-state
   *  (`true`/`false`/absent=inherit) overrides this; the unified resolver is
   *  `resolveBotToBotSerialInput(botCfg, globalCfg)` in
   *  core/bot-to-bot-serial-input.ts. Read live on every ingress decision (2s
   *  config cache), so a Dashboard flip needs no restart. The Dashboard write
   *  follows the default-on convention and stores only an explicit `false`. */
  botToBotSerialInput?: boolean;
}

export interface GlobalSkillConfig {
  trustProjectSkills?: 'off' | 'trusted' | 'all';
  delivery?: 'auto' | 'prompt' | 'native';
  /** Machine-wide default for how botmux's **built-in bridge skills**
   *  (botmux-send / botmux-schedule / …) reach CLIs that only support a GLOBAL
   *  skills directory (codex/opencode/… — everything with `skillsDir`,
   *  i.e. no per-session `--plugin-dir` injection like Claude Code):
   *   - `global`: install the skill files into the CLI's shared global dir
   *     (e.g. `~/.codex/skills`). Full native experience, but the user's own
   *     standalone `codex`/`opencode` sees & can mis-fire them. Right for hosts
   *     whose users NEVER run those CLIs by hand.
   *   - `prompt` (default): don't touch the global dir; inject a compact skill
   *     catalog into the session prompt and let the model pull full instructions
   *     on demand via `botmux skill show <name>`. Session-scoped → no leak.
   *   - `off`: inject neither files nor catalog — only the routing hints + a
   *     pointer at `botmux --help`. Lightest; relies on CLI help completeness.
   *  A per-bot `skillInjection` (bots.json) overrides this. Unset ⇒ `prompt`. */
  builtinInjection?: 'global' | 'prompt' | 'off';
}

export interface MaintenanceConfig {
  /** At `time` (once/day) update the owning npm/pnpm/Bun global install to the
   *  latest version — download/install only, never restarts on its own.
   *  Disabled for local-dev and unsupported install layouts. */
  autoUpdate?: MaintenanceTask;
  /** When enabled (and autoUpdate is on), restart right after a successful
   *  auto-update that installed a newer version, to apply it. No schedule of
   *  its own — reuses autoUpdate's time, fires only when there's a pending
   *  update. */
  autoRestart?: MaintenanceToggle;
  /** Whether an intentional restart sends the owner a restart report DM.
   *  Missing preserves the legacy behavior (enabled). */
  notifyOnRestart?: boolean;
  /** Opt-in owner DMs when a newer botmux release is discovered; no installation. */
  notifyOnNewVersion?: boolean;
  /** Release source for the host’s shared, built-in Codex executable. */
  builtinCodexUpdateSource?: 'internal' | 'none';
}

export interface MaintenanceTask {
  enabled?: boolean;
  /** Local-time (Asia/Shanghai) "HH:MM", once per day. */
  time?: string;
}

export interface MaintenanceToggle {
  enabled?: boolean;
}

export interface DashboardGlobalConfig {
  /** When true, dashboard GET/HEAD pages and JSON APIs are public read-only;
   *  mutations still require the active dashboard token. */
  publicReadOnly?: boolean;
  /**
   * Default-OFF trust expansion for local direct access. When true, Dashboard
   * requests whose TCP peer is this host itself (the whole 127/8 loopback
   * range, `::1`, or one of the host's own interface addresses) are resolved
   * as the legacy owner without the management cookie/token — including the
   * host-terminal WebSocket upgrade, which shares the identity seam. Read live
   * per request by dashboard.ts; flipped from the Dashboard Settings access
   * section. The static default is `BOTMUX_DASHBOARD_TRUST_LOCAL_PEER=false`.
   * Caveat: admission requires BOTH a local TCP peer and a raw Host authority
   * containing an explicit local literal (loopback, localhost, or a current
   * interface address). Public/forwarded hostnames and BOTMUX_PUBLIC_URL do
   * not qualify. A local reverse proxy/tunnel is admitted only if it also
   * rewrites Host to such a local literal; otherwise cookie/token auth applies.
   */
  trustLocalPeer?: boolean;
  /** When true, terminal buttons on Feishu cards use Feishu's sidebar web_url
   *  wrapper. Default false opens the terminal URL directly. */
  openTerminalInFeishu?: boolean;
  /** Optional hostname/suffix allowlist (max 50) whose card & CoT links wrap as
   *  Feishu `mode=sidebar-semi` AppLinks. Empty/absent leaves links untouched. */
  sidebarLinkDomains?: string[];
  /** Default-off machine-wide switch for embedding session task & sub-session
   *  progress summaries directly inside Streaming Cards and Unified Reply Cards.
   *  Individual bots may override via BotConfig.taskProgressInCard (true/false). */
  taskProgressInCard?: boolean;
  /** Minimum step count (2..10, default 3) before task progress is automatically
   *  embedded in a card when no child topics/subagents exist. */
  taskProgressMinSteps?: number;
  /** Opt in to native "Open <CLI>" buttons on supported desktop hosts.
   *  Default false. When enabled, localCliOpenMode defaults to 'attach' so a
   *  botmux-managed persistent backend enters the same underlying CLI and
   *  preserves Feishu continuity. ZMX uses its native local terminal while
   *  Feishu remains plain text; 'resume' starts a separate CLI resume process
   *  and may break that continuity. */
  enableLocalCliOpen?: boolean;
  /** How native "Open <CLI>" buttons launch on macOS. Missing defaults to
   *  'attach': attach to the current managed/adopted backend session when an
   *  exact attach target is available. 'resume' keeps the prior direct CLI
   *  resume behavior for supported CLIs. */
  localCliOpenMode?: LocalCliOpenMode;
  /** Shared across Dashboard views and clients, independent of per-session manual names. */
  sessionTitleMode?: SessionTitleMode;
  /** Experimental current-chat bot discovery via Lark `/members/bots`. Default
   *  ON (absent ⇒ enabled); set false to disable from the dashboard. Read live
   *  by the daemon — see config.ts `resolveChatBotDiscoveryConfig`. */
  chatBotDiscovery?: boolean;
  /** Installed plugin Dashboard pages pinned into the main sidebar. This is a
   *  machine-wide display preference and does not enable the plugin for a Bot. */
  pinnedPlugins?: string[];
  /** Experimental: globally enable RPC input mode for RPC-capable codex-family
   *  bots (codex / traex) — user input goes via the app-server JSON-RPC channel
   *  instead of a tmux paste, bypassing codex's terminal paste-drop. Default OFF
   *  (absent ⇒ off); flip on to enable fleet-wide. Read live by the daemon —
   *  see config.ts `codexRpcInputDefault`. A per-bot `codexRpcInput: true` still
   *  force-enables regardless of this global default; false explicitly keeps
   *  that bot on terminal input. */
  codexRpcInput?: boolean;
  /** Automatically replace outdated Codex session processes when safely idle
   *  and resume the same thread without sending a new prompt. Experimental,
   *  default OFF; read live so an explicit true starts scheduling upgrades and
   *  removing it stops them, both without restarting the daemon. */
  autoUpgradeCodexSessions?: boolean;
  /** Opt in to saving confirmed terminal effort choices for managed sessions. Default OFF. */
  terminalEffortWriteback?: boolean;
  /** Internal monotonic toggle generation; expires intents across off/on flips. */
  terminalEffortWritebackEpoch?: number;
  terminalEffortWritebackEnabledAtMs?: number;
  /** Experimental: at daemon startup, SIGTERM tmux SERVERS orphaned by a
   *  previous daemon generation (a displaced server whose socket was rebound
   *  still hosts the old managed CLIs holding per-session file locks). This is
   *  an automatic process kill, so it is default OFF and must be enabled
   *  explicitly from the Dashboard experimental settings; read live by the
   *  daemon gate (config.ts `reapOrphanTmuxServers`). BOTMUX_DISABLE_ORPHAN_TMUX_REAP=1
   *  remains an independent emergency kill-switch. */
  reapOrphanTmuxServers?: boolean;
  /** Periodic orphan-tmux SESSION sweep. Default ON but REPORT-ONLY (logs
   *  displaced servers/panes, never signals). Read live by the daemon timer. */
  tmuxOrphanSessionSweep?: boolean;
  /** Destructive arm of the periodic session sweep: signal only a proven
   *  taken-over bare-wrapper pane. Default OFF. */
  tmuxOrphanSessionBareWrapperKill?: boolean;
  /** Whether botmux auto-bypasses Codex's interactive hook-trust gate ("Press t
   *  to trust") for Codex-family plain-TUI launches (codex / traex). Codex 0.14x
   *  gates the botmux-installed ~/.codex/hooks.json behind a manual trust prompt,
   *  and every botmux upgrade rewrites the hook script → its hash changes → the
   *  gate re-fires; a botmux-managed pane has no human to press `t`, so the first
   *  turn wedges. When enabled, the adapter passes `--dangerously-bypass-hook-trust`.
   *  Default ON (ABSENT ⇒ ON — only an explicit `false` disables): a headless
   *  fleet needs it to not wedge. This is a SEPARATE knob from the approval/sandbox
   *  bypass: the flag trusts ALL hook sources codex sees (user/project/plugin), not
   *  only botmux's, so an operator who does not want project/plugin `.codex/hooks.json`
   *  auto-trusted can turn it off. Still ANDed with the per-bot `!disableCliBypass`
   *  fail-closed lower bound (a restricted bot never gets it regardless). Read live
   *  by the daemon — see config.ts `bypassCodexHookTrust`. */
  bypassCodexHookTrust?: boolean;
  /** Suppress Codex/TraeX/CoCo's low-quota model-switch picker for managed launches.
   *  Default ON; false leaves the CLI's own notice configuration in control.
   *  Applied per process; never edits the user's CLI config. Aiden's gateway cannot forward it. */
  hideCodexRateLimitModelNudge?: boolean;
  /** Experimental: inject the "no visible output" anti-resend guidance into the
   *  botmux routing hints. Counters Claude Code (≥2.1.212) thinking-only nudges
   *  that make a model resend after a silent `botmux send`-only turn. Default OFF
   *  (absent ⇒ off): mainly helps when Claude Code drives a non-Claude backend
   *  model; harmless but unnecessary otherwise. Read live — see config.ts
   *  `noVisibleOutputHint`. */
  noVisibleOutputHint?: boolean;
  /** Experimental: enforce cross-principal turn isolation (XPI). When a message
   *  arrives while a DIFFERENT principal owns the active CLI turn, the daemon
   *  diverts it into a staged `crossPrincipalInterruptions` record and asks the
   *  proposer to classify it (另开任务 / 留给当前任务) instead of delivering it.
   *  Human proposers use the host-ask card path. Agent proposers must declare
   *  `botmux send --as …` before the send; the durable visible annotation
   *  survives Feishu card re-serialization. An unclassified legacy bot message
   *  is terminalised without publishing bot-addressed protocol traffic into the
   *  shared topic. Default OFF (absent ⇒ off). With the switch OFF the message
   *  is delivered exactly as it was before the feature existed. Read live — see
   *  config.ts `crossPrincipalInterruption`. */
  crossPrincipalInterruption?: boolean;
  /** Experimental: recalling a Feishu message triggers session actions —
   *  cancel a queued turn not yet delivered to the CLI, or (Claude Code only)
   *  rewind the last turn / send a confirm card for an earlier turn. Default
   *  OFF; read live by config.ts `recallSessionAction`. Manual /rewind and
   *  group-context recall tombstones are unaffected. */
  recallSessionAction?: boolean;
  /** 流式卡片上下文占用百分比变色/高亮阈值（1-100 整数）。缺省 80。由 card-builder
   *  在构建时读取（readGlobalConfig 2s TTL 缓存），低于阈值灰色、≥阈值红色并提示压缩。 */
  contextCompactThreshold?: number;
  /** Automatically send the native `/compact` command after an idle session
   *  reaches this context percentage. Disabled unless autoCompactEnabled=true. */
  autoCompactThreshold?: number;
  /** Absolute used-token cap that fires the same idle compaction, ORed with
   *  autoCompactThreshold. Absent = no cap; the percent threshold still applies. */
  autoCompactMaxTokens?: number;
  /** Whether that compaction posts a status card to the topic. Absent = `all`. */
  autoCompactNotify?: AutoCompactNotifyMode;
  /** Machine-wide opt-in for idle, debounced native context compaction. */
  autoCompactEnabled?: boolean;
  /** 机器级总开关：是否在回复卡片页脚渲染品牌签名（默认 botmux 链接 / 各 bot 自定义
   *  brandLabel）。缺省 ON（absent ⇒ 显示）；显式 `false` 时**所有** bot 的页脚品牌
   *  签名一律不渲染（等价于每 bot brandLabel 被置空），Dashboard 每个 bot 的签名
   *  编辑框随之置灰。只影响品牌签名这一段，页脚的用量/耗时/发送给等不受影响。
   *  Live 读取（见 bot-registry.ts `isCardBrandLabelEnabled`），Settings 翻转后无需重启。 */
  cardBrandLabel?: boolean;
  /** 「CLI 卡住」卡片上，本轮发起人能否按只做拒绝/跳过的安全键（core/stuck-page-catalog.ts
   *  里 audience='initiator' 的键，如 Esc 不信任继续 / 暂不迁移）。缺省 ON（absent ⇒ 允许）；
   *  显式 `false` 时只有 Bot 管理员（canOperate）能按卡片上的任何键。与默认值相同的 `true`
   *  不落盘（Dashboard 写入时删键）。点击时 live 读取（见 config.ts `stuckCardInitiatorKeys`）。 */
  stuckCardInitiatorKeys?: boolean;
  /** Show explicit model-capacity queue status on live cards. Default OFF; read live. */
  modelQueueNotify?: boolean;
}

/** Loosely validate a `voice` block: keep it only if it's an object with a
 *  recognizable engine or engine-specific creds (TTS) / an asr block. Deep
 *  validation (usable creds / enabled) happens in resolveVoiceConfig /
 *  resolveAsrConfig; here we just gate obvious garbage. */
function readVoice(raw: unknown): VoiceConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const v = raw as Record<string, unknown>;
  const engineOk = v.engine === 'sami' || v.engine === 'openai' || v.engine === 'minimax' || v.engine === 'volcengine' || v.engine === undefined;
  if (!engineOk) return undefined;
  if (!v.sami && !v.openai && !v.minimax && !v.engine && !v.asr && v.volcengine === undefined
    && typeof v.speaker !== 'string' && typeof v.rate !== 'number') return undefined;
  if (v.volcengine !== undefined) v.volcengine = parseVolcengineConfig(v.volcengine);
  // 与 bot-registry 的 per-bot 解析对齐：minimax.region 只接受 'cn'/'global'，
  // 拼错/其它值一律删掉（适配器再兜底 global），避免脏值静默落到海外端点、还被
  // `voice status` 原样显示。
  const mm = v.minimax;
  if (mm && typeof mm === 'object' && !Array.isArray(mm)) {
    const r = (mm as Record<string, unknown>).region;
    if (r !== 'cn' && r !== 'global') delete (mm as Record<string, unknown>).region;
  }
  return v as VoiceConfig;
}

/** True when `s` is a valid 24h "HH:MM" (leading zero optional on hours).
 *  Shared by the config reader and the dashboard PUT validator. */
export function isValidHhMm(s: string): boolean {
  return /^([01]?\d|2[0-3]):[0-5]\d$/.test(s);
}

function readMaintenanceTask(raw: unknown): MaintenanceTask | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const out: MaintenanceTask = {};
  if (typeof r.enabled === 'boolean') out.enabled = r.enabled;
  if (typeof r.time === 'string' && isValidHhMm(r.time)) out.time = r.time;
  return Object.keys(out).length > 0 ? out : undefined;
}

function readMaintenanceToggle(raw: unknown): MaintenanceToggle | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.enabled !== 'boolean') return undefined;
  return { enabled: r.enabled };
}

/** Validate a maintenance patch from the dashboard PUT. Type-strict on enabled
 *  (both task keys), autoUpdate's time, and notifyOnRestart. autoRestart is a
 *  toggle — any `time` on it is ignored (it reuses autoUpdate's schedule). */
export function parseMaintenancePatch(
  body: unknown,
): { ok: true; patch: MaintenanceConfig } | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'empty' };
  const b = body as Record<string, unknown>;
  const patch: MaintenanceConfig = {};
  if ('autoUpdate' in b) {
    const raw = b.autoUpdate;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'invalid_task' };
    const t = raw as Record<string, unknown>;
    const task: MaintenanceTask = {};
    if ('enabled' in t) {
      if (typeof t.enabled !== 'boolean') return { ok: false, error: 'invalid_enabled' };
      task.enabled = t.enabled;
    }
    if ('time' in t) {
      if (typeof t.time !== 'string' || !isValidHhMm(t.time)) return { ok: false, error: 'invalid_time' };
      task.time = t.time;
    }
    patch.autoUpdate = task;
  }
  if ('autoRestart' in b) {
    const raw = b.autoRestart;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'invalid_task' };
    const t = raw as Record<string, unknown>;
    const toggle: MaintenanceToggle = {};
    if ('enabled' in t) {
      if (typeof t.enabled !== 'boolean') return { ok: false, error: 'invalid_enabled' };
      toggle.enabled = t.enabled;
    }
    patch.autoRestart = toggle;
  }
  if ('notifyOnRestart' in b) {
    if (typeof b.notifyOnRestart !== 'boolean') return { ok: false, error: 'invalid_notify_on_restart' };
    patch.notifyOnRestart = b.notifyOnRestart;
  }
  if ('builtinCodexUpdateSource' in b) {
    if (b.builtinCodexUpdateSource !== 'internal' && b.builtinCodexUpdateSource !== 'none') {
      return { ok: false, error: 'invalid_builtin_codex_update_source' };
    }
    patch.builtinCodexUpdateSource = b.builtinCodexUpdateSource;
  }
  if ('notifyOnNewVersion' in b) {
    if (typeof b.notifyOnNewVersion !== 'boolean') return { ok: false, error: 'invalid_notify_on_new_version' };
    patch.notifyOnNewVersion = b.notifyOnNewVersion;
  }
  if (Object.keys(patch).length === 0) return { ok: false, error: 'empty' };
  return { ok: true, patch };
}

function readMaintenance(raw: unknown): MaintenanceConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const m = raw as Record<string, unknown>;
  const out: MaintenanceConfig = {};
  const au = readMaintenanceTask(m.autoUpdate);
  if (au) out.autoUpdate = au;
  const ar = readMaintenanceToggle(m.autoRestart);
  if (ar) out.autoRestart = ar;
  if (typeof m.notifyOnRestart === 'boolean') out.notifyOnRestart = m.notifyOnRestart;
  if (m.builtinCodexUpdateSource === 'internal' || m.builtinCodexUpdateSource === 'none') {
    out.builtinCodexUpdateSource = m.builtinCodexUpdateSource;
  }
  if (typeof m.notifyOnNewVersion === 'boolean') out.notifyOnNewVersion = m.notifyOnNewVersion;
  return Object.keys(out).length > 0 ? out : undefined;
}

function readRepoPickerMode(raw: unknown): RepoPickerMode | undefined {
  return raw === 'all' || raw === 'repos' ? raw : undefined;
}

const warnedInvalidOpenApiConfigValues = new Set<string>();

function warnInvalidOpenApiConfigOnce(key: string, brand?: OpenApiBaseUrlBrand): void {
  if (warnedInvalidOpenApiConfigValues.has(key)) return;
  warnedInvalidOpenApiConfigValues.add(key);
  console.warn(`[botmux] 忽略 config.json 中非法的${brand ? ` ${brand}` : ''} OpenAPI 基址；继续使用下一优先级或官方默认基址`);
}

/** Forgiving disk/snapshot projection. Strict writes use the same normalizer
 *  directly and surface its error instead of dropping the value. */
function readLarkOpenApiBaseUrls(raw: unknown): LarkOpenApiBaseUrls | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    warnInvalidOpenApiConfigOnce(`shape:${String(raw)}`);
    return undefined;
  }
  const input = raw as Record<string, unknown>;
  const out: LarkOpenApiBaseUrls = {};
  for (const brand of ['feishu', 'lark'] as const) {
    const value = input[brand];
    if (value === undefined || value === '') continue;
    try { out[brand] = normalizeOpenApiBaseUrl(value); }
    catch { warnInvalidOpenApiConfigOnce(`${brand}:${typeof value}:${String(value)}`, brand); }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Test cleanup for warning de-duplication. */
export function __testOnly_resetOpenApiBaseUrlConfigWarnings(): void {
  warnedInvalidOpenApiConfigValues.clear();
}

function readLocalCliOpenMode(raw: unknown): LocalCliOpenMode | undefined {
  return raw === 'attach' || raw === 'resume' ? raw : undefined;
}

function readDashboard(raw: unknown): DashboardGlobalConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const d = raw as Record<string, unknown>;
  const out: DashboardGlobalConfig = {};
  if (typeof d.publicReadOnly === 'boolean') out.publicReadOnly = d.publicReadOnly;
  if (typeof d.trustLocalPeer === 'boolean') out.trustLocalPeer = d.trustLocalPeer;
  if (typeof d.openTerminalInFeishu === 'boolean') out.openTerminalInFeishu = d.openTerminalInFeishu;
  const sidebarLinkDomains = normalizeSidebarLinkDomains(d.sidebarLinkDomains);
  if (sidebarLinkDomains) out.sidebarLinkDomains = sidebarLinkDomains;
  if (typeof d.taskProgressInCard === 'boolean') out.taskProgressInCard = d.taskProgressInCard;
  if (typeof d.taskProgressMinSteps === 'number'
    && Number.isFinite(d.taskProgressMinSteps)
    && d.taskProgressMinSteps >= 2 && d.taskProgressMinSteps <= 10) {
    out.taskProgressMinSteps = Math.round(d.taskProgressMinSteps);
  }
  if (typeof d.enableLocalCliOpen === 'boolean') out.enableLocalCliOpen = d.enableLocalCliOpen;
  const localCliOpenMode = readLocalCliOpenMode(d.localCliOpenMode);
  if (localCliOpenMode) out.localCliOpenMode = localCliOpenMode;
  if (isSessionTitleMode(d.sessionTitleMode)) out.sessionTitleMode = d.sessionTitleMode;
  if (typeof d.chatBotDiscovery === 'boolean') out.chatBotDiscovery = d.chatBotDiscovery;
  const pinnedPlugins = normalizePluginIdList(d.pinnedPlugins);
  if (pinnedPlugins) out.pinnedPlugins = pinnedPlugins;
  if (typeof d.codexRpcInput === 'boolean') out.codexRpcInput = d.codexRpcInput;
  if (typeof d.autoUpgradeCodexSessions === 'boolean') out.autoUpgradeCodexSessions = d.autoUpgradeCodexSessions;
  if (typeof d.terminalEffortWriteback === 'boolean') out.terminalEffortWriteback = d.terminalEffortWriteback;
  if (Number.isSafeInteger(d.terminalEffortWritebackEpoch) && (d.terminalEffortWritebackEpoch as number) >= 0) out.terminalEffortWritebackEpoch = d.terminalEffortWritebackEpoch as number;
  if (typeof d.terminalEffortWritebackEnabledAtMs === 'number' && Number.isFinite(d.terminalEffortWritebackEnabledAtMs)) out.terminalEffortWritebackEnabledAtMs = d.terminalEffortWritebackEnabledAtMs;
  if (typeof d.reapOrphanTmuxServers === 'boolean') out.reapOrphanTmuxServers = d.reapOrphanTmuxServers;
  if (typeof d.tmuxOrphanSessionSweep === 'boolean') out.tmuxOrphanSessionSweep = d.tmuxOrphanSessionSweep;
  if (typeof d.tmuxOrphanSessionBareWrapperKill === 'boolean') out.tmuxOrphanSessionBareWrapperKill = d.tmuxOrphanSessionBareWrapperKill;
  // Round-trip an explicit boolean either way. Absent stays absent — the live
  // getter (config.ts `bypassCodexHookTrust`) treats absent as ON, so we must
  // preserve a stored `false` to let an operator disable it.
  if (typeof d.bypassCodexHookTrust === 'boolean') out.bypassCodexHookTrust = d.bypassCodexHookTrust;
  if (typeof d.hideCodexRateLimitModelNudge === 'boolean') out.hideCodexRateLimitModelNudge = d.hideCodexRateLimitModelNudge;
  if (typeof d.noVisibleOutputHint === 'boolean') out.noVisibleOutputHint = d.noVisibleOutputHint;
  if (typeof d.crossPrincipalInterruption === 'boolean') out.crossPrincipalInterruption = d.crossPrincipalInterruption;
  if (typeof d.recallSessionAction === 'boolean') out.recallSessionAction = d.recallSessionAction;
  // 非法值（非数字 / NaN / 越界）静默丢弃，走 card-builder 的默认 80。
  if (typeof d.contextCompactThreshold === 'number'
    && Number.isFinite(d.contextCompactThreshold)
    && d.contextCompactThreshold >= 1 && d.contextCompactThreshold <= 100) {
    out.contextCompactThreshold = Math.round(d.contextCompactThreshold);
  }
  if (typeof d.autoCompactEnabled === 'boolean') out.autoCompactEnabled = d.autoCompactEnabled;
  if (typeof d.autoCompactThreshold === 'number'
    && Number.isFinite(d.autoCompactThreshold)
    && d.autoCompactThreshold >= 1 && d.autoCompactThreshold <= 100) {
    out.autoCompactThreshold = Math.round(d.autoCompactThreshold);
  }
  if (typeof d.autoCompactMaxTokens === 'number'
    && Number.isSafeInteger(d.autoCompactMaxTokens)
    && d.autoCompactMaxTokens > 0) {
    out.autoCompactMaxTokens = d.autoCompactMaxTokens;
  }
  if (AUTO_COMPACT_NOTIFY_MODES.includes(d.autoCompactNotify as AutoCompactNotifyMode)) {
    out.autoCompactNotify = d.autoCompactNotify as AutoCompactNotifyMode;
  }
  // Round-trip an explicit boolean either way. Absent stays absent — the live
  // reader (bot-registry.ts `isCardBrandLabelEnabled`) treats absent as ON, so a stored
  // `false` must be preserved to let an operator suppress footer brands fleet-wide.
  if (typeof d.cardBrandLabel === 'boolean') out.cardBrandLabel = d.cardBrandLabel;
  // Default ON: only an explicit stored false disables (config.ts getter).
  if (typeof d.stuckCardInitiatorKeys === 'boolean') out.stuckCardInitiatorKeys = d.stuckCardInitiatorKeys;
  if (typeof d.modelQueueNotify === 'boolean') out.modelQueueNotify = d.modelQueueNotify;
  return Object.keys(out).length > 0 ? out : undefined;
}

function readPositiveInteger(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : undefined;
}

function readWorker(raw: unknown): WorkerConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const out: WorkerConfig = {};
  const minAvailableMemoryBytes = readPositiveInteger(value.minAvailableMemoryBytes);
  const sessionMemoryMaxBytes = readPositiveInteger(value.sessionMemoryMaxBytes);
  if (typeof value.memoryAdmissionEnabled === 'boolean') out.memoryAdmissionEnabled = value.memoryAdmissionEnabled;
  if (minAvailableMemoryBytes !== undefined) out.minAvailableMemoryBytes = minAvailableMemoryBytes;
  if (sessionMemoryMaxBytes !== undefined) out.sessionMemoryMaxBytes = sessionMemoryMaxBytes;
  if (typeof value.maxMemoryFullAvg10 === 'number'
    && Number.isFinite(value.maxMemoryFullAvg10)
    && value.maxMemoryFullAvg10 > 0
    && value.maxMemoryFullAvg10 <= 100) {
    out.maxMemoryFullAvg10 = value.maxMemoryFullAvg10;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readScheduleDelegation(raw: unknown): ScheduleDelegationGlobalConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const out: ScheduleDelegationGlobalConfig = {};
  if (typeof value.createEnabled === 'boolean') out.createEnabled = value.createEnabled;
  if (typeof value.runEnabled === 'boolean') out.runEnabled = value.runEnabled;
  const maxTasksPerTurn = readPositiveInteger(value.maxTasksPerTurn);
  if (maxTasksPerTurn !== undefined) out.maxTasksPerTurn = Math.min(maxTasksPerTurn, 1024);
  if (Array.isArray(value.runScopes)) {
    const runScopes = [...new Set(value.runScopes.filter(
      (item): item is 'bytedcli' => item === 'bytedcli',
    ))];
    if (runScopes.length > 0) out.runScopes = runScopes;
  }
  if (typeof value.selfManageEnabled === 'boolean') out.selfManageEnabled = value.selfManageEnabled;
  if (typeof value.childOneShotEnabled === 'boolean') {
    out.childOneShotEnabled = value.childOneShotEnabled;
    if (value.childOneShotEnabled) {
      const maxDelayMinutes = readPositiveInteger(value.childOneShotMaxDelayMinutes)
        ?? SCHEDULE_CHILD_ONE_SHOT_DEFAULT_MAX_DELAY_MINUTES;
      out.childOneShotMaxDelayMinutes = Math.min(
        maxDelayMinutes,
        SCHEDULE_CHILD_ONE_SHOT_MAX_DELAY_MINUTES,
      );
      const maxTasksPerTurn = readPositiveInteger(value.childOneShotMaxTasksPerTurn)
        ?? SCHEDULE_CHILD_ONE_SHOT_DEFAULT_MAX_TASKS_PER_TURN;
      out.childOneShotMaxTasksPerTurn = Math.min(
        maxTasksPerTurn,
        SCHEDULE_CHILD_ONE_SHOT_MAX_TASKS_PER_TURN,
      );
    }
  }
  if (Array.isArray(value.defaultOnDispatchFromBotAppIds)) {
    const appIds = [...new Set(value.defaultOnDispatchFromBotAppIds.filter(
      (item): item is string => typeof item === 'string' && /^cli_[A-Za-z0-9_-]{1,128}$/.test(item),
    ))];
    if (appIds.length > 0) out.defaultOnDispatchFromBotAppIds = appIds;
  }
  if (Array.isArray(value.botGrants)) {
    const grants = value.botGrants.filter(isScheduleBotGrant);
    // Ambiguous grant ids fail closed, rather than choosing an arbitrary scope.
    out.botGrants = grants.filter(g => grants.filter(other => other.id === g.id).length === 1)
      .map(canonicalScheduleBotGrant);
  }
  if (Array.isArray(value.botTurnFollowUpGrants)) {
    const grants = value.botTurnFollowUpGrants.filter(isScheduleBotTurnFollowUpGrant);
    // Same fail-closed rule as bot grants: an ambiguous id grants nothing.
    const unique = grants.filter(g => grants.filter(other => other.id === g.id).length === 1)
      .map(canonicalScheduleBotTurnFollowUpGrant);
    if (unique.length > 0) {
      out.botTurnFollowUpGrants = unique;
      out.botTurnFollowUpMaxDelayMinutes = Math.min(
        readPositiveInteger(value.botTurnFollowUpMaxDelayMinutes)
          ?? SCHEDULE_BOT_TURN_FOLLOW_UP_DEFAULT_MAX_DELAY_MINUTES,
        SCHEDULE_BOT_TURN_FOLLOW_UP_MAX_DELAY_MINUTES,
      );
      out.botTurnFollowUpMaxTasksPerTurn = Math.min(
        readPositiveInteger(value.botTurnFollowUpMaxTasksPerTurn)
          ?? SCHEDULE_BOT_TURN_FOLLOW_UP_DEFAULT_MAX_TASKS_PER_TURN,
        SCHEDULE_BOT_TURN_FOLLOW_UP_MAX_TASKS_PER_TURN,
      );
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readGlobalSkills(raw: unknown): GlobalSkillConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: GlobalSkillConfig = {};
  if (r.trustProjectSkills === 'off' || r.trustProjectSkills === 'trusted' || r.trustProjectSkills === 'all') {
    out.trustProjectSkills = r.trustProjectSkills;
  }
  if (r.delivery === 'auto' || r.delivery === 'prompt' || r.delivery === 'native') {
    out.delivery = r.delivery;
  }
  if (r.builtinInjection === 'global' || r.builtinInjection === 'prompt' || r.builtinInjection === 'off') {
    out.builtinInjection = r.builtinInjection;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readWhiteboard(raw: unknown): WhiteboardConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const v = raw as Record<string, unknown>;
  const out: WhiteboardConfig = {};
  if (typeof v.enabled === 'boolean') out.enabled = v.enabled;
  return Object.keys(out).length > 0 ? out : undefined;
}

function readCodexNotifier(raw: unknown): CodexNotifierGlobalConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const out: CodexNotifierGlobalConfig = {};
  if (typeof value.enabled === 'boolean') out.enabled = value.enabled;
  if (typeof value.targetBotAppId === 'string' && value.targetBotAppId.trim()) {
    out.targetBotAppId = value.targetBotAppId.trim();
  }
  if (value.notifyWhen === 'locked_only' || value.notifyWhen === 'always') {
    out.notifyWhen = value.notifyWhen;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const BUGFIX_BOT_MODEL_MAX = 200;

/** 清洗 bugfixBot 配置块：只保留形状正确的已知字段，其余交给写入器原样保留。 */
export function readBugfixBot(raw: unknown): BugfixBotGlobalConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const out: BugfixBotGlobalConfig = {};
  if (typeof value.enabled === 'boolean') out.enabled = value.enabled;
  if (typeof value.targetBotAppId === 'string' && value.targetBotAppId.trim()) {
    out.targetBotAppId = value.targetBotAppId.trim();
  }
  if (typeof value.diagnosisBotAppId === 'string' && value.diagnosisBotAppId.trim()) {
    out.diagnosisBotAppId = value.diagnosisBotAppId.trim();
  }
  if (
    typeof value.diagnosisModel === 'string'
    && value.diagnosisModel.trim()
    && value.diagnosisModel.trim().length <= BUGFIX_BOT_MODEL_MAX
  ) {
    out.diagnosisModel = value.diagnosisModel.trim();
  }
  const autoRemediation = readBugfixAutoRemediation(value.autoRemediation);
  if (autoRemediation) out.autoRemediation = autoRemediation;
  return Object.keys(out).length > 0 ? out : undefined;
}

function readArgv(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) return undefined;
  if (!value.every(item => typeof item === 'string' && item.length > 0 && item.length <= 4096)) return undefined;
  return [...value] as string[];
}

function readBugfixAutoRemediation(raw: unknown): BugfixAutoRemediationConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const out: BugfixAutoRemediationConfig = {};
  if (typeof value.enabled === 'boolean') out.enabled = value.enabled;
  if (typeof value.restartStalledDaemon === 'boolean') out.restartStalledDaemon = value.restartStalledDaemon;
  const codeFixRaw = value.codeFix;
  if (codeFixRaw && typeof codeFixRaw === 'object' && !Array.isArray(codeFixRaw)) {
    const c = codeFixRaw as Record<string, unknown>;
    const codeFix: BugfixCodeFixConfig = {};
    if (typeof c.enabled === 'boolean') codeFix.enabled = c.enabled;
    if (typeof c.repoDir === 'string' && isAbsolute(c.repoDir.trim())) codeFix.repoDir = c.repoDir.trim();
    if (typeof c.baseRef === 'string' && /^[\w./-]{1,200}$/.test(c.baseRef.trim())) codeFix.baseRef = c.baseRef.trim();
    for (const key of ['agentCommand', 'confinedRunnerCommand', 'testCommand', 'typecheckCommand', 'submitCommand'] as const) {
      const argv = readArgv(c[key]);
      if (argv) codeFix[key] = argv;
    }
    if (c.agentIsolation === 'external') codeFix.agentIsolation = 'external';
    if (Array.isArray(c.extraGateCommands)) {
      const commands = c.extraGateCommands.map(readArgv).filter((argv): argv is string[] => !!argv).slice(0, 10);
      if (commands.length > 0) codeFix.extraGateCommands = commands;
    }
    if (typeof c.maxPerDay === 'number' && Number.isInteger(c.maxPerDay) && c.maxPerDay >= 0 && c.maxPerDay <= 20) codeFix.maxPerDay = c.maxPerDay;
    if (Object.keys(codeFix).length > 0) out.codeFix = codeFix;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readHostOverloadAlert(raw: unknown): HostOverloadAlertGlobalConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const out: HostOverloadAlertGlobalConfig = {};
  if (typeof value.enabled === 'boolean') out.enabled = value.enabled;
  if (typeof value.targetBotAppId === 'string' && value.targetBotAppId.trim()) {
    out.targetBotAppId = value.targetBotAppId.trim();
  }
  // Enter thresholds: share the runtime resolver's exact validity rule so a
  // saved value is always one the daemon actually uses (single source of truth).
  if (typeof value.enterLoadRatio === 'number' && isValidEnterLoadRatio(value.enterLoadRatio)) {
    out.enterLoadRatio = value.enterLoadRatio;
  }
  if (typeof value.enterMemUsedFrac === 'number' && isValidEnterMemUsedFrac(value.enterMemUsedFrac)) {
    out.enterMemUsedFrac = value.enterMemUsedFrac;
  }
  const browserTargets = readBrowserRestartTargets(value.browserRestartTargets);
  if (browserTargets) out.browserRestartTargets = browserTargets;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Parse `sessionCleanup` from config. Whitelist known keys; drop invalid
 *  values so a hand-edited config degrades to defaults rather than crashing.
 *  `olderThanHours` accepts only the scheduled-sweep thresholds
 *  24 / 72 / 168 / 336 / 720 — deliberately NOT the manual button's full set (which also
 *  offers 1 and 0 = all); `intervalMinutes` is clamped to a 5-minute floor. The
 *  tick (dashboard/auto-cleanup.ts) layers defaults over whatever survives
 *  here. */
function readSessionCleanup(raw: unknown): SessionCleanupGlobalConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const out: SessionCleanupGlobalConfig = {};
  if (typeof value.enabled === 'boolean') out.enabled = value.enabled;
  if (typeof value.archiveCodex === 'boolean') out.archiveCodex = value.archiveCodex;
  if (
    typeof value.olderThanHours === 'number'
    && (SESSION_CLEANUP_HOUR_OPTIONS as readonly number[]).includes(value.olderThanHours)
  ) {
    out.olderThanHours = value.olderThanHours as SessionCleanupHours;
  }
  if (
    typeof value.intervalMinutes === 'number'
    && Number.isFinite(value.intervalMinutes)
    && value.intervalMinutes >= SESSION_CLEANUP_MIN_INTERVAL_MINUTES
  ) {
    out.intervalMinutes = Math.floor(value.intervalMinutes);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Parse `botLoopBreaker` from config. Whitelist keys; drop invalid values so a
 *  hand-edited config degrades to the resolver defaults instead of crashing. */
function readBotLoopBreaker(raw: unknown): BotLoopBreakerConfig | undefined {
  return normalizeBotLoopBreakerConfig(raw);
}

/**
 * 只做结构层解析（是不是数组 / defaultMode 枚举 / id 是不是非空串），字段级
 * 权威校验留给 bot-registry 的严格 normalizer——它在目录被合进某个 bot 时运行，
 * 且失败只降级这一个 bot，不会让一份坏的全局目录把整个 fleet 的配置解析炸掉。
 */
function readVcMeetingConsumerCatalog(raw: unknown): VcMeetingSharedConsumerCatalog | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const v = raw as Record<string, unknown>;
  if (!Array.isArray(v.profiles)) return undefined;
  const profiles = v.profiles.filter(
    (entry): entry is VcMeetingSharedConsumerProfile =>
      !!entry && typeof entry === 'object' && !Array.isArray(entry)
      && typeof (entry as Record<string, unknown>).id === 'string'
      && (entry as Record<string, unknown>).id !== '',
  );
  const defaultConsumerIds = Array.isArray(v.defaultConsumerIds)
    ? v.defaultConsumerIds.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
    : [];
  return {
    profiles,
    defaultMode: v.defaultMode === 'agents' && defaultConsumerIds.length > 0 ? 'agents' : 'listenOnly',
    defaultConsumerIds,
  };
}

/** Parse the `browserRestartTargets` array from config. Keep only entries with a
 *  non-blank string bundleId; coerce the optional fields defensively so a
 *  hand-edited config can't inject non-strings. Returns undefined when there's
 *  nothing usable (so the default set applies). The daemon-side resolver
 *  (core/browser-restart.ts) does the actual merge-over-defaults. */
function readBrowserRestartTargets(raw: unknown): HostOverloadBrowserTargetConfig[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: HostOverloadBrowserTargetConfig[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const v = item as Record<string, unknown>;
    const bundleId = typeof v.bundleId === 'string' ? v.bundleId.trim() : '';
    if (!bundleId) continue;
    const entry: HostOverloadBrowserTargetConfig = { bundleId };
    if (typeof v.label === 'string' && v.label.trim()) entry.label = v.label.trim();
    if (Array.isArray(v.openArgs) && v.openArgs.every(a => typeof a === 'string')) {
      entry.openArgs = v.openArgs as string[];
    }
    if (typeof v.enabled === 'boolean') entry.enabled = v.enabled;
    out.push(entry);
  }
  return out.length > 0 ? out : undefined;
}

function readVcMeetingAgent(raw: unknown): VcMeetingAgentGlobalConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const v = raw as Record<string, unknown>;
  const out: VcMeetingAgentGlobalConfig = {};
  try {
    const listenerPolicy = normalizeVcMeetingListenerPolicy(v.listenerPolicy);
    if (listenerPolicy) out.listenerPolicy = listenerPolicy;
  } catch {
    // A typo in this optional feature must not break unrelated global config
    // reads or silently fall back to publishing raw meeting text.
    console.warn('[botmux] Invalid vcMeetingAgent.listenerPolicy; disabling its publication/sharing flags.');
    out.listenerPolicy = { rawMessages: false, finalSummary: false, allowSummarySharing: false };
  }
  if (typeof v.enabled === 'boolean') out.enabled = v.enabled;
  if (typeof v.listenerBotAppId === 'string' && v.listenerBotAppId.trim()) {
    out.listenerBotAppId = v.listenerBotAppId.trim();
  }
  const catalog = readVcMeetingConsumerCatalog(v.consumerCatalog);
  if (catalog) out.consumerCatalog = catalog;
  return Object.keys(out).length > 0 ? out : undefined;
}

function readWorkflowFeature(raw: unknown): WorkflowFeatureGlobalConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const v = raw as Record<string, unknown>;
  const out: WorkflowFeatureGlobalConfig = {};
  if (typeof v.enabled === 'boolean') out.enabled = v.enabled;
  if (v.nodeExecutor === 'bot') out.nodeExecutor = 'bot';
  if (v.handoffIdentity === true) out.handoffIdentity = true;
  const concurrency = readWorkflowConcurrency(v.concurrency);
  if (concurrency) out.concurrency = concurrency;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Upper bound for any single concurrency cap: a typo like 1000 must not fork
 *  a thousand CLI workers. */
export const WORKFLOW_CONCURRENCY_MAX = 64;

function readConcurrencyCap(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= WORKFLOW_CONCURRENCY_MAX
    ? raw
    : undefined;
}

function readWorkflowConcurrency(raw: unknown): WorkflowConcurrencyConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const v = raw as Record<string, unknown>;
  const out: WorkflowConcurrencyConfig = {};
  const global = readConcurrencyCap(v.global);
  if (global !== undefined) out.global = global;
  const perBot = readConcurrencyCap(v.perBot);
  if (perBot !== undefined) out.perBot = perBot;
  const perCli = readConcurrencyCap(v.perCli);
  if (perCli !== undefined) out.perCli = perCli;
  if (v.perCliById && typeof v.perCliById === 'object' && !Array.isArray(v.perCliById)) {
    const byId: Record<string, number> = {};
    for (const [cliId, cap] of Object.entries(v.perCliById as Record<string, unknown>)) {
      const n = readConcurrencyCap(cap);
      if (cliId && n !== undefined) byId[cliId] = n;
    }
    if (Object.keys(byId).length > 0) out.perCliById = byId;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readMultiTopic(raw: unknown): MultiTopicGlobalConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const v = raw as Record<string, unknown>;
  const out: MultiTopicGlobalConfig = {};
  if (typeof v.enabled === 'boolean') out.enabled = v.enabled;
  if (typeof v.taskTreeCard === 'boolean') out.taskTreeCard = v.taskTreeCard;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function globalConfigPath(): string {
  const configured = process.env.BOTMUX_GLOBAL_CONFIG_FILE?.trim();
  if (configured) {
    if (!isAbsolute(configured)) throw new Error('BOTMUX_GLOBAL_CONFIG_FILE must be absolute');
    return resolveDurableConfigMutationPath(configured);
  }
  return resolveDurableConfigMutationPath(join(homedir(), '.botmux', 'config.json'));
}

/** Fail-fast raw readability probe for callers about to run a derived side
 *  effect (e.g. materialize a plugin) that must not happen when the document
 *  cannot be parsed/read. Uses the same strict raw read the locked write uses,
 *  but does NOT normalize projections, so an invalid-but-parseable unrelated
 *  field is left to the writer's own validation. A missing file is fine ({}). */
export function assertGlobalConfigReadable(): void {
  readRawConfig(true);
}

let warnedOnce = false;

/** Load `~/.botmux/config.json`. Returns `{}` when the file is missing or
 *  unreadable. The raw JSON is also returned (untyped) so writers can
 *  preserve unknown keys round-trip — see `mergeGlobalConfig`. */
function readRawConfig(strict = false): Record<string, unknown> {
  const path = globalConfigPath();
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  } catch (err: any) {
    // Only an actual ENOENT denotes a missing first-run config. existsSync can
    // also be false when an existing path cannot be traversed; strict callers
    // must not mistake that EACCES/EPERM failure for an empty document.
    if (err?.code === 'ENOENT') return {};
    if (strict) throw Object.assign(new Error(`[botmux] Failed to read ${path}: ${err?.message ?? err}`, { cause: err }), { code: err?.code });
    // Under the file sandbox config.json is intentionally NOT exposed (it can
    // hold voice TTS credentials); EPERM/EACCES here is EXPECTED, not a parse
    // failure — return defaults silently. Only warn on a genuine corrupt-JSON.
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES' && !warnedOnce) {
      warnedOnce = true;
      // eslint-disable-next-line no-console
      console.warn(`[botmux] Failed to parse ${path}: ${err?.message ?? err}. Ignoring file.`);
    }
    return {};
  }
}

type DisplayGlobalConfig = Pick<GlobalConfig, 'lang' | 'dashboard' | 'multiTopic' | 'repoPickerMode' | 'worktreeRoot'>;
let displayReadCache: { path: string; value: DisplayGlobalConfig; at: number } | null = null;

/** Per-call display/convenience projection only. Never use for admission,
 * startup, actions or config writes; those retain the R5 strict reader below.
 * Its independent short TTL also bounds reads/warnings for a malformed file;
 * it cannot publish capacity or seed/replace either strict cache. */
export function readGlobalConfigBestEffort(): DisplayGlobalConfig {
  let path: string | undefined;
  try {
    path = globalConfigPath();
    if (displayReadCache?.path === path && Date.now() - displayReadCache.at < READ_CACHE_TTL_MS) {
      return structuredClone(displayReadCache.value);
    }
    const raw = readRawConfig(true);
    const out: DisplayGlobalConfig = {};
    if (isLocale(raw.lang)) out.lang = raw.lang;
    const dashboard = readDashboard(raw.dashboard); if (dashboard) out.dashboard = dashboard;
    const multiTopic = readMultiTopic(raw.multiTopic); if (multiTopic) out.multiTopic = multiTopic;
    const repoPickerMode = readRepoPickerMode(raw.repoPickerMode); if (repoPickerMode) out.repoPickerMode = repoPickerMode;
    const worktreeRoot = normalizeWorktreeRoot(raw.worktreeRoot); if (worktreeRoot) out.worktreeRoot = worktreeRoot;
    displayReadCache = { path, value: structuredClone(out), at: Date.now() };
    return out;
  } catch (error) {
    const failure = error as { cause?: unknown; code?: unknown };
    const kind = failure.cause instanceof SyntaxError ? 'invalid JSON' : String(failure.code ?? 'read error');
    console.warn(`[botmux] Convenience config read failed (${kind}); UI locale unavailable, using defaults for this call.`);
    // Cache the local failure projection too, otherwise a corrupt hot config
    // causes synchronous disk IO and the same warning on every rendered card.
    if (path !== undefined) displayReadCache = { path, value: {}, at: Date.now() };
    return {};
  }
}

// Short TTL cache: readGlobalConfig sits on hot paths (card-builder rebuilds
// the streaming card on every screen_update, i.e. ~per second per active
// session), and reading + parsing the file each time is wasted IO. 2s keeps
// cross-process freshness (dashboard PUT → daemon cards pick it up within 2s)
// while same-process writes invalidate immediately via mergeGlobalConfig.
// Keyed by path so tests that re-point HOME don't read a stale entry.
const READ_CACHE_TTL_MS = 2_000;
let readCache: { path: string; value: GlobalConfig; at: number } | null = null;
// Survives TTL eviction and explicit invalidation, independently per file.
const lastValidGlobalConfig = new Map<string, GlobalConfig>();
let openApiBaseUrlsLiveCache: { path: string; identity: string; value: LarkOpenApiBaseUrls } | null = null;
let vcMeetingAgentLiveCache: { path: string; mtimeMs: number; config: VcMeetingAgentGlobalConfig } | null = null;
let lastConfiguredProtectedMcpEnvKeys: string[] = [];

interface GlobalConfigReadSnapshot {
  read: () => GlobalConfig;
  refresh?: () => void;
  /** Raw document behind read(), so live readers never touch storage. */
  readRaw?: () => Record<string, unknown>;
  /** Receives the document a same-process write just committed. */
  publish?: (raw: Record<string, unknown>) => void;
}

let processReadSnapshot: GlobalConfigReadSnapshot | null = null;

/**
 * 将当前进程的配置热读路径切到与存储后端解耦的只读快照。
 * 单机默认模式下未安装快照，沿用原有的短 TTL 文件读取语义。返回 disposer 供测试或宿主清理。
 */
export function installGlobalConfigReadSnapshot(provider: GlobalConfigReadSnapshot): () => void {
  const previous = processReadSnapshot;
  processReadSnapshot = provider;
  sessionTempConfigCache = null;
  return () => {
    if (processReadSnapshot === provider) processReadSnapshot = previous;
  };
}

export function configuredProtectedMcpEnvKeys(): string[] {
  if (processReadSnapshot?.readRaw) {
    return protectedMcpConfiguredEnvKeys(processReadSnapshot.readRaw().protectedMcpCapabilities);
  }
  return [...lastConfiguredProtectedMcpEnvKeys];
}

/**
 * 将原始配置文档纯函数地投影为类型化配置，使异步快照读取复用与同步路径一致的校验和默认值规则。
 * executionConcurrency 的合法性在投影内校验：非法显式容量字段直接抛错，不静默回退成不限额。
 */
export function normalizeGlobalConfig(rawInput: unknown): GlobalConfig {
  const raw = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
    ? rawInput as Record<string, unknown>
    : {};
  const out: GlobalConfig = {};
  try {
    const deploymentValidation = parseDeploymentValidationConfig(raw.deploymentValidation);
    if (deploymentValidation) out.deploymentValidation = deploymentValidation;
  } catch { /* The deployment gate reads raw config strictly and rejects this. */ }
  const bytedcliBroker = parseBytedcliBrokerConfig(raw.bytedcliBroker);
  if (bytedcliBroker) out.bytedcliBroker = bytedcliBroker;
  if (isLocale(raw.lang)) out.lang = raw.lang;
  const larkOpenApiBaseUrls = readLarkOpenApiBaseUrls(raw.larkOpenApiBaseUrls);
  if (larkOpenApiBaseUrls) out.larkOpenApiBaseUrls = larkOpenApiBaseUrls;
  const codexAppTitlePrefix = normalizeCodexAppTitlePrefix(raw.codexAppTitlePrefix);
  if (codexAppTitlePrefix) out.codexAppTitlePrefix = codexAppTitlePrefix;
  const executionConcurrency = normalizeExecutionConcurrencyConfig(raw.executionConcurrency);
  if (executionConcurrency) out.executionConcurrency = executionConcurrency;
  const linkRefs = normalizeLinkRefConfig(raw.linkRefs);
  if (linkRefs) out.linkRefs = linkRefs;
  const groupNamePrefix = normalizeGroupNamePrefix(raw.groupNamePrefix);
  if (groupNamePrefix) out.groupNamePrefix = groupNamePrefix;
  if (typeof raw.groupOwnerNotice === 'boolean') out.groupOwnerNotice = raw.groupOwnerNotice;
  const repoPickerMode = readRepoPickerMode(raw.repoPickerMode);
  if (repoPickerMode) out.repoPickerMode = repoPickerMode;
  const worktreeRoot = normalizeWorktreeRoot(raw.worktreeRoot);
  if (worktreeRoot) out.worktreeRoot = worktreeRoot;
  const sessionTmpRoot = normalizeSessionTmpRoot(raw.sessionTmpRoot);
  if (sessionTmpRoot) out.sessionTmpRoot = sessionTmpRoot;
  if (Array.isArray(raw.sessionTmpRootHistory)) {
    const history = [...new Set(raw.sessionTmpRootHistory.map(normalizeSessionTmpRoot).filter((value): value is string => !!value))];
    if (history.length > 0) out.sessionTmpRootHistory = history;
  }
  if (isValidSessionTmpIdleMaxDays(raw.sessionTmpIdleMaxDays)) out.sessionTmpIdleMaxDays = raw.sessionTmpIdleMaxDays;
  const dashboard = readDashboard(raw.dashboard);
  if (dashboard) out.dashboard = dashboard;
  const voice = readVoice(raw.voice);
  if (voice) out.voice = voice;
  const worker = readWorker(raw.worker);
  if (worker) out.worker = worker;
  const maintenance = readMaintenance(raw.maintenance);
  if (maintenance) out.maintenance = maintenance;
  const whiteboard = readWhiteboard(raw.whiteboard);
  if (whiteboard) out.whiteboard = whiteboard;
  const codexNotifier = readCodexNotifier(raw.codexNotifier);
  if (codexNotifier) out.codexNotifier = codexNotifier;
  const hostOverloadAlert = readHostOverloadAlert(raw.hostOverloadAlert);
  if (hostOverloadAlert) out.hostOverloadAlert = hostOverloadAlert;
  const personalSubstitute = normalizePersonalSubstituteConfig(raw.personalSubstitute);
  if (personalSubstitute) out.personalSubstitute = personalSubstitute;
  const bugfixBot = readBugfixBot(raw.bugfixBot);
  if (bugfixBot) out.bugfixBot = bugfixBot;
  const sessionCleanup = readSessionCleanup(raw.sessionCleanup);
  if (sessionCleanup) out.sessionCleanup = sessionCleanup;
  const botLoopBreaker = readBotLoopBreaker(raw.botLoopBreaker);
  if (botLoopBreaker) out.botLoopBreaker = botLoopBreaker;
  const promptCache = readPromptCacheConfig(raw.promptCache);
  if (promptCache) out.promptCache = promptCache;
  const providerRecovery = readProviderRecoveryConfig(raw.providerRecovery);
  if (providerRecovery) out.providerRecovery = providerRecovery;
  const idleAutoCompact = readIdleAutoCompactConfig(raw.idleAutoCompact);
  if (idleAutoCompact) out.idleAutoCompact = idleAutoCompact;
  const vcMeetingAgent = readVcMeetingAgent(raw.vcMeetingAgent);
  if (vcMeetingAgent) out.vcMeetingAgent = vcMeetingAgent;
  const workflow = readWorkflowFeature(raw.workflow);
  if (workflow) out.workflow = workflow;
  const multiTopic = readMultiTopic(raw.multiTopic);
  if (multiTopic) out.multiTopic = multiTopic;
  const taskRouting = readGlobalTaskRoutingConfigFromRaw(raw.taskRouting);
  if (taskRouting) out.taskRouting = taskRouting;
  if (typeof raw.httpProxy === 'string' && raw.httpProxy.trim()) out.httpProxy = raw.httpProxy.trim();
  // Keep an explicit null/empty value: unlike an absent key, it opts out of
  // platform auto derivation and pins the loopback paste-back flow.
  if (raw.oauthRedirectBase === null
    || (typeof raw.oauthRedirectBase === 'string' && !raw.oauthRedirectBase.trim())) {
    out.oauthRedirectBase = null;
  } else if (typeof raw.oauthRedirectBase === 'string' && /^https?:\/\//.test(raw.oauthRedirectBase.trim())) {
    out.oauthRedirectBase = raw.oauthRedirectBase.trim();
  }
  if (raw.oauthRedirectBaseSource === 'platform_auto') out.oauthRedirectBaseSource = 'platform_auto';
  const skills = readGlobalSkills(raw.skills);
  if (skills) out.skills = skills;
  const compiledWiki = normalizeCompiledWikiConfig(raw.compiledWiki);
  if (compiledWiki) out.compiledWiki = compiledWiki;
  const plugins = normalizePluginIdList(raw.plugins);
  if (plugins) out.plugins = plugins;
  const protectedMcpCapabilities = normalizeProtectedMcpCapabilities(raw.protectedMcpCapabilities);
  if (protectedMcpCapabilities) out.protectedMcpCapabilities = protectedMcpCapabilities;
  const mcpGatewayMaxToolTimeoutMs = normalizeMcpGatewayMaxToolTimeoutMs(raw.mcpGatewayMaxToolTimeoutMs);
  if (mcpGatewayMaxToolTimeoutMs !== undefined) out.mcpGatewayMaxToolTimeoutMs = mcpGatewayMaxToolTimeoutMs;
  if (typeof raw.remoteAccess === 'boolean') out.remoteAccess = raw.remoteAccess;
  // Lenient: keep any non-empty string. IANA validity is enforced on write and
  // re-checked in scheduleTimeZone() (invalid ⇒ falls back to the host zone),
  // so a stale/hand-edited bad value degrades gracefully rather than crashing.
  if (typeof raw.scheduleTimeZone === 'string' && raw.scheduleTimeZone.trim()) {
    out.scheduleTimeZone = raw.scheduleTimeZone.trim();
  }
  const scheduleDelegation = readScheduleDelegation(raw.scheduleDelegation);
  if (scheduleDelegation) out.scheduleDelegation = scheduleDelegation;
  const ownerReadDelegation = normalizeOwnerReadDelegationConfig(raw.ownerReadDelegation);
  if (ownerReadDelegation) out.ownerReadDelegation = ownerReadDelegation;
  const sessionEnv = globalEnvLayer(raw.sessionEnv);
  if (!isEmptyEnvLayer(sessionEnv)) out.sessionEnv = sessionEnv;
  // Top-level bot-to-bot serial queue switch (default ON when absent). Keep an
  // explicit boolean either way so a stored `false` round-trips and the
  // resolver's `?? true` default only applies to missing/garbage values.
  if (typeof raw.botToBotSerialInput === 'boolean') {
    out.botToBotSerialInput = raw.botToBotSerialInput;
  }
  return out;
}

/** 不接触文件系统，直接解析一份 global-config 文档。 */
export function parseGlobalConfigFromText(jsonText: string): {
  raw: Record<string, unknown>;
  config: GlobalConfig;
} {
  const parsed: unknown = JSON.parse(jsonText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Global config file must contain a JSON object');
  }
  const raw = parsed as Record<string, unknown>;
  return { raw, config: normalizeGlobalConfig(raw) };
}

/** Read and parse the global config off the event loop. A missing file is the
 *  empty document; unreadable or invalid JSON rejects so a caller holding a
 *  last-known-good snapshot can keep it. */
export async function readGlobalConfigDocument(path: string = globalConfigPath()): Promise<{
  raw: Record<string, unknown>;
  config: GlobalConfig;
  fileSha256: string;
}> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    bytes = Buffer.from('{}\n', 'utf8');
  }
  return {
    ...parseGlobalConfigFromText(bytes.toString('utf8')),
    fileSha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

/** Typed view of the global config. Validates `lang` and executionConcurrency.
 *  `strict` is the daemon startup guard: an unreadable/invalid document throws
 *  instead of falling back to a last-valid snapshot. Ordinary hot reads keep the
 *  last complete valid snapshot for this file when a refresh fails; the file
 *  sandbox's masked EPERM/EACCES with no snapshot yields empty defaults. */
export function readGlobalConfig(opts: { fresh?: boolean; strict?: boolean } = {}): GlobalConfig {
  if (processReadSnapshot && !opts.strict) return processReadSnapshot.read();
  const path = globalConfigPath();
  if (!opts.fresh && !opts.strict && readCache && readCache.path === path && Date.now() - readCache.at < READ_CACHE_TTL_MS) {
    return readCache.value;
  }
  let raw: Record<string, unknown>;
  try {
    raw = readRawConfig(true);
  } catch (error) {
    const masked = ['EPERM', 'EACCES'].includes(String((error as { code?: string }).code)) && detectSandboxContext().inSandbox;
    // A CLI's masked secret file is still unavailable, not permission to read it.
    if (!opts.strict && masked && !lastValidGlobalConfig.has(path)) return {};
    console.warn(`[botmux] Invalid global config ${path}; read refused: ${String(error)}`);
    const lastValid = lastValidGlobalConfig.get(path);
    if (!opts.strict && lastValid) {
      const value = structuredClone(lastValid);
      readCache = { path, value, at: Date.now() };
      return value;
    }
    throw error;
  }
  let out: GlobalConfig;
  try {
    out = normalizeGlobalConfig(raw);
  } catch (error) {
    // Invalid explicit capacity (or any projection validation) keeps the last
    // complete valid snapshot on ordinary hot reads; strict startup rethrows.
    console.warn(`[botmux] Invalid global config ${path}; candidate refused: ${String(error)}`);
    const lastValid = lastValidGlobalConfig.get(path);
    if (!opts.strict && lastValid) {
      const value = structuredClone(lastValid);
      readCache = { path, value, at: Date.now() };
      return value;
    }
    throw error;
  }
  // Commit this side channel with the accepted candidate, never with a raw
  // revision whose capacity (or any later projection field) was rejected.
  lastConfiguredProtectedMcpEnvKeys = protectedMcpConfiguredEnvKeys(raw.protectedMcpCapabilities);
  lastValidGlobalConfig.set(path, structuredClone(out));
  readCache = { path, value: out, at: Date.now() };
  return out;
}

type SessionTempConfigSnapshot = Pick<GlobalConfig, 'sessionTmpRoot' | 'sessionTmpRootHistory' | 'sessionTmpIdleMaxDays'>;
let sessionTempConfigCache: { path: string; at: number; value: SessionTempConfigSnapshot } | null = null;

/** Raw-presence validation for the destructive path setting. Other global
 * readers stay forgiving; a present invalid sessionTmpRoot must not silently
 * become the default recursive-deletion root. Unreadable/corrupt documents use
 * the same last-valid snapshot as readGlobalConfig, preserving legacy startup
 * when no such setting was ever valid. */
export function readSessionTempConfig(): SessionTempConfigSnapshot {
  const path = globalConfigPath();
  if (sessionTempConfigCache?.path === path && Date.now() - sessionTempConfigCache.at < READ_CACHE_TTL_MS) {
    return { ...sessionTempConfigCache.value };
  }
  const projected = readGlobalConfig();
  let value: SessionTempConfigSnapshot = {
    ...(projected.sessionTmpRoot ? { sessionTmpRoot: projected.sessionTmpRoot } : {}),
    ...(projected.sessionTmpRootHistory ? { sessionTmpRootHistory: [...projected.sessionTmpRootHistory] } : {}),
    ...(projected.sessionTmpIdleMaxDays !== undefined ? { sessionTmpIdleMaxDays: projected.sessionTmpIdleMaxDays } : {}),
  };
  try {
    const raw = processReadSnapshot?.readRaw ? processReadSnapshot.readRaw() : readRawConfig(true);
    if (Object.hasOwn(raw, 'sessionTmpRoot')) {
      const input = raw.sessionTmpRoot;
      const normalized = normalizeSessionTmpRoot(input);
      if (!normalized) {
        if (input !== undefined && input !== null && !(typeof input === 'string' && !input.trim())) {
          throw new Error('invalid_sessionTmpRoot');
        }
        delete value.sessionTmpRoot;
      } else {
        value.sessionTmpRoot = normalized;
      }
    }
    if (Array.isArray(raw.sessionTmpRootHistory)) {
      const history = [...new Set(raw.sessionTmpRootHistory.map(normalizeSessionTmpRoot).filter((entry): entry is string => !!entry))];
      if (history.length > 0) value.sessionTmpRootHistory = history;
      else delete value.sessionTmpRootHistory;
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'invalid_sessionTmpRoot') throw error;
    // readGlobalConfig above retains the last valid explicit root when disk IO
    // or JSON parsing fails; use that projection rather than failing open.
  }
  sessionTempConfigCache = { path, at: Date.now(), value };
  return { ...value };
}

/**
 * Brand-scoped OpenAPI overrides with an mtime/inode cache. Unlike the general
 * two-second snapshot, a manual edit is visible on the next transport reconcile;
 * unchanged files are not read or parsed again on the hot path.
 */
export function readGlobalOpenApiBaseUrls(): LarkOpenApiBaseUrls {
  if (processReadSnapshot?.readRaw) {
    return readLarkOpenApiBaseUrls(processReadSnapshot.readRaw().larkOpenApiBaseUrls) ?? {};
  }
  const path = globalConfigPath();
  let identity = 'missing';
  try {
    const stat = statSync(path);
    identity = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch { /* missing config is the default state */ }
  if (openApiBaseUrlsLiveCache?.path === path && openApiBaseUrlsLiveCache.identity === identity) {
    return openApiBaseUrlsLiveCache.value;
  }
  const value = readLarkOpenApiBaseUrls(readRawConfig().larkOpenApiBaseUrls) ?? {};
  openApiBaseUrlsLiveCache = { path, identity, value };
  return value;
}

/** Drop the short-TTL read cache so the next readGlobalConfig re-reads from
 *  disk. Same-process writes invalidate automatically (mergeGlobalConfig); this
 *  is for cross-process freshness on demand — e.g. the dashboard process after
 *  `botmux bind` (a different process) flips remoteAccess on, so the post-bind
 *  dashboard URL reflects the new value without waiting out the TTL. */
export function invalidateGlobalConfigCache(): void {
  readCache = null;
  displayReadCache = null;
  sessionTempConfigCache = null;
  openApiBaseUrlsLiveCache = null;
  vcMeetingAgentLiveCache = null;
  terminalEffortLiveCache = null;
  taskRoutingLiveCache = null;
  processReadSnapshot?.refresh?.();
}

let taskRoutingLiveCache: { path: string; identity: string; value: TaskRoutingGlobalConfig | undefined } | null = null;
/** Live global `taskRouting` config backed by file stat identity (`ino:mtimeMs:size`).
 *  Bypasses the 2s `readGlobalConfig()` TTL so disabling `taskRouting.enabled` from
 *  another process or Dashboard takes effect immediately mid-dispatch. */
export function readGlobalTaskRoutingConfigLive(): TaskRoutingGlobalConfig | undefined {
  if (processReadSnapshot?.readRaw) {
    return readGlobalTaskRoutingConfigFromRaw(processReadSnapshot.readRaw().taskRouting);
  }
  const path = globalConfigPath();
  try {
    const stat = statSync(path);
    const identity = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
    if (taskRoutingLiveCache?.path === path && taskRoutingLiveCache.identity === identity) {
      return taskRoutingLiveCache.value;
    }
    const value = readGlobalTaskRoutingConfigFromRaw(readRawConfig().taskRouting);
    taskRoutingLiveCache = { path, identity, value };
    return value;
  } catch {
    taskRoutingLiveCache = null;
    return undefined;
  }
}

let terminalEffortLiveCache: { path: string; identity: string; value: { enabled: boolean; epoch: number; enabledAtMs: number } } | null = null;
/** Preference authority cannot use the general two-second cache: a rapid
 * off/on must invalidate a pending terminal choice in every process. */
export function globalTerminalEffortWritebackConfigLive(): { enabled: boolean; epoch: number; enabledAtMs: number } {
  if (processReadSnapshot?.readRaw) {
    const dashboard = readDashboard(processReadSnapshot.readRaw().dashboard);
    return {
      enabled: dashboard?.terminalEffortWriteback === true,
      epoch: dashboard?.terminalEffortWritebackEpoch ?? 0,
      enabledAtMs: dashboard?.terminalEffortWritebackEnabledAtMs ?? 0,
    };
  }
  const path = globalConfigPath();
  try {
    const stat = statSync(path);
    const identity = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
    if (terminalEffortLiveCache?.path === path && terminalEffortLiveCache.identity === identity) return terminalEffortLiveCache.value;
    const dashboard = readDashboard(readRawConfig().dashboard);
    const value = { enabled: dashboard?.terminalEffortWriteback === true,
      epoch: dashboard?.terminalEffortWritebackEpoch ?? 0, enabledAtMs: dashboard?.terminalEffortWritebackEnabledAtMs ?? 0 };
    terminalEffortLiveCache = { path, identity, value };
    return value;
  } catch { return { enabled: false, epoch: 0, enabledAtMs: 0 }; }
}

/** Live VC meeting listener global config. Missing config means enabled.
 *
 * This path is checked at every VC event ingress. Use a file mtime cache
 * instead of the general 2s readGlobalConfig TTL so dashboard flips take effect
 * across all daemon processes without restart and without parsing the file on
 * every event.
 */
export function globalVcMeetingAgentConfigLive(): VcMeetingAgentGlobalConfig {
  if (processReadSnapshot?.readRaw) return vcMeetingAgentConfigFromRaw(processReadSnapshot.readRaw());
  const path = globalConfigPath();
  if (!existsSync(path)) {
    const config = { enabled: true };
    vcMeetingAgentLiveCache = { path, mtimeMs: -1, config };
    return config;
  }
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return vcMeetingAgentLiveCache?.config ?? { enabled: true };
  }
  if (vcMeetingAgentLiveCache && vcMeetingAgentLiveCache.path === path && vcMeetingAgentLiveCache.mtimeMs === mtimeMs) {
    return vcMeetingAgentLiveCache.config;
  }
  const config = vcMeetingAgentConfigFromRaw(readRawConfig());
  vcMeetingAgentLiveCache = { path, mtimeMs, config };
  return config;
}

function vcMeetingAgentConfigFromRaw(raw: Record<string, unknown>): VcMeetingAgentGlobalConfig {
  const parsed = readVcMeetingAgent(raw.vcMeetingAgent);
  return {
    enabled: parsed?.enabled !== false,
    ...(parsed?.listenerBotAppId ? { listenerBotAppId: parsed.listenerBotAppId } : {}),
    ...(parsed?.consumerCatalog ? { consumerCatalog: parsed.consumerCatalog } : {}),
    ...(parsed?.listenerPolicy ? { listenerPolicy: parsed.listenerPolicy } : {}),
  };
}

/** 共享角色预设目录（live 读，随 mtime 失效）。undefined = 还没配置过。 */
export function globalVcMeetingSharedConsumerCatalog(): VcMeetingSharedConsumerCatalog | undefined {
  return globalVcMeetingAgentConfigLive().consumerCatalog;
}

/**
 * 未经归一化的共享目录原始值（可能是 undefined / 任意形状）。写路径用它算乐观
 * 并发 revision——手改配置即使被 forgiving 读路径归一化掉，也必须让 revision 变。
 */
export function rawGlobalVcMeetingSharedConsumerCatalog(): unknown {
  const vcAgent = readRawConfig().vcMeetingAgent;
  if (!vcAgent || typeof vcAgent !== 'object' || Array.isArray(vcAgent)) return undefined;
  return (vcAgent as Record<string, unknown>).consumerCatalog;
}

/**
 * 写共享角色预设目录。`null` 清空目录（所有 bot 回到「无预设」）。
 *
 * 这里先在全局配置锁内读出现有 `vcMeetingAgent` 对象再改 `consumerCatalog`
 * 并整体写回——否则会把同一层的 `enabled` 等并发子字段抹掉（#5997）。未知
 * 字段原样保留。
 */
export function writeGlobalVcMeetingSharedConsumerCatalog(
  catalog: VcMeetingSharedConsumerCatalog | null,
): void {
  updateGlobalConfigBlock('vcMeetingAgent', (currentUnknown) => {
    const current = isConfigBlock(currentUnknown) ? { ...currentUnknown } : {};
    if (catalog === null) delete current.consumerCatalog;
    else current.consumerCatalog = catalog;
    return Object.keys(current).length > 0
      ? current as GlobalConfig['vcMeetingAgent']
      : null;
  });
}

export function isGlobalVcMeetingAgentEnabled(): boolean {
  return globalVcMeetingAgentConfigLive().enabled !== false;
}

export function globalVcMeetingAgentListenerBotAppId(): string | undefined {
  return globalVcMeetingAgentConfigLive().listenerBotAppId;
}

/** The stored `groupOwnerNotice` exactly as written, so a hand edit that the
 *  typed read ignores (e.g. the string "false") can be pointed out. */
export function readRawGroupOwnerNotice(): unknown {
  return readRawConfig().groupOwnerNotice;
}

/** Persist the `groupOwnerNotice` switch (read live via config.ts
 *  `config.groupOwnerNotice`). Only the non-default `false` is stored; turning
 *  it back on deletes the key, so the file never pins the default. */
export function setGroupOwnerNoticeEnabled(enabled: boolean): void {
  mergeGlobalConfig({ groupOwnerNotice: enabled ? null : false });
}

/**
 * 远程访问（中心化平台链接）当前是否**实际生效**——全仓库链接派生的唯一判据。
 *
 * 判据 = 已绑定中心化平台（`platform.json` 有有效绑定）且用户没有显式关闭：
 * - 未绑定：恒 false。平台机器/终端子域不存在，未绑定部署的行为完全不变
 *   （即使配置里残留 `remoteAccess: true`，所有平台基址读取也都返回 null）。
 * - 已绑定 + `remoteAccess` 缺省（undefined）或 `true`：true。绑定即默认启用，
 *   覆盖「旧版绑定过」或「config.json 重建过、但 platform.json 仍在」的机器——
 *   它们不再因为缺一次 bind 瞬间的写值而退回本地 IP:port 链接。
 * - 已绑定 + 显式 `false`：false。用户手动关闭优先，链接回退自建反代
 *   （BOTMUX_PUBLIC_URL）或本地 host:port；此时 `platformHosted: false`，
 *   调用方必须保留 `?t=` token，绝不能把非平台链接摘成死链。
 *
 * 配置走 short-TTL 缓存（Dashboard 翻转即时生效）；绑定状态实时读
 * platform.json（bind/unbind 由各自进程即时落盘，reload-binding 还会失效配置
 * 缓存），所以这里不需要为绑定再加一层缓存。
 */
export function isRemoteAccessEnabled(): boolean {
  if (readGlobalConfig().remoteAccess === false) return false;
  return readPlatformBinding() !== null;
}

/** Machine-wide v3 Workflow feature kill-switch.
 *
 * Missing / `workflow.enabled !== true` means OFF (disabled by default). An
 * explicit `true` in `~/.botmux/config.json` turns it on. The
 * `BOTMUX_WORKFLOW_ENABLED` env var, when set to a non-empty value, OVERRIDES
 * the config file either way (`true`/`1`/`yes`/`on` ⇒ enabled, anything else ⇒
 * disabled) — it is both the escape hatch if the config gate misfires and the
 * channel the worker injects into CLI panes so a pane's `botmux workflow …`
 * subcommand agrees with the daemon that spawned it.
 *
 * Read live off the short-TTL config cache so a dashboard toggle takes effect on
 * the next session/turn without a daemon restart (mirrors whiteboardEnabled /
 * isGlobalVcMeetingAgentEnabled). */
export function isWorkflowFeatureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.BOTMUX_WORKFLOW_ENABLED;
  if (flag != null && flag !== '') {
    const v = flag.trim().toLowerCase();
    return v === 'true' || v === '1' || v === 'yes' || v === 'on';
  }
  return readGlobalConfig().workflow?.enabled === true;
}

/**
 * Machine-wide experimental switch for cross-principal turn isolation (XPI).
 *
 * OFF (the default) restores the pre-#1348 delivery shape exactly: a message
 * from another principal is appended to the queue and delivered to the active
 * CLI turn like any other message — no divert, no staged record, no
 * classification card. Agent-to-agent sends classify up front with
 * `botmux send --as …`; human proposers use the host-ask card path. Legacy bot
 * messages without a choice are terminalised instead of entering an unbounded
 * wait or publishing recursive control traffic.
 *
 * Mirrors isWorkflowFeatureEnabled: `BOTMUX_XPI_ENABLED` wins when set (an
 * escape hatch for a single daemon / a test), otherwise the dashboard toggle.
 * Read live off the short-TTL config cache, so flipping Settings applies to the
 * next turn without a daemon restart. Worker and daemon each call this on their
 * own side; a mid-turn flip can only change what happens to the NEXT message,
 * never rewrite an authority tuple already in flight.
 */
export function isCrossPrincipalInterruptionEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const flag = env.BOTMUX_XPI_ENABLED;
  if (flag != null && flag !== '') {
    const v = flag.trim().toLowerCase();
    return v === 'true' || v === '1' || v === 'yes' || v === 'on';
  }
  return readGlobalConfig().dashboard?.crossPrincipalInterruption === true;
}

/** Experimental Workflow switch (Dashboard 全局设置 → 实验性配置 → Workflow):
 *  who executes goal nodes of runs authorized from now on. Read live like the
 *  other dashboard toggles; the value only matters at authorization, where it
 *  is frozen into `run.json`. */
export function workflowNodeExecutorMode(): WorkflowNodeExecutorMode {
  return readGlobalConfig().workflow?.nodeExecutor === 'bot' ? 'bot' : 'ephemeral';
}

/** Configured v3 concurrency caps (`workflow.concurrency`), or undefined when
 *  none are set — callers then keep the runtime's code defaults. */
export function workflowConcurrencyConfig(): WorkflowConcurrencyConfig | undefined {
  return readGlobalConfig().workflow?.concurrency;
}

/** Experimental Workflow switch (Dashboard 全局设置 → 实验性配置 → Workflow):
 *  whether bot-executed runs authorized from now on hand their initiator's
 *  identity to the node bots. Read live; only consulted at authorization,
 *  where the outcome is frozen into `run.json`. */
export function workflowHandoffIdentityEnabled(): boolean {
  return readGlobalConfig().workflow?.handoffIdentity === true;
}

/** Machine-wide multi-topic orchestration switch. Defaults OFF: a fresh install
 *  does not expose botmux-orchestrate or new-topic dispatch; explicit
 *  `multiTopic.enabled: true` opts in (existing configs that already set true
 *  keep working). The env override is also injected into managed CLI sessions
 *  so sandboxed commands agree with the host daemon. */
export function isMultiTopicOrchestrationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.BOTMUX_MULTI_TOPIC_ENABLED;
  if (flag != null && flag !== '') {
    const v = flag.trim().toLowerCase();
    return v === 'true' || v === '1' || v === 'yes' || v === 'on';
  }
  return readGlobalConfig().multiTopic?.enabled === true;
}

/** Machine-wide dispatch task-tree card switch. Defaults OFF: a fresh install
 *  sends no task-tree card (3.2(c) — a feature that adds a message must be
 *  opted in). `BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED` wins when set, otherwise
 *  the Dashboard toggle `multiTopic.taskTreeCard`. The DAEMON side (card post /
 *  patch, report recording) reads it live from the short-TTL (~2s) global-config
 *  cache, each daemon expiring its own (a Dashboard write invalidates only its
 *  own process), so card behaviour follows the toggle within ~2s without a
 *  restart. A CLI inside a sandboxed/file-isolated pane cannot read the config
 *  file; the worker projects the value into spawn-time env, so the in-pane
 *  `attemptAt` decision for an already-running session follows the NEXT session
 *  (new spawn), while new dispatch-time card gating on the daemon is live. */
export function isDispatchTaskTreeCardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED;
  if (flag != null && flag !== '') {
    const v = flag.trim().toLowerCase();
    return v === 'true' || v === '1' || v === 'yes' || v === 'on';
  }
  return readGlobalConfig().multiTopic?.taskTreeCard === true;
}

/**
 * Host-resolved machine-wide on/off switches the daemon projects into spawned
 * panes as `'true'`/`'false'` strings. This is the single step that turns the
 * daemon-side config value into the env a file-sandboxed CLI reads (the child-env
 * allowlist alone only forwards whatever stale value is already present). Pass
 * the resolved env explicitly so tests can stub it instead of process.env.
 * Covers the workflow feature, multi-topic orchestration and dispatch
 * task-tree card switches (all three default off unless explicitly enabled;
 * the readers already encode that, so this only stringifies their result).
 */
export function paneSwitchEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return {
    BOTMUX_WORKFLOW_ENABLED: isWorkflowFeatureEnabled(env) ? 'true' : 'false',
    BOTMUX_MULTI_TOPIC_ENABLED: isMultiTopicOrchestrationEnabled(env) ? 'true' : 'false',
    BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED: isDispatchTaskTreeCardEnabled(env) ? 'true' : 'false',
  };
}

/** Derive repo-picker scan options from the machine-wide `repoPickerMode`.
 *  'repos' hides linked worktrees from selection cards; anything else
 *  (default 'all') lists repos + their worktrees. Shared by every scan
 *  entry point (daemon spawn paths + `/repo`) so they stay consistent. */
export function repoPickerScanOptions(): ProjectScanOptions {
  return { includeWorktrees: readGlobalConfig().repoPickerMode !== 'repos' };
}

/** Merge a patch into the on-disk config, preserving unknown keys. Creates
 *  the file (and parent dir) on first write. Use `null` to explicitly delete
 *  a known key from the file. Exception: `oauthRedirectBase:null` is persisted
 *  as an explicit loopback choice, distinct from a never-configured absent key.
 *
 *  The read-modify-write is serialized across processes by the same
 *  `config.json.lock` as the other compound writers (#5991): a lock-free RMW
 *  let `botmux bind` and a Dashboard save (or two binds) overwrite each other's
 *  disjoint top-level keys. `withFileLockSync` is non-reentrant, so callers
 *  that already hold the lock (compound writers, the startup migration) must
 *  call {@link mergeGlobalConfigUnlocked} instead. */
export function mergeGlobalConfig(patch: Partial<Record<keyof GlobalConfig, GlobalConfig[keyof GlobalConfig] | null>>): void {
  // Patch-shaped validation is independent of the on-disk document and must
  // run before the lock/mkdir so a rejected write leaves no filesystem
  // effect. The unlocked body repeats it for callers already holding the lock.
  if (Object.hasOwn(patch, 'executionConcurrency')) normalizeExecutionConcurrencyConfig(patch.executionConcurrency);
  if (patch.bytedcliBroker != null) parseBytedcliBrokerConfig(patch.bytedcliBroker);
  withGlobalConfigFileLock(() => mergeGlobalConfigUnlocked(patch));
}

/**
 * Compute a multi-key patch from the LATEST normalized document while holding
 * config.json.lock, then persist it in the same critical section. Unlike a
 * readGlobalConfig() → mergeGlobalConfig() sequence, an intervening explicit
 * user choice cannot be overwritten using a stale snapshot.
 * The updater is synchronous and must not call another locked config writer.
 */
export function updateGlobalConfig(
  update: (current: GlobalConfig) => Partial<Record<keyof GlobalConfig, GlobalConfig[keyof GlobalConfig] | null>>,
): void {
  withGlobalConfigFileLock(() => {
    const current = normalizeGlobalConfig(readRawConfig(true));
    const patch = update(current);
    if (Object.keys(patch).length > 0) mergeGlobalConfigUnlocked(patch);
  });
}

/** Lock-held RMW body of {@link mergeGlobalConfig}. The caller MUST already
 *  hold the global config file lock (`withGlobalConfigFileLock` or
 *  `withFileLockSync(globalConfigPath(), …)`); re-entering the non-reentrant
 *  lock here would time out. */
function mergeGlobalConfigUnlocked(patch: Partial<Record<keyof GlobalConfig, GlobalConfig[keyof GlobalConfig] | null>>): void {
  assertDurableConfigMutationAllowed('global');
  if (Object.hasOwn(patch, 'executionConcurrency')) normalizeExecutionConcurrencyConfig(patch.executionConcurrency);
  if (patch.bytedcliBroker != null) parseBytedcliBrokerConfig(patch.bytedcliBroker);
  const path = globalConfigPath();
  const dir = dirname(path);
  const current = readRawConfig(true);
  // A normal settings write is manual by definition. bind passes the source
  // explicitly, so its auto-derived value remains distinguishable after reload.
  if (Object.hasOwn(patch, 'oauthRedirectBase') && !Object.hasOwn(patch, 'oauthRedirectBaseSource')) {
    delete current.oauthRedirectBaseSource;
  }
  if (Object.hasOwn(patch, 'sessionTmpRoot')) {
    const previousRoot = normalizeSessionTmpRoot(current.sessionTmpRoot);
    const nextRoot = normalizeSessionTmpRoot(patch.sessionTmpRoot);
    if (patch.sessionTmpRoot != null && !nextRoot) throw new Error('invalid_sessionTmpRoot');
    const history = new Set(Array.isArray(current.sessionTmpRootHistory)
      ? current.sessionTmpRootHistory.map(normalizeSessionTmpRoot).filter((entry): entry is string => !!entry)
      : []);
    for (const root of [previousRoot, nextRoot]) if (root) history.add(root);
    if (history.size > 0) current.sessionTmpRootHistory = [...history];
  }
  for (const [k, v] of Object.entries(patch)) {
    // Most nulls delete a key. oauthRedirectBase is deliberately tri-state:
    // persisted null means "explicit loopback", while absent means "never
    // configured" and therefore eligible for platform auto derivation.
    if (k === 'oauthRedirectBase' && v === null) current[k] = null;
    else if (v === null || v === undefined) delete current[k];
    else current[k] = v;
  }
  normalizeExecutionConcurrencyConfig(current.executionConcurrency);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  // Atomic write (tmp + rename): readers in other processes poll this file on
  // hot paths; a plain writeFileSync window could serve a torn/partial JSON,
  // which readRawConfig would silently treat as {} (settings flap to defaults
  // for one read). pid suffix keeps concurrent writers off each other's tmp.
  // mode 0600 — the file can carry voice credentials; an umask-default tmp
  // (0644) surviving the rename would widen access. Fixing the mode here also
  // tightens legacy 0644 files created by the pre-atomic writeFileSync path.
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(current, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
  // Same-process read-after-write must see the new value immediately
  // (e.g. dashboard PUT /api/settings responds with the resolved config).
  readCache = null;
  displayReadCache = null;
  sessionTempConfigCache = null;
  openApiBaseUrlsLiveCache = null;
  vcMeetingAgentLiveCache = null;
  terminalEffortLiveCache = null;
  taskRoutingLiveCache = null;
  processReadSnapshot?.publish?.(current);
}

/** The stored `sessionEnv` exactly as written (for hand-edit diagnostics). */
export function readRawGlobalSessionEnv(): unknown {
  return readRawConfig().sessionEnv;
}

/** Bot context is mandatory for an actual Doubao transport change. */
export interface GlobalSessionEnvWriteContext {
  /** The same file lock every bots.json writer already uses. */
  botsPath: string;
  /** Read the latest registry while holding botsPath's cross-process lock. */
  loadBots: () => readonly ZeroPromptCandidateEntry[];
  daemonBackendType: string;
}

/** Apply validated ops to the global session-env layer; an empty result
 *  removes the key so an untouched install keeps no trace of the feature. */
export function applyGlobalSessionEnvOps(
  ops: readonly EnvOp[],
  context?: GlobalSessionEnvWriteContext,
): { ok: true; layer: EnvLayer } | { ok: false; error: 'layer_too_large' | 'zero_prompt_unsupported' | 'bot_context_required' } {
  const touchesTransport = ops.some(op => op.key === 'DOUBAO_BOTMUX_TRANSPORT');
  const apply = (): { ok: true; layer: EnvLayer } | { ok: false; error: 'layer_too_large' | 'zero_prompt_unsupported' | 'bot_context_required' } => {
    const prev = globalEnvLayer(readRawConfig().sessionEnv);
    const next = applyEnvOps(prev, ops);
    if (!envLayerWithinBudget(prev, next)) return { ok: false, error: 'layer_too_large' };
    const transportChanged = touchesTransport && JSON.stringify(prev) !== JSON.stringify(next);
    if (transportChanged && !context) return { ok: false, error: 'bot_context_required' };
    if (transportChanged && context) {
      // This callback runs while holding the SAME bots.json lock as Bot writers.
      // Never validate the stale snapshot a Dashboard request happened to carry.
      const error = globalSessionEnvChangeError(prev, next, context.loadBots(), context.daemonBackendType);
      if (error) return { ok: false, error };
    }
    mergeGlobalConfigUnlocked({ sessionEnv: isEmptyEnvLayer(next) ? null : next });
    return { ok: true, layer: next };
  };
  if (touchesTransport && context) {
    mkdirSync(dirname(context.botsPath), { recursive: true });
    // Fixed nesting order: bots → global. Bot writers never take the global lock,
    // and unrelated global writers never take the bots lock, so this cannot cycle.
    return withFileLockSync(context.botsPath, () => withGlobalConfigFileLock(apply));
  }
  return withGlobalConfigFileLock(apply);
}

/** Merge only the dashboard sub-config, preserving unknown keys inside that
 *  object so a newer client can safely share the same config file. The
 *  read-latest → epoch bump → write section runs under the global config lock
 *  so concurrent edits to different dashboard subfields cannot lose keys (#5997). */
export function mergeDashboardConfig(patch: DashboardGlobalConfig): DashboardGlobalConfig {
  const result = updateGlobalConfigBlock('dashboard', (currentUnknown) => {
    const existing = isConfigBlock(currentUnknown) ? currentUnknown : {};
    const next = { ...existing, ...patch } as DashboardGlobalConfig;
    if (typeof patch.terminalEffortWriteback === 'boolean' && patch.terminalEffortWriteback !== (existing.terminalEffortWriteback === true)) {
      const epoch = Number.isSafeInteger(existing.terminalEffortWritebackEpoch) ? existing.terminalEffortWritebackEpoch as number : 0;
      next.terminalEffortWritebackEpoch = epoch + 1;
      next.terminalEffortWritebackEnabledAtMs = patch.terminalEffortWriteback ? Date.now() : 0;
    }
    return next;
  });
  return (result as DashboardGlobalConfig | undefined) ?? {};
}

/** Merge worker policy without deleting future keys written by a newer client. */
export function mergeWorkerConfig(patch: WorkerConfig): WorkerConfig {
  const result = updateGlobalConfigBlock('worker', (currentUnknown) => {
    const existing = isConfigBlock(currentUnknown) ? currentUnknown : {};
    return { ...existing, ...patch } as WorkerConfig;
  });
  return (result as WorkerConfig | undefined) ?? {};
}

/** Clear the worker keys this version owns without deleting future policy keys. */
export function clearWorkerConfig(): WorkerConfig {
  const result = updateGlobalConfigBlock('worker', (currentUnknown) => {
    if (!isConfigBlock(currentUnknown)) return null;
    const remaining = { ...currentUnknown };
    delete remaining.memoryAdmissionEnabled;
    delete remaining.minAvailableMemoryBytes;
    delete remaining.maxMemoryFullAvg10;
    delete remaining.sessionMemoryMaxBytes;
    return Object.keys(remaining).length > 0 ? remaining as WorkerConfig : null;
  });
  return (result as WorkerConfig | undefined) ?? {};
}

/** 写入个人替身的完整已知配置，同时保留配置块内的未来字段。严格校验在
 *  获取文件锁后、写入前完成；开启时必须显式选择唯一目标 Bot。 */
function writePersonalSubstituteConfigUnlocked(
  config: PersonalSubstituteGlobalConfig,
  migration: boolean,
  expectedMigrationBase?: { current: PersonalSubstituteGlobalConfig | undefined },
): PersonalSubstituteGlobalConfig {
  const normalized = normalizePersonalSubstituteConfig(config, { strict: true })!;
  const raw = readRawConfig(true);
  if (migration) {
    const current = normalizePersonalSubstituteConfig(raw.personalSubstitute);
    if (expectedMigrationBase
        && JSON.stringify(current ?? null) !== JSON.stringify(expectedMigrationBase.current ?? null)) {
      throw new Error('personalSubstitute_config_changed');
    }
    if (current?.enabled === true && current.targetBotAppId
        && current.targetBotAppId !== normalized.targetBotAppId) {
      throw new Error('personalSubstitute_target_conflict');
    }
  }
  const existing = raw.personalSubstitute && typeof raw.personalSubstitute === 'object' && !Array.isArray(raw.personalSubstitute)
    ? { ...raw.personalSubstitute as Record<string, unknown> }
    : {};
  for (const key of PERSONAL_SUBSTITUTE_CONFIG_KEYS) delete existing[key];
  mergeGlobalConfigUnlocked({ personalSubstitute: { ...existing, ...normalized } });
  return readGlobalConfig().personalSubstitute ?? { enabled: false };
}

export function writePersonalSubstituteConfig(config: PersonalSubstituteGlobalConfig): PersonalSubstituteGlobalConfig {
  return withGlobalConfigFileLock(() => writePersonalSubstituteConfigUnlocked(config, false));
}

/** Migration retry may continue the same target, never replace a different
 * active target observed only before the lock. Ordinary Settings writes use the
 * unrestricted function above because an explicit operator edit may switch it. */
export function writePersonalSubstituteMigrationConfig(
  config: PersonalSubstituteGlobalConfig,
  expectedBase?: { current: PersonalSubstituteGlobalConfig | undefined },
): PersonalSubstituteGlobalConfig {
  return withGlobalConfigFileLock(() => writePersonalSubstituteConfigUnlocked(config, true, expectedBase));
}

/** 写入 notifier 的完整已知配置，同时保留配置块内的未来字段。
 *  锁内读取最新块再合并，避免与其它子字段写入互相覆盖（#5997）。 */
export function writeCodexNotifierConfig(config: CodexNotifierGlobalConfig): CodexNotifierGlobalConfig {
  const result = updateGlobalConfigBlock('codexNotifier', (currentUnknown) => {
    const existing = isConfigBlock(currentUnknown) ? { ...currentUnknown } : {};
    delete existing.enabled;
    delete existing.targetBotAppId;
    delete existing.notifyWhen;
    return { ...existing, ...config } as CodexNotifierGlobalConfig;
  });
  return (result as CodexNotifierGlobalConfig | undefined) ?? {};
}

/** 写入机器过载告警的完整已知配置，同时保留配置块内的未来字段。 */
export function writeHostOverloadAlertConfig(config: HostOverloadAlertGlobalConfig): HostOverloadAlertGlobalConfig {
  return withGlobalConfigFileLock(() => writeHostOverloadAlertConfigUnlocked(config));
}

/** Lock-held body of {@link writeHostOverloadAlertConfig}. Callers that already
 *  hold the global config lock (the startup overload migration) use this to
 *  avoid re-entering the non-reentrant lock. */
export function writeHostOverloadAlertConfigUnlocked(config: HostOverloadAlertGlobalConfig): HostOverloadAlertGlobalConfig {
  const raw = readRawConfig();
  const existing = raw.hostOverloadAlert && typeof raw.hostOverloadAlert === 'object' && !Array.isArray(raw.hostOverloadAlert)
    ? { ...raw.hostOverloadAlert as Record<string, unknown> }
    : {};
  delete existing.enabled;
  delete existing.targetBotAppId;
  delete existing.enterLoadRatio;
  delete existing.enterMemUsedFrac;
  mergeGlobalConfigUnlocked({ hostOverloadAlert: { ...existing, ...config } as HostOverloadAlertGlobalConfig });
  return readGlobalConfig().hostOverloadAlert ?? {};
}

/** 写入 bugfixBot 的完整已知配置，同时保留配置块内的未来字段。
 *  未给出的诊断字段会被删除（回到只通知不诊断）。锁内读最新块再合成（#5997）。 */
export function writeBugfixBotConfig(config: BugfixBotGlobalConfig): BugfixBotGlobalConfig {
  const result = updateGlobalConfigBlock('bugfixBot', (currentUnknown) => {
    const existing = isConfigBlock(currentUnknown) ? { ...currentUnknown } : {};
    delete existing.enabled;
    delete existing.targetBotAppId;
    delete existing.diagnosisBotAppId;
    delete existing.diagnosisModel;
    delete existing.autoRemediation;
    const next: Record<string, unknown> = { ...existing };
    if (config.enabled !== undefined) next.enabled = config.enabled;
    if (config.targetBotAppId !== undefined) next.targetBotAppId = config.targetBotAppId;
    if (config.diagnosisBotAppId !== undefined) next.diagnosisBotAppId = config.diagnosisBotAppId;
    if (config.diagnosisModel !== undefined) next.diagnosisModel = config.diagnosisModel;
    if (config.autoRemediation !== undefined) next.autoRemediation = config.autoRemediation;
    return next as BugfixBotGlobalConfig;
  });
  return (result as BugfixBotGlobalConfig | undefined) ?? {};
}

/** Hand-edited grants the reader drops (bad shape or a repeated id). The
 *  Dashboard shows the count: saving its list writes back only valid grants. */
export function ignoredScheduleBotGrantCount(): number {
  const raw = readRawConfig().scheduleDelegation;
  const list = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>).botGrants
    : undefined;
  if (!Array.isArray(list)) return 0;
  return list.length - (readGlobalConfig().scheduleDelegation?.botGrants?.length ?? 0);
}

/** Dashboard write for the schedule-delegation entry (`createEnabled`,
 *  `selfManageEnabled`, `childOneShotEnabled`, `botGrants`). A value equal to
 *  its default (off / empty) removes the key
 *  instead of being stored, an emptied block is dropped, and every other
 *  scheduleDelegation key on disk is left exactly as it was. */
export function writeScheduleBotGrantConfig(patch: {
  createEnabled?: boolean;
  selfManageEnabled?: boolean;
  childOneShotEnabled?: boolean;
  botGrants?: ScheduleBotGrant[];
}): ScheduleDelegationGlobalConfig | undefined {
  return updateGlobalConfigBlock('scheduleDelegation', (currentUnknown) => {
    const next = isConfigBlock(currentUnknown) ? { ...currentUnknown } : {};
    for (const key of ['createEnabled', 'selfManageEnabled', 'childOneShotEnabled'] as const) {
      if (patch[key] === true) next[key] = true;
      else if (patch[key] === false) delete next[key];
    }
    if (patch.botGrants?.length) next.botGrants = patch.botGrants.map(canonicalScheduleBotGrant);
    else if (patch.botGrants) delete next.botGrants;
    return Object.keys(next).length > 0 ? next as ScheduleDelegationGlobalConfig : null;
  });
}

// The Dashboard may save this in another process while the daemon awaits a version probe.
// Read the authoritative document directly: in durable-coordination mode readGlobalConfig
// intentionally returns the process snapshot, whose watcher may not have applied the save yet.
// Async file I/O keeps shared-storage reads off the daemon's event loop. The bounded
// budget lets the hourly monitor release its in-flight guard and retry after a stall.
export async function readBuiltinCodexUpdateSource(
  readDocument: typeof readGlobalConfigDocument = readGlobalConfigDocument,
): Promise<MaintenanceConfig['builtinCodexUpdateSource']> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { config } = await Promise.race([
      readDocument(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('builtin_codex_update_source_read_timeout'));
        }, 5_000);
        timer.unref?.();
      }),
    ]);
    return config.maintenance?.builtinCodexUpdateSource;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Merge only the maintenance sub-config, preserving unknown sibling keys.
 *  Shallow-merges at the task level (autoUpdate / autoRestart): callers send
 *  the full task object, so a present key replaces it wholesale. The block
 *  read-merge-write is serialized under the global config lock (#5997). */
export function mergeMaintenanceConfig(patch: MaintenanceConfig): MaintenanceConfig {
  const result = updateGlobalConfigBlock('maintenance', (currentUnknown) => {
    const existing = isConfigBlock(currentUnknown) ? currentUnknown : {};
    return { ...existing, ...patch } as MaintenanceConfig;
  });
  return (result as MaintenanceConfig | undefined) ?? {};
}

/** Convenience: set the global UI locale (or clear it when `null`). */
export function setGlobalLocale(loc: Locale | null): void {
  mergeGlobalConfig({ lang: loc });
}

/** Machine-wide task routing (`botmux assign`) kill-switch. Off unless explicitly enabled. */
export function isTaskRoutingEnabled(): boolean {
  return readGlobalTaskRoutingConfigLive()?.enabled === true;
}

/** Read current global task routing configuration (undefined when not configured). */
export function readGlobalTaskRoutingConfig(): TaskRoutingGlobalConfig | undefined {
  return readGlobalTaskRoutingConfigLive();
}

type TaskRoutingConfigWriteResult =
  | { ok: true; value: TaskRoutingGlobalConfig | undefined }
  | { ok: false; reason: string };

export function withGlobalConfigFileLock<T>(fn: () => T): T {
  const path = globalConfigPath();
  const dir = dirname(path);
  // Skip the syscall when the directory already exists: an unconditional
  // recursive mkdir is recorded as a writer effect by fault-injection tests
  // that require a rejected merge to touch nothing, and it is redundant here.
  // recursive mkdir is idempotent if another process creates the dir first.
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return withFileLockSync(path, fn);
}

/**
 * Atomically run a read-latest → mutate → write of ONE top-level config block
 * inside the cross-process `config.json.lock` (#5997).
 *
 * Compound nested-block writers used to read the whole block before taking the
 * lock, compose the next block in memory and then replace the entire top-level
 * key through the locked `mergeGlobalConfig()`. The lock only serialized the
 * final top-level assignment, so two processes editing different subfields of
 * the same block could still overwrite each other's subkeys. This helper keeps
 * the composition based on the latest on-disk block and the atomic write in
 * the same critical section as #5996's `mergeGlobalConfigUnlocked`.
 *
 * `update` receives the raw on-disk value of `key` (an object when present,
 * otherwise `undefined`) and returns the COMPLETE next value for that key;
 * return `null`/`undefined` to delete the top-level key. The updater must
 * preserve unknown sibling keys itself (typically by spreading `current`).
 * Any throw inside `update` aborts the write.
 *
 * The lock is non-reentrant: `update` must not call `mergeGlobalConfig` or
 * `withGlobalConfigFileLock` again (it is already inside the lock; persistence
 * goes through `mergeGlobalConfigUnlocked` here). `FILE_LOCK_TIMEOUT` stays
 * fail-closed and is not retried inside this helper.
 */
export function updateGlobalConfigBlock<K extends keyof GlobalConfig>(
  key: K,
  update: (current: unknown) => GlobalConfig[K] | null | undefined,
  options: {
    /** Pass the NORMALIZED projection of the latest block to `update` instead
     *  of the raw JSON block. Callers whose previous read went through
     *  `readGlobalConfig()` (e.g. the settings applier) need this so an
     *  invalid hand-edited known field the normalizer drops is not carried
     *  into the next write. Raw mode (the default) is used by writers that
     *  deliberately preserve every unknown/future sibling key. */
    readNormalized?: boolean;
  } = {},
): GlobalConfig[K] | undefined {
  return withGlobalConfigFileLock(() => {
    // Raw (un-normalized) read so unknown/future sibling keys survive exactly
    // as the dedicated writers preserved them; mergeGlobalConfigUnlocked
    // re-reads the strict document under the same held lock.
    const raw = readRawConfig();
    let current: unknown = raw[key];
    if (options.readNormalized) {
      // Match the legacy readGlobalConfig() projection the settings applier
      // used. Normalizing the WHOLE document can nevertheless throw on an
      // unrelated invalid field whose validator has no try/catch (e.g. a
      // hand-edited bytedcliBroker). Do not let one foreign block block this
      // block's write: fall back to this key's raw value. The locked write's
      // own validation still guards the document (e.g. executionConcurrency).
      try {
        current = normalizeGlobalConfig(raw)[key];
      } catch {
        current = raw[key];
      }
    }
    const next = update(current);
    mergeGlobalConfigUnlocked({
      [key]: next ?? null,
    } as unknown as Partial<Record<keyof GlobalConfig, GlobalConfig[keyof GlobalConfig] | null>>);
    // Normal read-back is the normalized projection. If a FOREIGN block makes
    // whole-document normalization throw (e.g. invalid bytedcliBroker with no
    // lastValid fallback), don't turn a successful write into a thrown call:
    // return the block we just persisted.
    try {
      return readGlobalConfig()[key];
    } catch {
      return (next ?? undefined) as GlobalConfig[K] | undefined;
    }
  });
}

/** True for plain JSON objects (arrays excluded) as stored in config.json. */
function isConfigBlock(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type LarkOpenApiBaseUrlWritePatch = Partial<Record<OpenApiBaseUrlBrand, unknown>>;

/**
 * Strict, locked write of user-owned OpenAPI origins. Empty string/null clears
 * one brand. Unknown top-level config keys, the other brand, and future fields
 * inside larkOpenApiBaseUrls all survive the read-modify-write cycle.
 */
export function writeGlobalLarkOpenApiBaseUrls(patch: LarkOpenApiBaseUrlWritePatch): LarkOpenApiBaseUrls {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('invalid_larkOpenApiBaseUrls');
  const normalized = new Map<OpenApiBaseUrlBrand, string | null>();
  for (const brand of ['feishu', 'lark'] as const) {
    if (!Object.hasOwn(patch, brand)) continue;
    const value = patch[brand];
    if (value === null || value === '') normalized.set(brand, null);
    else {
      try { normalized.set(brand, normalizeOpenApiBaseUrl(value)); }
      catch { throw new Error(`invalid_larkOpenApiBaseUrls_${brand}`); }
    }
  }
  if (normalized.size === 0) throw new Error('invalid_larkOpenApiBaseUrls');
  withGlobalConfigFileLock(() => {
    const raw = readRawConfig();
    const existing = raw.larkOpenApiBaseUrls && typeof raw.larkOpenApiBaseUrls === 'object' && !Array.isArray(raw.larkOpenApiBaseUrls)
      ? { ...raw.larkOpenApiBaseUrls as Record<string, unknown> }
      : {};
    for (const [brand, value] of normalized) {
      if (value === null) delete existing[brand];
      else existing[brand] = value;
    }
    mergeGlobalConfigUnlocked({ larkOpenApiBaseUrls: Object.keys(existing).length > 0 ? existing as LarkOpenApiBaseUrls : null });
  });
  return readGlobalOpenApiBaseUrls();
}

function writeGlobalTaskRoutingConfigUnlocked(raw: unknown): TaskRoutingConfigWriteResult {
  const validated = validateGlobalTaskRoutingConfig(raw);
  if (!validated.ok) return validated;
  mergeGlobalConfigUnlocked({ taskRouting: validated.value });
  return { ok: true, value: readGlobalConfig().taskRouting };
}

/** Validate and persist global `taskRouting` configuration (null clears the block).
 *  Full writes and PATCHes share the same cross-process config.json lock. */
export function writeGlobalTaskRoutingConfig(raw: unknown): TaskRoutingConfigWriteResult {
  return withGlobalConfigFileLock(() => writeGlobalTaskRoutingConfigUnlocked(raw));
}

/** Apply only explicitly supplied fields to the latest on-disk taskRouting block.
 *  Reading a Dashboard snapshot before this call cannot overwrite a concurrent
 *  advanced edit: the sibling merge happens after acquiring the shared lock. */
export function patchGlobalTaskRoutingConfig(raw: unknown): TaskRoutingConfigWriteResult {
  if (raw === null) return writeGlobalTaskRoutingConfig(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length === 0) {
    return { ok: false, reason: 'taskRouting patch must be a non-empty object or null' };
  }
  return withGlobalConfigFileLock(() => {
    const latest = readGlobalTaskRoutingConfigFromRaw(readRawConfig().taskRouting) ?? {};
    return writeGlobalTaskRoutingConfigUnlocked({ ...latest, ...raw as Record<string, unknown> });
  });
}
