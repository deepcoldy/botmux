import {
  createDurableReplicaPoolRegistry,
  normalizeReplicaId,
  type AggregatedReplicaSnapshot,
  type DurableReplicaClusterSnapshot,
  type DurableReplicaControlState,
} from '../services/durable-replica-pool.js';
import type { DurableCoordinationStore } from '../services/durable-coordination.js';
import { initializeDurableCoordinationRuntime } from '../services/durable-coordination-runtime.js';

export type DurableReplicasCommand =
  | {
      action: 'list';
      larkAppId?: string;
      json: boolean;
    }
  | {
      action: 'drain';
      replicaId: string;
      reason?: string;
      actor?: string;
      wait: boolean;
      timeoutSec: number;
      pollMs: number;
      json: boolean;
    }
  | {
      action: 'resume';
      replicaId: string;
      reason?: string;
      actor?: string;
      json: boolean;
    };

export interface DurableReplicasExecutionResult {
  exitCode: number;
  output: string;
  data: unknown;
}

const USAGE =
  'usage: botmux replicas list [--bot <appId>] [--json]\n'
  + '       botmux replicas drain <replicaId> [--reason <text>] [--actor <id>] [--wait] [--timeout <sec>] [--poll-ms <ms>] [--json]\n'
  + '       botmux replicas resume <replicaId> [--reason <text>] [--actor <id>] [--json]';

function valueAfter(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}

function parsePositiveInt(raw: string, flag: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} must be an integer between ${min} and ${max}`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

export function parseDurableReplicasArgs(args: readonly string[]): DurableReplicasCommand {
  const action = args[0];
  if (action !== 'list' && action !== 'drain' && action !== 'resume') {
    throw new Error(USAGE);
  }

  let json = false;
  let larkAppId: string | undefined;
  let reason: string | undefined;
  let actor: string | undefined;
  let wait = false;
  let timeoutSec = 300;
  let pollMs = 1_000;
  const positional: string[] = [];

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--wait') {
      if (action !== 'drain') throw new Error('--wait is only valid for drain');
      wait = true;
      continue;
    }
    if (arg === '--bot') {
      if (action !== 'list') throw new Error('--bot is only valid for list');
      const value = valueAfter(args, i, arg);
      if (!/^cli_[A-Za-z0-9]+$/.test(value)) throw new Error('--bot requires a Lark app id');
      larkAppId = value;
      i += 1;
      continue;
    }
    if (arg === '--reason') {
      if (action === 'list') throw new Error('--reason is not valid for list');
      const value = valueAfter(args, i, arg).trim();
      if (!value || value.length > 512 || /[\r\n\0]/.test(value)) {
        throw new Error('--reason must be bounded single-line text');
      }
      reason = value;
      i += 1;
      continue;
    }
    if (arg === '--actor') {
      if (action === 'list') throw new Error('--actor is not valid for list');
      const value = valueAfter(args, i, arg).trim();
      if (!value || value.length > 256 || /[\r\n\0]/.test(value)) {
        throw new Error('--actor must be bounded single-line text');
      }
      actor = value;
      i += 1;
      continue;
    }
    if (arg === '--timeout') {
      if (action !== 'drain') throw new Error('--timeout is only valid for drain');
      timeoutSec = parsePositiveInt(valueAfter(args, i, arg), arg, 1, 86_400);
      i += 1;
      continue;
    }
    if (arg === '--poll-ms') {
      if (action !== 'drain') throw new Error('--poll-ms is only valid for drain');
      pollMs = parsePositiveInt(valueAfter(args, i, arg), arg, 50, 60_000);
      i += 1;
      continue;
    }
    if (arg.startsWith('--')) {
      throw new Error(`unknown replicas argument: ${arg}`);
    }
    positional.push(arg);
  }

  if (action === 'list') {
    if (positional.length > 0) throw new Error(`unexpected positional argument: ${positional[0]}`);
    return {
      action: 'list',
      ...(larkAppId ? { larkAppId } : {}),
      json,
    };
  }

  if (positional.length !== 1) {
    throw new Error(`${action} requires exactly one <replicaId>`);
  }
  const replicaId = normalizeReplicaId(positional[0]);
  if (action === 'drain') {
    return {
      action: 'drain',
      replicaId,
      ...(reason ? { reason } : {}),
      ...(actor ? { actor } : {}),
      wait,
      timeoutSec,
      pollMs,
      json,
    };
  }
  return {
    action: 'resume',
    replicaId,
    ...(reason ? { reason } : {}),
    ...(actor ? { actor } : {}),
    json,
  };
}

function formatReplicaStatus(replica: AggregatedReplicaSnapshot): string {
  if (replica.liveness === 'offline') return 'offline';
  if (replica.drained) return 'drained';
  return replica.effectiveStatus;
}

/**
 * Whether an aggregated row has any node-derived evidence. `bots` keeps every
 * parsed bot node record (expired/offline records remain with liveness
 * 'offline'), and `startedAt` is present whenever any bot/host node contributed
 * a start timestamp. A replica bucket created solely by the control record we
 * just wrote (typo'd id, replica never registered, missing node records) has
 * neither: aggregation projects it as offline/drained, but that control-only
 * phantom must not be accepted as a completed drain.
 */
function replicaHasNodeEvidence(replica: AggregatedReplicaSnapshot): boolean {
  return replica.bots.length > 0 || replica.startedAt !== undefined;
}

export function formatReplicaClusterTable(snapshot: DurableReplicaClusterSnapshot): string {
  const lines: string[] = [];
  const s = snapshot.summary;
  lines.push(
    `Replicas: ${s.online}/${s.total} online `
    + `(serving=${s.serving}, draining=${s.draining}, drained=${s.drained}, offline=${s.offline}) `
    + `sessions=${s.totalActiveSessions}${s.totalMaxSessions !== undefined ? `/${s.totalMaxSessions}` : ''} `
    + `turns=${s.totalActiveTurns}`,
  );
  if (snapshot.recommendedTarget) {
    lines.push(`Recommended target: ${snapshot.recommendedTarget}`);
  }
  if (snapshot.quarantinedCount > 0) {
    lines.push(`Quarantined records: ${snapshot.quarantinedCount}`);
  }
  if (snapshot.replicas.length === 0) {
    lines.push('(no replicas registered)');
    return lines.join('\n');
  }
  const header = ['REPLICA', 'STATUS', 'SESSIONS', 'TURNS', 'CPU', 'GEN', 'BOTS'];
  const rows = snapshot.replicas.map(r => {
    const marker = snapshot.recommendedTarget === r.replicaId ? ' *' : '';
    const cap = r.maxSessions !== undefined ? `${r.activeSessions}/${r.maxSessions}` : String(r.activeSessions);
    const cpu = r.cpuPercent !== undefined ? `${r.cpuPercent.toFixed(1)}%` : '-';
    const gen = r.controlGeneration > 0
      ? `${r.controlGeneration}${r.desiredMode === 'draining' ? (r.drainConfirmed ? '✓' : '…') : ''}`
      : '-';
    const bots = r.bots.length > 0 ? r.bots.map(b => b.larkAppId).join(',') : '-';
    return [`${r.replicaId}${marker}`, formatReplicaStatus(r), cap, String(r.activeTurns), cpu, gen, bots];
  });
  const widths = header.map((col, idx) => Math.max(col.length, ...rows.map(row => row[idx]!.length)));
  const formatRow = (cols: readonly string[]) => cols.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd();
  lines.push(formatRow(header));
  for (const row of rows) lines.push(formatRow(row));
  return lines.join('\n');
}

function raceWithBudget<T>(
  promise: Promise<T>,
  budgetMs: number,
): Promise<{ kind: 'resolved'; value: T } | { kind: 'timed_out' }> {
  if (budgetMs <= 0) {
    promise.catch(() => undefined);
    return Promise.resolve({ kind: 'timed_out' });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ kind: 'timed_out' });
    }, budgetMs);
    timer.unref?.();
    promise.then(
      value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ kind: 'resolved', value });
      },
      error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function executeDurableReplicasCommand(
  command: DurableReplicasCommand,
  deps: {
    store: DurableCoordinationStore;
    ownerId?: string;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<DurableReplicasExecutionResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const registry = createDurableReplicaPoolRegistry({
    store: deps.store,
    ownerId: deps.ownerId ?? `cli-replicas:${process.pid}`,
    now,
  });

  if (command.action === 'list') {
    const snapshot = await registry.listClusterSnapshot({
      ...(command.larkAppId ? { botAppIdFilter: command.larkAppId } : {}),
    });
    const data = { ok: true, ...snapshot };
    return {
      exitCode: 0,
      data,
      output: command.json ? JSON.stringify(data) : formatReplicaClusterTable(snapshot),
    };
  }

  const mode = command.action === 'drain' ? 'draining' : 'serving';
  const waitDeadline = command.action === 'drain' && command.wait
    ? now() + command.timeoutSec * 1_000
    : undefined;
  const setControlPromise = registry.setControlMode({
    replicaId: command.replicaId,
    mode,
    ...(command.reason ? { reason: command.reason } : {}),
    requestedBy: command.actor ?? `cli:${process.env.USER || 'host'}`,
  });
  let result: Awaited<typeof setControlPromise>;
  if (command.action === 'drain' && command.wait && waitDeadline !== undefined) {
    const racedControl = await raceWithBudget(setControlPromise, waitDeadline - now());
    if (racedControl.kind === 'timed_out') {
      // The race only stops waiting; the underlying setControlMode write is not
      // cancelled and may still commit (remote applied / local no response).
      const data = {
        ok: false,
        replicaId: command.replicaId,
        error: 'drain_timeout',
        phase: 'control_write',
        outcome: 'unknown',
        verifyWith: 'botmux replicas list --json',
      };
      const advisory = `${command.replicaId}: drain timed out after ${command.timeoutSec}s while applying control mode; `
        + 'the control write was not cancelled and may still be applied — run `botmux replicas list` to verify before retrying or resuming';
      return {
        exitCode: 1,
        data,
        output: command.json ? JSON.stringify(data) : advisory,
      };
    }
    result = racedControl.value;
  } else {
    result = await setControlPromise;
  }
  if (result.kind !== 'applied') {
    const data = { ok: false, replicaId: command.replicaId, error: `replica_control_${result.kind}` };
    return {
      exitCode: 1,
      data,
      output: command.json
        ? JSON.stringify(data)
        : `failed to set ${command.replicaId} to ${mode}: ${result.kind}`,
    };
  }

  const control: DurableReplicaControlState = result.control;
  if (command.action === 'resume' || !command.wait) {
    const data = { ok: true, replicaId: command.replicaId, control };
    return {
      exitCode: 0,
      data,
      output: command.json
        ? JSON.stringify(data)
        : `${command.replicaId}: mode=${control.mode} generation=${control.generation}`,
    };
  }

  // Drain with --wait: poll until confirmed + drained (or a previously
  // registered replica goes offline), failing fast if superseded. The success
  // terminal requires node evidence: a control-only row (the drain write
  // created the control record for an id that never published a node) is
  // projected offline/drained by aggregation but must not count as drained.
  const deadline = waitDeadline!;
  let lastSnapshot: AggregatedReplicaSnapshot | undefined;
  let everPolled = false;
  let everObservedNode = false;
  const makeTimeoutResult = (): DurableReplicasExecutionResult => {
    if (everPolled && !everObservedNode) {
      const data = {
        ok: false,
        replicaId: command.replicaId,
        error: 'drain_target_not_registered',
        control,
        ...(lastSnapshot ? { replica: lastSnapshot } : {}),
      };
      return {
        exitCode: 1,
        data,
        output: command.json
          ? JSON.stringify(data)
          : `${command.replicaId}: no replica node records observed within ${command.timeoutSec}s; `
            + 'the control-only state is not a drained replica (check the replica id or wait for registration)',
      };
    }
    const data = {
      ok: false,
      replicaId: command.replicaId,
      error: 'drain_timeout',
      control,
      ...(lastSnapshot ? { replica: lastSnapshot } : {}),
    };
    return {
      exitCode: 1,
      data,
      output: command.json
        ? JSON.stringify(data)
        : `${command.replicaId}: drain timed out after ${command.timeoutSec}s `
          + `(confirmed=${lastSnapshot?.drainConfirmed ?? false}, sessions=${lastSnapshot?.activeSessions ?? '?'}, turns=${lastSnapshot?.activeTurns ?? '?'})`,
    };
  };

  while (true) {
    const remainingBeforePoll = deadline - now();
    if (remainingBeforePoll <= 0 && lastSnapshot !== undefined) {
      return makeTimeoutResult();
    }
    const racedCluster = await raceWithBudget(
      registry.listClusterSnapshot(),
      Math.max(1, remainingBeforePoll),
    );
    if (racedCluster.kind === 'timed_out') {
      return makeTimeoutResult();
    }
    const cluster = racedCluster.value;
    everPolled = true;
    const replica = cluster.replicas.find(r => r.replicaId === command.replicaId);
    lastSnapshot = replica;
    if (replica && replicaHasNodeEvidence(replica)) everObservedNode = true;

    if (replica && replica.controlGeneration > control.generation && replica.desiredMode !== 'draining') {
      const data = {
        ok: false,
        replicaId: command.replicaId,
        error: 'drain_superseded',
        control,
        replica,
      };
      return {
        exitCode: 1,
        data,
        output: command.json
          ? JSON.stringify(data)
          : `${command.replicaId}: drain generation ${control.generation} superseded by generation ${replica.controlGeneration} (mode=${replica.desiredMode})`,
      };
    }

    if (replica && replicaHasNodeEvidence(replica)
        && (replica.liveness === 'offline' || (replica.drainConfirmed && replica.drained))) {
      const data = {
        ok: true,
        replicaId: command.replicaId,
        drained: replica.drained,
        control,
        replica,
      };
      return {
        exitCode: 0,
        data,
        output: command.json
          ? JSON.stringify(data)
          : `${command.replicaId}: drained (generation=${replica.controlGeneration}, liveness=${replica.liveness})`,
      };
    }

    const remaining = deadline - now();
    if (remaining <= 0) {
      return makeTimeoutResult();
    }
    await sleep(Math.min(command.pollMs, remaining));
  }
}

const REPLICAS_TIMEOUT_ERRORS = new Set(['drain_timeout', 'drain_target_not_registered']);

/**
 * Timeout-class results may leave raced control-write/snapshot I/O in flight
 * against the coordination provider. The CLI entry uses this to choose hard
 * provider termination instead of a graceful close that could wait on the
 * provider request timeout outside the declared --timeout budget.
 */
export function isReplicasTimeoutResult(result: DurableReplicasExecutionResult): boolean {
  if (result.exitCode !== 1 || typeof result.data !== 'object' || result.data === null) {
    return false;
  }
  const error = (result.data as { error?: unknown }).error;
  return typeof error === 'string' && REPLICAS_TIMEOUT_ERRORS.has(error);
}

export interface ReplicasRuntimeTeardown {
  close(): Promise<void>;
  terminate(): void;
}

/**
 * Production teardown seam for the `botmux replicas` entry: called from the
 * `finally` of runDurableReplicasCommand with the command result. Timeout-class
 * results may leave raced control-write/snapshot I/O in flight against the
 * provider, so hard-terminate instead of awaiting a graceful close that could
 * wait on the provider request timeout outside the --timeout budget. Every other
 * result closes gracefully, falling back to terminate if close rejects.
 */
export async function teardownReplicasRuntime(
  runtime: ReplicasRuntimeTeardown,
  result: DurableReplicasExecutionResult | undefined,
): Promise<void> {
  if (result && isReplicasTimeoutResult(result)) {
    runtime.terminate();
    return;
  }
  await runtime.close().catch(() => runtime.terminate());
}

export async function runDurableReplicasCommand(
  args: readonly string[],
  options?: { isBlockedInSession?: boolean; env?: NodeJS.ProcessEnv },
): Promise<number> {
  if (options?.isBlockedInSession) {
    throw new Error('replicas command is available only from a trusted host shell');
  }
  const command = parseDurableReplicasArgs(args);
  const runtime = await initializeDurableCoordinationRuntime(options?.env ?? process.env, {
    allowPrimary: true,
  });
  if (!runtime || runtime.mode !== 'primary') {
    await runtime?.close().catch(() => undefined);
    throw new Error('BOTMUX_COORDINATION_MODE=primary is required for botmux replicas');
  }
  let result: DurableReplicasExecutionResult | undefined;
  try {
    result = await executeDurableReplicasCommand(command, { store: runtime.store });
    process.stdout.write(`${result.output}\n`);
    return result.exitCode;
  } finally {
    await teardownReplicasRuntime(runtime, result);
  }
}
