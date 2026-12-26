import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

import {
  createLarkToolLoopbackTransport,
  larkToolLoopbackHelperEnvironment,
  type LarkToolLoopbackRequest,
} from '../src/core/lark-tool-loopback-transport.js';
import { __setLoopbackTransportForTests } from '../src/core/loopback-fetch.js';

class FakeChild extends EventEmitter {
  readonly sent: Array<Record<string, unknown>> = [];
  killed = false;
  autoRespond = false;
  send(message: Record<string, unknown>, callback?: (error?: Error | null) => void): boolean {
    this.sent.push(message);
    if (message.type === 'close') queueMicrotask(() => this.emit('exit', 0));
    if (this.autoRespond && message.type === 'request') {
      queueMicrotask(() => {
        this.emit('message', { type: 'response-start', id: message.id });
        this.emit('message', { type: 'response', id: message.id, status: 200, body: '{"ok":true}' });
      });
    }
    callback?.(null);
    return true;
  }
  kill(): boolean { this.killed = true; return true; }
}

const request: LarkToolLoopbackRequest = {
  url: 'http://127.0.0.1:7950/identity', method: 'POST',
  headers: { 'content-type': 'application/json' }, body: '{}', timeoutMs: 100,
};
function fixture() {
  const child = new FakeChild();
  const transport = createLarkToolLoopbackTransport({ useHelper: true, spawnHelper: () => child as unknown as ChildProcess });
  return { child, transport };
}
function observe<T>(promise: Promise<T>) {
  return promise.then(
    value => ({ status: 'fulfilled' as const, value }),
    error => ({ status: 'rejected' as const, error }),
  );
}

describe('lark-tool loopback helper IPC', () => {
  it('matches responses by request id and rejects malformed helper output', async () => {
    const first = fixture();
    const success = first.transport.request(request);
    const id = first.child.sent[0].id;
    first.child.emit('message', { type: 'response-start', id });
    first.child.emit('message', { type: 'response', id, status: 200, body: '{"ok":true}' });
    await expect(success).resolves.toEqual({ status: 200, body: '{"ok":true}' });
    await first.transport.close();

    const malformed = fixture();
    const refused = malformed.transport.request(request);
    malformed.child.emit('message', { type: 'response', id: malformed.child.sent[0].id, status: 200, body: { ok: true } });
    await expect(refused).rejects.toThrow('lark_tool_loopback_transport_failed');
    expect(malformed.child.killed).toBe(true);
    await malformed.transport.close();
  });

  it('fails pending calls when the helper exits and ignores a late timed-out response', async () => {
    vi.useFakeTimers();
    try {
      const exited = fixture();
      const pending = exited.transport.request(request);
      exited.child.emit('exit', 1);
      await expect(pending).rejects.toThrow('lark_tool_loopback_transport_failed');
      await exited.transport.close();

      const late = fixture();
      const timedOut = late.transport.request({ ...request, timeoutMs: 20 });
      const observedTimeout = observe(timedOut);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await observedTimeout).toMatchObject({ status: 'rejected', error: { name: 'AbortError' } });
      late.child.emit('message', { type: 'response', id: late.child.sent[0].id, status: 200, body: 'late' });
      late.child.autoRespond = true;
      await expect(late.transport.request(request)).resolves.toEqual({ status: 200, body: '{"ok":true}' });
      await late.transport.close();
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps direct and helper results equivalent for a large body across response phases', async () => {
    const body = 'x'.repeat(Math.ceil(8 * 1024 * 1024 / 3) * 4);
    const largeRequest = { ...request, timeoutMs: 5_000 };
    const previous = __setLoopbackTransportForTests(async () => new Response(body, { status: 200 }));
    const direct = createLarkToolLoopbackTransport({ useHelper: false });
    try {
      await expect(direct.request(largeRequest)).resolves.toEqual({ status: 200, body });
    } finally {
      __setLoopbackTransportForTests(previous);
      await direct.close();
    }

    vi.useFakeTimers();
    try {
      const { child, transport } = fixture();
      const pending = transport.request(largeRequest);
      const observed = observe(pending);
      await vi.advanceTimersByTimeAsync(5_500);
      child.emit('message', { type: 'response-start', id: child.sent[0].id });
      await vi.advanceTimersByTimeAsync(1_000);
      child.emit('message', { type: 'response', id: child.sent[0].id, status: 200, body });
      expect(await observed).toEqual({ status: 'fulfilled', value: { status: 200, body } });
      await transport.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a bounded transfer watchdog after response-start', async () => {
    vi.useFakeTimers();
    try {
      const { child, transport } = fixture();
      const pending = transport.request(request);
      const observed = observe(pending);
      child.emit('message', { type: 'response-start', id: child.sent[0].id });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await observed).toMatchObject({ status: 'rejected', error: { name: 'AbortError' } });
      await transport.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes without the fallback wait when the helper already exited', async () => {
    vi.useFakeTimers();
    try {
      const { child, transport } = fixture();
      const pending = transport.request(request);
      child.emit('exit', 1);
      await expect(pending).rejects.toThrow('lark_tool_loopback_transport_failed');
      let closed = false;
      void transport.close().then(() => { closed = true; });
      await Promise.resolve();
      expect(closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('lark-tool helper owner environment', () => {
  it('pins only the daemon-authenticated owner and drops caller preloads', () => {
    const env = larkToolLoopbackHelperEnvironment({
      PATH: '/usr/bin:/bin', HOME: '/tmp/home', TSX_TSCONFIG_PATH: '/repo/tsconfig.json',
      BOTMUX_OWNER_OPEN_ID: 'ou_session_owner', __OWNER_OPEN_ID: 'ou_stale',
      NODE_OPTIONS: '--import attacker', BUN_OPTIONS: '--preload attacker', BOTMUX_AS: 'ou_other',
    });
    expect(env.BOTMUX_OWNER_OPEN_ID).toBe('ou_session_owner');
    expect(env.__OWNER_OPEN_ID).toBe('ou_session_owner');
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.BUN_OPTIONS).toBeUndefined();
    expect(env.BOTMUX_AS).toBeUndefined();
  });

  it('does not resurrect a stale legacy owner when the authenticated owner is absent', () => {
    const env = larkToolLoopbackHelperEnvironment({ __OWNER_OPEN_ID: 'ou_stale_private' });
    expect(env).not.toHaveProperty('BOTMUX_OWNER_OPEN_ID');
    expect(env).not.toHaveProperty('__OWNER_OPEN_ID');
  });
});
