import { describe, expect, it, vi } from 'vitest';
import { fetchSessionTagReadback } from '../src/services/session-tag-readback.js';

const sessionTag = {
  selection: { path: ['proj-a'], toggles: { security: true } },
  seq: 2, submittedSeq: 2, sync: 'ok', cardExpired: false,
  sentAt: '2026-11-28T00:00:00.000Z',
};
const safeBody = { ok: true, sessionId: 'sess-1', sessionTag };

describe('fetchSessionTagReadback', () => {
  it('uses trusted host HMAC when the daemon secret is readable', async () => {
    const fetchIpc = vi.fn(async () => new Response(JSON.stringify(safeBody)));
    const loopback = vi.fn();
    const readOrigin = vi.fn(() => undefined);
    const result = await fetchSessionTagReadback('sess-1', 'app-1', {
      discover: () => ({ ipcPort: 4321 }) as never,
      loadSecret: () => 'host-secret',
      fetchIpc, loopback, readOrigin,
      env: {}, dataDir: '/data',
    });
    expect(result).toEqual({ sessionId: 'sess-1', sessionTag });
    expect(readOrigin).toHaveBeenCalledWith('/data', 'sess-1', undefined, undefined);
    expect(fetchIpc).toHaveBeenCalledOnce();
    const [port, path] = fetchIpc.mock.calls[0]!;
    expect(port).toBe(4321);
    expect(path).toBe('/api/session-tag?sessionId=sess-1');
    expect(fetchIpc.mock.calls[0]![2]).toMatchObject({ method: 'GET' });
    expect(fetchIpc.mock.calls[0]![3]).toBe('host-secret');
    expect(loopback).not.toHaveBeenCalled();
  });

  it('falls back to the session rotating capability without exposing it in the URL', async () => {
    const loopback = vi.fn(async () => new Response(JSON.stringify(safeBody)));
    const result = await fetchSessionTagReadback('sess-1', 'app-1', {
      discover: () => ({ ipcPort: 4321 }) as never,
      loadSecret: () => undefined,
      fetchIpc: vi.fn(),
      loopback,
      readOrigin: () => ({
        sessionId: 'sess-1', capability: 'turn-capability', turnId: 'om-turn',
        dispatchAttempt: 3, ipcPort: 4321,
      }),
      env: {},
    });
    expect(result.sessionTag).toEqual(sessionTag);
    const [url, init] = loopback.mock.calls[0]!;
    expect(String(url)).toBe('http://127.0.0.1:4321/api/session-tag?sessionId=sess-1');
    expect(String(url)).not.toContain('turn-capability');
    expect(init.headers).toEqual({
      'x-botmux-origin-capability': 'turn-capability',
      'x-botmux-origin-turn-id': 'om-turn',
      'x-botmux-origin-attempt': '3',
    });
  });

  it('rejects unavailable daemon, non-200 responses, malformed bodies, and session id mismatch', async () => {
    const base = { discover: () => ({ ipcPort: 4321 }) as never, loadSecret: () => 'secret' };
    await expect(fetchSessionTagReadback('sess-1', 'app-1', {
      ...base, discover: () => ({}) as never, readOrigin: () => undefined, env: {},
    })).rejects.toThrow('daemon offline');
    await expect(fetchSessionTagReadback('sess-1', 'app-1', {
      ...base, fetchIpc: async () => new Response('', { status: 403 }), loopback: vi.fn(),
    })).rejects.toThrow('HTTP 403');
    await expect(fetchSessionTagReadback('sess-1', 'app-1', {
      ...base, fetchIpc: async () => new Response(JSON.stringify({ ok: true, sessionId: 'other', sessionTag: null })), loopback: vi.fn(),
    })).rejects.toThrow('malformed');
    await expect(fetchSessionTagReadback('sess-1', 'app-1', {
      ...base, fetchIpc: async () => new Response(JSON.stringify({
        ok: true, sessionId: 'sess-1',
        sessionTag: { ...sessionTag, nonce: 'must-not-leak', sync: 'invalid' },
      })), loopback: vi.fn(),
    })).rejects.toThrow('malformed');
  });

  it('falls back to BOTMUX_DAEMON_IPC_PORT when discovery exposes no port and no origin claim', async () => {
    const loopback = vi.fn(async () => new Response(JSON.stringify(safeBody)));
    const result = await fetchSessionTagReadback('sess-1', 'app-1', {
      discover: () => ({}) as never,
      loadSecret: () => undefined,
      fetchIpc: vi.fn(),
      loopback,
      readOrigin: () => undefined,
      env: { BOTMUX_DAEMON_IPC_PORT: '4321' },
    });
    expect(result.sessionTag).toEqual(sessionTag);
    expect(loopback).toHaveBeenCalledOnce();
    const [url] = loopback.mock.calls[0]!;
    expect(String(url)).toBe('http://127.0.0.1:4321/api/session-tag?sessionId=sess-1');
  });

  it('uses the rotating origin capability ipcPort when discovery and env lack a port', async () => {
    const loopback = vi.fn(async () => new Response(JSON.stringify(safeBody)));
    const readOrigin = vi.fn(() => ({
      sessionId: 'sess-1', capability: 'turn-capability', turnId: 'om-turn', dispatchAttempt: 3, ipcPort: 4399,
    }));
    await fetchSessionTagReadback('sess-1', 'app-1', {
      discover: () => ({}) as never,
      loadSecret: () => undefined,
      fetchIpc: vi.fn(),
      loopback,
      readOrigin,
      env: {},
    });
    expect(readOrigin).toHaveBeenCalledOnce();
    const [url, init] = loopback.mock.calls[0]!;
    expect(String(url)).toBe('http://127.0.0.1:4399/api/session-tag?sessionId=sess-1');
    expect((init as RequestInit).headers).toMatchObject({ 'x-botmux-origin-capability': 'turn-capability' });
  });

  it('reads the origin before deciding offline when discovery, origin and env all lack a port', async () => {
    const readOrigin = vi.fn(() => undefined);
    await expect(fetchSessionTagReadback('sess-1', 'app-1', {
      discover: () => ({}) as never,
      loadSecret: () => undefined,
      fetchIpc: vi.fn(),
      loopback: vi.fn(),
      readOrigin,
      env: {},
    })).rejects.toThrow('daemon offline');
    expect(readOrigin).toHaveBeenCalledOnce();
  });
});
