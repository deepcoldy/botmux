/**
 * Public types for `botmux ask` (v0.1.8).
 *
 * See `/tmp/botmux-ask.md` for the full design. This module is import-safe for
 * both the daemon side (broker, card builder, click handler) and the CLI side
 * (`botmux ask buttons` subcommand) — no runtime cross-imports.
 */

import type { GroupContextDeliveryBinding } from '../services/group-context-delivery-store.js';
import type { Locale } from '../i18n/types.js';

/** 原生异步问题不属于当前回复卡，正文结束时仍应保留回答入口。 */
export const NATIVE_STANDALONE_ASK_ORIGIN = 'native-user-input-standalone';
export const NATIVE_ASYNC_ASK_ORIGIN = 'native-user-input-async';
export const NATIVE_ASYNC_RESTORE_ASK_ORIGIN = 'native-user-input-async-restore';

/** 可与其它 pending ask 并存的原生问题；未引用文字必须先消歧，不能喂给最老卡。 */
export function isNativeAsyncAskOrigin(originKind: string | undefined): boolean {
  return originKind === NATIVE_ASYNC_ASK_ORIGIN || originKind === NATIVE_ASYNC_RESTORE_ASK_ORIGIN
    || originKind === NATIVE_STANDALONE_ASK_ORIGIN;
}

/** A single selectable option on an ask card. `key` is the stable identifier
 *  returned via stdout; `label` is the human-facing button text. When the user
 *  writes `--options "yes,no"`, `key === label`. With `--options "yes=继续"`,
 *  `key="yes"` and `label="继续"`.
 *
 *  `description` is the optional longer explanation the upstream CLI attaches
 *  to an option (Claude Code `AskUserQuestion.options[].description`,
 *  OpenCode `question.options[].description`). It is shown beneath the option
 *  label; older callers that omit it render exactly as before. */
export interface AskOption {
  key: string;
  label: string;
  description?: string;
}

/** Opt-in input schema for an atomic Card 2.0 form. */
export interface AskInputField {
  type: 'text' | 'number';
  /** Required by default; optional fields may be submitted blank. */
  required?: boolean;
  placeholder?: string;
  maxLength?: number;
  min?: number;
  max?: number;
}

// The full patch is persisted with the request and replayed on reconnect.
export const MAX_ASK_DIFF_BYTES = 128 * 1024;

/** 多问多选模型中一个问题的描述。`key` 是问题的稳定标识符（可选，默认用序号），
 *  `label` 是人类可读的标题（暂保留向后兼容），`prompt` 是问题正文，
 *  `options` 是该问题的选项列表，`multiSelect` 表示是否允许多选。 */
export interface AskQuestion {
  /** One unified diff for the whole explicit Ask, carried by its first question. */
  diff?: string;
  /** Opt-in Card 2.0 form input; legacy inputMode=text remains a chat reply. */
  input?: AskInputField;
  /** Disable free-form answers for constrained/native permission choices. */
  allowCustom?: boolean;
  /** Native text-only questions use the existing conversation text-reply path.
   * They have no options and cannot be settled by an empty button submit. */
  inputMode?: 'text';
  /** 问题正文文本，展示给用户。 */
  prompt: string;
  /** 该问题的选项列表，调用方保证 `options.length ≥ 2（input 或 inputMode=text 时为空）` 且 `key` 唯一。 */
  options: ReadonlyArray<AskOption>;
  /** true = 多选（可选多个 key）；false = 单选（恰好 1 个 key）。 */
  multiSelect: boolean;
  /** Optional draft selection. Presence (even []) requires a Submit button;
   * never an answer until an authorized user explicitly submits. */
  defaultSelectedKeys?: ReadonlyArray<string>;
}

/** How the asking CLI ended a hook permission confirmation on its own, without
 *  the card: its built-in confirmation timeout, a terminal choice, or the hook
 *  being terminated with nothing recorded. */
export const CLI_PERMISSION_OUTCOMES = [
  'cli_auto_denied',
  'terminal_allowed',
  'terminal_rejected',
  'allowed_elsewhere',
  'denied_elsewhere',
  'resolved_elsewhere',
  'cli_stopped_waiting',
] as const;
export type CliPermissionOutcome = typeof CLI_PERMISSION_OUTCOMES[number];

export function isCliPermissionOutcome(value: unknown): value is CliPermissionOutcome {
  return typeof value === 'string' && (CLI_PERMISSION_OUTCOMES as readonly string[]).includes(value);
}

/** Terminal result of an ask, returned to the CLI caller. Discriminated by
 *  `kind` so the CLI can map straight to stdout shape + exit code.
 *
 *  v0.1.8 变更：`answered` 变体的 `selected: string` 升级为
 *  `answers: ReadonlyArray<ReadonlyArray<string>>`，其中 `answers[i]`
 *  对应第 i 个问题（`questions[i]`）选中的 key 数组。
 *  向后兼容：单问单选场景用 `toLegacySelected` 取回旧的 `string`。
 *
 *  自定义回复（comment）：用户在话题里直接回一句文字当答案时，broker 用
 *  `submitCustomReply` settle，此时 `answers` 各问为空数组、`comment` 携带
 *  用户原文。CLI hook adapter 的 `formatAnswer` 据此把没有选中项的问题回落到
 *  这段自定义文字（替代语义，见 §自定义回复）。按钮路径的 comment 仍为 null。 */
export type AskResult =
  | {
      kind: 'answered';
      /** answers[i] = questions[i] 选中的 key 数组。 */
      answers: ReadonlyArray<ReadonlyArray<string>>;
      /** Form-only values, aligned with questions; choice/empty input slots are null. */
      inputs?: ReadonlyArray<string | null>;
      /** Per-question free text written with NO option ticked: it is that question's answer
       *  (its `answers[i]` is empty). Results stored by older versions use it the same way. */
      customAnswers?: ReadonlyArray<string | null>;
      /** Per-question note written next to ticked options: `answers[i]` holds the options and
       *  this text goes with them. Absent on results from older versions; a consumer that
       *  ignores it still gets the right options. */
      notes?: ReadonlyArray<string | null>;
      /** The asking bot's language, so a hook words what it writes around the answer (the note
       *  marker) like the bot does. Added by the daemon to the HTTP response only, never stored;
       *  absent from older daemons, where the hook keeps its process default. */
      locale?: Locale;
      by: string;
      /** 自定义回复原文（用户在话题里直接打字作答）；按钮选择时为 null。 */
      comment: string | null;
      timedOut: false;
    }
  | {
      kind: 'timedOut';
      selected: null;
      by: null;
      comment: null;
      timedOut: true;
      /** Set only when the caller preset `--timeout-default <key>` and the deadline
       *  passed with no answer: the broker applied that key on the caller's behalf.
       *  `kind` stays `timedOut` — nobody chose it, so it must never read as an answer. */
      defaultApplied?: true;
      /** With `defaultApplied`: `[[key]]`, the preset option, shaped like `answered.answers`. */
      answers?: ReadonlyArray<ReadonlyArray<string>>;
    }
  | {
      kind: 'invalidated';
      reason: string;
      /** card_delivery_failed: delivery never completed; do not describe this as
       *  a missing answer. claimant_gone / answer_undelivered: the hook never
       *  re-attached, so the asking CLI is no longer waiting (the latter: an
       *  answer had been given but could not reach it). cli_resolved: the asking
       *  CLI ended this permission confirmation itself; see `cliOutcome`.
       *  execution_ended (native gateway asks only): the exact turn execution that
       *  asked — turn, dispatch attempt and worker generation — is no longer
       *  live (the turn finished, its worker was replaced, or the daemon
       *  restarted), so the gateway can no longer show or deliver the ask.
       *  permission_origin_changed (hook permission asks only): the session,
       *  worker or turn that asked changed before the answer was returned, so
       *  the answer is not applied. */
      failureCode?: 'card_delivery_failed' | 'claimant_gone' | 'answer_undelivered' | 'cli_resolved' | 'execution_ended'
        | 'permission_origin_changed' | 'click_only_card_not_interactive' | 'user_cancelled';
      cliOutcome?: CliPermissionOutcome;
      selected: null;
      by: null;
      comment: null;
      timedOut: false;
    };

const ASK_FAILURE_CODES: ReadonlySet<string> = new Set([
  'card_delivery_failed', 'claimant_gone', 'answer_undelivered', 'cli_resolved', 'execution_ended',
  'permission_origin_changed', 'click_only_card_not_interactive', 'user_cancelled',
]);
function askNullableStringArray(value: unknown, questionCount?: number): boolean {
  return value === undefined || (Array.isArray(value) && value.every(item => item === null || typeof item === 'string')
    && (questionCount === undefined || value.length === questionCount));
}

/** Validate persisted/displayed terminal results before treating them as authoritative. */
export function isAskResult(value: unknown, questionCount?: number): value is AskResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  if (result.kind === 'answered') {
    return Array.isArray(result.answers)
      && result.answers.every(answers => Array.isArray(answers) && answers.every(key => typeof key === 'string'))
      && (questionCount === undefined || result.answers.length === questionCount)
      && askNullableStringArray(result.inputs, questionCount)
      && askNullableStringArray(result.customAnswers, questionCount)
      && askNullableStringArray(result.notes, questionCount)
      && typeof result.by === 'string' && (typeof result.comment === 'string' || result.comment === null)
      && result.timedOut === false
      && (result.locale === undefined || result.locale === 'zh' || result.locale === 'en');
  }
  if (result.kind === 'timedOut') {
    const defaultApplied = result.defaultApplied === undefined
      ? result.answers === undefined
      : result.defaultApplied === true && Array.isArray(result.answers) && result.answers.length === 1
        && Array.isArray(result.answers[0]) && result.answers[0].length === 1 && typeof result.answers[0][0] === 'string'
        && (questionCount === undefined || questionCount === 1);
    return result.selected === null && result.by === null && result.comment === null && result.timedOut === true && defaultApplied;
  }
  if (result.kind === 'invalidated') {
    return typeof result.reason === 'string'
      && result.selected === null && result.by === null && result.comment === null && result.timedOut === false
      && (result.failureCode === undefined || ASK_FAILURE_CODES.has(result.failureCode as string))
      && (result.cliOutcome === undefined || isCliPermissionOutcome(result.cliOutcome));
  }
  return false;
}

/** JSON envelope emitted by `botmux ask buttons --json`.
 *
 *  v0.1.8 新增 `answers: string[][] | null`（多问多选完整答案），
 *  保留 `selected: string | null` 做向后兼容（等价于 `toLegacySelected`）。
 *  `comment` 携带用户的自定义回复原文（话题直接打字作答），无则 null。 */
export interface AskJsonOutput {
  /** 向后兼容：单问单选时等于 `answers[0][0]`，否则为 null。 */
  selected: string | null;
  /** v0.1.8 新增：按问题分组的完整答案，answered 时非 null。 */
  answers: string[][] | null;
  inputs?: Array<string | null> | null;
  /** Text a question was answered with instead of an option (that question's `answers[i]` is empty). */
  customAnswers?: ReadonlyArray<string | null>;
  /** Note the user added next to the options ticked for that question (`answers[i]` non-empty). */
  notes?: ReadonlyArray<string | null>;
  by: string | null;
  /** 自定义回复原文；按钮选择 / 超时 / 失效时为 null。 */
  comment: string | null;
  timedOut: boolean;
  /** Present only for `--timeout-default`: true when nobody answered and the preset key was
   *  applied (then `timedOut` is also true and the exit code is 125). */
  defaultApplied?: boolean;
  /** Present when the user cancelled a dropdown form. No answer was submitted. */
  cancelled?: true;
}

/** Feishu card header colours accepted by `--template`. */
export const ASK_CARD_TEMPLATES = [
  'blue', 'wathet', 'turquoise', 'green', 'yellow', 'orange', 'red', 'carmine', 'violet', 'purple', 'indigo', 'grey',
] as const;
export type AskCardTemplate = typeof ASK_CARD_TEMPLATES[number];

export function isAskCardTemplate(value: unknown): value is AskCardTemplate {
  return typeof value === 'string' && (ASK_CARD_TEMPLATES as readonly string[]).includes(value);
}

/** `--title` cap, in code points. */
export const ASK_TITLE_MAX_CHARS = 60;
/** `--body-file` cap, in UTF-8 bytes. */
export const MAX_ASK_BODY_MARKDOWN_BYTES = 8 * 1024;

/** Caller-chosen look of an explicit Ask card (`--title`, `--template`, `--body-file`,
 *  `--layout row`) plus the timeout policy `--timeout-default`. Every field is optional;
 *  an Ask without any of them renders exactly as before. Explicit asks only. */
export interface AskCardShell {
  /** Replaces the pending header title; kept after settlement (only the colour changes). */
  title?: string;
  /** Pending header colour (settled cards still turn green / grey). */
  template?: AskCardTemplate;
  /** Caller Markdown shown above the question, `<at>` tags already removed. */
  bodyMarkdown?: string;
  /** `row` answers on click; `dropdown` renders choices and inputs in one cancellable form. */
  layout?: 'row' | 'dropdown';
  /** Option key applied when the deadline passes with no answer (result stays `timedOut`). */
  timeoutDefaultKey?: string;
}

export const ASK_CARD_SHELL_FIELDS = ['title', 'template', 'bodyMarkdown', 'layout', 'timeoutDefaultKey'] as const;

/** The shell fields that are set, and nothing else (keeps objects without a shell byte-identical). */
export function pickAskCardShell(source: AskCardShell): AskCardShell {
  const out: Record<string, unknown> = {};
  for (const key of ASK_CARD_SHELL_FIELDS) if (source[key] !== undefined) out[key] = source[key];
  return out as AskCardShell;
}

export function hasAskCardShell(source: AskCardShell): boolean {
  return ASK_CARD_SHELL_FIELDS.some(key => source[key] !== undefined);
}

/** The exact turn execution a native gateway dispatched and can see. */
export interface NativeGatewayAskTurnOrigin {
  turnId: string;
  workerGeneration: number;
  dispatchAttempt?: number;
}

/** Input accepted by broker.registerAsk. Caller (CLI subcommand → daemon IPC
 *  handler) is responsible for env validation and parameter parsing. Click
 *  authorization is the bot's canTalk gate, injected via `setCanTalkChecker`.
 *
 *  v0.1.8 变更：`options`/`prompt` 字段替换为 `questions: ReadonlyArray<AskQuestion>`。 */
export interface CreateAskInput extends AskCardShell {
  /** Host-only exact-intent presentation: literal text, no shortened card or attachment fallback. Never parsed from CLI JSON. */
  literalPrompt?: true;
  /** Daemon-bound for a native gateway core: the ask is shown to, and answered
   *  through, the gateway only while this exact execution is live. Never
   *  written to the ask store — neither the HTTP turn nor the worker
   *  generation survives a daemon restart; an explicit-ask receipt keeps it
   *  only to recognise itself as a native gateway receipt. Never accepted from
   *  CLI JSON. */
  nativeGatewayOrigin?: NativeGatewayAskTurnOrigin;
  /** Frozen by the daemon from the exact document turn, never CLI-supplied. */
  deliveryTarget?: AskDeliveryTarget;
  /** Daemon-bound presentation target; never accepted directly from CLI JSON. */
  replyCardTarget?: { turnId: string; dispatchAttempt?: number;
    /** Frozen by authenticated daemon admission; never accepted from CLI JSON. */
    groupContextAuthorOrigin?: GroupContextDeliveryBinding;
  };
  larkAppId: string;
  chatId: string;
  /** thread-scope ask → root message_id; chat-scope ask → null. */
  rootMessageId: string | null;
  /** chat-scope 下冻结的提问话题，供发卡与文字隔离；不属于调用身份，跨重启保留。 */
  cardRootMessageId?: string;
  /** Session that issued the ask — used for audit + future replay scoping. */
  sessionId: string;
  /** Per-invocation identity: the hook generates this once and reuses it across
   *  reconnect retries, so a re-POST after a daemon restart re-attaches to the
   *  same ask instead of creating a duplicate. Unlike a questions hash it
   *  distinguishes concurrent same-question asks. Optional for legacy/explicit
   *  callers that don't need restart-resume; the broker synthesizes one. */
  requestId?: string;
  /** What kind of caller issued this ask ('hook' = AskUserQuestion PreToolUse,
   *  'explicit' = `botmux ask buttons`, etc.). Namespaces the identity so an
   *  explicit ask can never re-claim a hook ask's card. Defaults to 'hook'. */
  originKind?: string;
  /** Daemon-derived from the authenticated session's hook adapter. False keeps
   *  ordinary CoCo/OpenCode allow/deny-shaped questions out of permission-only
   *  fail-closed paths. Never accepted from CLI JSON. */
  permissionRequest?: boolean;
  /** DAEMON-COMPUTED authoritative persistence gate (codex P1-4): does the
   *  authenticated issuing session's FROZEN backend survive a daemon restart
   *  (tmux/herdr/zellij/zmx = yes; pty = no)? The broker persists + resumes ONLY
   *  when this is true — it must NOT trust the client-supplied `originKind`
   *  string, since a PTY-session hook could POST `originKind:'hook'` and orphan a
   *  record that can never be re-claimed. Undefined → treated as false (fail
   *  closed: don't persist when the backend is unknown). */
  backendSurvivesRestart?: boolean;
  /** Daemon-only live-origin fence for a hook permission answer. Never accepted
   *  from IPC or persisted: a restored dormant permission card has no live
   *  execution to approve and must stay fail-closed. */
  permissionOriginIsCurrent?: () => boolean;
  /** 问题列表，调用方保证每问 `options.length ≥ 2（input 或 inputMode=text 时为空）` 且 key 唯一。 */
  questions: ReadonlyArray<AskQuestion>;
  /** Relative timeout in milliseconds. Zero means no deadline, only for a
   * daemon-managed explicit Ask with a stable requestId. */
  timeoutMs: number;
  /** 发起 ask 的会话类型。仅用于点击鉴权时把 chatType 喂给 canTalk（p2pOpen 腿）；
   *  缺省时该腿 fail-closed，鉴权退回原语义。 */
  chatType?: 'group' | 'p2p';
  /** Exact responder for system approvals. Explicit agent asks additionally
   * admit the host-verified task owner with existing management authority. */
  answererOpenId?: string;
  /** Optional sanitized display label for `answererOpenId` (e.g. from `--answerer-label`),
   *  used in unauthorized-click rejection toasts when set. */
  answererLabel?: string;
  /** Whether free-text thread replies may settle this ask. Defaults to true when omitted;
   *  when false, the card omits the reply-in-thread hint and text replies never settle it. */
  allowTextReply?: boolean;
  /** 显式 `botmux ask --mention <open_id>` 要 @ 的人。daemon 只在通讯录确认是本应用的
   *  真人后填入（at 到 bot 会让整卡 100290），卡片在第一问前注入真实 `<at>`。
   *  带点名的 ask 走独立卡：嵌进回复卡是 PATCH，不会触发通知。 */
  mentionedOpenId?: string;
}

/** Daemon-internal state for a pending ask. Not exported on the IPC boundary —
 *  the CLI side only sees `AskResult`.
 *
 *  v0.1.8 变更：`options`/`prompt` 替换为 `questions`。 */
export interface PendingAsk extends AskCardShell {
  literalPrompt?: true;
  nativeGatewayOrigin?: NativeGatewayAskTurnOrigin;
  deliveryTarget?: AskDeliveryTarget;
  replyCardTarget?: CreateAskInput['replyCardTarget'];
  result?: AskResult;
  askId: string;
  /** Broker origin, exposed only to daemon/card routing so host-owned choice
   * cards can decline arbitrary free-text replies instead of swallowing them. */
  originKind?: string;
  /** Daemon-derived permission identity; see CreateAskInput.permissionRequest. */
  permissionRequest?: boolean;
  /** Anti-replay nonce embedded in each button's action value. Click events
   *  whose nonce doesn't match → treated as stale (e.g. card from a previous
   *  daemon process before restart). */
  nonce: string;
  larkAppId: string;
  chatId: string;
  rootMessageId: string | null;
  cardRootMessageId?: string;
  sessionId: string;
  /** Stable invocation identity for display-history receipt lookup. Not a bearer
   *  secret or answer authority; older stored cards may omit it. */
  requestId?: string;
  /** 发起 ask 的会话类型（见 CreateAskInput.chatType）。 */
  chatType?: 'group' | 'p2p';
  /** Exact responder for system approvals; ordinary explicit asks also admit
   * the live task owner when the host verifies their management authority. */
  answererOpenId?: string;
  /** Optional sanitized display label for `answererOpenId` shown in unauthorized toasts. */
  answererLabel?: string;
  /** Whether free-text thread replies may settle this ask (defaults to true when omitted). */
  allowTextReply?: boolean;
  /** Runtime-only presentation of the host-verified task owner. Never accepted
   * from IPC or persisted as authority; the broker resolves it on every answer. */
  ownerAnswererOpenId?: string;
  /** 显式 ask 要 @ 的人类 open_id（见 CreateAskInput.mentionedOpenId）。 */
  mentionedOpenId?: string;
  /** 问题列表，替代旧的 `options` + `prompt`。 */
  questions: ReadonlyArray<AskQuestion>;
  /** 当前已勾选答案快照。仅 daemon/card 内部使用；CLI IPC 边界不暴露。 */
  selections?: ReadonlyArray<ReadonlyArray<string>>;
  /** Form drafts and optimistic version survive resumable Ask restarts. */
  customAnswers?: ReadonlyArray<string | null>;
  customRevision?: number;
  createdAt: number;
  /** Absolute epoch milliseconds; 0 means an explicit Ask has no deadline. */
  deadlineAt: number;
  /** Set after the card dispatch succeeds. Until then, the ask is "registered
   *  but not visible" — clicks can't physically arrive yet. */
  cardMessageId?: string;
  cardDeliveredAt?: number;
  /** Once true, subsequent click attempts return `already_settled`. */
  settled: boolean;
  /** Stable Feishu IM dedupe token for the card send (≤50 chars, derived from
   *  the ask's scoped key + askId — see dispatchUuidForAsk). The dispatcher
   *  passes it as the message `uuid` so a re-send of this ask (retry, or after a
   *  daemon restart) returns the ORIGINAL message_id instead of posting a
   *  duplicate card. */
  dispatchUuid?: string;
}

/** Keep the original session/chat identity separate from the IM recipient. */
export interface AskDeliveryTarget {
  kind: 'document-author';
  openId: string;
  turnId: string;
  fileToken: string;
  commentId: string;
}

/** Outcome of a click-resolution attempt. Card click handler maps these to
 *  user-visible toasts. */
export type AskClickOutcome =
  /** First valid click — caller's Promise resolves with `kind:'answered'`. */
  | 'accepted'
  /** Clicker can't canTalk to the bot in this chat — caller shows "你没有权限". */
  | 'unauthorized'
  /** No such askId, nonce mismatch, or unknown option — caller shows
   *  "此 ask 已失效（daemon 重启）". Covers the §8 stale-card case. */
  | 'stale'
  /** Ask already settled (race winner exists or timed out). */
  | 'already_settled'
  /** 多选累积：用户勾选/取消某项，尚未 submit——不触发 settle。 */
  | 'toggled'
  | 'draft_conflict'
  | 'invalid_custom'
  /** 空提交二次确认：鉴权 + nonce 校验都通过，但当前一个选项都没勾、且每个问题
   *  都允许空集（全多选），提交极可能是手滑——先不 settle，要求带 confirmEmpty 再点
   *  一次。仅当所有问题都可空时才可能返回；任一单选未选走 `stale`（空非有效答案）。 */
  | 'needs_empty_confirm'
  | 'invalid_form'
  /** A one-shot choice form broke a per-question rule (see `askChoiceProblem`): nothing
   *  changed, the card keeps the user's ticks and text, the handler says which question. */
  | 'invalid_choice';

/** 旧单选语义兼容：仅当"单问且恰好选 1 个"时返回该 key，否则 null。
 *  `botmux ask buttons` 子命令与其测试据此保持单选行为不变。 */
export function toLegacySelected(result: AskResult): string | null {
  if (result.kind !== 'answered') return null;
  if (result.answers.length === 1 && result.answers[0].length === 1) {
    return result.answers[0][0];
  }
  return null;
}

/** 用户以文字作答（`submitCustomReply`）而非点选按钮：各问 `answers` 为空数组、
 *  `comment` 携带原文。此时 `toLegacySelected` 返回 null，非 JSON 模式的 stdout
 *  与"多选/多问"的降级空值无法区分——调用方据此在 stderr 提示答案去向。 */
export function isCustomReply(result: AskResult): boolean {
  if (result.kind !== 'answered') return false;
  if (result.comment === null) return false;
  return result.answers.every((keys) => keys.length === 0);
}

/** Card dispatcher contract. The im/lark side registers a dispatcher via
 *  `setCardDispatcher`; the broker is otherwise IM-agnostic. */
export interface AskCardDispatcher {
  /** Multi-step dispatchers can recheck after each await before sending more messages, and abort retry sleeps via `signal`. */
  send(ask: PendingAsk, isLive?: () => boolean, signal?: AbortSignal): Promise<{ messageId: string }>;
  /** Called when an ask settles (answered / timedOut / invalidated). Card
   *  builder uses this to PATCH the card into a terminal state. Best-effort —
   *  the broker does not block on it. */
  onSettle?(
    ask: PendingAsk,
    result: AskResult,
  ): void | Promise<void>;
}

/**
 * Typed dispatch failure the card dispatcher throws from `send`, so the broker
 * can decide whether re-sending could help WITHOUT importing IM/HTTP types
 * (codex P1-3). The IM side owns classification (it alone sees the AxiosError /
 * Feishu code); the broker owns the bounded retry policy.
 *
 *   - `retryable: true`  → transient (5xx / 429 / network / no-response). The
 *     broker re-sends with the SAME dispatchUuid, so a send that actually landed
 *     server-side before the socket broke returns the original message_id (one
 *     logical card) instead of duplicating.
 *   - `retryable: false` → deterministic (4xx bad request / permission /
 *     withdrawn / malformed). Retrying can't help; the broker invalidates now.
 *
 * A plain (untyped) error thrown from `send` is treated as NOT retryable — fail
 * closed, since we can't prove a re-send is safe/idempotent.
 */
export class AskDispatchError extends Error {
  readonly retryable: boolean;
  /** Stable machine-readable reason (e.g. `click_only_card_not_interactive`),
   *  propagated to the terminal AskResult failureCode for callers that can act. */
  readonly code?: string;
  /** The dispatcher released this pending send because the broker settled the
   *  ask (its `onSettle` ran). Nothing is waiting on the card any more, so the
   *  broker does not record it as a delivery failure. */
  readonly releasedBySettle: boolean;
  /** True when the card POST itself hit the wire with a commit-unknown outcome
   *  (5xx / timeout / 2200 / 230049) before releasing or failing. Never set for
   *  pre-wire cancels, attachment uploads, or deterministic 4xx/429 rejections. */
  readonly mayHaveCommitted: boolean;
  constructor(
    message: string,
    retryable: boolean,
    options: { releasedBySettle?: boolean; code?: string; mayHaveCommitted?: boolean } = {},
  ) {
    super(message);
    this.name = 'AskDispatchError';
    this.retryable = retryable;
    this.code = options.code;
    this.releasedBySettle = options.releasedBySettle === true;
    this.mayHaveCommitted = options.mayHaveCommitted === true;
  }
}

/** Terminal result for a native gateway ask whose exact turn execution is no longer
 *  live. The broker settles with it, the daemon answers a waiter that
 *  reconnects after a restart with it, and an explicit-ask receipt of such an
 *  ask is closed with it. */
export function nativeGatewayExecutionEndedResult(): AskResult {
  return {
    kind: 'invalidated',
    reason: 'the turn that asked this question is no longer running (it finished, its worker was replaced, or the daemon restarted)',
    failureCode: 'execution_ended',
    selected: null,
    by: null,
    comment: null,
    timedOut: false,
  };
}

/**
 * Whether a daemon `/api/asks` HTTP status is worth the hook retrying (codex
 * P1-3, executable decision seam). PURE + exported so cli.ts's `postAsk` AND its
 * unit test call the SAME function — the retry contract is exercised by real
 * calls, not asserted against source text.
 *
 * Retryable = the daemon is up but transiently unready: 502/503/504 (e.g. the
 * startup readiness window returns 503 `startup_not_ready`). Everything else is
 * deterministic — a 4xx (bad body / capability denied / unsupported chat) fails
 * identically forever, so the hook should stop retrying and passthrough. The
 * no-daemon and network-failure legs are classified retryable separately at
 * their throw sites (there is no HTTP status there).
 */
export function isRetryableAskHttpStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

/**
 * Whether the daemon's `/api/asks` handler must answer a RETRYABLE 503
 * `startup_not_ready` instead of proceeding (codex P1-2/P1-4, executable
 * decision seam). PURE + exported so daemon.ts and its unit test share the SAME
 * predicate rather than asserting against source regex.
 *
 * True iff an unknown session hits the route while restore is still in flight —
 * regardless of how the caller authenticated. The earlier `trustedHost` escape
 * was WRONG (codex P1-2): a normal unsandbox hook IS the trusted-host path
 * (`postAsk` loads the host secret and calls the HMAC `fetchDaemonIpc` when
 * there's no relay), so exempting trusted callers let exactly the reconnecting
 * hook we must protect slip through during the descriptor-published-but-sessions-
 * not-yet-restored window — it would then register a NEW ask computed as
 * `backendSurvivesRestart:false` (session unknown) and be lost on the next
 * restart. Every `POST /api/asks` caller is a session-scoped ask registration
 * (the desktop/dashboard ANSWER path is a different route), so gating all
 * unknown sessions here is safe: once `sessionsRestored` flips true the gate
 * lifts and unknown sessions fall through to normal authorization.
 */
export function shouldReturnAskStartupNotReady(args: {
  hasSession: boolean;
  sessionsRestored: boolean;
}): boolean {
  return !args.hasSession && !args.sessionsRestored;
}
