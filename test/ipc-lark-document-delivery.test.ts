import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@larksuiteoapi/node-sdk';
import { startIpcServer, setIpcAuthSecret, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as bots from '../src/bot-registry.js';
import * as executor from '../src/core/lark-document-executor.js';
import * as recipients from '../src/core/lark-document-recipient.js';
import { LarkDocumentDeliveryStore } from '../src/core/lark-document-delivery-store.js';
import { config } from '../src/config.js';
import { prepareLarkToolEnv, type LarkToolBinding } from '../src/core/lark-tool-binding.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import * as scheduler from '../src/core/scheduler.js';
import { rememberLarkToolDelegation, clearLarkToolDelegations } from '../src/core/lark-tool-delegation.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
let dir: string, previousDataDir: string, ipc: IpcServerHandle, session: any, binding: LarkToolBinding, bot: any;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ipc-lark-doc-')); previousDataDir = config.session.dataDir; config.session.dataDir = dir;
  binding = prepareLarkToolEnv({ env: { PATH: '/usr/bin:/bin' }, dataDir: dir, sessionId: 'doc-session', appId: 'cli_bound' });
  session = { session: { sessionId: 'doc-session', status: 'active' }, larkAppId: 'cli_bound', chatId: 'oc_chat', chatType: 'p2p',
    worker: { pid: process.pid, killed: false }, workerGeneration: 1,
    localProcessAttestation: { backendType: 'pty', workerGeneration: 1, cliPid: process.pid, cliProcStart: readProcessStartIdentity(process.pid) },
    managedTurnOrigin: { turnId: 'om_turn', identityTurnId: 'om_identity', capability: 'cap', callerOpenId: 'ou_requester',
      preexistingProcessIdentities: [`${process.pid}:${readProcessStartIdentity(process.pid)}`] } };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 'doc-session' ? session : undefined);
  bot = { larkAppId: 'cli_bound', larkAppSecret: 'secret', larkBotDocumentDelivery: true,
    triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, capabilities: ['bytecloud'], bytecloudExecution: 'read-machine-write-actor' }) };
  vi.spyOn(bots, 'getBot').mockImplementation(() => ({ config: bot }) as any);
  vi.spyOn(bots, 'getBotClient').mockReturnValue({ tokenManager: { getTenantAccessToken: async () => 'bot-token' } } as unknown as Client);
  vi.spyOn(recipients, 'resolveLarkDocumentRecipient').mockResolvedValue({ memberType: 'openid', memberId: 'ou_requester', openId: 'ou_requester', source: 'requester' });
  vi.spyOn(executor, 'executeHostLarkDocument').mockResolvedValue({ ok: true, identity: 'bot', data: { document: { document_id: 'doc_created', new_blocks: [{ block_id: 'blk_new', block_type: 'whiteboard', block_token: 'board_created' }] } } });
  vi.spyOn(executor, 'verifyLarkDocumentOwner').mockResolvedValue(false).mockResolvedValueOnce(false).mockResolvedValue(true);
  vi.spyOn(executor, 'transferLarkDocumentOwner').mockResolvedValue(undefined);
  setIpcAuthSecret('host-test-key'); ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});
afterEach(async () => { vi.useRealTimers(); await ipc?.close(); config.session.dataDir = previousDataDir; setIpcAuthSecret(null); clearLarkToolDelegations(dir, 'doc-session'); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });
const request = (body: any) => fetch(`http://127.0.0.1:${ipc.port}/api/sessions/doc-session/lark-tool-identity`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-botmux-lark-session': binding.accessKey }, body: JSON.stringify(body),
});
const create = () => request({ mode: 'bot', documentRequest: { command: 'docs +create', options: { title: 'Report' } } });
describe('attested managed document delivery IPC', () => {
  it('executes hosted document commands with the host client instead of exporting an SDK-local token', async () => {
    bot.larkTransport = { mode: 'hosted' };
    const getToken = vi.fn().mockRejectedValue(new Error('hosted tenant token must stay local'));
    const client = { tokenManager: { getTenantAccessToken: getToken } } as unknown as Client;
    vi.mocked(bots.getBotClient).mockReturnValue(client);
    const response = await create();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: { document_delivery: { status: 'verified' } } });
    expect(executor.executeHostLarkDocument).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ hostedClient: client }));
    expect(getToken).not.toHaveBeenCalled();
  });
  it('advertises default-disabled effective policy without credentials', async () => {
    delete bot.larkBotDocumentDelivery;
    const result = await request({ mode: 'bot', policyOnly: true });
    expect(await result.json()).toMatchObject({ ok: true, policyOnly: true, documentDelivery: false });
    expect(executor.executeHostLarkDocument).not.toHaveBeenCalled();
  });
  it.each(['oc_chat', 'schedule-private:a1b2c3d4:run'])(
    'creates using authenticated current-turn recipient and repeats same-turn payload without a new write (%s)', async chatId => {
    session.chatId = chatId;
    session.session.chatId = chatId;
    const first = await create(); expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, result: { data: { document: { document_id: 'doc_created' } }, document_delivery: { status: 'verified' } } });
    const second = await create(); expect(second.status).toBe(200);
    expect(executor.executeHostLarkDocument).toHaveBeenCalledTimes(1);
    expect(recipients.resolveLarkDocumentRecipient).toHaveBeenCalledWith(expect.objectContaining({ personOpenId: 'ou_requester', appId: 'cli_bound' }));
  });
  it('refuses unverified current processes and disabled policy before writing', async () => {
    delete session.localProcessAttestation;
    expect((await create()).status).toBe(403);
    expect(executor.executeHostLarkDocument).not.toHaveBeenCalled();
    bot.larkBotDocumentDelivery = false;
    expect((await create()).status).toBe(403);
  });
  it('distinguishes tracked app-scoped documents and resource tokens from arbitrary existing docs', async () => {
    await create(); session.session.sessionId = 'doc-session';
    const tracked = await request({ mode: 'bot', policyOnly: true, documentId: 'doc_created' });
    expect(await tracked.json()).toMatchObject({ documentDelivery: true, documentIdentity: 'bot' });
    const resource = await request({ mode: 'bot', policyOnly: true, documentId: 'board_created' });
    expect(await resource.json()).toMatchObject({ documentIdentity: 'bot' });
    const arbitrary = await request({ mode: 'bot', policyOnly: true, documentId: 'untracked_doc' });
    expect(await arbitrary.json()).toMatchObject({ documentIdentity: 'user' });
    expect(new LarkDocumentDeliveryStore(dir).findObject('cli_bound', 'different-session', 'doc_created')?.documentId).toBe('doc_created');
  });
  it('preserves created id when config changes across external create await and never transfers', async () => {
    vi.mocked(executor.executeHostLarkDocument).mockImplementation(async () => { bot.larkBotDocumentDelivery = false; return { data: { document: { document_id: 'doc_created' } } }; });
    const response = await create();
    expect(await response.json()).toMatchObject({ result: { data: { document: { document_id: 'doc_created' } }, document_delivery: { status: 'policy_changed' } } });
    expect(executor.transferLarkDocumentOwner).not.toHaveBeenCalled();
  });
  it('does not accept arbitrary post-create ids or source identities', async () => {
    const response = await request({ mode: 'bot', documentRequest: { command: 'docs +create', options: { title: 'Report' }, documentId: 'arbitrary', recipient: 'ou_fake' } });
    expect(response.status).toBe(400); expect(executor.executeHostLarkDocument).not.toHaveBeenCalled();
  });
  it('retains original produced doc id for host updates and captures new resource provenance', async () => {
    await create();
    vi.mocked(executor.executeHostLarkDocument).mockResolvedValue({ ok: true, data: { document: { document_id: 'doc_created', new_blocks: [{ block_id: 'new-block', block_type: 'whiteboard', block_token: 'new-board' }] } } });
    const response = await request({ mode: 'bot', documentRequest: { command: 'docs +update', options: { doc: 'doc_created', command: 'append', content: '<whiteboard type="blank"/>' } } });
    expect(response.status).toBe(200);
    expect(executor.executeHostLarkDocument).toHaveBeenLastCalledWith(expect.objectContaining({ options: expect.objectContaining({ doc: 'doc_created' }) }), expect.objectContaining({ token: 'bot-token' }));
    expect(new LarkDocumentDeliveryStore(dir).findObject('cli_bound', 'another-session', 'new-board')?.documentId).toBe('doc_created');
  });
  it('uses machine recipient for an authenticated Bot principal without a human delegate', async () => {
    session.managedTurnOrigin.callerOpenId = 'ou_bot';
    session.managedTurnOrigin.trustedCaller = { senderType: 'bot', requestUserOpenId: 'ou_bot', requestLarkAppId: 'cli_bound' };
    vi.mocked(recipients.resolveLarkDocumentRecipient).mockResolvedValue({ memberType: 'email', memberId: 'machine@example.com', openId: 'ou_machine_target', source: 'machine' });
    expect((await create()).status).toBe(200);
    expect(recipients.resolveLarkDocumentRecipient).toHaveBeenCalledWith(expect.objectContaining({ personOpenId: undefined }));
  });
  it('preserves a signed delegated human instead of the authenticated Bot caller', async () => {
    session.managedTurnOrigin.callerOpenId = 'ou_bot';
    session.managedTurnOrigin.trustedCaller = { senderType: 'bot', requestUserOpenId: 'ou_bot' };
    rememberLarkToolDelegation(dir, 'doc-session', 'om_identity', { targetOpenId: 'ou_delegate', credentialOpenId: 'ou_source', unionId: 'on_delegate', tools: ['lark-cli'], dispatchRoot: 'root' });
    expect((await create()).status).toBe(200);
    expect(recipients.resolveLarkDocumentRecipient).toHaveBeenCalledWith(expect.objectContaining({ personOpenId: 'ou_delegate' }));
  });
  it('uses the bound schedule person and cancels create after manual pause while resolving recipient', async () => {
    const turnId = 'schedule:abc:11111111-1111-4111-8111-111111111111';
    session.managedTurnOrigin.turnId = turnId; session.managedTurnOrigin.identityTurnId = turnId;
    delete session.managedTurnOrigin.callerOpenId;
    session.scheduledToolActors = new Map([[turnId, { openId: 'ou_creator' }]]);
    const authority: any = { kind: 'direct', state: 'active', task: { id: 'abc', ownerOpenId: 'ou_creator' } };
    vi.spyOn(scheduler, 'getScheduleAuthorityRecord').mockImplementation(() => authority);
    vi.mocked(recipients.resolveLarkDocumentRecipient).mockImplementation(async () => { authority.state = 'paused'; return { memberType: 'openid', memberId: 'ou_creator', openId: 'ou_creator', source: 'requester' }; });
    expect((await create()).status).toBe(409);
    expect(recipients.resolveLarkDocumentRecipient).toHaveBeenCalledWith(expect.objectContaining({ personOpenId: 'ou_creator' }));
    expect(executor.executeHostLarkDocument).not.toHaveBeenCalled();
  });
  it('uses machine for an ownerless schedule and refuses a known creator without verified turn binding', async () => {
    const turnId = 'schedule:abc:11111111-1111-4111-8111-111111111111';
    session.managedTurnOrigin.turnId = turnId; session.managedTurnOrigin.identityTurnId = turnId; delete session.managedTurnOrigin.callerOpenId;
    const authority: any = { kind: 'direct', state: 'active', task: { id: 'abc' } };
    vi.spyOn(scheduler, 'getScheduleAuthorityRecord').mockImplementation(() => authority);
    expect((await create()).status).toBe(200);
    expect(recipients.resolveLarkDocumentRecipient).toHaveBeenCalledWith(expect.objectContaining({ personOpenId: undefined }));
    authority.task.ownerOpenId = 'ou_creator';
    expect((await create()).status).toBe(403);
  });
  it('resumes partial transfer by original doc id in a later turn before update without another create', async () => {
    vi.mocked(executor.verifyLarkDocumentOwner).mockResolvedValue(false);
    vi.mocked(executor.transferLarkDocumentOwner).mockRejectedValue(new Error('lost transfer'));
    const initial = await create(); expect(await initial.json()).toMatchObject({ result: { document_delivery: { status: 'transfer_pending' } } });
    session.managedTurnOrigin.turnId = 'om_later'; session.managedTurnOrigin.identityTurnId = 'om_later';
    vi.mocked(executor.verifyLarkDocumentOwner).mockResolvedValue(true); vi.mocked(executor.transferLarkDocumentOwner).mockResolvedValue(undefined);
    const response = await request({ mode: 'bot', documentRequest: { command: 'docs +fetch', options: { doc: 'doc_created' } } });
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ result: { document_delivery: { status: 'verified' } } });
    expect(executor.executeHostLarkDocument).toHaveBeenCalledTimes(2);
    expect(executor.executeHostLarkDocument).toHaveBeenLastCalledWith(expect.objectContaining({ command: 'docs +fetch', options: { doc: 'doc_created' } }), expect.anything());
  });

});

it('keeps another requester on ordinary user identity and refuses the tracked-resource Bot grant', async () => {
  await create(); session.managedTurnOrigin.turnId = 'om_later'; session.managedTurnOrigin.identityTurnId = 'om_later'; session.managedTurnOrigin.callerOpenId = 'ou_other';
  vi.mocked(recipients.resolveLarkDocumentRecipient).mockResolvedValue({ memberType: 'openid', memberId: 'ou_other', openId: 'ou_other', source: 'requester' });
  const policy = await request({ mode: 'bot', policyOnly: true, documentId: 'doc_created' });
  expect(await policy.json()).toMatchObject({ documentDelivery: true, documentIdentity: 'user' });
  const resource = await request({ mode: 'bot', documentId: 'board_created' });
  expect(resource.status).toBe(403); expect(await resource.text()).not.toContain('bot-token');
});
it('rechecks recipient classification after an operator changes the turn while lookup waits', async () => {
  await create();
  vi.mocked(recipients.resolveLarkDocumentRecipient).mockImplementation(async () => { session.managedTurnOrigin.callerOpenId = 'ou_other'; return { memberType: 'openid', memberId: 'ou_requester', openId: 'ou_requester', source: 'requester' }; });
  const policy = await request({ mode: 'bot', policyOnly: true, documentId: 'doc_created' });
  expect(await policy.json()).toMatchObject({ documentDelivery: false, documentIdentity: 'user' });
});
it.each(['token', 'recipient', 'verify', 'transfer'] as const)('settles the route deadline during %s and fences its late SDK continuation', async boundary => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); let waiting = false, settled = false;
  // Signal promises replace fixed-count setImmediate pumps: under saturated CI
  // shards a 200-turn bound is exhausted before the loopback request reaches the
  // mock. Awaiting the signal is load-tolerant and never advances fake timers.
  let markWaiting: () => void = () => {};
  const waitingReached = new Promise<void>(resolve => { markWaiting = resolve; });
  const slow = async () => { waiting = true; markWaiting(); await new Promise(r => setTimeout(r, 200000)); };
  if (boundary === 'token') vi.mocked(bots.getBotClient).mockReturnValue({ tokenManager: { getTenantAccessToken: async () => { await slow(); return 'bot-token'; } } } as any);
  if (boundary === 'recipient') vi.mocked(recipients.resolveLarkDocumentRecipient).mockImplementation(async () => { await slow(); return { memberType: 'openid', memberId: 'ou_requester', openId: 'ou_requester', source: 'requester' }; });
  if (boundary === 'verify') vi.mocked(executor.verifyLarkDocumentOwner).mockReset().mockImplementation(async () => { await slow(); return false; });
  if (boundary === 'transfer') { vi.mocked(executor.verifyLarkDocumentOwner).mockResolvedValue(false); vi.mocked(executor.transferLarkDocumentOwner).mockImplementation(slow); }
  let markSettled: () => void = () => {};
  const settledReached = new Promise<void>(resolve => { markSettled = resolve; });
  const operation = create().then(async response => { settled = true; markSettled(); return response.json(); });
  await waitingReached;
  expect(waiting).toBe(true); await vi.advanceTimersByTimeAsync(150001);
  await settledReached;
  const deadlineSettled = settled;
  const createsAtDeadline = vi.mocked(executor.executeHostLarkDocument).mock.calls.length;
  const transfersAtDeadline = vi.mocked(executor.transferLarkDocumentOwner).mock.calls.length;
  await vi.advanceTimersByTimeAsync(50000); const result = await operation;
  expect(deadlineSettled).toBe(true);
  if (boundary === 'verify' || boundary === 'transfer') expect(result).toMatchObject({ result: { data: { document: { document_id: 'doc_created' } }, document_delivery: { status: 'timed_out' } } });
  else expect(result).toMatchObject({ ok: false, error: 'document_delivery_timed_out' });
  expect(executor.executeHostLarkDocument).toHaveBeenCalledTimes(createsAtDeadline); expect(executor.transferLarkDocumentOwner).toHaveBeenCalledTimes(transfersAtDeadline);
});

it('permits recovery before the retired verification finishes and preserves the new committed state', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); let waiting = false, settled = false;
  let markWaiting: () => void = () => {};
  const waitingReached = new Promise<void>(resolve => { markWaiting = resolve; });
  vi.mocked(executor.verifyLarkDocumentOwner).mockReset().mockImplementation(async () => { waiting = true; markWaiting(); await new Promise(r => setTimeout(r, 200000)); return false; });
  let markSettled: () => void = () => {};
  const settledReached = new Promise<void>(resolve => { markSettled = resolve; });
  const operation = create().then(async response => { settled = true; markSettled(); return response.json(); });
  await waitingReached;
  expect(waiting).toBe(true); await vi.advanceTimersByTimeAsync(150001);
  await settledReached;
  const settledAtDeadline = settled;
  expect(settledAtDeadline).toBe(true); const first = await operation;
  expect(first).toMatchObject({ result: { document_delivery: { status: 'timed_out', document_id: 'doc_created' } } });
  session.managedTurnOrigin.turnId = 'om_recovery'; session.managedTurnOrigin.identityTurnId = 'om_recovery';
  vi.mocked(executor.verifyLarkDocumentOwner).mockResolvedValue(true);
  const recovery = await request({ mode: 'bot', documentRequest: { command: 'docs +fetch', options: { doc: 'doc_created' } } });
  expect(await recovery.json()).toMatchObject({ result: { document_delivery: { status: 'verified' } } });
  const store = new LarkDocumentDeliveryStore(dir), committed = store.findObject('cli_bound', 'later-session', 'doc_created')!;
  expect(committed.status).toBe('verified'); await vi.advanceTimersByTimeAsync(50000);
  expect(new LarkDocumentDeliveryStore(dir).get(committed, committed.requestId)?.status).toBe('verified');
  expect(executor.executeHostLarkDocument).toHaveBeenCalledTimes(2); expect(executor.transferLarkDocumentOwner).not.toHaveBeenCalled();
});
