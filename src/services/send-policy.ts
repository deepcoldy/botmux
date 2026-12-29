/**
 * Pure decision helpers for `botmux send` (extracted from cmdSend so they can
 * be unit-tested without process.exit / Lark I/O).
 *
 * Two policies live here:
 *   - resolveQuoteTarget: which message a chat-scope send should quote (reply
 *     to), so 普通群 messages render Lark's 引用 chain. Thread-scope and
 *     --top-level never quote.
 *   - validateMentionDecision: the @ hard-gate — every model-initiated reply
 *     must explicitly choose --mention / --mention-back / --no-mention.
 */
import type { TurnParticipant } from '../types.js';

export interface QuoteTargetArgs {
  /** session.scope === 'chat' */
  isChatScope: boolean;
  /** --top-level publish mode */
  sendTopLevel: boolean;
  /** --no-quote: force a plain (un-quoted) send */
  noQuote: boolean;
  /** --quote <message_id> explicit override */
  explicitQuote?: string;
  /** session.quoteTargetId — the latest inbound message this turn responds to */
  sessionQuoteTargetId?: string;
}

/**
 * Resolve the message id a send should quote, or null for a plain send.
 * Priority: --quote > session.quoteTargetId. Only chat-scope, non-top-level,
 * non-`--no-quote` sends quote.
 */
export function resolveQuoteTarget(args: QuoteTargetArgs): string | null {
  if (!args.isChatScope || args.sendTopLevel || args.noQuote) return null;
  const target = args.explicitQuote ?? args.sessionQuoteTargetId;
  return target && target.trim() ? target.trim() : null;
}

export interface ExplicitRecipientReplyArgs {
  /** --quote is intentional routing and must always win. */
  explicitQuote?: string;
  /** Resolved real @ recipients for this outbound message. */
  mentionOpenIds: Iterable<string>;
  /** Sender of the inbound message this turn is replying to, when known. */
  replyTargetSenderOpenId?: string;
}

/**
 * An explicit recipient selection replaces the implicit reply addressee.
 *
 * This keeps a handoff or user-directed result from also notifying the bot (or
 * human) that happened to trigger the turn. Explicitly mentioning that sender,
 * or explicitly choosing --quote, preserves the reply relationship.
 */
export function shouldSuppressImplicitReplyTarget(args: ExplicitRecipientReplyArgs): boolean {
  if (args.explicitQuote?.trim()) return false;
  const recipients = new Set([...args.mentionOpenIds].filter(Boolean));
  if (recipients.size === 0) return false;
  return !args.replyTargetSenderOpenId || !recipients.has(args.replyTargetSenderOpenId);
}

export interface MentionableChatMember {
  openId: string;
  name?: string;
}

/** Resolve only an exact, unique display-name match inside the target chat. */
export function matchUniqueChatMemberOpenId(
  displayName: string,
  members: Iterable<MentionableChatMember>,
): string | undefined {
  const wanted = displayName.trim();
  if (!wanted) return undefined;
  const matches = [...members].filter(member => member.name?.trim() === wanted);
  return matches.length === 1 ? matches[0].openId : undefined;
}

export interface AfterTheFactTopicQuoteArgs {
  /** The message id this send would quote (null ⇒ nothing to decide). */
  quoteTargetId: string | null;
  /**
   * The frozen per-turn record's `inThread` for the turn that produced
   * `quoteTargetId`: did the inbound message arrive from INSIDE a topic?
   * `undefined` = unknown (pre-`inThread` session row).
   */
  quotedTurnInThread?: boolean;
  /**
   * `thread_id` the quote target carries RIGHT NOW, freshly probed from Lark.
   * `null` = confirmed no topic. `undefined` = probe failed / not attempted.
   */
  currentThreadId?: string | null;
  /** An explicit `--quote <id>` is the operator's own choice; never override it. */
  explicitQuote?: string;
}

/**
 * Whether a chat-scope send must DROP its quote and post flat instead.
 *
 * Lark's reply API makes a reply inherit the **current** topic membership of the
 * message it quotes — `reply_in_thread: false` only declines to OPEN a new
 * topic, it cannot escape an existing one. So when the user @s the bot at group
 * top level and only AFTERWARDS opens a 话题 on that very message, quoting it
 * drops the answer into a topic the user never @'d the bot in (the same
 * user-reported bug the regular-group fold fixes on the dispatcher side — this
 * is its `botmux send` half, which owns the visible prose reply).
 *
 * Requires BOTH halves, so it can only ever fire on the exact reported case:
 *   • the quoted turn arrived at top level (`inThread === false`), and
 *   • that message NOW carries a `thread_id` — i.e. the topic appeared later.
 *
 * Fails toward the pre-existing behavior (keep quoting) whenever either half is
 * unknown: an old session row has no `inThread`, and a failed/skipped probe
 * leaves `currentThreadId` undefined. Quoting is the long-standing default, so
 * uncertainty must never silently change where every normal reply lands.
 */
export function shouldDropAfterTheFactTopicQuote(args: AfterTheFactTopicQuoteArgs): boolean {
  if (!args.quoteTargetId) return false;
  // `--quote <id>` is an explicit operator instruction; honor it verbatim.
  if (args.explicitQuote) return false;
  // Only a turn PROVEN to have arrived at top level can be a victim here.
  // `undefined` (legacy row) must keep the old behavior, never guess.
  if (args.quotedTurnInThread !== false) return false;
  // The topic must actually exist now. `undefined` = we don't know ⇒ keep quoting.
  return typeof args.currentThreadId === 'string' && args.currentThreadId.trim().length > 0;
}

export interface ManagedVcQuoteArgs {
  managed: boolean;
  durableDelivery: boolean;
  explicitImMessageId?: string;
  explicitQuote?: string;
}

/** A quote message id is a routing primitive: Lark's reply API derives the
 * destination chat from that id, not from the separately supplied chat id.
 * Managed deliveries therefore cannot choose one, while an explicit IM turn
 * may quote only the exact Lark message frozen in its origin snapshot. */
export function managedVcQuoteError(args: ManagedVcQuoteArgs): string | null {
  if (!args.managed || !args.explicitQuote) return null;
  if (args.durableDelivery || args.explicitQuote !== args.explicitImMessageId) {
    return '--quote 必须是本轮精确路由的 IM 消息；durable delivery 不能指定引用目标。';
  }
  return null;
}

/** Managed VC output must stay within botmux-owned message shapes. Even though
 * ordinary custom cards are scanned for known callback controls, treating an
 * evolving third-party card schema as an exhaustive privilege boundary is not
 * safe for meeting-derived (untrusted) model output. */
export function managedVcCustomCardError(managed: boolean, customCardRequested: boolean): string | null {
  if (!managed || !customCardRequested) return null;
  return '--card-json/--card-file 不允许用于受管 VC 回复；请使用普通文本。';
}

export interface ManagedVcSendControlArgs {
  managed: boolean;
  sendTopLevel: boolean;
  overrideChatId?: string;
  sendInto?: string;
  attentionRequested: boolean;
  urgentRequested?: boolean;
  explicitMentionCount: number;
  mentionBack: boolean;
  noMention: boolean;
}

/** Freeze every managed reply to the listener-thread route and a no-mention
 * addressing mode. Routing/mention/attention are independent side effects that
 * are not represented by the primary VC action identity. */
export function managedVcSendControlError(args: ManagedVcSendControlArgs): string | null {
  if (!args.managed) return null;
  if (args.sendTopLevel || args.overrideChatId || args.sendInto) {
    return '--top-level/--chat-id/--into 不能改变受管 VC 的 listener-thread 路由。';
  }
  if (args.attentionRequested) {
    return '--attention 不属于受管 VC 主消息 action。';
  }
  if (args.urgentRequested) {
    return '--urgent 不属于受管 VC 主消息 action。';
  }
  if (args.explicitMentionCount > 0 || args.mentionBack || !args.noMention) {
    return '受管 VC 回复必须显式使用 --no-mention，不能使用 --mention/--mention-back。';
  }
  return null;
}

export interface ManagedVcSendPayloadArgs {
  managed: boolean;
  asVoice: boolean;
  hasBodyText: boolean;
  imageCount: number;
  fileCount: number;
  videoCount: number;
  containsNativeAtTag: boolean;
}

/** A dedicated receiver may emit only one botmux-owned text card. Provider
 * uploads (image/file/video/audio) happen before a Lark message UUID can be
 * reconciled, so allowing them would give retries or repeated commands an
 * unledgered resource-creation channel even when the visible message dedupes. */
export function managedVcSendPayloadError(args: ManagedVcSendPayloadArgs): string | null {
  if (!args.managed) return null;
  if (args.asVoice || args.imageCount > 0 || args.fileCount > 0 || args.videoCount > 0) {
    return '受管 VC 回复只允许普通文本；图片、文件、视频和语音上传没有可恢复的 action identity。';
  }
  if (args.containsNativeAtTag) {
    return '受管 VC 文本不能包含原生 <at …> 标签。';
  }
  return null;
}

export function containsLarkAtTag(content: string): boolean {
  // `/` covers the self-closing / slash-separated form `<at/id=…>` that an
  // HTML parser still reads as an `at` tag.
  return /<at(?:\s|>|\/)/iu.test(content);
}

/** Render model-authored native Lark mention tags inert before placing the
 * text in a botmux-owned card. Full-width angle brackets are intentional:
 * unlike an HTML entity, they cannot be decoded and re-interpreted as a
 * second-pass `<at>` control by the card renderer. */
export function neutralizeLarkAtTags(content: string): string {
  return content
    .replace(/<at(?=\s|>|\/)/giu, '＜at')
    .replace(/<\/at\s*>/giu, match => `＜${match.slice(1, -1)}＞`);
}

export interface RawMention {
  /** open_id (ou_…), or a full email / union_id / mobile when the bot
   *  enables arbitrary mention. */
  identifier: string;
  /** optional display name for inline <at> substitution */
  name: string;
}

export interface MentionClassifyResult {
  ok: boolean;
  /** present when !ok — message to print before exit(2) */
  error?: string;
  /** Complete literal open_id entries, passed through untouched. */
  openIdMentions: RawMention[];
  /** non-open_id entries that must be resolved + membership-gated (empty unless
   *  the switch is on) */
  toResolve: RawMention[];
}

/**
 * Pure gate for `botmux send --mention` identifiers. Splits literal open_ids
 * (validated locally for completeness) from non-open_id identifiers (email / union_id /
 * mobile). Non-open_id identifiers are only permitted when the bot config sets
 * `allowArbitraryMention`; otherwise this returns ok:false so the caller can
 * reject before doing any Lark I/O. The actual email→open_id resolution and
 * group-membership check are async side effects the caller performs on
 * `toResolve`. Keeping the decision here makes it unit-testable without Lark.
 */
export function classifyMentionIdentifiers(
  raw: RawMention[],
  allowArbitraryMention: boolean,
): MentionClassifyResult {
  const openIdMentions = raw.filter(r => r.identifier.startsWith('ou_'));
  const nonOpenId = raw.filter(r => !r.identifier.startsWith('ou_'));
  const invalidOpenIds = openIdMentions.filter(mention => !/^ou_[a-zA-Z0-9]{32}$/.test(mention.identifier));
  if (invalidOpenIds.length > 0) {
    return {
      ok: false,
      error: `--mention open_id 格式不完整或不合法（应为 ou_ 后跟 32 位字母或数字）：${invalidOpenIds.map(mention => mention.identifier).join(', ')}。\n`
        + '消息未发送。请用 botmux bots list 或当前应用可见的群成员/历史记录重新获取完整 open_id；不要截短、猜测或通过改正文重试。格式正确也不代表属于当前应用或已有访问权限。',
      openIdMentions: [],
      toResolve: [],
    };
  }
  if (nonOpenId.length > 0 && !allowArbitraryMention) {
    return {
      ok: false,
      error:
        `--mention 只接受字面 open_id（ou_…）；不支持用邮箱 @ 任意人。\n` +
        `如需按完整邮箱/手机号/union_id @ 群内成员，请在该 bot 配置里设 allowArbitraryMention: true。\n` +
        `无法解析的项：${nonOpenId.map(r => r.identifier).join(', ')}`,
      openIdMentions,
      toResolve: [],
    };
  }
  return { ok: true, openIdMentions, toResolve: nonOpenId };
}

/**
 * Pure group-membership gate for resolved --mention targets. Given the resolved
 * open_id per non-open_id identifier and the set of open_ids that are actually
 * members of the destination chat, return the identifiers whose resolved open_id
 * is NOT a member (the ones that must be rejected). Extracted from cmdSend so the
 * "in-group passes / out-of-group rejected" contract is unit-testable without
 * Lark I/O — a mutation that deletes the check (always [] ) or reverses it
 * (`has` instead of `!has`) must make these tests fail.
 */
export function outsidersForMembership(
  resolved: Array<{ identifier: string; openId: string }>,
  memberIds: Set<string>,
): Array<{ identifier: string; openId: string }> {
  return resolved.filter(r => !memberIds.has(r.openId));
}

export interface MentionDecisionArgs {
  /** config.send.requireMentionDecision */
  enabled: boolean;
  /** --top-level publish is exempt from the gate */
  sendTopLevel: boolean;
  /** at least one --mention <ou:Name> given */
  hasMentionArgs: boolean;
  /** --mention-back given */
  mentionBack: boolean;
  /** --no-mention given */
  noMention: boolean;
  /** whether the session knows who sent the message being replied to */
  hasQuoteTargetSender: boolean;
}

export interface MentionDecisionResult {
  ok: boolean;
  /** present when !ok — the message to print before exit(2) */
  error?: string;
}

/**
 * Enforce that the model made an explicit @ decision before sending.
 * Returns ok:false with a context-aware error when no decision was made or
 * the flags contradict each other.
 */
export function validateMentionDecision(args: MentionDecisionArgs): MentionDecisionResult {
  if (!args.enabled || args.sendTopLevel) return { ok: true };

  if (args.noMention && (args.hasMentionArgs || args.mentionBack)) {
    return { ok: false, error: '--no-mention 不能与 --mention / --mention-back 同时使用。' };
  }

  if (args.mentionBack && !args.hasQuoteTargetSender) {
    return { ok: false, error: '--mention-back 无可 @ 对象：本轮没有可识别的触发消息发送者。请改用 --mention <ou:Name> 或 --no-mention。' };
  }

  const decided = args.hasMentionArgs || args.mentionBack || args.noMention;
  if (decided) return { ok: true };

  if (!args.hasQuoteTargetSender) {
    return {
      ok: false,
      error: '本轮没有可识别的触发消息发送者（例如定时任务）。有明确收件人时使用 --mention <ou:Name>，否则使用 --no-mention；不要从会话 owner 或历史消息推断收件人。',
    };
  }

  // No decision made — guide by message VALUE (not by human-vs-bot). Avoid
  // letting --no-mention become the lazy default, and avoid meaningless @.
  return {
    ok: false,
    error: '本条需显式 @ 决策（别把 --no-mention 当默认）：有实质结论、要对方继续看/确认/决策 → --mention-back（或 --mention <ou:Name> 点名）；纯记录/低优先级进度/简短确认 → --no-mention；若只是没信息量的"收到"，不如不发，等有内容再回。',
  };
}

export interface MentionBackAmbiguityArgs {
  /** Session chat type — a p2p DM is inherently 1v1, never ambiguous. */
  chatType?: 'group' | 'p2p';
  /** Turn-window counterparts (executable open_id candidates; sender + @-mentions
   *  across folded/type-ahead messages, self bot already excluded, deduped). */
  participants: TurnParticipant[];
  /** True when the window may be under-counted (an unresolved non-open_id @, a
   *  pruned sibling, or no window at all). Forces ambiguous regardless of count
   *  so the model must make an explicit decision. */
  incomplete?: boolean;
}

export interface MentionBackAmbiguityResult {
  /** True when --mention-back is ambiguous and must be replaced by an explicit
   *  --mention / --no-mention (2+ distinct counterparts, or an incomplete
   *  window that could hide additional counterparts). */
  ambiguous: boolean;
  /** The known distinct counterparts to offer as explicit --mention candidates.
   *  May be shorter than the true set when `incomplete` is true. */
  candidates: TurnParticipant[];
  /** Propagated from args: the candidate list is known-incomplete. */
  incomplete: boolean;
}

/**
 * Is `--mention-back` ambiguous for THIS turn? --mention-back means "@ back the
 * one counterpart who triggered this turn". That is unambiguous only when the
 * turn's window provably had a single counterpart. It becomes ambiguous when:
 *   - two or more distinct people/bots took part (a human + a peer bot, two
 *     humans, the triggerer plus someone they @-ed, a type-ahead follow-up from
 *     a third party, …); OR
 *   - the window is INCOMPLETE (an @ we couldn't resolve to an open_id, a
 *     pruned sibling, or no window record at all) — a hidden counterpart may
 *     exist, so we must not assume the lone visible one is the only target.
 * In either case we ask the model to pick an explicit `--mention <open_id>`
 * (from the known candidates) or `--no-mention`, rather than auto-@-ing.
 *
 * NOT symmetric on human-vs-bot: a bot→bot handoff in a provably 1v1 window
 * stays unambiguous (allowed); a lone human likewise. p2p short-circuits to
 * not-ambiguous. Fail-safe: uncertainty always resolves to ambiguous.
 */
export function mentionBackAmbiguity(args: MentionBackAmbiguityArgs): MentionBackAmbiguityResult {
  if (args.chatType === 'p2p') return { ambiguous: false, candidates: [], incomplete: false };
  const distinct = args.participants.filter(p => !!p.openId);
  const incomplete = !!args.incomplete;
  if (!incomplete && distinct.length <= 1) return { ambiguous: false, candidates: [], incomplete: false };
  return { ambiguous: true, candidates: distinct, incomplete };
}

/** Render the blocked-`--mention-back` error: explains the ambiguity and lists
 *  every KNOWN candidate's open_id + name + person/bot/unknown so the model can
 *  `--mention <open_id>` the right one instead of guessing. When the window is
 *  incomplete, says so (there may be participants without a listable open_id). */
export function mentionBackAmbiguityError(candidates: TurnParticipant[], incomplete = false): string {
  const kindLabel = (p: TurnParticipant): string => (p.isBot === true ? 'bot' : p.isBot === false ? '人' : '未知');
  const lines = candidates.map((p) => {
    const name = p.name ? ` ${p.name}` : '';
    return `  • ${p.openId}（${kindLabel(p)}${name}）`;
  });
  const head = incomplete
    ? '--mention-back 本轮无法确定唯一 @ 对象（本轮参与者可能不止下列这些，或有无法解析的 @）：'
    : '--mention-back 在本轮有多个参与者时不可用："回复触发这轮的人" 在多方场景可能 @ 错对象。';
  const listIntro = candidates.length
    ? '请改用 --mention <open_id> 显式点名下列已知本轮参与者之一（可重复 --mention 点多个），或 --no-mention 不 @：'
    : '请改用 --mention <open_id> 显式点名，或 --no-mention 不 @。';
  return [head, listIntro, ...(lines.length ? [lines.join('\n')] : [])].join('\n');
}

/**
 * Agent "raise-hand" attention flag for `botmux send --attention[=kind]`.
 *
 * `--attention`            → boolean raise, kind defaults to 'blocked'.
 * `--attention=<kind>`     → raise with an explicit kind.
 * Unknown kinds fall back to 'blocked' (lenient: never fail the send over a
 * typo'd category — the reason text carries the real meaning).
 *
 * MUST be parsed here, not via argValue('--attention'), because a bare
 * `--attention "我卡住了"` would otherwise eat the message as the flag value.
 * Callers must also add '--attention' to positionals()' booleanFlags so the
 * body isn't swallowed.
 */
export const ATTENTION_KINDS = ['authz', 'decision', 'blocked', 'help'] as const;

export function parseAttentionFlag(args: string[]): { requested: boolean; kind: string } {
  const arg = args.find(a => a === '--attention' || a.startsWith('--attention='));
  if (!arg) return { requested: false, kind: 'blocked' };
  const raw = arg.includes('=') ? arg.slice('--attention='.length) : '';
  const kind = (ATTENTION_KINDS as readonly string[]).includes(raw) ? raw : 'blocked';
  return { requested: true, kind };
}

export const URGENT_MODES = ['app', 'sms', 'phone'] as const;

export type UrgentMode = typeof URGENT_MODES[number];

export interface UrgentFlagResult {
  requested: boolean;
  mode: UrgentMode;
  error?: string;
}

/**
 * Parse `botmux send --urgent[=app|sms|phone]`.
 *
 * A bare flag deliberately means in-app Buzz. SMS and phone are explicit
 * because they consume tenant quota and are materially more disruptive.
 * Multiple urgent flags are rejected rather than silently picking one.
 */
export function parseUrgentFlag(args: string[]): UrgentFlagResult {
  const flags = args.filter(arg => arg === '--urgent' || arg.startsWith('--urgent='));
  if (flags.length === 0) return { requested: false, mode: 'app' };
  if (flags.length > 1) {
    return { requested: true, mode: 'app', error: '--urgent 只能指定一次。' };
  }
  const flag = flags[0]!;
  const raw = flag === '--urgent' ? 'app' : flag.slice('--urgent='.length);
  if (!(URGENT_MODES as readonly string[]).includes(raw)) {
    return {
      requested: true,
      mode: 'app',
      error: '--urgent 仅支持 app|sms|phone；省略值时默认为 app。',
    };
  }
  return { requested: true, mode: raw as UrgentMode };
}

export interface UrgentUsageArgs {
  requested: boolean;
  mentionBack: boolean;
  sendTopLevel: boolean;
  overrideChatId?: string;
  sendInto?: string;
  asVoice?: boolean;
}

/**
 * Buzz is intentionally single-recipient and bound to the exact turn sender.
 * This avoids accidentally buzzing every explicit @ (including peer bots).
 */
export function urgentUsageError(args: UrgentUsageArgs): string | null {
  if (!args.requested) return null;
  if (!args.mentionBack) {
    return '--urgent 必须与 --mention-back 一起使用，只加急本轮触发者。';
  }
  if (args.sendTopLevel || args.overrideChatId || args.sendInto) {
    return '--urgent 只能用于回复当前会话，不能与 --top-level / --chat-id / --into 混用。';
  }
  if (args.asVoice) {
    return '--urgent 暂不支持 --voice。';
  }
  return null;
}

export interface AttentionUsageArgs {
  requested: boolean;
  /** --top-level */
  sendTopLevel: boolean;
  /** --chat-id <id> */
  overrideChatId?: string;
  /** --into <topic> */
  sendInto?: string;
  /** --voice */
  asVoice?: boolean;
  /** message body has non-empty text */
  hasText: boolean;
}

/**
 * Guard `--attention` usage. Returns an error string, or null if OK.
 * `--attention` only makes sense replying into the CURRENT session: clear-on-reply
 * binds to this session's anchor, so routing the message elsewhere (--top-level /
 * --chat-id / --into) would leave the needs-you signal un-clearable. And the
 * dashboard needs a text reason, so an image/file-only send can't raise.
 */
export function attentionUsageError(args: AttentionUsageArgs): string | null {
  if (!args.requested) return null;
  if (args.sendTopLevel || args.overrideChatId || args.sendInto) {
    return '--attention 只能用于回复当前会话，不能与 --top-level / --chat-id / --into 混用。';
  }
  if (args.asVoice) {
    return '--attention 只能用于文本/卡片消息，不能与 --voice 混用。';
  }
  if (!args.hasText) {
    return '--attention 需要文本 reason（看板「需要你」列要显示原因，不能只发图片/文件）。';
  }
  return null;
}

export interface DiffFlagResult {
  requested: boolean;
  path?: string;
  error?: string;
}

/** Core display flag, parsed alongside --attention and --urgent. */
export function parseDiffFlag(args: string[]): DiffFlagResult {
  const flags = args.filter(arg => arg === '--diff' || arg.startsWith('--diff='));
  if (flags.length === 0) return { requested: false };
  if (flags.length > 1) return { requested: true, error: '--diff 只能指定一次。' };
  const flag = flags[0]!;
  const path = flag === '--diff' ? args[args.indexOf(flag) + 1] : flag.slice('--diff='.length);
  if (!path?.trim() || path.startsWith('--')) return { requested: true, error: '--diff 需要 unified diff 文件路径。' };
  if (['-', '/dev/stdin', '/dev/fd/0', '/proc/self/fd/0'].includes(path)) {
    return { requested: true, error: '--diff 需要已保存的文件；stdin 留给消息摘要。' };
  }
  return { requested: true, path };
}

export interface DiffUsageArgs {
  requested: boolean;
  customCardRequested: boolean;
  mediaRequested: boolean;
  voice: boolean;
  slash: boolean;
}

export function diffUsageError(args: DiffUsageArgs): string | null {
  if (!args.requested) return null;
  if (args.customCardRequested) return '--diff 不能与 --card-file/--card-json 混用。';
  if (args.mediaRequested) return '--diff 不能与图片/附件/视频混用；先发送完整文件，再发送 diff 最终卡片。';
  if (args.voice || args.slash) return '--diff 不能与 --voice/--slash 混用。';
  return null;
}

export interface CrossThreadRouteOrigin {
  sourceChatId: string;
  followedChatId: string;
  followedRootMessageId: string;
}

export interface CrossThreadRouteDecisionArgs {
  /** config.send.requireCrossThreadRouteDecision */
  enabled: boolean;
  /** Durable cross-thread / cross-chat origin frozen on this turn (absent on normal turns). */
  crossChatOrigin?: CrossThreadRouteOrigin;
  /** Owning session's chat id (used to distinguish same-chat vs cross-chat expansion). */
  sessionChatId: string;
  /** Owning session's root message id (displayed in guidance for thread-scope sessions). */
  sessionRootMessageId?: string;
  sessionScope?: 'chat' | 'thread';
  /** Explicit semantic flag: reply back into the followed origin thread. */
  replyOrigin: boolean;
  /** Explicit semantic flag: intentionally send back to the origin session itself. */
  toSession: boolean;
  sendTopLevel: boolean;
  overrideChatId?: string;
  sendInto?: string;
  explicitQuote?: string;
  explicitReplyTo?: string;
  /** Whether this invocation's send path can honor --quote as the reply
   *  anchor. Voice bubbles bypass the text/card quote path and ignore quote, so
   *  the early gate must not treat quote as a routing decision there. */
  quoteRouteSupported?: boolean;
  /** True for non-ordinary / fixed-destination sends (doc-comment, private reply,
   *  scheduled fan-out, remote-runner outbound, duty, managed VC, cross-session). */
  exempt?: boolean;
}

export type CrossThreadRouteDecisionResult =
  | { ok: true; resolvedRoute?: { overrideChatId?: string; sendInto: string } }
  | { ok: false; error: string };

/**
 * Pure hard-gate for cross-thread / cross-chat followed-thread turns.
 *
 * On a followed-thread turn (`crossChatOrigin` present), bare `botmux send`
 * used to silently fall back to the origin session topic after long context
 * diluted `<cross_chat_reply_hint>`. Enforce an explicit destination choice
 * (`--reply-origin` / `--to-session` / `--into` / `--chat-id` / `--top-level`)
 * while preserving the safety boundary that cross-chat turns never auto-route
 * internal messages to an external chat without explicit intent.
 */
export function validateCrossThreadRouteDecision(
  args: CrossThreadRouteDecisionArgs,
): CrossThreadRouteDecisionResult {
  if (args.replyOrigin && args.toSession) {
    return { ok: false, error: '--reply-origin 与 --to-session 不能同时使用。' };
  }
  if (args.replyOrigin && (
    args.sendTopLevel
    || !!args.overrideChatId
    || !!args.sendInto
    || args.explicitQuote !== undefined
    || args.explicitReplyTo !== undefined
  )) {
    return {
      ok: false,
      error: '--reply-origin 不能与 --top-level / --chat-id / --into / --quote / --reply-to 混用。',
    };
  }
  if (args.toSession && (
    args.sendTopLevel
    || !!args.overrideChatId
    || !!args.sendInto
    || args.explicitQuote !== undefined
  )) {
    return {
      ok: false,
      error: '--to-session 不能与 --top-level / --chat-id / --into / --quote 混用。',
    };
  }

  if (args.replyOrigin) {
    if (args.exempt) {
      return {
        ok: false,
        error: '当前发送模式不支持 --reply-origin（目标由会话策略固定或指向其他会话）。',
      };
    }
    if (!args.crossChatOrigin) {
      return {
        ok: false,
        error: '--reply-origin 仅适用于跨话题/跨群回源回合；当前回合属于本会话自身，请去掉 --reply-origin 后直接发送。',
      };
    }
    return {
      ok: true,
      resolvedRoute: {
        ...(args.crossChatOrigin.followedChatId !== args.sessionChatId
          ? { overrideChatId: args.crossChatOrigin.followedChatId }
          : {}),
        sendInto: args.crossChatOrigin.followedRootMessageId,
      },
    };
  }

  if (!args.enabled || args.exempt || !args.crossChatOrigin) {
    return { ok: true };
  }

  // `--quote` only anchors the reply endpoint in chat-scope sends that go
  // through the quote-honoring path: resolveQuoteTarget() returns null unless
  // isChatScope, thread-scope targets drop the quote entirely, and the voice
  // branch bypasses quote resolution. Counting a quote that cannot route let a
  // dropped/ignored quote bypass the gate while the message still defaulted to
  // the session topic (PR #6113 P2). A quote that a later target resolution
  // still drops is caught by validateCrossThreadAnchorLanded.
  const quoteCounts = args.explicitQuote !== undefined
    && args.sessionScope === 'chat'
    && args.quoteRouteSupported !== false;
  const routeDecided = args.toSession
    || args.sendTopLevel
    || !!args.overrideChatId
    || !!args.sendInto
    || quoteCounts
    || args.explicitReplyTo !== undefined;
  if (routeDecided) return { ok: true };

  return { ok: false, error: crossThreadRouteGuidance(args.crossChatOrigin, args.sessionScope, args.sessionRootMessageId) };
}

/** Actionable rejection text for a cross-thread turn that lacks an effective
 * destination choice. Shared by the early flag gate and the late anchor-landed
 * check so both surfaces give the same next step. */
export function crossThreadRouteGuidance(
  origin: CrossThreadRouteOrigin,
  sessionScope: 'chat' | 'thread' | undefined,
  sessionRootMessageId?: string,
): string {
  const { sourceChatId, followedChatId, followedRootMessageId } = origin;
  if (followedChatId === sourceChatId) {
    const sessionPos = sessionScope === 'chat'
      ? `群 ${sourceChatId}`
      : `原话题 ${sessionRootMessageId ?? sourceChatId}`;
    return `本轮是同群跨话题回源消息（来自话题 ${followedRootMessageId}，当前会话位于${sessionPos}），为防止发错话题，请显式指定发送目标（消息未发送）：\n`
      + `- 回复本轮提问所在话题（推荐）：加 --reply-origin（等价于 --into ${followedRootMessageId}）\n`
      + '- 明确发回原会话话题：加 --to-session\n'
      + '（可设 BOTMUX_REQUIRE_CROSS_THREAD_ROUTE_DECISION=false 关闭此硬门）';
  }
  return `本轮是跨群话题回源消息（来自群 ${followedChatId} 的话题 ${followedRootMessageId}，当前会话位于主会话群 ${sourceChatId}），为防止串群或发错话题，请显式指定发送目标（消息未发送）：\n`
    + `- 回复本轮来源群话题：加 --reply-origin（等价于 --chat-id ${followedChatId} --into ${followedRootMessageId}）\n`
    + `- 明确发回主会话群（${sourceChatId}）：加 --to-session\n`
    + '（可设 BOTMUX_REQUIRE_CROSS_THREAD_ROUTE_DECISION=false 关闭此硬门）';
}

export interface CrossThreadAnchorLandedArgs {
  enabled: boolean;
  exempt: boolean;
  crossChatOrigin?: CrossThreadRouteOrigin;
  sessionScope?: 'chat' | 'thread';
  sessionRootMessageId?: string;
  /** Caller passed --to-session / --top-level (explicit session placement). */
  explicitSessionChoice: boolean;
  /** Caller passed --quote. */
  quoteUsed: boolean;
  /** The resolved quote anchor is the value actually passed to the reply call. */
  quoteEffective: boolean;
}

/**
 * Late precision check for `--quote` the early gate accepted provisionally.
 * Scope/target resolution can drop a quote (thread scope never quotes; a
 * frozen per-turn thread target can supersede it). The exact signal is whether
 * a quote anchor survived to dispatch (`quoteEffective`), NOT a comparison
 * against `session.rootMessageId`, which in chat scope equals the chat id and
 * makes a frozen thread root look like a different destination.
 *
 * `--reply-to` is intentionally not judged here: its routing goes through turn
 * selection and needs separate probe coverage.
 */
export function validateCrossThreadAnchorLanded(
  args: CrossThreadAnchorLandedArgs,
): CrossThreadRouteDecisionResult {
  if (!args.enabled || args.exempt || !args.crossChatOrigin) return { ok: true };
  if (args.explicitSessionChoice || !args.quoteUsed || args.quoteEffective) {
    return { ok: true };
  }
  return {
    ok: false,
    error: crossThreadRouteGuidance(args.crossChatOrigin, args.sessionScope, args.sessionRootMessageId),
  };
}
