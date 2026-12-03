import { createHash } from 'node:crypto';
import { deliverProtectedResult } from './protected-result-delivery.js';
import type { ProtectedResultContext, ProtectedResultStore } from './protected-result-store.js';

export async function deliverProtectedObjectLink(input: {
  object: { kind: 'document' | 'base'; id: string };
  context: ProtectedResultContext;
  isCurrent: () => boolean;
  store: ProtectedResultStore;
  resolveUrl: () => Promise<string | undefined>;
  send: (card: string, type: 'interactive', uuid: string) => Promise<string>;
}): Promise<boolean> {
  const object = { ...input.object };
  const context: ProtectedResultContext = { ...input.context, responseKind: 'auxiliary' };
  const assertAuthority = () => { if (!input.isCurrent()) throw new Error('protected_object_link_revoked'); };
  try {
    assertAuthority();
    if (!['document', 'base'].includes(object.kind) || !/^[A-Za-z0-9_-]{1,200}$/.test(object.id)) return false;
    const deliveryId = 'object-link:' + createHash('sha256').update(JSON.stringify([
      context.appId, context.sessionId, context.ownerUnionId, context.turnId, object.kind, object.id,
    ])).digest('hex');
    const previous = input.store.status(context, deliveryId);
    if (previous.status === 'delivered') return true;
    if (previous.status === 'pending' || previous.status === 'unknown') return false;
    const value = await input.resolveUrl();
    assertAuthority();
    if (typeof value !== 'string' || value.length > 2048 || /[\s\\\x00-\x1f\x7f]/.test(value)) return false;
    const url = new URL(value);
    const expectedPath = `/${object.kind === 'base' ? 'base' : 'docx'}/${object.id}`;
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
      || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)?(?:feishu\.cn|larksuite\.com)$/.test(url.hostname)
      || url.pathname !== expectedPath || value !== url.href) return false;
    await deliverProtectedResult({
      store: input.store, context, deliveryId,
      markdown: `[${object.kind === 'base' ? '查看结果多维表格' : '查看结果文档'}](${url.href})`,
      files: [], assertAuthority,
      upload: async () => { throw new Error('protected_object_link_no_files'); },
      send: (card, type, uuid) => {
        assertAuthority();
        if (type !== 'interactive') throw new Error('protected_object_link_no_files');
        return input.send(card, type, uuid);
      },
      render: markdown => JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: markdown }] } }),
    });
    return input.isCurrent();
  } catch { return false; }
}
