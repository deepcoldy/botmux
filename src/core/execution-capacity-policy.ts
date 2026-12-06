/** Limits count executions, never resident workers. Zero denies new work; null
 * or "unlimited" removes only that gate. Absent fields inherit; both layers
 * absent (or enabled:false) preserve legacy admission. */
export type ExecutionCapacityLimit = number | null | 'unlimited';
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
}
function limit(value: unknown, name: string): ExecutionCapacityLimit {
  if (value === null || value === 'unlimited') return value;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`invalid executionConcurrency.${name}`);
  return value;
}
export function normalizeExecutionConcurrencyConfig(raw: unknown): ExecutionConcurrencyConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('executionConcurrency must be an object');
  const input = raw as Record<string, unknown>;
  const output: ExecutionConcurrencyConfig = {};
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new Error('invalid executionConcurrency.enabled');
    output.enabled = input.enabled;
  }
  if (input.exemptScheduledPerCreator !== undefined) {
    if (typeof input.exemptScheduledPerCreator !== 'boolean') throw new Error('invalid executionConcurrency.exemptScheduledPerCreator');
    output.exemptScheduledPerCreator = input.exemptScheduledPerCreator;
  }
  for (const key of ['defaultPerInitiator', 'totalPerBot'] as const) {
    if (Object.hasOwn(input, key)) output[key] = limit(input[key], key);
  }
  if (input.perInitiator !== undefined) {
    if (!input.perInitiator || typeof input.perInitiator !== 'object' || Array.isArray(input.perInitiator)) throw new Error('invalid executionConcurrency.perInitiator');
    output.perInitiator = Object.create(null) as Record<string, ExecutionCapacityLimit>;
    for (const [id, value] of Object.entries(input.perInitiator)) {
      if (!id.trim() || id !== id.trim()) throw new Error('invalid executionConcurrency initiator identity');
      output.perInitiator[id] = limit(value, `perInitiator.${id}`);
    }
  }
  for (const key of ['maxQueuedSessions', 'maxWaitMs', 'maxInputsPerSession', 'maxInputBytes'] as const) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'number' || !Number.isSafeInteger(input[key]) || (input[key] as number) < (key === 'maxQueuedSessions' ? 0 : 1)) throw new Error(`invalid executionConcurrency.${key}`);
      output[key] = input[key] as number;
    }
  }
  return output;
}
const numericLimit = (value: ExecutionCapacityLimit | undefined): number => typeof value === 'number' ? value : Infinity;
export function resolveExecutionConcurrencyPolicy(global?: ExecutionConcurrencyConfig, bot?: ExecutionConcurrencyConfig): ExecutionConcurrencyPolicy {
  const g = normalizeExecutionConcurrencyConfig(global) ?? {};
  const b = normalizeExecutionConcurrencyConfig(bot) ?? {};
  const perInitiator = Object.fromEntries(Object.entries({ ...g.perInitiator, ...b.perInitiator }).map(([id, value]) => [id, numericLimit(value)]));
  return {
    enabled: (b.enabled ?? g.enabled) === true,
    defaultPerInitiator: numericLimit(b.defaultPerInitiator !== undefined ? b.defaultPerInitiator : g.defaultPerInitiator),
    perInitiator,
    totalPerBot: numericLimit(b.totalPerBot !== undefined ? b.totalPerBot : g.totalPerBot),
    maxQueuedSessions: b.maxQueuedSessions ?? g.maxQueuedSessions ?? 1000,
    maxWaitMs: b.maxWaitMs ?? g.maxWaitMs ?? 30 * 60_000,
    maxInputsPerSession: b.maxInputsPerSession ?? g.maxInputsPerSession ?? 128,
    maxInputBytes: b.maxInputBytes ?? g.maxInputBytes ?? 1024 * 1024,
    exemptScheduledPerCreator: b.exemptScheduledPerCreator ?? g.exemptScheduledPerCreator ?? false,
  };
}
