import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import WebSocket from 'ws';

const RPC_TIMEOUT_MS = 10_000;
const RECEIVED_FRAME_LIMIT = 64 * 1024 * 1024;
/**
 * No journal frame for this long means the observation stream is silently
 * stalled (Host freeze or a half-open proxy that never closes the socket).
 * Long model/tool steps still emit step/tool/assistant events well inside this
 * window; a timeout reconnects and replays history, which is safe because the
 * prompt request id is idempotent and an executed step fails closed.
 */
const FOLLOW_IDLE_MS = 300_000;

export function dshWebUrl(value: string | undefined, name: string): URL {
  let url: URL;
  try { url = new URL(value ?? ''); }
  catch { throw new Error(`${name} must be the DSH Web root URL`); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be HTTPS or loopback HTTP without credentials, query, or fragment`);
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

/** Keep the launch token out of argv, the BotMux environment and error text. */
export function readDshWebToken(path: string): string {
  let fd: number | undefined;
  try {
    if (!isAbsolute(path)) throw new Error('absolute path required');
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || typeof process.getuid !== 'function' || stat.uid !== process.getuid()
        || (stat.mode & 0o077) || stat.size > 128) throw new Error('invalid token file');
    const buffer = Buffer.alloc(129);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    const token = buffer.toString('utf8', 0, length).trim();
    buffer.fill(0);
    if (/^[A-Za-z0-9_-]{43}$/.test(token)) return token;
    throw new Error('invalid launch token');
  } catch {
    throw new Error('BOTMUX_DSH_WEB_TOKEN_FILE must be a private file owned by BotMux containing the current DSH launch token');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export class DshGatewayUnavailable extends Error {}

export class DshGatewayRpcError extends Error {
  constructor(readonly code: string) { super(`DSH API Gateway rejected the request (${code})`); }
}

function remoteError(value: unknown): DshGatewayRpcError {
  const code = (value as { code?: unknown } | null)?.code;
  return new DshGatewayRpcError(typeof code === 'string' && /^[a-z][a-z0-9/-]{0,100}$/.test(code) ? code : 'unknown');
}

export interface DshJournalEvent {
  seq: number;
  type: string;
  data: Record<string, unknown>;
}

interface EventEntry { type: 'event'; event: DshJournalEvent }
interface EventPage { cursor: number; records: EventEntry[]; hasMore: boolean }
export interface DshSnapshot extends EventPage { type: 'snapshot'; header: { id: string; cwd?: string } }
type FollowFrame = DshSnapshot | EventEntry;

export class DshWebGateway {
  private constructor(private readonly base: URL, private readonly cookie: string, private readonly socket: WebSocket) {
    // `ws` can emit an error while idle, after the stream has cleaned up.
    socket.on('error', () => {});
  }

  static async connect(base: URL, tokenFile: string, signal?: AbortSignal): Promise<DshWebGateway> {
    const token = readDshWebToken(tokenFile);
    const connect = new URL('connect', base);
    connect.searchParams.set('token', token);
    // A passive connection only follows the named session, without claiming
    // DSH's browser-side interactions.
    connect.searchParams.set('interactions', 'none');
    connect.hash = '';
    const expected = new URL('api/remote.mux', base);
    let response: Response;
    try {
      response = await fetch(connect, { redirect: 'manual', signal: AbortSignal.any([AbortSignal.timeout(RPC_TIMEOUT_MS), ...(signal ? [signal] : [])]) });
    } catch {
      signal?.throwIfAborted();
      throw new DshGatewayUnavailable('DSH API Gateway connection unavailable');
    }
    const cookie = response.headers.getSetCookie()[0]?.split(';', 1)[0];
    const location = response.headers.get('location');
    await response.body?.cancel();
    if ([401, 403].includes(response.status)) throw new DshGatewayRpcError('gateway/unauthorized');
    if (response.status >= 500) throw new DshGatewayUnavailable('DSH API Gateway connection unavailable');
    if (response.status !== 302 || !cookie || !location || new URL(location, connect).href !== expected.href) {
      throw new Error('DSH API Gateway did not provide its expected authenticated WebSocket');
    }
    signal?.throwIfAborted();
    expected.protocol = expected.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(expected, { headers: { Cookie: cookie }, handshakeTimeout: RPC_TIMEOUT_MS,
      maxPayload: RECEIVED_FRAME_LIMIT });
    const gateway = new DshWebGateway(base, cookie, socket);
    await new Promise<void>((resolve, reject) => {
      const aborted = () => { finish(); socket.terminate(); reject(signal?.reason); };
      const failed = () => { finish(); reject(new DshGatewayUnavailable('DSH API Gateway WebSocket unavailable')); };
      const opened = () => { finish(); resolve(); };
      function finish() {
        signal?.removeEventListener('abort', aborted);
        socket.off('open', opened).off('error', failed).off('close', failed);
      }
      socket.once('open', opened).once('error', failed).once('close', failed);
      signal?.addEventListener('abort', aborted, { once: true });
    });
    return gateway;
  }

  get connected(): boolean { return this.socket.readyState === WebSocket.OPEN; }
  close(): void { this.socket.terminate(); }

  async call<T>(endpoint: string, request: object | undefined, signal?: AbortSignal): Promise<T> {
    const rpcId = randomUUID();
    let response: Response;
    let body: { rpcId?: unknown; result?: { ok: boolean; value: T; error: unknown } };
    try {
      response = await fetch(new URL(`api/${endpoint}`, this.base), {
        method: 'POST', redirect: 'manual', headers: { Cookie: this.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args: request ? { request } : {} } }),
        signal: AbortSignal.any([AbortSignal.timeout(RPC_TIMEOUT_MS), ...(signal ? [signal] : [])]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status >= 500) throw new DshGatewayUnavailable('DSH API Gateway unavailable');
        throw new DshGatewayRpcError(`gateway/http-${response.status}`);
      }
      body = await response.json();
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof DshGatewayRpcError && this.connected) throw error;
      throw new DshGatewayUnavailable(`DSH API Gateway did not answer ${endpoint}`);
    }
    if (body?.rpcId !== rpcId || typeof body.result?.ok !== 'boolean') throw new Error('Invalid DSH API Gateway response');
    if (!body.result.ok) throw remoteError(body.result.error);
    return body.result.value;
  }

  async *follow(sessionId: string, signal: AbortSignal, activate = false, idleMs: number = FOLLOW_IDLE_MS): AsyncGenerator<FollowFrame> {
    const streamId = randomUUID();
    const socket = this.socket;
    const frames: Array<{ type: string; value?: FollowFrame; error?: unknown; bytes: number }> = [];
    let bufferedBytes = 0;
    let wake: (() => void) | undefined;
    let failure: unknown;
    let ended = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const disconnected = () => { failure = new DshGatewayUnavailable('DSH API Gateway WebSocket closed'); wake?.(); };
    const aborted = () => { failure = signal.reason; wake?.(); };
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        failure = new DshGatewayUnavailable('DSH API Gateway follow stream idle');
        wake?.();
      }, idleMs);
    };
    const receive = (raw: WebSocket.RawData) => {
      try {
        const frame = JSON.parse(raw.toString());
        if (frame.streamId !== streamId) return;
        armIdle();
        const bytes = Array.isArray(raw) ? raw.reduce((sum, item) => sum + item.length, 0) : raw.byteLength;
        bufferedBytes += bytes;
        if (bufferedBytes > RECEIVED_FRAME_LIMIT || frames.length >= 2048) {
          throw new DshGatewayUnavailable('DSH API Gateway observation backlog exceeded');
        }
        frames.push({ ...frame, bytes });
      } catch (error) {
        failure = error;
      }
      wake?.();
    };
    signal.throwIfAborted();
    if (!this.connected) throw new DshGatewayUnavailable('DSH API Gateway WebSocket closed');
    socket.on('message', receive).once('close', disconnected).once('error', disconnected);
    signal.addEventListener('abort', aborted, { once: true });
    const send = (frame: object) => socket.send(JSON.stringify({ ...frame, streamId }));
    const opening = setTimeout(() => { failure = new DshGatewayUnavailable('DSH API Gateway follow did not open'); wake?.(); }, RPC_TIMEOUT_MS);
    armIdle();
    try {
      send({ type: 'open', endpoint: 'session/follow', payload: { args: {
        request: { address: { kind: 'session', sessionId }, maxMessages: 32, ...(activate ? { activate } : {}) },
      } } });
      while (!ended) {
        if (failure) throw failure;
        const frame = frames.shift();
        if (!frame) {
          await new Promise<void>(resolve => { wake = resolve; });
          wake = undefined;
          continue;
        }
        bufferedBytes -= frame.bytes;
        clearTimeout(opening);
        switch (frame.type) {
          case 'item':
            if (frame.value?.type !== 'snapshot' && frame.value?.type !== 'event') throw new Error('Invalid DSH session follow item');
            yield frame.value;
            break;
          case 'end': ended = true; throw new DshGatewayUnavailable('DSH API Gateway ended session follow');
          case 'error': ended = true; throw remoteError(frame.error);
          default: throw new Error('Invalid DSH session follow frame');
        }
      }
    } finally {
      clearTimeout(opening);
      clearTimeout(idleTimer);
      signal.removeEventListener('abort', aborted);
      socket.off('message', receive).off('close', disconnected).off('error', disconnected);
      if (!ended && this.connected) send({ type: 'cancel' });
    }
  }

  /** The official follow stream exposes an opening cut, so get the rest of
   * the range using cold-safe events pages pinned at that same cut. */
  async *history(sessionId: string, snapshot: DshSnapshot, after: number, signal: AbortSignal): AsyncGenerator<DshJournalEvent> {
    if (snapshot.header.id !== sessionId || !Number.isSafeInteger(snapshot.cursor) || snapshot.cursor < after) {
      throw new Error('DSH session history changed while reconnecting');
    }
    const pages = [snapshot.records];
    let before = snapshot.records[0]?.event.seq ?? snapshot.cursor + 1;
    while (before > after + 1) {
      const page = await this.call<EventPage>('session/events', {
        address: { kind: 'session', sessionId }, throughSeq: snapshot.cursor, beforeSeq: before, maxMessages: 32,
      }, signal);
      const first = page.records[0]?.event.seq;
      if (page.cursor !== snapshot.cursor || first === undefined || first >= before) throw new Error('DSH session history has a gap');
      pages.push(page.records);
      before = first;
    }
    let cursor = after;
    for (const page of pages.reverse()) {
      for (const { event } of page) {
        if (event.seq <= after) continue;
        if (event.seq !== ++cursor) throw new Error('DSH session history has a gap');
        yield event;
      }
    }
    if (cursor !== snapshot.cursor) throw new Error('DSH session history ended before the opening cut');
  }
}
