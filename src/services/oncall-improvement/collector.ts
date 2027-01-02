import type { BotConfig } from '../../bot-registry.js';
import { validateOncallTraceDir, withStoredOncallTrace } from '../oncall-trace.js';
import { readTraceSummary } from '../oncall-trace-report.js';
import { buildSafeInsightConversation } from '../insight/report.js';
import { evaluateOwnerGroupFollowFilter, type OwnerGroupFollowConfig } from '../owner-group-follow-policy.js';
import { listOwnerFollowChatItems, ownerFollowChatPages } from '../owner-group-follow-runtime.js';
import type { ProtectedResultStore } from '../protected-result-store.js';
import { messageMentionsBot, isPlaceholderOnlyText } from '../../im/lark/message-parser.js';
import { extractInteractiveCardReplyText, isSuppressedCardElement } from '../../im/lark/card-reply-text.js';
import { IMPROVEMENT_ANALYZER_INPUT_LIMIT, REVIEW_ENVELOPE_BYTES, improvementEvidenceJson } from './input-budget.js';
import type { Session } from '../../types.js';
import type { SessionTurnReply } from '../session-turns.js';
import { sha256, type EvidenceRef, type ImprovementCoverage } from './store.js';
import { cleanEvidenceText, evidenceText } from '../insight/evidence-text.js';

export { evidenceText };

export type Evidence = EvidenceRef & { text: string; context?: true; archivedTrace?: true };
export type ReadLark = (resource: 'messages' | 'message' | 'chats', parameters: URLSearchParams) => Promise<any>;
const groupId = /^oc_[\w-]+$/;
const messageId = /^om_[\w-]+$/;
const threadId = /^omt_[\w-]+$/;

const historyPermissionErrors = new Set([99991672, 99991677, 99991679, 230027]);

function historyGap(error: unknown, fallback: string): string {
  return error instanceof Error && ['history_permission_denied', 'bot_not_in_chat'].includes(error.message)
    ? error.message : fallback;
}

// Keep the existing page safety bound while allowing every eligible group on those pages.
export const IMPROVEMENT_CHAT_EXPANSION_PAGE_LIMIT = 100;

// Long bot conclusions (final card replies or `botmux send` text) exceed the
// single-evidence cap. Split them into a bounded number of chunks instead of
// raising the cap or shipping unbounded text to the analyzer.
const EVIDENCE_CHUNK_CHARS = 1200;
const MAX_EVIDENCE_CHUNKS = 4;
function codePointSafeCut(text: string, cut: number): number {
  if (cut <= 0 || cut >= text.length) return cut;
  const code = text.charCodeAt(cut - 1);
  return code >= 0xd800 && code <= 0xdbff ? cut - 1 : cut;
}

function evidenceChunks(raw: string): { chunks: string[]; truncated: boolean } {
  const all: string[] = [];
  let rest = raw;
  while (rest) {
    if (rest.length <= EVIDENCE_CHUNK_CHARS) { all.push(rest); break; }
    let cut = rest.lastIndexOf('\n', EVIDENCE_CHUNK_CHARS);
    if (cut < EVIDENCE_CHUNK_CHARS / 2) cut = EVIDENCE_CHUNK_CHARS;
    cut = codePointSafeCut(rest, cut);
    all.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (all.length <= MAX_EVIDENCE_CHUNKS) return { chunks: all, truncated: false };
  // Long conclusions often end with the verdict; keep both ends instead of
  // dropping the tail.
  const head = Math.ceil(MAX_EVIDENCE_CHUNKS / 2);
  return { chunks: [...all.slice(0, head), ...all.slice(-(MAX_EVIDENCE_CHUNKS - head))], truncated: true };
}

const CARD_TEXT_LIMIT = 64_000;
const MAX_CARD_NODES = 5_000;
const CARD_JSON_LIMIT = 256_000;
function cardText(body: any): string {
  const parts: string[] = [];
  let size = 0;
  let nodes = 0;
  const push = (value: unknown) => {
    if (typeof value !== 'string' || size >= CARD_TEXT_LIMIT) return;
    const piece = value.trim();
    if (!piece) return;
    const clipped = piece.slice(0, CARD_TEXT_LIMIT - size);
    parts.push(clipped);
    size += clipped.length + 1;
  };
  const walk = (node: any, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 16 || size >= CARD_TEXT_LIMIT || nodes >= MAX_CARD_NODES) return;
    if (Array.isArray(node)) { for (const child of node) walk(child, depth + 1); return; }
    nodes++;
    if (isSuppressedCardElement(node)) return;
    if (['action', 'button', 'img', 'hr', 'at', 'person', 'select_static', 'input', 'form'].includes(node.tag)) return;
    if (typeof node.content === 'string') push(node.content);
    if (typeof node.text === 'string') push(node.text);
    else if (node.text && typeof node.text === 'object' && typeof node.text.content === 'string') push(node.text.content);
    if (typeof node.title === 'string') push(node.title);
    else if (node.title && typeof node.title === 'object' && typeof node.title.content === 'string') push(node.title.content);
    if (typeof node.subtitle === 'string') push(node.subtitle);
    if (typeof node.display_name === 'string') push(node.display_name);
    if (node.i18n_elements && typeof node.i18n_elements === 'object') {
      const localized = node.i18n_elements.zh_cn ?? node.i18n_elements.en_us
        ?? Object.values(node.i18n_elements)[0];
      walk(localized, depth + 1);
    }
    if (Array.isArray(node.rows)) {
      for (const row of node.rows) {
        if (row && typeof row === 'object') {
          for (const value of Object.values(row)) {
            if (typeof value === 'string') push(value);
            else walk(value, depth + 1);
          }
        }
      }
    }
    walk(node.fields, depth + 1);
    walk(node.columns, depth + 1);
    walk(node.elements, depth + 1);
    walk(node.body, depth + 1);
  };
  walk(body?.header, 0);
  walk(body?.body, 0);
  walk(body?.elements, 0);
  // Template cards carry their rendered conclusion in `data.template_variable`
  // rather than header/elements; walk the bounded variable tree for text leaves
  // while skipping interactive controls and template metadata.
  const skipTemplateKeys = new Set([
    'actions', 'url', 'href', 'img_key', 'file_key', 'image_key', 'template_id',
    'tag', 'element_id', 'action_id',
  ]);
  const walkTemplateValue = (value: unknown, depth: number) => {
    if (depth > 16 || size >= CARD_TEXT_LIMIT || nodes >= MAX_CARD_NODES) return;
    if (typeof value === 'string') { push(value); return; }
    if (Array.isArray(value)) {
      for (const child of value) {
        if (nodes >= MAX_CARD_NODES) break;
        walkTemplateValue(child, depth + 1);
      }
      return;
    }
    if (!value || typeof value !== 'object') return;
    nodes++;
    if (isSuppressedCardElement(value as Record<string, unknown>)) return;
    const tag = (value as { tag?: unknown }).tag;
    if (typeof tag === 'string' && CARD_UI_TAGS.has(tag)) return;
    for (const [key, child] of Object.entries(value)) {
      if (skipTemplateKeys.has(key)) continue;
      walkTemplateValue(child, depth + 1);
    }
  };
  const templateVariables = body?.data?.template_variable;
  if (templateVariables && typeof templateVariables === 'object') walkTemplateValue(templateVariables, 0);
  return parts.join('\n');
}

const CARD_UI_TAGS = new Set(['action', 'button', 'img', 'hr', 'at', 'person', 'select_static', 'multi_select_static', 'overflow', 'input', 'form']);
/** Drop interactive controls before reusing the renderer's text extractor:
 *  button labels and form chrome are UI, not conclusion evidence. */
function stripCardControls(root: unknown): unknown {
  let nodes = 0;
  const prune = (node: any, depth: number): any => {
    if (!node || typeof node !== 'object' || depth > 16 || nodes >= MAX_CARD_NODES) return node;
    nodes++;
    if (Array.isArray(node)) {
      const out: unknown[] = [];
      for (const child of node) {
        if (nodes >= MAX_CARD_NODES) break;
        if (child && typeof child === 'object' && !Array.isArray(child) && CARD_UI_TAGS.has(child.tag)) continue;
        out.push(prune(child, depth + 1));
      }
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(node)) {
      if (key === 'actions' && typeof node.tag === 'string') continue;
      out[key] = prune(node[key], depth + 1);
    }
    return out;
  };
  return prune(root, 0);
}

function messageText(message: any): string {
  if (message.deleted || !['text', 'post', 'interactive'].includes(message.msg_type) || typeof message.body?.content !== 'string') return '';
  const content = message.body.content;
  if (content.length > (message.msg_type === 'interactive' ? CARD_JSON_LIMIT : 40_000)) return '';
  try {
    const body = JSON.parse(content);
    if (message.msg_type === 'text') return typeof body.text === 'string' ? body.text : '';
    if (message.msg_type === 'interactive') {
      // Reuse the renderer's extractor for placeholder/UI-card filtering and
      // table/i18n support; fall back to the bounded walker for template cards
      // or shapes the renderer does not recognize.
      const extracted = extractInteractiveCardReplyText(stripCardControls(body));
      if (extracted) return extracted.slice(0, CARD_TEXT_LIMIT);
      const fallback = cardText(body).slice(0, CARD_TEXT_LIMIT);
      return fallback && !isPlaceholderOnlyText(fallback) ? fallback : '';
    }
    const post = body.content ? body : body.zh_cn ?? body.en_us;
    if (!Array.isArray(post?.content)) return '';
    return post.content.flatMap((line: unknown) => Array.isArray(line) ? line.flatMap(part =>
      part?.tag === 'text' && typeof part.text === 'string' ? [part.text] : []) : []).join(' ');
  } catch { return ''; }
}

function isSessionInScope(session: Session, appId: string, owner: string): boolean {
  if (session.larkAppId !== appId) return false;
  if (session.assistantOwnerOpenId && session.assistantOwnerOpenId !== owner) return false;
  const principal = session.assistantOwnerOpenId ?? session.ownerOpenId;
  if (session.chatType !== 'group' || session.headless && !session.headless.boundChatId) return principal === owner;
  return true;
}

function sessionConversation(session: Session, from: number, to: number, traeHome?: string) {
  return buildSafeInsightConversation({ sessionId: session.sessionId, larkAppId: session.larkAppId,
    cliId: session.cliLaunchSnapshot?.cliId ?? session.cliId, cliSessionId: session.cliSessionId, cwd: session.workingDir,
    ...(session.backendType ? { backendType: session.backendType } : {}),
    ...(traeHome ? { traeHome } : {}) },
  // Signal-first bounded selection: every turn keeps its prompt, errors and
  // latest tool events, so long turns do not push earlier failures out.
  { limit: 200, turnAware: true, activityWindow: { from, to, contextTurns: 2 }, evidenceMode: true });
}

export type ImprovementExpansion = OwnerGroupFollowConfig | { kind: 'all'; excludeChatIds?: string[] };

type ChatSource = 'oncall' | 'expansion';
type ChatCandidate = [chatId: string, source: ChatSource, name?: string];

export async function* improvementChatCandidates(
  groups: string[], expansion: ImprovementExpansion | undefined, read: ReadLark, signal: AbortSignal,
  onExpansionFailure: () => void, onTruncation?: () => void,
): AsyncGenerator<ChatCandidate> {
  const bound = new Set(groups.filter(id => groupId.test(id)));
  for (const chatId of bound) yield [chatId, 'oncall'];
  if (!expansion || (!('kind' in expansion) && !expansion.includeRules?.length)) return;
  const broad = 'kind' in expansion;
  const page = (cursor?: string) => {
    signal.throwIfAborted();
    return read('chats', new URLSearchParams({ page_size: '100', ...(broad ? { sort_type: 'ByActiveTimeDesc' } : {}), ...(cursor ? { page_token: cursor } : {}) }));
  };
  const paging = { maxPages: IMPROVEMENT_CHAT_EXPANSION_PAGE_LIMIT, signal };
  try {
    if (broad) {
      const excluded = new Set(expansion.excludeChatIds);
      let pages = 0;
      for await (const { chats, hasMore } of ownerFollowChatPages(page, paging)) {
        for (const chat of chats) {
          if (!bound.has(chat.chatId) && !excluded.has(chat.chatId)) yield [chat.chatId, 'expansion', chat.name];
        }
        if (++pages === paging.maxPages && hasMore) {
          onTruncation?.();
          return;
        }
      }
      return;
    }
    for (const chat of await listOwnerFollowChatItems(page, paging)) {
      if (!bound.has(chat.chatId) && evaluateOwnerGroupFollowFilter(expansion, chat).matched) {
        yield [chat.chatId, 'expansion', chat.name];
      }
    }
  } catch {
    signal.throwIfAborted();
    onExpansionFailure();
  }
}

interface ChatHistoryInput {
  from: number;
  to: number;
  read: ReadLark;
  signal: AbortSignal;
}

interface HistoryItem { item: any; at: number }
interface HistoryState {
  cursor?: string;
  cursors: Set<string>;
  pages: number;
  done: boolean;
}
function newHistoryState(): HistoryState { return { cursors: new Set<string>(), pages: 0, done: false }; }

async function* historyPages(input: ChatHistoryInput, chatId: string, maxPages: number,
  takeRead: () => boolean, state: HistoryState, thread?: string): AsyncGenerator<HistoryItem[]> {
  while (!state.done && state.pages < maxPages) {
    input.signal.throwIfAborted();
    if (!takeRead()) { state.done = true; return; }
    const params = new URLSearchParams({ container_id_type: thread ? 'thread' : 'chat',
      container_id: thread ?? chatId, sort_type: 'ByCreateTimeDesc', page_size: '50' });
    if (!thread) {
      params.set('start_time', String(Math.floor(input.from / 1000)));
      params.set('end_time', String(Math.ceil(input.to / 1000)));
    }
    if (state.cursor) params.set('page_token', state.cursor);
    const response = await input.read('messages', params);
    input.signal.throwIfAborted();
    if (response.code === 230002) throw new Error('bot_not_in_chat');
    if (historyPermissionErrors.has(response.code)) throw new Error('history_permission_denied');
    if (response.code !== 0 || !Array.isArray(response.data?.items)) throw new Error('history_unavailable');
    const items: HistoryItem[] = [];
    let passedWindow = false;
    for (const raw of response.data.items) {
      if (!raw || (raw.chat_id != null && raw.chat_id !== chatId) || !messageId.test(raw.message_id ?? '')) continue;
      const at = Number(raw.create_time);
      if (!Number.isSafeInteger(at)) continue;
      if (at < input.from) { passedWindow = true; continue; }
      if (at > input.to) continue;
      items.push({ item: raw, at });
    }
    if (passedWindow || response.data.has_more === false) state.done = true;
    else {
      const cursor = response.data.page_token;
      if (typeof cursor !== 'string' || !cursor || state.cursors.has(cursor)) throw new Error('history_pagination_invalid');
      state.cursor = cursor;
      state.cursors.add(cursor);
    }
    state.pages++;
    yield items;
  }
}

async function* historyMessages(input: ChatHistoryInput, chatId: string, maxPages: number,
  onTruncation: () => void, takeRead: () => boolean, thread?: string) {
  const state = newHistoryState();
  for await (const items of historyPages(input, chatId, maxPages, takeRead, state, thread)) {
    for (const item of items) yield item;
  }
  if (state.pages >= maxPages && !state.done) onTruncation();
}

interface DirectoryEntry {
  chatId: string;
  name: string;
  messageCount: number;
  botMentions: number;
  repliesToBot: number;
  snippets: string[];
}

function directoryPayload(entries: DirectoryEntry[]) {
  const prefix = '{"chats":[';
  const suffix = ']}';
  const json: string[] = [];
  const shown = new Set<string>();
  let bytes = Buffer.byteLength(prefix + suffix);
  entries.sort((a, b) => (b.botMentions + b.repliesToBot) - (a.botMentions + a.repliesToBot)
    || b.messageCount - a.messageCount);
  for (const entry of entries) {
    const serialized = JSON.stringify(entry);
    const size = Buffer.byteLength(serialized) + Number(json.length > 0);
    if (bytes + size > IMPROVEMENT_ANALYZER_INPUT_LIMIT) break;
    json.push(serialized);
    shown.add(entry.chatId);
    bytes += size;
  }
  return { payload: prefix + json.join(',') + suffix, shown };
}

type ChatReadInput = ChatHistoryInput & { protection: Pick<ProtectedResultStore, 'redactMessage'> };
const threadScanLimit = 8;

async function includeOlderThreads(input: ChatReadInput, chatId: string, roots: readonly string[],
  threads: Set<string>, gap: (reason: string) => void, onTruncation: () => void,
  takeRead: () => boolean, onRoot?: (item: any) => void) {
  for (const root of roots) {
    if (threads.size >= threadScanLimit) { onTruncation(); break; }
    if (!takeRead()) break;
    try {
      const detail = await input.read('message', new URLSearchParams({ message_id: root }));
      const item = detail?.code === 0 && Array.isArray(detail.data?.items)
        ? detail.data.items.map((raw: unknown) => input.protection.redactMessage(raw, chatId))
          .find((entry: any) => entry?.message_id === root && (entry.chat_id == null || entry.chat_id === chatId)) : undefined;
      if (!item) throw new Error('thread_root_unavailable');
      onRoot?.(item);
      if (threadId.test(item.thread_id ?? '')) threads.add(item.thread_id);
    } catch {
      input.signal.throwIfAborted();
      gap('thread_root_unavailable');
    }
  }
  if (threads.size > threadScanLimit) onTruncation();
  return [...threads].slice(0, threadScanLimit);
}

async function summarizeChat(input: ChatReadInput & { appId: string; botOpenId?: string },
  chatId: string, name: string | undefined, roots: readonly string[],
  gap: (reason: string) => void, onTruncation: () => void, takeDirectoryRead: () => boolean): Promise<DirectoryEntry | undefined> {
  // Directory construction needs only a representative sample, not a second
  // full-history scan. This local cap also covers thread-root detail requests.
  let directoryReadsLeft = 3;
  const takeRead = () => {
    if (directoryReadsLeft <= 0) { onTruncation(); return false; }
    if (!takeDirectoryRead()) return false;
    directoryReadsLeft--;
    return true;
  };
  const seen = new Set<string>();
  const botMessages = new Set<string>();
  const replies = new Map<string, number>();
  const recent: string[] = [];
  const mentioned: string[] = [];
  const snippetCount = 3;
  let botMentions = 0;
  const threads = new Set<string>();
  function isBotMessage(item: any): boolean {
    const sender = item.sender?.id;
    const senderId = typeof sender === 'string' ? sender : sender?.open_id ?? sender?.app_id;
    return !!senderId && (senderId === input.appId || senderId === input.botOpenId);
  }
  function sample(item: any) {
    if (item.deleted || seen.has(item.message_id)) return;
    seen.add(item.message_id);
    if (isBotMessage(item)) botMessages.add(item.message_id);
    else {
      const parent = item.parent_id || item.root_id;
      if (messageId.test(parent ?? '') && parent !== item.message_id) replies.set(parent, (replies.get(parent) ?? 0) + 1);
    }
    const mention = messageMentionsBot({ ...item, mentions: Array.isArray(item.mentions) ? item.mentions : [] }, input.appId, input.botOpenId);
    if (mention) botMentions++;
    const samples = mention ? mentioned : recent;
    if (samples.length < snippetCount && ['text', 'post', 'interactive'].includes(item.msg_type)) {
      const redacted = input.protection.redactMessage(item, chatId);
      const text = redacted && evidenceText(messageText(redacted)).slice(0, 200);
      if (text) samples.push(text);
    }
  }
  for await (const { item } of historyMessages(input, chatId, IMPROVEMENT_CHAT_EXPANSION_PAGE_LIMIT, onTruncation, takeRead)) {
    if (threadId.test(item.thread_id ?? '')) threads.add(item.thread_id);
    sample(item);
  }
  const threadIds = await includeOlderThreads(input, chatId, roots, threads, gap, onTruncation, takeRead, root => {
    if (isBotMessage(root)) botMessages.add(root.message_id);
  });
  for (const thread of threadIds) {
    try {
      for await (const { item } of historyMessages(input, chatId, IMPROVEMENT_CHAT_EXPANSION_PAGE_LIMIT, onTruncation, takeRead, thread)) {
        sample(item);
      }
    } catch (error) {
      input.signal.throwIfAborted();
      gap(historyGap(error, 'thread_unavailable'));
    }
  }
  if (!seen.size) return undefined;
  let repliesToBot = 0;
  for (const id of botMessages) repliesToBot += replies.get(id) ?? 0;
  return { chatId, name: evidenceText(name ?? '') || chatId, messageCount: seen.size, botMentions, repliesToBot,
    snippets: [...new Set([...mentioned, ...recent])].slice(0, snippetCount) };
}

export async function collectImprovementEvidence(input: {
  appId: string; botOpenId?: string; owner: string; from: number; to: number; groups: string[]; sessions: Session[];
  expansion?: ImprovementExpansion; read: ReadLark; readChats?: ReadLark; readFallback?: ReadLark; signal: AbortSignal;
  protection: Pick<ProtectedResultStore, 'redactMessage' | 'sessionHasProtection'>;
  selectExpansionChats?: (payload: string) => Promise<unknown[] | undefined>;
  conversation?: typeof sessionConversation;
  /** Latest persisted final replies for a session in [from, to]; bounded by the implementation.
   *  May report overflow when more eligible finals exist beyond the returned window. */
  sessionReplies?: (sessionId: string, from: number, to: number) =>
    SessionTurnReply[] | { replies: SessionTurnReply[]; truncated?: boolean };
  /** Live daemon-attested TraeX homes; persisted-only runs omit this and retain
   *  the ordinary best-effort current-config fallback. */
  traeHomes?: ReadonlyMap<string, string>;
  traceBot?: BotConfig;
}): Promise<{ evidence: Evidence[]; coverage: ImprovementCoverage }> {
  const coverage: ImprovementCoverage = { chatsRead: 0, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false };
  type SizedEvidence = { entry: Evidence; bytes: number; order: number };
  const selectedEvidence: SizedEvidence[] = [];
  const otherEvidence: SizedEvidence[] = [];
  const groupsWithEvidence = new Set<string>();
  const seen = new Set<string>();
  const names = new Map<string, string>();
  const gaps = new Map<string, Set<string>>();
  function gap(chatId: string, reason: string) {
    const reasons = gaps.get(chatId) ?? new Set<string>();
    if (reasons.has(reason)) return;
    reasons.add(reason);
    gaps.set(chatId, reasons);
    const name = names.get(chatId);
    coverage.chatsSkipped.push({ chatId, reason, ...(name && name !== chatId ? { name } : {}) });
  }
  function truncateChat(chatId: string, reason: string) {
    coverage.truncated = true;
    if (chatId || reason === 'directory_scan_limit') gap(chatId, reason);
  }
  // Each item is charged for its JSON plus a comma, except the first item.
  const budget = IMPROVEMENT_ANALYZER_INPUT_LIMIT - REVIEW_ENVELOPE_BYTES + 1;
  let anchorBytes = 0;
  let otherBytes = 0;
  let order = 0;
  function sizeEvidence(ref: Omit<EvidenceRef, 'id'>, identity: string, raw: string, context?: true): SizedEvidence | undefined {
    if (seen.has(identity)) return;
    const text = evidenceText(raw);
    if (!text) return;
    const entry = { ...ref, id: sha256(identity).slice(0, 24), text, ...(context ? { context } : {}) };
    return { entry, bytes: Buffer.byteLength(improvementEvidenceJson(entry)) + 1, order: order++ };
  }

  const addedMessageIds = new Set<string>();
  // Every sized item added under a messageId, so a session copy added before
  // the group scan can be promoted to that group's anchor slot when the group
  // message turns out to be the same Lark message.
  const messageIdItems = new Map<string, SizedEvidence[]>();
  function add(ref: Omit<EvidenceRef, 'id'>, identity: string, raw: string, context?: true) {
    if (seen.has(identity)) return;
    if (ref.messageId && addedMessageIds.has(ref.messageId)) {
      if (ref.chatId && !groupsWithEvidence.has(ref.chatId)) {
        const items = messageIdItems.get(ref.messageId) ?? [];
        // Only promote copies still in the non-anchor pool: an item already
        // anchoring another chat must not move out of its own slot.
        if (items.length && items.every(item => otherEvidence.includes(item))) {
          const promotedItems = items.map(item => {
            const entry: Evidence = { ...item.entry, source: ref.source, at: ref.at, chatId: ref.chatId,
              ...(ref.threadId ? { threadId: ref.threadId } : {}) };
            delete entry.sessionId;
            delete entry.turnIndex;
            delete entry.context;
            return { item, entry, bytes: Buffer.byteLength(improvementEvidenceJson(entry)) + 1 };
          });
          const promotedTotal = promotedItems.reduce((sum, row) => sum + row.bytes, 0);
          if (anchorBytes + promotedTotal > budget) { truncateChat(ref.chatId, 'evidence_budget'); return; }
          for (const { item, entry, bytes } of promotedItems) {
            const index = otherEvidence.indexOf(item);
            if (index !== -1) otherEvidence.splice(index, 1);
            otherBytes -= item.bytes;
            item.entry = entry;
            item.bytes = bytes;
            selectedEvidence.push(item);
          }
          anchorBytes += promotedTotal;
          groupsWithEvidence.add(ref.chatId);
        }
      }
      return;
    }
    const { chunks, truncated } = evidenceChunks(cleanEvidenceText(raw));
    if (!chunks.length) return;
    if (truncated) coverage.truncated = true;
    for (let index = 0; index < chunks.length; index++) {
      const chunkIdentity = chunks.length > 1 ? `${identity}#${index}` : identity;
      const item = sizeEvidence(ref, chunkIdentity, chunks[index]!, context);
      if (!item) continue;
      const { bytes } = item;
      const chatId = ref.chatId;
      if (chatId && !groupsWithEvidence.has(chatId)) {
        if (anchorBytes + bytes > budget) { truncateChat(chatId, 'evidence_budget'); return; }
        anchorBytes += bytes;
        selectedEvidence.push(item);
        groupsWithEvidence.add(chatId);
      } else {
        if (otherBytes + bytes > budget) { truncateChat(chatId ?? '', 'evidence_budget'); return; }
        otherBytes += bytes;
        otherEvidence.push(item);
      }
      seen.add(chunkIdentity);
      if (ref.messageId) {
        const items = messageIdItems.get(ref.messageId) ?? [];
        items.push(item);
        messageIdItems.set(ref.messageId, items);
        addedMessageIds.add(ref.messageId);
      }
    }
    seen.add(identity);
  }
  const chats = new Map<string, ChatSource>();
  const candidates: Array<{ chatId: string; name?: string }> = [];
  const chatReaders = new Map<string, ReadLark>();
  function readerFor(chatId: string, source: ChatSource): ReadLark {
    const cached = chatReaders.get(chatId);
    if (cached) return cached;
    let useFallback = false;
    const reader: ReadLark = async (resource, parameters) => {
      if (resource === 'chats') return (input.readChats ?? input.read)(resource, parameters);
      if (useFallback && input.readFallback) return input.readFallback(resource, parameters);
      const response = await input.read(resource, parameters);
      // A legacy owner grant is only a compatibility fallback for expansion
      // groups the Bot has not joined. Bound Oncall groups always stay on the
      // Bot identity so their setup problems remain visible.
      if (source === 'expansion' && input.readFallback && response?.code === 230002) {
        useFallback = true;
        return input.readFallback(resource, parameters);
      }
      return response;
    };
    chatReaders.set(chatId, reader);
    return reader;
  }
  for await (const [chatId, source, name] of improvementChatCandidates(input.groups, input.expansion,
    input.readChats ?? input.read, input.signal,
    () => gap('', 'expansion_list_unavailable'), () => truncateChat('', 'directory_scan_limit'))) {
    if (source === 'oncall') chats.set(chatId, source);
    else {
      candidates.push({ chatId, name });
      if (name) names.set(chatId, evidenceText(name).slice(0, 200));
    }
  }

  const available = new Set([...chats.keys(), ...candidates.map(candidate => candidate.chatId)]);
  const scopedSessions = input.sessions.filter(s => isSessionInScope(s, input.appId, input.owner))
    .sort((a, b) => (b.lastMessageAt ?? b.createdAt ?? '').localeCompare(a.lastMessageAt ?? a.createdAt ?? ''));
  const oldRoots = new Map<string, string[]>();
  for (const session of scopedSessions) {
    // Current replies can live under roots created before the window.
    if (session.chatType !== 'group' || session.scope === 'chat' || !available.has(session.chatId)
      || !messageId.test(session.rootMessageId ?? '') || Date.parse(session.createdAt) >= input.from) continue;
    const roots = oldRoots.get(session.chatId) ?? [];
    if (roots.includes(session.rootMessageId)) continue;
    if (roots.length >= threadScanLimit) truncateChat(session.chatId, 'history_scan_limit');
    else {
      roots.push(session.rootMessageId);
      oldRoots.set(session.chatId, roots);
    }
  }
  // Keep the shared Lark request budget and reserve enough first pages for
  // explicit bindings and every eligible expansion group selected for review.
  const readBudget = 512;
  const selectionLimit = Math.max(0, Math.min(24, readBudget - chats.size));
  const reservedAnchorReads = Math.min(chats.size, readBudget) + (candidates.length ? selectionLimit : 0);
  let readsLeft = readBudget;
  function takeRead() {
    if (!readsLeft) return false;
    readsLeft--;
    return true;
  }
  if (candidates.length) {
    // Limit in-flight Lark requests, not the number of groups in the directory.
    const directory = new Array<DirectoryEntry | undefined>(candidates.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(candidates.length, 6) }, async () => {
      while (next < candidates.length) {
        const index = next++;
        const { chatId, name } = candidates[index]!;
        try {
          directory[index] = await summarizeChat({ ...input, read: readerFor(chatId, 'expansion') }, chatId, name, oldRoots.get(chatId) ?? [],
            reason => gap(chatId, reason), () => truncateChat(chatId, 'directory_sample_limit'), () => {
              if (readsLeft > reservedAnchorReads && takeRead()) return true;
              truncateChat(chatId, 'directory_read_budget');
              return false;
            });
        } catch (error) {
          input.signal.throwIfAborted();
          gap(chatId, historyGap(error, 'history_unavailable'));
        }
      }
    }));
    const active = directory.filter(entry => entry !== undefined);
    const { payload, shown } = directoryPayload(active);
    const selection: NonNullable<ImprovementCoverage['expansionDirectory']> = coverage.expansionDirectory = { active: active.length, shown: shown.size, selected: 0 };
    for (const entry of active) {
      if (!shown.has(entry.chatId)) truncateChat(entry.chatId, 'directory_budget');
    }
    if (shown.size && input.selectExpansionChats) {
      const picked = await input.selectExpansionChats(payload);
      input.signal.throwIfAborted();
      if (!picked) gap('', 'expansion_selection_unavailable');
      const pickedIds = new Set<string>();
      for (const chatId of picked ?? []) {
        if (typeof chatId !== 'string' || !shown.has(chatId) || pickedIds.has(chatId)) continue;
        pickedIds.add(chatId);
        if (selection.selected >= selectionLimit) {
          truncateChat(chatId, 'expansion_selection_limit');
          continue;
        }
        chats.set(chatId, 'expansion');
        selection.selected++;
      }
      if (pickedIds.size > selection.selected) selection.picked = pickedIds.size;
      for (const chatId of shown) {
        if (!pickedIds.has(chatId)) gap(chatId, picked ? 'not_selected' : 'selection_unavailable');
      }
    }
  }

  function groupBudgetSpent(chatId: string, source: ChatSource): boolean {
    const minBytes = Buffer.byteLength(improvementEvidenceJson({ id: '0'.repeat(24), text: 'x', at: 0, source })) + 1;
    return groupsWithEvidence.has(chatId) && anchorBytes + otherBytes + minBytes > budget;
  }

  interface ChatScan { history: HistoryState; threads: Set<string> }
  const takeChatRead = (chatId: string) => {
    if (takeRead()) return true;
    truncateChat(chatId, 'history_read_budget');
    return false;
  };

  async function scan(chatId: string, source: ChatSource, thread?: string,
    scanState: ChatScan = { history: newHistoryState(), threads: new Set<string>() }, maxPages = IMPROVEMENT_CHAT_EXPANSION_PAGE_LIMIT) {
    const { history, threads } = scanState;
    const chatInput = { ...input, read: readerFor(chatId, source) };
    for await (const items of historyPages(chatInput, chatId, maxPages, () => takeChatRead(chatId), history, thread)) {
      for (const { item: raw, at } of items) {
        const item = input.protection.redactMessage(raw, chatId);
        if (!item) continue;
        if (!thread && threadId.test(item.thread_id ?? '')) threads.add(item.thread_id);
        add({ source, at, chatId, messageId: item.message_id, ...(threadId.test(item.thread_id ?? thread ?? '') ? { threadId: item.thread_id ?? thread } : {}) },
          `message:${chatId}:${item.message_id}`, messageText(item));
      }
      if (!history.done && groupBudgetSpent(chatId, source)) {
        truncateChat(chatId, 'evidence_budget');
        history.done = true;
      }
    }
    if (maxPages === IMPROVEMENT_CHAT_EXPANSION_PAGE_LIMIT && history.pages >= maxPages && !history.done) {
      truncateChat(chatId, 'history_scan_limit');
      history.done = true;
    }
  }

  // Collect session evidence before group history so long final conclusions
  // land first in the non-anchor pool and are not crowded out by group noise.
  const sessions = scopedSessions.filter(s => !input.expansion || s.chatType !== 'group'
    || (s.headless && !s.headless.boundChatId) || chats.has(s.headless?.boundChatId ?? s.chatId));
  if (sessions.length > 150) coverage.truncated = true;
  for (const session of sessions.slice(0, 150)) {
    input.signal.throwIfAborted();
    // A local transcript can contain the same result as a protected delivery.
    try {
      if (session.protectedResults === true || input.protection.sessionHasProtection(input.appId, session.sessionId)) { coverage.sessionsSkipped++; continue; }
    } catch { coverage.sessionsSkipped++; continue; }
    const result = (input.conversation ?? sessionConversation)(session, input.from, input.to, input.traeHomes?.get(session.sessionId));
    // Final replies keep their full text in the turn store; the transcript
    // projection only carries capped tool previews. Read the latest bounded
    // replies so long conclusions reach the analyzer intact, even when the
    // projection is unavailable or its last event predates the window.
    let replies: SessionTurnReply[] = [];
    let repliesTruncated = false;
    let repliesReadFailed = false;
    if (input.sessionReplies) {
      try {
        const result = input.sessionReplies(session.sessionId, input.from, input.to);
        if (Array.isArray(result)) replies = result;
        else { replies = result.replies; repliesTruncated = result.truncated === true; }
      } catch {
        replies = [];
        repliesReadFailed = true;
      }
    }
    const eligibleReplies = replies.filter(reply => reply.responseKind === 'final'
      && typeof reply.text === 'string' && reply.text.trim()
      && reply.at >= input.from && reply.at <= input.to);
    if (repliesTruncated || repliesReadFailed || eligibleReplies.length > 10) coverage.truncated = true;
    const finalReplies = eligibleReplies.slice(-10);
    const transcriptMessages = result.status === 'ok' ? result.messages : [];
    // The turn store keeps the full final reply; the transcript projection may
    // carry the same answer (often truncated with an ellipsis). Pair each
    // persisted reply with at most one transcript narration so the narration
    // copy is skipped instead of spending the evidence budget twice, while a
    // natural ellipsis in ordinary narration is never mistaken for truncation.
    const narrationMatches = (narration: { text: string; truncated: boolean }, replyText: string): boolean =>
      narration.text === replyText
      || (narration.truncated && narration.text.endsWith('…') && replyText.startsWith(narration.text.slice(0, -1)));
    const narrationCandidates = transcriptMessages.flatMap(message => {
      if (message.role !== 'agent' || message.event || typeof message.text !== 'string') return [];
      const text = cleanEvidenceText(message.text);
      if (!text) return [];
      return [{ id: message.id, turnIndex: message.turnIndex, text, truncated: message.truncated === true }];
    });
    const pairedNarrationIds = new Set<string>();
    const replyTurnIndexes = new Map<SessionTurnReply, number>();
    // Attribute a persisted reply to its turn by delivery time. The bounded
    // projection can omit a newer turn entirely (e.g. an event-only turn), so
    // same-text matching alone would let that reply steal an older narration.
    const turnActivity = (result.turnActivity?.length
      ? result.turnActivity
      : (() => {
          const latest = new Map<number, number>();
          for (const message of transcriptMessages) {
            if (message.turnAtMs === undefined || !Number.isFinite(message.turnAtMs)) continue;
            latest.set(message.turnIndex, Math.max(latest.get(message.turnIndex) ?? -Infinity, message.turnAtMs));
          }
          return [...latest.entries()].map(([turnIndex, at]) => ({ turnIndex, at }));
        })())
      .filter(entry => Number.isFinite(entry.at))
      .slice()
      .sort((a, b) => a.at - b.at || a.turnIndex - b.turnIndex);
    const turnIndexForReplyAt = (at: number): number | undefined => {
      let latestAt = -Infinity;
      let candidates: number[] = [];
      for (const entry of turnActivity) {
        if (entry.at > at) break;
        if (entry.at > latestAt) {
          latestAt = entry.at;
          candidates = [entry.turnIndex];
        } else if (entry.at === latestAt) {
          candidates.push(entry.turnIndex);
        }
      }
      // Tied activity timestamps cannot identify a single turn; leave the
      // reply unattributed rather than guessing.
      return candidates.length === 1 ? candidates[0] : undefined;
    };
    // Pair newest-to-newest within the reply's own turn: the latest-10 reply
    // window can start mid-session, and a narration from another turn is never
    // an acceptable substitute.
    for (let replyIndex = finalReplies.length - 1; replyIndex >= 0; replyIndex--) {
      const reply = finalReplies[replyIndex]!;
      const replyText = cleanEvidenceText(reply.text!);
      if (!replyText) continue;
      const replyTurnIndex = turnIndexForReplyAt(reply.at);
      if (replyTurnIndex === undefined) continue;
      let match: (typeof narrationCandidates)[number] | undefined;
      for (let index = narrationCandidates.length - 1; index >= 0; index--) {
        const candidate = narrationCandidates[index]!;
        if (candidate.turnIndex === replyTurnIndex
          && !pairedNarrationIds.has(candidate.id)
          && narrationMatches(candidate, replyText)) {
          match = candidate;
          break;
        }
      }
      if (!match) continue;
      pairedNarrationIds.add(match.id);
      replyTurnIndexes.set(reply, match.turnIndex);
    }
    const hasWindowMessages = result.status === 'ok'
      && transcriptMessages.some(message => (message.turnAtMs ?? 0) >= input.from);
    if (result.status !== 'ok' && !finalReplies.length) { coverage.sessionsSkipped++; continue; }
    if (!hasWindowMessages && !finalReplies.length) {
      // A failed or capped reply read must not disappear as a silent empty result.
      if (repliesReadFailed || repliesTruncated) coverage.sessionsSkipped++;
      continue;
    }
    coverage.sessionsRead++;
    // Final replies go in before the transcript projection: long sessions can
    // otherwise consume the whole non-anchor budget with prompts and tool
    // previews and drop the session's own conclusion.
    for (const reply of finalReplies) {
      // A prior session scan already captured this message; keep one bounded
      // copy instead of spending the budget twice.
      if (messageId.test(reply.messageId) && addedMessageIds.has(reply.messageId)) continue;
      const turnIndex = replyTurnIndexes.get(reply);
      add({ source: 'session', at: reply.at, sessionId: session.sessionId,
        ...(turnIndex !== undefined ? { turnIndex } : {}),
        ...(messageId.test(reply.messageId) ? { messageId: reply.messageId } : {}) },
      `session-reply:${session.sessionId}:${reply.messageId}`, reply.text!);
    }
    if (result.status === 'ok') {
      coverage.truncated ||= result.hasMore;
      for (const message of transcriptMessages) {
        if (message.turnAtMs === undefined) continue;
        if (pairedNarrationIds.has(message.id)) continue;
        const text = message.role !== 'system' ? message.text
          ?? (message.event?.status === 'error' ? `Tool failure: ${message.event.label.id}` : '') : '';
        add({ source: 'session', at: message.turnAtMs, sessionId: session.sessionId, turnIndex: message.turnIndex },
          `session:${session.sessionId}:${message.id}`, text ?? '', message.turnAtMs < input.from ? true : undefined);
      }
    }
  }

  // Give groups their first page in priority order before spending the
  // remaining API budget on more pages and threads.
  const mainScans = new Map<string, { scan: ChatScan; source: ChatSource }>();
  for (const [chatId, source] of chats) {
    input.signal.throwIfAborted();
    const scanState: ChatScan = { history: newHistoryState(), threads: new Set<string>() };
    try {
      await scan(chatId, source, undefined, scanState, 1);
      if (scanState.history.pages) {
        mainScans.set(chatId, { scan: scanState, source });
        coverage.chatsRead++;
      }
    } catch (error) {
      input.signal.throwIfAborted();
      gap(chatId, historyGap(error, 'history_unavailable'));
    }
  }
  for (const [chatId, { scan: scanState, source }] of mainScans) {
    input.signal.throwIfAborted();
    const chatInput = { ...input, read: readerFor(chatId, source) };
    const roots = oldRoots.get(chatId) ?? [];
    try {
      if (!scanState.history.done) {
        if (groupBudgetSpent(chatId, source)) truncateChat(chatId, 'evidence_budget');
        else await scan(chatId, source, undefined, scanState);
      }
      if (groupBudgetSpent(chatId, source)) {
        if (roots.length || scanState.threads.size) truncateChat(chatId, 'evidence_budget');
        continue;
      }
      const threadIds = await includeOlderThreads(chatInput, chatId, roots, scanState.threads,
        reason => gap(chatId, reason), () => truncateChat(chatId, 'history_scan_limit'), () => takeChatRead(chatId));
      for (const thread of threadIds) {
        if (groupBudgetSpent(chatId, source)) {
          truncateChat(chatId, 'evidence_budget');
          break;
        }
        try { await scan(chatId, source, thread); }
        catch (error) {
          input.signal.throwIfAborted();
          gap(chatId, historyGap(error, 'thread_unavailable'));
        }
      }
    } catch (error) {
      input.signal.throwIfAborted();
      gap(chatId, historyGap(error, 'history_unavailable'));
    }
  }

  // Reserve an observation per readable group before selecting the remaining
  // evidence. Trace context can only supplement that final selection.
  let bytes = anchorBytes;
  function includeWithinBudget(item: SizedEvidence): boolean {
    if (bytes + item.bytes > budget) {
      truncateChat(item.entry.chatId ?? '', 'evidence_budget');
      return false;
    }
    bytes += item.bytes;
    selectedEvidence.push(item);
    return true;
  }
  for (const item of otherEvidence) includeWithinBudget(item);

  const bot = input.traceBot;
  if (bot?.larkAppId === input.appId && !bot.protectedResults && bot.defaultOncall?.enabled && bot.defaultOncall.traceDir) {
    const root = validateOncallTraceDir(bot.defaultOncall.traceDir);
    const admitted = new Set(selectedEvidence.filter(x => !x.entry.context).map(x => x.entry.sessionId));
    if (root.ok) for (const session of sessions.slice(0, 150)) {
      input.signal.throwIfAborted();
      if (!session.oncallTraceDir || !admitted.has(session.sessionId) || session.protectedResults
        || session.chatType !== 'group' || !chats.has(session.chatId)) continue;
      try {
        if (input.protection.sessionHasProtection(input.appId, session.sessionId)) continue;
        withStoredOncallTrace(bot, session, root.resolvedPath, (files, meta) => {
          if (meta.status !== 'closed' || !meta.closedAt || meta.expired || ('protectedGap' in meta && meta.protectedGap)) return;
          const at = Date.parse(meta.closedAt);
          if (!(at >= input.from && at <= input.to)) return;
          const report = readTraceSummary(files, meta);
          if (!report) return;
          const identity = 'trace:' + session.sessionId;
          const item = sizeEvidence({ source: 'session', sessionId: session.sessionId, at }, identity,
            JSON.stringify({ signal: report.signal ?? report.problem, finding: report.finding }), true);
          if (!item) return;
          item.entry.archivedTrace = true;
          if (includeWithinBudget(item)) seen.add(identity);
        });
      } catch { /* Missing, changing or inaccessible archives supply no context. */ }
    }
  }

  return { evidence: selectedEvidence.sort((a, b) => a.order - b.order).map(item => item.entry), coverage };
}
