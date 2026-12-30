/**
 * Phase 0 keystone — `botmux dispatch` pure core.
 *
 * The orchestrator (主 bot) splits a big project into sub-projects and assigns
 * each to a small group of bots (often a coder + a reviewer). To open a
 * sub-project it seeds a fresh Lark thread and @-mentions the assigned bots so
 * each spawns its own thread-scoped session (botmux's existing one-thread-one-
 * session routing; bot→bot @ inside a thread is ungated — see
 * event-dispatcher.ts decideRouting + the chat-scope-only foreign-bot gate).
 *
 * This module is the pure, I/O-free core: parse the `--bot` specs and build the
 * two messages (a top-level seed = the thread root, and the threaded kickoff
 * that @-mentions the bots with their roles + the brief). The CLI shell
 * (cli.ts) performs the actual sendMessage + replyMessage.
 */

import { resolveSendTarget, type SessionReplyTarget } from './reply-target.js';
import { stripCodeSpans } from '../utils/markdown-code.js';
import type { BotMentionEntry, OutgoingMention } from '../utils/bot-routing.js';

export { resolveSendTarget };

export interface DispatchBot {
  /** open_id as seen by the orchestrator's app (from <available_bots>). */
  openId: string;
  /** Display name, for readable @ rendering / division-of-labor lines. */
  name?: string;
  /** Short role label, e.g. "coder" / "reviewer". */
  role?: string;
}

export type PostNode = { tag: 'text'; text: string } | { tag: 'at'; user_id: string };
export type PostParagraph = PostNode[];

export interface DispatchMessages {
  /** Plain-text seed (the thread root) — the human-visible "this sub-project exists" header. */
  seedText: string;
  /** Lark 'post' content (paragraphs of nodes) for the threaded kickoff. */
  threadContent: PostParagraph[];
  /** open_ids @-mentioned in the kickoff — the bots that will be triggered. */
  mentionedOpenIds: string[];
}

export type ProjectDispatchSyncStatus = 'pending' | 'in_progress' | 'blocked' | 'failed';

export interface ProjectDispatchSyncAction {
  action: 'dispatch';
  directPhase?: 'start';
  dispatchRoot: string;
  title: string;
  purpose: string;
  owners?: string[];
  status?: ProjectDispatchSyncStatus;
  progress?: number;
}

/**
 * Build the project-card mutation that mirrors a dispatch.
 *
 * `--into` is coordination inside an existing workstream, not a fresh
 * lifecycle event. It may rename the workstream explicitly, but must not
 * revive completed work, reset progress, or clear the recorded owners.
 */
export function buildProjectDispatchSyncAction(input: {
  existingDispatch: boolean;
  dispatchRoot: string;
  title: string;
  purpose: string;
  owners: string[];
  status: ProjectDispatchSyncStatus;
  progress: number;
}): ProjectDispatchSyncAction {
  const base: ProjectDispatchSyncAction = {
    action: 'dispatch',
    dispatchRoot: input.dispatchRoot,
    title: input.title,
    purpose: input.purpose,
  };
  return input.existingDispatch
    ? base
    : { ...base, owners: input.owners, status: input.status, progress: input.progress };
}

const DISPATCH_ROOT_ID_RE = /^om_[A-Za-z0-9_-]{1,128}$/;
const VALID_DISPATCH_RESULT_DELIVERIES = new Set<DispatchResultDelivery>([
  'relay',
  'publish',
  'publish-and-relay',
  'reply',
]);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f\x80-\x9f]/;
const INVALID_MENTION_OPEN_ID_RE = /[\s\x00-\x1f\x7f\x80-\x9f"'<>&]/;
const VALID_MENTION_OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{1,128}$/;
const INVALID_REPO_PATH_RE = /[\x00-\x1f\x7f\x80-\x9f\u2028\u2029<>]/;
const MAX_MENTION_OPEN_ID_LENGTH = 128;
export const MAX_DISPATCH_INPUT_RECEIPTS = 64;
const PROTOTYPE_RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const NON_WHITESPACE_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]/g;

function assertValidDispatchResultDelivery(delivery: unknown): DispatchResultDelivery {
  if (typeof delivery !== 'string' || !VALID_DISPATCH_RESULT_DELIVERIES.has(delivery as DispatchResultDelivery)) {
    throw new Error('invalid dispatch result delivery');
  }
  return delivery as DispatchResultDelivery;
}

function assertValidMentionOpenId(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) {
    throw new Error(`invalid ${label}`);
  }
  const openId = raw.trim();
  if (
    !openId
    || openId.length > MAX_MENTION_OPEN_ID_LENGTH
    || INVALID_MENTION_OPEN_ID_RE.test(openId)
    || !VALID_MENTION_OPEN_ID_RE.test(openId)
  ) {
    throw new Error(`invalid ${label}`);
  }
  return openId;
}

function isPrototypeReservedKey(key: string): boolean {
  return PROTOTYPE_RESERVED_KEYS.has(key);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whether two display names are equivalent under the same case-fold matching
 *  used by the prose mention scanner (`i` flag). NFKC/toLowerCase alone miss
 *  pairs such as s/ſ, σ/ς and µ/μ. */
function isSameMentionName(left: string, right: string): boolean {
  if (left === right) return true;
  try {
    return new RegExp(`^${escapeRegExp(left)}$`, 'iu').test(right)
      || new RegExp(`^${escapeRegExp(right)}$`, 'iu').test(left);
  } catch {
    return false;
  }
}

function readOwnNonEmptyString(record: unknown, key: string): string | undefined {
  if (!record || typeof record !== 'object' || !Object.hasOwn(record, key)) return undefined;
  const value = (record as Record<string, unknown>)[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function readOwnValidMentionOpenId(record: unknown, key: string): string | undefined {
  const value = readOwnNonEmptyString(record, key);
  if (!value) return undefined;
  try {
    return assertValidMentionOpenId(value, `cross-ref ${key}`);
  } catch {
    return undefined;
  }
}

export function neutralizeDispatchAtTags(value: string): string {
  return value
    .replace(/<at(?=\s|>)/gi, '＜at')
    .replace(/<\/at\s*>/gi, match => `＜${match.slice(1, -1)}＞`);
}

function sanitizeSingleLineFailureText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(ANSI_ESCAPE_RE, '')
    .replace(NON_WHITESPACE_CONTROL_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, maxChars).join('');
}

/**
 * Compatibility protocol for legacy/cross-machine `--bot` dispatches.
 *
 * Keep the marker after the positional report text. Older receivers do not know
 * this boolean flag, but their generic positional parser safely ignores an
 * unknown trailing flag instead of consuming the report text as its value.
 *
 * The visible footer text is also a cross-version wire contract: the daemon's
 * zero-injection strip (`stripDispatchCompletionProtocol`) removes this exact
 * suffix with the receiver's own builder, and a rolling upgrade pairs old
 * receivers with new senders and vice versa. Do not reword or add markers here;
 * the runner prompt recognizes the visible heading instead.
 */
export function appendLegacyDispatchReportProtocol(brief: string): string {
  return brief.trimEnd()
    + '\n\n— 完成回报 —\n'
    + '干完后在本话题运行 `botmux report "子项目完成 + 产出位置/摘要" --legacy-dispatch` '
    + '把结果回报给主编排会话；不要在本话题 @ 主bot（那会另起一个没有上下文的新会话）。';
}

/** Bind a stable local dispatch to its exact report destination. */
export function appendDispatchReportProtocol(brief: string, dispatchRootId: string): string {
  return appendDispatchReportProtocolWithDelivery(brief, dispatchRootId, 'relay');
}

export type DispatchResultDelivery = 'relay' | 'publish' | 'publish-and-relay' | 'reply';

export function appendDispatchReportProtocolWithDelivery(
  brief: string,
  dispatchRootId: string,
  delivery: DispatchResultDelivery,
  kickoffId?: string,
): string {
  const validDelivery = assertValidDispatchResultDelivery(delivery);
  const root = typeof dispatchRootId === 'string' ? dispatchRootId.trim() : '';
  if (!DISPATCH_ROOT_ID_RE.test(root)) throw new Error('dispatch report protocol requires a valid om_ root id');
  let validKickoffId: string | undefined;
  if (kickoffId !== undefined) {
    if (typeof kickoffId !== 'string' || kickoffId !== kickoffId.trim() || !DISPATCH_ROOT_ID_RE.test(kickoffId)) {
      throw new Error('invalid dispatch kickoff id');
    }
    validKickoffId = kickoffId;
  }
  const kickoffFlag = validKickoffId ? ` --dispatch-kickoff ${validKickoffId}` : '';
  const deliveryFlag = validDelivery === 'reply' ? ' --status completed' : validDelivery === 'relay' ? '' : ` --delivery ${validDelivery}`;
  return brief.trimEnd()
    + '\n\n— 完成回报 —\n'
    + `干完后运行 \`botmux report --dispatch-root ${root}${kickoffFlag}${deliveryFlag} "子项目完成 + 产出位置/摘要"\`。`
    + (validDelivery === 'reply'
      ? '最终结果由运行层原样投递到派单来源话题，不启动来源 Bot 的模型。仅最终完成才用 completed；澄清或阻碍用 --status blocked，进度用 --status in_progress，仍沿原会话回传。'
      : validDelivery === 'relay'
      ? '结果将回传到派单来源会话；不要在本话题 @ 来源 bot（那会另起一个没有上下文的新会话）。'
      : validDelivery === 'publish'
        ? '结果内容将保持 Markdown 结构发布到当前派单话题，不再回传来源会话。'
        : '结果内容将保持 Markdown 结构发布到当前派单话题，并同时回传来源会话。')
    + '\n多行、表格或代码块必须通过 stdin 或 `--content-file` 传入，不得把字面量 `\\n` 拼进位置参数。';
}

/** Additionally ask the assignee to leave a human-visible copy in the task topic. */
export function appendDispatchCompletionProtocol(brief: string): string {
  return brief.trimEnd()
    + '\n\n— 原话题留档 —\n'
    + '除上述 botmux report 回报外，完成后还需在收到任务的原话题运行 '
    + '`botmux send --no-mention "子项目完成 + 产出位置/摘要"` '
    + '额外留一份人可见的最终交付；不要 @ 主 bot，不要新开话题。';
}

export function buildDispatchCompletionBrief(input: {
  brief: string;
  dispatchRootId: string;
  exactReportRootEnabled: boolean;
  sameTopicSendEnabled: boolean;
  resultDelivery?: DispatchResultDelivery;
  kickoffId?: string;
}): string {
  const resultDelivery = assertValidDispatchResultDelivery(input.resultDelivery ?? 'relay');
  const withReport = input.exactReportRootEnabled || resultDelivery !== 'relay'
    ? appendDispatchReportProtocolWithDelivery(input.brief, input.dispatchRootId, resultDelivery, input.kickoffId)
    : appendLegacyDispatchReportProtocol(input.brief);
  return input.sameTopicSendEnabled && resultDelivery === 'relay'
    ? appendDispatchCompletionProtocol(withReport)
    : withReport;
}

export interface DispatchKickoffDelivery {
  /** Rich post with the completion protocol inline. An older source daemon
   *  that does not know the hidden lane posts this field as-is. */
  content: string;
  /** Rich post carrying the brief only. The source daemon posts it when the
   *  protocol travels as hidden turn context, or when the root is not a
   *  registered dispatch (then there is no report destination to name). */
  visibleContent: string;
  /** Structured protocol the source daemon binds to the posted message. */
  completionProtocol?: {
    dispatchRoot: string;
    resultDelivery: DispatchResultDelivery;
    sameTopicSendEnabled: boolean;
  };
}

/**
 * Build the kickoff body sent to the source daemon's delivery route.
 *
 * Exact-root (`--bot-app`) dispatches target bots on this machine, whose
 * daemons share the data dir the hidden protocol is stored in, so the topic
 * shows the brief only. Legacy `--bot` dispatches may land on another machine
 * and keep the inline footer: there the message is the only channel. Either
 * way the source daemon drops the protocol when the root is not a registered
 * dispatch (`--into` an ordinary topic), see selectDispatchKickoffContent.
 */
export function buildDispatchKickoffDelivery(input: {
  title: string;
  brief: string;
  bots: DispatchBot[];
  dispatchRootId: string;
  exactReportRootEnabled: boolean;
  sameTopicSendEnabled: boolean;
  resultDelivery?: DispatchResultDelivery;
}): DispatchKickoffDelivery {
  const resultDelivery = assertValidDispatchResultDelivery(input.resultDelivery ?? 'relay');
  const post = (brief: string): string => JSON.stringify({ zh_cn: { title: '',
    content: buildDispatchMessages({ title: input.title, brief, bots: input.bots }).threadContent } });
  const content = post(buildDispatchCompletionBrief({ ...input, resultDelivery }));
  const visibleContent = post(input.brief);
  if (!input.exactReportRootEnabled) return { content, visibleContent };
  return {
    content,
    visibleContent,
    completionProtocol: {
      dispatchRoot: input.dispatchRootId.trim(),
      resultDelivery,
      sameTopicSendEnabled: input.sameTopicSendEnabled,
    },
  };
}

/** Remove only our exact generated suffix, after the receiver has verified the
 * dispatch binding. Never strip user-authored XML or arbitrary instructions. */
export function stripDispatchCompletionProtocol(content: string, dispatchRoot: string): string {
  const trimmed = content.trimEnd();
  const normalizedRoot = typeof dispatchRoot === 'string' ? dispatchRoot.trim() : '';
  const hasValidRoot = DISPATCH_ROOT_ID_RE.test(normalizedRoot);
  const deliveries: readonly DispatchResultDelivery[] = hasValidRoot
    ? ['relay', 'publish', 'publish-and-relay', 'reply']
    : ['relay'];
  const exactFlags: readonly boolean[] = hasValidRoot ? [true, false] : [false];
  for (const resultDelivery of deliveries) {
    for (const exactReportRootEnabled of exactFlags) {
      for (const sameTopicSendEnabled of [true, false]) {
        const suffix = buildDispatchCompletionBrief({ brief: '', dispatchRootId: normalizedRoot,
          exactReportRootEnabled, sameTopicSendEnabled, resultDelivery });
        // Rich-post parsing drops empty paragraphs and trims each line. Accept
        // that exact representation too; an optional role footer is task data.
        const postSuffix = '\n' + suffix.split('\n').map(line => line.trim()).filter(Boolean).join('\n');
        for (const candidate of [suffix, postSuffix]) {
          const start = trimmed.lastIndexOf(candidate);
          if (start < 0) continue;
          const tail = trimmed.slice(start + candidate.length);
          if (tail === '' || /^\n{1,2}分工：\n(?:·[^\n]+(?:\n|$))+$/.test(tail)) {
            return trimmed.slice(0, start) + tail;
          }
        }
      }
    }
  }
  return content;
}

/**
 * Parse a `--bot` spec `openId[:name[:role]]` into a {@link DispatchBot}.
 * Mirrors the `--mention "open_id:Display Name"` convention, with an optional
 * trailing role segment.
 */
export function parseDispatchBotSpec(raw: string): DispatchBot {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('empty --bot spec');
  const parts = trimmed.split(':');
  const rawOpenId = parts[0];
  if (!rawOpenId?.trim()) throw new Error(`invalid --bot spec: ${JSON.stringify(raw)}`);
  const openId = assertValidMentionOpenId(rawOpenId, '--bot open_id');
  const bot: DispatchBot = { openId };
  const name = parts[1]?.trim();
  const role = parts[2]?.trim();
  if (name) bot.name = name;
  if (role) bot.role = role;
  return bot;
}

/**
 * Build the seed + threaded-kickoff messages for one sub-project dispatch.
 * Throws when there is no title or no bot to dispatch to.
 */
export function buildDispatchMessages(input: {
  title: string;
  brief: string;
  bots: DispatchBot[];
}): DispatchMessages {
  const title = neutralizeDispatchAtTags(input.title.trim());
  if (!title) throw new Error('dispatch requires a title');
  if (input.bots.length === 0) throw new Error('dispatch requires at least one bot');

  const normalizedBots = input.bots.map(b => ({
    ...b,
    openId: assertValidMentionOpenId(b?.openId, 'bot open_id'),
  }));

  const seedText = `📋 子项目：${title}`;

  const content: PostParagraph[] = [];

  // Line 1: @ every assigned bot (role suffix inline) so each gets triggered.
  const atLine: PostNode[] = [];
  normalizedBots.forEach((b, i) => {
    if (i > 0) atLine.push({ tag: 'text', text: ' ' });
    atLine.push({ tag: 'at', user_id: b.openId });
    if (b.role) atLine.push({ tag: 'text', text: `（${b.role}）` });
  });
  content.push(atLine);

  content.push([{ tag: 'text', text: '' }]);

  // The brief, one paragraph per line.
  for (const line of input.brief.split('\n')) {
    content.push([{ tag: 'text', text: line }]);
  }

  // Division of labour, when any role was given.
  if (normalizedBots.some(b => b.role)) {
    content.push([{ tag: 'text', text: '' }]);
    content.push([{ tag: 'text', text: '分工：' }]);
    for (const b of normalizedBots) {
      const label = b.name || b.openId;
      content.push([{ tag: 'text', text: `· ${label}：${b.role ?? '执行'}` }]);
    }
  }

  return {
    seedText,
    threadContent: content,
    mentionedOpenIds: normalizedBots.map(b => b.openId),
  };
}

/**
 * Build the "repo prime" message: a `/repo <path>` command @-mentioning the
 * target bots, sent as a **plain text message** — exactly like a human typing
 * "@bot /repo <path>". Sent as the first message into a freshly-seeded thread,
 * it makes each sub-bot's daemon resolve the working dir and spawn its CLI
 * **idle** (no repo-selection card, no manual "直接开始" click) — i.e. standby.
 *
 * Why text (not a structured `post`): the receiving daemon parses a text
 * message's @ via `resolveMentions` (the same clean path a human @ goes
 * through), whereas a `post`'s at/text nodes go through `renderPostNode`, which
 * drops the `/repo` argument in the live event — see the dispatch debugging
 * notes. `/repo` is an existing botmux command, so this needs no receiving-side
 * change. The `<at>` tags come first so that, once the receiving daemon strips
 * leading mentions, it sees `/repo <path>` as the command.
 */
export function buildRepoPrimeText(input: {
  path: string;
  bots: DispatchBot[];
}): { text: string; mentionedOpenIds: string[] } {
  if (typeof input.path !== 'string' || INVALID_REPO_PATH_RE.test(input.path)) {
    throw new Error('repo prime path must not contain control or tag characters');
  }
  const path = input.path.trim();
  if (!path) throw new Error('repo prime requires a path');
  if (input.bots.length === 0) throw new Error('repo prime requires at least one bot');

  const openIds = input.bots.map(b => assertValidMentionOpenId(b?.openId, 'bot open_id'));
  const ats = openIds.map(openId => `<at user_id="${openId}"></at>`).join(' ');
  return { text: `${ats} /repo ${path}`, mentionedOpenIds: openIds };
}

/**
 * Build the report-back message a dispatched sub-bot sends to its orchestrator.
 *
 * In 多话题协作模式 a sub-bot must NOT @ the orchestrator in its own sub-topic —
 * that thread has no orchestrator session, so the orchestrator's daemon would
 * spawn a fresh, context-less one. Instead `botmux report` sends this content
 * **into the orchestrator's own thread** (recorded by `botmux dispatch`),
 * @-mentioning the orchestrator so its existing, context-rich session is the one
 * that wakes up. This is the pure content builder; cli.ts resolves the coords
 * and performs the reply.
 *
 * The @ stays on the first line so the mention renders next to the headline;
 * any further lines become their own paragraphs (Lark 'post' shape).
 */
export function buildReportContent(input: {
  orchOpenId: string;
  content: string;
}): PostParagraph[] {
  const openId = assertValidMentionOpenId(input.orchOpenId, 'orchestrator open_id');
  const text = input.content.trim();
  if (!text) throw new Error('report requires content');

  const lines = text.split('\n');
  const paras: PostParagraph[] = [
    [{ tag: 'at', user_id: openId }, { tag: 'text', text: ' ' }, { tag: 'text', text: lines[0] }],
  ];
  for (let i = 1; i < lines.length; i++) {
    paras.push([{ tag: 'text', text: lines[i] }]);
  }
  return paras;
}

/**
 * Footgun guard for the orchestrator→sub-bot direction. A dispatched sub-bot's
 * session lives **inside its sub-topic**, so @-mentioning it from the main chat
 * (e.g. `botmux send --mention <sub-bot>`) doesn't reach that session — it
 * spawns a fresh, context-less one in the chat (the mirror of the report-back
 * problem). To talk to a sub-bot the orchestrator must send INTO its sub-topic
 * (`botmux dispatch --into <seed> --bot <sub-bot>`).
 *
 * Given the dispatch registry (seed → {orchChatId, bots}) and the set of seeds
 * whose sub-topic is still active, return the sub-topic seed to redirect to when
 * `mentionOpenId` is a sub-bot dispatched into an active topic of `chatId`;
 * otherwise null. Only fires for live topics so stale entries don't block sends.
 */
export function findSubBotTopic(input: {
  mentionOpenId: string;
  chatId: string;
  registry: Record<string, { orchChatId?: string; bots?: string[] }>;
  activeSeeds: Set<string>;
}): string | null {
  const mentionOpenId = typeof input.mentionOpenId === 'string' ? input.mentionOpenId.trim() : '';
  if (!mentionOpenId || !input.registry || typeof input.registry !== 'object') return null;
  // Newest-first: a bot dispatched into several topics over time is, right now,
  // working in the most-recent one — point there, not at a stale earlier topic.
  for (const [seed, entry] of Object.entries(input.registry).reverse()) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.orchChatId && entry.orchChatId !== input.chatId) continue;
    if (!input.activeSeeds.has(seed)) continue;
    if (Array.isArray(entry.bots) && entry.bots.includes(mentionOpenId)) return seed;
  }
  return null;
}

/** A quote reply references a root but does not enter that root's thread. */
export function threadRootForReachability(target: SessionReplyTarget): string | undefined {
  return target.mode === 'thread' ? target.rootMessageId : undefined;
}

type ReachabilitySession = {
  status: 'active' | 'closed';
  scope?: 'thread' | 'chat';
  chatId: string;
  rootMessageId: string;
  larkAppId?: string;
  deferredScheduleRun?: unknown;
  vcMeetingReceiver?: unknown;
};

/**
 * Identify active chat sessions whose bot is still configured to fold a
 * mention back into that shared session. Mode lookup failures fail closed.
 */
export async function foldableChatSessionAppIds(input: {
  sessions: Iterable<ReachabilitySession>;
  targetChatId: string;
  outboundMode: SessionReplyTarget['mode'];
  resolveMode: (larkAppId: string, chatId: string) => 'chat' | 'shared' | 'new-topic' | 'chat-topic' | undefined;
  resolveChatMode: (chatId: string) => Promise<'group' | 'topic' | 'p2p' | 'unknown' | undefined>;
}): Promise<Set<string>> {
  const candidates = new Set<string>();
  for (const session of input.sessions) {
    if (session.status !== 'active'
      || session.scope !== 'chat'
      || !session.larkAppId
      || session.chatId !== input.targetChatId
      // A deferred scheduled run deliberately uses an isolated routing key and
      // can never be reached through the ordinary (chatId, appId) slot. (A VC
      // meeting agent is now an ordinary chat-scope session — Plan B — so it IS
      // foldable and is intentionally NOT excluded here.)
      || session.deferredScheduleRun) continue;
    candidates.add(session.larkAppId);
  }

  const appIds = new Set<string>();
  if (candidates.size === 0) return appIds;
  // Topology belongs to the chat, not to an individual bot. Resolve it once
  // through the sending bot's authenticated client.
  let chatMode: 'group' | 'topic' | 'p2p' | 'unknown' | undefined;
  try {
    chatMode = await input.resolveChatMode(input.targetChatId);
  } catch { /* lookup failure → retain advisory */ }
  if (chatMode !== 'group') return appIds;

  for (const larkAppId of candidates) {
    try {
      const mode = input.resolveMode(larkAppId, input.targetChatId);
      // chat-topic reuses the chat session for top-level/quote delivery, but
      // deliberately keeps a real Lark topic isolated. new-topic never folds
      // a new mention back into a leftover chat session.
      if (mode === 'chat'
        || mode === 'shared'
        || (mode === 'chat-topic' && input.outboundMode !== 'thread')) {
        appIds.add(larkAppId);
      }
    } catch { /* unknown bot/mode → retain advisory */ }
  }
  return appIds;
}

/**
 * Resolve sender-scoped open_ids for bots that already have an active session
 * at the current conversation anchor. These peers are reachable here, so an
 * older dispatch record for the same bot must not be presented as the target.
 */
export function activeConversationBotOpenIds(input: {
  sessions: Iterable<ReachabilitySession>;
  targetChatId: string;
  outboundRootMessageId?: string;
  foldableChatAppIds?: Set<string>;
  botEntries: Array<{ larkAppId: string; botName: string | null }>;
  crossRef: Record<string, string>;
}): Set<string> {
  const activeAppIds = new Set<string>();
  for (const session of input.sessions) {
    if (session.status !== 'active'
      || !session.larkAppId
      || session.chatId !== input.targetChatId) continue;
    // A chat-scope peer is reachable from any message in the same group:
    // mentions inside a topic fold back into that peer's shared chat session.
    // A thread-scope peer is reachable only when this send actually lands in
    // the same thread root.
    const here = session.scope === 'chat'
      ? input.foldableChatAppIds?.has(session.larkAppId) === true
      : !!input.outboundRootMessageId
        && session.rootMessageId === input.outboundRootMessageId;
    if (here) activeAppIds.add(session.larkAppId);
  }

  const openIds = new Set<string>();
  const entries = Array.isArray(input.botEntries)
    ? input.botEntries.filter((entry): entry is { larkAppId: string; botName: string | null } =>
        !!entry
        && typeof entry === 'object'
        && typeof entry.larkAppId === 'string'
        && (entry.botName === null || typeof entry.botName === 'string'))
    : [];
  const crossRef = input.crossRef && typeof input.crossRef === 'object'
    ? input.crossRef
    : {};
  for (const entry of entries) {
    if (!entry.botName || !activeAppIds.has(entry.larkAppId)) continue;
    const botName = entry.botName;
    // crossRef is keyed by display name. When several apps share that name,
    // the value cannot prove which app it represents; fail closed and retain
    // the old-topic hint instead of silencing it for the wrong bot.
    const sameNameEntries = entries.filter(candidate =>
      candidate.botName && isSameMentionName(candidate.botName, botName));
    if (sameNameEntries.length !== 1) continue;
    const openId = readOwnValidMentionOpenId(crossRef, botName);
    if (openId) openIds.add(openId);
  }
  return openIds;
}

export interface ReportRecipientSession {
  sessionId?: string;
  larkAppId?: string;
  chatId?: string;
  rootMessageId?: string;
  scope?: 'thread' | 'chat';
  status?: string;
  creatorOpenId?: string;
  ownerOpenId?: string;
  quoteTargetSenderOpenId?: string;
  createdAt?: string;
}

export type ReportRecipientSource =
  | 'recipient-root-chat-creator'
  | 'session-creator'
  | 'session-owner'
  | 'quote-sender'
  | 'none';

export interface ResolvedReportRecipient {
  openId?: string;
  source: ReportRecipientSource;
  sourceSessionId?: string;
}

export function resolveReportRecipientForSession(input: {
  session: ReportRecipientSession;
  sessions: ReportRecipientSession[];
  knownPeerBotOpenIds: ReadonlySet<string>;
  recipientRoot?: string;
}): ResolvedReportRecipient {
  const current = input.session;
  const currentCreator = current.creatorOpenId?.trim();
  if (input.recipientRoot !== undefined) {
    if (!/^om_[A-Za-z0-9_-]{1,128}$/.test(input.recipientRoot)) {
      throw new Error('--recipient-root 必须是有效的 om_ 消息 id。');
    }
    const currentSessionId = typeof current.sessionId === 'string' ? current.sessionId.trim() : '';
    const currentCreatedAt = Date.parse(current.createdAt ?? '');
    if ((current.scope ?? 'thread') !== 'thread'
      || current.status !== 'active'
      || !currentSessionId
      || !current.larkAppId
      || !current.chatId
      || !Number.isFinite(currentCreatedAt)) {
      throw new Error('--recipient-root 需要有效的 active thread 来源会话。');
    }
    // Count structural matches before checking peer identity so a peer+human ambiguity fails closed.
    const candidates = input.sessions.filter(candidate => {
      const candidateSessionId = typeof candidate.sessionId === 'string' ? candidate.sessionId.trim() : '';
      const candidateCreatedAt = Date.parse(candidate.createdAt ?? '');
      return candidateSessionId.length > 0
        && candidateSessionId !== currentSessionId
        && candidate.status === 'active'
        && candidate.scope === 'chat'
        && candidate.larkAppId === current.larkAppId
        && candidate.chatId === current.chatId
        && candidate.rootMessageId === input.recipientRoot
        && Number.isFinite(candidateCreatedAt)
        && candidateCreatedAt < currentCreatedAt;
    });
    if (candidates.length !== 1) {
      throw new Error('--recipient-root 未匹配唯一的同应用、同群且严格更早的 active chat 会话。');
    }
    const candidateCreator = candidates[0].creatorOpenId?.trim();
    if (!candidateCreator || !input.knownPeerBotOpenIds.has(candidateCreator)) {
      throw new Error('--recipient-root 对应的 creator 不是当前应用已知的 peer。');
    }
    if (currentCreator && input.knownPeerBotOpenIds.has(currentCreator)) {
      return { openId: currentCreator, source: 'session-creator' };
    }
    return {
      openId: candidateCreator,
      source: 'recipient-root-chat-creator',
      sourceSessionId: candidates[0].sessionId!.trim(),
    };
  }

  if (currentCreator) return { openId: currentCreator, source: 'session-creator' };
  const owner = current.ownerOpenId?.trim();
  if (owner) return { openId: owner, source: 'session-owner' };
  const quoteSender = current.quoteTargetSenderOpenId?.trim();
  if (quoteSender) return { openId: quoteSender, source: 'quote-sender' };
  return { source: 'none' };
}

export type ReportPlacementSource =
  | 'explicit-into'
  | 'explicit-top-level'
  | 'dispatch-registry'
  | 'legacy-dispatch-fallback'
  | 'current-turn'
  | 'session-default';

/**
 * Resolve only the visible placement of a `botmux report`.
 *
 * The report recipient is intentionally resolved separately by
 * {@link resolveReportRecipientForSession}: choosing where the message is shown must never
 * change who is @-mentioned. Explicit placement wins, a dispatch registry keeps
 * its existing orchestrator-return semantics, and an explicitly marked legacy
 * cross-machine dispatch without a local registry keeps the old top-level
 * compatibility fallback. Ordinary reports reuse the same turn-bound placement
 * rules as `botmux send`.
 */
export function resolveReportPlacement(input: {
  into?: string;
  topLevel?: boolean;
  registryTarget?: SessionReplyTarget;
  legacyDispatch?: boolean;
  chatScope: boolean;
  chatId: string;
  rootMessageId: string;
  replyTargetRootId?: string;
  replyTargetTurnId?: string;
  replyTargetQuoteOnly?: boolean;
  currentTurnId?: string;
}): { target: SessionReplyTarget; source: ReportPlacementSource } {
  const into = typeof input.into === 'string' ? input.into.trim() : '';
  if (into) {
    return {
      target: { mode: 'thread', rootMessageId: into },
      source: 'explicit-into',
    };
  }
  if (input.topLevel) {
    return {
      target: { mode: 'plain', chatId: input.chatId },
      source: 'explicit-top-level',
    };
  }
  if (input.registryTarget) {
    return { target: input.registryTarget, source: 'dispatch-registry' };
  }
  if (input.legacyDispatch) {
    return {
      target: { mode: 'plain', chatId: input.chatId },
      source: 'legacy-dispatch-fallback',
    };
  }
  return {
    target: resolveSendTarget({
      topLevel: false,
      chatScope: input.chatScope,
      chatId: input.chatId,
      rootMessageId: input.rootMessageId,
      replyTargetRootId: input.replyTargetRootId,
      replyTargetTurnId: input.replyTargetTurnId,
      replyTargetQuoteOnly: input.replyTargetQuoteOnly,
      currentTurnId: input.currentTurnId,
    }),
    source: input.currentTurnId ? 'current-turn' : 'session-default',
  };
}

export interface DispatchAcceptanceSession {
  sessionId?: string;
  larkAppId?: string;
  chatId?: string;
  scope?: 'thread' | 'chat';
  pid?: number;
  workerGeneration?: number;
  rootMessageId?: string;
  status?: string;
  queued?: boolean;
  createdAt?: string;
  lastMessageAt?: string;
  lastCliInput?: string;
  currentReplyTarget?: { rootMessageId?: string; turnId?: string; updatedAt?: string };
  replyTargets?: Record<string, { rootMessageId?: string; updatedAt?: string }>;
  replyThreadAliases?: Record<string, { createdAt?: string; lastUsedAt?: string }>;
  dispatchInputReceipts?: Record<string, {
    rootMessageId?: string;
    committedAt?: string;
    workerGeneration?: number;
    dispatchAttempt?: number;
  }>;
  /** Rootless Super-Agent 合成回合的精确 Worker commit（sessionId+turnId 证明，无 Lark root 回退）。 */
  superAgentInputReceipts?: Record<string, {
    committedAt: string;
    workerGeneration: number;
    dispatchAttempt?: number;
  }>;
}

function shouldRejectReceiptUpdate(
  existing: { committedAt?: string; dispatchAttempt?: number } | undefined,
  committedAtMs: number,
  dispatchAttempt?: number,
): boolean {
  if (!existing || typeof existing !== 'object') return false;
  const existingAttempt = Number.isSafeInteger(existing.dispatchAttempt)
    ? existing.dispatchAttempt
    : undefined;
  if (existingAttempt !== undefined) {
    // Attempt is the transport's total-order signal. A late ACK can carry a
    // newer receive timestamp, and an attemptless duplicate must not erase a
    // proven attempt. A higher attempt may arrive after clock rollback.
    if (dispatchAttempt === undefined || dispatchAttempt < existingAttempt) return true;
    if (dispatchAttempt > existingAttempt) return false;
  } else if (dispatchAttempt !== undefined) {
    // Upgrade an earlier attemptless observation to a proven attempt.
    return false;
  }

  const existingMs = typeof existing.committedAt === 'string' ? Date.parse(existing.committedAt) : Number.NaN;
  if (!Number.isFinite(existingMs)) return false;
  return existingMs > committedAtMs;
}

function monotonicReceiptCommittedAt(
  existing: { committedAt?: string } | undefined,
  incomingCommittedAt: string,
  committedAtMs: number,
): string {
  const existingMs = typeof existing?.committedAt === 'string'
    ? Date.parse(existing.committedAt)
    : Number.NaN;
  // A higher attempt can arrive after clock rollback. Keep the acceptance
  // watermark monotonic by retaining the later valid observation time.
  if (Number.isFinite(existingMs) && existingMs > committedAtMs && typeof existing?.committedAt === 'string') {
    return existing.committedAt;
  }
  return incomingCommittedAt;
}

function compareReceiptEntries<T extends { committedAt?: string }>(
  a: [string, T],
  b: [string, T],
  currentTurnId: string,
): number {
  const aMs = typeof a[1]?.committedAt === 'string' ? Date.parse(a[1].committedAt) : Number.NaN;
  const bMs = typeof b[1]?.committedAt === 'string' ? Date.parse(b[1].committedAt) : Number.NaN;
  const aValid = Number.isFinite(aMs);
  const bValid = Number.isFinite(bMs);
  if (aValid !== bValid) return aValid ? -1 : 1;
  if (aValid && bValid && aMs !== bMs) return bMs > aMs ? 1 : -1;
  const aCurrent = a[0] === currentTurnId;
  const bCurrent = b[0] === currentTurnId;
  if (aCurrent !== bCurrent) return aCurrent ? -1 : 1;
  return 0;
}

function buildBoundedReceiptMap<T extends { committedAt?: string }>(
  existing: Record<string, T> | undefined,
  turnId: string,
  entry: T,
): Record<string, T> {
  const entries: Array<[string, T]> = [];
  if (existing && typeof existing === 'object') {
    for (const [key, value] of Object.entries(existing)) {
      if (key === turnId || isPrototypeReservedKey(key) || !value || typeof value !== 'object') continue;
      entries.push([key, value]);
    }
  }
  entries.push([turnId, entry]);
  entries.sort((a, b) => compareReceiptEntries(a, b, turnId));
  return Object.fromEntries(entries.slice(0, MAX_DISPATCH_INPUT_RECEIPTS));
}

/**
 * Persist the worker's exact input-queue commit against the immutable inbound
 * turn and topic root. Returns false when the current session cannot prove the
 * turn→root relation; callers must then fail closed and leave no receipt.
 */
export function recordDispatchInputCommit(
  session: DispatchAcceptanceSession,
  turnId: string,
  workerGeneration: number,
  committedAt = new Date().toISOString(),
  dispatchAttempt?: number,
): boolean {
  const exactTurnId = typeof turnId === 'string' ? turnId.trim() : '';
  if (!exactTurnId || isPrototypeReservedKey(exactTurnId)) return false;
  if (
    !Number.isSafeInteger(workerGeneration)
    || workerGeneration <= 0
    || session.workerGeneration !== workerGeneration
  ) return false;
  if (
    dispatchAttempt !== undefined
    && (typeof dispatchAttempt !== 'number' || !Number.isSafeInteger(dispatchAttempt) || dispatchAttempt < 0)
  ) return false;
  const committedAtMs = typeof committedAt === 'string' ? Date.parse(committedAt) : Number.NaN;
  if (!Number.isFinite(committedAtMs)) return false;

  const replyTargetEntry = session.replyTargets
    && typeof session.replyTargets === 'object'
    && Object.hasOwn(session.replyTargets, exactTurnId)
    ? session.replyTargets[exactTurnId]
    : undefined;
  const rawRootMessageId = replyTargetEntry?.rootMessageId
    ?? (session.currentReplyTarget?.turnId === exactTurnId
      ? session.currentReplyTarget.rootMessageId
      : undefined)
    ?? (session.scope !== 'chat' ? session.rootMessageId : undefined);
  const rootMessageId = typeof rawRootMessageId === 'string' ? rawRootMessageId.trim() : '';
  if (!rootMessageId) {
    // 普通 om_* 仍必须 fail closed，禁止回退到陈旧 root。Super-Agent 的 rootless
    // chat-scope adopt 则用独立 sessionId+turnId 收据证明 Worker 已提交输入。
    if (!exactTurnId.startsWith('sa-') || typeof session.sessionId !== 'string' || !session.sessionId.trim()) {
      return false;
    }
    const existingSuperAgent = session.superAgentInputReceipts
      && typeof session.superAgentInputReceipts === 'object'
      && Object.hasOwn(session.superAgentInputReceipts, exactTurnId)
      ? session.superAgentInputReceipts[exactTurnId]
      : undefined;
    if (
      existingSuperAgent?.workerGeneration === workerGeneration
      && shouldRejectReceiptUpdate(existingSuperAgent, committedAtMs, dispatchAttempt)
    ) {
      return false;
    }
    const effectiveCommittedAt = monotonicReceiptCommittedAt(
      existingSuperAgent, committedAt, committedAtMs,
    );
    session.superAgentInputReceipts = buildBoundedReceiptMap(
      session.superAgentInputReceipts,
      exactTurnId,
      {
        committedAt: effectiveCommittedAt,
        workerGeneration,
        ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
      },
    );
    return true;
  }

  const existingReceipt = session.dispatchInputReceipts
    && typeof session.dispatchInputReceipts === 'object'
    && Object.hasOwn(session.dispatchInputReceipts, exactTurnId)
    ? session.dispatchInputReceipts[exactTurnId]
    : undefined;
  if (
    existingReceipt?.workerGeneration === workerGeneration
    && existingReceipt?.rootMessageId === rootMessageId
    && shouldRejectReceiptUpdate(existingReceipt, committedAtMs, dispatchAttempt)
  ) {
    return false;
  }
  const effectiveCommittedAt = monotonicReceiptCommittedAt(
    existingReceipt, committedAt, committedAtMs,
  );
  session.dispatchInputReceipts = buildBoundedReceiptMap(
    session.dispatchInputReceipts,
    exactTurnId,
    {
      rootMessageId,
      committedAt: effectiveCommittedAt,
      workerGeneration,
      ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
    },
  );
  return true;
}

/**
 * Dispatch acceptance waits on receipts keyed by the kickoff's Lark message id
 * (`om_…`), and the kickoff is always posted inside the dispatch topic. Only an
 * unbound Lark message turn whose inbound destination shows it arrived inside a
 * topic keeps the warning. Synthetic turns (scheduled `schedule:…`, recovery,
 * preview runs) and rootless chat-scope turns (p2p, flat group replies, the
 * `om_`-shaped completion-proposal continuation) can never be a kickoff, so a
 * missing receipt for them is expected and only worth a debug line.
 */
export function unboundInputCommitLogLevel(
  turnId: string,
  inbound: { target: SessionReplyTarget; inThread?: boolean },
): 'warn' | 'debug' {
  if (!turnId.trim().startsWith('om_')) return 'debug';
  return inbound.target.mode !== 'plain' || inbound.inThread === true ? 'warn' : 'debug';
}

/**
 * Return the exact local Bot app identities whose persisted session state proves
 * that a dispatch message reached the intended chat/topic after it was sent.
 *
 * A Lark send acknowledgement only proves transport acceptance. This second
 * acknowledgement is deliberately based on the receiver daemon's own session
 * store, and supports both normal thread sessions and regular-group chat-scope
 * sessions that retain the dispatch root as a reply-thread alias.
 */
export function acceptedDispatchBotAppIds(input: {
  sessions: Iterable<DispatchAcceptanceSession>;
  targetAppIds: string[];
  chatId: string;
  threadRootId: string;
  turnId: string;
  notBeforeMs: number;
  isWorkerAlive: (pid: number) => boolean;
  clockSkewMs?: number;
}): string[] {
  const targets = [...new Set(input.targetAppIds.filter(Boolean))];
  if (targets.length === 0) return [];
  const chatId = typeof input.chatId === 'string' ? input.chatId.trim() : '';
  const threadRootId = typeof input.threadRootId === 'string' ? input.threadRootId.trim() : '';
  const turnId = typeof input.turnId === 'string' ? input.turnId.trim() : '';
  if (!chatId || !threadRootId || !turnId || isPrototypeReservedKey(turnId)) return [];
  if (!Number.isFinite(input.notBeforeMs) || input.notBeforeMs < 0) return [];
  const clockSkewMs = input.clockSkewMs ?? 2_000;
  if (!Number.isFinite(clockSkewMs) || clockSkewMs < 0) return [];
  const threshold = input.notBeforeMs - clockSkewMs;
  if (!Number.isFinite(threshold)) return [];

  const targetSet = new Set(targets);
  const accepted = new Set<string>();
  for (const session of input.sessions) {
    const appId = session.larkAppId;
    if (!appId || !targetSet.has(appId) || accepted.has(appId)) continue;
    if (session.status !== 'active' || session.queued === true || session.chatId !== chatId) continue;
    const workerPid = session.pid;
    if (
      typeof workerPid !== 'number'
      || !Number.isSafeInteger(workerPid)
      || workerPid <= 0
    ) continue;
    let workerAlive = false;
    try {
      workerAlive = input.isWorkerAlive(workerPid) === true;
    } catch {
      workerAlive = false;
    }
    if (!workerAlive) continue;
    const workerGeneration = session.workerGeneration;
    if (!Number.isSafeInteger(workerGeneration) || (workerGeneration ?? 0) <= 0) continue;
    const receipts = session.dispatchInputReceipts;
    if (!receipts || typeof receipts !== 'object' || !Object.hasOwn(receipts, turnId)) continue;
    const receipt = receipts[turnId];
    if (!receipt || typeof receipt !== 'object' || receipt.rootMessageId !== threadRootId) continue;
    if (receipt.workerGeneration !== workerGeneration) continue;
    const committedAtMs = Date.parse(receipt.committedAt ?? '');
    if (!Number.isFinite(committedAtMs) || committedAtMs < threshold) continue;
    accepted.add(appId);
  }
  return targets.filter(appId => accepted.has(appId));
}

/**
 * The footgun check shared by `botmux send`'s explicit-mention guard AND its
 * prose `@Name` auto-injection: returns the sub-topic seed if `mentionOpenId` is
 * a dispatched sub-bot in an active topic that is NOT reachable in the current
 * conversation (so @-ing it here would spawn a context-less session), else null.
 *
 * The bot I'm replying to (`quoteTargetSenderOpenId`) and bots in
 * `reachableOpenIds` are reachable right here, so an unrelated older dispatch
 * topic is never recommended for them.
 */
export function offTopicSubBotTopic(input: {
  mentionOpenId: string;
  quoteTargetSenderOpenId?: string;
  reachableOpenIds?: Set<string>;
  chatId: string;
  registry: Record<string, { orchChatId?: string; bots?: string[] }>;
  activeSeeds: Set<string>;
}): string | null {
  if (!input.mentionOpenId
    || input.mentionOpenId === input.quoteTargetSenderOpenId
    || input.reachableOpenIds?.has(input.mentionOpenId)) return null;
  return findSubBotTopic({
    mentionOpenId: input.mentionOpenId,
    chatId: input.chatId,
    registry: input.registry,
    activeSeeds: input.activeSeeds,
  });
}

/**
 * Decide which names of a candidate bot are eligible for prose `@Name`
 * auto-mention injection in `botmux send`.
 *
 * The fan-out bug: a bot writes "@Codex review" in its message; the injector
 * matches each bot by **botName OR cliId**, and the cliId ("codex") is a shared
 * *type* alias — so "@Codex" matches every codex-type bot (Codex分身, Codex二号分身,
 * ttadk(codex), aiden x codex…) and pulls them ALL into the topic, each spawning
 * a session and replying.
 *
 * Fix: the unique `botName` is always eligible (so first-time @-invites still
 * work), but the type-generic `cliId` alias is eligible **only when this bot is
 * actually in the current conversation** (`convoBotAppIds` = bots with an active
 * session in this thread / chat). So "@Codex" resolves to the one codex bot
 * collaborating here, not every same-type bot. `selfAliases` (the sender's own
 * name/cliId) are always excluded.
 */
export function eligibleAutoMentionAliases(input: {
  botName?: string;
  cliId?: string;
  larkAppId?: string;
  selfAliases: Set<string>;
  convoBotAppIds: Set<string>;
}): string[] {
  const out: string[] = [];
  const { botName, cliId, larkAppId, selfAliases, convoBotAppIds } = input;
  if (botName && !selfAliases.has(botName.toLowerCase())) out.push(botName);
  if (
    cliId &&
    !selfAliases.has(cliId.toLowerCase()) &&
    !!larkAppId &&
    convoBotAppIds.has(larkAppId)
  ) {
    out.push(cliId);
  }
  return out;
}

/**
 * Which known peer bots a reply names in prose (`@BotName`), resolved to the
 * sender app's own open_ids. One matcher for every reply channel that has no
 * explicit `--mention`: `botmux send`'s auto-injection and the daemon's
 * zero-injection final card, so the same text @s the same bot either way.
 *
 *   - Code (inline spans, fenced blocks) is not scanned: a quoted `@Bot` is an
 *     example, not a handoff.
 *   - Boundary: the lookbehind blocks only ASCII word chars (`user@Claude` is
 *     rejected, a CJK-prefixed `看看@CoCo` is accepted); the lookahead blocks
 *     any Unicode letter/digit (`@Claude2` / `@Claude分身` are not `Claude`).
 *     A non-letter separator (`@Claude-Code`) can still match a shorter name
 *     too; the inline rewrite (applyInlineMentions) binds it to the longer one.
 *   - Lark open_ids are per-app scoped, so only the sender's cross-ref counts.
 *     The target's self-reported `botOpenId` is the wrong scope; a named bot
 *     without a cross-ref entry is returned in `unresolved`, never guessed.
 */
export function resolveProseBotMentions(input: {
  text: string;
  botEntries: readonly BotMentionEntry[];
  crossRef: Readonly<Record<string, string>>;
  selfAppId: string;
  /** Bots with an active session in this conversation; only they may be
   *  named by their type-generic cliId alias (see eligibleAutoMentionAliases). */
  convoBotAppIds: Set<string>;
  /** open_ids already addressed explicitly; not returned again. */
  alreadyMentioned?: Iterable<string>;
}): { mentions: Array<Required<OutgoingMention>>; unresolved: string[] } {
  const textForBotScan = stripCodeSpans(input.text);
  const validEntries = Array.isArray(input.botEntries)
    ? input.botEntries.filter((entry): entry is BotMentionEntry => !!entry && typeof entry === 'object')
    : [];
  const selfAliases = new Set(
    validEntries
      .filter(entry => entry.larkAppId === input.selfAppId)
      .flatMap(entry => [entry.botName, entry.cliId])
      .filter((name): name is string => !!name)
      .map(name => name.toLowerCase()),
  );
  type MentionCandidate = {
    start: number;
    end: number;
    matchName: string;
    entry: BotMentionEntry;
    appKey: string;
    isSelf: boolean;
  };
  const candidates: MentionCandidate[] = [];
  validEntries.forEach((entry, index) => {
    if (!entry.botName) return;
    const isSelf = entry.larkAppId === input.selfAppId;
    // Self never emits, but its display name still participates in ambiguity
    // at the same text position (e.g. Unicode-equivalent self/peer names).
    const names = isSelf
      ? [entry.botName]
      : eligibleAutoMentionAliases({
          botName: entry.botName,
          cliId: entry.cliId ?? undefined,
          larkAppId: entry.larkAppId ?? undefined,
          selfAliases,
          convoBotAppIds: input.convoBotAppIds,
        });
    const appKey = entry.larkAppId ? `app:${entry.larkAppId}` : `anon:${index}`;
    for (const name of names) {
      const pattern = new RegExp(`(?<![A-Za-z0-9_])@${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`, 'giu');
      for (const match of textForBotScan.matchAll(pattern)) {
        const start = match.index ?? 0;
        candidates.push({
          start,
          end: start + match[0].length,
          matchName: name,
          entry,
          appKey,
          isSelf,
        });
      }
    }
  });

  const groups = new Map<number, MentionCandidate[]>();
  for (const candidate of candidates) {
    const group = groups.get(candidate.start);
    if (group) group.push(candidate);
    else groups.set(candidate.start, [candidate]);
  }

  const mentioned = new Set(input.alreadyMentioned);
  const mentions: Array<Required<OutgoingMention>> = [];
  const unresolved: string[] = [];
  const unresolvedSet = new Set<string>();
  for (const start of [...groups.keys()].sort((a, b) => a - b)) {
    const group = groups.get(start)!;
    // A shorter prefix can match before a longer name (`@Claude-Code` also
    // matches `@Claude`). Keep only the longest alias at this position; an
    // ambiguous longest match must not fall back to that short prefix.
    const maxEnd = Math.max(...group.map(candidate => candidate.end));
    const longest = group.filter(candidate => candidate.end === maxEnd);
    const appIds = new Set(longest.map(candidate => candidate.appKey));
    if (appIds.size > 1) {
      // Ambiguity is local to this mention position. Another position can
      // name the same app by a unique alias and must still resolve.
      for (const candidate of longest) {
        if (candidate.isSelf) continue;
        const name = candidate.matchName;
        if (!unresolvedSet.has(name)) {
          unresolvedSet.add(name);
          unresolved.push(name);
        }
      }
      continue;
    }

    const chosen = longest[0]!;
    if (chosen.isSelf) continue;
    const senderScopedId = readOwnValidMentionOpenId(input.crossRef, chosen.entry.botName!);
    if (!senderScopedId) {
      const name = chosen.matchName;
      if (!unresolvedSet.has(name)) {
        unresolvedSet.add(name);
        unresolved.push(name);
      }
      continue;
    }
    if (mentioned.has(senderScopedId)) continue;
    mentions.push({ open_id: senderScopedId, name: chosen.entry.botName! });
    mentioned.add(senderScopedId);
  }
  return { mentions, unresolved };
}

/** 派发落帖失败时给调用方看的一行原因：错误码之外带上 daemon 回传的 detail，
 *  否则 `dispatch_delivery_failed` 这类兜底码看不出真实原因。 */
export function dispatchDeliveryFailure(result: unknown, status: number): string {
  const body = (result && typeof result === 'object' ? result : {}) as { error?: unknown; detail?: unknown };
  const code = sanitizeSingleLineFailureText(body.error, 120) || String(status);
  const detail = sanitizeSingleLineFailureText(body.detail, 300);
  return `dispatch delivery failed: ${code}${detail && detail !== code ? ` (${detail})` : ''}`;
}
