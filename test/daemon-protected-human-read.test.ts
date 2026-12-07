import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { protectedLarkRequestReferences, withProtectedLarkReadContext } from '../src/core/protected-lark-read-context.js';
import { hasExplicitProtectedResultReadIntent, isProtectedResultReadAuthorized, runWithProtectedResultReadAuthorization } from '../src/services/protected-result-read-authorization.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function fixture() {
  const source = ts.createSourceFile('daemon.ts', readFileSync('src/daemon.ts', 'utf8'), ts.ScriptTarget.Latest, true);
  const declaration = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'runProtectedHumanInboundRead');
  if (!declaration) throw new Error('missing production seam');
  const code = ts.transpileModule(declaration.getText(source).replace(/^export /, ''), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const ds = { session: { sessionId: 'session_one', protectedResults: true, status: 'active' }, chatId: 'oc_chat',
    workerGeneration: 1, turnOrderSeq: 3, currentTurnId: 'om_previous' };
  const ctx = { anchor: 'om_root', messageId: 'om_request', chatId: 'oc_chat', larkAppId: 'cli_test' };
  const data = { sender: { sender_type: 'user', sender_id: { open_id: 'ou_human', union_id: 'on_human' } },
    message: { message_type: 'text', message_id: 'om_request', chat_id: 'oc_chat', parent_id: 'om_original',
      content: JSON.stringify({ text: '请分析这条消息' }) } };
  const activeSessions = new Map([['cli_test:om_root', ds]]);
  const resolveBoundLarkUserCredential = vi.fn(async () => ({ ok: true, credential: 'SECRET_USER_TOKEN' }));
  const resolveUnionIdFromOpenId = vi.fn(async () => 'on_human');
  const fetch = vi.fn(async () => ({ ok: true, headers: new Headers(), json: async () => ({ code: 0,
    data: { items: [{ message_id: 'om_original', chat_id: 'oc_chat' }], document: { document_id: 'doc_original' } } }) }));
  const logger = { info: vi.fn() };
  const botConfig = { larkAppId: 'cli_test', protectedResults: true, sandbox: true as boolean | string };
  const getBot = vi.fn(() => ({ config: botConfig }));
  const scope = { activeSessions, sessionKey: (anchor: string, app: string) => `${app}:${anchor}`,
    protectedLarkRequestReferences, withProtectedLarkReadContext, hasExplicitProtectedResultReadIntent, runWithProtectedResultReadAuthorization,
    noteInboundSenderUnionId: vi.fn(), resolveUnionIdFromOpenId, getBot,
    resolveBoundLarkUserCredential, resolveUserToken: vi.fn(), normalizeBrand: () => 'feishu',
    larkHosts: () => ({ openApi: 'https://open.feishu.cn' }), fetch, logger };
  const run = new Function('scope', `with(scope) { ${code}; return runProtectedHumanInboundRead; }`)(scope) as
    (data: any, ctx: any, work: () => Promise<unknown>) => Promise<unknown>;
  return { ds, ctx, data, activeSessions, run, fetch, resolveBoundLarkUserCredential, resolveUnionIdFromOpenId, logger, botConfig, getBot };
}

describe('daemon authenticated human read ingress', () => {
  it.each(['base', 'wiki', 'quote'])('grants an authenticated fresh-topic %s reference only before session registration', async kind => {
    const f = fixture(); f.activeSessions.clear();
    let object = { kind: 'document' as 'document' | 'message', id: 'base_original', chatId: undefined as string | undefined };
    if (kind === 'base') {
      f.data.message.parent_id = '';
      f.data.message.content = JSON.stringify({ text: '请分析 https://example.feishu.cn/base/base_original' });
      f.fetch.mockResolvedValueOnce({ ok: true, headers: new Headers(), json: async () => ({ code: 0, data: { auth_result: true } as any }) });
    } else if (kind === 'wiki') {
      f.data.message.parent_id = '';
      f.data.message.content = JSON.stringify({ text: '请分析 https://example.feishu.cn/wiki/wiki_alias' });
      object.id = 'doc_original';
      f.fetch.mockResolvedValueOnce({ ok: true, headers: new Headers(), json: async () => ({ code: 0,
        data: { node: { obj_type: 'docx', obj_token: 'doc_original' } } as any }) });
    } else object = { kind: 'message', id: 'om_original', chatId: 'oc_chat' };
    await f.run(f.data, f.ctx, async () => {
      expect(isProtectedResultReadAuthorized(object)).toBe(true);
      f.activeSessions.set('cli_test:om_root', f.ds);
      expect(isProtectedResultReadAuthorized(object)).toBe(false);
      f.activeSessions.delete('cli_test:om_root');
      expect(isProtectedResultReadAuthorized(object)).toBe(false);
    });
    expect(f.resolveBoundLarkUserCredential).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'ingress-om_request',
      turnId: 'om_request', openId: 'ou_human', unionId: 'on_human' }));
    expect(isProtectedResultReadAuthorized(object)).toBe(false);
  });

  it.each(['unsafe-sandbox', 'policy-off', 'bot', 'bare'])('does not stage fresh-topic grants for %s', async kind => {
    const f = fixture(); f.activeSessions.clear();
    if (kind === 'unsafe-sandbox') f.botConfig.sandbox = false;
    if (kind === 'policy-off') f.botConfig.protectedResults = false;
    if (kind === 'bot') f.data.sender.sender_type = 'app';
    if (kind === 'bare') f.data.message.content = JSON.stringify({ text: 'https://example.feishu.cn/base/base_original' });
    await f.run(f.data, f.ctx, async () => expect(isProtectedResultReadAuthorized({ kind: 'message', id: 'om_original', chatId: 'oc_chat' })).toBe(false));
    expect(f.fetch).not.toHaveBeenCalled(); expect(f.resolveBoundLarkUserCredential).not.toHaveBeenCalled();
  });

  it.each(['session', 'config', 'source'])('rejects fresh-topic authority changed during user lookup: %s', async kind => {
    const f = fixture(); f.activeSessions.clear();
    f.resolveBoundLarkUserCredential.mockImplementationOnce(async () => {
      await Promise.resolve();
      if (kind === 'session') f.activeSessions.set('cli_test:om_root', f.ds);
      if (kind === 'config') f.getBot.mockReturnValue({ config: { ...f.botConfig } });
      if (kind === 'source') f.data.message.content = JSON.stringify({ text: 'another request' });
      return { ok: true, credential: 'SECRET_USER_TOKEN' };
    });
    const work = vi.fn(async () => undefined);
    await expect(f.run(f.data, f.ctx, work)).rejects.toThrow('protected_result_stale_read_authority');
    expect(f.fetch).not.toHaveBeenCalled(); expect(work).not.toHaveBeenCalled();
  });

  it.each(['docx', 'bitable'])('resolves a Wiki node as the current user and permission-checks the canonical %s token', async type => {
    const f = fixture(); f.data.message.parent_id = '';
    f.data.message.content = JSON.stringify({ text: '请分析 https://example.feishu.cn/wiki/wiki_alias' });
    f.fetch.mockResolvedValueOnce({ ok: true, headers: new Headers(), json: async () => ({ code: 0,
      data: { node: { obj_type: type, obj_token: 'canonical_token' } } as any }) });
    f.fetch.mockResolvedValueOnce({ ok: true, headers: new Headers(), json: async () => ({ code: 0,
      data: type === 'docx' ? { document: { document_id: 'canonical_token' } } as any : { auth_result: true } as any }) });
    await f.run(f.data, f.ctx, async () => {
      expect(isProtectedResultReadAuthorized({ kind: 'document', id: 'canonical_token' })).toBe(true);
      expect(isProtectedResultReadAuthorized({ kind: 'document', id: 'wiki_alias' })).toBe(false);
    });
    expect(f.fetch.mock.calls.map(call => call[0])).toEqual([
      'https://open.feishu.cn/open-apis/wiki/v2/spaces/get_node?token=wiki_alias',
      type === 'docx' ? 'https://open.feishu.cn/open-apis/docx/v1/documents/canonical_token'
        : 'https://open.feishu.cn/open-apis/drive/v1/permissions/canonical_token/members/auth?type=bitable&action=view',
    ]);
    for (const call of f.fetch.mock.calls) expect(call[1]).toEqual(expect.objectContaining({
      headers: { authorization: 'Bearer SECRET_USER_TOKEN' }, redirect: 'error',
    }));
  });

  it.each(['sheet', 'folder', undefined])('refuses unsupported Wiki object type %s with no permission fallback', async type => {
    const f = fixture(); f.data.message.parent_id = '';
    f.data.message.content = JSON.stringify({ text: '请分析 https://example.feishu.cn/wiki/wiki_alias' });
    f.fetch.mockResolvedValueOnce({ ok: true, headers: new Headers(), json: async () => ({ code: 0,
      data: { node: { obj_type: type, obj_token: 'canonical_token' } } as any }) });
    await f.run(f.data, f.ctx, async () => {
      expect(isProtectedResultReadAuthorized({ kind: 'document', id: 'canonical_token' })).toBe(false);
      expect(isProtectedResultReadAuthorized({ kind: 'document', id: 'wiki_alias' })).toBe(false);
    });
    expect(f.fetch).toHaveBeenCalledTimes(1); expect(f.logger.info).not.toHaveBeenCalled();
  });

  it('does not self-authorize a Wiki node lookup without canonical personal read permission', async () => {
    const f = fixture(); f.data.message.parent_id = '';
    f.data.message.content = JSON.stringify({ text: '请分析 https://example.feishu.cn/wiki/wiki_alias' });
    f.fetch.mockResolvedValueOnce({ ok: true, headers: new Headers(), json: async () => ({ code: 0,
      data: { node: { obj_type: 'bitable', obj_token: 'canonical_token' } } as any }) });
    f.fetch.mockResolvedValueOnce({ ok: true, headers: new Headers(), json: async () => ({ code: 0,
      data: { auth_result: false } as any }) });
    await f.run(f.data, f.ctx, async () => expect(isProtectedResultReadAuthorized({ kind: 'document', id: 'canonical_token' })).toBe(false));
    expect(f.fetch).toHaveBeenCalledTimes(2); expect(f.logger.info).not.toHaveBeenCalled();
  });

  it('refuses stale Wiki resolution before requesting canonical permission', async () => {
    const f = fixture(); f.data.message.parent_id = '';
    f.data.message.content = JSON.stringify({ text: '请分析 https://example.feishu.cn/wiki/wiki_alias' });
    f.fetch.mockResolvedValueOnce({ ok: true, headers: new Headers(), json: async () => {
      await Promise.resolve(); f.ds.workerGeneration++;
      return { code: 0, data: { node: { obj_type: 'docx', obj_token: 'canonical_token' } } as any };
    } });
    const work = vi.fn(async () => undefined);
    await expect(f.run(f.data, f.ctx, work)).rejects.toThrow('protected_result_stale_read_authority');
    expect(f.fetch).toHaveBeenCalledTimes(1); expect(work).not.toHaveBeenCalled();
  });

  it('grants an exact Base token only after explicit personal view permission and keeps the original protected afterward', async () => {
    const f = fixture();
    f.data.message.parent_id = '';
    f.data.message.content = JSON.stringify({ text: '请分析 https://example.feishu.cn/base/base_original?table=tbl_one' });
    f.fetch.mockResolvedValueOnce({ ok: true, headers: new Headers(), json: async () => ({ code: 0,
      data: { auth_result: true } as any }) });
    const root = mkdtempSync(join(tmpdir(), 'protected-base-'));
    try {
      const store = new ProtectedResultStore(root);
      const context = { appId: 'cli_writer', pluginId: 'test', sessionId: 'session_write', turnId: 'om_write',
        ownerUnionId: 'on_writer', chatId: 'oc_chat' };
      const object = { kind: 'document' as const, id: 'base_original' };
      store.begin(context, 'receipt', 'a'.repeat(64)); store.registerObject(context, 'receipt', object);
      store.completeObjects(context, 'receipt');
      await f.run(f.data, f.ctx, async () => {
        expect(() => store.checkObjectReadable(object)).not.toThrow();
        expect(isProtectedResultReadAuthorized({ ...object, id: 'base_other' })).toBe(false);
      });
      expect(() => store.checkObjectReadable(object)).toThrow();
      expect(f.fetch).toHaveBeenCalledWith('https://open.feishu.cn/open-apis/drive/v1/permissions/base_original/members/auth?type=bitable&action=view',
        expect.objectContaining({ headers: { authorization: 'Bearer SECRET_USER_TOKEN' }, redirect: 'error' }));
      expect(f.fetch).toHaveBeenCalledTimes(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([false, undefined, 'true'])('denies Base reads unless auth_result is exactly boolean true: %s', async authResult => {
    const f = fixture(); f.data.message.parent_id = '';
    f.data.message.content = JSON.stringify({ text: '请分析 https://example.feishu.cn/base/base_original' });
    f.fetch.mockResolvedValueOnce({ ok: true, headers: new Headers(), json: async () => ({ code: 0,
      data: { auth_result: authResult } as any }) });
    await f.run(f.data, f.ctx, async () => expect(isProtectedResultReadAuthorized({ kind: 'document', id: 'base_original' })).toBe(false));
    expect(f.fetch).toHaveBeenCalledTimes(1); expect(f.logger.info).not.toHaveBeenCalled();
  });

  it('does not grant Base permission when the session changes while the user permission response is pending', async () => {
    const f = fixture(); f.data.message.parent_id = '';
    f.data.message.content = JSON.stringify({ text: '请分析 https://example.feishu.cn/base/base_original' });
    f.fetch.mockResolvedValueOnce({ ok: true, headers: new Headers(), json: async () => {
      await Promise.resolve(); f.ds.workerGeneration++;
      return { code: 0, data: { auth_result: true } as any };
    } });
    const work = vi.fn(async () => undefined);
    await expect(f.run(f.data, f.ctx, work)).rejects.toThrow('protected_result_stale_read_authority');
    expect(work).not.toHaveBeenCalled(); expect(f.logger.info).not.toHaveBeenCalled();
  });

  it.each([
    '请分析 https://feishu.cn.evil.test/base/base_original',
    'https://example.feishu.cn/base/base_original',
    '请分析 https://example.feishu.cn/base/base_original https://example.feishu.cn/docx/base_original',
  ])('does not confuse Base tokens with spoofed, bare or ambiguous Wiki/Docx aliases: %s', async text => {
    const f = fixture(); f.data.message.parent_id = ''; f.data.message.content = JSON.stringify({ text });
    await f.run(f.data, f.ctx, async () => expect(isProtectedResultReadAuthorized({ kind: 'document', id: 'base_original' })).toBe(false));
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it('opens a quoted original only under the authenticated user task after a fixed personal-permission GET', async () => {
    const f = fixture();
    const root = mkdtempSync(join(tmpdir(), 'protected-daemon-'));
    try {
      const store = new ProtectedResultStore(root);
      const context = { appId: 'cli_writer', pluginId: 'test', sessionId: 'session_write', turnId: 'om_write',
        ownerUnionId: 'on_writer', chatId: 'oc_chat' };
      store.begin(context, 'receipt', 'a'.repeat(64));
      store.update(context, 'receipt', { message: { messageId: 'om_original', kind: 'primary' } });
      store.registerObject(context, 'receipt', { kind: 'document', id: 'doc_original' });
      store.update(context, 'receipt', { status: 'delivered' });
      expect(() => store.checkObjectReadable({ kind: 'message', id: 'om_original', chatId: 'oc_chat' })).toThrow();
      await f.run(f.data, f.ctx, async () => {
        expect(() => store.checkObjectReadable({ kind: 'message', id: 'om_original', chatId: 'oc_chat' })).not.toThrow();
      });
      expect(f.fetch).toHaveBeenCalledWith('https://open.feishu.cn/open-apis/im/v1/messages/om_original',
        expect.objectContaining({ headers: { authorization: 'Bearer SECRET_USER_TOKEN' }, redirect: 'error' }));
      expect(() => store.checkObjectReadable({ kind: 'message', id: 'om_original', chatId: 'oc_chat' })).toThrow();
      expect(JSON.stringify(f.logger.info.mock.calls)).not.toContain('SECRET_USER_TOKEN');
      f.data.message.parent_id = '';
      f.data.message.content = JSON.stringify({ text: '请分析 https://example.feishu.cn/docx/doc_original' });
      await f.run(f.data, f.ctx, async () => expect(() => store.checkObjectReadable({ kind: 'document', id: 'doc_original' })).not.toThrow());
      expect(() => store.checkObjectReadable({ kind: 'document', id: 'doc_original' })).toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(['bot', 'tool', 'model', 'bare', 'forward', 'missing-session-policy', 'not-protected', 'no-reference'])('does not look up credentials or grant for %s input', async kind => {
    const f = fixture();
    if (['bot', 'tool', 'model'].includes(kind)) f.data.sender.sender_type = kind;
    if (kind === 'bare') f.data.message.content = JSON.stringify({ text: 'https://example.feishu.cn/docx/doc_original' });
    if (kind === 'forward') f.data.message.message_type = 'merge_forward';
    if (kind === 'missing-session-policy') { f.activeSessions.clear(); f.botConfig.protectedResults = false; }
    if (kind === 'not-protected') f.ds.session.protectedResults = false;
    if (kind === 'no-reference') f.data.message.parent_id = '';
    await f.run(f.data, f.ctx, async () => expect(isProtectedResultReadAuthorized({ kind: 'message', id: 'om_original', chatId: 'oc_chat' })).toBe(false));
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.resolveBoundLarkUserCredential).not.toHaveBeenCalled();
    expect(f.resolveUnionIdFromOpenId).not.toHaveBeenCalled();
  });

  it('does not substitute bot credentials on a user permission denial', async () => {
    const f = fixture();
    f.fetch.mockResolvedValueOnce({ ok: false, headers: new Headers(), json: async () => ({ code: 9999, data: undefined as any }) });
    await f.run(f.data, f.ctx, async () => expect(isProtectedResultReadAuthorized({ kind: 'message', id: 'om_original', chatId: 'oc_chat' })).toBe(false));
    expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.logger.info).not.toHaveBeenCalled();
  });

  it('revokes issued grants when the task or worker generation changes while handling input', async () => {
    const f = fixture();
    await f.run(f.data, f.ctx, async () => {
      expect(isProtectedResultReadAuthorized({ kind: 'message', id: 'om_original', chatId: 'oc_chat' })).toBe(true);
      await Promise.resolve(); f.ds.workerGeneration++;
      expect(isProtectedResultReadAuthorized({ kind: 'message', id: 'om_original', chatId: 'oc_chat' })).toBe(false);
    });
  });

  it('clears inherited human grants when a nested bot ingress falls back to ordinary handling', async () => {
    const f = fixture();
    await f.run(f.data, f.ctx, async () => {
      expect(isProtectedResultReadAuthorized({ kind: 'message', id: 'om_original', chatId: 'oc_chat' })).toBe(true);
      await f.run({ ...f.data, sender: { ...f.data.sender, sender_type: 'app' } }, f.ctx, async () => {
        expect(isProtectedResultReadAuthorized({ kind: 'message', id: 'om_original', chatId: 'oc_chat' })).toBe(false);
      });
    });
  });

  it('rejects stale ingress after a permission await instead of continuing with an old proof', async () => {
    const f = fixture();
    f.resolveBoundLarkUserCredential.mockImplementationOnce(async () => {
      await Promise.resolve(); f.ds.turnOrderSeq++;
      return { ok: true, credential: 'SECRET_USER_TOKEN' };
    });
    const work = vi.fn(async () => undefined);
    await expect(f.run(f.data, f.ctx, work)).rejects.toThrow('protected_result_stale_read_authority');
    expect(f.fetch).not.toHaveBeenCalled(); expect(work).not.toHaveBeenCalled();
  });
});
