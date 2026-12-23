import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createProtectedResultReadAuthorizationHost, hasExplicitProtectedResultReadIntent, isProtectedResultReadAuthorized, runWithProtectedResultReadAuthorization,
  type ProtectedResultOriginalReadRequest, type ProtectedResultReadBinding, type ProtectedResultReadProof,
} from '../src/services/protected-result-read-authorization.js';
import { withProtectedLarkReadContext } from '../src/core/protected-lark-read-context.js';

const binding: ProtectedResultReadBinding = { appId: 'cli_reader', userUnionId: 'on_reader',
  sessionId: 'session_one', taskId: 'om_request', chatId: 'oc_request' };
const object = { kind: 'message' as const, id: 'om_result', chatId: 'oc_source' };
function fixture(overrides: Partial<ProtectedResultOriginalReadRequest> = {}) {
  const request: ProtectedResultOriginalReadRequest = { messageId: binding.taskId, senderType: 'user',
    userUnionId: binding.userUnionId, chatId: binding.chatId, originalText: '请分析这条转发', references: [object], ...overrides };
  const resolveRequest = vi.fn(async () => request);
  const checkPermission = vi.fn(async () => true);
  const host = createProtectedResultReadAuthorizationHost({ resolveRequest, checkPermission });
  return { request, resolveRequest, checkPermission, host };
}

afterEach(() => vi.useRealTimers());

describe('host-owned protected-result read grants', () => {
  it('does not turn a scheduled execution into an original-message read grant', async () => {
    const turnId = 'schedule:synthetic_task:00000000-0000-4000-8000-000000000001';
    const f = fixture({ messageId: turnId });
    const scheduled = { ...binding, taskId: turnId };
    const proof = await f.host.authorize(scheduled);
    expect(proof).toBeUndefined();
    expect(f.resolveRequest).not.toHaveBeenCalled();
    await runWithProtectedResultReadAuthorization(scheduled, proof, async () => {
      expect(isProtectedResultReadAuthorized(object)).toBe(false);
    });
  });
  it.each(['帮我看看', '解释一下', '帮我解释一下', '这个数说明什么', '这个数据说明什么'])('recognizes familiar original read intent through the real context helper: %s', async phrase => {
    const content = `${phrase} https://example.feishu.cn/docx/doc_original`;
    expect(hasExplicitProtectedResultReadIntent(content)).toBe(true);
    const f = fixture({ originalText: content });
    expect(await f.host.authorize(binding)).toBeDefined();
    await withProtectedLarkReadContext({ binding, callerOpenId: 'ou_human',
      resolveOriginal: async () => ({ messageId: binding.taskId, senderOpenId: 'ou_human', senderType: 'user',
        chatId: binding.chatId, content }), checkPermission: async () => true, isCurrent: () => true,
      audit: vi.fn(), work: async () => expect(isProtectedResultReadAuthorized({ kind: 'document', id: 'doc_original' })).toBe(true) });
  });

  it.each(['```', '~~~'])('keeps direct human read intent outside a closed %s fence', async fence => {
    const content = `${fence}\n不要分析\n${fence}\n帮我看看 https://example.feishu.cn/docx/doc_original`;
    expect(hasExplicitProtectedResultReadIntent(content)).toBe(true);
    expect(await fixture({ originalText: content }).host.authorize(binding)).toBeDefined();
  });

  it.each(['app', 'bot', 'tool', 'model'] as const)('never lets familiar read expressions authorize %s-origin requests', async senderType => {
    const f = fixture({ senderType, originalText: '帮我看看 https://example.feishu.cn/docx/doc_original' });
    expect(await f.host.authorize(binding)).toBeUndefined();
    expect(f.checkPermission).not.toHaveBeenCalled();
  });

  it.each(['> 帮我看看', '```text\n解释一下\n```', '~~~text\n这个数说明什么\n~~~',
    '```\n帮我看看', '~~~\n解释一下', '不要帮我看看', '别解释一下', '不需要解释一下',
    '这个数据无需说明什么', 'https://example.feishu.cn/docx/doc_original'])('rejects quoted, fenced, negative or bare-link intent through the real helper: %s', async phrase => {
    const content = `${phrase}\nhttps://example.feishu.cn/docx/doc_original`;
    expect(hasExplicitProtectedResultReadIntent(content)).toBe(false);
    expect(await fixture({ originalText: content }).host.authorize(binding)).toBeUndefined();
    const checkPermission = vi.fn(async () => true);
    await withProtectedLarkReadContext({ binding, callerOpenId: 'ou_human',
      resolveOriginal: async () => ({ messageId: binding.taskId, senderOpenId: 'ou_human', senderType: 'user',
        chatId: binding.chatId, content }), checkPermission, isCurrent: () => true,
      audit: vi.fn(), work: async () => expect(isProtectedResultReadAuthorized({ kind: 'document', id: 'doc_original' })).toBe(false) });
    expect(checkPermission).not.toHaveBeenCalled();
  });
  it('rechecks live authority after permission waits and after proof issuance', async () => {
    let current = true;
    const f = fixture();
    const host = createProtectedResultReadAuthorizationHost({ resolveRequest: f.resolveRequest,
      checkPermission: async () => { await Promise.resolve(); current = false; return true; }, isCurrent: () => current });
    expect(await host.authorize(binding)).toBeUndefined();
    current = true;
    const stable = createProtectedResultReadAuthorizationHost({ resolveRequest: f.resolveRequest,
      checkPermission: async () => true, isCurrent: () => current });
    const proof = await stable.authorize(binding);
    runWithProtectedResultReadAuthorization(binding, proof, () => {
      expect(isProtectedResultReadAuthorized(object)).toBe(true);
      current = false;
      expect(isProtectedResultReadAuthorized(object)).toBe(false);
    });
  });
  it('grants only resolved, permission-checked objects and retains no request text in proof', async () => {
    const f = fixture();
    const proof = await f.host.authorize(binding);
    expect(proof).toBeDefined();
    expect(f.resolveRequest).toHaveBeenCalledWith(binding, binding.taskId);
    expect(f.checkPermission).toHaveBeenCalledWith(binding, object);
    expect(JSON.stringify(proof)).toBe('{}');
    expect(isProtectedResultReadAuthorized(object)).toBe(false);
    runWithProtectedResultReadAuthorization(binding, proof, () => {
      expect(isProtectedResultReadAuthorized(object)).toBe(true);
      expect(isProtectedResultReadAuthorized({ ...object, id: 'om_other' })).toBe(false);
      expect(isProtectedResultReadAuthorized({ ...object, chatId: 'oc_other' })).toBe(false);
      expect(isProtectedResultReadAuthorized({ kind: 'document', id: object.id })).toBe(false);
    });
    expect(isProtectedResultReadAuthorized(object)).toBe(false);
  });

  it.each(['app', 'bot', 'tool', 'model'] as const)('rejects %s senders even with explicit requests', async senderType => {
    const f = fixture({ senderType });
    expect(await f.host.authorize(binding)).toBeUndefined();
    expect(f.checkPermission).not.toHaveBeenCalled();
  });

  it.each([
    'https://example.test/docx/read', '链接供参考', '> 请分析这个文档', '不要读取这个链接',
    "don't read this document", 'https://example.test/please/read', '```text\n请分析这段文本\n```',
  ])('does not derive consent from a bare reference, quote or prohibition: %s', async originalText => {
    const f = fixture({ originalText });
    expect(await f.host.authorize(binding)).toBeUndefined();
  });

  it.each(['帮我读一下这个文档', '请读取该消息', '分析这条结果', 'read this document',
    'Please summarize the forwarded message', 'Could you analyse this link?'])('accepts original explicit read intent: %s', async originalText => {
    expect(await fixture({ originalText }).host.authorize(binding)).toBeDefined();
  });

  it('rejects missing references, mismatched original identity and source turn', async () => {
    for (const override of [{ references: [] }, { userUnionId: 'on_other' }, { chatId: 'oc_other' }, { messageId: 'om_other' }]) {
      expect(await fixture(override).host.authorize(binding)).toBeUndefined();
    }
    const f = fixture();
    expect(await f.host.authorize(binding, 'om_other')).toBeUndefined();
    expect(f.resolveRequest).not.toHaveBeenCalled();
  });

  it('fails closed on any permission denial, unavailable permissions or resolver failure', async () => {
    const f = fixture({ references: [object, { kind: 'document', id: 'doc_private' }] });
    f.checkPermission.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await f.host.authorize(binding)).toBeUndefined();
    f.checkPermission.mockRejectedValueOnce(new Error('permission service unavailable'));
    expect(await f.host.authorize(binding)).toBeUndefined();
    f.resolveRequest.mockRejectedValueOnce(new Error('untrusted ingress'));
    expect(await f.host.authorize(binding)).toBeUndefined();
  });

  it('binds proof to user, application, session, task and chat; JSON/model proofs cannot grant', async () => {
    const f = fixture(); const proof = await f.host.authorize(binding);
    for (const override of [{ userUnionId: 'on_other' }, { appId: 'cli_other' }, { sessionId: 'other' },
      { taskId: 'om_other' }, { chatId: 'oc_other' }]) {
      runWithProtectedResultReadAuthorization({ ...binding, ...override }, proof, () => {
        expect(isProtectedResultReadAuthorized(object)).toBe(false);
      });
    }
    for (const fake of [{}, JSON.parse(JSON.stringify(proof))]) {
      runWithProtectedResultReadAuthorization(binding, fake as ProtectedResultReadProof, () => {
        expect(isProtectedResultReadAuthorized(object)).toBe(false);
      });
    }
  });

  it('keeps concurrent async operations isolated, including nested unauthenticated calls', async () => {
    const f = fixture(); const proof = await f.host.authorize(binding);
    await Promise.all([
      runWithProtectedResultReadAuthorization(binding, proof, async () => {
        await Promise.resolve();
        expect(isProtectedResultReadAuthorized(object)).toBe(true);
        runWithProtectedResultReadAuthorization(binding, undefined, () => expect(isProtectedResultReadAuthorized(object)).toBe(false));
        expect(isProtectedResultReadAuthorized(object)).toBe(true);
      }),
      runWithProtectedResultReadAuthorization({ ...binding, taskId: 'om_other' }, proof, async () => {
        await Promise.resolve(); expect(isProtectedResultReadAuthorized(object)).toBe(false);
      }),
    ]);
  });

  it('expires or revokes authority inside an already-running async operation', async () => {
    vi.useFakeTimers();
    const f = fixture(); const proof = await f.host.authorize(binding);
    await runWithProtectedResultReadAuthorization(binding, proof, async () => {
      expect(isProtectedResultReadAuthorized(object)).toBe(true);
      vi.advanceTimersByTime(60 * 60_000);
      await Promise.resolve(); expect(isProtectedResultReadAuthorized(object)).toBe(false);
    });
    const fresh = await f.host.authorize(binding);
    runWithProtectedResultReadAuthorization(binding, fresh, () => {
      expect(isProtectedResultReadAuthorized(object)).toBe(true);
      f.host.revoke(fresh!);
      expect(isProtectedResultReadAuthorized(object)).toBe(false);
    });
  });
});
