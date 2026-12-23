import {
  createProtectedResultReadAuthorizationHost,
  runWithProtectedResultReadAuthorization,
  hasExplicitProtectedResultReadIntent,
  isValidProtectedResultObject,
  type ProtectedResultObject,
  type ProtectedResultReadBinding,
} from '../services/protected-result-read-authorization.js';

export interface ProtectedLarkHumanRequest {
  messageId: string;
  senderOpenId: string;
  senderType: string;
  chatId: string;
  content: string;
  parentId?: string;
}

function originalReferenceText(request: ProtectedLarkHumanRequest): string {
  let fenced = false;
  return request.content.split('\n').filter(line => {
    if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; return false; }
    return !fenced && !/^\s*>/.test(line);
  }).join('\n');
}

export function protectedLarkRequestReferences(request: ProtectedLarkHumanRequest): ProtectedResultObject[] {
  const objects: ProtectedResultObject[] = [];
  const directText = originalReferenceText(request);
  for (const match of directText.matchAll(/https:\/\/([A-Za-z0-9.-]+)\/(docx|wiki|base)\/([A-Za-z0-9_-]{1,200})(?=[/?#\s"<>]|$)/g)) {
    if (!/(?:^|\.)(?:feishu\.cn|larksuite\.com)$/.test(match[1])) continue;
    objects.push({ kind: 'document', id: match[3] });
  }
  if (request.parentId && /^om_[A-Za-z0-9_-]{1,200}$/.test(request.parentId)) {
    objects.push({ kind: 'message', id: request.parentId, chatId: request.chatId });
  }
  return objects;
}

export async function withProtectedLarkReadContext<T>(input: {
  binding: ProtectedResultReadBinding;
  callerOpenId: string;
  resolveOriginal: () => Promise<ProtectedLarkHumanRequest | undefined>;
  canonicalizeObject?: (object: Readonly<ProtectedResultObject>, request: Readonly<ProtectedLarkHumanRequest>) => Promise<ProtectedResultObject | undefined>;
  checkPermission: (object: ProtectedResultObject) => Promise<boolean>;
  isCurrent: () => boolean;
  audit: (entry: { userUnionId: string; sessionId: string; taskId: string; objects: ProtectedResultObject[] }) => void;
  work: () => Promise<T>;
}): Promise<T> {
  let objects: ProtectedResultObject[] = [];
  const host = createProtectedResultReadAuthorizationHost({
    isCurrent: input.isCurrent,
    resolveRequest: async () => {
      const resolved = await input.resolveOriginal();
      if (!input.isCurrent() || !resolved || resolved.messageId !== input.binding.taskId
        || resolved.senderType !== 'user' || resolved.senderOpenId !== input.callerOpenId
        || resolved.chatId !== input.binding.chatId || typeof resolved.content !== 'string'
        || resolved.content.length > 64_000 || !hasExplicitProtectedResultReadIntent(resolved.content)) return undefined;
      const request = Object.freeze({ messageId: resolved.messageId, senderOpenId: resolved.senderOpenId,
        senderType: resolved.senderType, chatId: resolved.chatId, content: resolved.content,
        ...(resolved.parentId ? { parentId: resolved.parentId } : {}) });
      const references = protectedLarkRequestReferences(request);
      if (!references.length || references.length > 128) return undefined;
      const directText = originalReferenceText(request);
      objects = [];
      const canonicalSources = new Map<string, string>();
      const sourceTargets = new Map<string, string>();
      for (const reference of references) {
        const kinds = new Set<string>();
        if (reference.kind === 'document') {
          for (const match of directText.matchAll(/https:\/\/([A-Za-z0-9.-]+)\/(docx|wiki|base)\/([A-Za-z0-9_-]{1,200})(?=[/?#\s"<>]|$)/g)) {
            if (match[3] === reference.id && /(?:^|\.)(?:feishu\.cn|larksuite\.com)$/.test(match[1])) kinds.add(match[2]);
          }
          if (kinds.size !== 1 || kinds.has('wiki') && !input.canonicalizeObject) return undefined;
        }
        if (!input.isCurrent()) return undefined;
        const canonical = input.canonicalizeObject
          ? await input.canonicalizeObject(Object.freeze({ ...reference }), request) : reference;
        if (!input.isCurrent() || !canonical || !isValidProtectedResultObject(canonical)
          || canonical.kind !== reference.kind || canonical.chatId !== reference.chatId
          || !kinds.has('wiki') && canonical.id !== reference.id
          || kinds.has('wiki') && canonical.id === reference.id) return undefined;
        const key = JSON.stringify([canonical.kind, canonical.id, canonical.chatId ?? '']);
        const source = JSON.stringify([reference.kind, reference.id, reference.chatId ?? '', [...kinds]]);
        if (canonicalSources.has(key) && canonicalSources.get(key) !== source) return undefined;
        if (sourceTargets.has(source) && sourceTargets.get(source) !== key) return undefined;
        canonicalSources.set(key, source);
        sourceTargets.set(source, key);
        objects.push({ kind: canonical.kind, id: canonical.id,
          ...(canonical.chatId ? { chatId: canonical.chatId } : {}) });
      }
      return { messageId: request.messageId, senderType: 'user', userUnionId: input.binding.userUnionId,
        chatId: request.chatId, originalText: request.content, references: objects };
    },
    checkPermission: async (_binding, object) => input.isCurrent()
      && await input.checkPermission(object) && input.isCurrent(),
  });
  const proof = await host.authorize(input.binding);
  if (!input.isCurrent()) throw new Error('protected_result_stale_read_authority');
  if (proof) input.audit({ userUnionId: input.binding.userUnionId, sessionId: input.binding.sessionId,
    taskId: input.binding.taskId, objects });
  try {
    return await runWithProtectedResultReadAuthorization(input.binding, proof, input.work);
  } finally {
    if (proof) host.revoke(proof);
  }
}
