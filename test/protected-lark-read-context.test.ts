import { describe, expect, it, vi } from 'vitest';
import { protectedLarkRequestReferences, withProtectedLarkReadContext } from '../src/core/protected-lark-read-context.js';
import { isProtectedResultReadAuthorized } from '../src/services/protected-result-read-authorization.js';

const binding = { appId: 'cli_test', userUnionId: 'on_test', sessionId: 'session', taskId: 'om_turn', chatId: 'oc_chat' };
const document = { kind: 'document' as const, id: 'doc_token' };
const original = { messageId: 'om_turn', senderOpenId: 'ou_user', senderType: 'user', chatId: 'oc_chat',
  content: '请分析 https://example.feishu.cn/docx/doc_token' };

describe('host authenticated result read context', () => {
  it.each(['docx', 'bitable'])('authorizes only the user-resolved canonical %s object from an exact Wiki reference', async type => {
    const wiki = { ...original, content: '请分析 https://example.feishu.cn/wiki/wiki_alias' };
    const canonical = { kind: 'document' as const, id: `canonical_${type}` };
    const getNode = vi.fn(async () => ({ obj_type: type, obj_token: canonical.id }));
    const canonicalizeObject = vi.fn(async (object: Readonly<typeof document>, request: Readonly<typeof original>) => {
      expect(object.id).toBe('wiki_alias'); expect(request.content).toBe(wiki.content);
      expect(Object.isFrozen(object)).toBe(true); expect(Object.isFrozen(request)).toBe(true);
      const node = await getNode();
      return ['docx', 'bitable'].includes(node.obj_type) ? { kind: 'document' as const, id: node.obj_token } : undefined;
    });
    const checkPermission = vi.fn(async () => true); const audit = vi.fn();
    await withProtectedLarkReadContext({ binding, callerOpenId: 'ou_user', resolveOriginal: async () => wiki,
      canonicalizeObject, checkPermission, isCurrent: () => true, audit, work: async () => {
        expect(isProtectedResultReadAuthorized(canonical)).toBe(true);
        expect(isProtectedResultReadAuthorized({ kind: 'document', id: 'wiki_alias' })).toBe(false);
      } });
    expect(getNode).toHaveBeenCalledTimes(1); expect(checkPermission).toHaveBeenCalledWith(canonical);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ objects: [canonical] }));
    expect(isProtectedResultReadAuthorized(canonical)).toBe(false);
  });

  it('denies Wiki aliases without a host canonicalizer before checking any permission', async () => {
    const checkPermission = vi.fn(async () => true);
    await withProtectedLarkReadContext({ binding, callerOpenId: 'ou_user',
      resolveOriginal: async () => ({ ...original, content: '请分析 https://example.feishu.cn/wiki/wiki_alias' }),
      checkPermission, isCurrent: () => true, audit: vi.fn(),
      work: async () => expect(isProtectedResultReadAuthorized({ kind: 'document', id: 'wiki_alias' })).toBe(false) });
    expect(checkPermission).not.toHaveBeenCalled();
  });

  it.each([
    undefined, { kind: 'resource', id: 'canonical' }, { kind: 'document', id: 'bad/token' },
    { kind: 'document', id: 'canonical', chatId: 'oc_other' }, { kind: 'document', id: 'wiki_alias' },
  ])('denies the whole grant for unresolved or invalid canonical mapping %j', async canonical => {
    const checkPermission = vi.fn(async () => true); const audit = vi.fn();
    await withProtectedLarkReadContext({ binding, callerOpenId: 'ou_user', resolveOriginal: async () => ({ ...original,
      content: '请分析 https://example.feishu.cn/docx/doc_token https://example.feishu.cn/wiki/wiki_alias' }),
      canonicalizeObject: async object => object.id === document.id ? { ...object } : canonical as any,
      checkPermission, isCurrent: () => true, audit, work: async () => {
        expect(isProtectedResultReadAuthorized(document)).toBe(false);
        expect(isProtectedResultReadAuthorized({ kind: 'document', id: 'wiki_alias' })).toBe(false);
      } });
    expect(checkPermission).not.toHaveBeenCalled(); expect(audit).not.toHaveBeenCalled();
  });

  it.each([
    { senderType: 'app' }, { senderOpenId: 'ou_other' },
    { content: 'https://example.feishu.cn/wiki/wiki_alias' },
    { content: '请分析\n> https://example.feishu.cn/wiki/wiki_alias' },
    { content: '请分析\n```\nhttps://example.feishu.cn/wiki/wiki_alias\n```' },
    { content: '请分析 https://feishu.cn.evil.test/wiki/wiki_alias' },
    { content: '请分析 https://example.feishu.cn/wiki/wiki_alias https://example.feishu.cn/base/wiki_alias' },
  ])('never resolves untrusted, bare, quoted or ambiguous Wiki input %j', async change => {
    const canonicalizeObject = vi.fn(async () => document);
    await withProtectedLarkReadContext({ binding, callerOpenId: 'ou_user', resolveOriginal: async () => ({ ...original, ...change }),
      canonicalizeObject, checkPermission: async () => true, isCurrent: () => true, audit: vi.fn(), work: async () => undefined });
    expect(canonicalizeObject).not.toHaveBeenCalled();
  });

  it.each(['docx', 'base'])('does not permit rewriting a direct %s identity through the mapping hook', async type => {
    const checkPermission = vi.fn(async () => true);
    await withProtectedLarkReadContext({ binding, callerOpenId: 'ou_user', resolveOriginal: async () => ({ ...original,
      content: `请分析 https://example.feishu.cn/${type}/doc_token` }),
      canonicalizeObject: async () => ({ kind: 'document', id: 'different_object' }), checkPermission,
      isCurrent: () => true, audit: vi.fn(), work: async () => expect(isProtectedResultReadAuthorized({ kind: 'document', id: 'different_object' })).toBe(false) });
    expect(checkPermission).not.toHaveBeenCalled();
  });

  it.each([
    'https://example.feishu.cn/docx/doc_token https://example.feishu.cn/wiki/wiki_alias',
    'https://example.feishu.cn/base/doc_token https://example.feishu.cn/wiki/wiki_alias',
    'https://example.feishu.cn/wiki/wiki_one https://example.feishu.cn/wiki/wiki_two',
  ])('denies different original references colliding on a canonical token before permission checks: %s', async links => {
    const checkPermission = vi.fn(async () => true);
    await withProtectedLarkReadContext({ binding, callerOpenId: 'ou_user', resolveOriginal: async () => ({ ...original, content: `请分析 ${links}` }),
      canonicalizeObject: async () => document, checkPermission, isCurrent: () => true, audit: vi.fn(),
      work: async () => expect(isProtectedResultReadAuthorized(document)).toBe(false) });
    expect(checkPermission).not.toHaveBeenCalled();
  });

  it('fails closed on resolution errors and authority changes during Wiki resolution', async () => {
    const request = { ...original, content: '请分析 https://example.feishu.cn/wiki/wiki_alias' };
    const checkPermission = vi.fn(async () => true);
    await withProtectedLarkReadContext({ binding, callerOpenId: 'ou_user', resolveOriginal: async () => request,
      canonicalizeObject: async () => { throw new Error('permission denied'); }, checkPermission,
      isCurrent: () => true, audit: vi.fn(), work: async () => expect(isProtectedResultReadAuthorized(document)).toBe(false) });
    let current = true; const work = vi.fn(async () => undefined);
    await expect(withProtectedLarkReadContext({ binding, callerOpenId: 'ou_user', resolveOriginal: async () => request,
      canonicalizeObject: async () => { await Promise.resolve(); current = false; return document; }, checkPermission,
      isCurrent: () => current, audit: vi.fn(), work })).rejects.toThrow('protected_result_stale_read_authority');
    expect(work).not.toHaveBeenCalled(); expect(checkPermission).not.toHaveBeenCalled();
  });

  it('rejects inconsistent canonical targets for repeated references to the same original Wiki node', async () => {
    let calls = 0; const checkPermission = vi.fn(async () => true);
    await withProtectedLarkReadContext({ binding, callerOpenId: 'ou_user', resolveOriginal: async () => ({ ...original,
      content: '请分析 https://example.feishu.cn/wiki/wiki_alias https://example.feishu.cn/wiki/wiki_alias' }),
      canonicalizeObject: async () => ({ kind: 'document', id: `canonical_${++calls}` }), checkPermission,
      isCurrent: () => true, audit: vi.fn(), work: async () => {
        expect(isProtectedResultReadAuthorized({ kind: 'document', id: 'canonical_1' })).toBe(false);
        expect(isProtectedResultReadAuthorized({ kind: 'document', id: 'canonical_2' })).toBe(false);
      } });
    expect(checkPermission).not.toHaveBeenCalled();
  });

  it('permits an explicitly supplied document only within its trusted request', async () => {
    const audit = vi.fn();
    expect(await withProtectedLarkReadContext({ binding, callerOpenId: 'ou_user',
      resolveOriginal: async () => original, checkPermission: async () => true, isCurrent: () => true,
      audit, work: async () => isProtectedResultReadAuthorized(document) })).toBe(true);
    expect(isProtectedResultReadAuthorized(document)).toBe(false);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(audit.mock.calls)).not.toContain('请分析');
  });
  it.each([
    { senderType: 'app' }, { senderOpenId: 'ou_other' }, { messageId: 'om_other' },
    { content: 'https://example.feishu.cn/docx/doc_token' },
    { content: '不要分析 https://example.feishu.cn/docx/doc_token' },
  ])('does not grant from an untrusted or nonconsenting request %j', async change => {
    expect(await withProtectedLarkReadContext({ binding, callerOpenId: 'ou_user',
      resolveOriginal: async () => ({ ...original, ...change }), checkPermission: async () => true,
      isCurrent: () => true, audit: vi.fn(), work: async () => isProtectedResultReadAuthorized(document) })).toBe(false);
  });
  it('refuses absent personal permissions and source spoofing', async () => {
    expect(await withProtectedLarkReadContext({ binding, callerOpenId: 'ou_user', resolveOriginal: async () => original,
      checkPermission: async () => false, isCurrent: () => true, audit: vi.fn(),
      work: async () => isProtectedResultReadAuthorized(document) })).toBe(false);
    expect(protectedLarkRequestReferences({ ...original,
      content: '请分析 https://feishu.cn.evil.test/docx/doc_token' })).toEqual([]);
  });
});
