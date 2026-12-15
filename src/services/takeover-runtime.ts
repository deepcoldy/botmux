import { takeoverReceipt, type TakeoverInput, type TakeoverQueuePort } from './takeover-admission.js';
import { TakeoverAttachments, type TakeoverAttachmentInput, type TakeoverResource } from './takeover-attachments.js';
import { TakeoverQueueStore, type TakeoverExpiryNotice, type TakeoverQueueCursor, type TakeoverQueueKey,
  type TakeoverQueueRecord, type TakeoverQueueReceipt, type TakeoverOutboxCursor } from './takeover-queue-store.js';

export type TakeoverNotificationTarget = Pick<TakeoverExpiryNotice,
  'appId' | 'sessionKey' | 'messageId' | 'chatId' | 'senderId' | 'replyInThread'>;
/** The adapter must confirm provider acceptance, not merely command completion.
 * Duplicate, CLI UNKNOWN, timeout and missing provider IDs are not ACKs. */
export type TakeoverSendResult = string | { status: 'accepted'; messageId: string } | { status: 'unknown' };
export type TakeoverSend = (target: TakeoverNotificationTarget, text: string, uuid: string,
  signal: AbortSignal) => Promise<TakeoverSendResult>;
export type TakeoverRuntimeDownload = (input: TakeoverInput | TakeoverQueueRecord, resource: TakeoverResource,
  path: string, signal: AbortSignal) => Promise<void>;

/** Safe operational telemetry: only a random durable duty UUID, timings and
 * categorical outcomes. Never pass external errors, originals or target IDs. */
export interface TakeoverRuntimeEvent {
  duty: 'receipt' | 'expiry' | 'status' | 'attachments' | 'maintenance';
  phase: 'started' | 'completed' | 'timeout' | 'error' | 'deferred';
  dutyId?: string;
  receivedAtMs?: number;
  sendStartedAtMs?: number;
  sendCompletedAtMs?: number;
  startDelayMs?: number;
  completionDelayMs?: number;
  outcome?: 'accepted' | 'unknown' | 'error' | 'ack-failed' | 'overloaded';
}

export interface TakeoverRuntimeOptions {
  store: TakeoverQueueStore;
  attachments: TakeoverAttachments;
  send: TakeoverSend;
  download: TakeoverRuntimeDownload;
  now?: () => number;
  observe?: (event: TakeoverRuntimeEvent) => void;
  /** Receives categorical errors only, never raw provider errors or identities. */
  onError?: (error: Error) => void;
  /** Work per outbox/page per tick, 1..256. Defaults to 32. */
  batchSize?: number;
  /** Concurrent retry/expiry/status attempts. First admission attempts have a
   * separate bounded transport budget and do not delay debt reconciliation. */
  maxInFlightSends?: number;
  maxInFlightAttachments?: number;
  /** These bound waiting, not acceptance: late results cannot settle a duty. */
  sendTimeoutMs?: number;
  attachmentTimeoutMs?: number;
}

// The provider applies its existing Lark rate gate after adapter invocation.
// Bound local first-attempt memory separately while reserving capacity for the
// older notification debts. At overload the outbox remains the owner.
const MAX_ADMISSION_SENDS = 1024;

interface ScanState {
  receiptCursor?: TakeoverOutboxCursor;
  expiryCursor?: TakeoverOutboxCursor;
  expiryFirst: boolean;
  attachmentCursor?: TakeoverQueueCursor;
  maintenance?: Promise<void>;
}

interface InFlight {
  done: Promise<void>;
  releaseWaiter(): void;
  abort: AbortController;
  timeout?: ReturnType<typeof setTimeout>;
}
function flight(): InFlight {
  let releaseWaiter!: () => void;
  const done = new Promise<void>(resolve => { releaseWaiter = resolve; });
  return { done, releaseWaiter, abort: new AbortController() };
}
function bounded(value: number | undefined, fallback: number, max: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1 || result > max) throw Error('invalid_takeover_runtime_limit');
  return result;
}
function key(value: TakeoverQueueKey): string {
  return JSON.stringify([value.appId, value.sessionKey, value.messageId]);
}
function resource(value: Record<string, unknown>): TakeoverResource {
  if (!['image', 'file', 'video'].includes(value.type as string)
    || typeof value.key !== 'string' || !value.key || typeof value.name !== 'string'
    || (value.messageId !== undefined && typeof value.messageId !== 'string')
    || (value.fallbackMessageIds !== undefined && (!Array.isArray(value.fallbackMessageIds)
      || !value.fallbackMessageIds.every(id => typeof id === 'string')))) throw Error('invalid_takeover_resource');
  return { type: value.type as TakeoverResource['type'], key: value.key, name: value.name,
    ...(value.messageId === undefined ? {} : { messageId: value.messageId as string }),
    ...(value.fallbackMessageIds === undefined ? {} : { fallbackMessageIds: [...value.fallbackMessageIds as string[]] }) };
}

/**
 * Notification/retention owner only; there is no dispatch, model or replay port.
 * Construct once per receiving app and durable store in the daemon. Construction
 * is inert; the parent schedules maintain(appId), including while admission is
 * off. The parent must gate NEW intake on config and authorize the exact session
 * before using the admission hooks; this service grants neither permission.
 *
 * Timeouts release callers but NOT concurrency slots: an uncooperative external
 * port cannot cause overlapping retries. The durable duty survives and resumes
 * with the same UUID once the call settles (or after process restart). close()
 * fences late ACKs and aborts work; the supplied store remains caller-owned.
 */
export class TakeoverRuntime {
  private readonly now: () => number;
  private readonly batchSize: number;
  private readonly maxSends: number;
  private readonly maxAttachments: number;
  private readonly sendTimeout: number;
  private readonly attachmentTimeout: number;
  private readonly sends = new Map<string, InFlight>();
  private inFlightAdmissionSends = 0;
  private readonly downloads = new Map<string, InFlight>();
  private readonly scans = new Map<string, ScanState>();
  private closed = false;
  private readonly port: TakeoverQueuePort;

  constructor(private readonly options: TakeoverRuntimeOptions) {
    this.now = options.now ?? Date.now;
    this.batchSize = bounded(options.batchSize, 32, 256);
    this.maxSends = bounded(options.maxInFlightSends, 64, 1024);
    this.maxAttachments = bounded(options.maxInFlightAttachments, 4, 256);
    this.sendTimeout = bounded(options.sendTimeoutMs, 30_000, 300_000);
    this.attachmentTimeout = bounded(options.attachmentTimeoutMs, 30_000, 300_000);
    this.port = {
      enqueue: input => {
        this.assertOpen();
        return options.store.enqueue({ appId: input.appId, sessionKey: input.sessionKey, messageId: input.messageId,
          chatId: input.chatId, senderId: input.senderId, replyInThread: input.replyInThread,
          receivedAtMs: input.receivedAtMs, rawEventJson: JSON.stringify(input.original),
          attachments: input.resources.map(value => ({ ...resource({ ...value }) })),
        });
      },
      snapshot: (appId, sessionKey) => {
        this.assertOpen();
        return options.store.snapshot(appId, sessionKey);
      },
    };
  }

  private assertOpen(): void {
    if (this.closed) throw Error('takeover_runtime_closed');
  }
  private observe(event: TakeoverRuntimeEvent): void {
    // An optional logger must not interrupt the durable notification path.
    try { this.options.observe?.(event); } catch { /* No raw logger errors. */ }
    if (event.phase === 'error' || event.phase === 'timeout' || event.outcome === 'ack-failed' || event.outcome === 'error') {
      try { this.options.onError?.(new Error(`takeover_${event.duty}_${event.outcome ?? 'error'}`)); } catch { /* Logging is best effort. */ }
    }
  }

  readonly queue = (): TakeoverQueuePort => this.port;

  /** Exact stored target/UUID, never the redelivery's target or a reconstructed
   * notice. This is also usable for already-held duplicates while config is off. */
  readonly receipt = (input: TakeoverQueueKey): Promise<void> => {
    this.assertOpen();
    const receipt = this.options.store.pendingReceipt(input);
    return receipt ? this.sendNotice('receipt', receipt) : Promise.resolve();
  };

  /** Return after durable admission and the synchronous adapter kick, not the
   * network result. The dispatcher may be holding a per-anchor serializer. */
  readonly startAdmissionReceipt = (input: TakeoverQueueKey, firstAttempt: boolean): Promise<void> => {
    try {
      this.assertOpen();
      const receipt = this.options.store.pendingReceipt(input);
      if (receipt) void this.sendNotice('receipt', receipt, undefined, firstAttempt);
    } catch {
      // The accepted row is already committed. Leave its durable duty for
      // maintenance instead of reporting a pre-admission failure to the caller.
      this.observe({ duty: 'receipt', phase: 'error', outcome: 'error' });
    }
    return Promise.resolve();
  };

  /** The admission callback is intentionally void/nonblocking. Reload the first
   * committed references: a changed duplicate cannot replace retained bytes. */
  readonly retain = (input: TakeoverInput, _expiresAtMs: number): void => {
    this.assertOpen();
    try {
      const record = this.options.store.pending(input.appId, input.sessionKey).find(row => row.messageId === input.messageId);
      if (record) this.retainRecord(record);
    } catch { this.observe({ duty: 'attachments', phase: 'error', outcome: 'error' }); }
  };

  /** Ephemeral /status response, already authorized by the parent. It cannot
   * settle a durable admission/expiry duty even if given the same source key. */
  readonly acknowledge = (input: TakeoverInput, text: string, uuid: string): Promise<void> => {
    this.assertOpen();
    return this.sendNotice('status', { ...input, noticeId: uuid }, text);
  };

  private hasDebtSendSlot(): boolean {
    return this.sends.size - this.inFlightAdmissionSends < this.maxSends;
  }

  private sendNotice(kind: 'receipt' | 'expiry' | 'status',
    notice: TakeoverQueueReceipt | TakeoverExpiryNotice, suppliedText?: string, firstAttempt = false): Promise<void> {
    if (this.closed) return Promise.resolve();
    const identity = JSON.stringify([kind, key(notice)]);
    const existing = this.sends.get(identity);
    if (existing) return existing.done;
    const dutyId = 'receiptId' in notice ? notice.receiptId : notice.noticeId;
    const receivedAtMs = 'receivedAtMs' in notice && typeof notice.receivedAtMs === 'number' ? notice.receivedAtMs : undefined;
    if (firstAttempt ? this.inFlightAdmissionSends >= MAX_ADMISSION_SENDS : !this.hasDebtSendSlot()) {
      if (firstAttempt) this.observe({ duty: kind, phase: 'deferred', dutyId, receivedAtMs, outcome: 'overloaded' });
      return Promise.resolve();
    }
    const immutableKey = { appId: notice.appId, sessionKey: notice.sessionKey, messageId: notice.messageId };
    const target = Object.freeze({ ...immutableKey, chatId: notice.chatId, senderId: notice.senderId, replyInThread: notice.replyInThread });
    const now = this.now();
    // The durable receipt kind/UUID remains the original admission duty. Its
    // presentation must not promise retention after the original deadline.
    const receiptKind = 'kind' in notice
      ? notice.kind === 'queued' && notice.expiresAtMs <= now ? 'expired' : notice.kind
      : 'expired';
    const text = suppliedText ?? takeoverReceipt(receiptKind, now);
    const active = flight();
    this.sends.set(identity, active); // Before invoking any external/reentrant port.
    if (firstAttempt) this.inFlightAdmissionSends += 1;
    const sendStartedAtMs = this.now();
    const timing = { duty: kind, dutyId, receivedAtMs, sendStartedAtMs,
      ...(receivedAtMs === undefined ? {} : { startDelayMs: sendStartedAtMs - receivedAtMs }) };
    const timeout = setTimeout(() => {
      active.abort.abort();
      this.observe({ ...timing, phase: 'timeout', outcome: 'unknown' });
      active.releaseWaiter();
    }, this.sendTimeout);
    active.timeout = timeout;
    timeout.unref?.();
    this.observe({ ...timing, phase: 'started' });
    void (async () => {
      let outcome: TakeoverRuntimeEvent['outcome'] = 'unknown';
      let sendCompletedAtMs: number;
      try {
        // No await before the external invocation. This is the start stamp, not
        // the completion/acceptance stamp; a healthy API may take longer than 5s.
        const result = await this.options.send(target, text, dutyId, active.abort.signal);
        sendCompletedAtMs = this.now();
        const messageId = typeof result === 'string' ? result : result?.status === 'accepted' ? result.messageId : undefined;
        if (!this.closed && !active.abort.signal.aborted && typeof messageId === 'string'
          && messageId.trim().length > 0 && messageId.trim().toUpperCase() !== 'UNKNOWN') {
          try {
            if (kind === 'receipt') this.options.store.markReceiptSent(immutableKey, messageId);
            else if (kind === 'expiry') this.options.store.markExpiryNotified(immutableKey);
            outcome = 'accepted';
          } catch { outcome = 'ack-failed'; }
        }
      } catch {
        sendCompletedAtMs = this.now();
        outcome = active.abort.signal.aborted ? 'unknown' : 'error';
      }
      this.observe({ ...timing, phase: 'completed', sendCompletedAtMs, outcome,
        ...(receivedAtMs === undefined ? {} : { completionDelayMs: sendCompletedAtMs - receivedAtMs }) });
    })().finally(() => {
      clearTimeout(timeout);
      this.sends.delete(identity);
      if (firstAttempt) this.inFlightAdmissionSends -= 1;
      active.releaseWaiter();
    });
    return active.done;
  }

  private retainRecord(record: TakeoverQueueRecord): Promise<void> | undefined {
    const identity = key(record);
    const existing = this.downloads.get(identity);
    if (existing) return existing.done;
    if (this.closed || this.downloads.size >= this.maxAttachments || record.expiresAtMs <= this.now()) return undefined;
    let input: TakeoverAttachmentInput & TakeoverNotificationTarget;
    try {
      input = { appId: record.appId, sessionKey: record.sessionKey, messageId: record.messageId,
        chatId: record.chatId, senderId: record.senderId, replyInThread: record.replyInThread,
        expiresAtMs: record.expiresAtMs, resources: record.attachments.map(resource) };
      if (!input.resources.length || this.options.attachments.complete(input)) return undefined;
    } catch {
      this.observe({ duty: 'attachments', phase: 'error', outcome: 'error' });
      return undefined;
    }
    const active = flight();
    this.downloads.set(identity, active);
    const timeout = setTimeout(() => {
      active.abort.abort();
      this.observe({ duty: 'attachments', phase: 'timeout', outcome: 'unknown' });
      active.releaseWaiter();
    }, this.attachmentTimeout);
    active.timeout = timeout;
    timeout.unref?.();
    void this.options.attachments.retain(input, async (item, path, signal) => {
      const combined = AbortSignal.any([signal, active.abort.signal]);
      combined.throwIfAborted();
      await this.options.download(record, item, path, combined);
      // Prevent the cache from publishing a port's late success after timeout.
      combined.throwIfAborted();
    }).catch(() => {
      this.observe({ duty: 'attachments', phase: 'error', outcome: active.abort.signal.aborted ? 'unknown' : 'error' });
    }).finally(() => {
      clearTimeout(timeout);
      this.downloads.delete(identity);
      active.releaseWaiter();
    });
    return active.done;
  }

  /** One bounded, coalesced pass. All outbox sends start before attachment I/O.
   * Calls while a pass is waiting join that pass instead of launching another. */
  readonly maintain = (appId: string): Promise<void> => {
    if (this.closed) return Promise.resolve();
    if (!appId) return Promise.reject(Error('invalid_takeover_runtime_app'));
    let scan = this.scans.get(appId);
    if (!scan) { scan = { expiryFirst: false }; this.scans.set(appId, scan); }
    if (scan.maintenance) return scan.maintenance;
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    scan.maintenance = done;
    const pending: Promise<void>[] = [];
    const run = (work: () => void) => {
      try { work(); } catch { this.observe({ duty: 'maintenance', phase: 'error', outcome: 'error' }); }
    };
    run(() => { this.options.store.expire(); });
    const sendPage = (kind: 'receipt' | 'expiry') => run(() => {
      // Never skip keys that could not get a concurrency slot. The next pass
      // resumes at the last attempted key, not at the last fetched row.
      if (!this.hasDebtSendSlot()) return;
      const cursorKey = kind === 'receipt' ? 'receiptCursor' : 'expiryCursor';
      const rows = kind === 'receipt'
        ? this.options.store.pendingReceipts(appId, this.batchSize, scan[cursorKey])
        : this.options.store.pendingExpiryNotices(appId, this.batchSize, scan[cursorKey]);
      for (const row of rows) {
        if (!this.hasDebtSendSlot()) return;
        pending.push(this.sendNotice(kind, row));
        scan[cursorKey] = { sessionKey: row.sessionKey, messageId: row.messageId };
      }
      if (rows.length < this.batchSize) scan[cursorKey] = undefined;
    });
    // Both independent outboxes must progress even with a single available slot.
    const first = scan.expiryFirst ? 'expiry' : 'receipt';
    scan.expiryFirst = !scan.expiryFirst;
    sendPage(first);
    sendPage(first === 'receipt' ? 'expiry' : 'receipt');
    run(() => { this.options.attachments.expire(); });
    run(() => {
      const rows = this.options.store.appPending(appId, this.batchSize, scan.attachmentCursor);
      for (const row of rows) {
        // Joining already-started work costs no slot and preserves the pass's
        // existing bounded-wait contract (including work started by retain).
        if (this.downloads.size >= this.maxAttachments && !this.downloads.has(key(row))) return;
        const work = this.retainRecord(row);
        if (work) pending.push(work);
        scan.attachmentCursor = { sessionKey: row.sessionKey, sequence: row.sequence };
      }
      if (rows.length < this.batchSize) scan.attachmentCursor = undefined;
    });
    void Promise.allSettled(pending).then(() => {
      scan.maintenance = undefined;
      finish();
    });
    return done;
  };

  close(): void {
    this.closed = true;
    for (const active of [...this.sends.values(), ...this.downloads.values()]) {
      clearTimeout(active.timeout);
      active.abort.abort();
      active.releaseWaiter();
    }
  }
}