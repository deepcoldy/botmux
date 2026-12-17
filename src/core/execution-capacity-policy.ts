/** Limits count executions, never resident workers. Zero denies new work; null
 * or "unlimited" removes only that gate. Absent fields inherit; both layers
 * absent (or enabled:false) preserve legacy admission. */
export type ExecutionCapacityLimit = number | null | 'unlimited';
export type ExecutionQueueStrategy = 'continuous_delivery' | 'fair_round_robin' | 'fifo';
export interface ExecutionConcurrencyConfig {
  enabled?: boolean;
  defaultPerInitiator?: ExecutionCapacityLimit;
  perInitiator?: Record<string, ExecutionCapacityLimit>;
  totalPerBot?: ExecutionCapacityLimit;
  maxQueuedSessions?: number;
  maxWaitMs?: number;
  maxInputsPerSession?: number;
  maxInputBytes?: number;
  /** Scheduler/system requests may skip the creator gate, never the Bot total. */
  exemptScheduledPerCreator?: boolean;
  /** Release foreground slot once the main turn succeeds and has an exact-attempt
   *  final delivery receipt in TurnSendLedger, even if background tasks linger.
   *  Defaults to true; set false to fall back to waiting for backgroundTasks=0. */
  releaseOnDeliveredFinal?: boolean;
  /** Grace window (ms) before level-triggered reconciliation settles a post-terminal
   *  session whose live worker is already idle with 0 background tasks (guards
   *  against screen_update(idle) arriving before turn_terminal with no trailing frame). */
  postTerminalIdleGraceMs?: number;
  /** Safety-bounded fallback (ms) for post-terminal sessions (inFlight empty)
   *  still holding a slot due to lingering backgroundTasks with zero activity.
   *  null / "unlimited" disables. Default 10 minutes. */
  postTerminalStaleMs?: ExecutionCapacityLimit;
  /** Safety-bounded fallback (ms) for a live worker continuously idle with 0
   *  background tasks and zero progress despite a missed turn_terminal.
   *  Aligned with UNSETTLED_TURN_RECLAIM_GRACE_MS (2 minutes). null / "unlimited" disables. */
  idleUnsettledStaleMs?: ExecutionCapacityLimit;
  /** Fallback recovery (ms) for an unstarted `reserved` slot with no live worker.
   *  null / "unlimited" disables. Default 3 minutes. */
  reservedStaleMs?: ExecutionCapacityLimit;
  /** Fallback yield (ms) when main turn is settled and worker sits in `limited`
   *  (usage-limit wait). null / "unlimited" disables. Default 2 minutes. */
  usageLimitReleaseMs?: ExecutionCapacityLimit;
  /** Fallback release (ms) on periodic re-probe for non-persistent PTY sessions
   *  whose worker PID is provably dead and stuck in reconciliation_required.
   *  null / "unlimited" disables. Default 5 minutes. */
  reconciliationStaleMs?: ExecutionCapacityLimit;
  /** Activity-based staleness threshold (ms) for executing turns with zero progress
   *  (observability warning by default; releases without replay only when
   *  staleExecutionRelease is true). null / "unlimited" disables. Default 30 minutes. */
  executionStaleMs?: ExecutionCapacityLimit;
  /** Opt-in: release completely silent executions into reconciliation_required
   *  after executionStaleMs without replaying uncertain inputs. Default false. */
  staleExecutionRelease?: boolean;
  /** Cap how many cold worker spawns may launch in a single drain tick to avoid
   *  startup I/O storms (live-worker followups are unaffected). Default unlimited. */
  maxColdStartsPerDrain?: ExecutionCapacityLimit;
  /** Spacing (ms) before waking the next paced cold-start batch. Default 1000ms. */
  coldStartSpacingMs?: number;
  /** Queue scheduling strategy when slots free up:
   *  - "continuous_delivery" (default): strictly prioritize same-session warm
   *    continuations (L0) within warmContinuationWindowMs over new/cold tasks (L1);
   *    round-robin across initiators within each lane.
   *  - "fair_round_robin": round-robin across all waiting initiators regardless of lane.
   *  - "fifo": global arrival order across all waiting sessions. */
  queueStrategy?: ExecutionQueueStrategy;
  /** Time window (ms) after a normal session turn delivery during which the same
   *  session's follow-up enters the L0 warm continuation lane under
   *  continuous_delivery. null / "unlimited" keeps warm eligibility unbounded;
   *  0 disables warm eligibility. Default 20 minutes. */
  warmContinuationWindowMs?: ExecutionCapacityLimit;
}
export interface ExecutionConcurrencyPolicy {
  enabled: boolean;
  defaultPerInitiator: number;
  perInitiator: Record<string, number>;
  totalPerBot: number;
  maxQueuedSessions: number;
  maxWaitMs: number;
  maxInputsPerSession: number;
  maxInputBytes: number;
  exemptScheduledPerCreator: boolean;
  releaseOnDeliveredFinal: boolean;
  postTerminalIdleGraceMs: number;
  postTerminalStaleMs: number;
  idleUnsettledStaleMs: number;
  reservedStaleMs: number;
  usageLimitReleaseMs: number;
  reconciliationStaleMs: number;
  executionStaleMs: number;
  staleExecutionRelease: boolean;
  maxColdStartsPerDrain: number;
  coldStartSpacingMs: number;
  queueStrategy: ExecutionQueueStrategy;
  warmContinuationWindowMs: number;
}
function limit(value: unknown, name: string): ExecutionCapacityLimit {
  if (value === null || value === 'unlimited') return value;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`invalid executionConcurrency.${name}`);
  return value;
}
function positiveLimit(value: unknown, name: string): ExecutionCapacityLimit {
  if (value === null || value === 'unlimited') return value;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error(`invalid executionConcurrency.${name}`);
  return value;
}
export function normalizeExecutionConcurrencyConfig(raw: unknown): ExecutionConcurrencyConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('executionConcurrency must be an object');
  const input = raw as Record<string, unknown>;
  const output: ExecutionConcurrencyConfig = {};
  for (const key of ['enabled', 'exemptScheduledPerCreator', 'releaseOnDeliveredFinal', 'staleExecutionRelease'] as const) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'boolean') throw new Error(`invalid executionConcurrency.${key}`);
      output[key] = input[key] as boolean;
    }
  }
  for (const key of ['defaultPerInitiator', 'totalPerBot', 'warmContinuationWindowMs'] as const) {
    if (Object.hasOwn(input, key)) output[key] = limit(input[key], key);
  }
  if (input.queueStrategy !== undefined) {
    if (input.queueStrategy !== 'continuous_delivery' && input.queueStrategy !== 'fair_round_robin' && input.queueStrategy !== 'fifo') {
      throw new Error('invalid executionConcurrency.queueStrategy');
    }
    output.queueStrategy = input.queueStrategy;
  }
  for (const key of [
    'postTerminalStaleMs', 'idleUnsettledStaleMs', 'reservedStaleMs',
    'usageLimitReleaseMs', 'reconciliationStaleMs', 'executionStaleMs',
    'maxColdStartsPerDrain',
  ] as const) {
    if (Object.hasOwn(input, key)) output[key] = positiveLimit(input[key], key);
  }
  if (input.perInitiator !== undefined) {
    if (!input.perInitiator || typeof input.perInitiator !== 'object' || Array.isArray(input.perInitiator)) throw new Error('invalid executionConcurrency.perInitiator');
    output.perInitiator = Object.create(null) as Record<string, ExecutionCapacityLimit>;
    for (const [id, value] of Object.entries(input.perInitiator)) {
      if (!id.trim() || id !== id.trim()) throw new Error('invalid executionConcurrency initiator identity');
      output.perInitiator[id] = limit(value, `perInitiator.${id}`);
    }
  }
  for (const key of ['maxQueuedSessions', 'maxWaitMs', 'maxInputsPerSession', 'maxInputBytes', 'postTerminalIdleGraceMs', 'coldStartSpacingMs'] as const) {
    if (input[key] !== undefined) {
      const min = key === 'maxQueuedSessions' ? 0 : 1;
      if (typeof input[key] !== 'number' || !Number.isSafeInteger(input[key]) || (input[key] as number) < min) throw new Error(`invalid executionConcurrency.${key}`);
      output[key] = input[key] as number;
    }
  }
  return output;
}
const numericLimit = (value: ExecutionCapacityLimit | undefined, fallback = Infinity): number =>
  value === undefined ? fallback : typeof value === 'number' ? value : Infinity;
export function resolveExecutionConcurrencyPolicy(global?: ExecutionConcurrencyConfig, bot?: ExecutionConcurrencyConfig): ExecutionConcurrencyPolicy {
  const g = normalizeExecutionConcurrencyConfig(global) ?? {};
  const b = normalizeExecutionConcurrencyConfig(bot) ?? {};
  const perInitiator = Object.fromEntries(Object.entries({ ...g.perInitiator, ...b.perInitiator }).map(([id, value]) => [id, numericLimit(value)]));
  const pickLimit = <K extends keyof ExecutionConcurrencyConfig>(key: K, fallback: number): number =>
    numericLimit((b[key] !== undefined ? b[key] : g[key]) as ExecutionCapacityLimit | undefined, fallback);
  return {
    enabled: (b.enabled ?? g.enabled) === true,
    defaultPerInitiator: pickLimit('defaultPerInitiator', Infinity),
    perInitiator,
    totalPerBot: pickLimit('totalPerBot', Infinity),
    maxQueuedSessions: b.maxQueuedSessions ?? g.maxQueuedSessions ?? 1000,
    maxWaitMs: b.maxWaitMs ?? g.maxWaitMs ?? 30 * 60_000,
    maxInputsPerSession: b.maxInputsPerSession ?? g.maxInputsPerSession ?? 128,
    maxInputBytes: b.maxInputBytes ?? g.maxInputBytes ?? 1024 * 1024,
    exemptScheduledPerCreator: b.exemptScheduledPerCreator ?? g.exemptScheduledPerCreator ?? false,
    releaseOnDeliveredFinal: (b.releaseOnDeliveredFinal ?? g.releaseOnDeliveredFinal) !== false,
    postTerminalIdleGraceMs: b.postTerminalIdleGraceMs ?? g.postTerminalIdleGraceMs ?? 5_000,
    postTerminalStaleMs: pickLimit('postTerminalStaleMs', 10 * 60_000),
    idleUnsettledStaleMs: pickLimit('idleUnsettledStaleMs', 120_000),
    reservedStaleMs: pickLimit('reservedStaleMs', 3 * 60_000),
    usageLimitReleaseMs: pickLimit('usageLimitReleaseMs', 2 * 60_000),
    reconciliationStaleMs: pickLimit('reconciliationStaleMs', 5 * 60_000),
    executionStaleMs: pickLimit('executionStaleMs', 30 * 60_000),
    staleExecutionRelease: (b.staleExecutionRelease ?? g.staleExecutionRelease) === true,
    maxColdStartsPerDrain: pickLimit('maxColdStartsPerDrain', Infinity),
    coldStartSpacingMs: b.coldStartSpacingMs ?? g.coldStartSpacingMs ?? 1_000,
    queueStrategy: b.queueStrategy ?? g.queueStrategy ?? 'continuous_delivery',
    warmContinuationWindowMs: pickLimit('warmContinuationWindowMs', 20 * 60_000),
  };
}
