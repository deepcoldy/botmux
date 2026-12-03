import WebSocket, { type ClientOptions } from 'ws';
import { setTimeout as delay } from 'node:timers/promises';
import { postDingtalkJson } from './http.js';
import { DingtalkHaltedError, DingtalkRequestRejectedError, ROBOT_TOPIC } from './types.js';

export type DingtalkSocket = Pick<WebSocket, 'on' | 'send' | 'terminate' | 'readyState'>;
type SocketFactory = (url: string, options: ClientOptions) => DingtalkSocket;
export interface DingtalkStreamOptions {
  clientId: string;
  secret: () => string;
  /** Resolves after durable admission, NOT after a CLI result. */
  onMessage: (body: unknown) => unknown | Promise<unknown>;
  request?: typeof fetch;
  socketFactory?: SocketFactory;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  onState?: (state: 'connecting' | 'connected' | 'backoff' | 'stopped' | 'halted') => void;
}

/** Ticket is appended through URLSearchParams, never persisted or reported. */
export function dingtalkSocketUrl(endpoint: unknown, ticket: unknown): string {
  if (typeof endpoint !== 'string' || typeof ticket !== 'string' || !ticket || ticket.length > 8192) {
    throw new Error('dingtalk_invalid_stream_endpoint');
  }
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'wss:' || url.username || url.password || url.hash
      || (url.port && url.port !== '443')
      || !/^wss-open-connection(?:[-.][a-z0-9-]+)*\.dingtalk\.com$/i.test(url.hostname)) throw new Error();
    url.searchParams.set('ticket', ticket);
    return url.href;
  } catch { throw new Error('dingtalk_invalid_stream_endpoint'); }
}

export function dingtalkAck(messageId: string, data = '{"response":null}', code = 200): string {
  return JSON.stringify({
    code, headers: { contentType: 'application/json', messageId },
    message: code === 200 ? 'OK' : 'unsupported topic', data,
  });
}

/** Core protocol state machine. Each connection has its own callback lane, while
 * SYSTEM/ping bypasses it. Old socket work can never ACK onto a new socket. */
export class DingtalkStream {
  private controller?: AbortController;
  private loop?: Promise<void>;
  private socket?: DingtalkSocket;
  constructor(private readonly options: DingtalkStreamOptions) {}

  start(): Promise<void> {
    if (this.loop) return this.loop;
    this.controller = new AbortController();
    this.loop = this.run(this.controller.signal).finally(() => {
      this.socket?.terminate(); this.socket = undefined;
    });
    return this.loop; // Lifetime promise; terminal rejection must be observed.
  }
  async stop(): Promise<void> {
    this.controller?.abort();
    this.socket?.terminate();
    await this.loop?.catch(() => {});
  }
  private notify(state: Parameters<NonNullable<DingtalkStreamOptions['onState']>>[0]): void {
    try { this.options.onState?.(state); } catch { /* telemetry is not authority */ }
  }
  private async run(signal: AbortSignal): Promise<void> {
    let attempt = 0;
    while (!signal.aborted) {
      this.notify('connecting');
      try {
        let secret: string;
        try {
          secret = this.options.secret();
          if (!secret) throw new Error();
        } catch { throw new DingtalkRequestRejectedError(401); }
        const opened = await postDingtalkJson(this.options.request ?? fetch,
          'https://api.dingtalk.com/v1.0/gateway/connections/open', {
            clientId: this.options.clientId, clientSecret: secret,
            subscriptions: [{ type: 'CALLBACK', topic: ROBOT_TOPIC }],
            ua: 'botmux-dingtalk/1',
          }, undefined, signal, 'stream_open');
        if (signal.aborted) break;
        const url = dingtalkSocketUrl(opened.endpoint, opened.ticket);
        await this.connect(url, signal, () => { attempt = 0; this.notify('connected'); });
      } catch (error) {
        if (error instanceof DingtalkHaltedError
          || (error instanceof DingtalkRequestRejectedError && ![408, 429].includes(error.status))) {
          this.notify('halted'); throw error;
        }
        if (signal.aborted) break;
        // Configuration/protocol responses with no usable endpoint are not
        // credential-authenticated connections and are not silently accepted.
      }
      if (!signal.aborted) {
        this.notify('backoff');
        const ms = Math.min(60_000, 1000 * 2 ** Math.min(attempt++, 6))
          * (0.75 + (this.options.random ?? Math.random)() * 0.5);
        try {
          await (this.options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal })))(ms, signal);
        } catch { if (!signal.aborted) throw new Error('dingtalk_stream_wait_failed'); }
      }
    }
    this.notify('stopped');
  }
  private connect(url: string, signal: AbortSignal, onOpen: () => void): Promise<void> {
    return new Promise((resolve, reject) => {
      let socket: DingtalkSocket;
      try {
        socket = (this.options.socketFactory ?? ((url, options) => new WebSocket(url, options)))(url, {
          handshakeTimeout: 10_000, maxPayload: 1024 * 1024, followRedirects: false,
        });
      } catch { reject(new Error('dingtalk_stream_connection_failed')); return; }
      this.socket = socket;
      let closing = false, pending = 0;
      let fatal: DingtalkHaltedError | undefined;
      let lane = Promise.resolve();
      let timer: ReturnType<typeof setTimeout>;
      const finish = (error?: Error) => {
        // A late disk failure outranks an earlier close/stop. The connection's
        // promise cannot settle until every already-enqueued admission settles.
        if (error instanceof DingtalkHaltedError) fatal = error;
        if (closing) return;
        closing = true; clearTimeout(timer); signal.removeEventListener('abort', abort);
        socket.terminate();
        void lane.then(() => {
          if (this.socket === socket) this.socket = undefined;
          if (fatal ?? error) reject(fatal ?? error); else resolve();
        }, () => {
          if (this.socket === socket) this.socket = undefined;
          reject(fatal ?? new DingtalkHaltedError());
        });
      };
      const abort = () => finish();
      const watchdog = (ms: number) => {
        clearTimeout(timer);
        timer = setTimeout(() => finish(new Error('dingtalk_stream_timeout')), ms);
        timer.unref?.();
      };
      const send = (value: string) => {
        if (closing || socket.readyState !== WebSocket.OPEN) return;
        try { socket.send(value); } catch { finish(new Error('dingtalk_stream_write_failed')); }
      };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) { finish(); return; }
      watchdog(10_000);
      socket.on('open', () => { if (!closing) { watchdog(120_000); onOpen(); } });
      socket.on('error', () => finish(new Error('dingtalk_stream_connection_failed')));
      socket.on('close', () => finish());
      socket.on('message', (raw: WebSocket.RawData) => {
        if (closing) return;
        watchdog(120_000);
        let frame: Record<string, any>;
        try {
          const text = raw.toString();
          if (Buffer.byteLength(text) > 1024 * 1024) { finish(new Error('dingtalk_frame_limit')); return; }
          frame = JSON.parse(text);
          if (!frame || typeof frame !== 'object' || !frame.headers || typeof frame.data !== 'string') return;
        } catch { return; }
        const { messageId, topic } = frame.headers;
        // SYSTEM/disconnect need not carry messageId (official wire example).
        if (frame.type === 'SYSTEM' && topic === 'disconnect') { finish(); return; }
        if (typeof messageId !== 'string' || messageId.length > 1024 || !messageId) return;
        if (frame.type === 'SYSTEM' && topic === 'ping') { send(dingtalkAck(messageId, frame.data)); return; }
        if (frame.type !== 'CALLBACK' || topic !== ROBOT_TOPIC) { send(dingtalkAck(messageId, '{}', 404)); return; }
        let body: unknown;
        try { body = JSON.parse(frame.data); }
        catch { send(dingtalkAck(messageId)); return; } // Poison input has no effect.
        if (++pending > 128) { finish(new Error('dingtalk_admission_backpressure')); return; }
        lane = lane.then(async () => {
          // close only stops NEW frames: CALLBACK is fire-and-forget, so a
          // callback queued before disconnect must still reach durable admission.
          if (fatal) return;
          try { await this.options.onMessage(body); }
          catch { finish(new DingtalkHaltedError()); return; }
          send(dingtalkAck(messageId));
        }).finally(() => { pending--; });
      });
    });
  }
}
