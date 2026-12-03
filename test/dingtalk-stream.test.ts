import { describe, expect, it } from 'vitest';
import { DingtalkStream } from '../src/im/dingtalk/protocol/transport.js';
import { DingtalkHaltedError, ROBOT_TOPIC } from '../src/im/dingtalk/protocol/types.js';
import { deferred, dingtalkMessage, FakeDingtalkSocket, flushDingtalk } from './helpers/dingtalk.js';

function frame(data: unknown = dingtalkMessage(), messageId = 'wire-id') {
  return { specVersion: '1.0', type: 'CALLBACK',
    headers: { topic: ROBOT_TOPIC, messageId, contentType: 'application/json' },
    data: JSON.stringify(data) };
}
function fixture(onMessage: (body: unknown) => unknown | Promise<unknown>) {
  const sockets: FakeDingtalkSocket[] = [];
  const waits: Array<ReturnType<typeof deferred<void>>> = [];
  let registrations = 0;
  const stream = new DingtalkStream({
    clientId: 'fake-client', secret: () => 'fake-secret', onMessage,
    request: (async (_url, init) => {
      registrations++;
      expect(JSON.parse(String(init?.body)).subscriptions).toEqual([{ type: 'CALLBACK', topic: ROBOT_TOPIC }]);
      return new Response(JSON.stringify({ endpoint: 'wss://wss-open-connection.dingtalk.com/connect', ticket: `fake-${registrations}` }));
    }) as typeof fetch,
    socketFactory: (_url, options) => {
      expect(options.followRedirects).toBe(false);
      const socket = new FakeDingtalkSocket(); sockets.push(socket); return socket.asSocket();
    },
    sleep: async (_ms, signal) => {
      if (signal.aborted) return;
      const wait = deferred<void>(); waits.push(wait);
      const finish = () => wait.resolve();
      signal.addEventListener('abort', finish, { once: true });
      try { await wait.promise; } finally { signal.removeEventListener('abort', finish); }
    },
  });
  const running = stream.start();
  void running.catch(() => {});
  return { stream, running, sockets, waits, registrations: () => registrations };
}

describe('DingTalk Stream protocol', () => {
  it('decodes the inner JSON, ACKs after durable admission and answers ping beside admission', async () => {
    const admission = deferred<void>();
    const seen: unknown[] = [];
    const f = fixture(body => { seen.push(body); return admission.promise; });
    try {
      await flushDingtalk(); const socket = f.sockets[0]; socket.open();
      socket.frame(frame()); await flushDingtalk();
      expect(seen).toEqual([dingtalkMessage()]);
      expect(socket.sent).toEqual([]);
      socket.frame({ type: 'SYSTEM', headers: { topic: 'ping', messageId: 'ping-id' }, data: '{"opaque":"probe"}' });
      expect(JSON.parse(socket.sent[0])).toMatchObject({ headers: { messageId: 'ping-id' }, data: '{"opaque":"probe"}' });
      admission.resolve(); await flushDingtalk();
      expect(JSON.parse(socket.sent[1])).toMatchObject({ code: 200, headers: { messageId: 'wire-id' } });
    } finally { admission.resolve(); await f.stream.stop(); }
  });
  it('durable admission failure stops the connection with no ACK and no reconnect', async () => {
    const f = fixture(() => { throw new DingtalkHaltedError(); });
    await flushDingtalk(); const socket = f.sockets[0]; socket.open(); socket.frame(frame());
    await expect(f.running).rejects.toBeInstanceOf(DingtalkHaltedError);
    expect(socket.sent).toEqual([]);
    expect(socket.terminated).toBe(true);
    expect(f.registrations()).toBe(1);
    await f.stream.stop();
  });
  it('ignores malformed outer/inner JSON without executing a turn', async () => {
    let calls = 0;
    const f = fixture(() => { calls++; });
    try {
      await flushDingtalk(); const socket = f.sockets[0]; socket.open();
      socket.emit('message', Buffer.from('{broken'));
      socket.frame({ ...frame(), data: '{broken' });
      await flushDingtalk();
      expect(calls).toBe(0);
      expect(JSON.parse(socket.sent[0]).code).toBe(200);
    } finally { await f.stream.stop(); }
  });
  it('handles disconnect without messageId, obtains a fresh ticket, never opens two sockets', async () => {
    const f = fixture(() => {});
    try {
      await flushDingtalk(); const old = f.sockets[0]; old.open();
      old.frame({ type: 'SYSTEM', headers: { topic: 'disconnect' }, data: '{"reason":"expired"}' });
      await flushDingtalk();
      expect(old.terminated).toBe(true);
      expect(f.sockets).toHaveLength(1);
      f.waits[0].resolve(); await flushDingtalk();
      expect(f.sockets).toHaveLength(2); expect(f.registrations()).toBe(2);
    } finally { await f.stream.stop(); }
  });
  it('never sends a late old callback ACK into the replacement socket', async () => {
    const admission = deferred<void>();
    const f = fixture(() => admission.promise);
    try {
      await flushDingtalk(); const old = f.sockets[0]; old.open();
      old.frame(frame()); await flushDingtalk();
      old.terminate(); await flushDingtalk();
      expect(f.waits).toHaveLength(0); // Connection is still draining admission.
      admission.resolve(); await flushDingtalk();
      f.waits[0].resolve(); await flushDingtalk();
      const next = f.sockets[1]; next.open();
      expect(next.sent).toEqual([]); expect(old.sent).toEqual([]);
    } finally { admission.resolve(); await f.stream.stop(); }
  });
  it('explicit bad credentials are terminal rather than endlessly reconnecting', async () => {
    let requests = 0, sockets = 0;
    const stream = new DingtalkStream({
      clientId: 'fake', secret: () => 'fake', onMessage: () => {},
      request: (async () => { requests++; return new Response('{}', { status: 401 }); }) as typeof fetch,
      socketFactory: () => { sockets++; return new FakeDingtalkSocket().asSocket(); },
    });
    await expect(stream.start()).rejects.toThrow('request_rejected');
    expect(requests).toBe(1); expect(sockets).toBe(0);
    await stream.stop();
  });
  it('remote oversized frames cause bounded reconnect, not a permanently poisoned journal', async () => {
    const f = fixture(() => {});
    try {
      await flushDingtalk(); const old = f.sockets[0]; old.open();
      old.emit('message', Buffer.alloc(1024 * 1024 + 1, ' '));
      await flushDingtalk();
      expect(old.terminated).toBe(true);
      f.waits[0].resolve(); await flushDingtalk();
      expect(f.sockets).toHaveLength(2);
    } finally { await f.stream.stop(); }
  });
  it('drains callbacks queued in the same batch before SYSTEM disconnect', async () => {
    const seen: unknown[] = [];
    const f = fixture(body => { seen.push(body); });
    try {
      await flushDingtalk(); const socket = f.sockets[0]; socket.open();
      socket.frame(frame());
      socket.frame({ type: 'SYSTEM', headers: { topic: 'disconnect' }, data: '{}' });
      await flushDingtalk();
      expect(seen).toEqual([dingtalkMessage()]);
      expect(f.waits).toHaveLength(1);
    } finally { await f.stream.stop(); }
  });
  it('a disk failure after network close is fatal and cannot be swallowed by finish', async () => {
    const pending = deferred<void>();
    const f = fixture(() => pending.promise);
    await flushDingtalk(); const socket = f.sockets[0]; socket.open();
    socket.frame(frame()); await flushDingtalk();
    socket.terminate();
    pending.reject(new DingtalkHaltedError());
    try {
      await flushDingtalk();
      expect(f.waits).toHaveLength(0); // Fails promptly if late fatal became reconnect.
      await expect(f.running).rejects.toBeInstanceOf(DingtalkHaltedError);
      expect(f.sockets).toHaveLength(1);
    } finally { await f.stream.stop(); }
  });
  it('stop waits for already-received callbacks instead of silently dropping them', async () => {
    const pending = deferred<void>();
    let admitted = 0, stopped = false;
    const f = fixture(async () => { await pending.promise; admitted++; });
    await flushDingtalk(); f.sockets[0].open(); f.sockets[0].frame(frame());
    const stop = f.stream.stop().then(() => { stopped = true; });
    await flushDingtalk();
    expect(stopped).toBe(false);
    pending.resolve(); await stop;
    expect(admitted).toBe(1);
  });
  it('missing local credentials halt before any network request', async () => {
    let requests = 0;
    const stream = new DingtalkStream({
      clientId: 'fake', secret: () => { throw new Error('private path'); }, onMessage: () => {},
      request: (async () => { requests++; return new Response(); }) as typeof fetch,
    });
    await expect(stream.start()).rejects.toThrow('request_rejected');
    expect(requests).toBe(0);
  });
});
