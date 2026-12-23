import { createHash } from 'node:crypto';
import { ProtectedResultStore, type ProtectedResultContext } from './protected-result-store.js';
import type { ProtectedToolCaller } from './protected-tool-confirmation.js';

export interface ProtectedToolObjectsRequest {
  action: 'objects.begin' | 'objects.ack' | 'objects.abort';
  caller: ProtectedToolCaller;
  deadlineMs: number;
  operationId: string;
  revision: { version: number; generationId: string };
  resourceIdentity: 'user' | 'bot';
  command: string;
  method: string;
  url: string;
  body: '';
  intentHash: string;
  object?: { kind: 'document' | 'base'; id: string };
  providerAck?: { code: 0; objectId: string };
}

export async function handleProtectedToolObjects(request: ProtectedToolObjectsRequest, context: {
  caller: ProtectedToolCaller;
  chatId: string;
  rootMessageId?: string;
  origin: string;
  store: ProtectedResultStore;
  isCurrent: () => boolean;
  canEdit: (object: { kind: 'document' | 'base'; id: string }) => Promise<boolean>;
  ensureCreatorReadable?: (object: { kind: 'document' | 'base'; id: string }) => Promise<boolean>;
  deliverLink?: (object: { kind: 'document' | 'base'; id: string }) => Promise<boolean>;
  authorizeOwnerTransfer?: () => Promise<boolean>;
  now?: () => number;
}): Promise<{ ok: true; allowed: boolean; operationId: string; intentHash: string }> {
  request = structuredClone(request);
  const now = context.now ?? Date.now;
  const current = () => context.isCurrent() && request.deadlineMs > now();
  const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
  const reject = (): never => { throw new Error('protected_tool_objects_denied'); };
  if (!request || !['objects.begin', 'objects.ack', 'objects.abort'].includes(request.action)
    || !current() || !Number.isSafeInteger(request.deadlineMs) || request.deadlineMs > now() + 300_000
    || !request.caller || (Object.keys(context.caller) as Array<keyof ProtectedToolCaller>).some(key => request.caller[key] !== context.caller[key])
    || !/^resource-op-[a-f0-9-]{36}$/.test(request.operationId) || !/^[a-f0-9]{64}$/.test(request.intentHash)
    || !request.revision || !Number.isSafeInteger(request.revision.version) || request.revision.version < 1
    || !validId(request.revision.generationId) || !['bot', 'user'].includes(request.resourceIdentity)
    || request.body !== '' || !/^[A-Za-z0-9_+/-]{1,200}$/.test(request.command)
    || !['POST', 'PUT', 'PATCH'].includes(request.method)) reject();
  let url: URL;
  try { url = new URL(request.url); } catch { return reject(); }
  if (url.origin !== context.origin || url.username || url.password || url.search || url.hash) reject();
  const target = /^\/open-apis\/(?:docx\/v1\/documents|docs_ai\/v1\/documents|bitable\/v1\/apps|base\/v3\/bases)(?:\/([A-Za-z0-9_-]{1,200})(?:\/[A-Za-z0-9_/-]+)?)?$/.exec(url.pathname);
  const transfer = /^\/open-apis\/drive\/v1\/permissions\/([A-Za-z0-9_-]{1,200})\/members\/transfer_owner$/.exec(url.pathname);
  if (!target && !transfer || transfer && request.method !== 'POST') reject();
  const kind = transfer ? request.object?.kind : /^\/open-apis\/(?:bitable|base)\//.test(url.pathname) ? 'base' as const : 'document' as const;
  if (!kind || !['document', 'base'].includes(kind)) reject();
  const targetId = transfer?.[1] ?? target?.[1];
  if (targetId ? !request.object || request.object.kind !== kind || request.object.id !== targetId
    : request.method !== 'POST' || request.action === 'objects.begin' && request.object !== undefined
      || request.action === 'objects.abort' && request.object !== undefined
      || request.action === 'objects.ack' && (!request.object || request.object.kind !== kind
        || request.object.id !== request.providerAck?.objectId)) reject();
  if ((request.action === 'objects.begin' || request.action === 'objects.abort')
    && request.providerAck !== undefined) reject();
  const binding: ProtectedResultContext = { appId: context.caller.appId, sessionId: context.caller.sessionId,
    turnId: context.caller.turnId, ownerUnionId: context.caller.unionId, chatId: context.chatId,
    ...(context.rootMessageId ? { rootMessageId: context.rootMessageId } : {}), pluginId: 'private-lark-objects' };
  const deliveryId = createHash('sha256').update(JSON.stringify([request.operationId, request.intentHash])).digest('hex');
  const payloadDigest = createHash('sha256').update(JSON.stringify([context.caller, request.revision, request.resourceIdentity,
    request.command, request.method, request.url, request.intentHash, targetId ?? null])).digest('hex');
  const result = (allowed: boolean) => ({ ok: true as const, allowed, operationId: request.operationId, intentHash: request.intentHash });
  const botCreated = request.resourceIdentity === 'bot' && !!targetId
    && context.store.isBotCreatedObject(binding, { kind: 'document', id: targetId });
  // Trusted-host-only recovery for a helper that can prove it has not
  // dispatched the provider request. Unknown outcomes can never take this arm.
  if (request.action === 'objects.abort') {
    context.store.abortObjects(binding, deliveryId, payloadDigest);
    return result(current());
  }
  if (transfer && (!botCreated || !context.authorizeOwnerTransfer
    || !await context.authorizeOwnerTransfer() || !current())) return result(false);
  if (request.action === 'objects.begin') {
    if (request.object && !botCreated && (!await context.canEdit(request.object) || !current())) return result(false);
    if (!current()) return result(false);
    const reservation = context.store.begin(binding, deliveryId, payloadDigest);
    if (!reservation.created) return result(false);
    if (request.object) context.store.registerObject(binding, deliveryId, { kind: 'document', id: request.object.id });
    return result(current());
  }
  const ack = request.providerAck;
  if (!ack || ack.code !== 0 || !validId(ack.objectId) || targetId && targetId !== ack.objectId
    || context.store.status(binding, deliveryId).status === 'not_found') reject();
  context.store.begin(binding, deliveryId, payloadDigest);
  context.store.registerObject(binding, deliveryId, { kind: 'document', id: ack!.objectId });
  if (!targetId && request.resourceIdentity === 'bot') {
    context.store.registerBotCreatedObject(binding, deliveryId, ack!.objectId);
    if (!context.ensureCreatorReadable || !await context.ensureCreatorReadable({ kind: kind!, id: ack!.objectId })
      || !current()) return result(false);
  } else if (!botCreated && (!await context.canEdit({ kind: kind!, id: ack!.objectId }) || !current())) return result(false);
  if (!current()) return result(false);
  context.store.completeObjects(binding, deliveryId);
  if (!transfer && context.deliverLink && (!await context.deliverLink({ kind: kind!, id: ack!.objectId }) || !current())) return result(false);
  return result(current());
}

export function hasExplicitOwnerTransferRequest(text: string): boolean {
  if (typeof text !== 'string' || text.length > 64_000) return false;
  let fenced = false;
  const direct = text.split('\n').filter(line => {
    if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; return false; }
    return !fenced && !/^\s*>/.test(line);
  }).join('\n');
  const normalized = direct.replace(/[‘’]/g, "'");
  if (/(?:不要|不需要|不用|无需|无须|禁止|别|不必|不允许).{0,16}(?:转|移交)|\b(?:do\s+not|don't|never)\b.{0,24}\btransfer\b/i.test(normalized)) return false;
  return /(?:转|移交|变更).{0,12}(?:owner|所有者|拥有者)|(?:owner|所有者|拥有者).{0,12}(?:转|移交)|\btransfer\b.{0,24}\bowner(?:ship)?\b/i.test(normalized);
}
