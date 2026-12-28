import { hostname } from 'node:os';
import type {
  DurableAuxiliaryStateRecord,
  DurableCoordinationStore,
  DurableJson,
} from './durable-coordination.js';

export const DURABLE_REPLICA_POOL_VERSION = 1 as const;
export const DURABLE_REPLICA_POOL_NODE_PREFIX = 'auxiliary::replica-pool::node::' as const;
export const DURABLE_REPLICA_POOL_CONTROL_PREFIX = 'auxiliary::replica-pool::control::' as const;
export const DURABLE_REPLICA_POOL_GC_LEASE_KEY = 'auxiliary::replica-pool::gc-lease' as const;
export const DURABLE_REPLICA_HEARTBEAT_DEFAULT_MS = 10_000;
export const DURABLE_REPLICA_TTL_DEFAULT_MS = 35_000;
export const DURABLE_REPLICA_NODE_RETENTION_DEFAULT_MS = 24 * 60 * 60 * 1_000;
export const DURABLE_REPLICA_CONTROL_RETENTION_DEFAULT_MS = 7 * 24 * 60 * 60 * 1_000;
export const DURABLE_REPLICA_GC_INTERVAL_DEFAULT_MS = 5 * 60 * 1_000;
export const DURABLE_REPLICA_GC_MAX_DELETES_PER_PASS = 64;
export const DURABLE_REPLICA_LIST_PAGE_LIMIT = 500;
export const DURABLE_REPLICA_LIST_MAX_PAGES = 256;

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

export type ReplicaComponentRole = 'bot' | 'host';
export type ReplicaReportedStatus = 'serving' | 'draining' | 'offline';
export type ReplicaControlMode = 'serving' | 'draining';
export type ReplicaClaimPausedReason =
  | 'none'
  | 'operator_drain'
  | 'capacity_full'
  | 'load_skew'
  | 'shutdown';

export interface DurableReplicaNodeState {
  version: typeof DURABLE_REPLICA_POOL_VERSION;
  type: 'botmux.replica-pool.node';
  replicaId: string;
  component: ReplicaComponentRole;
  larkAppId?: string;
  status: ReplicaReportedStatus;
  claimPausedReason: ReplicaClaimPausedReason;
  activeSessions: number;
  activeTurns: number;
  maxSessions?: number;
  cpuPercent?: number;
  memoryUsedBytes?: number;
  memoryLimitBytes?: number;
  versionTag?: string;
  startedAt: number;
  heartbeatAt: number;
  expiresAt: number;
  appliedControlGeneration: number;
}

export interface DurableReplicaControlState {
  version: typeof DURABLE_REPLICA_POOL_VERSION;
  type: 'botmux.replica-pool.control';
  replicaId: string;
  mode: ReplicaControlMode;
  generation: number;
  reason?: string;
  requestedBy?: string;
  requestedAt: number;
}

export interface ReplicaBotSnapshot {
  larkAppId: string;
  status: ReplicaReportedStatus;
  liveness: 'online' | 'offline';
  claimPausedReason: ReplicaClaimPausedReason;
  activeSessions: number;
  activeTurns: number;
  maxSessions?: number;
  heartbeatAt: number;
  expiresAt: number;
  appliedControlGeneration: number;
}

export interface AggregatedReplicaSnapshot {
  replicaId: string;
  liveness: 'online' | 'offline';
  effectiveStatus: ReplicaReportedStatus;
  desiredMode: ReplicaControlMode;
  controlGeneration: number;
  drainConfirmed: boolean;
  drained: boolean;
  claimPausedReasons: ReplicaClaimPausedReason[];
  activeSessions: number;
  activeTurns: number;
  maxSessions?: number;
  utilizationRatio?: number;
  cpuPercent?: number;
  memoryUsedBytes?: number;
  memoryLimitBytes?: number;
  versionTag?: string;
  startedAt?: number;
  lastHeartbeatAt?: number;
  expiresAt?: number;
  bots: ReplicaBotSnapshot[];
  control?: DurableReplicaControlState;
}

export interface DurableReplicaClusterSummary {
  total: number;
  online: number;
  serving: number;
  draining: number;
  drained: number;
  offline: number;
  totalActiveSessions: number;
  totalActiveTurns: number;
  totalMaxSessions?: number;
}

export interface DurableReplicaClusterSnapshot {
  observedAt: number;
  replicas: AggregatedReplicaSnapshot[];
  summary: DurableReplicaClusterSummary;
  recommendedTarget?: string;
  quarantinedCount: number;
}

export interface ReplicaClaimGateDecision {
  pauseClaims: boolean;
  reason: ReplicaClaimPausedReason;
  effectiveStatus: 'serving' | 'draining';
  appliedControlGeneration: number;
}

export interface DurableReplicaPoolEnvConfig {
  enabled: boolean;
  replicaId: string;
  heartbeatMs: number;
  ttlMs: number;
  maxSessions?: number;
  loadSkewThreshold?: number;
  nodeRetentionMs?: number;
  controlRetentionMs?: number;
  gcIntervalMs?: number;
}

export interface PruneStaleReplicaRecordsOptions {
  nodeRetentionMs?: number;
  controlRetentionMs?: number;
  maxDeletesPerPass?: number;
  skipReplicaIds?: ReadonlySet<string>;
  skipNodeKeys?: ReadonlySet<string>;
  startAfterNodeKey?: string;
  startAfterControlKey?: string;
  pageLimit?: number;
  maxPages?: number;
  isCancelled?: () => boolean;
}

export interface PruneStaleReplicaRecordsResult {
  supported: boolean;
  skippedReason?: 'unsupported' | 'occupied';
  abortedReason?: 'cancelled' | 'gc_lease_lost';
  scannedNodes: number;
  scannedControls: number;
  deletedNodes: number;
  deletedControls: number;
  skippedOccupied: number;
  skippedConflict: number;
  remainingEligible: number;
  truncated?: boolean;
  nextNodeStateKey?: string;
  nextControlStateKey?: string;
}

function boundedText(value: unknown, name: string, maximum: number): string {
  if (typeof value !== 'string') throw new Error(`${name} must be text`);
  const normalized = value.trim();
  if (!normalized || normalized.length > maximum || /[\r\n\0]/.test(normalized)) {
    throw new Error(`${name} must contain bounded non-empty text`);
  }
  return normalized;
}

function optionalBoundedText(value: unknown, name: string, maximum: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`${name} must be text`);
  const normalized = value.trim();
  if (!normalized) return undefined;
  if (normalized.length > maximum || /[\r\n\0]/.test(normalized)) {
    throw new Error(`${name} must contain bounded text`);
  }
  return normalized;
}

function isSafeReplicaId(value: string): boolean {
  return SAFE_ID_RE.test(value) && !value.includes('::') && !value.endsWith(':');
}

function isLegacyReplicaIdKeySegment(value: string): boolean {
  return SAFE_ID_RE.test(value) && !value.includes('::');
}

/**
 * Legacy persisted identities may end in a single colon. Keep accepting them
 * at shared read/recovery boundaries so rolling upgrades do not orphan peer,
 * trigger-owner, or auxiliary-GC records.
 */
export function normalizeReplicaId(value: unknown): string {
  const normalized = boundedText(value, 'replicaId', 128);
  if (!isLegacyReplicaIdKeySegment(normalized)) {
    throw new Error('replicaId must match safe replica identifier format');
  }
  return normalized;
}

/** Strict identity policy for new pool writes and explicit configuration. */
export function normalizeNewReplicaId(value: unknown): string {
  const normalized = boundedText(value, 'replicaId', 128);
  if (!isSafeReplicaId(normalized)) {
    throw new Error('replicaId must match safe replica identifier format');
  }
  return normalized;
}

function normalizeLarkAppId(value: unknown): string {
  const normalized = boundedText(value, 'larkAppId', 128);
  if (!SAFE_ID_RE.test(normalized) || normalized.includes('::')) {
    throw new Error('larkAppId must match safe identifier format');
  }
  return normalized;
}

function nonNegativeInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function optionalPositiveInt(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return value;
}

function optionalNonNegativeNumber(value: unknown, name: string, max?: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (max !== undefined && value > max)) {
    throw new Error(`${name} must be a finite non-negative number`);
  }
  return value;
}

function parseOptionalEnvInt(
  raw: string | undefined,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

export function resolveReplicaIdFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fallbackPrefix = 'replica',
  hostnameImpl: () => string = hostname,
): string {
  const candidates = [
    env.BOTMUX_REPLICA_ID,
    env.MY_POD_NAME,
    env.HOSTNAME,
    hostnameImpl(),
    `${fallbackPrefix}-${process.pid}`,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const trimmed = candidate.trim();
    if (trimmed && isSafeReplicaId(trimmed)) {
      return trimmed;
    }
  }
  return `replica-${process.pid}`;
}

export function durableReplicaPoolEnvConfig(
  env: NodeJS.ProcessEnv = process.env,
  fallbackPrefix = 'replica',
): DurableReplicaPoolEnvConfig {
  const enabledRaw = env.BOTMUX_REPLICA_POOL_ENABLED?.trim().toLowerCase();
  const enabled = enabledRaw !== '0' && enabledRaw !== 'false' && enabledRaw !== 'off';
  const heartbeatMs = parseOptionalEnvInt(
    env.BOTMUX_REPLICA_HEARTBEAT_MS,
    'BOTMUX_REPLICA_HEARTBEAT_MS',
    1_000,
    60_000,
  ) ?? DURABLE_REPLICA_HEARTBEAT_DEFAULT_MS;
  const ttlMs = parseOptionalEnvInt(
    env.BOTMUX_REPLICA_TTL_MS,
    'BOTMUX_REPLICA_TTL_MS',
    5_000,
    300_000,
  ) ?? Math.max(DURABLE_REPLICA_TTL_DEFAULT_MS, heartbeatMs * 3 + 5_000);
  if (ttlMs <= heartbeatMs) {
    throw new Error('BOTMUX_REPLICA_TTL_MS must be greater than BOTMUX_REPLICA_HEARTBEAT_MS');
  }
  const maxSessions = parseOptionalEnvInt(
    env.BOTMUX_REPLICA_MAX_SESSIONS,
    'BOTMUX_REPLICA_MAX_SESSIONS',
    1,
    100_000,
  );
  const loadSkewThreshold = parseOptionalEnvInt(
    env.BOTMUX_REPLICA_LOAD_SKEW_THRESHOLD,
    'BOTMUX_REPLICA_LOAD_SKEW_THRESHOLD',
    1,
    10_000,
  );
  const nodeRetentionMs = parseOptionalEnvInt(
    env.BOTMUX_REPLICA_NODE_RETENTION_MS,
    'BOTMUX_REPLICA_NODE_RETENTION_MS',
    60_000,
    30 * 24 * 60 * 60 * 1_000,
  );
  const controlRetentionMs = parseOptionalEnvInt(
    env.BOTMUX_REPLICA_CONTROL_RETENTION_MS,
    'BOTMUX_REPLICA_CONTROL_RETENTION_MS',
    60_000,
    90 * 24 * 60 * 60 * 1_000,
  );
  const gcIntervalMs = parseOptionalEnvInt(
    env.BOTMUX_REPLICA_GC_INTERVAL_MS,
    'BOTMUX_REPLICA_GC_INTERVAL_MS',
    10_000,
    24 * 60 * 60 * 1_000,
  );
  const replicaId = env.BOTMUX_REPLICA_ID?.trim()
    ? normalizeNewReplicaId(env.BOTMUX_REPLICA_ID)
    : resolveReplicaIdFromEnv(env, fallbackPrefix);
  return {
    enabled,
    replicaId,
    heartbeatMs,
    ttlMs,
    ...(maxSessions !== undefined ? { maxSessions } : {}),
    ...(loadSkewThreshold !== undefined ? { loadSkewThreshold } : {}),
    ...(nodeRetentionMs !== undefined ? { nodeRetentionMs } : {}),
    ...(controlRetentionMs !== undefined ? { controlRetentionMs } : {}),
    ...(gcIntervalMs !== undefined ? { gcIntervalMs } : {}),
  };
}

export function durableReplicaNodePrefixForReplica(replicaId: string): string {
  return `${DURABLE_REPLICA_POOL_NODE_PREFIX}${normalizeReplicaId(replicaId)}::`;
}

export function durableReplicaBotNodeKey(replicaId: string, larkAppId: string): string {
  return `${DURABLE_REPLICA_POOL_NODE_PREFIX}${normalizeReplicaId(replicaId)}::bot::${normalizeLarkAppId(larkAppId)}`;
}

export function durableReplicaHostNodeKey(replicaId: string): string {
  return `${DURABLE_REPLICA_POOL_NODE_PREFIX}${normalizeReplicaId(replicaId)}::host`;
}

export function durableReplicaControlKey(replicaId: string): string {
  return `${DURABLE_REPLICA_POOL_CONTROL_PREFIX}${normalizeReplicaId(replicaId)}`;
}

export function extractReplicaIdFromNodeKey(stateKey: string): string | undefined {
  if (!stateKey.startsWith(DURABLE_REPLICA_POOL_NODE_PREFIX)) return undefined;
  const rest = stateKey.slice(DURABLE_REPLICA_POOL_NODE_PREFIX.length);
  let candidate: string | undefined;
  if (rest.endsWith('::host')) {
    candidate = rest.slice(0, -'::host'.length);
  }
  // A bot key whose app id is literally "host" also ends with "::host"
  // (for example <replica>::bot::host); the host-suffix slice then leaves a
  // segment containing "::", so fall back to bot-suffix parsing.
  if (candidate === undefined || !isLegacyReplicaIdKeySegment(candidate)) {
    const botSep = rest.lastIndexOf('::bot::');
    if (botSep <= 0) return undefined;
    candidate = rest.slice(0, botSep);
    const appId = rest.slice(botSep + '::bot::'.length);
    try {
      normalizeLarkAppId(appId);
    } catch {
      return undefined;
    }
  }
  if (!candidate || !isLegacyReplicaIdKeySegment(candidate)) return undefined;
  return candidate;
}

function extractReplicaIdFromControlKey(stateKey: string): string | undefined {
  if (!stateKey.startsWith(DURABLE_REPLICA_POOL_CONTROL_PREFIX)) return undefined;
  const candidate = stateKey.slice(DURABLE_REPLICA_POOL_CONTROL_PREFIX.length);
  if (!candidate || !isLegacyReplicaIdKeySegment(candidate)) return undefined;
  return candidate;
}

const VALID_REPORTED_STATUS = new Set<ReplicaReportedStatus>(['serving', 'draining', 'offline']);
const VALID_CONTROL_MODE = new Set<ReplicaControlMode>(['serving', 'draining']);
const VALID_PAUSE_REASON = new Set<ReplicaClaimPausedReason>([
  'none',
  'operator_drain',
  'capacity_full',
  'load_skew',
  'shutdown',
]);

export function parseDurableReplicaNodeState(
  value: unknown,
  expected?: { replicaId?: string; component?: ReplicaComponentRole; larkAppId?: string },
): DurableReplicaNodeState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('replica node state must be an object');
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== DURABLE_REPLICA_POOL_VERSION || raw.type !== 'botmux.replica-pool.node') {
    throw new Error('replica node state has an incompatible envelope');
  }
  const replicaId = normalizeReplicaId(raw.replicaId);
  const component = raw.component === 'bot' || raw.component === 'host' ? raw.component : undefined;
  if (!component) throw new Error('replica node component must be bot or host');
  const larkAppId = component === 'bot'
    ? normalizeLarkAppId(raw.larkAppId)
    : optionalBoundedText(raw.larkAppId, 'larkAppId', 128);
  if (component === 'host' && larkAppId !== undefined) {
    throw new Error('host replica node state must not carry larkAppId');
  }
  if (typeof raw.status !== 'string' || !VALID_REPORTED_STATUS.has(raw.status as ReplicaReportedStatus)) {
    throw new Error('replica node status is invalid');
  }
  if (typeof raw.claimPausedReason !== 'string'
      || !VALID_PAUSE_REASON.has(raw.claimPausedReason as ReplicaClaimPausedReason)) {
    throw new Error('replica node claimPausedReason is invalid');
  }
  if (expected?.replicaId && replicaId !== expected.replicaId) {
    throw new Error('replica node replicaId mismatch');
  }
  if (expected?.component && component !== expected.component) {
    throw new Error('replica node component mismatch');
  }
  if (expected?.larkAppId && larkAppId !== expected.larkAppId) {
    throw new Error('replica node larkAppId mismatch');
  }
  const activeSessions = nonNegativeInt(raw.activeSessions, 'activeSessions');
  const activeTurns = nonNegativeInt(raw.activeTurns, 'activeTurns');
  const maxSessions = optionalPositiveInt(raw.maxSessions, 'maxSessions');
  const cpuPercent = optionalNonNegativeNumber(raw.cpuPercent, 'cpuPercent', 100_000);
  const memoryUsedBytes = optionalNonNegativeNumber(raw.memoryUsedBytes, 'memoryUsedBytes');
  const memoryLimitBytes = optionalNonNegativeNumber(raw.memoryLimitBytes, 'memoryLimitBytes');
  const versionTag = optionalBoundedText(raw.versionTag, 'versionTag', 128);
  const startedAt = nonNegativeInt(raw.startedAt, 'startedAt');
  const heartbeatAt = nonNegativeInt(raw.heartbeatAt, 'heartbeatAt');
  const expiresAt = nonNegativeInt(raw.expiresAt, 'expiresAt');
  const appliedControlGeneration = nonNegativeInt(raw.appliedControlGeneration, 'appliedControlGeneration');

  return {
    version: DURABLE_REPLICA_POOL_VERSION,
    type: 'botmux.replica-pool.node',
    replicaId,
    component,
    ...(larkAppId !== undefined ? { larkAppId } : {}),
    status: raw.status as ReplicaReportedStatus,
    claimPausedReason: raw.claimPausedReason as ReplicaClaimPausedReason,
    activeSessions,
    activeTurns,
    ...(maxSessions !== undefined ? { maxSessions } : {}),
    ...(cpuPercent !== undefined ? { cpuPercent } : {}),
    ...(memoryUsedBytes !== undefined ? { memoryUsedBytes } : {}),
    ...(memoryLimitBytes !== undefined ? { memoryLimitBytes } : {}),
    ...(versionTag !== undefined ? { versionTag } : {}),
    startedAt,
    heartbeatAt,
    expiresAt,
    appliedControlGeneration,
  };
}

export function parseDurableReplicaControlState(
  value: unknown,
  expected?: { replicaId?: string },
): DurableReplicaControlState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('replica control state must be an object');
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== DURABLE_REPLICA_POOL_VERSION || raw.type !== 'botmux.replica-pool.control') {
    throw new Error('replica control state has an incompatible envelope');
  }
  const replicaId = normalizeReplicaId(raw.replicaId);
  if (expected?.replicaId && replicaId !== expected.replicaId) {
    throw new Error('replica control replicaId mismatch');
  }
  if (typeof raw.mode !== 'string' || !VALID_CONTROL_MODE.has(raw.mode as ReplicaControlMode)) {
    throw new Error('replica control mode must be serving or draining');
  }
  const generation = nonNegativeInt(raw.generation, 'generation');
  if (generation < 1) throw new Error('replica control generation must be >= 1');
  const reason = optionalBoundedText(raw.reason, 'reason', 512);
  const requestedBy = optionalBoundedText(raw.requestedBy, 'requestedBy', 256);
  const requestedAt = nonNegativeInt(raw.requestedAt, 'requestedAt');

  return {
    version: DURABLE_REPLICA_POOL_VERSION,
    type: 'botmux.replica-pool.control',
    replicaId,
    mode: raw.mode as ReplicaControlMode,
    generation,
    ...(reason !== undefined ? { reason } : {}),
    ...(requestedBy !== undefined ? { requestedBy } : {}),
    requestedAt,
  };
}

function nodeKeyMatchesState(stateKey: string, state: DurableReplicaNodeState): boolean {
  const expectedKey = state.component === 'bot'
    ? durableReplicaBotNodeKey(state.replicaId, state.larkAppId!)
    : durableReplicaHostNodeKey(state.replicaId);
  return stateKey === expectedKey;
}

function controlKeyMatchesState(stateKey: string, state: DurableReplicaControlState): boolean {
  return stateKey === durableReplicaControlKey(state.replicaId);
}

async function* iterateAuxiliaryPrefix(
  store: DurableCoordinationStore,
  prefix: string,
  options?: { pageLimit?: number; maxPages?: number },
): AsyncGenerator<DurableAuxiliaryStateRecord[]> {
  if (!store.listAuxiliaryStates) {
    throw new Error('durable_replica_pool_listing_unavailable');
  }
  const pageLimit = options?.pageLimit ?? DURABLE_REPLICA_LIST_PAGE_LIMIT;
  const maxPages = options?.maxPages ?? DURABLE_REPLICA_LIST_MAX_PAGES;
  if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 1_000) {
    throw new Error('pageLimit must be an integer between 1 and 1000');
  }
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
    throw new Error('maxPages must be a positive safe integer');
  }
  let afterStateKey: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const res = await store.listAuxiliaryStates({
      prefix,
      ...(afterStateKey ? { afterStateKey } : {}),
      limit: pageLimit,
    });
    const matched = res.records.filter(record => record.stateKey.startsWith(prefix));
    if (matched.length > 0) yield matched;
    if (!res.nextStateKey) return;
    if (afterStateKey !== undefined && res.nextStateKey <= afterStateKey) {
      throw new Error('durable_replica_pool_cursor_not_advancing');
    }
    afterStateKey = res.nextStateKey;
  }
  throw new Error('durable_replica_pool_listing_limit_exceeded');
}

export function isReplicaNodeOnline(node: Pick<DurableReplicaNodeState, 'status' | 'expiresAt'>, now: number): boolean {
  return node.status !== 'offline' && node.expiresAt > now;
}

export function aggregateReplicaCluster(input: {
  nodes: readonly DurableReplicaNodeState[];
  controls: readonly DurableReplicaControlState[];
  now: number;
  quarantinedCount?: number;
  botAppIdFilter?: string;
}): DurableReplicaClusterSnapshot {
  const byReplica = new Map<string, {
    bots: Map<string, DurableReplicaNodeState>;
    host?: DurableReplicaNodeState;
    control?: DurableReplicaControlState;
  }>();

  const ensure = (replicaId: string) => {
    let bucket = byReplica.get(replicaId);
    if (!bucket) {
      bucket = { bots: new Map() };
      byReplica.set(replicaId, bucket);
    }
    return bucket;
  };

  for (const node of input.nodes) {
    const bucket = ensure(node.replicaId);
    if (node.component === 'host') {
      if (
        !bucket.host
        || node.heartbeatAt > bucket.host.heartbeatAt
        || (node.heartbeatAt === bucket.host.heartbeatAt && node.expiresAt >= bucket.host.expiresAt)
      ) {
        bucket.host = node;
      }
    } else if (node.larkAppId) {
      const existing = bucket.bots.get(node.larkAppId);
      if (
        !existing
        || node.heartbeatAt > existing.heartbeatAt
        || (node.heartbeatAt === existing.heartbeatAt && node.expiresAt >= existing.expiresAt)
      ) {
        bucket.bots.set(node.larkAppId, node);
      }
    }
  }
  for (const control of input.controls) {
    const bucket = ensure(control.replicaId);
    if (
      !bucket.control
      || control.generation > bucket.control.generation
      || (control.generation === bucket.control.generation && control.requestedAt >= bucket.control.requestedAt)
    ) {
      bucket.control = control;
    }
  }

  const replicas: AggregatedReplicaSnapshot[] = [];
  for (const replicaId of [...byReplica.keys()].sort()) {
    const bucket = byReplica.get(replicaId)!;
    const bucketBots = [...bucket.bots.values()];
    const control = bucket.control;
    const desiredMode: ReplicaControlMode = control?.mode ?? 'serving';
    const controlGeneration = control?.generation ?? 0;

    const botSnapshots: ReplicaBotSnapshot[] = bucketBots
      .sort((a, b) => (a.larkAppId ?? '').localeCompare(b.larkAppId ?? ''))
      .map(bot => {
        const online = isReplicaNodeOnline(bot, input.now);
        return {
          larkAppId: bot.larkAppId!,
          status: online ? bot.status : 'offline',
          liveness: online ? 'online' : 'offline',
          claimPausedReason: bot.claimPausedReason,
          activeSessions: online ? bot.activeSessions : 0,
          activeTurns: online ? bot.activeTurns : 0,
          ...(bot.maxSessions !== undefined ? { maxSessions: bot.maxSessions } : {}),
          heartbeatAt: bot.heartbeatAt,
          expiresAt: bot.expiresAt,
          appliedControlGeneration: bot.appliedControlGeneration,
        };
      });

    const hostOnline = bucket.host ? isReplicaNodeOnline(bucket.host, input.now) : false;
    const onlineBots = botSnapshots.filter(b => b.liveness === 'online');
    const liveness: 'online' | 'offline' = (onlineBots.length > 0 || hostOnline) ? 'online' : 'offline';

    const activeSessions = onlineBots.length > 0
      ? onlineBots.reduce((sum, b) => sum + b.activeSessions, 0)
      : (hostOnline && bucket.host ? bucket.host.activeSessions : 0);
    const activeTurns = onlineBots.length > 0
      ? onlineBots.reduce((sum, b) => sum + b.activeTurns, 0)
      : (hostOnline && bucket.host ? bucket.host.activeTurns : 0);

    // BOTMUX_REPLICA_MAX_SESSIONS is scoped to one bot daemon. Aggregate a
    // replica capacity only when every online bot is bounded; otherwise the
    // replica has no finite aggregate utilization ratio.
    const allBotsBounded = onlineBots.length > 0
      && onlineBots.every(bot => bot.maxSessions !== undefined);
    const maxSessions = allBotsBounded
      ? onlineBots.reduce((sum, bot) => sum + bot.maxSessions!, 0)
      : onlineBots.length === 0 && hostOnline
        ? bucket.host?.maxSessions
        : undefined;
    const utilizationRatio = maxSessions !== undefined && maxSessions > 0
      ? Number((activeSessions / maxSessions).toFixed(4))
      : undefined;

    const anyBotDraining = onlineBots.some(b => b.status === 'draining');
    const effectiveStatus: ReplicaReportedStatus = liveness === 'offline'
      ? 'offline'
      : (desiredMode === 'draining' || anyBotDraining || (hostOnline && bucket.host?.status === 'draining'))
        ? 'draining'
        : 'serving';

    const drainConfirmed = desiredMode === 'draining' && (
      liveness === 'offline'
      || (onlineBots.length > 0
        ? onlineBots.every(b => b.status === 'draining' && b.appliedControlGeneration >= controlGeneration)
        : Boolean(
          hostOnline
          && bucket.host
          && bucket.host.status === 'draining'
          && bucket.host.appliedControlGeneration >= controlGeneration,
        ))
    );
    const drained = desiredMode === 'draining' && drainConfirmed && activeTurns === 0 && activeSessions === 0;

    const pauseReasons = new Set<ReplicaClaimPausedReason>();
    for (const bot of onlineBots) {
      if (bot.claimPausedReason !== 'none') pauseReasons.add(bot.claimPausedReason);
    }
    if (hostOnline && bucket.host && bucket.host.claimPausedReason !== 'none') {
      pauseReasons.add(bucket.host.claimPausedReason);
    }

    const heartbeats = [
      ...bucketBots.map(b => b.heartbeatAt),
      ...(bucket.host ? [bucket.host.heartbeatAt] : []),
    ];
    const expiries = [
      ...bucketBots.map(b => b.expiresAt),
      ...(bucket.host ? [bucket.host.expiresAt] : []),
    ];
    const starts = [
      ...bucketBots.map(b => b.startedAt),
      ...(bucket.host ? [bucket.host.startedAt] : []),
    ];

    const cpuPercent = (hostOnline ? bucket.host?.cpuPercent : undefined)
      ?? bucketBots.find(b => isReplicaNodeOnline(b, input.now) && b.cpuPercent !== undefined)?.cpuPercent;
    const memoryUsedBytes = (hostOnline ? bucket.host?.memoryUsedBytes : undefined)
      ?? bucketBots.find(b => isReplicaNodeOnline(b, input.now) && b.memoryUsedBytes !== undefined)?.memoryUsedBytes;
    const memoryLimitBytes = (hostOnline ? bucket.host?.memoryLimitBytes : undefined)
      ?? bucketBots.find(b => isReplicaNodeOnline(b, input.now) && b.memoryLimitBytes !== undefined)?.memoryLimitBytes;
    const versionTag = (hostOnline ? bucket.host?.versionTag : undefined)
      ?? bucketBots.find(b => isReplicaNodeOnline(b, input.now) && b.versionTag !== undefined)?.versionTag
      ?? bucket.host?.versionTag
      ?? bucketBots.find(b => b.versionTag !== undefined)?.versionTag;

    replicas.push({
      replicaId,
      liveness,
      effectiveStatus,
      desiredMode,
      controlGeneration,
      drainConfirmed,
      drained,
      claimPausedReasons: [...pauseReasons].sort(),
      activeSessions,
      activeTurns,
      ...(maxSessions !== undefined ? { maxSessions } : {}),
      ...(utilizationRatio !== undefined ? { utilizationRatio } : {}),
      ...(cpuPercent !== undefined ? { cpuPercent } : {}),
      ...(memoryUsedBytes !== undefined ? { memoryUsedBytes } : {}),
      ...(memoryLimitBytes !== undefined ? { memoryLimitBytes } : {}),
      ...(versionTag !== undefined ? { versionTag } : {}),
      ...(starts.length > 0 ? { startedAt: Math.min(...starts) } : {}),
      ...(heartbeats.length > 0 ? { lastHeartbeatAt: Math.max(...heartbeats) } : {}),
      ...(expiries.length > 0 ? { expiresAt: Math.max(...expiries) } : {}),
      bots: botSnapshots,
      ...(control ? { control } : {}),
    });
  }

  let online = 0;
  let serving = 0;
  let draining = 0;
  let drainedCount = 0;
  let offline = 0;
  let totalActiveSessions = 0;
  let totalActiveTurns = 0;
  let boundedCapacityKnown = replicas.some(r => r.liveness === 'online');
  let totalMaxSessions = 0;

  for (const r of replicas) {
    if (r.liveness === 'online') {
      online += 1;
      totalActiveSessions += r.activeSessions;
      totalActiveTurns += r.activeTurns;
      if (r.maxSessions === undefined) {
        boundedCapacityKnown = false;
      } else {
        totalMaxSessions += r.maxSessions;
      }
    } else {
      offline += 1;
    }
    if (r.effectiveStatus === 'serving') serving += 1;
    else if (r.effectiveStatus === 'draining') draining += 1;
    if (r.drained) drainedCount += 1;
  }

  const target = selectTargetReplica(replicas, {
    ...(input.botAppIdFilter ? { larkAppId: input.botAppIdFilter } : {}),
  });

  return {
    observedAt: input.now,
    replicas,
    summary: {
      total: replicas.length,
      online,
      serving,
      draining,
      drained: drainedCount,
      offline,
      totalActiveSessions,
      totalActiveTurns,
      ...(boundedCapacityKnown && totalMaxSessions > 0 ? { totalMaxSessions } : {}),
    },
    ...(target ? { recommendedTarget: target.replicaId } : {}),
    quarantinedCount: input.quarantinedCount ?? 0,
  };
}

/**
 * Deterministic least-loaded replica selector for placement/routing.
 * App-scoped selection uses only the matching online bot. Utilization is used
 * only when every candidate has a finite cap; otherwise every candidate is
 * compared by absolute sessions, never by mixing ratios with raw counts.
 */
const TARGET_UNAVAILABLE_PAUSE_REASONS = new Set<ReplicaClaimPausedReason>([
  'shutdown',
  'operator_drain',
]);

const PEER_UNAVAILABLE_PAUSE_REASONS = new Set<ReplicaClaimPausedReason>([
  'shutdown',
  'operator_drain',
  'capacity_full',
]);

export function selectTargetReplica(
  replicas: readonly AggregatedReplicaSnapshot[],
  options?: {
    larkAppId?: string;
    excludeReplicaIds?: ReadonlySet<string>;
  },
): AggregatedReplicaSnapshot | undefined {
  const candidates: Array<{
    replica: AggregatedReplicaSnapshot;
    activeSessions: number;
    activeTurns: number;
    maxSessions?: number;
  }> = [];
  for (const replica of replicas) {
    if (replica.liveness !== 'online' || replica.effectiveStatus !== 'serving') continue;
    if (options?.excludeReplicaIds?.has(replica.replicaId)) continue;
    if (options?.larkAppId) {
      const bot = replica.bots.find(b => b.larkAppId === options.larkAppId);
      if (!bot || bot.liveness !== 'online' || bot.status !== 'serving') continue;
      if (TARGET_UNAVAILABLE_PAUSE_REASONS.has(bot.claimPausedReason)) continue;
      if (bot.maxSessions !== undefined && bot.activeSessions >= bot.maxSessions) continue;
      candidates.push({
        replica,
        activeSessions: bot.activeSessions,
        activeTurns: bot.activeTurns,
        ...(bot.maxSessions !== undefined ? { maxSessions: bot.maxSessions } : {}),
      });
      continue;
    }
    if (replica.claimPausedReasons.some(reason => TARGET_UNAVAILABLE_PAUSE_REASONS.has(reason))) continue;
    // Without an app filter, aggregate capacity is the sum of per-bot caps and
    // exists only when every online bot is bounded (see aggregateReplicaCluster).
    if (replica.maxSessions !== undefined && replica.activeSessions >= replica.maxSessions) continue;
    candidates.push({
      replica,
      activeSessions: replica.activeSessions,
      activeTurns: replica.activeTurns,
      ...(replica.maxSessions !== undefined ? { maxSessions: replica.maxSessions } : {}),
    });
  }
  if (candidates.length === 0) return undefined;

  const compareUtilization = candidates.every(candidate => candidate.maxSessions !== undefined);
  candidates.sort((a, b) => {
    const aLoad = compareUtilization ? a.activeSessions / a.maxSessions! : a.activeSessions;
    const bLoad = compareUtilization ? b.activeSessions / b.maxSessions! : b.activeSessions;
    if (aLoad !== bLoad) return aLoad - bLoad;
    if (a.activeTurns !== b.activeTurns) return a.activeTurns - b.activeTurns;
    if (a.activeSessions !== b.activeSessions) return a.activeSessions - b.activeSessions;
    const aCpu = a.replica.cpuPercent ?? Number.POSITIVE_INFINITY;
    const bCpu = b.replica.cpuPercent ?? Number.POSITIVE_INFINITY;
    if (aCpu !== bCpu) return aCpu - bCpu;
    return a.replica.replicaId.localeCompare(b.replica.replicaId);
  });
  return candidates[0]!.replica;
}

/**
 * Capacity-aware admission & drain gate evaluated by each daemon replica.
 *
 * Deadlock-freedom invariant: `load_skew` only yields when there is at least one
 * strictly less loaded, fresh, non-draining, non-saturated peer replica. When all
 * peers are offline, draining, saturated, or within `skewThreshold`, claiming
 * stays open so the cluster can never livelock.
 */
export function evaluateReplicaClaimGate(input: {
  selfReplicaId: string;
  larkAppId: string;
  localActiveSessions: number;
  maxSessions?: number;
  loadSkewThreshold?: number;
  control?: DurableReplicaControlState;
  cluster?: DurableReplicaClusterSnapshot;
}): ReplicaClaimGateDecision {
  const appliedControlGeneration = input.control?.generation ?? 0;
  if (input.control?.mode === 'draining') {
    return {
      pauseClaims: true,
      reason: 'operator_drain',
      effectiveStatus: 'draining',
      appliedControlGeneration,
    };
  }
  if (input.maxSessions !== undefined && input.localActiveSessions >= input.maxSessions) {
    return {
      pauseClaims: true,
      reason: 'capacity_full',
      effectiveStatus: 'serving',
      appliedControlGeneration,
    };
  }
  if (input.loadSkewThreshold !== undefined && input.loadSkewThreshold >= 1 && input.cluster) {
    const hasLighterHealthyPeer = input.cluster.replicas.some(peer => {
      if (peer.replicaId === input.selfReplicaId) return false;
      if (peer.liveness !== 'online' || peer.effectiveStatus !== 'serving') return false;
      const peerBot = peer.bots.find(b => b.larkAppId === input.larkAppId);
      if (!peerBot || peerBot.liveness !== 'online' || peerBot.status !== 'serving') return false;
      if (PEER_UNAVAILABLE_PAUSE_REASONS.has(peerBot.claimPausedReason)) return false;
      if (peerBot.maxSessions !== undefined && peerBot.activeSessions >= peerBot.maxSessions) return false;
      return peerBot.activeSessions + input.loadSkewThreshold! <= input.localActiveSessions;
    });
    if (hasLighterHealthyPeer) {
      return {
        pauseClaims: true,
        reason: 'load_skew',
        effectiveStatus: 'serving',
        appliedControlGeneration,
      };
    }
  }
  return {
    pauseClaims: false,
    reason: 'none',
    effectiveStatus: 'serving',
    appliedControlGeneration,
  };
}

export type PublishReplicaNodeResult =
  | { kind: 'published'; state: DurableReplicaNodeState; record: DurableAuxiliaryStateRecord }
  | { kind: 'occupied' | 'conflict' | 'stale_lease' | 'fenced' };

export type SetReplicaControlResult =
  | { kind: 'applied'; control: DurableReplicaControlState; record: DurableAuxiliaryStateRecord }
  | { kind: 'occupied' | 'conflict' | 'stale_lease' | 'fenced' };

export function createDurableReplicaPoolRegistry(input: {
  store: DurableCoordinationStore;
  ownerId: string;
  now?: () => number;
  ttlMs?: number;
  leaseDurationMs?: number;
}) {
  const ownerId = boundedText(input.ownerId, 'ownerId', 256);
  const now = input.now ?? Date.now;
  const ttlMs = input.ttlMs ?? DURABLE_REPLICA_TTL_DEFAULT_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 5_000 || ttlMs > 300_000) {
    throw new Error('replica pool ttlMs must be between 5000 and 300000');
  }
  if (input.leaseDurationMs !== undefined) {
    if (!Number.isSafeInteger(input.leaseDurationMs) || input.leaseDurationMs < 1_000) {
      throw new Error('replica pool leaseDurationMs must be a safe integer >= 1000');
    }
  }
  const leaseDurationMs = Math.min(input.leaseDurationMs ?? 15_000, ttlMs);

  async function writeNodeState(
    key: string,
    state: DurableReplicaNodeState,
  ): Promise<PublishReplicaNodeResult> {
    const acquired = await input.store.acquireSessionLease({
      sessionKey: key,
      ownerId,
      leaseDurationMs,
    });
    if (acquired.kind !== 'acquired') return { kind: 'occupied' };
    try {
      const current = await input.store.readAuxiliaryState(key);
      if (!current) {
        // Serialize initial node creation / post-GC revival against concurrent
        // control-key GC on the same replica so GC can never delete a draining
        // control while a replica is concurrently reviving.
        const controlKey = durableReplicaControlKey(state.replicaId);
        const controlLease = await input.store.acquireSessionLease({
          sessionKey: controlKey,
          ownerId,
          leaseDurationMs,
        });
        if (controlLease.kind !== 'acquired') return { kind: 'occupied' };
        try {
          const written = await input.store.writeAuxiliaryState({
            lease: acquired.lease,
            expectedRevision: null,
            value: state as unknown as DurableJson,
          });
          return written.kind === 'written'
            ? { kind: 'published', state, record: written.record }
            : { kind: written.kind };
        } finally {
          await input.store.releaseSessionLease(controlLease.lease).catch(() => undefined);
        }
      }
      const written = await input.store.writeAuxiliaryState({
        lease: acquired.lease,
        expectedRevision: current.revision,
        value: state as unknown as DurableJson,
      });
      return written.kind === 'written'
        ? { kind: 'published', state, record: written.record }
        : { kind: written.kind };
    } finally {
      await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
    }
  }

  return {
    async publishBotNode(nodeInput: {
      replicaId: string;
      larkAppId: string;
      status: ReplicaReportedStatus;
      claimPausedReason: ReplicaClaimPausedReason;
      activeSessions: number;
      activeTurns: number;
      maxSessions?: number;
      cpuPercent?: number;
      memoryUsedBytes?: number;
      memoryLimitBytes?: number;
      versionTag?: string;
      startedAt: number;
      appliedControlGeneration: number;
      expiresAt?: number;
    }): Promise<PublishReplicaNodeResult> {
      const ts = now();
      const state = parseDurableReplicaNodeState({
        version: DURABLE_REPLICA_POOL_VERSION,
        type: 'botmux.replica-pool.node',
        component: 'bot',
        ...nodeInput,
        replicaId: normalizeNewReplicaId(nodeInput.replicaId),
        heartbeatAt: ts,
        expiresAt: nodeInput.expiresAt ?? (nodeInput.status === 'offline' ? ts : ts + ttlMs),
      });
      return writeNodeState(durableReplicaBotNodeKey(state.replicaId, state.larkAppId!), state);
    },

    async publishHostNode(nodeInput: {
      replicaId: string;
      status: ReplicaReportedStatus;
      claimPausedReason?: ReplicaClaimPausedReason;
      activeSessions?: number;
      activeTurns?: number;
      maxSessions?: number;
      cpuPercent?: number;
      memoryUsedBytes?: number;
      memoryLimitBytes?: number;
      versionTag?: string;
      startedAt: number;
      appliedControlGeneration: number;
      expiresAt?: number;
    }): Promise<PublishReplicaNodeResult> {
      const ts = now();
      const state = parseDurableReplicaNodeState({
        version: DURABLE_REPLICA_POOL_VERSION,
        type: 'botmux.replica-pool.node',
        component: 'host',
        replicaId: normalizeNewReplicaId(nodeInput.replicaId),
        status: nodeInput.status,
        claimPausedReason: nodeInput.claimPausedReason ?? 'none',
        activeSessions: nodeInput.activeSessions ?? 0,
        activeTurns: nodeInput.activeTurns ?? 0,
        ...(nodeInput.maxSessions !== undefined ? { maxSessions: nodeInput.maxSessions } : {}),
        ...(nodeInput.cpuPercent !== undefined ? { cpuPercent: nodeInput.cpuPercent } : {}),
        ...(nodeInput.memoryUsedBytes !== undefined ? { memoryUsedBytes: nodeInput.memoryUsedBytes } : {}),
        ...(nodeInput.memoryLimitBytes !== undefined ? { memoryLimitBytes: nodeInput.memoryLimitBytes } : {}),
        ...(nodeInput.versionTag !== undefined ? { versionTag: nodeInput.versionTag } : {}),
        startedAt: nodeInput.startedAt,
        appliedControlGeneration: nodeInput.appliedControlGeneration,
        heartbeatAt: ts,
        expiresAt: nodeInput.expiresAt ?? (nodeInput.status === 'offline' ? ts : ts + ttlMs),
      });
      return writeNodeState(durableReplicaHostNodeKey(state.replicaId), state);
    },

    async readControl(replicaId: string): Promise<DurableReplicaControlState | undefined> {
      const normalizedId = normalizeReplicaId(replicaId);
      const record = await input.store.readAuxiliaryState(durableReplicaControlKey(normalizedId));
      if (!record) return undefined;
      return parseDurableReplicaControlState(record.value, { replicaId: normalizedId });
    },

    async setControlMode(controlInput: {
      replicaId: string;
      mode: ReplicaControlMode;
      reason?: string;
      requestedBy?: string;
    }): Promise<SetReplicaControlResult> {
      const replicaId = normalizeNewReplicaId(controlInput.replicaId);
      const key = durableReplicaControlKey(replicaId);
      const acquired = await input.store.acquireSessionLease({
        sessionKey: key,
        ownerId,
        leaseDurationMs,
      });
      if (acquired.kind !== 'acquired') return { kind: 'occupied' };
      try {
        const current = await input.store.readAuxiliaryState(key);
        let nextGeneration = 1;
        if (current) {
          try {
            const parsed = parseDurableReplicaControlState(current.value, { replicaId });
            nextGeneration = parsed.generation + 1;
          } catch {
            // Recover monotonically past a corrupt legacy record.
            nextGeneration = current.revision + 1;
          }
        }
        const control = parseDurableReplicaControlState({
          version: DURABLE_REPLICA_POOL_VERSION,
          type: 'botmux.replica-pool.control',
          replicaId,
          mode: controlInput.mode,
          generation: nextGeneration,
          ...(controlInput.reason !== undefined ? { reason: controlInput.reason } : {}),
          ...(controlInput.requestedBy !== undefined ? { requestedBy: controlInput.requestedBy } : {}),
          requestedAt: now(),
        });
        const written = await input.store.writeAuxiliaryState({
          lease: acquired.lease,
          expectedRevision: current?.revision ?? null,
          value: control as unknown as DurableJson,
        });
        return written.kind === 'written'
          ? { kind: 'applied', control, record: written.record }
          : { kind: written.kind };
      } finally {
        await input.store.releaseSessionLease(acquired.lease).catch(() => undefined);
      }
    },

    async listClusterSnapshot(options?: {
      botAppIdFilter?: string;
      includeOffline?: boolean;
      pageLimit?: number;
      maxPages?: number;
      onQuarantine?: (stateKey: string, error: unknown) => void;
    }): Promise<DurableReplicaClusterSnapshot> {
      const ts = now();
      const includeOffline = options?.includeOffline !== false;
      const paging = {
        ...(options?.pageLimit !== undefined ? { pageLimit: options.pageLimit } : {}),
        ...(options?.maxPages !== undefined ? { maxPages: options.maxPages } : {}),
      };
      const nodes: DurableReplicaNodeState[] = [];
      const controls: DurableReplicaControlState[] = [];
      const onlineReplicaIds = new Set<string>();
      let quarantinedCount = 0;

      for await (const page of iterateAuxiliaryPrefix(input.store, DURABLE_REPLICA_POOL_NODE_PREFIX, paging)) {
        for (const rec of page) {
          try {
            const parsed = parseDurableReplicaNodeState(rec.value);
            if (!nodeKeyMatchesState(rec.stateKey, parsed)) {
              throw new Error('replica node key does not match payload identity');
            }
            const online = isReplicaNodeOnline(parsed, ts);
            if (online) onlineReplicaIds.add(parsed.replicaId);
            if (includeOffline || online) {
              nodes.push(parsed);
            }
          } catch (error) {
            quarantinedCount += 1;
            options?.onQuarantine?.(rec.stateKey, error);
          }
        }
      }
      for await (const page of iterateAuxiliaryPrefix(input.store, DURABLE_REPLICA_POOL_CONTROL_PREFIX, paging)) {
        for (const rec of page) {
          try {
            const parsed = parseDurableReplicaControlState(rec.value);
            if (!controlKeyMatchesState(rec.stateKey, parsed)) {
              throw new Error('replica control key does not match payload identity');
            }
            if (includeOffline || onlineReplicaIds.has(parsed.replicaId)) {
              controls.push(parsed);
            }
          } catch (error) {
            quarantinedCount += 1;
            options?.onQuarantine?.(rec.stateKey, error);
          }
        }
      }
      return aggregateReplicaCluster({
        nodes,
        controls,
        now: ts,
        quarantinedCount,
        ...(options?.botAppIdFilter ? { botAppIdFilter: options.botAppIdFilter } : {}),
      });
    },

    async pruneStaleRecords(
      options?: PruneStaleReplicaRecordsOptions,
    ): Promise<PruneStaleReplicaRecordsResult> {
      const deleteAuxiliaryState = input.store.deleteAuxiliaryState;
      if (!deleteAuxiliaryState) {
        return {
          supported: false,
          skippedReason: 'unsupported',
          scannedNodes: 0,
          scannedControls: 0,
          deletedNodes: 0,
          deletedControls: 0,
          skippedOccupied: 0,
          skippedConflict: 0,
          remainingEligible: 0,
        };
      }
      const listAuxiliaryStates = input.store.listAuxiliaryStates;
      if (!listAuxiliaryStates) {
        throw new Error('durable_replica_pool_listing_unavailable');
      }
      const nodeRetentionMs = options?.nodeRetentionMs ?? DURABLE_REPLICA_NODE_RETENTION_DEFAULT_MS;
      const controlRetentionMs = options?.controlRetentionMs ?? DURABLE_REPLICA_CONTROL_RETENTION_DEFAULT_MS;
      const maxDeletesPerPass = options?.maxDeletesPerPass ?? DURABLE_REPLICA_GC_MAX_DELETES_PER_PASS;
      const pageLimit = options?.pageLimit ?? DURABLE_REPLICA_LIST_PAGE_LIMIT;
      const maxPages = options?.maxPages ?? DURABLE_REPLICA_LIST_MAX_PAGES;
      if (!Number.isSafeInteger(nodeRetentionMs) || nodeRetentionMs < 1_000) {
        throw new Error('nodeRetentionMs must be an integer >= 1000');
      }
      if (!Number.isSafeInteger(controlRetentionMs) || controlRetentionMs < 1_000) {
        throw new Error('controlRetentionMs must be an integer >= 1000');
      }
      if (!Number.isSafeInteger(maxDeletesPerPass) || maxDeletesPerPass < 1 || maxDeletesPerPass > 10_000) {
        throw new Error('maxDeletesPerPass must be an integer between 1 and 10000');
      }
      if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 1_000) {
        throw new Error('pageLimit must be an integer between 1 and 1000');
      }
      if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
        throw new Error('maxPages must be a positive safe integer');
      }
      const skipReplicaIds = options?.skipReplicaIds;
      const skipNodeKeys = options?.skipNodeKeys;

      if (options?.isCancelled?.()) {
        return {
          supported: true,
          abortedReason: 'cancelled',
          scannedNodes: 0,
          scannedControls: 0,
          deletedNodes: 0,
          deletedControls: 0,
          skippedOccupied: 0,
          skippedConflict: 0,
          remainingEligible: 0,
          truncated: true,
          ...(options?.startAfterNodeKey ? { nextNodeStateKey: options.startAfterNodeKey } : {}),
          ...(options?.startAfterControlKey ? { nextControlStateKey: options.startAfterControlKey } : {}),
        };
      }

      const gcLeaseDurationMs = Math.max(leaseDurationMs, 30_000);
      const gcLeaseRenewThresholdMs = Math.floor(gcLeaseDurationMs / 2);
      const gcLeaseAcquireStartedAt = now();
      const gcLease = await input.store.acquireSessionLease({
        sessionKey: DURABLE_REPLICA_POOL_GC_LEASE_KEY,
        ownerId,
        leaseDurationMs: gcLeaseDurationMs,
      });
      if (gcLease.kind !== 'acquired') {
        return {
          supported: true,
          skippedReason: 'occupied',
          scannedNodes: 0,
          scannedControls: 0,
          deletedNodes: 0,
          deletedControls: 0,
          skippedOccupied: 0,
          skippedConflict: 0,
          remainingEligible: 0,
        };
      }

      let activeGcLease = gcLease.lease;
      let lastGcLeaseConfirmedAt = gcLeaseAcquireStartedAt;
      let abortedReason: 'cancelled' | 'gc_lease_lost' | undefined;

      const ensureGcLeaseCurrent = async (): Promise<boolean> => {
        if (abortedReason) return false;
        if (options?.isCancelled?.()) {
          abortedReason = 'cancelled';
          return false;
        }
        const currentNow = now();
        if (
          currentNow < lastGcLeaseConfirmedAt
          || currentNow - lastGcLeaseConfirmedAt >= gcLeaseRenewThresholdMs
        ) {
          const renewStartedAt = currentNow;
          const renewed = await input.store.renewSessionLease({
            lease: activeGcLease,
            leaseDurationMs: gcLeaseDurationMs,
          });
          if (renewed.kind !== 'applied' || !renewed.lease) {
            abortedReason = 'gc_lease_lost';
            return false;
          }
          activeGcLease = renewed.lease;
          lastGcLeaseConfirmedAt = renewStartedAt;
        }
        return true;
      };

      try {
        let scannedNodes = 0;
        let scannedControls = 0;
        let deletedNodes = 0;
        let deletedControls = 0;
        let skippedOccupied = 0;
        let skippedConflict = 0;
        let remainingEligible = 0;
        let attempted = 0;
        let nodeScanTruncated = Boolean(options?.startAfterNodeKey);
        let controlScanTruncated = false;
        let nextNodeStateKey: string | undefined;
        let nextControlStateKey: string | undefined;
        const retainedReplicaIds = new Set<string>();

        const evaluateNodeRecord = (
          rec: DurableAuxiliaryStateRecord,
          checkNow: number,
        ): { eligible: boolean; replicaId?: string } => {
          const keyReplicaId = extractReplicaIdFromNodeKey(rec.stateKey);
          if (skipNodeKeys?.has(rec.stateKey)) {
            return { eligible: false, ...(keyReplicaId ? { replicaId: keyReplicaId } : {}) };
          }
          try {
            const parsed = parseDurableReplicaNodeState(rec.value);
            if (!nodeKeyMatchesState(rec.stateKey, parsed)) {
              throw new Error('replica node key mismatch');
            }
            const online = isReplicaNodeOnline(parsed, checkNow);
            const staleCutoff = Math.max(parsed.expiresAt, parsed.heartbeatAt) + nodeRetentionMs;
            if (online || staleCutoff > checkNow || skipReplicaIds?.has(parsed.replicaId)) {
              return { eligible: false, replicaId: parsed.replicaId };
            }
            return { eligible: true, replicaId: parsed.replicaId };
          } catch {
            // Unparseable or future-version record under node prefix: recover replicaId
            // from the validated key so self-skip and retention grace still protect it
            // and its matching control record during rolling upgrades.
            if ((keyReplicaId && skipReplicaIds?.has(keyReplicaId)) || rec.updatedAt + nodeRetentionMs > checkNow) {
              return { eligible: false, ...(keyReplicaId ? { replicaId: keyReplicaId } : {}) };
            }
            return { eligible: true, ...(keyReplicaId ? { replicaId: keyReplicaId } : {}) };
          }
        };

        const evaluateControlRecord = (
          rec: DurableAuxiliaryStateRecord,
          checkNow: number,
          checkRetained: boolean,
        ): { eligible: boolean; replicaId?: string } => {
          const keyReplicaId = extractReplicaIdFromControlKey(rec.stateKey);
          try {
            const parsed = parseDurableReplicaControlState(rec.value);
            if (!controlKeyMatchesState(rec.stateKey, parsed)) {
              throw new Error('replica control key mismatch');
            }
            if (
              (checkRetained && retainedReplicaIds.has(parsed.replicaId))
              || skipReplicaIds?.has(parsed.replicaId)
              || parsed.requestedAt + controlRetentionMs > checkNow
            ) {
              return { eligible: false, replicaId: parsed.replicaId };
            }
            return { eligible: true, replicaId: parsed.replicaId };
          } catch {
            if (
              (keyReplicaId && ((checkRetained && retainedReplicaIds.has(keyReplicaId)) || skipReplicaIds?.has(keyReplicaId)))
              || rec.updatedAt + controlRetentionMs > checkNow
            ) {
              return { eligible: false, ...(keyReplicaId ? { replicaId: keyReplicaId } : {}) };
            }
            return { eligible: true, ...(keyReplicaId ? { replicaId: keyReplicaId } : {}) };
          }
        };

        const tryDeleteNode = async (
          rec: DurableAuxiliaryStateRecord,
          replicaId: string | undefined,
        ): Promise<'deleted' | 'gone' | 'skipped' | 'aborted'> => {
          if (!(await ensureGcLeaseCurrent())) return 'aborted';
          attempted += 1;
          const keyLease = await input.store.acquireSessionLease({
            sessionKey: rec.stateKey,
            ownerId,
            leaseDurationMs,
          });
          if (keyLease.kind !== 'acquired') {
            skippedOccupied += 1;
            if (replicaId) retainedReplicaIds.add(replicaId);
            return 'skipped';
          }
          try {
            if (!(await ensureGcLeaseCurrent())) return 'aborted';
            const latest = await input.store.readAuxiliaryState(rec.stateKey);
            if (!latest) return 'gone';
            const recheck = evaluateNodeRecord(latest, now());
            if (latest.revision !== rec.revision || !recheck.eligible) {
              skippedConflict += 1;
              if (recheck.replicaId ?? replicaId) {
                retainedReplicaIds.add((recheck.replicaId ?? replicaId)!);
              }
              return 'skipped';
            }
            const res = await deleteAuxiliaryState.call(input.store, {
              lease: keyLease.lease,
              expectedRevision: latest.revision,
            });
            if (res.kind === 'deleted') {
              deletedNodes += 1;
              return 'deleted';
            }
            if (res.kind === 'not_found') return 'gone';
            skippedConflict += 1;
            if (replicaId) retainedReplicaIds.add(replicaId);
            return 'skipped';
          } finally {
            await input.store.releaseSessionLease(keyLease.lease).catch(() => undefined);
          }
        };

        const tryDeleteControl = async (
          rec: DurableAuxiliaryStateRecord,
          replicaId: string | undefined,
        ): Promise<'deleted' | 'gone' | 'skipped' | 'aborted'> => {
          if (!(await ensureGcLeaseCurrent())) return 'aborted';
          attempted += 1;
          const keyLease = await input.store.acquireSessionLease({
            sessionKey: rec.stateKey,
            ownerId,
            leaseDurationMs,
          });
          if (keyLease.kind !== 'acquired') {
            skippedOccupied += 1;
            return 'skipped';
          }
          try {
            if (!(await ensureGcLeaseCurrent())) return 'aborted';
            const latest = await input.store.readAuxiliaryState(rec.stateKey);
            if (!latest) return 'gone';
            const recheck = evaluateControlRecord(latest, now(), false);
            if (latest.revision !== rec.revision || !recheck.eligible) {
              skippedConflict += 1;
              return 'skipped';
            }
            // Cross-key safety check while holding the control key lease:
            // initial node creation / post-GC revival also acquires this exact
            // control key lease, so confirming zero node records under the
            // replica's prefix here prevents deleting an active/revived replica's
            // draining directive even across keys.
            const effectiveReplicaId = recheck.replicaId ?? replicaId;
            if (effectiveReplicaId) {
              const nodePrefix = isSafeReplicaId(effectiveReplicaId)
                ? durableReplicaNodePrefixForReplica(effectiveReplicaId)
                : `${DURABLE_REPLICA_POOL_NODE_PREFIX}${effectiveReplicaId}::`;
              let afterKey: string | undefined;
              let hasBlockingNode = false;
              let verifiedExhausted = false;
              for (let page = 0; page < maxPages; page += 1) {
                if (page > 0 && !(await ensureGcLeaseCurrent())) return 'aborted';
                const existingNodes = await listAuxiliaryStates.call(input.store, {
                  prefix: nodePrefix,
                  ...(afterKey ? { afterStateKey: afterKey } : {}),
                  limit: pageLimit,
                });
                // A record explicitly owned by another replica (for example a
                // legacy trailing-colon id sharing this raw prefix) may be
                // ignored. A record whose owner cannot be parsed (future
                // component/version keys during rolling upgrades) is unknown
                // and must fail closed rather than be treated as absent.
                const blockingNode = existingNodes.records.find(r => {
                  if (!r.stateKey.startsWith(nodePrefix)) return false;
                  const owner = extractReplicaIdFromNodeKey(r.stateKey);
                  return owner === undefined || owner === effectiveReplicaId;
                });
                if (blockingNode) {
                  hasBlockingNode = true;
                  break;
                }
                if (!existingNodes.nextStateKey) {
                  verifiedExhausted = true;
                  break;
                }
                if (afterKey !== undefined && existingNodes.nextStateKey <= afterKey) {
                  break;
                }
                afterKey = existingNodes.nextStateKey;
              }
              if (hasBlockingNode || !verifiedExhausted) {
                skippedConflict += 1;
                return 'skipped';
              }
            }
            const res = await deleteAuxiliaryState.call(input.store, {
              lease: keyLease.lease,
              expectedRevision: latest.revision,
            });
            if (res.kind === 'deleted') {
              deletedControls += 1;
              return 'deleted';
            }
            if (res.kind === 'not_found') return 'gone';
            skippedConflict += 1;
            return 'skipped';
          } finally {
            await input.store.releaseSessionLease(keyLease.lease).catch(() => undefined);
          }
        };

        // Phase 1: stream node prefix and prune incrementally so over-cap stores
        // still make monotonic forward progress every pass.
        let afterNodeKey = options?.startAfterNodeKey;
        let lastHandledNodeKey = afterNodeKey;
        let hitNodeBudget = false;
        let nodePagesExhausted = false;
        for (let page = 0; page < maxPages; page += 1) {
          if (!(await ensureGcLeaseCurrent())) break;
          const res = await listAuxiliaryStates.call(input.store, {
            prefix: DURABLE_REPLICA_POOL_NODE_PREFIX,
            ...(afterNodeKey ? { afterStateKey: afterNodeKey } : {}),
            limit: pageLimit,
          });
          const matched = res.records.filter(r => r.stateKey.startsWith(DURABLE_REPLICA_POOL_NODE_PREFIX));
          const ts = now();
          for (const rec of matched) {
            if (!(await ensureGcLeaseCurrent())) break;
            scannedNodes += 1;
            const verdict = evaluateNodeRecord(rec, ts);
            if (!verdict.eligible) {
              if (verdict.replicaId) retainedReplicaIds.add(verdict.replicaId);
              lastHandledNodeKey = rec.stateKey;
              continue;
            }
            if (attempted >= maxDeletesPerPass) {
              remainingEligible += 1;
              hitNodeBudget = true;
              nodeScanTruncated = true;
              nextNodeStateKey = lastHandledNodeKey;
              break;
            }
            const outcome = await tryDeleteNode(rec, verdict.replicaId);
            if (outcome === 'aborted') break;
            lastHandledNodeKey = rec.stateKey;
          }
          if (abortedReason || hitNodeBudget) break;
          if (!res.nextStateKey) {
            nodePagesExhausted = true;
            break;
          }
          if (afterNodeKey !== undefined && res.nextStateKey <= afterNodeKey) {
            throw new Error('durable_replica_pool_cursor_not_advancing');
          }
          afterNodeKey = res.nextStateKey;
          lastHandledNodeKey = res.nextStateKey;
          if (page + 1 >= maxPages) {
            nodeScanTruncated = true;
            nextNodeStateKey = res.nextStateKey;
          }
        }
        if (abortedReason) {
          nodeScanTruncated = true;
          nextNodeStateKey = lastHandledNodeKey;
          if (options?.startAfterControlKey) {
            nextControlStateKey = options.startAfterControlKey;
          }
        } else if (options?.startAfterNodeKey && nodePagesExhausted && !hitNodeBudget) {
          // Resumed node scan reached the end of the prefix; reset cursor for the next full pass.
          nextNodeStateKey = undefined;
          if (options?.startAfterControlKey) {
            nextControlStateKey = options.startAfterControlKey;
          }
        } else if (nodeScanTruncated && options?.startAfterControlKey) {
          nextControlStateKey = options.startAfterControlKey;
        }

        // Phase 2: scan & prune orphaned controls only when the full node prefix
        // was scanned cleanly from the start, ensuring retainedReplicaIds is complete.
        if (!abortedReason && !nodeScanTruncated) {
          if (attempted >= maxDeletesPerPass) {
            controlScanTruncated = true;
            nextControlStateKey = options?.startAfterControlKey;
          } else {
            let afterControlKey = options?.startAfterControlKey;
            let lastHandledControlKey = afterControlKey;
            let hitControlBudget = false;
            for (let page = 0; page < maxPages; page += 1) {
              if (!(await ensureGcLeaseCurrent())) break;
              const res = await listAuxiliaryStates.call(input.store, {
                prefix: DURABLE_REPLICA_POOL_CONTROL_PREFIX,
                ...(afterControlKey ? { afterStateKey: afterControlKey } : {}),
                limit: pageLimit,
              });
              const matched = res.records.filter(r => r.stateKey.startsWith(DURABLE_REPLICA_POOL_CONTROL_PREFIX));
              const ts = now();
              for (const rec of matched) {
                if (!(await ensureGcLeaseCurrent())) break;
                scannedControls += 1;
                const verdict = evaluateControlRecord(rec, ts, true);
                if (!verdict.eligible) {
                  lastHandledControlKey = rec.stateKey;
                  continue;
                }
                if (attempted >= maxDeletesPerPass) {
                  remainingEligible += 1;
                  hitControlBudget = true;
                  controlScanTruncated = true;
                  nextControlStateKey = lastHandledControlKey;
                  break;
                }
                const outcome = await tryDeleteControl(rec, verdict.replicaId);
                if (outcome === 'aborted') break;
                lastHandledControlKey = rec.stateKey;
              }
              if (abortedReason || hitControlBudget) break;
              if (!res.nextStateKey) break;
              if (afterControlKey !== undefined && res.nextStateKey <= afterControlKey) {
                throw new Error('durable_replica_pool_cursor_not_advancing');
              }
              afterControlKey = res.nextStateKey;
              lastHandledControlKey = res.nextStateKey;
              if (page + 1 >= maxPages) {
                controlScanTruncated = true;
                nextControlStateKey = res.nextStateKey;
              }
            }
            if (abortedReason) {
              controlScanTruncated = true;
              nextControlStateKey = lastHandledControlKey;
            }
          }
        }

        const truncated = nodeScanTruncated || controlScanTruncated;
        return {
          supported: true,
          ...(abortedReason ? { abortedReason } : {}),
          scannedNodes,
          scannedControls,
          deletedNodes,
          deletedControls,
          skippedOccupied,
          skippedConflict,
          remainingEligible,
          ...(truncated ? { truncated: true } : {}),
          ...(nextNodeStateKey ? { nextNodeStateKey } : {}),
          ...(nextControlStateKey ? { nextControlStateKey } : {}),
        };
      } finally {
        if (abortedReason !== 'gc_lease_lost') {
          await input.store.releaseSessionLease(activeGcLease).catch(() => undefined);
        }
      }
    },
  };
}
