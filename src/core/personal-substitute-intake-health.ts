import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { t, type Locale } from '../i18n/index.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { BoundedMap } from '../utils/bounded-map.js';

const SOURCES = ['group', 'p2p', 'plugin'] as const;

/** The ways an AI Twin receives messages that the Bot itself does not get. */
export type PersonalSubstituteIntakeSource = (typeof SOURCES)[number];

export type PersonalSubstituteIntakeProblem =
  /** The owner has not granted reading, or the grant is no longer usable. */
  | 'authorization'
  /** Lark refuses the stored credential, or it cannot be renewed right now. */
  | 'credential'
  /** Answers could not be sent as the owner, so nothing is read either. */
  | 'delivery_unavailable'
  /** Requests keep failing, or no chat can be read. */
  | 'provider'
  | 'plugin_unavailable'
  /** The plugin is signed in as somebody other than the owner. */
  | 'plugin_account'
  | 'stuck';

export type PersonalSubstituteIntakeState =
  | { state: 'ok' }
  /** Still at it: a round began or a message was handled. Says nothing about
   * whether messages arrive. */
  | { state: 'working' }
  | { state: 'off' }
  | { state: 'stalled'; problem: Exclude<PersonalSubstituteIntakeProblem, 'stuck'> };

/** Retries, a plugin reconnect or a daemon restart stay well below this. */
const ALERT_AFTER_MS = 5 * 60_000;
/** A source that reports nothing at all this long is hanging somewhere. */
const SILENT_AFTER_MS = 10 * 60_000;
/** An intake that keeps coming and going is one episode. */
const RECOVERED_AFTER_MS = 5 * 60_000;
const CHECK_INTERVAL_MS = 30_000;

interface WatchedSource {
  lastReportAtMs: number;
  /** Missing until the first report that says whether messages arrive. */
  verdict?: 'ok' | PersonalSubstituteIntakeProblem;
  /** When the current run of good or bad reports began. */
  sinceMs: number;
  /** When the current verdict began; a bad run can go through several. */
  verdictSinceMs: number;
}

interface IntakeNotice {
  source: PersonalSubstituteIntakeSource;
  sinceMs: number;
}

export interface PersonalSubstituteIntakeWatchOptions {
  larkAppId: string;
  dataDir: string;
  locale(): Locale;
  /** Resolves once the owner has the message; `key` identifies the notice. */
  notify(content: string, key: string): Promise<unknown>;
  now?: () => number;
  onError?(message: string): void;
}

/** Tells the owner when the twin stopped receiving messages, and once it works
 * again. Without this the owner keeps believing it answers. What was announced
 * is persisted, so a restart during an outage does not announce it again. */
export class PersonalSubstituteIntakeWatch {
  private readonly sources = new Map<PersonalSubstituteIntakeSource, WatchedSource>();
  /** What the owner was told about the outage a source is in. */
  private readonly announced = new Map<PersonalSubstituteIntakeSource, Set<string>>();
  /** Outages the owner could not be told about, with the time they began. */
  private readonly untold = new Map<PersonalSubstituteIntakeSource, number>();
  /** Invalidates state commits from notifications started before an off/on cycle. */
  private readonly generations = new Map<PersonalSubstituteIntakeSource, number>();
  private readonly now: () => number;
  private readonly file: string;
  private timer?: ReturnType<typeof setInterval>;
  private checkedAtMs?: number;
  private checking?: Promise<void>;

  constructor(private readonly options: PersonalSubstituteIntakeWatchOptions) {
    this.now = options.now ?? (() => Date.now());
    this.file = noticeFile(options, 'intake');
    const stored = readNoticeState(this.file);
    // Read the original top-level announced map as well as the version that
    // also persists untold outages. Upgrading must not repeat an old alert.
    const storedAnnounced = objectRecord(stored?.announced) ?? stored;
    const storedUntold = objectRecord(stored?.untold);
    for (const source of SOURCES) {
      const problems = storedAnnounced?.[source];
      if (Array.isArray(problems)) this.announced.set(source, new Set(problems.filter(item => typeof item === 'string')));
      const beganAtMs = storedUntold?.[source];
      if (typeof beganAtMs === 'number' && Number.isFinite(beganAtMs) && beganAtMs >= 0) {
        this.untold.set(source, beganAtMs);
      }
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.check(); }, CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  note(source: PersonalSubstituteIntakeSource, state: PersonalSubstituteIntakeState): void {
    const now = this.now();
    if (state.state === 'off') {
      // Switched off on purpose: nothing to report, now or when it returns.
      this.sources.delete(source);
      const untoldDeleted = this.untold.delete(source);
      const announcedDeleted = this.announced.delete(source);
      this.generations.set(source, (this.generations.get(source) ?? 0) + 1);
      if (announcedDeleted || untoldDeleted) this.save();
      return;
    }
    const current = this.sources.get(source);
    const verdict = state.state === 'stalled' ? state.problem : state.state === 'ok' ? 'ok' : current?.verdict;
    // A report after a long silence starts over. Nothing is known about the
    // time in between.
    const previous = current && now - current.lastReportAtMs < SILENT_AFTER_MS ? current : undefined;
    this.sources.set(source, {
      lastReportAtMs: now,
      ...(verdict ? { verdict } : {}),
      sinceMs: previous?.verdict && (previous.verdict === 'ok') === (verdict === 'ok') ? previous.sinceMs : now,
      verdictSinceMs: previous && previous.verdict === verdict ? previous.verdictSinceMs : now,
    });
  }

  check(): Promise<void> {
    this.checking ??= this.evaluate().finally(() => { this.checking = undefined; });
    return this.checking;
  }

  private async evaluate(): Promise<void> {
    const now = this.now();
    const sinceLastCheck = now - (this.checkedAtMs ?? now);
    this.checkedAtMs = now;
    if (sinceLastCheck < 0 || sinceLastCheck > SILENT_AFTER_MS / 2) {
      // The whole process was suspended, or the clock was set. Nobody could
      // report in the meantime, so start measuring again.
      for (const seen of this.sources.values()) { seen.lastReportAtMs = now; seen.sinceMs = now; seen.verdictSinceMs = now; }
      return;
    }
    const generations = new Map([...this.sources.keys()].map(source =>
      [source, this.generations.get(source) ?? 0] as const));
    const isCurrentGeneration = (source: PersonalSubstituteIntakeSource) =>
      this.sources.has(source) && (this.generations.get(source) ?? 0) === generations.get(source);
    const stalled: Array<IntakeNotice & { problem: PersonalSubstituteIntakeProblem }> = [];
    const recovered: IntakeNotice[] = [];
    const ended: Array<IntakeNotice & { minutes: number }> = [];
    for (const [source, seen] of this.sources) {
      const silent = now - seen.lastReportAtMs >= SILENT_AFTER_MS;
      const announced = this.announced.get(source);
      const problem = silent ? 'stuck' : seen.verdict;
      if (!problem) continue;
      if (problem !== 'ok') {
        // Every problem is announced once per outage. A different one that
        // lasts needs its own notice, because it may take the owner to solve it.
        const untoldSinceMs = this.untold.get(source);
        // An older timestamp preserves the original notification identity. A
        // timestamp in the future must not postpone the current wait window.
        const retrySinceMs = untoldSinceMs !== undefined && untoldSinceMs <= now ? untoldSinceMs : seen.sinceMs;
        const sinceMs = silent ? seen.lastReportAtMs : announced ? seen.verdictSinceMs : retrySinceMs;
        if (!announced?.has(problem) && (silent || now - sinceMs >= ALERT_AFTER_MS)) stalled.push({ source, problem, sinceMs });
      } else if (seen.lastReportAtMs - seen.sinceMs >= RECOVERED_AFTER_MS) {
        const beganAtMs = this.untold.get(source);
        if (announced) recovered.push({ source, sinceMs: seen.sinceMs });
        else if (beganAtMs !== undefined) {
          ended.push({ source, sinceMs: beganAtMs, minutes: Math.max(1, Math.round((seen.sinceMs - beganAtMs) / 60_000)) });
        }
      }
    }
    // A retry keeps its key only while the notice content still identifies the
    // same problem. Changed reasons must never reuse an earlier message's UUID.
    const key = (kind: string, entries: readonly IntakeNotice[]) =>
      [kind, ...entries.map(entry =>
        `${entry.source}:${'problem' in entry ? `${entry.problem}:` : ''}${entry.sinceMs}`)].join(':');
    const locale = this.options.locale();
    const name = (source: PersonalSubstituteIntakeSource) => t(`personal_substitute.intake_source.${source}`, undefined, locale);
    if (stalled.length > 0) {
      // Persist the original notification identity before the first await. If
      // the process exits with the send unresolved, a restart can either retry
      // the same key or report the recovered outage instead of losing both.
      for (const { source, sinceMs } of stalled) {
        if (isCurrentGeneration(source) && !this.untold.has(source)) this.untold.set(source, sinceMs);
      }
      this.save();
      const told = await this.send(t('personal_substitute.intake_stalled_alert', {
        items: stalled.map(({ source, problem }) => t('personal_substitute.intake_stalled_item', {
          source: name(source), reason: t(`personal_substitute.intake_problem.${problem}`, undefined, locale),
        }, locale)).join('\n'),
      }, locale), key('stalled', stalled));
      for (const { source, problem, sinceMs } of stalled) {
        if (!isCurrentGeneration(source)) continue;
        if (told) this.announced.set(source, (this.announced.get(source) ?? new Set()).add(problem));
        else if (!this.untold.has(source)) this.untold.set(source, sinceMs);
      }
      // Commit acknowledged outcomes together with the retained untold state.
      this.save();
    }
    if (recovered.length > 0 && await this.send(t('personal_substitute.intake_recovered_alert', {
      sources: recovered.map(({ source }) => name(source)).join(
        t('personal_substitute.intake_source_separator', undefined, locale)),
    }, locale), key('recovered', recovered))) {
      for (const { source } of recovered) {
        if (!isCurrentGeneration(source)) continue;
        this.announced.delete(source);
        this.untold.delete(source);
      }
      this.save();
    }
    // Usually the connection that carries the notice failed as well.
    if (ended.length > 0 && await this.send(t('personal_substitute.intake_ended_alert', {
      items: ended.map(({ source, minutes }) =>
        t('personal_substitute.intake_ended_item', { source: name(source), minutes }, locale)).join('\n'),
    }, locale), key('ended', ended))) {
      for (const { source } of ended) {
        if (isCurrentGeneration(source)) this.untold.delete(source);
      }
      this.save();
    }
  }

  /** A notice that could not be sent, often for the same outage, stays due. */
  private async send(content: string, key: string): Promise<boolean> {
    try { await this.options.notify(content, key); return true; }
    catch (error) {
      this.options.onError?.(`AI Twin intake notice failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private save(): void {
    saveNoticeState(this.file, {
      announced: Object.fromEntries([...this.announced].map(([source, problems]) => [source, [...problems]])),
      untold: Object.fromEntries(this.untold),
    }, this.options.onError);
  }
}

function noticeFile(options: { larkAppId: string; dataDir: string }, kind: 'intake' | 'unanswered'): string {
  const name = createHash('sha256').update(options.larkAppId).digest('hex');
  return join(options.dataDir, '.personal-substitute-alerts', `${name}.${kind}.json`);
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function readNoticeState(file: string): Record<string, unknown> | undefined {
  try { return objectRecord(JSON.parse(readFileSync(file, 'utf8'))); }
  catch { return undefined; }
}

function saveNoticeState(file: string, value: Record<string, unknown>, onError?: (message: string) => void): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteFileSync(file, JSON.stringify(value));
  } catch (error) {
    onError?.(`AI Twin notice state was not saved: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** How long one message may hold up its own chat. Well below the time a question
 * stays answerable, so that giving up still helps the ones behind it. */
export const CHAT_DELIVERY_GIVE_UP_MS = 5 * 60_000;
/** A plugin delivers every chat through one queue, so the wait is shorter. */
export const PLUGIN_DELIVERY_GIVE_UP_MS = 60_000;
const MIN_DELIVERY_ATTEMPTS = 3;

export interface PersonalSubstituteUnansweredQuestion {
  /** Provider message id retained for logs and display. */
  messageId: string;
  /** Stable event identity used for failure and notification deduplication. */
  eventId?: string;
  chatName?: string;
  reason: string;
}

function unansweredQuestionKey(
  question: Pick<PersonalSubstituteUnansweredQuestion, 'messageId' | 'eventId'>,
): string {
  return question.eventId?.trim() || question.messageId;
}

/** Messages whose delivery keeps failing. Without a limit, one that can never be
 * handled keeps every later question from being read. */
export class FailingDeliveries {
  private readonly failures = new BoundedMap<string, { firstAtMs: number; count: number; givenUp?: true }>(1_000);

  constructor(
    private readonly giveUpAfterMs: number,
    private readonly onGiveUp: (question: PersonalSubstituteUnansweredQuestion) => void,
  ) {}

  /** Record one failure. True once the message should be skipped; that stays true,
   * because a reader without a cursor may meet the same message again. */
  giveUp(question: PersonalSubstituteUnansweredQuestion, now: number): boolean {
    const key = unansweredQuestionKey(question);
    let failure = this.failures.get(key);
    // A terminal outcome stays terminal even across a clock adjustment. A
    // still-pending window starts over rather than blocking for the rollback.
    if (!failure || (!failure.givenUp && now < failure.firstAtMs)) {
      failure = { firstAtMs: now, count: 0 };
    }
    this.failures.set(key, failure);
    failure.count += 1;
    if (failure.givenUp) return true;
    if (failure.count < MIN_DELIVERY_ATTEMPTS || now - failure.firstAtMs < this.giveUpAfterMs) return false;
    failure.givenUp = true;
    this.onGiveUp(question);
    return true;
  }
}

/** A delivery that never returns must not stop all reading. The work itself goes
 * on; if it still succeeds, its durable admission is found on the next attempt. */
const DELIVERY_TIMEOUT_MS = 2 * 60_000;

export function boundedDelivery<T>(
  work: () => Promise<T>, signal?: AbortSignal, timeoutMs = DELIVERY_TIMEOUT_MS,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(new Error('delivery_aborted'));
  let onAbort: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ended = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error('delivery_aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => reject(new Error('delivery_timeout')), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([work(), ended]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort!);
  });
}

const CREDENTIAL_RETRY_MIN_MS = 5_000;
const CREDENTIAL_RETRY_MAX_MS = 5 * 60_000;

/** Pauses a credential that was refused. It is always tried again: a renewal
 * that failed once looks exactly like a revoked grant from here. */
export class CredentialBackoff {
  private refused?: { key: string; count: number; retryAtMs: number };

  blocks(key: string, now: number): boolean {
    if (this.refused?.key !== key) { this.refused = undefined; return false; }
    const waitMs = this.refused.retryAtMs - now;
    // Longer than any pause: the clock was set back.
    return waitMs > 0 && waitMs <= CREDENTIAL_RETRY_MAX_MS;
  }

  refuse(key: string, now: number): void {
    const count = this.refused?.key === key ? this.refused.count + 1 : 1;
    this.refused = {
      key, count,
      retryAtMs: now + Math.min(CREDENTIAL_RETRY_MAX_MS, CREDENTIAL_RETRY_MIN_MS * 2 ** Math.min(count - 1, 10)),
    };
  }

  /** Call this once messages could be read. Being allowed to list the chats
   * proves nothing: each is a permission of its own. */
  accept(): void { this.refused = undefined; }
}

const UNANSWERED_BATCH_MS = 2_000;
const UNANSWERED_INTERVAL_MS = 5 * 60_000;
const MAX_UNANSWERED = 1_000;

export interface PersonalSubstituteUnansweredAlertsOptions {
  larkAppId: string;
  dataDir: string;
  botName(): string;
  locale(): Locale;
  /** Resolves once the owner has the message; `key` identifies the notice. */
  notify(content: string, key: string): Promise<unknown>;
  onError?(message: string): void;
  batchMs?: number;
  intervalMs?: number;
}

/** Tells the owner that questions will not be answered. Nobody else can: the
 * Bot is not in these chats. Notices are at least five minutes apart. Questions
 * in between, and those of a notice that failed or was cut off by a restart,
 * are counted in the next one. */
export class PersonalSubstituteUnansweredAlerts {
  private readonly file: string;
  private readonly waiting = new Map<string, PersonalSubstituteUnansweredQuestion>();
  private attemptedAtMs?: number;
  private timer?: ReturnType<typeof setTimeout>;
  private sending = false;
  private disposed = false;

  constructor(private readonly options: PersonalSubstituteUnansweredAlertsOptions) {
    this.file = noticeFile(options, 'unanswered');
    const stored = readNoticeState(this.file);
    if (typeof stored?.attemptedAtMs === 'number') this.attemptedAtMs = stored.attemptedAtMs;
    for (const item of Array.isArray(stored?.waiting) ? stored.waiting as unknown[] : []) {
      const question = item as Partial<PersonalSubstituteUnansweredQuestion> | null;
      if (typeof question?.messageId !== 'string' || typeof question.reason !== 'string') continue;
      const normalized = {
        messageId: question.messageId, reason: question.reason,
        ...(typeof question.eventId === 'string' ? { eventId: question.eventId } : {}),
        ...(typeof question.chatName === 'string' ? { chatName: question.chatName } : {}),
      };
      this.waiting.set(unansweredQuestionKey(normalized), normalized);
    }
  }

  /** Send what an earlier run could not. */
  start(): void { this.schedule(); }

  report(question: PersonalSubstituteUnansweredQuestion): void {
    const normalized = {
      messageId: question.messageId, reason: question.reason.slice(0, 500),
      ...(question.eventId ? { eventId: question.eventId } : {}),
      ...(question.chatName ? { chatName: question.chatName.slice(0, 128) } : {}),
    };
    this.waiting.set(unansweredQuestionKey(normalized), normalized);
    while (this.waiting.size > MAX_UNANSWERED) this.waiting.delete(this.waiting.keys().next().value!);
    this.save();
    this.schedule();
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
  }

  private schedule(): void {
    if (this.disposed || this.timer || this.sending || this.waiting.size === 0) return;
    const intervalMs = this.options.intervalMs ?? UNANSWERED_INTERVAL_MS;
    const sinceMs = Date.now() - (this.attemptedAtMs ?? -Infinity);
    const waitMs = sinceMs >= 0 && sinceMs < intervalMs ? intervalMs - sinceMs : 0;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, Math.max(waitMs, this.options.batchMs ?? UNANSWERED_BATCH_MS));
    this.timer.unref?.();
  }

  private async flush(): Promise<void> {
    const questions = [...this.waiting.values()];
    const latest = questions.at(-1);
    if (!latest) return;
    this.sending = true;
    this.attemptedAtMs = Date.now();
    this.save();
    try {
      const locale = this.options.locale();
      await this.options.notify(t('personal_substitute.unanswered_alert', {
        botName: this.options.botName(), count: questions.length,
        chat: latest.chatName ?? t('personal_substitute.unanswered_unknown_chat', undefined, locale),
        reason: latest.reason,
      }, locale), `unanswered:${questions.length}:${unansweredQuestionKey(latest)}`);
      for (const question of questions) this.waiting.delete(unansweredQuestionKey(question));
      this.save();
    } catch (error) {
      this.options.onError?.(`AI Twin skipped question notice failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.sending = false;
      this.schedule();
    }
  }

  private save(): void {
    saveNoticeState(this.file, { attemptedAtMs: this.attemptedAtMs, waiting: [...this.waiting.values()] }, this.options.onError);
  }
}
