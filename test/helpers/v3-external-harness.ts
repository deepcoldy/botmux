/**
 * Shared harness for the bot-executed (external) goal-node tests: a real
 * runtime over a temp run dir, a recording fake transport, and an injectable
 * engine clock. A "restart" is a fresh runtime + executor on the same dir.
 */

import { expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { validateDag, type V3Dag } from '../../src/workflows/v3/dag.js';
import { readJournal, type StoredEvent, type V3Event } from '../../src/workflows/v3/journal.js';
import { materialize } from '../../src/workflows/v3/state.js';
import { readAndValidateManifest, ManifestValidationError } from '../../src/workflows/v3/manifest.js';
import { openV3ExternalAttempts } from '../../src/workflows/v3/external-attempt-ledger.js';
import {
  runWorkflow,
  type V3RunOutcome,
  type V3RuntimeDeps,
  type V3RuntimeOptions,
} from '../../src/workflows/v3/runtime.js';
import type {
  V3ExternalAcceptanceProbe,
  V3ExternalAttemptRef,
  V3ExternalDispatchOutcome,
  V3ExternalDispatchRequest,
  V3ExternalNodeExecutor,
  V3ExternalStopRequest,
} from '../../src/workflows/v3/external-executor.js';
import {
  ingestExternalSubmission,
  recordExternalAccepted,
  type V3ExternalSubmission,
} from '../../src/workflows/v3/external-control.js';
import type { BotSnapshot, RunNode } from '../../src/workflows/v3/contract.js';

// ─── Fixtures ────────────────────────────────────────────────────────────

export const ACCEPT_MS = 20_000;
export const TIMEOUT_SEC = 600;
export const T0 = 1_700_000_000_000;

export const validateManifest: V3RuntimeDeps['validateManifest'] = async (manifestPath, outputDir) => {
  try {
    return { ok: true, manifest: await readAndValidateManifest(manifestPath, outputDir) };
  } catch (err) {
    return { ok: false, problems: err instanceof ManifestValidationError ? err.problems : [String(err)] };
  }
};

export const snapshotFor = (bot: string | undefined): BotSnapshot => ({
  larkAppId: bot ?? 'cli_main',
  cliId: 'claude-code',
  workingDir: '/tmp',
});

export class FakeExecutor implements V3ExternalNodeExecutor {
  readonly dispatches: V3ExternalDispatchRequest[] = [];
  readonly probes: Array<V3ExternalAttemptRef & { handoffMessageId: string }> = [];
  readonly stops: V3ExternalStopRequest[] = [];
  onDispatch: (req: V3ExternalDispatchRequest) => V3ExternalDispatchOutcome | Promise<V3ExternalDispatchOutcome> =
    (req) => ({ kind: 'sent', handoffMessageId: `om_${req.idempotency.handoff}` });
  onProbe: (ref: V3ExternalAttemptRef) => V3ExternalAcceptanceProbe | Promise<V3ExternalAcceptanceProbe> =
    () => ({ status: 'notAccepted' });
  onStop: (req: V3ExternalStopRequest) => void | Promise<void> = () => {};

  async dispatch(req: V3ExternalDispatchRequest): Promise<V3ExternalDispatchOutcome> {
    this.dispatches.push(req);
    return this.onDispatch(req);
  }

  async probeAcceptance(ref: V3ExternalAttemptRef & { handoffMessageId: string }): Promise<V3ExternalAcceptanceProbe> {
    this.probes.push(ref);
    return this.onProbe(ref);
  }

  async stop(req: V3ExternalStopRequest): Promise<void> {
    this.stops.push(req);
    await this.onStop(req);
  }
}

const bases: string[] = [];
/**
 * cleanupBotRuns 自身的重试总预算（从它开始执行时计时）。
 *
 * 专用 afterEach 直接 `afterEach(cleanupBotRuns)` 时整个 hook 就是清理，unit
 * 项目 hookTimeout=30s；22s 给末尾一轮 250ms sleep + rm 与 CI 调度留余量，让
 * 真实 ENOTEMPTY/EBUSY 先于 hook 超时抛出（#3245）。
 *
 * 复合 afterEach 在清理前还 await 了有界前置 teardown 时，30s 是从整个 hook
 * 开始计时、不是从 cleanupBotRuns 开始：前置吃掉 >8s 后 22s 清理仍会越过 30s。
 * 这类 hook 必须把超时显式放宽到 COMPOSITE_CLEANUP_HOOK_TIMEOUT_MS。
 */
export const CLEANUP_RETRY_BUDGET_MS = 22_000;
const CLEANUP_RETRY_DELAY_MS = 250;
const RETRYABLE_RMDIR_CODES = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM']);

/** 复合 afterEach 中清理之前的前置 teardown 上限：refusal 等待 / 子进程 SIGTERM→SIGKILL 宽限。 */
export const COMPOSITE_TEARDOWN_PREREQ_BOUND_MS = 10_000;
/** 前置结束后的 server.close/rmSync、清理末尾越界与 CI 调度余量。 */
const COMPOSITE_TEARDOWN_MARGIN_MS = 8_000;
/** 复合 afterEach 应传给 `afterEach(fn, timeout)` 的显式超时：前置上限 + 清理预算 + 余量。 */
export const COMPOSITE_CLEANUP_HOOK_TIMEOUT_MS =
  COMPOSITE_TEARDOWN_PREREQ_BOUND_MS + CLEANUP_RETRY_BUDGET_MS + COMPOSITE_TEARDOWN_MARGIN_MS;

export interface CleanupBotRunsOptions {
  /** 覆盖重试预算；仅测试压缩时间用，生产调用走默认 CLEANUP_RETRY_BUDGET_MS。 */
  budgetMs?: number;
  /** 覆盖单轮删除；仅测试注入 ENOTEMPTY/EBUSY 故障用，生产走带固定选项的 rmSync。 */
  remove?: (path: string) => void;
}

/** Call from afterEach: removes every run dir created since the last call.
 *  Callers must await or return the promise; a fire-and-forget call is a
 *  floating promise that teardown cannot wait for.
 *  A refusal the node daemon records fire-and-forget (a registry write behind
 *  `withFileLock` + an atomic rename) can still be landing when the test body
 *  returns. The write itself is quick, but acquiring its file lock on a
 *  loaded CI runner can take seconds.
 *
 *  Why a manual async loop instead of rmSync's built-in retries (#3235):
 *  Node 22's rmSync only deletes children on the FIRST pass; later retries
 *  re-attempt the rmdir alone and sleep synchronously for i*retryDelay before
 *  attempt i (so the old 60×100ms actually blocked ~183s, not 6s). A file that
 *  lands after the first pass is never re-deleted, and the blocking sleeps keep
 *  the same-process fire-and-forget write from ever finishing — so a bigger
 *  rmSync budget cannot win. Here every round re-runs the whole removal (picking
 *  up late files) and `await`s between rounds, which yields the main thread so
 *  the pending write can land. Bounded by a wall-clock cap; teardown-only. */
export async function cleanupBotRuns(options: CleanupBotRunsOptions = {}): Promise<void> {
  // 直接作为 afterEach 回调时 vitest 会传入 TestContext（无 budgetMs/remove），取默认值。
  const budgetMs = options.budgetMs ?? CLEANUP_RETRY_BUDGET_MS;
  const remove = options.remove ?? ((path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 0 }));
  const dirs = bases.splice(0);
  const deadline = Date.now() + budgetMs;
  for (const base of dirs) {
    for (;;) {
      try {
        // maxRetries:0 — one full pass per round; the outer async loop owns retries.
        remove(base);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (!RETRYABLE_RMDIR_CODES.has(code) || Date.now() >= deadline) throw error;
        await new Promise<void>(resolve => setTimeout(resolve, CLEANUP_RETRY_DELAY_MS));
      }
    }
  }
}

/** Register an extra temp dir for cleanupBotRuns. */
export function trackTempDir(dir: string): string {
  bases.push(dir);
  return dir;
}

export class BotRun {
  readonly base: string;
  readonly runDir: string;
  readonly journalPath: string;
  readonly clock = { t: T0 };
  workerSpawns = 0;

  constructor(readonly dag: V3Dag) {
    this.base = mkdtempSync(join(tmpdir(), 'v3-ext-'));
    bases.push(this.base);
    this.runDir = join(this.base, dag.runId);
    this.journalPath = join(this.runDir, 'journal.ndjson');
  }

  drive(
    executor: V3ExternalNodeExecutor,
    extra: { opts?: Partial<V3RuntimeOptions>; deps?: Partial<V3RuntimeDeps> } = {},
  ): Promise<V3RunOutcome> {
    const runNode: RunNode = async () => {
      this.workerSpawns++;
      throw new Error('bot mode must never spawn an ephemeral worker');
    };
    return runWorkflow(this.dag, {
      runNode,
      validateManifest,
      resolveBotSnapshot: snapshotFor,
      externalExecutor: executor,
      now: () => this.clock.t,
      ...extra.deps,
    }, {
      baseDir: this.base,
      gateMode: 'suspend',
      nodeExecutor: 'bot',
      externalAcceptTimeoutMs: ACCEPT_MS,
      ...extra.opts,
    });
  }

  events(): StoredEvent[] {
    return readJournal(this.journalPath);
  }

  of<T extends V3Event['type']>(type: T): Array<StoredEvent & Extract<V3Event, { type: T }>> {
    return this.events().filter((event) => event.type === type) as Array<StoredEvent & Extract<V3Event, { type: T }>>;
  }

  snap() {
    return materialize(this.events());
  }

  ctx() {
    return { dag: this.dag, now: () => this.clock.t };
  }

  openAttempt(nodeId: string) {
    const found = openV3ExternalAttempts(this.events()).filter((attempt) => attempt.nodeId === nodeId);
    expect(found).toHaveLength(1);
    return found[0]!;
  }

  accept(attemptId: string, sessionId = 'sess-1') {
    return recordExternalAccepted(this.runDir, { attemptId, sessionId }, this.ctx());
  }

  submit(attemptId: string, input: Partial<V3ExternalSubmission> = {}) {
    return ingestExternalSubmission(this.runDir, {
      attemptId,
      files: [],
      summary: 'done',
      ...input,
    }, this.ctx());
  }
}

export function reportDag(runId: string, extra: Record<string, unknown> = {}) {
  return validateDag({
    schemaVersion: 2,
    runId,
    nodes: [{
      id: 'write',
      type: 'goal',
      goal: 'write the report',
      bot: 'cli_a',
      timeoutSec: TIMEOUT_SEC,
      outputs: { report: { path: 'report.md', kind: 'markdown' } },
      resultSchema: {
        type: 'object',
        properties: { message: { type: 'string' } },
        required: ['message'],
      },
      ...extra,
    }],
  });
}

export const reportFiles = (content = '# report\n') => ({
  files: [{ key: 'report', name: 'risk-report.md', data: Buffer.from(content) }],
  result: { message: 'ok' },
});

export function expectAwaitingExternal(outcome: V3RunOutcome) {
  expect(outcome.reason).toBe('awaitingExternal');
  if (outcome.reason !== 'awaitingExternal') throw new Error('unreachable');
  return outcome;
}

export function expectTerminal(outcome: V3RunOutcome) {
  expect(outcome.reason).toBe('terminal');
  if (outcome.reason !== 'terminal') throw new Error('unreachable');
  return outcome;
}
