/** Trusted-host-only group dismissal IPC: authentication, options and outcomes. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/core/dismiss-command.js', () => ({ dismissSessionGroup: vi.fn() }));
vi.mock('../src/core/worktree-cleanup-run.js', () => ({ cleanupDismissWorktrees: vi.fn() }));

import {
  setIpcAuthSecret,
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import { setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { dismissSessionGroup } from '../src/core/dismiss-command.js';
import { cleanupDismissWorktrees } from '../src/core/worktree-cleanup-run.js';

const h = {
  dismiss: vi.mocked(dismissSessionGroup),
  cleanup: vi.mocked(cleanupDismissWorktrees),
};

const HOST_SECRET = 'test-group-dismiss-host-secret';
const CHAT = 'oc_dismiss';
let handle: IpcServerHandle | null = null;
const ORIGINAL_COORDINATION_MODE = process.env.BOTMUX_COORDINATION_MODE;

async function post(opts: {
  body?: unknown;
  signed?: boolean;
  authRequired?: boolean;
  chatId?: string;
} = {}): Promise<Response> {
  const authRequired = opts.authRequired ?? true;
  if (authRequired) setIpcAuthSecret(HOST_SECRET);
  handle = await startIpcServer({
    port: 0,
    host: '127.0.0.1',
    ...(authRequired ? { authRequired: true } : {}),
  });
  const path = `/api/groups/${opts.chatId ?? CHAT}/dismiss`;
  const headers = opts.signed === false
    ? { 'content-type': 'application/json' }
    : daemonIpcAuthHeaders({
      secret: HOST_SECRET,
      port: handle.port,
      method: 'POST',
      path,
      headers: { 'content-type': 'application/json' },
    });
  return fetch(`http://127.0.0.1:${handle.port}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(opts.body ?? {}),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  setLarkAppId('app-host');
  setActiveSessionsRegistry(new Map());
  h.dismiss.mockResolvedValue({
    status: 'closed', workingDirs: ['/wt/a'], cleanupWorkingDirs: ['/wt/a'], closedSessionCount: 1,
  });
  h.cleanup.mockResolvedValue({ worktreesRemoved: [], worktreesSkipped: [] });
});

afterEach(async () => {
  if (handle) await handle.close();
  handle = null;
  setIpcAuthSecret(null);
  setLarkAppId('');
  setActiveSessionsRegistry(new Map());
  if (ORIGINAL_COORDINATION_MODE === undefined) delete process.env.BOTMUX_COORDINATION_MODE;
  else process.env.BOTMUX_COORDINATION_MODE = ORIGINAL_COORDINATION_MODE;
});

describe('POST /api/groups/:chatId/dismiss', () => {
  it('rejects unsigned production requests before any dismissal', async () => {
    const res = await post({ signed: false, body: { originCapability: 'c0ffee'.repeat(11) } });
    expect(res.status).toBe(403);
    expect(h.dismiss).not.toHaveBeenCalled();
  });

  it('fails closed with 403 when no trusted-host marker exists', async () => {
    const res = await post({ signed: false, authRequired: false });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, error: 'trusted_host_required' });
    expect(h.dismiss).not.toHaveBeenCalled();
  });

  it('forwards close-only and private visibility to the authoritative dismissal flow', async () => {
    const res = await post({ body: { disbandChat: false, cardVisibility: 'private' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      status: 'closed',
      closedSessionCount: 1,
      disbanded: false,
      disbandedByAppId: null,
      workingDirs: ['/wt/a'],
      worktreesRemoved: [],
      worktreesSkipped: [],
      error: null,
    });
    expect(h.dismiss).toHaveBeenCalledWith(expect.objectContaining({
      larkAppId: 'app-host', chatId: CHAT, rootId: CHAT, senderId: '', trustedHost: true,
      disbandChat: false, cardVisibility: 'private',
    }));
    expect(h.cleanup).not.toHaveBeenCalled();
  });

  it('runs clean-only cleanup only for the current invocation targets', async () => {
    h.dismiss.mockResolvedValue({
      status: 'dismissed',
      workingDirs: ['/wt/previous', '/wt/current'],
      cleanupWorkingDirs: ['/wt/current'],
      closedSessionCount: 2,
      disbandedByAppId: 'app-owner',
    });
    h.cleanup.mockResolvedValue({
      worktreesRemoved: [],
      worktreesSkipped: [{ dir: '/wt/current', reason: 'dirty' }],
    });
    const res = await post({ body: { cleanupWorktrees: 'clean-only' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true, status: 'dismissed', disbanded: true, disbandedByAppId: 'app-owner',
      workingDirs: ['/wt/previous', '/wt/current'],
      worktreesRemoved: [], worktreesSkipped: [{ dir: '/wt/current', reason: 'dirty' }],
    });
    expect(h.cleanup).toHaveBeenCalledWith(['/wt/current']);
  });

  it('distinguishes sessions closed from a failed disband', async () => {
    h.dismiss.mockResolvedValue({
      status: 'disband_failed', workingDirs: ['/wt/a'], cleanupWorkingDirs: ['/wt/a'],
      closedSessionCount: 1, error: 'forbidden',
    });
    const res = await post();
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({
      ok: false, status: 'disband_failed', closedSessionCount: 1, disbanded: false,
      disbandedByAppId: null, workingDirs: ['/wt/a'], error: 'forbidden',
    });
  });

  it('fails closed in durable primary mode', async () => {
    process.env.BOTMUX_COORDINATION_MODE = 'primary';
    const res = await post();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, error: 'durable_primary_unsupported' });
    expect(h.dismiss).not.toHaveBeenCalled();
  });

  it.each([
    [{ cleanupWorktrees: 'force' }],
    [{ disbandChat: 'yes' }],
    [{ cardVisibility: 'public' }],
    [{ unexpected: true }],
  ])('rejects invalid options without side effects: %j', async body => {
    const res = await post({ body });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, error: 'invalid_request' });
    expect(h.dismiss).not.toHaveBeenCalled();
  });
});
