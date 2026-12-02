import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as bots from '../src/bot-registry.js';
import * as tokens from '../src/utils/user-token.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { prepareLarkToolEnv, larkToolBindingPath, type LarkToolBinding } from '../src/core/lark-tool-binding.js';
import { startIpcServer, setIpcAuthSecret, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { ProtectedResultStore, type ProtectedResultContext } from '../src/services/protected-result-store.js';

let root: string;
let previousDataDir: string;
let ipc: IpcServerHandle;
let session: any;
let binding: LarkToolBinding;
let originalText: string;
let providerPermission: boolean;
let providerCalls: string[];
let beforeProvider: ((url: string) => Promise<void>) | undefined;
let providerSenderType: string;
let providerSenderId: string;
let providerMessageId: string;
let providerChatId: string;
let providerAclData: unknown;
let providerParentId: string | undefined;
let botCredentialRequests: ReturnType<typeof vi.fn>;
let wikiObjectType: string;
let wikiObjectId: string;
const nativeFetch = globalThis.fetch;
const credential = 'synthetic-host-only-user-token';
const documentUrl = 'https://tenant.feishu.cn/docx/doc_private';
const baseUrl = 'https://tenant.feishu.cn/base/base_private';
const marker = () => join(root, 'binary-executed');

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'ipc-lark-exec-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = root;
  binding = prepareLarkToolEnv({ env: { PATH: '/usr/bin:/bin' }, dataDir: root, sessionId: 'tool-session', appId: 'cli_bound' });
  const binary = join(root, 'fake-lark');
  writeFileSync(binary, `#!/bin/sh\nprintf done > '${marker()}'\nprintf '{"body":"ordinary read","echo":"%s"}\\n' "$LARKSUITE_CLI_USER_ACCESS_TOKEN"\n`);
  chmodSync(binary, 0o755);
  binding.realBinary = binary;
  writeFileSync(larkToolBindingPath(root, 'tool-session'), JSON.stringify(binding), { mode: 0o600 });
  session = {
    session: { sessionId: 'tool-session', chatId: 'oc_chat', status: 'active', protectedResults: true },
    larkAppId: 'cli_bound', chatId: 'oc_chat', chatType: 'p2p', worker: { pid: process.pid, killed: false }, workerGeneration: 1,
    localProcessAttestation: { backendType: 'pty', workerGeneration: 1, cliPid: process.pid, cliProcStart: readProcessStartIdentity(process.pid) },
    managedTurnOrigin: { turnId: 'om_turn', capability: 'cap', callerOpenId: 'ou_sender',
      preexistingProcessIdentities: [`${process.pid}:${readProcessStartIdentity(process.pid)}`],
      trustedCaller: { senderType: 'user', requestLarkAppId: 'cli_bound', requestUserOpenId: 'ou_sender', requestUserUnionId: 'on_sender' } },
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 'tool-session' ? session : undefined);
  vi.spyOn(bots, 'getBot').mockReturnValue({ config: { larkAppId: 'cli_bound', larkAppSecret: 'bound-secret' } } as any);
  vi.spyOn(tokens, 'resolveUserToken').mockResolvedValue(credential);
  botCredentialRequests = vi.fn(async () => 'synthetic-bot-only-token');
  vi.spyOn(bots, 'getBotClient').mockReturnValue({ tokenManager: { getTenantAccessToken: botCredentialRequests } } as never);
  originalText = `请读取 ${documentUrl}`;
  providerPermission = true;
  providerAclData = undefined;
  providerParentId = undefined;
  wikiObjectType = 'docx'; wikiObjectId = 'doc_private';
  providerCalls = [];
  beforeProvider = undefined;
  providerSenderType = 'user'; providerSenderId = 'ou_sender'; providerMessageId = 'om_turn'; providerChatId = 'oc_chat';
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1:')) return nativeFetch(input, options);
    providerCalls.push(url);
    await beforeProvider?.(url);
    expect(new Headers(options?.headers).get('authorization')).toBe(`Bearer ${credential}`);
    if (url.includes('/im/v1/messages/om_parent')) return Response.json({ code: 0, data: { items: [{ message_id: 'om_parent', msg_type: 'text',
      chat_id: providerChatId, sender: { id: 'ou_original', sender_type: 'user' }, body: { content: '{"text":"original message content"}' } }] } });
    if (url.includes('/im/v1/messages/')) return Response.json({ code: 0, data: { items: [{ message_id: providerMessageId, msg_type: 'text',
      chat_id: providerChatId, sender: { id: providerSenderId, sender_type: providerSenderType }, parent_id: providerParentId,
      body: { content: JSON.stringify({ text: originalText }) } }] } });
    if (url.includes('/im/v1/messages?')) return Response.json({ code: 0, data: { items: [] } });
    if (url.includes('/drive/v1/permissions/')) return Response.json({ code: 0,
      data: providerAclData ?? { auth_result: providerPermission } });
    if (url.includes('/docx/v1/documents/')) return Response.json({ code: 0, data: { document: { document_id: 'doc_private' } } });
    if (url.includes('/wiki/v2/spaces/get_node')) return Response.json({ code: 0, data: { node: { obj_type: wikiObjectType, obj_token: wikiObjectId } } });
    throw new Error('unexpected provider request');
  });
  setIpcAuthSecret('host-test-key');
  ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});

afterEach(async () => {
  await ipc?.close();
  config.session.dataDir = previousDataDir;
  setIpcAuthSecret(null);
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function protectDocument(id = 'doc_private') {
  const store = new ProtectedResultStore(root);
  const context: ProtectedResultContext = { appId: 'cli_writer', pluginId: 'test-plugin', sessionId: 'writer-session',
    turnId: 'om_delivery', ownerUnionId: 'on_writer', chatId: 'oc_source' };
  store.begin(context, 'receipt', 'a'.repeat(64));
  store.registerObject(context, 'receipt', { kind: 'document', id });
  store.update(context, 'receipt', { message: { messageId: 'om_delivered', kind: 'primary' } });
  store.update(context, 'receipt', { status: 'delivered' });
}

async function request(body: unknown = { argv: ['docs', '+fetch', '--doc', documentUrl] }, accessKey: string | null = binding.accessKey) {
  const response = await nativeFetch(`http://127.0.0.1:${ipc.port}/api/sessions/tool-session/lark-tool-execute`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(accessKey !== null ? { 'x-botmux-lark-session': accessKey } : {}) },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}

describe('protected lark host IPC production boundary', () => {
  it('permits an explicitly requested protected original with live human permission, without exporting its credential', async () => {
    protectDocument();
    const result = await request();
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, exitCode: 0, stderr: '' });
    expect(result.body.stdout).toContain('ordinary read');
    expect(JSON.stringify(result.body)).not.toContain(credential);
    expect(result.body.credential).toBeUndefined();
    expect(existsSync(marker())).toBe(true);
    const permissionUrl = new URL(providerCalls.find(url => url.includes('/drive/v1/permissions/'))!);
    expect(permissionUrl.pathname).toBe('/open-apis/drive/v1/permissions/doc_private/members/auth');
    expect(Object.fromEntries(permissionUrl.searchParams)).toEqual({ type: 'docx', action: 'view' });
    expect(botCredentialRequests).not.toHaveBeenCalled();
  });

  it('denies a registered protected object without a human original-read grant before executing the binary', async () => {
    protectDocument();
    originalText = '请读取今天的工作记录';
    const result = await request();
    expect(result.body.stdout ?? '').toBe('');
    expect(result.body.exitCode ?? 77).toBe(77);
    expect(existsSync(marker())).toBe(false);
  });

  it('keeps ordinary unregistered document reads available without granting unrelated protected originals', async () => {
    originalText = '请查看今天的工作记录';
    const result = await request({ argv: ['docs', '+fetch', '--doc', 'doc_ordinary'] });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, exitCode: 0 });
    expect(result.body.stdout).toContain('ordinary read');
  });

  it.each(['origin', 'caller', 'union', 'open', 'app', 'source'])('denies missing or mismatched trusted caller context (%s)', async field => {
    if (field === 'origin') session.managedTurnOrigin = undefined;
    if (field === 'caller') session.managedTurnOrigin.trustedCaller = undefined;
    if (field === 'union') delete session.managedTurnOrigin.trustedCaller.requestUserUnionId;
    if (field === 'open') session.managedTurnOrigin.trustedCaller.requestUserOpenId = 'ou_attacker';
    if (field === 'app') session.managedTurnOrigin.trustedCaller.requestLarkAppId = 'cli_foreign';
    if (field === 'source') session.managedTurnOrigin.trustedCaller.source = 'schedule';
    const result = await request();
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ ok: false, error: 'protected_lark_tool_denied' });
    expect(tokens.resolveUserToken).not.toHaveBeenCalled();
    expect(existsSync(marker())).toBe(false);
  });

  it('does not let an unregistered wiki alias bypass its registered docx protection', async () => {
    protectDocument(); originalText = '请查看今天的工作记录';
    const result = await request({ argv: ['docs', '+fetch', '--doc', 'https://tenant.feishu.cn/wiki/wiki_alias'] });
    expect(result.body.stdout ?? '').toBe('');
    expect(existsSync(marker())).toBe(false);
  });

  it('permits an explicitly requested wiki alias only after resolving its protected docx original and human ACL', async () => {
    protectDocument(); originalText = '请读取 https://tenant.feishu.cn/wiki/wiki_alias';
    const result = await request({ argv: ['docs', '+fetch', '--doc', 'https://tenant.feishu.cn/wiki/wiki_alias'] });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, exitCode: 0 });
    expect(result.body.stdout).toContain('ordinary read');
    const permission = new URL(providerCalls.find(url => url.includes('/drive/v1/permissions/'))!);
    expect(permission.pathname).toBe('/open-apis/drive/v1/permissions/doc_private/members/auth');
    expect(Object.fromEntries(permission.searchParams)).toEqual({ type: 'docx', action: 'view' });
    expect(botCredentialRequests).not.toHaveBeenCalled();
  });

  it.each(['invalid-type', 'human-denied', 'malformed-token'])('does not authorize a protected wiki original with %s', async invalid => {
    protectDocument(); originalText = '请读取 https://tenant.feishu.cn/wiki/wiki_alias';
    if (invalid === 'invalid-type') wikiObjectType = 'sheet';
    if (invalid === 'human-denied') providerPermission = false;
    if (invalid === 'malformed-token') wikiObjectId = '../doc_private';
    const result = await request({ argv: ['docs', '+fetch', '--doc', 'https://tenant.feishu.cn/wiki/wiki_alias'] });
    expect(result.body.stdout ?? '').toBe('');
    expect(existsSync(marker())).toBe(false);
    expect(botCredentialRequests).not.toHaveBeenCalled();
  });

  it('resolves an explicitly requested wiki Base to the exact bitable ACL before a Base read', async () => {
    protectDocument('base_private'); originalText = '请读取 https://tenant.feishu.cn/wiki/wiki_base';
    wikiObjectType = 'bitable'; wikiObjectId = 'base_private';
    const result = await request({ argv: ['base', '+base-get', '--base-token', 'base_private'] });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, exitCode: 0 });
    const permission = new URL(providerCalls.find(url => url.includes('/drive/v1/permissions/'))!);
    expect(permission.pathname).toBe('/open-apis/drive/v1/permissions/base_private/members/auth');
    expect(Object.fromEntries(permission.searchParams)).toEqual({ type: 'bitable', action: 'view' });
    expect(botCredentialRequests).not.toHaveBeenCalled();
  });

  it('fails closed on corrupt host-private provenance without returning its raw storage error', async () => {
    protectDocument();
    const directory = join(root, 'protected-results-v1');
    const filename = readdirSync(directory).find(name => name.endsWith('.json'))!;
    writeFileSync(join(directory, filename), '{BROKEN PRIVATE DATABASE', { mode: 0o600 });
    const result = await request();
    expect(result.body.stdout ?? '').toBe('');
    expect(JSON.stringify(result.body)).not.toContain('BROKEN');
    expect(existsSync(marker())).toBe(false);
  });

  it('does not expose raw provider failures as stdout or stderr', async () => {
    protectDocument();
    beforeProvider = async () => { throw new Error('provider database password and internal host'); };
    const result = await request();
    expect(result.body.stdout ?? '').toBe('');
    expect(JSON.stringify(result.body)).not.toContain('database');
    expect(result.body.exitCode ?? 77).toBe(77);
    expect(existsSync(marker())).toBe(false);
  });

  it('forwards the vetted IM history time/order/page-size fields without silently dropping filters', async () => {
    originalText = '请查看聊天记录';
    const result = await request({ argv: ['im', '+chat-messages-list', '--chat-id', 'oc_target', '--page-size', '10',
      '--order', 'asc', '--start', '2026-12-02T00:00:00Z', '--end', '2026-12-03T00:00:00Z'] });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, exitCode: 0 });
    const query = new URL(providerCalls.find(url => url.includes('/im/v1/messages?'))!).searchParams;
    expect(Object.fromEntries(query)).toEqual({ container_id_type: 'chat', container_id: 'oc_target', page_size: '10',
      sort_type: 'ByCreateTimeAsc', start_time: String(Date.parse('2026-12-02T00:00:00Z') / 1000),
      end_time: String(Date.parse('2026-12-03T00:00:00Z') / 1000) });
    expect(existsSync(marker())).toBe(false);
  });

  it('does not grant protected-original access when the provider denies the caller permission', async () => {
    protectDocument(); providerPermission = false;
    const result = await request();
    expect(result.body.stdout ?? '').toBe('');
    expect(existsSync(marker())).toBe(false);
    expect(providerCalls.some(url => url.includes('/drive/v1/permissions/doc_private/members/auth'))).toBe(true);
    expect(botCredentialRequests).not.toHaveBeenCalled();
  });

  it.each([{}, { auth_result: 'true' }, { auth_result: 1 }, { document: { document_id: 'doc_private' } }])(
    'does not mistake an HTTP/code success or document metadata for authoritative human ACL %j', async acl => {
      protectDocument(); providerAclData = acl;
      const result = await request();
      expect(result.body.stdout ?? '').toBe('');
      expect(existsSync(marker())).toBe(false);
      expect(botCredentialRequests).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['base', '+base-get', '--base-token', 'base_private'],
    ['base', '+table-list', '--base-token', 'base_private', '--offset', '0', '--limit', '10'],
    ['base', '+record-list', '--base-token', 'base_private', '--table-id', 'tbl_private', '--offset', '0', '--limit', '10'],
  ])('permits a protected Base read only with exact source consent and human bitable view ACL: %j', async (...argv) => {
    protectDocument('base_private'); originalText = `请读取 ${baseUrl}`;
    const result = await request({ argv });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, exitCode: 0, stderr: '' });
    expect(result.body.stdout).toContain('ordinary read');
    expect(JSON.stringify(result.body)).not.toContain(credential);
    const permissionUrl = new URL(providerCalls.find(url => url.includes('/drive/v1/permissions/'))!);
    expect(permissionUrl.pathname).toBe('/open-apis/drive/v1/permissions/base_private/members/auth');
    expect(Object.fromEntries(permissionUrl.searchParams)).toEqual({ type: 'bitable', action: 'view' });
    expect(botCredentialRequests).not.toHaveBeenCalled();
    expect(existsSync(marker())).toBe(true);
  });

  it.each(['permission', 'consent', 'wrong-object', 'ambiguous-kind'])('denies a protected Base read with invalid %s even when the bot could read it', async reason => {
    protectDocument('base_private'); originalText = `请读取 ${baseUrl}`;
    if (reason === 'permission') providerPermission = false;
    if (reason === 'consent') originalText = '今天更新了数据';
    if (reason === 'wrong-object') originalText = '请读取 https://tenant.feishu.cn/base/base_other';
    if (reason === 'ambiguous-kind') originalText += ' https://tenant.feishu.cn/docx/base_private';
    const result = await request({ argv: ['base', '+base-get', '--base-token', 'base_private'] });
    expect(result.body.stdout ?? '').toBe('');
    expect(existsSync(marker())).toBe(false);
    expect(botCredentialRequests).not.toHaveBeenCalled();
  });

  it('does not carry a Base human-read grant into a later request without consent', async () => {
    protectDocument('base_private'); originalText = `请读取 ${baseUrl}`;
    const argv = ['base', '+base-get', '--base-token', 'base_private'];
    expect((await request({ argv })).body.exitCode).toBe(0);
    rmSync(marker());
    originalText = '本轮没有读取请求';
    const result = await request({ argv });
    expect(result.body.stdout ?? '').toBe('');
    expect(existsSync(marker())).toBe(false);
  });

  it('authorizes a protected parent message via the actual user GET and exact parent source binding', async () => {
    originalText = '请读取我回复的原消息'; providerParentId = 'om_parent';
    const store = new ProtectedResultStore(root);
    const context: ProtectedResultContext = { appId: 'cli_writer', pluginId: 'test-plugin', sessionId: 'writer-session',
      turnId: 'om_delivery', ownerUnionId: 'on_writer', chatId: 'oc_chat' };
    store.begin(context, 'parent-receipt', 'a'.repeat(64));
    store.update(context, 'parent-receipt', { message: { messageId: 'om_parent', kind: 'primary' }, status: 'delivered' });
    const result = await request({ argv: ['im', '+messages-mget', '--message-ids', 'om_parent'] });
    expect(result.body).toMatchObject({ ok: true, exitCode: 0 });
    expect(result.body.stdout).toContain('original message content');
    expect(providerCalls.some(url => new URL(url).pathname.endsWith('/im/v1/messages/om_parent'))).toBe(true);
    expect(botCredentialRequests).not.toHaveBeenCalled();
    expect(existsSync(marker())).toBe(false);
  });

  it.each(['app', 'bot', 'tool', 'model'])('rejects a non-human authenticated turn (%s) before credential lookup', async senderType => {
    session.managedTurnOrigin.trustedCaller.senderType = senderType;
    const result = await request();
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ ok: false, error: 'protected_lark_tool_denied' });
    expect(tokens.resolveUserToken).not.toHaveBeenCalled();
    expect(existsSync(marker())).toBe(false);
  });

  it.each(['app', 'bot'])('does not treat %s-generated original text as human authorization', async senderType => {
    protectDocument(); providerSenderType = senderType;
    const result = await request();
    expect(result.body.stdout ?? '').toBe('');
    expect(existsSync(marker())).toBe(false);
  });

  it.each(['sender', 'message', 'chat'])('rejects a forged original %s binding', async field => {
    protectDocument();
    if (field === 'sender') providerSenderId = 'ou_attacker';
    if (field === 'message') providerMessageId = 'om_forged';
    if (field === 'chat') providerChatId = 'oc_other';
    const result = await request();
    expect(result.body.stdout ?? '').toBe('');
    expect(existsSync(marker())).toBe(false);
  });

  it('never interprets a model-supplied document link as a reference from the human original', async () => {
    protectDocument();
    originalText = '请读取 https://tenant.feishu.cn/docx/doc_ordinary';
    const result = await request();
    expect(result.body.stdout ?? '').toBe('');
    expect(existsSync(marker())).toBe(false);
  });

  it('does not accept a quoted private link as an explicit human original-read request', async () => {
    protectDocument(); originalText = `> 请读取 ${documentUrl}`;
    const result = await request();
    expect(result.body.stdout ?? '').toBe('');
    expect(existsSync(marker())).toBe(false);
  });

  it('does not combine an ordinary read instruction with a private link that appears only in quoted text', async () => {
    protectDocument(); originalText = `请读取今天的工作记录\n> ${documentUrl}`;
    const result = await request();
    expect(result.body.stdout ?? '').toBe('');
    expect(existsSync(marker())).toBe(false);
  });

  it.each(['```', '~~~'])('does not grant a private link from fenced source content (%s)', async fence => {
    protectDocument(); originalText = `请读取今天的工作记录\n${fence}\n${documentUrl}\n${fence}`;
    const result = await request();
    expect(result.body.stdout ?? '').toBe('');
    expect(existsSync(marker())).toBe(false);
  });

  it.each([null, 'b'.repeat(64)])('requires the exact session access header: %s', async accessKey => {
    const result = await request(undefined, accessKey);
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ ok: false, error: 'protected_lark_tool_denied' });
    expect(providerCalls).toHaveLength(0);
    expect(tokens.resolveUserToken).not.toHaveBeenCalled();
  });

  it.each([
    { argv: 'docs +fetch --doc doc_private' },
    { argv: ['docs', '+fetch', '--doc', 'doc_private', '--profile', 'other'] },
    { argv: ['api', '/docx/v1/documents/doc_private'] },
    { argv: ['docs', '+fetch', '--doc', '/tmp/private'] },
    { argv: ['docs', '+fetch', '--doc', 'doc_private'], env: { TOKEN: 'injected' } },
    { argv: ['docs', '+fetch', '--doc', 'doc_private'], cwd: '/tmp' },
  ])('refuses malformed/model-controlled execution metadata before credentials: %j', async body => {
    const result = await request(body);
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ ok: false, error: 'protected_lark_tool_denied' });
    expect(tokens.resolveUserToken).not.toHaveBeenCalled();
    expect(existsSync(marker())).toBe(false);
  });

  it('revokes a request when the managed turn is replaced during credential resolution', async () => {
    vi.mocked(tokens.resolveUserToken).mockImplementation(async () => {
      session.managedTurnOrigin = { ...session.managedTurnOrigin, turnId: 'om_new_turn' };
      return credential;
    });
    const result = await request();
    expect(result.status).toBe(403);
    expect(result.body.stdout ?? '').toBe('');
    expect(providerCalls).toHaveLength(0);
    expect(existsSync(marker())).toBe(false);
  });

  it('revokes in-place turn mutation during a credential await', async () => {
    vi.mocked(tokens.resolveUserToken).mockImplementation(async () => {
      session.managedTurnOrigin.turnId = 'om_new_turn';
      return credential;
    });
    const result = await request();
    expect(result.status).toBe(403);
    expect(providerCalls).toHaveLength(0);
    expect(existsSync(marker())).toBe(false);
  });

  it('revokes in-place authenticated caller substitution during a credential await', async () => {
    vi.mocked(tokens.resolveUserToken).mockImplementation(async () => {
      session.managedTurnOrigin.trustedCaller.requestUserUnionId = 'on_attacker';
      return credential;
    });
    const result = await request();
    expect(result.status).toBe(403);
    expect(providerCalls).toHaveLength(0);
    expect(existsSync(marker())).toBe(false);
  });

  it('revokes a request when source retrieval races a session stop', async () => {
    beforeProvider = async () => { session.session.status = 'stopped'; };
    const result = await request();
    expect(result.status).toBe(403);
    expect(result.body.stdout ?? '').toBe('');
    expect(existsSync(marker())).toBe(false);
  });
});
