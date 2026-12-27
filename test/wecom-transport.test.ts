import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import { WecomTransport } from '../src/im/wecom/protocol/transport.js';
import { WecomDeliveryUncertainError } from '../src/im/wecom/protocol/types.js';
import { normalizeWecomMessage } from '../src/im/wecom/protocol/messages.js';
class Socket extends EventEmitter {
  sent: any[] = [];
  send(data: string, cb?: (error?: Error) => void) { this.sent.push(JSON.parse(data)); cb?.(); }
  close() { this.emit('close'); }
  terminate() { this.emit('close'); }
  receive(frame: unknown) { this.emit('message', Buffer.from(JSON.stringify(frame))); }
  ack(index = this.sent.length - 1, errcode = 0) { this.receive({headers:this.sent[index].headers,errcode}); }
}
const transports: WecomTransport[] = [];
const originalFetch = globalThis.fetch;
afterEach(async () => {
  globalThis.fetch = originalFetch;
  for (const transport of transports.splice(0)) await transport.stop();
  vi.useRealTimers();
});
/**
 * Attach a rejection handler now and assert after the triggering event. Bun's
 * `expect(promise).rejects` waits for the promise where it is called, so creating
 * the assertion before the event would observe a different settlement (or, under
 * fake timers, wait forever).
 */
const settled = (promise: Promise<unknown>) => promise.then(() => undefined, () => undefined);
async function setup() {
  const sockets: Socket[] = [];
  const onError = vi.fn(), onTerminalDisconnect = vi.fn(), onInboundEvent = vi.fn();
  const transport = new WecomTransport({botId:'bot',secret:'secret',onError,onTerminalDisconnect,onInboundEvent,ackTimeoutMs:50,heartbeatMs:100,reconnectMs:10,socketFactory:() => {const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket;}});
  transports.push(transport);
  const handler = vi.fn();
  const started = transport.start(handler);
  sockets[0].emit('open'); sockets[0].ack(); await started;
  return {transport,sockets,handler,onError,onTerminalDisconnect,onInboundEvent};
}
describe('WeCom native transport', () => {
  it('authenticates before start resolves and normalizes native identities', async () => {
    const {sockets,handler} = await setup();
    expect(sockets[0].sent[0]).toMatchObject({cmd:'aibot_subscribe',body:{bot_id:'bot',secret:'secret'}});
    sockets[0].receive({cmd:'aibot_msg_callback',headers:{req_id:'callback'},body:{msgid:'native',aibotid:'bot',chattype:'single',from:{userid:'user'},msgtype:'text',text:{content:'hello'}}});
    await Promise.resolve();
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({messageId:'native',userId:'user',conversationId:'user',text:'hello',replyContext:{requestId:'callback'}}));
  });
  it('只在认证成功发布已连接，网络关闭立即清除该证据', async () => {
    vi.useFakeTimers(); const states: string[] = []; const sockets: Socket[] = [];
    const transport = new WecomTransport({ botId: 'bot', secret: 'secret', onConnectionState: state => states.push(state), reconnectMs: 10,
      socketFactory: () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket; } });
    transports.push(transport); const started = transport.start();
    expect(states).toEqual(['connecting']); sockets[0].emit('open'); expect(states).not.toContain('connected');
    sockets[0].ack(); await started; expect(states.at(-1)).toBe('connected');
    sockets[0].close(); expect(states.at(-1)).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(10); expect(states.at(-1)).toBe('connecting');
    await transport.stop(); expect(states.at(-1)).toBe('disconnected');
  });
  it('reports fixed diagnostic signals for valid and invalid message callbacks without including payload', async () => {
    const {sockets,handler,onInboundEvent}=await setup();
    sockets[0].receive({cmd:'aibot_msg_callback',headers:{req_id:'private-request'},body:{msgid:'private-id',aibotid:'private-bot',chattype:'single',from:{userid:'private-user'},msgtype:'text',text:{content:'private text'}}});
    sockets[0].receive({cmd:'aibot_msg_callback',headers:{req_id:'invalid'},body:{msgtype:'text',text:{content:'private text'}}});
    sockets[0].receive({cmd:'aibot_event_callback',body:{event:{eventtype:'enter_chat'}}});
    await Promise.resolve();
    expect(onInboundEvent.mock.calls).toEqual([['callback_received'],['normalized'],['callback_received'],['invalid_message']]);
    expect(handler).toHaveBeenCalledTimes(1);
  });
  it('reports callbacks before authentication separately without changing their existing delivery behavior', async () => {
    const socket=new Socket(),onInboundEvent=vi.fn(),handler=vi.fn();
    const transport=new WecomTransport({botId:'bot',secret:'secret',socketFactory:()=>socket as unknown as WebSocket,onInboundEvent});transports.push(transport);
    const started=transport.start(handler);socket.emit('open');
    socket.receive({cmd:'aibot_msg_callback',headers:{req_id:'r'},body:{msgid:'m',chattype:'single',from:{userid:'u'},msgtype:'text',text:{content:'x'}}});
    socket.ack(0);await started;await Promise.resolve();
    expect(onInboundEvent.mock.calls).toEqual([['callback_received'],['callback_before_auth']]);
    expect(handler).not.toHaveBeenCalled();
  });
  it.each(['throw', 'reject'])('does not let a diagnostic observer %s interrupt message delivery', async failure => {
    const socket=new Socket(),handler=vi.fn(),onError=vi.fn();
    const transport=new WecomTransport({botId:'bot',secret:'secret',socketFactory:()=>socket as unknown as WebSocket,onInboundEvent:()=>{if (failure === 'reject') return Promise.reject(new Error('observer failed')); throw new Error('observer failed');},onError});transports.push(transport);
    const started=transport.start(handler);socket.emit('open');socket.ack();await started;
    socket.receive({cmd:'aibot_msg_callback',headers:{req_id:'r'},body:{msgid:'m',chattype:'single',from:{userid:'u'},msgtype:'text',text:{content:'x'}}});
    await Promise.resolve();expect(handler).toHaveBeenCalledTimes(1);expect(onError).not.toHaveBeenCalled();
  });
  it('keeps quoted content separate and parses mixed media without a synthetic thread', () => {
    const message = normalizeWecomMessage({msgid:'m',from:{userid:'u'},chattype:'group',chatid:'g',msgtype:'mixed',mixed:{msg_item:[{msgtype:'text',text:{content:'hi'}},{msgtype:'image',image:{url:'https://example.test/image',aeskey:'key'}}]},quote:{msgtype:'text',text:{content:'quoted'}}},'r');
    expect(message).toEqual({messageId:'m',userId:'u',conversationId:'g',chatType:'group',text:'hi',attachments:[{type:'image',url:'https://example.test/image',aesKey:'key'}],quote:{type:'text',text:'quoted'},replyContext:{requestId:'r'}});
    expect(normalizeWecomMessage({msgid:'m',from:{userid:'u'},chattype:'group'},'r')).toBeUndefined();
  });
  it('serializes updates by callback request id and propagates negative ACKs', async () => {
    const {transport,sockets} = await setup(); const socket=sockets[0];
    const first=transport.replyStream('r',{id:'s',content:'working',finish:false});
    const second=transport.replyStream('r',{id:'s',content:'done',finish:true});
    const secondSettled=settled(second);
    expect(socket.sent).toHaveLength(2); socket.ack(); await first;
    expect(socket.sent).toHaveLength(3); expect(socket.sent[2].body.stream).toEqual({id:'s',content:'done',finish:true});
    socket.ack(2,42); await secondSettled; await expect(second).rejects.toThrow('42');
    const pushed=transport.send('group','result'); expect(socket.sent[3]).toMatchObject({cmd:'aibot_send_msg',body:{chatid:'group',msgtype:'markdown',markdown:{content:'result'}}}); socket.ack(); await pushed;
  });
  it('fails all updates on ACK timeout instead of misattributing a late ACK', async () => {
    vi.useFakeTimers(); const {transport,sockets}=await setup();
    const first=transport.replyStream('r',{id:'s',content:'one',finish:false});
    const second=transport.replyStream('r',{id:'s',content:'two',finish:true});
    const bothSettled=Promise.all([settled(first),settled(second)]);
    await vi.advanceTimersByTimeAsync(51); await bothSettled;
    await expect(first).rejects.toThrow('timed out'); await expect(second).rejects.toThrow('timed out');
    expect(sockets[0].sent).toHaveLength(2);
    const late = transport.replyStream('r',{id:'s',content:'late',finish:true}).catch(error => error);
    await vi.advanceTimersByTimeAsync(51);
    expect(sockets[0].sent.filter(frame => frame.cmd === 'aibot_respond_msg')).toHaveLength(1);
    expect(await late).toBeInstanceOf(Error);
    sockets[0].ack();
  });
  it('ignores malformed ACKs without shifting a callback queue or extending its deadline', async () => {
    vi.useFakeTimers();
    const { transport, sockets: [socket] } = await setup();
    const first = transport.replyStream('r', { id: 's', content: 'one', finish: false }).catch(e => e);
    const second = transport.replyStream('r', { id: 's', content: 'two', finish: true }).catch(e => e);
    const { headers } = socket.sent[1];
    for (const errcode of [undefined, null, '0', '42', false, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      socket.receive({ headers, errcode });
    }
    expect(socket.sent).toHaveLength(2);
    socket.ack(1);
    expect(await first).toBeUndefined();
    expect(socket.sent).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(40);
    socket.receive({ headers, errcode: null });
    await vi.advanceTimersByTimeAsync(11);
    expect(await second).toBeInstanceOf(WecomDeliveryUncertainError);
  });
  it('settles an explicit refusal even when its optional reason is malformed', async () => {
    const { transport, sockets: [socket] } = await setup();
    const pending = transport.send('group', 'update').catch(error => error);
    socket.receive({ headers: socket.sent[1].headers, errcode: -1, errmsg: { toString: null } });
    const refusal = await pending;
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal).not.toBeInstanceOf(WecomDeliveryUncertainError);
  });
  it('reconnects on network closure but stays stopped after replacement', async () => {
    vi.useFakeTimers(); const {sockets,onTerminalDisconnect}=await setup(); sockets[0].close();
    expect(onTerminalDisconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10); expect(sockets).toHaveLength(2);
    sockets[1].emit('open'); sockets[1].ack();
    sockets[1].receive({cmd:'aibot_event_callback',body:{event:{eventtype:'disconnected_event'}}});
    expect(onTerminalDisconnect).toHaveBeenCalledExactlyOnceWith('replaced');
    await vi.advanceTimersByTimeAsync(10000); expect(sockets).toHaveLength(2);
  });
  it('does not dispatch queued callbacks after terminal replacement', async () => {
    const {sockets,handler,onTerminalDisconnect}=await setup();
    sockets[0].receive({cmd:'aibot_msg_callback',headers:{req_id:'r'},body:{msgid:'m',chattype:'single',from:{userid:'u'},msgtype:'text',text:{content:'x'}}});
    sockets[0].receive({cmd:'aibot_event_callback',body:{event:{eventtype:'disconnected_event'}}});
    await Promise.resolve();
    expect(onTerminalDisconnect).toHaveBeenCalledExactlyOnceWith('replaced');
    expect(handler).not.toHaveBeenCalled();
  });
  it('detects missing heartbeat ACKs and catches application handler failures', async () => {
    vi.useFakeTimers(); const {sockets,handler,onError}=await setup();
    handler.mockRejectedValueOnce(new Error('handler failed'));
    sockets[0].receive({cmd:'aibot_msg_callback',headers:{req_id:'r'},body:{msgid:'m',chattype:'single',from:{userid:'u'},msgtype:'text',text:{content:'x'}}});
    await vi.advanceTimersByTimeAsync(300); expect(onError).toHaveBeenCalledWith(expect.objectContaining({message:'handler failed'}));
    await vi.advanceTimersByTimeAsync(10); expect(sockets).toHaveLength(2);
  });
  it('closes pending replies and cancels future heartbeat/reconnect work on stop', async () => {
    vi.useFakeTimers(); const {transport,sockets}=await setup();
    const pending=transport.replyStream('r',{id:'s',content:'working',finish:false});
    const pendingSettled=settled(pending);
    await transport.stop(); await pendingSettled; await expect(pending).rejects.toThrow('stopped');
    await vi.advanceTimersByTimeAsync(10000);
    expect(sockets).toHaveLength(1); expect(sockets[0].sent).toHaveLength(2);
    await expect(transport.send('u','later')).rejects.toThrow('not authenticated');
  });
  it.each(['connecting', 'authenticating', 'reconnect_wait'])('stop settles pending startup during %s', async phase => {
    vi.useFakeTimers(); const socket = new Socket(), terminal=vi.fn();
    const transport = new WecomTransport({botId:'b',secret:'s',socketFactory:()=>socket as unknown as WebSocket,onTerminalDisconnect:terminal}); transports.push(transport);
    const started=transport.start().catch(error=>error);
    if (phase !== 'connecting') socket.emit('open');
    if (phase === 'reconnect_wait') socket.close();
    await transport.stop(); expect(await started).toBeInstanceOf(Error);
    await vi.advanceTimersByTimeAsync(100000);
    expect(terminal).not.toHaveBeenCalled();
    expect(socket.sent).toHaveLength(phase === 'connecting' ? 0 : 1);
  });
  it('reports exhausted recovery and settles startup after repeated unreachable connections', async () => {
    vi.useFakeTimers(); const terminal=vi.fn(), factory=vi.fn(()=>new Socket());
    const transport=new WecomTransport({botId:'b',secret:'s',socketFactory:()=>factory() as unknown as WebSocket,onTerminalDisconnect:terminal,ackTimeoutMs:10,reconnectMs:1}); transports.push(transport);
    const started=transport.start().catch(error=>error);
    await vi.advanceTimersByTimeAsync(10000);
    expect(await started).toBeInstanceOf(Error);
    expect(terminal).toHaveBeenCalledExactlyOnceWith('reconnect_exhausted');
    const count=factory.mock.calls.length; await vi.advanceTimersByTimeAsync(100000);
    expect(factory).toHaveBeenCalledTimes(count);
  });
  it('rejects authentication errors and oversized UTF-8 streams', async () => {
    const socket=new Socket(), terminal=vi.fn(); const transport=new WecomTransport({botId:'b',secret:'s',socketFactory:()=>socket as unknown as WebSocket,onTerminalDisconnect:terminal}); transports.push(transport);
    const started=transport.start(); const startSettled=settled(started); socket.emit('open'); socket.ack(0,400); await startSettled;
    await expect(started).rejects.toThrow('authentication rejected');
    expect(terminal).toHaveBeenCalledExactlyOnceWith('authentication_failed');
    await expect(transport.replyStream('r',{id:'s',content:'界'.repeat(7000),finish:true})).rejects.toThrow('20480');
  });

  describe('topic access token singleflight & safe auth retry', () => {
    const jsonResponse = (payload: unknown) => ({ json: async () => payload }) as unknown as Response;
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };

    it('merges concurrent cold-start topicAccessToken calls into a single get_token request', async () => {
      const transport = new WecomTransport({ botId: 'bot', secret: 'secret' });
      transports.push(transport);
      const tokenGate = deferred<Response>();
      let tokenCalls = 0;
      const usedTokens: string[] = [];

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/aibot/get_token')) {
          tokenCalls += 1;
          return tokenGate.promise;
        }
        usedTokens.push(new URL(url).searchParams.get('access_token') ?? '');
        return jsonResponse({ errcode: 0, post_id: `p-${usedTokens.length}` });
      }) as typeof fetch;

      const calls = [1, 2, 3, 4, 5].map(i => transport.topicRequest('send_reply', { n: i }));
      // Yield a microtask so all concurrent callers reach topicAccessToken before resolving get_token.
      await Promise.resolve();
      expect(tokenCalls).toBe(1);

      tokenGate.resolve(jsonResponse({ access_token: 'tok-sf-1', expires_in: 7200 }));
      const results = await Promise.all(calls);

      expect(tokenCalls).toBe(1);
      expect(usedTokens).toEqual(['tok-sf-1', 'tok-sf-1', 'tok-sf-1', 'tok-sf-1', 'tok-sf-1']);
      expect(results).toHaveLength(5);
    });

    it('clears inflight token promise after failure so subsequent calls can recover', async () => {
      const transport = new WecomTransport({ botId: 'bot', secret: 'secret' });
      transports.push(transport);
      const firstGate = deferred<Response>();
      let tokenCalls = 0;

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/aibot/get_token')) {
          tokenCalls += 1;
          if (tokenCalls === 1) return firstGate.promise;
          return jsonResponse({ access_token: 'tok-recovered', expires_in: 7200 });
        }
        return jsonResponse({ errcode: 0, token: new URL(url).searchParams.get('access_token') });
      }) as typeof fetch;

      const p1 = transport.topicRequest('send_reply', { n: 1 }).catch(e => e);
      const p2 = transport.topicRequest('send_reply', { n: 2 }).catch(e => e);
      await Promise.resolve();
      expect(tokenCalls).toBe(1);

      firstGate.resolve(jsonResponse({ errcode: 40013, errmsg: 'bad bot' }));
      expect(await p1).toBeInstanceOf(Error);
      expect(await p2).toBeInstanceOf(Error);

      const ok = await transport.topicRequest<{ errcode: number; token: string }>('send_reply', { n: 3 });
      expect(tokenCalls).toBe(2);
      expect(ok).toEqual({ errcode: 0, token: 'tok-recovered' });
    });

    it('stop clears cached topicToken and prevents stale inflight token from repopulating cache', async () => {
      const transport = new WecomTransport({ botId: 'bot', secret: 'secret' });
      transports.push(transport);
      const staleGate = deferred<Response>();
      let tokenCalls = 0;
      const usedTokens: string[] = [];

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/aibot/get_token')) {
          tokenCalls += 1;
          if (tokenCalls === 1) return staleGate.promise;
          return jsonResponse({ access_token: `tok-${tokenCalls}`, expires_in: 7200 });
        }
        usedTokens.push(new URL(url).searchParams.get('access_token') ?? '');
        return jsonResponse({ errcode: 0 });
      }) as typeof fetch;

      // Start an inflight get_token, then stop() before it resolves.
      const beforeStop = transport.topicRequest('send_reply', { phase: 'before' });
      await Promise.resolve();
      expect(tokenCalls).toBe(1);
      await transport.stop();

      // Even after the stale inflight resolves, cache must stay clean so next call fetches a fresh token.
      staleGate.resolve(jsonResponse({ access_token: 'tok-stale', expires_in: 7200 }));
      await beforeStop;

      await transport.topicRequest('send_reply', { phase: 'after' });
      expect(tokenCalls).toBe(2);
      expect(usedTokens).toEqual(['tok-stale', 'tok-2']);

      // Cached token must also be cleared on stop().
      await transport.stop();
      await transport.topicRequest('send_reply', { phase: 'after-second-stop' });
      expect(tokenCalls).toBe(3);
      expect(usedTokens.at(-1)).toBe('tok-3');
    });

    it.each([40014, 42001, 40001])('invalidates stale token and retries once on explicit auth rejection %i', async errcode => {
      const transport = new WecomTransport({ botId: 'bot', secret: 'secret' });
      transports.push(transport);
      let tokenCalls = 0;
      const topicTokens: string[] = [];

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/aibot/get_token')) {
          tokenCalls += 1;
          return jsonResponse({ access_token: `tok-${tokenCalls}`, expires_in: 7200 });
        }
        const tok = new URL(url).searchParams.get('access_token') ?? '';
        topicTokens.push(tok);
        if (tok === 'tok-1') return jsonResponse({ errcode, errmsg: 'token invalid or expired' });
        return jsonResponse({ errcode: 0, post_id: 'post-ok' });
      }) as typeof fetch;

      const postId = await transport.sendTopicPost('topic-1', 'hello');
      expect(postId).toBe('post-ok');
      expect(tokenCalls).toBe(2);
      expect(topicTokens).toEqual(['tok-1', 'tok-2']);

      // Subsequent request reuses the refreshed cached token without extra get_token call.
      await transport.sendTopicPost('topic-1', 'second');
      expect(tokenCalls).toBe(2);
      expect(topicTokens).toEqual(['tok-1', 'tok-2', 'tok-2']);
    });

    it('retries auth rejection at most once even if the refreshed token is also rejected', async () => {
      const transport = new WecomTransport({ botId: 'bot', secret: 'secret' });
      transports.push(transport);
      let tokenCalls = 0;
      let topicCalls = 0;

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/aibot/get_token')) {
          tokenCalls += 1;
          return jsonResponse({ access_token: `tok-${tokenCalls}`, expires_in: 7200 });
        }
        topicCalls += 1;
        return jsonResponse({ errcode: 40014, errmsg: 'still invalid' });
      }) as typeof fetch;

      const res = await transport.topicRequest<{ errcode?: number }>('send_post', { topic_id: 't', content: 'x' });
      expect(res.errcode).toBe(40014);
      expect(tokenCalls).toBe(2);
      expect(topicCalls).toBe(2);
    });

    it('does not evict a newly refreshed token when a concurrent request with the old token fails later', async () => {
      const transport = new WecomTransport({ botId: 'bot', secret: 'secret' });
      transports.push(transport);
      let tokenCalls = 0;
      const req1Gate = deferred<Response>();
      const req2Gate = deferred<Response>();
      const bothSent = deferred<void>();
      const topicTokens: string[] = [];

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/aibot/get_token')) {
          tokenCalls += 1;
          return jsonResponse({ access_token: `tok-${tokenCalls}`, expires_in: 7200 });
        }
        const tok = new URL(url).searchParams.get('access_token') ?? '';
        topicTokens.push(tok);
        if (topicTokens.length === 2) bothSent.resolve();
        const body = JSON.parse(String(init?.body ?? '{}')) as { req?: number };
        if (tok === 'tok-1') {
          return body.req === 1 ? req1Gate.promise : req2Gate.promise;
        }
        return jsonResponse({ errcode: 0, req: body.req });
      }) as typeof fetch;

      // Both concurrent calls obtain tok-1 via singleflight.
      const r1 = transport.topicRequest('send_reply', { req: 1 });
      const r2 = transport.topicRequest('send_reply', { req: 2 });
      await bothSent.promise;
      expect(tokenCalls).toBe(1);
      expect(topicTokens).toEqual(['tok-1', 'tok-1']);

      // r1 receives 42001 first, invalidates tok-1, refreshes to tok-2, and succeeds.
      req1Gate.resolve(jsonResponse({ errcode: 42001, errmsg: 'expired' }));
      expect(await r1).toEqual({ errcode: 0, req: 1 });
      expect(tokenCalls).toBe(2);

      // r2 receives 42001 later with stale tok-1; it must NOT clear tok-2 or call get_token again.
      req2Gate.resolve(jsonResponse({ errcode: 42001, errmsg: 'expired' }));
      expect(await r2).toEqual({ errcode: 0, req: 2 });
      expect(tokenCalls).toBe(2);
      expect(topicTokens).toEqual(['tok-1', 'tok-1', 'tok-2', 'tok-2']);
    });

    it('never retries non-auth rejections or uncertain delivery failures (network, non-JSON, timeout)', async () => {
      const transport = new WecomTransport({ botId: 'bot', secret: 'secret' });
      transports.push(transport);
      let tokenCalls = 0;
      let topicCalls = 0;
      let mode: 'business' | 'network' | 'non-json' | 'timeout' = 'business';

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/aibot/get_token')) {
          tokenCalls += 1;
          return jsonResponse({ access_token: 'tok-stable', expires_in: 7200 });
        }
        topicCalls += 1;
        if (mode === 'business') return jsonResponse({ errcode: 45009, errmsg: 'rate limited' });
        if (mode === 'network') throw new Error('ECONNRESET');
        if (mode === 'non-json') return { json: async () => { throw new SyntaxError('bad json'); } } as unknown as Response;
        const abortErr = new Error('aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }) as typeof fetch;

      const biz = await transport.topicRequest<{ errcode?: number }>('send_post', { topic_id: 't', content: 'a' });
      expect(biz.errcode).toBe(45009);
      expect(topicCalls).toBe(1);
      expect(tokenCalls).toBe(1);

      mode = 'network';
      const netErr = await transport.sendTopicPost('t', 'b').catch(e => e);
      expect(netErr).toBeInstanceOf(WecomDeliveryUncertainError);
      expect(topicCalls).toBe(2);
      expect(tokenCalls).toBe(1);

      mode = 'non-json';
      const jsonErr = await transport.sendTopicPost('t', 'c').catch(e => e);
      expect(jsonErr).toBeInstanceOf(WecomDeliveryUncertainError);
      expect(topicCalls).toBe(3);
      expect(tokenCalls).toBe(1);

      mode = 'timeout';
      const timeoutErr = await transport.sendTopicPost('t', 'd').catch(e => e);
      expect(timeoutErr).toBeInstanceOf(WecomDeliveryUncertainError);
      expect(topicCalls).toBe(4);
      expect(tokenCalls).toBe(1);
    });
  });

  describe('stale socket callback isolation & heartbeat send error protection', () => {
    it('ignores delayed send error callback from a previous socket after reconnect', async () => {
      vi.useFakeTimers();
      let delayedSendCb: ((error?: Error) => void) | undefined;
      const sockets: Socket[] = [];
      const onError = vi.fn();

      const transport = new WecomTransport({
        botId: 'bot',
        secret: 'secret',
        onError,
        ackTimeoutMs: 200,
        heartbeatMs: 1000,
        reconnectMs: 10,
        socketFactory: () => {
          const socket = new Socket();
          if (sockets.length === 0) {
            const origSend = socket.send.bind(socket);
            socket.send = (data: string, cb?: (error?: Error) => void) => {
              const parsed = JSON.parse(data);
              if (parsed.cmd === 'aibot_send_msg') {
                socket.sent.push(parsed);
                delayedSendCb = cb;
                return;
              }
              origSend(data, cb);
            };
          }
          sockets.push(socket);
          return socket as unknown as WebSocket;
        },
      });
      transports.push(transport);

      const started = transport.start();
      sockets[0].emit('open');
      sockets[0].ack();
      await started;

      // Queue a send on socket[0] whose send callback is delayed.
      const oldSend = transport.send('group', 'old-msg').catch(e => e);
      expect(delayedSendCb).toBeTypeOf('function');

      // socket[0] drops and reconnects to socket[1].
      sockets[0].close();
      expect(await oldSend).toBeInstanceOf(WecomDeliveryUncertainError);

      await vi.advanceTimersByTimeAsync(10);
      expect(sockets).toHaveLength(2);
      sockets[1].emit('open');
      sockets[1].ack();

      // Enqueue a fresh send on the newly authenticated socket[1].
      const newSend = transport.send('group', 'new-msg');
      expect(sockets[1].sent).toHaveLength(2);

      // Now the stale socket[0] fires its delayed send error callback.
      delayedSendCb!(new Error('stale socket EPIPE'));

      // The new socket's queued request must survive and resolve cleanly on ACK.
      sockets[1].ack();
      await expect(newSend).resolves.toBeUndefined();
    });

    it('ignores synchronous send throw after socket has already been replaced or closed', async () => {
      vi.useFakeTimers();
      const sockets: Socket[] = [];
      const transport = new WecomTransport({
        botId: 'bot',
        secret: 'secret',
        ackTimeoutMs: 200,
        heartbeatMs: 1000,
        reconnectMs: 10,
        socketFactory: () => {
          const socket = new Socket();
          if (sockets.length === 0) {
            const origSend = socket.send.bind(socket);
            socket.send = (data: string, cb?: (error?: Error) => void) => {
              const parsed = JSON.parse(data);
              if (parsed.cmd === 'aibot_send_msg') {
                // Close triggers failAll and clears this.socket before throwing.
                socket.close();
                throw new Error('socket closed mid-send');
              }
              origSend(data, cb);
            };
          }
          sockets.push(socket);
          return socket as unknown as WebSocket;
        },
      });
      transports.push(transport);

      const started = transport.start();
      sockets[0].emit('open');
      sockets[0].ack();
      await started;

      const failed = await transport.send('group', 'boom').catch(e => e);
      expect(failed).toBeInstanceOf(WecomDeliveryUncertainError);

      await vi.advanceTimersByTimeAsync(10);
      sockets[1].emit('open');
      sockets[1].ack();
      const next = transport.send('group', 'after-recover');
      sockets[1].ack();
      await expect(next).resolves.toBeUndefined();
    });

    it.each(['sync-throw', 'async-callback'] as const)(
      'catches heartbeat ping send failure (%s) without crashing and triggers reconnect',
      async failureMode => {
        vi.useFakeTimers();
        const sockets: Socket[] = [];
        const onError = vi.fn();

        const transport = new WecomTransport({
          botId: 'bot',
          secret: 'secret',
          onError,
          ackTimeoutMs: 200,
          heartbeatMs: 100,
          reconnectMs: 10,
          socketFactory: () => {
            const socket = new Socket();
            if (sockets.length === 0) {
              const origSend = socket.send.bind(socket);
              socket.send = (data: string, cb?: (error?: Error) => void) => {
                const parsed = JSON.parse(data);
                if (parsed.cmd === 'ping') {
                  if (failureMode === 'sync-throw') {
                    throw new Error('ping sync write failed');
                  }
                  cb?.(new Error('ping async write failed'));
                  return;
                }
                origSend(data, cb);
              };
            }
            sockets.push(socket);
            return socket as unknown as WebSocket;
          },
        });
        transports.push(transport);

        const started = transport.start();
        sockets[0].emit('open');
        sockets[0].ack();
        await started;

        await vi.advanceTimersByTimeAsync(100);
        expect(onError).toHaveBeenCalledWith(expect.objectContaining({
          message: failureMode === 'sync-throw' ? 'ping sync write failed' : 'ping async write failed',
        }));

        await vi.advanceTimersByTimeAsync(10);
        expect(sockets).toHaveLength(2);
      },
    );
  });
});
