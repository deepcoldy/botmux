import { createHash } from 'node:crypto';
import { parseScheduledTurnId } from '../core/scheduled-turn-id.js';
import { lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { isProtectedResultReadAuthorized, isValidProtectedResultObject, type ProtectedResultObject } from './protected-result-read-authorization.js';
import { legacyProtectedResultReadPolicy } from '../core/plugins/mcp/compat/data-mcp-read-legacy.js';

export interface ProtectedResultReadPolicy {
  resourceOpaque: boolean;
  cardTitleOnly: boolean;
}

export interface ProtectedResultContext {
  appId: string;
  pluginId: string;
  sessionId: string;
  turnId: string;
  ownerUnionId: string;
  chatId: string;
  rootMessageId?: string;
  responseKind?: 'final' | 'auxiliary';
  /** Host-derived at delivery time and persisted with the record. */
  readProtection?: ProtectedResultReadPolicy;
}
export interface ProtectedResultRecord {
  context: ProtectedResultContext;
  deliveryId: string;
  payloadDigest: string;
  status: 'pending' | 'delivered' | 'unknown' | 'aborted';
  messages: Array<{ messageId: string; kind: 'primary' | 'attachment' }>;
  resources: string[];
  objects?: ProtectedResultObject[];
  botCreatedObjects?: string[];
  resourceRegistrationPending?: boolean;
  acknowledgedTurns: string[];
  updatedAt: number;
}
interface ChatIndex {
  version: 1;
  chatId: string;
  deliveries: Record<string, ProtectedResultRecord>;
}
const MESSAGE_ID = /^om_[A-Za-z0-9_-]{1,200}$/;
const isSourceTurnId = (turnId: string) => MESSAGE_ID.test(turnId) || parseScheduledTurnId(turnId) !== null;
const CHAT_ID = /^oc_[A-Za-z0-9_-]{1,200}$/;
const MAX_INDEX_BYTES = 4 * 1024 * 1024;
const MAX_DELIVERIES = 2_000;
export const PROTECTED_RESULT_PLACEHOLDER = '[受保护的查询结果：仅可查询脱敏投递状态]';
// Prefix emitted ONLY by the cardTitleOnly redaction for the explicitly public
// card header. The history cache uses it to recognise a redactor-approved safe
// title projection and preserve it instead of collapsing to the generic mask.
export const PROTECTED_TITLE_PREFIX = '[查数结果卡标题]';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function validateContext(context: ProtectedResultContext): void {
  if (!CHAT_ID.test(context.chatId) || !isSourceTurnId(context.turnId)
    || !/^cli_[A-Za-z0-9_-]{1,100}$/.test(context.appId)
    || !/^[a-z0-9][a-z0-9._-]{0,100}$/.test(context.pluginId)
    || !/^[A-Za-z0-9._-]{1,200}$/.test(context.sessionId)
    || !/^on_[A-Za-z0-9_-]{1,200}$/.test(context.ownerUnionId)
    || context.rootMessageId !== undefined && !MESSAGE_ID.test(context.rootMessageId)
    || context.responseKind !== undefined && !['final', 'auxiliary'].includes(context.responseKind)
    || context.readProtection !== undefined && (!context.readProtection
      || typeof context.readProtection.resourceOpaque !== 'boolean'
      || typeof context.readProtection.cardTitleOnly !== 'boolean'
      || Object.keys(context.readProtection).some(key => !['resourceOpaque', 'cardTitleOnly'].includes(key)))) {
    throw new Error('protected_result_invalid_context');
  }
}
function deliveryKey(context: ProtectedResultContext, deliveryId: string): string {
  validateContext(context);
  if (!/^[A-Za-z0-9._:-]{1,200}$/.test(deliveryId)) throw new Error('protected_result_invalid_delivery_id');
  return digest(JSON.stringify([context.appId, context.pluginId, context.sessionId,
    context.ownerUnionId, context.chatId, context.rootMessageId ?? '', deliveryId]));
}

/** Host-private provenance, shared across applications. Protection does not
 * expire with artifact retention: the provider message may still exist. A
 * pending/unknown write fences reads until reconciled; a timeout never opens it. */
export type ProtectedResultBeginObserver = (context: ProtectedResultContext) => void;
const protectedResultBeginObservers = new Set<ProtectedResultBeginObserver>();

/**
 * Registers a synchronous observer invoked whenever `ProtectedResultStore.begin()`
 * creates or updates a protection record so subsystems like Bot Memory can immediately
 * abort in-flight compilation for the affected bot.
 */
export function registerProtectedResultBeginObserver(
  observer: ProtectedResultBeginObserver,
): () => void {
  protectedResultBeginObservers.add(observer);
  return () => {
    protectedResultBeginObservers.delete(observer);
  };
}

export class ProtectedResultStore {
  private readonly root: string;
  constructor(dataDir: string, private readonly options: {
    now?: () => number;
    persist?: (path: string, content: string) => void;
  } = {}) {
    this.root = join(dataDir, 'protected-results-v1');
  }
  private path(chatId: string): string {
    if (!CHAT_ID.test(chatId)) throw new Error('protected_result_invalid_chat');
    return join(this.root, `${digest(chatId)}.json`);
  }
  private readPath(path: string): ChatIndex | undefined {
    let raw: string;
    try {
      const root = lstatSync(this.root);
      if (!root.isDirectory() || root.isSymbolicLink() || (root.mode & 0o077) !== 0
        || process.getuid && root.uid !== process.getuid()) throw new Error('protected_result_untrusted_store');
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_INDEX_BYTES
        || (stat.mode & 0o077) !== 0 || process.getuid && stat.uid !== process.getuid()) {
        throw new Error('protected_result_untrusted_index');
      }
      raw = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const value = JSON.parse(raw) as ChatIndex;
    if (value.version !== 1 || !CHAT_ID.test(value.chatId) || path !== this.path(value.chatId)
      || !value.deliveries || typeof value.deliveries !== 'object' || Array.isArray(value.deliveries)
      || Object.keys(value.deliveries).length > MAX_DELIVERIES) throw new Error('protected_result_invalid_index');
    for (const [key, record] of Object.entries(value.deliveries)) {
      validateContext(record.context);
      if (record.context.chatId !== value.chatId || deliveryKey(record.context, record.deliveryId) !== key
        || !/^[a-f0-9]{64}$/.test(record.payloadDigest)
        || !['pending', 'delivered', 'unknown', 'aborted'].includes(record.status)
        || !Number.isFinite(record.updatedAt) || !Array.isArray(record.messages) || record.messages.length > 9
        || record.messages.some(message => !MESSAGE_ID.test(message.messageId)
          || !['primary', 'attachment'].includes(message.kind))
        || (record.resourceRegistrationPending !== undefined && typeof record.resourceRegistrationPending !== 'boolean')
        || !Array.isArray(record.resources) || record.resources.length > 128
        || record.objects !== undefined && (!Array.isArray(record.objects) || record.objects.length > 128
          || record.objects.some(object => !isValidProtectedResultObject(object)
            || object.chatId !== undefined && object.chatId !== record.context.chatId))
        || record.botCreatedObjects !== undefined && (!Array.isArray(record.botCreatedObjects)
          || record.botCreatedObjects.length > 128 || new Set(record.botCreatedObjects).size !== record.botCreatedObjects.length
          || record.botCreatedObjects.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,300}$/.test(id)
            || !record.objects?.some(object => object.kind === 'document' && object.id === id))
          || record.status === 'aborted')
        || !Array.isArray(record.acknowledgedTurns) || record.acknowledgedTurns.length > 256
        || record.acknowledgedTurns.some(turn => !isSourceTurnId(turn))
        || record.resources.some(resource => typeof resource !== 'string' || !/^[A-Za-z0-9_-]{1,300}$/.test(resource))) {
        throw new Error('protected_result_invalid_index');
      }
    }
    return value;
  }
  private ensureRoot(): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const root = lstatSync(this.root);
    if (!root.isDirectory() || root.isSymbolicLink() || (root.mode & 0o077) !== 0
      || process.getuid && root.uid !== process.getuid()) throw new Error('protected_result_untrusted_store');
  }
  /** Serialize trace publication with a new protection record for this chat. */
  withTraceProtectionFence<T>(chatId: string, publish: () => T): T {
    this.ensureRoot();
    return withFileLockSync(this.path(chatId), publish, { maxWaitMs: 0 });
  }
  /** Serialize a synchronous multi-chat verification/publish section in sorted chat order. */
  withTraceProtectionFences<T>(chatIds: readonly string[], fn: () => T, maxWaitMs = 2_000): T {
    const sorted = [...new Set(chatIds.filter((id) => typeof id === 'string' && id.length > 0))].sort();
    if (sorted.length === 0) return fn();
    this.ensureRoot();
    const acquire = (idx: number): T => {
      if (idx >= sorted.length) return fn();
      return withFileLockSync(this.path(sorted[idx]!), () => acquire(idx + 1), { maxWaitMs });
    };
    return acquire(0);
  }
  private mutate<T>(chatId: string, work: (index: ChatIndex) => T): T {
    this.ensureRoot();
    const path = this.path(chatId);
    return withFileLockSync(path, () => {
      const index = this.readPath(path) ?? { version: 1, chatId, deliveries: {} };
      const result = work(index);
      const content = JSON.stringify(index);
      if (Buffer.byteLength(content) > MAX_INDEX_BYTES) throw new Error('protected_result_index_full');
      if (this.options.persist) this.options.persist(path, content);
      else atomicWriteFileSync(path, content, { mode: 0o600, durable: true, followTargetSymlink: false });
      return result;
    }, { maxWaitMs: 2_000 });
  }
  begin(context: ProtectedResultContext, deliveryId: string, payloadDigest: string): { created: boolean; record: ProtectedResultRecord } {
    const key = deliveryKey(context, deliveryId);
    if (!/^[a-f0-9]{64}$/.test(payloadDigest)) throw new Error('protected_result_invalid_digest');
    const outcome = this.mutate(context.chatId, index => {
      const previous = index.deliveries[key];
      if (previous) {
        if (previous.payloadDigest !== payloadDigest
          || (previous.context.responseKind ?? 'final') !== (context.responseKind ?? 'final')) {
          throw new Error('protected_result_delivery_conflict');
        }
        if (previous.status !== 'aborted' && !previous.acknowledgedTurns.includes(context.turnId)) {
          if (previous.acknowledgedTurns.length >= 256) throw new Error('protected_result_delivery_full');
          // A fixed submitted receipt is returned for every matching protected
          // execution, including an uncertain retry. Bind that turn to the
          // durable fence before returning, not only after a successful send.
          previous.acknowledgedTurns.push(context.turnId);
        }
        // Only a pre-provider failure can enter aborted. Rearm it under the
        // same lock; pending/unknown attempts are never automatically retried.
        if (previous.status === 'aborted' && !previous.messages.length && !previous.objects?.length && !previous.resourceRegistrationPending) {
          previous.status = 'pending';
          previous.context = { ...context };
          previous.acknowledgedTurns = [context.turnId];
          previous.updatedAt = this.options.now?.() ?? Date.now();
          return { created: true, record: structuredClone(previous) };
        }
        return { created: false, record: structuredClone(previous) };
      }
      if (Object.keys(index.deliveries).length >= MAX_DELIVERIES) throw new Error('protected_result_index_full');
      const record: ProtectedResultRecord = { context: { ...context }, deliveryId, payloadDigest,
        status: 'pending', messages: [], resources: [], acknowledgedTurns: [context.turnId], updatedAt: this.options.now?.() ?? Date.now() };
      index.deliveries[key] = record;
      return { created: true, record: structuredClone(record) };
    });
    for (const observer of protectedResultBeginObservers) {
      try { observer(context); } catch { /* observer must never break protected delivery */ }
    }
    return outcome;
  }
  update(context: ProtectedResultContext, deliveryId: string, change: {
    message?: ProtectedResultRecord['messages'][number]; resource?: string; resourceRegistrationPending?: boolean; status?: ProtectedResultRecord['status'];
  }): void {
    const key = deliveryKey(context, deliveryId);
    this.mutate(context.chatId, index => {
      const record = index.deliveries[key];
      if (!record) throw new Error('protected_result_delivery_missing');
      if (change.status && !['pending', 'delivered', 'unknown', 'aborted'].includes(change.status)) {
        throw new Error('protected_result_invalid_status');
      }
      if (change.message) {
        if (!MESSAGE_ID.test(change.message.messageId) || !['primary', 'attachment'].includes(change.message.kind)) {
          throw new Error('protected_result_invalid_message');
        }
        const previous = record.messages.find(message => message.messageId === change.message!.messageId);
        if (!previous && record.status === 'delivered') throw new Error('protected_result_already_complete');
        if (previous && previous.kind !== change.message.kind) throw new Error('protected_result_message_conflict');
        if (!previous) record.messages.push({ ...change.message });
      }
      if (change.resource && !record.resources.includes(change.resource)) {
        if (record.status === 'delivered') throw new Error('protected_result_already_complete');
        if (!/^[A-Za-z0-9_-]{1,300}$/.test(change.resource)) throw new Error('protected_result_invalid_resource');
        record.resources.push(change.resource);
      }
      if (change.resourceRegistrationPending !== undefined) {
        if (record.status === 'delivered' && change.resourceRegistrationPending !== !!record.resourceRegistrationPending) throw new Error('protected_result_already_complete');
        record.resourceRegistrationPending = change.resourceRegistrationPending;
      }
      if (change.status === 'delivered' && record.resourceRegistrationPending) throw new Error('protected_result_resources_pending');
      if (change.status === 'aborted' && (record.messages.length || record.objects?.length || record.resourceRegistrationPending)) throw new Error('protected_result_abort_after_effect');
      if (record.messages.length > 9 || record.resources.length > 128) throw new Error('protected_result_delivery_full');
      // A late failure cannot downgrade a confirmed completion.
      if (change.status && record.status !== 'delivered') record.status = change.status;
      if (change.status === 'delivered' && !record.messages.some(message => message.kind === 'primary')) {
        throw new Error('protected_result_primary_missing');
      }
      record.updatedAt = this.options.now?.() ?? Date.now();
    });
  }
  private indices(onUnreadable?: (path: string) => void): ChatIndex[] {
    let names: string[];
    try {
      const root = lstatSync(this.root);
      if (!root.isDirectory() || root.isSymbolicLink() || (root.mode & 0o077) !== 0
        || process.getuid && root.uid !== process.getuid()) throw new Error('protected_result_untrusted_store');
      names = readdirSync(this.root);
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    return names.filter(name => /^[a-f0-9]{64}\.json$/.test(name))
      .flatMap(name => {
        const path = join(this.root, name);
        try {
          const value = this.readPath(path);
          if (!value) throw new Error('protected_result_missing_index');
          return [value];
        } catch (error) {
          if (!onUnreadable) throw error;
          onUnreadable(path);
          return [];
        }
      });
  }
  registerObject(context: ProtectedResultContext, deliveryId: string, object: ProtectedResultObject): void {
    if (!isValidProtectedResultObject(object) || object.chatId !== undefined && object.chatId !== context.chatId) {
      throw new Error('protected_result_invalid_object');
    }
    const key = deliveryKey(context, deliveryId);
    this.mutate(context.chatId, index => {
      const record = index.deliveries[key];
      if (!record) throw new Error('protected_result_delivery_missing');
      const objects = record.objects ??= [];
      if (objects.some(previous => previous.kind === object.kind && previous.id === object.id)) return;
      if (record.status === 'delivered' || record.status === 'aborted') throw new Error('protected_result_already_complete');
      if (objects.length >= 128) throw new Error('protected_result_delivery_full');
      objects.push({ kind: object.kind, id: object.id, ...(object.chatId ? { chatId: object.chatId } : {}) });
    });
  }
  abortObjects(context: ProtectedResultContext, deliveryId: string, payloadDigest: string): void {
    const key = deliveryKey(context, deliveryId);
    if (!/^[a-f0-9]{64}$/.test(payloadDigest)) throw new Error('protected_result_invalid_digest');
    this.mutate(context.chatId, index => {
      const record = index.deliveries[key];
      if (!record) throw new Error('protected_result_delivery_missing');
      if (record.payloadDigest !== payloadDigest
        || (record.context.responseKind ?? 'final') !== (context.responseKind ?? 'final')) {
        throw new Error('protected_result_delivery_conflict');
      }
      if (record.status === 'aborted' && !record.messages.length && !record.resources.length
        && !record.resourceRegistrationPending && !record.botCreatedObjects?.length) return;
      // The trusted objects helper may use this only before dispatching the
      // provider request. Once the outcome is uncertain or complete, object
      // registration is provenance that must never be erased to reopen a write.
      if (record.status !== 'pending' || record.messages.length || record.resources.length
        || record.resourceRegistrationPending || record.botCreatedObjects?.length) {
        throw new Error('protected_result_abort_after_effect');
      }
      record.status = 'aborted';
      delete record.objects;
      delete record.botCreatedObjects;
      record.updatedAt = this.options.now?.() ?? Date.now();
    });
  }
  completeObjects(context: ProtectedResultContext, deliveryId: string): void {
    const key = deliveryKey(context, deliveryId);
    this.mutate(context.chatId, index => {
      const record = index.deliveries[key];
      if (!record) throw new Error('protected_result_delivery_missing');
      if (record.resourceRegistrationPending) throw new Error('protected_result_resources_pending');
      if (!record.objects?.length || record.objects.some(object => !isValidProtectedResultObject(object))) {
        throw new Error('protected_result_objects_missing');
      }
      if (record.messages.length || record.resources.length) throw new Error('protected_result_not_object_only');
      if (record.status === 'aborted') throw new Error('protected_result_already_complete');
      if (record.status === 'delivered') return;
      record.status = 'delivered';
      record.updatedAt = this.options.now?.() ?? Date.now();
    });
  }
  registerBotCreatedObject(context: ProtectedResultContext, deliveryId: string, id: string): void {
    const key = deliveryKey(context, deliveryId);
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,300}$/.test(id)) throw new Error('protected_result_invalid_object');
    this.mutate(context.chatId, index => {
      const record = index.deliveries[key];
      if (!record) throw new Error('protected_result_delivery_missing');
      if (!record.objects?.some(object => object.kind === 'document' && object.id === id)) {
        throw new Error('protected_result_bot_creation_unregistered');
      }
      if (record.status === 'delivered' && record.botCreatedObjects?.includes(id)) return;
      if (record.status !== 'pending') throw new Error('protected_result_bot_creation_not_pending');
      const ids = record.botCreatedObjects ??= [];
      if (ids.includes(id)) return;
      if (ids.length >= 128) throw new Error('protected_result_delivery_full');
      ids.push(id);
      record.updatedAt = this.options.now?.() ?? Date.now();
    });
  }
  isBotCreatedObject(context: ProtectedResultContext, object: ProtectedResultObject): boolean {
    validateContext(context);
    if (!isValidProtectedResultObject(object)) throw new Error('protected_result_invalid_object');
    const indices = this.indices();
    if (object.kind !== 'document') return false;
    return indices.some(index => Object.values(index.deliveries).some(record => record.status === 'delivered'
      && record.context.appId === context.appId && record.context.sessionId === context.sessionId
      && record.context.ownerUnionId === context.ownerUnionId && record.botCreatedObjects?.includes(object.id)
      && record.objects?.some(target => target.kind === 'document' && target.id === object.id)));
  }
  isObjectProtected(object: ProtectedResultObject): boolean {
    if (!isValidProtectedResultObject(object)) throw new Error('protected_result_invalid_object');
    return this.indices().some(index => Object.values(index.deliveries).some(record =>
      this.objectMatches(record, object) || this.pendingObjectFence(record, object)));
  }
  checkObjectReadable(object: ProtectedResultObject): void {
    if (!isValidProtectedResultObject(object)) throw new Error('protected_result_invalid_object');
    for (const index of this.indices()) {
      for (const record of Object.values(index.deliveries)) {
        if (this.pendingObjectFence(record, object)) throw new Error('protected_result_object_read_denied');
        if (this.objectMatches(record, object) && (this.readProtection(record).resourceOpaque && object.kind === 'resource'
          || record.status !== 'delivered' || !isProtectedResultReadAuthorized({ ...object,
          chatId: object.kind === 'document' ? undefined : record.context.chatId }))) {
          throw new Error('protected_result_object_read_denied');
        }
      }
    }
  }
  private readProtection(record: ProtectedResultRecord): ProtectedResultReadPolicy {
    return record.context.readProtection
      ?? legacyProtectedResultReadPolicy(record.context.pluginId)
      ?? { resourceOpaque: false, cardTitleOnly: false };
  }
  private pendingFence(record: ProtectedResultRecord, chatId?: string): boolean {
    return ['pending', 'unknown'].includes(record.status) && (!chatId || record.context.chatId === chatId);
  }
  private pendingObjectFence(record: ProtectedResultRecord, object: ProtectedResultObject): boolean {
    if (object.kind === 'document' && object.chatId === undefined
      && record.objects?.length && !record.resourceRegistrationPending) return false;
    return this.pendingFence(record, object.chatId);
  }
  private objectMatches(record: ProtectedResultRecord, object: ProtectedResultObject): boolean {
    if (record.status === 'aborted') return false;
    if (object.kind === 'message' && record.messages.some(message => message.messageId === object.id)) return true;
    const scoped = !object.chatId || record.context.chatId === object.chatId;
    return object.kind === 'resource' && record.resources.includes(object.id)
      && (scoped || record.status !== 'delivered')
      || !!record.objects?.some(target => target.kind === object.kind && target.id === object.id
        && (object.kind !== 'resource' || scoped || record.status !== 'delivered'));
  }
  hasProtection(): boolean { return this.indices().some(index => Object.keys(index.deliveries).length > 0); }

  /**
   * Whether any unresolved (pending/unknown) delivery currently raises the
   * chat-wide temporary fence for the given chat. Used by history reconciliation
   * to refuse clearing a fence mask from a page that may pre-date the fence.
   */
  hasActiveChatFence(chatId?: string): boolean {
    return this.indices().some(index => Object.values(index.deliveries).some(record => this.pendingFence(record, chatId)));
  }
  sessionHasProtection(appId: string, sessionId: string): boolean {
    return this.indices().some(index => Object.values(index.deliveries).some(record =>
      record.context.appId === appId && record.context.sessionId === sessionId && record.status !== 'aborted'));
  }
  ownsFinalForTurn(appId: string, sessionId: string, turnId: string): boolean {
    return this.indices().some(index => Object.values(index.deliveries).some(record =>
      record.context.appId === appId && record.context.sessionId === sessionId
      && record.acknowledgedTurns.includes(turnId) && record.context.responseKind !== 'auxiliary'
      && record.status !== 'aborted'));
  }
  /** One consistent snapshot for callers whose settlement depends on both
   * completed and uncertain state (a writer may commit between separate reads). */
  finalDeliveryStatus(appId: string, sessionId: string, turnId: string, chatId?: string, mayHaveTransferred = false): {
    completed: string[] | undefined;
    completedChatId?: string;
    uncertain: boolean;
  } {
    const matchingRecords = (indices: ChatIndex[]): ProtectedResultRecord[] => indices
      .flatMap(index => Object.values(index.deliveries))
      .filter(record => record.context.appId === appId && record.context.sessionId === sessionId
        && record.acknowledgedTurns.includes(turnId) && record.context.responseKind !== 'auxiliary'
        && record.status !== 'aborted');
    const summarize = (records: ProtectedResultRecord[]): {
      completed: string[] | undefined; completedChatId?: string; uncertain: boolean;
    } => {
      let completed: string[] | undefined;
      let completedChatId: string | undefined;
      let uncertain = false;
      for (const record of records) {
        if (!completed && record.status === 'delivered' && record.messages.some(message => message.kind === 'primary')) {
          completed = [...record.messages].sort((a, b) => Number(b.kind === 'primary') - Number(a.kind === 'primary'))
            .map(message => message.messageId);
          completedChatId = record.context.chatId;
        }
        if (['pending', 'unknown'].includes(record.status)) uncertain = true;
      }
      return { completed, ...(completedChatId ? { completedChatId } : {}), uncertain };
    };
    // A valid historical primary completion is durable evidence and outranks
    // current uncertainty, object-only records, or damage. Without a completion,
    // current damage is always unknown; historical damage is unknown only for a
    // session whose route revision proves it may have crossed chats. This keeps
    // unrelated corruption isolated for ordinary, never-transferred sessions.
    let currentUnreadable = false;
    let historicalUnreadable = false;
    const currentPath = chatId ? this.path(chatId) : undefined;
    const snapshot = chatId === undefined ? this.indices() : this.indices(path => {
      if (path === currentPath) currentUnreadable = true;
      else historicalUnreadable = true;
    });
    const result = summarize(matchingRecords(snapshot));
    if (result.completed?.length) return result;
    return { ...result,
      uncertain: result.uncertain || currentUnreadable || (mayHaveTransferred && historicalUnreadable) };
  }
  completedFinal(appId: string, sessionId: string, turnId: string): string[] | undefined {
    return this.finalDeliveryStatus(appId, sessionId, turnId).completed;
  }
  hasUncertainFinal(appId: string, sessionId: string, turnId: string): boolean {
    return this.finalDeliveryStatus(appId, sessionId, turnId).uncertain;
  }
  isProtected(messageId: string, chatId?: string): boolean {
    return this.isObjectProtected({ kind: 'message', id: messageId, chatId });
  }

  /**
   * Batch membership check for reaction/card authorization. Loads the index
   * directory ONCE instead of rescanning every chat index per message id (a
   * reaction request can carry up to 80 ids). Returns the subset of ids that a
   * non-aborted delivery record (or pending fence) protects. Throws when the
   * store is unreadable so callers can fail closed for the whole batch.
   */
  protectedMessageIds(messageIds: readonly string[], chatId?: string): Set<string> {
    const wanted = new Set(messageIds);
    const protectedIds = new Set<string>();
    if (wanted.size === 0) return protectedIds;
    const indices = this.indices();
    for (const id of wanted) {
      const object: ProtectedResultObject = { kind: 'message', id, chatId };
      const protected_ = indices.some(index => Object.values(index.deliveries).some(record =>
        this.objectMatches(record, object) || this.pendingObjectFence(record, object)));
      if (protected_) protectedIds.add(id);
    }
    return protectedIds;
  }
  assertResourceReadable(messageId: string, resource: string, chatId?: string): void {
    try {
      this.checkObjectReadable({ kind: 'message', id: messageId, chatId });
      this.checkObjectReadable({ kind: 'resource', id: resource, chatId });
    } catch {
      throw new Error('protected_result_resource_read_denied');
    }
  }
  /** No card body, resource key, filename or raw structured content survives. */
  redactMessage(raw: any, fallbackChatId?: string): any {
    const records = this.indices().flatMap(index => Object.values(index.deliveries));
    return this.redactMessageFromRecords(raw, fallbackChatId, records);
  }

  /**
   * Capture one durable ledger snapshot for a synchronous batch of redaction
   * decisions. Callers must not hold the returned closure across an await: its
   * purpose is to keep a whole response on one consistent snapshot without
   * re-reading every ledger file once per message.
   */
  messageRedactorSnapshot(): (raw: any, fallbackChatId?: string) => any {
    const records = this.indices().flatMap(index => Object.values(index.deliveries));
    return (raw: any, fallbackChatId?: string) => this.redactMessageFromRecords(raw, fallbackChatId, records);
  }

  private redactMessageFromRecords(raw: any, fallbackChatId: string | undefined, records: ProtectedResultRecord[]): any {
    const messageId = raw?.message_id;
    const chatId = raw?.chat_id ?? fallbackChatId;
    const body = typeof raw?.body?.content === 'string' ? raw.body.content : '';
    const fenced = records.some(record => this.pendingFence(record, chatId)
      || ['pending', 'unknown'].includes(record.status) && (record.resources.some(resource => body.includes(resource))
        || this.objectMatches(record, { kind: 'message', id: messageId, chatId })));
    const originals = records.filter(record => this.objectMatches(record, { kind: 'message', id: messageId, chatId }));
    const originalDenied = originals.some(record => !isProtectedResultReadAuthorized({ kind: 'message', id: messageId,
      chatId: record.context.chatId }));
    const resourceDenied = !originals.length && records.some(record => record.status !== 'aborted'
      && (!chatId || record.context.chatId === chatId)
      && [...record.resources, ...(record.objects ?? []).filter(object => object.kind === 'resource').map(object => object.id)]
        .some(id => body.includes(id) && !isProtectedResultReadAuthorized({ kind: 'resource', id, chatId: record.context.chatId })));
    // A title-only result remains opaque even after an explicit analysis request.
    // Only the real card header is public to the outer model; never infer a title
    // from body text, tables, image labels or attachment names.
    const titleOnly = !fenced && originals.length > 0
      && originals.every(record => this.readProtection(record).cardTitleOnly && record.status === 'delivered');
    let title: string | undefined;
    if (titleOnly && raw.msg_type === 'interactive') {
      try {
        const header = JSON.parse(body)?.header?.title;
        if (header?.tag === 'plain_text' && typeof header.content === 'string') title = header.content.slice(0, 4096);
      } catch { /* Missing/unreadable header: ask for the analysis scope. */ }
    }
    // Idempotency for the inbound-event -> live-writer double redaction: the
    // first pass already collapsed the interactive card to a title-prefixed text
    // projection. Re-redacting that text (msg_type is now 'text', so the header
    // extraction above no longer runs) must preserve the approved title instead
    // of degrading it to "无可用标题". Only the registered title-only record can
    // reach this branch, so a look-alike prefix in unrelated text is not trusted.
    if (titleOnly && title === undefined && raw.msg_type !== 'interactive') {
      try {
        const priorText: unknown = JSON.parse(body)?.text;
        if (typeof priorText === 'string' && priorText.startsWith(PROTECTED_TITLE_PREFIX)) {
          title = priorText.slice(PROTECTED_TITLE_PREFIX.length).trim().slice(0, 4096) || undefined;
        }
      } catch { /* Not a JSON text projection: fall back to the generic title. */ }
    }
    if (!titleOnly && !fenced && !originalDenied && !resourceDenied) return raw;
    // A mask caused ONLY by an unresolved chat-wide pending/unknown fence (this
    // row is not itself a registered message/resource of the delivery) is
    // transient: once the delivery aborts/resolves, an authoritative page may
    // restore the ordinary body. Message/resource-specific protection stays
    // durable and sticky.
    const fenceOnly = fenced && !titleOnly && originals.length === 0 && !resourceDenied;
    const redacted: any = {
      message_id: messageId, ...(chatId ? { chat_id: chatId } : {}),
      ...(raw.root_id ? { root_id: raw.root_id } : {}),
      ...(raw.parent_id ? { parent_id: raw.parent_id } : {}),
      ...(raw.thread_id ? { thread_id: raw.thread_id } : {}),
      ...(typeof raw.deleted === 'boolean' ? { deleted: raw.deleted } : {}),
      create_time: raw.create_time, sender: raw.sender, msg_type: 'text',
      body: { content: JSON.stringify({ text: titleOnly
        ? `${PROTECTED_TITLE_PREFIX} ${title || '无可用标题，请确认分析对象与时间范围'}` : PROTECTED_RESULT_PLACEHOLDER }) },
    };
    if (fenceOnly) redacted.__protectionFence = true;
    return redacted;
  }
  status(context: ProtectedResultContext, deliveryId: string) {
    const key = deliveryKey(context, deliveryId);
    const index = this.readPath(this.path(context.chatId));
    const record = index?.deliveries[key];
    if (!record) return { status: 'not_found' as const };
    return {
      status: record.status, deliveryId: record.deliveryId, chatId: record.context.chatId,
      ...(record.context.rootMessageId ? { rootMessageId: record.context.rootMessageId } : {}),
      messageIds: record.messages.map(message => message.messageId),
      attachmentCount: record.messages.filter(message => message.kind === 'attachment').length,
    };
  }
  statusForCaller(caller: Pick<ProtectedResultContext, 'appId' | 'sessionId' | 'ownerUnionId' | 'chatId'>,
    pluginId: string, deliveryId: string) {
    const index = this.readPath(this.path(caller.chatId));
    const matches = Object.values(index?.deliveries ?? {}).filter(record =>
      record.context.appId === caller.appId && record.context.sessionId === caller.sessionId
      && record.context.ownerUnionId === caller.ownerUnionId && record.context.pluginId === pluginId
      && record.deliveryId === deliveryId);
    if (matches.length !== 1) return { status: 'not_found' as const };
    return this.status(matches[0].context, deliveryId);
  }
}
