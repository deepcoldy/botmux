import { AsyncLocalStorage } from 'node:async_hooks';

export interface ProtectedResultReadBinding {
  appId: string;
  userUnionId: string;
  sessionId: string;
  taskId: string;
  chatId: string;
}

export interface ProtectedResultObject {
  kind: 'message' | 'resource' | 'document';
  id: string;
  chatId?: string;
}

export interface ProtectedResultOriginalReadRequest {
  messageId: string;
  senderType: 'user' | 'app' | 'bot' | 'tool' | 'model';
  userUnionId: string;
  chatId: string;
  originalText: string;
  references: readonly ProtectedResultObject[];
}

declare const proofBrand: unique symbol;
export type ProtectedResultReadProof = { readonly [proofBrand]: true };

interface Grant {
  binding: ProtectedResultReadBinding;
  objects: readonly ProtectedResultObject[];
  expiresAt: number;
  now: () => number;
  revoked: boolean;
  isCurrent: () => boolean;
}

const grants = new WeakMap<ProtectedResultReadProof, Grant>();
const authorization = new AsyncLocalStorage<{ binding: ProtectedResultReadBinding; proof?: ProtectedResultReadProof }>();

function sameBinding(left: ProtectedResultReadBinding, right: ProtectedResultReadBinding): boolean {
  return left.appId === right.appId && left.userUnionId === right.userUnionId
    && left.sessionId === right.sessionId && left.taskId === right.taskId && left.chatId === right.chatId;
}

function validBinding(binding: ProtectedResultReadBinding): boolean {
  return /^cli_[A-Za-z0-9_-]{1,100}$/.test(binding.appId)
    && /^on_[A-Za-z0-9_-]{1,200}$/.test(binding.userUnionId)
    && /^[A-Za-z0-9._-]{1,200}$/.test(binding.sessionId)
    && /^om_[A-Za-z0-9_-]{1,200}$/.test(binding.taskId)
    && /^oc_[A-Za-z0-9_-]{1,200}$/.test(binding.chatId);
}

export function isValidProtectedResultObject(object: ProtectedResultObject): boolean {
  return !!object && ['message', 'resource', 'document'].includes(object.kind)
    && typeof object.id === 'string' && /^[A-Za-z0-9_-]{1,300}$/.test(object.id)
    && (object.kind !== 'message' || /^om_[A-Za-z0-9_-]{1,200}$/.test(object.id))
    && (object.chatId === undefined || /^oc_[A-Za-z0-9_-]{1,200}$/.test(object.chatId));
}

export function hasExplicitProtectedResultReadIntent(text: string): boolean {
  let fenced = false;
  const original = text.split('\n').filter(line => {
    if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; return false; }
    return !fenced && !/^\s*>/.test(line);
  }).join('\n').replace(/https?:\/\/\S+/gi, '');
  if (/(?:不要|别|无需|禁止|不允许|不需要).{0,12}(?:读|看|分析|总结|解读|解释|说明)|\b(?:do\s+not|don['’]t|never)\s+(?:read|analy[sz]e|summari[sz]e|review|inspect)\b/i.test(original)) return false;
  return /(?:请|帮我|麻烦|帮忙|给我|能否|可以).{0,16}(?:读取|阅读|读一下|读下|读|查看|看一下|看下|看看|分析|总结|解读|解释一下)|^\s*(?:读取|阅读|读一下|读下|查看|看一下|看下|分析|总结|解读|解释一下)|这个(?:数|数据)说明什么|(?:^|\b(?:please|can\s+you|could\s+you)\s+)(?:read|analy[sz]e|summari[sz]e|review|inspect)\b/i.test(original);
}

/** Construct only in the host. Both callbacks must use authenticated ingress and
 * user permissions, never tool arguments, quoted bodies or model-generated text.
 * The proof is process-local, non-serializable authority; only object IDs remain. */
export function createProtectedResultReadAuthorizationHost(options: {
  resolveRequest: (binding: Readonly<ProtectedResultReadBinding>, messageId: string) => Promise<ProtectedResultOriginalReadRequest | undefined>;
  checkPermission: (binding: Readonly<ProtectedResultReadBinding>, object: Readonly<ProtectedResultObject>) => Promise<boolean>;
  now?: () => number;
  ttlMs?: number;
  isCurrent?: () => boolean;
}) {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? 15 * 60_000;
  const isCurrent = options.isCurrent ?? (() => true);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > 60 * 60_000) throw new Error('protected_result_invalid_grant_ttl');
  return {
    async authorize(binding: ProtectedResultReadBinding, originalMessageId = binding.taskId): Promise<ProtectedResultReadProof | undefined> {
      if (!validBinding(binding) || originalMessageId !== binding.taskId) return undefined;
      const snapshot = Object.freeze({ appId: binding.appId, userUnionId: binding.userUnionId,
        sessionId: binding.sessionId, taskId: binding.taskId, chatId: binding.chatId });
      try {
        if (!isCurrent()) return undefined;
        const request = await options.resolveRequest(snapshot, originalMessageId);
        if (!isCurrent() || !request || request.messageId !== originalMessageId || request.senderType !== 'user'
          || request.userUnionId !== snapshot.userUnionId || request.chatId !== snapshot.chatId
          || typeof request.originalText !== 'string' || request.originalText.length > 64_000
          || !hasExplicitProtectedResultReadIntent(request.originalText) || !Array.isArray(request.references)
          || request.references.length === 0 || request.references.length > 128) return undefined;
        const objects = request.references.map(object => Object.freeze({ kind: object.kind, id: object.id,
          ...(object.chatId === undefined ? {} : { chatId: object.chatId }) }));
        if (objects.some(object => !isValidProtectedResultObject(object))) return undefined;
        for (const object of objects) {
          if (!isCurrent() || await options.checkPermission(snapshot, object) !== true || !isCurrent()) return undefined;
        }
        const proof = Object.freeze({}) as ProtectedResultReadProof;
        grants.set(proof, { binding: snapshot, objects, expiresAt: now() + ttlMs, now, revoked: false, isCurrent });
        return proof;
      } catch { return undefined; }
    },
    revoke(proof: ProtectedResultReadProof): void {
      const grant = grants.get(proof);
      if (grant) grant.revoked = true;
    },
  };
}

export function runWithProtectedResultReadAuthorization<T>(binding: ProtectedResultReadBinding,
  proof: ProtectedResultReadProof | undefined, work: () => T): T {
  return authorization.run({ binding: Object.freeze({ ...binding }), proof }, work);
}

export function isProtectedResultReadAuthorized(object: ProtectedResultObject): boolean {
  const context = authorization.getStore();
  const grant = context?.proof && grants.get(context.proof);
  if (!context || !grant || grant.revoked || !validBinding(context.binding)
    || !sameBinding(context.binding, grant.binding) || grant.now() >= grant.expiresAt) return false;
  try { if (!grant.isCurrent()) return false; } catch { return false; }
  return grant.objects.some(target => target.kind === object.kind && target.id === object.id
    && target.chatId === object.chatId);
}
