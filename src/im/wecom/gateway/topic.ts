/**
 * 频道（`aibot_topic_event_callback`）事件 → 入站消息。
 *
 * 频道里「帖子 = 会话」：一条新帖开启一个任务，帖子下的回复续接它。
 * 事件本身只带 topic_id / post_id / reply_id，正文要再走 `aibot/topic/*`
 * 拉一次（这与群回调自带正文不同）。
 *
 * 群 / 私聊只推 @；频道会把**未 @ 的帖子和回复**也推过来，因此这里不需要
 * 判断是否点名——点名（`topic_at_bot`）只多一个 `topicMentioned` 标记。
 */
import type { WecomInboundMessage } from '../protocol/types.js';

interface TopicMember {
  type?: number;
  userid?: string;
  aibotid?: string;
}
interface TopicNode {
  post_id?: string;
  reply_id?: string;
  content?: string;
  creator?: TopicMember;
  inline_mention_list?: Array<{ placeholder?: string; member?: TopicMember }>;
  /** 转发/合并转发的聊天记录：正文里只有一个占位符，内容要单独拉。 */
  inline_chat_record_list?: Array<{ placeholder?: string; chat_record_id?: string }>;
  inline_file_list?: unknown[];
  image_list?: unknown[];
}

export interface WecomTopicDeps {
  botId: string;
  /** Authenticated `aibot/topic/*` call (transport.topicRequest). */
  request: (path: string, body: Record<string, unknown>) => Promise<unknown>;
  receive: (message: WecomInboundMessage) => Promise<void>;
  /** 给帖子/回复贴表情（transport.postEmoji）；失败只记日志。 */
  postEmoji?: (
    context: {topicId: string; postId: string; replyId?: string},
    emojiType: number,
    action: 0 | 1,
  ) => Promise<void>;
  log?: (line: string) => void;
}

/** EmojiType：42 = [好的]，69 = [收到]，3 = [DONE]。
 *
 *  帖子本身（任务的容器）只贴「好的」；帖下的回复才贴「收到」，完成时由
 *  bridge 换成「DONE」（bridge/results.ts）。这样「有人在等答复」的标记只落在
 *  具体那条发言上，不会让整条帖子看起来一直在处理。 */
export const WECOM_TOPIC_EMOJI_POST_ACK = 42;
export const WECOM_TOPIC_EMOJI_RECEIVED = 69;
export const WECOM_TOPIC_EMOJI_DONE = 3;

/**
 * 同一条帖子/回复可能先推 `topic_event` 再推 `topic_at_bot`（msgid 不同）。
 * 以 topic/post/reply 三元组做短 TTL 去重，避免同一内容触发两次任务。
 */
const seen = new Map<string, number>();
const SEEN_TTL_MS = 60_000;

function seenBefore(key: string): boolean {
  const now = Date.now();
  for (const [k, at] of seen) {
    if (now - at > SEEN_TTL_MS) seen.delete(k);
  }
  if (seen.has(key)) return true;
  seen.set(key, now);
  return false;
}

/** 拉取/处理失败时释放去重占位：同一三元组的伴随 `topic_at_bot`（msgid 不同）
 *  或平台重投应能重试，不能让一次失败在 TTL 内把消息永久吞掉。 */
function forgetSeen(key: string): void {
  seen.delete(key);
}

/** 只给测试用：清空去重表。 */
export function resetWecomTopicSeen(): void {
  seen.clear();
}

/** 把 `${inline_mention:<placeholder>}` 换成可读的 @ 文本。 */
export function renderWecomTopicContent(node: TopicNode): string {
  const text = String(node.content ?? '');
  const mentions = node.inline_mention_list ?? [];
  return text
    .replace(/\$\{inline_mention:([^}]+)\}/g, (_match, placeholder: string) => {
      const member = mentions.find((item) => item.placeholder === placeholder)?.member;
      if (!member) return '@某人';
      if (member.type === 1) return '@机器人';
      return `@${member.userid ?? '某人'}`;
    })
    .trim();
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

/** 聊天记录消息 → `发送者: 内容` 行（图片/文件等非文本按类型标注）。 */
function formatChatRecordItems(body: Record<string, unknown>): string {
  const items = asRecord(body.merged_msg).msg_item;
  if (!Array.isArray(items)) return '';
  return items.map((raw) => {
    const item = asRecord(raw);
    const from = asRecord(item.from);
    const who = text(from.name) || text(from.id) || '未知';
    const type = text(item.msgtype);
    const payload = asRecord(item[type]);
    const content = type === 'text' ? text(payload.content) : `[${type}]`;
    return `${who}: ${content}`;
  }).join('\n');
}

/** 展开帖子里的聊天记录占位符；status=1（文件处理中）短暂重试后先用部分内容。 */
async function expandChatRecords(
  node: TopicNode,
  deps: WecomTopicDeps,
  topicId: string,
  postId: string,
): Promise<string> {
  const records = node.inline_chat_record_list ?? [];
  let content = String(node.content ?? '');
  for (const record of records) {
    const placeholder = text(record.placeholder);
    const chatRecordId = text(record.chat_record_id);
    if (!placeholder || !chatRecordId) continue;
    let rendered = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const data = asRecord(await deps.request('get_chat_record', {
          chat_record_id: chatRecordId,
          topic_id: topicId,
          post_id: postId,
        }));
        if (num(data.errcode)) throw new Error(`${num(data.errcode)} ${text(data.errmsg)}`);
        // HTTP 版把 status / merged_msg 放在顶层，长连接版包在 body 里，两种都认。
        const body = asRecord(data.body ?? data);
        rendered = formatChatRecordItems(body);
        if (num(body.status) === 0) break;
        // status=1：还有文件在处理，3 秒后重试，第三次用部分内容。
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 3_000));
      } catch (error) {
        deps.log?.(`[topic] 拉取聊天记录失败 ${chatRecordId.slice(0, 12)}: ${(error as Error).message}`);
        break;
      }
    }
    if (rendered) {
      // 函数式替换：rendered 是用户聊天原文，可能含 `$&`/`$1` 等替换特殊序列，
      // 字符串替换会把它们解释成匹配子串/捕获组，破坏正文。
      content = content.replace(`\${inline_chat_record:${placeholder}}`, () => `\n${rendered}\n`);
    }
  }
  return renderWecomTopicContent({ ...node, content });
}
function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
function num(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

/**
 * 处理一个频道事件。字段缺失、非新建事件、拉取失败、机器人自己的内容
 * 都在这里被丢弃：频道事件不能阻塞后续消息，也不该抛给 transport。
 */
export async function handleWecomTopicEvent(
  raw: Record<string, unknown>,
  deps: WecomTopicDeps,
): Promise<void> {
  const topicId = text(raw.topic_id);
  const msgid = text(raw.msgid);
  const from = asRecord(raw.from);
  const userId = text(from.userid);
  const event = asRecord(raw.event);
  const eventtype = text(event.eventtype);
  if (!topicId || !msgid || !userId || !eventtype) {
    deps.log?.(`[topic] 事件字段缺失 eventtype=${eventtype || '-'}`);
    return;
  }

  if (eventtype === 'topic_bot_join_leave') {
    const change = asRecord(event.topic_bot_join_leave).change_type;
    deps.log?.(`[topic] 机器人${num(change) === 2 ? '移出' : '加入'}频道 ${topicId}`);
    return;
  }

  let postId = '';
  let replyId = '';
  let mentioned = false;
  if (eventtype === 'topic_event') {
    const change = asRecord(event.topic_event);
    if (num(change.type) !== 1) return; // 2 更新 / 3 删除不触发任务
    postId = text(change.post_id);
  } else if (eventtype === 'topic_reply_event') {
    const change = asRecord(event.topic_reply_event);
    if (num(change.type) !== 1) return;
    postId = text(change.post_id);
    replyId = text(change.reply_id);
  } else if (eventtype === 'topic_at_bot') {
    const mentionedEvent = asRecord(event.topic_at_bot);
    postId = text(mentionedEvent.post_id);
    replyId = text(mentionedEvent.reply_id);
    mentioned = true;
  } else {
    return; // 成员 / 频道信息 / 反馈变更：不影响会话
  }
  if (!postId) return;

  const dedupKey = `${topicId}/${postId}/${replyId}`;
  if (seenBefore(dedupKey)) return;

  let node: TopicNode | undefined;
  try {
    const data = asRecord(await (replyId
      ? deps.request('get_reply_list', {
        topic_id: topicId,
        post_id: postId,
        reply_id_list: [replyId],
      })
      : deps.request('get_post_list', {
        topic_id: topicId,
        post_id_list: [postId],
      })));
    const errcode = num(data.errcode);
    if (errcode) throw new Error(`${errcode} ${text(data.errmsg)}`);
    const list = replyId ? data.reply_list : data.post_list;
    node = Array.isArray(list) ? list[0] as TopicNode | undefined : undefined;
  } catch (error) {
    deps.log?.(`[topic] 拉取失败 ${topicId}/${postId}: ${(error as Error).message}`);
    forgetSeen(dedupKey);
    return;
  }
  if (!node) {
    forgetSeen(dedupKey);
    return;
  }

  // 机器人自己发的帖子/回复也会推事件：丢弃，避免回环。
  if (node.creator?.type === 1 && node.creator?.aibotid === deps.botId) return;

  let content = await expandChatRecords(node, deps, topicId, postId);
  if (!content) {
    forgetSeen(dedupKey);
    return;
  }
  // 转发的群聊记录只包一层标签：说明文字由 <botmux_task> 按文案键注入，
  // 不写进用户正文（正文是用户原话，系统说明不该混进去）。
  const forwarded = (node.inline_chat_record_list ?? []).length > 0;
  if (forwarded) {
    content = ['<forwarded_chat_record>', content, '</forwarded_chat_record>'].join('\n');
  }

  const message: WecomInboundMessage = {
    messageId: msgid,
    userId,
    conversationId: topicId,
    chatType: 'topic',
    text: content,
    // 频道事件没有逐条回复 token，发送走 send_reply。
    replyContext: { requestId: '', topic: { topicId, postId, ...(replyId ? { replyId } : {}) } },
    attachments: [],
    topicPostId: postId,
    ...(replyId ? { topicReplyId: replyId } : {}),
    ...(mentioned ? { topicMentioned: true } : {}),
    ...(forwarded ? { forwardedChatRecord: true } : {}),
  };
  // 帖子本身贴「好的」，帖下的回复贴「收到」；完成时由 bridge 贴「DONE」。
  // 贴表情失败不影响任务。
  try {
    await deps.postEmoji?.(
      { topicId, postId, ...(replyId ? { replyId } : {}) },
      replyId ? WECOM_TOPIC_EMOJI_RECEIVED : WECOM_TOPIC_EMOJI_POST_ACK,
      1,
    );
  } catch (error) {
    deps.log?.(`[topic] 贴表情失败: ${(error as Error).message}`);
  }

  await deps.receive(message);
}
