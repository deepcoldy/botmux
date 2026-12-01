import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { confirmProtectedToolRequest, type ProtectedToolConfirmationRequest } from '../src/services/protected-tool-confirmation.js';
const ipc = vi.hoisted(() => ({ discover: vi.fn(), fetch: vi.fn() }));
vi.mock('../src/utils/daemon-discovery.js', () => ({ findOnlineDaemon: ipc.discover }));
vi.mock('../src/core/daemon-ipc-auth.js', () => ({ fetchDaemonIpc: ipc.fetch }));
import { requestProtectedToolConfirmation } from '../src/services/protected-tool-confirmation-client.js';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
function request(): ProtectedToolConfirmationRequest {
  const command = 'component/+create', method = 'POST', url = 'https://example.invalid/resources', body = '{}';
  return { action: 'confirm', caller: { appId: 'cli_component', sessionId: 'component', openId: 'ou_component', unionId: 'on_component', turnId: 'om_component' },
    deadlineMs: Date.now() + 10000, operationId: 'resource-op-11111111-1111-4111-8111-111111111111',
    revision: { version: 1, generationId: 'component' }, command, method, url, body,
    intentHash: hash(JSON.stringify([command, method, url, hash(body)])) };
}
beforeEach(() => { ipc.discover.mockReset().mockReturnValue({ ipcPort: 12345 }); ipc.fetch.mockReset(); });
describe('private confirmation client and host service handoff', () => {
  it('routes to the exact app and uses the true service result and approved actor', async () => {
    const input = request();
    ipc.fetch.mockImplementation(async (port, path, init) => {
      expect(port).toBe(12345); expect(path).toBe('/api/protected-tool-confirmation');
      const posted = JSON.parse(init.body);
      const response = await confirmProtectedToolRequest(posted, { caller: input.caller, isCurrent: () => true,
        ask: async (_questions, by) => ({ kind: 'answered', by, answers: [['allow']], timedOut: false, comment: null }) });
      return Response.json(response);
    });
    expect(await requestProtectedToolConfirmation(input)).toBe(true);
    expect(ipc.discover).toHaveBeenCalledWith(input.caller.appId);
    expect(ipc.fetch).toHaveBeenCalledTimes(1);
  });
  it('rejects mismatched operation ACK, malformed response and transport failure without fallback', async () => {
    for (const response of [{ ok: true, allowed: true, operationId: 'foreign', intentHash: 'foreign' }, { ok: true, allowed: 'true' }]) {
      ipc.fetch.mockResolvedValueOnce(Response.json(response));
      await expect(requestProtectedToolConfirmation(request())).rejects.toThrow('confirmation_unavailable');
    }
    ipc.fetch.mockRejectedValueOnce(new Error('private detail must not escape'));
    await expect(requestProtectedToolConfirmation(request())).rejects.toThrow('protected_tool_confirmation_unavailable');
    expect(ipc.fetch).toHaveBeenCalledTimes(3);
  });
  it('does not dispatch a cancelled, expired or unavailable actor request', async () => {
    const abort = new AbortController(); abort.abort();
    await expect(requestProtectedToolConfirmation(request(), abort.signal)).rejects.toThrow('confirmation_unavailable');
    await expect(requestProtectedToolConfirmation({ ...request(), deadlineMs: Date.now() - 1 })).rejects.toThrow('confirmation_unavailable');
    ipc.discover.mockReturnValue(undefined);
    await expect(requestProtectedToolConfirmation(request())).rejects.toThrow('confirmation_unavailable');
    expect(ipc.fetch).not.toHaveBeenCalled();
  });
  it('rejects late ACKs and cancellation while parsing without retrying', async () => {
    vi.useFakeTimers();
    try {
      for (const cancelled of [false, true]) {
        const input = request(), abort = new AbortController();
        ipc.fetch.mockResolvedValueOnce({ ok: true, json: async () => {
          if (cancelled) abort.abort();
          else vi.setSystemTime(input.deadlineMs);
          return { ok: true, allowed: true, operationId: input.operationId, intentHash: input.intentHash };
        } });
        await expect(requestProtectedToolConfirmation(input, abort.signal)).rejects.toThrow('confirmation_unavailable');
      }
      expect(ipc.fetch).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });
  it('freezes the request across the IPC wait and never follows caller mutation', async () => {
    const input = request(), original = structuredClone(input);
    ipc.fetch.mockImplementation(async (_port, _path, init) => {
      input.intentHash = 'changed'; input.caller.appId = 'cli_foreign';
      expect(JSON.parse(init.body)).toEqual(original);
      return Response.json({ ok: true, allowed: true, operationId: original.operationId, intentHash: original.intentHash });
    });
    expect(await requestProtectedToolConfirmation(input)).toBe(true);
  });
});
