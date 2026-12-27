import WebSocket from 'ws';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { normalizeWecomMessage, normalizeWecomCardEvent } from './messages.js';
import { WecomDeliveryUncertainError } from './types.js';
import type { WecomInboundMessage, WecomInboundEvent, WecomCardEvent, WecomTemplateCard } from './types.js';
export type { WecomInboundMessage, WecomMessage, WecomInboundEvent } from './types.js';

interface Frame { cmd?: string; headers?: {req_id?: string}; body?: Record<string, unknown>; errcode?: number; errmsg?: string }
interface Job {frame: Frame; resolve: () => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout>}
/**
 * The text of a request the platform refused — `WeCom request rejected
 * (<errcode>): <errmsg>`, the platform's own words and no secrets — or
 * undefined for any other error, whose message may hold addresses or keys.
 */
export function wecomRequestRefusal(error: unknown): string | undefined {
  return error instanceof Error && /^WeCom request rejected \(-?\d+\)/.test(error.message)
    ? error.message.slice(0, 200)
    : undefined;
}

/** 平台对发新帖给出了明确 errcode 拒绝（请求确定未被接受）。区别于网络/响应
 *  不确定错误——后者可能已发帖，调用方必须按 uncertain 收口，不能诱导重试。 */
export class WecomTopicPostRejectedError extends Error {
  constructor(readonly errcode: number, errmsg?: string) {
    super(`WeCom topic post rejected (${errcode}): ${errmsg ?? ''}`);
    this.name = 'WecomTopicPostRejectedError';
  }
}

/** 频道 HTTP（token + aibot/topic）单次请求的应用层上限。裸 fetch 没有超时，
 *  stalled 连接会长期占住同帖串行链甚至整个 bridge lane；10s 对企微 API 足够。 */
const WECOM_TOPIC_HTTP_TIMEOUT_MS = 10_000;

/** 企微明确的前置鉴权拒绝码（网关前置鉴权即驳回，确定零写入）：
 *  40001 不合法凭证、40014 不合法 access_token、42001 access_token 过期。 */
const WECOM_TOPIC_TOKEN_REJECTED_ERRCODES = new Set([40001, 40014, 42001]);

/** 带超时的 JSON POST。网络中断/超时/非 JSON 都按「结果不确定」抛出
 *  WecomDeliveryUncertainError：写操作可能已被服务端接受，调用方不得据此盲目重试。 */
async function topicFetchJson(
  url: string,
  body: Record<string, unknown>,
  options: { uncertain?: boolean } = {},
): Promise<Record<string, unknown>> {
  // 默认把网络/超时/非 JSON 归为「结果不确定」（写操作可能已被接受）。
  // token 获取发生在任何发送之前，其失败是确定的零写入，调用方应可安全重试，
  // 因此传 uncertain:false 抛普通 Error。
  const uncertain = options.uncertain !== false;
  const fail = (message: string): Error =>
    uncertain ? new WecomDeliveryUncertainError(message) : new Error(message);
  const controller = new AbortController();
  // 超时必须覆盖「响应头 + JSON body 读取」全程：响应头到达后不能立刻 clear，
  // 否则 res.json() 永不返回会无限占住串链/lane。
  const timer = setTimeout(() => controller.abort(), WECOM_TOPIC_HTTP_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    try {
      return await res.json() as Record<string, unknown>;
    } catch {
      throw fail('WeCom topic response was not JSON');
    }
  } catch (error) {
    if (error instanceof WecomDeliveryUncertainError) throw error;
    if ((error as Error)?.name === 'AbortError') {
      throw fail('WeCom topic request timed out');
    }
    throw fail('WeCom topic request network error');
  } finally {
    clearTimeout(timer);
  }
}

export type WecomTerminalReason = 'replaced' | 'authentication_failed' | 'reconnect_exhausted';
export interface WecomTransportOptions {
  botId: string; secret: string;
  onMessage?: (message: WecomInboundMessage) => Promise<void> | void;
  onCardEvent?: (event: WecomCardEvent) => Promise<void> | void;
  /** Channel (`aibot_topic_event_callback`) events, still raw: resolving the
   *  content takes a separate authenticated fetch (see gateway/topic.ts). */
  onTopicEvent?: (body: Record<string, unknown>, requestId: string) => Promise<void> | void;
  onError?: (error: Error) => void;
  /** Optional redacted diagnostics; observer failures never affect message processing. */
  onInboundEvent?: (event: WecomInboundEvent) => void | Promise<void>;
  onConnectionState?: (state: 'connecting' | 'connected' | 'reconnecting' | 'disconnected') => void;
  /** Called after transport cleanup only when automatic recovery is no longer possible. */
  onTerminalDisconnect?: (reason: WecomTerminalReason) => void;
  /** Injection seams for isolated protocol tests. */
  socketFactory?: (url: string) => WebSocket;
  heartbeatMs?: number; reconnectMs?: number; ackTimeoutMs?: number;
}
/** Minimal long-connection protocol; no Lark identifiers or topic emulation. */
export class WecomTransport {
  private socket?: WebSocket;
  private stopped = true;
  private authenticated = false;
  private reconnect?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private authTimer?: ReturnType<typeof setTimeout>;
  private startResolve?: () => void;
  private startReject?: (error: Error) => void;
  private handler?: WecomTransportOptions['onMessage'];
  private queues = new Map<string, Job[]>();
  private expiredReplyIds = new Set<string>();
  private missedPongs = new Set<string>();
  private attempt = 0;
  constructor(private readonly options: WecomTransportOptions) { this.handler = options.onMessage; }
  async start(onMessage?: WecomTransportOptions['onMessage']): Promise<void> {
    if (!this.stopped) throw new Error('WeCom transport already started');
    if (!this.options.botId || !this.options.secret) throw new Error('WeCom botId and secret are required');
    this.handler = onMessage ?? this.handler;
    this.expiredReplyIds.clear();
    this.stopped = false; this.attempt = 0;
    return new Promise<void>((resolve, reject) => { this.startResolve = resolve; this.startReject = reject; this.connect(); });
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.connectionState('disconnected');
    this.clearTimers();
    this.topicToken = undefined;
    this.topicTokenInflight = undefined;
    this.failAll(new Error('WeCom transport stopped'));
    this.startReject?.(new Error('WeCom transport stopped before authentication'));
    this.startResolve = undefined; this.startReject = undefined;
    const socket = this.socket; this.socket = undefined; this.authenticated = false;
    socket?.terminate();
  }
  private terminal(reason: WecomTerminalReason, error: Error): void {
    this.startReject?.(error);
    // stop() performs cleanup synchronously, before notifying the command owner.
    void this.stop();
    try { this.options.onTerminalDisconnect?.(reason); } catch (callbackError) { this.error(callbackError); }
    this.error(error);
  }
  private inboundEvent(event: WecomInboundEvent): void {
    try {
      void Promise.resolve(this.options.onInboundEvent?.(event)).catch(() => {});
    } catch { /* Diagnostics are not part of delivery authority. */ }
  }
  private error(error: unknown): void { this.options.onError?.(error instanceof Error ? error : new Error(String(error))); }
  private connectionState(state: 'connecting' | 'connected' | 'reconnecting' | 'disconnected'): void {
    try { this.options.onConnectionState?.(state); } catch (error) { this.error(error); }
  }
  private connect(): void {
    if (this.stopped) return;
    this.connectionState('connecting');
    let socket: WebSocket;
    try { socket = (this.options.socketFactory ?? (url => new WebSocket(url)))('wss://openws.work.weixin.qq.com'); }
    catch (error) { this.error(error); this.scheduleReconnect(); return; }
    this.socket = socket;
    this.expiredReplyIds.clear();
    const authId = `aibot_subscribe_${randomUUID()}`;
    // Bound both connection establishment and authentication so a hung socket cannot stall start forever.
    this.authTimer = setTimeout(() => socket.terminate(), this.options.ackTimeoutMs ?? 10000);
    socket.on('open', () => {
      if (this.socket !== socket || this.stopped) return;
      socket.send(JSON.stringify({cmd: 'aibot_subscribe', headers: {req_id: authId}, body: {bot_id: this.options.botId, secret: this.options.secret}}));
    });
    socket.on('message', data => {
      if (this.socket !== socket || this.stopped) return;
      let frame: Frame;
      try { frame = JSON.parse(data.toString()) as Frame; } catch { this.error(new Error('Invalid WeCom JSON frame')); return; }
      if (!frame || typeof frame !== 'object') return;
      const id = frame.headers?.req_id;
      if (frame.cmd === 'aibot_msg_callback') this.inboundEvent('callback_received');
      if (frame.cmd === 'aibot_event_callback' && (frame.body?.event as {eventtype?: string} | undefined)?.eventtype === 'disconnected_event') {
        this.terminal('replaced', new Error('WeCom connection replaced by another client')); return;
      }
      if (id === authId) {
        if (this.authenticated) return;
        if (frame.errcode !== 0) {
          const error = new Error(`WeCom authentication rejected (${frame.errcode}): ${frame.errmsg ?? ''}`);
          this.terminal('authentication_failed', error); return;
        }
        if (this.authTimer) clearTimeout(this.authTimer);
        this.authenticated = true; this.attempt = 0;
        this.connectionState('connected');
        this.startResolve?.(); this.startResolve = undefined; this.startReject = undefined;
        this.heartbeat = setInterval(() => {
          if (this.socket !== socket || this.stopped) return;
          if (this.missedPongs.size >= 2) { socket.terminate(); return; }
          const pingId = `ping_${randomUUID()}`; this.missedPongs.add(pingId);
          try {
            socket.send(JSON.stringify({cmd:'ping', headers:{req_id:pingId}}), error => {
              if (!error || this.socket !== socket || this.stopped) return;
              this.error(error);
              socket.terminate();
            });
          } catch (error) {
            if (this.socket !== socket || this.stopped) return;
            this.error(error);
            socket.terminate();
          }
        }, this.options.heartbeatMs ?? 30000);
        return;
      }
      if (!this.authenticated) {
        if (frame.cmd === 'aibot_msg_callback') this.inboundEvent('callback_before_auth');
        return;
      }
      if (frame.cmd === 'aibot_event_callback') {
        const event = normalizeWecomCardEvent(frame.body, id ?? '', this.options.botId);
        if (event) void Promise.resolve().then(() => {
          if (!this.stopped && this.socket === socket) return this.options.onCardEvent?.(event);
        }).catch(error => this.error(error));
        return;
      }
      if (frame.cmd === 'aibot_msg_callback') {
        const message = normalizeWecomMessage(frame.body, id ?? '');
        this.inboundEvent(message ? 'normalized' : 'invalid_message');
        if (message) void Promise.resolve().then(() => {
          if (!this.stopped && this.socket === socket) return this.handler?.(message);
        }).catch(error => this.error(error));
        return;
      }
      // 频道事件：帧里只有 topic_id/post_id，正文要另外拉（gateway/topic.ts）。
      if (frame.cmd === 'aibot_topic_event_callback') {
        if (!this.options.onTopicEvent) return;
        void Promise.resolve().then(() => {
          if (!this.stopped && this.socket === socket) return this.options.onTopicEvent?.(frame.body ?? {}, id ?? '');
        }).catch(error => this.error(error));
        return;
      }
      if (id && this.missedPongs.has(id)) { if (frame.errcode === 0) this.missedPongs.clear(); return; }
      if (id && !frame.cmd) {
        const queue = this.queues.get(id), job = queue?.[0];
        if (!job) return;
        // A malformed frame proves neither acceptance nor rejection. Keep
        // waiting for a valid ACK or the original uncertain-delivery timeout.
        // Advancing now could apply a later ACK to the next stream update.
        if (!Number.isSafeInteger(frame.errcode)) return;
        if (job.timer) clearTimeout(job.timer);
        queue!.shift();
        if (frame.errcode === 0) job.resolve();
        else {
          const reason = typeof frame.errmsg === 'string' ? frame.errmsg : '';
          job.reject(new Error(`WeCom request rejected (${frame.errcode}): ${reason}`));
        }
        if (queue!.length) this.dispatch(id); else this.queues.delete(id);
      }
    });
    socket.on('error', error => this.error(error));
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.socket = undefined; this.authenticated = false;
      this.clearTimers(); this.failAll(new Error('WeCom connection closed'));
      this.scheduleReconnect();
    });
  }
  private scheduleReconnect(): void {
    if (this.stopped || this.reconnect) return;
    this.connectionState('reconnecting');
    if (++this.attempt > 10) {
      const error = new Error('WeCom reconnection attempts exhausted');
      this.terminal('reconnect_exhausted', error); return;
    }
    this.reconnect = setTimeout(() => { this.reconnect = undefined; this.connect(); }, Math.min((this.options.reconnectMs ?? 1000) * 2 ** (this.attempt - 1), 30000));
  }
  private clearTimers(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.authTimer) clearTimeout(this.authTimer);
    if (this.reconnect) clearTimeout(this.reconnect);
    this.heartbeat = undefined; this.authTimer = undefined; this.reconnect = undefined; this.missedPongs.clear();
  }
  private failAll(error: Error): void {
    for (const queue of this.queues.values()) for (const job of queue) { const sent = !!job.timer; if (job.timer) clearTimeout(job.timer); job.reject(sent ? new WecomDeliveryUncertainError(error.message) : error); }
    this.queues.clear();
  }
  private enqueue(requestId: string, cmd: string, body: Record<string, unknown>): Promise<void> {
    if (!requestId) return Promise.reject(new Error('WeCom request id is required'));
    if (this.expiredReplyIds.has(requestId)) return Promise.reject(new Error('WeCom reply request expired after acknowledgement timeout'));
    if (!this.authenticated || !this.socket || this.stopped) return Promise.reject(new Error('WeCom transport is not authenticated'));
    return new Promise<void>((resolve, reject) => {
      const queue = this.queues.get(requestId) ?? [];
      if (queue.length >= 100) { reject(new Error('WeCom reply queue full')); return; }
      queue.push({frame:{cmd, headers:{req_id:requestId}, body}, resolve, reject});
      this.queues.set(requestId, queue);
      if (queue.length === 1) this.dispatch(requestId);
    });
  }
  private dispatch(id: string): void {
    const job = this.queues.get(id)?.[0];
    const socket = this.socket;
    if (!job || !socket || this.stopped) return;
    job.timer = setTimeout(() => {
      if (this.socket !== socket || this.stopped) return;
      // ACKs carry no sequence number. After timeout the whole queue must fail:
      // a late ACK cannot safely be attributed to a later update with the same req_id.
      const queue = this.queues.get(id); this.queues.delete(id);
      this.expiredReplyIds.add(id);
      for (const pending of queue ?? []) pending.reject(new WecomDeliveryUncertainError('WeCom reply acknowledgement timed out'));
    }, this.options.ackTimeoutMs ?? 10000);
    try {
      socket.send(JSON.stringify(job.frame), error => {
        if (this.socket !== socket || this.stopped) return;
        if (error) { this.failAll(error); }
      });
    } catch (error) {
      if (this.socket !== socket || this.stopped) return;
      this.failAll(error instanceof Error ? error : new Error(String(error)));
    }
  }
  reply(message: WecomInboundMessage, text: string, options: {streamId?: string; finish?: boolean} = {}): Promise<void> {
    if (message.replyContext.topic) return this.replyToTopic(message.replyContext.topic, text);
    return this.replyStream(message.replyContext.requestId, {id: options.streamId ?? randomUUID(), content: text, finish: options.finish ?? true});
  }
  /** Channel reply: `aibot/topic/send_reply`, authenticated by botId/secret. */
  async replyToTopic(context: {topicId: string; postId: string; replyId?: string}, text: string): Promise<void> {
    const data = await this.topicRequest('send_reply', {
      topic_id: context.topicId,
      post_id: context.postId,
      content: text,
    });
    if (data.errcode && data.errcode !== 0) {
      throw new Error(`WeCom topic reply rejected (${data.errcode}): ${data.errmsg ?? ''}`);
    }
  }
  /**
   * Channel post: `aibot/topic/send_post`. Returns the new `post_id`, which is
   * what a task is keyed by (a post is one task container).
   */
  async sendTopicPost(topicId: string, content: string): Promise<string> {
    const data = await this.topicRequest<{errcode?: number; errmsg?: string; post_id?: string}>('send_post', {
      topic_id: topicId,
      content,
    });
    if (data.errcode && data.errcode !== 0) {
      throw new WecomTopicPostRejectedError(data.errcode, data.errmsg);
    }
    return typeof data.post_id === 'string' ? data.post_id : '';
  }
  /** Replace a post/reply's text (`aibot/topic/edit_post` / `edit_reply`). */
  async editTopicContent(context: {topicId: string; postId: string; replyId?: string}, content: string): Promise<void> {
    const data = context.replyId
      ? await this.topicRequest<{errcode?: number; errmsg?: string}>('edit_reply', {
        topic_id: context.topicId,
        post_id: context.postId,
        reply_id: context.replyId,
        content,
      })
      : await this.topicRequest<{errcode?: number; errmsg?: string}>('edit_post', {
        topic_id: context.topicId,
        post_id: context.postId,
        content,
      });
    if (data.errcode && data.errcode !== 0) {
      throw new Error(`WeCom topic edit rejected (${data.errcode}): ${data.errmsg ?? ''}`);
    }
  }
  /** Channel reaction: `aibot/topic/post_emoji` (`1` 贴, `0` 取消). */
  async postEmoji(
    context: {topicId: string; postId: string; replyId?: string},
    emojiType: number,
    action: 0 | 1,
  ): Promise<void> {
    const body: Record<string, unknown> = {
      topic_id: context.topicId,
      post_id: context.postId,
      emoji_type: emojiType,
      action,
    };
    if (context.replyId) body.reply_id = context.replyId;
    const data = await this.topicRequest<{errcode?: number; errmsg?: string}>('post_emoji', body);
    if (data.errcode && data.errcode !== 0) {
      throw new Error(`WeCom topic emoji rejected (${data.errcode}): ${data.errmsg ?? ''}`);
    }
  }
  private topicToken?: {token: string; expiresAt: number};
  private topicTokenInflight?: Promise<string>;
  /** Authenticated `aibot/topic/*` call; shared with the channel event handler. */
  async topicRequest<T = {errcode?: number; errmsg?: string}>(path: string, body: Record<string, unknown>): Promise<T> {
    const token = await this.topicAccessToken();
    const data = await topicFetchJson(
      `https://qyapi.weixin.qq.com/cgi-bin/aibot/topic/${path}?access_token=${encodeURIComponent(token)}`,
      body,
    ) as {errcode?: number; errmsg?: string};
    if (typeof data.errcode === 'number' && WECOM_TOPIC_TOKEN_REJECTED_ERRCODES.has(data.errcode)) {
      if (this.topicToken?.token === token) {
        this.topicToken = undefined;
      }
      const refreshedToken = await this.topicAccessToken();
      const retried = await topicFetchJson(
        `https://qyapi.weixin.qq.com/cgi-bin/aibot/topic/${path}?access_token=${encodeURIComponent(refreshedToken)}`,
        body,
      ) as {errcode?: number; errmsg?: string};
      if (typeof retried.errcode === 'number' && WECOM_TOPIC_TOKEN_REJECTED_ERRCODES.has(retried.errcode)) {
        if (this.topicToken?.token === refreshedToken) {
          this.topicToken = undefined;
        }
      }
      return retried as T;
    }
    return data as T;
  }
  private topicAccessToken(): Promise<string> {
    if (this.topicToken && Date.now() < this.topicToken.expiresAt) {
      return Promise.resolve(this.topicToken.token);
    }
    if (this.topicTokenInflight) return this.topicTokenInflight;
    let inflight: Promise<string> | undefined;
    const run = async (): Promise<string> => {
      const time = Math.floor(Date.now() / 1000);
      const nonce = randomBytes(8).toString('hex');
      const signature = createHash('sha256')
        .update(`${this.options.secret}${this.options.botId}${time}${nonce}`)
        .digest('hex');
      const data = await topicFetchJson('https://qyapi.weixin.qq.com/cgi-bin/aibot/get_token', {
        bot_id: this.options.botId, time, nonce, signature,
      }, { uncertain: false }) as {access_token?: string; expires_in?: number; errcode?: number; errmsg?: string};
      if (!data.access_token) {
        throw new Error(`WeCom topic token rejected (${data.errcode ?? '?'}): ${data.errmsg ?? ''}`);
      }
      if (this.topicTokenInflight === inflight) {
        this.topicToken = {
          token: data.access_token,
          expiresAt: Date.now() + ((data.expires_in ?? 7200) - 60) * 1000,
        };
      }
      return data.access_token;
    };
    inflight = run().finally(() => {
      if (this.topicTokenInflight === inflight) {
        this.topicTokenInflight = undefined;
      }
    });
    this.topicTokenInflight = inflight;
    return inflight;
  }
  replyStream(requestId: string, stream: {id: string; content: string; finish: boolean}): Promise<void> {
    if (Buffer.byteLength(stream.content, 'utf8') > 20480) return Promise.reject(new Error('WeCom stream content exceeds 20480 UTF-8 bytes'));
    return this.enqueue(requestId, 'aibot_respond_msg', {msgtype:'stream', stream});
  }
  replyWithCard(message: WecomInboundMessage, text: string, options: { streamId: string; finish: boolean; card: WecomTemplateCard }): Promise<void> {
    if (Buffer.byteLength(text, 'utf8') > 20480) return Promise.reject(new Error('WeCom stream content exceeds 20480 UTF-8 bytes'));
    return this.enqueue(message.replyContext.requestId, 'aibot_respond_msg', {
      msgtype: 'stream_with_template_card', stream: { id: options.streamId, content: text, finish: options.finish }, template_card: options.card,
    });
  }
  sendCard(conversationId: string, card: WecomTemplateCard): Promise<void> {
    return this.enqueue(`aibot_send_msg_${randomUUID()}`, 'aibot_send_msg', { chatid: conversationId, msgtype: 'template_card', template_card: card });
  }
  /** Replace the clicked card for the clicker, or with `everyone` for every member of the chat (no `userids`). */
  updateCard(event: WecomCardEvent, card: WecomTemplateCard, options?: { everyone?: boolean }): Promise<void> {
    if (Date.now() - event.receivedAt >= 5000 || card.task_id !== event.taskId || event.botId !== this.options.botId) return Promise.reject(new Error('WeCom card event expired or mismatched'));
    return this.enqueue(event.requestId, 'aibot_respond_update_msg', {
      response_type: 'update_template_card', template_card: card, ...(options?.everyone ? {} : { userids: [event.userId] }),
    });
  }
  send(conversationId: string, text: string): Promise<void> { return this.sendMarkdown(conversationId, text); }
  sendMarkdown(conversationId: string, text: string): Promise<void> {
    return this.enqueue(`aibot_send_msg_${randomUUID()}`, 'aibot_send_msg', {chatid:conversationId, msgtype:'markdown', markdown:{content:text}});
  }
}
