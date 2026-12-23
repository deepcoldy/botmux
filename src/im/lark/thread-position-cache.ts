import { withLarkCallTimeout, type LarkRequestOptions } from './lark-get.js';
import { BoundedMap } from '../../utils/bounded-map.js';
import { LARK_CODE_APP_SCOPE_MISSING, LARK_CODE_BOT_NOT_IN_CHAT, structuredLarkCode } from './lark-errors.js';

/** Native thread positions can arrive as JSON numbers or decimal strings. */
export function parseThreadMessagePosition(value: unknown): number | undefined {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return undefined;
  const position = Number(value);
  return Number.isSafeInteger(position) && position >= 0 ? position : undefined;
}

export type ThreadPositionLoader = (appId: string, threadId: string, options: LarkRequestOptions) => Promise<number | undefined>;
export interface ThreadPositionRefresh {
  /** True if all work settled within the render deadline. */
  wait: Promise<boolean>;
  /** True if any lookup wrote a valid position different from its cached value. */
  settled: Promise<boolean>;
}
interface Entry { position?: number; dirty: boolean; fetchedAt: number; revision: number; retryAfter: number }
const TTL_MS = 60_000;
const REQUEST_MS = 1_500;
const RETRY_MS = 45_000;
const UNAVAILABLE_RETRY_MS = 10 * 60_000;

/** Only board-linked topics are tracked; message observation never does I/O. */
export class ThreadPositionCache {
  private readonly apps = new BoundedMap<string, Map<string, Entry>>(256);
  private readonly messages = new BoundedMap<string, BoundedMap<string, { threadId: string; entry: Entry }>>(256);
  private readonly inFlight = new Map<Entry, Promise<boolean>>();
  private readonly pending: Array<() => void> = [];
  private active = 0;

  get(appId: string, threadId: string): number | undefined {
    return this.apps.get(appId)?.get(threadId)?.position;
  }

  markDirty(appId: string, threadId: unknown): void {
    if (typeof threadId !== 'string') return;
    const entry = this.apps.get(appId)?.get(threadId);
    if (entry) { entry.dirty = true; entry.retryAfter = 0; entry.revision++; }
  }

  /** True when a tracked topic has not observed this message in its current entry. */
  observeMessage(appId: string, threadId: unknown, messageId: unknown): boolean {
    if (typeof threadId !== 'string') return false;
    const entry = this.apps.get(appId)?.get(threadId);
    if (!entry) return false;
    if (typeof messageId !== 'string' || !messageId) return true;
    let messages = this.messages.get(appId);
    if (!messages) this.messages.set(appId, messages = new BoundedMap(16_384));
    const observed = messages.get(messageId);
    messages.set(messageId, { threadId, entry });
    return observed?.threadId !== threadId || observed.entry !== entry;
  }

  markMessageRecalled(appId: string, messageId: unknown): void {
    if (typeof messageId !== 'string') return;
    const observed = this.messages.get(appId)?.get(messageId);
    if (observed && this.apps.get(appId)?.get(observed.threadId) === observed.entry) {
      this.markDirty(appId, observed.threadId);
    }
  }

  private track(appId: string, threadId: string): Entry | undefined {
    if (!/^omt_[\w-]+$/.test(threadId)) return undefined;
    let topics = this.apps.get(appId);
    if (!topics) this.apps.set(appId, topics = new BoundedMap(4_096));
    let entry = topics.get(threadId);
    if (!entry) topics.set(threadId, entry = { dirty: true, fetchedAt: 0, revision: 0, retryAfter: 0 });
    return entry;
  }

  refresh(appId: string, threadIds: readonly string[], load: ThreadPositionLoader): ThreadPositionRefresh | undefined {
    const jobs: Promise<boolean>[] = [];
    for (const threadId of new Set(threadIds)) {
      const entry = this.track(appId, threadId);
      if (!entry) continue;
      if (Date.now() < entry.retryAfter) continue;
      const existing = this.inFlight.get(entry);
      if (existing) { jobs.push(existing); continue; }
      if (!entry.dirty && Date.now() - entry.fetchedAt < TTL_MS) continue;
      const job = new Promise<boolean>(resolve => {
        let attempts = 0;
        const attempt = async () => {
          attempts++;
          const revision = entry.revision;
          let changed = false;
          const controller = new AbortController();
          try {
            const position = await withLarkCallTimeout(Promise.resolve().then(() => load(appId, threadId, {
              timeoutMs: REQUEST_MS, signal: controller.signal,
            })), REQUEST_MS, 'latest thread position');
            const valid = parseThreadMessagePosition(position);
            if (valid === undefined) throw new Error('Latest thread position unavailable');
            if (this.apps.get(appId)?.get(threadId) !== entry || entry.revision !== revision) return;
            changed = entry.position !== valid;
            entry.position = valid;
            entry.fetchedAt = Date.now();
            entry.dirty = false;
            entry.retryAfter = 0;
          } catch (error) {
            // A newer observation must still trigger a fresh read after this request.
            if (entry.revision !== revision) return;
            const code = structuredLarkCode(error);
            const unavailable = code === LARK_CODE_BOT_NOT_IN_CHAT || code === 232011 || code === LARK_CODE_APP_SCOPE_MISSING;
            entry.retryAfter = Date.now() + (unavailable ? UNAVAILABLE_RETRY_MS : RETRY_MS);
            // Keep a stale position, or the default top link.
          } finally {
            controller.abort();
            this.active--;
            if (attempts < 3 && this.apps.get(appId)?.get(threadId) === entry && entry.dirty && entry.revision !== revision) {
              this.pending.push(attempt);
            } else {
              this.inFlight.delete(entry);
              resolve(changed);
            }
            this.drain();
          }
        };
        this.pending.push(attempt);
      });
      this.inFlight.set(entry, job);
      jobs.push(job);
    }
    if (!jobs.length) return undefined;
    this.drain();
    // Queued lookups continue under the same cap so later visible topics get a turn.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = Promise.all(jobs).then(changes => changes.some(Boolean));
    const wait = Promise.race([settled.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), REQUEST_MS); })])
      .then(completed => { if (timer) clearTimeout(timer); return completed; });
    return { wait, settled };
  }

  private drain(): void {
    while (this.active < 4 && this.pending.length) {
      this.active++;
      this.pending.shift()!();
    }
  }
}

export const threadPositionCache = new ThreadPositionCache();
