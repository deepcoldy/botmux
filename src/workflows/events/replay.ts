/**
 * Frozen v2 event projector retained only for migration/archive verification.
 * It must remain byte-semantics compatible with historical events.ndjson, but
 * it is no longer an execution or recovery entrypoint.
 */

import type { ResumeStartedEvent, WorkerLostEvent } from './types.js';
import type { WorkflowEvent } from './schema.js';
import type { ErrorClass, ErrorPayload, OutputRef } from './payloads.js';
import { workActivityId } from '../migration/v2-read-only-ids.js';

// ─── State shapes ───────────────────────────────────────────────────────────

export type RunStatus =
  | 'pending'
  | 'running'
  | 'waiting'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export type NodeStatus =
  | 'idle'
  | 'triggered'
  | 'running'
  | 'waiting'
  | 'retrying'
  | 'succeeded'
  | 'failed'
  | 'skipped'
  | 'cancelled';

export type ActivityStatus =
  | 'pending'
  | 'acquired'
  | 'running'
  | 'waiting'
  | 'effectAttempting'
  | 'succeeded'
  | 'failed'
  | 'timedOut'
  | 'cancelled';

export type AttemptState = {
  attemptId: string;
  attemptNumber: number;
  inputRef: OutputRef;
  status: ActivityStatus;
  leaseId?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  effectAttempted?: {
    idempotencyKey: string;
    inputHash: string;
    idempotencyTtlMs: number;
    provider: string;
    attemptedAtEventId: string;
    /** Wall-clock timestamp the effectAttempted envelope landed (ms epoch).
     *  Resume uses this to evaluate the TTL boundary against `now()` —
     *  cheaper and more deterministic than re-deriving the time from
     *  `eventId` parsing. */
    attemptedAtMs: number;
  };
  /**
   * Latest reconcileResult matched to this attempt by idempotencyKey.
   * Resume consults this BEFORE re-running the decision tree: if a
   * previous resume crashed between writing reconcileResult and the
   * terminal event, replay surfaces the prior decision so the next
   * resume can finish what the first started (codex Step 7 round 1
   * finding 1).  reconcileResult.payload doesn't carry attemptId — we
   * match by idempotencyKey, which uniquely identifies the attempt.
   */
  latestReconcileResult?: {
    decision: 'replayed' | 'completedByIdempotentSubmit' | 'manual' | 'freshRetry';
    capability: 'readOnlyLookup' | 'idempotentSubmit' | 'none';
    evidence: Record<string, unknown>;
    eventId: string;
  };
  /**
   * Cancel-in-flight marker (Step 9).  Populated when a `cancelRequested`
   * targets this activity (directly via `kind=activity`, or — Step 10
   * scheduler concern — fan-out from node/run cancel).  Resume reads
   * this to detect dangling cancels (cancelRequested written, terminal
   * missing) and complete them with `activityCanceled`.
   *
   * Cleared / superseded once `activityCanceled` writes a terminal —
   * but we keep `cancelOriginEventId` recoverable from the request
   * event itself, so resume doesn't need an in-flight pointer post-
   * terminal.
   */
  cancelRequest?: {
    cancelOriginEventId: string;
    requestedBy: string;
    reason: string;
    delivered: boolean;
  };
  /**
   * Wait state for human-gate / time / condition activities (Step 8).
   * Populated by `waitCreated` and updated by `waitResolved` /
   * `waitDeadlineExceeded`.  Resume reads this to recover dangling
   * wait resolutions (resolved/exceeded but no terminal written).
   */
  wait?: {
    waitKind: 'human-gate' | 'time' | 'condition';
    deadlineAt?: number;
    /** Inline prompt — only set for small prompts (≤1 KiB producer policy)
     *  AND for historical pre-v0.1.3 events.  When the prompt was spilled
     *  to a blob, `prompt` is undefined and consumers must use `promptRef`
     *  (full text on demand) or `promptPreview` (cheap, card-safe). */
    prompt?: string;
    /** Blob spill ref (v0.1.3+).  Replay never reads the blob; cards
     *  must render `promptPreview` only and dashboard reads on demand. */
    promptRef?: OutputRef;
    /** Short preview carried inline on waitCreated when promptRef is set;
     *  ≤500 chars by schema, byte-budgeted by the producer. */
    promptPreview?: string;
    /** Default `fail` at the consumer.  Recorded only when waitCreated
     *  carries the field; absent means caller never specified. */
    onTimeout?: 'fail' | 'success';
    /** Open when neither resolution nor deadline event has landed. */
    resolution?:
      | {
          kind: 'resolved';
          resolution: 'approved' | 'rejected' | 'external';
          by: string;
          comment?: string;
          eventId: string;
        }
      | {
          kind: 'deadlineExceeded';
          deadlineAt: number;
          exceededAtMs: number;
          eventId: string;
        };
  };
  // terminal
  output?: OutputRef;
  externalRefs?: Record<string, unknown>;
  error?: ErrorPayload;
  runningMs?: number; // for timedOut
  cancelOriginEventId?: string;
};

export type ActivityState = {
  activityId: string;
  attempts: AttemptState[];
  // Latest-attempt projection (mirrors latest attempt's status).
  status: ActivityStatus;
  currentAttemptId?: string;
  /**
   * Node that owns this Activity (recorded from `attemptCreated.nodeId`).
   * Lets us project node.status when activity-level events arrive
   * (e.g. activityRunning → node.status = 'running').
   */
  ownerNodeId?: string;
};

export type NodeState = {
  nodeId: string;
  status: NodeStatus;
  // Node owns at most one Activity; attempts live inside the activity.
  activityId?: string;
  retryCount: number;
  nextAttemptAt?: number;
  errorClass?: ErrorClass;
  conditionEventId?: string;
  cancelOriginEventId?: string;
};

export type RunState = {
  runId: string;
  status: RunStatus;
  workflowId?: string;
  revisionId?: string;
  initiator?: string;
  input?: OutputRef;
  output?: OutputRef;
  failedNodeId?: string;
  rootCauseEventId?: string;
  cancelOriginEventId?: string;
  /**
   * Immutable bot identity snapshot captured at runCreated time
   * (UI doc §3.4).  Read by the runtime when spawning workers so that
   * subsequent bot-registry rename / re-wire doesn't drift execution
   * away from what was authored.  Absent on legacy runs created before
   * v0.1.3 introduced the field.
   */
  botSnapshots?: Record<
    string,
    {
      larkAppId?: string;
      cliId?: string;
      displayName?: string;
      workingDir?: string;
      cliPathOverride?: string;
    }
  >;
};

export type LoopIterationState = {
  iteration: number;
  status: 'running' | 'approved' | 'rejected' | 'failed' | 'cancelled';
  bodyActivityIds: string[];
  decisionActivityId?: string;
  waitResolvedEventId?: string;
  decisionBy?: string;
  decisionComment?: string;
  timedOut?: boolean;
};

export type LoopState = {
  loopId: string;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  iteration: number;
  maxIterations: number;
  iterations: LoopIterationState[];
  output?: OutputRef;
  errorCode?: string;
  errorClass?: ErrorClass;
};

export type Snapshot = {
  run: RunState;
  nodes: Map<string, NodeState>;
  activities: Map<string, ActivityState>;
  loops: Map<string, LoopState>;
  /** Convenience: terminal outputs by activityId (succeeded events only). */
  outputs: Map<string, OutputRef>;
  /** Last seq seen.  0 if the log is empty. */
  lastSeq: number;
  /**
   * activityIds with attemptCreated but whose latest attempt has no terminal
   * event (succeeded/failed/timedOut/cancelled).  Consumed by resume in
   * Step 7 to drive reconcile decisions.
   */
  danglingActivities: string[];
  /**
   * activityIds whose latest attempt wrote effectAttempted but never reached
   * a terminal event for that attempt.  Subset of danglingActivities.
   */
  danglingEffectAttempted: string[];
  /**
   * activityIds with waitCreated but no waitResolved / waitDeadlineExceeded.
   */
  danglingWaits: string[];
  /**
   * activityIds whose wait was resolved (either by waitResolved or by
   * waitDeadlineExceeded) but whose attempt never reached a terminal
   * event.  Step 8 resume recovery materializes the terminal from the
   * recorded resolution.  Disjoint from `danglingWaits`.
   */
  danglingWaitResolutions: string[];
  /**
   * activityIds with a `cancelRequested` targeting them (directly or
   * via fan-out — Step 10 scheduler concern), but no terminal yet.
   *
   * NOT disjoint from `danglingEffectAttempted` (Step 9 round 1
   * finding 1):  cancel + effectAttempted is the central case that
   * `recoverCancelWithReconcile` handles — reconcile fires FIRST to
   * capture provider evidence, then writes the cancel-flavored
   * terminal (`activityCanceled` for completedByIdempotentSubmit /
   * freshRetry; `activityFailed{manual}` when reconcile is
   * inconclusive).  The orchestrator routes the intersection through
   * the cancel-with-reconcile path; remaining cancels (no effect)
   * go through plain `recoverCancel`.
   *
   * Disjoint from `danglingWaitResolutions` is still upheld — cancel
   * + wait combinations are skipped by wait recovery; cancel wins.
   */
  danglingCancels: string[];
  /**
   * Run-level cancel intent (Step 9 codex round 1 finding 3).  Set when
   * a `cancelRequested{kind:run}` lands and not yet `runCanceled`.  Replay
   * surfaces it so schedulers / dashboards can see "this run is being
   * cancelled" without re-scanning the event list.  Cleared when
   * `runCanceled` lands (run.status === 'cancelled').
   */
  cancelledRunIntent?: {
    cancelOriginEventId: string;
    requestedBy: string;
    reason: string;
  };
  /**
   * Per-node cancel intents.  Same shape and role as `cancelledRunIntent`
   * but scoped to a node — set when `cancelRequested{kind:node}` lands
   * and the node hasn't yet reached `nodeCanceled`.  First request wins
   * on overlap (consistent with the activity-level fan-out semantics).
   */
  cancelledNodeIntents: Map<
    string,
    {
      cancelOriginEventId: string;
      requestedBy: string;
      reason: string;
    }
  >;
};

export type ReplayOptions = {
  maxEvents?: number;
  maxAttemptsPerActivity?: number;
  maxLoopIterations?: number;
  maxCloneDepth?: number;
};

export const DEFAULT_MAX_EVENTS = 100_000;
export const DEFAULT_MAX_ATTEMPTS_PER_ACTIVITY = 1_000;
export const DEFAULT_MAX_LOOP_ITERATIONS = 10_000;
export const DEFAULT_MAX_CLONE_DEPTH = 16;

// ─── Validation & safe-cloning helpers ──────────────────────────────────────

const POSITIVE_INT_RE = /^[1-9]\d*$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ERROR_CLASSES = new Set<ErrorClass>(['retryable', 'fatal', 'userFault', 'manual']);
const WAIT_KINDS = new Set<'human-gate' | 'time' | 'condition'>([
  'human-gate',
  'time',
  'condition',
]);
const WAIT_RESOLUTIONS = new Set<'approved' | 'rejected' | 'external'>([
  'approved',
  'rejected',
  'external',
]);
const WAIT_ON_TIMEOUT = new Set<'fail' | 'success'>(['fail', 'success']);
const LOOP_ITER_RESOLUTIONS = new Set<'approved' | 'rejected'>(['approved', 'rejected']);
const LOOP_FINISH_RESOLUTIONS = new Set<
  'approved' | 'max-iterations-exceeded' | 'body-failed' | 'cancelled' | 'timeout'
>(['approved', 'max-iterations-exceeded', 'body-failed', 'cancelled', 'timeout']);
const RECONCILE_DECISIONS = new Set<
  'replayed' | 'completedByIdempotentSubmit' | 'manual' | 'freshRetry'
>(['replayed', 'completedByIdempotentSubmit', 'manual', 'freshRetry']);
const RECONCILE_CAPABILITIES = new Set<'readOnlyLookup' | 'idempotentSubmit' | 'none'>([
  'readOnlyLookup',
  'idempotentSubmit',
  'none',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSpilledPayloadRef(p: Record<string, unknown>): boolean {
  return (
    typeof p.ref === 'string' &&
    p.ref.length > 0 &&
    typeof p.bytes === 'number' &&
    Number.isSafeInteger(p.bytes) &&
    p.bytes > 0 &&
    typeof p.schemaVersion === 'number' &&
    Number.isSafeInteger(p.schemaVersion) &&
    p.schemaVersion > 0 &&
    !('eventId' in p)
  );
}

function isTerminalRunStatus(status: RunStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled';
}

function isTerminalNodeStatus(status: NodeStatus): boolean {
  return (
    status === 'succeeded' ||
    status === 'failed' ||
    status === 'skipped' ||
    status === 'cancelled'
  );
}

function isTerminalAttemptStatus(status: ActivityStatus): boolean {
  return (
    status === 'succeeded' ||
    status === 'failed' ||
    status === 'timedOut' ||
    status === 'cancelled'
  );
}

function isTerminalLoopStatus(status: LoopState['status']): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled';
}

function resolvePositiveOption(
  value: number | undefined,
  fallback: number,
  name: string,
  allowInfinity = false,
): number {
  if (value === undefined) return fallback;
  const validInteger = typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  const validInfinity = allowInfinity && value === Number.POSITIVE_INFINITY;
  if (!validInteger && !validInfinity) {
    throw new Error(`replay: invalid option ${name} — expected positive safe integer`);
  }
  return value;
}

function requireNonEmptyString(value: unknown, field: string, eventId: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`replay: invalid ${field} at ${eventId} — expected non-empty string`);
  }
  return value;
}

function requireString(value: unknown, field: string, eventId: string): string {
  if (typeof value !== 'string') {
    throw new Error(`replay: invalid ${field} at ${eventId} — expected string`);
  }
  return value;
}

function requireOptionalString(value: unknown, field: string, eventId: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`replay: invalid ${field} at ${eventId} — expected string`);
  }
  return value;
}

function requireOptionalBoolean(
  value: unknown,
  field: string,
  eventId: string,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new Error(`replay: invalid ${field} at ${eventId} — expected boolean`);
  }
  return value;
}

function requirePositiveSafeInt(value: unknown, field: string, eventId: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`replay: invalid ${field} at ${eventId} — expected positive safe integer`);
  }
  return value;
}

function requireNonNegativeSafeInt(value: unknown, field: string, eventId: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`replay: invalid ${field} at ${eventId} — expected non-negative safe integer`);
  }
  return value;
}

function requireFiniteNumber(value: unknown, field: string, eventId: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`replay: invalid ${field} at ${eventId} — expected finite number`);
  }
  return value;
}

function requireOptionalFiniteNumber(
  value: unknown,
  field: string,
  eventId: string,
): number | undefined {
  if (value === undefined) return undefined;
  return requireFiniteNumber(value, field, eventId);
}

function requireEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  field: string,
  eventId: string,
): T {
  if (typeof value !== 'string' || !allowed.has(value as T)) {
    throw new Error(`replay: invalid ${field} at ${eventId}`);
  }
  return value as T;
}

type CloneTask = {
  source: object;
  target: Record<string, unknown> | unknown[];
  depth: number;
};

function assignCloneProperty(target: object, key: string, value: unknown): void {
  if (DANGEROUS_KEYS.has(key)) {
    // Define an own data property instead of invoking the __proto__ setter.
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    return;
  }
  (target as Record<string, unknown>)[key] = value;
}

function cloneSafeValue(
  value: unknown,
  maxDepth: number,
  context: string,
  depth = 0,
): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    typeof value === 'string'
  ) {
    return value;
  }
  if (depth >= maxDepth) {
    throw new Error(`replay: maximum nesting depth (${maxDepth}) exceeded in ${context}`);
  }
  if (typeof value !== 'object') {
    throw new Error(`replay: unsupported value type '${typeof value}' in ${context}`);
  }

  const root: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : {};
  const seen = new WeakSet<object>();
  const stack: CloneTask[] = [{ source: value, target: root, depth }];

  while (stack.length > 0) {
    const task = stack.pop()!;
    if (seen.has(task.source)) {
      throw new Error(`replay: cyclic value encountered in ${context}`);
    }
    seen.add(task.source);

    if (Array.isArray(task.source)) {
      for (let i = 0; i < task.source.length; i += 1) {
        if (!Object.prototype.hasOwnProperty.call(task.source, i)) continue;
        const key = String(i);
        const child = task.source[i];
        const childDepth = task.depth + 1;
        if (
          child === null ||
          child === undefined ||
          typeof child === 'boolean' ||
          typeof child === 'number' ||
          typeof child === 'string'
        ) {
          assignCloneProperty(task.target, key, child);
          continue;
        }
        if (childDepth >= maxDepth) {
          throw new Error(`replay: maximum nesting depth (${maxDepth}) exceeded in ${context}`);
        }
        if (typeof child !== 'object') {
          throw new Error(`replay: unsupported value type '${typeof child}' in ${context}`);
        }
        const childTarget = Array.isArray(child) ? [] : {};
        assignCloneProperty(task.target, key, childTarget);
        stack.push({ source: child, target: childTarget, depth: childDepth });
      }
    } else {
      const sourceRecord = task.source as Record<string, unknown>;
      for (const key of Object.keys(sourceRecord)) {
        const child = sourceRecord[key];
        const childDepth = task.depth + 1;
        if (
          child === null ||
          child === undefined ||
          typeof child === 'boolean' ||
          typeof child === 'number' ||
          typeof child === 'string'
        ) {
          assignCloneProperty(task.target, key, child);
          continue;
        }
        if (childDepth >= maxDepth) {
          throw new Error(`replay: maximum nesting depth (${maxDepth}) exceeded in ${context}`);
        }
        if (typeof child !== 'object') {
          throw new Error(`replay: unsupported value type '${typeof child}' in ${context}`);
        }
        const childTarget = Array.isArray(child) ? [] : {};
        assignCloneProperty(task.target, key, childTarget);
        stack.push({ source: child, target: childTarget, depth: childDepth });
      }
    }
  }

  return root;
}

function cloneSafeRecord(
  value: unknown,
  maxDepth: number,
  context: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`replay: invalid object in ${context}`);
  }
  return cloneSafeValue(value, maxDepth, context, 0) as Record<string, unknown>;
}

function cloneOutputRef(value: unknown, field: string, eventId: string): OutputRef {
  if (!isRecord(value)) {
    throw new Error(`replay: invalid ${field} at ${eventId} — expected OutputRef object`);
  }
  const outputHash = requireNonEmptyString(value.outputHash, `${field}.outputHash`, eventId);
  const outputBytes = requireNonNegativeSafeInt(value.outputBytes, `${field}.outputBytes`, eventId);
  const outputSchemaVersion = requirePositiveSafeInt(
    value.outputSchemaVersion,
    `${field}.outputSchemaVersion`,
    eventId,
  );
  const outputPath = requireOptionalString(value.outputPath, `${field}.outputPath`, eventId);
  const contentType = requireOptionalString(value.contentType, `${field}.contentType`, eventId);
  const out: OutputRef = {
    outputHash,
    outputBytes,
    outputSchemaVersion,
  };
  if (outputPath !== undefined) out.outputPath = outputPath;
  if (contentType !== undefined) out.contentType = contentType;
  return out;
}

function cloneErrorPayload(value: unknown, field: string, eventId: string): ErrorPayload {
  if (!isRecord(value)) {
    throw new Error(`replay: invalid ${field} at ${eventId} — expected ErrorPayload object`);
  }
  const errorCode = requireNonEmptyString(
    value.errorCode,
    `${field}.errorCode`,
    eventId,
  ) as ErrorPayload['errorCode'];
  const errorClass = requireEnum(value.errorClass, ERROR_CLASSES, `${field}.errorClass`, eventId);
  const errorMessage = requireString(value.errorMessage, `${field}.errorMessage`, eventId);
  const stackRef = requireOptionalString(value.stackRef, `${field}.stackRef`, eventId);
  const out: ErrorPayload = {
    errorCode,
    errorClass,
    errorMessage,
  };
  if (stackRef !== undefined) out.stackRef = stackRef;
  return out;
}

function parseStrictSeq(eventId: unknown, runId: string, index: number): number {
  if (typeof eventId !== 'string' || eventId.length === 0) {
    throw new Error(`replay: invalid eventId at index ${index}`);
  }
  const prefix = `${runId}-`;
  if (!eventId.startsWith(prefix)) {
    throw new Error(
      `replay: eventId '${eventId}' does not match runId prefix '${prefix}'`,
    );
  }
  const seqStr = eventId.slice(prefix.length);
  if (!POSITIVE_INT_RE.test(seqStr)) {
    throw new Error(
      `replay: invalid sequence suffix in eventId '${eventId}' — expected positive integer without leading zeros`,
    );
  }
  const seq = Number(seqStr);
  if (!Number.isSafeInteger(seq) || String(seq) !== seqStr) {
    throw new Error(`replay: sequence overflow in eventId '${eventId}'`);
  }
  return seq;
}

// ─── Replay ─────────────────────────────────────────────────────────────────

/**
 * Fold an event log into a state snapshot.  Read-only — never executes
 * activity logic, never calls providers, never writes to the log.  Events
 * doc §5.2.
 *
 * Throws on:
 *   - non-array or empty event list (caller must supply at least the
 *     runCreated event to derive runId)
 *   - invalid ReplayOptions bounds or exceeded event/attempt/loop limits
 *   - first event is not runCreated or duplicate runCreated after index 0
 *   - runId mismatch, invalid/forged eventId prefix, non-safe-integer seq,
 *     or non-monotonic seq (seq <= lastSeq)
 *   - malformed event envelopes, invalid inline payloads, unknown event types,
 *     duplicate attemptId within an activity, or excessive nesting depth
 */
export function replay(events: WorkflowEvent[], options?: ReplayOptions): Snapshot {
  const maxEvents = resolvePositiveOption(options?.maxEvents, DEFAULT_MAX_EVENTS, 'maxEvents');
  const maxAttemptsPerActivity = resolvePositiveOption(
    options?.maxAttemptsPerActivity,
    DEFAULT_MAX_ATTEMPTS_PER_ACTIVITY,
    'maxAttemptsPerActivity',
  );
  const maxLoopIterations = resolvePositiveOption(
    options?.maxLoopIterations,
    DEFAULT_MAX_LOOP_ITERATIONS,
    'maxLoopIterations',
  );
  const maxCloneDepth = resolvePositiveOption(
    options?.maxCloneDepth,
    DEFAULT_MAX_CLONE_DEPTH,
    'maxCloneDepth',
    true,
  );

  if (!Array.isArray(events) || events.length === 0) {
    throw new Error('replay: cannot replay empty event log');
  }
  if (events.length > maxEvents) {
    throw new Error(`replay: event count ${events.length} exceeds maxEvents (${maxEvents})`);
  }

  const firstRaw: unknown = events[0];
  if (!isRecord(firstRaw)) {
    throw new Error('replay: malformed event at index 0');
  }
  if (firstRaw.type !== 'runCreated') {
    throw new Error(`replay: first event must be runCreated, got ${String(firstRaw.type)}`);
  }
  if (typeof firstRaw.runId !== 'string' || firstRaw.runId.length === 0) {
    throw new Error('replay: first event must carry a non-empty runId');
  }
  const runId = firstRaw.runId;
  const loopActivityPrefix = `${runId}::loop::`;

  const run: RunState = { runId, status: 'pending' };
  const nodes = new Map<string, NodeState>();
  const activities = new Map<string, ActivityState>();
  const loops = new Map<string, LoopState>();
  const outputs = new Map<string, OutputRef>();
  // Wait tracking: activityId -> open (removed on waitResolved/Deadline or terminal)
  const waitsOpen = new Set<string>();
  // Step 9 finding 3: cancel intents — first request wins.
  let runCancelIntent:
    | { cancelOriginEventId: string; requestedBy: string; reason: string }
    | undefined;
  const nodeCancelIntents = new Map<
    string,
    { cancelOriginEventId: string; requestedBy: string; reason: string }
  >();

  // O(1) auxiliary indexes to keep projection strictly linear.
  const attemptsByActivity = new Map<string, Map<string, AttemptState>>();
  const attemptByIdempotencyKey = new Map<string, AttemptState>();
  const loopIterationsById = new Map<string, Map<number, LoopIterationState>>();
  const loopNeedsSort = new Set<string>();
  const bodyActivitySets = new WeakMap<LoopIterationState, Set<string>>();
  // Active (non-terminal and not yet cancel-marked) activities for O(1) amortized cancel fan-out.
  const uncanceledOpenActivities = new Set<string>();
  const uncanceledOpenByNode = new Map<string, Set<string>>();

  let lastSeq = 0;

  function getNode(id: string): NodeState {
    let n = nodes.get(id);
    if (!n) {
      n = { nodeId: id, status: 'idle', retryCount: 0 };
      nodes.set(id, n);
    }
    return n;
  }

  function getActivity(id: string): ActivityState {
    let a = activities.get(id);
    if (!a) {
      a = { activityId: id, attempts: [], status: 'pending' };
      activities.set(id, a);
    }
    return a;
  }

  function getAttemptMap(activityId: string): Map<string, AttemptState> {
    let map = attemptsByActivity.get(activityId);
    if (!map) {
      map = new Map<string, AttemptState>();
      attemptsByActivity.set(activityId, map);
    }
    return map;
  }

  function currentAttempt(a: ActivityState): AttemptState | undefined {
    if (!a.currentAttemptId) return undefined;
    return attemptsByActivity.get(a.activityId)?.get(a.currentAttemptId);
  }

  function trackUncanceledOpen(activityId: string, ownerNodeId?: string): void {
    uncanceledOpenActivities.add(activityId);
    if (ownerNodeId !== undefined) {
      let set = uncanceledOpenByNode.get(ownerNodeId);
      if (!set) {
        set = new Set<string>();
        uncanceledOpenByNode.set(ownerNodeId, set);
      }
      set.add(activityId);
    }
  }

  function untrackUncanceledOpen(activityId: string, ownerNodeId?: string): void {
    uncanceledOpenActivities.delete(activityId);
    if (ownerNodeId !== undefined) {
      const set = uncanceledOpenByNode.get(ownerNodeId);
      if (set) {
        set.delete(activityId);
        if (set.size === 0) uncanceledOpenByNode.delete(ownerNodeId);
      }
    }
  }

  function getLoop(loopId: string): LoopState {
    let loop = loops.get(loopId);
    if (!loop) {
      loop = {
        loopId,
        status: 'running',
        iteration: 0,
        maxIterations: 0,
        iterations: [],
      };
      loops.set(loopId, loop);
    }
    return loop;
  }

  function getLoopIteration(
    loop: LoopState,
    iteration: number,
    eventId: string,
  ): LoopIterationState {
    let iterMap = loopIterationsById.get(loop.loopId);
    if (!iterMap) {
      iterMap = new Map<number, LoopIterationState>();
      loopIterationsById.set(loop.loopId, iterMap);
    }
    let it = iterMap.get(iteration);
    if (!it) {
      if (iterMap.size >= maxLoopIterations) {
        throw new Error(
          `replay: loop '${loop.loopId}' exceeds maxLoopIterations (${maxLoopIterations}) at ${eventId}`,
        );
      }
      it = { iteration, status: 'running', bodyActivityIds: [] };
      iterMap.set(iteration, it);
      const prev =
        loop.iterations.length > 0
          ? loop.iterations[loop.iterations.length - 1]
          : undefined;
      loop.iterations.push(it);
      if (prev && prev.iteration > iteration) {
        loopNeedsSort.add(loop.loopId);
      }
    }
    return it;
  }

  for (let i = 0; i < events.length; i += 1) {
    const rawEvent: unknown = events[i];
    if (!isRecord(rawEvent)) {
      throw new Error(`replay: malformed event at index ${i}`);
    }
    if (typeof rawEvent.runId !== 'string' || rawEvent.runId !== runId) {
      const idLabel =
        typeof rawEvent.eventId === 'string' && rawEvent.eventId.length > 0
          ? rawEvent.eventId
          : `index ${i}`;
      throw new Error(
        `replay: runId mismatch at ${idLabel} — log is ${runId}, event has ${String(rawEvent.runId)}`,
      );
    }
    const seq = parseStrictSeq(rawEvent.eventId, runId, i);
    const eventId = rawEvent.eventId as string;
    if (seq <= lastSeq) {
      throw new Error(
        `replay: non-monotonic event sequence at ${eventId} (seq=${seq}, lastSeq=${lastSeq})`,
      );
    }
    if (typeof rawEvent.type !== 'string' || rawEvent.type.length === 0) {
      throw new Error(`replay: invalid event type at ${eventId}`);
    }
    if (!isRecord(rawEvent.payload)) {
      throw new Error(`replay: invalid payload at ${eventId} (${rawEvent.type})`);
    }

    const e = rawEvent as unknown as WorkflowEvent;
    const rawPayload = rawEvent.payload;
    const isSpilled = isSpilledPayloadRef(rawPayload);

    switch (e.type) {
      // ─── Run lifecycle ──────────────────────────────────────────────
      case 'runCreated': {
        if (i !== 0) {
          throw new Error(
            `replay: duplicate runCreated at ${eventId} — runCreated is only permitted at index 0`,
          );
        }
        if (!isSpilled) {
          const p = rawPayload as Record<string, unknown>;
          run.workflowId = requireString(p.workflowId, 'runCreated.workflowId', eventId);
          run.revisionId = requireString(p.revisionId, 'runCreated.revisionId', eventId);
          run.initiator = requireString(p.initiator, 'runCreated.initiator', eventId);
          run.input = cloneOutputRef(p.inputRef, 'runCreated.inputRef', eventId);
          if (p.botSnapshots !== undefined) {
            run.botSnapshots = cloneSafeRecord(
              p.botSnapshots,
              maxCloneDepth,
              `runCreated.botSnapshots at ${eventId}`,
            ) as RunState['botSnapshots'];
          }
        }
        break;
      }
      case 'runStarted': {
        if (!isTerminalRunStatus(run.status)) {
          run.status = 'running';
        }
        break;
      }
      case 'runSucceeded': {
        const clonedOutput = !isSpilled
          ? cloneOutputRef(rawPayload.outputRef, 'runSucceeded.outputRef', eventId)
          : undefined;
        if (!isTerminalRunStatus(run.status)) {
          run.status = 'succeeded';
          if (clonedOutput) run.output = clonedOutput;
        }
        break;
      }
      case 'runFailed': {
        let failedNodeId: string | undefined;
        let rootCauseEventId: string | undefined;
        if (!isSpilled) {
          failedNodeId = requireNonEmptyString(
            rawPayload.failedNodeId,
            'runFailed.failedNodeId',
            eventId,
          );
          rootCauseEventId = requireNonEmptyString(
            rawPayload.rootCauseEventId,
            'runFailed.rootCauseEventId',
            eventId,
          );
        }
        if (!isTerminalRunStatus(run.status)) {
          run.status = 'failed';
          if (failedNodeId !== undefined && rootCauseEventId !== undefined) {
            run.failedNodeId = failedNodeId;
            run.rootCauseEventId = rootCauseEventId;
          }
        }
        break;
      }
      case 'runCanceled': {
        const cancelOriginEventId = !isSpilled
          ? requireNonEmptyString(
              rawPayload.cancelOriginEventId,
              'runCanceled.cancelOriginEventId',
              eventId,
            )
          : undefined;
        if (!isTerminalRunStatus(run.status)) {
          run.status = 'cancelled';
          if (cancelOriginEventId !== undefined) {
            run.cancelOriginEventId = cancelOriginEventId;
          }
        }
        break;
      }

      // ─── Node lifecycle ─────────────────────────────────────────────
      case 'nodeWaiting': {
        if (!isSpilled) {
          const nodeId = requireNonEmptyString(rawPayload.nodeId, 'nodeWaiting.nodeId', eventId);
          const n = getNode(nodeId);
          if (!isTerminalNodeStatus(n.status)) {
            n.status = 'waiting';
          }
        }
        break;
      }
      case 'nodeRetrying': {
        if (!isSpilled) {
          const nodeId = requireNonEmptyString(rawPayload.nodeId, 'nodeRetrying.nodeId', eventId);
          const n = getNode(nodeId);
          if (!isTerminalNodeStatus(n.status)) {
            n.status = 'retrying';
            n.retryCount += 1;
          }
        }
        break;
      }
      case 'nodeSucceeded': {
        if (!isSpilled) {
          const nodeId = requireNonEmptyString(rawPayload.nodeId, 'nodeSucceeded.nodeId', eventId);
          const lastActivityId = requireNonEmptyString(
            rawPayload.lastActivityId,
            'nodeSucceeded.lastActivityId',
            eventId,
          );
          const n = getNode(nodeId);
          if (!isTerminalNodeStatus(n.status)) {
            n.status = 'succeeded';
            n.activityId = lastActivityId;
          }
        }
        break;
      }
      case 'nodeFailed': {
        if (!isSpilled) {
          const nodeId = requireNonEmptyString(rawPayload.nodeId, 'nodeFailed.nodeId', eventId);
          const lastActivityId = requireNonEmptyString(
            rawPayload.lastActivityId,
            'nodeFailed.lastActivityId',
            eventId,
          );
          const errorClass = requireEnum(
            rawPayload.errorClass,
            ERROR_CLASSES,
            'nodeFailed.errorClass',
            eventId,
          );
          const n = getNode(nodeId);
          if (!isTerminalNodeStatus(n.status)) {
            n.status = 'failed';
            n.activityId = lastActivityId;
            n.errorClass = errorClass;
          }
        }
        break;
      }
      case 'nodeSkipped': {
        if (!isSpilled) {
          const nodeId = requireNonEmptyString(rawPayload.nodeId, 'nodeSkipped.nodeId', eventId);
          const conditionEventId = requireNonEmptyString(
            rawPayload.conditionEventId,
            'nodeSkipped.conditionEventId',
            eventId,
          );
          const n = getNode(nodeId);
          if (!isTerminalNodeStatus(n.status)) {
            n.status = 'skipped';
            n.conditionEventId = conditionEventId;
          }
        }
        break;
      }
      case 'nodeCanceled': {
        if (!isSpilled) {
          const nodeId = requireNonEmptyString(rawPayload.nodeId, 'nodeCanceled.nodeId', eventId);
          const cancelOriginEventId = requireNonEmptyString(
            rawPayload.cancelOriginEventId,
            'nodeCanceled.cancelOriginEventId',
            eventId,
          );
          const n = getNode(nodeId);
          if (!isTerminalNodeStatus(n.status)) {
            n.status = 'cancelled';
            n.cancelOriginEventId = cancelOriginEventId;
          }
        }
        break;
      }

      // ─── Loop lifecycle ─────────────────────────────────────────────
      case 'loopStarted': {
        if (!isSpilled) {
          const loopId = requireNonEmptyString(rawPayload.loopId, 'loopStarted.loopId', eventId);
          const maxIterations = requirePositiveSafeInt(
            rawPayload.maxIterations,
            'loopStarted.maxIterations',
            eventId,
          );
          const loop = getLoop(loopId);
          if (!isTerminalLoopStatus(loop.status)) {
            loop.status = 'running';
            loop.maxIterations = maxIterations;
          }
        }
        break;
      }
      case 'loopIterationStarted': {
        if (!isSpilled) {
          const loopId = requireNonEmptyString(
            rawPayload.loopId,
            'loopIterationStarted.loopId',
            eventId,
          );
          const iteration = requirePositiveSafeInt(
            rawPayload.iteration,
            'loopIterationStarted.iteration',
            eventId,
          );
          const loop = getLoop(loopId);
          if (!isTerminalLoopStatus(loop.status)) {
            loop.status = 'running';
            loop.iteration = Math.max(loop.iteration, iteration);
            const it = getLoopIteration(loop, iteration, eventId);
            if (it.status === 'running') {
              it.status = 'running';
            }
          }
        }
        break;
      }
      case 'loopIterationFinished': {
        if (!isSpilled) {
          const loopId = requireNonEmptyString(
            rawPayload.loopId,
            'loopIterationFinished.loopId',
            eventId,
          );
          const iteration = requirePositiveSafeInt(
            rawPayload.iteration,
            'loopIterationFinished.iteration',
            eventId,
          );
          const resolution = requireEnum(
            rawPayload.resolution,
            LOOP_ITER_RESOLUTIONS,
            'loopIterationFinished.resolution',
            eventId,
          );
          const decisionActivityId = requireNonEmptyString(
            rawPayload.decisionActivityId,
            'loopIterationFinished.decisionActivityId',
            eventId,
          );
          const waitResolvedEventId = requireNonEmptyString(
            rawPayload.waitResolvedEventId,
            'loopIterationFinished.waitResolvedEventId',
            eventId,
          );
          const by = requireString(rawPayload.by, 'loopIterationFinished.by', eventId);
          const comment = requireOptionalString(
            rawPayload.comment,
            'loopIterationFinished.comment',
            eventId,
          );
          const timedOut = requireOptionalBoolean(
            rawPayload.timedOut,
            'loopIterationFinished.timedOut',
            eventId,
          );

          const loop = getLoop(loopId);
          if (!isTerminalLoopStatus(loop.status)) {
            loop.iteration = Math.max(loop.iteration, iteration);
            const it = getLoopIteration(loop, iteration, eventId);
            if (it.status === 'running') {
              it.status = resolution;
              it.decisionActivityId = decisionActivityId;
              it.waitResolvedEventId = waitResolvedEventId;
              it.decisionBy = by;
              it.decisionComment = comment;
              it.timedOut = timedOut;
            }
          }
        }
        break;
      }
      case 'loopFinished': {
        if (!isSpilled) {
          const loopId = requireNonEmptyString(rawPayload.loopId, 'loopFinished.loopId', eventId);
          const finalIteration = requirePositiveSafeInt(
            rawPayload.finalIteration,
            'loopFinished.finalIteration',
            eventId,
          );
          const resolution = requireEnum(
            rawPayload.resolution,
            LOOP_FINISH_RESOLUTIONS,
            'loopFinished.resolution',
            eventId,
          );
          const outputRef =
            rawPayload.outputRef !== undefined
              ? cloneOutputRef(rawPayload.outputRef, 'loopFinished.outputRef', eventId)
              : undefined;
          const errorCode = requireOptionalString(
            rawPayload.errorCode,
            'loopFinished.errorCode',
            eventId,
          );
          const errorClass =
            rawPayload.errorClass !== undefined
              ? requireEnum(
                  rawPayload.errorClass,
                  ERROR_CLASSES,
                  'loopFinished.errorClass',
                  eventId,
                )
              : undefined;

          const loop = getLoop(loopId);
          if (!isTerminalLoopStatus(loop.status)) {
            loop.iteration = finalIteration;
            loop.status =
              resolution === 'approved'
                ? 'succeeded'
                : resolution === 'cancelled'
                  ? 'cancelled'
                  : 'failed';
            loop.output = outputRef;
            loop.errorCode = errorCode;
            loop.errorClass = errorClass;
            if (outputRef) {
              outputs.set(
                workActivityId(runId, loopId),
                cloneOutputRef(outputRef, 'loopFinished.outputRef', eventId),
              );
            }
            // Close every still-running iteration when the loop finishes
            // non-successfully so no ghost 'running' iterations linger.
            if (loop.status !== 'succeeded') {
              const closedStatus = resolution === 'cancelled' ? 'cancelled' : 'failed';
              for (const it of loop.iterations) {
                if (it.status === 'running') {
                  it.status = closedStatus;
                }
              }
            }
          }
        }
        break;
      }

      // ─── Scheduling ─────────────────────────────────────────────────
      case 'conditionEvaluated': {
        if (!isSpilled) {
          const nodeId = requireNonEmptyString(
            rawPayload.nodeId,
            'conditionEvaluated.nodeId',
            eventId,
          );
          const n = getNode(nodeId);
          if (!isTerminalNodeStatus(n.status)) {
            n.conditionEventId = eventId;
          }
        }
        break;
      }
      case 'attemptCreated': {
        if (!isSpilled) {
          const nodeId = requireNonEmptyString(rawPayload.nodeId, 'attemptCreated.nodeId', eventId);
          const activityId = requireNonEmptyString(
            rawPayload.activityId,
            'attemptCreated.activityId',
            eventId,
          );
          const attemptId = requireNonEmptyString(
            rawPayload.attemptId,
            'attemptCreated.attemptId',
            eventId,
          );
          const attemptNumber = requirePositiveSafeInt(
            rawPayload.attemptNumber,
            'attemptCreated.attemptNumber',
            eventId,
          );
          const inputRef = cloneOutputRef(rawPayload.inputRef, 'attemptCreated.inputRef', eventId);

          const a = getActivity(activityId);
          const attemptMap = getAttemptMap(activityId);
          if (attemptMap.has(attemptId)) {
            throw new Error(
              `replay: duplicate attemptId '${attemptId}' for activity '${activityId}' at ${eventId}`,
            );
          }
          if (a.attempts.length >= maxAttemptsPerActivity) {
            throw new Error(
              `replay: activity '${activityId}' exceeds maxAttemptsPerActivity (${maxAttemptsPerActivity}) at ${eventId}`,
            );
          }

          if (a.ownerNodeId !== undefined && a.ownerNodeId !== nodeId) {
            untrackUncanceledOpen(activityId, a.ownerNodeId);
          }

          const newAttempt: AttemptState = {
            attemptId,
            attemptNumber,
            inputRef,
            status: 'pending',
          };
          a.attempts.push(newAttempt);
          attemptMap.set(attemptId, newAttempt);
          a.currentAttemptId = attemptId;
          a.status = 'pending';
          a.ownerNodeId = nodeId;
          trackUncanceledOpen(activityId, nodeId);

          // Anchored loop-body attribution: `${runId}::loop::<loopId>.<iter>::...`
          if (activityId.startsWith(loopActivityPrefix)) {
            const rest = activityId.slice(loopActivityPrefix.length);
            const sepIdx = rest.indexOf('::');
            if (sepIdx > 0) {
              const loopSegment = rest.slice(0, sepIdx);
              const dotIdx = loopSegment.lastIndexOf('.');
              if (dotIdx > 0) {
                const parsedLoopId = loopSegment.slice(0, dotIdx);
                const parsedIterStr = loopSegment.slice(dotIdx + 1);
                if (POSITIVE_INT_RE.test(parsedIterStr)) {
                  const parsedIter = Number(parsedIterStr);
                  const loop = loops.get(parsedLoopId);
                  if (
                    loop &&
                    !isTerminalLoopStatus(loop.status) &&
                    loop.iteration === parsedIter
                  ) {
                    const it = loopIterationsById.get(parsedLoopId)?.get(parsedIter);
                    if (it) {
                      let seen = bodyActivitySets.get(it);
                      if (!seen) {
                        seen = new Set<string>();
                        bodyActivitySets.set(it, seen);
                      }
                      if (!seen.has(activityId)) {
                        seen.add(activityId);
                        it.bodyActivityIds.push(activityId);
                      }
                    }
                  }
                }
              }
            }
          }

          const n = getNode(nodeId);
          if (!isTerminalNodeStatus(n.status)) {
            n.activityId = activityId;
            if (attemptNumber === 1 && n.status === 'idle') {
              n.status = 'triggered';
            }
          }
        }
        break;
      }
      case 'leaseSigned': {
        if (!isSpilled) {
          const activityId = requireNonEmptyString(
            rawPayload.activityId,
            'leaseSigned.activityId',
            eventId,
          );
          const attemptId = requireNonEmptyString(
            rawPayload.attemptId,
            'leaseSigned.attemptId',
            eventId,
          );
          const leaseId = requireNonEmptyString(rawPayload.leaseId, 'leaseSigned.leaseId', eventId);
          const timeoutMs = requirePositiveSafeInt(
            rawPayload.timeoutMs,
            'leaseSigned.timeoutMs',
            eventId,
          );
          const maxOutputBytes = requirePositiveSafeInt(
            rawPayload.maxOutputBytes,
            'leaseSigned.maxOutputBytes',
            eventId,
          );
          const at = attemptsByActivity.get(activityId)?.get(attemptId);
          if (at && !isTerminalAttemptStatus(at.status)) {
            at.leaseId = leaseId;
            at.timeoutMs = timeoutMs;
            at.maxOutputBytes = maxOutputBytes;
          }
        }
        break;
      }
      case 'backoffScheduled': {
        if (!isSpilled) {
          const nodeId = requireNonEmptyString(
            rawPayload.nodeId,
            'backoffScheduled.nodeId',
            eventId,
          );
          const nextAttemptAt = requirePositiveSafeInt(
            rawPayload.nextAttemptAt,
            'backoffScheduled.nextAttemptAt',
            eventId,
          );
          const n = getNode(nodeId);
          if (!isTerminalNodeStatus(n.status)) {
            n.nextAttemptAt = nextAttemptAt;
          }
        }
        break;
      }
      case 'backoffElapsed': {
        if (!isSpilled) {
          const nodeId = requireNonEmptyString(rawPayload.nodeId, 'backoffElapsed.nodeId', eventId);
          const n = getNode(nodeId);
          if (!isTerminalNodeStatus(n.status)) {
            n.nextAttemptAt = undefined;
          }
        }
        break;
      }

      // ─── Side effect ────────────────────────────────────────────────
      case 'effectAttempted': {
        if (!isSpilled) {
          const activityId = requireNonEmptyString(
            rawPayload.activityId,
            'effectAttempted.activityId',
            eventId,
          );
          const attemptId = requireNonEmptyString(
            rawPayload.attemptId,
            'effectAttempted.attemptId',
            eventId,
          );
          const idempotencyKey = requireNonEmptyString(
            rawPayload.idempotencyKey,
            'effectAttempted.idempotencyKey',
            eventId,
          );
          const inputHash = requireNonEmptyString(
            rawPayload.inputHash,
            'effectAttempted.inputHash',
            eventId,
          );
          const idempotencyTtlMs = requirePositiveSafeInt(
            rawPayload.idempotencyTtlMs,
            'effectAttempted.idempotencyTtlMs',
            eventId,
          );
          const provider = requireString(rawPayload.provider, 'effectAttempted.provider', eventId);
          const attemptedAtMs = requireFiniteNumber(
            rawEvent.timestamp,
            'effectAttempted.timestamp',
            eventId,
          );

          const a = activities.get(activityId);
          const at = attemptsByActivity.get(activityId)?.get(attemptId);
          if (a && at && at.attemptId === a.currentAttemptId && !isTerminalAttemptStatus(at.status)) {
            at.effectAttempted = {
              idempotencyKey,
              inputHash,
              idempotencyTtlMs,
              provider,
              attemptedAtEventId: eventId,
              attemptedAtMs,
            };
            at.status = 'effectAttempting';
            a.status = 'effectAttempting';
            if (!attemptByIdempotencyKey.has(idempotencyKey)) {
              attemptByIdempotencyKey.set(idempotencyKey, at);
            }
          }
        }
        break;
      }
      case 'activitySucceeded': {
        if (!isSpilled) {
          const activityId = requireNonEmptyString(
            rawPayload.activityId,
            'activitySucceeded.activityId',
            eventId,
          );
          const attemptId = requireNonEmptyString(
            rawPayload.attemptId,
            'activitySucceeded.attemptId',
            eventId,
          );
          const outputRef = cloneOutputRef(
            rawPayload.outputRef,
            'activitySucceeded.outputRef',
            eventId,
          );
          const externalRefs =
            rawPayload.externalRefs !== undefined
              ? cloneSafeRecord(
                  rawPayload.externalRefs,
                  maxCloneDepth,
                  `activitySucceeded.externalRefs at ${eventId}`,
                )
              : undefined;

          const a = activities.get(activityId);
          const at = attemptsByActivity.get(activityId)?.get(attemptId);
          if (a && at && !isTerminalAttemptStatus(at.status)) {
            at.status = 'succeeded';
            at.output = outputRef;
            at.externalRefs = externalRefs;
            if (at.attemptId === a.currentAttemptId) {
              a.status = 'succeeded';
              outputs.set(
                activityId,
                cloneOutputRef(outputRef, 'activitySucceeded.outputRef', eventId),
              );
              waitsOpen.delete(activityId);
              untrackUncanceledOpen(activityId, a.ownerNodeId);
            }
          }
        }
        break;
      }
      case 'activityFailed': {
        if (!isSpilled) {
          const activityId = requireNonEmptyString(
            rawPayload.activityId,
            'activityFailed.activityId',
            eventId,
          );
          const attemptId = requireNonEmptyString(
            rawPayload.attemptId,
            'activityFailed.attemptId',
            eventId,
          );
          const error = cloneErrorPayload(rawPayload.error, 'activityFailed.error', eventId);

          const a = activities.get(activityId);
          const at = attemptsByActivity.get(activityId)?.get(attemptId);
          if (a && at && !isTerminalAttemptStatus(at.status)) {
            at.status = 'failed';
            at.error = error;
            if (at.attemptId === a.currentAttemptId) {
              a.status = 'failed';
              waitsOpen.delete(activityId);
              untrackUncanceledOpen(activityId, a.ownerNodeId);
            }
          }
        }
        break;
      }
      case 'activityTimedOut': {
        if (!isSpilled) {
          const activityId = requireNonEmptyString(
            rawPayload.activityId,
            'activityTimedOut.activityId',
            eventId,
          );
          const attemptId = requireNonEmptyString(
            rawPayload.attemptId,
            'activityTimedOut.attemptId',
            eventId,
          );
          const runningMs = requireNonNegativeSafeInt(
            rawPayload.runningMs,
            'activityTimedOut.runningMs',
            eventId,
          );

          const a = activities.get(activityId);
          const at = attemptsByActivity.get(activityId)?.get(attemptId);
          if (a && at && !isTerminalAttemptStatus(at.status)) {
            at.status = 'timedOut';
            at.runningMs = runningMs;
            if (at.attemptId === a.currentAttemptId) {
              a.status = 'timedOut';
              waitsOpen.delete(activityId);
              untrackUncanceledOpen(activityId, a.ownerNodeId);
            }
          }
        }
        break;
      }
      case 'activityRunning': {
        if (!isSpilled) {
          const activityId = requireNonEmptyString(
            rawPayload.activityId,
            'activityRunning.activityId',
            eventId,
          );
          const attemptId = requireNonEmptyString(
            rawPayload.attemptId,
            'activityRunning.attemptId',
            eventId,
          );

          const a = activities.get(activityId);
          const at = attemptsByActivity.get(activityId)?.get(attemptId);
          if (a && at && !isTerminalAttemptStatus(at.status)) {
            at.status = 'running';
            if (at.attemptId === a.currentAttemptId) {
              a.status = 'running';
              // Project node.status from triggered/retrying → running when
              // the current attempt's worker actually starts work.
              if (a.ownerNodeId) {
                const n = getNode(a.ownerNodeId);
                if (n.status === 'triggered' || n.status === 'retrying') {
                  n.status = 'running';
                }
              }
            }
          }
        }
        break;
      }
      case 'activityWaiting': {
        if (!isSpilled) {
          const activityId = requireNonEmptyString(
            rawPayload.activityId,
            'activityWaiting.activityId',
            eventId,
          );
          const a = activities.get(activityId);
          const at = a ? currentAttempt(a) : undefined;
          if (a && at && !isTerminalAttemptStatus(at.status)) {
            at.status = 'waiting';
            a.status = 'waiting';
          }
        }
        break;
      }
      case 'activityCanceled': {
        if (!isSpilled) {
          const activityId = requireNonEmptyString(
            rawPayload.activityId,
            'activityCanceled.activityId',
            eventId,
          );
          const attemptId = requireNonEmptyString(
            rawPayload.attemptId,
            'activityCanceled.attemptId',
            eventId,
          );
          const cancelOriginEventId = requireNonEmptyString(
            rawPayload.cancelOriginEventId,
            'activityCanceled.cancelOriginEventId',
            eventId,
          );

          const a = activities.get(activityId);
          const at = attemptsByActivity.get(activityId)?.get(attemptId);
          if (a && at && !isTerminalAttemptStatus(at.status)) {
            at.status = 'cancelled';
            at.cancelOriginEventId = cancelOriginEventId;
            if (at.attemptId === a.currentAttemptId) {
              a.status = 'cancelled';
              waitsOpen.delete(activityId);
              untrackUncanceledOpen(activityId, a.ownerNodeId);
            }
          }
        }
        break;
      }

      // ─── Wait ───────────────────────────────────────────────────────
      case 'waitCreated': {
        if (!isSpilled) {
          const activityId = requireNonEmptyString(
            rawPayload.activityId,
            'waitCreated.activityId',
            eventId,
          );
          const waitKind = requireEnum(
            rawPayload.waitKind,
            WAIT_KINDS,
            'waitCreated.waitKind',
            eventId,
          );
          const deadlineAt = requireOptionalFiniteNumber(
            rawPayload.deadlineAt,
            'waitCreated.deadlineAt',
            eventId,
          );
          const prompt = requireOptionalString(rawPayload.prompt, 'waitCreated.prompt', eventId);
          const promptRef =
            rawPayload.promptRef !== undefined
              ? cloneOutputRef(rawPayload.promptRef, 'waitCreated.promptRef', eventId)
              : undefined;
          const promptPreview = requireOptionalString(
            rawPayload.promptPreview,
            'waitCreated.promptPreview',
            eventId,
          );
          const onTimeout =
            rawPayload.onTimeout !== undefined
              ? requireEnum(
                  rawPayload.onTimeout,
                  WAIT_ON_TIMEOUT,
                  'waitCreated.onTimeout',
                  eventId,
                )
              : undefined;

          const act = activities.get(activityId);
          const at = act ? currentAttempt(act) : undefined;
          if (!at || !isTerminalAttemptStatus(at.status)) {
            if (!at?.wait?.resolution) {
              waitsOpen.add(activityId);
            }
            if (at && !at.wait) {
              at.wait = {
                waitKind,
                deadlineAt,
                prompt,
                promptRef,
                promptPreview,
                onTimeout,
              };
            }
          }
        }
        break;
      }
      case 'waitResolved': {
        if (!isSpilled) {
          const activityId = requireNonEmptyString(
            rawPayload.activityId,
            'waitResolved.activityId',
            eventId,
          );
          const resolution = requireEnum(
            rawPayload.resolution,
            WAIT_RESOLUTIONS,
            'waitResolved.resolution',
            eventId,
          );
          const by = requireString(rawPayload.by, 'waitResolved.by', eventId);
          const comment = requireOptionalString(
            rawPayload.comment,
            'waitResolved.comment',
            eventId,
          );

          const act = activities.get(activityId);
          const at = act ? currentAttempt(act) : undefined;
          if (!at || !isTerminalAttemptStatus(at.status)) {
            waitsOpen.delete(activityId);
            // First resolution wins.
            if (at && at.wait && !at.wait.resolution) {
              at.wait.resolution = {
                kind: 'resolved',
                resolution,
                by,
                comment,
                eventId,
              };
            }
          }
        }
        break;
      }
      case 'waitDeadlineExceeded': {
        if (!isSpilled) {
          const activityId = requireNonEmptyString(
            rawPayload.activityId,
            'waitDeadlineExceeded.activityId',
            eventId,
          );
          const deadlineAt = requireFiniteNumber(
            rawPayload.deadlineAt,
            'waitDeadlineExceeded.deadlineAt',
            eventId,
          );
          const exceededAtMs = requireFiniteNumber(
            rawPayload.exceededAtMs,
            'waitDeadlineExceeded.exceededAtMs',
            eventId,
          );

          const act = activities.get(activityId);
          const at = act ? currentAttempt(act) : undefined;
          if (!at || !isTerminalAttemptStatus(at.status)) {
            waitsOpen.delete(activityId);
            // First resolution wins.
            if (at && at.wait && !at.wait.resolution) {
              at.wait.resolution = {
                kind: 'deadlineExceeded',
                deadlineAt,
                exceededAtMs,
                eventId,
              };
            }
          }
        }
        break;
      }

      // ─── Control ────────────────────────────────────────────────────
      case 'cancelRequested': {
        if (!isSpilled) {
          if (!isRecord(rawPayload.target)) {
            throw new Error(`replay: invalid cancelRequested.target at ${eventId}`);
          }
          const by = requireString(rawPayload.by, 'cancelRequested.by', eventId);
          const reason = requireString(rawPayload.reason, 'cancelRequested.reason', eventId);
          const target = rawPayload.target;

          const markActivity = (act: ActivityState) => {
            const at = currentAttempt(act);
            if (!at) return;
            if (isTerminalAttemptStatus(at.status)) return;
            if (at.cancelRequest) return;
            at.cancelRequest = {
              cancelOriginEventId: eventId,
              requestedBy: by,
              reason,
              delivered: false,
            };
            untrackUncanceledOpen(act.activityId, act.ownerNodeId);
          };

          switch (target.kind) {
            case 'activity': {
              const targetActivityId = requireNonEmptyString(
                target.activityId,
                'cancelRequested.target.activityId',
                eventId,
              );
              const act = activities.get(targetActivityId);
              if (act) markActivity(act);
              break;
            }
            case 'node': {
              const nodeId = requireNonEmptyString(
                target.nodeId,
                'cancelRequested.target.nodeId',
                eventId,
              );
              if (!nodeCancelIntents.has(nodeId)) {
                nodeCancelIntents.set(nodeId, {
                  cancelOriginEventId: eventId,
                  requestedBy: by,
                  reason,
                });
              }
              const openForNode = uncanceledOpenByNode.get(nodeId);
              if (openForNode) {
                for (const aid of [...openForNode]) {
                  const act = activities.get(aid);
                  if (act) markActivity(act);
                }
              }
              break;
            }
            case 'run': {
              requireNonEmptyString(target.runId, 'cancelRequested.target.runId', eventId);
              if (!runCancelIntent) {
                runCancelIntent = {
                  cancelOriginEventId: eventId,
                  requestedBy: by,
                  reason,
                };
              }
              for (const aid of [...uncanceledOpenActivities]) {
                const act = activities.get(aid);
                if (act) markActivity(act);
              }
              break;
            }
            default: {
              throw new Error(
                `replay: invalid cancelRequested.target.kind '${String(target.kind)}' at ${eventId}`,
              );
            }
          }
        }
        break;
      }
      case 'cancelDelivered': {
        if (!isSpilled) {
          const activityId = requireNonEmptyString(
            rawPayload.activityId,
            'cancelDelivered.activityId',
            eventId,
          );
          const act = activities.get(activityId);
          const at = act ? currentAttempt(act) : undefined;
          if (at?.cancelRequest && !isTerminalAttemptStatus(at.status)) {
            at.cancelRequest.delivered = true;
          }
        }
        break;
      }

      // ─── System / Recovery ──────────────────────────────────────────
      case 'workerLost':
      case 'resumeStarted': {
        void (e as WorkerLostEvent | ResumeStartedEvent);
        break;
      }
      case 'reconcileResult': {
        if (!isSpilled) {
          const activityId = requireNonEmptyString(
            rawPayload.activityId,
            'reconcileResult.activityId',
            eventId,
          );
          const idempotencyKey = requireNonEmptyString(
            rawPayload.idempotencyKey,
            'reconcileResult.idempotencyKey',
            eventId,
          );
          const decision = requireEnum(
            rawPayload.decision,
            RECONCILE_DECISIONS,
            'reconcileResult.decision',
            eventId,
          );
          const capability = requireEnum(
            rawPayload.capability,
            RECONCILE_CAPABILITIES,
            'reconcileResult.capability',
            eventId,
          );
          const evidence = cloneSafeRecord(
            rawPayload.evidence,
            maxCloneDepth,
            `reconcileResult.evidence at ${eventId}`,
          );

          const at = attemptByIdempotencyKey.get(idempotencyKey);
          if (at) {
            const ownedAttempt = attemptsByActivity.get(activityId)?.get(at.attemptId);
            if (ownedAttempt !== at) {
              throw new Error(
                `replay: reconcileResult activityId '${activityId}' does not own attempt '${at.attemptId}' at ${eventId}`,
              );
            }
          }
          // `replayed` means the journal already contains the terminal event;
          // it is metadata about that terminal, not a state transition.
          if (
            at &&
            (!isTerminalAttemptStatus(at.status) || decision === 'replayed')
          ) {
            at.latestReconcileResult = {
              decision,
              capability,
              evidence,
              eventId,
            };
          }
        }
        break;
      }

      default: {
        const _exhaustive: never = e;
        void _exhaustive;
        throw new Error(
          `replay: unknown event type '${String((rawEvent as { type?: unknown }).type)}' at ${eventId}`,
        );
      }
    }

    lastSeq = seq;
  }

  for (const loopId of loopNeedsSort) {
    const loop = loops.get(loopId);
    if (loop) {
      loop.iterations.sort((a, b) => a.iteration - b.iteration);
    }
  }

  // ─── Compute dangling sets ────────────────────────────────────────────
  const danglingActivities: string[] = [];
  const danglingEffectAttempted: string[] = [];
  const danglingWaitResolutions: string[] = [];
  const danglingCancels: string[] = [];
  for (const a of activities.values()) {
    const latest = a.attempts.length > 0 ? a.attempts[a.attempts.length - 1] : undefined;
    if (!latest) continue;
    if (!isTerminalAttemptStatus(latest.status)) {
      danglingActivities.push(a.activityId);
      if (latest.effectAttempted) {
        danglingEffectAttempted.push(a.activityId);
      }
      // Cancel takes precedence over wait resolution recovery — keep the
      // two queues strictly disjoint as documented on Snapshot.
      if (latest.wait?.resolution && !latest.cancelRequest) {
        danglingWaitResolutions.push(a.activityId);
      }
      if (latest.cancelRequest) {
        danglingCancels.push(a.activityId);
      }
    }
  }

  const danglingWaits = Array.from(waitsOpen);

  // Drop intents once the entity reaches any terminal state.
  const cancelledRunIntent = isTerminalRunStatus(run.status)
    ? undefined
    : runCancelIntent;
  const cancelledNodeIntents = new Map<
    string,
    { cancelOriginEventId: string; requestedBy: string; reason: string }
  >();
  for (const [nodeId, intent] of nodeCancelIntents) {
    const node = nodes.get(nodeId);
    if (node && isTerminalNodeStatus(node.status)) continue;
    cancelledNodeIntents.set(nodeId, intent);
  }

  return {
    run,
    nodes,
    activities,
    loops,
    outputs,
    lastSeq,
    danglingActivities,
    danglingEffectAttempted,
    danglingWaitResolutions,
    danglingCancels,
    danglingWaits,
    cancelledRunIntent,
    cancelledNodeIntents,
  };
}
