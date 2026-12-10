// Supervisor-side bugfix watcher. Dormant by design: it reads only the new
// bytes of daemon error logs and a few descriptor files per tick, never calls
// a model itself, and dispatches to the selected bot's daemon only when the
// rule table, the repeat thresholds, the cooldowns and the hourly budget all
// agree. Lifecycle is the supervisor's: started after it wins fleet
// ownership, stopped first in its shutdown.
import { createHash } from 'node:crypto';
import { classifyEntry, isEntryStart, type ClassifiedEntry } from './rules.js';
import type { FileCursor, TailOptions, TailResult } from './log-tailer.js';
import type { BugfixWatcherState, JournalEntry, SignatureRecord } from './state.js';
import type { BugfixCategory, BugfixDisposition, BugfixIncident, BugfixRemediation } from './protocol.js';
import { planRemediation, type RemediationPlan } from './remediation-policy.js';
import { DEFAULT_REMEDIATOR_LIMITS, Remediator, type RemediatorDeps, type RemediatorLimits } from './remediator.js';
import type { BugfixBotGlobalConfig } from '../../global-config.js';
import type { DaemonDescriptorSnapshot, LivenessFinding } from './liveness.js';

export interface BugfixWatcherTunables {
  tickMs: number;
  notifyCooldownMs: number;
  /** Per-category overrides: slow-changing classes need fewer reminders. */
  categoryCooldownMs: Partial<Record<BugfixCategory, number>>;
  diagnoseCooldownMs: number;
  /** `unknown_error` must repeat this often inside `repeatWindowMs` first. */
  unknownErrorRepeat: number;
  repeatWindowMs: number;
  maxDispatchesPerHour: number;
  maxDiagnosesPerHour: number;
  /** Attempts for failures that will not heal by waiting (bad request, auth). */
  maxDispatchAttempts: number;
  /** Transient failures (target restarting, queue busy, DM failed) retry until
   *  the incident has been pending this long, then it is journaled undeliverable. */
  maxPendingAgeMs: number;
  /** Upper bound on how long stop() waits for an in-flight tick. */
  stopTimeoutMs: number;
  maxTrackedSignatures: number;
  /** Liveness is skipped this long after start (fleet still booting, #4865). */
  livenessWarmupMs: number;
}

export const DEFAULT_BUGFIX_TUNABLES: BugfixWatcherTunables = {
  tickMs: 15_000,
  notifyCooldownMs: 60 * 60_000,
  categoryCooldownMs: { permission: 24 * 60 * 60_000, fixed_upstream: 24 * 60 * 60_000 },
  diagnoseCooldownMs: 6 * 60 * 60_000,
  unknownErrorRepeat: 3,
  repeatWindowMs: 10 * 60_000,
  maxDispatchesPerHour: 6,
  maxDiagnosesPerHour: 3,
  maxDispatchAttempts: 5,
  maxPendingAgeMs: 30 * 60_000,
  stopTimeoutMs: 2_000,
  maxTrackedSignatures: 500,
  livenessWarmupMs: 3 * 60_000,
};

export interface WatchedLog {
  path: string;
  source: string;
  botAppId?: string;
}

/** `transient` failures are retried without consuming attempts. */
export type DispatchOutcome = { ok: true } | { ok: false; reason: string; transient: boolean };

export interface BugfixWatcherDeps {
  now: () => number;
  readConfig: () => BugfixBotGlobalConfig | undefined;
  listLogs: () => WatchedLog[];
  tail: (path: string, cursor: FileCursor | undefined, options?: TailOptions) => TailResult | null;
  loadState: () => BugfixWatcherState;
  /** Persist state. Return false when the write failed: the caller must not
   *  dispatch a claim it could not durably record (otherwise a restart would
   *  rebuild a different incident id and re-DM). Throwing is also safe: the
   *  tick catches it and skips delivery. */
  saveState: (state: BugfixWatcherState) => boolean | void;
  journal: (entry: JournalEntry) => void;
  checkLiveness: (descriptors: DaemonDescriptorSnapshot[], state: BugfixWatcherState, now: number, signal: AbortSignal) => Promise<LivenessFinding[]>;
  readDescriptors: () => DaemonDescriptorSnapshot[];
  dispatch: (targetBotAppId: string, incident: BugfixIncident, signal: AbortSignal) => Promise<DispatchOutcome>;
  log: (message: string) => void;
  tunables?: Partial<BugfixWatcherTunables>;
  /** Auto-remediation hooks. Without them every incident is reported for a human. */
  remediation?: Pick<RemediatorDeps, 'restartBot' | 'runCodeFix'> & { limits?: Partial<RemediatorLimits> };
}

const HOUR = 60 * 60_000;

/** A log file born within this window before watcher construction is treated
 *  as a startup generation and read from offset 0 (catches boot-time FATAL). */
const STARTUP_FILE_FRESH_GRACE_MS = 2 * 60_000;
/** Max 1 MiB budget chunks drained from a rotated `.1` archive per tick; the
 *  remainder resumes on the next tick from the persisted cursor. */
const ROTATION_DRAIN_MAX_CHUNKS = 64;

const SEVERITY: Record<BugfixCategory, number> = {
  daemon_stalled: 0,
  daemon_crash: 1,
  unhandled_rejection: 2,
  unknown_error: 3,
  submit_unconfirmed: 4,
  host_disk: 5,
  permission: 6,
  upstream_overload: 7,
  fixed_upstream: 8,
};

function clearPending(record: SignatureRecord): void {
  delete record.pendingRemediation;
  delete record.pendingReport;
  delete record.pendingIncidentId;
  delete record.pendingDisposition;
  delete record.pendingSince;
  delete record.dispatchAttempts;
}

function incidentId(signature: string, windowStartedAt: number): string {
  return createHash('sha256').update(`${signature}:${windowStartedAt}`).digest('hex').slice(0, 24);
}

export class BugfixWatcher {
  private readonly t: BugfixWatcherTunables;
  private state: BugfixWatcherState;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  private readonly abort = new AbortController();
  /** Journal "budget exhausted" once per episode, not once per tick. */
  private budgetSuppressed = false;
  private readonly startedAt: number;
  private readonly remediator: Remediator | null;
  /** Multi-line entries carried across ticks, per file. */
  private readonly pendingEntry = new Map<string, string>();
  /** Paths present at the first active (re)enable tick; those are baselined. */
  private readonly knownPaths = new Set<string>();
  /** Paths enumerated during the first baseline sweep. A read that fails on
   *  the first sweep still belongs to the baseline generation and must be
   *  EOF-baselined on retry rather than promoted to a runtime-new file. */
  private readonly initialPaths = new Set<string>();
  /** False until the first active ingest has baselined the existing files. */
  private baselineComplete = false;
  /** Birth-time grace only applies to a supervisor-boot baseline when the
   *  feature was already enabled at construction. A late enable (disabled at
   *  boot, enabled later) must EOF-baseline so the disabled window is not
   *  replayed, so the grace is never granted after a disable→enable cycle. */
  private readonly bootBirthGrace: boolean;
  private birthGraceConsumed = false;

  constructor(private readonly deps: BugfixWatcherDeps) {
    this.t = { ...DEFAULT_BUGFIX_TUNABLES, ...deps.tunables };
    this.state = deps.loadState();
    this.startedAt = deps.now();
    const bootConfig = deps.readConfig();
    this.bootBirthGrace = bootConfig?.enabled === true && !!bootConfig.targetBotAppId;
    this.remediator = deps.remediation
      ? new Remediator(
        {
          now: deps.now, log: deps.log, restartBot: deps.remediation.restartBot, runCodeFix: deps.remediation.runCodeFix,
          onSettled: () => { this.deps.saveState(this.state); },
        },
        { ...DEFAULT_REMEDIATOR_LIMITS, ...deps.remediation.limits },
        this.abort.signal,
      )
      : null;
    this.remediator?.recoverInterrupted(this.state.remediation);
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => { void this.tick(); }, this.t.tickMs);
    this.timer.unref?.();
  }

  /** Stop reading and dispatching. Aborts in-flight IPC and waits at most
   *  `stopTimeoutMs`, so it can never hold up the supervisor's shutdown. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.abort.abort();
    const running = this.running;
    void this.remediator?.settle();
    if (!running) return;
    let timeout: NodeJS.Timeout | undefined;
    await Promise.race([
      running,
      new Promise<void>(resolve => { timeout = setTimeout(resolve, this.t.stopTimeoutMs); timeout.unref?.(); }),
    ]);
    if (timeout) clearTimeout(timeout);
  }

  /** One serialized pass. Never rejects: a failing tick is logged and the
   *  next one starts clean, so the supervisor can never die of it. */
  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) return this.running;
    this.running = this.runTick()
      .catch(error => { this.deps.log(`tick failed: ${error instanceof Error ? error.message : String(error)}`); })
      .finally(() => { this.running = null; });
    return this.running;
  }

  snapshot(): BugfixWatcherState {
    return structuredClone(this.state);
  }

  private async runTick(): Promise<void> {
    const config = this.deps.readConfig();
    const target = config?.enabled === true ? config.targetBotAppId : undefined;
    if (!target) {
      // Disabled: forget cursors so a later enable baselines instead of
      // replaying everything logged while the feature was off.
      if (Object.keys(this.state.cursors).length > 0 || this.baselineComplete
        || Object.keys(this.state.rotationDrain).length > 0) {
        this.state = { ...this.state, cursors: {}, rotationDrain: {} };
        this.pendingEntry.clear();
        this.knownPaths.clear();
        this.initialPaths.clear();
        this.baselineComplete = false;
        this.deps.saveState(this.state);
      }
      return;
    }
    const now = this.deps.now();
    this.ingestLogs(now);
    const descriptors = this.deps.readDescriptors();
    if (now - this.startedAt >= this.t.livenessWarmupMs) {
      const findings = await this.deps.checkLiveness(descriptors, this.state, now, this.abort.signal);
      for (const finding of findings) {
        if (this.remediator?.isRestarting(this.state.remediation, finding.botAppId)) continue;
        this.record(finding.classified, finding.source, finding.botAppId, now);
      }
    }
    // The liveness probe is async; a disable/target change during it must not
    // let this tick claim and deliver against the stale target. Re-read before
    // selecting claims; the next tick performs the disable cursor reset.
    const current = this.deps.readConfig();
    const currentTarget = current?.enabled === true ? current.targetBotAppId : undefined;
    if (!currentTarget || currentTarget !== target) return;
    this.selectDispatches(now, current ?? {});
    this.collectReports(descriptors, now);
    // Persist the claims before telling anyone (crash ⇒ retry same id). If the
    // durable write failed, do NOT dispatch: an unpersisted claim could be
    // rebuilt with a new id after a restart and duplicate the DM. The claim
    // stays in memory and is retried on the next tick once the disk recovers.
    if (this.deps.saveState(this.state) === false) {
      this.deps.log('state claim write failed; holding dispatch until it can be persisted');
      return;
    }
    if (this.stopped) return;
    await this.deliverPending(target, now);
    // Best effort: a failure here leaves the durable pre-dispatch claim on disk,
    // so a restart retries the same id (daemon dedup / Lark uuid).
    this.deps.saveState(this.state);
  }

  private ingestLogs(now: number): void {
    const logs = this.deps.listLogs();
    const live = new Set(logs.map(log => log.path));
    for (const path of Object.keys(this.state.cursors)) {
      if (!live.has(path)) {
        delete this.state.cursors[path];
        this.knownPaths.delete(path);
      }
    }
    // Every path present on the first sweep belongs to the baseline generation;
    // record them before reading so a transient read failure still EOF-baselines
    // on retry instead of being mistaken for a later runtime-new file.
    if (!this.baselineComplete) for (const log of logs) this.initialPaths.add(log.path);
    for (const log of logs) {
      // Resume a rotated `.1` drain interrupted by a budget cap or restart.
      const pendingDrain = this.state.rotationDrain[log.path];
      if (pendingDrain) this.drainRotationSibling(log, now, pendingDrain);
      const previousCursor = this.state.cursors[log.path];
      // A path that first appears AFTER the baseline sweep is a runtime-created
      // log (e.g. a daemon that crashed at startup): read it from 0. Paths from
      // the initial generation (even if their first read failed) baseline EOF.
      const isNewRuntimeFile = !previousCursor && this.baselineComplete && !this.initialPaths.has(log.path);
      // Boot-only birth grace; consumed after the first ingest. Never granted
      // on a late enable or a disable→enable cycle (those EOF-baseline).
      const birthThreshold = this.bootBirthGrace && !this.birthGraceConsumed
        ? this.startedAt - STARTUP_FILE_FRESH_GRACE_MS
        : undefined;
      let result: TailResult | null;
      try {
        result = this.deps.tail(log.path, previousCursor, {
          readNewFileFromStart: isNewRuntimeFile,
          readIfBornAfterMs: birthThreshold,
        });
      } catch (error) {
        this.deps.log(`read ${log.source} failed: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (!result) {
        delete this.state.cursors[log.path];
        this.knownPaths.delete(log.path);
        continue;
      }
      // Rename rotation moves the old inode's unread tail to `path.1`. Drain
      // that archive from the old offset with persisted, chunked progress
      // (handles >1 MiB and restart) unless a drain is already in progress.
      if (result.rotated && previousCursor && !pendingDrain) {
        this.state.rotationDrain[log.path] = previousCursor;
        this.drainRotationSibling(log, now, previousCursor);
      }
      this.state.cursors[log.path] = result.cursor;
      this.knownPaths.add(log.path);
      this.classifyLines(log.path, result, log, now);
    }
    this.baselineComplete = true;
    this.birthGraceConsumed = true;
  }

  /** Drain the archived `path.1` in budget chunks. Progress is persisted in
   *  state.rotationDrain so a >1 MiB archive spans ticks and restarts; when
   *  the archive is fully consumed the entry is removed. */
  private drainRotationSibling(log: WatchedLog, now: number, startCursor: FileCursor): void {
    const siblingPath = `${log.path}.1`;
    let cursor = startCursor;
    for (let chunk = 0; chunk < ROTATION_DRAIN_MAX_CHUNKS; chunk += 1) {
      let result: TailResult | null;
      try {
        result = this.deps.tail(siblingPath, cursor, { flushAtEof: true });
      } catch (error) {
        this.deps.log(`read rotated ${log.source} sibling failed: ${error instanceof Error ? error.message : String(error)}`);
        this.state.rotationDrain[log.path] = cursor;
        return;
      }
      if (!result) {
        // The archive is gone (e.g. superseded by another rotation).
        delete this.state.rotationDrain[log.path];
        return;
      }
      this.classifyLines(siblingPath, result, log, now);
      cursor = result.cursor;
      this.state.rotationDrain[log.path] = cursor;
      // Persist per chunk so a restart resumes rather than re-reading/dropping.
      this.deps.saveState(this.state);
      if (!result.truncatedByBudget) {
        delete this.state.rotationDrain[log.path];
        return;
      }
    }
    // Hit the per-tick chunk cap; the cursor remains for the next tick.
  }

  private classifyLines(key: string, result: TailResult, log: WatchedLog, now: number): void {
    for (const entry of this.collectEntries(key, result.lines, result.truncatedByBudget)) {
      const classified = classifyEntry(entry, log.source);
      if (classified) this.record(classified, log.source, log.botAppId, now);
    }
  }

  /** Group continuation lines with their header. The logger writes a whole
   *  multi-line entry in one write, so a batch normally ends on a complete
   *  entry; only a read cut short by the byte budget holds its last entry
   *  back for the next tick. */
  private collectEntries(path: string, lines: string[], cutByBudget: boolean): string[] {
    const entries: string[] = [];
    let current = this.pendingEntry.get(path);
    for (const line of lines) {
      if (isEntryStart(line)) {
        if (current !== undefined) entries.push(current);
        current = line;
      } else if (current !== undefined) {
        current = `${current}\n${line}`;
      }
    }
    if (current !== undefined && cutByBudget) {
      this.pendingEntry.set(path, current);
    } else {
      if (current !== undefined) entries.push(current);
      this.pendingEntry.delete(path);
    }
    return entries;
  }

  private record(entry: ClassifiedEntry, source: string, botAppId: string | undefined, now: number): void {
    const existing = this.state.signatures[entry.signature];
    if (!existing && Object.keys(this.state.signatures).length >= this.t.maxTrackedSignatures) {
      this.evictOldest();
    }
    const record: SignatureRecord = existing ?? {
      signature: entry.signature,
      ruleId: entry.ruleId,
      category: entry.category,
      disposition: entry.disposition,
      ...(entry.reference ? { reference: entry.reference } : {}),
      source,
      ...(botAppId ? { botAppId } : {}),
      windowStartedAt: now,
      lastSeenAt: now,
      windowCount: 0,
      totalCount: 0,
      samples: [],
    };
    // A repeat-gated class whose window lapsed starts a fresh window with this
    // occurrence, instead of letting it be erased by the lapse check later.
    if (
      record.windowCount > 0
      && !record.pendingIncidentId
      && record.category === 'unknown_error'
      && now - record.windowStartedAt > this.t.repeatWindowMs
    ) {
      record.windowCount = 0;
      record.samples = [];
    }
    if (record.windowCount === 0) record.windowStartedAt = now;
    record.windowCount += 1;
    record.totalCount += 1;
    record.lastSeenAt = now;
    if (!record.samples.includes(entry.sample)) record.samples = [...record.samples, entry.sample].slice(-3);
    this.state.signatures[entry.signature] = record;
  }

  private evictOldest(): void {
    const victims = Object.values(this.state.signatures)
      .filter(record => !record.pendingIncidentId)
      .sort((a, b) => a.lastSeenAt - b.lastSeenAt);
    const victim = victims[0];
    if (!victim) return;
    delete this.state.signatures[victim.signature];
    this.journal('dropped_overflow', victim);
  }

  private selectDispatches(now: number, config: BugfixBotGlobalConfig): void {
    // The daily code-fix cap is operator-configurable and re-read every tick;
    // keep the long-lived remediator's limit in sync instead of freezing the
    // constructor default (otherwise `autofix enable --max-per-day` is a no-op).
    const maxPerDay = config.autoRemediation?.codeFix?.maxPerDay;
    if (typeof maxPerDay === 'number' && Number.isInteger(maxPerDay) && maxPerDay >= 0) {
      this.remediator?.updateLimits({ maxCodeFixesPerDay: maxPerDay });
    }
    for (const record of Object.values(this.state.signatures)) {
      if (record.pendingIncidentId || record.windowCount === 0) continue;
      const cooldown = this.t.categoryCooldownMs[record.category]
        ?? (record.disposition === 'diagnose' ? this.t.diagnoseCooldownMs : this.t.notifyCooldownMs);
      if (record.lastDispatchedAt !== undefined && now - record.lastDispatchedAt < cooldown) continue;
      if (record.category === 'unknown_error') {
        const inWindow = now - record.windowStartedAt <= this.t.repeatWindowMs;
        if (!inWindow) {
          // Lapsed (or accrued during a cooldown): stale counts never fire.
          record.windowCount = 0;
          record.samples = [];
          continue;
        }
        if (record.windowCount < this.t.unknownErrorRepeat) continue;
      }
      const id = incidentId(record.signature, record.windowStartedAt);
      const plan = planRemediation({ category: record.category, samples: record.samples, config: config.autoRemediation });
      if (this.applyPlan(record, plan, id, now)) continue;
      record.pendingIncidentId = id;
      record.pendingDisposition = record.disposition;
      record.pendingSince = now;
      record.dispatchAttempts = 0;
      record.pendingRemediation = plan.action === 'human' || !this.remediator
        ? { action: 'human', outcome: 'needs_human', detail: plan.action === 'human' ? plan.reason : `${plan.reason}（自动修复未接入，交人处理）`, ...(plan.humanStep ? { humanStep: plan.humanStep } : {}) }
        : record.pendingRemediation;
    }
  }

  /** Returns true when the incident was fully handled without a human message
   *  now: either no action is needed, or an automatic action started (its
   *  outcome is reported once it completes). */
  private applyPlan(record: SignatureRecord, plan: RemediationPlan, id: string, now: number): boolean {
    if (plan.action === 'none') {
      this.journal('no_action', record, plan.reason);
      record.lastDispatchedAt = now;
      record.windowCount = 0;
      record.samples = [];
      return true;
    }
    if (plan.action === 'human' || !this.remediator) return false;
    const { remediation: _stale, ...incident } = this.toIncident({ ...record, pendingIncidentId: id, pendingRemediation: undefined, pendingReport: undefined }, record.disposition);
    const decision = this.remediator.start(this.state.remediation, { ...plan, action: plan.action }, incident, record.signature, now);
    if (!decision.started) {
      record.pendingRemediation = decision.remediation;
      return false;
    }
    this.journal('remediation_started', record, plan.action);
    record.lastDispatchedAt = now;
    record.windowCount = 0;
    record.samples = [];
    return true;
  }

  /** Completed remediations become one report each. */
  private collectReports(descriptors: DaemonDescriptorSnapshot[], now: number): void {
    if (!this.remediator) return;
    for (const task of this.remediator.poll(this.state.remediation, descriptors, now)) {
      let record = this.state.signatures[task.signature];
      if (record?.pendingIncidentId) continue; // busy: report next tick
      record ??= this.state.signatures[task.signature] = {
        signature: task.signature, ruleId: task.incident.ruleId, category: task.category, disposition: 'notify',
        source: task.incident.source, ...(task.incident.botAppId ? { botAppId: task.incident.botAppId } : {}),
        windowStartedAt: now, lastSeenAt: now, windowCount: 0, totalCount: 0, samples: [],
      };
      record.pendingIncidentId = `${task.id}`.slice(0, 64);
      record.pendingDisposition = 'notify';
      record.pendingSince = now;
      record.dispatchAttempts = 0;
      record.pendingReport = task.incident;
      record.pendingRemediation = task.result!;
      task.reported = true;
    }
    this.remediator.prune(this.state.remediation, now);
  }

  private async deliverPending(target: string, now: number): Promise<void> {
    this.state.dispatchTimes = this.state.dispatchTimes.filter(at => now - at < HOUR);
    this.state.diagnoseTimes = this.state.diagnoseTimes.filter(at => now - at < HOUR);
    // Most severe first, then oldest: a crash must not starve behind a
    // backlog of reminders when the hourly budget is tight.
    const pending = Object.values(this.state.signatures)
      .filter(record => record.pendingIncidentId)
      .sort((a, b) => SEVERITY[a.category] - SEVERITY[b.category] || a.windowStartedAt - b.windowStartedAt);
    for (const record of pending) {
      if (this.stopped) return;
      if (this.state.dispatchTimes.length >= this.t.maxDispatchesPerHour) {
        if (!this.budgetSuppressed) this.journal('suppressed_budget', record, 'hourly dispatch budget reached; holding pending incidents');
        this.budgetSuppressed = true;
        return;
      }
      this.budgetSuppressed = false;
      let disposition: BugfixDisposition = record.pendingDisposition ?? record.disposition;
      if (disposition === 'diagnose' && this.state.diagnoseTimes.length >= this.t.maxDiagnosesPerHour) {
        disposition = 'notify';
        this.journal('downgraded_budget', record, 'hourly diagnosis budget reached; notifying only');
      }
      const incident = this.toIncident(record, disposition);
      let outcome: DispatchOutcome;
      try {
        outcome = await this.deps.dispatch(target, incident, this.abort.signal);
      } catch (error) {
        outcome = { ok: false, reason: error instanceof Error ? error.message : String(error), transient: true };
      }
      if (this.stopped) return;
      if (outcome.ok) {
        this.state.dispatchTimes.push(now);
        if (disposition === 'diagnose') this.state.diagnoseTimes.push(now);
        this.journal('dispatched', record, undefined, disposition);
        record.lastDispatchedAt = now;
        record.windowCount = 0;
        record.samples = [];
        clearPending(record);
        continue;
      }
      if (!outcome.transient) record.dispatchAttempts = (record.dispatchAttempts ?? 0) + 1;
      const age = now - (record.pendingSince ?? now);
      if ((record.dispatchAttempts ?? 0) >= this.t.maxDispatchAttempts || age >= this.t.maxPendingAgeMs) {
        this.journal('undeliverable', record, outcome.reason);
        this.deps.log(`incident ${record.pendingIncidentId} (${record.category}) undeliverable after ${Math.round(age / 1000)}s: ${outcome.reason}`);
        record.lastDispatchedAt = now; // cool down instead of hammering a dead target
        record.windowCount = 0;
        clearPending(record);
      } else {
        this.journal('dispatch_failed', record, outcome.reason);
      }
      // Target unreachable: no point trying the rest this tick.
      return;
    }
  }

  private toIncident(record: SignatureRecord, disposition: BugfixDisposition): BugfixIncident {
    const remediation: { remediation?: BugfixRemediation } = record.pendingRemediation ? { remediation: record.pendingRemediation } : {};
    if (record.pendingReport) {
      return { ...record.pendingReport, id: record.pendingIncidentId!, disposition: 'notify', ...remediation };
    }
    return {
      ...remediation,
      id: record.pendingIncidentId!,
      category: record.category,
      disposition,
      ruleId: record.ruleId,
      ...(record.reference ? { reference: record.reference } : {}),
      source: record.source,
      ...(record.botAppId ? { botAppId: record.botAppId } : {}),
      firstSeenAt: new Date(record.windowStartedAt).toISOString(),
      lastSeenAt: new Date(record.lastSeenAt).toISOString(),
      count: Math.max(1, record.windowCount),
      samples: record.samples.length > 0 ? record.samples : ['(no sample retained)'],
    };
  }

  private journal(event: JournalEntry['event'], record: SignatureRecord, detail?: string, disposition?: BugfixDisposition): void {
    try {
      this.deps.journal({
        at: new Date(this.deps.now()).toISOString(),
        event,
        ...(record.pendingIncidentId ? { incidentId: record.pendingIncidentId } : {}),
        signature: record.signature,
        category: record.category,
        disposition: disposition ?? record.pendingDisposition ?? record.disposition,
        source: record.source,
        count: record.windowCount,
        ...(detail ? { detail } : {}),
      });
    } catch { /* the journal is an audit aid, never a reason to stop */ }
  }
}
