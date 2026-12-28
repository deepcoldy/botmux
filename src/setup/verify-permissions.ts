/**
 * 凭证 + 权限自检. 不阻塞 setup / daemon 启动, 任意失败都降级到"打印剩余步骤".
 *
 * 主路径只用:
 * - {@link validateCredentials} —— 取一次 `tenant_access_token`, 通过才认为
 *   AppID/Secret 有效. 没拿到才会让 setup 失败 (拒绝写 bots.json).
 *
 * 仅作为可选 helper, **未启用于 setup / start 主链路**:
 * - {@link checkRequiredScopes} —— 调 `application.v6.scope.list` 比对 botmux
 *   需要的 scope. grant_status 映射已在 Lark 国际版自建应用真机闭环验证
 *   (见该函数注释), 1 与 2 均视为已开通.
 * - {@link applyScopesUnverified} —— 调 `application.v6.scope.apply` 触发管理
 *   员审批. Lark 文档表明它只能提交"已声明但未授权"的 scope, 不能给 manifest
 *   加新 scope, 所以无法绕开"用户去开放平台勾"这步; 同样待 spike 后启用.
 *
 * 安全约束:
 * - Secret 永远不进 console / 日志 / 错误链
 * - 网络/接口错误一律返回结构化结果, 不抛
 */
import { type Brand, larkHosts } from '../im/lark/lark-runtime-hosts.js';
import type { LarkClientAssertionConfig } from '../im/lark/client-assertion.js';
import {
  classifyLarkRequestError,
  createLarkRequestExecutor,
  type LarkRequestTransportOptions,
} from '../im/lark/hosted/request-executor.js';
import {
  LARK_UNSUPPORTED_IMPORT_SCOPES,
  isUserOnlyScope,
  scopeImportFileNameForBrand,
} from '../utils/lark-scope-catalog.js';
import { DOC_COMMENT_OAUTH_SCOPES } from '../utils/user-token.js';

// Brand 的单一事实源在 im/lark/lark-hosts.ts；这里 re-export 保持既有导入路径可用。
export type { Brand };

export interface RequiredScope {
  /** 飞书 scope 名 (`im:message` 等) */
  name: string;
  /** 给用户看的中文说明 */
  desc: string;
  /**
   * `critical` = 不开通 botmux 核心功能无法工作 (收发消息).
   * 非 critical 的 scope 缺失只 WARN, 不阻断启动.
   */
  critical: boolean;
}

export type CriticalScopeReadbackResult =
  | { ok: true; granted: string[]; missingCritical: RequiredScope[] }
  | { ok: false; error: 'invalid_credentials' | 'need_self_manage' | 'network' | 'unknown'; message: string };

/**
 * botmux 运行所需的 scope. 这里**只用于检测/提示**, 不用于自动申请——飞书
 * `scope.apply` 只能提交"已声明但未授权"的, 没法给应用 manifest 加新声明.
 * scope 选择必须用户去开放平台勾.
 *
 * **每个 name 必须是 lark-scopes.json manifest 里真实存在的 scope**, 否则
 * `application/v6/applications/{id}` 返回的授权列表里永远找不到, 会把
 * 已正确授权的用户误报"缺权限"。`test/setup-verify-permissions.test.ts` 里
 * 的 manifest 一致性测试用 lark-scopes.json 兜底防止这类裸名再溜进来。
 */
export const BOTMUX_REQUIRED_SCOPES: RequiredScope[] = [
  { name: 'im:message', desc: '收发消息', critical: true },
  { name: 'im:message.group_at_msg:readonly', desc: '群消息接收', critical: true },
  // 没有这个 scope，listChatMessages（container_id_type=chat）只能拿到 @bot 的
  // 消息，拉不到群里的全量历史，botmux history / 群上下文回溯失效。标 critical 是
  // 为了让启动自检在它缺失时也会 DM 管理员——非 critical 的缺失只在同时缺别的
  // critical 项时才会被提示。
  { name: 'im:message.group_msg', desc: '群组历史消息读取（botmux history、群上下文）', critical: true },
  { name: 'im:resource', desc: '消息附件下载', critical: true },
  { name: 'im:chat:read', desc: '群信息读取', critical: true },
  // /group 多 bot 建群解析靠 chatMembers.isInChat 判断每个 bot 是否在群。该 API
  // 接受 im:chat / im:chat:readonly / im:chat.members:read / im:chat.group_info:readonly
  // 任一即可（OR），但实际可申请的只有 im:chat.members:read，故只校验它。缺它时
  // isInChat 抛 Access denied 被吞，bot 静默掉出 roster，/group fail-closed 建不了群。
  { name: 'im:chat.members:read', desc: '群成员读取（/group 建群解析、判断 bot 是否在群）', critical: true },
  // 拉群把人/机器人加进群（chatMembers.create）需要写权限；缺它时建群能成、加成员
  // 报 code 99991672 Access denied → 跨部署拉群「机器人进了但人没进」。拉群是核心刚需
  // 功能，标 critical：缺它时启动自检直接 DM 管理员，不再静默报「all scopes granted」。
  { name: 'im:chat.members:write_only', desc: '群成员写入（/group、跨部署拉群把人和机器人加进群）', critical: true },
  // 除用户基本信息外，/grant 自动登记 & /introduce 用它查通讯录区分真人/机器人
  // （isHumanOpenId）：缺这权限时真人无法被剔除，会混进机器人协作名单 <available_bots>
  // 误导模型。已是 critical，启动自检（checkRequiredScopes）缺失即 DM 管理员。
  { name: 'contact:user.base:readonly', desc: '用户基本信息（也用于 /grant、/introduce 判定真人/机器人；缺失会让真人混入机器人协作名单）', critical: true },
  // event-dispatcher.checkRequiredScopes 历史上一直对这一项 DM 管理员（"多 bot
  // 协作收不到事件"），等价于 critical 处理；保留 critical 标记是为了让启动
  // 时的统一巡检循环也覆盖它。
  { name: 'im:message.group_at_msg.include_bot:readonly', desc: '跨 bot @ 事件', critical: true },
  // 「话题群新话题自动开工」(autoStartOnNewTopic) 要覆盖到「其他机器人开的新话题」时，
  // 飞书只有开了这个 scope 才会把「其他用户和机器人发送的、未 @ 本 bot 的群消息」推到
  // WSClient（官方 im.message.receive_v1 文档：「接收群聊中所有用户和其他机器人发送的
  // 消息」= im:message.group_msg.include_bot:read；im:message.group_msg 只含用户、不含
  // 机器人）。它是 opt-in 特性专用，故标 non-critical：没开该功能的 bot 缺它不该被启动
  // 自检 DM 打扰；只有当同时缺别的 critical 项时才顺带在提示里列出。开了功能却缺它 →
  // bot 开的新话题收不到事件、自动开工静默不触发（预期降级，非崩溃）。
  { name: 'im:message.group_msg.include_bot:read', desc: '接收群聊中所有用户和其他机器人发送的消息（「其他机器人开的新话题也自动开工」需要）', critical: false },
  // Dashboard 建群/创建会话的原生飞书标签功能。标签 API 只接受用户身份，
  // 这里检测的是应用是否已经声明对应 user scope；真正使用时仍需用户做一次 OAuth。
  // 标 non-critical：不用标签的部署不应因它阻塞 daemon 启动；有缓存的开放平台
  // Web session 时，event-dispatcher 会在启动阶段静默补权限并发布新版本。
  { name: 'im:feed_group_v1:read', desc: '读取飞书会话标签（Dashboard 建群分类）', critical: false },
  { name: 'im:feed_group_v1:write', desc: '创建飞书会话标签并将新群加入标签', critical: false },
  { name: 'im:chat.tabs:read', desc: '读取飞书群标签页（/tabs、botmux tabs）', critical: false },
  { name: 'im:chat.tabs:write_only', desc: '管理飞书群标签页（/tabs、botmux tabs）', critical: false },
  // `botmux send --urgent[=app|sms|phone]`. Keep these non-critical: ordinary
  // messaging must continue when a tenant declines disruptive/quota-bearing
  // Buzz channels. New apps import them from the default manifest; existing
  // apps are silently topped up from the cached Open Platform session.
  { name: 'im:message.urgent', desc: '应用内加急消息', critical: false },
  { name: 'im:message.urgent:sms', desc: '短信加急消息（消耗租户额度）', critical: false },
  { name: 'im:message.urgent:phone', desc: '电话加急消息（消耗租户额度）', critical: false },
  { name: 'application:application:self_manage', desc: '应用自查 (免审批)', critical: false },
];

/**
 * 按邮箱 / 手机号换 open_id（`contact/v3/users/batch_get_id`）所需的 tenant 权限。
 *
 * **不在** {@link BOTMUX_REQUIRED_SCOPES} 里：只有 allowedUsers / blockedUsers 含邮箱或手机号
 * 条目的 bot 才依赖它（`ou_` 原样使用，`on_` 走单条用户查询，只需 `contact:user.base:readonly`）。
 * 无条件加进去会让只用 `ou_` / `on_` 的存量 bot 在重启时被启动自愈静默补权并发布新版本。
 * 含邮箱/手机号的 bot 缺它时，batch_get_id 返回 99991672，运行时白名单解析为空，
 * 所有消息都会被拒，所以对这类 bot 按 critical 处理，见 {@link requiredScopesForBotConfig}。
 */
export const CONTACT_USER_ID_LOOKUP_SCOPE: RequiredScope = {
  name: 'contact:user.id:readonly',
  desc: '通过邮箱/手机号获取用户 ID（allowedUsers 含此类条目且缺失时会解析为空、所有消息被拒；blockedUsers 含此类条目时对应否决不生效）',
  critical: true,
};

/**
 * 身份条目是否要靠 batch_get_id（邮箱 / 手机号）解析。与 `resolveAllowedUsersWithMap`
 * 的分流一致：`ou_` 原样保留、`on_` 单条查询，其余条目都按邮箱或手机号批量查询。
 */
export function identityEntryNeedsUserIdLookup(entry: string): boolean {
  if (typeof entry !== 'string') return false;
  const trimmed = entry.trim();
  return trimmed !== '' && !trimmed.startsWith('ou_') && !trimmed.startsWith('on_');
}

/**
 * 某个 bot 启动自检实际要核对的必需权限：默认清单，加上由该 bot 身份配置推导出的条件项。
 * allowedUsers / blockedUsers 只含 `ou_` / `on_` 时原样返回 {@link BOTMUX_REQUIRED_SCOPES}。
 */
export function requiredScopesForBotConfig(cfg: {
  allowedUsers?: readonly string[];
  blockedUsers?: readonly string[];
}): RequiredScope[] {
  const entries = [...(cfg.allowedUsers ?? []), ...(cfg.blockedUsers ?? [])];
  return entries.some(identityEntryNeedsUserIdLookup)
    ? [...BOTMUX_REQUIRED_SCOPES, CONTACT_USER_ID_LOOKUP_SCOPE]
    : BOTMUX_REQUIRED_SCOPES;
}

/** 文档评论入口（/watch-comment / /subscribe-lark-doc）专用的 app 权限。**不在** BOTMUX_REQUIRED_SCOPES
 *  里——它是 opt-in 特性，只对「已订阅过文档」的 bot 启动自检（见
 *  event-dispatcher.checkRequiredScopes 的文档就绪分支），不给没用该特性的 bot 添噪。
 *  名字单一事实源 = utils/user-token.DOC_COMMENT_OAUTH_SCOPES（同名 OAuth user scope），
 *  这里补中文说明；test 兜底两者一致 + 都在 lark-scopes.json manifest 内。 */
const DOC_SCOPE_DESC: Record<string, string> = {
  'docs:document.subscription': '订阅云文档事件（评论新增）',
  'docs:event:subscribe': '云文档事件订阅',
  'docs:document.comment:read': '读取文档评论',
  'docs:document.comment:create': '回复 / 新建文档评论',
  'wiki:wiki:readonly': '解析 wiki 节点（订阅 wiki 文档时）',
};
export const DOC_FEATURE_SCOPES: RequiredScope[] = DOC_COMMENT_OAUTH_SCOPES.map((name) => ({
  name,
  desc: DOC_SCOPE_DESC[name] ?? name,
  critical: false,
}));

/** `/watch-comment` only consumes the app-level comment notice event and uses
 * app identity to read/reply. It does not call the per-file subscribe API, so
 * the two subscription-specific user scopes intentionally stay out. */
const DOC_WATCH_SCOPE_NAMES = [
  'docs:document.comment:read',
  'docs:document.comment:create',
  'wiki:wiki:readonly',
] as const;
export const DOC_WATCH_SCOPES: RequiredScope[] = DOC_WATCH_SCOPE_NAMES.map((name) => ({
  name,
  desc: DOC_SCOPE_DESC[name] ?? name,
  critical: false,
}));

/** 文档评论入口需要订阅的事件——飞书无「列出已订阅事件」的 API，无法自检，仅在
 *  启动就绪检查里据此提醒管理员去开发者后台订阅。 */
export const DOC_COMMENT_EVENT = 'drive.notice.comment_add_v1';

/** VC meeting agent 所需的 app 权限。只有 bot 显式启用 vcMeetingAgent 时才检查。 */
export const VC_MEETING_FEATURE_SCOPES: RequiredScope[] = [
  { name: 'vc:meeting.bot.join:write', desc: '会议智能体入会 / 离会', critical: false },
  { name: 'vc:meeting.meetingevent:read', desc: '读取 / 订阅会中事件流', critical: false },
  { name: 'vc:meeting.message:write', desc: '发送会中文本消息 / 弹幕', critical: false },
];

/**
 * VC meeting realtime-voice scope. Whether the preflight requires it follows
 * {@link checkVcMeetingPreflightScopes}: Feishu checks it only on explicit
 * `realtimeVoice.enabled === true`; Lark treats unset as on (runtime default),
 * except when the parent `vcMeetingAgent.enabled` master switch is explicitly off.
 */
export const VC_MEETING_REALTIME_VOICE_SCOPES: RequiredScope[] = [
  { name: 'vc:meeting.bot.realtime:write', desc: '会议智能体实时语音发言', critical: false },
];

/**
 * Dashboard「配置权限」预检要核对的 VC 权限。`realtimeVoiceEnabled` 是 bots.json 里
 * `vcMeetingAgent.realtimeVoice.enabled` 的原值；`vcAgentEnabled` 是父级
 * `vcMeetingAgent.enabled` 的原值（undefined/true 表示未显式关闭）。
 *
 * 父级总开关显式 `false` 时整个会议智能体不运行（与 `bot-registry.ts` 的
 * `vcMeetingAgentConfigActive` 门控一致：启动体检与运行时都在该开关关闭时跳过 VC），
 * 实时语音 scope 不纳入核对；三项基础会议权限仍按「配置权限」的前置校验职责检查。
 *
 * 父开关未关时，飞书沿用原有判定：只有显式 `true` 才核对实时语音权限。Lark 国际版
 * 按运行时的默认（未显式 `false` 即开启）判定，并把开发者后台没有的项（与批量导入
 * 同一份 {@link LARK_UNSUPPORTED_IMPORT_SCOPES}）单独放进 `larkUnavailable`：按缺失
 * 报错只会让用户去开一个不存在的权限，跳过又会让默认开着语音的 bot 预检报「已就绪」。
 */
function vcMeetingPreflightScopes(
  brand: Brand,
  realtimeVoiceEnabled: boolean | undefined,
  vcAgentEnabled: boolean | undefined,
): { required: RequiredScope[]; larkUnavailable: RequiredScope[] } {
  // 父级 VC 总开关显式关闭：实时语音随整个能力一起停用，不能再按 realtimeVoice 默认值计入。
  const voiceOn = vcAgentEnabled === false
    ? false
    : brand === 'lark' ? realtimeVoiceEnabled !== false : realtimeVoiceEnabled === true;
  const all = voiceOn
    ? [...VC_MEETING_FEATURE_SCOPES, ...VC_MEETING_REALTIME_VOICE_SCOPES]
    : VC_MEETING_FEATURE_SCOPES;
  if (brand !== 'lark') return { required: all, larkUnavailable: [] };
  const absent = new Set(LARK_UNSUPPORTED_IMPORT_SCOPES.tenant);
  return {
    required: all.filter(s => !absent.has(s.name)),
    larkUnavailable: all.filter(s => absent.has(s.name)),
  };
}

/** 用已授予的 tenant 权限判定 Dashboard「配置权限」预检的结果。缺可开通的权限优先报缺失；
 *  只剩 Lark 后台没有的项时仍判失败，带 `larkUnavailable` 让调用方报平台限制而非缺权。
 *  `vcAgentEnabled` 传 `vcMeetingAgent.enabled` 原值；显式 `false`（VC 总开关关闭）时
 *  跳过实时语音 scope 核对，与运行时父开关门控保持一致。 */
export function checkVcMeetingPreflightScopes(
  brand: Brand,
  realtimeVoiceEnabled: boolean | undefined,
  granted: ReadonlySet<string>,
  vcAgentEnabled: boolean | undefined = undefined,
): { ok: true } | { ok: false; error: string; larkUnavailable?: true } {
  const { required, larkUnavailable } = vcMeetingPreflightScopes(brand, realtimeVoiceEnabled, vcAgentEnabled);
  const missing = required.filter(s => !granted.has(s.name));
  if (missing.length > 0) {
    return { ok: false, error: `缺少权限: ${missing.map(s => s.name).join(', ')}` };
  }
  const unavailable = larkUnavailable.filter(s => !granted.has(s.name));
  if (unavailable.length > 0) {
    return {
      ok: false,
      larkUnavailable: true,
      error: `Lark 国际版开发者后台没有 ${unavailable.map(s => `${s.name}（${s.desc}）`).join(', ')}，这项权限无法开通；`
        + '会议其他功能所需权限已就绪。不需要实时语音时，在本页取消勾选「实时语音」并点「保存预设」，再重新「配置权限」',
    };
  }
  return { ok: true };
}

/**
 * Dashboard「飞书原生命令面板」（应用级 Slash 命令注册）专用的**可选**权限。
 *
 * 刻意**不在** {@link BOTMUX_REQUIRED_SCOPES}、也**不在** lark-scopes.json 默认 manifest：
 * - 该能力在飞书侧仍处于灰度（需 FG 白名单 + 7.70+ PC 端），部分租户的权限目录里可能
 *   根本没有这两个 scope；放进 manifest 会让新建应用的导入多一个不可识别项。
 * - 放进 BOTMUX_REQUIRED_SCOPES 时，启动自检会把 non-critical 缺失项静默补进应用并
 *   **发布新版本**（event-dispatcher 的 optional top-up）——为一个用户可能永远不用、
 *   且可能不可用的 Dashboard 功能去改应用版本，违背「可选」。
 * 缺失时只有 Dashboard 的该面板降级为「不可用 + 开通深链」，不影响 daemon 启动与其它功能。
 */
export const APP_SLASH_COMMAND_READ_SCOPE = 'application:app_slash_command:read';
export const APP_SLASH_COMMAND_WRITE_SCOPE = 'application:app_slash_command:write';
export const APP_SLASH_COMMAND_FEATURE_SCOPES: RequiredScope[] = [
  { name: APP_SLASH_COMMAND_READ_SCOPE, desc: '读取应用 Slash 命令（Dashboard 原生命令面板，可选）', critical: false },
  { name: APP_SLASH_COMMAND_WRITE_SCOPE, desc: '注册 / 更新 / 删除应用 Slash 命令（Dashboard 原生命令面板，可选）', critical: false },
];

/** VC bot push 事件。开放平台当前没有公开 API 可列出已订阅事件，只能给管理员检查清单。 */
export const VC_MEETING_BOT_EVENTS = [
  'vc.bot.meeting_invited_v1',
  'vc.bot.meeting_activity_v1',
  'vc.bot.meeting_ended_v1',
  'vc.meeting.participant_meeting_joined_v1',
] as const;

export interface RemainingStep {
  title: string;
  /** 飞书开放平台深链, 用户点了直接到对应页 */
  url: string;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

function encodePathSegmentStrict(segment: string): string {
  let encoded: string;
  try {
    encoded = encodeURIComponent(segment);
  } catch {
    // 未配对 surrogate 等畸形 Unicode 会让 encodeURIComponent 抛 URIError；
    // 回退到固定安全段，保证深链仍在 /app/<segment>/... 内且不把异常抛给通知链路。
    return 'invalid-app-id';
  }
  // WHATWG URL 在 dot-segment 归一化时会先解码单层百分号编码：字面 '.' / '..'
  // 编成 %2E / %2E%2E 后，new URL().pathname 仍会把它们还原成 '.' / '..'，
  // 使 /app/%2E%2E/auth 逃逸成 /auth。这里对恰好是 . / .. 的段再编码一层
  // （%252E），解析后的 pathname 才会保留为普通段。
  if (encoded === '.' || encoded === '..') {
    return encoded.replace(/\./g, '%252E');
  }
  return encoded;
}

function isValidAppIdSegment(appId: string): boolean {
  if (typeof appId !== 'string' || appId.length === 0 || /\s/.test(appId)) return false;
  if (/^(?:\.|%2e){1,2}$/i.test(appId)) return false;
  if (/[\/\\?#\x00-\x1f\x7f]/.test(appId)) return false;
  if (/%2f|%5c/i.test(appId)) return false;
  return true;
}

function redactSecret(text: string, secret: string): string {
  if (!text || !secret) return text;
  let out = text;
  let encoded: string | undefined;
  try {
    encoded = encodeURIComponent(secret);
  } catch {
    // 畸形 secret（如未配对 surrogate）无法编码；原文替换仍可完成，不能让
    // 脱敏函数自己抛 URIError 而吞掉原始错误。
    encoded = undefined;
  }
  if (encoded && encoded !== secret) {
    // Percent-encoding 的 hex 大小写不敏感：逐个 escape 放宽到 [0-9A-Fa-f]，
    // 覆盖全大写、全小写及任意混合大小写形式（如 %2f 与 %2B 交错）。
    const pattern = encoded
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/%[0-9A-F]{2}/g, '%[0-9A-Fa-f]{2}');
    out = out.replace(new RegExp(pattern, 'g'), '[REDACTED]');
  }
  return out.split(secret).join('[REDACTED]');
}

function redactOptionalSecret(text: unknown, secret: string): string | undefined {
  if (typeof text !== 'string') return undefined;
  return redactSecret(text, secret);
}

function normalizeBudgetMs(raw: number | undefined, fallbackMs: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return fallbackMs;
  }
  return Math.min(Math.max(1, Math.floor(raw)), MAX_TIMEOUT_MS);
}

interface TimeoutAbortScope {
  signal: AbortSignal;
  isTimedOut: () => boolean;
  cleanup: () => void;
}

function createTimeoutAbortScope(budgetMs: number, signal?: AbortSignal): TimeoutAbortScope {
  const controller = new AbortController();
  let timedOut = false;
  let cleaned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => controller.abort();

  if (signal?.aborted) {
    controller.abort();
  } else {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, budgetMs);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
  };

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup,
  };
}

function isInvalidCredentialPayload(
  body: { code?: unknown; error?: unknown } | null | undefined,
  hasClientAssertion: boolean,
): boolean {
  if (!body || typeof body !== 'object') return false;
  if (body.code === 10003 || body.code === 10012 || body.code === 99991663) {
    return true;
  }
  return hasClientAssertion && (
    body.code === 401
    || body.code === 403
    || body.error === 'invalid_client'
    || body.error === 'unauthorized_client'
  );
}

function extractTenantApplicationScope(entry: unknown): string | undefined {
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (!entry || typeof entry !== 'object') return undefined;
  const record = entry as { scope?: unknown; token_types?: unknown };
  if (typeof record.scope !== 'string') return undefined;
  const scopeName = record.scope.trim();
  if (scopeName.length === 0) return undefined;
  if ('token_types' in record && record.token_types !== undefined) {
    if (!Array.isArray(record.token_types) || !record.token_types.includes('tenant')) {
      return undefined;
    }
  }
  return scopeName;
}

export function buildScopeDeepLink(appId: string, scopeName: string, brand: Brand = 'feishu'): string {
  return `${larkHosts(brand).console}/app/${encodePathSegmentStrict(appId)}/auth?q=${encodeURIComponent(scopeName)}&op_from=openapi&token_type=tenant`;
}

export function buildEventSubDeepLink(appId: string, brand: Brand = 'feishu'): string {
  return `${larkHosts(brand).console}/app/${encodePathSegmentStrict(appId)}/dev-config/event-sub`;
}

export function buildAppHomeDeepLink(appId: string, brand: Brand = 'feishu'): string {
  return `${larkHosts(brand).console}/app/${encodePathSegmentStrict(appId)}`;
}

// ─── Credential validation ─────────────────────────────────────────────────

export type CredentialValidation =
  | { ok: true; tenantAccessToken: string; tokenExpiresIn: number }
  | { ok: true; credentialKind: 'hosted' }
  | { ok: false; error: 'invalid_credentials' | 'network' | 'unknown'; message: string };

/**
 * 用 AppID/Secret 取一次 tenant_access_token, 验证凭证可用.
 *
 * Secret 不进 error.message: 错误信息只来自飞书返回的 msg 字段或 axios 错误类型.
 *
 * Codex review #3: 加 AbortController + 总超时. 网络半挂时 `botmux setup` /
 * `botmux start` 不能无限卡住; 超时归类为 network, 这样 setup 走"凭证校验失败
 * 不写盘" 路径, start 走"network 只 WARN 继续"路径.
 */
export async function validateCredentials(
  appId: string,
  appSecret: string,
  brand: Brand = 'feishu',
  opts: { budgetMs?: number; signal?: AbortSignal; openApiBaseUrl?: string; clientAssertion?: LarkClientAssertionConfig } & LarkRequestTransportOptions = {},
): Promise<CredentialValidation> {
  const budgetMs = normalizeBudgetMs(opts.budgetMs, 10_000);
  if (opts.signal?.aborted) {
    return { ok: false, error: 'network', message: '请求已取消' };
  }
  const hosted = opts.larkTransport?.mode === 'hosted';
  const executor = createLarkRequestExecutor({
    appId, appSecret, brand,
    openApiBaseUrl: opts.openApiBaseUrl,
    clientAssertion: opts.clientAssertion,
    larkTransport: opts.larkTransport,
    hostedTransport: opts.hostedTransport,
  });

  // 自家 AbortController 控制总超时; 同时把上层传进来的 signal 也接上.
  const abortScope = createTimeoutAbortScope(budgetMs, opts.signal);

  let body: any;
  let directToken: string | undefined;
  let tokenExpiresIn = 7200;
  try {
    if (hosted) {
      // Hosted setup proves reachability and Bot identity through the proxy. It
      // never submits appSecret and never returns even an opaque SDK token here.
      body = await executor.requestJson({
        path: '/open-apis/bot/v3/info/', signal: abortScope.signal, timeoutMs: budgetMs,
      });
      if (body?.code === 0) {
        return { ok: true, credentialKind: 'hosted' };
      }
    } else {
      const credential = await executor.readDirectCredential({ signal: abortScope.signal, timeoutMs: budgetMs });
      body = credential.body;
      directToken = credential.token;
      tokenExpiresIn = credential.tokenExpiresIn;
    }
  } catch (err: any) {
    const isAbort = err?.name === 'AbortError' || abortScope.signal.aborted;
    if (hosted) {
      const classified = classifyLarkRequestError(err);
      const invalid = classified.status === 401 || classified.status === 403;
      return {
        ok: false,
        error: invalid ? 'invalid_credentials' : 'network',
        message: redactSecret(
          classified.proxyError
            ? `hosted proxy error: ${classified.proxyError}`
            : isAbort
              ? (abortScope.isTimedOut() ? `请求超时 (> ${budgetMs}ms)` : '请求已取消')
              : `hosted request failed: ${err?.code ?? err?.message ?? 'unknown'}`,
          appSecret,
        ),
      };
    }
    // JSON 解析错 (非 abort) 归 unknown, 保留旧行为
    if (!isAbort && err instanceof SyntaxError) {
      return {
        ok: false,
        error: 'unknown',
        message: redactSecret(`HTTP ${(err as any)?.httpStatus ?? '?'} 响应非 JSON`, appSecret),
      };
    }
    return {
      ok: false,
      error: 'network',
      message: redactSecret(
        isAbort
          ? (abortScope.isTimedOut() ? `请求超时 (> ${budgetMs}ms)` : '请求已取消')
          : `网络错误: ${err?.code ?? err?.message ?? 'unknown'}`,
        appSecret,
      ),
    };
  } finally {
    abortScope.cleanup();
  }

  if (!hosted && typeof directToken === 'string') {
    return { ok: true, tenantAccessToken: directToken, tokenExpiresIn };
  }

  // 飞书常见错误码:
  // 10003 / 10012: app_id or app_secret invalid
  // 10014: 应用未发布
  // 99991663: app_secret invalid
  // OAuth client_assertion 鉴权失败: invalid_client / unauthorized_client / 401 / 403
  if (isInvalidCredentialPayload(body, Boolean(opts.clientAssertion))) {
    return {
      ok: false,
      error: 'invalid_credentials',
      message: redactSecret(
        `凭证无效 (code=${body?.code ?? '?'}): ${body?.msg ?? body?.error_description ?? body?.error ?? ''}`,
        appSecret,
      ),
    };
  }

  return {
    ok: false,
    error: 'unknown',
    message: redactSecret(`code=${body?.code ?? '?'} msg=${body?.msg ?? ''}`, appSecret),
  };
}

/**
 * Runtime-proven scope readback used by Dashboard VC validation and daemon
 * startup checks: tenant token followed by Get application info. Unlike the
 * legacy grant_status helper below, this endpoint returns the effective scope
 * names directly in data.app.scopes.
 */
export async function readCriticalScopesFromApplicationInfo(
  appId: string,
  appSecret: string,
  brand: Brand = 'feishu',
  opts: { budgetMs?: number; signal?: AbortSignal; openApiBaseUrl?: string; clientAssertion?: LarkClientAssertionConfig } & LarkRequestTransportOptions = {},
): Promise<CriticalScopeReadbackResult> {
  if (!isValidAppIdSegment(appId)) {
    return { ok: false, error: 'invalid_credentials', message: 'invalid appId' };
  }
  const budgetMs = normalizeBudgetMs(opts.budgetMs, 10_000);
  if (opts.signal?.aborted) {
    return { ok: false, error: 'network', message: 'scope readback aborted' };
  }
  const hosted = opts.larkTransport?.mode === 'hosted';
  const executor = createLarkRequestExecutor({
    appId, appSecret, brand,
    openApiBaseUrl: opts.openApiBaseUrl,
    clientAssertion: opts.clientAssertion,
    larkTransport: opts.larkTransport,
    hostedTransport: opts.hostedTransport,
  });
  const abortScope = createTimeoutAbortScope(budgetMs, opts.signal);
  try {
    if (!hosted) {
      const credential = await executor.readDirectCredential({ signal: abortScope.signal, timeoutMs: budgetMs });
      if (!credential.token) {
        const invalid = isInvalidCredentialPayload(credential.body, Boolean(opts.clientAssertion));
        const detail = credential.body?.msg ?? credential.body?.error_description ?? credential.body?.error ?? '';
        return {
          ok: false,
          error: invalid ? 'invalid_credentials' : 'unknown',
          message: redactSecret(
            `tenant_access_token failed: code=${credential.body?.code ?? '?'} msg=${detail}`,
            appSecret,
          ),
        };
      }
    }
    const infoData = await executor.requestJson<any>({
      path: `/open-apis/application/v6/applications/${encodeURIComponent(appId)}`,
      params: { lang: 'zh_cn' },
      signal: abortScope.signal,
      timeoutMs: budgetMs,
    });
    if (infoData?.code === 99991672) {
      return { ok: false, error: 'need_self_manage', message: 'missing application:application:self_manage' };
    }
    if (infoData?.code !== 0) {
      return {
        ok: false,
        error: 'unknown',
        message: redactSecret(
          `application info failed: code=${infoData?.code ?? '?'} msg=${infoData?.msg ?? ''}`,
          appSecret,
        ),
      };
    }
    const rawScopesCandidate = infoData?.data?.app?.scopes
      ?? infoData?.data?.application?.scopes
      ?? infoData?.data?.scopes;
    if (rawScopesCandidate !== undefined && rawScopesCandidate !== null && !Array.isArray(rawScopesCandidate)) {
      return {
        ok: false,
        error: 'unknown',
        message: 'malformed scopes payload',
      };
    }
    const scopesRaw: unknown[] = rawScopesCandidate ?? [];
    const grantedSet = new Set<string>();
    for (const entry of scopesRaw) {
      const scopeName = extractTenantApplicationScope(entry);
      if (scopeName !== undefined) grantedSet.add(scopeName);
    }
    const granted = [...grantedSet];
    return {
      ok: true,
      granted,
      missingCritical: BOTMUX_REQUIRED_SCOPES.filter(scope => scope.critical && !grantedSet.has(scope.name)),
    };
  } catch (err: any) {
    const isAbort = err?.name === 'AbortError' || abortScope.signal.aborted;
    if (hosted) {
      const classified = classifyLarkRequestError(err);
      const invalid = classified.status === 401 || classified.status === 403;
      return {
        ok: false,
        error: invalid ? 'invalid_credentials' : 'network',
        message: redactSecret(
          classified.proxyError
            ? `hosted proxy error: ${classified.proxyError}`
            : isAbort
              ? (abortScope.isTimedOut() ? `scope readback timeout (> ${budgetMs}ms)` : 'scope readback aborted')
              : `hosted scope readback failed: ${err?.code ?? err?.message ?? 'unknown'}`,
          appSecret,
        ),
      };
    }
    if (!isAbort && err instanceof SyntaxError) {
      return {
        ok: false,
        error: 'unknown',
        message: redactSecret(`HTTP ${(err as any)?.httpStatus ?? '?'} 响应非 JSON`, appSecret),
      };
    }
    return {
      ok: false,
      error: 'network',
      message: redactSecret(
        isAbort
          ? (abortScope.isTimedOut() ? 'scope readback timeout' : 'scope readback aborted')
          : `scope readback failed: ${err?.message ?? String(err)}`,
        appSecret,
      ),
    };
  } finally {
    abortScope.cleanup();
  }
}

// ─── Scope check (helper, not in main path) ──────────────────────────────

export type ScopeCheckResult =
  | {
      ok: true;
      granted: string[];
      missingCritical: RequiredScope[];
      missingOptional: RequiredScope[];
    }
  | {
      ok: false;
      /**
       * - `need_self_manage`: 调 scope.list 被拒, 应用缺 `application:application:self_manage`
       *   (鸡生蛋: 没这个 scope 就查不到 scope 列表)
       * - `network` / `unknown`: 其它失败
       */
      error: 'need_self_manage' | 'network' | 'unknown';
      message: string;
    };

/**
 * 列出应用的 scope grant 状态, 比对 BOTMUX_REQUIRED_SCOPES.
 *
 * **不在主路径使用** — 当前主路径只输出"剩余步骤 + 深链", 不做 grant_status 判定.
 * (daemon 启动的"缺少 N 项必需权限"自检走 event-dispatcher.checkRequiredScopes,
 * 数据源是 application/v6/applications 的**生效 scope 名列表**, 不消费 grant_status,
 * 因此不受本映射影响。)
 *
 * scope.list 返回 shape (SDK type):
 *   `{ data: { scopes: [{ scope_name, grant_status, scope_type }] } }`
 * grant_status 含义未在官方文档明确. 曾按社区约定只认 2 = 已生效; Lark 国际版
 * (larksuite.com) 自建应用真机 spike 推翻了"1 = 已申请未生效"的假设: **已开通的
 * scope 返回 grant_status = 1, 且功能实测可用** — 用 bot tenant token 直调
 * `im/v1/messages` (im:message.group_msg) code 0 且拿到群历史消息;
 * `im/v1/chats/{id}/members` (im:chat.members:read) 同样 code 0. 这两个 scope
 * 在 scope.list 里都是 status=1. 故 1 与 2 均视为 granted, 避免对已开通 scope
 * 持续误报 missing.
 *
 * 边界: 该实证来自 Lark 国际版自建应用; feishu.cn 域未单独验证. 两侧 scope.list
 * 是同一 API, 故按同一映射处理 (行为一致), 如后续发现 feishu.cn 语义不同再分域.
 */
export async function checkRequiredScopes(
  appId: string,
  appSecret: string,
  brand: Brand = 'feishu',
  openApiBaseUrl?: string,
  transport: LarkRequestTransportOptions & { budgetMs?: number; signal?: AbortSignal } = {},
): Promise<ScopeCheckResult> {
  const budgetMs = normalizeBudgetMs(transport.budgetMs, 10_000);
  if (transport.signal?.aborted) {
    return { ok: false, error: 'network', message: 'scope.list 调用已取消' };
  }
  const executor = createLarkRequestExecutor({
    appId,
    appSecret,
    brand,
    openApiBaseUrl,
    larkTransport: transport.larkTransport,
    hostedTransport: transport.hostedTransport,
  });

  const abortScope = createTimeoutAbortScope(budgetMs, transport.signal);
  let onScopeAbort: (() => void) | undefined;
  let resp: any;
  try {
    // Route through client.request() (GET empty-body guard) instead of the
    // generated application.scope.list, which sends `{}` as a GET body and
    // trips gateway 411s — same root cause as the IM read fixes. Inlined here
    // (rather than importing larkGet) to keep setup code decoupled from the
    // runtime IM client module. Resolves to { code, msg, data }, unchanged.
    const callPromise = executor.withClient(client => (client as any).request({
      method: 'GET',
      url: '/open-apis/application/v6/scopes',
      timeout: budgetMs,
      signal: abortScope.signal,
    }));
    void callPromise.catch(() => {});
    const abortPromise = new Promise<never>((_, reject) => {
      onScopeAbort = () => {
        const err = new Error(abortScope.isTimedOut() ? `timeout (> ${budgetMs}ms)` : 'aborted') as Error & { name: string };
        err.name = 'AbortError';
        reject(err);
      };
      if (abortScope.signal.aborted) {
        onScopeAbort();
      } else {
        abortScope.signal.addEventListener('abort', onScopeAbort, { once: true });
      }
    });
    resp = await Promise.race([callPromise, abortPromise]);
  } catch (err: any) {
    const isAbort = err?.name === 'AbortError' || abortScope.signal.aborted;
    if (isAbort) {
      return {
        ok: false,
        error: 'network',
        message: abortScope.isTimedOut()
          ? `scope.list 调用超时 (> ${budgetMs}ms)`
          : 'scope.list 调用已取消',
      };
    }
    return {
      ok: false,
      error: 'network',
      message: redactSecret(`scope.list 调用失败: ${err?.code ?? err?.message ?? 'unknown'}`, appSecret),
    };
  } finally {
    if (onScopeAbort) abortScope.signal.removeEventListener('abort', onScopeAbort);
    abortScope.cleanup();
  }

  // SDK 失败时不抛, 返回 { code, msg }
  if (resp?.code === 99991672) {
    return {
      ok: false,
      error: 'need_self_manage',
      message: '应用缺少 application:application:self_manage 权限, 无法自查 scope 列表',
    };
  }
  if (resp?.code !== 0) {
    return {
      ok: false,
      error: 'unknown',
      message: redactSecret(`code=${resp?.code ?? '?'} msg=${resp?.msg ?? ''}`, appSecret),
    };
  }

  const rawScopes = resp?.data?.scopes;
  if (rawScopes !== undefined && rawScopes !== null && !Array.isArray(rawScopes)) {
    return { ok: false, error: 'unknown', message: 'malformed scopes payload' };
  }
  const scopes: unknown[] = rawScopes ?? [];
  // grant_status 1 与 2 都算 granted —— Lark 国际版真机实证: 已开通 scope 返回 1
  // 且 API 直调可用 (见函数头注释). 只认 2 会把已开通的 scope 误报成 missing.
  const grantedSet = new Set<string>();
  for (const s of scopes) {
    if (!s || typeof s !== 'object') continue;
    const item = s as { scope_name?: unknown; grant_status?: unknown; scope_type?: unknown };
    if (item.grant_status !== 1 && item.grant_status !== 2) continue;
    if (typeof item.scope_name !== 'string') continue;
    const scopeName = item.scope_name.trim();
    if (scopeName.length === 0) continue;
    // 不能对所有条目套用同一条 tenant 规则：im:feed_group_v1:* 在 manifest 中
    // 只属于 user 桶（标签能力走用户 OAuth），其 user 授权必须被承认；其余
    // botmux 校验项按 bot/tenant 身份要求 tenant。scope_type 字段缺失的旧载荷
    // 形态保持放行，避免接口省略该字段时把已开通权限误报为缺失。
    if ('scope_type' in item && item.scope_type !== undefined) {
      const expectedScopeType = isUserOnlyScope(scopeName) ? 'user' : 'tenant';
      if (item.scope_type !== expectedScopeType) continue;
    }
    grantedSet.add(scopeName);
  }
  const grantedNames = [...grantedSet];

  const missingCritical = BOTMUX_REQUIRED_SCOPES.filter(s => s.critical && !grantedSet.has(s.name));
  const missingOptional = BOTMUX_REQUIRED_SCOPES.filter(s => !s.critical && !grantedSet.has(s.name));

  return { ok: true, granted: grantedNames, missingCritical, missingOptional };
}

/**
 * 触发管理员审批 (把"已声明但未授权"的 scope 提交).
 *
 * **不在主路径使用** — 见模块顶部注释. 文档表明它无法添加新 scope 到 manifest,
 * 所以即使调成功也不能绕过"用户去开放平台勾 scope". 留作 spike 验证状态闭环
 * 后的可选自动触发能力.
 *
 * 文档/SDK 显示无请求体. 错误码:
 * - 212001: 剩余权限为高敏, 无法申请
 * - 212002: 无可申请的 scope (manifest 全部已授权或为空)
 * - 212003: 申请次数超限 (同租户同版本 > 10 次)
 * - 212004: 重复申请
 */
export interface ApplyScopesResult {
  /**
   * - `submitted`: 申请已提交 (code=0). 是否被管理员审批通过需另查 `scope.list`.
   * - `nothing_to_apply`: 212002, manifest 没有"已声明但未授权"的 scope.
   * - `already_applied`: 212004, 重复申请.
   * - `over_limit`: 212003, 同租户同版本 > 10 次申请.
   * - `super_scope_only`: 212001, 剩余为高敏权限不可申请.
   * - `timeout`: 调用本身没在 budgetMs 内返回.
   * - `error`: 其它失败.
   */
  status:
    | 'submitted'
    | 'nothing_to_apply'
    | 'already_applied'
    | 'over_limit'
    | 'super_scope_only'
    | 'timeout'
    | 'error';
  code?: number;
  msg?: string;
}

export async function applyScopesUnverified(
  appId: string,
  appSecret: string,
  opts: { brand?: Brand; budgetMs?: number; signal?: AbortSignal; openApiBaseUrl?: string } & LarkRequestTransportOptions = {},
): Promise<ApplyScopesResult> {
  const brand = opts.brand ?? 'feishu';
  const budgetMs = normalizeBudgetMs(opts.budgetMs, 15_000);
  if (opts.signal?.aborted) {
    return { status: 'timeout', msg: 'aborted' };
  }
  const executor = createLarkRequestExecutor({
    appId, appSecret, brand,
    openApiBaseUrl: opts.openApiBaseUrl,
    larkTransport: opts.larkTransport,
    hostedTransport: opts.hostedTransport,
  });

  const abortScope = createTimeoutAbortScope(budgetMs, opts.signal);
  let onScopeAbort: (() => void) | undefined;
  const timeout = new Promise<ApplyScopesResult>((resolve) => {
    onScopeAbort = () => {
      resolve({
        status: 'timeout',
        msg: abortScope.isTimedOut() ? `> ${budgetMs}ms` : 'aborted',
      });
    };
    if (abortScope.signal.aborted) {
      onScopeAbort();
    } else {
      abortScope.signal.addEventListener('abort', onScopeAbort, { once: true });
    }
  });

  const call = (async (): Promise<ApplyScopesResult> => {
    try {
      const resp: any = await executor.withClient(client => client.application.scope.apply());
      const code = resp?.code;
      const msg = redactOptionalSecret(resp?.msg, appSecret);
      if (code === 0) return { status: 'submitted', code, msg };
      if (code === 212001) return { status: 'super_scope_only', code, msg };
      if (code === 212002) return { status: 'nothing_to_apply', code, msg };
      if (code === 212003) return { status: 'over_limit', code, msg };
      if (code === 212004) return { status: 'already_applied', code, msg };
      return { status: 'error', code, msg };
    } catch (err: any) {
      return {
        status: 'error',
        msg: redactSecret(String(err?.code ?? err?.message ?? 'unknown'), appSecret),
      };
    }
  })();

  try {
    return await Promise.race([call, timeout]);
  } finally {
    if (onScopeAbort) abortScope.signal.removeEventListener('abort', onScopeAbort);
    abortScope.cleanup();
  }
}

// ─── Remaining-steps printer ──────────────────────────────────────────────

/**
 * setup 后 "还要手动点的步骤" 结构化数据. 跟 cli.ts 的 printRemainingSteps + README
 * "5 分钟快速接入" 一致: 主线就两步 (权限申请 + 重定向 URL); PersonalAgent
 * 应用默认订阅事件 + bot 能力, 不在主线提示, 收不到消息时见 README 的 fallback
 * 自查清单.
 *
 * 重定向 URL 曾被写成 "按需, 可跳过" —— 那是误导. 群聊模式 (p2pMode=group)、
 * 会话群标签 (feed-group) 和 /login 都要走 OAuth 拿用户 token, 白名单里没有回调
 * 地址时 authorize 直接报 20029, 用户连飞书授权页都打不开. 只有纯话题模式且从不
 * 用 /login 才真的用不上它.
 */
export function buildRemainingSteps(appId: string, brand: Brand = 'feishu'): RemainingStep[] {
  return [
    {
      title:
        `申请权限 (一次性导入完整 JSON 提交审批) — 进入「权限管理」→「批量导入/导出权限」, 粘贴 ~/.botmux/${scopeImportFileNameForBrand(brand)}`,
      url: `${buildAppHomeDeepLink(appId, brand)}/auth`,
    },
    {
      title:
        `添加重定向 URL ${remainingStepRedirectUrls().join(' 和 ')} `
        + '(群聊模式 p2pMode=group / 会话群标签 feed-group / /login 必需, 用于跨用户调 API; 缺了会报 20029)',
      url: `${buildAppHomeDeepLink(appId, brand)}/safe`,
    },
  ];
}

/**
 * 提示里要让用户填的重定向 URL 实际列表。
 *
 * 写死 `http://127.0.0.1:9768/callback` 会误导：配了 `oauthRedirectBase` / 接了中心
 * 平台 / 自建反代的机器，真正发起授权用的是 `<base>/oauth/callback`，只填 loopback
 * 那条照样 20029。
 *
 * ⚠️ 这里必须用**动态 import**，不能在文件头静态 import：
 * `open-platform-automation.ts` 反过来 import 本模块的 `VC_MEETING_BOT_EVENTS`，
 * 而且是在它自己的**模块顶层 const 初始化**里用。静态互引会让「先加载
 * verify-permissions」的入口在对方模块体执行时撞上 TDZ（`Cannot access
 * 'VC_MEETING_BOT_EVENTS' before initialization`）而整个进程起不来。
 *
 * `buildRemainingSteps` 是同步函数（onboarding 落终态时直接调），所以用同步可用的
 * 已加载模块缓存：`automateOpenPlatformSetup` 这条链路一定先加载过对方模块，缓存
 * 就有值；缓存没命中（例如 dashboard 在没跑过自动化的上下文里落 remainingSteps）
 * 就回落到 loopback 单条 —— 保守但绝不炸。
 */
function sanitizeRedirectUrls(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    if (/[\r\n\x00-\x1f\x7f]/.test(item)) continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      valid.push(trimmed);
    }
  }
  return valid;
}

function remainingStepRedirectUrls(): string[] {
  try {
    const urls = sanitizeRedirectUrls(loadedCollectBotmuxRedirectUrls?.());
    if (urls.length > 0) return urls;
  } catch { /* 配置读不动：回落到最核心的那一条 */ }
  return [DEFAULT_BOTMUX_REDIRECT_URL];
}

const DEFAULT_BOTMUX_REDIRECT_URL = 'http://127.0.0.1:9768/callback';

/** 由 {@link registerBotmuxRedirectUrlCollector} 注入，见上方注释解释为何不能静态 import。 */
let loadedCollectBotmuxRedirectUrls: (() => string[]) | undefined;

/**
 * 让 `open-platform-automation.ts` 在自己加载完成后把 `collectBotmuxRedirectUrls`
 * 注册进来。单向依赖（automation → verify-permissions）保持不变，不引入新的环。
 */
export function registerBotmuxRedirectUrlCollector(collect: () => string[]): void {
  loadedCollectBotmuxRedirectUrls = collect;
}
