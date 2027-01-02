/** Scheduling state for finding topics opened on old top-level messages.
 *
 * Lark never lists a topic reply in the chat container; only the topic's root
 * comes back, carrying a thread id. The incremental chat read starts at the chat
 * watermark, so a topic opened on any older root stays invisible to it. A
 * lookback lists the newest roots without a start time and then probes their
 * topics. This class decides when that is worth a request and which position
 * each topic may safely be read from. It performs no I/O.
 *
 * The only hint the provider gives is the active-first chat order. Chats active
 * since the previous listing always form its head, newest first, while the rest
 * keep their old order behind them. So everything down to the lowest chat that
 * rose was certainly active, and the next few may have been without showing it. */

import { NATIVE_CATCH_UP_MS } from './personal-substitute-native-catch-up.js';

const SIGNAL_COOLDOWN_MS = 10_000;
const MAX_SIGNAL_COOLDOWN_MS = 5 * 60_000;
const LIKELY_INTERVAL_MS = 30_000;
const POSSIBLE_INTERVAL_MS = 2 * 60_000;
/** Catches whatever the order failed to show. */
const FALLBACK_INTERVAL_MS = 10 * 60_000;
const FRONT_CHATS = 3;
/** Topics seen before cost a probe each. A lookback prompted by a weak signal
 * takes this many and leaves the rest owed to the next ones. */
const KNOWN_PROBES = 4;
const MAX_TRACKED_CHATS = 64;
const MAX_PROBE_RETRIES = 5;
/** Hard ceiling for all lookback requests, whatever the chats are doing. */
const REQUEST_BURST = 40;
const REQUESTS_PER_MS = 1 / 1_000;
/** Routine checks leave this much of the burst to chats that get a signal, and
 * while such chats wait they get one probe in `ROUTINE_SHARE`. */
const ROUTINE_RESERVE = REQUEST_BURST / 2;
const ROUTINE_SHARE = 4;

/** How sure we are that the chat holds a reply nobody has read yet. */
enum Signal {
  None,
  /** It could have been active without changing the order. */
  Possible,
  /** As above for the likeliest chat, or it was active and we read something
   * new there, which may not be everything. */
  Likely,
  /** It was active and nothing we read explains that. */
  Unexplained,
}
/** 0: an unexplained rise. 1: other signals. 2: background. */
type Priority = 0 | 1 | 2;

interface TrackedThread {
  rootMessageId?: string;
  /** Every reply older than this has been handled or is history. */
  baselineAtMs: number;
  probedAtMs?: number;
  newestAtMs: number;
  /** Next unread descending page while a probe is split across rounds, and the
   * chat watermark from before its first page. */
  unfinished?: { pageToken: string; visitedPageTokens: readonly string[]; watermarkMs: number };
  /** Not probed since the chat was last signaled. */
  owed: boolean;
  /** First listing after the root left the newest page while still owed. An
   * unprobed reply must not be dropped immediately, but nor may it accumulate
   * forever when every new chat signal marks the same old roots owed again. */
  missingSinceMs?: number;
  failures: number;
}

interface TrackedChat {
  /** Chat watermark at the previous listing, not the current one: a top-level
   * message read since then moves the watermark past topic replies nobody has
   * seen yet, and a topic first found now must still deliver those. */
  baselineAtMs: number;
  /** Last position handed out by takeProgress. */
  reportedAtMs: number;
  firstSeenRound: number;
  lastSeenRound: number;
  listedAtMs?: number;
  signal: Signal;
  priority: Priority;
  queue: string[];
  threads: Map<string, TrackedThread>;
  /** Consecutive full sweeps that explained nothing. */
  fruitless: number;
  sweepFound: boolean;
  listFailures: number;
  blockedUntilMs: number;
  lastProbe: number;
}

export interface NativeGroupLookbackRoot {
  threadId: string;
  rootMessageId?: string;
  createdAtMs: number;
}

export interface NativeGroupLookbackProbe {
  chatId: string;
  threadId: string;
  rootMessageId?: string;
  baselineAtMs: number;
  /** In-memory only: durable baseline remains the restart recovery point. */
  pageToken?: string;
  visitedPageTokens?: readonly string[];
}

export class NativeGroupThreadLookback {
  private readonly chats = new Map<string, TrackedChat>();
  private ranks = new Map<string, number>();
  private round = 0;
  private probes = 0;
  private tokens = REQUEST_BURST;
  private refilledAtMs?: number;

  reset(): void {
    this.chats.clear();
    this.ranks.clear();
  }

  /** Record one active-first chat listing. Must run before the round reads any
   * message, so a new chat's baseline is the position it arrived with. */
  observe(window: readonly string[], baselineOf: (chatId: string) => number | undefined): void {
    this.round += 1;
    const previous = this.ranks;
    this.ranks = new Map(window.map((chatId, rank) => [chatId, rank]));
    for (const chatId of window) {
      const tracked = this.chats.get(chatId);
      if (tracked) { tracked.lastSeenRound = this.round; continue; }
      const baselineAtMs = baselineOf(chatId);
      if (baselineAtMs === undefined) continue;
      this.chats.set(chatId, {
        baselineAtMs, reportedAtMs: baselineAtMs,
        firstSeenRound: this.round, lastSeenRound: this.round,
        signal: Signal.None, priority: 2, queue: [], threads: new Map(),
        fruitless: 0, sweepFound: false, listFailures: 0, blockedUntilMs: 0, lastProbe: 0,
      });
    }
    if (previous.size > 0) this.readOrder(window, previous);
    this.evict();
  }

  private readOrder(window: readonly string[], previous: ReadonlyMap<string, number>): void {
    let lowestRiser = -1;
    window.forEach((chatId, rank) => {
      const before = previous.get(chatId) ?? Number.POSITIVE_INFINITY;
      // Moving up because a chat above left the window is not activity.
      if (window.slice(rank + 1).some(other => (previous.get(other) ?? Number.POSITIVE_INFINITY) < before)) {
        lowestRiser = rank;
      }
    });
    window.forEach((chatId, rank) => {
      const chat = this.chats.get(chatId);
      if (!chat) return;
      const behind = rank - lowestRiser;
      if (behind <= 0) this.raise(chat, Signal.Unexplained);
      else if (behind === 1 || !previous.has(chatId)) this.raise(chat, Signal.Likely);
      else if (behind <= FRONT_CHATS) this.raise(chat, Signal.Possible);
    });
  }

  private raise(chat: TrackedChat, signal: Signal): void {
    chat.signal = Math.max(chat.signal, signal);
    for (const thread of chat.threads.values()) thread.owed = true;
    if (signal === Signal.Unexplained && chat.queue.length > 0) chat.priority = 0;
  }

  /** A signal outlives its listing until every listed topic was probed after it.
   * Otherwise a chat that sinks again would take its unchecked topics with it. */
  private settle(chat: TrackedChat): void {
    if (chat.queue.length === 0 && ![...chat.threads.values()].some(thread =>
      thread.owed && thread.failures <= MAX_PROBE_RETRIES)) chat.signal = Signal.None;
  }

  private evict(): void {
    if (this.chats.size <= MAX_TRACKED_CHATS) return;
    const idle = [...this.chats].filter(([chatId]) => !this.ranks.has(chatId))
      .sort(([, left], [, right]) => left.signal - right.signal || left.lastSeenRound - right.lastSeenRound);
    for (const [chatId] of idle.slice(0, this.chats.size - MAX_TRACKED_CHATS)) this.chats.delete(chatId);
  }

  retain(keep: (chatId: string) => boolean): void {
    for (const chatId of [...this.chats.keys()]) if (!keep(chatId)) this.chats.delete(chatId);
  }

  forget(chatId: string): void { this.chats.delete(chatId); }

  /** Safe first read position for a topic that has no cursor yet. */
  baselineAtMs(chatId: string): number | undefined { return this.chats.get(chatId)?.baselineAtMs; }

  /** Something new was read in this chat, which usually explains its activity. */
  noteRead(chatId: string): void {
    const chat = this.chats.get(chatId);
    if (chat?.signal === Signal.Unexplained) chat.signal = Signal.Likely;
  }

  /** Positions below which no topic of the chat holds an unseen reply, for the
   * chats where that moved. Persisting them is what survives a restart. */
  takeProgress(): Array<{ chatId: string; baselineAtMs: number }> {
    return [...this.chats].flatMap(([chatId, chat]) => {
      const baselineAtMs = Math.min(chat.baselineAtMs, ...[...chat.threads.values()].map(thread => thread.baselineAtMs));
      if (baselineAtMs <= chat.reportedAtMs) return [];
      chat.reportedAtMs = baselineAtMs;
      return [{ chatId, baselineAtMs }];
    });
  }

  private refill(now: number): void {
    const elapsed = Math.max(0, now - (this.refilledAtMs ?? now));
    this.refilledAtMs = now;
    this.tokens = Math.min(REQUEST_BURST, this.tokens + elapsed * REQUESTS_PER_MS);
  }

  private duePriority(chatId: string, chat: TrackedChat, now: number,
    queueRunnable: (chatId: string) => boolean = () => true): Priority | undefined {
    // The round that first sees a chat only records where it stands.
    if (chat.firstSeenRound === this.round || chat.queue.length > 0 || chat.blockedUntilMs > now) return undefined;
    const rank = this.ranks.get(chatId);
    // A clock that was set back must not postpone the next look by that much.
    const age = chat.listedAtMs === undefined || chat.listedAtMs > now
      ? Number.POSITIVE_INFINITY : now - chat.listedAtMs;
    if (chat.signal === Signal.Unexplained
        && age >= Math.min(MAX_SIGNAL_COOLDOWN_MS, SIGNAL_COOLDOWN_MS * 2 ** chat.fruitless)) return 0;
    if (chat.signal >= Signal.Likely && age >= LIKELY_INTERVAL_MS) return 1;
    if (chat.signal === Signal.Possible && age >= POSSIBLE_INTERVAL_MS) return 1;
    // One routine check at a time, in chat order. After a start every chat is due,
    // and sharing the probes among all of them would delay the front ones most.
    return rank !== undefined && age >= FALLBACK_INTERVAL_MS
      && ![...this.chats].some(([otherId, other]) =>
        other.priority === 2 && other.queue.length > 0 && queueRunnable(otherId)) ? 2 : undefined;
  }

  /** Chats to list now. Each one returned has been charged for one request. */
  takeDueChats(now: number, limit: number, ready: (chatId: string) => boolean,
    probeReady: (chatId: string) => boolean = ready): string[] {
    this.refill(now);
    const due = [...this.chats].flatMap(([chatId, chat]) => {
      const priority = ready(chatId) ? this.duePriority(chatId, chat, now, probeReady) : undefined;
      return priority === undefined ? []
        : [{ chatId, priority, listedAtMs: chat.listedAtMs ?? -1, rank: this.ranks.get(chatId) ?? Number.MAX_SAFE_INTEGER }];
    }).sort((left, right) => left.priority - right.priority || left.listedAtMs - right.listedAtMs
      || left.rank - right.rank);
    const taken = due.slice(0, Math.min(limit, Math.floor(this.tokens)));
    this.tokens -= taken.length;
    return taken.map(entry => entry.chatId);
  }

  private retainUnlisted(thread: TrackedThread, now: number): boolean {
    if (thread.owed) thread.missingSinceMs ??= now;
    const owedWithinCatchUp = thread.owed
      && now - (thread.missingSinceMs ?? now) <= NATIVE_CATCH_UP_MS;
    return thread.failures <= MAX_PROBE_RETRIES && (!!thread.unfinished || owedWithinCatchUp);
  }

  /** A non-empty queue suppresses another listing, so expiry cannot live only
   * in noteListed. Prune still-owed topics before probes too, after any due
   * listing has had the chance to clear the missing marker for a root that
   * reappeared. Found/no-found handoffs keep their floor for the existing
   * next-listing path and are never expired here. */
  private pruneExpired(chat: TrackedChat, now: number): void {
    let changed = false;
    for (const [threadId, thread] of [...chat.threads]) {
      if (thread.missingSinceMs === undefined || !thread.owed
          || this.retainUnlisted(thread, now)) continue;
      chat.threads.delete(threadId);
      chat.queue = chat.queue.filter(id => id !== threadId);
      changed = true;
    }
    if (changed) this.settle(chat);
  }

  /** Queue the listed topics that are worth a probe. */
  noteListed(chatId: string, input: {
    now: number;
    /** Chat watermark read before the listing was requested. */
    watermarkMs: number;
    roots: readonly NativeGroupLookbackRoot[];
    /** Topics that are already polled on their own. */
    polled: ReadonlySet<string>;
    /** Topics whose last request failed and that are still backing off. */
    backingOff: (threadId: string) => boolean;
  }): void {
    const chat = this.chats.get(chatId);
    if (!chat) return;
    const priority = this.duePriority(chatId, chat, input.now) ?? 2;
    const listed = new Set<string>();
    const fresh: string[] = [];
    const known: string[] = [];
    for (const root of input.roots) {
      // The incremental chat read has not reached this message yet and will
      // discover its topic together with the message itself.
      if (root.createdAtMs > input.watermarkMs || listed.has(root.threadId)) continue;
      listed.add(root.threadId);
      let thread = chat.threads.get(root.threadId);
      if (!thread) {
        thread = { baselineAtMs: chat.baselineAtMs, newestAtMs: root.createdAtMs, owed: true, failures: 0 };
        chat.threads.set(root.threadId, thread);
      }
      thread.rootMessageId ??= root.rootMessageId;
      delete thread.missingSinceMs;
      if (input.polled.has(root.threadId)) {
        delete thread.unfinished;
        thread.probedAtMs = input.now;
        thread.newestAtMs = Math.max(thread.newestAtMs, input.now);
        thread.owed = false;
      } else if (!input.backingOff(root.threadId)) {
        (thread.probedAtMs === undefined ? fresh : known).push(root.threadId);
      }
    }
    // A root leaving the newest page cannot prove that an unfinished or newly
    // owed probe is safe to abandon. Keep its baseline for one catch-up window;
    // repeated chat signals must not renew that lease forever. A continuation
    // remains pinned independently, and the existing retry ceiling still drops
    // a topic that has conclusively exhausted its failures. Ordinary polling
    // takes ownership in every case.
    const carried: string[] = [];
    for (const [threadId, thread] of [...chat.threads]) {
      if (listed.has(threadId)) continue;
      if (!this.retainUnlisted(thread, input.now) || input.polled.has(threadId)) chat.threads.delete(threadId);
      else if (!input.backingOff(threadId)) carried.push(threadId);
    }
    // The most recently used topic is the likeliest to continue; after it come
    // the others, longest unchecked first.
    const thread = (id: string) => chat.threads.get(id)!;
    known.sort((left, right) => thread(right).newestAtMs - thread(left).newestAtMs);
    const rotating = known.slice(1).sort((left, right) => thread(left).probedAtMs! - thread(right).probedAtMs!);
    // Nothing else covers a routine check, and a reply is only answered for a
    // limited time, so that check takes every topic.
    chat.queue = [...carried, ...fresh, ...(priority !== 1
      ? known : [...known.slice(0, 1), ...rotating.slice(0, KNOWN_PROBES - 1)])];
    chat.priority = priority;
    chat.sweepFound = false;
    // From here on the queue itself carries an unexplained rise.
    if (priority === 0) chat.signal = Signal.Likely;
    chat.listedAtMs = input.now;
    chat.baselineAtMs = Math.max(chat.baselineAtMs, input.watermarkMs);
    chat.listFailures = 0;
    this.settle(chat);
  }

  noteListFailed(chatId: string, retryAt: (count: number) => number): void {
    const chat = this.chats.get(chatId);
    if (!chat) return;
    chat.listFailures += 1;
    chat.blockedUntilMs = retryAt(chat.listFailures);
  }

  /** Charge an extra page in a probe that has already been selected. */
  takeRequest(now: number): boolean {
    this.refill(now);
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  /** The next topic to probe, already charged for one request. Chats take turns,
   * so one with many topics, or one that keeps rising, cannot hold up the others.
   * Routine checks are long and may wait, but not until their questions expire. */
  takeProbe(now: number, ready: (chatId: string) => boolean): NativeGroupLookbackProbe | undefined {
    for (const chat of this.chats.values()) this.pruneExpired(chat, now);
    this.refill(now);
    const waiting = [...this.chats].filter(([chatId, chat]) =>
      chat.queue.length > 0 && ready(chatId));
    if (this.tokens < 1 || waiting.length === 0) return undefined;
    const signaled = waiting.filter(([, chat]) => chat.priority !== 2);
    if (signaled.length === 0 && this.tokens < ROUTINE_RESERVE) return undefined;
    const routine = waiting.filter(([, chat]) => chat.priority === 2);
    const routineTurn = signaled.length === 0
      || (routine.length > 0 && this.probes % ROUTINE_SHARE === ROUTINE_SHARE - 1);
    const [chatId, chat] = (routineTurn ? routine : signaled)
      .sort(([, left], [, right]) => left.lastProbe - right.lastProbe)[0]!;
    this.tokens -= 1;
    chat.lastProbe = this.probes += 1;
    const threadId = chat.queue[0]!;
    const thread = chat.threads.get(threadId)!;
    return {
      chatId, threadId, baselineAtMs: thread.baselineAtMs,
      ...(thread.rootMessageId ? { rootMessageId: thread.rootMessageId } : {}),
      ...(thread.unfinished ? {
        pageToken: thread.unfinished.pageToken, visitedPageTokens: thread.unfinished.visitedPageTokens,
      } : {}),
    };
  }

  /** Save the next unrequested page after every successful response, including
   * when the following request later fails or has no budget this round. */
  noteProbeContinuation(probe: NativeGroupLookbackProbe, pageToken: string,
    visitedPageTokens: readonly string[], watermarkMs: number): void {
    const thread = this.chats.get(probe.chatId)?.threads.get(probe.threadId);
    if (!thread) return;
    // Replies posted between two pages are on neither of them, so what the whole
    // read covers is decided by where the chat stood before its first page.
    thread.unfinished = {
      pageToken, visitedPageTokens: [...visitedPageTokens],
      watermarkMs: thread.unfinished?.watermarkMs ?? watermarkMs,
    };
  }

  /** A probe leaves the queue only once it is answered, so an aborted round
   * repeats it. */
  noteProbed(probe: NativeGroupLookbackProbe, input: {
    now: number;
    /** Chat watermark read before the probe was requested. */
    watermarkMs: number;
    newestAtMs: number;
    found: boolean;
    /** False when budget stopped before the read reached the safe floor. */
    coveredBaseline: boolean;
  }): void {
    const chat = this.chats.get(probe.chatId);
    const thread = chat?.threads.get(probe.threadId);
    if (!chat || !thread) return;
    // A partial page proves nothing about older rows. Keep the same queue head
    // and baseline so a later round resumes instead of freezing an unseen reply.
    if (!input.found && !input.coveredBaseline) {
      thread.owed = true;
      chat.signal = Math.max(chat.signal, Signal.Likely);
      return;
    }
    const watermarkMs = thread.unfinished?.watermarkMs ?? input.watermarkMs;
    delete thread.unfinished;
    chat.queue = chat.queue.filter(id => id !== probe.threadId);
    thread.probedAtMs = input.now;
    thread.newestAtMs = Math.max(thread.newestAtMs, input.newestAtMs);
    thread.owed = false;
    thread.failures = 0;
    if (input.found) {
      // One unseen reply means there may be more. Nothing else would point at
      // them: answering several topics at once moves the chat only once.
      for (const [threadId, other] of chat.threads) {
        if ((other.probedAtMs ?? 0) < chat.listedAtMs! && !chat.queue.includes(threadId)) chat.queue.push(threadId);
      }
    } else {
      // A find keeps its baseline: the topic may be dropped again before it is read.
      thread.baselineAtMs = Math.max(thread.baselineAtMs, watermarkMs);
    }
    if (chat.priority === 0) chat.sweepFound ||= input.found;
    if (chat.queue.length === 0 && chat.priority === 0) chat.fruitless = chat.sweepFound ? 0 : chat.fruitless + 1;
    this.settle(chat);
  }

  /** The topic stays owed and keeps its baseline, so a later probe misses nothing. */
  noteProbeFailed(probe: NativeGroupLookbackProbe, options: { restartFromFirstPage?: true } = {}): void {
    const chat = this.chats.get(probe.chatId);
    const thread = chat?.threads.get(probe.threadId);
    if (!chat || !thread) return;
    if (options.restartFromFirstPage) delete thread.unfinished;
    chat.queue = chat.queue.filter(id => id !== probe.threadId);
    thread.owed = true;
    thread.failures += 1;
    chat.signal = Math.max(chat.signal, Signal.Likely);
    this.settle(chat);
  }

  /** An unexplained rise is still being looked into and has not proven to be one
   * of those that never lead anywhere. */
  hasUrgentBacklog(): boolean {
    return this.tokens >= 1
      && [...this.chats.values()].some(chat => chat.priority === 0 && chat.queue.length > 0 && chat.fruitless === 0);
  }
}
