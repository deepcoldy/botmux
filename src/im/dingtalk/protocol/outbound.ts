import { safeSessionWebhook } from './messages.js';
import { postDingtalkJson } from './http.js';
import {
  DingtalkDeliveryUncertainError, DingtalkRequestRejectedError, DingtalkRetryableError,
  type DingtalkReplyTarget,
} from './types.js';

/** Do not disclose local execution/terminal URLs through a remote IM. */
export function sanitizeDingtalkText(text: string): string {
  return text.replace(/https?:\/\/[^\s<>"'`]+/gi, raw => {
    try {
      const host = new URL(raw).hostname.toLowerCase();
      if (host === 'localhost' || host.endsWith('.localhost') || host.startsWith('127.')
        || host === '[::1]' || host === '0.0.0.0' || host.startsWith('[::ffff:7f')) {
        return '[本机链接已隐藏]';
      }
    } catch { /* malformed non-URL text */ }
    return raw;
  });
}

/** Code-point iteration: no split surrogate pair and no UTF-8 overrun. */
export function dingtalkTextParts(text: string, budget = 3000, { sanitize = sanitizeDingtalkText }: { sanitize?: (text: string) => string } = {}): string[] {
  if (!Number.isInteger(budget) || budget < 4) throw new Error('invalid_text_budget');
  const content = sanitize(text).trimEnd();
  if (!content.trim()) return [];
  const result: string[] = [];
  let part = '', bytes = 0;
  for (const point of content) {
    const size = Buffer.byteLength(point, 'utf8');
    if (bytes + size > budget) { result.push(part); part = ''; bytes = 0; }
    part += point; bytes += size;
  }
  if (part) result.push(part);
  // A boundary can split off a whitespace-only fragment (e.g. a trailing newline
  // right after an exact-budget chunk). It would be sent as an empty message and
  // may be rejected by the platform; whitespace carries no content.
  return result.filter(part => part.trim().length > 0);
}

export interface DingtalkOutboundOptions {
  clientId: string;
  secret: () => string;
  request?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  sanitize?: (text: string) => string;
}

/** Tokens and in-flight refresh promises are memory-only. No automatic resend
 * after an ambiguous business POST, including a nominally successful bad body. */
export class DingtalkOutbound {
  private token?: { value: string; expiresAt: number };
  private refreshing?: Promise<string>;
  private readonly request: typeof fetch;
  private readonly now: () => number;
  constructor(private readonly options: DingtalkOutboundOptions) {
    this.request = options.request ?? fetch;
    this.now = options.now ?? Date.now;
  }

  private accessToken(): Promise<string> {
    if (this.token && this.now() < this.token.expiresAt) return Promise.resolve(this.token.value);
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const result = await postDingtalkJson(this.request,
        'https://api.dingtalk.com/v1.0/oauth2/accessToken',
        { appKey: this.options.clientId, appSecret: this.options.secret() }, undefined, this.options.signal, 'oauth');
      if (typeof result.accessToken !== 'string' || !result.accessToken
        || typeof result.expireIn !== 'number' || !Number.isFinite(result.expireIn) || result.expireIn <= 0) {
        throw new DingtalkRequestRejectedError(401, 'oauth');
      }
      const ttl = result.expireIn * 1000;
      this.token = { value: result.accessToken, expiresAt: this.now() + ttl - Math.min(300_000, ttl / 2) };
      return result.accessToken;
    })().catch(error => {
      // Token acquisition has no business-message side effect. Unlike a lost
      // send response it is safe to try again after a transient failure.
      if (error instanceof DingtalkDeliveryUncertainError
        || (error instanceof DingtalkRequestRejectedError && [408, 429].includes(error.status))) {
        throw new DingtalkRetryableError();
      }
      throw error;
    }).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async proactive(target: DingtalkReplyTarget, text: string): Promise<void> {
    const body = {
      robotCode: target.robotCode,
      ...(target.chatType === 'single'
        ? { userIds: [target.senderStaffId] } : { openConversationId: target.conversationId }),
      msgKey: 'sampleMarkdown', msgParam: JSON.stringify({ title: 'BotMux', text }),
    };
    const path = target.chatType === 'single' ? 'oToMessages/batchSend' : 'groupMessages/send';
    for (let attempt = 0; ; attempt++) {
      const token = await this.accessToken();
      try {
        const response = await postDingtalkJson(this.request,
          `https://api.dingtalk.com/v1.0/robot/${path}`, body, token, this.options.signal, 'proactive');
        // Both send APIs return processQueryKey. A 200 alone is not delivery proof.
        if (typeof response.processQueryKey !== 'string' || !response.processQueryKey) {
          if (response.code || response.errcode) throw new DingtalkRequestRejectedError(400, 'proactive');
          throw new DingtalkDeliveryUncertainError();
        }
        return;
      } catch (error) {
        if (attempt === 0 && error instanceof DingtalkRequestRejectedError && error.status === 401) {
          this.token = undefined;
          continue; // Explicit unauthorized refusal, never a timeout/5xx.
        }
        throw error;
      }
    }
  }

  /** One already-bounded, journaled part. The bridge owns splitting and recovery. */
  async reply(target: DingtalkReplyTarget, raw: string): Promise<void> {
    const text = (this.options.sanitize ?? sanitizeDingtalkText)(raw);
    if (!text || Buffer.byteLength(text, 'utf8') > 3500) throw new DingtalkRequestRejectedError(400);
    const webhook = safeSessionWebhook(target.sessionWebhook);
    if (webhook && Number.isFinite(target.sessionWebhookExpiredTime)
      && this.now() < target.sessionWebhookExpiredTime! - 60_000) {
      try {
        const response = await postDingtalkJson(this.request, webhook, {
          msgtype: 'markdown', markdown: { title: 'BotMux', text },
          ...(target.chatType === 'group'
            ? { at: { atUserIds: [target.senderStaffId], isAtAll: false } } : {}),
        }, undefined, this.options.signal, 'session_webhook');
        if (response.errcode === 0) return;
        // No guessed vendor error-code mapping (e.g. 310000 is not proof of expiry).
        if (typeof response.errcode === 'number') throw new DingtalkRequestRejectedError(400, 'session_webhook');
        throw new DingtalkDeliveryUncertainError();
      } catch (error) {
        // A disappeared/expired HTTP endpoint is a definite refusal. Other
        // platform policy rejections remain visible rather than being bypassed.
        if (!(error instanceof DingtalkRequestRejectedError) || ![404, 410].includes(error.status)) throw error;
      }
    }
    await this.proactive(target, text);
  }
}
