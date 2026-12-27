/**
 * Usage ledger — durable per-turn token usage records.
 *
 * On every turn boundary (working→idle edge, session close) the daemon takes
 * a cumulative token snapshot of the session's transcript (via the cached
 * reader in cost-calculator) and appends the positive delta as one
 * self-describing JSON line to a daily ledger file.
 *
 * The ledger is the stable contract for external usage trackers (kaboo-cli
 * reads it the same way it reads HappyClaw's usage_records table):
 *   ~/.botmux/usage/usage-YYYY-MM-DD.jsonl   (UTC date, append-only)
 *   ~/.botmux/usage/state.json               (per-session baselines)
 *
 * Records intentionally carry redundant context (larkAppId, chatId, title,
 * callerOpenId, cumulative totals) so a single excerpted line self-validates
 * without joining back to sessions.json.
 */
import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { isJsonObject, readJsonFileSoft } from '../utils/json-file.js';
import { logger } from '../utils/logger.js';
import { scanJsonlFromFd } from './jsonl-cursor.js';
import {
  getSessionUsageRecovery,
  getSessionTokenUsage,
  legacyClaudeMigrationDelta,
  type SessionTokenUsage,
} from '../core/cost-calculator.js';
import { estimateCostCny, type ResolvedModelPricing } from './model-pricing.js';
import type { DaemonSession } from '../core/types.js';
import { modelTokenDeltas, normalizeModelTokenUsage, type ModelTokenUsage } from './model-token-usage.js';
import { resolveRecordProviderAttribution, type UsageProviderConfig } from './usage-provider.js';

export type InputTokenSemantics = 'includes_cache' | 'uncached';

export interface UsageLedgerRecord {
  v: 2;
  /** `inputTokens` / `totalInputTokens` exclude both cache buckets. */
  inputTokenSemantics: 'uncached';
  /** Claude whole-message replacement semantics. Absence on an older row means
   *  its baseline may still use legacy first-message.id-wins accounting. */
  claudeMessageGroups?: 1;
  /** 'ownership' marks a zero-delta marker written at session spawn so
   *  consumers can exclude the session from native parsers BEFORE its first
   *  positive delta lands; 'reset' durably records a new baseline epoch with
   *  zero usage deltas. Neither is a billable event. 'checkpoint' records a
   *  non-billable anchor or an identity-only advance (a new
   *  nativeCheckpoint / cliSessionId, e.g. an equal-total switch between
   *  duplicate transcript paths) as a replayable zero-delta control line that
   *  carries modelTotals and bumps the epoch, giving identity moves a total
   *  order (and distinct deterministic recordIds) across cycles, equal
   *  timestamps, state loss and ledger-only restart. */
  kind?: 'ownership' | 'reset' | 'checkpoint';
  recordId: string;
  ts: string;
  nativeCheckpoint?: string;
  /** A zero-delta, pre-ownership scan frontier. It is a recovery anchor, not
   *  proof that BotMux owned the cumulative totals before ownedSince. */
  recoveryAnchor?: true;
  /** Native-event-time boundary shared with the ownership marker. */
  ownedSince?: number;
  /** Complete-line transcript provenance, persisted only for recovery anchors. */
  nativeOffset?: number;
  nativeDev?: number;
  nativeIno?: number;
  /** Durable scan coordinates are separate from the token checkpoint above. */
  recoveryScanOffset?: number;
  recoveryScanLineOffset?: number;
  recoveryScanCheckpoint?: string;
  recoveryScanDev?: number;
  recoveryScanIno?: number;
  recoveryTokenAt?: number | null;
  recoveryPreviousAt?: number | null;
  recoveryReplaying?: true;
  recoveryNotice?: SessionTokenUsage['recoveryNotice'];
  /** Monotonic per-thread recovery append order, independent of native ts. */
  recoveryGeneration?: number;
  /** Baseline reset epoch this delta was measured in — lets the ledger itself
   *  re-seed a lost baseline (crash recovery) without ambiguity. */
  epoch: number;
  larkAppId?: string;
  sessionId: string;
  cliId?: string;
  cliSessionId?: string;
  chatId?: string;
  title?: string;
  workingDir?: string;
  /** open_id of the user whose message triggered this turn — attribution
   *  metadata only; usage is billed to the machine owner. */
  callerOpenId?: string;
  /** Explicit upstream provider attribution; omitted when unconfigured or mixed across models. */
  provider?: string;
  model: string;
  /** Attribution of this delta; a mixed delta has model="". */
  models?: Array<ModelTokenUsage & { costCny?: number; provider?: string }>;
  /** Cumulative attribution, committed with the same append as the delta so
   * restart recovery does not depend on a later state-file write. */
  modelTotals?: ModelTokenUsage[];
  /** Positive deltas since the previous record of this session. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  /** Cumulative transcript totals at record time, for self-validation. */
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreateTokens: number;
  /** 人民币估算金额（delta 口径，按模型定价表折算）。缺省 = 未定价/未知
   *  模型或未接定价，绝非 0——消费方必须按字段存在性判断。 */
  costCny?: number;
}

export interface RecordSessionUsageArgs {
  sessionId: string;
  usage: SessionTokenUsage;
  larkAppId?: string;
  cliId?: string;
  cliSessionId?: string;
  chatId?: string;
  title?: string;
  workingDir?: string;
  callerOpenId?: string;
  /** 定价覆盖（按 bot 解析后的结果）；缺省时走进程级 pricingResolver。 */
  pricing?: ResolvedModelPricing;
  /** 显式单次调用 Provider 归属覆盖；优先于 usageProvider / providerResolver。 */
  provider?: string;
  /** Provider 规则覆盖（按 bot 解析后的结果）；缺省时走进程级 providerResolver。 */
  usageProvider?: UsageProviderConfig;
  /** Native usage event time; persistence and retention still use now. */
  occurredAt?: Date;
  /** Injectable for tests; defaults to wall clock. */
  now?: Date;
  /** Injectable for tests; defaults to ~/.botmux/usage (BOTMUX_USAGE_DIR overrides). */
  ledgerDir?: string;
}

interface SessionBaseline {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  /** Missing on v1 state/ledger baselines. For Codex/TraeX/Aiden those legacy
   *  baselines used includes_cache prompt input and must be migrated once. */
  inputTokenSemantics?: InputTokenSemantics;
  claudeMessageGroups?: 1;
  recordedAt: string;
  nativeCheckpoint?: string;
  /** Byte offset paired with the native checkpoint for bounded post-anchor
   *  recovery. Persisted in state and dedicated recovery-anchor JSONL rows. */
  nativeOffset?: number;
  /** Transcript identity paired with nativeOffset on a recovery anchor. */
  nativeDev?: number;
  nativeIno?: number;
  recoveryScanOffset?: number;
  recoveryScanLineOffset?: number;
  recoveryScanCheckpoint?: string;
  recoveryScanDev?: number;
  recoveryScanIno?: number;
  recoveryTokenAt?: number | null;
  recoveryPreviousAt?: number | null;
  recoveryReplaying?: true;
  recoveryNotice?: SessionTokenUsage['recoveryNotice'];
  /** Monotonic per-thread recovery append order, independent of native ts. */
  recoveryGeneration?: number;
  /** True only for a non-billable pre-ownership recovery frontier. */
  recoveryAnchor?: true;
  ownedSince?: number;
  /** Aggregate model at the checkpoint, used only to seed bounded recovery. */
  model?: string;
  /** Native conversation identity paired with the checkpoint. AtomCode bucket
   *  high-water applies only while this identity is unchanged; /new must reset. */
  cliSessionId?: string;
  /** State-only anchors waiting for a journal write, at most one per thread. */
  pendingCodexAnchors?: Omit<SessionBaseline, 'pendingCodexAnchors'>[];
  /** Bumped on every baseline reset (shrink, explicit anchor) so identical
   *  totals transitions in different epochs get distinct recordIds. */
  epoch?: number;
  models?: ModelTokenUsage[];
}

interface LedgerState {
  v: 2;
  sessions: { [sessionId: string]: SessionBaseline };
}

/** Last authoritative baseline per session, kept in memory: the hot path
 *  never rescans the ledger, and a lost/stale state file inside one process
 *  lifetime cannot regress the baseline. */
const sessionBaselineMemory = new Map<string, SessionBaseline | null>();

export interface UsageLedgerIndexStats {
  dirCount: number;
  fileReadCount: number;
  incrementalReadCount: number;
  fullRebuildCount: number;
  bytesRead: number;
  cachedDirFiles: number;
  cachedSessions: number;
}

const DAILY_LEDGER_FILE_RE = /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/;
const MAX_INDEXED_LEDGER_DIRS = 32;
const BOUNDARY_CHECK_BYTES = 64;

interface BaselineCandidate {
  fileName: string;
  lineOffset: number;
  baseline: SessionBaseline;
}

interface LedgerBucketSummary {
  larkAppId: unknown;
  cliId: unknown;
  cliSessionId: unknown;
  hasIdentity: boolean;
  ownedSince?: number;
  bestStandard?: BaselineCandidate;
  bestLegacyCache?: BaselineCandidate;
  hasLegacySemantics: boolean;
}

interface LedgerFileSessionSummary {
  buckets: Map<string, LedgerBucketSummary>;
  hasRecoveryAnchor: boolean;
}

interface LedgerFileIndex {
  name: string;
  fullPath: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  committedOffset: number;
  boundaryTail: Buffer;
  hasTornTail: boolean;
  pendingTail: string;
  corruptLines: string[];
  sessions: Map<string, LedgerFileSessionSummary>;
}

interface DirSessionEntry {
  buckets: Map<string, LedgerBucketSummary>;
  recoveryAnchorFiles: number;
}

interface LedgerDirIndex {
  dir: string;
  files: Map<string, LedgerFileIndex>;
  sessions: Map<string, DirSessionEntry>;
  tornFileNames: Set<string>;
  corruptFileNames: Set<string>;
}

/** Bounded LRU incremental baseline index per ledger directory. Eliminates
 *  full-directory rescans when new sessions or restarted sessions resolve
 *  their baseline, while staying exact under external appends, truncations,
 *  deletions and inode replacements. */
const ledgerDirIndices = new Map<string, LedgerDirIndex>();

const ledgerIndexStats = {
  fileReadCount: 0,
  incrementalReadCount: 0,
  fullRebuildCount: 0,
  bytesRead: 0,
};

export function __getUsageLedgerIndexStatsForTest(ledgerDir?: string): UsageLedgerIndexStats {
  let cachedDirFiles = 0;
  let cachedSessions = 0;
  if (ledgerDir !== undefined) {
    const dirIndex = ledgerDirIndices.get(resolve(ledgerDir));
    if (dirIndex) {
      cachedDirFiles = dirIndex.files.size;
      cachedSessions = dirIndex.sessions.size;
    }
  } else {
    for (const dirIndex of ledgerDirIndices.values()) {
      cachedDirFiles += dirIndex.files.size;
      cachedSessions += dirIndex.sessions.size;
    }
  }
  return {
    dirCount: ledgerDirIndices.size,
    fileReadCount: ledgerIndexStats.fileReadCount,
    incrementalReadCount: ledgerIndexStats.incrementalReadCount,
    fullRebuildCount: ledgerIndexStats.fullRebuildCount,
    bytesRead: ledgerIndexStats.bytesRead,
    cachedDirFiles,
    cachedSessions,
  };
}

export function __resetUsageLedgerMemoryForTest(): void {
  sessionBaselineMemory.clear();
  ledgerDirIndices.clear();
  ledgerIndexStats.fileReadCount = 0;
  ledgerIndexStats.incrementalReadCount = 0;
  ledgerIndexStats.fullRebuildCount = 0;
  ledgerIndexStats.bytesRead = 0;
  ownershipWritten.clear();
  pricingResolver = null;
  providerResolver = null;
  recordSink = null;
}

// ─── Cost governance seams ───────────────────────────────────────────────────
// 进程级注册缝，由 daemon 启动段接线：pricingResolver 把 larkAppId 解析成
// bot 的定价配置（bots.json pricing 块 → 内置表），providerResolver 解析
// bots.json 的 usageProvider 块，recordSink 在每条正 delta 记录成功落盘后
// 被动喂给预算累加器（budget-tracker）。默认都不接线，ledger 行为与之前完全
// 一致；sink 内异常被 catch，绝不影响主路径。

export type UsageLedgerPricingResolver = (larkAppId?: string) => ResolvedModelPricing | undefined;
export type UsageLedgerProviderResolver = (larkAppId?: string) => UsageProviderConfig | undefined;
export type UsageLedgerRecordSink = (record: UsageLedgerRecord) => void;

let pricingResolver: UsageLedgerPricingResolver | null = null;
let providerResolver: UsageLedgerProviderResolver | null = null;
let recordSink: UsageLedgerRecordSink | null = null;

export function setUsageLedgerPricingResolver(resolver: UsageLedgerPricingResolver | null): void {
  pricingResolver = resolver;
}

export function setUsageLedgerProviderResolver(resolver: UsageLedgerProviderResolver | null): void {
  providerResolver = resolver;
}

export function setUsageLedgerRecordSink(sink: UsageLedgerRecordSink | null): void {
  recordSink = sink;
}

/** Ownership markers already written by this process. */
const ownershipWritten = new Set<string>();

function baselineMemoryKey(dir: string, larkAppId: string | undefined, sessionId: string): string {
  return `${dir}\u0000${larkAppId ?? ''}\u0000${sessionId}`;
}

function finiteNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function isClaudeUsageCli(cliId: string | undefined): boolean {
  return cliId === 'claude-code' || cliId === 'seed' || cliId === 'relay' || cliId === 'genius';
}

function claudeBaselineVersion(cliId: string | undefined): { claudeMessageGroups?: 1 } {
  return isClaudeUsageCli(cliId) ? { claudeMessageGroups: 1 } : {};
}

function inputTokenSemantics(v: unknown): InputTokenSemantics | undefined {
  return v === 'includes_cache' || v === 'uncached' ? v : undefined;
}

/** Convert any persisted baseline into the producer's current mutually
 *  exclusive accounting contract before comparing candidates or diffing.
 *  v1 Codex/TraeX/Aiden baselines had no marker and stored raw includes_cache input;
 *  other v1 producers already stored uncached input and remain unchanged. */
function normalizeBaseline(
  baseline: SessionBaseline | undefined | null,
  cliId: string | undefined,
): SessionBaseline | undefined {
  if (!baseline) return undefined;
  const semantics = inputTokenSemantics(baseline.inputTokenSemantics);
  const semanticsPresent = Object.prototype.hasOwnProperty.call(baseline, 'inputTokenSemantics');
  const includedCache = semantics === 'includes_cache'
    || (!semanticsPresent && (cliId === 'codex' || cliId === 'traex' || cliId === 'aiden'));
  if (!includedCache) {
    return { ...baseline, inputTokenSemantics: 'uncached' };
  }

  // Mirror the native parser's bounded partitioning. Persisted legacy cache
  // counters can be inconsistent; each bucket is capped by the remaining raw
  // prompt total so the migrated buckets still sum exactly to that total.
  const rawInputTokens = Math.max(0, baseline.inputTokens);
  const cacheReadTokens = Math.min(rawInputTokens, Math.max(0, baseline.cacheReadTokens));
  const afterCacheRead = rawInputTokens - cacheReadTokens;
  const cacheCreateTokens = Math.min(afterCacheRead, Math.max(0, baseline.cacheCreateTokens));
  return {
    ...baseline,
    inputTokens: afterCacheRead - cacheCreateTokens,
    cacheReadTokens,
    cacheCreateTokens,
    inputTokenSemantics: 'uncached',
  };
}

function encodeBucketField(v: unknown): string {
  if (v === undefined) return 'U';
  if (typeof v === 'string') return `S:${v}`;
  return `O:${typeof v}:${String(v)}`;
}

function ledgerBucketKey(larkAppId: unknown, cliId: unknown, cliSessionId: unknown): string {
  return `${encodeBucketField(larkAppId)}\u0000${encodeBucketField(cliId)}\u0000${encodeBucketField(cliSessionId)}`;
}

function updateBoundaryTail(prev: Buffer, appendedUtf8: Buffer): Buffer {
  if (appendedUtf8.length === 0) return prev;
  if (appendedUtf8.length >= BOUNDARY_CHECK_BYTES) {
    return Buffer.from(appendedUtf8.subarray(appendedUtf8.length - BOUNDARY_CHECK_BYTES));
  }
  const combined = prev.length === 0 ? appendedUtf8 : Buffer.concat([prev, appendedUtf8]);
  if (combined.length <= BOUNDARY_CHECK_BYTES) return Buffer.from(combined);
  return Buffer.from(combined.subarray(combined.length - BOUNDARY_CHECK_BYTES));
}

function mergeCandidate(
  existing: BaselineCandidate | undefined,
  incoming: BaselineCandidate | undefined,
): BaselineCandidate | undefined {
  if (!existing) return incoming;
  if (!incoming) return existing;
  // Mirror full-scan encounter order: newer daily file first (descending
  // filename), and earlier byte offset first within the same file.
  let first = existing;
  let second = incoming;
  const sameFile = existing.fileName === incoming.fileName;
  if (sameFile ? incoming.lineOffset < existing.lineOffset : incoming.fileName > existing.fileName) {
    first = incoming;
    second = existing;
  }
  const winner = newerBaseline(first.baseline, second.baseline, sameFile);
  return winner === second.baseline ? second : first;
}

function extractRawLedgerBaseline(latest: Record<string, any>): { raw: SessionBaseline; hasLegacySemantics: boolean } {
  const semanticsPresent = Object.prototype.hasOwnProperty.call(latest, 'inputTokenSemantics');
  const raw: SessionBaseline = {
    inputTokens: finiteNum(latest.totalInputTokens),
    outputTokens: finiteNum(latest.totalOutputTokens),
    cacheReadTokens: finiteNum(latest.totalCacheReadTokens),
    cacheCreateTokens: finiteNum(latest.totalCacheCreateTokens),
    ...(semanticsPresent ? { inputTokenSemantics: latest.inputTokenSemantics } : {}),
    ...(latest.claudeMessageGroups === 1 ? { claudeMessageGroups: 1 as const } : {}),
    recordedAt: typeof latest.ts === 'string' ? latest.ts : new Date(0).toISOString(),
    ...(typeof latest.nativeCheckpoint === 'string' ? { nativeCheckpoint: latest.nativeCheckpoint } : {}),
    ...(latest.recoveryAnchor === true ? {
      recoveryAnchor: true as const,
      ...(latest.recoveryReplaying === true ? { recoveryReplaying: true as const } : {}),
      ...(latest.recoveryNotice ? { recoveryNotice: latest.recoveryNotice } : {}),
      ...(typeof latest.recoveryGeneration === 'number' && Number.isSafeInteger(latest.recoveryGeneration)
        && latest.recoveryGeneration > 0 ? { recoveryGeneration: latest.recoveryGeneration } : {}),
      ...(typeof latest.ownedSince === 'number' && Number.isFinite(latest.ownedSince)
        ? { ownedSince: latest.ownedSince } : {}),
      ...(typeof latest.nativeOffset === 'number' && Number.isSafeInteger(latest.nativeOffset) && latest.nativeOffset >= 0
        ? { nativeOffset: latest.nativeOffset } : {}),
      ...(typeof latest.nativeDev === 'number' && Number.isFinite(latest.nativeDev)
        ? { nativeDev: latest.nativeDev } : {}),
      ...(typeof latest.nativeIno === 'number' && Number.isFinite(latest.nativeIno)
        ? { nativeIno: latest.nativeIno } : {}),
      ...(typeof latest.recoveryScanOffset === 'number' && Number.isSafeInteger(latest.recoveryScanOffset)
        && latest.recoveryScanOffset > 0 ? { recoveryScanOffset: latest.recoveryScanOffset } : {}),
      ...(typeof latest.recoveryScanLineOffset === 'number' && Number.isSafeInteger(latest.recoveryScanLineOffset)
        && latest.recoveryScanLineOffset >= 0 ? { recoveryScanLineOffset: latest.recoveryScanLineOffset } : {}),
      ...(typeof latest.recoveryScanCheckpoint === 'string' && latest.recoveryScanCheckpoint
        ? { recoveryScanCheckpoint: latest.recoveryScanCheckpoint } : {}),
      ...(typeof latest.recoveryScanDev === 'number' && Number.isFinite(latest.recoveryScanDev)
        ? { recoveryScanDev: latest.recoveryScanDev } : {}),
      ...(typeof latest.recoveryScanIno === 'number' && Number.isFinite(latest.recoveryScanIno)
        ? { recoveryScanIno: latest.recoveryScanIno } : {}),
      ...(latest.recoveryTokenAt === null ? { recoveryTokenAt: null }
        : typeof latest.recoveryTokenAt === 'number' && Number.isFinite(latest.recoveryTokenAt)
          ? { recoveryTokenAt: latest.recoveryTokenAt } : {}),
      ...(latest.recoveryPreviousAt === null ? { recoveryPreviousAt: null }
        : typeof latest.recoveryPreviousAt === 'number' && Number.isFinite(latest.recoveryPreviousAt)
          ? { recoveryPreviousAt: latest.recoveryPreviousAt } : {}),
    } : {}),
    ...(typeof latest.model === 'string' ? { model: latest.model } : {}),
    ...(typeof latest.cliSessionId === 'string' ? { cliSessionId: latest.cliSessionId } : {}),
    epoch: finiteNum(latest.epoch),
    models: normalizeModelTokenUsage(latest.modelTotals, {
      inputTokens: finiteNum(latest.totalInputTokens), outputTokens: finiteNum(latest.totalOutputTokens),
      cacheReadTokens: finiteNum(latest.totalCacheReadTokens), cacheCreateTokens: finiteNum(latest.totalCacheCreateTokens),
    }),
  };
  return { raw, hasLegacySemantics: !semanticsPresent };
}

function getOrCreateBucket(
  buckets: Map<string, LedgerBucketSummary>,
  larkAppId: unknown,
  cliId: unknown,
  cliSessionId: unknown,
): LedgerBucketSummary {
  const key = ledgerBucketKey(larkAppId, cliId, cliSessionId);
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = {
      larkAppId,
      cliId,
      cliSessionId,
      hasIdentity: Boolean(larkAppId || cliSessionId),
      hasLegacySemantics: false,
    };
    buckets.set(key, bucket);
  }
  return bucket;
}

function foldRecordIntoBucket(
  bucket: LedgerBucketSummary,
  rec: Record<string, any>,
  fileName: string,
  lineOffset: number,
  extracted?: { raw: SessionBaseline; hasLegacySemantics: boolean },
): void {
  if (rec.kind === 'ownership') {
    const parsedTs = Date.parse(rec.ts);
    bucket.ownedSince = bucket.ownedSince === undefined ? parsedTs : Math.min(bucket.ownedSince, parsedTs);
    return;
  }
  const { raw, hasLegacySemantics } = extracted ?? extractRawLedgerBaseline(rec);
  const stdBaseline = normalizeBaseline(raw, undefined)!;
  const stdCandidate: BaselineCandidate = { fileName, lineOffset, baseline: stdBaseline };
  if (hasLegacySemantics) {
    const legacyBaseline = normalizeBaseline(raw, 'codex')!;
    const legacyCandidate: BaselineCandidate = { fileName, lineOffset, baseline: legacyBaseline };
    if (!bucket.hasLegacySemantics) {
      bucket.bestLegacyCache = bucket.bestStandard;
      bucket.hasLegacySemantics = true;
    }
    bucket.bestStandard = mergeCandidate(bucket.bestStandard, stdCandidate);
    bucket.bestLegacyCache = mergeCandidate(bucket.bestLegacyCache, legacyCandidate);
  } else {
    bucket.bestStandard = mergeCandidate(bucket.bestStandard, stdCandidate);
    if (bucket.hasLegacySemantics) {
      bucket.bestLegacyCache = mergeCandidate(bucket.bestLegacyCache, stdCandidate);
    }
  }
}

function foldParsedRecordIntoFileAndDir(
  fileEntry: LedgerFileIndex,
  dirIndex: LedgerDirIndex | null,
  rec: Record<string, any>,
  lineOffset: number,
  skipDirSessions?: Set<string>,
): void {
  if (!rec || typeof rec !== 'object' || typeof rec.sessionId !== 'string') return;
  const sessionId = rec.sessionId;
  let fileSession = fileEntry.sessions.get(sessionId);
  if (!fileSession) {
    fileSession = { buckets: new Map(), hasRecoveryAnchor: false };
    fileEntry.sessions.set(sessionId, fileSession);
  }
  const wasAnchor = fileSession.hasRecoveryAnchor;
  if (rec.kind !== 'ownership' && rec.recoveryAnchor === true) {
    fileSession.hasRecoveryAnchor = true;
  }
  const extracted = rec.kind === 'ownership' ? undefined : extractRawLedgerBaseline(rec);
  const fileBucket = getOrCreateBucket(fileSession.buckets, rec.larkAppId, rec.cliId, rec.cliSessionId);
  foldRecordIntoBucket(fileBucket, rec, fileEntry.name, lineOffset, extracted);

  if (dirIndex && !skipDirSessions?.has(sessionId)) {
    let dirSession = dirIndex.sessions.get(sessionId);
    if (!dirSession) {
      dirSession = { buckets: new Map(), recoveryAnchorFiles: 0 };
      dirIndex.sessions.set(sessionId, dirSession);
    }
    if (!wasAnchor && fileSession.hasRecoveryAnchor) {
      dirSession.recoveryAnchorFiles += 1;
    }
    const dirBucket = getOrCreateBucket(dirSession.buckets, rec.larkAppId, rec.cliId, rec.cliSessionId);
    foldRecordIntoBucket(dirBucket, rec, fileEntry.name, lineOffset, extracted);
  }
}

function mergeFileSessionIntoDirSession(target: DirSessionEntry, incoming: LedgerFileSessionSummary): void {
  if (incoming.hasRecoveryAnchor) target.recoveryAnchorFiles += 1;
  for (const [key, srcBucket] of incoming.buckets) {
    let dst = target.buckets.get(key);
    if (!dst) {
      dst = {
        larkAppId: srcBucket.larkAppId,
        cliId: srcBucket.cliId,
        cliSessionId: srcBucket.cliSessionId,
        hasIdentity: srcBucket.hasIdentity,
        ownedSince: srcBucket.ownedSince,
        bestStandard: srcBucket.bestStandard,
        bestLegacyCache: srcBucket.bestLegacyCache,
        hasLegacySemantics: srcBucket.hasLegacySemantics,
      };
      target.buckets.set(key, dst);
      continue;
    }
    if (srcBucket.ownedSince !== undefined) {
      dst.ownedSince = dst.ownedSince === undefined
        ? srcBucket.ownedSince
        : Math.min(dst.ownedSince, srcBucket.ownedSince);
    }
    if (srcBucket.hasLegacySemantics && !dst.hasLegacySemantics) {
      dst.bestLegacyCache = dst.bestStandard;
      dst.hasLegacySemantics = true;
    }
    dst.bestStandard = mergeCandidate(dst.bestStandard, srcBucket.bestStandard);
    if (dst.hasLegacySemantics) {
      const incomingLegacy = srcBucket.hasLegacySemantics ? srcBucket.bestLegacyCache : srcBucket.bestStandard;
      dst.bestLegacyCache = mergeCandidate(dst.bestLegacyCache, incomingLegacy);
    }
  }
}

function rebuildDirSessions(dirIndex: LedgerDirIndex, sessionIds: Set<string>): void {
  for (const sid of sessionIds) {
    dirIndex.sessions.delete(sid);
  }
  for (const fileEntry of dirIndex.files.values()) {
    for (const sid of sessionIds) {
      const fileSession = fileEntry.sessions.get(sid);
      if (!fileSession) continue;
      let dirSession = dirIndex.sessions.get(sid);
      if (!dirSession) {
        dirSession = { buckets: new Map(), recoveryAnchorFiles: 0 };
        dirIndex.sessions.set(sid, dirSession);
      }
      mergeFileSessionIntoDirSession(dirSession, fileSession);
    }
  }
}

function touchLedgerDirIndex(dirKey: string): LedgerDirIndex {
  let existing = ledgerDirIndices.get(dirKey);
  if (existing) {
    // Refresh LRU order.
    ledgerDirIndices.delete(dirKey);
    ledgerDirIndices.set(dirKey, existing);
    return existing;
  }
  while (ledgerDirIndices.size >= MAX_INDEXED_LEDGER_DIRS) {
    const oldestKey = ledgerDirIndices.keys().next().value;
    if (oldestKey === undefined) break;
    ledgerDirIndices.delete(oldestKey);
  }
  existing = {
    dir: dirKey,
    files: new Map(),
    sessions: new Map(),
    tornFileNames: new Set(),
    corruptFileNames: new Set(),
  };
  ledgerDirIndices.set(dirKey, existing);
  return existing;
}

function updateDirFileFlags(dirIndex: LedgerDirIndex, entry: LedgerFileIndex): void {
  if (entry.hasTornTail) dirIndex.tornFileNames.add(entry.name);
  else dirIndex.tornFileNames.delete(entry.name);
  if (entry.corruptLines.length > 0) dirIndex.corruptFileNames.add(entry.name);
  else dirIndex.corruptFileNames.delete(entry.name);
}

function readBoundaryMatches(fd: number, committedOffset: number, expectedTail: Buffer): boolean {
  if (committedOffset === 0 || expectedTail.length === 0) return true;
  if (committedOffset < expectedTail.length) return false;
  const checkBuf = Buffer.allocUnsafe(expectedTail.length);
  const bytesRead = readSync(fd, checkBuf, 0, expectedTail.length, committedOffset - expectedTail.length);
  return bytesRead === expectedTail.length && checkBuf.equals(expectedTail);
}

function scanWholeFileFromFd(
  fd: number,
  name: string,
  fullPath: string,
  stat: Stats,
): LedgerFileIndex {
  const entry: LedgerFileIndex = {
    name,
    fullPath,
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    committedOffset: 0,
    boundaryTail: Buffer.alloc(0),
    hasTornTail: false,
    pendingTail: '',
    corruptLines: [],
    sessions: new Map(),
  };
  let scanError: unknown;
  let tail: Buffer = Buffer.alloc(0);
  const cursor = scanJsonlFromFd(fd, 0, {
    endOffset: stat.size,
    onLine: (line, lineStart) => {
      tail = updateBoundaryTail(tail, Buffer.from(line + '\n', 'utf8'));
      if (line.length === 0) return;
      try {
        const rec = JSON.parse(line);
        foldParsedRecordIntoFileAndDir(entry, null, rec, lineStart);
      } catch {
        entry.corruptLines.push(line);
      }
    },
    onError: (err) => {
      scanError = err;
    },
  });
  if (!cursor) {
    throw scanError ?? new Error(`Failed to scan usage ledger ${name}`);
  }
  entry.committedOffset = cursor.newOffset;
  entry.boundaryTail = tail;
  entry.pendingTail = cursor.pendingTail;
  entry.hasTornTail = stat.size > cursor.newOffset;
  return entry;
}

function syncLedgerDirIndex(dir: string, strict: boolean): LedgerDirIndex | null {
  const dirKey = resolve(dir);
  let diskFileNames: string[];
  try {
    diskFileNames = readdirSync(dirKey)
      .filter((f) => DAILY_LEDGER_FILE_RE.test(f))
      .sort()
      .reverse();
  } catch (err) {
    ledgerDirIndices.delete(dirKey);
    if (strict) throw err;
    return null;
  }

  const dirIndex = touchLedgerDirIndex(dirKey);
  const diskSet = new Set(diskFileNames);
  const affectedSessionsForRebuild = new Set<string>();

  for (const [name, oldEntry] of dirIndex.files) {
    if (!diskSet.has(name)) {
      dirIndex.files.delete(name);
      dirIndex.tornFileNames.delete(name);
      dirIndex.corruptFileNames.delete(name);
      for (const sid of oldEntry.sessions.keys()) affectedSessionsForRebuild.add(sid);
    }
  }

  for (const name of diskFileNames) {
    const fullPath = join(dirKey, name);
    const existing = dirIndex.files.get(name);
    let stat: Stats;
    try {
      stat = statSync(fullPath);
    } catch (err) {
      if (strict) throw err;
      if (existing) {
        dirIndex.files.delete(name);
        dirIndex.tornFileNames.delete(name);
        dirIndex.corruptFileNames.delete(name);
        for (const sid of existing.sessions.keys()) affectedSessionsForRebuild.add(sid);
      }
      continue;
    }

    if (
      existing
      && existing.dev === stat.dev
      && existing.ino === stat.ino
      && existing.size === stat.size
      && existing.mtimeMs === stat.mtimeMs
      && existing.ctimeMs === stat.ctimeMs
    ) {
      continue;
    }

    let fd: number | null = null;
    try {
      fd = openSync(fullPath, 'r');
      const opened = fstatSync(fd);
      if (!opened.isFile()) {
        throw new Error(`Usage ledger entry is not a regular file: ${name}`);
      }

      const canTryIncremental = Boolean(
        existing
        && existing.dev === opened.dev
        && existing.ino === opened.ino
        && opened.size >= existing.size
        && opened.size >= existing.committedOffset
        && (opened.size > existing.size
          || (existing.mtimeMs === opened.mtimeMs && existing.ctimeMs === opened.ctimeMs)),
      );

      let incremented = false;
      if (canTryIncremental && existing && readBoundaryMatches(fd, existing.committedOffset, existing.boundaryTail)) {
        const startOffset = existing.committedOffset;
        const scannedLines: Array<{ line: string; lineStart: number }> = [];
        let scanError: unknown;
        let nextTail = existing.boundaryTail;
        const cursor = scanJsonlFromFd(fd, startOffset, {
          endOffset: opened.size,
          onLine: (line, lineStart) => {
            nextTail = updateBoundaryTail(nextTail, Buffer.from(line + '\n', 'utf8'));
            scannedLines.push({ line, lineStart });
          },
          onError: (err) => {
            scanError = err;
          },
        });
        if (!cursor) {
          throw scanError ?? new Error(`Failed to scan usage ledger ${name}`);
        }
        const actualEnd = cursor.newOffset + Buffer.byteLength(cursor.pendingTail, 'utf8');
        if (actualEnd === opened.size) {
          ledgerIndexStats.fileReadCount += 1;
          ledgerIndexStats.incrementalReadCount += 1;
          ledgerIndexStats.bytesRead += Math.max(0, opened.size - startOffset);
          existing.size = opened.size;
          existing.mtimeMs = opened.mtimeMs;
          existing.ctimeMs = opened.ctimeMs;
          existing.committedOffset = cursor.newOffset;
          existing.boundaryTail = nextTail;
          existing.pendingTail = cursor.pendingTail;
          existing.hasTornTail = opened.size > cursor.newOffset;
          for (const { line, lineStart } of scannedLines) {
            if (line.length === 0) continue;
            try {
              const rec = JSON.parse(line);
              foldParsedRecordIntoFileAndDir(existing, dirIndex, rec, lineStart, affectedSessionsForRebuild);
            } catch {
              existing.corruptLines.push(line);
            }
          }
          updateDirFileFlags(dirIndex, existing);
          incremented = true;
        }
      }

      if (!incremented) {
        const finalStat = fstatSync(fd);
        const rebuilt = scanWholeFileFromFd(fd, name, fullPath, finalStat);
        ledgerIndexStats.fileReadCount += 1;
        ledgerIndexStats.bytesRead += finalStat.size;
        if (existing) ledgerIndexStats.fullRebuildCount += 1;

        dirIndex.files.set(name, rebuilt);
        updateDirFileFlags(dirIndex, rebuilt);

        if (existing) {
          for (const sid of existing.sessions.keys()) affectedSessionsForRebuild.add(sid);
          for (const sid of rebuilt.sessions.keys()) affectedSessionsForRebuild.add(sid);
        } else {
          for (const [sid, fileSession] of rebuilt.sessions) {
            if (affectedSessionsForRebuild.has(sid)) continue;
            let dirSession = dirIndex.sessions.get(sid);
            if (!dirSession) {
              dirSession = { buckets: new Map(), recoveryAnchorFiles: 0 };
              dirIndex.sessions.set(sid, dirSession);
            }
            mergeFileSessionIntoDirSession(dirSession, fileSession);
          }
        }
      }
    } catch (err) {
      if (strict) throw err;
      if (existing) {
        dirIndex.files.delete(name);
        dirIndex.tornFileNames.delete(name);
        dirIndex.corruptFileNames.delete(name);
        for (const sid of existing.sessions.keys()) affectedSessionsForRebuild.add(sid);
      }
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }

  if (affectedSessionsForRebuild.size > 0) {
    rebuildDirSessions(dirIndex, affectedSessionsForRebuild);
  }
  return dirIndex;
}

function onLocalLedgerRecordAppended(
  dir: string,
  filePath: string,
  serializedLine: string,
  record: UsageLedgerRecord,
): void {
  const dirKey = resolve(dir);
  const dirIndex = ledgerDirIndices.get(dirKey);
  if (!dirIndex) return;
  const fileName = basename(filePath);
  if (!DAILY_LEDGER_FILE_RE.test(fileName)) return;

  let st: Stats;
  try {
    st = statSync(filePath);
  } catch {
    return;
  }

  const payloadBuf = Buffer.from(serializedLine + '\n', 'utf8');
  const appendedBytes = payloadBuf.length;
  const existing = dirIndex.files.get(fileName);

  if (
    existing
    && existing.dev === st.dev
    && existing.ino === st.ino
    && !existing.hasTornTail
    && existing.size + appendedBytes === st.size
  ) {
    const lineOffset = existing.size;
    existing.size = st.size;
    existing.committedOffset = st.size;
    existing.mtimeMs = st.mtimeMs;
    existing.ctimeMs = st.ctimeMs;
    existing.boundaryTail = updateBoundaryTail(existing.boundaryTail, payloadBuf);
    foldParsedRecordIntoFileAndDir(existing, dirIndex, record, lineOffset);
    return;
  }

  if (!existing && st.size === appendedBytes) {
    const entry: LedgerFileIndex = {
      name: fileName,
      fullPath: join(dirKey, fileName),
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      committedOffset: st.size,
      boundaryTail: updateBoundaryTail(Buffer.alloc(0), payloadBuf),
      hasTornTail: false,
      pendingTail: '',
      corruptLines: [],
      sessions: new Map(),
    };
    dirIndex.files.set(fileName, entry);
    foldParsedRecordIntoFileAndDir(entry, dirIndex, record, 0);
  }
  // If another process concurrently appended or the file had a torn tail, leave
  // `existing` at its previous committedOffset so the next syncLedgerDirIndex
  // incrementally scans the intervening bytes safely.
}

function appendLedgerRecord(dir: string, filePath: string, record: UsageLedgerRecord): void {
  const serialized = JSON.stringify(record);
  appendFileSync(filePath, serialized + '\n');
  onLocalLedgerRecordAppended(dir, filePath, serialized, record);
}

/** Exact replay for the rare Codex sessions that have persisted pre-ownership
 *  `recoveryAnchor` checkpoints (which carry non-transitive reset tie-breaking
 *  and frontier seek hints). Scans only the files containing `sessionId`. */
function replayRecoveryAnchorSession(
  dirIndex: LedgerDirIndex,
  sessionId: string,
  cliId: string | undefined,
  larkAppId: string | undefined,
  threadId: string | undefined,
  tornFiles: Set<string> | undefined,
): { baseline?: SessionBaseline; ownedSince?: number; tornFiles?: Set<string> } {
  const candidateFiles = [...dirIndex.files.keys()]
    .filter((name) => {
      const entry = dirIndex.files.get(name);
      return Boolean(entry && (entry.sessions.has(sessionId) || dirIndex.tornFileNames.has(name)));
    })
    .sort()
    .reverse();

  let best: SessionBaseline | undefined;
  let bestFile: string | undefined;
  const frontiers = new Map<string, SessionBaseline>();
  const frontierFiles = new Map<string, string>();
  let ownedSince: number | undefined;

  for (const name of candidateFiles) {
    const entry = dirIndex.files.get(name);
    if (!entry) continue;
    let content: string;
    try {
      content = readFileSync(entry.fullPath, 'utf8');
    } catch (err) {
      if (threadId) throw err;
      continue;
    }
    for (const line of content.split('\n')) {
      if (!line.includes(sessionId)) continue;
      try {
        const rec = JSON.parse(line);
        if (rec?.sessionId !== sessionId) continue;
        if (cliId === 'codex' && (rec?.larkAppId || rec?.cliSessionId) && rec.larkAppId !== larkAppId) continue;
        if (threadId && (rec.cliSessionId !== threadId || rec.cliId !== cliId)) continue;
        if (rec.kind === 'ownership') {
          if (threadId) ownedSince = Math.min(ownedSince ?? Infinity, Date.parse(rec.ts));
          continue;
        }
        const { raw } = extractRawLedgerBaseline(rec);
        const point = normalizeBaseline(raw, cliId);
        const nextBest = newerBaseline(best, point, bestFile === name);
        if (nextBest === point) bestFile = name;
        best = nextBest;
        if (cliId === 'codex' && point?.recoveryAnchor && point.cliSessionId) {
          const previous = frontiers.get(point.cliSessionId);
          const sameLedgerFile = frontierFiles.get(point.cliSessionId) === name;
          const newer = newerBaseline(previous, point, sameLedgerFile);
          if (newer !== previous) {
            frontiers.set(point.cliSessionId, newer!);
            frontierFiles.set(point.cliSessionId, name);
          }
        }
      } catch {
        if (threadId) throw new Error(`Invalid usage record in ${name}`);
      }
    }
  }

  if (best?.cliSessionId && best.nativeCheckpoint && !best.recoveryAnchor) {
    const hint = frontiers.get(best.cliSessionId);
    if (hint && (hint.epoch ?? 0) < (best.epoch ?? 0)) {
      best = {
        ...best,
        recoveryScanOffset: hint.recoveryScanOffset,
        recoveryScanLineOffset: hint.recoveryScanLineOffset,
        recoveryScanCheckpoint: hint.recoveryScanCheckpoint,
        recoveryScanDev: hint.recoveryScanDev,
        recoveryScanIno: hint.recoveryScanIno,
        recoveryNotice: hint.recoveryNotice,
      };
    }
  }
  return { baseline: best, ownedSince, tornFiles };
}

/** Reconstruct the newest baseline for a session from the ledger files
 *  themselves via the per-directory incremental index. Event dates can precede
 *  the wall-clock baseline date. This is the crash-recovery source of truth:
 *  a record that reached the ledger but whose state advance was lost is still
 *  binding. */
function baselineFromLedger(
  dir: string, sessionId: string, cliId: string | undefined,
  larkAppId?: string, threadId?: string,
): { baseline?: SessionBaseline; ownedSince?: number; tornFiles?: Set<string> } {
  const strict = Boolean(threadId);
  const dirIndex = syncLedgerDirIndex(dir, strict);
  if (!dirIndex) return {};

  let tornFiles: Set<string> | undefined;
  if (strict && dirIndex.tornFileNames.size > 0) {
    tornFiles = new Set();
    for (const name of dirIndex.tornFileNames) {
      tornFiles.add(join(dir, name));
    }
  }

  let pendingTailHasAnchor = false;
  const pendingTailRecords: Array<{ fileName: string; lineOffset: number; rec: Record<string, any> }> = [];
  if (dirIndex.corruptFileNames.size > 0 || dirIndex.tornFileNames.size > 0) {
    const inspectNames = new Set<string>([
      ...(strict ? dirIndex.corruptFileNames : []),
      ...dirIndex.tornFileNames,
    ]);
    for (const name of [...inspectNames].sort().reverse()) {
      const entry = dirIndex.files.get(name);
      if (!entry) continue;
      if (strict && entry.corruptLines.some((line) => line.includes(sessionId))) {
        throw new Error(`Invalid usage record in ${name}`);
      }
      if (entry.hasTornTail && entry.pendingTail.includes(sessionId)) {
        try {
          const rec = JSON.parse(entry.pendingTail);
          if (rec && typeof rec === 'object' && rec.sessionId === sessionId) {
            if (rec.recoveryAnchor === true) pendingTailHasAnchor = true;
            pendingTailRecords.push({ fileName: name, lineOffset: entry.committedOffset, rec });
          }
        } catch {
          if (strict) throw new Error(`Invalid usage record in ${name}`);
        }
      }
    }
  }

  const dirSession = dirIndex.sessions.get(sessionId);
  if (!dirSession && pendingTailRecords.length === 0) {
    return { tornFiles };
  }

  if ((dirSession && dirSession.recoveryAnchorFiles > 0) || pendingTailHasAnchor) {
    return replayRecoveryAnchorSession(dirIndex, sessionId, cliId, larkAppId, threadId, tornFiles);
  }

  const useLegacyCache = cliId === 'codex' || cliId === 'traex' || cliId === 'aiden';
  let bestCandidate: BaselineCandidate | undefined;
  let ownedSince: number | undefined;

  if (dirSession) {
    for (const bucket of dirSession.buckets.values()) {
      if (cliId === 'codex' && bucket.hasIdentity && bucket.larkAppId !== larkAppId) continue;
      if (threadId && (bucket.cliSessionId !== threadId || bucket.cliId !== cliId)) continue;
      if (threadId && bucket.ownedSince !== undefined) {
        ownedSince = ownedSince === undefined ? bucket.ownedSince : Math.min(ownedSince, bucket.ownedSince);
      }
      const candidate = useLegacyCache && bucket.hasLegacySemantics
        ? bucket.bestLegacyCache
        : bucket.bestStandard;
      bestCandidate = mergeCandidate(bestCandidate, candidate);
    }
  }

  for (const { fileName, lineOffset, rec } of pendingTailRecords) {
    if (cliId === 'codex' && (rec.larkAppId || rec.cliSessionId) && rec.larkAppId !== larkAppId) continue;
    if (threadId && (rec.cliSessionId !== threadId || rec.cliId !== cliId)) continue;
    if (rec.kind === 'ownership') {
      if (threadId) ownedSince = Math.min(ownedSince ?? Infinity, Date.parse(rec.ts));
      continue;
    }
    const { raw } = extractRawLedgerBaseline(rec);
    const point = normalizeBaseline(raw, cliId);
    if (point) {
      bestCandidate = mergeCandidate(bestCandidate, { fileName, lineOffset, baseline: point });
    }
  }

  return {
    baseline: bestCandidate ? { ...bestCandidate.baseline } : undefined,
    ownedSince,
    tornFiles,
  };
}

/** Of two baseline candidates, pick the newer. Recovery anchors use their
 *  durable generation/epoch and journal order because reset totals can shrink.
 *  Ordinary baselines use higher epoch first, then monotonic totals. Identity-only
 *  checkpoint advances bump the epoch, giving cyclic switches a total order. */
function newerBaseline(
  a: SessionBaseline | undefined | null,
  b: SessionBaseline | undefined | null,
  sameLedgerFile = false,
): SessionBaseline | undefined {
  if (!a) return b ?? undefined;
  if (!b) return a;
  if (a.recoveryAnchor && b.recoveryAnchor && a.cliSessionId === b.cliSessionId) {
    // Recovery totals can shrink across resets. Prefer the durable generation,
    // then epoch and journal order, never the larger token sum.
    const generationA = a.recoveryGeneration ?? 0;
    const generationB = b.recoveryGeneration ?? 0;
    if (generationA !== generationB) return generationA > generationB ? a : b;
    const recoveryEpochA = a.epoch ?? 0;
    const recoveryEpochB = b.epoch ?? 0;
    if (recoveryEpochA !== recoveryEpochB) return recoveryEpochA > recoveryEpochB ? a : b;
    return sameLedgerFile ? b : a;
  }
  const ea = a.epoch ?? 0;
  const eb = b.epoch ?? 0;
  if (ea !== eb) return ea > eb ? a : b;
  const sum = (x: SessionBaseline) => x.inputTokens + x.outputTokens + x.cacheReadTokens + x.cacheCreateTokens;
  if (sum(a) === sum(b) && !a.models && b.models) return b;
  return sum(a) >= sum(b) ? a : b;
}

/** Effective baseline = newest of (state file, in-memory latest, ledger scan).
 *  The ledger scan runs at most once per session per process lifetime. */
function resolveBaseline(
  dir: string,
  larkAppId: string | undefined,
  sessionId: string,
  cliId: string | undefined,
  stateBaseline: SessionBaseline | undefined,
): SessionBaseline | undefined {
  const key = baselineMemoryKey(dir, larkAppId, sessionId);
  let remembered = sessionBaselineMemory.get(key);
  if (remembered === undefined) {
    remembered = normalizeBaseline(baselineFromLedger(dir, sessionId, cliId, larkAppId).baseline, cliId) ?? null;
    sessionBaselineMemory.set(key, remembered);
  }
  return newerBaseline(normalizeBaseline(stateBaseline, cliId), normalizeBaseline(remembered, cliId));
}

/** Baselines for sessions idle longer than this are pruned from state.json. */
const BASELINE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export function defaultLedgerDir(): string {
  return process.env.BOTMUX_USAGE_DIR?.trim() || join(homedir(), '.botmux', 'usage');
}

/**
 * Ordered, deduplicated ledger directories for read-only analytics.
 * Starts with the local write directory (`BOTMUX_USAGE_DIR` / `~/.botmux/usage`)
 * and appends any additional directories listed in `BOTMUX_USAGE_READ_DIRS`
 * (separated by `path.delimiter`, i.e. `:` on POSIX and `;` on Windows).
 * Writes still target `defaultLedgerDir()` exclusively so per-host/per-slot
 * baselines never contend on a shared state file.
 */
export function defaultLedgerReadDirs(): string[] {
  const candidates = [
    defaultLedgerDir(),
    ...(process.env.BOTMUX_USAGE_READ_DIRS?.split(delimiter) ?? []),
  ];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const entry of candidates) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const resolved = resolve(trimmed);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    dirs.push(resolved);
  }
  return dirs;
}

// Baselines are partitioned per bot (larkAppId): botmux can run one daemon
// per bot, and a shared read-modify-write state file would let one daemon's
// rename clobber another's freshly advanced baselines.
function statePath(dir: string, larkAppId?: string): string {
  const id = (larkAppId ?? '').replace(/[^A-Za-z0-9_-]/g, '') || 'default';
  return join(dir, `state-${id}.json`);
}

function loadState(dir: string, larkAppId?: string): LedgerState {
  // First run → fresh. A corrupt baseline file is quarantined as .corrupt-*
  // (instead of being overwritten by the next saveState), see utils/json-file.ts.
  const parsed = readJsonFileSoft<Pick<LedgerState, 'sessions'>>(statePath(dir, larkAppId), {
    fallback: () => ({ sessions: {} }),
    validate: (v): v is Pick<LedgerState, 'sessions'> =>
      isJsonObject(v) && !!v.sessions && typeof v.sessions === 'object',
    label: 'usage-ledger',
  });
  return { v: 2, sessions: parsed.sessions };
}

function saveState(dir: string, larkAppId: string | undefined, state: LedgerState, now: Date): void {
  for (const [sessionId, baseline] of Object.entries(state.sessions)) {
    const recordedAt = Date.parse(baseline.recordedAt);
    if (Number.isFinite(recordedAt) && now.getTime() - recordedAt > BASELINE_RETENTION_MS) {
      delete state.sessions[sessionId];
    }
  }
  // atomicWriteFileSync: temp+rename keeps a crash from truncating state, and
  // its unique tmp name keeps concurrent daemons from stomping each other's.
  atomicWriteFileSync(statePath(dir, larkAppId), JSON.stringify(state), { followTargetSymlink: false });
}

/** Deterministic id for one baseline→snapshot transition: a crash-replay of
 *  the same transition regenerates the SAME id, so the consumer's DedupKey
 *  collapses the duplicated ledger line instead of double counting it. */
function deterministicRecordId(
  sessionId: string,
  epoch: number,
  prev: SessionBaseline | undefined,
  cur: Pick<SessionTokenUsage, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheCreateTokens'>,
): string {
  const h = createHash('sha256');
  h.update([
    sessionId,
    epoch,
    prev?.inputTokens ?? 0,
    prev?.outputTokens ?? 0,
    prev?.cacheReadTokens ?? 0,
    prev?.cacheCreateTokens ?? 0,
    cur.inputTokens,
    cur.outputTokens,
    cur.cacheReadTokens,
    cur.cacheCreateTokens,
  ].join('|'));
  return h.digest('hex').slice(0, 32);
}

function ledgerFilePath(dir: string, now: Date): string {
  const date = now.toISOString().slice(0, 10);
  return join(dir, `usage-${date}.jsonl`);
}

/**
 * Diff the cumulative usage snapshot against the session's stored baseline
 * and append a record when the delta is positive. Returns the record, or
 * null when there is nothing to write (no growth, or a shrink — transcript
 * rotation / clear — which just resets the baseline).
 */
export function recordSessionUsage(args: RecordSessionUsageArgs): UsageLedgerRecord | null {
  return appendSessionUsage(args);
}

function appendSessionUsage(
  args: RecordSessionUsageArgs, switchedFrom?: SessionBaseline,
): UsageLedgerRecord | null {
  try {
    // Fold the ledger-safe view without unresolved provisional groups. Other
    // final groups remain recordable, and an anchor still excludes pre-anchor
    // stable history while withholding only the provisional contribution.
    if (args.usage.claudeProvisional) {
      const stable = args.usage.claudeStableUsage;
      if (!stable) return null;
      args = { ...args, usage: stable };
    }
    const now = args.now ?? new Date();
    const occurredAt = args.occurredAt ?? now;
    if (!Number.isFinite(occurredAt.getTime())) throw new Error('Invalid usage event time');
    const dir = args.ledgerDir ?? defaultLedgerDir();
    mkdirSync(dir, { recursive: true });

    const state = loadState(dir, args.larkAppId);
    const current = resolveBaseline(dir, args.larkAppId, args.sessionId, args.cliId, state.sessions[args.sessionId]);
    const prev = switchedFrom ?? current;
    const cur = args.usage;
    const prevEpoch = prev?.epoch ?? 0;
    if (current?.pendingCodexAnchors) journalCodexAnchors(dir, args, current);

    const rawDelta = {
      inputTokens: cur.inputTokens - (prev?.inputTokens ?? 0),
      outputTokens: cur.outputTokens - (prev?.outputTokens ?? 0),
      cacheReadTokens: cur.cacheReadTokens - (prev?.cacheReadTokens ?? 0),
      cacheCreateTokens: cur.cacheCreateTokens - (prev?.cacheCreateTokens ?? 0),
    };
    // Only an unversioned Claude baseline is eligible for this one-time
    // migration. Exact parser-prefix matching distinguishes settlement
    // corrections from a real clear and separates old groups from new ids.
    const migrationDelta = prev && prev.claudeMessageGroups !== 1
      && isClaudeUsageCli(args.cliId) && cur.claudeLegacyState
      // Legacy totals alone cannot distinguish an append prefix from a new
      // transcript whose first placeholder happens to have the same totals.
      && prev.cliSessionId && args.cliSessionId && prev.cliSessionId === args.cliSessionId
      ? legacyClaudeMigrationDelta(cur, prev)
      : undefined;
    const deltaInput = migrationDelta ? migrationDelta.inputTokens : rawDelta.inputTokens;
    const deltaOutput = migrationDelta ? migrationDelta.outputTokens : rawDelta.outputTokens;
    const deltaCacheRead = migrationDelta ? migrationDelta.cacheReadTokens : rawDelta.cacheReadTokens;
    const deltaCacheCreate = migrationDelta ? migrationDelta.cacheCreateTokens : rawDelta.cacheCreateTokens;

    const models = normalizeModelTokenUsage(cur.models, cur);
    const previousModels = prev ? normalizeModelTokenUsage(prev.models, prev) : [];
    // Old aggregate-only baselines cannot identify which model generated the
    // next delta. Preserve that interval as unknown, then seed exact totals.
    // A legacy correction can move per-model buckets differently from the raw
    // totals too; fail closed to the aggregate migration delta in that case.
    const deltas = migrationDelta
      ? undefined
      : models && previousModels ? modelTokenDeltas(models, previousModels) : undefined;
    const baseline: SessionBaseline = {
      inputTokens: cur.inputTokens,
      outputTokens: cur.outputTokens,
      cacheReadTokens: cur.cacheReadTokens,
      cacheCreateTokens: cur.cacheCreateTokens,
      model: cur.model,
      inputTokenSemantics: 'uncached',
      ...claudeBaselineVersion(args.cliId),
      recordedAt: now.toISOString(),
      ...(cur.nativeCheckpoint ? { nativeCheckpoint: cur.nativeCheckpoint } : {}),
      ...(typeof cur.nativeOffset === 'number' ? { nativeOffset: cur.nativeOffset } : {}),
      ...(args.cliSessionId ? { cliSessionId: args.cliSessionId } : {}),
      // A proven accounting-contract migration is a new baseline generation,
      // including positive-delta migrations whose corrected total sum shrank.
      epoch: migrationDelta ? prevEpoch + 1 : prevEpoch,
      ...(models ? { models } : {}),
    };

    if (deltaInput < 0 || deltaOutput < 0 || deltaCacheRead < 0 || deltaCacheCreate < 0) {
      // AtomCode and Qoder CLI native totals are monotonic within a session. A
      // lower duplicate copy at a different path (e.g. isolated BOT_HOME vs host
      // config dir, or another project bucket/slug) is stale evidence, not
      // /clear: retain the persisted cross-path high-water so switching between
      // copies cannot bill the higher copy again. A regression at the SAME
      // checkpoint or a native /new generation keeps the ordinary reset semantics.
      if ((args.cliId === 'atomcode' || args.cliId === 'qodercli')
        && prev?.nativeCheckpoint && cur.nativeCheckpoint
        && prev.cliSessionId && args.cliSessionId && prev.cliSessionId === args.cliSessionId
        && prev.nativeCheckpoint !== cur.nativeCheckpoint) return null;

      // Cumulative shrank (/clear, rotation): re-anchor, never write negatives.
      // The epoch bump keeps a later identical totals transition from reusing
      // a pre-reset recordId.
      baseline.epoch = prevEpoch + 1;
      const resetRecord: UsageLedgerRecord = {
        v: 2,
        inputTokenSemantics: 'uncached',
        ...claudeBaselineVersion(args.cliId),
        kind: 'reset',
        recordId: deterministicRecordId(args.sessionId, baseline.epoch, prev, cur),
        ts: occurredAt.toISOString(),
        ...(cur.nativeCheckpoint ? { nativeCheckpoint: cur.nativeCheckpoint } : {}),
        epoch: baseline.epoch,
        ...(args.larkAppId ? { larkAppId: args.larkAppId } : {}),
        sessionId: args.sessionId,
        ...(args.cliId ? { cliId: args.cliId } : {}),
        ...(args.cliSessionId ? { cliSessionId: args.cliSessionId } : {}),
        ...(args.chatId ? { chatId: args.chatId } : {}),
        ...(args.title ? { title: args.title } : {}),
        ...(args.workingDir ? { workingDir: args.workingDir } : {}),
        ...(args.callerOpenId ? { callerOpenId: args.callerOpenId } : {}),
        model: cur.model,
        ...(models ? { modelTotals: models } : {}),
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        totalInputTokens: cur.inputTokens,
        totalOutputTokens: cur.outputTokens,
        totalCacheReadTokens: cur.cacheReadTokens,
        totalCacheCreateTokens: cur.cacheCreateTokens,
      };
      // A state-file failure or a crash before saveState must not erase the new
      // epoch: baselineFromLedger replays this zero-delta control event after
      // restart. It never reaches the budget sink or counts as usage.
      appendLedgerRecord(dir, ledgerFilePath(dir, occurredAt), resetRecord);
      sessionBaselineMemory.set(baselineMemoryKey(dir, args.larkAppId, args.sessionId), baseline);
      state.sessions[args.sessionId] = baseline;
      saveState(dir, args.larkAppId, state, now);
      return null;
    }
    if (deltaInput === 0 && deltaOutput === 0 && deltaCacheRead === 0 && deltaCacheCreate === 0) {
      // Equal totals mean there is no delta to bill, but the selected native
      // identity may have moved to another transcript path carrying the same
      // cumulative totals (a duplicate copy the resolver now selects by mtime).
      // Advance the persisted checkpoint/cliSessionId to the current identity:
      // otherwise a later shrink of the CURRENT copy compares against the stale
      // path checkpoint and is swallowed as a cross-path duplicate, skipping
      // the same-checkpoint reset and under-billing the regrowth.
      const identityChanged = !!cur.nativeCheckpoint
        && (prev?.nativeCheckpoint !== cur.nativeCheckpoint
          || (!!args.cliSessionId && !!prev?.cliSessionId && prev.cliSessionId !== args.cliSessionId));
      const claudeContractChanged = !!prev && isClaudeUsageCli(args.cliId) && prev.claudeMessageGroups !== 1;
      const controlChanged = identityChanged || claudeContractChanged;
      // An identity move or accounting-contract migration is a baseline
      // generation change even though usage deltas are zero. Bump the epoch so
      // replay/state selection has a total order and distinct recordIds.
      const controlEpoch = controlChanged ? prevEpoch + 1 : prevEpoch;
      if (controlChanged) baseline.epoch = controlEpoch;
      if (controlChanged) {
        // Durable, replayable control event: the identity move / contract move
        // must survive a state-file write failure or ledger-only restart.
        const checkpointRecord: UsageLedgerRecord = {
          v: 2,
          inputTokenSemantics: 'uncached',
          ...claudeBaselineVersion(args.cliId),
          kind: 'checkpoint',
          recordId: deterministicRecordId(args.sessionId, controlEpoch, prev, cur),
          ts: occurredAt.toISOString(),
          epoch: controlEpoch,
          ...(args.larkAppId ? { larkAppId: args.larkAppId } : {}),
          sessionId: args.sessionId,
          ...(args.cliId ? { cliId: args.cliId } : {}),
          ...(args.cliSessionId ? { cliSessionId: args.cliSessionId } : {}),
          ...(args.chatId ? { chatId: args.chatId } : {}),
          ...(args.title ? { title: args.title } : {}),
          ...(args.workingDir ? { workingDir: args.workingDir } : {}),
          ...(args.callerOpenId ? { callerOpenId: args.callerOpenId } : {}),
          model: cur.model,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalInputTokens: cur.inputTokens,
          totalOutputTokens: cur.outputTokens,
          totalCacheReadTokens: cur.cacheReadTokens,
          totalCacheCreateTokens: cur.cacheCreateTokens,
          ...(models ? { modelTotals: models } : {}),
          ...(cur.nativeCheckpoint ? { nativeCheckpoint: cur.nativeCheckpoint } : {}),
        };
        // Append first, then advance memory/state — same ordering as the reset
        // and positive paths, so a failed state write still leaves the new
        // identity replayable from the ledger.
        appendLedgerRecord(dir, ledgerFilePath(dir, occurredAt), checkpointRecord);
      }
      if ((models && !previousModels) || controlChanged) {
        sessionBaselineMemory.set(baselineMemoryKey(dir, args.larkAppId, args.sessionId), baseline);
        state.sessions[args.sessionId] = baseline;
        saveState(dir, args.larkAppId, state, now);
      }
      return null;
    }

    // 金额估算：显式 args.pricing 优先，否则问进程级 resolver（daemon 按
    // bot 接线）。未定价模型 / 无 pricing / resolver 异常 → fail-closed 不丢账本。
    let pricing = args.pricing;
    if (pricing === undefined && pricingResolver) {
      try {
        pricing = pricingResolver(args.larkAppId);
      } catch (err: any) {
        logger.warn(`usage-ledger: pricing resolver failed: ${err?.message ?? err}`);
      }
    }
    // `model` labels this delta; a mixed/unattributed delta is "". When
    // attribution is incomplete without a reconcilable per-model breakdown
    // (positive usage on a <synthetic>/missing-model line: tokens stay in the
    // totals but the model is excluded from modelTotals), do not fall back to
    // cur.model — that would assign the unattributed share to the real model.
    // Cost is already omitted by the incomplete flag.
    const recordModel = models
      ? (deltas?.length === 1 ? deltas[0].model : '')
      : (cur.modelAttributionIncomplete === true ? '' : cur.model);
    // Provider 归属：显式 args.provider 优先，其次 args.usageProvider / 进程级
    // providerResolver；未配置或 resolver 异常时留空（fail-closed，不丢账本）。
    let providerConfig = args.usageProvider;
    if (providerConfig === undefined && providerResolver) {
      try {
        providerConfig = providerResolver(args.larkAppId);
      } catch (err: any) {
        logger.warn(`usage-ledger: provider resolver failed: ${err?.message ?? err}`);
      }
    }
    const providerAttribution = resolveRecordProviderAttribution({
      explicitProvider: args.provider,
      config: providerConfig,
      model: recordModel,
      deltas,
    });
    // delta 口径计价：record 本身记的是区间增量，budget-tracker 逐条累加，
    // 用累计快照 cur 会随记录数线性虚增金额。
    const costCny = pricing
      ? estimateCostCny(
          {
            inputTokens: deltaInput,
            outputTokens: deltaOutput,
            cacheReadTokens: deltaCacheRead,
            cacheCreateTokens: deltaCacheCreate,
            model: recordModel,
            ...(cur.modelAttributionIncomplete === true ? { modelAttributionIncomplete: true } : {}),
            ...(deltas ? { models: deltas } : {}),
          },
          pricing,
        )
      : null;

    const record: UsageLedgerRecord = {
      v: 2,
      inputTokenSemantics: 'uncached',
      ...claudeBaselineVersion(args.cliId),
      recordId: deterministicRecordId(args.sessionId, baseline.epoch ?? 0, prev, cur),
      ts: occurredAt.toISOString(),
      ...(cur.nativeCheckpoint ? { nativeCheckpoint: cur.nativeCheckpoint } : {}),
      epoch: baseline.epoch ?? 0,
      ...(args.larkAppId ? { larkAppId: args.larkAppId } : {}),
      sessionId: args.sessionId,
      ...(args.cliId ? { cliId: args.cliId } : {}),
      ...(args.cliSessionId ? { cliSessionId: args.cliSessionId } : {}),
      ...(args.chatId ? { chatId: args.chatId } : {}),
      ...(args.title ? { title: args.title } : {}),
      ...(args.workingDir ? { workingDir: args.workingDir } : {}),
      ...(args.callerOpenId ? { callerOpenId: args.callerOpenId } : {}),
      ...(providerAttribution.provider ? { provider: providerAttribution.provider } : {}),
      model: recordModel,
      ...(deltas ? { models: deltas.map((delta, index) => {
        const cost = cur.modelAttributionIncomplete === true ? null : estimateCostCny(delta, pricing);
        const partProvider = providerAttribution.modelProviders?.[index];
        return {
          ...delta,
          ...(partProvider ? { provider: partProvider } : {}),
          ...(cost !== null && Number.isFinite(cost) ? { costCny: cost } : {}),
        };
      }) } : {}),
      ...(models ? { modelTotals: models } : {}),
      inputTokens: deltaInput,
      outputTokens: deltaOutput,
      cacheReadTokens: deltaCacheRead,
      cacheCreateTokens: deltaCacheCreate,
      totalInputTokens: cur.inputTokens,
      totalOutputTokens: cur.outputTokens,
      totalCacheReadTokens: cur.cacheReadTokens,
      totalCacheCreateTokens: cur.cacheCreateTokens,
      ...(costCny !== null && Number.isFinite(costCny) ? { costCny } : {}),
    };

    // Append first, then advance the baseline: a crash in between replays the
    // same transition with the SAME recordId, which the consumer dedupes.
    appendLedgerRecord(dir, ledgerFilePath(dir, occurredAt), record);
    // Memory advances immediately after the append: even if saveState throws
    // without killing the process, this process will not re-bill the interval.
    sessionBaselineMemory.set(baselineMemoryKey(dir, args.larkAppId, args.sessionId), baseline);
    state.sessions[args.sessionId] = baseline;
    saveState(dir, args.larkAppId, state, now);
    // 预算累加缝：仅正 delta 记录成功落盘后触发一次；ownership marker 与
    // anchor 不经此路。sink 异常被 catch，绝不影响 ledger 主路径。
    if (recordSink) {
      try {
        recordSink(record);
      } catch (err: any) {
        logger.warn(`usage-ledger: record sink failed: ${err?.message ?? err}`);
      }
    }
    return record;
  } catch (err: any) {
    // The ledger must never take the daemon down with it.
    logger.error(`usage-ledger: failed to record session usage: ${err?.message ?? err}`);
    return null;
  }
}

// A manual anchor excludes offline work. Keep the first one in state only
// (the existing spawn contract). Journal re-anchors and any anchor displaced
// by a switch. If the journal is unavailable, a new manual anchor still has
// to take effect; retain both in state until the next successful write.
function journalCodexAnchors(
  dir: string, args: RecordSessionUsageArgs, prev?: SessionBaseline, next?: SessionBaseline,
): void {
  if (args.cliId !== 'codex' || !args.cliSessionId) return;
  const pending = prev?.pendingCodexAnchors?.filter(a => a.cliSessionId !== args.cliSessionId) ?? [];
  if (next?.nativeCheckpoint) {
    if (!prev) {
      next.pendingCodexAnchors = [{ ...next }];
      return;
    }
    pending.push({ ...next });
  }
  for (const anchor of pending) {
    try {
      appendCodexAnchor(dir, args, anchor);
    } catch (err) {
      if (!next) throw err;
      (next.pendingCodexAnchors ??= []).push(anchor);
      logger.warn('usage-ledger: keeping Codex anchor in state until the journal is writable');
    }
  }
}

function appendCodexAnchor(dir: string, args: RecordSessionUsageArgs, prev: SessionBaseline): void {
  const epoch = prev.epoch ?? 0;
  const record: UsageLedgerRecord = {
    v: 2, kind: 'checkpoint', inputTokenSemantics: 'uncached',
    recordId: deterministicRecordId(args.sessionId, epoch, prev, prev),
    ts: prev.recordedAt, epoch, sessionId: args.sessionId,
    larkAppId: args.larkAppId, cliId: 'codex', cliSessionId: prev.cliSessionId,
    nativeCheckpoint: prev.nativeCheckpoint, model: prev.model ?? '',
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
    totalInputTokens: prev.inputTokens, totalOutputTokens: prev.outputTokens,
    totalCacheReadTokens: prev.cacheReadTokens, totalCacheCreateTokens: prev.cacheCreateTokens,
    modelTotals: prev.models,
  };
  appendLedgerRecord(dir, ledgerFilePath(dir, new Date(prev.recordedAt)), record);
}

/** Persist the furthest validated complete-line boundary as a zero-delta
 *  recovery anchor. Token totals/checkpoints remain separate from the byte
 *  cursor, and every later call must still apply ownedSince. */
function appendCodexRecoveryFrontier(
  dir: string,
  args: RecordSessionUsageArgs,
  current: SessionBaseline,
  prev: SessionBaseline,
  cur: SessionTokenUsage,
  frontier: {
    dev: number; ino: number; offset: number; lineOffset: number;
    checkpoint: string; model: string; at: Date | null; previousAt: number | null;
    replaying?: true;
    notice?: SessionTokenUsage['recoveryNotice'];
  },
  ownedSince: number,
  journalAt: Date,
  now: Date,
): void {
  const tokenProvenanceValid = !cur.nativeCheckpoint || (
    Number.isSafeInteger(cur.nativeOffset) && (cur.nativeOffset ?? -1) >= 0
    && Number.isSafeInteger(cur.nativeDev) && (cur.nativeDev ?? -1) >= 0
    && Number.isSafeInteger(cur.nativeIno) && (cur.nativeIno ?? -1) >= 0
  );
  if (!frontier.checkpoint || !Number.isFinite(ownedSince) || !tokenProvenanceValid
    || (frontier.at !== null && (!Number.isFinite(frontier.at.getTime()) || frontier.at.getTime() >= ownedSince))
    || (frontier.previousAt !== null && !Number.isFinite(frontier.previousAt))
    || !Number.isSafeInteger(frontier.offset) || frontier.offset <= frontier.lineOffset
    || !Number.isSafeInteger(frontier.lineOffset) || frontier.lineOffset < 0
    || !Number.isSafeInteger(frontier.dev) || frontier.dev < 0
    || !Number.isSafeInteger(frontier.ino) || frontier.ino < 0) {
    throw new Error('Invalid Codex pre-ownership recovery frontier');
  }
  // Flush displaced manual anchors before replacing the current topic baseline.
  journalCodexAnchors(dir, args, current);
  const generation = (prev.recoveryGeneration ?? 0) + 1;
  const models = normalizeModelTokenUsage(cur.models, cur);
  const baseline: SessionBaseline = {
    inputTokens: cur.inputTokens, outputTokens: cur.outputTokens,
    cacheReadTokens: cur.cacheReadTokens, cacheCreateTokens: cur.cacheCreateTokens,
    model: frontier.model, inputTokenSemantics: 'uncached', recordedAt: now.toISOString(),
    ...(cur.nativeCheckpoint ? { nativeCheckpoint: cur.nativeCheckpoint } : {}),
    ...(cur.nativeOffset !== undefined ? { nativeOffset: cur.nativeOffset } : {}),
    ...(cur.nativeDev !== undefined ? { nativeDev: cur.nativeDev } : {}),
    ...(cur.nativeIno !== undefined ? { nativeIno: cur.nativeIno } : {}),
    recoveryScanOffset: frontier.offset,
    recoveryScanLineOffset: frontier.lineOffset,
    recoveryScanCheckpoint: frontier.checkpoint,
    recoveryScanDev: frontier.dev, recoveryScanIno: frontier.ino,
    recoveryTokenAt: frontier.at?.getTime() ?? null,
    recoveryPreviousAt: frontier.previousAt,
    recoveryGeneration: generation,
    ...(frontier.replaying ? { recoveryReplaying: true as const } : {}),
    ...(frontier.notice ? { recoveryNotice: frontier.notice } : {}),
    recoveryAnchor: true, ownedSince,
    cliSessionId: args.cliSessionId,
    // Every persisted frontier is a new recovery generation. Replaying the same
    // prev→cur transition after a crash regenerates the same deterministic id.
    epoch: prev.epoch ?? 0,
    ...(models ? { models } : {}),
  };
  const record: UsageLedgerRecord = {
    v: 2, kind: 'checkpoint', recoveryAnchor: true, ownedSince,
    inputTokenSemantics: 'uncached',
    recordId: deterministicRecordId(args.sessionId, baseline.epoch ?? 0, prev, cur),
    ts: journalAt.toISOString(), epoch: baseline.epoch ?? 0,
    ...(args.larkAppId ? { larkAppId: args.larkAppId } : {}),
    sessionId: args.sessionId, cliId: 'codex', cliSessionId: args.cliSessionId,
    ...(cur.nativeCheckpoint ? { nativeCheckpoint: cur.nativeCheckpoint } : {}),
    ...(cur.nativeOffset !== undefined ? { nativeOffset: cur.nativeOffset } : {}),
    ...(cur.nativeDev !== undefined ? { nativeDev: cur.nativeDev } : {}),
    ...(cur.nativeIno !== undefined ? { nativeIno: cur.nativeIno } : {}),
    recoveryScanOffset: frontier.offset,
    recoveryScanLineOffset: frontier.lineOffset,
    recoveryScanCheckpoint: frontier.checkpoint,
    recoveryScanDev: frontier.dev, recoveryScanIno: frontier.ino,
    recoveryTokenAt: frontier.at?.getTime() ?? null,
    recoveryPreviousAt: frontier.previousAt,
    recoveryGeneration: generation,
    ...(frontier.replaying ? { recoveryReplaying: true as const } : {}),
    ...(frontier.notice ? { recoveryNotice: frontier.notice } : {}),
    model: frontier.model,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
    totalInputTokens: cur.inputTokens, totalOutputTokens: cur.outputTokens,
    totalCacheReadTokens: cur.cacheReadTokens, totalCacheCreateTokens: cur.cacheCreateTokens,
    ...(models ? { modelTotals: models } : {}),
  };
  appendLedgerRecord(dir, ledgerFilePath(dir, journalAt), record);
  sessionBaselineMemory.set(baselineMemoryKey(dir, args.larkAppId, args.sessionId), baseline);
  const state = loadState(dir, args.larkAppId);
  state.sessions[args.sessionId] = baseline;
  saveState(dir, args.larkAppId, state, now);
}

/**
 * Re-anchor a session's baseline to the current cumulative snapshot WITHOUT
 * billing it. Called at worker spawn: anything already in the
 * transcript at that point (resumed history, direct-tmux use while the
 * daemon was down) stays out of the ledger — only growth that happens while
 * botmux drives the session is recorded.
 */
export function anchorSessionUsage(args: RecordSessionUsageArgs): void {
  try {
    if (args.usage.claudeProvisional) {
      const stable = args.usage.claudeStableUsage;
      if (!stable) return;
      args = { ...args, usage: stable };
    }
    const now = args.now ?? new Date();
    const dir = args.ledgerDir ?? defaultLedgerDir();
    mkdirSync(dir, { recursive: true });

    const state = loadState(dir, args.larkAppId);
    const prev = resolveBaseline(dir, args.larkAppId, args.sessionId, args.cliId, state.sessions[args.sessionId]);
    const baseline: SessionBaseline = {
      inputTokens: args.usage.inputTokens,
      outputTokens: args.usage.outputTokens,
      cacheReadTokens: args.usage.cacheReadTokens,
      cacheCreateTokens: args.usage.cacheCreateTokens,
      model: args.usage.model,
      inputTokenSemantics: 'uncached',
      ...claudeBaselineVersion(args.cliId),
      recordedAt: now.toISOString(),
      ...(args.usage.nativeCheckpoint ? { nativeCheckpoint: args.usage.nativeCheckpoint } : {}),
      ...(typeof args.usage.nativeOffset === 'number' ? { nativeOffset: args.usage.nativeOffset } : {}),
      ...(args.cliSessionId ? { cliSessionId: args.cliSessionId } : {}),
      // Anchors start a new epoch: transitions after a re-anchor must never
      // collide with recordIds from before it.
      epoch: (prev?.epoch ?? 0) + 1,
      models: normalizeModelTokenUsage(args.usage.models, args.usage),
    };
    journalCodexAnchors(dir, args, prev, baseline);
    sessionBaselineMemory.set(baselineMemoryKey(dir, args.larkAppId, args.sessionId), baseline);
    state.sessions[args.sessionId] = baseline;
    saveState(dir, args.larkAppId, state, now);
  } catch (err: any) {
    logger.error(`usage-ledger: failed to anchor session baseline: ${err?.message ?? err}`);
  }
}

// ─── Daemon-session wrappers ─────────────────────────────────────────────────

interface DaemonSessionLedgerOpts {
  now?: Date;
  ledgerDir?: string;
}

/** The CLI-native session id a ledger record should carry. coco is spawned
 *  with `--session-id <botmux sessionId>` and the worker never sets a separate
 *  cliSessionId (there is nothing to adopt) — but the botmux session id IS
 *  coco's on-disk session identity (~/.cache/coco/sessions/<sessionId>/), and
 *  ledger consumers (kaboo) key their native-parser exclusions on
 *  cliSessionId. Defaulting it closes the gap: coco sessions get ownership
 *  markers and self-describing usage records like every other CLI. */
function ledgerCliSessionId(s: { cliId?: string; sessionId: string; cliSessionId?: string }): string | undefined {
  if (s.cliSessionId) return s.cliSessionId;
  return s.cliId === 'coco' ? s.sessionId : undefined;
}

function ledgerArgsForDaemonSession(ds: DaemonSession): Omit<RecordSessionUsageArgs, 'usage'> & { usage: SessionTokenUsage | null } {
  const s = ds.session;
  const workingDir = ds.workingDir ?? s.workingDir;
  // fresh: ledger snapshots are turn-boundary exact — bypass the dashboard
  // read throttle (incremental folding keeps this cheap).
  const read = () => getSessionTokenUsage({
    cliId: s.cliId ?? 'unknown',
    sessionId: s.sessionId,
    cliSessionId: s.cliSessionId,
    cwd: workingDir,
    larkAppId: ds.larkAppId ?? s.larkAppId,
    fresh: true,
  }, true);
  let usage = read();
  // Retry a degraded model recovery once within this ledger cycle. Besides the
  // terminal close flush, this prevents a one-shot read error from creating a
  // withheld interval whose recovery budget can be exceeded by the next turn.
  if (usage?.modelRecoveryIncomplete) {
    const retried = read();
    // A failed retry must not replace a usable degraded snapshot. Anchors and
    // no-baseline reconciliation still need its token/checkpoint provenance.
    if (retried) usage = retried;
  }
  return {
    sessionId: s.sessionId,
    usage,
    larkAppId: ds.larkAppId ?? s.larkAppId,
    cliId: s.cliId,
    cliSessionId: ledgerCliSessionId(s),
    chatId: s.chatId,
    title: s.title,
    workingDir,
    callerOpenId: s.lastCallerOpenId ?? s.creatorOpenId ?? s.ownerOpenId,
  };
}

/** Only positive-delta appends are withheld for an unresolved model. Anchors
 *  still advance their token/checkpoint baseline so historical usage cannot be
 *  billed from zero after recovery. */
function shouldWithholdModelIncompleteDelta(args: { sessionId: string; usage: SessionTokenUsage | null }): boolean {
  if (!args.usage?.modelRecoveryIncomplete) return false;
  logger.warn(`usage-ledger: withholding model-incomplete delta for session ${args.sessionId}; retry on the next fresh read`);
  return true;
}

/** Turn boundary (idle/limited edge, session close): append the delta. */
export function recordUsageForDaemonSession(ds: DaemonSession, opts?: DaemonSessionLedgerOpts): UsageLedgerRecord | null {
  try {
    const args = ledgerArgsForDaemonSession(ds);
    if (!args.usage) return null;
    const dir = opts?.ledgerDir ?? defaultLedgerDir();
    const state = loadState(dir, args.larkAppId);
    const baseline = resolveBaseline(dir, args.larkAppId, args.sessionId, args.cliId, state.sessions[args.sessionId]);
    if (baseline) return recordUsageSinceBaseline(ds, { ...args, usage: args.usage }, baseline, opts);
    if (shouldWithholdModelIncompleteDelta(args)) return null;
    return recordSessionUsage({ ...args, usage: args.usage, ...opts });
  } catch (err: any) {
    logger.error(`usage-ledger: failed to record daemon session usage: ${err?.message ?? err}`);
    return null;
  }
}

export interface RecordSessionOwnershipArgs {
  sessionId: string;
  cliSessionId?: string;
  larkAppId?: string;
  cliId?: string;
  chatId?: string;
  title?: string;
  workingDir?: string;
  callerOpenId?: string;
  now?: Date;
  ledgerDir?: string;
}

/**
 * Append a zero-delta ownership marker tying a botmux session to its
 * CLI-native session id. Written at spawn / as soon as the CLI session id is
 * known — consumers (kaboo) exclude the session from their native parsers the
 * moment this line exists, closing the "native parser uploads the transcript
 * before the first positive delta lands" double-count window. Does NOT touch
 * baselines; the deterministic recordId makes cross-restart repeats collapse
 * at the consumer.
 */
export function recordSessionOwnership(args: RecordSessionOwnershipArgs): UsageLedgerRecord | null {
  try {
    if (!args.cliSessionId) return null;
    const recordId = createHash('sha256')
      .update(`ownership|${args.sessionId}|${args.cliSessionId}`)
      .digest('hex')
      .slice(0, 32);
    const dir = args.ledgerDir ?? defaultLedgerDir();
    // Codex recovery needs a marker in the receiving bot's own ledger.
    // Keep the persisted recordId stable for existing consumers.
    const markerKey = args.cliId === 'codex' ? baselineMemoryKey(dir, args.larkAppId, recordId) : recordId;
    if (ownershipWritten.has(markerKey)) return null;

    const now = args.now ?? new Date();
    mkdirSync(dir, { recursive: true });

    const record: UsageLedgerRecord = {
      v: 2,
      inputTokenSemantics: 'uncached',
      kind: 'ownership',
      recordId,
      ts: now.toISOString(),
      epoch: 0,
      ...(args.larkAppId ? { larkAppId: args.larkAppId } : {}),
      sessionId: args.sessionId,
      ...(args.cliId ? { cliId: args.cliId } : {}),
      cliSessionId: args.cliSessionId,
      ...(args.chatId ? { chatId: args.chatId } : {}),
      ...(args.title ? { title: args.title } : {}),
      ...(args.workingDir ? { workingDir: args.workingDir } : {}),
      ...(args.callerOpenId ? { callerOpenId: args.callerOpenId } : {}),
      model: '',
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreateTokens: 0,
    };
    appendLedgerRecord(dir, ledgerFilePath(dir, now), record);
    ownershipWritten.add(markerKey);
    return record;
  } catch (err: any) {
    logger.error(`usage-ledger: failed to record session ownership: ${err?.message ?? err}`);
    return null;
  }
}

/** Ownership marker from a live daemon session (no transcript read needed). */
export function recordOwnershipForDaemonSession(ds: DaemonSession, opts?: DaemonSessionLedgerOpts): UsageLedgerRecord | null {
  try {
    const s = ds.session;
    return recordSessionOwnership({
      sessionId: s.sessionId,
      cliSessionId: ledgerCliSessionId(s),
      larkAppId: ds.larkAppId ?? s.larkAppId,
      cliId: s.cliId,
      chatId: s.chatId,
      title: s.title,
      workingDir: ds.workingDir ?? s.workingDir,
      callerOpenId: s.lastCallerOpenId ?? s.creatorOpenId ?? s.ownerOpenId,
      ...opts,
    });
  } catch (err: any) {
    logger.error(`usage-ledger: failed to record daemon session ownership: ${err?.message ?? err}`);
    return null;
  }
}

/** Repair checkpoint-local provenance after a state-file loss, or after a
 *  degraded anchor later proves the model at the SAME checkpoint. This is a
 *  metadata-only update: totals and epoch stay unchanged and no delta is written. */
function repairBaselineProvenance(
  dir: string,
  args: RecordSessionUsageArgs,
  baseline: SessionBaseline,
  opts?: DaemonSessionLedgerOpts,
): void {
  if (!baseline.nativeCheckpoint || baseline.nativeCheckpoint !== args.usage.nativeCheckpoint) return;
  const healOffset = baseline.nativeOffset === undefined && args.usage.nativeOffset !== undefined;
  const healModel = !baseline.model && !!args.usage.model;
  if (!healOffset && !healModel) return;
  const healed: SessionBaseline = {
    ...baseline,
    ...(healOffset ? { nativeOffset: args.usage.nativeOffset } : {}),
    ...(healModel ? { model: args.usage.model } : {}),
  };
  sessionBaselineMemory.set(baselineMemoryKey(dir, args.larkAppId, args.sessionId), healed);
  const state = loadState(dir, args.larkAppId);
  state.sessions[args.sessionId] = healed;
  saveState(dir, args.larkAppId, state, opts?.now ?? new Date());
}

function recordUsageSinceBaseline(
  ds: DaemonSession, args: RecordSessionUsageArgs, baseline: SessionBaseline,
  opts?: DaemonSessionLedgerOpts,
): UsageLedgerRecord | null {
  // A recovery anchor is never an ordinary billing baseline. In particular, a
  // transiently missing native id must not fall through to aggregate diffing.
  if (baseline.recoveryAnchor === true && (args.cliId !== 'codex' || !args.cliSessionId)) return null;
  // Preserve native per-model snapshots where the CLI provides them.
  if (args.usage.models || (args.cliId !== 'codex' && args.cliId !== 'traex')) {
    return recordSessionUsage({ ...args, ...opts });
  }
  // A BotMux topic can switch between independent Codex transcripts. Their
  // totals are incomparable, even if every counter happens to increase.
  const dir = opts?.ledgerDir ?? defaultLedgerDir();
  const resumeFrontier = args.cliId === 'codex' && baseline.recoveryAnchor === true
    && baseline.cliSessionId === args.cliSessionId;
  const switched = args.cliId === 'codex' && args.cliSessionId && baseline.cliSessionId
    && args.cliSessionId !== baseline.cliSessionId;
  const recoveringThread = switched || resumeFrontier;
  let firstBaseline: SessionBaseline | undefined;
  let recoveryBase: SessionBaseline | undefined;
  let ownedSince: number | undefined;
  let tornFiles: Set<string> | undefined;
  if (recoveringThread) {
    const thread = baselineFromLedger(dir, args.sessionId, args.cliId, args.larkAppId, args.cliSessionId);
    tornFiles = thread.tornFiles;
    const pending = baseline.pendingCodexAnchors?.find(a => a.cliSessionId === args.cliSessionId);
    let prior = newerBaseline(thread.baseline, pending);
    if (resumeFrontier) prior = newerBaseline(prior, baseline);
    if (prior?.recoveryAnchor) {
      if (!Number.isFinite(prior.ownedSince)) return null;
      ownedSince = prior.ownedSince!;
    } else if (!prior) {
      if (!Number.isFinite(thread.ownedSince)) return null;
      ownedSince = thread.ownedSince;
    }
    // Persist the new epoch with the first actual append. Never discard the
    // existing checkpoint on a missing transcript, failed scan or failed write.
    firstBaseline = {
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
      recordedAt: baseline.recordedAt, ...prior, cliSessionId: args.cliSessionId,
      epoch: Math.max((baseline.epoch ?? 0) + 1, (prior?.epoch ?? 0) + 1),
    };
    recoveryBase = firstBaseline;
  }
  const active = firstBaseline ?? baseline;
  const previous = { ...args.usage, ...active, nativeCheckpoint: active.nativeCheckpoint };
  const fields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens'] as const;
  if (fields.every(k => previous[k] === args.usage[k])
      && (!active.nativeCheckpoint || active.nativeCheckpoint === args.usage.nativeCheckpoint)
      && (ownedSince === undefined || active.nativeCheckpoint)) {
    if (!recoveringThread) repairBaselineProvenance(dir, args, baseline, opts);
    return null;
  }
  // A flush may have stopped just before a reset. Replay from the exact
  // checkpoint first so that growth after the reset is not swallowed.
  const shrank = !recoveringThread && fields.some(k => args.usage[k] < previous[k]);
  if (shrank && (args.cliId !== 'codex' || !active.nativeCheckpoint || args.usage.modelRecoveryIncomplete)) {
    return recordSessionUsage({ ...args, ...opts });
  }
  if (shouldWithholdModelIncompleteDelta(args)) return null;
  const recovered = getSessionUsageRecovery({
    cliId: ds.session.cliId ?? 'unknown', sessionId: args.sessionId,
    cliSessionId: ds.session.cliSessionId, cwd: args.workingDir, larkAppId: args.larkAppId,
  }, previous, args.usage, ownedSince);
  if (recovered) {
    // Check the whole switch before committing its first point. Once that
    // point lands, a retry is a same-thread flush and no longer scans the ledger.
    if (tornFiles) {
      const torn = (at: Date) => tornFiles.has(ledgerFilePath(dir, at));
      if (recovered.some(p => (ownedSince === undefined || p.at.getTime() >= ownedSince) && torn(p.at))
        || baseline.pendingCodexAnchors?.some(a => a.cliSessionId !== args.cliSessionId && torn(new Date(a.recordedAt)))) {
        throw new Error('Unterminated usage ledger row; repair the journal before retrying');
      }
    }
    let record: UsageLedgerRecord | null = null;
    const key = baselineMemoryKey(dir, args.larkAppId, args.sessionId);
    for (const point of recovered) {
      // Do not charge a transcript's pre-adoption history to its new topic.
      if (firstBaseline && ownedSince !== undefined && point.at.getTime() < ownedSince) {
        firstBaseline = { ...firstBaseline, ...point.usage };
        continue;
      }
      const before = sessionBaselineMemory.get(key);
      record = appendSessionUsage({ ...args, ...opts, usage: point.usage, occurredAt: point.at }, firstBaseline);
      firstBaseline = undefined;
      if (!record && (!point.reset || sessionBaselineMemory.get(key) === before)) break;
      // A sink may have flushed a newer point synchronously during append.
      const committed = sessionBaselineMemory.get(key);
      if (args.cliId === 'codex' && (committed?.nativeCheckpoint !== point.usage.nativeCheckpoint
        || committed?.cliSessionId !== args.cliSessionId)) break;
    }
    const frontier = recovered.preOwnershipFrontier;
    if (firstBaseline && recoveryBase && frontier && ownedSince !== undefined) {
      const journalAt = frontier.at ?? opts?.now ?? new Date();
      if (tornFiles?.has(ledgerFilePath(dir, journalAt))) {
        throw new Error('Unterminated usage ledger row; repair the journal before retrying');
      }
      appendCodexRecoveryFrontier(
        dir, { ...args, ...opts }, baseline, recoveryBase, frontier.usage, frontier,
        ownedSince, journalAt, opts?.now ?? new Date(),
      );
    }
    return record;
  }
  // Rotation can remove the old checkpoint altogether. Keep the existing
  // reset behavior for that case, never comparing different threads.
  if (shrank) return recordSessionUsage({ ...args, ...opts });
  // Preserve the checkpoint for retry; an unproven interval must not be billed as today's usage.
  logger.warn(`usage-ledger: attribution pending for session ${args.sessionId}`);
  return null;
}

/**
 * Daemon-restart restore: a turn that was in flight when the daemon died may
 * have finished inside tmux while we were away — that work was submitted by
 * botmux and belongs in the ledger. If the session already has a baseline,
 * record the catch-up delta; only sessions the ledger has never seen are
 * anchored (their transcript history predates botmux bookkeeping).
 */
export function reconcileUsageForDaemonSession(ds: DaemonSession, opts?: DaemonSessionLedgerOpts): UsageLedgerRecord | null {
  try {
    const args = ledgerArgsForDaemonSession(ds);
    if (!args.usage) return null;
    const dir = opts?.ledgerDir ?? defaultLedgerDir();
    const state = loadState(dir, args.larkAppId);
    const baseline = resolveBaseline(dir, args.larkAppId, args.sessionId, args.cliId, state.sessions[args.sessionId]);
    if (baseline) return recordUsageSinceBaseline(ds, { ...args, usage: args.usage }, baseline, opts);
    anchorSessionUsage({ ...args, usage: args.usage, ...opts });
    return null;
  } catch (err: any) {
    logger.error(`usage-ledger: failed to reconcile daemon session usage: ${err?.message ?? err}`);
    return null;
  }
}

/** Worker spawn: re-anchor so pre-existing transcript history is not billed. */
export function anchorUsageForDaemonSession(ds: DaemonSession, opts?: DaemonSessionLedgerOpts): void {
  try {
    const args = ledgerArgsForDaemonSession(ds);
    if (!args.usage) return;
    anchorSessionUsage({ ...args, usage: args.usage, ...opts });
  } catch (err: any) {
    logger.error(`usage-ledger: failed to anchor daemon session usage: ${err?.message ?? err}`);
  }
}
