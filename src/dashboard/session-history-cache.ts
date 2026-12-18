import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import { atomicWriteFile, isAtomicWriteTempName } from '../utils/atomic-write.js';
import type {
  SessionHistorySessionRecord,
  StructuredHistoryMessage,
} from './session-history-structured.js';

export const DAEMON_HISTORY_MEMORY_MAX_BYTES = 8 * 1024 * 1024;
export const DAEMON_HISTORY_DISK_MAX_BYTES = 16 * 1024 * 1024;
export const DAEMON_HISTORY_DISK_MAX_SESSION_BYTES = 256 * 1024;
export const DAEMON_HISTORY_MAX_MESSAGES = 50;
export const DAEMON_HISTORY_TTL_MS = 24 * 60 * 60 * 1000;
const DAEMON_HISTORY_MAX_SESSIONS = 64;
const DAEMON_HISTORY_MESSAGE_MAX_BYTES = 32 * 1024;
const DAEMON_HISTORY_WRITE_DEBOUNCE_MS = 400;
const CACHE_FILE_RE = /^[a-f0-9]{64}\.json$/;

interface CacheBinding {
  sessionId: string;
  larkAppId: string;
  chatId: string;
  rootMessageId?: string;
  scope: 'chat' | 'thread';
}

interface DaemonHistorySnapshot {
  version: 1;
  savedAt: number;
  binding: CacheBinding;
  ownerOpenId?: string;
  deferredCardCount?: number;
  messages: StructuredHistoryMessage[];
}

interface MemoryEntry {
  json: string;
  bytes: number;
  savedAt: number;
  binding: CacheBinding;
}

interface DiskEntry {
  file: string;
  bytes: number;
  savedAt: number;
}

export interface DaemonHistoryCacheOptions {
  directory: string;
  now?: () => number;
  memoryMaxBytes?: number;
  diskMaxBytes?: number;
  sessionMaxBytes?: number;
  maxMessages?: number;
  ttlMs?: number;
  writeDebounceMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.byteLength <= maxBytes) return value;
  return `${bytes.subarray(0, maxBytes).toString('utf8')}…`;
}

/** JSON-only projection: no transport objects, buffers, or inline base64 data. */
function boundedJson(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    if (/^data:[^;,\s]+;base64,/i.test(value)) return '[inline binary omitted]';
    return truncateUtf8(value, 32 * 1024);
  }
  if (depth >= 16 || !value || typeof value !== 'object' || Buffer.isBuffer(value)) return undefined;
  if (Array.isArray(value)) {
    return value.slice(0, 256).map(item => boundedJson(item, depth + 1)).filter(item => item !== undefined);
  }
  if (!isRecord(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, 256)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) continue;
    if (/^(?:dataBase64|base64|binary|buffer)$/i.test(key)) continue;
    const projected = boundedJson(item, depth + 1);
    if (projected !== undefined) out[key] = projected;
  }
  return out;
}

function messageSummary(message: StructuredHistoryMessage): StructuredHistoryMessage {
  return {
    messageId: message.messageId,
    senderId: message.senderId,
    senderType: message.senderType,
    ...(message.senderName ? { senderName: truncateUtf8(message.senderName, 1024) } : {}),
    msgType: message.msgType,
    content: truncateUtf8(message.content, 8 * 1024),
    ...(message.createTime ? { createTime: message.createTime } : {}),
    ...(message.parentId ? { parentId: message.parentId } : {}),
    ...(message.rootId ? { rootId: message.rootId } : {}),
    ...(message.threadId ? { threadId: message.threadId } : {}),
    ...(message.deleted ? { deleted: true } : {}),
    ...(message.updated ? { updated: true } : {}),
    ...(message.updateTime ? { updateTime: message.updateTime } : {}),
  };
}

function persistableMessage(message: StructuredHistoryMessage): StructuredHistoryMessage | undefined {
  if (!message || typeof message.messageId !== 'string' || !message.messageId) return undefined;
  // Reactions are hydrated independently; merge-forward children can be large
  // and are loaded on demand, so neither belongs in this lightweight snapshot.
  const { reactions: _reactions, children: _children, ...withoutVolatileFields } = message;
  const projected = boundedJson(withoutVolatileFields) as StructuredHistoryMessage;
  try {
    if (Buffer.byteLength(JSON.stringify(projected), 'utf8') <= DAEMON_HISTORY_MESSAGE_MAX_BYTES) return projected;
  } catch {
    return undefined;
  }
  return messageSummary(message);
}

function bindingFor(session: SessionHistorySessionRecord, larkAppId: string): CacheBinding {
  return {
    sessionId: session.sessionId,
    larkAppId,
    chatId: session.chatId,
    ...(session.rootMessageId ? { rootMessageId: session.rootMessageId } : {}),
    scope: session.scope === 'chat' ? 'chat' : 'thread',
  };
}

function bindingMatches(a: CacheBinding, b: CacheBinding): boolean {
  return a.sessionId === b.sessionId && a.larkAppId === b.larkAppId && a.chatId === b.chatId
    && (a.rootMessageId ?? '') === (b.rootMessageId ?? '') && a.scope === b.scope;
}

function validCachedParts(parts: unknown): boolean {
  if (parts === undefined) return true;
  if (!Array.isArray(parts)) return false;
  for (const part of parts) {
    if (!isRecord(part) || typeof part.type !== 'string') return false;
    if (part.type === 'paragraph' && (!Array.isArray(part.children) || !validCachedParts(part.children))) return false;
    if (part.type === 'markdown' && typeof part.text !== 'string') return false;
    if (part.type === 'image' && typeof part.imageKey !== 'string') return false;
    if (['file', 'audio', 'sticker'].includes(part.type) && typeof part.fileKey !== 'string') return false;
    if (part.type === 'video' && (typeof part.fileKey !== 'string'
      || (part.imageKey !== undefined && typeof part.imageKey !== 'string'))) return false;
  }
  return true;
}

function validSnapshot(value: unknown): value is DaemonHistorySnapshot {
  if (!isRecord(value) || value.version !== 1 || !Number.isFinite(value.savedAt)
    || !isRecord(value.binding) || !Array.isArray(value.messages)
    || !value.messages.every(message => isRecord(message)
      && typeof message.messageId === 'string' && message.messageId
      && validCachedParts(message.parts)
      && (message.card === undefined || (isRecord(message.card) && Array.isArray(message.card.elements))))) return false;
  const binding = value.binding;
  return ['sessionId', 'larkAppId', 'chatId'].every(key => typeof binding[key] === 'string' && binding[key])
    && (binding.scope === 'chat' || binding.scope === 'thread');
}

/**
 * Daemon latest-page cache with separate hard ceilings for memory and disk.
 * Reads never resurrect an expired entry. Writes are projected, debounced,
 * serialized, and atomically renamed after enough old files have been removed.
 */
export class DaemonSessionHistoryCache {
  private readonly directory: string;
  private readonly now: () => number;
  private readonly memoryMaxBytes: number;
  private readonly diskMaxBytes: number;
  private readonly sessionMaxBytes: number;
  private readonly maxMessages: number;
  private readonly ttlMs: number;
  private readonly writeDebounceMs: number;
  private readonly memory = new Map<string, MemoryEntry>();
  private readonly writeVersions = new Map<string, { value: number }>();
  private readonly disk = new Map<string, DiskEntry>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private memoryBytes = 0;
  private diskBytes = 0;
  private indexPromise: Promise<void> | undefined;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: DaemonHistoryCacheOptions) {
    this.directory = options.directory;
    this.now = options.now ?? (() => Date.now());
    this.memoryMaxBytes = Math.max(1, Math.floor(options.memoryMaxBytes ?? DAEMON_HISTORY_MEMORY_MAX_BYTES));
    this.diskMaxBytes = Math.max(1, Math.floor(options.diskMaxBytes ?? DAEMON_HISTORY_DISK_MAX_BYTES));
    this.sessionMaxBytes = Math.max(1, Math.min(this.diskMaxBytes, Math.floor(
      options.sessionMaxBytes ?? DAEMON_HISTORY_DISK_MAX_SESSION_BYTES,
    )));
    this.maxMessages = Math.max(1, Math.min(DAEMON_HISTORY_MAX_MESSAGES, Math.floor(
      options.maxMessages ?? DAEMON_HISTORY_MAX_MESSAGES,
    )));
    this.ttlMs = Math.max(1, Math.floor(options.ttlMs ?? DAEMON_HISTORY_TTL_MS));
    this.writeDebounceMs = Math.max(0, Math.floor(options.writeDebounceMs ?? DAEMON_HISTORY_WRITE_DEBOUNCE_MS));
  }

  get memoryEntryCount(): number {
    return this.memory.size;
  }

  get memoryByteSize(): number {
    return this.memoryBytes;
  }

  async read(session: SessionHistorySessionRecord, larkAppId: string): Promise<Record<string, unknown> | undefined> {
    const binding = bindingFor(session, larkAppId);
    const memory = this.readMemory(binding);
    if (memory) {
      this.promoteDisk(session.sessionId);
      return this.toResponse(memory);
    }
    const versionRecord = this.writeVersionFor(session.sessionId);
    const versionAtStart = versionRecord.value;

    try {
      await this.ensureIndex();
      const meta = this.disk.get(session.sessionId);
      if (!meta) return undefined;
      if (this.isExpired(meta.savedAt)) {
        await this.removeDisk(session.sessionId);
        return undefined;
      }
      const json = await fs.readFile(join(this.directory, meta.file), 'utf8');
      const snapshot: unknown = JSON.parse(json);
      if (!validSnapshot(snapshot) || !bindingMatches(snapshot.binding, binding)
        || this.isExpired(snapshot.savedAt)) {
        await this.removeDisk(session.sessionId);
        return undefined;
      }
      this.promoteDisk(session.sessionId);
      const currentVersion = this.writeVersions.get(session.sessionId);
      if (currentVersion !== versionRecord || currentVersion.value !== versionAtStart) {
        // A live store overlapped this disk read. Never put the older disk value
        // back into memory; the original caller may still receive its old read.
        const latest = this.readMemory(binding);
        return this.toResponse(latest ?? snapshot);
      }
      this.remember(snapshot, json);
      return this.toResponse(snapshot);
    } catch {
      // Cache I/O is strictly best-effort. The route falls back to live Feishu.
      return undefined;
    }
  }

  store(session: SessionHistorySessionRecord, larkAppId: string, body: {
    ownerOpenId?: unknown;
    deferredCardCount?: unknown;
    messages?: unknown;
  }): boolean {
    if (!Array.isArray(body.messages)) return false;
    const binding = bindingFor(session, larkAppId);
    let messages = body.messages.slice(-this.maxMessages)
      .map(message => persistableMessage(message as StructuredHistoryMessage))
      .filter((message): message is StructuredHistoryMessage => Boolean(message));
    let snapshot: DaemonHistorySnapshot | undefined;
    let json = '';
    for (;;) {
      snapshot = {
        version: 1,
        savedAt: this.now(),
        binding,
        ...(typeof body.ownerOpenId === 'string' ? { ownerOpenId: body.ownerOpenId } : {}),
        ...(typeof body.deferredCardCount === 'number' && body.deferredCardCount > 0
          ? { deferredCardCount: body.deferredCardCount } : {}),
        messages,
      };
      json = JSON.stringify(snapshot);
      if (Buffer.byteLength(json, 'utf8') <= this.sessionMaxBytes) break;
      if (messages.length === 0) return false;
      messages = messages.length <= 1
        ? []
        : messages.slice(-Math.max(1, Math.floor(messages.length * 0.75)));
    }
    if (!snapshot || Buffer.byteLength(json, 'utf8') > this.sessionMaxBytes) return false;

    this.writeVersionFor(session.sessionId).value += 1;
    this.remember(snapshot, json);
    const previousTimer = this.timers.get(session.sessionId);
    if (previousTimer) {
      clearTimeout(previousTimer);
      this.timers.delete(session.sessionId);
    }
    const timer = setTimeout(() => {
      this.timers.delete(session.sessionId);
      const persist = () => this.persist(snapshot!, json);
      this.writeChain = this.writeChain.then(persist, persist).catch(() => { /* best-effort disk */ });
    }, this.writeDebounceMs);
    (timer as { unref?: () => void }).unref?.();
    this.timers.set(session.sessionId, timer);
    while (this.timers.size > DAEMON_HISTORY_MAX_SESSIONS) {
      const oldest = this.timers.keys().next().value;
      if (oldest === undefined) break;
      clearTimeout(this.timers.get(oldest));
      this.timers.delete(oldest);
    }
    return true;
  }

  private toResponse(snapshot: DaemonHistorySnapshot): Record<string, unknown> {
    return {
      ok: true,
      scope: snapshot.binding.scope,
      ...(snapshot.ownerOpenId ? { ownerOpenId: snapshot.ownerOpenId } : {}),
      messages: snapshot.messages,
      // Upstream cursors are process-bound and are never persisted. SWR replaces
      // this cache-only tail with a live cursor immediately after first paint.
      hasMore: false,
      cacheHit: true,
      ...(snapshot.deferredCardCount ? { deferredCardCount: snapshot.deferredCardCount } : {}),
    };
  }

  private writeVersionFor(sessionId: string): { value: number } {
    const existing = this.writeVersions.get(sessionId);
    if (existing) {
      this.writeVersions.delete(sessionId);
      this.writeVersions.set(sessionId, existing);
      return existing;
    }
    const created = { value: 0 };
    this.writeVersions.set(sessionId, created);
    while (this.writeVersions.size > DAEMON_HISTORY_MAX_SESSIONS) {
      const oldest = this.writeVersions.keys().next().value;
      if (oldest === undefined) break;
      this.writeVersions.delete(oldest);
    }
    return created;
  }

  private readMemory(binding: CacheBinding): DaemonHistorySnapshot | undefined {
    const entry = this.memory.get(binding.sessionId);
    if (!entry) return undefined;
    if (this.isExpired(entry.savedAt) || !bindingMatches(entry.binding, binding)) {
      this.removeMemory(binding.sessionId);
      return undefined;
    }
    try {
      const snapshot: unknown = JSON.parse(entry.json);
      if (!validSnapshot(snapshot) || !bindingMatches(snapshot.binding, binding)
        || this.isExpired(snapshot.savedAt)) {
        this.removeMemory(binding.sessionId);
        return undefined;
      }
      this.memory.delete(binding.sessionId);
      this.memory.set(binding.sessionId, entry);
      return snapshot;
    } catch {
      this.removeMemory(binding.sessionId);
      return undefined;
    }
  }

  private remember(snapshot: DaemonHistorySnapshot, json: string): void {
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > this.memoryMaxBytes) return;
    this.removeMemory(snapshot.binding.sessionId);
    this.memory.set(snapshot.binding.sessionId, {
      json,
      bytes,
      savedAt: snapshot.savedAt,
      binding: snapshot.binding,
    });
    this.memoryBytes += bytes;
    while (this.memory.size > DAEMON_HISTORY_MAX_SESSIONS || this.memoryBytes > this.memoryMaxBytes) {
      const oldest = this.memory.keys().next().value;
      if (oldest === undefined) break;
      this.removeMemory(oldest);
    }
  }

  private removeMemory(sessionId: string): void {
    const entry = this.memory.get(sessionId);
    if (!entry) return;
    this.memory.delete(sessionId);
    this.memoryBytes = Math.max(0, this.memoryBytes - entry.bytes);
  }

  private isExpired(savedAt: number): boolean {
    return this.now() - savedAt > this.ttlMs;
  }

  private fileFor(sessionId: string): string {
    return `${createHash('sha256').update(sessionId).digest('hex')}.json`;
  }

  private async ensureIndex(): Promise<void> {
    if (this.indexPromise) return this.indexPromise;
    const initialize = async (): Promise<void> => {
      let names: string[];
      try {
        names = await fs.readdir(this.directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      for (const name of names) {
        const path = join(this.directory, name);
        if (isAtomicWriteTempName(name)) {
          await fs.unlink(path).catch(() => { /* stale temp cleanup */ });
          continue;
        }
        if (!CACHE_FILE_RE.test(name)) continue;
        try {
          const stat = await fs.lstat(path);
          if (!stat.isFile() || stat.size > this.sessionMaxBytes) {
            await fs.unlink(path);
            continue;
          }
          const raw = await fs.readFile(path, 'utf8');
          const snapshot: unknown = JSON.parse(raw);
          if (!validSnapshot(snapshot) || this.fileFor(snapshot.binding.sessionId) !== name
            || this.isExpired(snapshot.savedAt)) {
            await fs.unlink(path);
            continue;
          }
          const existing = this.disk.get(snapshot.binding.sessionId);
          if (existing) this.diskBytes -= existing.bytes;
          this.disk.set(snapshot.binding.sessionId, {
            file: name,
            bytes: stat.size,
            savedAt: snapshot.savedAt,
          });
          this.diskBytes += stat.size;
        } catch {
          // A torn/unknown cache file is never served. It is safe to remove only
          // this cache-owned, hash-named leaf; live history remains authoritative.
          await fs.unlink(path).catch(() => { /* retry on a later write */ });
        }
      }
      // Restart has no access-time sidecar: begin in last-write order, then
      // memory/disk hits promote entries without rewriting the payload.
      const ordered = [...this.disk.entries()].sort((a, b) => a[1].savedAt - b[1].savedAt);
      this.disk.clear();
      for (const [sessionId, entry] of ordered) this.disk.set(sessionId, entry);
      await this.evictDisk();
    };
    this.indexPromise = initialize();
    try {
      await this.indexPromise;
    } catch (error) {
      this.indexPromise = undefined;
      throw error;
    }
  }

  private async persist(snapshot: DaemonHistorySnapshot, json: string): Promise<void> {
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > this.sessionMaxBytes || bytes > this.diskMaxBytes) return;
    await this.ensureIndex();
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.evictDisk({ sessionId: snapshot.binding.sessionId, bytes });
    await atomicWriteFile(join(this.directory, this.fileFor(snapshot.binding.sessionId)), json, {
      mode: 0o600,
      followTargetSymlink: false,
    });
    const previous = this.disk.get(snapshot.binding.sessionId);
    if (previous) this.diskBytes -= previous.bytes;
    this.disk.delete(snapshot.binding.sessionId);
    this.disk.set(snapshot.binding.sessionId, {
      file: this.fileFor(snapshot.binding.sessionId),
      bytes,
      savedAt: snapshot.savedAt,
    });
    this.diskBytes += bytes;
  }

  private async evictDisk(incoming?: { sessionId: string; bytes: number }): Promise<void> {
    for (const [sessionId, entry] of [...this.disk]) {
      if (this.isExpired(entry.savedAt)) await this.removeDisk(sessionId);
    }
    const projectedBytes = () => {
      const previous = incoming ? this.disk.get(incoming.sessionId)?.bytes ?? 0 : 0;
      return this.diskBytes - previous + (incoming?.bytes ?? 0);
    };
    const projectedCount = () => this.disk.size + (incoming && !this.disk.has(incoming.sessionId) ? 1 : 0);
    while (projectedBytes() > this.diskMaxBytes || projectedCount() > DAEMON_HISTORY_MAX_SESSIONS) {
      const oldest = [...this.disk.entries()]
        .filter(([sessionId]) => sessionId !== incoming?.sessionId)[0];
      if (!oldest) {
        if (incoming) throw new Error('history_cache_capacity_unavailable');
        break;
      }
      await this.removeDisk(oldest[0]);
    }
  }

  private promoteDisk(sessionId: string): void {
    const entry = this.disk.get(sessionId);
    if (!entry) return;
    this.disk.delete(sessionId);
    this.disk.set(sessionId, entry);
  }

  private async removeDisk(sessionId: string): Promise<void> {
    const entry = this.disk.get(sessionId);
    if (!entry) return;
    try {
      await fs.unlink(join(this.directory, entry.file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    this.disk.delete(sessionId);
    this.diskBytes = Math.max(0, this.diskBytes - entry.bytes);
  }
}

let daemonSessionHistoryCacheInstance: DaemonSessionHistoryCache | undefined;

// Lazily constructed on first use: reading `config.session.dataDir` at module
// evaluation would run before test config mocks initialize their dataDir and
// before config is ready in some import graphs (TDZ). Request time is always
// after configuration is loaded.
export function getDaemonSessionHistoryCache(): DaemonSessionHistoryCache {
  if (!daemonSessionHistoryCacheInstance) {
    daemonSessionHistoryCacheInstance = new DaemonSessionHistoryCache({
      directory: join(config.session.dataDir, 'dashboard-history-v1'),
    });
  }
  return daemonSessionHistoryCacheInstance;
}
