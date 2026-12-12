/** Enterprise WeChat identifiers remain native, separate from callback reply tokens. */
export interface WecomAttachment { type: 'image' | 'file'; url: string; aesKey?: string }
/** Where a reply must go: the callback token of a group/DM message, or the
 *  channel (topic) coordinates of a post/reply event. */
export interface WecomReplyContext {
  /** Callback token of a group/DM message. Empty for channel events, which
   *  have no per-message reply token. */
  requestId: string;
  /** Present for channel (`aibot_topic_event_callback`) messages: the post a
   *  reply belongs to. Sending goes through `aibot/topic/send_reply`. */
  topic?: { topicId: string; postId: string; replyId?: string };
}
export interface WecomInboundMessage {
  messageId: string;
  userId: string;
  conversationId: string;
  chatType: 'single' | 'group' | 'topic';
  text: string;
  replyContext: WecomReplyContext;
  attachments: WecomAttachment[];
  /** The quoted message: its text, and (in a group, the one way a user can hand the bot an image there) its images and files. */
  quote?: { type: string; text: string; attachments?: WecomAttachment[] };
  /** Channel post the message came from (`chatType === 'topic'`). */
  topicPostId?: string;
  /** Channel reply the message came from, when it is a reply rather than the post itself. */
  topicReplyId?: string;
  /** True when the event was `topic_at_bot` (the post/reply @-mentioned this bot). */
  topicMentioned?: boolean;
  /** 正文外层包了 `<forwarded_chat_record>`：频道帖子里带合并转发的聊天记录。 */
  forwardedChatRecord?: boolean;
  /**
   * 内部为模型建帖显式受理的 synthetic Worker 任务。它的 text 是模型生成的任务
   * 简报，必须只当任务文本，不能进入真人网关命令解析（否则 brief 里的
   * `/grant …` 会以 owner 身份执行管理命令 = confused-deputy）。仍过 ACL/去重。
   */
  syntheticWorker?: boolean;
  /**
   * 后台重试的 synthetic Worker 受理：准入被拒（额度/权限）时不再向工单帖重复
   * 发「额度已用完」之类的提示（首次受理已提示过一次），只记录并等待下一 tick。
   * 仅内部重试路径使用，不来自平台事件。
   */
  workerQuiet?: boolean;
}
export type WecomMessage = WecomInboundMessage;

/** Diagnostic signals contain no sender, bot, request or message content. */
export type WecomInboundEvent = 'callback_received' | 'normalized' | 'invalid_message' | 'callback_before_auth';

/** Verified long-connection event identity; never construct this from message text. */
export interface WecomCardEvent {
  messageId: string; botId: string; userId: string; conversationId: string;
  chatType: 'single' | 'group'; requestId: string; taskId: string; eventKey: string;
  receivedAt: number;
  /** What a vote / multiple-choice card's submit carried: per question key, the option ids chosen. */
  selectedItems?: Array<{ questionKey: string; optionIds: string[] }>;
}
export interface WecomTemplateCard {
  card_type: 'button_interaction' | 'text_notice' | 'news_notice' | 'vote_interaction' | 'multiple_interaction'; task_id: string;
  main_title: { title: string; desc?: string };
  source?: {desc?: string; desc_color?: 0 | 1 | 2 | 3};
  horizontal_content_list?: Array<{keyname:string;value?:string}>;
  vertical_content_list?: Array<{title:string;desc?:string}>;
  jump_list?: Array<{type:0|1|2|3;title:string;url?:string;question?:string}>;
  card_action?: {type:0|1|2;url?:string};
  checkbox?: {question_key:string;mode?:0|1;option_list:Array<{id:string;text:string;is_checked?:boolean}>};
  select_list?: Array<{question_key:string;title?:string;option_list:Array<{id:string;text:string}>}>;
  submit_button?: {text:string;key:string};
  sub_title_text?: string;
  button_list?: Array<{ text: string; key: string; style?: number }>;
}

/** The server may have accepted a write whose acknowledgement was lost. */
export class WecomDeliveryUncertainError extends Error {}
