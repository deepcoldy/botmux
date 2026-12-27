/**
 * Pure helpers for the daemon's `POST /api/asks` IPC route.
 *
 * Kept separate from daemon.ts so the body-validator is unit-testable without
 * spinning up an HTTP server, registering bots, or mounting a full session map.
 */

import type { ServerResponse } from 'node:http';
import { registerAsk, resolveHookAskFromCli } from './ask-broker.js';
import { supportsDropdownAskForm } from './ask-form.js';
import { parseOption, parseAskQuestions } from './ask-questions.js';
export { parseAskQuestions } from './ask-questions.js';
import { AskArgsError, parseAskBodyMarkdown, sanitizeAskAnswererLabel, sanitizeAskTitle } from './ask-args.js';
import type { CreateAskInput, AskResult, AskOption, AskQuestion, AskCardShell, CliPermissionOutcome } from './ask-types.js';
import { ASK_TITLE_MAX_CHARS, MAX_ASK_DIFF_BYTES, isAskCardTemplate, isCliPermissionOutcome, shouldReturnAskStartupNotReady, NATIVE_STANDALONE_ASK_ORIGIN } from './ask-types.js';
import type { Locale } from '../i18n/types.js';
import { authorizeSessionScopedIpc } from './daemon-ipc-session-auth.js';
import type { VcMeetingLiveManagedOrigin } from '../services/vc-meeting-send-policy.js';
import { isCodexAsyncAskOrigin, parseCodexAsyncUserInput, type CodexAsyncUserInput } from '../services/codex-async-user-input.js';

export interface AskApiBody extends AskCardShell {
  sessionId: string;
  chatId: string;
  larkAppId: string;
  rootMessageId: string | null;
  /** v0.1.8：替换旧的 options/prompt，支持多问多选。 */
  questions: AskQuestion[];
  /** Already in milliseconds. CLI side converts from `--timeout` seconds. */
  timeoutMs: number;
  /** Per-invocation identity (hook generates once, reuses across reconnect
   *  retries) so a re-POST after a daemon restart re-attaches to the same ask.
   *  Optional — legacy callers omit it and the broker synthesizes one. */
  requestId?: string;
  /** Caller kind ('hook' | 'explicit' | …) namespacing the identity so an
   *  explicit `botmux ask` can't re-claim a hook ask's card. Optional. */
  originKind?: string;
  /** Daemon-internal adapter classification; parseAskBody deliberately rejects
   *  this key from IPC rather than trusting a caller-supplied safety label. */
  permissionRequest?: boolean;
  /** 显式 `botmux ask --mention <open_id>` 请求 @ 的人。只是请求：daemon 核实是本应用
   *  通讯录里的真人后才画进卡片（见 verifiedAskMention）。 */
  mentionedOpenId?: string;
  acknowledge?: boolean;
  asyncUserInput?: CodexAsyncUserInput;
  /** Narrows ordinary respondents; the host-verified task owner retains access.
   * Never grants talk/approval authority. */
  answererOpenId?: string;
  /** Optional sanitized display label for `answererOpenId`, shown in unauthorized-click toasts. */
  answererLabel?: string;
  /** When false, disables settling the ask via free-text thread replies and hides the reply hint. */
  allowTextReply?: boolean;
  asyncFailure?: 'limit' | 'invalid_questions';
  /** Return after durable registration and card delivery instead of
   *  waiting for the answer. Explicit invocations only. */
  noWait?: boolean;
  /** Explicit `botmux ask --into <om_xxx>`: target topic root message_id inside
   *  the current group chat. Daemon verifies same-chat ownership before delivery. */
  intoRootMessageId?: string;
}

export type AskApiBodyError =
  | 'bad_body'
  | 'unsupported_fields'
  | 'bad_sessionId'
  | 'bad_chatId'
  | 'bad_larkAppId'
  | 'bad_rootMessageId'
  | 'bad_diff'
  | 'bad_prompt'
  | 'bad_timeoutMs'
  | 'bad_options'
  | 'bad_option_shape'
  | 'bad_option_key'
  | 'bad_option_label'
  | 'bad_option_description'
  | 'duplicate_option_key'
  | 'bad_questions'
  | 'bad_question_shape'
  | 'bad_input'
  | 'bad_answererOpenId'
  | 'bad_answererLabel'
  | 'bad_allowTextReply'
  | 'bad_inputMode'
  | 'bad_allowCustom'
  | 'bad_multiSelect'
  | 'bad_defaultSelectedKeys'
  | 'bad_requestId'
  | 'bad_originKind'
  | 'bad_mentionedOpenId'
  | 'bad_acknowledge'
  | 'bad_noWait'
  | 'bad_asyncUserInput'
  | 'bad_title'
  | 'bad_template'
  | 'bad_bodyMarkdown'
  | 'bad_layout'
  | 'bad_timeoutDefaultKey'
  | 'bad_intoRootMessageId';

/** Validate the request body. Returns either the parsed body or an error code
 *  ready to be sent back as `{ ok: false, error }` with HTTP 400.
 *
 *  v0.1.8：
 *  - 优先识别 `questions[]` 新格式（多问多选）。
 *  - 兼容旧的 `options[]` + `prompt` 格式，归一化为单问单选的 questions[]。
 *  - 两者都没有则返回 `bad_options`。 */
export function parseAskBody(raw: unknown): AskApiBody | { error: AskApiBodyError } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'bad_body' };
  const r = raw as Record<string, unknown>;

  if (typeof r.sessionId !== 'string' || !r.sessionId.trim()) return { error: 'bad_sessionId' };
  if (typeof r.chatId !== 'string' || !r.chatId.trim()) return { error: 'bad_chatId' };
  if (typeof r.larkAppId !== 'string' || !r.larkAppId.trim()) return { error: 'bad_larkAppId' };
  if (r.rootMessageId !== null && typeof r.rootMessageId !== 'string') {
    return { error: 'bad_rootMessageId' };
  }
  if (
    typeof r.timeoutMs !== 'number' ||
    !Number.isFinite(r.timeoutMs) ||
    (r.timeoutMs < 1000 && !(r.timeoutMs === 0 && r.originKind === 'explicit'
      && typeof r.requestId === 'string' && r.requestId.trim()))
  ) {
    return { error: 'bad_timeoutMs' };
  }
  // Optional invocation identity. When present, must be a sane short string
  // (used verbatim as a persistence filename segment after sanitization).
  let requestId: string | undefined;
  if (r.requestId !== undefined) {
    if (typeof r.requestId !== 'string' || !r.requestId.trim() || r.requestId.length > 128) {
      return { error: 'bad_requestId' };
    }
    requestId = r.requestId;
  }
  let originKind: string | undefined;
  if (r.originKind !== undefined) {
    if (typeof r.originKind !== 'string' || !r.originKind.trim() || r.originKind.length > 32) {
      return { error: 'bad_originKind' };
    }
    // The `host_*` namespace ('host_explicit', 'host_cross_principal_*') is
    // daemon-internal: those claimants are constructed in-process and the
    // broker grants the label GC / handoff / persistence exemptions. An HTTP
    // client must never mint one by typing it — it would collect the privileges
    // without any daemon-owned record. Reject at the boundary.
    if (r.originKind.startsWith('host_')) {
      return { error: 'bad_originKind' };
    }
    originKind = r.originKind;
  }
  let mentionedOpenId: string | undefined;
  if (r.mentionedOpenId !== undefined) {
    // 卡片 `<at id=…>` 只接受 open_id（`ou_` 前缀）。union_id/user_id 等其它
    // ID 形态进了卡片会整条被飞书拒掉，这里 fail loud。
    if (
      originKind !== 'explicit'
      || typeof r.mentionedOpenId !== 'string'
      || !/^ou_[A-Za-z0-9_-]{1,128}$/.test(r.mentionedOpenId)
    ) {
      return { error: 'bad_mentionedOpenId' };
    }
    mentionedOpenId = r.mentionedOpenId;
  }

  if (r.acknowledge !== undefined && typeof r.acknowledge !== 'boolean') return { error: 'bad_acknowledge' };

  if (r.noWait !== undefined && (typeof r.noWait !== 'boolean' || (r.noWait && originKind !== 'explicit')
    || (r.noWait && r.acknowledge === true))) return { error: 'bad_noWait' };

  let intoRootMessageId: string | undefined;
  if (r.intoRootMessageId !== undefined) {
    if (
      originKind !== 'explicit'
      || typeof r.intoRootMessageId !== 'string'
      || !/^om_[A-Za-z0-9_-]{1,128}$/.test(r.intoRootMessageId)
    ) {
      return { error: 'bad_intoRootMessageId' };
    }
    intoRootMessageId = r.intoRootMessageId;
  }

  if (r.asyncFailure !== undefined && (!isCodexAsyncAskOrigin(originKind)
    || (r.asyncFailure !== 'limit' && r.asyncFailure !== 'invalid_questions'))) return { error: 'bad_asyncUserInput' };
  let questions: AskQuestion[];
  const asyncUserInput = r.asyncUserInput === undefined ? undefined : parseCodexAsyncUserInput(r.asyncUserInput);
  if ((r.asyncUserInput !== undefined && !asyncUserInput)
    || isCodexAsyncAskOrigin(originKind) !== (asyncUserInput !== undefined)
    || (asyncUserInput && requestId !== asyncUserInput.itemId)) return { error: 'bad_asyncUserInput' };

  if (Array.isArray(r.questions)) {
    // 新格式：questions[] 多问多选
    if (r.questions.length === 0) return { error: 'bad_questions' };
    const parsed = parseAskQuestions(r.questions, { allowSingleOption: !!asyncUserInput || originKind === NATIVE_STANDALONE_ASK_ORIGIN, clampDescription: originKind === 'hook' });
    if (typeof parsed === 'string') return { error: parsed };
    questions = parsed;
  } else if (Array.isArray(r.options) && typeof r.prompt === 'string' && r.prompt.trim()) {
    // 旧格式兼容：options[] + prompt → 归一化为单问单选
    if (r.options.length < 2) return { error: 'bad_options' };
    const opts: AskOption[] = [];
    const seen = new Set<string>();
    for (const o of r.options) {
      const parsed = parseOption(o, { clampDescription: originKind === 'hook' });
      if (typeof parsed === 'string') return { error: parsed };
      if (seen.has(parsed.key)) return { error: 'duplicate_option_key' };
      seen.add(parsed.key);
      opts.push(parsed);
    }
    questions = [{ prompt: r.prompt, multiSelect: false, options: opts }];
  } else {
    // 旧格式：仅有 prompt 校验（无 options 或 options 不合法）
    if (typeof r.prompt !== 'string' || !r.prompt.trim()) return { error: 'bad_prompt' };
    if (!Array.isArray(r.options) || r.options.length < 2) return { error: 'bad_options' };
    // 走到这里说明 options 是数组但长度不足，上面已处理，此处不可达
    return { error: 'bad_options' };
  }

  if (r.answererOpenId !== undefined && (originKind !== 'explicit' || typeof r.answererOpenId !== 'string'
    || !/^ou_[A-Za-z0-9_-]{1,128}$/.test(r.answererOpenId))) return { error: 'bad_answererOpenId' };
  let answererLabel: string | undefined;
  if (r.answererLabel !== undefined) {
    const sanitized = typeof r.answererLabel === 'string' ? sanitizeAskAnswererLabel(r.answererLabel) : undefined;
    if (originKind !== 'explicit' || r.answererOpenId === undefined || !sanitized) {
      return { error: 'bad_answererLabel' };
    }
    answererLabel = sanitized;
  }
  if (
    r.allowTextReply !== undefined
    && (
      typeof r.allowTextReply !== 'boolean'
      || (r.allowTextReply === false && (originKind !== 'explicit' || questions.some(q => q.inputMode === 'text')))
    )
  ) {
    return { error: 'bad_allowTextReply' };
  }
  // Native hooks keep their existing text-reply contract; only explicit CLI form asks opt in.
  if (questions.some(q => q.input) && originKind !== 'explicit') return { error: 'bad_input' };
  if (r.diff !== undefined) {
    if (originKind !== 'explicit' || typeof r.diff !== 'string' || !r.diff.trim()
      || Buffer.byteLength(r.diff, 'utf8') > MAX_ASK_DIFF_BYTES) return { error: 'bad_diff' };
    // Keep the snapshot on the question so the broker, recovery receipts and
    // settled redraws see exactly the bytes confirmed by the user.
    questions[0]!.diff = r.diff;
  }
  const shell = parseAskCardShell(r, originKind, questions);
  if ('error' in shell) return shell;
  const parsed: AskApiBody = {
    ...shell,
    ...(r.answererOpenId !== undefined ? { answererOpenId: r.answererOpenId as string } : {}),
    ...(answererLabel !== undefined ? { answererLabel } : {}),
    ...(r.allowTextReply !== undefined ? { allowTextReply: r.allowTextReply as boolean } : {}),
    sessionId: r.sessionId,
    chatId: r.chatId,
    larkAppId: r.larkAppId,
    rootMessageId: r.rootMessageId as string | null,
    questions,
    timeoutMs: r.timeoutMs,
    ...(requestId !== undefined ? { requestId } : {}),
    ...(originKind !== undefined ? { originKind } : {}),
    ...(mentionedOpenId !== undefined ? { mentionedOpenId } : {}),
    ...(r.acknowledge !== undefined ? { acknowledge: r.acknowledge as boolean } : {}),
    ...(r.noWait !== undefined ? { noWait: r.noWait as boolean } : {}),
    ...(intoRootMessageId !== undefined ? { intoRootMessageId } : {}),
    ...(asyncUserInput ? { asyncUserInput } : {}),
    ...(r.asyncFailure ? { asyncFailure: r.asyncFailure as 'limit' | 'invalid_questions' } : {}),
  };
  // Reject semantics this receiver did not parse instead of silently creating
  // a different kind of Ask. Identity claims remain on the raw body for the
  // route's authorization checks; options/prompt are normalized above.
  const routeFields = new Set(['prompt', 'options', 'diff', 'originCapability', 'originTurnId', 'originDispatchAttempt']);
  if (Object.keys(r).some(key => r[key] !== undefined && !Object.hasOwn(parsed, key) && !routeFields.has(key))) {
    return { error: 'unsupported_fields' };
  }
  return parsed;
}

/** Validate the explicit card shell fields (`--title`, `--template`, `--body-file`,
 *  `--layout row`, `--timeout-default`). Each one is explicit-only: a hook or permission
 *  card keeps the stock look and never picks an answer on timeout. Values are re-sanitized
 *  here with the CLI's own helpers so an HTTP client cannot bypass them. */
function parseAskCardShell(
  r: Record<string, unknown>,
  originKind: string | undefined,
  questions: AskQuestion[],
): AskCardShell | { error: AskApiBodyError } {
  const out: AskCardShell = {};
  const explicit = originKind === 'explicit';
  const singleChoice = questions.length === 1 && !questions[0]!.multiSelect && !questions[0]!.input
    && questions[0]!.inputMode === undefined && questions[0]!.options.length >= 2;
  if (r.title !== undefined) {
    const title = typeof r.title === 'string' ? sanitizeAskTitle(r.title) : undefined;
    if (!explicit || !title || [...title].length > ASK_TITLE_MAX_CHARS) return { error: 'bad_title' };
    out.title = title;
  }
  if (r.template !== undefined) {
    if (!explicit || !isAskCardTemplate(r.template)) return { error: 'bad_template' };
    out.template = r.template;
  }
  if (r.bodyMarkdown !== undefined) {
    if (!explicit || typeof r.bodyMarkdown !== 'string' || r.diff !== undefined) return { error: 'bad_bodyMarkdown' };
    try { out.bodyMarkdown = parseAskBodyMarkdown(r.bodyMarkdown); }
    catch (error) { if (error instanceof AskArgsError) return { error: 'bad_bodyMarkdown' }; throw error; }
  }
  if (r.layout !== undefined) {
    if (!explicit) return { error: 'bad_layout' };
    if (r.layout === 'row' && singleChoice) out.layout = 'row';
    else if (r.layout === 'dropdown' && supportsDropdownAskForm(questions)) out.layout = 'dropdown';
    else return { error: 'bad_layout' };
  }
  if (r.timeoutDefaultKey !== undefined) {
    if (!explicit || typeof r.timeoutDefaultKey !== 'string' || !singleChoice || r.timeoutMs === 0
      || !questions[0]!.options.some(option => option.key === r.timeoutDefaultKey)) return { error: 'bad_timeoutDefaultKey' };
    out.timeoutDefaultKey = r.timeoutDefaultKey;
  }
  return out;
}

/**
 * `--no-wait` depends on the explicit-Ask receipt plus the sweep to deliver
 * the later answer as a recovery turn in the same session. Two delivery modes
 * intentionally have NO such consumer: native-gateway asks are polled by the
 * gateway inside the original execution and are never re-dispatched, and
 * document / `doc:` asks are delivered privately and explicitly skipped by the
 * sweep. Returning `pending` for those would lose the answer after the CLI
 * exits, so callers must reject `noWait` up front for them.
 */
export function noWaitUnsupportedReason(input: {
  nativeGatewayOrigin?: unknown;
  deliveryTarget?: unknown;
  chatId?: string;
}): 'no_wait_native_gateway_unsupported' | 'no_wait_document_delivery_unsupported' | undefined {
  if (input.nativeGatewayOrigin !== undefined) return 'no_wait_native_gateway_unsupported';
  if (input.deliveryTarget !== undefined) return 'no_wait_document_delivery_unsupported';
  if (typeof input.chatId === 'string' && input.chatId.startsWith('doc:')) {
    return 'no_wait_document_delivery_unsupported';
  }
  return undefined;
}

/** The requested mention, or undefined when it may not be drawn. A card that mentions a bot is
 *  rejected whole (100290) and bot open_ids share the `ou_` format, so only an id the contact
 *  lookup confirms as a human of this app is kept. Any doubt drops just the mention: the card
 *  itself must still go out. */
export async function verifiedAskMention(openId: string | undefined, deps: {
  isPeerBot(openId: string): boolean;
  isHuman(openId: string): Promise<boolean>;
}): Promise<string | undefined> {
  if (!openId) return undefined;
  try {
    if (deps.isPeerBot(openId)) return undefined;
    return await deps.isHuman(openId) ? openId : undefined;
  } catch {
    return undefined;
  }
}

/** Body of `POST /api/asks/cli-resolved`: which hook ask (by its per-invocation
 *  requestId) the asking CLI ended itself, and how. Session ownership is proven
 *  by the route's auth, not by these fields. */
export function parseCliResolvedBody(raw: unknown):
  { sessionId: string; requestId: string; outcome: CliPermissionOutcome } | { error: 'bad_body' } {
  const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const { sessionId, requestId, outcome } = body;
  if (typeof sessionId !== 'string' || !sessionId || typeof requestId !== 'string' || !requestId
    || !isCliPermissionOutcome(outcome)) {
    return { error: 'bad_body' };
  }
  return { sessionId, requestId, outcome };
}

/** The daemon session a `cli-resolved` report names, as the route sees it. */
export interface CliResolvedSession {
  larkAppId: string;
  sessionId: string;
  receiverSession: boolean;
  liveOrigin?: VcMeetingLiveManagedOrigin;
}

/**
 * `POST /api/asks/cli-resolved`. Gated in the same order as `/api/asks`: the
 * startup window first, then host HMAC or the named session's live origin
 * capability, and only after that is a missing session revealed. The ask is
 * looked up under the authenticated session, never a caller-supplied app id.
 * An ask the daemon doesn't know (yet) answers 409 so the hook can retry while
 * the card's own POST is still registering.
 */
export function handleCliResolvedRequest(raw: unknown, ctx: {
  trustedHost: boolean;
  sessionsRestored: boolean;
  findSession: (sessionId: string) => CliResolvedSession | undefined;
}): { status: number; body: Record<string, unknown> } {
  const parsed = parseCliResolvedBody(raw);
  if ('error' in parsed) return { status: 400, body: { ok: false, error: parsed.error } };
  const claims = raw as Record<string, unknown>;
  const session = ctx.findSession(parsed.sessionId);
  if (shouldReturnAskStartupNotReady({ hasSession: !!session, sessionsRestored: ctx.sessionsRestored })) {
    return { status: 503, body: { ok: false, error: 'startup_not_ready' } };
  }
  if (!ctx.trustedHost) {
    const claimedAttempt = typeof claims.originDispatchAttempt === 'number'
      && Number.isSafeInteger(claims.originDispatchAttempt) && claims.originDispatchAttempt > 0
      ? claims.originDispatchAttempt
      : undefined;
    const verified = authorizeSessionScopedIpc({
      trustedHost: false,
      sessionExists: !!session,
      receiverSession: !!session?.receiverSession,
      allowReceiver: false,
      sessionId: parsed.sessionId,
      liveOrigin: session?.liveOrigin,
      claimedCapability: typeof claims.originCapability === 'string' ? claims.originCapability : undefined,
      claimedTurnId: typeof claims.originTurnId === 'string' ? claims.originTurnId : undefined,
      claimedDispatchAttempt: claimedAttempt,
    });
    if (!verified.ok) return { status: 403, body: { ok: false, error: verified.error } };
  }
  if (!session) return { status: 404, body: { ok: false, error: 'session_not_found' } };
  const outcome = resolveHookAskFromCli({
    larkAppId: session.larkAppId,
    sessionId: session.sessionId,
    requestId: parsed.requestId,
    outcome: parsed.outcome,
  });
  if (outcome === 'not_found') return { status: 409, body: { ok: false, error: 'ask_not_found' } };
  return { status: 200, body: { ok: true, outcome } };
}

/** What the daemon answers a waiting asker with: a hook also gets the asking bot's language
 *  (`AskResult.locale`), since the hook process cannot see per-bot settings. */
export function askResponseBody(result: AskResult, originKind: string | undefined, locale: Locale): AskResult {
  return result.kind === 'answered' && originKind === 'hook' ? { ...result, locale } : result;
}

/** The response, not IncomingMessage.close, tracks the long-poll lifetime:
 * a fully read POST body may close while the client is still waiting. */
export async function registerAskForResponse(
  input: CreateAskInput,
  res: ServerResponse,
): Promise<AskResult> {
  const controller = new AbortController();
  const onClose = () => { controller.abort(); };
  res.once('close', onClose);
  if (res.destroyed) controller.abort();
  try {
    return await registerAsk(input, controller.signal);
  } finally {
    res.off('close', onClose);
  }
}
