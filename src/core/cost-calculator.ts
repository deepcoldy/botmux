import { readOnlyLoopsCardUsage } from '../services/onlyloops-usage.js';
/**
 * Session cost calculator — computes token usage from JSONL logs.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync, statSync, type Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { logger } from '../utils/logger.js';
import type { CliId } from '../adapters/cli/types.js';
import { resolveKimiHome } from '../adapters/cli/kimi-session.js';
import type { SessionTokenUsageSnapshot } from '../types.js';
import { findAidenLatestCheckpointByBotmuxSessionId, findAidenLatestCheckpointBySessionId } from '../services/aiden-checkpoints.js';
import {
  __resetTranscriptResolverCacheForTest,
  cachedTranscriptPathLookup,
  resolveSessionTranscriptPath,
  resolveSessionTranscriptPaths,
  sessionCliEnv,
  sessionTranscriptViewPath,
} from '../services/transcript-resolver.js';
import { scanJsonlBackward, scanJsonlFromFd, scanJsonlFromOffset, type JsonlCursor } from '../services/jsonl-cursor.js';
import { estimateCostUsd, type ResolvedModelPricing, type TokenUsagePricingInput } from '../services/model-pricing.js';
import {
  isMeaningfulQueuedCommand,
  isMeaningfulUserEvent,
  SYNTHETIC_MODEL_PLACEHOLDER,
  type TranscriptEvent,
} from '../services/claude-transcript.js';
import { __resetCodexCompactionCountForTest, readCodexCompactionCount, readCodexCompactionObservation } from '../services/codex-compaction-count.js';
import { hashFilePrefix } from '../services/file-prefix-hash.js';
import { readAntigravityTokenUsage } from '../services/antigravity-usage.js';
import { antigravitySessionStateDir } from '../services/antigravity-acp-state.js';
import { persistedScratchMappings, scratchViewPath } from '../services/scratch-host-view.js';
import { piCodingAgentDir } from '../services/pi-transcript.js';
import { readDshUsage } from '../services/dsh-usage.js';
import { readZcodeUsage } from '../services/zcode-usage.js';
import { readZcodeSessionMarker, zcodeSessionDbPath } from '../services/zcode-session.js';
import { readMinimaxUsageWithObservation } from '../services/minimax-usage.js';
import { readAtomcodeUsageWithMtime } from '../services/atomcode-usage.js';
import { readQoderUsageWithMtime } from '../services/qoder-usage.js';
import { readCursorUsage } from '../services/cursor-usage.js';
import { readKimiModelContextWindow } from '../services/kimi-transcript.js';
import { cursorConfigDirForBot } from '../services/cursor-paths.js';
import { getBot } from '../bot-registry.js';
import { botOneShotEnv } from './session-env-resolve.js';
import { config } from '../config.js';
import { normalizeModelTokenUsage, type ModelTokenUsage } from '../services/model-token-usage.js';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface SessionCost {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  model: string;
  turns: number;
}

export interface SessionTokenUsage extends SessionCost, SessionTokenUsageSnapshot {
  in: number;
  out: number;
  /** Cumulative native execution-model attribution (when the CLI exposes it). */
  models?: ModelTokenUsage[];
  /** Cumulative tokens are known to span executions whose model attribution
   * cannot be reconstructed. Card cost estimation must fail closed. */
  modelAttributionIncomplete?: boolean;
  nativeCheckpoint?: string;
  /** Internal byte provenance for bounded ledger recovery. Dedicated
   *  pre-ownership recovery anchors persist it in the usage journal. */
  nativeOffset?: number;
  /** File identity paired with nativeOffset for durable recovery anchors. */
  nativeDev?: number;
  nativeIno?: number;
  /** Durable complete-line scan coordinates, distinct from the last token
   *  checkpoint above. After a partial commit they are only a seek hint. */
  recoveryAnchor?: true;
  recoveryScanOffset?: number;
  recoveryScanLineOffset?: number;
  recoveryScanCheckpoint?: string;
  recoveryScanDev?: number;
  recoveryScanIno?: number;
  recoveryTokenAt?: number | null;
  recoveryPreviousAt?: number | null;
  recoveryReplaying?: true;
  /** Partial progress inside a single non-token notice. The preceding
   *  complete line remains the durable recovery checkpoint. */
  recoveryNotice?: { offset: number; size: number; mtimeMs: number; ctimeMs: number };
  /** Offset of the model line active for this snapshot; never serialized. */
  nativeModelOffset?: number;
  /** True when the model dimension is degraded because the bounded Codex/TraeX
   *  model back-scan failed with a read error and only the tail usage was
   *  kept. The ledger boundary withholds the positive delta while this is set;
   *  the next fresh read retries recovery. Internal non-enumerable signal. */
  modelRecoveryIncomplete?: boolean;
  /** Non-enumerable ledger boundary: at least one positive Claude message.id
   *  group is still replaceable by its terminal settlement. Durable consumers
   *  must keep their previous baseline until every contributing group is final. */
  claudeProvisional?: true;
  /** Non-enumerable stable view with every provisional group removed. Other
   *  final groups remain independently recordable while an aborted placeholder
   *  stays unresolved. Null means the transcript has no stable usage yet. */
  claudeStableUsage?: SessionTokenUsage | null;
  /** Non-enumerable parser-owned state used to replay a legacy first-wins
   *  baseline prefix during one-time ledger migration. Use
   *  legacyClaudeMigrationDelta rather than reading this opaque value. */
  claudeLegacyState?: unknown;
}

/** Latest Context Usage reported by the Agent CLI. A missing window means the
 * CLI reported usage but not its model's context capacity. `percentUsed`, when
 * present, is produced by the source parser from native facts and remains
 * consistent with the displayed measurement; the card renderer never infers
 * it. */
export interface SessionContextUsage {
  usedTokens: number;
  windowTokens?: number;
  percentUsed?: number;
}

/** Card-facing usage snapshot. Context is latest-turn state while Token Usage
 * is cumulative for the Session; neither value is inferred from the other.
 * `turnTokens` is the delta for the latest user turn (cumulative since the last
 * user message) — small, matches what the CLI's own TUI shows for "this turn",
 * whereas `tokens` is the whole-session cumulative (cache-inclusive, large).
 * `costCny` is the cumulative CNY estimate for the whole session (pricing-gated:
 * absent when no pricing is supplied or the session model is unpriced). */
export interface SessionUsageSnapshot {
  context: SessionContextUsage | null;
  tokens: SessionTokenUsage | null;
  turnTokens: { in: number; out: number } | null;
  model?: string;
  reasoningEffort?: string;
  costUsd?: number;
  costCny?: number;
  /** Internal non-enumerable observation time for the latest positive token
   * usage. Used only to reject an older statusline cost overlay. */
  usageObservedAtMs?: number;
  /** Cumulative provider credit consumption (e.g. Qoder hosted subscription models). */
  credits?: number;
  /**
   * Claude Code only: true when the latest `system/compact_boundary` marker is
   * later in the transcript than the last main-chain context usage. In the
   * window after `/compact` and before the next API response the statusline
   * emits all-zero `current_usage` with the SAME session id/path, while
   * `context.usedTokens` is still the pre-compact measurement; aggregation
   * must not feed that stale value into a placeholder-zero fallback. False
   * once a post-compact usage exists, and always absent/false for other CLIs.
   */
  contextCompactResetPending?: boolean;
}

/** What `SessionUsageSnapshot.context` was measured from, for `botmux observe`.
 *  Kept out of the snapshot itself so the card pipeline keeps seeing exactly the
 *  shape it always did. `measuredAtMs` is the transcript entry's own timestamp,
 *  or a file-mtime upper bound for native formats without per-entry timestamps.
 *  `compactions` is null when it cannot be counted reliably — unknown, never 0. */
export interface SessionContextObservation {
  measuredAtMs: number;
  compactions: number | null;
  source:
    | 'claude-transcript'
    | 'codex-rollout'
    | 'atomcode-index'
    | 'qoder-jsonl'
    | 'minimax-sqlite'
    | 'kimi-wire'
    | 'pi-jsonl'
    | 'traex-jsonl';
}

export interface SessionTokenUsageQuery {
  cliId?: CliId | 'unknown';
  sessionId: string;
  cliSessionId?: string;
  cwd?: string;
  /** Host-side TraeX profile for the selected worker, when it differs from the daemon. */
  traeHome?: string;
  /** Owning bot's Lark app id — lets the transcript resolver find sandboxed
   *  (CLI-data-redirected) bots' transcripts under BOT_HOME. */
  larkAppId?: string;
  /** Bypass the reparse throttle (stat short-circuit and incremental folding
   *  still apply). Use at low-frequency exact points like ledger/card snapshots. */
  fresh?: boolean;
  /** Verify rewrite identity for compaction-boundary decisions. Unlike fresh,
   * this also rejects same-size rewrites when reusing an incremental cursor. */
  verifyContent?: boolean;
  /** Optional pricing for CNY cost estimation. When supplied (and the session
   *  model is priced), getSessionUsageSnapshot fills `costCny` on the
   *  cumulative token totals — distinct from the ledger's per-delta cost. */
  pricing?: ResolvedModelPricing;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

export function getSessionJsonlPath(sessionId: string, cwd: string): string | null {
  return resolveSessionTranscriptPath({ cliId: 'claude-code', sessionId, cwd })?.path ?? null;
}

export function getSessionCost(sessionId: string, cwd: string): SessionCost | null {
  const jsonlPath = getSessionJsonlPath(sessionId, cwd);
  if (!jsonlPath) return null;
  const read = readSessionTokenAggregateCached(jsonlPath, 'claude');
  if (!read) return null;
  const { inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens, model, turns } = read.agg;
  return { inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens, model, turns };
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Transcript entry `timestamp` (ISO string, or epoch ms) → epoch ms; null when absent/unparseable. */
function entryTimestampMs(entry: any): number | null {
  const raw = entry?.timestamp;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && raw) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

function firstNonEmptyString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return '';
}

function pickNum(obj: any, keys: readonly string[]): number {
  if (!obj || typeof obj !== 'object') return 0;
  for (const key of keys) {
    const value = num(obj[key]);
    if (value) return value;
  }
  return 0;
}

interface PartitionedInputTokens {
  rawInputTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

/** Partition a provider's cache-inclusive input total into mutually exclusive
 *  accounting buckets. Cache read consumes the raw total first, then cache
 *  creation consumes only the remainder; malformed counters cannot make the
 *  three buckets exceed the provider's raw input total. */
function partitionInclusiveInputTokens(
  rawInput: number,
  reportedCacheRead: number,
  reportedCacheCreate: number,
): PartitionedInputTokens {
  const rawInputTokens = Math.max(0, rawInput);
  const cacheReadTokens = Math.min(rawInputTokens, Math.max(0, reportedCacheRead));
  const afterCacheRead = rawInputTokens - cacheReadTokens;
  const cacheCreateTokens = Math.min(afterCacheRead, Math.max(0, reportedCacheCreate));
  return {
    rawInputTokens,
    inputTokens: afterCacheRead - cacheCreateTokens,
    cacheReadTokens,
    cacheCreateTokens,
  };
}

function extractNativeUsage(entry: any): { usage: any; model?: string } | null {
  const candidates = [
    { usage: entry?.message?.usage, model: entry?.message?.model },
    { usage: entry?.message?.usageMetadata, model: entry?.message?.model },
    {
      usage: entry?.message?.message?.response_meta?.usage,
      model: entry?.message?.message?.extra?._source_model ?? entry?.message?.message?.extra?.trae_extra_info?.model,
    },
    { usage: entry?.payload?.usage, model: entry?.payload?.model },
    { usage: entry?.payload?.usageMetadata, model: entry?.payload?.model },
    { usage: entry?.response?.usage, model: entry?.response?.model },
    { usage: entry?.response?.usageMetadata, model: entry?.response?.model },
    { usage: entry?.usage, model: entry?.model },
    { usage: entry?.usageMetadata, model: entry?.model },
  ];
  for (const c of candidates) {
    if (c.usage && typeof c.usage === 'object') return c;
  }
  return null;
}

function extractCodexTokenCountUsage(entry: any): SessionTokenUsage | null {
  if (entry?.type !== 'event_msg' || entry?.payload?.type !== 'token_count') return null;
  const u = entry.payload?.info?.total_token_usage;
  if (!u || typeof u !== 'object') return null;
  // Codex-compatible token_count snapshots define input_tokens as the whole
  // prompt-side total: cached tokens are a subset, not an additional bucket.
  // Keep the raw total in `in` for the dashboard, while the accounting fields
  // are mutually exclusive so ledger consumers can safely sum them.
  const outputTokens = pickNum(u, ['output_tokens', 'outputTokens']);
  const { rawInputTokens, inputTokens, cacheReadTokens, cacheCreateTokens } = partitionInclusiveInputTokens(
    pickNum(u, ['input_tokens', 'inputTokens']),
    pickNum(u, ['cached_input_tokens', 'cachedInputTokens', 'cache_read_input_tokens', 'cacheReadInputTokens']),
    pickNum(u, ['cache_creation_input_tokens', 'cacheCreationInputTokens', 'cache_write_input_tokens', 'cacheWriteInputTokens']),
  );
  return {
    in: rawInputTokens,
    out: outputTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreateTokens,
    model: '',
    turns: 0,
  };
}

function extractCodexContextUsage(entry: any): SessionContextUsage | null {
  if (entry?.type !== 'event_msg' || entry?.payload?.type !== 'token_count') return null;
  const info = entry.payload?.info;
  const last = info?.last_token_usage;
  if (!last || typeof last !== 'object') return null;
  // Codex's native absolute gauge is last_token_usage.total_tokens. Cached
  // input is already a subset of input and must never be added again.
  const totalTokens = pickNum(last, ['total_tokens', 'totalTokens']);
  const usedTokens = totalTokens > 0
    ? totalTokens
    : pickNum(last, ['input_tokens', 'inputTokens']);
  if (usedTokens <= 0) return null;
  const windowTokens = pickNum(info, ['model_context_window', 'modelContextWindow']);
  // This card reports raw Context Usage, so keep the percentage consistent
  // with the displayed numerator/denominator. Codex's TUI separately exposes
  // a "user-controllable remaining" meter that subtracts fixed baseline
  // prompts/tools; that is a different metric and does not belong here.
  const percentUsed = windowTokens > 0
    ? Math.round(Math.max(0, Math.min(1, usedTokens / windowTokens)) * 100)
    : undefined;
  return {
    usedTokens,
    ...(windowTokens > 0 ? { windowTokens } : {}),
    ...(percentUsed !== undefined ? { percentUsed } : {}),
  };
}

interface TokenUsageAggregate {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  model: string;
  /** Claude's exact cumulative four-bucket totals per execution model. */
  modelTotals: Map<string, ModelTokenUsage>;
  /** Codex cumulative snapshots cannot reconstruct mixed-model history. */
  codexUsageModel: string;
  modelAttributionIncomplete: boolean;
  /** True when a positive Codex token_count was folded before any model line
   *  in the scanned window (used on oversized tail reads to trigger a single
   *  back-scan widen for an earlier model line). */
  sawCodexUsageBeforeModel: boolean;
  /** Timestamp of the latest positive token usage (null ⇒ use transcript mtime). */
  latestUsageAtMs: number | null;
  turns: number;
  latestCodexUsage: SessionTokenUsage | null;
  latestContextUsage: SessionContextUsage | null;
  /** Epoch ms of the transcript entry `latestContextUsage` came from (null when
   *  the entry carried no parseable timestamp). */
  latestContextAtMs: number | null;
  /** Model/provider identity captured with the measurement (Pi and Kimi), not
   *  the potentially later model recorded elsewhere in the transcript. */
  latestContextModelId: string;
  latestContextProvider: string;
  /** `system/compact_boundary` entries seen (Claude Code). Codex compactions are
   *  counted separately — see services/codex-compaction-count.ts. */
  compactions: number;
  /** Native uuid/id/timestamp for each compact boundary; undefined means that
   * this record cannot prove transcript continuity across a reset. */
  compactionBoundaries: Array<string | undefined>;
  /** Monotonic fold ordinal of every Claude entry line (order within one read). */
  lineOrdinal: number;
  /** Fold ordinal of the latest `system/compact_boundary` marker (0 = none). */
  lastCompactBoundaryOrdinal: number;
  /** Fold ordinal of the latest main-chain assistant usage that set
   *  `latestContextUsage` (0 = none). Comparing the two ordinals tells whether
   *  the last context measurement predates the latest compact reset. */
  lastContextUsageOrdinal: number;
  latestCodexUsageSource: UsageSourceRecord | null;
  latestContextUsageSource: UsageSourceRecord | null;
  modelSource: UsageSourceRecord | null;
  /** Model line active when `codexUsageModel` was recorded, so tracked replay
   *  never starts at a token_count line after its governing model line. */
  codexUsageModelSource: UsageSourceRecord | null;
  /** Model line active when `latestContextUsage` was recorded, plus whether a
   *  model was already active at that line (even if too large to track). */
  latestContextHadModel: boolean;
  latestContextModelSource: UsageSourceRecord | null;
  /** Prompt-side (input + cache) and output tokens accumulated for the CURRENT
   *  user turn — reset when a new user message is seen (Claude). Lets the card
   *  show a small "this turn" delta alongside the large cumulative total. */
  turnInputTokens: number;
  turnOutputTokens: number;
  reasoningEffort: string;
  /**
   * Claude Code message.id groups currently represented in the cumulative
   * totals. Some proxies (Gemini-compatible relays) first write a
   * `stop_reason: null` message_start placeholder carrying the full context as
   * `input_tokens` and no cache reads, then append the terminal settlement line
   * (non-empty `stop_reason`, incremental `input_tokens` +
   * `cache_read_input_tokens`) under the SAME id. The group is folded as a
   * whole: the winning row replaces the previous contribution instead of the
   * first row being kept. Keyed by `message.id`; absent for other dialects.
   */
  claudeMessages: Map<string, ClaudeMessageContribution>;
  /** Id-less rows remain additive in both legacy and replacement semantics;
   *  retain their fold ordinals for legacy baseline prefix matching. */
  claudeIdlessMessages: Array<{ ordinal: number; contribution: ClaudeMessageTokenBuckets }>;
  /** Distinct positive-usage Claude messages whose winning row has no
   *  attributable model. Counted (not a monotonic latch) so a later attributed
   *  settlement row can clear the placeholder's unattributed state. */
  claudeUnattributedMessages: number;
}

interface ClaudeMessageTokenBuckets {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

/** The winning folded usage contribution of one Claude `message.id` group. */
interface ClaudeMessageContribution extends ClaudeMessageTokenBuckets {
  /** Resolved execution model ('' when the row carried none / `<synthetic>`). */
  model: string;
  /** At least one token bucket was positive on the winning row. */
  positive: boolean;
  /** Winning row carried a non-empty `stop_reason` (terminal settlement). */
  terminal: boolean;
  /** Explicit proxy message_start placeholder whose full-context input must
   *  not become a durable ledger baseline before its settlement arrives. */
  provisional: boolean;
  /** Fold ordinal of the first row, preserved across every replacement. */
  firstOrdinal: number;
  /** First row seen for this id, retained after any replacement. This is the
   *  contribution a legacy first-wins ledger baseline would have included. */
  first?: ClaudeMessageTokenBuckets;
}

function claudeMessageTokenBuckets(c: ClaudeMessageTokenBuckets): ClaudeMessageTokenBuckets {
  return {
    inputTokens: c.inputTokens,
    outputTokens: c.outputTokens,
    cacheReadTokens: c.cacheReadTokens,
    cacheCreateTokens: c.cacheCreateTokens,
  };
}

/** Per-CLI transcript dialect. Each kind only counts the events that dialect
 *  defines as billable turns — no cross-CLI guessing on usage-shaped lines. */
type UsageKind = 'claude' | 'codex' | 'coco' | 'pi' | 'grok' | 'kimi' | 'generic';

interface UsageSourceRecord {
  offset: number;
  checkpoint: string;
  /** UTF-8 byte length of the source line; paired with `rawByteExact` so the
   *  already-hashed line can double as an O(1) content-fingerprint anchor. */
  byteLength?: number;
  rawByteExact?: boolean;
}

function checkpointHash(line: string): string {
  return createHash('sha256').update(line).digest('hex');
}

const CODEX_USAGE_SOURCE_RECORD_MAX_BYTES = 64 * 1024;

function sourceRecordForLine(line: string, lineStart: number | undefined): UsageSourceRecord | null {
  if (lineStart === undefined || lineStart < 0) return null;
  const byteLength = Buffer.byteLength(line, 'utf8');
  if (byteLength > CODEX_USAGE_SOURCE_RECORD_MAX_BYTES) return null;
  return {
    offset: lineStart,
    checkpoint: checkpointHash(line),
    byteLength,
    rawByteExact: !line.includes('\uFFFD'),
  };
}

type UsageSourceRecordGetter = () => UsageSourceRecord | null;

function usageKindForCli(cliId: SessionTokenUsageQuery['cliId']): UsageKind {
  switch (cliId) {
    case 'claude-code':
    case 'seed':
    case 'relay':
    case 'genius':
      return 'claude';
    case 'codex':
    // TRAE rollouts are byte-identical to Codex (see traex-transcript.ts):
    // token_count events carry the cumulative totals, and the active model
    // rides on turn_context/session_meta payloads. The generic fold picked up
    // the tokens but never the model, so traex ledger records shipped with
    // model "" (consumers like kaboo fall back to "unknown").
    case 'traex':
      return 'codex';
    case 'coco':
      return 'coco';
    case 'pi':
      return 'pi';
    case 'grok':
      return 'grok';
    case 'kimi':
      return 'kimi';
    default:
      return 'generic';
  }
}

function newTokenUsageAggregate(): TokenUsageAggregate {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    model: '',
    modelTotals: new Map(),
    codexUsageModel: '',
    modelAttributionIncomplete: false,
    sawCodexUsageBeforeModel: false,
    latestUsageAtMs: null,
    turns: 0,
    latestCodexUsage: null,
    latestContextUsage: null,
    latestContextAtMs: null,
    latestContextModelId: '',
    latestContextProvider: '',
    compactions: 0,
    compactionBoundaries: [],
    lineOrdinal: 0,
    lastCompactBoundaryOrdinal: 0,
    lastContextUsageOrdinal: 0,
    latestCodexUsageSource: null,
    latestContextUsageSource: null,
    modelSource: null,
    codexUsageModelSource: null,
    latestContextHadModel: false,
    latestContextModelSource: null,
    turnInputTokens: 0,
    turnOutputTokens: 0,
    reasoningEffort: '',
    claudeMessages: new Map(),
    claudeIdlessMessages: [],
    claudeUnattributedMessages: 0,
  };
}

/** True when a Claude assistant row is a terminal settlement (non-empty
 *  `stop_reason`). Proxy message_start placeholders carry `stop_reason: null`. */
function claudeRowIsTerminal(entry: any): boolean {
  const stopReason = entry?.message?.stop_reason;
  return typeof stopReason === 'string' && stopReason.trim().length > 0;
}

/** Whole `message.id` group precedence: a terminal settlement always replaces
 *  a null-stop_reason placeholder; within the same class the later row wins.
 *  A late null/incomplete row must never downgrade an already-seen settlement. */
function claudeRowShouldReplace(existingTerminal: boolean, incomingTerminal: boolean): boolean {
  return incomingTerminal || !existingTerminal;
}

/** Apply (sign +1) or reverse (sign -1) one message group's contribution to
 *  every additive aggregate field, including per-model attribution and the
 *  current-turn delta. `turns` is managed by the caller (once per group). */
function applyClaudeMessageContribution(
  agg: TokenUsageAggregate,
  contribution: ClaudeMessageContribution,
  sign: 1 | -1,
): void {
  agg.inputTokens += sign * contribution.inputTokens;
  agg.outputTokens += sign * contribution.outputTokens;
  agg.cacheReadTokens += sign * contribution.cacheReadTokens;
  agg.cacheCreateTokens += sign * contribution.cacheCreateTokens;
  // Same "this turn" convention as the fold: prompt-side tokens exclude cache
  // reads (they only re-read context), plus output.
  agg.turnInputTokens += sign * (contribution.inputTokens + contribution.cacheCreateTokens);
  agg.turnOutputTokens += sign * contribution.outputTokens;

  if (!contribution.positive) return;
  if (contribution.model) {
    if (sign > 0 && !agg.model) agg.model = contribution.model;
    const previous = agg.modelTotals.get(contribution.model);
    const next = {
      model: contribution.model,
      inputTokens: (previous?.inputTokens ?? 0) + sign * contribution.inputTokens,
      outputTokens: (previous?.outputTokens ?? 0) + sign * contribution.outputTokens,
      cacheReadTokens: (previous?.cacheReadTokens ?? 0) + sign * contribution.cacheReadTokens,
      cacheCreateTokens: (previous?.cacheCreateTokens ?? 0) + sign * contribution.cacheCreateTokens,
    };
    if (
      sign < 0
      && next.inputTokens === 0
      && next.outputTokens === 0
      && next.cacheReadTokens === 0
      && next.cacheCreateTokens === 0
    ) {
      agg.modelTotals.delete(contribution.model);
    } else {
      agg.modelTotals.set(contribution.model, next);
    }
  } else {
    agg.claudeUnattributedMessages = Math.max(0, agg.claudeUnattributedMessages + sign);
  }
  agg.modelAttributionIncomplete = agg.claudeUnattributedMessages > 0;
}

/** Claude Code / Seed: one JSONL line per content block; blocks of the same
 *  turn repeat the same message.id and usage snapshot — count once per id.
 *  Some relay/proxy dialects instead write a null-stop_reason placeholder
 *  first and the terminal settlement last under the same id; the winning row
 *  replaces the whole group contribution (see {@link claudeRowShouldReplace}). */
function foldClaudeLine(agg: TokenUsageAggregate, entry: any): void {
  agg.lineOrdinal += 1;
  // A compaction leaves exactly one system/compact_boundary marker (the summary
  // and the post-compact messages are separate lines), so each marker is one
  // compaction. It does not touch the latest context measurement: the next
  // assistant message supersedes it. The marker's fold ordinal is recorded so
  // callers can tell the post-/compact all-zero statusline window (same native
  // session identity, but the last usage is pre-compact) from a live session.
  if (entry?.type === 'system' && entry?.subtype === 'compact_boundary') {
    agg.compactions++;
    let boundary: string | undefined;
    for (const key of ['uuid', 'id', 'timestamp'] as const) {
      const value = entry[key];
      if (typeof value === 'string' && value.trim()) { boundary = value; break; }
    }
    agg.compactionBoundaries.push(boundary);
    agg.lastCompactBoundaryOrdinal = agg.lineOrdinal;
    return;
  }
  // A *real* new prompt starts a new user turn → reset the per-turn delta.
  // Reuse the single source of truth the bridge attribution queue uses
  // (claude-transcript.ts) so "本轮" agrees with what counts as a turn start:
  //  - meaningful user prompts reset (isMeaningfulUserEvent excludes
  //    tool_result continuations, isMeta/isCompactSummary/isSidechain markers,
  //    slash-command wrappers and empty/synthetic-prefix lines);
  //  - type-ahead submissions land as `type:'attachment'` queued_command lines,
  //    NOT `type:'user'` — those are genuine turn starts and must reset too.
  // Writing a weaker local predicate here would mis-reset on /clear, compaction
  // and slash wrappers, and miss type-ahead — diverging from the real turn
  // boundaries the rest of the bridge sees.
  if (entry?.type === 'user' || entry?.type === 'attachment') {
    if (
      isMeaningfulUserEvent(entry as TranscriptEvent)
      || isMeaningfulQueuedCommand(entry as TranscriptEvent)
    ) {
      agg.turnInputTokens = 0;
      agg.turnOutputTokens = 0;
    }
    return;
  }
  if (entry?.type !== 'assistant') return;
  const msg = entry.message;
  const u = msg?.usage;
  if (!u || typeof u !== 'object') return;
  const inputTokens = num(u.input_tokens);
  const outputTokens = num(u.output_tokens);
  const cacheReadTokens = num(u.cache_read_input_tokens);
  const cacheCreateTokens = num(u.cache_creation_input_tokens);
  const hasPositiveUsage = inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0 || cacheCreateTokens > 0;
  const rawModel = typeof msg.model === 'string' ? msg.model.trim() : '';
  const entryModel = rawModel && rawModel !== SYNTHETIC_MODEL_PLACEHOLDER ? rawModel : '';
  const contribution: ClaudeMessageContribution = {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreateTokens,
    model: entryModel,
    positive: hasPositiveUsage,
    terminal: claudeRowIsTerminal(entry),
    provisional: msg?.stop_reason === null && inputTokens > 0
      && outputTokens === 0 && cacheReadTokens === 0 && cacheCreateTokens === 0,
    firstOrdinal: agg.lineOrdinal,
  };

  const messageId = typeof msg.id === 'string' ? msg.id : '';
  if (messageId) {
    const existing = agg.claudeMessages.get(messageId);
    if (existing && !claudeRowShouldReplace(existing.terminal, contribution.terminal)) {
      // A later null/placeholder row must never overwrite a terminal
      // settlement that already folded.
      return;
    }
    const previousModel = existing?.model ?? '';
    const winning = existing
      ? { ...contribution, firstOrdinal: existing.firstOrdinal, first: existing.first ?? claudeMessageTokenBuckets(existing) }
      : contribution;
    if (existing) {
      // Reverse the previous group contribution before folding the winner so
      // placeholder input and settlement cache reads replace rather than add.
      applyClaudeMessageContribution(agg, existing, -1);
    }
    applyClaudeMessageContribution(agg, winning, 1);
    if (previousModel && agg.model === previousModel && !agg.modelTotals.has(previousModel)) {
      // The session's first attributed model was the placeholder's and the
      // settlement re-attributed the same group to another model (or none).
      // Reconcile the first-model latch so it cannot name a bucket that the
      // group replacement removed while other messages keep an earlier model.
      agg.model = winning.model;
    }
    agg.claudeMessages.set(messageId, winning);
    if (!existing) agg.turns++;
  } else {
    // Rows without a message.id carry no dedupe key: keep counting each line.
    agg.claudeIdlessMessages.push({ ordinal: agg.lineOrdinal, contribution: claudeMessageTokenBuckets(contribution) });
    applyClaudeMessageContribution(agg, contribution, 1);
    agg.turns++;
  }

  if (hasPositiveUsage) {
    agg.latestUsageAtMs = entryTimestampMs(entry);
  }
  const contextTokens = inputTokens + cacheReadTokens + cacheCreateTokens;
  // Per-turn delta is accumulated inside applyClaudeMessageContribution.
  // Synthetic/empty assistant records around compaction must not erase the
  // last native context measurement. A sidechain (subagent) message carries the
  // subagent's own prompt size, not the main conversation's.
  if (contextTokens > 0 && entry.isSidechain !== true) {
    agg.latestContextUsage = { usedTokens: contextTokens };
    agg.latestContextAtMs = entryTimestampMs(entry);
    agg.lastContextUsageOrdinal = agg.lineOrdinal;
  }
}

/** Codex rollouts report cumulative totals via event_msg/token_count; only
 *  the latest snapshot counts. The active model rides on turn_context /
 *  session_meta payloads (latest wins — sessions can switch models). */
function foldCodexLine(agg: TokenUsageAggregate, entry: any, getSource: UsageSourceRecordGetter): void {
  const contextUsage = extractCodexContextUsage(entry);
  let source: UsageSourceRecord | null | undefined;
  const sourceForTrackedMetric = () => {
    source ??= getSource();
    return source;
  };
  if (contextUsage) {
    agg.latestContextUsage = contextUsage;
    agg.latestContextAtMs = entryTimestampMs(entry);
    agg.latestContextUsageSource = sourceForTrackedMetric();
    const activeModel = agg.model.trim();
    agg.latestContextHadModel = !!activeModel;
    agg.latestContextModelSource = activeModel ? agg.modelSource : null;
  }

  const codexUsage = extractCodexTokenCountUsage(entry);
  if (codexUsage) {
    const previous = agg.latestCodexUsage;
    const hasPositiveDelta = previous
      ? codexUsage.inputTokens > previous.inputTokens
        || codexUsage.outputTokens > previous.outputTokens
        || codexUsage.cacheReadTokens > previous.cacheReadTokens
        || codexUsage.cacheCreateTokens > previous.cacheCreateTokens
      : codexUsage.inputTokens > 0 || codexUsage.outputTokens > 0
        || codexUsage.cacheReadTokens > 0 || codexUsage.cacheCreateTokens > 0;
    if (hasPositiveDelta) {
      const activeModel = agg.model.trim();
      if (!activeModel) {
        agg.sawCodexUsageBeforeModel = true;
        agg.modelAttributionIncomplete = true;
      } else if (agg.codexUsageModel && agg.codexUsageModel !== activeModel) {
        // A cumulative snapshot plus its latest model cannot re-price earlier
        // history. Keep token reporting, but suppress card cost estimation.
        agg.modelAttributionIncomplete = true;
      }
      if (activeModel) {
        agg.codexUsageModel = activeModel;
        agg.codexUsageModelSource = agg.modelSource;
      }
      agg.latestUsageAtMs = entryTimestampMs(entry);
    }
    agg.latestCodexUsage = codexUsage;
    agg.latestCodexUsageSource = sourceForTrackedMetric();
    return;
  }
  const m = entry?.payload?.model ?? entry?.payload?.collaboration_mode?.settings?.model;
  if (typeof m === 'string' && m) {
    agg.model = m;
    agg.modelSource = sourceForTrackedMetric();
  }
}

/** CoCo events: only assistant messages with response_meta.usage count; the
 *  agent_end summary repeats the last turn's usage and must not be counted. */
function foldCocoLine(agg: TokenUsageAggregate, entry: any): void {
  const inner = entry?.message?.message;
  if (!inner || inner.role !== 'assistant') return;
  const u = inner.response_meta?.usage;
  if (!u || typeof u !== 'object') return;
  agg.inputTokens += pickNum(u, ['prompt_tokens', 'input_tokens']);
  agg.outputTokens += pickNum(u, ['completion_tokens', 'output_tokens']);
  agg.cacheReadTokens += pickNum(u, ['cache_read_input_tokens', 'cache_read_tokens']);
  agg.cacheCreateTokens += pickNum(u, ['cache_creation_input_tokens', 'cache_write_input_tokens']);
  if (!agg.model) {
    const m = inner.extra?._source_model ?? inner.extra?.trae_extra_info?.model;
    if (typeof m === 'string') agg.model = m;
  }
  agg.turns++;
}

/** Pi transcripts carry per-turn usage but no context window of their own.
 *  The window comes from the SESSION's <profile>/models.json. Cache each
 *  profile independently so one bot can never reuse another bot's catalog. */
interface PiModelsCacheEntry {
  mtimeMs: number;
  size: number;
  contextByModelId: Map<string, number>;
  contextByProviderModel: Map<string, number>;
  ambiguousBareIds: Set<string>;
}

const piModelsCache = new Map<string, PiModelsCacheEntry>();
const PI_MODELS_CACHE_MAX_ENTRIES = 32;

interface PiModelsWindows {
  byBareId: Map<string, number>;
  byProviderModel: Map<string, number>;
  ambiguousBareIds: Set<string>;
}

function readPiModelsContextWindows(modelsPath: string): PiModelsWindows | null {
  try {
    const st = statSync(modelsPath);
    const cached = piModelsCache.get(modelsPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return { byBareId: cached.contextByModelId, byProviderModel: cached.contextByProviderModel, ambiguousBareIds: cached.ambiguousBareIds };
    }
    const parsed = JSON.parse(readFileSync(modelsPath, 'utf-8')) as any;
    const contextByModelId = new Map<string, number>();
    const contextByProviderModel = new Map<string, number>();
    const ambiguousBareIds = new Set<string>();
    const providers = parsed?.providers;
    if (providers && typeof providers === 'object') {
      for (const [providerName, provider] of Object.entries<any>(providers)) {
        if (!provider || typeof provider !== 'object') continue;
        const models = provider.models;
        if (!Array.isArray(models)) continue;
        for (const model of models) {
          if (model && typeof model.id === 'string' && typeof model.contextWindow === 'number' && model.contextWindow > 0) {
            const existing = contextByModelId.get(model.id);
            if (existing !== undefined && existing !== model.contextWindow) {
              // Same bare id with a different window under another provider: bare-id
              // lookup would silently pick one, so mark it ambiguous and only allow
              // provider-qualified resolution.
              ambiguousBareIds.add(model.id);
            } else {
              contextByModelId.set(model.id, model.contextWindow);
            }
            contextByProviderModel.set(`${providerName}/${model.id}`, model.contextWindow);
          }
        }
      }
    }
    for (const id of ambiguousBareIds) contextByModelId.delete(id);
    if (piModelsCache.size >= PI_MODELS_CACHE_MAX_ENTRIES && !piModelsCache.has(modelsPath)) {
      const oldest = piModelsCache.keys().next().value;
      if (oldest !== undefined) piModelsCache.delete(oldest);
    }
    piModelsCache.set(modelsPath, { mtimeMs: st.mtimeMs, size: st.size, contextByModelId, contextByProviderModel, ambiguousBareIds });
    return { byBareId: contextByModelId, byProviderModel: contextByProviderModel, ambiguousBareIds };
  } catch {
    // models.json missing or unparseable: fall back to used-tokens-only context
    // (no window, no percentage), same as Claude Code sessions.
    return null;
  }
}

/** Resolve a model's context window, tolerating pi's bare model ids as well as
 *  the "provider/model" and "model:variant" shapes used in configs. A known
 *  provider is an identity boundary: never borrow another provider's bare id. */
function piModelContextWindow(modelId: string, provider: string | undefined, modelsPath: string): number | undefined {
  if (!modelId) return undefined;
  const windows = readPiModelsContextWindows(modelsPath);
  if (!windows) return undefined;
  const bare = modelId.includes('/') ? modelId.slice(modelId.lastIndexOf('/') + 1) : modelId;
  const withoutVariant = bare.includes(':') ? bare.slice(0, bare.indexOf(':')) : bare;
  if (provider) {
    for (const candidate of new Set([modelId, bare, withoutVariant])) {
      const qualified = windows.byProviderModel.get(`${provider}/${candidate}`);
      if (qualified !== undefined) return qualified;
    }
    return undefined;
  }
  for (const candidate of new Set([modelId, bare, withoutVariant])) {
    const unqualified = windows.byBareId.get(candidate);
    if (unqualified !== undefined) return unqualified;
  }
  return undefined;
}

/** Add the window only after the session's own profile and the measurement's
 *  provider/model identity are both known. The cached aggregate itself carries
 *  usedTokens only, so switching profiles cannot reuse a previously added window. */
function withPiContextWindow(read: UsageReadResult, modelsPath: string | undefined): UsageReadResult {
  const used = read.agg.latestContextUsage?.usedTokens;
  if (!used || used <= 0 || !modelsPath) return read;
  const windowTokens = piModelContextWindow(
    read.agg.latestContextModelId,
    read.agg.latestContextProvider || undefined,
    modelsPath,
  );
  if (!windowTokens) return read;
  const agg = cloneAggregate(read.agg);
  agg.latestContextUsage = {
    usedTokens: used,
    windowTokens,
    percentUsed: Math.round(Math.max(0, Math.min(1, used / windowTokens)) * 100),
  };
  return { ...read, agg };
}

/** Grok Build persists ACP updates. `turn_completed.usage` is an exact
 *  per-turn provider total (input includes cached input); companion
 *  signals.json supplies the live context gauge and user-facing model id. */
function foldGrokLine(agg: TokenUsageAggregate, entry: any): void {
  // Grok writes two sibling `_meta` objects. `params._meta` is almost always
  // present (eventId / totalTokens) and must not shadow `update._meta.modelId`
  // on `user_message_chunk` — that is the first-turn user-facing model before
  // signals.json exists.
  const paramsMeta = entry?.params?._meta;
  const updateMeta = entry?.params?.update?._meta;
  const contextTokens = num(paramsMeta?.totalTokens) || num(updateMeta?.totalTokens);
  if (contextTokens > 0) {
    agg.latestContextUsage = { usedTokens: contextTokens };
  }
  const eventModel = firstNonEmptyString(updateMeta?.modelId, paramsMeta?.modelId);
  if (eventModel) agg.model = eventModel;
  const update = entry?.params?.update;
  if (update?.sessionUpdate !== 'turn_completed') return;
  const u = update.usage;
  if (!u || typeof u !== 'object') return;
  const partitioned = partitionInclusiveInputTokens(
    pickNum(u, ['inputTokens', 'input_tokens']),
    pickNum(u, ['cachedReadTokens', 'cache_read_input_tokens']),
    pickNum(u, ['cacheCreationTokens', 'cache_creation_input_tokens']),
  );
  const output = pickNum(u, ['outputTokens', 'output_tokens']);
  agg.inputTokens += partitioned.inputTokens;
  agg.outputTokens += output;
  agg.cacheReadTokens += partitioned.cacheReadTokens;
  agg.cacheCreateTokens += partitioned.cacheCreateTokens;
  // The terminal event is one complete turn, so latest-turn counters replace
  // the preceding turn instead of accumulating across the session.
  agg.turnInputTokens = partitioned.rawInputTokens;
  agg.turnOutputTokens = output;
  const modelUsage = u.modelUsage;
  if (!agg.model && modelUsage && typeof modelUsage === 'object') {
    const modelId = Object.keys(modelUsage).find(key => key.trim().length > 0);
    if (modelId) agg.model = modelId;
  }
  agg.turns++;
}

/** Kimi Code main-agent wire log (`agents/main/wire.jsonl`, see
 *  services/kimi-transcript.ts). `usage.record` is the single billed source:
 *  one record per model call, including the compaction call
 *  (`usageScope: "session"`). The same numbers are mirrored on `step.end` and
 *  message metadata and must not be added again. Sub-agents log to their own
 *  files and are not counted, like the other CLIs' main-transcript totals.
 *  `token_counting.measured` / `.rebased` (after compaction) carry the current
 *  context size; `llm.request` the model alias and thinking effort. */
function foldKimiLine(agg: TokenUsageAggregate, entry: any): void {
  if (!entry || typeof entry !== 'object') return;
  if (typeof entry.agentId === 'string' && entry.agentId !== 'main') return;
  switch (entry.type) {
    case 'turn.prompt':
      agg.turnInputTokens = 0;
      agg.turnOutputTokens = 0;
      return;
    case 'llm.request': {
      if (entry.kind !== undefined && entry.kind !== 'loop') return;
      const model = firstNonEmptyString(entry.modelAlias, entry.model);
      if (model) agg.model = model;
      const effort = firstNonEmptyString(entry.thinkingEffort);
      if (effort) agg.reasoningEffort = effort;
      return;
    }
    case 'token_counting.measured':
    case 'token_counting.rebased': {
      const tokens = num(entry.tokens);
      if (tokens > 0) {
        agg.latestContextUsage = { usedTokens: tokens };
        agg.latestContextAtMs = num(entry.time) > 0 ? num(entry.time) : null;
        agg.latestContextModelId = agg.model;
      }
      return;
    }
    case 'usage.record': {
      const u = entry.usage;
      if (!u || typeof u !== 'object') return;
      const input = num(u.inputOther);
      const output = num(u.output);
      const cacheRead = num(u.inputCacheRead);
      const cacheCreate = num(u.inputCacheCreation);
      agg.inputTokens += input;
      agg.outputTokens += output;
      agg.cacheReadTokens += cacheRead;
      agg.cacheCreateTokens += cacheCreate;
      // Same "this turn" convention as Claude: new prompt-side tokens (cache
      // reads only re-read context) plus output.
      agg.turnInputTokens += input + cacheCreate;
      agg.turnOutputTokens += output;
      const model = firstNonEmptyString(entry.model);
      if (model && !agg.model) agg.model = model;
      agg.turns++;
      return;
    }
  }
}

/** Wire records the Kimi fold reads; other (often large) lines skip JSON.parse. */
const KIMI_USAGE_LINE_RE = /"(?:usage\.record|turn\.prompt|token_counting\.(?:measured|rebased)|llm\.request)"/;

function foldPiLine(agg: TokenUsageAggregate, seenMessageIds: Set<string>, entry: any): void {
  if (entry?.type !== 'message' || entry?.message?.role !== 'assistant') return;
  const msg = entry.message;
  const u = msg.usage;
  if (!u || typeof u !== 'object') return;
  const messageId = typeof msg.id === 'string' ? msg.id : '';
  if (messageId) {
    if (seenMessageIds.has(messageId)) return;
    seenMessageIds.add(messageId);
  }
  agg.inputTokens += num(u.input);
  agg.outputTokens += num(u.output);
  agg.cacheReadTokens += num(u.cacheRead);
  agg.cacheCreateTokens += num(u.cacheWrite);
  // Pi 0.84+ native context accounting prefers usage.totalTokens; fall back to
  // the four-part sum (input + output + cacheRead + cacheWrite). input alone
  // excludes the current turn's output, which undercounts the real context.
  const totalTokens = num(u.totalTokens);
  const contextTokens = totalTokens > 0
    ? totalTokens
    : num(u.input) + num(u.output) + num(u.cacheRead) + num(u.cacheWrite);
  // Synthetic/empty assistant records (e.g. around compaction) must not erase
  // the last native context measurement.
  if (contextTokens > 0) {
    agg.latestContextUsage = { usedTokens: contextTokens };
    agg.latestContextModelId = typeof msg.model === 'string' ? msg.model : '';
    agg.latestContextProvider = typeof msg.provider === 'string' ? msg.provider : '';
    agg.latestContextAtMs = entryTimestampMs(entry) ?? entryTimestampMs(msg);
  }
  if (!agg.model && typeof msg.model === 'string') agg.model = msg.model;
  agg.turns++;
}

/** Cursor / TraeX / Antigravity: transcripts whose exact dialect is not yet
 *  pinned down — keep the tolerant multi-shape extraction for them. */
function foldGenericLine(agg: TokenUsageAggregate, seenMessageIds: Set<string>, entry: any): void {
  const contextUsage = extractCodexContextUsage(entry);
  if (contextUsage) {
    agg.latestContextUsage = contextUsage;
    agg.latestContextAtMs = entryTimestampMs(entry);
  }

  const codexUsage = extractCodexTokenCountUsage(entry);
  if (codexUsage) {
    agg.latestCodexUsage = codexUsage;
    return;
  }
  const native = extractNativeUsage(entry);
  if (!native) return;
  const messageId = entry?.message?.id;
  if (typeof messageId === 'string' && messageId) {
    if (seenMessageIds.has(messageId)) return;
    seenMessageIds.add(messageId);
  }
  const u = native.usage;
  agg.inputTokens += pickNum(u, ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens', 'promptTokenCount']);
  agg.outputTokens += pickNum(u, ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens', 'candidatesTokenCount']);
  agg.cacheReadTokens += pickNum(u, ['cache_read_input_tokens', 'cacheReadInputTokens', 'cache_read_tokens', 'cacheReadTokens']);
  agg.cacheCreateTokens += pickNum(u, ['cache_creation_input_tokens', 'cacheCreationInputTokens', 'cache_write_input_tokens', 'cacheWriteInputTokens']);
  if (!agg.model && typeof native.model === 'string') agg.model = native.model;
  agg.turns++;
}

function foldUsageLine(
  kind: UsageKind,
  agg: TokenUsageAggregate,
  seenMessageIds: Set<string>,
  entry: any,
  getSource?: UsageSourceRecordGetter,
): void {
  switch (kind) {
    case 'claude':
      return foldClaudeLine(agg, entry);
    case 'codex':
      return foldCodexLine(agg, entry, getSource ?? (() => null));
    case 'coco':
      return foldCocoLine(agg, entry);
    case 'pi':
      return foldPiLine(agg, seenMessageIds, entry);
    case 'grok':
      return foldGrokLine(agg, entry);
    case 'kimi':
      return foldKimiLine(agg, entry);
    case 'generic':
      return foldGenericLine(agg, seenMessageIds, entry);
  }
}

/** Aggregate token usage over a JSONL transcript. Returns null only on read
 *  failure; an empty/usage-less file yields a zeroed aggregate. */
function readTokenUsageAggregate(path: string, kind: UsageKind): TokenUsageAggregate | null {
  const agg = newTokenUsageAggregate();
  const seenMessageIds = new Set<string>();

  try {
    let scanError: unknown = null;
    const scanned = scanJsonlFromOffset(path, 0, {
      onLine: (line, lineStart) => foldUsageJsonLine(kind, agg, seenMessageIds, line, lineStart),
      onError: (error) => { scanError = error; },
    });
    if (!scanned) throw scanError instanceof Error ? scanError : new Error('scan failed');
    if (scanned.pendingTail.trim()) {
      foldUsageJsonLine(kind, agg, seenMessageIds, scanned.pendingTail);
    }
  } catch (err: any) {
    logger.error(`Failed to read session token usage JSONL (${kind}): ${err.message}`);
    return null;
  }

  return agg;
}

function finalizeTokenUsage(aggregate: TokenUsageAggregate, includeClaudeMetadata = true): SessionTokenUsage | null {
  const { inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens, model, turns, latestCodexUsage } = aggregate;
  if (latestCodexUsage) {
    const modelAttributionIncomplete = aggregate.modelAttributionIncomplete
      || !!(aggregate.codexUsageModel && model && aggregate.codexUsageModel !== model);
    return {
      ...latestCodexUsage,
      model: model || latestCodexUsage.model,
      ...(modelAttributionIncomplete ? { modelAttributionIncomplete: true } : {}),
    };
  }
  if (turns === 0) return null;
  const result: SessionTokenUsage = {
    in: inputTokens + cacheReadTokens + cacheCreateTokens,
    out: outputTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreateTokens,
    model,
    turns,
    ...(aggregate.modelAttributionIncomplete ? { modelAttributionIncomplete: true } : {}),
  };
  if (aggregate.modelTotals.size > 1) {
    const models = normalizeModelTokenUsage([...aggregate.modelTotals.values()], result);
    if (models) result.models = models;
    else result.modelAttributionIncomplete = true;
  }
  if (includeClaudeMetadata) {
    const provisional = [...aggregate.claudeMessages.entries()].filter(([, group]) => group.provisional);
    let stableAggregate = aggregate;
    if (provisional.length > 0) {
      stableAggregate = cloneAggregate(aggregate);
      for (const [messageId, group] of provisional) {
        applyClaudeMessageContribution(stableAggregate, group, -1);
        stableAggregate.claudeMessages.delete(messageId);
        stableAggregate.turns = Math.max(0, stableAggregate.turns - 1);
      }
      if (stableAggregate.model && !stableAggregate.modelTotals.has(stableAggregate.model)) {
        stableAggregate.model = stableAggregate.modelTotals.values().next().value?.model ?? '';
      }
      setInternalUsageField(result, 'claudeProvisional', true);
      const stableResult = finalizeTokenUsage(stableAggregate, false);
      if (stableResult) {
        setInternalUsageField(stableResult, 'claudeLegacyState', {
          groups: stableAggregate.claudeMessages,
          idless: stableAggregate.claudeIdlessMessages,
        });
      }
      setInternalUsageField(result, 'claudeStableUsage', stableResult);
    }
    // Parser-owned state remains opaque to the ledger. Stable views above own a
    // clone, so later incremental folds cannot change an already emitted view.
    setInternalUsageField(result, 'claudeLegacyState', {
      groups: aggregate.claudeMessages,
      idless: aggregate.claudeIdlessMessages,
    });
  }
  return result;
}

const CLAUDE_TOKEN_BUCKET_KEYS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens'] as const;

type ClaudeLegacyState = {
  groups: ReadonlyMap<string, ClaudeMessageContribution>;
  idless: ReadonlyArray<{ ordinal: number; contribution: ClaudeMessageTokenBuckets }>;
};

/**
 * Reconcile a pre-replacement (first `message.id` wins) ledger baseline with
 * the current whole-group aggregate without writing negative usage rows.
 *
 * The old baseline is located at an exact additive prefix of the legacy event
 * stream. Groups in that prefix were already billed at their first row: retain
 * negative corrections as immutable history and emit only positive corrections.
 * Groups after the prefix are new: bill their final winning row, never their
 * provisional first row. Id-less rows after the prefix remain additive.
 *
 * `undefined` means this is not a Claude parser result; `null` means no exact
 * legacy prefix exists (rotation/clear or an unrelated baseline), so the caller
 * must keep its ordinary reset semantics.
 */
export function legacyClaudeMigrationDelta(
  usage: SessionTokenUsage,
  baseline: ClaudeMessageTokenBuckets,
): ClaudeMessageTokenBuckets | null | undefined {
  const state = usage.claudeLegacyState as ClaudeLegacyState | undefined;
  if (!state) return undefined;
  if (usage.claudeProvisional) return null;
  const target = claudeMessageTokenBuckets(baseline);
  if (CLAUDE_TOKEN_BUCKET_KEYS.some(key => !Number.isFinite(target[key]) || target[key] < 0)) return null;
  const events = [
    ...[...state.groups.values()].map(group => ({
      ordinal: group.firstOrdinal,
      contribution: group.first ?? claudeMessageTokenBuckets(group),
    })),
    ...state.idless,
  ].sort((a, b) => a.ordinal - b.ordinal);
  const running = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 };
  const equalsTarget = () => CLAUDE_TOKEN_BUCKET_KEYS.every(key => running[key] === target[key]);
  let prefixOrdinal = 0;
  let matched = equalsTarget();
  for (const event of events) {
    if (!Number.isSafeInteger(event.ordinal) || event.ordinal <= 0
      || CLAUDE_TOKEN_BUCKET_KEYS.some(key => !Number.isFinite(event.contribution[key]) || event.contribution[key] < 0)) return null;
    for (const key of CLAUDE_TOKEN_BUCKET_KEYS) running[key] += event.contribution[key];
    if (equalsTarget()) {
      matched = true;
      prefixOrdinal = event.ordinal;
    }
    if (CLAUDE_TOKEN_BUCKET_KEYS.some(key => running[key] > target[key])) break;
  }
  if (!matched) return null;

  const delta = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 };
  for (const group of state.groups.values()) {
    const winning = claudeMessageTokenBuckets(group);
    if (CLAUDE_TOKEN_BUCKET_KEYS.some(key => !Number.isFinite(winning[key]) || winning[key] < 0)) return null;
    const first = group.first ?? winning;
    if (group.firstOrdinal <= prefixOrdinal) {
      for (const key of CLAUDE_TOKEN_BUCKET_KEYS) delta[key] += Math.max(0, winning[key] - first[key]);
    } else {
      for (const key of CLAUDE_TOKEN_BUCKET_KEYS) delta[key] += winning[key];
    }
  }
  for (const row of state.idless) {
    if (row.ordinal <= prefixOrdinal) continue;
    for (const key of CLAUDE_TOKEN_BUCKET_KEYS) delta[key] += row.contribution[key];
  }
  return delta;
}

function setInternalUsageField(
  usage: SessionTokenUsage,
  key: 'nativeOffset' | 'nativeDev' | 'nativeIno' | 'nativeModelOffset' | 'modelRecoveryIncomplete'
    | 'claudeProvisional' | 'claudeStableUsage' | 'claudeLegacyState',
  value: unknown,
): void {
  Object.defineProperty(usage, key, { value, enumerable: false, configurable: true });
}

// ─── Cached / incremental transcript reading ─────────────────────────────────
//
// Dashboard row composition calls into this on every /api/sessions render and
// on worker status transitions. Transcripts can be tens of MB, so the reader
// (a) short-circuits on unchanged stat, (b) reparses a changing file at most
// once per throttle interval, (c) folds non-Codex append-only JSONL from the
// durable frontier, and (d) for Codex changes replays the bounded tracked
// source interval or falls back to a normal rebuild / oversized tail rebuild.

type CachedUsageKind = UsageKind | 'aiden';

interface CodexFingerprintSample {
  offset: number;
  length: number;
  sha256: string;
}

interface CodexContentFingerprint {
  /** Durable byte frontier (`cached.offset`) at which this fingerprint was taken. */
  anchorOffset: number;
  /** Bounded content samples within `[0, anchorOffset)` used to reject same-inode
   *  rewrites whose new size stays `>= anchorOffset` without full-file hashing. */
  samples: CodexFingerprintSample[];
}

interface UsageFileCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  dev: number;
  ino: number;
  canReadIncrementally: boolean;
  /** Durable parse frontier: byte offset just past the last complete line.
   *  <= 0 ⇒ the next change forces a full reparse. */
  offset: number;
  /** SHA-256 of the exact consumed prefix, present only after a boundary-
   * identity read. Other usage readers need not pay the verification I/O. */
  contentPrefixHash?: string;
  /** Bounded multi-anchor content fingerprint for Codex/TraeX cache reuse and
   *  generation continuity across same-inode rewrites with `size >= offset`. */
  codexContentFingerprint?: CodexContentFingerprint;
  state: TokenUsageAggregate;
  seenMessageIds: Set<string>;
  previewAgg: TokenUsageAggregate;
  result: SessionTokenUsage | null;
  parsedAtMs: number;
  /** The cached aggregate's model dimension is incomplete because the bounded
   *  model back-scan failed with a read error (the tail usage was kept). The
   *  next read must retry the bounded widen instead of serving this degraded
   *  entry as a complete parse; cleared once a read completes the recovery. */
  modelRecoveryIncomplete?: boolean;
  /** Mixed-model attribution was confirmed by a complete/enough scan and must
   *  survive a later EIO recovery degradation. Unlike the preventive
   *  `modelRecoveryIncomplete` flag, a successful widen must not clear it. */
  confirmedAttributionIncomplete?: boolean;
  /** Finalize-derived mismatch (codexUsageModel !== current model) carried
   *  across a bounded window that cannot re-derive it; preserved through EIO
   *  degradation separately from the preventive tail flag. */
  derivedAttributionIncomplete?: boolean;
  /** Earliest governing source offset for the carried attribution state. A
   *  later window starting at/before it covers the evidence and may trust the
   *  fresh scan; preserved across EIO degradation (whose tail aggregate loses
   *  the older source offsets). */
  attributionHistoryEarliestOffset?: number | null;
}

const usageFileCache = new Map<string, UsageFileCacheEntry>();
const USAGE_FILE_CACHE_MAX_ENTRIES = 512;
/** While a transcript keeps changing, serve the cached value and reparse at
 *  most once per interval — keeps row composition off the disk. */
const USAGE_REPARSE_MIN_INTERVAL_MS = 15_000;
/** Token usage is advisory. Never let dashboard row rendering synchronously
 *  scan pathological multi-GB transcripts. */
export const MAX_USAGE_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
/** Codex token_count events are cumulative snapshots, so an oversized cold
 *  restore starts from a bounded tail window and recovers the latest usage
 *  card from it. Real 150MiB+ rollouts almost always carry a token_count
 *  snapshot in the last 4MiB, so this window is the common-case fast path. */
export const CODEX_USAGE_TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;
const CODEX_USAGE_REPLAY_BYTES = 4 * 1024 * 1024;
/** When the last tail window is missing a metric (a single huge turn can push
 *  the newest token_count snapshot — or the model line — out of it), do ONE
 *  bounded widen to this size and re-scan that whole window. It is the width of
 *  the single widened pass, NOT a cumulative ladder: the worst-case synchronous
 *  dashboard read is `tail + this`, and past it we fail closed (yield whatever
 *  the widened window found, never inheriting a possibly-stale value across an
 *  unverifiable generation boundary). */
export const CODEX_USAGE_MAX_BACKSCAN_BYTES = 32 * 1024 * 1024;
/** Bounded head/frontier sample sizes for Codex same-inode rewrite detection.
 *  Files <= 64KiB get an exact full-prefix SHA-256; oversized rollouts stay O(1). */
export const CODEX_USAGE_FINGERPRINT_HEAD_BYTES = 64 * 1024;
export const CODEX_USAGE_FINGERPRINT_TAIL_BYTES = 4 * 1024;
/** Worst-case bytes read when verifying a cached Codex content fingerprint
 *  (head <= 64KiB + window-start <= 4KiB + frontier <= 4KiB + source <= 4KiB). */
export const CODEX_USAGE_FINGERPRINT_MAX_BYTES =
  CODEX_USAGE_FINGERPRINT_HEAD_BYTES + 3 * CODEX_USAGE_FINGERPRINT_TAIL_BYTES;

/** Aiden checkpoint paths move as the session progresses (latest.json points
 *  at a new checkpoint id per turn), so positive hits expire quickly too. */
const AIDEN_PATH_HIT_TTL_MS = 15_000;
const warnedOversizedUsageFiles = new Set<string>();

export function __resetSessionUsageCachesForTest(): void {
  usageFileCache.clear();
  usageRecoveryCursor.clear();
  warnedOversizedUsageFiles.clear();
  piModelsCache.clear();
  __resetCodexCompactionCountForTest();
  __resetTranscriptResolverCacheForTest();
}

function cloneAggregate(agg: TokenUsageAggregate): TokenUsageAggregate {
  return {
    ...agg,
    modelTotals: new Map(agg.modelTotals),
    compactionBoundaries: [...agg.compactionBoundaries],
    claudeMessages: new Map(agg.claudeMessages),
    claudeIdlessMessages: [...agg.claudeIdlessMessages],
  };
}

function foldUsageText(kind: UsageKind, agg: TokenUsageAggregate, seenMessageIds: Set<string>, text: string): void {
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      foldUsageLine(kind, agg, seenMessageIds, JSON.parse(line));
    } catch { /* skip malformed lines */ }
  }
}

function foldUsageJsonLine(
  kind: UsageKind,
  agg: TokenUsageAggregate,
  seenMessageIds: Set<string>,
  line: string,
  lineStart?: number,
): void {
  if (!line.trim()) return;
  if (kind === 'kimi' && !KIMI_USAGE_LINE_RE.test(line)) return;
  try {
    const entry = JSON.parse(line);
    if (kind !== 'codex') {
      foldUsageLine(kind, agg, seenMessageIds, entry);
      return;
    }
    let sourceCalculated = false;
    let source: UsageSourceRecord | null = null;
    foldUsageLine(kind, agg, seenMessageIds, entry, () => {
      if (!sourceCalculated) {
        source = sourceRecordForLine(line, lineStart);
        sourceCalculated = true;
      }
      return source;
    });
  } catch { /* skip malformed lines */ }
}

function readFdProbe(fd: number, offset: number, length: number): Buffer | null {
  if (length <= 0) return Buffer.alloc(0);
  try {
    const buf = Buffer.alloc(length);
    const read = readSync(fd, buf, 0, length, offset);
    return buf.subarray(0, read);
  } catch {
    return null;
  }
}

function isJsonlLineBoundaryFd(fd: number, offset: number): boolean {
  if (offset <= 0) return true;
  const probe = readFdProbe(fd, offset - 1, 1);
  return !!probe && probe.length === 1 && probe[0] === 0x0a;
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function hashFdSlice(fd: number, offset: number, length: number): string | null {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0) {
    return null;
  }
  const hash = createHash('sha256');
  const buf = Buffer.alloc(Math.min(CODEX_USAGE_FINGERPRINT_HEAD_BYTES, length));
  let remaining = length;
  let pos = offset;
  while (remaining > 0) {
    const wanted = Math.min(buf.length, remaining);
    let bytesRead: number;
    try {
      bytesRead = readSync(fd, buf, 0, wanted, pos);
    } catch {
      return null;
    }
    if (bytesRead <= 0) return null;
    hash.update(buf.subarray(0, bytesRead));
    pos += bytesRead;
    remaining -= bytesRead;
  }
  return hash.digest('hex');
}

function isValidCodexFingerprint(
  expectedOffset: number,
  fingerprint: CodexContentFingerprint | undefined,
): fingerprint is CodexContentFingerprint {
  if (!fingerprint || fingerprint.anchorOffset !== expectedOffset || fingerprint.samples.length === 0) {
    return false;
  }
  for (const sample of fingerprint.samples) {
    if (
      !Number.isSafeInteger(sample.offset)
      || !Number.isSafeInteger(sample.length)
      || sample.offset < 0
      || sample.length <= 0
      || sample.offset + sample.length > expectedOffset
    ) {
      return false;
    }
  }
  return true;
}

function verifyCodexContentFingerprintFd(
  fd: number,
  expectedOffset: number,
  fingerprint: CodexContentFingerprint | undefined,
): boolean {
  if (!isValidCodexFingerprint(expectedOffset, fingerprint)) return false;
  for (const sample of fingerprint.samples) {
    const actual = hashFdSlice(fd, sample.offset, sample.length);
    if (actual === null || actual !== sample.sha256) return false;
  }
  return true;
}

function earliestCompleteCodexSourceRecord(
  agg: TokenUsageAggregate,
  maxEndOffset: number,
): UsageSourceRecord | null {
  const candidates = [
    agg.latestCodexUsageSource,
    agg.latestContextUsageSource,
    agg.modelSource,
    agg.codexUsageModelSource,
    agg.latestContextModelSource,
  ];
  let earliest: UsageSourceRecord | null = null;
  for (const rec of candidates) {
    if (
      !rec
      || !rec.rawByteExact
      || typeof rec.byteLength !== 'number'
      || rec.byteLength <= 0
      || rec.byteLength > CODEX_USAGE_FINGERPRINT_TAIL_BYTES
      || rec.offset < 0
      || rec.offset + rec.byteLength > maxEndOffset
    ) {
      continue;
    }
    if (!earliest || rec.offset < earliest.offset) {
      earliest = rec;
    }
  }
  return earliest;
}

function buildCodexContentFingerprint(
  fd: number,
  baseOffset: number,
  nextOffset: number,
  fdSize: number,
  capture: {
    startBuf: Buffer;
    startCollected: number;
    tailBuf: Buffer;
    tailLen: number;
    previewAgg: TokenUsageAggregate;
  },
  carriedFingerprint: CodexContentFingerprint | undefined,
): CodexContentFingerprint | undefined {
  if (nextOffset <= 0) return undefined;
  const samples: CodexFingerprintSample[] = [];
  const isCovered = (offset: number, length: number): boolean =>
    samples.some((s) => s.offset <= offset && s.offset + s.length >= offset + length);

  if (baseOffset === 0) {
    const headLen = Math.min(capture.startCollected, nextOffset);
    if (headLen > 0) {
      samples.push({
        offset: 0,
        length: headLen,
        sha256: sha256Buffer(capture.startBuf.subarray(0, headLen)),
      });
    }
  } else if (carriedFingerprint) {
    const carriedHead = carriedFingerprint.samples.find(
      (s) => s.offset === 0 && s.length > 0 && s.offset + s.length <= nextOffset,
    );
    if (carriedHead) samples.push(carriedHead);
  }

  if (baseOffset > 0 && nextOffset > baseOffset) {
    const winStartLen = Math.min(capture.startCollected, nextOffset - baseOffset);
    if (winStartLen > 0 && !isCovered(baseOffset, winStartLen)) {
      samples.push({
        offset: baseOffset,
        length: winStartLen,
        sha256: sha256Buffer(capture.startBuf.subarray(0, winStartLen)),
      });
    }
  }

  if (nextOffset > baseOffset) {
    const headEnd = samples.find((s) => s.offset === 0)?.length ?? 0;
    const frontierStart = Math.max(baseOffset, nextOffset - CODEX_USAGE_FINGERPRINT_TAIL_BYTES, headEnd);
    const frontierLen = nextOffset - frontierStart;
    if (frontierLen > 0 && !isCovered(frontierStart, frontierLen)) {
      let frontierHash: string | null = null;
      if (frontierStart + frontierLen === fdSize && frontierLen <= capture.tailLen) {
        frontierHash = sha256Buffer(
          capture.tailBuf.subarray(capture.tailLen - frontierLen, capture.tailLen),
        );
      } else if (frontierStart >= baseOffset && frontierStart + frontierLen <= baseOffset + capture.startCollected) {
        const rel = frontierStart - baseOffset;
        frontierHash = sha256Buffer(capture.startBuf.subarray(rel, rel + frontierLen));
      } else {
        frontierHash = hashFdSlice(fd, frontierStart, frontierLen);
      }
      if (frontierHash !== null) {
        samples.push({ offset: frontierStart, length: frontierLen, sha256: frontierHash });
      }
    }
  }

  const earliestSource = earliestCompleteCodexSourceRecord(capture.previewAgg, nextOffset);
  if (earliestSource && earliestSource.byteLength && !isCovered(earliestSource.offset, earliestSource.byteLength)) {
    samples.push({
      offset: earliestSource.offset,
      length: earliestSource.byteLength,
      sha256: earliestSource.checkpoint,
    });
  }

  if (samples.length === 0 && carriedFingerprint) {
    for (const s of carriedFingerprint.samples) {
      if (s.offset >= 0 && s.length > 0 && s.offset + s.length <= nextOffset) {
        samples.push(s);
      }
    }
  }

  return samples.length > 0 ? { anchorOffset: nextOffset, samples } : undefined;
}

function aggregateHasCodexUsage(agg: TokenUsageAggregate): boolean {
  return !!agg.latestCodexUsage || !!agg.latestContextUsage;
}

/** Cumulative usage, context, and model can sit on different lines. A
 *  positive token_count that landed ahead of the first model line in a tail
 *  slice also needs the bounded widen to check for an earlier model line. */
function aggregateHasAllCodexMetrics(agg: TokenUsageAggregate): boolean {
  return !!agg.latestCodexUsage
    && !!agg.latestContextUsage
    && agg.latestContextHadModel
    && !!agg.model
    && !agg.sawCodexUsageBeforeModel;
}

interface UsageReadResult {
  agg: TokenUsageAggregate;
  /** A skipped scan is not evidence that the thread had zero compactions. */
  compactionCountUnavailable?: true;
  result: SessionTokenUsage | null;
  /** Resolved transcript the numbers came from (file-backed CLIs only). */
  transcriptPath?: string;
}

function ensureUsageFileCacheCapacity(key: string): void {
  if (usageFileCache.size >= USAGE_FILE_CACHE_MAX_ENTRIES && !usageFileCache.has(key)) {
    const oldest = usageFileCache.keys().next().value;
    if (oldest !== undefined) usageFileCache.delete(oldest);
  }
}

function canReuseUsageCache(
  cached: UsageFileCacheEntry,
  st: Stats,
): boolean {
  if (!cached.canReadIncrementally) return false;
  if (st.size < cached.offset) return false;
  return cached.dev === st.dev && cached.ino === st.ino;
}

function earliestCodexReplaySourceOffset(
  previous: TokenUsageAggregate | undefined,
): number | null {
  if (!previous) return null;
  const offsets: number[] = [];
  if (previous.latestCodexUsage) {
    if (!previous.latestCodexUsageSource) return null;
    offsets.push(previous.latestCodexUsageSource.offset);
  }
  if (previous.latestContextUsage) {
    if (!previous.latestContextUsageSource) return null;
    offsets.push(previous.latestContextUsageSource.offset);
    if (previous.latestContextHadModel) {
      if (!previous.latestContextModelSource) return null;
      offsets.push(previous.latestContextModelSource.offset);
    }
  }
  if (previous.model) {
    if (!previous.modelSource) return null;
    offsets.push(previous.modelSource.offset);
  }
  if (previous.codexUsageModel) {
    if (!previous.codexUsageModelSource) return null;
    offsets.push(previous.codexUsageModelSource.offset);
  }
  return offsets.length > 0 ? Math.min(...offsets) : null;
}

function cacheUsageRead(
  key: string,
  st: Stats,
  entry: Omit<UsageFileCacheEntry, 'mtimeMs' | 'ctimeMs' | 'size' | 'dev' | 'ino'>,
): void {
  ensureUsageFileCacheCapacity(key);
  usageFileCache.set(key, {
    ...entry,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    size: st.size,
    dev: st.dev,
    ino: st.ino,
  });
}

function readCodexTokenAggregateCached(
  key: string,
  path: string,
  st: Stats,
  cached: UsageFileCacheEntry | undefined,
  now: number,
  retryOnRace = true,
): UsageReadResult | null {
  let fd: number | null = null;
  let fdStat: Stats;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      closeSync(fd);
      usageFileCache.delete(key);
      return { agg: newTokenUsageAggregate(), result: null };
    }
  } catch (error) {
    if (fd !== null) closeSync(fd);
    logger.error(`Failed to open Codex transcript ${path}: ${error instanceof Error ? error.message : String(error)}`);
    usageFileCache.delete(key);
    return null;
  }
  if (fdStat.dev !== st.dev || fdStat.ino !== st.ino || fdStat.size !== st.size) {
    closeSync(fd);
    usageFileCache.delete(key);
    if (retryOnRace) {
      return readCodexTokenAggregateCached(key, path, fdStat, undefined, now, false);
    }
    return { agg: newTokenUsageAggregate(), result: null };
  }
  let state: TokenUsageAggregate;
  let seenMessageIds: Set<string>;
  let baseOffset = 0;
  const previousAgg = cached?.previewAgg ? cloneAggregate(cached.previewAgg) : undefined;
  const sameOpenFileAsCache = !!cached
    && cached.dev === fdStat.dev
    && cached.ino === fdStat.ino;
  // Candidate generation continuity: same dev/ino and file has not shrunk
  // below a positive recorded frontier. A same-inode truncate+rewrite that ends
  // at `size >= cached.offset` still passes this stat check, so any reuse of
  // replay offsets or attribution history MUST additionally verify the bounded
  // content fingerprint (`codexContentFingerprint`).
  const candidateContinuous = sameOpenFileAsCache
    && typeof cached?.offset === 'number'
    && cached.offset > 0
    && fdStat.size >= cached.offset;
  let cachedFingerprintResult: boolean | undefined;
  const verifyCachedFingerprintFromFd = (): boolean => {
    if (cachedFingerprintResult !== undefined) return cachedFingerprintResult;
    if (!candidateContinuous || !cached) {
      cachedFingerprintResult = false;
      return false;
    }
    cachedFingerprintResult = verifyCodexContentFingerprintFd(
      fd,
      cached.offset,
      cached.codexContentFingerprint,
    );
    return cachedFingerprintResult;
  };
  // A degraded entry whose model recovery failed on a read error must not take
  // the small tracked-replay window: that window only covers recent metric
  // sources and cannot reach the model line inside the back-scan region. Force
  // the bounded tail + one widen path so the model recovery is retried.
  const modelRecoveryPending = candidateContinuous && cached?.modelRecoveryIncomplete === true;
  const oversized = fdStat.size > MAX_USAGE_TRANSCRIPT_BYTES;
  const canConsiderReplayCandidate = !!cached
    && candidateContinuous
    && cached.canReadIncrementally
    && !modelRecoveryPending;
  const candidateReplayBaseOffset = canConsiderReplayCandidate
    ? earliestCodexReplaySourceOffset(previousAgg)
    : null;
  const candidateReplaySpan = candidateReplayBaseOffset === null
    ? Number.POSITIVE_INFINITY
    : fdStat.size - candidateReplayBaseOffset;
  const replayBoundaryValid = candidateReplayBaseOffset !== null
    && candidateReplaySpan <= CODEX_USAGE_REPLAY_BYTES
    && isJsonlLineBoundaryFd(fd, candidateReplayBaseOffset);
  // When tracked replay skips bytes before `candidateReplayBaseOffset > 0`,
  // prove the cached content fingerprint before trusting the replay cursor.
  // When `candidateReplayBaseOffset === 0`, the scan reads from byte 0 anyway,
  // so the fingerprint is verified in-flight with zero extra readSync calls.
  const replayBaseOffset = replayBoundaryValid
    && (candidateReplayBaseOffset === 0 || verifyCachedFingerprintFromFd())
    ? candidateReplayBaseOffset
    : null;
  const reuseTrackedReplay = replayBaseOffset !== null;
  const usedTrackedReplay = reuseTrackedReplay;

  // Scan one [from, size) window into a fresh aggregate. Codex token_count is a
  // cumulative snapshot (latest wins), so a wider window that re-includes older
  // lines re-folds them first and the newest snapshot still overwrites last —
  // scanning from a fresh state each time keeps that correctness without any
  // double counting. Returns null only on read failure.
  interface WindowScan {
    state: TokenUsageAggregate;
    seenMessageIds: Set<string>;
    scanned: JsonlCursor;
    completeBytes: number;
    previewAgg: TokenUsageAggregate;
    pendingTailIsInitialResidualLine: boolean;
    startBuf: Buffer;
    startCollected: number;
    tailBuf: Buffer;
    tailLen: number;
    verifiedCachedFingerprint?: boolean;
  }
  const scanFromWindow = (
    from: number,
    knownLineBoundary: boolean,
    inFlightVerify?: { expectedOffset: number; fingerprint: CodexContentFingerprint | undefined },
  ): WindowScan | null => {
    const windowState = newTokenUsageAggregate();
    const windowSeen = new Set<string>();
    const startCap = from === 0 ? CODEX_USAGE_FINGERPRINT_HEAD_BYTES : CODEX_USAGE_FINGERPRINT_TAIL_BYTES;
    const startBuf = Buffer.alloc(Math.min(startCap, Math.max(0, fdStat.size - from)));
    let startCollected = 0;
    const tailCap = CODEX_USAGE_FINGERPRINT_TAIL_BYTES;
    const tailBuf = Buffer.alloc(Math.min(tailCap, Math.max(0, fdStat.size - from)));
    let tailLen = 0;

    let inFlightValid = false;
    const inFlightTrackers: Array<{ sample: CodexFingerprintSample; hash: ReturnType<typeof createHash>; bytesHashed: number }> = [];
    if (inFlightVerify && isValidCodexFingerprint(inFlightVerify.expectedOffset, inFlightVerify.fingerprint)) {
      const allCovered = inFlightVerify.fingerprint.samples.every(
        (s) => s.offset >= from && s.offset + s.length <= fdStat.size,
      );
      if (allCovered) {
        inFlightValid = true;
        for (const sample of inFlightVerify.fingerprint.samples) {
          inFlightTrackers.push({ sample, hash: createHash('sha256'), bytesHashed: 0 });
        }
      }
    }

    // Replay/full-file reads start on a proven line boundary (offset 0, or an
    // offset already validated by isJsonlLineBoundaryFd), so they need no extra
    // probe. Only a widened bounded-tail window lands at an arbitrary byte and
    // must drop the partial leading record.
    let dropResidual = !knownLineBoundary && from > 0 && !isJsonlLineBoundaryFd(fd, from);
    let droppedResidual = false;
    let windowScanError: unknown = null;
    const windowScanned = scanJsonlFromFd(fd, from, {
      endOffset: fdStat.size,
      onChunk: (chunk, chunkOffset) => {
        if (startCollected < startBuf.length) {
          const toCopy = Math.min(chunk.length, startBuf.length - startCollected);
          chunk.copy(startBuf, startCollected, 0, toCopy);
          startCollected += toCopy;
        }
        if (tailBuf.length > 0) {
          if (chunk.length >= tailBuf.length) {
            chunk.copy(tailBuf, 0, chunk.length - tailBuf.length, chunk.length);
            tailLen = tailBuf.length;
          } else {
            const overflow = tailLen + chunk.length - tailBuf.length;
            if (overflow > 0) {
              tailBuf.copyWithin(0, overflow, tailLen);
              tailLen -= overflow;
            }
            chunk.copy(tailBuf, tailLen, 0, chunk.length);
            tailLen += chunk.length;
          }
        }
        if (inFlightValid) {
          const chunkEnd = chunkOffset + chunk.length;
          for (const tracker of inFlightTrackers) {
            const sStart = tracker.sample.offset;
            const sEnd = sStart + tracker.sample.length;
            const overlapStart = Math.max(sStart, chunkOffset);
            const overlapEnd = Math.min(sEnd, chunkEnd);
            if (overlapEnd > overlapStart) {
              tracker.hash.update(chunk.subarray(overlapStart - chunkOffset, overlapEnd - chunkOffset));
              tracker.bytesHashed += overlapEnd - overlapStart;
            }
          }
        }
      },
      onLine: (line, lineStart) => {
        if (dropResidual) {
          dropResidual = false;
          droppedResidual = true;
          return;
        }
        foldUsageJsonLine('codex', windowState, windowSeen, line, lineStart);
      },
      onError: (error) => { windowScanError = error; },
    });
    if (!windowScanned) {
      logger.error(`Failed to read Codex transcript slice ${path}: ${windowScanError instanceof Error ? windowScanError.message : String(windowScanError)}`);
      return null;
    }
    let windowPreview = windowState;
    // Keep the raw pending tail: trimming changes the exact text that the
    // full-line scan hashes for its source checkpoint, which must stay stable
    // once the record is terminated. JSON.parse tolerates surrounding spaces.
    const windowTailRaw = windowScanned.pendingTail;
    const windowTail = windowTailRaw.trim();
    const residualTailPending = dropResidual && !droppedResidual;
    if (windowTail && !residualTailPending) {
      windowPreview = cloneAggregate(windowState);
      // Fold the pending tail with its real line start so an actual model/usage
      // record gets a source record; a non-metric fragment creates no source and
      // must never impersonate the attribution origin offset.
      foldUsageJsonLine('codex', windowPreview, new Set(windowSeen), windowTailRaw, windowScanned.newOffset);
    }
    const verifiedCachedFingerprint = inFlightVerify
      ? (inFlightValid
        && inFlightTrackers.length > 0
        && inFlightTrackers.every(
          (t) => t.bytesHashed === t.sample.length && t.hash.digest('hex') === t.sample.sha256,
        ))
      : undefined;
    return {
      state: windowState,
      seenMessageIds: windowSeen,
      scanned: windowScanned,
      completeBytes: windowScanned.newOffset - from,
      previewAgg: windowPreview,
      pendingTailIsInitialResidualLine: residualTailPending,
      startBuf,
      startCollected,
      tailBuf,
      tailLen,
      verifiedCachedFingerprint,
    };
  };

  let completeBytes: number;
  let previewAgg: TokenUsageAggregate;
  let pendingTailIsInitialResidualLine: boolean;
  let winningWin: WindowScan;
  // Set when the tail is kept after a failed model back-scan: the cached entry
  // must carry modelRecoveryIncomplete so the next read retries the widen.
  let cacheModelRecoveryIncomplete = false;
  // Raw/derived evidence produced by the current scan before inherited flags
  // are forced onto it; prevents an inherited derived flag from being promoted
  // into the durable confirmed bit. Captured from previewAgg because a valid
  // unterminated last record is folded into the preview but not durable state.
  let freshPreviewRaw = false;
  let freshPreviewDerived = false;
  const captureFreshEvidence = (agg: TokenUsageAggregate) => {
    freshPreviewRaw = agg.modelAttributionIncomplete === true;
    freshPreviewDerived = !!agg.codexUsageModel
      && !!agg.model
      && agg.codexUsageModel !== agg.model;
  };

  let historyContinuous = false;
  let carriedConfirmedAttributionIncomplete = false;
  let carriedDerivedAttributionIncomplete = false;
  let priorAggregateAttributionIncomplete = false;
  let carriedHistoryEarliestOffset: number | null = null;
  const resolveCarriedAttribution = (continuous: boolean): void => {
    historyContinuous = continuous;
    carriedConfirmedAttributionIncomplete = continuous
      && cached?.confirmedAttributionIncomplete === true;
    carriedDerivedAttributionIncomplete = continuous && (
      cached?.derivedAttributionIncomplete === true
      || (cached?.derivedAttributionIncomplete === undefined
        && cached?.result?.modelAttributionIncomplete === true)
    );
    priorAggregateAttributionIncomplete = continuous && !modelRecoveryPending
      && previousAgg?.modelAttributionIncomplete === true;
    carriedHistoryEarliestOffset = continuous
      ? (typeof cached?.attributionHistoryEarliestOffset === 'number'
        ? cached.attributionHistoryEarliestOffset
        : candidateReplayBaseOffset)
      : null;
  };

  if (usedTrackedReplay) {
    baseOffset = replayBaseOffset;
    const win = scanFromWindow(
      baseOffset,
      true,
      baseOffset === 0 && candidateContinuous && cached
        ? { expectedOffset: cached.offset, fingerprint: cached.codexContentFingerprint }
        : undefined,
    );
    if (!win) {
      closeSync(fd);
      usageFileCache.delete(key);
      return null;
    }
    if (baseOffset === 0 && win.verifiedCachedFingerprint !== undefined) {
      cachedFingerprintResult = win.verifiedCachedFingerprint;
    }
    resolveCarriedAttribution(candidateContinuous && cachedFingerprintResult === true);
    winningWin = win;
    ({ state, seenMessageIds, completeBytes, previewAgg, pendingTailIsInitialResidualLine } = win);
    captureFreshEvidence(previewAgg);
    if (priorAggregateAttributionIncomplete) {
      // The tracked window intentionally starts near the latest source lines;
      // it cannot rederive older mixed-model history. Preserve a prior positive
      // determination across verified append-only replays. Finalize-derived
      // mismatches are rederived by the source offsets, so they are not latched.
      state.modelAttributionIncomplete = true;
      previewAgg.modelAttributionIncomplete = true;
    }
  } else if (!oversized) {
    baseOffset = 0;
    const win = scanFromWindow(baseOffset, true);
    if (!win) {
      closeSync(fd);
      usageFileCache.delete(key);
      return null;
    }
    winningWin = win;
    ({ state, seenMessageIds, completeBytes, previewAgg, pendingTailIsInitialResidualLine } = win);
    captureFreshEvidence(previewAgg);
  } else {
    // Oversized cold/bounded read. Fast path: scan the last tail window. Widen
    // ONCE to the back-scan budget and re-scan that whole window when the fast
    // path is incomplete — cumulative usage, context, or model is missing.
    // This also applies to cold reads without a cached model. A >4MiB turn can
    // push the newest token_count — or a just-switched model line — out of the
    // tail window; the widen recovers the true latest of all of them. A single
    // widened pass (not a 4/8/.../32 ladder) keeps the worst-case synchronous
    // read at tail + budget, not the sum of intermediate windows. Each pass starts fresh;
    // Codex token_count/model are latest-wins, so re-folding older lines first
    // and letting the newest overwrite last is exact. Model is NOT inherited
    // from cache: a widen that still finds none fails closed to empty rather
    // than risk shipping a stale model (which mis-prices the ledger) after an
    // append-only model switch.
    baseOffset = Math.max(0, fdStat.size - CODEX_USAGE_TRANSCRIPT_TAIL_BYTES);
    let win = scanFromWindow(baseOffset, false);
    if (!win) {
      closeSync(fd);
      usageFileCache.delete(key);
      return null;
    }
    const fastPathIncomplete = !aggregateHasAllCodexMetrics(win.previewAgg);
    if (fastPathIncomplete && baseOffset > 0) {
      const widenedBaseOffset = Math.max(0, fdStat.size - CODEX_USAGE_MAX_BACKSCAN_BYTES);
      if (widenedBaseOffset < baseOffset) {
        const widened = scanFromWindow(widenedBaseOffset, false);
        if (!widened) {
          // The widen is best-effort enrichment. When the fast tail already
          // recovered both billing metrics (cumulative + context), the only
          // missing metric is the model; a read failure in the extra scan must
          // not discard the usable tail result. Keep the tail window (model
          // stays empty, fail-closed) and continue through the stat/cache
          // path. A tail that still lacks a billing metric keeps the historical
          // fail-closed null, since the widen was the only recovery path.
          const tailHasAllUsage = !!win.previewAgg.latestCodexUsage
            && !!win.previewAgg.latestContextUsage;
          if (!tailHasAllUsage) {
            closeSync(fd);
            usageFileCache.delete(key);
            return null;
          }
          logger.warn(`Codex transcript back-scan failed for ${path}; keeping the tail window without a recovered model`);
          cacheModelRecoveryIncomplete = true;
        } else {
          baseOffset = widenedBaseOffset;
          win = widened;
        }
      }
    }
    // Verify generation continuity only when the prior cache actually holds
    // unresolved attribution metadata to inherit. Running the bounded probe
    // after the tail/widen scan ensures normal oversized reads with clean cache
    // pay zero extra I/O, while same-inode rewrites with `size >= cached.offset`
    // fail closed and never carry stale mixed-model attribution forward.
    const candidateHasCarriedAttribution = candidateContinuous && (
      cached?.confirmedAttributionIncomplete === true
      || cached?.derivedAttributionIncomplete === true
      || (cached?.derivedAttributionIncomplete === undefined
        && cached?.result?.modelAttributionIncomplete === true)
      || (!modelRecoveryPending && previousAgg?.modelAttributionIncomplete === true)
    );
    resolveCarriedAttribution(candidateHasCarriedAttribution && verifyCachedFingerprintFromFd());
    // The tail and the single bounded widen still cannot see mixed-model
    // history older than the back-scan window. A fresh window aggregate must
    // not clear a determination already confirmed by the warm cache; while
    // the transcript stays oversized, cost remains withheld until a full
    // rebuild is possible (the small-file path). The confirmed bit survives
    // a pending-recovery read even when result inheritance is gated off.
    // A finalize-derived mismatch is only inherited when the window starts
    // after the earliest governing source line: if the window covers it, the
    // fresh scan can rederive the attribution (e.g. model switched back). The
    // persisted earliest offset survives an EIO degradation whose tail loses
    // the older source offsets.
    captureFreshEvidence(win.previewAgg);
    const windowCoversHistory = carriedHistoryEarliestOffset !== null
      && baseOffset <= carriedHistoryEarliestOffset;
    const inheritDerivedAttribution = carriedDerivedAttributionIncomplete
      && !windowCoversHistory;
    if (carriedConfirmedAttributionIncomplete
      || priorAggregateAttributionIncomplete
      || inheritDerivedAttribution) {
      win.state.modelAttributionIncomplete = true;
      win.previewAgg.modelAttributionIncomplete = true;
    }
    winningWin = win;
    ({ state, seenMessageIds, completeBytes, previewAgg, pendingTailIsInitialResidualLine } = win);
  }

  // Persist the unresolved attribution state for the next read. Full scans are
  // authoritative and reset it; a degraded widen preserves it verbatim; a
  // bounded window that covers the earliest governing source line rederives
  // it; otherwise carry the prior bits and their earliest offset forward.
  const isFullScan = !oversized && (!usedTrackedReplay || !historyContinuous);
  const isDegradedRecovery = cacheModelRecoveryIncomplete;
  const windowCoversHistory = carriedHistoryEarliestOffset !== null
    && baseOffset <= carriedHistoryEarliestOffset;
  // Earliest source offset proven by this scan. Pending-tail model/usage
  // records were folded with their real line start and thus contribute a
  // source; non-metric fragments contribute none. Null when no attribution
  // source exists — never synthesize the window start (a full scan starts at 0
  // and persisting 0 would make every later window look non-covering forever).
  const freshEarliestSourceOffset = earliestCodexReplaySourceOffset(previewAgg);
  const carryingUnresolved = !isFullScan && (
    carriedConfirmedAttributionIncomplete
    || carriedDerivedAttributionIncomplete
  );
  let nextConfirmedAttributionIncomplete: boolean;
  let nextDerivedAttributionIncomplete: boolean;
  if (isDegradedRecovery) {
    // A failed widen keeps a preventive model-less tail. Never promote its
    // raw/derived flags; preserve the carried history verbatim (empty when the
    // file generation was already invalidated).
    nextConfirmedAttributionIncomplete = carriedConfirmedAttributionIncomplete;
    nextDerivedAttributionIncomplete = carriedDerivedAttributionIncomplete;
  } else if (!historyContinuous) {
    // Same-inode truncate/rewrite shrank below the recorded frontier OR failed
    // content fingerprint verification: this is a new generation, so only the
    // fresh scan counts. A residual cursor (canReadIncrementally=false) on a
    // verified append keeps historyContinuous=true and does NOT reach here.
    nextConfirmedAttributionIncomplete = freshPreviewRaw;
    nextDerivedAttributionIncomplete = freshPreviewDerived;
  } else if (isFullScan) {
    // Offset-0 scan is authoritative over the whole file.
    nextConfirmedAttributionIncomplete = freshPreviewRaw;
    nextDerivedAttributionIncomplete = freshPreviewDerived;
  } else if (usedTrackedReplay) {
    // Tracked replay rederives finalize state (derived not latched), but the
    // raw confirmed latch survives for a later oversized/EIO window.
    nextConfirmedAttributionIncomplete = carriedConfirmedAttributionIncomplete || freshPreviewRaw;
    nextDerivedAttributionIncomplete = freshPreviewDerived;
  } else if (windowCoversHistory) {
    // The bounded window contains every governing source line: fresh
    // evidence is authoritative and any old offset is dropped when clean.
    nextConfirmedAttributionIncomplete = freshPreviewRaw;
    nextDerivedAttributionIncomplete = freshPreviewDerived;
  } else {
    nextConfirmedAttributionIncomplete = carriedConfirmedAttributionIncomplete || freshPreviewRaw;
    nextDerivedAttributionIncomplete = carriedDerivedAttributionIncomplete || freshPreviewDerived;
  }
  // Persist an earliest offset only while attribution is unresolved. A clean
  // read must clear it (no stale offset for a later fresh derived mismatch).
  // Prefer the oldest carried offset when old history is still being carried;
  // otherwise associate newly produced evidence with this scan's exact source.
  let nextHistoryEarliestOffset: number | null = null;
  if (nextConfirmedAttributionIncomplete || nextDerivedAttributionIncomplete) {
    const offsets: number[] = [];
    if (carryingUnresolved && typeof carriedHistoryEarliestOffset === 'number') {
      offsets.push(carriedHistoryEarliestOffset);
    }
    if (typeof freshEarliestSourceOffset === 'number') {
      offsets.push(freshEarliestSourceOffset);
    }
    if (offsets.length === 0 && carryingUnresolved
      && typeof candidateReplayBaseOffset === 'number') {
      offsets.push(candidateReplayBaseOffset);
    }
    if (offsets.length > 0) nextHistoryEarliestOffset = Math.min(...offsets);
  }

  const nextOffset = pendingTailIsInitialResidualLine ? baseOffset : baseOffset + completeBytes;
  const codexContentFingerprint = buildCodexContentFingerprint(
    fd,
    baseOffset,
    nextOffset,
    fdStat.size,
    winningWin,
    historyContinuous ? cached?.codexContentFingerprint : undefined,
  );
  let endStat: Stats;
  try {
    endStat = fstatSync(fd);
  } catch {
    closeSync(fd);
    usageFileCache.delete(key);
    return { agg: newTokenUsageAggregate(), result: null };
  }
  if (
    endStat.dev !== fdStat.dev
    || endStat.ino !== fdStat.ino
    || endStat.size !== fdStat.size
    || endStat.mtimeMs !== fdStat.mtimeMs
    || endStat.ctimeMs !== fdStat.ctimeMs
  ) {
    closeSync(fd);
    usageFileCache.delete(key);
    if (retryOnRace) {
      return readCodexTokenAggregateCached(key, path, endStat, undefined, now, false);
    }
    return { agg: newTokenUsageAggregate(), result: null };
  }

  let pathStat: Stats;
  try {
    pathStat = statSync(path);
  } catch {
    closeSync(fd);
    usageFileCache.delete(key);
    return { agg: newTokenUsageAggregate(), result: null };
  }
  if (
    pathStat.dev !== fdStat.dev
    || pathStat.ino !== fdStat.ino
    || pathStat.size !== fdStat.size
    || pathStat.mtimeMs !== fdStat.mtimeMs
    || pathStat.ctimeMs !== fdStat.ctimeMs
  ) {
    closeSync(fd);
    usageFileCache.delete(key);
    if (retryOnRace) {
      return readCodexTokenAggregateCached(key, path, pathStat, undefined, now, false);
    }
    return { agg: newTokenUsageAggregate(), result: null };
  }

  if (pendingTailIsInitialResidualLine) {
    // The bounded window starts in the middle of a JSONL record and no newline
    // has arrived yet. Cache safe stat/throttle metadata only; the stored
    // offset is not a reusable durable cursor, so any later change reboots from
    // a bounded tail instead of turning that suffix into a fake complete line.
    const result = finalizeTokenUsage(previewAgg);
    cacheUsageRead(key, fdStat, {
      offset: nextOffset,
      ...(codexContentFingerprint ? { codexContentFingerprint } : {}),
      state,
      seenMessageIds,
      previewAgg,
      result,
      parsedAtMs: now,
      canReadIncrementally: false,
      confirmedAttributionIncomplete: nextConfirmedAttributionIncomplete,
      derivedAttributionIncomplete: nextDerivedAttributionIncomplete,
      attributionHistoryEarliestOffset: nextHistoryEarliestOffset,
    });
    closeSync(fd);
    return { agg: previewAgg, result };
  }
  const result = finalizeTokenUsage(previewAgg);
  if (result && cacheModelRecoveryIncomplete) setInternalUsageField(result, 'modelRecoveryIncomplete', true);
  const canReadIncrementally = aggregateHasCodexUsage(previewAgg);
  cacheUsageRead(key, fdStat, {
    offset: nextOffset,
    ...(codexContentFingerprint ? { codexContentFingerprint } : {}),
    state,
    seenMessageIds,
    previewAgg,
    result,
    parsedAtMs: now,
    canReadIncrementally,
    modelRecoveryIncomplete: cacheModelRecoveryIncomplete,
    confirmedAttributionIncomplete: nextConfirmedAttributionIncomplete,
    derivedAttributionIncomplete: nextDerivedAttributionIncomplete,
    attributionHistoryEarliestOffset: nextHistoryEarliestOffset,
  });
  closeSync(fd);
  return { agg: previewAgg, result };
}

function sameFileGrew(before: Stats, after: Stats | null): boolean {
  return !!after && after.isFile() && before.dev === after.dev && before.ino === after.ino && after.size > before.size;
}

function readSessionTokenAggregateCached(
  path: string, kind: CachedUsageKind, opts?: { fresh?: boolean; verifyContent?: boolean }, retryAfter?: Stats,
): UsageReadResult | null {
  const key = `${kind}:${path}`;
  let st: Stats | null = null;
  try {
    st = statSync(path);
  } catch {
    st = null;
  }
  if (retryAfter && !sameFileGrew(retryAfter, st)) return null;

  if (!st) {
    usageFileCache.delete(key);
    if (kind === 'codex') {
      return { agg: newTokenUsageAggregate(), result: null };
    }
    // Unstat-able (file gone, or mocked fs in unit tests): parse directly, uncached.
    if (kind === 'aiden') {
      const result = readTokenUsageFromAidenCheckpoint(path);
      return result ? { agg: newTokenUsageAggregate(), result } : null;
    }
    const agg = readTokenUsageAggregate(path, kind);
    return agg ? { agg, result: finalizeTokenUsage(agg) } : null;
  }

  const now = Date.now();
  const cached = usageFileCache.get(key);
  if (cached && cached.dev === st.dev && cached.ino === st.ino) {
    const unchanged = cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs && cached.size === st.size;
    // Boundary-identity callers must not accept a same-size rewrite hidden by
    // coarse timestamps. Ordinary fresh usage reads keep the stat short-circuit.
    const throttled = !opts?.fresh && now - cached.parsedAtMs < USAGE_REPARSE_MIN_INTERVAL_MS;
    if ((unchanged && !opts?.verifyContent) || throttled) {
      const recoveryPending = cached.modelRecoveryIncomplete === true;
      // A degraded model-recovery entry retries immediately for fresh callers
      // (turn-boundary ledger writes) and after the bounded reparse interval.
      // Ordinary non-fresh reads inside the throttle window keep serving the
      // retained tail instead of re-running the multi-MiB back-scan on every
      // dashboard refresh under a persistent read failure.
      if (!recoveryPending || throttled) {
        return { agg: cached.previewAgg, result: cached.result };
      }
    }
  }

  if (kind === 'codex') {
    return readCodexTokenAggregateCached(key, path, st, cached, now);
  }

  const cachedPrefixVerified = !opts?.verifyContent || !cached || cached.offset <= 0 || !canReuseUsageCache(cached, st)
    ? true
    : hashFilePrefix(path, cached.offset, cached) === cached.contentPrefixHash;
  const incremental = cached && cachedPrefixVerified && cached.offset > 0 && canReuseUsageCache(cached, st)
    && (!opts?.verifyContent || st.size > cached.offset
      || (cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs && cached.size === st.size))
    ? cached
    : undefined;
  const oversizedClaude = kind === 'claude' && st.size > MAX_USAGE_TRANSCRIPT_BYTES;
  const scanBytes = st.size - (oversizedClaude ? incremental?.offset ?? 0 : 0);
  if (scanBytes > MAX_USAGE_TRANSCRIPT_BYTES) {
    // Warn once per transcript, not per observed size: an actively-growing
    // oversized file would otherwise re-warn and leak a Set entry every reparse.
    if (!warnedOversizedUsageFiles.has(key)) {
      warnedOversizedUsageFiles.add(key);
      logger.warn(
        `Skipping token usage scan for oversized transcript ${path} ` +
        `(${scanBytes} bytes > ${MAX_USAGE_TRANSCRIPT_BYTES} bytes)`,
      );
    }
    if (cached && (!oversizedClaude || incremental)) {
      return { agg: cached.previewAgg, result: cached.result, compactionCountUnavailable: true };
    }
    if (oversizedClaude) usageFileCache.delete(key);
    return { agg: newTokenUsageAggregate(), result: null, compactionCountUnavailable: true };
  }

  if (kind === 'aiden') {
    // Checkpoints are rewritten whole — nothing incremental to exploit.
    const result = readTokenUsageFromAidenCheckpoint(path);
    const blank = newTokenUsageAggregate();
    cacheUsageRead(key, st, {
      offset: -1,
      state: blank,
      seenMessageIds: new Set(),
      previewAgg: blank,
      result,
      parsedAtMs: now,
      canReadIncrementally: false,
    });
    return { agg: blank, result };
  }

  let state: TokenUsageAggregate;
  let seenMessageIds: Set<string>;
  let baseOffset: number;
  if (incremental) {
    // Append-only growth: continue folding from the durable frontier.
    state = oversizedClaude ? cloneAggregate(incremental.state) : incremental.state;
    seenMessageIds = oversizedClaude ? new Set(incremental.seenMessageIds) : incremental.seenMessageIds;
    baseOffset = incremental.offset;
  } else {
    state = newTokenUsageAggregate();
    seenMessageIds = new Set();
    baseOffset = 0;
  }

  let scanError: unknown = null;
  const scanned = scanJsonlFromOffset(path, baseOffset, {
    endOffset: st.size,
    ...(oversizedClaude ? { expectedStat: st } : {}),
    onLine: (line, lineStart) => foldUsageJsonLine(kind, state, seenMessageIds, line, lineStart),
    onError: (error) => { scanError = error; },
  });
  if (!scanned) {
    if (scanError) logger.error(`Failed to read transcript slice ${path}: ${scanError instanceof Error ? scanError.message : String(scanError)}`);
    if (!oversizedClaude) usageFileCache.delete(key);
    if (oversizedClaude && !scanError && incremental) {
      if (!retryAfter) return readSessionTokenAggregateCached(path, kind, { fresh: true }, st);
      try {
        if (sameFileGrew(st, statSync(path))) {
          return { agg: incremental.previewAgg, result: incremental.result, compactionCountUnavailable: true };
        }
      } catch { return null; }
    }
    return null;
  }
  const completeBytes = scanned.newOffset - baseOffset;

  // The bytes after the last newline may still be a complete JSON record
  // (writer mid-flush). Fold them into a preview copy only — the durable
  // frontier stays at the newline, so the line is folded durably exactly
  // once when its terminator arrives.
  let previewAgg = state;
  const tailText = scanned.pendingTail.trim();
  if (tailText) {
    previewAgg = cloneAggregate(state);
    foldUsageText(kind, previewAgg, new Set(seenMessageIds), tailText);
  }

  const result = finalizeTokenUsage(previewAgg);
  const contentPrefixHash = opts?.verifyContent ? hashFilePrefix(path, baseOffset + completeBytes, st) : undefined;
  if (opts?.verifyContent && contentPrefixHash === null) {
    usageFileCache.delete(key);
    return null;
  }
  cacheUsageRead(key, st, {
    offset: baseOffset + completeBytes,
    ...(contentPrefixHash ? { contentPrefixHash } : {}),
    state,
    seenMessageIds,
    previewAgg,
    result,
    parsedAtMs: now,
    canReadIncrementally: true,
  });
  return { agg: previewAgg, result };
}

/** Read a transcript's token usage through the stat/incremental cache.
 *  This is the reusable entry point for dashboard rows and, later, the
 *  persistent usage ledger. */
export function readSessionTokenUsageFile(
  path: string,
  kind: CachedUsageKind,
  opts?: { fresh?: boolean; verifyContent?: boolean },
): SessionTokenUsage | null {
  return readSessionTokenAggregateCached(path, kind, opts)?.result ?? null;
}

function readTokenUsageFromAidenCheckpoint(path: string): SessionTokenUsage | null {
  let rawInputTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreateTokens = 0;
  let model = '';
  let turns = 0;

  try {
    const checkpoint = JSON.parse(readFileSync(path, 'utf-8'));
    const messages = checkpoint?.checkpoint?.channel_values?.messages;
    if (!Array.isArray(messages)) return null;
    for (const msg of messages) {
      // LangGraph checkpoints only attribute usage to AI messages; human/tool
      // entries occasionally echo usage metadata and must not be counted.
      if (msg?.type === 'human' || msg?.type === 'tool') continue;
      const u = msg?.usage_metadata ?? msg?.usage;
      if (!u || typeof u !== 'object') continue;
      const rawInput = pickNum(u, ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens']);
      const output = pickNum(u, ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens']);
      const reportedCacheRead =
        pickNum(u?.input_token_details, ['cache_read', 'cached_tokens', 'cacheRead']) +
        pickNum(u?.input_tokens_details, ['cache_read', 'cached_tokens', 'cacheRead']);
      const reportedCacheCreate =
        pickNum(u?.input_token_details, ['cache_creation', 'cache_write', 'cacheCreate']) +
        pickNum(u?.input_tokens_details, ['cache_creation', 'cache_write', 'cacheCreate']);
      const partitioned = partitionInclusiveInputTokens(rawInput, reportedCacheRead, reportedCacheCreate);
      rawInputTokens += partitioned.rawInputTokens;
      inputTokens += partitioned.inputTokens;
      outputTokens += output;
      cacheReadTokens += partitioned.cacheReadTokens;
      cacheCreateTokens += partitioned.cacheCreateTokens;
      if (!model && typeof msg?.response_metadata?.model_name === 'string') model = msg.response_metadata.model_name;
      turns++;
    }
  } catch (err: any) {
    logger.error(`Failed to read Aiden checkpoint token usage: ${err.message}`);
    return null;
  }

  if (turns === 0) return null;
  return {
    in: rawInputTokens,
    out: outputTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreateTokens,
    model,
    turns,
  };
}

/** The same inheritance policy, global/bot overlay and removals as the CLI
 *  child. Unknown/unregistered bot falls back to ambient: a read must not throw. */
function resolveUsageEnv(larkAppId?: string): NodeJS.ProcessEnv {
  if (!larkAppId) return process.env;
  try {
    const bot = getBot(larkAppId);
    return botOneShotEnv(process.env, bot.config);
  } catch {
    return process.env;
  }
}

function readSessionUsage(q: SessionTokenUsageQuery): UsageReadResult | null {
  if (q.cliId === 'dsh') {
    // Only the headless `dsh` runner persists its native `session-*` id via the
    // thread marker. The `dsh-tui` PTY variant does not record its native id
    // yet, so it has no exact session key and is intentionally not claimed here.
    const usage = readDshUsage(q.cliSessionId, q.cwd, resolveUsageEnv(q.larkAppId));
    if (!usage) return null;
    const agg = newTokenUsageAggregate();
    agg.inputTokens = usage.inputTokens;
    agg.outputTokens = usage.outputTokens;
    agg.cacheReadTokens = usage.cacheReadTokens;
    agg.cacheCreateTokens = usage.cacheCreateTokens;
    agg.turns = usage.turns;
    // Same "this turn" convention as Claude/Kimi: new prompt-side tokens
    // (input + cache creation), excluding cache reads that only re-read context.
    agg.turnInputTokens = usage.latest.inputTokens + usage.latest.cacheCreateTokens;
    agg.turnOutputTokens = usage.latest.outputTokens;
    // The transcript does not reliably attribute all steps to execution models.
    agg.modelAttributionIncomplete = true;
    agg.latestContextUsage = usage.context ?? null;
    return { agg, result: finalizeTokenUsage(agg) };
  }
  if (q.cliId === 'zcode') {
    // ZCode keeps no transcript botmux can parse; its own `model_usage` ledger
    // is the source of truth. The native id is persisted on the session after
    // the first turn, and read back from the hook marker until then. The marker
    // lives under the session data root, which is NOT always ~/.botmux/data:
    // pass the same dir the worker writes it to or a custom SESSION_DATA_DIR
    // silently loses usage and context.
    const native = q.cliSessionId
      || readZcodeSessionMarker(q.sessionId, { dataDir: config.session.dataDir })?.cliSessionId;
    if (!native) return null;
    // The worker resolves ZCODE_SESSION_DB_PATH / ZCODE_SESSION_DB from the
    // bot's own env (worker.ts `zcodeResumeDbPath`); neither key is reserved,
    // so a bot may legitimately point its ledger elsewhere. Reading the ledger
    // through the ambient env alone would then find the session at spawn but
    // show no tokens or model on the card, silently. Resolve both the path and
    // the context-window config from the same per-bot env the worker uses.
    const zcodeEnv = resolveUsageEnv(q.larkAppId);
    const usage = readZcodeUsage(native, zcodeSessionDbPath(zcodeEnv), zcodeEnv);
    if (!usage) return null;
    const agg = newTokenUsageAggregate();
    agg.inputTokens = usage.inputTokens;
    agg.outputTokens = usage.outputTokens;
    agg.cacheReadTokens = usage.cacheReadTokens;
    agg.cacheCreateTokens = usage.cacheCreateTokens;
    agg.turns = usage.turns;
    agg.turnInputTokens = usage.turnInputTokens;
    agg.turnOutputTokens = usage.turnOutputTokens;
    if (usage.modelId) agg.model = usage.modelId;
    if (usage.reasoningLevel) agg.reasoningEffort = usage.reasoningLevel;
    // A request that failed is already excluded; the newest successful prompt
    // size is the live context gauge. When the provider reported no token
    // counts at all, omit context entirely — a `0/1M (0%)` reading would claim
    // a measurement the CLI never made (the card then shows model/level only).
    if (usage.hasTokenEvidence) {
      const percentUsed = usage.contextWindow && usage.contextWindow > 0
        ? Math.round(Math.max(0, Math.min(1, usage.contextUsed / usage.contextWindow)) * 100)
        : undefined;
      agg.latestContextUsage = {
        usedTokens: usage.contextUsed,
        ...(usage.contextWindow ? { windowTokens: usage.contextWindow } : {}),
        ...(percentUsed !== undefined ? { percentUsed } : {}),
      };
    }
    // `result` stays null: ZCode has no pricing entry and botmux does not write
    // a cost ledger for it, so only context + this-turn deltas reach the card.
    return { agg, result: null };
  }
  if (q.cliId === 'aiden') {
    const sid = q.cliSessionId || q.sessionId;
    const checkpointPath = cachedTranscriptPathLookup(
      `aiden:${q.sessionId}:${sid}:${q.cwd ?? ''}`,
      AIDEN_PATH_HIT_TTL_MS,
      () =>
        findAidenLatestCheckpointBySessionId(sid, undefined, q.cwd) ??
        findAidenLatestCheckpointByBotmuxSessionId(q.sessionId, undefined, q.cwd) ??
        null,
      { retryMiss: q.fresh, refreshHit: q.fresh },
    );
    if (!checkpointPath || !existsSync(checkpointPath)) return null;
    return readSessionTokenAggregateCached(checkpointPath, 'aiden', { fresh: q.fresh });
  }
  if (q.cliId === 'antigravity') {
    if (!q.cliSessionId) return null;
    const mappings = persistedScratchMappings(config.session.dataDir, q.sessionId);
    const view = (path: string) => scratchViewPath(mappings, path);
    return readAntigravityTokenUsage(q.cliSessionId, {
      conversationsDir: view(join(antigravitySessionStateDir(q.sessionId, undefined, view), 'conversations')),
    }) as UsageReadResult | null;
  }
  const resolved = resolveSessionTranscriptPath(q);
  if (!resolved || !existsSync(resolved.path)) return null;
  const cached = readSessionTokenAggregateCached(resolved.path, usageKindForCli(q.cliId), { fresh: q.fresh, verifyContent: q.verifyContent });
  const read = cached ? { ...cached, transcriptPath: resolved.path } : cached;
  if (q.cliId === 'pi' && read) {
    const profile = piCodingAgentDir(sessionCliEnv(q.sessionId, q.larkAppId), q.cwd);
    const modelsPath = profile
      ? sessionTranscriptViewPath(q.sessionId, join(profile, 'models.json'))
      : undefined;
    return withPiContextWindow(read, modelsPath);
  }
  if (q.cliId === 'kimi' && read) {
    return withKimiContextWindow(read, sessionCliEnv(q.sessionId, q.larkAppId), q.cwd, q.sessionId);
  }
  if (q.cliId !== 'grok' || !read) return read;
  // signals.json is a small rewritten snapshot beside updates.jsonl. Read it
  // on every card refresh: the append-only JSONL cache may legitimately be
  // throttled, while the live context gauge and model can change independently.
  const agg = cloneAggregate(read.agg);
  let result = read.result ? { ...read.result } : null;
  const grokSessionDir = dirname(resolved.path);
  try {
    const signals = JSON.parse(readFileSync(join(grokSessionDir, 'signals.json'), 'utf8'));
    const usedTokens = num(signals?.contextTokensUsed);
    const windowTokens = num(signals?.contextWindowTokens);
    const reportedPercent = num(signals?.contextWindowUsage);
    if (usedTokens > 0 || windowTokens > 0) {
      const percentUsed = reportedPercent > 0
        ? Math.max(0, Math.min(100, Math.round(reportedPercent)))
        : windowTokens > 0
          ? Math.round(Math.max(0, Math.min(1, usedTokens / windowTokens)) * 100)
          : undefined;
      agg.latestContextUsage = {
        usedTokens,
        ...(windowTokens > 0 ? { windowTokens } : {}),
        ...(percentUsed !== undefined ? { percentUsed } : {}),
      };
    }
    const model = typeof signals?.primaryModelId === 'string' ? signals.primaryModelId.trim() : '';
    if (model) {
      agg.model = model;
      if (result) result = { ...result, model };
    }
  } catch {
    // A brand-new Grok session may not have written signals.json yet.
  }
  try {
    const summary = JSON.parse(readFileSync(join(grokSessionDir, 'summary.json'), 'utf8'));
    const reasoningEffort = typeof summary?.reasoning_effort === 'string'
      ? summary.reasoning_effort.trim()
      : '';
    if (reasoningEffort) agg.reasoningEffort = reasoningEffort;
    // signals.json is rewritten at turn end. A first-turn working card only
    // has summary.current_model_id until then — use it when fold/signals
    // did not already supply a model.
    const summaryModel = typeof summary?.current_model_id === 'string'
      ? summary.current_model_id.trim()
      : '';
    if (summaryModel && !agg.model) {
      agg.model = summaryModel;
      if (result) result = { ...result, model: summaryModel };
    }
  } catch {
    // summary.json is also created lazily; reasoning effort is optional.
  }
  return { agg, result, transcriptPath: resolved.path };
}

/** Kimi's context window is per model in its config.toml; read it on every
 *  refresh (small file) so the model captured WITH the measurement is reflected. */
function withKimiContextWindow(
  read: UsageReadResult,
  env: NodeJS.ProcessEnv,
  workingDir: string | undefined,
  sessionId: string,
): UsageReadResult {
  const used = read.agg.latestContextUsage?.usedTokens;
  if (!used || used <= 0) return read;
  const kimiHome = sessionTranscriptViewPath(sessionId, resolveKimiHome(env, workingDir));
  const windowTokens = readKimiModelContextWindow(
    read.agg.latestContextModelId || undefined,
    { ...env, KIMI_CODE_HOME: kimiHome },
    workingDir,
  );
  if (!windowTokens) return read;
  const agg = cloneAggregate(read.agg);
  agg.latestContextUsage = {
    usedTokens: used,
    windowTokens,
    percentUsed: Math.round(Math.max(0, Math.min(1, used / windowTokens)) * 100),
  };
  return { ...read, agg };
}

// Cache the last verified checkpoint so ordinary turns only read the new tail.
const usageRecoveryCursor = new Map<string, {
  dev: number; ino: number; offset: number; line: string; model: string;
}>();

/** Recover the model active at a proven checkpoint without inheriting a later
 *  switch. A read failure is distinct from a genuinely model-less history. */
function readCodexModelBefore(path: string, offset: number): string | null {
  if (offset <= 0) return '';
  let found = '';
  try {
    if (statSync(path).size < offset) return null;
    scanJsonlBackward(path, {
      endOffset: offset,
      floor: Math.max(0, offset - CODEX_USAGE_MAX_BACKSCAN_BYTES),
      dropPartialAtFloor: true,
      onLine: bytes => {
        let entry: any;
        try { entry = JSON.parse(bytes.toString('utf8')); } catch { return false; }
        const aggregate = newTokenUsageAggregate();
        foldCodexLine(aggregate, entry, () => null);
        if (!aggregate.model) return false;
        found = aggregate.model;
        return true;
      },
    });
    return found;
  } catch {
    return null;
  }
}

function findCodexCheckpointOffset(path: string, checkpoint: string): number | null {
  let found: number | null = null;
  try {
    const size = statSync(path).size;
    scanJsonlBackward(path, {
      endOffset: size,
      floor: Math.max(0, size - CODEX_USAGE_MAX_BACKSCAN_BYTES),
      dropPartialAtFloor: true,
      onLine: (bytes, lineStart) => {
        if (checkpointHash(bytes.toString('utf8')) !== checkpoint) return false;
        found = lineStart;
        return true;
      },
    });
    return found;
  } catch {
    return null;
  }
}

/** Check the entire token line, including metadata larger than the normal
 *  source-record cache limit. Never materialize the intervening history. */
function codexTokenCheckpointAt(path: string, st: Stats, offset: number): string | null {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  const unchanged = (s: Stats) => s.isFile() && s.dev === st.dev && s.ino === st.ino && s.size === st.size
    && s.mtimeMs === st.mtimeMs && s.ctimeMs === st.ctimeMs;
  try {
    if (!unchanged(fstatSync(fd))) return null;
    const hash = createHash('sha256');
    const buf = Buffer.alloc(CODEX_USAGE_SOURCE_RECORD_MAX_BYTES);
    const end = Math.min(st.size, offset + MAX_USAGE_TRANSCRIPT_BYTES);
    while (offset < end) {
      const read = readSync(fd, buf, 0, Math.min(buf.length, end - offset), offset);
      if (!read) return null;
      const nl = buf.subarray(0, read).indexOf(0x0a);
      hash.update(buf.subarray(0, nl < 0 ? read : nl));
      if (nl >= 0) return unchanged(fstatSync(fd)) && unchanged(statSync(path)) ? hash.digest('hex') : null;
      offset += read;
    }
    return null;
  } finally { closeSync(fd); }
}

function isCodexNoticePrefix(tail: string): boolean {
  const source = tail.slice(0, 512);
  let index = 0;
  let topType = '';
  let payloadType = '';

  function skipWhitespace(): void {
    while (index < source.length && /\s/.test(source[index])) index += 1;
  }

  function readString(): string | null {
    if (source[index] !== '"') return null;
    index += 1;
    let value = '';
    while (index < source.length) {
      const ch = source[index++];
      if (ch === '"') return value;
      if (ch !== '\\') {
        value += ch;
        continue;
      }
      if (index >= source.length) return null;
      const escaped = source[index++];
      if (escaped === 'u') {
        const hex = source.slice(index, index + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
        value += String.fromCharCode(parseInt(hex, 16));
        index += 4;
        continue;
      }
      const escapes: Record<string, string> = {
        '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t',
      };
      if (!(escaped in escapes)) return null;
      value += escapes[escaped];
    }
    return null;
  }

  function skipValue(): boolean {
    skipWhitespace();
    const ch = source[index];
    if (ch === '"') return readString() !== null;
    if (ch === '{') return readObject('nested');
    if (ch === '[') return readArray();
    const literal = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(source.slice(index));
    if (!literal) return false;
    index += literal[0].length;
    return true;
  }

  function readArray(): boolean {
    skipWhitespace();
    if (source[index++] !== '[') return false;
    skipWhitespace();
    if (source[index] === ']') { index += 1; return true; }
    while (index < source.length) {
      if (!skipValue()) return false;
      skipWhitespace();
      const ch = source[index++];
      if (ch === ']') return true;
      if (ch !== ',') return false;
      skipWhitespace();
    }
    return false;
  }

  function readObject(path: 'top' | 'payload' | 'nested'): boolean {
    skipWhitespace();
    if (source[index++] !== '{') return false;
    skipWhitespace();
    if (source[index] === '}') { index += 1; return true; }
    while (index < source.length) {
      const key = readString();
      if (key === null) return false;
      skipWhitespace();
      if (source[index++] !== ':') return false;
      skipWhitespace();
      if (path === 'top' && key === 'payload' && source[index] === '{') {
        if (!readObject('payload')) return false;
        if (topType === 'event_msg' && payloadType === 'notice') return true;
      } else if (path !== 'nested' && key === 'type') {
        const value = readString();
        if (value === null) return false;
        if (path === 'top') {
          topType = value;
          if (value === 'notice') return true;
          if (value !== 'event_msg') return false;
          if (payloadType === 'notice') return true;
        } else {
          payloadType = value;
          if (topType === 'event_msg' && value === 'notice') return true;
        }
      } else if (!skipValue()) return false;
      skipWhitespace();
      const ch = source[index++];
      if (ch === '}') return true;
      if (ch !== ',') return false;
      skipWhitespace();
    }
    return false;
  }

  skipWhitespace();
  return readObject('top') && (topType === 'notice' || (topType === 'event_msg' && payloadType === 'notice'));
}

type UsageRecoveryPoints = Array<{ at: Date; usage: SessionTokenUsage; reset?: true }> & {
  /** Furthest validated complete-line boundary in a capped, entirely
   *  pre-ownership scan. Non-enumerable so the API remains a point array. */
  preOwnershipFrontier?: {
    dev: number; ino: number; offset: number; lineOffset: number;
    checkpoint: string; model: string;
    at: Date | null; previousAt: number | null; usage: SessionTokenUsage;
    replaying?: true;
    notice?: SessionTokenUsage['recoveryNotice'];
  };
};

/** Recover only a complete, monotone interval anchored by an exact native checkpoint. */
export function getSessionUsageRecovery(
  q: SessionTokenUsageQuery, previous: SessionTokenUsage, current: SessionTokenUsage,
  ownedSince?: number,
): UsageRecoveryPoints | null {
  if (q.cliId !== 'codex' && q.cliId !== 'traex') return null;
  const fromOwnedThread = q.cliId === 'codex' && ownedSince !== undefined;
  const fromOwnedThreadStart = fromOwnedThread && !previous.nativeCheckpoint;
  const fields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens'] as const;
  const equal = (a: SessionTokenUsage, b: SessionTokenUsage) => fields.every(k => a[k] === b[k]);
  let rebuildPrefix = false;
  const recover = (paths: string[], resume?: {
    dev?: number; ino?: number; offset: number; line?: string; model: string;
    scanOffset?: number; scanLineOffset?: number; scanCheckpoint?: string;
    scanDev?: number; scanIno?: number;
    recoveryTokenAt?: number | null; recoveryPreviousAt?: number | null;
  }) => {
    const aggregate = newTokenUsageAggregate();
    const recovered: UsageRecoveryPoints = [];
    let last: SessionTokenUsage = rebuildPrefix ? {
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
      in: 0, out: 0, turns: 0, model: '',
    } : previous;
    // A newly owned thread has no physical zero token_count checkpoint.
    // Its first delta must be read from the beginning, never from a stale cursor.
    let anchored = fromOwnedThreadStart || rebuildPrefix;
    let previousAt: number | null = resume?.recoveryPreviousAt ?? null;
    let checkpoint: typeof cursor;
    let checkpointAt: number | null = resume?.recoveryTokenAt ?? null;
    let invalid = false;
    let remainingScanBytes = MAX_USAGE_TRANSCRIPT_BYTES;
    const seenCheckpoints = new Set<string>();
    let extraWindowAvailable = true;
    let scanResume = resume?.scanOffset !== undefined ? resume : undefined;
    // Several segments may end in byte-identical notices. Prefer the saved
    // file when it still exists; only fall back to a replacement if it is gone.
    const segmentFor = (dev?: number, ino?: number) => ino === undefined ? -1 : paths.findIndex(path => {
      const st = statSync(path);
      return st.dev === dev && st.ino === ino;
    });
    const savedSegment = segmentFor(scanResume?.scanDev, scanResume?.scanIno);
    let replaying = !!scanResume && previous.recoveryReplaying === true;
    if (scanResume && fromOwnedThread && previous.nativeCheckpoint) seenCheckpoints.add(previous.nativeCheckpoint);
    const canCommit = () => anchored && !replaying && recovered.length > 0 && fields.every(k => last[k] <= current[k])
      && (ownedSince === undefined || recovered[recovered.length - 1].at.getTime() >= ownedSince);
    for (const [segment, path] of paths.entries()) {
      if (scanResume && savedSegment >= 0 && segment !== savedSegment) continue;
      const st = statSync(path);
      let durableFromOffset: number | undefined;
      let durableModel: string | undefined;
      let insideNotice = false;
      let scannedFrontier: {
        offset: number; lineOffset: number; checkpoint: string; model: string;
      } | undefined;
      if (scanResume) {
        const candidate = scanResume;
        if (candidate.scanLineOffset === undefined || candidate.scanCheckpoint === undefined
          || candidate.scanOffset === undefined || candidate.scanLineOffset < 0 || candidate.scanOffset <= candidate.scanLineOffset
          || candidate.scanOffset > st.size) continue;
        let verified = false;
        let lineCount = 0;
        const verification = scanJsonlFromOffset(path, candidate.scanLineOffset, {
          endOffset: candidate.scanOffset, expectedStat: st,
          onLine(line, offset) {
            lineCount += 1;
            verified = lineCount === 1 && offset === candidate.scanLineOffset
              && checkpointHash(line) === candidate.scanCheckpoint;
          },
        });
        // A replacement inode is safe only when the persisted complete line is
        // byte-identical at the same coordinates. Otherwise try another segment.
        if (!verification || verification.newOffset !== candidate.scanOffset || !verified || lineCount !== 1) continue;
        // A long run of identical notices may hide an in-place edit of the
        // token count that supplied the baseline. Verify that line separately.
        if (fromOwnedThread && previous.nativeCheckpoint && previous.nativeOffset !== undefined
          && previous.nativeCheckpoint !== candidate.scanCheckpoint) {
          const sameSegment = previous.nativeDev === candidate.scanDev && previous.nativeIno === candidate.scanIno;
          const tokenSegment = sameSegment ? segment : segmentFor(previous.nativeDev, previous.nativeIno);
          if (tokenSegment < 0 || tokenSegment > segment) return null;
          const tokenPath = paths[tokenSegment];
          const tokenStat = sameSegment ? st : statSync(tokenPath);
          const token = codexTokenCheckpointAt(tokenPath, tokenStat, previous.nativeOffset);
          if (!token) return null;
          if (token !== previous.nativeCheckpoint) {
            // Only rebuild a prefix on the original file. A changed replacement
            // must not silently supersede an existing recovery anchor.
            rebuildPrefix = tokenStat.dev === previous.nativeDev && tokenStat.ino === previous.nativeIno;
            return null;
          }
        }
        durableFromOffset = candidate.scanOffset;
        durableModel = candidate.model;
        const notice = previous.recoveryNotice;
        scannedFrontier = {
          offset: candidate.scanOffset, lineOffset: candidate.scanLineOffset,
          checkpoint: candidate.scanCheckpoint, model: candidate.model,
        };
        if (notice && Number.isSafeInteger(notice.offset)
          && notice.offset > candidate.scanOffset && notice.offset < st.size
          && st.dev === candidate.scanDev && st.ino === candidate.scanIno
          && st.size === notice.size && st.mtimeMs === notice.mtimeMs && st.ctimeMs === notice.ctimeMs) {
          insideNotice = true;
          durableFromOffset = notice.offset;
        }
        scanResume = undefined;
        resume = undefined;
        // Once a billable checkpoint exists it must be rediscovered exactly.
        anchored = fromOwnedThread;
        if (durableFromOffset === st.size && segment + 1 < paths.length) continue;
      }
      if (resume?.dev !== undefined && (st.dev !== resume.dev || st.ino !== resume.ino)) return null;
      if (resume && !anchored && resume.line === undefined && resume.offset > st.size) continue;
      let fromOffset = durableFromOffset ?? (anchored ? 0 : resume?.offset ?? 0);
      // Model context belongs to this segment. A prior segment cannot supply it.
      aggregate.model = durableModel ?? (anchored ? '' : resume?.model ?? '');
      if (!anchored && resume && resume.line === undefined && !resume.model) {
        const historicalModel = current.nativeModelOffset !== undefined && current.nativeModelOffset <= resume.offset
          ? current.model
          : readCodexModelBefore(path, resume.offset);
        if (historicalModel === null) return null;
        aggregate.model = historicalModel;
      }
      let dropResidual = insideNotice;
      let residualDropped = false;
      while (true) {
        const scanEndOffset = Math.min(st.size, fromOffset + remainingScanBytes);
        if (scanEndOffset <= fromOffset) return canCommit() ? { recovered, checkpoint } : null;
        const capped = scanEndOffset < st.size;
        const scannedBytes = scanEndOffset - fromOffset;
        remainingScanBytes -= scannedBytes;
        let skipSegment = false;
        const priorSegmentEnd = anchored ? previousAt : null;
        const scan = scanJsonlFromOffset(path, fromOffset, {
          endOffset: scanEndOffset, expectedStat: fromOwnedThread ? st : undefined, onLine(line, offset) {
          if (dropResidual) {
            dropResidual = false;
            residualDropped = !insideNotice;
            insideNotice = false;
            return;
          }
          if (invalid) return;
          if (!line.trim()) {
            scannedFrontier = {
              offset: offset + Buffer.byteLength(line) + 1, lineOffset: offset,
              checkpoint: checkpointHash(line), model: aggregate.model,
            };
            return;
          }
          const lineCheckpoint = checkpointHash(line);
          if (resume && offset === resume.offset) {
            const matches = resume.line !== undefined
              ? line === resume.line
              : !!previous.nativeCheckpoint && lineCheckpoint === previous.nativeCheckpoint;
            if (!matches) {
              if (resume.line === undefined && !anchored) skipSegment = true;
              else invalid = true;
              return;
            }
          }
          let entry: any;
          try { entry = JSON.parse(line); } catch { invalid = anchored; return; }
          foldCodexLine(aggregate, entry, () => null);
          scannedFrontier = {
            offset: offset + Buffer.byteLength(line) + 1, lineOffset: offset,
            checkpoint: lineCheckpoint, model: aggregate.model,
          };
          const usage = extractCodexTokenCountUsage(entry);
          if (!usage) return;
          usage.nativeCheckpoint = lineCheckpoint;
          setInternalUsageField(usage, 'nativeOffset', offset);
          setInternalUsageField(usage, 'nativeDev', st.dev);
          setInternalUsageField(usage, 'nativeIno', st.ino);
          usage.model = firstNonEmptyString(entry.payload.context?.model, aggregate.model) ?? '';
          const ms = entryTimestampMs(entry);
          if (!anchored) {
            seenCheckpoints.add(usage.nativeCheckpoint);
            anchored = equal(usage, previous)
              && (!previous.nativeCheckpoint || usage.nativeCheckpoint === previous.nativeCheckpoint);
            if (anchored) previousAt = ms;
            return;
          }
          // Replayed counts can straddle a reset before the saved prefix.
          // A higher old total needs the exact post-reset checkpoint again.
          if (previous.recoveryAnchor && last === previous && ms !== null && previousAt !== null && ms < previousAt) {
            if (fields.some(k => usage[k] > last[k])) replaying = true;
            return;
          }
          if (replaying) {
            if (usage.nativeCheckpoint !== last.nativeCheckpoint) { invalid = true; return; }
            replaying = false;
          }
          if (seenCheckpoints.has(usage.nativeCheckpoint)) {
            // A continuation may replay history across counter resets. Native row
            // identity, not cumulative totals, distinguishes replay from new usage.
            // Keep the cursor with the newest physical copy of the current point.
            if (equal(usage, last) && usage.nativeCheckpoint === last.nativeCheckpoint) {
              checkpoint = { dev: st.dev, ino: st.ino, offset, line, model: aggregate.model };
              checkpointAt = ms;
            }
            return;
          }
          seenCheckpoints.add(usage.nativeCheckpoint);
          if (ms !== null && priorSegmentEnd !== null && ms <= priorSegmentEnd
            && fields.every(k => usage[k] <= last[k])) return;
          if (equal(usage, last)) {
            last = usage;
            checkpoint = { dev: st.dev, ino: st.ino, offset, line, model: aggregate.model };
            checkpointAt = ms;
            return;
          }
          if (ms === null || (previousAt !== null && ms < previousAt)) {
            invalid = true; return;
          }
          const reset = fields.some(k => usage[k] < last[k]);
          if (reset && !previous.nativeCheckpoint && !fromOwnedThreadStart) {
            // Legacy totals alone cannot disambiguate the same checkpoint across resets.
            invalid = true;
            return;
          }
          recovered.push({ at: new Date(ms), usage, ...(reset ? { reset: true as const } : {}) });
          checkpoint = { dev: st.dev, ino: st.ino, offset, line, model: aggregate.model };
          checkpointAt = ms;
          last = usage;
          previousAt = ms;
        } });
        // A trailing partial record is not durable. It cannot veto an interval
        // whose final current checkpoint is proved by complete records below.
        if (skipSegment) {
          remainingScanBytes += scannedBytes;
          break;
        }
        if (!scan || invalid) return null;
        const atBoundary = fromOwnedThread && !capped && remainingScanBytes === 0 && segment + 1 < paths.length;
        if (capped || atBoundary) {
          // Commit only a proven prefix; its checkpoint advances baseline and
          // cursor together. If no checkpoint fits, allow ONE additional
          // bounded window rather than stranding the baseline forever.
          // A prefix entirely before adoption cannot advance the ledger.
          if (canCommit()) return { recovered, checkpoint };
          const startsNotice = isCodexNoticePrefix(scan.pendingTail);
          if (extraWindowAvailable) {
            extraWindowAvailable = false;
            if (atBoundary) {
              remainingScanBytes = MAX_USAGE_TRANSCRIPT_BYTES;
              break;
            }
            // An earlier segment may have used nearly the entire budget.
            // Re-read a split first row from its start, even at byte zero.
            dropResidual = scan.newOffset === fromOffset && (!fromOwnedThread || startsNotice || insideNotice);
            if (dropResidual && startsNotice) insideNotice = true;
            const nextFromOffset = dropResidual ? scanEndOffset : scan.newOffset;
            remainingScanBytes = scanEndOffset + MAX_USAGE_TRANSCRIPT_BYTES - nextFromOffset;
            fromOffset = nextFromOffset;
            continue;
          }
          // A notice larger than both windows may have no newline at all
          // after the checkpoint. Never skip a partial token or model row.
          const notice = capped && (insideNotice || startsNotice)
            ? { offset: scanEndOffset, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs } : undefined;
          if (ownedSince !== undefined && anchored && scannedFrontier && !residualDropped
            && (insideNotice || scannedFrontier.offset === scan.newOffset)
            && (checkpointAt === null || checkpointAt < ownedSince)
            && (previousAt === null || previousAt < ownedSince)
            && (notice || recovered.length > 0 || previous.recoveryScanOffset === undefined
              || st.dev !== previous.recoveryScanDev || st.ino !== previous.recoveryScanIno
              || scannedFrontier.offset > previous.recoveryScanOffset)) {
            // A later pre-ownership reset can make last larger than current.
            // Only billable points require the snapshot ceiling in canCommit.
            // The ownedSince gate above still prevents an early first-window
            // return. After the second window persist a byte frontier even when
            // no token_count appeared, retaining token and time state separately.
            Object.defineProperty(recovered, 'preOwnershipFrontier', {
              value: {
                dev: st.dev, ino: st.ino,
                offset: scannedFrontier.offset, lineOffset: scannedFrontier.lineOffset,
                checkpoint: scannedFrontier.checkpoint, model: scannedFrontier.model,
                at: checkpointAt === null ? null : new Date(checkpointAt),
                previousAt, usage: last,
                ...(replaying ? { replaying: true as const } : {}),
                notice,
              },
            });
            return { recovered, checkpoint };
          }
          return null;
        }
        break;
      }
    }
    if (scanResume || replaying) return null;
    if (!anchored || !equal(last, current)
      || (current.nativeCheckpoint && last.nativeCheckpoint !== current.nativeCheckpoint)) return null;
    return { recovered, checkpoint };
  };
  const path = resolveSessionTranscriptPath(q)?.path;
  if (!path) return null;
  const cursor = usageRecoveryCursor.get(path);
  // An anchored baseline carries byte provenance even before this process has
  // a recovery cursor. Start there and verify the native checkpoint hash rather
  // than falling back to an unbounded full-file scan after a small append.
  let previousOffset = previous.nativeOffset;
  if (previousOffset === undefined && previous.nativeCheckpoint) {
    for (const candidate of resolveSessionTranscriptPaths(q)) {
      const discovered = findCodexCheckpointOffset(candidate, previous.nativeCheckpoint);
      if (discovered !== null) {
        previousOffset = discovered;
        break;
      }
    }
  }
  const baselineModel = previous.models
    ? (previous.models.length === 1 ? previous.models[0].model : '')
    : previous.model;
  const offsetResume = previousOffset !== undefined ? {
    dev: previous.nativeDev,
    ino: previous.nativeIno,
    offset: previousOffset,
    model: baselineModel || (
      current.nativeModelOffset !== undefined && current.nativeModelOffset <= previousOffset
        ? current.model
        : ''
    ),
  } : undefined;
  const scanHint = (fromOwnedThread ? previous.recoveryAnchor : previous.nativeCheckpoint)
    && previous.recoveryScanOffset !== undefined && previous.recoveryScanLineOffset !== undefined
    && previous.recoveryScanCheckpoint ? {
      offset: previous.nativeOffset ?? previous.recoveryScanLineOffset,
      model: baselineModel,
      scanOffset: previous.recoveryScanOffset,
      scanLineOffset: previous.recoveryScanLineOffset,
      scanCheckpoint: previous.recoveryScanCheckpoint,
      scanDev: previous.recoveryScanDev,
      scanIno: previous.recoveryScanIno,
      recoveryTokenAt: previous.recoveryTokenAt ?? null,
      recoveryPreviousAt: previous.recoveryPreviousAt ?? null,
    } : undefined;
  try {
    let result = fromOwnedThread && scanHint
      ? recover(resolveSessionTranscriptPaths(q), scanHint)
      : (!fromOwnedThread && cursor && recover([path], cursor))
        || (offsetResume && recover(resolveSessionTranscriptPaths(q), offsetResume))
        || (scanHint && recover(resolveSessionTranscriptPaths(q), scanHint))
        || recover(resolveSessionTranscriptPaths(q));
    if (rebuildPrefix) {
      result = recover(resolveSessionTranscriptPaths(q));
      // A changed original token row is superseded only by a pass that starts
      // from zero, never by the old baseline. The ledger still has to apply
      // ownedSince to every recovered point before it can bill any of them.
    }
    if (!result) return null;
    if (result.checkpoint) {
      if (usageRecoveryCursor.size >= USAGE_FILE_CACHE_MAX_ENTRIES && !usageRecoveryCursor.has(path)) {
        usageRecoveryCursor.delete(usageRecoveryCursor.keys().next().value!);
      }
      usageRecoveryCursor.set(path, result.checkpoint);
    }
    return result.recovered;
  } catch { return null; }
}

export function getSessionTokenUsage(q: SessionTokenUsageQuery, includeCheckpoint = false): SessionTokenUsage | null {
  if (q.cliId === 'atomcode') {
    const { snapshot, transcriptPath } = readAtomcodeSessionUsage(q);
    if (!snapshot.tokens) return null;
    return includeCheckpoint && transcriptPath
      ? {
          ...snapshot.tokens,
          nativeCheckpoint: createHash('sha256').update(`atomcode-index\0${transcriptPath}`).digest('hex'),
        }
      : snapshot.tokens;
  }
  if (q.cliId === 'qodercli') {
    const { snapshot, transcriptPath } = readQoderSessionUsage(q);
    if (!snapshot.tokens) return null;
    return includeCheckpoint && transcriptPath
      ? {
          ...snapshot.tokens,
          nativeCheckpoint: createHash('sha256').update(`qoder-jsonl\0${transcriptPath}`).digest('hex'),
        }
      : snapshot.tokens;
  }
  if (q.cliId === 'onlyloops') return readOnlyLoopsCardUsage(q.cliSessionId, resolveUsageEnv(q.larkAppId), true).tokens;
  if (q.cliId === 'minimax' || q.cliId === 'cursor') return getSessionUsageSnapshot(q).tokens;
  const read = readSessionUsage(q);
  if (!read?.result) return null;
  const checkpoint = includeCheckpoint ? read.agg.latestCodexUsageSource?.checkpoint : undefined;
  const result = checkpoint ? { ...read.result, nativeCheckpoint: checkpoint } : read.result;
  if (includeCheckpoint) {
    const nativeOffset = read.agg.latestCodexUsageSource?.offset;
    if (nativeOffset !== undefined) setInternalUsageField(result, 'nativeOffset', nativeOffset);
    const nativeModelOffset = read.agg.modelSource?.offset;
    if (nativeModelOffset !== undefined) setInternalUsageField(result, 'nativeModelOffset', nativeModelOffset);
    if (read.result.modelRecoveryIncomplete) setInternalUsageField(result, 'modelRecoveryIncomplete', true);
  }
  return result;
}

/** Provenance of the latest context measurement for `botmux observe`: only CLIs
 *  whose "latest prompt size" is a native, absolute measurement (Claude Code
 *  transcript usage, Codex/TraeX `last_token_usage`, Kimi `token_counting.*`,
 *  Pi assistant `usage`). AtomCode, Qoder CLI, and MiniMax emit their own
 *  observations from their native readers in `getSessionUsageWithContext`.
 *  Everything else stays unreported rather than guessed. */
function observeContext(q: SessionTokenUsageQuery, read: UsageReadResult): SessionContextObservation | undefined {
  const agg = read.agg;
  if (!agg.latestContextUsage || !Number.isFinite(agg.latestContextUsage.usedTokens) || agg.latestContextUsage.usedTokens <= 0) {
    return undefined;
  }
  if (
    q.cliId !== 'claude-code'
    && q.cliId !== 'codex'
    && q.cliId !== 'kimi'
    && q.cliId !== 'pi'
    && q.cliId !== 'traex'
  ) {
    return undefined;
  }
  let measuredAtMs = agg.latestContextAtMs;
  if (measuredAtMs === null && read.transcriptPath) {
    // The entry carried no timestamp: the file's last write is the tightest
    // bound we can prove, and it can only be later than the measurement.
    try { measuredAtMs = statSync(read.transcriptPath).mtimeMs; } catch { /* unknown */ }
  }
  if (measuredAtMs === null || !Number.isFinite(measuredAtMs) || measuredAtMs <= 0) return undefined;
  const roundedMeasuredAtMs = Math.round(measuredAtMs);
  if (q.cliId === 'claude-code') {
    return { measuredAtMs: roundedMeasuredAtMs, compactions: read.compactionCountUnavailable ? null : agg.compactions, source: 'claude-transcript' };
  }
  if (q.cliId === 'codex') {
    const compactions = read.transcriptPath
      ? readCodexCompactionCount(read.transcriptPath, { maxColdScanBytes: MAX_USAGE_TRANSCRIPT_BYTES })
      : null;
    return { measuredAtMs: roundedMeasuredAtMs, compactions, source: 'codex-rollout' };
  }
  if (q.cliId === 'kimi') {
    return { measuredAtMs: roundedMeasuredAtMs, compactions: null, source: 'kimi-wire' };
  }
  if (q.cliId === 'pi') {
    return { measuredAtMs: roundedMeasuredAtMs, compactions: null, source: 'pi-jsonl' };
  }
  return { measuredAtMs: roundedMeasuredAtMs, compactions: null, source: 'traex-jsonl' };
}

/** Upper-bound mtime of a SQLite database and its WAL sidecar. In WAL mode the
 *  freshest committed rows can live only in `<db>-wal` while the main file's
 *  mtime stays at the last checkpoint; reporting the main file alone can be
 *  older than the measurement it is supposed to bound. Take the newest mtime
 *  among the data-bearing files. Returns null when neither is stat-able. */
function sqliteDataMtimeUpperBoundMs(dbPath: string): number | null {
  let newest: number | null = null;
  for (const candidate of [dbPath, `${dbPath}-wal`]) {
    try {
      const mtime = statSync(candidate).mtimeMs;
      if (Number.isFinite(mtime) && mtime > 0) newest = newest === null ? mtime : Math.max(newest, mtime);
    } catch { /* sidecar absent or unreadable: the main file still bounds it */ }
  }
  return newest;
}

function estimateSnapshotCosts(
  usage: TokenUsagePricingInput | null | undefined,
  pricing?: ResolvedModelPricing,
): { costUsd?: number; costCny?: number } {
  if (!usage || !pricing) return {};
  const costUsd = estimateCostUsd(usage, pricing);
  if (costUsd === null || !Number.isFinite(costUsd)) return {};
  const costCny = costUsd * pricing.usdCny;
  return {
    costUsd,
    ...(Number.isFinite(costCny) ? { costCny } : {}),
  };
}

function readMinimaxSessionUsage(q: SessionTokenUsageQuery): {
  snapshot: SessionUsageSnapshot;
  measuredAtMs?: number;
} {
  const resolved = resolveSessionTranscriptPath(q);
  const result = resolved
    ? readMinimaxUsageWithObservation(resolved.path, q.cliSessionId || q.sessionId, q.fresh)
    : null;
  const snapshot = result?.snapshot ?? null;
  const costs = estimateSnapshotCosts(snapshot?.tokens, q.pricing);
  let measuredAtMs = result?.latestContextAtMs ?? null;
  if (measuredAtMs === null && resolved && snapshot?.context && snapshot.context.usedTokens > 0) {
    measuredAtMs = sqliteDataMtimeUpperBoundMs(resolved.path);
  }
  return {
    snapshot: {
      ...(snapshot ?? { context: null, tokens: null, turnTokens: null }),
      ...costs,
    },
    ...(measuredAtMs !== null && Number.isFinite(measuredAtMs) && measuredAtMs > 0
      ? { measuredAtMs }
      : {}),
  };
}

function readAtomcodeSessionUsage(q: SessionTokenUsageQuery): {
  snapshot: SessionUsageSnapshot;
  transcriptPath?: string;
  measuredAtMs?: number;
} {
  const resolved = resolveSessionTranscriptPath(q);
  const result = resolved && q.cliSessionId
    ? readAtomcodeUsageWithMtime(resolved.path, q.cliSessionId, q.fresh, resolved.writableTreeRoot)
    : null;
  const snapshot = result?.snapshot ?? null;
  const costs = estimateSnapshotCosts(snapshot?.tokens, q.pricing);
  return {
    snapshot: {
      ...(snapshot ?? { context: null, tokens: null, turnTokens: null }),
      ...costs,
    },
    ...(resolved ? { transcriptPath: resolved.path } : {}),
    ...(result?.mtimeMs !== null && result?.mtimeMs !== undefined && Number.isFinite(result.mtimeMs) && result.mtimeMs > 0
      ? { measuredAtMs: result.mtimeMs }
      : {}),
  };
}

function readQoderSessionUsage(q: SessionTokenUsageQuery): {
  snapshot: SessionUsageSnapshot;
  transcriptPath?: string;
  measuredAtMs?: number;
} {
  const resolved = resolveSessionTranscriptPath(q);
  const result = resolved
    ? readQoderUsageWithMtime(resolved.path, {
      fresh: q.fresh,
      writableTreeRoot: resolved.writableTreeRoot,
    })
    : null;
  const snapshot = result?.snapshot ?? null;
  const costs = estimateSnapshotCosts(snapshot?.tokens, q.pricing);
  const transcriptPath = result && resolved?.path.trim() ? resolve(resolved.path) : undefined;
  return {
    snapshot: {
      ...(snapshot ?? { context: null, tokens: null, turnTokens: null }),
      ...costs,
    },
    ...(transcriptPath ? { transcriptPath } : {}),
    ...(result?.measuredAtMs !== undefined ? { measuredAtMs: result.measuredAtMs } : {}),
  };
}

export function getSessionUsageSnapshot(q: SessionTokenUsageQuery): SessionUsageSnapshot {
  if (q.cliId === 'onlyloops') return readOnlyLoopsCardUsage(q.cliSessionId, resolveUsageEnv(q.larkAppId));
  if (q.cliId === 'cursor') {
    return readCursorUsage(cursorConfigDirForBot(q.larkAppId), config.session.dataDir,
      q.sessionId, q.cliSessionId || q.sessionId, q.fresh, q.pricing);
  }
  if (q.cliId === 'minimax') return readMinimaxSessionUsage(q).snapshot;
  if (q.cliId === 'atomcode') return readAtomcodeSessionUsage(q).snapshot;
  if (q.cliId === 'qodercli') return readQoderSessionUsage(q).snapshot;
  return usageSnapshotFromRead(q, readSessionUsage(q));
}

export interface SessionCompactionObservation {
  count: number;
  boundaries: Array<string | undefined>;
}

/** A boundary can precede the first usage sample after a compact. Do not
 * require a token count, or infer compaction from a shrinking token gauge. */
export function getSessionCompactionObservation(q: SessionTokenUsageQuery): SessionCompactionObservation | null {
  if (q.cliId === 'codex') {
    const transcript = resolveSessionTranscriptPath(q);
    return transcript
      ? readCodexCompactionObservation(transcript.path, { maxColdScanBytes: MAX_USAGE_TRANSCRIPT_BYTES, fresh: true })
      : null;
  }
  if (q.cliId === 'claude-code' || q.cliId === 'seed' || q.cliId === 'relay' || q.cliId === 'genius') {
    const read = readSessionUsage({ ...q, verifyContent: true });
    return read?.compactionCountUnavailable
      ? null
      : read
        ? { count: read.agg.compactions, boundaries: [...read.agg.compactionBoundaries] }
        : null;
  }
  return null;
}

export function getSessionCompactionCount(q: SessionTokenUsageQuery): number | null {
  return getSessionCompactionObservation(q)?.count ?? null;
}

/** One native read feeding BOTH the cumulative token totals and the context
 *  gauge plus its provenance (`botmux observe` rows). Asking for the extra
 *  provenance never costs a second native read. CLIs without a supported
 *  absolute context measurement get no observation. */
export function getSessionUsageWithContext(q: SessionTokenUsageQuery): {
  snapshot: SessionUsageSnapshot;
  contextObservation?: SessionContextObservation;
} {
  if (q.cliId === 'atomcode') {
    const { snapshot, measuredAtMs } = readAtomcodeSessionUsage(q);
    let contextObservation: SessionContextObservation | undefined;
    if (measuredAtMs !== undefined && snapshot.context && snapshot.context.usedTokens > 0) {
      contextObservation = {
        measuredAtMs: Math.round(measuredAtMs), compactions: null, source: 'atomcode-index',
      };
    }
    return { snapshot, ...(contextObservation ? { contextObservation } : {}) };
  }
  if (q.cliId === 'qodercli') {
    const { snapshot, measuredAtMs } = readQoderSessionUsage(q);
    let contextObservation: SessionContextObservation | undefined;
    if (
      measuredAtMs !== undefined
      && snapshot.context
      && (snapshot.context.usedTokens > 0 || snapshot.context.percentUsed !== undefined)
    ) {
      contextObservation = {
        measuredAtMs: Math.round(measuredAtMs), compactions: null, source: 'qoder-jsonl',
      };
    }
    return { snapshot, ...(contextObservation ? { contextObservation } : {}) };
  }
  if (q.cliId === 'minimax') {
    const { snapshot, measuredAtMs } = readMinimaxSessionUsage(q);
    let contextObservation: SessionContextObservation | undefined;
    if (
      measuredAtMs !== undefined
      && snapshot.context
      && Number.isFinite(snapshot.context.usedTokens)
      && snapshot.context.usedTokens > 0
    ) {
      contextObservation = {
        measuredAtMs: Math.round(measuredAtMs), compactions: null, source: 'minimax-sqlite',
      };
    }
    return { snapshot, ...(contextObservation ? { contextObservation } : {}) };
  }
  if (q.cliId === 'onlyloops' || q.cliId === 'cursor') return { snapshot: getSessionUsageSnapshot(q) };
  const read = readSessionUsage(q);
  const contextObservation = read ? observeContext(q, read) : undefined;
  return {
    snapshot: usageSnapshotFromRead(q, read),
    ...(contextObservation ? { contextObservation } : {}),
  };
}

function usageSnapshotFromRead(q: SessionTokenUsageQuery, read: UsageReadResult | null): SessionUsageSnapshot {
  const agg = read?.agg;
  // Per-turn delta only for dialects that track it (Claude family). Codex/coco
  // fold to a cumulative-only latestCodexUsage and leave turn counters at 0, so
  // guard on turns>0 AND a positive delta to avoid a misleading "本轮 0".
  const turnTokens = agg && agg.turns > 0
    && (agg.turnInputTokens > 0 || agg.turnOutputTokens > 0)
    ? { in: agg.turnInputTokens, out: agg.turnOutputTokens }
    : null;
  // 累计口径金额（区别于 ledger 的 delta 口径）：无 pricing 或模型未定价时
  // estimateCostUsd 返回 null，字段缺省而非报错。
  const costs = estimateSnapshotCosts(read?.result, q.pricing);
  const snapshot: SessionUsageSnapshot = {
    context: agg?.latestContextUsage ?? null,
    tokens: read?.result ?? null,
    turnTokens,
    // Compact-order signal is only folded for the Claude transcript dialect
    // (claude-code / seed / relay / genius); omit it for other CLIs so their snapshot
    // shape stays exactly as before.
    ...(agg && (q.cliId === 'claude-code' || q.cliId === 'seed' || q.cliId === 'relay' || q.cliId === 'genius')
      ? { contextCompactResetPending: agg.lastCompactBoundaryOrdinal > agg.lastContextUsageOrdinal }
      : {}),
    // Grok exposes a stable user-facing primaryModelId in signals.json.
    // Keep other CLIs unchanged: Relay-family transcript model strings may
    // be internal routing codes and intentionally never surface on cards.
    ...((q.cliId === 'grok' || q.cliId === 'zcode' || q.cliId === 'kimi') && agg?.model ? { model: agg.model } : {}),
    ...((q.cliId === 'grok' || q.cliId === 'zcode' || q.cliId === 'kimi') && agg?.reasoningEffort ? { reasoningEffort: agg.reasoningEffort } : {}),
    ...costs,
  };
  let usageObservedAtMs = agg?.latestUsageAtMs ?? null;
  if (usageObservedAtMs === null && read?.result && read.transcriptPath) {
    try { usageObservedAtMs = statSync(read.transcriptPath).mtimeMs; } catch { /* unknown */ }
  }
  if (usageObservedAtMs !== null && Number.isFinite(usageObservedAtMs) && usageObservedAtMs > 0) {
    Object.defineProperty(snapshot, 'usageObservedAtMs', {
      value: Math.ceil(usageObservedAtMs), enumerable: false, configurable: true,
    });
  }
  return snapshot;
}
