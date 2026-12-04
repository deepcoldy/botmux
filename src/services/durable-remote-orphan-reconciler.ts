import { createHash } from 'node:crypto';
import { normalizeRemoteRunnerBackendState } from '../adapters/backend/remote-runner-protocol.js';
import { storedSessionAnchorId } from '../core/types.js';
import type { DurableCoordinationStore, DurableInboxEvent, SessionLease } from './durable-coordination.js';
import { durableDirectSessionControlEvent } from './durable-lark-session-control.js';
import { listDurableSessionPages } from './durable-session-list.js';
import { parseDurablePrimarySessionRecord } from './durable-session-primary.js';

const OPERATION_PREFIX = 'trusted-host.remote-orphan';
/**
 * A Session the provider proved is not an orphan (alive, or dormant but
 * resumable) settles its control. It must still be re-examined later — a
 * paused compute can expire while nobody writes the canonical record — so the
 * control id also carries a coarse scan epoch: an unchanged lineage is
 * re-proved at most once per epoch instead of never or on every scan.
 */
export const DURABLE_REMOTE_ORPHAN_RESCAN_EPOCH_MS = 6 * 60 * 60_000;
const RESCAN_EPOCH_ENV = 'BOTMUX_REMOTE_ORPHAN_RESCAN_MS';

/** Epoch length; `BOTMUX_REMOTE_ORPHAN_RESCAN_MS` shortens it on a test cluster (1 min – 24 h). */
export function durableRemoteOrphanRescanEpochMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[RESCAN_EPOCH_ENV]?.trim();
  const value = raw ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value >= 60_000 && value <= 24 * 60 * 60_000
    ? value
    : DURABLE_REMOTE_ORPHAN_RESCAN_EPOCH_MS;
}

/**
 * Where in the epoch this Session's boundary falls, derived from its id so every
 * replica agrees. Offsetting each Session spreads dormant-session proofs evenly
 * across the epoch instead of turning every Session over at the same instant.
 */
function sessionEpochOffsetMs(sessionId: string, epochMs: number): number {
  return createHash('sha256').update(sessionId).digest().readUInt32BE(0) % epochMs;
}

/** `BOTMUX_REMOTE_ORPHAN_RECENT_MS` shortens the recent-activity window on a test cluster (0 – 24 h). */
export function durableRemoteOrphanRecentActivityMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.BOTMUX_REMOTE_ORPHAN_RECENT_MS?.trim();
  const value = raw ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value >= 0 && value <= 24 * 60 * 60_000 ? value : undefined;
}

export function durableRemoteOrphanScanEpoch(
  nowMs: number,
  sessionId?: string,
  epochMs: number = durableRemoteOrphanRescanEpochMs(),
): number {
  const offset = sessionId ? sessionEpochOffsetMs(sessionId, epochMs) : 0;
  return Math.floor((nowMs + offset) / epochMs);
}
const DEFAULT_PAGE_SIZE = 256;
const DEFAULT_LEASE_MS = 60_000;
/** New proofs one scan may start; the rest wait for the next scan (one minute later). */
const DEFAULT_MAX_ENQUEUE_PER_SCAN = 3;
/**
 * A Session that received a message this recently was just used: if its remote
 * had vanished, that message would already have found out. Skipping it also keeps
 * the proof away from a Session another replica is re-attaching after a rollout.
 * Cost: a Session that turns orphan right after being used is found up to one
 * epoch plus this window later.
 */
const DEFAULT_RECENT_ACTIVITY_MS = 60 * 60_000;

export interface DurableRemoteOrphanScanResult {
  scanned: number;
  candidates: number;
  occupied: number;
  enqueued: number;
  duplicates: number;
  invalid: number;
  /** Skipped because the Session was used within the recent-activity window. */
  recent: number;
  /** The scan stopped early after reaching its enqueue budget. */
  deferred?: true;
  unsupported?: true;
}

export interface DurableRemoteOrphanReconcilerOptions {
  store: DurableCoordinationStore;
  larkAppId: string;
  ownerId: string;
  hasLocalOwner(sessionId: string): boolean;
  leaseDurationMs?: number;
  pageSize?: number;
  maxEnqueuePerScan?: number;
  recentActivityMs?: number;
  now?: () => number;
  onError?(error: unknown): void;
  /** Observes every completed scan (used for a summary log line). */
  onScan?(result: DurableRemoteOrphanScanResult): void;
}

function boundedInteger(value: number, name: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function candidateForApp(
  raw: Awaited<ReturnType<NonNullable<DurableCoordinationStore['listSessions']>>>['records'][number],
  larkAppId: string,
): ReturnType<typeof parseDurablePrimarySessionRecord> | undefined {
  const parsed = parseDurablePrimarySessionRecord(raw);
  const session = parsed.session;
  if (session.larkAppId !== larkAppId || session.status !== 'active') return undefined;
  if (session.backendType !== 'remote-runner' && session.cliId !== 'remote-runner') return undefined;
  const remote = normalizeRemoteRunnerBackendState(session.remoteBackendState);
  if (!remote?.remoteSessionId || remote.generation < 1) return undefined;
  if (session.title?.startsWith('Adopt:') || session.adoptedFrom) return undefined;
  return parsed;
}

/**
 * Orphan controls are pinned to the remote generation they were scanned from
 * and to a coarse scan epoch: one lineage is proved at most once per epoch.
 *
 * The canonical record revision is deliberately not part of the id. Proving a
 * Session "not an orphan" takes it over in orphan-reconcile mode and abandons
 * that owner again, and both steps write the canonical record; a
 * revision-pinned id therefore changed on every scan and re-proved dormant
 * resumable Sessions every minute. A remote replacement or resume advances the
 * generation, which still yields a fresh control; terminalization always waits
 * for the provider's authoritative missing-remote proof, so a stale control
 * cannot close a live Session. Older daemons enqueued
 * `<generation>:r<revision>[:e<epoch>]` ids, which the parser keeps accepting.
 */
export function durableRemoteOrphanOperationId(input: {
  larkAppId: string;
  sessionId: string;
  generation: number;
  epoch: number;
}): string {
  return [
    OPERATION_PREFIX,
    input.larkAppId,
    input.sessionId,
    String(input.generation),
    `e${input.epoch}`,
  ].join(':');
}

export function parseDurableRemoteOrphanOperationId(
  operationId: string,
): { generation: number; revision?: number; epoch?: number } | undefined {
  if (!operationId.startsWith(`${OPERATION_PREFIX}:`)) return undefined;
  const parts = operationId.split(':');
  const take = (marker: string): number | undefined => {
    const last = parts[parts.length - 1] ?? '';
    if (!new RegExp(`^${marker}\\d+$`).test(last)) return undefined;
    parts.pop();
    return Number(last.slice(1));
  };
  const epoch = take('e');
  const revision = take('r');
  const generationText = parts[parts.length - 1] ?? '';
  if (parts.length < 4 || !/^\d+$/.test(generationText)) return undefined;
  const generation = Number(generationText);
  if (![generation, revision ?? 0, epoch ?? 0].every(Number.isSafeInteger)) return undefined;
  return {
    generation,
    ...(revision !== undefined ? { revision } : {}),
    ...(epoch !== undefined ? { epoch } : {}),
  };
}

function lastUsedAtMs(session: ReturnType<typeof parseDurablePrimarySessionRecord>['session']): number | undefined {
  const times = [session.lastMessageAt, session.lastHumanMessageAt]
    .map(value => (value ? Date.parse(value) : NaN))
    .filter(Number.isFinite);
  return times.length > 0 ? Math.max(...times) : undefined;
}

function hasStrandedRecoveredTurn(session: ReturnType<typeof parseDurablePrimarySessionRecord>['session']): boolean {
  return session.lastFailedTurn?.recoveredRemoteTurn === true;
}

/**
 * Discover canonical-only Remote Runner Sessions, fence out a still-live owner,
 * then enqueue one provider-neutral orphan reconciliation control. The control
 * does not itself assert that the remote is gone: only a provider that
 * negotiated `orphan_reconciliation` may return `ready` for that proof.
 */
export async function scanDurableRemoteOrphans(
  options: DurableRemoteOrphanReconcilerOptions,
): Promise<DurableRemoteOrphanScanResult> {
  const result: DurableRemoteOrphanScanResult = {
    scanned: 0,
    candidates: 0,
    occupied: 0,
    enqueued: 0,
    duplicates: 0,
    invalid: 0,
    recent: 0,
  };
  if (!options.store.listSessions) return { ...result, unsupported: true };
  const leaseDurationMs = boundedInteger(
    options.leaseDurationMs ?? DEFAULT_LEASE_MS,
    'leaseDurationMs',
    1_000,
    300_000,
  );
  const pageSize = boundedInteger(options.pageSize ?? DEFAULT_PAGE_SIZE, 'pageSize', 1, 256);
  const maxEnqueue = boundedInteger(
    options.maxEnqueuePerScan ?? DEFAULT_MAX_ENQUEUE_PER_SCAN,
    'maxEnqueuePerScan',
    1,
    256,
  );
  const recentActivityMs = boundedInteger(
    options.recentActivityMs ?? DEFAULT_RECENT_ACTIVITY_MS,
    'recentActivityMs',
    0,
    24 * 60 * 60_000,
  );
  const now = options.now ?? Date.now;
  for await (const records of listDurableSessionPages(options.store, {
    limit: pageSize,
    larkAppId: options.larkAppId,
    status: 'active',
    omitHistory: true,
  })) {
    for (const record of records) {
      result.scanned += 1;
      let parsed: ReturnType<typeof parseDurablePrimarySessionRecord> | undefined;
      try {
        parsed = candidateForApp(record, options.larkAppId);
      } catch (error) {
        result.invalid += 1;
        try { options.onError?.(error); } catch { /* observation cannot alter reconciliation */ }
        continue;
      }
      if (!parsed
          || (options.hasLocalOwner(parsed.session.sessionId)
            && !hasStrandedRecoveredTurn(parsed.session))) continue;
      const usedAt = lastUsedAtMs(parsed.session);
      if (recentActivityMs > 0 && usedAt !== undefined && now() - usedAt < recentActivityMs
          && !hasStrandedRecoveredTurn(parsed.session)) {
        result.recent += 1;
        continue;
      }
      if (result.enqueued >= maxEnqueue) return { ...result, deferred: true };
      result.candidates += 1;
      const acquired = await options.store.acquireSessionLease({
        sessionKey: record.sessionKey,
        ownerId: options.ownerId,
        leaseDurationMs,
      });
      if (acquired.kind === 'occupied') {
        result.occupied += 1;
        continue;
      }
      const release: SessionLease = acquired.lease;
      try {
        const current = await options.store.readSession(record.sessionKey);
        if (!current || current.revision !== record.revision) continue;
        let currentParsed: ReturnType<typeof candidateForApp>;
        try {
          currentParsed = candidateForApp(current, options.larkAppId);
        } catch (error) {
          result.invalid += 1;
          try { options.onError?.(error); } catch { /* observation cannot alter reconciliation */ }
          continue;
        }
        if (!currentParsed || currentParsed.session.sessionId !== parsed.session.sessionId
            || (options.hasLocalOwner(parsed.session.sessionId)
              && !hasStrandedRecoveredTurn(currentParsed.session))) continue;
        const remote = normalizeRemoteRunnerBackendState(currentParsed.session.remoteBackendState)!;
        const operationId = durableRemoteOrphanOperationId({
          larkAppId: options.larkAppId,
          sessionId: currentParsed.session.sessionId,
          generation: remote.generation,
          epoch: durableRemoteOrphanScanEpoch(now(), currentParsed.session.sessionId),
        });
        let event: DurableInboxEvent;
        try {
          event = durableDirectSessionControlEvent({
            source: 'trusted-host',
            larkAppId: options.larkAppId,
            operationId,
            action: 'terminalize_orphan',
            sessionId: currentParsed.session.sessionId,
            rootId: storedSessionAnchorId(currentParsed.session),
            cardMessageId: currentParsed.session.streamCardId,
            now: now(),
          });
        } catch (error) {
          result.invalid += 1;
          try { options.onError?.(error); } catch { /* observation cannot alter reconciliation */ }
          continue;
        }
        const inserted = await options.store.enqueueInboxWithLease({
          lease: acquired.lease,
          event,
        });
        if (inserted.kind === 'conflict') {
          // A conflicting historical row is isolated to this Session so it must
          // not abort the scan and starve unrelated canonical-only Sessions.
          result.invalid += 1;
          try {
            options.onError?.(new Error(`durable orphan reconciliation conflict ${operationId}`));
          } catch { /* observation cannot alter reconciliation */ }
          continue;
        }
        if (inserted.kind === 'stale_lease') continue;
        if (inserted.kind === 'inserted') {
          result.enqueued += 1;
        } else {
          result.duplicates += 1;
        }
      } finally {
        await options.store.releaseSessionLease(release).catch(() => undefined);
      }
    }
  }
  return result;
}

export interface DurableRemoteOrphanReconciler {
  ready: Promise<void>;
  scan(): Promise<DurableRemoteOrphanScanResult>;
  stop(): void;
}

export function startDurableRemoteOrphanReconciler(
  options: DurableRemoteOrphanReconcilerOptions & { intervalMs?: number },
): DurableRemoteOrphanReconciler {
  const intervalMs = boundedInteger(options.intervalMs ?? 60_000, 'intervalMs', 1_000, 3_600_000);
  let stopped = false;
  let running: Promise<DurableRemoteOrphanScanResult> | undefined;
  const scan = (): Promise<DurableRemoteOrphanScanResult> => {
    if (stopped) return Promise.resolve({
      scanned: 0, candidates: 0, occupied: 0, enqueued: 0, duplicates: 0, invalid: 0, recent: 0,
    });
    running ??= scanDurableRemoteOrphans(options).then(result => {
      try { options.onScan?.(result); } catch { /* observers cannot alter reconciliation */ }
      return result;
    }).finally(() => { running = undefined; });
    return running;
  };
  const report = (error: unknown): void => {
    try { options.onError?.(error); } catch { /* observers cannot alter reconciliation */ }
  };
  const ready = scan().then(() => undefined, report);
  const timer = setInterval(() => { void scan().catch(report); }, intervalMs);
  timer.unref?.();
  return {
    ready,
    scan,
    stop(): void {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}
