// Behavioral coverage for the real daemon host IPC route
// GET /api/local-observe/:sessionId/terminal-tail/:lines against a booted
// startIpcServer with the production trusted-host HMAC gate enabled. The line
// count is a signed PATHNAME segment (the host signature does not cover query
// strings), so every request here is signed over the exact pathname.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  setIpcAuthSecret,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import * as workerPool from '../src/core/worker-pool.js';
import { observeTerminalTailPath } from '../src/services/observe-terminal-tail-ipc.js';
import { OBSERVE_TAIL_MAX_LINES } from '../src/services/observe-terminal-tail.js';

const HOST_SECRET = 'test-observe-terminal-tail-host-secret';
const SESSION_ID = 'session-tail-ipc-1';

const handles: IpcServerHandle[] = [];

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close();
  setIpcAuthSecret(null);
  vi.restoreAllMocks();
});

async function boot(authRequired: boolean): Promise<IpcServerHandle> {
  setIpcAuthSecret(HOST_SECRET);
  const handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired });
  handles.push(handle);
  return handle;
}

function signedHeaders(handle: IpcServerHandle, signedPath: string): Headers {
  return daemonIpcAuthHeaders({
    secret: HOST_SECRET,
    port: handle.port,
    method: 'GET',
    path: signedPath,
  });
}

async function tailRequest(
  handle: IpcServerHandle,
  requestPath: string,
  signedPath: string = requestPath,
): Promise<Response> {
  return fetch(`http://127.0.0.1:${handle.port}${requestPath}`, {
    method: 'GET',
    headers: signedHeaders(handle, signedPath),
  });
}

describe('GET /api/local-observe/:sessionId/terminal-tail/:lines (real daemon IPC)', () => {
  it('accepts a signature over the exact pathname and returns the bounded tail with no-store', async () => {
    const handle = await boot(true);
    const find = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({ session: { sessionId: SESSION_ID } } as any);
    const read = vi.spyOn(workerPool, 'readWorkerObserveTerminalTail').mockResolvedValue(['line-a', 'line-b']);

    const path = observeTerminalTailPath(SESSION_ID, 5);
    const res = await tailRequest(handle, path);

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    await expect(res.json()).resolves.toEqual({ lines: ['line-a', 'line-b'] });
    // The pathname segment is parsed into the numeric count before the worker read.
    expect(find).toHaveBeenCalledWith(SESSION_ID);
    expect(read).toHaveBeenCalledWith(expect.anything(), 5);
  });

  it('rejects an unsigned request before the route handler runs', async () => {
    const handle = await boot(true);
    const read = vi.spyOn(workerPool, 'readWorkerObserveTerminalTail');

    const res = await fetch(`http://127.0.0.1:${handle.port}${observeTerminalTailPath(SESSION_ID, 5)}`);

    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('unauthorized');
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['a different line count', observeTerminalTailPath(SESSION_ID, 6)],
    ['a different route', `/api/sessions/${SESSION_ID}/workspace`],
  ])('rejects a signature minted over %s (pathname binding)', async (_label, signedPath) => {
    const handle = await boot(true);
    const read = vi.spyOn(workerPool, 'readWorkerObserveTerminalTail');

    const res = await tailRequest(handle, observeTerminalTailPath(SESSION_ID, 5), signedPath);

    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('unauthorized');
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects a signature produced with another host secret', async () => {
    const handle = await boot(true);
    const path = observeTerminalTailPath(SESSION_ID, 5);
    const res = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
      headers: daemonIpcAuthHeaders({ secret: 'not-the-host-secret', port: handle.port, method: 'GET', path }),
    });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('unauthorized');
  });

  it.each(['0', '-3', '1.5', 'abc', '0x10', String(OBSERVE_TAIL_MAX_LINES + 1)])
  ('rejects invalid count pathname segment %j as invalid_tail_lines, still no-store', async (linesSegment) => {
    const handle = await boot(true);
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({ session: { sessionId: SESSION_ID } } as any);
    const read = vi.spyOn(workerPool, 'readWorkerObserveTerminalTail');

    const res = await tailRequest(
      handle,
      `/api/local-observe/${encodeURIComponent(SESSION_ID)}/terminal-tail/${linesSegment}`,
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_tail_lines' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(read).not.toHaveBeenCalled();
  });

  it('accepts the inclusive ceiling count and forwards it as the parsed integer', async () => {
    const handle = await boot(true);
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({ session: { sessionId: SESSION_ID } } as any);
    const read = vi.spyOn(workerPool, 'readWorkerObserveTerminalTail').mockResolvedValue([]);

    const res = await tailRequest(handle, observeTerminalTailPath(SESSION_ID, OBSERVE_TAIL_MAX_LINES));

    expect(res.status).toBe(200);
    expect(read).toHaveBeenCalledWith(expect.anything(), OBSERVE_TAIL_MAX_LINES);
  });

  it('answers terminal_tail_unavailable when the session is not hosted on this daemon', async () => {
    const handle = await boot(true);
    // No active-session mock: the real registry lookup returns undefined.
    const res = await tailRequest(handle, observeTerminalTailPath('session-not-here', 5));

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'terminal_tail_unavailable' });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('answers terminal_tail_unavailable when the worker cannot produce a tail', async () => {
    const handle = await boot(true);
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({ session: { sessionId: SESSION_ID } } as any);
    vi.spyOn(workerPool, 'readWorkerObserveTerminalTail').mockResolvedValue(undefined);

    const res = await tailRequest(handle, observeTerminalTailPath(SESSION_ID, 5));

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'terminal_tail_unavailable' });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('keeps the in-handler trusted-host gate (403) on a server booted without the HMAC boundary', async () => {
    // authRequired:false mirrors the lightweight in-process server shape: the
    // server-wide marker is never set, so the route's own gate must still fail closed.
    const handle = await boot(false);
    const res = await fetch(`http://127.0.0.1:${handle.port}${observeTerminalTailPath(SESSION_ID, 5)}`);

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'trusted_host_required' });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('decodes an encoded session id pathname segment before the registry lookup', async () => {
    const handle = await boot(true);
    const rawSessionId = 'session/tail 1';
    const find = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({ session: { sessionId: rawSessionId } } as any);
    vi.spyOn(workerPool, 'readWorkerObserveTerminalTail').mockResolvedValue(['ok']);

    const res = await tailRequest(handle, observeTerminalTailPath(rawSessionId, 5));

    expect(res.status).toBe(200);
    expect(find).toHaveBeenCalledWith(rawSessionId);
  });

  it('round-trips a maximum-window bounded tail as one complete JSON response over loopback', async () => {
    const handle = await boot(true);
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({ session: { sessionId: SESSION_ID } } as any);
    // 1000 rows of 80 bytes (~80 KiB): large for a diagnostic JSON body while
    // staying inside the sanitizer's 256 KiB hard budget, so nothing is clipped.
    const rows = Array.from({ length: OBSERVE_TAIL_MAX_LINES }, (_v, i) => `row-${i}-${'x'.repeat(70)}`);
    vi.spyOn(workerPool, 'readWorkerObserveTerminalTail').mockResolvedValue(rows);

    const res = await tailRequest(handle, observeTerminalTailPath(SESSION_ID, OBSERVE_TAIL_MAX_LINES));

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.lines).toHaveLength(OBSERVE_TAIL_MAX_LINES);
    expect(body.lines[0]).toBe(rows[0]);
    expect(body.lines[OBSERVE_TAIL_MAX_LINES - 1]).toBe(rows[OBSERVE_TAIL_MAX_LINES - 1]);
  });
});
