import { z } from 'zod';

import {
  assertScheduleAuthorityAvailable,
  authoritativeCreateFor,
  computeNextRun,
  computeRunPlan,
  getRuntimeTask,
  normalizeTopicTitle,
  parseSchedule,
} from '../../core/scheduler.js';
import {
  canonicalScheduleInput,
  createTask,
  IdempotencyConflictError,
} from '../../services/schedule-store.js';
import { computeInputHash } from '../../utils/canonical-input-hash.js';
import type { ParsedSchedule, ScheduleExecutionPosition } from '../../types.js';
import type { ProviderReconciler } from '../shared/provider-reconciler.js';
import { PROVIDER_TTL_MS } from '../shared/provider-reconciler.js';
import type { SideEffectingExecutor } from './types.js';

export type ScheduleInput = {
  name: string;
  schedule: string;
  /** Pre-resolved schedule (parser output). Host preparation derives it when
   *  omitted; the frozen sidecar always contains it so recovery never reparses
   *  relative schedules (`30m`, `2h`, `明天9:00`). */
  parsed: ParsedSchedule;
  prompt: string;
  workingDir: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  rootMessageId?: string;
  scope?: 'thread' | 'chat';
  executionPosition?: ScheduleExecutionPosition;
  /** First-message template for non-silent new-topic/task runs. Supports
   * `{{date}}`, signed day offsets, and `{{owner}}`. */
  topicTitle?: string;
  larkAppId?: string;
  /** Run initiator's open_id, only materializable as the exact
   *  `{ "$ref": "context.initiatorOpenId" }` binding (template-bindings
   *  policy). Stamped onto the task so scheduled turns authenticate as the
   *  workflow initiator; omitted for ownerless templates. */
  ownerOpenId?: string;
  /** `repeat.completed` is intentionally absent — it's a runtime counter
   *  and must not be part of canonical input.  See schedule-store
   *  canonicalScheduleInput. */
  repeat?: { times: number | null };
  deliver?: 'origin' | 'local' | 'new-topic';
  /** Silent fires: no "task started" banner; the spawned turn suppresses
   *  daemon-initiated group output and the model decides whether to send. */
  silent?: boolean;
  /** `--follow-active`: re-resolve the landing topic at every fire (see
   *  ScheduledTask.followActive). Requires executionPosition 'topic'. */
  followActive?: boolean;
};

export type ScheduleOutput = {
  taskId: string;
};

const ParsedScheduleSchema = z.object({
  kind: z.enum(['once', 'interval', 'cron']),
  runAt: z.string().optional(),
  minutes: z.number().optional(),
  expr: z.string().optional(),
  display: z.string(),
});

const ScheduleInputSchema = z.object({
  name: z.string().min(1),
  schedule: z.string().min(1),
  parsed: ParsedScheduleSchema.optional(),
  prompt: z.string().min(1),
  workingDir: z.string().min(1),
  chatId: z.string().min(1),
  // Optional only for legacy v2 definitions; v3 DAG validation requires the
  // exact context.chatType binding.
  chatType: z.enum(['group', 'p2p']).optional(),
  rootMessageId: z.string().optional(),
  scope: z.enum(['thread', 'chat']).optional(),
  executionPosition: z.enum(['top-level', 'topic', 'new-topic', 'task']).optional(),
  topicTitle: z.string().max(200).optional(),
  larkAppId: z.string().optional(),
  ownerOpenId: z.string().optional(),
  repeat: z.object({ times: z.number().int().positive().nullable() }).optional(),
  deliver: z.enum(['origin', 'local', 'new-topic']).optional(),
  silent: z.boolean().optional(),
  followActive: z.boolean().optional(),
});

export function parseScheduleInput(input: unknown): ScheduleInput {
  const parsed = ScheduleInputSchema.parse(input);
  const value = {
    ...parsed,
    chatType: parsed.chatType ?? 'group',
    executionPosition: parsed.executionPosition
      ?? (parsed.deliver === 'new-topic'
        ? 'new-topic' as const
        : parsed.scope === 'chat' ? 'top-level' as const : parsed.rootMessageId ? 'topic' as const : undefined),
    topicTitle: parsed.topicTitle?.trim() || undefined,
    scope: parsed.scope ?? (parsed.deliver === 'new-topic' ? 'chat' as const : undefined),
    deliver: parsed.deliver === 'local' ? 'local' as const : 'origin' as const,
    // Raw authored/Saved Workflow input derives relative time exactly once at
    // host preparation. Re-validation receives the already-frozen `parsed`
    // sidecar value and therefore never reinterprets "30m" after a restart.
    parsed: parsed.parsed ?? parseSchedule(parsed.schedule),
  };
  if (value.parsed.kind === 'once') {
    if (!value.parsed.runAt || !Number.isFinite(Date.parse(value.parsed.runAt))) {
      throw new Error('one-shot schedule must contain a valid runAt timestamp');
    }
  } else if (value.parsed.kind === 'interval') {
    if (!Number.isSafeInteger(value.parsed.minutes) || (value.parsed.minutes ?? 0) < 1) {
      throw new Error('interval schedule minutes must be a positive integer');
    }
  } else if (!value.parsed.expr || computeNextRun(value.parsed) === null) {
    throw new Error('cron schedule must have a valid future occurrence');
  }
  return value;
}

/**
 * `botmux-schedule` hostExecutor.  Calls `schedule-store.createTask`
 * passing the runtime-derived `idempotencyKey` as the deterministic
 * task id; create-or-return-identical semantics come from the host
 * authority where the daemon has enrolled the bot, else from the store
 * (Step 5).  Not `scheduler.addTask`: it normalizes scope/position, and
 * the stored row must keep the frozen input's canonical hash.
 *
 * Provider TTL is effectively infinite for schedule (the task entry
 * lives until removed), so dangling effectAttempted reconcile uses
 * readOnlyLookup (`getRuntimeTask(idempotencyKey)`) — no TTL boundary.
 */
export const botmuxScheduleExecutor: SideEffectingExecutor<ScheduleInput, ScheduleOutput> = {
  provider: 'botmux-schedule',
  idempotencyTtlMs: PROVIDER_TTL_MS['botmux-schedule'],

  canonicalInput(input) {
    return canonicalScheduleInput(input);
  },

  validateBeforeIntent(input, nowMs) {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
      return {
        ok: false,
        errorCode: 'HOST_SCHEDULE_CLOCK_INVALID',
        message: 'host clock evidence is invalid; freeze a fresh schedule attempt',
      };
    }
    if (input.deliver === 'local') {
      return {
        ok: false,
        errorCode: 'HOST_SCHEDULE_LOCAL_DELIVERY_UNSUPPORTED',
        message: 'v3 schedule host does not support deliver=local in P0',
      };
    }
    if (input.executionPosition === 'topic' && !input.rootMessageId) {
      return {
        ok: false,
        errorCode: 'HOST_SCHEDULE_TOPIC_ROOT_REQUIRED',
        message: 'topic execution requires rootMessageId',
      };
    }
    if (input.executionPosition === 'task' && input.rootMessageId) {
      return {
        ok: false,
        errorCode: 'HOST_SCHEDULE_TASK_ROOT_FORBIDDEN',
        message: 'task execution runs in its own session and must not carry rootMessageId',
      };
    }
    if (input.followActive === true && input.executionPosition !== 'topic') {
      return {
        ok: false,
        errorCode: 'HOST_SCHEDULE_FOLLOW_ACTIVE_REQUIRES_TOPIC',
        message: 'followActive requires executionPosition topic',
      };
    }
    try {
      normalizeTopicTitle(input.topicTitle, {
        executionPosition: input.executionPosition,
        rootMessageId: input.rootMessageId,
        silent: input.silent,
        ownerOpenId: input.ownerOpenId,
      });
    } catch (error) {
      return {
        ok: false,
        errorCode: 'HOST_SCHEDULE_TOPIC_TITLE_INVALID',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (input.parsed.kind !== 'once') return { ok: true };
    const runAtMs = input.parsed.runAt ? Date.parse(input.parsed.runAt) : Number.NaN;
    // Keep exactly the scheduler's two-minute one-shot catch-up window. Once
    // this payload falls outside it, creating the task would report success
    // while computeNextRun() can never schedule it.
    if (!Number.isFinite(runAtMs) || runAtMs < nowMs - 120_000) {
      return {
        ok: false,
        errorCode: 'HOST_SCHEDULE_APPROVAL_STALE',
        message: 'approved one-shot schedule is stale; retry to freeze and approve a fresh runAt',
      };
    }
    return { ok: true };
  },

  async invoke(input, idempotencyKey) {
    const task = createTask({
      id: idempotencyKey,
      name: input.name,
      schedule: input.schedule,
      parsed: input.parsed,
      prompt: input.prompt,
      workingDir: input.workingDir,
      chatId: input.chatId,
      chatType: input.chatType,
      rootMessageId: input.rootMessageId,
      scope: input.scope,
      executionPosition: input.executionPosition,
      topicTitle: normalizeTopicTitle(input.topicTitle, {
        executionPosition: input.executionPosition,
        rootMessageId: input.rootMessageId,
        silent: input.silent,
        ownerOpenId: input.ownerOpenId,
      }),
      larkAppId: input.larkAppId,
      owner: input.ownerOpenId ? { kind: 'human', openId: input.ownerOpenId } : { kind: 'ownerless' },
      ...computeRunPlan(input.parsed),
      repeat: input.repeat ? { times: input.repeat.times, completed: 0 } : undefined,
      deliver: input.deliver,
      silent: input.silent,
      followActive: input.followActive === true ? true : undefined,
    }, authoritativeCreateFor(input.larkAppId));
    return {
      output: { taskId: task.id },
      externalRefs: { taskId: task.id },
    };
  },

  classifyError(err) {
    if (err instanceof IdempotencyConflictError) {
      return {
        errorCode: 'IdempotencyConflict',
        errorClass: 'fatal',
        errorMessage: err.message,
      };
    }
    if (err instanceof Error && err.message.startsWith('schedule_authority_store_unavailable')) {
      return {
        errorCode: 'ScheduleAuthorityUnavailable',
        errorClass: 'retryable',
        errorMessage: err.message,
      };
    }
    return null;
  },
};

export const botmuxScheduleReconciler: ProviderReconciler = {
  provider: 'botmux-schedule',

  // v3 supplies its verified frozen input and requires exact body matching.
  canonicalInput(input) {
    return botmuxScheduleExecutor.canonicalInput(input as ScheduleInput);
  },

  async readOnlyLookup(idempotencyKey, input) {
    // Address the OWNING bot from the frozen input's larkAppId (same routing
    // createTask used): its authority row once enrolled, else its per-bot
    // file — a zero-arg lookup would
    // depend on a process-global scope that non-daemon v3 runs (cli-run /
    // goal-cli resume & reconciliation) never bind. A malformed input falls
    // through to the existing validation path below instead of failing here.
    let inputAppId: string | undefined;
    if (input !== undefined) {
      try { inputAppId = parseScheduleInput(input).larkAppId; } catch { /* validated below */ }
    }
    // Unavailable authority must not look like "row absent" (permanent lookup-miss block); throwing is classified retryable by classifyError.
    assertScheduleAuthorityAvailable();
    const task = getRuntimeTask(idempotencyKey, inputAppId);
    if (!task) {
      return {
        found: false,
        evidence: { source: 'getRuntimeTask', returned: 'undefined' },
      };
    }
    if (input !== undefined) {
      const parsedInput = parseScheduleInput(input);
      const existingHash = computeInputHash(canonicalScheduleInput(task));
      const incomingHash = computeInputHash(canonicalScheduleInput(parsedInput));
      if (existingHash !== incomingHash) {
        throw new IdempotencyConflictError({
          taskId: idempotencyKey,
          existingInputHash: existingHash,
          incomingInputHash: incomingHash,
        });
      }
    }
    const externalRefs = { taskId: task.id };
    return {
      found: true,
      externalRefs,
      evidence: { source: 'getRuntimeTask', externalRefs },
    };
  },
};
