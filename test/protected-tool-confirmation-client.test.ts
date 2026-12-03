import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { confirmProtectedToolRequest, type ProtectedToolConfirmationRequest } from '../src/services/protected-tool-confirmation.js';
import { signProtectedToolResponse, PROTECTED_TOOL_CHALLENGE_HEADER, PROTECTED_TOOL_RESPONSE_HEADER } from '../src/services/protected-tool-confirmation-auth.js';
const state = vi.hoisted(() => ({ discover: vi.fn(), secret: 'fake-host-only-test-secret' }));
vi.mock('../src/utils/daemon-discovery.js', () => ({ findOnlineDaemon: state.discover }));
vi.mock('../src/core/daemon-ipc-auth.js', async original => ({ ...await original<object>(), loadDaemonIpcSecret: () => state.secret }));
import { requestProtectedToolConfirmation } from '../src/services/protected-tool-confirmation-client.js';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
function request(): ProtectedToolConfirmationRequest {
  const command = 'component/+create', method = 'POST', url = 'https://example.invalid/resources', body = '{}';
  return { action: 'confirm', caller: { appId: 'cli_component', sessionId: 'component', openId: 'ou_component', unionId: 'on_component', turnId: 'om_component' },
    deadlineMs: Date.now() + 10000, operationId: 'resource-op-11111111-1111-4111-8111-111111111111',
    revision: { version: 1, generationId: 'component' }, command, method, url, body,
    intentHash: hash(JSON.stringify([command, method, url, hash(body)])) };
}
let closeServer: (() => Promise<void>) | undefined;
afterEach(async () => { await closeServer?.(); closeServer = undefined; state.discover.mockReset(); vi.restoreAllMocks(); });
async function server(mode = 'signed') {
  const target = { larkAppId: 'cli_component', ipcPort: 0, bootInstanceId: 'a'.repeat(43) };
  const seen: string[] = [];
  let previousSignature = '';
  let expired = false;
  if (mode === 'late') vi.spyOn(Date, 'now').mockImplementation(() => expired ? 9_000_000_000_000 : 1_900_000_000_000);
  const http = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    seen.push(raw);
    const input = JSON.parse(raw), challenge = String(req.headers[PROTECTED_TOOL_CHALLENGE_HEADER]);
    const value = await confirmProtectedToolRequest(input, { caller: input.caller, isCurrent: () => true,
      ask: async (_questions, by) => ({ kind: 'answered', by, answers: [[mode === 'deny' ? 'deny' : 'allow']], timedOut: false, comment: null }) });
    if (mode === 'mismatch') value.operationId = 'foreign';
    const responseBody = mode === 'malformed' ? '{not-json' : JSON.stringify(value);
    let signature = signProtectedToolResponse({ secret: state.secret, challenge, requestBody: mode === 'wrong-request' ? raw + ' ' : raw, responseBody, status: mode === 'wrong-status' ? 201 : 200,
      target: mode === 'wrong-boot' ? { ...target, bootInstanceId: 'b'.repeat(43) } : target });
    if (mode === 'wrong-signature') signature = 'b'.repeat(43);
    if (mode === 'replay' && previousSignature) signature = previousSignature;
    previousSignature = signature;
    if (mode !== 'unsigned') res.setHeader(PROTECTED_TOOL_RESPONSE_HEADER, signature);
    if (mode === 'late') expired = true;
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(mode === 'tampered-body' ? responseBody + ' ' : responseBody);
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  target.ipcPort = (http.address() as AddressInfo).port;
  state.discover.mockReturnValue(target);
  closeServer = () => new Promise(resolve => { http.closeAllConnections(); http.close(() => resolve()); });
  return { target, seen };
}
describe('confirmation client authenticates the actual loopback server response', () => {
  it('accepts the signed service result for the exact current app and human', async () => {
    const f = await server(), input = request();
    expect(await requestProtectedToolConfirmation(input)).toBe(true);
    expect(state.discover).toHaveBeenCalledWith(input.caller.appId);
    expect(f.seen).toEqual([JSON.stringify(input)]);
  });
  it.each(['unsigned', 'wrong-signature', 'wrong-boot', 'mismatch', 'wrong-request', 'wrong-status', 'tampered-body', 'malformed', 'late'])('rejects %s replies without retry or fallback', async mode => {
    const f = await server(mode);
    await expect(requestProtectedToolConfirmation(request())).rejects.toThrow('protected_tool_confirmation_unavailable');
    expect(f.seen).toHaveLength(1);
  });
  it('rejects a previously valid signed approval replayed to a new challenge', async () => {
    const f = await server('replay'), input = request();
    expect(await requestProtectedToolConfirmation(input)).toBe(true);
    await expect(requestProtectedToolConfirmation(input)).rejects.toThrow('protected_tool_confirmation_unavailable');
    expect(f.seen).toHaveLength(2);
  });
  it('freezes the request during the real IPC wait', async () => {
    const f = await server(), input = request(), original = structuredClone(input);
    const waiting = requestProtectedToolConfirmation(input);
    input.caller.appId = 'foreign'; input.intentHash = 'mutated';
    expect(await waiting).toBe(true); expect(f.seen).toEqual([JSON.stringify(original)]);
  });
  it('preserves a valid signed denial', async () => {
    await server('deny'); expect(await requestProtectedToolConfirmation(request())).toBe(false);
  });
  it('does not dispatch cancelled, expired, stale-discovery or foreign-app requests', async () => {
    const f = await server(), abort = new AbortController(); abort.abort();
    await expect(requestProtectedToolConfirmation(request(), abort.signal)).rejects.toThrow('confirmation_unavailable');
    await expect(requestProtectedToolConfirmation({ ...request(), deadlineMs: Date.now() - 1 })).rejects.toThrow('confirmation_unavailable');
    state.discover.mockReturnValueOnce({ ...f.target, bootInstanceId: undefined });
    await expect(requestProtectedToolConfirmation(request())).rejects.toThrow('confirmation_unavailable');
    state.discover.mockReturnValueOnce({ ...f.target, larkAppId: 'foreign' });
    await expect(requestProtectedToolConfirmation(request())).rejects.toThrow('confirmation_unavailable');
    expect(f.seen).toHaveLength(0);
  });
});
