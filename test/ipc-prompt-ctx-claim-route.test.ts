// POST /api/sessions/:sessionId/prompt-ctx/claim route-level authorization matrix.
//
// review HIGH-1：claim 路由必须在外层白名单 routeHasNarrowUntrustedAuth 里，
// 否则沙箱 hook（读不到 host secret、走 body capability）会被外层 401 挡死，
// handler 根本不执行。本测试在 authRequired: true 下验证：
//   - 本会话正确 capability → 到 handler，返回 envelope
//   - 错误/过期 capability → 403
//   - 跨会话 capability → 403
//   - 无 capability → 403
//   - trusted-host HMAC → 200（不依赖 capability）
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  setIpcAuthSecret,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import * as workerPool from '../src/core/worker-pool.js';

const CAP = 'c0ffee12'.repeat(8);
const HOST_SECRET = 'test-ipc-claim-host-secret';
let handle: IpcServerHandle | null = null;

// claim 路由依赖的 store 函数：mock 掉，只验证路由鉴权与参数传递。
const claimMock = vi.fn();
vi.mock('../src/services/prompt-context-store.js', () => ({
  claimPromptContextAmongTurnsCandidates: (...args: unknown[]) => claimMock(...args),
  claimPromptContextAmongTurns: (...args: unknown[]) => claimMock(...args),
  removePromptContextForTurn: vi.fn(),
}));

afterEach(async () => {
  if (handle) await handle.close();
  handle = null;
  setIpcAuthSecret(null);
  vi.restoreAllMocks();
  claimMock.mockReset();
});

async function postClaim(sessionId: string, body: Record<string, unknown>, opts: {
  auth?: 'capability' | 'signed' | 'none';
  capability?: string;
} = {}): Promise<Response> {
  if (!handle) {
    setIpcAuthSecret(HOST_SECRET);
    handle = await startIpcServer({
      port: 0,
      host: '127.0.0.1',
      authRequired: true,
    });
  }
  const auth = opts.auth ?? 'capability';
  const path = `/api/sessions/${sessionId}/prompt-ctx/claim`;
  const reqBody: Record<string, unknown> = { ...body };
  if (auth === 'capability') reqBody.originCapability = opts.capability ?? CAP;
  const headers: HeadersInit = auth === 'signed'
    ? daemonIpcAuthHeaders({
      secret: HOST_SECRET,
      port: handle.port,
      method: 'POST',
      path,
      headers: { 'content-type': 'application/json' },
    })
    : { 'content-type': 'application/json' };
  return fetch(`http://127.0.0.1:${handle.port}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(reqBody),
  });
}

function mockSession(sessionId: string, opts: { capability?: string; turnId?: string; worker?: any; status?: string } = {}) {
  vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
    session: { sessionId, status: opts.status ?? 'active' },
    managedTurnOrigin: opts.turnId === null ? undefined : { capability: opts.capability ?? CAP, turnId: opts.turnId ?? 'turn-1' },
    larkAppId: 'app-1',
    worker: opts.worker,
  } as any);
}

const VALID_BODY = {
  fingerprint: 'a'.repeat(64),
  prefix: 'some-prefix',
};

describe('POST /api/sessions/:sessionId/prompt-ctx/claim', () => {
  it('accepts the exact live session capability and returns the envelope (authRequired: true)', async () => {
    mockSession('s-claim');
    claimMock.mockReturnValue({ turnId: 'turn-1', envelope: '<botmux_reminder>提醒</botmux_reminder>' });

    const res = await postClaim('s-claim', VALID_BODY, { authRequired: true } as any);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, envelope: '<botmux_reminder>提醒</botmux_reminder>' });
    // 按权威 turnId claim（不是 FIFO）；无 keyCandidates 时路由合成单候选。
    expect(claimMock).toHaveBeenCalledWith('s-claim', ['turn-1'], [
      { fingerprint: 'a'.repeat(64), prefix: 'some-prefix' },
    ]);
  });

  it('rejects a wrong capability with 403 (authRequired: true)', async () => {
    mockSession('s-claim');
    claimMock.mockReturnValue('should-not-return');

    const res = await postClaim('s-claim', VALID_BODY, { capability: 'deadbeef'.repeat(8) });

    expect(res.status).toBe(403);
    expect(claimMock).not.toHaveBeenCalled();
  });

  it('rejects a cross-session capability with 403', async () => {
    // 会话 A 的 capability 不能领会话 B 的 envelope：findActiveBySessionId 对 B
    // 返回 undefined（会话不存在），sessionExists: false → origin_unproven → 403。
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation((sid: string) => {
      if (sid !== 's-claim') return undefined as any;
      return {
        session: { sessionId: 's-claim' },
        managedTurnOrigin: { capability: CAP, turnId: 'turn-1' },
        larkAppId: 'app-1',
      } as any;
    });
    claimMock.mockReturnValue('should-not-return');

    const res = await postClaim('s-other', VALID_BODY, { capability: CAP });

    expect(res.status).toBe(403);
    expect(claimMock).not.toHaveBeenCalled();
  });

  it('rejects a missing capability with 403', async () => {
    mockSession('s-claim');
    claimMock.mockReturnValue('should-not-return');

    const res = await postClaim('s-claim', VALID_BODY, { auth: 'none' });

    expect(res.status).toBe(403);
    expect(claimMock).not.toHaveBeenCalled();
  });

  it('accepts trusted-host HMAC without a capability', async () => {
    mockSession('s-claim');
    claimMock.mockReturnValue({ turnId: 'turn-1', envelope: '<botmux_reminder>提醒</botmux_reminder>' });

    const res = await postClaim('s-claim', VALID_BODY, { auth: 'signed' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, envelope: '<botmux_reminder>提醒</botmux_reminder>' });
  });

  it('returns 404 when no active turn (managedTurnOrigin.turnId missing)', async () => {
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-claim' },
      managedTurnOrigin: { capability: CAP },
      larkAppId: 'app-1',
    } as any);
    claimMock.mockReturnValue('should-not-return');

    const res = await postClaim('s-claim', VALID_BODY);

    expect(res.status).toBe(404);
    expect(claimMock).not.toHaveBeenCalled();
  });

  it('returns 400 on an invalid fingerprint', async () => {
    mockSession('s-claim');
    claimMock.mockReturnValue('should-not-return');

    const res = await postClaim('s-claim', { fingerprint: 'not-a-hash' });

    expect(res.status).toBe(400);
    expect(claimMock).not.toHaveBeenCalled();
  });

  it('returns 404 when the store has no envelope', async () => {
    mockSession('s-claim');
    claimMock.mockReturnValue(undefined);

    const res = await postClaim('s-claim', VALID_BODY);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: 'not_found' });
  });

  it('accepts a VC receiver session with the correct capability (allowReceiver: true)', async () => {
    // review 三审：sessionCliIpcAuth 默认 allowReceiver:false 会 403 receiver 会话；
    // claim 只读自己本轮的 reminder/whiteboard（非 managed action），单独 allowReceiver:true。
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-receiver', vcMeetingReceiver: {} },
      managedTurnOrigin: { capability: CAP, turnId: 'turn-1' },
      larkAppId: 'app-1',
    } as any);
    claimMock.mockReturnValue({ turnId: 'turn-1', envelope: '<botmux_reminder>提醒</botmux_reminder>' });

    const res = await postClaim('s-receiver', VALID_BODY);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, envelope: '<botmux_reminder>提醒</botmux_reminder>' });
    expect(claimMock).toHaveBeenCalledWith('s-receiver', ['turn-1'], [
      { fingerprint: 'a'.repeat(64), prefix: 'some-prefix' },
    ]);
  });

  it('notifies worker with prompt_submitted and suppressing callback even when no active turn (web terminal prompt)', async () => {
    const workerSend = vi.fn();
    mockSession('s-web-terminal', { worker: { send: workerSend, killed: false, connected: true }, turnId: null });

    const res = await postClaim('s-web-terminal', VALID_BODY, { auth: 'signed' });

    // Web terminal has no managed turn id, so claim returns 404
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: 'no_active_turn', submissionReported: true });
    // Worker is notified with a callback to suppress asynchronous child error events
    expect(workerSend).toHaveBeenCalledWith({ type: 'prompt_submitted', at: expect.any(Number), fingerprint: 'a'.repeat(64), prefix: 'some-prefix' }, expect.any(Function));
  });

  it('notifies worker with prompt_submitted on active turn', async () => {
    const workerSend = vi.fn();
    mockSession('s-active-turn', { worker: { send: workerSend, killed: false, connected: true }, turnId: 'turn-1' });
    claimMock.mockReturnValue({ turnId: 'turn-1', envelope: 'envelope-content' });

    const res = await postClaim('s-active-turn', VALID_BODY, { auth: 'signed' });

    expect(res.status).toBe(200);
    expect(workerSend).toHaveBeenCalledWith({ type: 'prompt_submitted', at: expect.any(Number), fingerprint: 'a'.repeat(64), prefix: 'some-prefix' }, expect.any(Function));
  });

  it('passes validated key candidates to the candidate claim and forwards them to the worker', async () => {
    const workerSend = vi.fn();
    mockSession('s-candidates', { worker: { send: workerSend, killed: false, connected: true }, turnId: 'turn-1' });
    claimMock.mockReturnValue({ turnId: 'turn-1', envelope: 'envelope-content' });

    const rawFp = 'a'.repeat(64);
    const unwrappedFp = 'b'.repeat(64);
    const res = await postClaim('s-candidates', {
      fingerprint: rawFp,
      prefix: 'raw-prefix',
      keyCandidates: [
        { fingerprint: rawFp, prefix: 'raw-prefix' }, // 与主身份重复 → 去重
        { fingerprint: unwrappedFp, prefix: 'inner-prefix' },
        { fingerprint: 'not-a-hash' }, // 畸形候选 → 忽略
      ],
    }, { auth: 'signed' });

    expect(res.status).toBe(200);
    expect(claimMock).toHaveBeenCalledWith('s-candidates', ['turn-1'], [
      { fingerprint: rawFp, prefix: 'raw-prefix' },
      { fingerprint: unwrappedFp, prefix: 'inner-prefix' },
    ]);
    expect(workerSend).toHaveBeenCalledWith({
      type: 'prompt_submitted', at: expect.any(Number),
      fingerprint: rawFp,
      prefix: 'raw-prefix',
      keyCandidates: [
        { fingerprint: rawFp, prefix: 'raw-prefix' },
        { fingerprint: unwrappedFp, prefix: 'inner-prefix' },
      ],
    }, expect.any(Function));
  });

  it('tells the worker what the hook submitted, without a prefix when the hook sent none', async () => {
    const workerSend = vi.fn();
    mockSession('s-no-prefix', { worker: { send: workerSend, killed: false, connected: true }, turnId: null });
    await postClaim('s-no-prefix', { fingerprint: 'b'.repeat(64) }, { auth: 'signed' });
    expect(workerSend).toHaveBeenCalledWith({ type: 'prompt_submitted', at: expect.any(Number), fingerprint: 'b'.repeat(64) }, expect.any(Function));
  });

  it('does not tell the worker again about a submission an earlier request reported', async () => {
    const workerSend = vi.fn();
    mockSession('s-again', { worker: { send: workerSend, killed: false, connected: true } });
    claimMock.mockReturnValueOnce(undefined).mockReturnValueOnce({ turnId: 'turn-1', envelope: 'late' });
    const again = { ...VALID_BODY, submissionReported: true };

    // Still said to be reported, so that the hook keeps saying it.
    expect(await (await postClaim('s-again', again)).json()).toEqual({ ok: false, error: 'not_found', submissionReported: true });
    expect(await (await postClaim('s-again', again)).json()).toEqual({ ok: true, envelope: 'late' });
    expect(workerSend).not.toHaveBeenCalled();
  });

  it('pairs opposite Codex hooks only for the same worker, native turn and input', async () => {
    const send = vi.fn();
    const bind = () => vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-codex', status: 'active', cliId: 'codex' },
      managedTurnOrigin: { capability: CAP, turnId: 'turn-1' },
      worker: { send, connected: true, killed: false },
    } as any);
    bind();
    const id = '01912027-1111-7777-8888-000000000001:01912027-1111-7777-8888-000000000002';
    const submit = async (extra: boolean, changes = {}) => {
      const reply = await postClaim('s-codex', { ...VALID_BODY, codexSubmissionId: id, codexExtraCopy: extra, ...changes });
      return reply.json();
    };
    send.mockImplementationOnce(() => { throw new Error('worker gone'); });
    expect(await submit(false)).not.toHaveProperty('submissionReported');
    expect(await submit(true)).toHaveProperty('submissionReported', true);
    expect(await submit(false)).toHaveProperty('submissionReported', true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(claimMock).toHaveBeenCalledTimes(3);
    await submit(true);
    await submit(true); // The same source alone is not proof of a duplicate.
    await submit(false, { fingerprint: 'b'.repeat(64) });
    await submit(false, { codexSubmissionId: id.slice(0, -1) + '3' });
    bind(); // A replacement worker has no submission receipt.
    await submit(false);
    expect(send).toHaveBeenCalledTimes(7);
    await submit(true, { codexSubmissionId: '' });
    await submit(false, { codexSubmissionId: '' });
    expect(send).toHaveBeenCalledTimes(9);
  });

  it('does not call a submission reported that no worker heard of', async () => {
    for (const worker of [
      undefined,
      { send: vi.fn(), killed: false, connected: false },
      { send: () => { throw new Error('IPC gone'); }, killed: false, connected: true },
    ]) {
      mockSession('s-unheard', { worker });
      expect(await (await postClaim('s-unheard', VALID_BODY)).json()).toEqual({ ok: false, error: 'not_found' });
    }
  });

  it('does not notify worker when worker is killed or disconnected', async () => {
    const killedSend = vi.fn();
    mockSession('s-killed', { worker: { send: killedSend, killed: true, connected: true }, turnId: null });
    await postClaim('s-killed', VALID_BODY, { auth: 'signed' });
    expect(killedSend).not.toHaveBeenCalled();

    const disconnectedSend = vi.fn();
    mockSession('s-disconnected', { worker: { send: disconnectedSend, killed: false, connected: false }, turnId: null });
    await postClaim('s-disconnected', VALID_BODY, { auth: 'signed' });
    expect(disconnectedSend).not.toHaveBeenCalled();
  });

  it('does not notify worker when session is not active', async () => {
    const workerSend = vi.fn();
    mockSession('s-stopped', { worker: { send: workerSend, killed: false, connected: true }, status: 'stopped', turnId: null });
    await postClaim('s-stopped', VALID_BODY, { auth: 'signed' });
    expect(workerSend).not.toHaveBeenCalled();
  });

  it('safely handles worker.send callback error and synchronous throw without crashing', async () => {
    // 1. Asynchronous error passed to callback
    let capturedCallback: ((err?: Error) => void) | undefined;
    const asyncFailSend = vi.fn((_msg: any, cb: (err?: Error) => void) => {
      capturedCallback = cb;
    });
    mockSession('s-async-fail', { worker: { send: asyncFailSend, killed: false, connected: true }, turnId: null });
    const resAsync = await postClaim('s-async-fail', VALID_BODY, { auth: 'signed' });
    expect(resAsync.status).toBe(404);
    expect(capturedCallback).toBeDefined();
    expect(() => capturedCallback!(new Error('Channel closed'))).not.toThrow();

    // 2. Synchronous throw
    const syncThrowSend = vi.fn(() => { throw new Error('IPC sync error'); });
    mockSession('s-sync-throw', { worker: { send: syncThrowSend, killed: false, connected: true }, turnId: null });
    const resSync = await postClaim('s-sync-throw', VALID_BODY, { auth: 'signed' });
    expect(resSync.status).toBe(404);
  });
});
