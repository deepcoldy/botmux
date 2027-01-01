/**
 * 飞书业务错误码的单一来源：具名常量、带结构化 `code` 的错误类型、统一的
 * 错误码提取函数。
 *
 * 历史包袱：client.ts 的 `res.code !== 0` 分支只把业务码拼进 message 字符串
 * （`... (code: NNN)`），下游（api-gate / ask-card / card-image-fallback）不得不用
 * 正则从 message 尾部反解。{@link LarkApiError} 在保持 message 逐字不变的同时把
 * 码挂到 `.code` 上——仍按正则解析的老调用点（以及构造 plain Error 的测试）照常
 * 工作，新调用点可以直接读结构化字段。
 *
 * 本文件零 import（叶子模块），任何层都可以依赖，不会引入环。
 */

// ─── 具名业务码 ───────────────────────────────────────────────────────────────

/** 应用身份（tenant_access_token）缺少接口所需 scope：Access denied，常见于
 *  admin:app.info:readonly / contact:user.base:readonly / im:chat.* 未开通。 */
export const LARK_CODE_APP_SCOPE_MISSING = 99991672;
/** 应用未开启机器人能力（`/open-apis/bot/v3/info/` 返回 `app do not have bot`）。 */
export const LARK_CODE_BOT_NOT_ENABLED = 11205;
/** 平台或企业安全策略拒绝当前应用接入（`Access denied due to platform policy.`）。 */
export const LARK_CODE_PLATFORM_POLICY_DENIED = 21001;
/** 机器人能力未启用或未发布生效（`Bot ability is not activated.`）。 */
export const LARK_CODE_BOT_ABILITY_NOT_ACTIVATED = 230006;
/** 用户身份（user_access_token）缺少 scope（响应里带结构化 missing_scopes）。 */
export const LARK_CODE_USER_SCOPE_MISSING = 99991679;
/** 通用 OpenAPI 频控（新网关 = HTTP 429，老网关 = HTTP 400）。 */
export const LARK_CODE_FREQUENCY_LIMITED = 99991400;
/** 企业本月开放平台 API 调用额度已耗尽（"This month's API call quota has been exceeded."）。
 *  仅当飞书明确返回 99991403 时成立，不能从裸 HTTP 429 猜测。 */
export const LARK_CODE_MONTHLY_QUOTA_EXCEEDED = 99991403;
/** open_id 属于另一个飞书应用（app-scoped），换用同一应用重试永远修不好。 */
export const LARK_CODE_CROSS_APP_OPEN_ID = 99992361;
/** Contact API：参数非法 / 无此用户（确定性失败）。 */
export const LARK_CODE_CONTACT_INVALID_PARAM = 40001;
export const LARK_CODE_CONTACT_NO_SUCH_USER = 41012;
/** Contact API：目标用户在本应用通讯录可见范围之外。 */
export const LARK_CODE_CONTACT_NOT_VISIBLE = 41050;

/** 消息 API 内部错误；合并转发请求 user_card_content 时可触发。 */
export const LARK_CODE_MESSAGE_INTERNAL_ERROR = 2200;
/** Message send/reply request has an invalid parameter. */
export const LARK_CODE_MESSAGE_INVALID_PARAM = 230001;
/** 机器人不在这个群里（被移出，或从没进过）。 */
export const LARK_CODE_BOT_NOT_IN_CHAT = 230002;
/** 目标消息已撤回。 */
export const LARK_CODE_MESSAGE_WITHDRAWN = 230011;
/** 目标用户不在机器人可用范围内，或已离职/被停用（单聊确定性拒收）。 */
export const LARK_CODE_USER_OUT_OF_AVAILABILITY = 230013;
/** 当前群配置不允许发言（全员禁言 / 仅群主或指定成员可发言）。 */
export const LARK_CODE_CHAT_SEND_RESTRICTED = 230018;
/** 目标话题 / 线程不存在。 */
export const LARK_CODE_TOPIC_NOT_FOUND = 230019;
/** 目标消息已删除。 */
export const LARK_CODE_MESSAGE_DELETED = 230110;
/** 超出租户设置的消息撤回时限。 */
export const LARK_CODE_MESSAGE_RECALL_EXPIRED = 230009;
/** 消息超出可编辑时限（仍存在，只是不能再 PATCH）。 */
export const LARK_CODE_MESSAGE_UPDATE_EXPIRED = 230031;
/** 消息或群开启了转发限制，原样重试无法解除。 */
export const LARK_CODE_FORWARD_RESTRICTED = 230070;
/** 消息正在发送中——官方口径「请重试」。 */
export const LARK_CODE_MESSAGE_BEING_SENT = 230049;
/** 目标消息对当前操作者（机器人/用户）不可见（常见于机器人进群前发出的历史话题根消息）。 */
export const LARK_CODE_MESSAGE_INVISIBLE = 230050;
/** 消息 API 单会话频控。 */
export const LARK_CODE_CHAT_RATE_LIMITED = 230020;
/** 卡片内容被拒（含 ErrCode 200570 的无效图片 key 子类，见 card-image-fallback）。 */
export const LARK_CODE_CARD_CONTENT_REJECTED = 230099;
/** 飞书 IM 表情回应 `emoji_type` 不受支持或大小写不匹配（reaction type is invalid）。
 *  确定性参数错误：重试无意义，也不应计入熔断。 */
export const LARK_CODE_REACTION_TYPE_INVALID = 231001;
/** 消息内容超出长度上限（"The length of the message content reaches its limit."），
 *  同一份内容重试永远发不出去。 */
export const LARK_CODE_MESSAGE_CONTENT_TOO_LONG = 230025;
/** Alias for {@link LARK_CODE_MESSAGE_CONTENT_TOO_LONG}. */
export const LARK_CODE_MESSAGE_CONTENT_TOO_LARGE = LARK_CODE_MESSAGE_CONTENT_TOO_LONG;
/** 群已解散。 */
export const LARK_CODE_CHAT_DISBANDED = 232009;
/** 外部群暂不支持下载消息资源文件（飞书原文 "Lack of necessary permissions."，
 *  官方文档说明「暂不支持在外部群中进行本操作」）。重试或借用用户授权均无法解除。 */
export const LARK_CODE_RESOURCE_EXTERNAL_GROUP = 234009;
/** 保密消息或开启防泄密模式的群聊禁止下载消息资源文件
 *  （"Do not allow downloading of message resources in restricted mode."）。
 *  重试或借用用户授权均无法解除，且不得诱导绕过下载限制。 */
export const LARK_CODE_RESOURCE_DOWNLOAD_RESTRICTED = 234038;
/** ephemeral/v1/send 的目标是话题群 / thread 会话（临时卡片只支持普通 group）。 */
export const LARK_CODE_EPHEMERAL_NOT_GROUP = 18053;
/** ephemeral/v1/delete 的目标临时卡片已删除。 */
export const LARK_CODE_EPHEMERAL_DELETED = 18051;

// ─── Contact API 确定性失败分类 ──────────────────────────────────────────────

/** Contact API 单查端点「重试也不会变」的失败类别：
 *  cross_app=99992361 标识属于其他应用；not_visible=41050 目标不在本应用通讯录
 *  可见范围；invalid_id=41012 无此用户 / 40001 参数非法。其余非零码
 *  （如 40003 internal error、99991400 频控）与网络异常不在此列，必须保持可重试。
 *  该分类同时适用两种返回形状：HTTP 200 body 里的 `res.code`，以及 SDK（axios）
 *  非 2xx 抛出异常时 `err.response.data.code`——catch 分支需先用
 *  {@link structuredLarkCode} 取码再分类。 */
export type DefinitiveContactErrorCode = 'cross_app' | 'not_visible' | 'invalid_id';

/** Contact API 确定性失败码 → 类别；非确定性码 / undefined → undefined（可重试）。 */
export function classifyContactErrorCode(code: number | undefined): DefinitiveContactErrorCode | undefined {
  if (code === LARK_CODE_CROSS_APP_OPEN_ID) return 'cross_app';
  if (code === LARK_CODE_CONTACT_NOT_VISIBLE) return 'not_visible';
  if (code === LARK_CODE_CONTACT_NO_SUCH_USER || code === LARK_CODE_CONTACT_INVALID_PARAM) return 'invalid_id';
  return undefined;
}

// ─── 入站消息资源下载策略拒绝分类 ────────────────────────────────────────────

/** 飞书消息资源下载的确定性策略拒绝原因：
 *  - `external_group` (234009): 外部群不支持 API 下载消息资源
 *  - `restricted` (234038): 保密消息或群防泄密/限制模式禁止下载资源 */
export type LarkResourceRefusalReason = 'external_group' | 'restricted';

/** 仅映射明确、不可重试的飞书资源下载策略拒绝码；其余错误保持 undefined 以走原有路径。 */
export function classifyLarkResourceRefusalCode(code: number | undefined): LarkResourceRefusalReason | undefined {
  if (code === LARK_CODE_RESOURCE_EXTERNAL_GROUP) return 'external_group';
  if (code === LARK_CODE_RESOURCE_DOWNLOAD_RESTRICTED) return 'restricted';
  return undefined;
}

/** One inbound attachment refused by Feishu policy (`234009` external group or
 *  `234038` confidential/restricted mode). Deliberately omits original file
 *  names and keys so confidential metadata is never echoed into notices/logs
 *  or persisted session records. */
export interface ResourceDownloadRefusal {
  type: 'image' | 'file' | 'video';
  /** 1-based ordinal within its type across the message's resources, matching `[图片 N]` / `[文件 N]` / `[视频 N]`. */
  index: number;
  reason: LarkResourceRefusalReason;
  code: number;
}

/** Defensive sanitizer/cloner used across durable persistence, restore, and
 *  cross-principal boundaries so only verified `234009`/`234038` refusal facts
 *  (never filenames, keys, or raw response bodies) can survive. */
export function cloneSanitizedAttachmentRefusals(
  refusals: readonly ResourceDownloadRefusal[] | undefined,
): ResourceDownloadRefusal[] | undefined {
  if (!refusals?.length) return undefined;
  const sanitized: ResourceDownloadRefusal[] = [];
  for (const item of refusals) {
    if (!item || (item.type !== 'image' && item.type !== 'file' && item.type !== 'video')) continue;
    const reason = classifyLarkResourceRefusalCode(item.code);
    if (!reason || reason !== item.reason) continue;
    if (!Number.isSafeInteger(item.index) || item.index < 1) continue;
    sanitized.push({
      type: item.type,
      index: item.index,
      reason,
      code: item.code,
    });
  }
  return sanitized.length > 0 ? sanitized : undefined;
}

/**
 * Thrown when Feishu deterministically refuses a message resource download due
 * to external-group (`234009`) or confidential/restricted-mode (`234038`) policy.
 * Retrying, trying merge-forward child IDs, or borrowing a user OAuth token
 * cannot resolve these refusals; callers must explain the restriction without
 * prompting `/login`, asking for a resend, or encouraging bypassing limits.
 */
export class ResourceDownloadRefusedError extends Error {
  readonly reason: LarkResourceRefusalReason;
  readonly code: number;

  constructor(reason: LarkResourceRefusalReason, code: number, options?: { cause?: unknown }) {
    super(
      reason === 'external_group'
        ? `Feishu does not allow downloading message resources in external groups (code: ${code})`
        : `Feishu restricts downloading resources for this confidential message or group (code: ${code})`,
      options,
    );
    this.name = 'ResourceDownloadRefusedError';
    this.reason = reason;
    this.code = code;
  }
}

/**
 * The receiving app token was definitively denied access to a message
 * resource (HTTP 400/403, e.g. cross-app/card-image resources) and the caller
 * opted out of User Token fallback (non-human senders, passive history,
 * internal tasks). Callers may skip just this resource and keep processing
 * siblings; this is an upstream permission failure, NOT a local containment
 * or filesystem error, so strict attachment-root callers can continue.
 */
export class ResourceAppTokenPermissionError extends Error {
  readonly code: number | undefined;
  readonly status: number;

  constructor(status: number, code?: number, options?: { cause?: unknown }) {
    super(`App Token download denied for message resource (HTTP ${status}${code !== undefined ? `, code: ${code}` : ''})`, options);
    this.name = 'ResourceAppTokenPermissionError';
    this.status = status;
    this.code = code;
  }
}

// ─── 带结构化 code 的错误类型 ────────────────────────────────────────────────

/**
 * 飞书 HTTP 200 + `res.code !== 0` 时抛出的业务错误。
 *
 * - `message` 与历史上的 `new Error('Failed to …: <msg> (code: N)')` 逐字一致，
 *   仍按 `(code: N)` 尾部正则解析的调用点（api-gate / ask-card / card-image-fallback
 *   及测试里手搓的 plain Error）不受影响。
 * - `code` 是结构化业务码；`larkMsg` 是飞书返回的原始 msg（未拼前缀）。
 */
export class LarkApiError extends Error {
  readonly code: number | undefined;
  readonly larkMsg: string | undefined;

  constructor(message: string, code?: unknown, larkMsg?: unknown) {
    super(message);
    this.name = 'LarkApiError';
    this.code = typeof code === 'number' ? code : undefined;
    this.larkMsg = typeof larkMsg === 'string' ? larkMsg : undefined;
  }
}

/**
 * 由 `res.code !== 0` 的响应构造 {@link LarkApiError}，message 形如
 * `Failed to <action>: <msg> (code: <code>)`。
 *
 * `msgFallback` 仅在 `res.msg` 为 null/undefined 时替代它（urgent 用 `''`、
 * pins 用 `'unknown error'`）；不传则按模板字符串原样插值 `res.msg`（缺失时是
 * 字面量 "undefined"——历史行为，故意保留）。
 */
export function larkApiError(
  action: string,
  res: { code?: unknown; msg?: unknown } | null | undefined,
  msgFallback?: string,
): LarkApiError {
  const msg = msgFallback === undefined ? res?.msg : (res?.msg ?? msgFallback);
  return new LarkApiError(`Failed to ${action}: ${msg} (code: ${res?.code})`, res?.code, res?.msg);
}

function sanitizeReactionEmojiForNotice(emojiType: string): string {
  return emojiType.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 128) || '(empty)';
}

/**
 * Thrown when Feishu rejects an IM reaction `emoji_type` with code `231001`
 * ("reaction type is invalid"), such as an unsupported name or wrong casing
 * (`THUMBSDOWN` vs `ThumbsDown`, `FIRE` vs `Fire`, `HUNDRED` vs `Hundred`).
 * Deterministic failure: never retryable and never trips the circuit breaker.
 */
export class LarkInvalidReactionError extends LarkApiError {
  readonly emojiType: string;
  readonly httpStatus: number | undefined;

  constructor(
    emojiType: string,
    options?: { larkMsg?: string; httpStatus?: number },
  ) {
    const safeEmoji = sanitizeReactionEmojiForNotice(emojiType);
    super(
      `Feishu rejected reaction emoji_type "${safeEmoji}" (code: ${LARK_CODE_REACTION_TYPE_INVALID}): unsupported or wrong case. `
        + 'Feishu emoji_type names are case-sensitive (e.g. THUMBSUP, ThumbsDown, Fire, Hundred, GoGoGo, DONE).',
      LARK_CODE_REACTION_TYPE_INVALID,
      options?.larkMsg,
    );
    this.name = 'LarkInvalidReactionError';
    this.emojiType = safeEmoji;
    this.httpStatus = typeof options?.httpStatus === 'number' && Number.isFinite(options.httpStatus)
      ? options.httpStatus
      : undefined;
  }
}

// ─── 错误码提取 ──────────────────────────────────────────────────────────────

type ErrorLike = {
  response?: { data?: { code?: unknown } };
  code?: unknown;
  message?: unknown;
} | null | undefined;

/** 结构化业务码：axios `response.data.code`，缺省取顶层 `code`；非 number 一律
 *  视为没有（`'ENOENT'` 之类的字符串错误码不是飞书业务码）。 */
export function structuredLarkCode(err: unknown): number | undefined {
  const e = err as ErrorLike;
  const code = e?.response?.data?.code ?? e?.code;
  return typeof code === 'number' ? code : undefined;
}

/** 从文本里反解 `(code: NNN)`——200 + `res.code !== 0` 的历史抛错只把业务码写进了
 *  message 字符串。取首个匹配。 */
export function larkCodeFromMessage(message: unknown): number | undefined {
  if (typeof message !== 'string') return undefined;
  const m = /\(code:\s*(\d+)\)/.exec(message);
  return m ? Number(m[1]) : undefined;
}

/** message 里是否带有指定业务码的 `(code: N)` 标记（出现在任意位置即可）。 */
export function messageHasLarkCode(message: unknown, code: number): boolean {
  return typeof message === 'string' && new RegExp(`\\(code:\\s*${code}\\)`).test(message);
}

/**
 * 提取 Lark 业务码：结构化 code 优先（有限数），回落 message 尾部 `(code: NNN)`。
 * 覆盖 axios `response.data.code` / 顶层 `code` / {@link LarkApiError} / 历史 plain
 * Error 四种形态。
 */
export function extractLarkBusinessCode(err: unknown): number | undefined {
  const structured = structuredLarkCode(err);
  if (structured !== undefined && Number.isFinite(structured)) return structured;
  return larkCodeFromMessage((err as ErrorLike)?.message);
}

const CHAT_UNAVAILABLE_CODES: ReadonlySet<number> = new Set([
  LARK_CODE_BOT_NOT_IN_CHAT,
  LARK_CODE_CHAT_DISBANDED,
]);

/**
 * 机器人已不在群里、或群已解散：对这个群的发送、回复、读历史重试也不会变，
 * 且飞书未创建任何消息。返回命中的业务码，否则 undefined。
 */
export function larkChatUnavailableCode(err: unknown): number | undefined {
  const code = extractLarkBusinessCode(err);
  return code !== undefined && CHAT_UNAVAILABLE_CODES.has(code) ? code : undefined;
}

/** Whether an error carries explicit structured evidence of Feishu/Lark monthly
 *  OpenAPI call quota exhaustion (`99991403`). Checks only structured numeric
 *  codes (`response.data.code`, `LarkApiError.code`, or `larkCode`) so a bare
 *  HTTP 429 or arbitrary text mentioning `99991403` can never trigger it. */
export function isLarkMonthlyQuotaExceededError(err: unknown): boolean {
  const structured = structuredLarkCode(err);
  if (structured === LARK_CODE_MONTHLY_QUOTA_EXCEEDED) return true;
  if (err && typeof err === 'object') {
    const larkCode = (err as { larkCode?: unknown }).larkCode;
    if (larkCode === LARK_CODE_MONTHLY_QUOTA_EXCEEDED) return true;
  }
  return false;
}

/** Whether a Lark error specifically reports an invalid/unsupported reaction
 *  `emoji_type` (`231001`, "reaction type is invalid"). */
export function isInvalidReactionLarkError(err: unknown): boolean {
  return err instanceof LarkInvalidReactionError
    || extractLarkBusinessCode(err) === LARK_CODE_REACTION_TYPE_INVALID;
}

/** Whether a Feishu send/reply/patch error specifically reports an invalid user
 *  mention resource (`230099` + `ErrCode: 100290` / `invalid user resource`, or
 *  `99992361` cross-app `open_id`). */
export function isInvalidUserResourceLarkError(err: unknown): boolean {
  const code = extractLarkBusinessCode(err);
  if (code === LARK_CODE_CROSS_APP_OPEN_ID) return true;
  if (code !== LARK_CODE_CARD_CONTENT_REJECTED) return false;
  const record = err && typeof err === 'object' ? err as Record<string, unknown> : undefined;
  const response = record?.response && typeof record.response === 'object'
    ? record.response as Record<string, unknown>
    : undefined;
  const data = response?.data && typeof response.data === 'object'
    ? response.data as Record<string, unknown>
    : undefined;
  const detail = [data?.msg, record?.larkMsg, record?.message]
    .filter((item): item is string => typeof item === 'string')
    .join('\n');
  return /\bErrCode:\s*100290\b/i.test(detail) || /\binvalid user resource\b/i.test(detail);
}
